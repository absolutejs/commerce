import { and, eq, gt } from "drizzle-orm";
import {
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
  provider: string;
  subscriptionId: string;
  providerCustomerId: string;
  priceId: string;
  legacyEmail?: string;
  allowance?: number;
  graceMs?: number;
};
export type MembershipProof = {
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
  paid: boolean;
};
export type MembershipCredit = {
  kind: "subscription";
  membershipId: string;
  revision: number;
  periodId: string;
  periodEnd: string;
  allowance: number;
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
export async function bindMembership(db: CommerceDb, s: MembershipBinding) {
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
  return db.transaction(async (tx) => {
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
      start: old?.start ?? 0,
      end: old?.end ?? 0,
      invoiceId: old?.invoiceId ?? null,
      paid: old?.paid ?? false,
      status: "cancelled",
      cancelAt: now,
    };
  if (p.status === "failed")
    return {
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
        st.end + (st.status === "failed" && st.paid ? a.grace_ms : 0),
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
  if (!a.allowance || !st?.paid) return null;
  return {
    kind: "subscription",
    membershipId: a.id,
    revision: a.revision,
    periodId: new Date(st.start).toISOString(),
    periodEnd: new Date(st.end).toISOString(),
    allowance: a.allowance,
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
  const proof = await services.readSubscription(
    a.subscription_id,
    a.installation_id,
    a.provider,
  );
  await db.transaction(async (tx) => {
    const [locked] = await tx
      .select()
      .from(accounts)
      .where(eq(accounts.id, a.id))
      .for("update");
    check(locked);
    const state = transition(locked, proof, Date.now());
    if (
      locked.state &&
      Object.entries(state).every(
        ([k, v]) => locked.state![k as keyof MembershipState] === v,
      )
    )
      return;
    check(locked.revision === a.revision);
    if (state.paid && state.status !== "cancelled")
      check(state.cancelAt === null || state.cancelAt >= state.end);
    if (state.invoiceId && state.invoiceId !== locked.state?.invoiceId)
      await tx.insert(invoices).values({
        account_id: a.id,
        installation_id: a.installation_id,
        invoice_id: state.invoiceId,
        period_start: state.start,
        period_end: state.end,
      });
    const next = { ...locked, state };
    const changed =
      JSON.stringify(credit(next)) !== JSON.stringify(credit(locked));
    const pending =
      (changed && !!credit(next)) ||
      (!!credit(next) && locked.synced_revision !== locked.revision);
    await tx
      .update(accounts)
      .set({
        state,
        revision: a.revision + 1,
        ...(pending ? {} : { synced_revision: a.revision + 1 }),
      })
      .where(eq(accounts.id, a.id));
  });
  if (services.applyCredit)
    await syncMembershipCredit(db, s, services.applyCredit);
  return getMembership(db, s);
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
      const current = transition(
        a,
        await services.readSubscription(
          a.subscription_id,
          a.installation_id,
          a.provider,
        ),
        now,
      );
      matched =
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
  const id = await services.verifySubscriptionEvent(payload, signature);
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
