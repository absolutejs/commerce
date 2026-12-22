import { and, asc, desc, eq, gt, isNull, sql } from "drizzle-orm";
import {
  commerceLoyaltyAccounts as accounts,
  commerceLoyaltyLedger as ledger,
  commerceLoyalty as legacy,
  commerceGiftCards as cards,
  commerceCheckoutIntents as intents,
  type commerceStorefrontOrders,
} from "./index";
import type { CommerceDb } from "./queries";
import { issueGiftCard } from "./giftCards";
import { auditLimit, auditPage, type BalancePage } from "./balanceAudit";

type Scope = { ownerKey: string; currency: string };
type Customer = Scope & { customerId: string };
type Account = typeof accounts.$inferSelect;
type Order = typeof commerceStorefrontOrders.$inferSelect;
type Snapshot = NonNullable<typeof intents.$inferSelect.loyalty>;
export type LoyaltyReward = Omit<Snapshot, "accountId"> & {
  customerId: string;
};
function reject(): never {
  throw Error("Invalid or unavailable loyalty operation");
}
function key(value: string, max = 200) {
  if (
    typeof value !== "string" ||
    !value.trim() ||
    value !== value.trim() ||
    value.length > max ||
    value.includes("\0")
  )
    reject();
  return value;
}
function count(n: number, min = 1, max = 2147483647) {
  if (!Number.isSafeInteger(n) || n < min || n > max) reject();
  return n;
}
function scope(s: Scope) {
  if (!/^[A-Z]{3}$/.test(key(s.currency, 3))) reject();
  return and(
    eq(accounts.owner_key, key(s.ownerKey, 160)),
    eq(accounts.currency, s.currency),
  );
}
function customer(c: Customer) {
  return and(scope(c), eq(accounts.customer_id, key(c.customerId)));
}
export async function getLoyalty(db: CommerceDb, c: Customer) {
  return (await db.select().from(accounts).where(customer(c)))[0] ?? null;
}
export function listLoyalty(db: CommerceDb, c: Scope & { limit?: number }) {
  return db
    .select()
    .from(accounts)
    .where(scope(c))
    .orderBy(desc(accounts.points), asc(accounts.id))
    .limit(count(c.limit ?? 50, 1, 100));
}
async function lock(db: CommerceDb, where: ReturnType<typeof customer>) {
  const [row] = await db.select().from(accounts).where(where).for("update");
  if (!row) reject();
  return row;
}
async function inspect(db: CommerceDb, a: Account) {
  const [s] = await db
    .select({
      total: sql<number>`sum(${ledger.delta})`.mapWith(Number),
      opened:
        sql<number>`count(*) filter(where ${ledger.operation}='opening')`.mapWith(
          Number,
        ),
      pending:
        sql<number>`count(*) filter(where ${ledger.shortfall}>0 and ${ledger.resolution} is null)`.mapWith(
          Number,
        ),
    })
    .from(ledger)
    .where(eq(ledger.account_id, a.id));
  return {
    matched:
      s?.opened === 1 &&
      s.total === a.points &&
      a.points >= 0 &&
      Number.isSafeInteger(a.points),
    pending: !!s?.pending,
  };
}
async function post(
  tx: CommerceDb,
  a: Account,
  operation: string,
  delta: number,
  extra: Partial<
    Pick<
      typeof ledger.$inferInsert,
      "card_id" | "credit_cents" | "order_id" | "shortfall"
    >
  > = {},
) {
  const points = count(a.points + delta, 0, Number.MAX_SAFE_INTEGER);
  await tx
    .insert(ledger)
    .values({ account_id: a.id, operation, delta, ...extra });
  await tx.update(accounts).set({ points }).where(eq(accounts.id, a.id));
}
function code(v: string) {
  return key(key(v, 20).toUpperCase(), 20);
}
export async function ensureLoyalty(
  db: CommerceDb,
  c: Customer & { referralCode: string; referredBy?: string },
) {
  return db.transaction(async (tx) => {
    const where = customer(c),
      own = code(c.referralCode);
    let ref: Account | undefined;
    if (c.referredBy !== undefined) {
      const target = code(c.referredBy);
      if (target === own) reject();
      [ref] = await tx
        .select()
        .from(accounts)
        .where(and(scope(c), eq(accounts.referral_code, target)));
      if (
        !ref ||
        ref.customer_id === c.customerId ||
        ref.customer_id.startsWith("held:")
      )
        reject();
    }
    const [created] = await tx
      .insert(accounts)
      .values({
        owner_key: c.ownerKey,
        currency: c.currency,
        customer_id: c.customerId,
        referral_code: own,
        referrer_id: ref?.id,
      })
      // Concurrent retries can encounter either unique index first.
      // Resolve only by verified customer below, never by referral code.
      .onConflictDoNothing()
      .returning();
    if (created) {
      await post(tx, created, "opening", 0);
      return created;
    }
    const prior = await lock(tx, where);
    if (ref && prior.referrer_id !== ref.id) reject();
    return prior;
  });
}
// Legacy rows stay read-only. Never infer identity or referral eligibility from email.
export async function assignLoyalty(
  db: CommerceDb,
  c: Customer & {
    legacyEmail: string;
    expectedPoints: number;
    referralCode: string;
  },
) {
  customer(c);
  return db.transaction(async (tx) => {
    const [old] = await tx
      .select()
      .from(legacy)
      .where(eq(legacy.email, key(c.legacyEmail, 320)))
      .for("update");
    if (!old || old.points !== count(c.expectedPoints, 0)) reject();
    const [a] = await tx
      .insert(accounts)
      .values({
        owner_key: c.ownerKey,
        currency: c.currency,
        customer_id: c.customerId,
        legacy_email: old.email,
        referral_code: code(c.referralCode),
      })
      .onConflictDoNothing()
      .returning();
    if (!a) reject();
    await post(tx, a, "opening", old.points);
    return { ...a, points: old.points };
  });
}
export async function redeemLoyalty(
  db: CommerceDb,
  c: Customer & {
    idempotencyKey: string;
    points: number;
    creditCents: number;
    /** A code the customer can type; random when omitted. Globally unique. */
    code?: string;
    recipientEmail?: string | null;
  },
) {
  const operation = "redeem:" + key(c.idempotencyKey),
    points = count(c.points),
    cents = count(c.creditCents);
  return db.transaction(async (tx) => {
    const a = await lock(tx, customer(c));
    const [prior] = await tx
      .select()
      .from(ledger)
      .where(and(eq(ledger.account_id, a.id), eq(ledger.operation, operation)));
    if (prior) {
      if (
        prior.delta !== -points ||
        prior.credit_cents !== cents ||
        !prior.card_id
      )
        reject();
      const [card] = await tx
        .select()
        .from(cards)
        .where(
          and(
            eq(cards.id, prior.card_id),
            eq(cards.owner_key, c.ownerKey),
            eq(cards.currency, c.currency),
          ),
        );
      if (!card || card.initial_cents !== cents) reject();
      return card;
    }
    const state = await inspect(tx, a);
    if (!state.matched || state.pending || a.points < points) reject();
    const card = await issueGiftCard(tx, {
      ownerKey: c.ownerKey,
      currency: c.currency,
      code: c.code ?? crypto.randomUUID(),
      cents,
      recipientEmail: c.recipientEmail ?? null,
    });
    await post(tx, a, operation, -points, {
      card_id: card.id,
      credit_cents: cents,
    });
    return card;
  });
}
export async function snapshotReward(
  db: CommerceDb,
  s: Scope,
  r: LoyaltyReward,
): Promise<Snapshot> {
  const a = await getLoyalty(db, { ...s, customerId: r.customerId });
  if (!a) reject();
  return {
    accountId: a.id,
    pointsPerUnit: count(r.pointsPerUnit, 1, 1000000),
    unitCents: count(r.unitCents),
    referralPoints: count(r.referralPoints, 0),
  };
}
const earned = (r: Snapshot, cents: number) =>
  Math.floor(cents / r.unitCents) * r.pointsPerUnit;
// A referrer must predate the referred account. Always lock child before parent.
async function participants(tx: CommerceDb, o: Order, r: Snapshot) {
  const s = scope({
    ownerKey: o.owner_key,
    currency: o.currency.toUpperCase(),
  });
  const account = await lock(tx, and(s, eq(accounts.id, r.accountId)));
  const parent =
    account.referrer_id &&
    r.referralPoints &&
    (!account.first_order_id || account.first_order_id === o.id)
      ? await lock(tx, and(s, eq(accounts.id, account.referrer_id)))
      : null;
  return { account, parent };
}
export async function award(tx: CommerceDb, o: Order, r: Snapshot | null) {
  const total = o.amount_cents + o.gift_card_cents;
  if (!r || !total) return;
  const { account, parent } = await participants(tx, o, r);
  const taken = await firstOrderTaken(tx, account);
  await post(tx, account, "earn:" + o.id, earned(r, total), { order_id: o.id });
  if (!taken) {
    await tx
      .update(accounts)
      .set({ first_order_id: o.id })
      .where(eq(accounts.id, account.id));
    if (parent)
      await post(tx, parent, "referral:" + o.id, r.referralPoints, {
        order_id: o.id,
      });
  }
}
const FIRST_ORDER = "first-order:";
// Whether this account's one referral-eligible order is already settled,
// through Commerce checkout or a host-recorded order.
async function firstOrderTaken(tx: CommerceDb, a: Account) {
  if (a.first_order_id) return true;
  const [marker] = await tx
    .select({ id: ledger.id })
    .from(ledger)
    .where(
      and(
        eq(ledger.account_id, a.id),
        sql`${ledger.operation} like ${FIRST_ORDER + "%"}`,
      ),
    );
  return !!marker;
}
export type HostOrderReward = {
  /** The host's stable reference for the paid order: retries reuse it. */
  orderRef: string;
  /** What the customer paid for the order, in minor units. */
  spendCents: number;
  unitCents: number;
  pointsPerUnit: number;
  /** Points for the referrer on the account's first order; 0 when the host
   *  rewards referrals another way. */
  referralPoints?: number;
};
/**
 * Points for an order the host records and settles itself, outside Commerce
 * checkout. Retrying with the same order reference returns the first result.
 * The account's first such order consumes referral eligibility once, across
 * host and Commerce orders; `referrer` says who referred them, so a host that
 * rewards referrals with store credit can issue it exactly when
 * `firstOrder` is true and `replayed` is false.
 */
export async function awardLoyalty(
  db: CommerceDb,
  c: Customer & HostOrderReward,
) {
  const ref = key(c.orderRef, 200),
    unit = count(c.unitCents),
    per = count(c.pointsPerUnit, 1, 1000000),
    bonus = count(c.referralPoints ?? 0, 0),
    spend = count(c.spendCents, 0, Number.MAX_SAFE_INTEGER);
  return db.transaction(async (tx) => {
    const account = await lock(tx, customer(c));
    const earnOp = "earn:host:" + ref;
    const [prior] = await tx
      .select()
      .from(ledger)
      .where(
        and(eq(ledger.account_id, account.id), eq(ledger.operation, earnOp)),
      );
    const referrerOf = async () => {
      if (!account.referrer_id) return null;
      const [parent] = await tx
        .select()
        .from(accounts)
        .where(and(scope(c), eq(accounts.id, account.referrer_id)));
      return parent
        ? { customerId: parent.customer_id, referralCode: parent.referral_code }
        : null;
    };
    if (prior) {
      const [marker] = await tx
        .select({ id: ledger.id })
        .from(ledger)
        .where(
          and(
            eq(ledger.account_id, account.id),
            eq(ledger.operation, FIRST_ORDER + ref),
          ),
        );
      return {
        points: prior.delta,
        firstOrder: !!marker,
        referrer: marker ? await referrerOf() : null,
        replayed: true,
      };
    }
    const points = Math.floor(spend / unit) * per;
    const taken = await firstOrderTaken(tx, account);
    await post(tx, account, earnOp, points);
    if (taken)
      return { points, firstOrder: false, referrer: null, replayed: false };
    const current = await lock(tx, customer(c));
    await post(tx, current, FIRST_ORDER + ref, 0);
    const referrer = await referrerOf();
    if (referrer && bonus) {
      // Child before parent, as everywhere else.
      const parent = await lock(
        tx,
        and(scope(c), eq(accounts.id, account.referrer_id!)),
      );
      await post(tx, parent, "referral:host:" + ref, bonus);
    }
    return { points, firstOrder: true, referrer, replayed: false };
  });
}
export async function reverseReward(
  tx: CommerceDb,
  o: Order,
  actionId: string,
  refunded: number,
  current: number,
) {
  const [intent] = await tx
    .select({ reward: intents.loyalty })
    .from(intents)
    .where(
      and(eq(intents.id, o.intent_id), eq(intents.owner_key, o.owner_key)),
    );
  const r = intent?.reward;
  if (!r) return;
  const [entry] = await tx
    .select()
    .from(ledger)
    .where(
      and(
        eq(ledger.account_id, r.accountId),
        eq(ledger.operation, "earn:" + o.id),
      ),
    );
  if (!entry) return; // cancelled during payment review, before fulfillment was queued
  const { account, parent } = await participants(tx, o, r);
  const remaining = o.amount_cents + o.gift_card_cents - refunded;
  async function reverse(a: Account, n: number) {
    if (!n) return;
    const debit = Math.min(n, a.points);
    await post(tx, a, "refund:" + actionId, -debit, {
      order_id: o.id,
      shortfall: n - debit,
    });
  }
  await reverse(account, earned(r, remaining + current) - earned(r, remaining));
  if (parent && !remaining) await reverse(parent, r.referralPoints);
}
const pending = () => and(gt(ledger.shortfall, 0), isNull(ledger.resolution));
export async function reviewLoyalty(db: CommerceDb, s: BalancePage) {
  return db
    .select({
      id: ledger.id,
      customerId: accounts.customer_id,
      currency: accounts.currency,
      orderId: ledger.order_id,
      shortfall: ledger.shortfall,
    })
    .from(ledger)
    .innerJoin(accounts, eq(accounts.id, ledger.account_id))
    .where(
      and(
        eq(accounts.owner_key, s.ownerKey),
        pending(),
        s.after ? gt(ledger.id, s.after) : undefined,
      ),
    )
    .orderBy(asc(ledger.id))
    .limit(auditLimit(s));
}
export async function resolveLoyaltyReview(
  db: CommerceDb,
  c: Customer & {
    reviewId: string;
    operatorId: string;
    resolution: "recover" | "waive";
    expectedShortfall: number;
  },
) {
  return db.transaction(async (tx) => {
    const a = await lock(tx, customer(c));
    const [row] = await tx
      .select()
      .from(ledger)
      .where(
        and(eq(ledger.account_id, a.id), eq(ledger.id, c.reviewId), pending()),
      )
      .for("update");
    if (
      !row ||
      row.shortfall !==
        count(c.expectedShortfall, 1, Number.MAX_SAFE_INTEGER) ||
      !(await inspect(tx, a)).matched
    )
      reject();
    if (c.resolution === "recover")
      await post(tx, a, "recover:" + row.id, -row.shortfall, {
        order_id: row.order_id,
      });
    else if (c.resolution !== "waive") reject();
    await tx
      .update(ledger)
      .set({
        resolution: c.resolution,
        operator_id: key(c.operatorId, 160),
        resolved_at: new Date(),
      })
      .where(eq(ledger.id, row.id));
  });
}
export async function auditLoyalty(db: CommerceDb, s: BalancePage) {
  const limit = auditLimit(s),
    at = Date.now();
  return db.transaction(async (tx) => {
    const rows = await tx
      .select()
      .from(accounts)
      .where(
        and(
          eq(accounts.owner_key, s.ownerKey),
          s.after ? gt(accounts.id, s.after) : undefined,
        ),
      )
      .orderBy(asc(accounts.id))
      .limit(limit + 1)
      .for("share");
    const findings = [];
    for (const a of rows.slice(0, limit)) {
      const state = await inspect(tx, a);
      findings.push({
        accountId: a.id,
        pending: state.pending,
        matched: state.matched && !state.pending,
      });
    }
    return auditPage(
      "loyalty-reconciliation",
      at,
      findings,
      rows,
      limit,
      s.after,
    );
  });
}

// Restore the change in entitlement only. Uncollected points cancel debt,
// recovered points were actually debited, and waived debt must never mint points.
export async function restoreDisputeReward(
  tx: CommerceDb,
  o: Order,
  caseId: string,
  priorReversed: number,
  won: number,
  operatorId: string,
) {
  const [intent] = await tx
    .select({ reward: intents.loyalty })
    .from(intents)
    .where(
      and(eq(intents.id, o.intent_id), eq(intents.owner_key, o.owner_key)),
    );
  const r = intent?.reward;
  if (!r) return;
  const [original] = await tx
    .select()
    .from(ledger)
    .where(
      and(
        eq(ledger.account_id, r.accountId),
        eq(ledger.operation, "earn:" + o.id),
      ),
    );
  if (!original) return;
  const { account, parent } = await participants(tx, o, r);
  const remaining = o.amount_cents + o.gift_card_cents - priorReversed;
  async function restore(a: Account, n: number) {
    if (!n) return;
    const entries = await tx
      .select()
      .from(ledger)
      .where(and(eq(ledger.order_id, o.id), eq(ledger.account_id, a.id)))
      .for("update");
    const loss = "refund:dispute:" + caseId;
    const debts = entries
      .filter(
        (e) =>
          (e.operation.startsWith("refund:dispute:") ||
            e.operation.startsWith("refund:overlap:")) &&
          e.shortfall > 0 &&
          (!e.resolution || e.resolution === "waive"),
      )
      .sort(
        (x, y) =>
          Number(y.operation === loss) - Number(x.operation === loss) ||
          y.created_at.getTime() - x.created_at.getTime(),
      );
    let credit = n;
    for (const e of debts) {
      if (!credit) break;
      const offset = Math.min(credit, e.shortfall);
      credit -= offset;
      await tx
        .update(ledger)
        .set(
          offset === e.shortfall
            ? {
                resolution: "won",
                operator_id: operatorId,
                resolved_at: new Date(),
              }
            : { shortfall: e.shortfall - offset },
        )
        .where(eq(ledger.id, e.id));
    }
    const debited = -entries
      .filter((e) => /^(refund|recover|win):/.test(e.operation))
      .reduce((sum, e) => sum + e.delta, 0);
    if (credit > debited) reject();
    await post(tx, a, "win:" + caseId, credit, { order_id: o.id });
  }
  await restore(account, earned(r, remaining + won) - earned(r, remaining));
  if (!remaining && parent) await restore(parent, r.referralPoints);
}

// ---- Counter rewards ----
// A shop counter identifies a customer by the rewards card on their phone, or
// by the phone number or email they give. Points for someone without an
// account are held on that contact until they sign in with it. Spending is
// only ever done for an account the host has proven: a scanned card, or a
// code the customer confirmed.

export type LoyaltyContact = { email: string } | { phone: string };
const HELD = "held:";
/** The account that holds points for a contact with no customer account. */
export function heldCustomerId(contact: LoyaltyContact) {
  if ("email" in contact) {
    const email = key(contact.email, 320).toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) reject();
    return HELD + "email:" + email;
  }
  const digits = key(contact.phone, 40).replace(/\D/g, "");
  if (digits.length < 7 || digits.length > 15) reject();
  return HELD + "phone:" + digits;
}
const CARD_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
function cardCode() {
  // 16 characters of Crockford base32: 80 bits, too many to guess.
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, (b) => CARD_ALPHABET[b & 31]).join("");
}
function randomReferral() {
  return "H" + cardCode().slice(0, 11);
}
/**
 * The account's private rewards card code, created on first use. Show it as a
 * barcode; a scan of it is proof the customer is present.
 */
export async function loyaltyCard(db: CommerceDb, c: Customer) {
  if (key(c.customerId).startsWith(HELD)) reject();
  return db.transaction(async (tx) => {
    const a = await lock(tx, customer(c));
    if (a.card_code) return a.card_code;
    const card = cardCode();
    await tx
      .update(accounts)
      .set({ card_code: card })
      .where(eq(accounts.id, a.id));
    return card;
  });
}
/** A new card code: the old one stops working at once (a lost phone). */
export async function rotateLoyaltyCard(db: CommerceDb, c: Customer) {
  if (key(c.customerId).startsWith(HELD)) reject();
  return db.transaction(async (tx) => {
    const a = await lock(tx, customer(c));
    const card = cardCode();
    await tx
      .update(accounts)
      .set({ card_code: card })
      .where(eq(accounts.id, a.id));
    return card;
  });
}
/** The account a scanned card belongs to, or null. */
export async function findLoyaltyByCard(
  db: CommerceDb,
  s: Scope & { cardCode: string },
) {
  const card = key(s.cardCode, 32).toUpperCase();
  return (
    (
      await db
        .select()
        .from(accounts)
        .where(and(scope(s), eq(accounts.card_code, card)))
    )[0] ?? null
  );
}
/** Points held for a contact who has no account yet, or null. */
export function getHeldLoyalty(db: CommerceDb, s: Scope & LoyaltyContact) {
  return getLoyalty(db, { ...s, customerId: heldCustomerId(s) });
}
/**
 * Points for a counter sale to someone with no account: held on their phone
 * or email. Retries with the same order reference earn once.
 */
export async function awardHeldLoyalty(
  db: CommerceDb,
  c: Scope & LoyaltyContact & HostOrderReward,
) {
  const held = { ...c, customerId: heldCustomerId(c) };
  if (!(await getLoyalty(db, held)))
    await ensureLoyalty(db, { ...held, referralCode: randomReferral() });
  const result = await awardLoyalty(db, { ...held, referralPoints: 0 });
  return { points: result.points, replayed: result.replayed };
}
/**
 * Moves points held on a contact into the customer's account. Only call it
 * once the customer has proven the contact is theirs: a verified sign-in
 * email, or staff matching the phone to a scanned card. Moving nothing is
 * not an error.
 */
export async function claimHeldLoyalty(
  db: CommerceDb,
  c: Customer & { contact: LoyaltyContact },
) {
  if (key(c.customerId).startsWith(HELD)) reject();
  const heldId = heldCustomerId(c.contact);
  return db.transaction(async (tx) => {
    const [target] = await tx.select().from(accounts).where(customer(c));
    const [held] = await tx
      .select()
      .from(accounts)
      .where(customer({ ...c, customerId: heldId }));
    if (!target) reject();
    if (!held) return { moved: 0 };
    // Lock in id order so two claims can never wait on each other.
    const [first, second] = [target, held].sort((x, y) =>
      x.id < y.id ? -1 : 1,
    );
    const a = await lock(tx, and(scope(c), eq(accounts.id, first!.id)));
    const b = await lock(tx, and(scope(c), eq(accounts.id, second!.id)));
    const [to, from] = a.id === target.id ? [a, b] : [b, a];
    if (!from.points) return { moved: 0 };
    const [fromState, toState] = [
      await inspect(tx, from),
      await inspect(tx, to),
    ];
    if (!fromState.matched || fromState.pending || !toState.matched) reject();
    const moved = from.points,
      move = crypto.randomUUID();
    await post(tx, from, "claim-out:" + move, -moved);
    await post(tx, to, "claim-in:" + move, moved);
    return { moved };
  });
}
/**
 * Points taken off a sale at the counter, as money off that sale. Retrying
 * with the same key returns the first result. The host must have proven the
 * customer: findLoyaltyByCard, or a code the customer confirmed.
 */
export async function spendLoyalty(
  db: CommerceDb,
  c: Customer & { idempotencyKey: string; points: number; creditCents: number },
) {
  if (key(c.customerId).startsWith(HELD)) reject();
  const operation = "spend:" + key(c.idempotencyKey),
    points = count(c.points),
    cents = count(c.creditCents);
  return db.transaction(async (tx) => {
    const a = await lock(tx, customer(c));
    const [prior] = await tx
      .select()
      .from(ledger)
      .where(and(eq(ledger.account_id, a.id), eq(ledger.operation, operation)));
    if (prior) {
      if (prior.delta !== -points || prior.credit_cents !== cents) reject();
      return { points, creditCents: cents, balance: a.points, replayed: true };
    }
    const state = await inspect(tx, a);
    if (!state.matched || state.pending || a.points < points) reject();
    await post(tx, a, operation, -points, { credit_cents: cents });
    return {
      points,
      creditCents: cents,
      balance: a.points - points,
      replayed: false,
    };
  });
}
/** Gives back points spent on a sale that was voided. Retries are safe. */
export async function restoreLoyaltySpend(
  db: CommerceDb,
  c: Customer & { idempotencyKey: string },
) {
  const spent = "spend:" + key(c.idempotencyKey),
    undo = "unspend:" + c.idempotencyKey;
  return db.transaction(async (tx) => {
    const a = await lock(tx, customer(c));
    const rows = await tx
      .select()
      .from(ledger)
      .where(eq(ledger.account_id, a.id));
    const spend = rows.find((r) => r.operation === spent);
    if (!spend) reject();
    const points = -spend.delta;
    if (rows.some((r) => r.operation === undo))
      return { points, balance: a.points, replayed: true };
    await post(tx, a, undo, points);
    return { points, balance: a.points + points, replayed: false };
  });
}
