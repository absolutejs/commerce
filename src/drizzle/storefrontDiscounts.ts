import { and, eq, gt, isNull, ne, sql, count } from "drizzle-orm";
import { discountAmountCents, isDiscountValid } from "../core/discounts";
import { StorefrontCartError } from "../core/storefront";
import {
  commerceDiscounts as codes,
  commerceDiscountRedemptions as uses,
  commerceCheckoutIntents as intents,
} from "./index";
import type { CommerceDb } from "./queries";

type Intent = typeof intents.$inferSelect;

// Lock order throughout checkout and settlement is intent, code, variants.
// Check pending capacity in a separate statement after acquiring the code.
async function capacity(
  tx: CommerceDb,
  intent: Intent,
  code: string,
  now: () => Date,
) {
  const [row] = await tx
    .select()
    .from(codes)
    .where(
      and(
        eq(codes.code, code),
        eq(codes.owner_key, intent.owner_key),
        eq(codes.currency, intent.quote.currency.toUpperCase()),
      ),
    )
    .for("update");
  if (
    !row ||
    !/^[A-Z]{3}$/.test(row.currency ?? "") ||
    row.used_count >= 2147483647
  )
    return;
  const timestamp = now();
  const offer = {
    code,
    percentOff: row.percent_off,
    amountOff: row.amount_off,
    active: row.active,
    maxUses: row.max_uses,
    usedCount: row.used_count,
    expiresAt: row.expires_at?.getTime() ?? null,
  };
  if (!isDiscountValid(offer, timestamp.getTime())) return;
  if (offer.maxUses !== null) {
    const [held] = await tx
      .select({ n: count() })
      .from(uses)
      .where(
        and(
          eq(uses.campaign_id, row.campaign_id),
          isNull(uses.redeemed_at),
          gt(uses.expires_at, timestamp),
          ne(uses.intent_id, intent.id),
        ),
      );
    if (!held || offer.usedCount + held.n >= offer.maxUses) return;
  }
  const discountCents = discountAmountCents(offer, intent.quote.subtotalCents);
  if (!discountCents || intent.quote.subtotalCents > 2147483647) return;
  const discount = {
    code,
    campaignId: row.campaign_id,
    percentOff: offer.percentOff,
    amountOff: offer.amountOff,
    discountCents,
    totalCents: intent.quote.subtotalCents - discountCents,
  };
  return { discount, timestamp, expiresAt: offer.expiresAt };
}

export async function reserveDiscount(
  tx: CommerceDb,
  intent: Intent,
  code: string,
  now: () => Date,
  holdMs: number,
) {
  const offer = await capacity(tx, intent, code, now);
  if (!offer) throw new StorefrontCartError("discount_unavailable");
  const { discount, timestamp, expiresAt } = offer;
  // Force stale repeatable-read snapshots of the same campaign to retry.
  await tx
    .update(codes)
    .set({ used_count: codes.used_count })
    .where(eq(codes.code, code));
  const expires_at = new Date(
    Math.min(expiresAt ?? Infinity, timestamp.getTime() + holdMs),
  );
  await tx.insert(uses).values({
    intent_id: intent.id,
    code,
    campaign_id: discount.campaignId,
    owner_key: intent.owner_key,
    currency: intent.quote.currency.toUpperCase(),
    discount_cents: discount.discountCents,
    expires_at,
  });
  const quote = {
    ...intent.quote,
    discount: { ...discount, holdExpiresAt: expires_at.getTime() },
  };
  await tx.update(intents).set({ quote }).where(eq(intents.id, intent.id));
  return { ...intent, quote };
}

export async function checkDiscountHold(
  db: CommerceDb,
  intent: Intent,
  now: Date,
) {
  if (!intent.quote.discount) return;
  const [row] = await db
    .select({ id: uses.intent_id })
    .from(uses)
    .where(
      and(
        eq(uses.intent_id, intent.id),
        isNull(uses.redeemed_at),
        gt(uses.expires_at, now),
      ),
    );
  if (!row) throw new StorefrontCartError("discount_hold_expired");
}

export async function releaseDiscount(
  tx: CommerceDb,
  intent: Intent,
  now: Date,
) {
  if (intent.quote.discount)
    await tx
      .update(uses)
      .set({ expires_at: now })
      .where(
        and(
          eq(uses.intent_id, intent.id),
          isNull(uses.redeemed_at),
          gt(uses.expires_at, now),
        ),
      );
}

export async function redeemDiscount(
  tx: CommerceDb,
  intent: Intent,
  now: () => Date,
) {
  const expected = intent.quote.discount;
  if (!expected) return true;
  const offer = await capacity(tx, intent, expected.code, now);
  if (
    !offer ||
    offer.discount.campaignId !== expected.campaignId ||
    offer.discount.percentOff !== expected.percentOff ||
    offer.discount.amountOff !== expected.amountOff ||
    offer.discount.totalCents !== expected.totalCents ||
    offer.discount.discountCents !== expected.discountCents
  ) {
    await releaseDiscount(tx, intent, now());
    return false;
  }
  const [redeemed] = await tx
    .update(uses)
    .set({ redeemed_at: offer.timestamp })
    .where(
      and(
        eq(uses.intent_id, intent.id),
        eq(uses.owner_key, intent.owner_key),
        eq(uses.campaign_id, expected.campaignId),
        eq(uses.code, expected.code),
        eq(uses.discount_cents, expected.discountCents),
        eq(uses.currency, intent.quote.currency.toUpperCase()),
        isNull(uses.redeemed_at),
      ),
    )
    .returning({ id: uses.intent_id });
  if (!redeemed) return false;
  await tx
    .update(codes)
    .set({ used_count: sql`${codes.used_count}+1` })
    .where(eq(codes.code, expected.code));
  return true;
}
