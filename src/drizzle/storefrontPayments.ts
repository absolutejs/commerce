import {
  recordCommerceFailure,
  recordCommerceSuccess,
  watchCommerceProvider,
} from "../healthLog";
import { exposure } from "./storefrontDisputes";
import { award, snapshotReward, type LoyaltyReward } from "./loyalty";
import {
  reserveDiscount,
  releaseDiscount,
  redeemDiscount,
  checkDiscountHold,
} from "./storefrontDiscounts";
import { StorefrontCartError } from "../core/storefront";
import {
  giftIdentity,
  holdGift,
  checkGiftHold,
  releaseGift,
  captureGift,
} from "./giftCards";
import { checkoutQuote, providerTotal } from "../core/checkoutQuote";
import {
  activeHold,
  reserveInventory,
  releaseInventory,
  settleInventory,
} from "./storefrontInventory";
import { createHash } from "node:crypto";
import type {
  CheckoutSession,
  PaymentProvider,
  PaymentWebhookEndpoint,
  PaymentWebhookEndpointManager,
  PaymentWebhookEvent,
  WebhookEvent,
} from "../core/payment";
import type {
  PublishedStorefront,
  StorefrontCartLineInput,
} from "../core/storefront";
import { resolveStorefrontCart } from "../core/storefront";
import {
  and,
  asc,
  count,
  desc,
  eq,
  gte,
  inArray,
  isNotNull,
  isNull,
  lte,
  or,
  gt,
  sql,
} from "drizzle-orm";
import type { CommerceDb } from "./queries";
import {
  commerceCheckoutIntents,
  commercePaymentEvents,
  commercePaymentInstallations,
  commercePaymentWebhookConnectionEvents,
  commercePaymentWebhookConnections,
  commercePaymentWebhookReceipts,
  commerceStorefrontFulfillmentJobs,
  commerceStorefrontOrders,
} from "./index";
import {
  emitStorefrontOrderEvent,
  storefrontOrderAccessTokenHash,
} from "./storefrontOrders";
import { recordStorefrontDispute } from "./storefrontAftercare";

export type SavePaymentInstallationInput = {
  config?: Record<string, unknown>;
  id?: string;
  label: string;
  provider: string;
  secretAlias: string;
  webhookSecretAlias: string;
};

export type PaymentInstallation = {
  config: Record<string, unknown>;
  created_at: Date;
  id: string;
  label: string;
  owner_key: string;
  provider: string;
  secret_alias: string;
  status: string;
  updated_at: Date;
  webhook_secret_alias: string;
};

export type PaymentInstallationPosture = PaymentInstallation & {
  platformEnabled: boolean;
  ready: boolean;
  secretAvailable: boolean;
  webhookSecretAvailable: boolean;
};

export type PaymentWebhookReceipt = {
  appliedAt: Date | null;
  attemptCount: number;
  eventType: string;
  id: string;
  installationId: string;
  lastError: string | null;
  ownerKey: string;
  providerEventId: string;
  receivedAt: Date;
  resultStatus: string | null;
  status: string;
  updatedAt: Date;
};

export type SavePaymentWebhookConnectionInput = {
  enabledEvents: string[];
  installationId: string;
  maxApplyLatencyMs?: number;
  maxFailureRateBps?: number;
  url: string;
};

export const storefrontPaymentWebhookReceiptSelection = () => ({
  appliedAt: commercePaymentWebhookReceipts.applied_at,
  attemptCount: commercePaymentWebhookReceipts.attempt_count,
  eventType: commercePaymentWebhookReceipts.event_type,
  id: commercePaymentWebhookReceipts.id,
  installationId: commercePaymentWebhookReceipts.installation_id,
  lastError: commercePaymentWebhookReceipts.last_error,
  ownerKey: commercePaymentWebhookReceipts.owner_key,
  providerEventId: commercePaymentWebhookReceipts.provider_event_id,
  receivedAt: commercePaymentWebhookReceipts.received_at,
  resultStatus: commercePaymentWebhookReceipts.result_status,
  status: commercePaymentWebhookReceipts.status,
  updatedAt: commercePaymentWebhookReceipts.updated_at,
});

export class StorefrontPaymentError extends Error {
  constructor(
    readonly code:
      | "checkout_identity_conflict"
      | "checkout_not_found"
      | "inventory_hold_expired"
      | "checkout_provider_mismatch"
      | "credential_unavailable"
      | "installation_disabled"
      | "installation_not_found"
      | "payment_amount_mismatch"
      | "payment_event_invalid"
      | "payments_disabled"
      | "webhook_connection_not_found"
      | "webhook_connection_invalid"
      | "webhook_canary_failed"
      | "webhook_inspection_disabled"
      | "webhook_incident_not_found"
      | "webhook_management_disabled"
      | "webhook_management_unavailable"
      | "webhook_reconciliation_disabled"
      | "webhook_repair_unavailable",
  ) {
    super(`Storefront payment failed (${code})`);
    this.name = "StorefrontPaymentError";
  }
}

const stableJson = (value: unknown): string => {
  if (Array.isArray(value))
    return `[${value.map((candidate) => stableJson(candidate)).join(",")}]`;
  if (value && typeof value === "object")
    return `{${Object.entries(value)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(
        ([key, candidate]) => `${JSON.stringify(key)}:${stableJson(candidate)}`,
      )
      .join(",")}}`;

  return JSON.stringify(value);
};

export const storefrontCheckoutRequestDigest = (value: unknown) =>
  createHash("sha256").update(stableJson(value)).digest("hex");

async function queuePaidOrder(
  tx: CommerceDb,
  intent: Intent,
  order: typeof commerceStorefrontOrders.$inferSelect,
) {
  await award(tx, order, intent.loyalty);
  await tx.insert(commerceStorefrontFulfillmentJobs).values({
    order_id: order.id,
    payload: {
      cart: intent.cart,
      customerEmail: order.customer_email,
      quote: intent.quote,
      shipping: order.shipping,
    },
  });
}
const payable = (intent: Intent) => providerTotal(intent.quote);

async function allocatePayment(
  tx: CommerceDb,
  intent: Intent,
  now: () => Date,
) {
  if (!(await redeemDiscount(tx, intent, now))) {
    await releaseGift(tx, intent);
    await releaseInventory(tx, intent);
    return "discount_review" as const;
  }
  return allocateGift(tx, intent, now);
}
async function allocateGift(tx: CommerceDb, intent: Intent, now: () => Date) {
  if (!(await captureGift(tx, intent, now))) {
    await releaseInventory(tx, intent);
    return "gift_card_review" as const;
  }
  return (await settleInventory(tx, intent, now))
    ? ("paid" as const)
    : ("inventory_review" as const);
}

const recordPaidOrder = async (
  transaction: CommerceDb,
  intent: typeof commerceCheckoutIntents.$inferSelect,
  session: Pick<
    CheckoutSession,
    | "id"
    | "paymentReferenceId"
    | "customerName"
    | "customerEmail"
    | "shippingAddress"
  >,
  now: () => Date,
  recovery?: { source: "reconciliation"; operatorId: string; provider: string },
) => {
  const status = await allocatePayment(transaction, intent, now);
  const [order] = await transaction
    .insert(commerceStorefrontOrders)
    .values({
      access_token_hash: intent.access_token_hash,
      amount_cents: payable(intent),
      gift_card_cents:
        status === "paid" || status === "inventory_review"
          ? (intent.quote.giftCard?.appliedCents ?? 0)
          : 0,
      catalog_id: intent.catalog_id,
      currency: intent.quote.currency,
      customer_email: session.customerEmail,
      customer_name: session.customerName,
      intent_id: intent.id,
      installation_id: intent.installation_id,
      lines: intent.quote.lines,
      owner_key: intent.owner_key,
      provider_session_id: session.id,
      provider_payment_id: session.paymentReferenceId ?? null,
      shipping: session.shippingAddress,
      status,
    })
    .onConflictDoNothing()
    .returning();
  if (!order) throw new StorefrontPaymentError("checkout_identity_conflict");
  if (status === "paid") await queuePaidOrder(transaction, intent, order);
  await emitStorefrontOrderEvent(transaction, {
    kind: "payment_confirmed",
    orderId: order.id,
    ownerKey: order.owner_key,
    payload:
      status === "paid"
        ? recovery
        : status === "inventory_review"
          ? { ...recovery, inventoryReview: true }
          : status === "gift_card_review"
            ? { ...recovery, giftCardReview: true }
            : { ...recovery, discountReview: true },
  });
  return status;
};
export const createStorefrontPaymentService = (options: {
  credentialAvailable: (ownerKey: string, alias: string) => Promise<boolean>;
  db: CommerceDb;
  enabled?: boolean;
  paymentFor: (installation: PaymentInstallation) => Promise<PaymentProvider>;
  now?: () => Date;
  inventoryHoldMs?: number;
  storeWebhookSigningSecret?: (
    ownerKey: string,
    alias: string,
    value: string,
  ) => Promise<void>;
  verifyWebhookSigningSecret?: (
    installation: PaymentInstallation,
  ) => Promise<boolean>;
  webhookEndpointFor?: (
    installation: PaymentInstallation,
  ) => Promise<PaymentWebhookEndpointManager>;
  webhookInspectionEnabled?: boolean;
  webhookManagementEnabled?: boolean;
  webhookReconciliationEnabled?: boolean;
  webhookReconciliationIntervalMs?: number;
  webhookReconciliationLeaseMs?: number;
}) => {
  const holdMs = options.inventoryHoldMs ?? 30 * 60_000;
  if (!Number.isSafeInteger(holdMs) || holdMs < 1 || holdMs > 86_400_000)
    throw Error("Inventory hold must be 1 to 86400000 milliseconds");
  const now = options.now ?? (() => new Date());
  const enabled = options.enabled ?? false;
  const webhookInspectionEnabled = options.webhookInspectionEnabled ?? false;
  const webhookManagementEnabled = options.webhookManagementEnabled ?? false;
  const webhookReconciliationEnabled =
    options.webhookReconciliationEnabled ?? false;
  const webhookReconciliationIntervalMs =
    options.webhookReconciliationIntervalMs ?? 5 * 60_000;
  const webhookReconciliationLeaseMs =
    options.webhookReconciliationLeaseMs ?? 60_000;
  const WEBHOOK_PROCESSING_STALE_MS = 60_000;
  /* Every call to the provider is recorded for `@absolutejs/commerce/health`. */
  const paymentFor = async (installation: PaymentInstallation) =>
    watchCommerceProvider("payments", await options.paymentFor(installation));
  const installation = async (ownerKey: string, installationId?: string) => {
    const [row] = await options.db
      .select()
      .from(commercePaymentInstallations)
      .where(
        and(
          eq(commercePaymentInstallations.owner_key, ownerKey),
          ...(installationId
            ? [eq(commercePaymentInstallations.id, installationId)]
            : []),
        ),
      )
      .limit(1);
    if (!row) throw new StorefrontPaymentError("installation_not_found");

    return row;
  };
  const requireEnabled = async (ownerKey: string, installationId?: string) => {
    if (!enabled) throw new StorefrontPaymentError("payments_disabled");
    const row = await installation(ownerKey, installationId);
    if (row.status !== "enabled")
      throw new StorefrontPaymentError("installation_disabled");

    return row;
  };
  const processVerifiedWebhook = async (
    installed: PaymentInstallation,
    ownerKey: string,
    verified: PaymentWebhookEvent,
  ) => {
    const providerEventId =
      verified.kind === "checkout" ? verified.checkout.id : verified.id;
    const [known] = await options.db
      .select({ id: commercePaymentEvents.id })
      .from(commercePaymentEvents)
      .where(
        and(
          eq(commercePaymentEvents.installation_id, installed.id),
          eq(commercePaymentEvents.provider_event_id, providerEventId),
        ),
      )
      .limit(1);
    if (known && verified.kind === "dispute")
      return { duplicate: true, status: "retained" };
    if (verified.kind === "dispute") {
      const [order, ambiguous] = await options.db
        .select()
        .from(commerceStorefrontOrders)
        .where(
          and(
            eq(commerceStorefrontOrders.owner_key, ownerKey),
            eq(commerceStorefrontOrders.installation_id, installed.id),
            eq(
              commerceStorefrontOrders.provider_payment_id,
              verified.dispute.providerPaymentId,
            ),
          ),
        )
        .limit(2);
      if (!order || ambiguous)
        throw new StorefrontPaymentError("payment_event_invalid");

      return options.db.transaction(async (transaction) => {
        const [accepted] = await transaction
          .insert(commercePaymentEvents)
          .values({
            event: verified,
            event_type: verified.type,
            installation_id: installed.id,
            intent_id: order.intent_id,
            provider_event_id: verified.id,
          })
          .onConflictDoNothing()
          .returning({ id: commercePaymentEvents.id });
        if (!accepted) return { duplicate: true, status: "retained" };
        const dispute = await recordStorefrontDispute(transaction, {
          dispute: verified.dispute,
          eventId: verified.id,
          orderId: order.id,
          ownerKey: order.owner_key,
        });

        return { duplicate: false, status: dispute.status };
      });
    }
    const event: WebhookEvent = verified.checkout;
    const intentId = event.session.metadata.checkoutIntentId;
    if (!intentId || event.session.metadata.ownerKey !== ownerKey)
      throw new StorefrontPaymentError("payment_event_invalid");
    // Replay can load receipts normalized before delayed payment support.
    const stripe =
      installed.provider.toLowerCase() === "stripe" ||
      event.type.startsWith("checkout.session.");
    const complete =
      event.isComplete &&
      !event.isFailed &&
      (!stripe ||
        ((event.type === "checkout.session.completed" ||
          event.type === "checkout.session.async_payment_succeeded") &&
          event.session.status !== "expired" &&
          (event.session.paymentStatus === "paid" ||
            (event.session.paymentStatus === "no_payment_required" &&
              event.session.amountTotalCents === 0))));
    // Serialize different event IDs for the same intent, including late failures.
    return options.db.transaction(async (transaction) => {
      const [intent] = await transaction
        .select()
        .from(commerceCheckoutIntents)
        .where(
          and(
            eq(commerceCheckoutIntents.id, intentId),
            eq(commerceCheckoutIntents.owner_key, ownerKey),
            eq(commerceCheckoutIntents.installation_id, installed.id),
          ),
        )
        .limit(1)
        .for("update");
      if (!intent) throw new StorefrontPaymentError("checkout_not_found");
      if (intent.provider_session_id !== event.session.id)
        throw new StorefrontPaymentError("checkout_provider_mismatch");
      if (
        complete &&
        (event.session.amountTotalCents !== payable(intent) ||
          event.session.currency?.toUpperCase() !==
            intent.quote.currency.toUpperCase())
      )
        throw new StorefrontPaymentError("payment_amount_mismatch");
      if (known) return { duplicate: true, status: intent.status };

      const [accepted] = await transaction
        .insert(commercePaymentEvents)
        .values({
          event: verified,
          event_type: event.type,
          installation_id: installed.id,
          intent_id: intent.id,
          provider_event_id: event.id,
        })
        .onConflictDoNothing()
        .returning({ id: commercePaymentEvents.id });
      if (!accepted) return { duplicate: true, status: intent.status };
      if (intent.status === "paid" || (!complete && !event.isFailed))
        return { duplicate: false, status: intent.status };
      const status = complete ? "paid" : "failed";
      await transaction
        .update(commerceCheckoutIntents)
        .set({ status, updated_at: new Date() })
        .where(eq(commerceCheckoutIntents.id, intent.id));
      if (!complete) {
        await releaseDiscount(transaction, intent, now());
        await releaseGift(transaction, intent);
        await releaseInventory(transaction, intent);
      } else await recordPaidOrder(transaction, intent, event.session, now);
      return { duplicate: false, status };
    });
  };
  const applyReceipt = async (ownerKey: string, receiptId: string) => {
    const [receipt] = await options.db
      .select()
      .from(commercePaymentWebhookReceipts)
      .where(
        and(
          eq(commercePaymentWebhookReceipts.id, receiptId),
          eq(commercePaymentWebhookReceipts.owner_key, ownerKey),
        ),
      )
      .limit(1);
    if (!receipt) throw new StorefrontPaymentError("payment_event_invalid");
    const installed = await requireEnabled(ownerKey, receipt.installation_id);
    const staleBefore = new Date(Date.now() - WEBHOOK_PROCESSING_STALE_MS);
    const [claimed] = await options.db
      .update(commercePaymentWebhookReceipts)
      .set({
        attempt_count: sql`${commercePaymentWebhookReceipts.attempt_count} + 1`,
        last_error: null,
        status: "processing",
        updated_at: new Date(),
      })
      .where(
        and(
          eq(commercePaymentWebhookReceipts.id, receiptId),
          eq(commercePaymentWebhookReceipts.owner_key, ownerKey),
          eq(commercePaymentWebhookReceipts.installation_id, installed.id),
          or(
            inArray(commercePaymentWebhookReceipts.status, [
              "failed",
              "quarantined",
              "received",
              "retry",
            ]),
            and(
              eq(commercePaymentWebhookReceipts.status, "processing"),
              lte(commercePaymentWebhookReceipts.updated_at, staleBefore),
            ),
          ),
        ),
      )
      .returning();
    if (!claimed) {
      const [current] = await options.db
        .select()
        .from(commercePaymentWebhookReceipts)
        .where(
          and(
            eq(commercePaymentWebhookReceipts.id, receiptId),
            eq(commercePaymentWebhookReceipts.owner_key, ownerKey),
          ),
        )
        .limit(1);
      if (!current) throw new StorefrontPaymentError("payment_event_invalid");

      return {
        duplicate: true,
        status: current.result_status ?? current.status,
      };
    }
    try {
      const result = await processVerifiedWebhook(
        installed,
        ownerKey,
        claimed.event,
      );
      await options.db
        .update(commercePaymentWebhookReceipts)
        .set({
          applied_at: new Date(),
          last_error: null,
          result_status: result.status,
          status: "applied",
          updated_at: new Date(),
        })
        .where(eq(commercePaymentWebhookReceipts.id, claimed.id));
      await options.db
        .update(commercePaymentWebhookConnections)
        .set({ last_delivery_at: new Date(), updated_at: new Date() })
        .where(
          and(
            eq(
              commercePaymentWebhookConnections.installation_id,
              claimed.installation_id,
            ),
            eq(commercePaymentWebhookConnections.owner_key, ownerKey),
          ),
        );

      return result;
    } catch (error) {
      await options.db
        .update(commercePaymentWebhookReceipts)
        .set({
          last_error:
            error instanceof Error ? error.message : "Webhook apply failed",
          status:
            error instanceof StorefrontPaymentError ? "quarantined" : "failed",
          updated_at: new Date(),
        })
        .where(eq(commercePaymentWebhookReceipts.id, claimed.id));
      throw error;
    }
  };
  const webhookConnection = async (
    ownerKey: string,
    installationId: string,
  ) => {
    const [connection] = await options.db
      .select()
      .from(commercePaymentWebhookConnections)
      .where(
        and(
          eq(commercePaymentWebhookConnections.owner_key, ownerKey),
          eq(commercePaymentWebhookConnections.installation_id, installationId),
        ),
      )
      .limit(1);
    if (!connection)
      throw new StorefrontPaymentError("webhook_connection_not_found");

    return connection;
  };
  const endpointManager = async (installed: PaymentInstallation) => {
    if (!options.webhookEndpointFor)
      throw new StorefrontPaymentError("webhook_management_unavailable");

    return watchCommerceProvider(
      "payments",
      await options.webhookEndpointFor(installed),
    );
  };
  const normalizedEvents = (events: string[]) =>
    [...new Set(events.map((event) => event.trim()).filter(Boolean))].sort();
  const validatedConnectionInput = (
    input: SavePaymentWebhookConnectionInput,
  ) => {
    let url: URL;
    try {
      url = new URL(input.url);
    } catch {
      throw new StorefrontPaymentError("webhook_connection_invalid");
    }
    const events = normalizedEvents(input.enabledEvents);
    const maxApplyLatencyMs = input.maxApplyLatencyMs ?? 5_000;
    const maxFailureRateBps = input.maxFailureRateBps ?? 100;
    if (
      url.protocol !== "https:" ||
      events.length === 0 ||
      maxApplyLatencyMs < 1 ||
      maxFailureRateBps < 0 ||
      maxFailureRateBps > 10_000
    )
      throw new StorefrontPaymentError("webhook_connection_invalid");

    return {
      events,
      maxApplyLatencyMs,
      maxFailureRateBps,
      url: url.toString(),
    };
  };
  const endpointDrift = (
    connection: typeof commercePaymentWebhookConnections.$inferSelect,
    observed: PaymentWebhookEndpoint,
  ) => {
    const drift: string[] = [];
    if (observed.url !== connection.desired_url) drift.push("url");
    if (observed.status !== "enabled") drift.push("status");
    if (
      JSON.stringify(normalizedEvents(observed.enabledEvents)) !==
      JSON.stringify(normalizedEvents(connection.desired_events))
    )
      drift.push("enabled_events");

    return drift;
  };
  const retainEndpointObservation = async (
    connection: typeof commercePaymentWebhookConnections.$inferSelect,
    observed: PaymentWebhookEndpoint,
  ) => {
    const drift = endpointDrift(connection, observed);
    const [updated] = await options.db
      .update(commercePaymentWebhookConnections)
      .set({
        last_error:
          drift.length > 0 ? `Provider drift: ${drift.join(", ")}` : null,
        last_inspected_at: new Date(),
        livemode: observed.livemode,
        observed_events: normalizedEvents(observed.enabledEvents),
        observed_url: observed.url,
        provider_status: observed.status,
        status: drift.length > 0 ? "drift" : "healthy",
        updated_at: new Date(),
      })
      .where(
        and(
          eq(
            commercePaymentWebhookConnections.installation_id,
            connection.installation_id,
          ),
          eq(commercePaymentWebhookConnections.owner_key, connection.owner_key),
        ),
      )
      .returning();

    return { connection: updated ?? connection, drift };
  };
  const runSigningSecretCanary = async (
    installed: PaymentInstallation,
    successStatus: string,
  ) => {
    if (!options.verifyWebhookSigningSecret)
      throw new StorefrontPaymentError("webhook_management_unavailable");
    const passed = await options.verifyWebhookSigningSecret(installed);
    await options.db
      .update(commercePaymentWebhookConnections)
      .set({
        canary_status: passed ? "passed" : "failed",
        last_canary_at: new Date(),
        last_error: passed ? null : "Signing-secret canary failed",
        status: passed ? successStatus : "failed",
        updated_at: new Date(),
      })
      .where(
        and(
          eq(commercePaymentWebhookConnections.installation_id, installed.id),
          eq(commercePaymentWebhookConnections.owner_key, installed.owner_key),
        ),
      );
    if (!passed) throw new StorefrontPaymentError("webhook_canary_failed");

    return true;
  };
  const deactivateCreatedEndpoint = async (
    manager: PaymentWebhookEndpointManager,
    endpointId: string,
  ) => {
    try {
      await manager.delete(endpointId);

      return null;
    } catch (deleteError) {
      try {
        await manager.update(endpointId, { disabled: true });

        return null;
      } catch (disableError) {
        const deleteMessage =
          deleteError instanceof Error ? deleteError.message : "delete failed";
        const disableMessage =
          disableError instanceof Error
            ? disableError.message
            : "disable failed";

        return `Provider cleanup required (${deleteMessage}; ${disableMessage})`;
      }
    }
  };
  const listWebhookConnections = async (ownerKey?: string) => {
    const since = new Date(now().getTime() - 24 * 60 * 60 * 1_000);
    const [connections, receiptRows] = await Promise.all([
      options.db
        .select()
        .from(commercePaymentWebhookConnections)
        .where(
          ownerKey
            ? eq(commercePaymentWebhookConnections.owner_key, ownerKey)
            : undefined,
        )
        .orderBy(
          commercePaymentWebhookConnections.owner_key,
          commercePaymentWebhookConnections.installation_id,
        ),
      options.db
        .select({
          applied: sql<number>`count(*) filter (where ${commercePaymentWebhookReceipts.status} = 'applied')::int`,
          failed: sql<number>`count(*) filter (where ${commercePaymentWebhookReceipts.status} in ('failed', 'quarantined'))::int`,
          installationId: commercePaymentWebhookReceipts.installation_id,
          p95ApplyLatencyMs: sql<
            number | null
          >`percentile_cont(0.95) within group (order by extract(epoch from (${commercePaymentWebhookReceipts.applied_at} - ${commercePaymentWebhookReceipts.received_at})) * 1000) filter (where ${commercePaymentWebhookReceipts.applied_at} is not null)`,
          total: sql<number>`count(*)::int`,
        })
        .from(commercePaymentWebhookReceipts)
        .where(
          and(
            gte(commercePaymentWebhookReceipts.received_at, since),
            ...(ownerKey
              ? [eq(commercePaymentWebhookReceipts.owner_key, ownerKey)]
              : []),
          ),
        )
        .groupBy(commercePaymentWebhookReceipts.installation_id),
    ]);
    const receiptsByInstallation = new Map(
      receiptRows.map((row) => [row.installationId, row]),
    );

    return connections.map((connection) => {
      const receipts = receiptsByInstallation.get(connection.installation_id);
      const total = receipts?.total ?? 0;
      const failed = receipts?.failed ?? 0;
      const failureRateBps =
        total === 0 ? 0 : Math.round((failed / total) * 10_000);
      const p95ApplyLatencyMs = receipts?.p95ApplyLatencyMs ?? null;
      const violations = [
        ...(failureRateBps > connection.max_failure_rate_bps
          ? ["failure_rate"]
          : []),
        ...(p95ApplyLatencyMs !== null &&
        p95ApplyLatencyMs > connection.max_apply_latency_ms
          ? ["apply_latency"]
          : []),
      ];

      return {
        ...connection,
        deliverySlo24h: {
          applied: receipts?.applied ?? 0,
          failed,
          failureRateBps,
          p95ApplyLatencyMs,
          total,
          violations,
        },
      };
    });
  };
  const appendConnectionEvent = (
    connection: typeof commercePaymentWebhookConnections.$inferSelect,
    kind: string,
    metadata: Record<string, unknown> = {},
  ) =>
    options.db.insert(commercePaymentWebhookConnectionEvents).values({
      installation_id: connection.installation_id,
      kind,
      metadata,
      owner_key: connection.owner_key,
    });
  const claimWebhookConnection = async (workerId: string) => {
    const timestamp = now();
    const candidates = await options.db
      .select()
      .from(commercePaymentWebhookConnections)
      .where(
        and(
          isNotNull(commercePaymentWebhookConnections.provider_endpoint_id),
          lte(
            commercePaymentWebhookConnections.next_reconciliation_at,
            timestamp,
          ),
          or(
            isNull(
              commercePaymentWebhookConnections.reconciliation_lease_expires_at,
            ),
            lte(
              commercePaymentWebhookConnections.reconciliation_lease_expires_at,
              timestamp,
            ),
          ),
        ),
      )
      .orderBy(commercePaymentWebhookConnections.next_reconciliation_at)
      .limit(20);
    for (const candidate of candidates) {
      const [claimed] = await options.db
        .update(commercePaymentWebhookConnections)
        .set({
          reconciliation_attempt_count: sql`${commercePaymentWebhookConnections.reconciliation_attempt_count} + 1`,
          reconciliation_lease_expires_at: new Date(
            timestamp.getTime() + webhookReconciliationLeaseMs,
          ),
          reconciliation_worker_id: workerId,
          updated_at: timestamp,
        })
        .where(
          // The lease is the compare-and-set guard. PostgreSQL timestamps can
          // retain more precision than JavaScript Date, so updated_at cannot
          // safely participate in the ownership predicate.
          and(
            eq(
              commercePaymentWebhookConnections.installation_id,
              candidate.installation_id,
            ),
            or(
              isNull(
                commercePaymentWebhookConnections.reconciliation_lease_expires_at,
              ),
              lte(
                commercePaymentWebhookConnections.reconciliation_lease_expires_at,
                timestamp,
              ),
            ),
          ),
        )
        .returning();
      if (claimed) return claimed;
    }

    return null;
  };
  const retainReconciliationIncident = async (
    connection: typeof commercePaymentWebhookConnections.$inferSelect,
    input: {
      kind: "delivery_slo" | "inspection_failed" | "provider_drift";
      reasons: string[];
      retry?: boolean;
    },
  ) => {
    const timestamp = now();
    const alreadyActive =
      connection.incident_status === "open" ||
      connection.incident_status === "acknowledged";
    const [updated] = await options.db
      .update(commercePaymentWebhookConnections)
      .set({
        incident_acknowledged_at: alreadyActive
          ? connection.incident_acknowledged_at
          : null,
        incident_kind: input.kind,
        incident_opened_at: alreadyActive
          ? connection.incident_opened_at
          : timestamp,
        incident_resolved_at: null,
        incident_status: alreadyActive ? connection.incident_status : "open",
        last_error:
          input.kind === "inspection_failed"
            ? "Provider inspection failed"
            : `${input.kind}: ${input.reasons.join(", ")}`,
        last_reconciled_at: timestamp,
        next_reconciliation_at: new Date(
          timestamp.getTime() +
            (input.retry ? 60_000 : webhookReconciliationIntervalMs),
        ),
        reconciliation_healthy_count: 0,
        reconciliation_lease_expires_at: null,
        reconciliation_worker_id: null,
        updated_at: timestamp,
      })
      .where(
        and(
          eq(
            commercePaymentWebhookConnections.installation_id,
            connection.installation_id,
          ),
          eq(
            commercePaymentWebhookConnections.reconciliation_worker_id,
            connection.reconciliation_worker_id ?? "",
          ),
        ),
      )
      .returning();
    const retained = updated ?? connection;
    await appendConnectionEvent(
      retained,
      alreadyActive ? "incident_observed" : "incident_opened",
      { kind: input.kind, reasons: input.reasons },
    );

    return retained;
  };
  const retainHealthyReconciliation = async (
    connection: typeof commercePaymentWebhookConnections.$inferSelect,
  ) => {
    const timestamp = now();
    const healthyCount = connection.reconciliation_healthy_count + 1;
    const incidentActive =
      connection.incident_status === "open" ||
      connection.incident_status === "acknowledged";
    const resolved = incidentActive && healthyCount >= 2;
    const [updated] = await options.db
      .update(commercePaymentWebhookConnections)
      .set({
        incident_kind: resolved ? null : connection.incident_kind,
        incident_resolved_at: resolved
          ? timestamp
          : connection.incident_resolved_at,
        incident_status: resolved ? "resolved" : connection.incident_status,
        last_error: null,
        last_reconciled_at: timestamp,
        next_reconciliation_at: new Date(
          timestamp.getTime() + webhookReconciliationIntervalMs,
        ),
        reconciliation_healthy_count: healthyCount,
        reconciliation_lease_expires_at: null,
        reconciliation_worker_id: null,
        updated_at: timestamp,
      })
      .where(
        and(
          eq(
            commercePaymentWebhookConnections.installation_id,
            connection.installation_id,
          ),
          eq(
            commercePaymentWebhookConnections.reconciliation_worker_id,
            connection.reconciliation_worker_id ?? "",
          ),
        ),
      )
      .returning();
    const retained = updated ?? connection;
    await appendConnectionEvent(
      retained,
      resolved ? "incident_resolved" : "healthy_observation",
      { healthyCount },
    );

    return retained;
  };
  const reconcileClaimedWebhookConnection = async (
    connection: typeof commercePaymentWebhookConnections.$inferSelect,
  ) => {
    try {
      const installed = await installation(
        connection.owner_key,
        connection.installation_id,
      );
      if (!connection.provider_endpoint_id)
        throw new StorefrontPaymentError("webhook_connection_not_found");
      const manager = await endpointManager(installed);
      const observed = await manager.retrieve(connection.provider_endpoint_id);
      const retained = await retainEndpointObservation(connection, observed);
      const [posture] = (
        await listWebhookConnections(connection.owner_key)
      ).filter(
        ({ installation_id }) => installation_id === connection.installation_id,
      );
      if (!posture)
        throw new StorefrontPaymentError("webhook_connection_not_found");
      if (retained.drift.length > 0)
        return retainReconciliationIncident(
          {
            ...posture,
            reconciliation_worker_id: connection.reconciliation_worker_id,
          },
          { kind: "provider_drift", reasons: retained.drift },
        );
      if (posture.deliverySlo24h.violations.length > 0)
        return retainReconciliationIncident(
          {
            ...posture,
            reconciliation_worker_id: connection.reconciliation_worker_id,
          },
          {
            kind: "delivery_slo",
            reasons: posture.deliverySlo24h.violations,
          },
        );

      return retainHealthyReconciliation({
        ...posture,
        reconciliation_worker_id: connection.reconciliation_worker_id,
      });
    } catch (error) {
      if (
        error instanceof StorefrontPaymentError &&
        error.code === "webhook_connection_not_found"
      )
        throw error;

      return retainReconciliationIncident(connection, {
        kind: "inspection_failed",
        reasons: ["provider_unavailable"],
        retry: true,
      });
    }
  };

  return {
    acknowledgeWebhookConnectionIncident: async (
      ownerKey: string,
      installationId: string,
    ) => {
      const connection = await webhookConnection(ownerKey, installationId);
      if (connection.incident_status !== "open")
        throw new StorefrontPaymentError("webhook_incident_not_found");
      const timestamp = now();
      const [acknowledged] = await options.db
        .update(commercePaymentWebhookConnections)
        .set({
          incident_acknowledged_at: timestamp,
          incident_status: "acknowledged",
          updated_at: timestamp,
        })
        .where(
          and(
            eq(
              commercePaymentWebhookConnections.installation_id,
              installationId,
            ),
            eq(commercePaymentWebhookConnections.owner_key, ownerKey),
            eq(commercePaymentWebhookConnections.incident_status, "open"),
          ),
        )
        .returning();
      if (!acknowledged)
        throw new StorefrontPaymentError("webhook_incident_not_found");
      await appendConnectionEvent(acknowledged, "incident_acknowledged", {});

      return acknowledged;
    },
    checkout: async (
      input: {
        discountCode?: string;
        giftCard?: { code: string; limitCents?: number };
        cancelUrl: string;
        idempotencyKey: string;
        installationId: string;
        lines: StorefrontCartLineInput[];
        orderAccessToken: string;
        ownerKey: string;
        storefront: PublishedStorefront;
        successUrl: string;
        uiMode?: "hosted" | "embedded" | "elements";
      },
      reward?: LoyaltyReward,
    ) => {
      const installed = await requireEnabled(
        input.ownerKey,
        input.installationId,
      );
      const { discountCode } = input;
      if (
        "discountCodes" in input ||
        "couponId" in input ||
        (discountCode !== undefined &&
          (!input.ownerKey.trim() ||
            typeof discountCode !== "string" ||
            !discountCode.trim() ||
            discountCode !== discountCode.trim() ||
            discountCode.length > 60 ||
            discountCode.includes("\0")))
      )
        throw new StorefrontCartError("discount_unavailable");
      if (
        "giftCards" in input ||
        (input.giftCard !== undefined &&
          (!input.giftCard ||
            typeof input.giftCard !== "object" ||
            Array.isArray(input.giftCard) ||
            input.ownerKey !== input.storefront.catalog.ownerKey))
      )
        throw new StorefrontCartError("gift_card_unavailable");
      const giftCard =
        input.giftCard === undefined
          ? undefined
          : await giftIdentity(options.db, {
              code: input.giftCard.code,
              limitCents: input.giftCard.limitCents,
              ownerKey: input.ownerKey,
              currency: input.storefront.catalog.currency.toUpperCase(),
            });
      if (
        "loyalty" in input ||
        "reward" in input ||
        (reward !== undefined &&
          (!reward || input.ownerKey !== input.storefront.catalog.ownerKey))
      )
        throw new StorefrontPaymentError("checkout_identity_conflict");
      const loyalty =
        reward === undefined
          ? undefined
          : await snapshotReward(
              options.db,
              {
                ownerKey: input.ownerKey,
                currency: input.storefront.catalog.currency.toUpperCase(),
              },
              reward,
            );
      const requestDigest = storefrontCheckoutRequestDigest({
        ...(input.uiMode && input.uiMode !== "hosted"
          ? { uiMode: input.uiMode }
          : {}),
        ...(loyalty ? { loyalty } : {}),
        ...(giftCard ? { giftCard } : {}),
        ...(discountCode === undefined ? {} : { discountCode }),
        catalogId: input.storefront.catalog.id,
        lines: input.lines,
      });
      const accessTokenHash = storefrontOrderAccessTokenHash(
        input.orderAccessToken,
      );
      const intent = await options.db.transaction(async (tx) => {
        const lookup = async () =>
          (
            await tx
              .select()
              .from(commerceCheckoutIntents)
              .where(
                and(
                  eq(commerceCheckoutIntents.owner_key, input.ownerKey),
                  eq(
                    commerceCheckoutIntents.idempotency_key,
                    input.idempotencyKey,
                  ),
                ),
              )
              .limit(1)
              .for("update")
          )[0];
        let current = await lookup();
        if (!current) {
          const quote = resolveStorefrontCart(input.storefront, input.lines);
          if (
            (quote.inventory?.length || discountCode !== undefined) &&
            input.storefront.catalog.ownerKey !== input.ownerKey
          )
            throw new StorefrontPaymentError("checkout_identity_conflict");
          const [created] = await tx
            .insert(commerceCheckoutIntents)
            .values({
              access_token_hash: accessTokenHash,
              cart: input.lines,
              catalog_id: quote.catalogId,
              idempotency_key: input.idempotencyKey,
              installation_id: installed.id,
              owner_key: input.ownerKey,
              quote,
              request_digest: requestDigest,
              loyalty,
            })
            .onConflictDoNothing()
            .returning();
          if (created) {
            const discounted =
              discountCode === undefined
                ? created
                : await reserveDiscount(tx, created, discountCode, now, holdMs);
            const priced = giftCard
              ? await holdGift(tx, discounted, giftCard, now, holdMs)
              : discounted;
            await reserveInventory(tx, priced, now, holdMs);
            if (giftCard) await checkGiftHold(tx, priced, now());
            if (priced.quote.discount)
              await checkDiscountHold(tx, priced, now());
            return priced;
          }
          current = await lookup();
        }
        if (!current) throw new StorefrontPaymentError("checkout_not_found");
        if (
          current.quote.discount?.code !== discountCode ||
          current.installation_id !== installed.id ||
          current.request_digest !== requestDigest ||
          current.access_token_hash !== accessTokenHash
        )
          throw new StorefrontPaymentError("checkout_identity_conflict");
        if (
          current.status !== "paid" &&
          !(await activeHold(tx, current, now()))
        )
          throw new StorefrontPaymentError("inventory_hold_expired");
        if (current.status !== "paid" && giftCard)
          await checkGiftHold(tx, current, now());
        if (current.status !== "paid" && current.quote.discount)
          await checkDiscountHold(tx, current, now());
        return current;
      });
      if (intent.checkout_result)
        return {
          checkout: intent.checkout_result,
          checkoutIntentId: intent.id,
          quote: intent.quote,
        };
      try {
        const result = await checkoutQuote(intent.quote, {
          cancelUrl: input.cancelUrl,
          idempotencyKey: intent.id,
          metadata: {
            checkoutIntentId: intent.id,
            ownerKey: input.ownerKey,
          },
          payment: await paymentFor(installed),
          successUrl: input.successUrl,
          uiMode: input.uiMode,
        });
        await options.db
          .update(commerceCheckoutIntents)
          .set({
            checkout_result: result.checkout,
            last_error: null,
            provider_session_id: result.checkout.id,
            status: "open",
            updated_at: new Date(),
          })
          .where(
            and(
              eq(commerceCheckoutIntents.id, intent.id),
              isNull(commerceCheckoutIntents.checkout_result),
            ),
          );

        if (giftCard) await checkGiftHold(options.db, intent, now());
        if (intent.quote.discount)
          await checkDiscountHold(options.db, intent, now());
        if (!(await activeHold(options.db, intent, now())))
          throw new StorefrontPaymentError("inventory_hold_expired");
        return { ...result, checkoutIntentId: intent.id };
      } catch (error) {
        await options.db
          .update(commerceCheckoutIntents)
          .set({
            last_error:
              error instanceof Error ? error.message : "Checkout failed",
            updated_at: new Date(),
          })
          .where(eq(commerceCheckoutIntents.id, intent.id));
        throw error;
      }
    },
    installationEnabled: async (ownerKey: string, installationId?: string) => {
      if (!enabled) return false;
      try {
        await requireEnabled(ownerKey, installationId);

        return true;
      } catch {
        return false;
      }
    },
    listFleet: async (): Promise<PaymentInstallation[]> =>
      await options.db
        .select()
        .from(commercePaymentInstallations)
        .orderBy(
          commercePaymentInstallations.owner_key,
          commercePaymentInstallations.label,
        ),
    listOwner: async (ownerKey: string): Promise<PaymentInstallation[]> =>
      await options.db
        .select()
        .from(commercePaymentInstallations)
        .where(eq(commercePaymentInstallations.owner_key, ownerKey)),
    listWebhookConnectionEvents: async (ownerKey?: string, limit = 100) =>
      options.db
        .select()
        .from(commercePaymentWebhookConnectionEvents)
        .where(
          ownerKey
            ? eq(commercePaymentWebhookConnectionEvents.owner_key, ownerKey)
            : undefined,
        )
        .orderBy(desc(commercePaymentWebhookConnectionEvents.created_at))
        .limit(Math.max(1, Math.min(limit, 200))),
    inspectWebhookConnection: async (
      ownerKey: string,
      installationId: string,
    ) => {
      if (!webhookInspectionEnabled)
        throw new StorefrontPaymentError("webhook_inspection_disabled");
      const installed = await installation(ownerKey, installationId);
      const connection = await webhookConnection(ownerKey, installationId);
      if (!connection.provider_endpoint_id)
        throw new StorefrontPaymentError("webhook_connection_not_found");
      const manager = await endpointManager(installed);
      const observed = await manager.retrieve(connection.provider_endpoint_id);

      return retainEndpointObservation(connection, observed);
    },
    listWebhookConnections,
    processWebhook: async (input: {
      installationId: string;
      ownerKey: string;
      payload: string;
      signature: string;
    }) => {
      const installed = await requireEnabled(
        input.ownerKey,
        input.installationId,
      );
      const payment = await paymentFor(installed);
      const verified: PaymentWebhookEvent = payment.verifyEvent
        ? await payment.verifyEvent(input.payload, input.signature)
        : {
            checkout: await payment.verifyWebhook(
              input.payload,
              input.signature,
            ),
            kind: "checkout",
          };
      // Verification is recorded with the provider's calls; this is the rest.
      try {
        const providerEventId =
          verified.kind === "checkout" ? verified.checkout.id : verified.id;
        const [receipt] = await options.db
          .insert(commercePaymentWebhookReceipts)
          .values({
            event: verified,
            event_type:
              verified.kind === "checkout"
                ? verified.checkout.type
                : verified.type,
            installation_id: installed.id,
            owner_key: input.ownerKey,
            provider_event_id: providerEventId,
          })
          .onConflictDoNothing()
          .returning({ id: commercePaymentWebhookReceipts.id });
        const [retained] = receipt
          ? [{ id: receipt.id }]
          : await options.db
              .select({ id: commercePaymentWebhookReceipts.id })
              .from(commercePaymentWebhookReceipts)
              .where(
                and(
                  eq(
                    commercePaymentWebhookReceipts.installation_id,
                    installed.id,
                  ),
                  eq(
                    commercePaymentWebhookReceipts.provider_event_id,
                    providerEventId,
                  ),
                ),
              )
              .limit(1);
        if (!retained)
          throw new StorefrontPaymentError("payment_event_invalid");

        const applied = await applyReceipt(input.ownerKey, retained.id);
        recordCommerceSuccess("webhooks", "process");
        return applied;
      } catch (error) {
        recordCommerceFailure("webhooks", "process", error);
        throw error;
      }
    },
    listWebhookReceipts: async (
      ownerKey?: string,
      limit = 100,
    ): Promise<PaymentWebhookReceipt[]> => {
      const rows = await options.db
        .select(storefrontPaymentWebhookReceiptSelection())
        .from(commercePaymentWebhookReceipts)
        .where(
          ownerKey
            ? eq(commercePaymentWebhookReceipts.owner_key, ownerKey)
            : undefined,
        )
        .orderBy(
          asc(commercePaymentWebhookReceipts.status),
          asc(commercePaymentWebhookReceipts.received_at),
        )
        .limit(Math.max(1, Math.min(limit, 200)));

      return rows;
    },
    paymentWebhookReceiptTotals: async (ownerKey?: string) => {
      const rows = await options.db
        .select({
          count: count(),
          status: commercePaymentWebhookReceipts.status,
        })
        .from(commercePaymentWebhookReceipts)
        .where(
          ownerKey
            ? eq(commercePaymentWebhookReceipts.owner_key, ownerKey)
            : undefined,
        )
        .groupBy(commercePaymentWebhookReceipts.status);

      return rows.reduce<Record<string, number> & { total: number }>(
        (totals, row) => ({
          ...totals,
          [row.status]: row.count,
          total: totals.total + row.count,
        }),
        { total: 0 },
      );
    },
    paymentInstallationPosture: async (
      ownerKey?: string,
    ): Promise<PaymentInstallationPosture[]> => {
      const rows = ownerKey
        ? await options.db
            .select()
            .from(commercePaymentInstallations)
            .where(eq(commercePaymentInstallations.owner_key, ownerKey))
        : await options.db.select().from(commercePaymentInstallations);

      return Promise.all(
        rows.map(async (candidate) => {
          const [secretAvailable, webhookSecretAvailable] = await Promise.all([
            options.credentialAvailable(
              candidate.owner_key,
              candidate.secret_alias,
            ),
            options.credentialAvailable(
              candidate.owner_key,
              candidate.webhook_secret_alias,
            ),
          ]);
          const platformEnabled = enabled;

          return {
            ...candidate,
            platformEnabled,
            ready:
              platformEnabled &&
              candidate.status === "enabled" &&
              secretAvailable &&
              webhookSecretAvailable,
            secretAvailable,
            webhookSecretAvailable,
          };
        }),
      );
    },
    retryWebhookReceipt: applyReceipt,
    repairWebhookConnection: async (
      ownerKey: string,
      installationId: string,
    ) => {
      if (!webhookManagementEnabled)
        throw new StorefrontPaymentError("webhook_management_disabled");
      const installed = await installation(ownerKey, installationId);
      const connection = await webhookConnection(ownerKey, installationId);
      if (
        !connection.provider_endpoint_id ||
        (connection.incident_kind !== "provider_drift" &&
          connection.status !== "drift")
      )
        throw new StorefrontPaymentError("webhook_repair_unavailable");
      const manager = await endpointManager(installed);
      try {
        await runSigningSecretCanary(installed, connection.status);
        const repaired = await manager.update(connection.provider_endpoint_id, {
          disabled: false,
          enabledEvents: normalizedEvents(connection.desired_events),
          url: connection.desired_url,
        });
        const retained = await retainEndpointObservation(connection, repaired);
        const timestamp = now();
        const [updated] = await options.db
          .update(commercePaymentWebhookConnections)
          .set({
            last_repair_at: timestamp,
            last_repair_status: "succeeded",
            next_reconciliation_at: timestamp,
            reconciliation_healthy_count: 1,
            updated_at: timestamp,
          })
          .where(
            and(
              eq(
                commercePaymentWebhookConnections.installation_id,
                installationId,
              ),
              eq(commercePaymentWebhookConnections.owner_key, ownerKey),
            ),
          )
          .returning();
        await appendConnectionEvent(
          updated ?? retained.connection,
          "repair_succeeded",
          { repaired: retained.drift.length === 0 },
        );

        return { ...retained, connection: updated ?? retained.connection };
      } catch (error) {
        const timestamp = now();
        const [failed] = await options.db
          .update(commercePaymentWebhookConnections)
          .set({
            last_repair_at: timestamp,
            last_repair_status: "failed",
            next_reconciliation_at: timestamp,
            updated_at: timestamp,
          })
          .where(
            and(
              eq(
                commercePaymentWebhookConnections.installation_id,
                installationId,
              ),
              eq(commercePaymentWebhookConnections.owner_key, ownerKey),
            ),
          )
          .returning();
        await appendConnectionEvent(failed ?? connection, "repair_failed", {});
        throw error;
      }
    },
    registerWebhookConnection: async (
      ownerKey: string,
      installationId: string,
    ) => {
      if (!webhookManagementEnabled)
        throw new StorefrontPaymentError("webhook_management_disabled");
      if (!options.storeWebhookSigningSecret)
        throw new StorefrontPaymentError("webhook_management_unavailable");
      const installed = await installation(ownerKey, installationId);
      const connection = await webhookConnection(ownerKey, installationId);
      const manager = await endpointManager(installed);
      const previousEndpointId = connection.provider_endpoint_id;
      let createdEndpointId: string | undefined;
      try {
        const created = await manager.create({
          disabled: true,
          enabledEvents: normalizedEvents(connection.desired_events),
          url: connection.desired_url,
        });
        createdEndpointId = created.id;
        await options.db
          .update(commercePaymentWebhookConnections)
          .set({
            last_error: null,
            livemode: created.livemode,
            observed_events: normalizedEvents(created.enabledEvents),
            observed_url: created.url,
            provider_endpoint_id: created.id,
            provider_status: created.status,
            status: "staged",
            updated_at: new Date(),
          })
          .where(
            and(
              eq(
                commercePaymentWebhookConnections.installation_id,
                installationId,
              ),
              eq(commercePaymentWebhookConnections.owner_key, ownerKey),
            ),
          );
        await options.storeWebhookSigningSecret(
          ownerKey,
          installed.webhook_secret_alias,
          created.signingSecret,
        );
        await runSigningSecretCanary(installed, "staged");
        const enabledEndpoint = await manager.update(created.id, {
          disabled: false,
          enabledEvents: normalizedEvents(connection.desired_events),
          url: connection.desired_url,
        });
        const retained = await retainEndpointObservation(
          { ...connection, provider_endpoint_id: created.id },
          enabledEndpoint,
        );
        if (previousEndpointId && previousEndpointId !== created.id)
          await manager.update(previousEndpointId, { disabled: true });

        return retained;
      } catch (error) {
        const cleanupError = createdEndpointId
          ? await deactivateCreatedEndpoint(manager, createdEndpointId)
          : null;
        const registrationError =
          error instanceof Error ? error.message : "Registration failed";
        await options.db
          .update(commercePaymentWebhookConnections)
          .set({
            last_error: cleanupError
              ? `${registrationError}. ${cleanupError}`
              : registrationError,
            status: "failed",
            updated_at: new Date(),
          })
          .where(
            and(
              eq(
                commercePaymentWebhookConnections.installation_id,
                installationId,
              ),
              eq(commercePaymentWebhookConnections.owner_key, ownerKey),
            ),
          );
        throw error;
      }
    },
    runWebhookSigningSecretCanary: async (
      ownerKey: string,
      installationId: string,
    ) => {
      if (!webhookManagementEnabled)
        throw new StorefrontPaymentError("webhook_management_disabled");
      const installed = await installation(ownerKey, installationId);
      const connection = await webhookConnection(ownerKey, installationId);
      await runSigningSecretCanary(
        installed,
        connection.status === "healthy" ? "healthy" : "staged",
      );

      return webhookConnection(ownerKey, installationId);
    },
    runWebhookConnectionReconciliationCycle: async (
      workerId: string,
      limit = 20,
    ) => {
      if (!webhookReconciliationEnabled)
        throw new StorefrontPaymentError("webhook_reconciliation_disabled");
      if (!webhookInspectionEnabled)
        throw new StorefrontPaymentError("webhook_inspection_disabled");
      const maximum = Math.max(1, Math.min(limit, 100));
      const reconciled = [];
      for (let index = 0; index < maximum; index += 1) {
        const claimed = await claimWebhookConnection(workerId);
        if (!claimed) break;
        reconciled.push(await reconcileClaimedWebhookConnection(claimed));
      }

      return {
        incidents: reconciled.filter(
          ({ incident_status }) =>
            incident_status === "open" || incident_status === "acknowledged",
        ).length,
        reconciled: reconciled.length,
      };
    },
    saveWebhookConnection: async (
      ownerKey: string,
      input: SavePaymentWebhookConnectionInput,
    ) => {
      await installation(ownerKey, input.installationId);
      const validated = validatedConnectionInput(input);
      const [saved] = await options.db
        .insert(commercePaymentWebhookConnections)
        .values({
          desired_events: validated.events,
          desired_url: validated.url,
          installation_id: input.installationId,
          max_apply_latency_ms: validated.maxApplyLatencyMs,
          max_failure_rate_bps: validated.maxFailureRateBps,
          owner_key: ownerKey,
        })
        .onConflictDoUpdate({
          set: {
            desired_events: validated.events,
            desired_url: validated.url,
            max_apply_latency_ms: validated.maxApplyLatencyMs,
            max_failure_rate_bps: validated.maxFailureRateBps,
            next_reconciliation_at: now(),
            status: "draft",
            updated_at: new Date(),
          },
          target: commercePaymentWebhookConnections.installation_id,
        })
        .returning();

      return saved;
    },
    saveInstallation: async (
      ownerKey: string,
      input: SavePaymentInstallationInput,
    ) => {
      const values = {
        config: input.config ?? {},
        label: input.label,
        owner_key: ownerKey,
        provider: input.provider,
        secret_alias: input.secretAlias,
        status: "disabled",
        updated_at: new Date(),
        webhook_secret_alias: input.webhookSecretAlias,
      };
      if (!input.id) {
        const [created] = await options.db
          .insert(commercePaymentInstallations)
          .values(values)
          .returning();

        return created;
      }
      const [updated] = await options.db
        .update(commercePaymentInstallations)
        .set(values)
        .where(
          and(
            eq(commercePaymentInstallations.id, input.id),
            eq(commercePaymentInstallations.owner_key, ownerKey),
          ),
        )
        .returning();
      if (!updated) throw new StorefrontPaymentError("installation_not_found");

      return updated;
    },
    setInstallationEnabled: async (
      ownerKey: string,
      installationId: string,
      active: boolean,
    ) => {
      if (active && !enabled)
        throw new StorefrontPaymentError("payments_disabled");
      const current = await installation(ownerKey, installationId);
      if (active) {
        const ready = await Promise.all([
          options.credentialAvailable(ownerKey, current.secret_alias),
          options.credentialAvailable(ownerKey, current.webhook_secret_alias),
        ]);
        if (ready.some((candidate) => !candidate))
          throw new StorefrontPaymentError("credential_unavailable");
      }
      const [updated] = await options.db
        .update(commercePaymentInstallations)
        .set({
          status: active ? "enabled" : "disabled",
          updated_at: new Date(),
        })
        .where(eq(commercePaymentInstallations.id, current.id))
        .returning();

      return updated;
    },
  };
};

export type StorefrontPaymentService = ReturnType<
  typeof createStorefrontPaymentService
>;

// Readers return a provider observation. Only the host chooses the installation
// and any legacy merchant reference. Never accept an observation from HTTP.
export type CheckoutSettlement = {
  state:
    | "paid"
    | "pending"
    | "failed"
    | "reversed"
    | "ambiguous"
    | "missing"
    | "unavailable";
  provider: "stripe" | "nmi" | "micamp";
  reference?: string;
  merchantOrderId?: string;
  ownerKey?: string;
  amountCents?: number;
  currency?: string;
  paymentId?: string;
  live?: boolean;
  customerEmail?: string | null;
  customerName?: string | null;
  shippingAddress?: CheckoutSession["shippingAddress"];
};
export type CheckoutSettlementReader = {
  readSettlement: (reference: string) => Promise<CheckoutSettlement>;
};
type Scope = { ownerKey: string; installationId: string };
type Target = Scope & { checkoutIntentId: string };
type Intent = typeof commerceCheckoutIntents.$inferSelect;
type Recovery = {
  expectedGiftCardOrderId?: string;
  expectedDiscountOrderId?: string;
  expectedInventoryOrderId?: string;
  operatorId: string;
  expectedReference: string;
};
type Finding =
  | "matched"
  | "pending"
  | "stalled"
  | "failed"
  | "unpaid_order"
  | "reversed"
  | "missing_order"
  | "missing_job"
  | "gift_card_review"
  | "discount_review"
  | "inventory_review"
  | "duplicate_risk"
  | "conflict"
  | "unavailable"
  | "recovered";

export const createStorefrontPaymentReconciliation = (options: {
  db: CommerceDb;
  readerFor: (
    installation: PaymentInstallation,
  ) => Promise<CheckoutSettlementReader>;
  /** Explicitly bind a white-label installation to the NMI protocol. */
  providerFor?: (
    installation: PaymentInstallation,
  ) => "stripe" | "nmi" | "micamp";
  nmiOrderIdFor?: (
    input: Target & { transactionId: string },
  ) => Promise<string>;
  stalledAfterMs?: number;
  now?: () => Date;
  allowRecovery?: boolean;
}) => {
  const stale = options.stalledAfterMs ?? 30 * 60_000;
  if (!Number.isSafeInteger(stale) || stale < 1)
    throw Error("Invalid checkout age");
  const scope = (input: Scope) =>
    and(
      eq(commerceCheckoutIntents.owner_key, input.ownerKey),
      eq(commerceCheckoutIntents.installation_id, input.installationId),
    );
  const install = (input: Scope) =>
    and(
      eq(commercePaymentInstallations.owner_key, input.ownerKey),
      eq(commercePaymentInstallations.id, input.installationId),
    );
  const evaluate = async (
    input: Target,
    action?: Recovery,
  ): Promise<Finding> => {
    const filter = and(
      scope(input),
      eq(commerceCheckoutIntents.id, input.checkoutIntentId),
    );
    const [installed] = await options.db
      .select()
      .from(commercePaymentInstallations)
      .where(install(input))
      .limit(1);
    if (!installed || installed.status !== "enabled") return "unavailable";
    const [before] = await options.db
      .select()
      .from(commerceCheckoutIntents)
      .where(filter)
      .limit(1);
    if (!before) return "conflict";
    const reference = before.provider_session_id;
    const waiting = (intent: Intent) =>
      Date.now() - intent.created_at.getTime() >= stale ? "stalled" : "pending";
    if (!reference)
      return before.status === "creating" && !action
        ? waiting(before)
        : "conflict";
    if (action && action.expectedReference !== reference) return "conflict";
    const provider =
      options.providerFor?.(installed) ?? installed.provider.toLowerCase();
    if (provider !== "stripe" && provider !== "nmi" && provider !== "micamp")
      return "unavailable";
    let observation: CheckoutSettlement;
    let expected = input.checkoutIntentId;
    const started = Date.now();
    try {
      if (provider === "nmi" && options.nmiOrderIdFor)
        expected = await options.nmiOrderIdFor({
          ownerKey: input.ownerKey,
          installationId: installed.id,
          checkoutIntentId: before.id,
          transactionId: reference,
        });
      observation = await watchCommerceProvider(
        "payments",
        await options.readerFor(installed),
      ).readSettlement(reference);
    } catch {
      return "unavailable";
    }
    if (!observation || observation.state === "unavailable")
      return "unavailable";
    if (
      observation.provider !== provider ||
      !expected?.trim() ||
      observation.state === "missing" ||
      observation.state === "ambiguous" ||
      observation.reference !== reference ||
      observation.merchantOrderId !== expected ||
      ((provider === "stripe" || provider === "micamp") &&
        (observation.ownerKey !== input.ownerKey || observation.live !== true))
    )
      return "conflict";
    return options.db.transaction(async (tx): Promise<Finding> => {
      // Keep provider IO outside the transaction. Recheck installation and intent
      // under locks before making any local change.
      const config = tx
        .select()
        .from(commercePaymentInstallations)
        .where(install(input))
        .limit(1);
      const [active] = await (action ? config.for("share") : config);
      if (
        !active ||
        active.status !== "enabled" ||
        active.provider !== installed.provider ||
        active.secret_alias !== installed.secret_alias ||
        active.updated_at.getTime() !== installed.updated_at.getTime()
      )
        return "conflict";
      const query = tx
        .select()
        .from(commerceCheckoutIntents)
        .where(filter)
        .limit(1);
      const [intent] = await (action ? query.for("update") : query);
      if (
        !intent ||
        intent.provider_session_id !== reference ||
        intent.request_digest !== before.request_digest ||
        Date.now() - started > 60_000
      )
        return "conflict";
      const amount = payable(intent),
        currency = intent.quote.currency.toUpperCase();
      if (
        !Number.isSafeInteger(amount) ||
        amount < 0 ||
        !/^[A-Z]{3}$/.test(currency) ||
        observation.amountCents !== amount ||
        observation.currency?.toUpperCase() !== currency
      )
        return "conflict";
      const orderQuery = tx
        .select()
        .from(commerceStorefrontOrders)
        .where(
          or(
            eq(commerceStorefrontOrders.intent_id, intent.id),
            and(
              eq(commerceStorefrontOrders.installation_id, installed.id),
              eq(commerceStorefrontOrders.provider_session_id, reference),
            ),
          ),
        )
        .limit(2);
      const orders = await (action ? orderQuery.for("update") : orderQuery);
      const [order] = orders;
      if (
        action?.expectedGiftCardOrderId !== undefined &&
        action.expectedGiftCardOrderId !== order?.id
      )
        return "conflict";
      if (
        action?.expectedDiscountOrderId !== undefined &&
        order?.id !== action.expectedDiscountOrderId
      )
        return "conflict";
      if (
        action?.expectedInventoryOrderId !== undefined &&
        order?.id !== action.expectedInventoryOrderId
      )
        return "conflict";
      if (
        orders.length > 1 ||
        (order &&
          (order.owner_key !== input.ownerKey ||
            order.installation_id !== installed.id ||
            order.intent_id !== intent.id ||
            order.provider_session_id !== reference ||
            order.amount_cents !== amount ||
            order.gift_card_cents !==
              (order.status === "gift_card_review" ||
              order.status === "discount_review"
                ? 0
                : (intent.quote.giftCard?.appliedCents ?? 0)) ||
            order.currency.toUpperCase() !== currency ||
            (order.provider_payment_id &&
              order.provider_payment_id !== observation.paymentId)))
      )
        return "conflict";
      if (observation.state === "reversed") return "reversed";
      if (observation.state !== "paid") {
        if (order || intent.status === "paid") return "unpaid_order";
        if (observation.state === "failed") return "failed";
        return observation.state === "pending" ? waiting(intent) : "conflict";
      }
      if (
        (amount > 0 && !observation.paymentId?.trim()) ||
        (provider === "nmi" && observation.paymentId !== reference)
      )
        return "conflict";
      if (order) {
        if (
          intent.status !== "paid" ||
          /refund|cancel|dispute/.test(order.status)
        )
          return "conflict";
        const jobs = await tx
          .select({
            attempts: commerceStorefrontFulfillmentJobs.attempts,
            status: commerceStorefrontFulfillmentJobs.status,
            updated: commerceStorefrontFulfillmentJobs.updated_at,
            lease: commerceStorefrontFulfillmentJobs.lease_expires_at,
          })
          .from(commerceStorefrontFulfillmentJobs)
          .where(eq(commerceStorefrontFulfillmentJobs.order_id, order.id))
          .limit(2);
        if (
          order.status === "gift_card_review" ||
          order.status === "discount_review" ||
          order.status === "inventory_review"
        ) {
          const discount = order.status === "discount_review",
            gift = order.status === "gift_card_review";
          const matches = discount
            ? intent.quote.discount
            : gift
              ? intent.quote.giftCard
              : intent.quote.inventory?.length;
          if ((await exposure(tx, order.id)).held || jobs.length || !matches)
            return "conflict";
          if (
            !action ||
            !(discount
              ? action.expectedDiscountOrderId
              : gift
                ? action.expectedGiftCardOrderId
                : action.expectedInventoryOrderId)
          )
            return order.status;
          const now = options.now ?? (() => new Date());
          const status = discount
            ? await allocatePayment(tx, intent, now)
            : gift
              ? await allocateGift(tx, intent, now)
              : (await settleInventory(tx, intent, now))
                ? "paid"
                : "inventory_review";
          if (status === order.status) return status;
          const [updated] = await tx
            .update(commerceStorefrontOrders)
            .set({
              status,
              gift_card_cents:
                status === "paid" || status === "inventory_review"
                  ? (intent.quote.giftCard?.appliedCents ?? 0)
                  : 0,
              updated_at: now(),
            })
            .where(eq(commerceStorefrontOrders.id, order.id))
            .returning();
          if (status === "paid") await queuePaidOrder(tx, intent, updated!);
          await emitStorefrontOrderEvent(tx, {
            kind: discount
              ? "discount_redeemed_after_review"
              : gift
                ? "gift_card_redeemed_after_review"
                : "inventory_released_for_fulfillment",
            orderId: order.id,
            ownerKey: order.owner_key,
            payload: { operatorId: action.operatorId, provider, status },
          });
          return status === "paid" ? "recovered" : status;
        }
        if (!jobs.length) return "missing_job";
        if (
          jobs.length > 1 ||
          (jobs[0]!.status === "pending" && jobs[0]!.attempts > 1) ||
          ["quarantined", "failed", "retry"].includes(jobs[0]!.status)
        )
          return "duplicate_risk";
        const job = jobs[0]!;
        if (
          job.status === "processing" &&
          (!job.lease || job.lease.getTime() <= Date.now())
        )
          return "duplicate_risk";
        if (
          job.status === "pending" &&
          Date.now() - job.updated.getTime() >= stale
        )
          return "stalled";
        if (job.status === "complete" && order.status === "fulfilled")
          return "matched";
        if (!["submitted", "processing", "pending"].includes(job.status))
          return "conflict";
        return "matched";
      }
      if (
        intent.status === "paid" ||
        !["open", "failed"].includes(intent.status)
      )
        return "conflict";
      if (!action) return "missing_order";
      await tx
        .update(commerceCheckoutIntents)
        .set({ status: "paid", updated_at: new Date() })
        .where(eq(commerceCheckoutIntents.id, intent.id));
      const allocated = await recordPaidOrder(
        tx,
        intent,
        {
          id: reference,
          paymentReferenceId: observation.paymentId,
          customerName: observation.customerName ?? null,
          customerEmail: observation.customerEmail ?? null,
          shippingAddress: observation.shippingAddress ?? null,
        },
        options.now ?? (() => new Date()),
        { source: "reconciliation", operatorId: action.operatorId, provider },
      );
      return allocated === "paid" ? "recovered" : allocated;
    });
  };
  return {
    inspect: (input: Target) => evaluate(input),
    async recover(input: Target & Recovery) {
      if (
        (input.expectedGiftCardOrderId !== undefined &&
          (!input.expectedGiftCardOrderId?.trim() ||
            input.expectedInventoryOrderId !== undefined ||
            input.expectedDiscountOrderId !== undefined)) ||
        (input.expectedDiscountOrderId !== undefined &&
          (input.expectedInventoryOrderId !== undefined ||
            !input.expectedDiscountOrderId?.trim())) ||
        options.allowRecovery !== true ||
        !input.operatorId?.trim() ||
        input.operatorId.length > 160 ||
        !input.expectedReference?.trim()
      )
        throw Error(
          "Explicit recovery authorization, operator and reference required",
        );
      return evaluate(input, {
        operatorId: input.operatorId,
        expectedReference: input.expectedReference,
        expectedGiftCardOrderId: input.expectedGiftCardOrderId,
        expectedDiscountOrderId: input.expectedDiscountOrderId,
        expectedInventoryOrderId: input.expectedInventoryOrderId,
      });
    },
    async audit(input: Scope & { after?: string; limit?: number }) {
      const limit = input.limit ?? 10;
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 50)
        throw Error("Audit 1 to 50 checkouts per page");
      const observedAt = Date.now();
      const rows = await options.db
        .select({ id: commerceCheckoutIntents.id })
        .from(commerceCheckoutIntents)
        .where(
          and(
            scope(input),
            input.after
              ? gt(commerceCheckoutIntents.id, input.after)
              : undefined,
          ),
        )
        .orderBy(asc(commerceCheckoutIntents.id))
        .limit(limit + 1);
      const findings: Array<{ checkoutIntentId: string; outcome: Finding }> =
        [];
      const counts: Partial<Record<Finding, number>> = {};
      for (const { id } of rows.slice(0, limit)) {
        const outcome = await evaluate({ ...input, checkoutIntentId: id });
        counts[outcome] = (counts[outcome] ?? 0) + 1;
        findings.push({ checkoutIntentId: id, outcome });
      }
      const next = rows.length > limit ? rows[limit - 1]!.id : null;
      return {
        findings,
        next,
        evidence: {
          contract: 1,
          package: "@absolutejs/commerce",
          kind: "checkout-reconciliation",
          observedAt,
          counts,
          complete: !input.after && !next,
        } as const,
      };
    },
  };
};
