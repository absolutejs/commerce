import { watchCommerceProvider } from "../healthLog";
import { and, eq, gt, inArray, ne } from "drizzle-orm";
import {
  commerceMembershipCollections as collections,
  commerceMembershipActions as actions,
  commerceMembershipChanges as changes,
  commerceMembershipAccounts as accounts,
  commerceMembershipInvoices as invoices,
  commerceMemberships as legacy,
  commercePaymentInstallations as installs,
} from "./index";
import type { CommerceDb } from "./queries";
import { auditLimit, auditPage, type BalancePage } from "./balanceAudit";

type Account = typeof accounts.$inferSelect;
export type MembershipScope = {
  ownerKey: string;
  installationId: string;
  customerId: string;
  planId: string;
};
export type MembershipBinding = MembershipScope & {
  renewal: RenewalLimit;
  provider: string;
  subscriptionId: string;
  providerCustomerId: string;
  priceId: string;
  legacyEmail?: string;
  allowance?: number;
  graceMs?: number;
};
export type MembershipProof = {
  guardId?: string;
  subscriptionId: string;
  providerCustomerId: string;
  priceId: string;
  cancelAt: number | null;
} & (
  | {
      status: "paid" | "discounted";
      start: number;
      end: number;
      invoiceId: string;
      scheduleId?: string | null;
      renewal?: MembershipQuote;
      proration?: MembershipQuote & { oldPriceId: string; effectiveAt: number };
    }
  | { status: "trial"; start: number; end: number }
  | { status: "failed" | "cancelled" }
);
export type MembershipState = {
  status: MembershipProof["status"];
  start: number;
  end: number;
  cancelAt: number | null;
  invoiceId: string | null;
  periodAllowance?: number;
  increasedFrom?: number;
  paid: boolean;
};
export type MembershipCredit = {
  kind: "subscription";
  membershipId: string;
  revision: number;
  periodId: string;
  periodEnd: string;
  allowance: number;
  increasedFrom?: number;
  revoked: boolean;
};
export type MembershipServices = {
  readSubscription: (
    subscriptionId: string,
    installationId: string,
    provider: string,
  ) => Promise<MembershipProof>;
  applyCredit?: (
    operationId: string,
    command: MembershipCredit,
  ) => Promise<unknown>;
};
function check(ok: unknown): asserts ok {
  if (!ok)
    throw Error(
      "Membership requires verified scope and current provider evidence",
    );
}
function key(value: string) {
  check(
    typeof value === "string" &&
      value.length &&
      value.trim() === value &&
      value.length <= 255 &&
      !value.includes("\0"),
  );
  return value;
}
function scope(s: MembershipScope) {
  return and(
    eq(accounts.owner_key, key(s.ownerKey)),
    eq(accounts.installation_id, key(s.installationId)),
    eq(accounts.customer_id, key(s.customerId)),
    eq(accounts.plan_id, key(s.planId)),
  );
}
async function installation(
  db: CommerceDb,
  s: MembershipScope,
  provider: string,
) {
  const [row] = await db
    .select({ id: installs.id })
    .from(installs)
    .where(
      and(
        eq(installs.id, s.installationId),
        eq(installs.owner_key, s.ownerKey),
        eq(installs.provider, provider),
        eq(installs.status, "enabled"),
      ),
    );
  check(row);
}
async function load(db: CommerceDb, s: MembershipScope) {
  const [a] = await db.select().from(accounts).where(scope(s));
  check(a);
  await installation(db, s, a.provider);
  return a;
}
export type RenewalLimit = { maximum: number; currency: string };
export type MembershipOperator = {
  operatorId: string;
  reason: string;
  at: number;
};
export type MembershipAuthorization = {
  operatorId: string;
  reason: string;
  authorize: (
    request: MembershipScope & {
      action: "upgrade" | "override";
      reference: string;
      operatorId: string;
      reason: string;
      amount: number;
      currency: string;
    },
  ) => Promise<boolean>;
};
export type RenewalGuard = {
  control?: string;
  pendingAction?: string;
  limit: RenewalLimit;
  from: number | null;
  itemKey?: string;
  window?: { id: string; until: number };
};
type Identity = {
  subscriptionId: string;
  providerCustomerId: string;
  guardId: string;
};
type Enrollment = Identity & { priceId: string; currency: string };
type Cycle = Enrollment & {
  start: number;
  itemKey?: string;
  scheduleId?: string;
};
export type RenewalSnapshot = MembershipQuote & {
  invoiceId: string;
  start: number;
  end: number;
};
export type RenewalProvider = {
  /** The provider's name ("stripe", "easypost"), so
   *  `@absolutejs/commerce/health` judges it by itself and names it. */
  name?: string;
  armRenewals: (
    r: Enrollment,
  ) => Promise<{ guardId: string; from: number; itemKey?: string }>;
  restoreRenewals: (r: Identity) => Promise<void>;
  inspectRenewal: (r: Cycle) => Promise<
    | (RenewalSnapshot & {
        status: "draft" | "open" | "paid";
        failed?: boolean;
        automatic: boolean;
        paymentPending?: boolean;
      })
    | null
  >;
  advanceRenewal: (
    r: Cycle,
    s: RenewalSnapshot,
    step: "finalize" | "release",
  ) => Promise<void>;
};
function validateLimit(l: RenewalLimit) {
  check(
    l &&
      Number.isInteger(l.maximum) &&
      l.maximum >= 0 &&
      l.maximum <= 2147483647 &&
      /^[a-z]{3}$/.test(l.currency),
  );
}
function identity(a: Account) {
  return {
    guardId: a.id,
    subscriptionId: a.subscription_id,
    providerCustomerId: a.provider_customer_id,
  };
}
async function operator(
  s: MembershipScope,
  auth: MembershipAuthorization | undefined,
  action: "upgrade" | "override",
  reference: string,
  amount: number,
  currency: string,
) {
  check(auth);
  const operatorId = key(auth.operatorId),
    reason = key(auth.reason);
  check(
    (await auth.authorize({
      ownerKey: s.ownerKey,
      installationId: s.installationId,
      customerId: s.customerId,
      planId: s.planId,
      action,
      reference,
      operatorId,
      reason,
      amount,
      currency,
    })) === true,
  );
  return { operatorId, reason, at: Date.now() };
}
function ready(a: Account) {
  const g = a.renewal_guard;
  check(g && g.from && !g.window && !g.pendingAction);
  return g;
}
export async function enrollMembershipRenewals(
  db: CommerceDb,
  s: MembershipScope,
  limit: RenewalLimit,
  provider: Pick<RenewalProvider, "armRenewals">,
) {
  validateLimit(limit);
  const a = await load(db, s);
  const prepared = await db.transaction(async (tx) => {
    const [row] = await tx
      .select()
      .from(accounts)
      .where(eq(accounts.id, a.id))
      .for("update");
    check(row && row.plan_id === a.plan_id);
    if (row.renewal_guard) {
      const g = row.renewal_guard;
      check(
        g.limit.maximum === limit.maximum &&
          g.limit.currency === limit.currency &&
          !g.window,
      );
      return g;
    }
    check(!(await pendingChange(tx, row)));
    const g = { limit, from: null };
    await tx
      .update(accounts)
      .set({ renewal_guard: g })
      .where(eq(accounts.id, a.id));
    return g;
  });
  if (prepared.from) return a.id;
  const result = await watchCommerceProvider("renewals", provider).armRenewals({
    ...identity(a),
    priceId: a.price_id,
    currency: limit.currency,
  });
  check(
    result.guardId === a.id && instant(result.from) && result.from > Date.now(),
  );
  await db.transaction(async (tx) => {
    const [row] = await tx
      .select()
      .from(accounts)
      .where(eq(accounts.id, a.id))
      .for("update");
    check(row?.renewal_guard && row.plan_id === a.plan_id);
    if (!row.renewal_guard.from)
      await tx
        .update(accounts)
        .set({
          renewal_guard: { limit, from: result.from, itemKey: result.itemKey },
        })
        .where(eq(accounts.id, a.id));
  });
  return a.id;
}
async function restoreWindow(
  db: CommerceDb,
  a: Account,
  provider: Pick<RenewalProvider, "restoreRenewals">,
) {
  const g = a.renewal_guard;
  check(g?.window);
  await watchCommerceProvider("renewals", provider).restoreRenewals(
    identity(a),
  );
  await db.transaction(async (tx) => {
    const [current] = await tx
      .select()
      .from(accounts)
      .where(eq(accounts.id, a.id))
      .for("update");
    if (current?.renewal_guard?.window?.id === g.window!.id)
      await tx
        .update(accounts)
        .set({ renewal_guard: { ...current.renewal_guard, window: undefined } })
        .where(eq(accounts.id, a.id));
  });
}
function matchesSnapshot(x: RenewalSnapshot, y: RenewalSnapshot) {
  return (
    x.invoiceId === y.invoiceId &&
    x.start === y.start &&
    x.end === y.end &&
    samePrice(x, y)
  );
}
async function collection(db: CommerceDb, a: Account, start: number) {
  const [row] = await db
    .select()
    .from(collections)
    .where(
      and(
        eq(collections.account_id, a.id),
        eq(collections.period_start, start),
      ),
    );
  return row;
}
export async function processMembershipRenewal(
  db: CommerceDb,
  s: MembershipScope,
  services: RenewalProvider & MembershipServices,
  override?: MembershipAuthorization & { expected: RenewalSnapshot },
) {
  let a = await load(db, s);
  const window = a.renewal_guard?.window;
  if (window) {
    if (window.until > Date.now()) return { status: "maintenance" } as const;
    await restoreWindow(db, a, services);
    a = await load(db, s);
  }
  const g = ready(a);
  const st = a.state;
  if (st?.status === "cancelled") {
    if (a.synced_revision !== a.revision) {
      check(services.applyCredit);
      await syncMembershipCredit(db, s, services.applyCredit);
    }
    return { status: "cancelled" } as const;
  }
  if (st?.cancelAt && st.cancelAt <= Date.now()) {
    const result = await reconcileMembership(db, s, services);
    return result.status === "cancelled"
      ? ({ status: "cancelled" } as const)
      : ({ status: "review" } as const);
  }
  const start = Math.max(g.from!, st?.end ?? 0);
  const pending = await pendingChange(db, a);
  if (
    pending &&
    (pending.status !== "submitted" ||
      pending.proposal.request.kind !== "downgrade")
  ) {
    if (pending.status === "submitted")
      await reconcileMembership(db, s, services);
    return { status: "change_pending" } as const;
  }
  if (start > Date.now()) {
    if (!st || a.synced_revision !== a.revision)
      await reconcileMembership(db, s, services);
    return { status: "waiting" } as const;
  }
  const limit = pending?.proposal.target.renewal ?? g.limit;
  validateLimit(limit);
  if (pending)
    check(pending.reference && pending.proposal.request.end === start);
  const ceiling = Math.min(
    limit.maximum,
    pending?.proposal.quote.amount ?? limit.maximum,
  );
  const cycle = {
    ...identity(a),
    start,
    currency: limit.currency,
    itemKey: g.itemKey,
    priceId: pending?.proposal.target.priceId ?? a.price_id,
    scheduleId: pending?.reference ?? undefined,
  };
  for (let pass = 0; pass < 3; pass++) {
    const result = await watchCommerceProvider(
      "renewals",
      services,
    ).inspectRenewal(cycle);
    if (!result) return { status: "review" } as const;
    const { status, automatic, failed, paymentPending, ...snapshot } = result;
    check(
      key(snapshot.invoiceId) &&
        snapshot.start === start &&
        instant(snapshot.end) &&
        snapshot.end > start &&
        snapshot.end > Date.now() &&
        snapshot.currency === limit.currency &&
        snapshot.itemKey === g.itemKey &&
        Number.isSafeInteger(snapshot.amount) &&
        snapshot.amount >= 0,
    );
    const excess = snapshot.amount > ceiling;
    const consent =
      excess && override && matchesSnapshot(override.expected, snapshot)
        ? await operator(
            s,
            override,
            "override",
            snapshot.invoiceId,
            snapshot.amount,
            snapshot.currency,
          )
        : null;
    const decision = await db.transaction(async (tx) => {
      const [locked] = await tx
        .select()
        .from(accounts)
        .where(eq(accounts.id, a.id))
        .for("update");
      check(
        locked &&
          locked.revision === a.revision &&
          locked.plan_id === a.plan_id &&
          ready(locked).from === g.from &&
          ready(locked).control === g.control,
      );
      check((await pendingChange(tx, locked))?.id === pending?.id);
      const row = await collection(tx, a, start);
      check(!row || row.invoice_id === snapshot.invoiceId);
      const prior =
        row && matchesSnapshot(row.snapshot, snapshot) ? row.operator : null;
      const approval = prior ?? consent;
      if (row?.status === "authorized" || row?.status === "released") {
        check(
          matchesSnapshot(row.snapshot, snapshot) &&
            status !== "draft" &&
            (row.status !== "released" || automatic || status === "paid"),
        );
        return "authorized";
      }
      check(
        automatic === false &&
          (status !== "paid" ||
            (snapshot.amount === 0 && row?.status === "finalizing")),
      );
      const step =
        excess && !approval
          ? "blocked"
          : status === "draft"
            ? "finalizing"
            : "authorized";
      const history = row?.overrides ?? [];
      const data = {
        status: step,
        operator: approval,
        ceiling,
        snapshot,
        overrides:
          consent && !prior
            ? [...history, { snapshot, operator: consent }]
            : history,
      };
      if (row)
        await tx
          .update(collections)
          .set(data)
          .where(eq(collections.id, row.id));
      else
        await tx.insert(collections).values({
          ...data,
          account_id: a.id,
          installation_id: a.installation_id,
          period_start: start,
          invoice_id: snapshot.invoiceId,
        });
      return step;
    });
    if (decision === "blocked")
      return { status: "blocked", snapshot, ceiling } as const;
    if (status === "paid" || (automatic && !paymentPending)) {
      check(decision === "authorized");
      await db
        .update(collections)
        .set({ status: "released" })
        .where(
          and(
            eq(collections.account_id, a.id),
            eq(collections.invoice_id, snapshot.invoiceId),
          ),
        );
      if (status === "paid" || failed)
        await reconcileMembership(db, s, services);
      return {
        status: status === "paid" ? "paid" : "released",
        snapshot,
      } as const;
    }
    await watchCommerceProvider("renewals", services).advanceRenewal(
      cycle,
      snapshot,
      status === "draft" ? "finalize" : "release",
    );
  }
  throw Error("Renewal requires fresh inspection");
}
export async function runMembershipRenewals(
  db: CommerceDb,
  page: BalancePage,
  resolve: (
    installationId: string,
    provider: string,
  ) => Promise<RenewalProvider & MembershipServices>,
) {
  const limit = auditLimit(page);
  const rows = await db
    .select()
    .from(accounts)
    .where(
      and(
        eq(accounts.owner_key, page.ownerKey),
        page.after ? gt(accounts.id, page.after) : undefined,
      ),
    )
    .orderBy(accounts.id)
    .limit(limit + 1);
  const findings = [];
  for (const row of rows.slice(0, limit)) {
    try {
      const result = await processMembershipRenewal(
        db,
        {
          ownerKey: row.owner_key,
          installationId: row.installation_id,
          customerId: row.customer_id,
          planId: row.plan_id,
        },
        await resolve(row.installation_id, row.provider),
      );
      findings.push({ id: row.id, ...result });
    } catch {
      findings.push({ id: row.id, status: "review" as const });
    }
  }
  return { findings, next: rows.length > limit ? rows[limit - 1]!.id : null };
}

export async function bindMembership(
  db: CommerceDb,
  s: MembershipBinding,
  provider: Pick<RenewalProvider, "armRenewals">,
) {
  validateLimit(s.renewal);
  check(provider?.armRenewals);
  const grace = s.graceMs ?? 0,
    allowance = s.allowance ?? 0;
  scope(s);
  check(
    Number.isSafeInteger(grace) &&
      grace >= 0 &&
      grace <= 31536000000 &&
      Number.isSafeInteger(allowance) &&
      allowance >= 0,
  );
  await db.transaction(async (tx) => {
    await installation(tx, s, key(s.provider));
    const [old] = await tx
      .select()
      .from(legacy)
      .where(eq(legacy.subscription_id, key(s.subscriptionId)))
      .for("update");
    if (old || s.legacyEmail !== undefined)
      check(old && old.email === s.legacyEmail);
    const [a] = await tx
      .insert(accounts)
      .values({
        renewal_guard: { limit: s.renewal, from: null },
        owner_key: s.ownerKey,
        installation_id: s.installationId,
        customer_id: s.customerId,
        plan_id: s.planId,
        provider: s.provider,
        subscription_id: s.subscriptionId,
        provider_customer_id: key(s.providerCustomerId),
        price_id: key(s.priceId),
        legacy_email: s.legacyEmail,
        allowance,
        grace_ms: grace,
      })
      .returning();
    return a!.id;
  });
  return enrollMembershipRenewals(db, s, s.renewal, provider);
}
export type MembershipTarget = {
  renewal: RenewalLimit;
  planId: string;
  priceId: string;
  allowance: number;
  kind: "upgrade" | "downgrade";
};
export type MembershipChangeRequest = {
  guardId: string;
  windowUntil?: number;
  changeId: string;
  subscriptionId: string;
  providerCustomerId: string;
  oldPriceId: string;
  priceId: string;
  kind: MembershipTarget["kind"];
  start: number;
  end: number;
  effectiveAt: number;
  invoiceId: string;
};
export type MembershipQuote = {
  amount: number;
  currency: string;
  membershipAmount?: number;
  tax?: number;
  exclusiveTax?: number;
  discount?: number;
  itemKey?: string;
};
export type MembershipPlanProvider = Pick<
  RenewalProvider,
  "restoreRenewals"
> & {
  previewPlanChange: (
    request: MembershipChangeRequest,
  ) => Promise<MembershipQuote>;
  submitPlanChange: (
    request: MembershipChangeRequest,
    quote: MembershipQuote,
  ) => Promise<{ reference: string }>;
};
export type MembershipProposal = {
  customerQuote?: true;
  control?: string;
  request: MembershipChangeRequest;
  target: MembershipTarget;
  quote: MembershipQuote;
  expiresAt: number;
  planId: string;
  revision: number;
};
type Change = typeof changes.$inferSelect;
async function pendingChange(db: CommerceDb, a: Account) {
  const [row] = await db
    .select()
    .from(changes)
    .where(
      and(
        eq(changes.account_id, a.id),
        inArray(changes.status, ["submitting", "submitted"]),
      ),
    );
  return row;
}
function eligible(a: Account, now: number) {
  ready(a);
  const st = a.state;
  check(
    (st?.status === "paid" || st?.status === "discounted") &&
      st.invoiceId &&
      st.start <= now &&
      st.end > now &&
      st.cancelAt === null &&
      a.revision === a.synced_revision,
  );
  return st;
}
function samePrice(p: MembershipQuote, q: MembershipQuote) {
  return (
    p.amount === q.amount &&
    p.currency === q.currency &&
    p.membershipAmount === q.membershipAmount &&
    p.tax === q.tax &&
    p.exclusiveTax === q.exclusiveTax &&
    p.discount === q.discount &&
    p.itemKey === q.itemKey
  );
}
export async function previewMembershipChange(
  db: CommerceDb,
  s: MembershipScope,
  target: MembershipTarget,
  provider: MembershipPlanProvider,
) {
  return previewPlan(db, s, target, provider, false);
}
async function previewPlan(
  db: CommerceDb,
  s: MembershipScope,
  target: MembershipTarget,
  provider: MembershipPlanProvider,
  customer: boolean,
) {
  const a = await load(db, s),
    now = Date.now(),
    st = eligible(a, now);
  check(
    key(target.planId) !== a.plan_id &&
      key(target.priceId) !== a.price_id &&
      Number.isInteger(target.allowance) &&
      target.allowance >= 0 &&
      target.allowance <= 2147483647,
  );
  check(
    target.kind === "upgrade"
      ? target.allowance >= a.allowance
      : target.kind === "downgrade" && target.allowance <= a.allowance,
  );
  check(!(await pendingChange(db, a)));
  const [taken] = await db
    .select({ id: accounts.id })
    .from(accounts)
    .where(scope({ ...s, planId: target.planId }));
  check(!taken);
  validateLimit(target.renewal);
  check(target.renewal.currency === ready(a).limit.currency);
  const request: MembershipChangeRequest = {
    guardId: a.id,
    changeId: crypto.randomUUID(),
    subscriptionId: a.subscription_id,
    providerCustomerId: a.provider_customer_id,
    oldPriceId: a.price_id,
    priceId: target.priceId,
    kind: target.kind,
    start: st.start,
    end: st.end,
    effectiveAt:
      target.kind === "upgrade" ? Math.floor(now / 1000) * 1000 : st.end,
    invoiceId: st.invoiceId!,
  };
  check(request.effectiveAt >= request.start);
  const quote = await watchCommerceProvider(
    "renewals",
    provider,
  ).previewPlanChange(request);
  check(
    Number.isSafeInteger(quote.amount) &&
      quote.amount >= 0 &&
      (quote.itemKey === undefined ||
        (key(quote.itemKey) && quote.membershipAmount !== undefined)) &&
      (quote.amount !== 0 || quote.membershipAmount === 0) &&
      (quote.membershipAmount === undefined ||
        (Number.isSafeInteger(quote.membershipAmount) &&
          quote.membershipAmount >= 0 &&
          quote.membershipAmount <= quote.amount)) &&
      /^[a-z]{3}$/.test(quote.currency),
  );
  check(
    quote.currency === target.renewal.currency &&
      quote.itemKey === ready(a).itemKey &&
      (target.kind !== "downgrade" || target.renewal.maximum >= quote.amount),
  );
  const expiresAt = Math.min(now + 300000, st.end);
  check(Date.now() < expiresAt);
  await db.insert(changes).values({
    id: request.changeId,
    account_id: a.id,
    installation_id: a.installation_id,
    status: "quoted",
    proposal: {
      request,
      target,
      quote,
      expiresAt,
      planId: a.plan_id,
      revision: a.revision,
      control: ready(a).control,
      ...(customer ? { customerQuote: true as const } : {}),
    },
  });
  return customerQuote({
    request,
    quote,
    target,
    expiresAt,
    planId: s.planId,
    revision: a.revision,
  });
}
function customerQuote({
  quote,
  request,
  target,
  expiresAt,
}: MembershipProposal) {
  return {
    ...quote,
    renewal: target.renewal,
    expiresAt,
    changeId: request.changeId,
    effectiveAt: request.effectiveAt,
    kind: request.kind,
    planId: target.planId,
  };
}
export async function confirmMembershipChange(
  db: CommerceDb,
  s: MembershipScope,
  approval: MembershipQuote & {
    changeId: string;
    effectiveAt: number;
    renewal: RenewalLimit;
  },
  provider: MembershipPlanProvider,
  auth?: MembershipAuthorization,
) {
  const a = await load(db, s);
  validateLimit(approval.renewal);
  const [proposal] = await db
    .select()
    .from(changes)
    .where(
      and(eq(changes.account_id, a.id), eq(changes.id, key(approval.changeId))),
    );
  check(proposal);
  if (proposal.proposal.customerQuote) {
    const receipt = await lookupAction(db, a, proposal.id);
    check(receipt.action.kind === "plan" && receipt.status === "approved");
  }
  const op =
    proposal.proposal.request.kind === "upgrade" &&
    proposal.status !== "submitted" &&
    proposal.status !== "applied"
      ? await operator(
          s,
          auth,
          "upgrade",
          approval.changeId,
          approval.amount,
          approval.currency,
        )
      : null;
  const row = await db.transaction(async (tx) => {
    const [locked] = await tx
      .select()
      .from(accounts)
      .where(eq(accounts.id, a.id))
      .for("update");
    const [row] = await tx
      .select()
      .from(changes)
      .where(
        and(
          eq(changes.id, key(approval.changeId)),
          eq(changes.account_id, a.id),
        ),
      )
      .for("update");
    check(locked && row && locked.plan_id === s.planId);
    const p = row.proposal;
    if (p.customerQuote) {
      const receipt = await lookupAction(tx, locked, row.id);
      check(receipt.action.kind === "plan" && receipt.status === "approved");
    }
    check(
      p.target.renewal.maximum === approval.renewal.maximum &&
        p.target.renewal.currency === approval.renewal.currency &&
        samePrice(p.quote, approval) &&
        p.request.effectiveAt === approval.effectiveAt,
    );
    if (row.status === "submitted" || row.status === "applied") return row;
    check(row.status === "quoted" || row.status === "submitting");
    eligible(locked, Date.now());
    check(
      p.revision === locked.revision &&
        p.control === ready(locked).control &&
        p.expiresAt > Date.now(),
    );
    const [taken] = await tx
      .select({ id: accounts.id })
      .from(accounts)
      .where(scope({ ...s, planId: p.target.planId }));
    check(!taken);
    const pending = await pendingChange(tx, locked);
    check(!pending || pending.id === row.id);
    if (op) {
      check(p.request.end - Date.now() >= 86400000 && row.status === "quoted");
      const until = Math.min(p.expiresAt, Date.now() + 120000);
      await tx
        .update(accounts)
        .set({
          renewal_guard: { ...ready(locked), window: { id: row.id, until } },
        })
        .where(eq(accounts.id, a.id));
      p.request.windowUntil = until;
    }
    await tx
      .update(changes)
      .set({ status: "submitting", operator: op })
      .where(eq(changes.id, row.id));
    return row;
  });
  if (row.reference) return row.reference;
  const { request, quote } = row.proposal;
  const result = await (async () => {
    try {
      return await watchCommerceProvider("renewals", provider).submitPlanChange(
        request,
        quote,
      );
    } finally {
      if (op) {
        const active = await load(db, s);
        if (active.renewal_guard?.window?.id === row.id)
          await restoreWindow(db, active, provider);
      }
    }
  })();
  const ref = key(result.reference);
  const [saved] = await db
    .update(changes)
    .set({ status: "submitted", reference: ref })
    .where(and(eq(changes.id, row.id), eq(changes.status, "submitting")))
    .returning({ id: changes.id });
  if (!saved) {
    const [prior] = await db
      .select()
      .from(changes)
      .where(eq(changes.id, row.id));
    check(prior?.reference === ref);
  }
  return ref;
}
/** Operator recovery after an ambiguous provider response. Never submits another change. */
export async function reviewMembershipChange(
  db: CommerceDb,
  s: MembershipScope,
  changeId: string,
  services: MembershipServices & {
    inspectPlanChange: (
      request: MembershipChangeRequest,
      quote: MembershipQuote,
    ) => Promise<{ reference: string | null }>;
  },
) {
  const a = await load(db, s);
  const row = await pendingChange(db, a);
  check(row && row.id === changeId);
  const p = row.proposal;
  const { reference } = await services.inspectPlanChange(p.request, p.quote);
  if (reference === null) check(Date.now() >= p.expiresAt);
  else check(key(reference) && (!row.reference || row.reference === reference));
  await db.transaction(async (tx) => {
    const [locked] = await tx
      .select()
      .from(accounts)
      .where(eq(accounts.id, a.id))
      .for("update");
    check(locked && locked.revision === a.revision);
    const [changed] = await tx
      .update(changes)
      .set(
        reference === null
          ? { status: "withdrawn" }
          : { status: "submitted", reference },
      )
      .where(and(eq(changes.id, row.id), eq(changes.status, row.status)))
      .returning({ id: changes.id });
    check(changed);
  });
  return reconcileMembership(db, s, services);
}

function checkFunding(amount: MembershipQuote, status: "paid" | "discounted") {
  check(
    Number.isSafeInteger(amount.amount) &&
      amount.amount >= 0 &&
      (amount.itemKey === undefined || amount.membershipAmount !== undefined),
  );
  const member = amount.membershipAmount ?? amount.amount;
  check(
    Number.isSafeInteger(member) &&
      member >= 0 &&
      member <= amount.amount &&
      (status === "paid"
        ? member > 0
        : member === 0 && amount.membershipAmount === 0),
  );
}
function planTransition(
  a: Account,
  proof: MembershipProof,
  pending: Change | undefined,
  now: number,
) {
  const p = pending?.proposal;
  const switched = proof.priceId !== a.price_id;
  if (!switched) {
    if ("proration" in proof && proof.proration)
      check("invoiceId" in proof && proof.invoiceId === a.state?.invoiceId);
    return { state: transition(a, proof, now), apply: false };
  }
  check(
    pending &&
      p &&
      p.request.oldPriceId === a.price_id &&
      p.target.priceId === proof.priceId,
  );
  const candidate = { ...a, price_id: proof.priceId };
  if (proof.status === "failed" || proof.status === "cancelled")
    return { state: transition(candidate, proof, now), apply: false };
  check(
    pending.status === "submitted" &&
      (proof.status === "paid" || proof.status === "discounted") &&
      proof.invoiceId !== p.request.invoiceId,
  );
  const r = p.request;
  const amount = r.kind === "downgrade" ? proof.renewal : proof.proration;
  check(
    amount &&
      Number.isSafeInteger(amount.amount) &&
      amount.amount >= 0 &&
      amount.currency === p.quote.currency &&
      amount.itemKey === p.quote.itemKey,
  );
  checkFunding(amount, proof.status);
  if (r.kind === "downgrade") {
    check(
      !proof.proration &&
        proof.start === r.end &&
        proof.renewal &&
        proof.renewal.amount <= p.quote.amount &&
        proof.scheduleId === pending.reference,
    );
    return { state: transition(candidate, proof, now), apply: true };
  }
  const pr = proof.proration;
  check(
    pr &&
      pr.oldPriceId === r.oldPriceId &&
      pr.effectiveAt === r.effectiveAt &&
      samePrice(pr, p.quote) &&
      pending.reference === proof.invoiceId &&
      proof.start === r.start &&
      proof.end === r.end &&
      a.state?.invoiceId === r.invoiceId &&
      r.effectiveAt <= now,
  );
  check(
    a.state.status !== "cancelled" &&
      a.state.end === r.end &&
      a.state.start === r.start,
  );
  const state = transition({ ...candidate, state: null }, proof, now);
  const before = a.state.periodAllowance ?? (a.state.paid ? a.allowance : 0);
  if (proof.status === "discounted")
    return { state: { ...state, periodAllowance: before }, apply: true };
  const delta = Number(
    (BigInt(p.target.allowance - a.allowance) * BigInt(r.end - r.effectiveAt)) /
      BigInt(r.end - r.start),
  );
  return {
    state: { ...state, periodAllowance: before + delta, increasedFrom: before },
    apply: true,
  };
}

function instant(n: number) {
  return Number.isSafeInteger(n) && n > 0 && n < 8640000000000000;
}
function transition(
  a: Account,
  p: MembershipProof,
  now: number,
): MembershipState {
  check(
    p.subscriptionId === a.subscription_id &&
      p.providerCustomerId === a.provider_customer_id &&
      p.priceId === a.price_id,
  );
  const old = a.state;
  if (old?.status === "cancelled") {
    check(
      p.status === "cancelled" || (p.cancelAt !== null && p.cancelAt <= now),
    );
    return old;
  }
  check(p.cancelAt === null || instant(p.cancelAt));
  if (p.status === "cancelled" || (p.cancelAt !== null && p.cancelAt <= now))
    return {
      ...(old ?? {}),
      start: old?.start ?? 0,
      end: old?.end ?? 0,
      invoiceId: old?.invoiceId ?? null,
      paid: old?.paid ?? false,
      status: "cancelled",
      cancelAt: now,
    };
  if (p.status === "failed")
    return {
      ...(old ?? {}),
      start: old?.start ?? 0,
      end: old?.end ?? 0,
      invoiceId: old?.invoiceId ?? null,
      paid: old?.paid ?? false,
      status: "failed",
      cancelAt: p.cancelAt,
    };
  check(
    "start" in p &&
      instant(p.start) &&
      instant(p.end) &&
      p.start <= now &&
      p.start < p.end,
  );
  check(
    p.status === "trial" || p.status === "paid" || p.status === "discounted",
  );
  if (p.status !== "trial") {
    check(!(p.proration && p.renewal));
    const funding = p.proration ?? p.renewal;
    if (funding) checkFunding(funding, p.status);
  }
  const invoiceId = p.status === "trial" ? null : key(p.invoiceId);
  if (old?.invoiceId) {
    check(
      invoiceId &&
        (old.invoiceId === invoiceId
          ? old.start === p.start &&
            old.end === p.end &&
            old.paid === (p.status === "paid")
          : p.start >= old.end),
    );
  }
  if (old?.start && !old.invoiceId) check(p.start >= old.start);
  return {
    ...(old?.invoiceId === invoiceId ? old : {}),
    start: p.start,
    end: p.end,
    status: p.status,
    paid: p.status === "paid",
    invoiceId,
    cancelAt: p.cancelAt,
  };
}
function access(a: Account, now: number) {
  const st = a.state;
  const through = st
    ? Math.min(
        st.end +
          (st.status === "failed" && (st.paid || st.periodAllowance)
            ? a.grace_ms
            : 0),
        st.cancelAt ?? Infinity,
      )
    : 0;
  return {
    active:
      !!st && st.status !== "cancelled" && st.start <= now && now < through,
    through,
    status: st?.status ?? "pending",
    creditPending: a.synced_revision !== a.revision,
  };
}
export async function getMembership(db: CommerceDb, s: MembershipScope) {
  return access(await load(db, s), Date.now());
}
function credit(a: Account): MembershipCredit | null {
  const st = a.state;
  if (!a.allowance || !st || (!st.paid && !st.periodAllowance)) return null;
  return {
    kind: "subscription",
    membershipId: a.id,
    revision: a.revision,
    periodId: new Date(st.start).toISOString(),
    periodEnd: new Date(st.end).toISOString(),
    allowance: st.periodAllowance ?? a.allowance,
    ...(st.increasedFrom === undefined
      ? {}
      : { increasedFrom: st.increasedFrom }),
    revoked: st.status === "cancelled",
  };
}
export async function syncMembershipCredit(
  db: CommerceDb,
  s: MembershipScope,
  apply: NonNullable<MembershipServices["applyCredit"]>,
) {
  const a = await load(db, s);
  if (a.revision === a.synced_revision) return;
  const cmd = credit(a);
  check(cmd);
  await apply("membership:" + a.id + ":" + a.revision, cmd);
  await db
    .update(accounts)
    .set({ synced_revision: a.revision })
    .where(and(eq(accounts.id, a.id), eq(accounts.revision, a.revision)));
}
export async function reconcileMembership(
  db: CommerceDb,
  s: MembershipScope,
  services: MembershipServices,
) {
  const a = await load(db, s);
  const proof = await watchCommerceProvider(
    "renewals",
    services,
  ).readSubscription(a.subscription_id, a.installation_id, a.provider);
  const nextScope = await db.transaction(async (tx) => {
    const [locked] = await tx
      .select()
      .from(accounts)
      .where(eq(accounts.id, a.id))
      .for("update");
    check(locked && locked.plan_id === a.plan_id);
    const pending = await pendingChange(tx, locked);
    check(!locked.renewal_guard?.pendingAction);
    let verified = pending;
    if (proof.status !== "cancelled") {
      const guard = ready(locked);
      check(proof.guardId === locked.id);
      if (
        "start" in proof &&
        proof.start >= guard.from! &&
        proof.status !== "trial" &&
        !proof.proration
      ) {
        const receipt = await collection(tx, locked, proof.start);
        check(
          receipt &&
            ["authorized", "released"].includes(receipt.status) &&
            receipt.invoice_id === proof.invoiceId &&
            receipt.snapshot.end === proof.end &&
            proof.renewal &&
            samePrice(receipt.snapshot, proof.renewal),
        );
        if (receipt.status === "authorized")
          await tx
            .update(collections)
            .set({ status: "released" })
            .where(eq(collections.id, receipt.id));
        if (receipt.operator && pending?.proposal.request.kind === "downgrade")
          verified = {
            ...pending,
            proposal: { ...pending.proposal, quote: receipt.snapshot },
          };
      }
    }
    const { state, apply } = planTransition(
      locked,
      proof,
      verified,
      Date.now(),
    );
    if (
      apply &&
      pending?.proposal.request.kind === "upgrade" &&
      state.invoiceId
    ) {
      const [used] = await tx
        .select()
        .from(invoices)
        .where(
          and(
            eq(invoices.installation_id, a.installation_id),
            eq(invoices.invoice_id, state.invoiceId),
          ),
        );
      check(!used);
    }
    const target = apply ? pending!.proposal.target : null;
    const nextScope = target ? { ...s, planId: target.planId } : s;
    if (
      locked.state &&
      Object.entries(state).every(
        ([k, v]) => locked.state![k as keyof MembershipState] === v,
      )
    )
      return s;
    check(locked.revision === a.revision);
    if (state.paid && state.status !== "cancelled")
      check(state.cancelAt === null || state.cancelAt >= state.end);
    if (pending && (apply || state.status === "cancelled"))
      await tx
        .update(changes)
        .set({ status: apply ? "applied" : "cancelled" })
        .where(eq(changes.id, pending.id));
    if (
      target?.kind !== "upgrade" &&
      state.invoiceId &&
      state.invoiceId !== locked.state?.invoiceId
    )
      await tx.insert(invoices).values({
        account_id: a.id,
        installation_id: a.installation_id,
        invoice_id: state.invoiceId,
        period_start: state.start,
        period_end: state.end,
      });
    const plan = target
      ? {
          renewal_guard: { ...ready(locked), limit: target.renewal },
          plan_id: target.planId,
          price_id: target.priceId,
          allowance: target.allowance,
        }
      : {};
    const next = { ...locked, ...plan, state };
    const changed =
      JSON.stringify(credit(next)) !== JSON.stringify(credit(locked));
    const creditPending =
      (changed && !!credit(next)) ||
      (!!credit(next) && locked.synced_revision !== locked.revision);
    await tx
      .update(accounts)
      .set({
        state,
        ...plan,
        revision: a.revision + 1,
        ...(creditPending ? {} : { synced_revision: a.revision + 1 }),
      })
      .where(eq(accounts.id, a.id));
    return nextScope;
  });
  if (services.applyCredit)
    await syncMembershipCredit(db, nextScope, services.applyCredit);
  return { ...(await getMembership(db, nextScope)), planId: nextScope.planId };
}
export async function auditMemberships(
  db: CommerceDb,
  page: BalancePage,
  services: Pick<MembershipServices, "readSubscription">,
) {
  const limit = auditLimit(page),
    now = Date.now();
  const rows = await db
    .select()
    .from(accounts)
    .where(
      and(
        eq(accounts.owner_key, page.ownerKey),
        page.after ? gt(accounts.id, page.after) : undefined,
      ),
    )
    .orderBy(accounts.id)
    .limit(limit + 1);
  const findings = [];
  for (const a of rows.slice(0, limit)) {
    let matched = false;
    try {
      await installation(
        db,
        {
          ownerKey: a.owner_key,
          installationId: a.installation_id,
          customerId: a.customer_id,
          planId: a.plan_id,
        },
        a.provider,
      );
      const pending = await pendingChange(db, a);
      const snapshot = await watchCommerceProvider(
        "renewals",
        services,
      ).readSubscription(a.subscription_id, a.installation_id, a.provider);
      const guard = ready(a);
      check(snapshot.status === "cancelled" || snapshot.guardId === a.id);
      const due = await collection(
        db,
        a,
        Math.max(guard.from!, a.state?.end ?? 0),
      );
      check(
        due
          ? due.status === "released"
          : snapshot.status === "cancelled" ||
              Math.max(guard.from!, a.state?.end ?? 0) > now,
      );
      const current = transition(a, snapshot, now);
      matched =
        !(
          pending?.status === "submitted" &&
          pending.proposal.request.kind === "downgrade" &&
          "scheduleId" in snapshot &&
          snapshot.scheduleId !== pending.reference
        ) &&
        pending?.status !== "submitting" &&
        (!pending || pending.proposal.request.end > now) &&
        a.state !== null &&
        Object.entries(current).every(
          ([k, v]) => a.state![k as keyof MembershipState] === v,
        ) &&
        a.synced_revision === a.revision;
    } catch {}
    findings.push({ id: a.id, matched });
  }
  return auditPage(
    "membership-reconciliation",
    now,
    findings,
    rows,
    limit,
    page.after,
  );
}

export async function reconcileMembershipEvent(
  db: CommerceDb,
  route: { ownerKey: string; installationId: string; provider: string },
  payload: string,
  signature: string,
  services: MembershipServices & {
    verifySubscriptionEvent: (
      payload: string,
      signature: string,
    ) => Promise<string | null>;
  },
) {
  const id = await watchCommerceProvider(
    "renewals",
    services,
  ).verifySubscriptionEvent(payload, signature);
  if (id === null) return null;
  const [a] = await db
    .select()
    .from(accounts)
    .where(
      and(
        eq(accounts.owner_key, key(route.ownerKey)),
        eq(accounts.installation_id, key(route.installationId)),
        eq(accounts.provider, key(route.provider)),
        eq(accounts.subscription_id, key(id)),
      ),
    );
  check(a);
  return reconcileMembership(
    db,
    {
      ownerKey: a.owner_key,
      installationId: a.installation_id,
      customerId: a.customer_id,
      planId: a.plan_id,
    },
    services,
  );
}

type CardRequest = Enrollment & {
  scheduleId?: string;
  nextPriceId?: string;
  itemKey?: string;
  end: number;
  actionId: string;
};
type Cancellation = "period_end" | "resume" | "now";
export type MembershipSelfServiceProvider = MembershipServices &
  MembershipPlanProvider & {
    inspectMembershipCancellation: (
      request: CardRequest,
    ) => Promise<"invoice" | "plan_change" | "review" | null>;
    startMembershipCard: (
      request: CardRequest,
    ) => Promise<{ setupId: string; clientSecret: string }>;
    verifyMembershipCard: (
      request: CardRequest,
      setupId: string,
    ) => Promise<void>;
    applyMembershipCard: (
      request: CardRequest,
      setupId: string,
    ) => Promise<void>;
    changeMembershipCancellation: (
      request: CardRequest,
      mode: Cancellation,
    ) => Promise<void>;
  };
export type MembershipAction =
  | {
      kind: "limit";
      previous: RenewalLimit;
      renewal: RenewalLimit;
      from: number;
    }
  | { kind: "plan"; quote: ReturnType<typeof customerQuote> }
  | { kind: "card"; setupId: string }
  | { kind: "cancel"; mode: Cancellation; end: number; noRefund: boolean };

type Action = typeof actions.$inferSelect;
type Options = {
  identify: () => Promise<MembershipScope>;
  resolve: (
    installationId: string,
    provider: string,
  ) => Promise<MembershipSelfServiceProvider>;
  catalog: (
    scope: MembershipScope,
    targetPlanId: string,
  ) => Promise<MembershipTarget>;
};
function version(a: Account) {
  return [a.id, a.revision, a.renewal_guard?.control ?? ""].join(".");
}
function actionData(
  a: Account,
  id: string,
  action: MembershipAction,
  status: string,
) {
  return {
    id,
    action,
    account_id: a.id,
    plan_id: a.plan_id,
    version: version(a),
    status,
  };
}
async function lockCustomer(
  tx: CommerceDb,
  s: MembershipScope,
  expected: string,
  card = false,
) {
  const [a] = await tx.select().from(accounts).where(scope(s)).for("update");
  check(
    a &&
      version(a) === expected &&
      a.state &&
      a.state.status !== "cancelled" &&
      !a.renewal_guard?.window,
  );
  const pending = await pendingChange(tx, a);
  check(
    !pending ||
      (card &&
        pending.status === "submitted" &&
        pending.proposal.request.kind === "downgrade"),
  );
  await installation(tx, s, a.provider);
  return a;
}
function requestFor(a: Account, actionId: string): CardRequest {
  const g = a.renewal_guard;
  check(g?.from && !g.window && a.state);
  return {
    ...identity(a),
    priceId: a.price_id,
    currency: g.limit.currency,
    end: a.state.end,
    itemKey: g.itemKey,
    actionId,
  };
}
async function cardRequest(db: CommerceDb, a: Account, id: string) {
  const r = requestFor(a, id);
  const pending = await pendingChange(db, a);
  if (pending) {
    check(
      pending.status === "submitted" &&
        pending.proposal.request.kind === "downgrade" &&
        pending.reference,
    );
    r.scheduleId = pending.reference;
    r.nextPriceId = pending.proposal.target.priceId;
  }
  return r;
}
async function lookupAction(db: CommerceDb, a: Account, id: string) {
  const [row] = await db
    .select()
    .from(actions)
    .where(
      and(
        eq(actions.id, key(id)),
        eq(actions.account_id, a.id),
        eq(actions.plan_id, a.plan_id),
      ),
    );
  check(row);
  return row;
}
/** Read the exact current approval for an operator or the authenticated customer. */
export async function getMembershipUpgradeApproval(
  db: CommerceDb,
  s: MembershipScope,
) {
  const a = await load(db, s);
  if (
    !a.renewal_guard?.from ||
    a.renewal_guard.pendingAction ||
    a.renewal_guard.window ||
    (await pendingChange(db, a))
  )
    return null;
  const [row] = await db
    .select()
    .from(actions)
    .where(
      and(
        eq(actions.account_id, a.id),
        eq(actions.version, version(a)),
        eq(actions.status, "approved"),
      ),
    )
    .limit(1);
  if (
    row?.action.kind !== "plan" ||
    row.action.quote.kind !== "upgrade" ||
    row.action.quote.expiresAt <= Date.now()
  )
    return null;
  return row.action.quote;
}

async function applyAction(
  db: CommerceDb,
  s: MembershipScope,
  a: Account,
  row: Action,
  provider: MembershipSelfServiceProvider,
) {
  const action = row.action;
  check(
    a.renewal_guard?.pendingAction === row.id &&
      row.status === "applying" &&
      version(a) === row.version,
  );
  const r = requestFor(a, row.id);
  let proof: MembershipProof | undefined;
  if (action.kind === "card")
    await provider.applyMembershipCard(
      await cardRequest(db, a, row.id),
      action.setupId,
    );
  else {
    check(action.kind === "cancel");
    const watched = watchCommerceProvider("renewals", provider);
    await watched.changeMembershipCancellation(r, action.mode);
    proof = await watched.readSubscription(
      r.subscriptionId,
      a.installation_id,
      a.provider,
    );
    check(
      proof.status === "cancelled" ||
        (action.mode !== "now" &&
          "end" in proof &&
          proof.end === action.end &&
          proof.cancelAt === (action.mode === "resume" ? null : action.end)),
    );
  }
  const snapshot = proof;
  await db.transaction(async (tx) => {
    const locked = await lockCustomer(
      tx,
      s,
      row.version,
      action.kind === "card",
    );
    check(locked.renewal_guard?.pendingAction === row.id);
    await tx
      .update(accounts)
      .set({
        renewal_guard: {
          ...locked.renewal_guard,
          pendingAction: undefined,
          control: row.id,
        },
      })
      .where(eq(accounts.id, a.id));
    if (snapshot)
      await reconcileMembership(tx, s, {
        readSubscription: async () => snapshot,
      });
    await tx
      .update(actions)
      .set({ status: "applied" })
      .where(eq(actions.id, row.id));
  });
  if (provider.applyCredit)
    await syncMembershipCredit(db, s, provider.applyCredit);
  return getMembership(db, s);
}

/** Resolve the customer's authenticated session and trusted catalog on the server for every call. */
export function createMembershipSelfService(db: CommerceDb, options: Options) {
  async function context() {
    const s = await options.identify();
    const a = await load(db, s);
    return {
      a,
      s,
      provider: await options.resolve(a.installation_id, a.provider),
    };
  }
  async function cancellationReview(
    a: Account,
    provider: MembershipSelfServiceProvider,
  ) {
    if (!a.state || a.state.status === "cancelled") return "inactive" as const;
    if (a.renewal_guard?.pendingAction || a.renewal_guard?.window)
      return "pending" as const;
    if (await pendingChange(db, a)) return "plan_change" as const;
    if (a.state.status === "failed" || (await collection(db, a, a.state.end)))
      return "invoice" as const;
    try {
      return await provider.inspectMembershipCancellation(
        requestFor(a, crypto.randomUUID()),
      );
    } catch {
      return "review" as const;
    }
  }
  async function cancellation(
    input:
      | { version: string; mode: "resume" | "period_end" }
      | { version: string; mode: "now"; confirmNoRefund: true },
  ) {
    const { s, provider, a: current } = await context();
    check(
      input.version === version(current) &&
        (await cancellationReview(current, provider)) === null,
    );
    const { mode } = input;
    check(
      mode === "resume" ||
        mode === "period_end" ||
        (mode === "now" && input.confirmNoRefund === true),
    );
    const id = crypto.randomUUID();
    const { reserved, row } = await db.transaction(async (tx) => {
      const a = await lockCustomer(tx, s, input.version);
      const g = ready(a),
        st = a.state!;
      check(
        st.end > Date.now() &&
          st.status !== "failed" &&
          (mode === "resume"
            ? st.cancelAt === st.end
            : mode === "now" || st.cancelAt === null),
      );
      check(!(await collection(tx, a, st.end)));
      const [row] = await tx
        .insert(actions)
        .values(
          actionData(
            a,
            id,
            { kind: "cancel", mode, end: st.end, noRefund: mode === "now" },
            "applying",
          ),
        )
        .returning();
      const [reserved] = await tx
        .update(accounts)
        .set({ renewal_guard: { ...g, pendingAction: id } })
        .where(eq(accounts.id, a.id))
        .returning();
      check(row && reserved);
      return { row, reserved };
    });
    return applyAction(db, s, reserved, row, provider);
  }
  return {
    async summary() {
      const { a, s, provider } = await context();
      const g = a.renewal_guard;
      check(g?.from);
      const change = await pendingChange(db, a);
      return {
        ...access(a, Date.now()),
        planId: a.plan_id,
        version: version(a),
        renewal: g.limit,
        cancelAt: a.state?.cancelAt ?? null,
        periodEnd: a.state?.end ?? null,
        cancellationReview: await cancellationReview(a, provider),
        awaitingOperator: await getMembershipUpgradeApproval(db, s),
        pendingAction: g.pendingAction ?? null,
        pendingPlan: change?.proposal.target.planId ?? null,
      };
    },
    async withdrawUpgrade(changeId: string) {
      const { s, a } = await context();
      await db.transaction(async (tx) => {
        const locked = await lockCustomer(tx, s, version(a));
        ready(locked);
        const row = await lookupAction(tx, a, changeId);
        check(
          row.status === "approved" &&
            row.version === version(a) &&
            row.action.kind === "plan" &&
            row.action.quote.kind === "upgrade",
        );
        await tx
          .update(actions)
          .set({ status: "withdrawn" })
          .where(eq(actions.id, row.id));
      });
    },
    async approveRenewal(input: {
      version: string;
      maximum: number;
      currency: string;
    }) {
      const { s } = await context();
      const renewal = { maximum: input.maximum, currency: input.currency };
      validateLimit(renewal);
      return db.transaction(async (tx) => {
        const a = await lockCustomer(tx, s, input.version);
        const g = ready(a),
          st = a.state!;
        check(
          renewal.currency === g.limit.currency &&
            !st.cancelAt &&
            st.end > Date.now() &&
            st.status !== "failed" &&
            !(await collection(tx, a, st.end)),
        );
        const id = crypto.randomUUID();
        await tx
          .insert(actions)
          .values(
            actionData(
              a,
              id,
              { kind: "limit", previous: g.limit, renewal, from: st.end },
              "applied",
            ),
          );
        await tx
          .update(accounts)
          .set({ renewal_guard: { ...g, control: id, limit: renewal } })
          .where(eq(accounts.id, a.id));
        return { renewal, from: st.end };
      });
    },
    async previewPlan(targetPlanId: string) {
      const { s, provider, a } = await context();
      const target = await options.catalog(s, key(targetPlanId));
      check(
        target.planId === targetPlanId &&
          (target.kind !== "upgrade" ||
            eligible(a, Date.now()).end - Date.now() >= 86400000),
      );
      return previewPlan(db, s, target, provider, true);
    },
    async approvePlan(approval: ReturnType<typeof customerQuote>) {
      const { s, a, provider } = await context();
      const quote = await db.transaction(async (tx) => {
        const locked = await lockCustomer(tx, s, version(a));
        const [change] = await tx
          .select()
          .from(changes)
          .where(
            and(
              eq(changes.id, key(approval.changeId)),
              eq(changes.account_id, a.id),
            ),
          )
          .for("update");
        check(
          change && change.status === "quoted" && change.proposal.customerQuote,
        );
        const p = change.proposal,
          q = customerQuote(p);
        const st = eligible(locked, Date.now());
        check(
          p.planId === s.planId &&
            p.revision === a.revision &&
            p.control === ready(locked).control &&
            q.expiresAt > Date.now() &&
            q.planId === approval.planId &&
            q.kind === approval.kind &&
            q.expiresAt === approval.expiresAt &&
            q.effectiveAt === approval.effectiveAt &&
            samePrice(q, approval) &&
            q.renewal.maximum === approval.renewal.maximum &&
            q.renewal.currency === approval.renewal.currency &&
            (q.kind !== "upgrade" || st.end - Date.now() >= 86400000),
        );
        await tx
          .insert(actions)
          .values(
            actionData(a, change.id, { kind: "plan", quote: q }, "approved"),
          )
          .onConflictDoNothing();
        const receipt = await lookupAction(tx, a, change.id);
        check(
          receipt.status === "approved" &&
            receipt.action.kind === "plan" &&
            receipt.version === version(a),
        );
        await tx
          .update(actions)
          .set({ status: "superseded" })
          .where(
            and(
              eq(actions.account_id, a.id),
              eq(actions.status, "approved"),
              ne(actions.id, change.id),
            ),
          );
        return q;
      });
      if (quote.kind === "upgrade")
        return {
          status: "awaiting_operator",
          changeId: quote.changeId,
          expiresAt: quote.expiresAt,
        } as const;
      await confirmMembershipChange(db, s, quote, provider);
      return { status: "scheduled", changeId: quote.changeId } as const;
    },
    async beginCard(input: { version: string; consent: true }) {
      const { a, s, provider } = await context();
      check(
        input.consent === true &&
          input.version === version(a) &&
          a.state &&
          a.state.status !== "cancelled",
      );
      ready(a);
      const actionId = crypto.randomUUID();
      const { clientSecret, setupId } = await watchCommerceProvider(
        "renewals",
        provider,
      ).startMembershipCard(await cardRequest(db, a, actionId));
      await db.transaction(async (tx) => {
        const locked = await lockCustomer(tx, s, input.version, true);
        ready(locked);
        await tx
          .insert(actions)
          .values(
            actionData(
              a,
              actionId,
              { kind: "card", setupId: key(setupId) },
              "created",
            ),
          );
      });
      return { actionId, clientSecret };
    },
    async finishCard(actionId: string) {
      const { s, a, provider } = await context();
      const action = await lookupAction(db, a, actionId);
      check(action.action.kind === "card");
      if (action.status === "applied") return getMembership(db, s);
      if (action.status === "applying")
        return applyAction(db, s, a, action, provider);
      check(
        action.status === "created" &&
          version(a) === action.version &&
          Date.now() - action.created_at.getTime() < 1800000,
      );
      await provider.verifyMembershipCard(
        await cardRequest(db, a, actionId),
        action.action.setupId,
      );
      const { reserved, row } = await db.transaction(async (tx) => {
        const locked = await lockCustomer(tx, s, action.version, true);
        const g = ready(locked);
        const [reserved] = await tx
          .update(accounts)
          .set({ renewal_guard: { ...g, pendingAction: actionId } })
          .where(eq(accounts.id, a.id))
          .returning();
        const [row] = await tx
          .update(actions)
          .set({ status: "applying" })
          .where(and(eq(actions.id, actionId), eq(actions.status, "created")))
          .returning();
        check(reserved && row);
        return { reserved, row };
      });
      return applyAction(db, s, reserved, row, provider);
    },
    cancellation,
    async retryPending(actionId: string) {
      const { s, a, provider } = await context();
      return applyAction(
        db,
        s,
        a,
        await lookupAction(db, a, actionId),
        provider,
      );
    },
  };
}

/** Operator endpoint. Never accept an authorization callback from a customer. */
export async function authorizeMembershipUpgrade(
  db: CommerceDb,
  s: MembershipScope,
  changeId: string,
  provider: MembershipPlanProvider,
  auth: MembershipAuthorization,
) {
  const a = await load(db, s);
  const row = await lookupAction(db, a, changeId);
  check(
    row.action.kind === "plan" &&
      row.action.quote.kind === "upgrade" &&
      row.status === "approved" &&
      row.version === version(a) &&
      row.action.quote.expiresAt > Date.now(),
  );
  return confirmMembershipChange(db, s, row.action.quote, provider, auth);
}
