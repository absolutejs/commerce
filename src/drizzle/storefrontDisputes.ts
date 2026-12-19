import { and, asc, eq, gt, inArray, sql, type SQLWrapper } from "drizzle-orm";
import type { PaymentDispute } from "../core/payment";
import type { CommerceDb } from "./queries";
import {
  commerceStorefrontCases as cases,
  commerceStorefrontOrders as orders,
  commerceStorefrontOrderActions as actions,
  commerceStorefrontCaseEvents as events,
  commerceStorefrontCaseEscalations as escalations,
} from "./index";
import { auditLimit, auditPage, type BalancePage } from "./balanceAudit";
import { reverseReward, restoreDisputeReward } from "./loyalty";
import {
  StorefrontAftercareError,
  emitStorefrontCaseEvent,
} from "./storefrontAftercare";

type Order = typeof orders.$inferSelect;
type Case = typeof cases.$inferSelect;
export type DisputeAccounting = {
  amountCents: number;
  currency: string;
  paymentId: string;
  installationId: string;
  state: "active" | "review" | "lost" | "won" | "cleared";
  lossCents: number;
  confirmed: boolean;
};
type Target = {
  withdrawPendingRefundId?: string;
  ownerKey: string;
  caseId: string;
  operatorId: string;
  expectedStatus: string;
  expectedAmountCents: number;
  netLossCents: number;
};
export type DisputeReader = (input: {
  ownerKey: string;
  installationId: string;
  providerDisputeId: string;
}) => Promise<PaymentDispute>;
function invalid(): never {
  throw new StorefrontAftercareError("case_identity_conflict");
}
const good = (s: string) =>
  typeof s === "string" &&
  s.length > 0 &&
  s.trim() === s &&
  s.length <= 200 &&
  !s.includes("\0");
const clear = (s: string) => ["won", "prevented", "warning_closed"].includes(s);
const final = (s: string) => clear(s) || s === "lost" || s === "closed";
export const evidenceOpen = (c: Case, now: Date) =>
  c.kind === "dispute" &&
  !!c.provider_case_id &&
  c.dispute?.state === "active" &&
  ["needs_response", "warning_needs_response"].includes(
    c.provider_status ?? "",
  ) &&
  (!c.due_at || c.due_at > now);

// Missing snapshots (including legacy cases) are blocked until verified.
export const undisputed = (orderId: SQLWrapper, refund = false) => {
  // Bun SQL can wrap a portable JSON parameter as a JSON string.
  const fields = sql`(case when jsonb_typeof(d.dispute)='string' then (d.dispute#>>'{}')::jsonb else d.dispute end)`;
  return sql`not exists (select 1 from ${cases} d where d.order_id=${orderId} and d.kind='dispute' and not coalesce((${fields}->>'state' in ('won','cleared') or (${refund} and ${fields}->>'state'='lost' and ${fields}->>'confirmed'='true')),false))`;
};
export async function exposure(tx: CommerceDb, orderId: string) {
  const rows = await tx
    .select()
    .from(cases)
    .where(and(eq(cases.order_id, orderId), eq(cases.kind, "dispute")));
  const blocked = rows.filter(
    (c) => !c.dispute || !["won", "cleared"].includes(c.dispute.state),
  );
  return {
    loss: rows.reduce((n, c) => n + (c.dispute?.lossCents ?? 0), 0),
    held: !!blocked.length,
    refundHeld: blocked.some(
      (c) => c.dispute?.state !== "lost" || !c.dispute.confirmed,
    ),
  };
}
async function parent(tx: CommerceDb, owner: string, id: string) {
  const [o] = await tx
    .update(orders)
    .set({ updated_at: orders.updated_at })
    .where(and(eq(orders.id, id), eq(orders.owner_key, owner)))
    .returning();
  if (!o || !o.provider_payment_id) invalid();
  return o;
}
async function finances(tx: CommerceDb, o: Order) {
  const records = await tx
    .select()
    .from(actions)
    .where(eq(actions.order_id, o.id));
  const completed = records.filter((a) => a.status === "complete");
  const [exchange] = await tx
    .select({ id: cases.id })
    .from(cases)
    .where(
      and(
        eq(cases.order_id, o.id),
        eq(cases.kind, "exchange"),
        inArray(cases.status, ["approved", "resolved"]),
      ),
    );
  const paid = completed.reduce(
    (n, a) => n + (a.provider_cents ?? o.amount_cents),
    0,
  );
  return {
    cash: o.amount_cents - paid,
    refunded: paid + completed.reduce((n, a) => n + (a.credit_cents ?? 0), 0),
    pending: records.find(
      (a) =>
        a.type === "post_delivery_refund" &&
        a.status === "pending" &&
        a.attempts === 0,
    ),
    overlap: !!exchange || records.length > 0,
    processing: records.some((a) => a.status === "processing"),
  };
}
function snapshot(o: Order, d: PaymentDispute) {
  if (
    !good(d.providerDisputeId) ||
    d.providerDisputeId.length > 192 ||
    !good(d.providerPaymentId) ||
    o.provider_payment_id !== d.providerPaymentId ||
    !good(d.status) ||
    d.status.length > 80 ||
    !Number.isSafeInteger(d.amountCents) ||
    d.amountCents <= 0 ||
    d.currency !== o.currency.toUpperCase()
  )
    invalid();
  const due = d.evidenceDueAt == null ? null : new Date(d.evidenceDueAt);
  if (due && !Number.isFinite(due.getTime())) invalid();
  return {
    due,
    data: {
      paymentId: d.providerPaymentId,
      installationId: o.installation_id,
      currency: d.currency,
      amountCents: d.amountCents,
    },
  };
}
async function resolveAlerts(tx: CommerceDb, id: string) {
  const now = new Date();
  await tx
    .update(escalations)
    .set({
      lease_expires_at: null,
      next_promotion_at: null,
      resolved_at: now,
      status: "resolved",
      updated_at: now,
      worker_id: null,
    })
    .where(
      and(
        eq(escalations.case_id, id),
        inArray(escalations.status, ["open", "promoted"]),
      ),
    );
}
export async function recordStorefrontDispute(
  db: CommerceDb,
  input: {
    dispute: PaymentDispute;
    eventId: string;
    orderId: string;
    ownerKey: string;
  },
) {
  return db.transaction(async (tx) => {
    const d = input.dispute,
      o = await parent(tx, input.ownerKey, input.orderId);
    const { data, due } = snapshot(o, d);
    if (!good(input.eventId)) invalid();
    const [prior] = await tx
      .select()
      .from(cases)
      .where(
        and(
          eq(cases.owner_key, o.owner_key),
          eq(cases.kind, "dispute"),
          eq(cases.provider_case_id, d.providerDisputeId),
        ),
      )
      .for("update");
    const old = prior?.dispute;
    const eventKey = "provider:" + input.eventId;
    if (prior) {
      if (
        prior.order_id !== o.id ||
        (old &&
          (old.amountCents !== d.amountCents ||
            old.currency !== data.currency ||
            old.installationId !== o.installation_id ||
            old.paymentId !== o.provider_payment_id))
      )
        invalid();
      const [duplicate] = await tx
        .select({ id: events.id })
        .from(events)
        .where(
          and(eq(events.case_id, prior.id), eq(events.event_key, eventKey)),
        );
      if (duplicate) return prior;
    }
    const previous = prior?.provider_status ?? "";
    const late = previous === "lost" && d.status === "won";
    const rank = (s: string) =>
      [
        "warning_needs_response",
        "warning_under_review",
        "warning_closed",
        "needs_response",
        "under_review",
      ].indexOf(s);
    if (
      prior &&
      !late &&
      (previous === "won" ||
        previous === "lost" ||
        previous === "prevented" ||
        ((!final(d.status) || d.status === "warning_closed") &&
          rank(previous) > rank(d.status)))
    )
      return prior;
    const terminal = final(d.status);
    const financial: DisputeAccounting = {
      ...data,
      state:
        d.status === "won"
          ? "won"
          : clear(d.status)
            ? "cleared"
            : terminal
              ? "review"
              : "active",
      lossCents: old?.lossCents ?? 0,
      confirmed: false,
    };
    if (late || (prior && !old) || old?.state === "review")
      financial.state = "review";
    const now = new Date();
    const values = {
      provider_status: late ? "lost" : d.status,
      status: terminal
        ? "resolved"
        : d.status.includes("review")
          ? "under_review"
          : "awaiting_merchant",
      due_at: terminal
        ? null
        : prior?.due_at && (!due || prior.due_at < due)
          ? prior.due_at
          : due,
      closed_at: terminal ? now : null,
      updated_at: now,
      dispute: financial,
    };
    let current = prior;
    if (!current) {
      const [created] = await tx
        .insert(cases)
        .values({
          ...values,
          idempotency_key: "dispute:" + d.providerDisputeId,
          kind: "dispute",
          order_id: o.id,
          owner_key: o.owner_key,
          provider_case_id: d.providerDisputeId,
          reason: d.reason,
          requested_by: "payment-provider",
          subject: ("Payment dispute: " + d.reason).slice(0, 240),
        })
        .returning();
      if (!created) invalid();
      current = created;
    }
    if (d.status === "lost" && (!prior || (old && old.state === "active"))) {
      const f = await finances(tx, o),
        x = await exposure(tx, o.id);
      if (!f.overlap && !x.loss && d.amountCents <= f.cash) {
        financial.state = "lost";
        financial.lossCents = d.amountCents;
        await reverseReward(
          tx,
          o,
          "dispute:" + current.id,
          d.amountCents,
          d.amountCents,
        );
      }
    }
    const [result] = await tx
      .update(cases)
      .set(values)
      .where(eq(cases.id, current.id))
      .returning();
    if (!result) invalid();
    await emitStorefrontCaseEvent(tx, {
      caseId: current.id,
      eventKey,
      kind: prior ? "dispute_updated" : "dispute_opened",
      orderId: o.id,
      ownerKey: o.owner_key,
      payload: {
        amountCents: data.amountCents,
        currency: data.currency,
        providerStatus: d.status,
      },
    });
    if (terminal) await resolveAlerts(tx, current.id);
    return result;
  });
}
export function disputeOperations(
  db: CommerceDb,
  enabled: boolean,
  read?: DisputeReader,
) {
  return {
    reviewDispute: async (t: Target) => {
      if (
        !enabled ||
        !read ||
        !good(t.operatorId) ||
        !Number.isSafeInteger(t.netLossCents) ||
        t.netLossCents < 0
      )
        invalid();
      const [before] = await db
        .select()
        .from(cases)
        .where(
          and(
            eq(cases.owner_key, t.ownerKey),
            eq(cases.id, t.caseId),
            eq(cases.kind, "dispute"),
          ),
        );
      if (!before?.provider_case_id) invalid();
      const [order] = await db
        .select()
        .from(orders)
        .where(
          and(eq(orders.owner_key, t.ownerKey), eq(orders.id, before.order_id)),
        );
      if (!order) invalid();
      const start = Date.now();
      const d = await read({
        ownerKey: order.owner_key,
        installationId: order.installation_id,
        providerDisputeId: before.provider_case_id,
      });
      if (
        !d ||
        d.providerDisputeId !== before.provider_case_id ||
        d.status !== t.expectedStatus ||
        d.amountCents !== t.expectedAmountCents ||
        t.netLossCents > d.amountCents ||
        (d.status !== "lost" && t.netLossCents !== 0)
      )
        invalid();
      return db.transaction(async (tx) => {
        const o = await parent(tx, t.ownerKey, before.order_id);
        const [c] = await tx
          .select()
          .from(cases)
          .where(eq(cases.id, before.id))
          .for("update");
        if (
          !c ||
          c.owner_key !== o.owner_key ||
          c.order_id !== o.id ||
          c.provider_case_id !== d.providerDisputeId ||
          o.installation_id !== order.installation_id ||
          Date.now() - start > 60000
        )
          invalid();
        const old = c.dispute;
        const { data, due } = snapshot(o, d);
        if (
          old &&
          (old.amountCents !== d.amountCents ||
            old.paymentId !== data.paymentId ||
            old.installationId !== data.installationId ||
            old.currency !== data.currency)
        )
          invalid();
        if (
          old?.confirmed &&
          c.provider_status === d.status &&
          old.state !== "review" &&
          final(d.status)
        ) {
          if (old.lossCents !== t.netLossCents) invalid();
          return c;
        }
        if (
          c.updated_at.getTime() !== before.updated_at.getTime() ||
          c.provider_status !== before.provider_status ||
          (c.provider_status === "won" && d.status !== "won") ||
          (c.provider_status === "lost" && !["lost", "won"].includes(d.status))
        )
          invalid();
        if (
          d.status !== "lost" &&
          !clear(d.status) &&
          ![
            "needs_response",
            "under_review",
            "warning_needs_response",
            "warning_under_review",
          ].includes(d.status)
        )
          invalid();
        const f = await finances(tx, o),
          x = await exposure(tx, o.id),
          prior = old?.lossCents ?? 0;
        if (f.processing || x.loss - prior + t.netLossCents > f.cash) invalid();
        if (prior && d.status === "lost" && prior !== t.netLossCents) invalid();
        // Never resize or reissue a payment that may already have reached a provider.
        if (
          d.status === "lost" &&
          f.pending &&
          (f.pending.provider_cents ?? o.amount_cents) >
            f.cash - x.loss + prior - t.netLossCents
        ) {
          const pending = f.pending;
          if (
            !pending.case_id ||
            pending.id !== t.withdrawPendingRefundId ||
            pending.payment_refund ||
            pending.phase !== "requested"
          )
            invalid();
          const [retired] = await tx
            .update(actions)
            .set({ status: "withdrawn", case_id: null, updated_at: new Date() })
            .where(
              and(
                eq(actions.id, pending.id),
                eq(actions.status, "pending"),
                eq(actions.attempts, 0),
              ),
            )
            .returning();
          if (!retired) invalid();
          await emitStorefrontCaseEvent(tx, {
            ownerKey: o.owner_key,
            orderId: o.id,
            caseId: pending.case_id,
            kind: "refund_withdrawn",
            eventKey: "withdraw:" + pending.id,
            payload: {
              operatorId: t.operatorId,
              actionId: pending.id,
              disputeCaseId: c.id,
            },
          });
        } else if (t.withdrawPendingRefundId !== undefined) invalid();
        if (t.netLossCents > prior)
          await reverseReward(
            tx,
            o,
            "dispute:" + c.id,
            f.refunded + x.loss + t.netLossCents,
            t.netLossCents,
          );
        if (prior && d.status === "won")
          await restoreDisputeReward(
            tx,
            o,
            c.id,
            f.refunded + x.loss,
            prior,
            t.operatorId,
          );
        const terminal = final(d.status),
          now = new Date();
        const state =
          d.status === "lost"
            ? "lost"
            : d.status === "won"
              ? "won"
              : clear(d.status)
                ? "cleared"
                : "active";
        const [updated] = await tx
          .update(cases)
          .set({
            provider_status: d.status,
            status: terminal
              ? "resolved"
              : d.status.includes("review")
                ? "under_review"
                : "awaiting_merchant",
            due_at: terminal ? null : due,
            closed_at: terminal ? now : null,
            updated_at: now,
            dispute: {
              ...data,
              state,
              lossCents: t.netLossCents,
              confirmed: terminal,
            },
          })
          .where(eq(cases.id, c.id))
          .returning();
        if (!updated) invalid();
        await emitStorefrontCaseEvent(tx, {
          ownerKey: o.owner_key,
          orderId: o.id,
          caseId: c.id,
          eventKey: "review:" + d.status + ":" + now.getTime(),
          kind: "dispute_reviewed",
          payload: {
            operatorId: t.operatorId,
            providerStatus: d.status,
            netLossCents: t.netLossCents,
          },
        });
        if (terminal) await resolveAlerts(tx, c.id);
        return updated;
      });
    },
    auditDisputes: async (s: BalancePage) => {
      if (!enabled) invalid();
      const limit = auditLimit(s),
        at = Date.now();
      const rows = await db
        .select()
        .from(cases)
        .where(
          and(
            eq(cases.owner_key, s.ownerKey),
            eq(cases.kind, "dispute"),
            s.after ? gt(cases.id, s.after) : undefined,
          ),
        )
        .orderBy(asc(cases.id))
        .limit(limit + 1);
      const findings = rows.slice(0, limit).map((c) => {
        const a = c.dispute;
        const issue = !a
          ? "legacy"
          : a.state === "review" || (a.state === "lost" && !a.confirmed)
            ? "review"
            : a.state === "active"
              ? c.due_at && c.due_at.getTime() <= at
                ? "overdue"
                : "active"
              : null;
        return { caseId: c.id, issue, matched: issue === null };
      });
      return auditPage(
        "dispute-reconciliation",
        at,
        findings,
        rows,
        limit,
        s.after,
      );
    },
  };
}
