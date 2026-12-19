import { and, asc, eq, gt, inArray, lte, ne, sql } from "drizzle-orm";
import {
  commerceProductVariants as variants,
  commerceInventoryReservations as holds,
  type commerceCheckoutIntents,
} from "./index";
import type { CommerceDb } from "./queries";
import { StorefrontCartError } from "../core/storefront";

type Intent = typeof commerceCheckoutIntents.$inferSelect;

// Called inside the intent transaction. All storefronts sharing a variant share
// its stock. Lock in database order, then read holds in a fresh statement.
type Demand = NonNullable<Intent["quote"]["inventory"]>;
async function allocation(
  db: CommerceDb,
  demand: Demand,
  now: () => Date,
  excludeIntent?: string,
) {
  const ids = demand.map((line) => line.variantId);
  const rows = await db
    .select({
      id: variants.id,
      available: variants.available,
      policy: variants.inventory_policy,
      quantity: variants.inventory_quantity,
    })
    .from(variants)
    .where(inArray(variants.id, ids))
    .orderBy(asc(variants.id))
    .for("update");
  const timestamp = now();
  const taken = await db
    .select({
      id: holds.variant_id,
      units: sql<number>`sum(${holds.quantity})`.mapWith(Number),
    })
    .from(holds)
    .where(
      and(
        inArray(holds.variant_id, ids),
        excludeIntent ? ne(holds.intent_id, excludeIntent) : undefined,
        gt(holds.expires_at, timestamp),
      ),
    )
    .groupBy(holds.variant_id);
  const other = new Map(taken.map((row) => [row.id, row.units]));
  const requested = new Map(
    demand.map((line) => [line.variantId, line.quantity]),
  );
  const enough =
    rows.length === ids.length &&
    rows.every((row) => {
      const units = requested.get(row.id)!;
      return (
        row.available &&
        row.policy === "deny" &&
        Number.isSafeInteger(units) &&
        units > 0 &&
        (row.quantity ?? 0) >= units + (other.get(row.id) ?? 0)
      );
    });
  return { enough, timestamp, ids };
}

export async function reserveInventory(
  db: CommerceDb,
  intent: Intent,
  now: () => Date,
  holdMs: number,
) {
  if (!intent.quote.inventory?.length) return;
  const { enough, timestamp, ids } = await allocation(
    db,
    intent.quote.inventory,
    now,
    intent.id,
  );
  if (!enough) throw new StorefrontCartError("variant_unavailable");
  // Write a row version so a concurrent repeatable-read snapshot must retry.
  await db
    .update(variants)
    .set({ updated_at: variants.updated_at })
    .where(inArray(variants.id, ids));
  await db
    .delete(holds)
    .where(
      and(inArray(holds.variant_id, ids), lte(holds.expires_at, timestamp)),
    );
  const expires_at = new Date(
    Math.min(
      timestamp.getTime() + holdMs,
      intent.quote.discount?.holdExpiresAt ?? Infinity,
      intent.quote.giftCard?.holdExpiresAt ?? Infinity,
    ),
  );
  await db.insert(holds).values(
    intent.quote.inventory.map((line) => ({
      intent_id: intent.id,
      variant_id: line.variantId,
      quantity: line.quantity,
      expires_at,
    })),
  );
}

export async function activeHold(db: CommerceDb, intent: Intent, now: Date) {
  const demand = intent.quote.inventory;
  if (!demand?.length) return true;
  const rows = await db
    .select()
    .from(holds)
    .where(and(eq(holds.intent_id, intent.id), gt(holds.expires_at, now)));
  return (
    rows.length === demand.length &&
    demand.every((item) =>
      rows.some(
        (row) =>
          row.variant_id === item.variantId && row.quantity === item.quantity,
      ),
    )
  );
}

export async function releaseInventory(db: CommerceDb, intent: Intent) {
  if (intent.quote.inventory?.length)
    await db.delete(holds).where(eq(holds.intent_id, intent.id));
}

export async function settleInventory(
  db: CommerceDb,
  intent: Intent,
  now: () => Date,
) {
  if (!intent.quote.inventory?.length) return true;
  const allocated = await takeInventory(
    db,
    intent.quote.inventory,
    now,
    intent.id,
  );
  await releaseInventory(db, intent);
  return allocated;
}
// Exchange approvals and checkout share the same row locks and availability calculation.
export async function takeInventory(
  db: CommerceDb,
  demand: Demand,
  now: () => Date,
  excludeIntent?: string,
) {
  const { enough } = await allocation(db, demand, now, excludeIntent);
  if (!enough) return false;
  for (const item of demand) {
    await db
      .update(variants)
      .set({
        inventory_quantity: sql`${variants.inventory_quantity} - ${item.quantity}`,
        updated_at: now(),
      })
      .where(eq(variants.id, item.variantId));
  }
  return true;
}
