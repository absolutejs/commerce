import { exposure } from "./storefrontDisputes";
import { auditLimit, auditPage, type BalancePage } from "./balanceAudit";
import { gt } from "drizzle-orm";
import { isDeepStrictEqual } from "node:util";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import type {
  ReturnLine,
  ReturnClaim,
  InspectionLine,
} from "../core/aftercare";
import { apportionedCents } from "../core/checkoutQuote";
import {
  resolveStorefrontCart,
  type PublishedStorefront,
  type StorefrontCartLineInput,
} from "../core/storefront";
import {
  commerceCheckoutIntents as intents,
  commerceStorefrontCases as cases,
  commerceStorefrontOrders as orders,
  commerceProductVariants as variants,
  commerceGiftCards as cards,
} from "./index";
import { issueGiftCard } from "./giftCards";
import { takeInventory } from "./storefrontInventory";
import type { CommerceDb } from "./queries";
import {
  emitStorefrontCaseEvent,
  StorefrontAftercareError,
} from "./storefrontAftercare";

type Order = typeof orders.$inferSelect;
type Case = typeof cases.$inferSelect;
type Target = { ownerKey: string; caseId: string; operatorId: string };
function invalid(): never {
  throw new StorefrontAftercareError("case_transition_invalid");
}
function key(v: string) {
  if (
    typeof v !== "string" ||
    !v.trim() ||
    v !== v.trim() ||
    v.length > 160 ||
    v.includes("\0")
  )
    invalid();
  return v;
}
export const merchandise = (kind: string) =>
  kind === "return" || kind === "exchange";
export async function lockReturnOrder(
  db: CommerceDb,
  ownerKey: string,
  id: string,
) {
  // Version the parent row to force stale repeatable-read transactions to retry.
  const [o] = await db
    .update(orders)
    .set({ updated_at: orders.updated_at })
    .where(and(eq(orders.owner_key, ownerKey), eq(orders.id, id)))
    .returning();
  if (!o) invalid();
  return o;
}
function normalize(lines: ReturnLine[] | undefined) {
  if (!Array.isArray(lines) || !lines.length || lines.length > 100) invalid();
  const result = lines
    .map((l) => {
      if (
        !l ||
        !Number.isInteger(l.lineIndex) ||
        l.lineIndex < 0 ||
        !Number.isInteger(l.quantity) ||
        l.quantity <= 0 ||
        l.quantity > 1000
      )
        invalid();
      return { lineIndex: l.lineIndex, quantity: l.quantity };
    })
    .sort((a, b) => a.lineIndex - b.lineIndex);
  if (new Set(result.map((l) => l.lineIndex)).size !== result.length) invalid();
  return result;
}
export function sameClaim(c: Case, lines?: ReturnLine[]) {
  if (!merchandise(c.kind)) return lines === undefined;
  return (
    !!c.claim &&
    JSON.stringify(normalize(c.claim.lines)) ===
      JSON.stringify(normalize(lines))
  );
}
export async function allocateClaim(
  tx: CommerceDb,
  o: Order,
  requested: ReturnLine[] | undefined,
  migration?: Case,
): Promise<ReturnClaim> {
  if (
    o.status !== "fulfilled" &&
    !(migration?.status === "resolved" && o.status === "refunded")
  )
    invalid();

  const existing = await tx
    .select()
    .from(cases)
    .where(
      and(
        eq(cases.order_id, o.id),
        inArray(cases.kind, ["return", "exchange"]),
      ),
    );
  const used = new Map<number, Set<number>>();
  for (const c of existing) {
    if (
      c.id === migration?.id ||
      c.status === "rejected" ||
      c.status === "closed"
    )
      continue;
    if (!c.claim) {
      if (migration) continue;
      invalid();
    }
    for (const l of c.claim.lines) {
      const taken = used.get(l.lineIndex) ?? new Set<number>();
      for (const unit of l.units) taken.add(unit);
      used.set(l.lineIndex, taken);
    }
  }
  const total = o.amount_cents + o.gift_card_cents;
  const gross = o.lines.reduce((n, l) => n + l.amountCents, 0);
  if (!Number.isSafeInteger(gross) || gross < total || total < 0 || gross <= 0)
    invalid();
  let valueCents = 0;
  const lines = normalize(requested).map((l) => {
    const line = o.lines[l.lineIndex];
    if (!line || l.quantity > line.quantity || line.quantity > 1000) invalid();
    const prior = o.lines
      .slice(0, l.lineIndex)
      .reduce((n, x) => n + x.amountCents, 0);
    const net =
      apportionedCents(prior + line.amountCents, total, gross) -
      apportionedCents(prior, total, gross);
    const units: number[] = [];
    for (let i = 0; i < line.quantity && units.length < l.quantity; i++) {
      if (used.get(l.lineIndex)?.has(i)) continue;
      units.push(i);
      valueCents +=
        Math.floor(net / line.quantity) +
        (i >= line.quantity - (net % line.quantity) ? 1 : 0);
    }
    if (units.length !== l.quantity) invalid();
    return { ...l, units };
  });
  return { lines, valueCents };
}
async function stock(
  tx: CommerceDb,
  items: { variantId: string; quantity: number }[],
  now: () => Date,
) {
  if (!items.length) return;
  const rows = await tx
    .select()
    .from(variants)
    .where(
      inArray(
        variants.id,
        items.map((i) => i.variantId),
      ),
    )
    .orderBy(asc(variants.id))
    .for("update");
  for (const item of items) {
    const v = rows.find((r) => r.id === item.variantId);
    if (
      !v ||
      v.inventory_policy !== "deny" ||
      v.inventory_quantity === null ||
      v.inventory_quantity < 0
    )
      invalid();
    await tx
      .update(variants)
      .set({
        inventory_quantity: sql`${variants.inventory_quantity} + ${item.quantity}`,
        updated_at: now(),
      })
      .where(eq(variants.id, v.id));
  }
}
export type ExchangePaymentReader = (input: {
  ownerKey: string;
  caseId: string;
  paymentId: string;
  installationId: string;
}) => Promise<{
  ownerKey: string;
  caseId: string;
  paymentId: string;
  installationId: string;
  currency: string;
  amountCents: number;
  status: string;
}>;
export function returnOperations(
  db: CommerceDb,
  enabled: boolean,
  now: () => Date,
  read?: ExchangePaymentReader,
) {
  function guard(t: Target) {
    if (!enabled) throw new StorefrontAftercareError("aftercare_disabled");
    key(t.operatorId);
    key(t.ownerKey);
    key(t.caseId);
  }
  async function find(t: Target) {
    guard(t);
    const [entry] = await db
      .select()
      .from(cases)
      .where(and(eq(cases.owner_key, t.ownerKey), eq(cases.id, t.caseId)));
    if (!entry || !merchandise(entry.kind)) invalid();
    return entry;
  }
  async function change(
    t: Target,
    kind: string,
    run: (
      tx: CommerceDb,
      c: Case,
      o: Order,
    ) => Promise<Partial<typeof cases.$inferInsert> | null>,
  ) {
    const entry = await find(t);
    return db.transaction(async (tx) => {
      const o = await lockReturnOrder(tx, t.ownerKey, entry.order_id);
      const [c] = await tx
        .select()
        .from(cases)
        .where(
          and(
            eq(cases.id, t.caseId),
            eq(cases.owner_key, t.ownerKey),
            eq(cases.order_id, o.id),
          ),
        )
        .for("update");
      if (!c) invalid();
      if (
        c.kind === "exchange" &&
        c.status !== "resolved" &&
        kind !== "claim_assigned" &&
        (await exposure(tx, o.id)).held
      )
        invalid();
      const update = await run(tx, c, o);
      if (!update) return c;
      const [result] = await tx
        .update(cases)
        .set({ ...update, updated_at: now() })
        .where(eq(cases.id, c.id))
        .returning();
      if (!result) invalid();
      await emitStorefrontCaseEvent(tx, {
        ownerKey: t.ownerKey,
        caseId: c.id,
        orderId: o.id,
        kind,
        eventKey: kind,
        payload: { operatorId: t.operatorId },
      });
      return result;
    });
  }
  return {
    auditReturns: async (s: BalancePage & { staleAfterMs?: number }) => {
      if (!enabled) throw new StorefrontAftercareError("aftercare_disabled");
      const limit = auditLimit(s),
        observedAt = now().getTime(),
        age = s.staleAfterMs ?? 7 * 86400000;
      if (!Number.isSafeInteger(age) || age < 1) invalid();
      const rows = await db
        .select()
        .from(cases)
        .where(
          and(
            eq(cases.owner_key, s.ownerKey),
            inArray(cases.kind, ["return", "exchange"]),
            s.after ? gt(cases.id, s.after) : undefined,
          ),
        )
        .orderBy(asc(cases.id))
        .limit(limit + 1);
      const findings = rows.slice(0, limit).map((c) => {
        const active = !["rejected", "closed"].includes(c.status);
        const problem = !active
          ? null
          : !c.claim
            ? "unassigned"
            : c.status === "approved" &&
                c.kind === "exchange" &&
                !c.claim.exchange
              ? "missing_exchange"
              : c.status === "approved" &&
                  observedAt - c.updated_at.getTime() >= age
                ? "stale_approval"
                : c.status === "resolved" &&
                    c.claim.exchange &&
                    (!c.exchange_reference ||
                      !c.claim.inspection ||
                      (c.claim.exchange.differenceCents < 0 &&
                        !c.exchange_card_id) ||
                      (c.claim.exchange.differenceCents > 0 &&
                        !c.exchange_payment_id))
                  ? "incomplete_exchange"
                  : null;
        return { caseId: c.id, problem, matched: !problem };
      });
      return auditPage(
        "return-reconciliation",
        observedAt,
        findings,
        rows,
        limit,
        s.after,
      );
    },
    cancelReturn: (t: Target) =>
      change(t, "return_cancelled", async (_tx, c) => {
        if (c.kind !== "return" || !c.claim || c.claim.inspection) invalid();
        if (c.status === "closed") return null;
        if (c.status !== "approved") invalid();
        return { status: "closed", closed_at: now() };
      }),
    assignReturn: (t: Target & { lines: ReturnLine[] }) =>
      change(t, "claim_assigned", async (tx, c, o) => {
        if (c.claim) {
          if (!sameClaim(c, t.lines)) invalid();
          return null;
        }
        if (["closed", "rejected"].includes(c.status)) invalid();
        return {
          claim: await allocateClaim(tx, o, t.lines, c),
          status: c.status === "approved" ? "awaiting_merchant" : c.status,
          resolution: c.status === "approved" ? null : c.resolution,
        };
      }),
    approveExchange: (
      t: Target & {
        storefront: PublishedStorefront;
        lines: StorefrontCartLineInput[];
      },
    ) =>
      change(t, "exchange_reserved", async (tx, c, o) => {
        if (
          c.kind !== "exchange" ||
          !c.claim ||
          t.storefront.catalog.ownerKey !== o.owner_key ||
          t.storefront.catalog.id !== o.catalog_id ||
          t.storefront.catalog.currency.toUpperCase() !==
            o.currency.toUpperCase()
        )
          invalid();
        const replacement = resolveStorefrontCart(t.storefront, t.lines);
        if (c.claim.exchange) {
          if (
            c.status === "closed" ||
            !isDeepStrictEqual(
              c.claim.exchange.replacement,
              JSON.parse(JSON.stringify(replacement)),
            )
          )
            invalid();
          return null;
        }
        const n = c.claim.lines.reduce((s, l) => s + l.quantity, 0);
        if (
          o.status !== "fulfilled" ||
          ![
            "open",
            "awaiting_merchant",
            "awaiting_customer",
            "under_review",
          ].includes(c.status) ||
          replacement.subtotalCents > 2147483647 ||
          replacement.lines.reduce((s, l) => s + l.quantity, 0) !== n
        )
          invalid();
        if (
          replacement.inventory?.length &&
          !(await takeInventory(tx, replacement.inventory, now))
        )
          invalid();
        return {
          status: "approved",
          claim: {
            ...c.claim,
            exchange: {
              replacement,
              differenceCents: replacement.subtotalCents - c.claim.valueCents,
              operatorId: t.operatorId,
            },
          },
        };
      }),
    cancelExchange: (t: Target) =>
      change(t, "exchange_cancelled", async (tx, c) => {
        const ex = c.claim?.exchange;
        if (!ex || c.claim?.inspection) invalid();
        if (c.status === "closed") return null;
        if (c.status !== "approved") invalid();
        await stock(tx, ex.replacement.inventory ?? [], now);
        return { status: "closed", closed_at: now() };
      }),
    inspectReturn: (t: Target & { lines: InspectionLine[] }) =>
      change(t, "items_inspected", async (tx, c, o) => {
        if (
          !c.claim ||
          !Array.isArray(t.lines) ||
          t.lines.length !== c.claim.lines.length
        )
          invalid();
        const lines = t.lines
          .map((l) => {
            if (
              !l ||
              typeof l.restock !== "boolean" ||
              !Number.isInteger(l.lineIndex)
            )
              invalid();
            return { lineIndex: l.lineIndex, restock: l.restock };
          })
          .sort((a, b) => a.lineIndex - b.lineIndex);
        const inspection = { lines, operatorId: t.operatorId };
        if (c.claim.inspection) {
          if (!isDeepStrictEqual(inspection, c.claim.inspection)) invalid();
          return null;
        }
        if (
          c.status !== "approved" ||
          o.status !== "fulfilled" ||
          (c.kind === "exchange" && !c.claim.exchange)
        )
          invalid();
        const [intent] = await tx
          .select()
          .from(intents)
          .where(
            and(
              eq(intents.id, o.intent_id),
              eq(intents.owner_key, o.owner_key),
            ),
          );
        const items = [];
        for (const [i, l] of c.claim.lines.entries()) {
          if (lines[i]?.lineIndex !== l.lineIndex) invalid();
          if (!lines[i]!.restock) continue;
          const variantId = o.lines[l.lineIndex]?.variantId;
          if (
            !variantId ||
            !intent?.quote.inventory?.some(
              (r) => r.variantId === variantId && r.quantity >= l.quantity,
            )
          )
            invalid();
          items.push({ variantId, quantity: l.quantity });
        }
        await stock(tx, items, now);
        return {
          claim: { ...c.claim, inspection },
          ...(c.kind === "return" && !c.claim.valueCents
            ? {
                status: "resolved",
                closed_at: now(),
                resolution: {
                  kind: "information" as const,
                  note: "No refundable value",
                },
              }
            : {}),
        };
      }),
    completeExchange: async (
      t: Target & { replacementReference: string; paymentId?: string },
    ) => {
      const before = await find(t);
      key(t.replacementReference);
      if (
        before.kind !== "exchange" ||
        !before.claim?.inspection ||
        !before.claim.exchange
      )
        invalid();
      const delta = before.claim.exchange.differenceCents;
      if (delta > 0 !== (t.paymentId !== undefined)) invalid();
      if (delta > 0 && before.status !== "resolved") {
        if (!read || !t.paymentId) invalid();
        const [o] = await db
          .select()
          .from(orders)
          .where(
            and(
              eq(orders.id, before.order_id),
              eq(orders.owner_key, t.ownerKey),
            ),
          );
        if (!o) invalid();
        const receipt = await read({
          ownerKey: o.owner_key,
          caseId: before.id,
          paymentId: key(t.paymentId),
          installationId: o.installation_id,
        });
        if (
          !receipt ||
          receipt.status !== "paid" ||
          receipt.ownerKey !== o.owner_key ||
          receipt.caseId !== before.id ||
          receipt.installationId !== o.installation_id ||
          receipt.currency !== o.currency.toUpperCase() ||
          receipt.amountCents !== delta ||
          receipt.paymentId !== t.paymentId ||
          receipt.paymentId === o.provider_payment_id
        )
          invalid();
      }
      const entry = await change(t, "exchange_completed", async (tx, c, o) => {
        if (c.status === "resolved") {
          if (
            c.exchange_reference !== t.replacementReference ||
            c.exchange_payment_id !== (t.paymentId ?? null)
          )
            invalid();
          return null;
        }
        if (
          c.status !== "approved" ||
          o.status !== "fulfilled" ||
          !c.claim?.inspection ||
          c.claim.exchange?.differenceCents !== delta
        )
          invalid();
        const card =
          delta < 0
            ? await issueGiftCard(tx, {
                ownerKey: o.owner_key,
                currency: o.currency.toUpperCase(),
                code: crypto.randomUUID(),
                cents: -delta,
              })
            : null;
        return {
          status: "resolved",
          closed_at: now(),
          exchange_card_id: card?.id,
          exchange_payment_id: t.paymentId,
          exchange_reference: t.replacementReference,
          resolution: {
            kind: "exchange",
            replacementReference: t.replacementReference,
            note: "Exchange settled",
          },
        };
      });
      const [credit] = entry.exchange_card_id
        ? await db
            .select()
            .from(cards)
            .where(
              and(
                eq(cards.id, entry.exchange_card_id),
                eq(cards.owner_key, t.ownerKey),
              ),
            )
        : [];
      return { entry, credit: credit ?? null };
    },
  };
}
