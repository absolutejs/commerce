import { and, asc, eq, gt, sql } from "drizzle-orm";
import { StorefrontCartError } from "../core/storefront";
import {
  commerceGiftCards as cards,
  commerceGiftCardLedger as ledger,
  commerceGiftCardHolds as holds,
  commerceCheckoutIntents as intents,
} from "./index";
import type { CommerceDb, GiftCard, GiftCardRedemption } from "./queries";

type Scope = { ownerKey: string; currency: string };
type Lookup = Scope & { code: string };
type Intent = typeof intents.$inferSelect;
const invalid = (): never => {
  throw new StorefrontCartError("gift_card_unavailable");
};
function cents(n: number) {
  if (!Number.isSafeInteger(n) || n < 1 || n > 2147483647) invalid();
  return n;
}
function validKey(value: string, max: number) {
  return (
    typeof value === "string" &&
    !!value.trim() &&
    value.trim() === value &&
    value.length <= max &&
    !value.includes("\0")
  );
}
function normalize(input: Lookup) {
  const code =
    typeof input.code === "string" ? input.code.trim().toUpperCase() : "";
  if (
    !validKey(input.ownerKey, 160) ||
    typeof input.currency !== "string" ||
    !/^[A-Z]{3}$/.test(input.currency) ||
    !validKey(code, 40)
  )
    invalid();
  return code;
}
const scoped = (input: Scope) =>
  and(eq(cards.owner_key, input.ownerKey), eq(cards.currency, input.currency));
async function locked(tx: CommerceDb, scope: Scope, id: string) {
  const [row] = await tx
    .select()
    .from(cards)
    .where(and(scoped(scope), eq(cards.id, id)))
    .for("update");
  return row;
}
async function inspect(tx: CommerceDb, card: GiftCard, at: Date) {
  const [journal] = await tx
    .select({
      total: sql<number>`sum(${ledger.delta_cents})`.mapWith(Number),
      valid: sql<boolean>`bool_and(${ledger.owner_key}=${card.owner_key} and ${ledger.currency}=${card.currency})`,
      opened:
        sql<number>`count(*) filter (where ${ledger.operation}='opening')`.mapWith(
          Number,
        ),
    })
    .from(ledger)
    .where(eq(ledger.card_id, card.id));
  const [active] = await tx
    .select({
      held: sql<number>`coalesce(sum(${holds.amount_cents}),0)`.mapWith(Number),
    })
    .from(holds)
    .where(and(eq(holds.card_id, card.id), gt(holds.expires_at, at)));
  if (
    !journal?.valid ||
    journal.opened !== 1 ||
    journal.total !== card.balance_cents ||
    !active ||
    active.held < 0 ||
    active.held > card.balance_cents ||
    card.initial_cents < card.balance_cents
  )
    return null;
  return card.balance_cents - active.held;
}
async function post(
  tx: CommerceDb,
  card: GiftCard,
  operation: string,
  requested: number,
  delta: number,
) {
  const balance = card.balance_cents + delta;
  if (balance < 0 || balance > card.initial_cents) invalid();
  await tx.insert(ledger).values({
    owner_key: card.owner_key!,
    currency: card.currency!,
    card_id: card.id,
    operation,
    requested_cents: requested,
    delta_cents: delta,
    balance_cents: balance,
  });
  await tx
    .update(cards)
    .set({ balance_cents: balance })
    .where(eq(cards.id, card.id));
  return balance;
}
async function open(tx: CommerceDb, card: GiftCard) {
  const balance = card.balance_cents;
  await post(tx, { ...card, balance_cents: 0 }, "opening", balance, balance);
  return card;
}
export async function issueGiftCard(
  db: CommerceDb,
  input: Lookup & { cents: number; recipientEmail?: string | null },
) {
  const code = normalize(input),
    amount = cents(input.cents);
  return db.transaction(async (tx) => {
    const [card] = await tx
      .insert(cards)
      .values({
        code,
        owner_key: input.ownerKey,
        currency: input.currency,
        initial_cents: amount,
        balance_cents: amount,
        recipient_email: input.recipientEmail ?? null,
      })
      .onConflictDoNothing()
      .returning();
    if (!card) return invalid();
    return open(tx, card);
  });
}
export async function assignGiftCard(
  db: CommerceDb,
  input: Lookup & { expectedBalanceCents: number },
) {
  const code = normalize(input);
  return db.transaction(async (tx) => {
    const [old] = await tx
      .select()
      .from(cards)
      .where(eq(cards.code, code))
      .for("update");
    if (
      !old ||
      old.owner_key !== null ||
      old.currency !== null ||
      old.balance_cents !== input.expectedBalanceCents ||
      old.balance_cents < 0 ||
      old.balance_cents > old.initial_cents
    )
      return invalid();
    const [row] = await tx
      .update(cards)
      .set({ owner_key: input.ownerKey, currency: input.currency })
      .where(eq(cards.id, old.id))
      .returning();
    return open(tx, row!);
  });
}
export async function getGiftCard(db: CommerceDb, input: Lookup) {
  const code = normalize(input);
  return db.transaction(async (tx) => {
    const [card] = await tx
      .select()
      .from(cards)
      .where(and(eq(cards.code, code), scoped(input)))
      .for("share");
    if (!card) return null;
    const availableCents = await inspect(tx, card, new Date());
    if (availableCents === null) return invalid();
    return { ...card, availableCents };
  });
}
export async function redeemGiftCard(
  db: CommerceDb,
  input: Lookup & { amountCents: number; idempotencyKey: string },
): Promise<GiftCardRedemption | null> {
  const code = normalize(input),
    requested = cents(input.amountCents);
  if (!validKey(input.idempotencyKey, 200)) invalid();
  const operation = "direct:" + input.idempotencyKey;
  return db.transaction(async (tx) => {
    const [card] = await tx
      .select()
      .from(cards)
      .where(and(eq(cards.code, code), scoped(input)))
      .for("update");
    if (!card) return null;
    const available = await inspect(tx, card, new Date());
    if (available === null) return invalid();
    const [past] = await tx
      .select()
      .from(ledger)
      .where(and(eq(ledger.card_id, card.id), eq(ledger.operation, operation)));
    if (past) {
      if (past.requested_cents !== requested) return invalid();
      return {
        appliedCents: Math.abs(past.delta_cents),
        balanceCents: past.balance_cents,
      };
    }
    const appliedCents = Math.min(available, requested);
    return {
      appliedCents,
      balanceCents: await post(tx, card, operation, requested, -appliedCents),
    };
  });
}

export async function giftIdentity(
  db: CommerceDb,
  input: Lookup & { limitCents?: number },
) {
  const code = normalize(input);
  if (input.limitCents !== undefined) cents(input.limitCents);
  const [row] = await db
    .select({ id: cards.id })
    .from(cards)
    .where(and(eq(cards.code, code), scoped(input)));
  if (!row) return invalid();
  return { cardId: row.id, limitCents: input.limitCents ?? null };
}
const scope = (intent: Intent) => ({
  ownerKey: intent.owner_key,
  currency: intent.quote.currency.toUpperCase(),
});
export async function holdGift(
  tx: CommerceDb,
  intent: Intent,
  request: Awaited<ReturnType<typeof giftIdentity>>,
  now: () => Date,
  holdMs: number,
) {
  const card = await locked(tx, scope(intent), request.cardId);
  if (!card) return invalid();
  const time = now(),
    available = await inspect(tx, card, time);
  const due = intent.quote.discount?.totalCents ?? intent.quote.subtotalCents;
  const appliedCents = Math.min(
    cents(due),
    available ?? 0,
    request.limitCents ?? Infinity,
  );
  if (!appliedCents) return invalid();
  const holdExpiresAt = Math.min(
    time.getTime() + holdMs,
    intent.quote.discount?.holdExpiresAt ?? Infinity,
  );
  await tx
    .update(cards)
    .set({ balance_cents: cards.balance_cents })
    .where(eq(cards.id, card.id));
  await tx.insert(holds).values({
    intent_id: intent.id,
    card_id: card.id,
    amount_cents: appliedCents,
    expires_at: new Date(holdExpiresAt),
  });
  const quote = {
    ...intent.quote,
    giftCard: {
      cardId: card.id,
      appliedCents,
      providerCents: due - appliedCents,
      holdExpiresAt,
    },
  };
  await tx.update(intents).set({ quote }).where(eq(intents.id, intent.id));
  return { ...intent, quote };
}
export async function checkGiftHold(tx: CommerceDb, intent: Intent, at: Date) {
  const gift = intent.quote.giftCard;
  if (!gift) return;
  const [held] = await tx
    .select()
    .from(holds)
    .where(and(eq(holds.intent_id, intent.id), gt(holds.expires_at, at)));
  if (
    !held ||
    held.card_id !== gift.cardId ||
    held.amount_cents !== gift.appliedCents
  )
    throw new StorefrontCartError("gift_card_hold_expired");
}
export async function releaseGift(tx: CommerceDb, intent: Intent) {
  if (intent.quote.giftCard)
    await tx.delete(holds).where(eq(holds.intent_id, intent.id));
}
export async function captureGift(
  tx: CommerceDb,
  intent: Intent,
  now: () => Date,
) {
  const gift = intent.quote.giftCard;
  if (!gift) return true;
  const card = await locked(tx, scope(intent), gift.cardId);
  await releaseGift(tx, intent);
  if (!card) return false;
  const available = await inspect(tx, card, now());
  if (available === null || available < cents(gift.appliedCents)) return false;
  await post(
    tx,
    card,
    "checkout:" + intent.id,
    gift.appliedCents,
    -gift.appliedCents,
  );
  return true;
}
export async function restoreGift(
  tx: CommerceDb,
  intent: Intent,
  actionId: string,
  amount: number,
) {
  const gift = intent.quote.giftCard;
  if (!gift || cents(amount) > gift.appliedCents) return invalid();
  const card = await locked(tx, scope(intent), gift.cardId);
  if (!card || (await inspect(tx, card, new Date())) === null) return invalid();
  const [spent] = await tx
    .select()
    .from(ledger)
    .where(
      and(
        eq(ledger.card_id, card.id),
        eq(ledger.operation, "checkout:" + intent.id),
      ),
    );
  if (!spent || spent.delta_cents !== -gift.appliedCents) return invalid();
  await post(tx, card, "refund:" + actionId, amount, amount);
}

export async function auditGiftCards(
  db: CommerceDb,
  input: { ownerKey: string; after?: string; limit?: number },
) {
  const limit = input.limit ?? 25;
  if (
    !validKey(input.ownerKey, 160) ||
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > 50
  )
    invalid();
  const observedAt = Date.now();
  return db.transaction(async (tx) => {
    const rows = await tx
      .select()
      .from(cards)
      .where(
        and(
          eq(cards.owner_key, input.ownerKey),
          input.after ? gt(cards.id, input.after) : undefined,
        ),
      )
      .orderBy(asc(cards.id))
      .limit(limit + 1)
      .for("share");
    const findings = [];
    for (const row of rows.slice(0, limit))
      findings.push({
        cardId: row.id,
        matched: (await inspect(tx, row, new Date(observedAt))) !== null,
      });
    const next = rows.length > limit ? rows[limit - 1]!.id : null;
    const matched = findings.filter((f) => f.matched).length;
    return {
      findings,
      next,
      evidence: {
        contract: 1,
        package: "@absolutejs/commerce",
        kind: "gift-card-reconciliation",
        observedAt,
        matched,
        conflicts: findings.length - matched,
        complete: !input.after && !next,
      } as const,
    };
  });
}
