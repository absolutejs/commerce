import { eq, sql } from "drizzle-orm";
import { expect, test } from "bun:test";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { getTableConfig, PgDialect } from "drizzle-orm/pg-core";
import * as schema from "./index";
import {
  type CheckoutSettlement,
  createStorefrontPaymentReconciliation,
  createStorefrontPaymentService,
} from "./storefrontPayments";

async function setup(
  pg: { exec: (query: string) => Promise<unknown> },
  db: import("./queries").CommerceDb,
) {
  const dialect = new PgDialect();
  const {
    commerceCheckoutIntents: intents,
    commerceStorefrontFulfillmentJobs: jobs,
    commerceStorefrontOrders: orders,
    commercePaymentInstallations: installs,
    commerceStorefrontOrderEvents: events,
  } = schema;
  // Build just the tables and unique constraints used by the payment service.
  for (const table of [
    intents,
    jobs,
    orders,
    installs,
    events,
    schema.commerceStorefrontOrderActions,
    schema.commerceStorefrontCases,
    schema.commerceStorefrontCaseEvidenceSubmissions,
    schema.commerceStorefrontCaseMessages,
    schema.commerceStorefrontCaseEscalations,
    schema.commerceStorefrontCaseEvents,
    schema.commerceMemberships,
    schema.commerceMembershipCollections,
    schema.commerceMembershipChanges,
    schema.commerceMembershipActions,
    schema.commerceRenewalWorkers,
    schema.commerceMembershipAccounts,
    schema.commerceMembershipInvoices,
    schema.commerceLoyalty,
    schema.commerceLoyaltyAccounts,
    schema.commerceLoyaltyLedger,
    schema.commerceGiftCards,
    schema.commerceGiftCardLedger,
    schema.commerceGiftCardHolds,
    schema.commerceProductVariants,
    schema.commerceInventoryReservations,
    schema.commerceDiscounts,
    schema.commerceDiscountRedemptions,
    schema.commerceFulfillmentAccounts,
    schema.commercePaymentEvents,
    schema.commercePaymentWebhookConnections,
    schema.commercePaymentWebhookReceipts,
  ]) {
    const { name, columns, indexes } = getTableConfig(table);
    const defs = columns.map((c) => {
      const value = c.default;
      const fallback =
        value === undefined
          ? ""
          : " default " +
            (typeof value?.queryChunks !== "undefined"
              ? dialect.sqlToQuery(value).sql
              : "'" +
                (typeof value === "object" ? JSON.stringify(value) : value) +
                "'");
      return (
        '"' +
        c.name +
        '" ' +
        c.getSQLType() +
        fallback +
        (c.primary ? " primary key" : "") +
        (c.notNull ? " not null" : "")
      );
    });
    for (const { config } of indexes)
      if (config.unique && !config.where)
        defs.push(
          "unique (" + config.columns.map((c) => c.name).join(",") + ")",
        );
    await pg.exec("create table " + name + " (" + defs.join(",") + ")");
  }
  await pg.exec(
    "create unique index cancel_once on commerce_storefront_order_actions(order_id) where type='cancel_refund'",
  );
  const ownerKey = "shop",
    installationId = crypto.randomUUID(),
    checkoutIntentId = crypto.randomUUID();
  await db.insert(installs).values({
    id: installationId,
    owner_key: ownerKey,
    provider: "stripe",
    label: "test",
    secret_alias: "secret",
    webhook_secret_alias: "wh",
    status: "enabled",
  });
  await db.insert(intents).values({
    id: checkoutIntentId,
    owner_key: ownerKey,
    installation_id: installationId,
    catalog_id: crypto.randomUUID(),
    idempotency_key: "one",
    request_digest: "digest",
    status: "open",
    cart: [],
    quote: { subtotalCents: 500, currency: "USD", lines: [] },
    provider_session_id: "cs_test",
  });
  return {
    db,
    installs,
    orders,
    events,
    intents,
    jobs,
    ownerKey,
    installationId,
    checkoutIntentId,
  };
}
async function fixture(
  run: (data: Awaited<ReturnType<typeof setup>>) => Promise<void>,
) {
  const pg = new PGlite();
  try {
    await run(await setup(pg, drizzle({ client: pg })));
  } finally {
    await pg.close();
  }
}
test(
  "a delayed checkout creates exactly one paid order and fulfillment job across retries",
  () =>
    fixture(
      async ({
        db,
        orders,
        jobs,
        events,
        intents,
        ownerKey,
        installationId,
        checkoutIntentId,
      }) => {
        const service = createStorefrontPaymentService({
          db,
          enabled: true,
          credentialAvailable: async () => true,
          paymentFor: async () => ({
            verifyWebhook: async (payload: string) => JSON.parse(payload),
          }),
        });
        const deliver = (
          id: string,
          type: string,
          paymentStatus: string | null,
          amountTotalCents = 500,
        ) =>
          service.processWebhook({
            ownerKey,
            installationId,
            signature: "fixture",
            payload: JSON.stringify({
              id,
              type: "checkout.session." + type,
              isComplete:
                type === "completed" || type === "async_payment_succeeded",
              isFailed: type === "async_payment_failed" || type === "expired",
              session: {
                id: "cs_test",
                paymentStatus,
                metadata: { checkoutIntentId, ownerKey },
                amountTotalCents,
                currency: "usd",
              },
            }),
          });
        const check = async (status: string, count: number) => {
          expect((await db.select().from(intents))[0].status).toBe(status);
          for (const table of [orders, jobs, events])
            expect(await db.select().from(table)).toHaveLength(count);
        };
        await deliver("pending", "completed", "unpaid");
        await deliver("missing", "completed", null);
        await deliver("free", "completed", "no_payment_required");
        await check("open", 0);
        await deliver("failure", "async_payment_failed", "unpaid");
        await check("failed", 0);
        await expect(
          deliver("wrong", "async_payment_succeeded", "paid", 300),
        ).rejects.toThrow();
        await check("failed", 0);
        await deliver("success", "async_payment_succeeded", "paid");
        await check("paid", 1);
        expect(
          (await deliver("late", "async_payment_failed", "unpaid")).status,
        ).toBe("paid");
        await deliver("expired", "expired", "unpaid");
        await deliver("stale", "completed", "unpaid");
        await deliver("second", "completed", "paid");
        expect(
          (await deliver("success", "async_payment_succeeded", "paid"))
            .duplicate,
        ).toBe(true);
        await check("paid", 1);
      },
    ),
  30000,
);
test(
  "read-only audits and explicit recovery share webhook order identity",
  () =>
    fixture(
      async ({
        db,
        intents,
        installs,
        jobs,
        orders,
        events,
        ownerKey,
        installationId,
        checkoutIntentId,
      }) => {
        const scope = { ownerKey, installationId },
          target = { ...scope, checkoutIntentId },
          action = {
            ...target,
            operatorId: "operator",
            expectedReference: "cs_test",
          };
        const paid = {
          state: "paid",
          provider: "stripe",
          live: true,
          reference: "cs_test",
          paymentId: "pi_test",
          merchantOrderId: checkoutIntentId,
          ownerKey,
          currency: "USD",
          amountCents: 500,
        } as const;
        let current: CheckoutSettlement = paid;
        const options = {
          db,
          readerFor: async () => ({ readSettlement: async () => current }),
        };
        const audit = createStorefrontPaymentReconciliation(options);
        const write = createStorefrontPaymentReconciliation({
          ...options,
          allowRecovery: true,
        });
        expect(await audit.inspect(target)).toBe("missing_order");
        const report = await audit.audit(scope);
        expect(report.evidence.counts).toEqual({ missing_order: 1 });
        for (const secret of [
          "cs_test",
          ownerKey,
          checkoutIntentId,
          installationId,
        ])
          expect(JSON.stringify(report.evidence)).not.toContain(secret);
        await expect(audit.recover(action)).rejects.toThrow();
        await expect(audit.audit({ ...scope, limit: 51 })).rejects.toThrow();
        expect(
          await write.recover({ ...action, expectedReference: "wrong" }),
        ).toBe("conflict");
        expect(await write.recover({ ...action, ownerKey: "other" })).toBe(
          "unavailable",
        );
        for (const override of [
          { live: false },
          { currency: "CAD" },
          { merchantOrderId: "other" },
          { reference: "wrong" },
          { ownerKey: "other" },
          { amountCents: 499 },
        ]) {
          current = { ...paid, ...override };
          expect(await write.recover(action)).toBe("conflict");
        }
        for (const state of [
          "pending",
          "failed",
          "reversed",
          "unavailable",
          "ambiguous",
        ] as const) {
          current = { ...paid, state };
          expect(await write.recover(action)).not.toBe("recovered");
        }
        expect(await db.select().from(orders)).toHaveLength(0);
        current = paid;
        const webhook = createStorefrontPaymentService({
          db,
          enabled: true,
          credentialAvailable: async () => true,
          paymentFor: async () => ({
            verifyWebhook: async () => ({
              id: "evt_race",
              isComplete: true,
              isFailed: false,
              type: "checkout.session.completed",
              session: {
                id: "cs_test",
                paymentStatus: "paid",
                metadata: target,
                amountTotalCents: 500,
                currency: "USD",
                paymentReferenceId: "pi_test",
              },
            }),
          }),
        });
        await Promise.all([
          write.recover(action),
          webhook.processWebhook({
            ...scope,
            payload: "example",
            signature: "test",
          }),
        ]);
        expect(await write.recover(action)).toBe("matched");
        for (const table of [orders, jobs, events])
          expect(await db.select().from(table)).toHaveLength(1);
        current = { ...paid, state: "pending" };
        expect(await audit.inspect(target)).toBe("unpaid_order");
        current = paid;
        await db.update(jobs).set({ attempts: 2 });
        expect(await write.recover(action)).toBe("duplicate_risk");
        await db.delete(jobs);
        expect(await write.recover(action)).toBe("missing_job");
        expect(await db.select().from(jobs)).toHaveLength(0);
      },
    ),
  30000,
);
test(
  "NMI requires exact stored transaction and trusted order binding, and rolls back failed recovery",
  () =>
    fixture(
      async ({
        db,
        intents,
        installs,
        jobs,
        orders,
        events,
        ownerKey,
        installationId,
        checkoutIntentId,
      }) => {
        await db.update(installs).set({ provider: "fortpoint" });
        await db.update(intents).set({ provider_session_id: "42" });
        const action = {
          ownerKey,
          installationId,
          checkoutIntentId,
          expectedReference: "42",
          operatorId: "operator",
        };
        const paid = {
          state: "paid",
          provider: "nmi",
          reference: "42",
          paymentId: "42",
          merchantOrderId: "legacy",
          currency: "USD",
          amountCents: 500,
        } as const;
        let current: CheckoutSettlement = paid;
        const options = {
          db,
          allowRecovery: true,
          providerFor: () => "nmi" as const,
          readerFor: async () => ({ readSettlement: async () => current }),
        };
        expect(
          await createStorefrontPaymentReconciliation(options).recover(action),
        ).toBe("conflict");
        const service = createStorefrontPaymentReconciliation({
          ...options,
          nmiOrderIdFor: async (input) =>
            input.transactionId === "42" ? "legacy" : "",
        });
        current = { ...paid, paymentId: "43" };
        expect(await service.recover(action)).toBe("conflict");
        current = paid;
        await db.$client.exec(
          "alter table commerce_storefront_fulfillment_jobs add constraint fail_insert check (false)",
        );
        await expect(service.recover(action)).rejects.toThrow();
        expect(await db.select().from(orders)).toHaveLength(0);
        expect((await db.select().from(intents))[0].status).toBe("open");
        await db.$client.exec(
          "alter table commerce_storefront_fulfillment_jobs drop constraint fail_insert",
        );
        expect(
          (
            await Promise.all([
              service.recover(action),
              service.recover(action),
            ])
          ).sort(),
        ).toEqual(["matched", "recovered"]);
        expect((await db.select().from(events))[0].payload).toEqual({
          operatorId: "operator",
          source: "reconciliation",
          provider: "nmi",
        });
        for (const table of [orders, jobs, events])
          expect(await db.select().from(table)).toHaveLength(1);
        const [first] = await db.select().from(intents);
        await db.insert(intents).values({
          ...first,
          id: crypto.randomUUID(),
          status: "creating",
          provider_session_id: null,
          idempotency_key: "second",
          created_at: new Date(0),
        });
        const page = await service.audit({
          ownerKey,
          installationId,
          limit: 1,
        });
        expect(page.evidence.complete).toBe(false);
        expect(page.next).toBeTruthy();
        const last = await service.audit({
          ownerKey,
          installationId,
          after: page.next!,
        });
        expect(last.next).toBeNull();
        expect(last.evidence.complete).toBe(false);
        expect(
          [...page.findings, ...last.findings].map((f) => f.outcome).sort(),
        ).toEqual(["matched", "stalled"]);
      },
    ),
  30000,
);

import { createStorefrontFulfillmentService } from "./storefrontFulfillment";
async function ready({
  db,
  orders,
  jobs,
  ownerKey,
  installationId,
  checkoutIntentId,
}: Awaited<ReturnType<typeof setup>>) {
  const id = crypto.randomUUID();
  await db.insert(schema.commerceFulfillmentAccounts).values({
    provider: "customcat",
    label: "test",
    owner_key: ownerKey,
    status: "enabled",
    secret_alias: "key",
  });
  await db.insert(orders).values({
    id,
    owner_key: ownerKey,
    catalog_id: crypto.randomUUID(),
    intent_id: checkoutIntentId,
    installation_id: installationId,
    provider_session_id: "cs_test",
    amount_cents: 500,
    lines: [],
    currency: "USD",
  });
  const [job] = await db
    .insert(jobs)
    .values({ order_id: id, payload: {} })
    .returning();
  return {
    ownerKey,
    jobId: job!.id,
    expectedExternalOrderId: "PO",
    expectedProviderOrderId: "CC",
    operatorId: "ops",
  };
}
const shippingResult = {
  providerOrderId: "CC",
  externalOrderId: "PO",
  status: "accepted",
  tracking: [],
  raw: { secret: "PRIVATE_MARKER" },
} as const;
function fulfillmentOptions(db: Awaited<ReturnType<typeof setup>>["db"]) {
  let submitted = 0,
    reads = 0,
    clock = Date.now() + 5000;
  const provider = {
    id: "customcat",
    async validateOrder() {
      return { valid: true, errors: [] };
    },
    async submitOrder() {
      submitted++;
      throw Error("timeout");
    },
    async getOrder() {
      throw Error("unexpected");
    },
    async getOrderByExternalId() {
      reads++;
      return { ...shippingResult, tracking: [] };
    },
  };
  const options = {
    db,
    enabled: true,
    allowRecovery: true,
    credentialAvailable: async () => true,
    leaseMs: 1000,
    reconcileMs: 500,
    now: () => new Date(clock),
    prepare: async () => ({
      externalOrderId: "PO",
      lines: [],
      recipient: {
        firstName: "a",
        lastName: "b",
        address1: "street",
        city: "city",
        country: "US",
        postalCode: "12345",
      },
    }),
    providerFor: async () => provider,
  };
  return {
    options,
    provider,
    advance: () => {
      clock += 2000;
    },
    submitted: () => submitted,
    reads: () => reads,
  };
}
test(
  "an ambiguous submission cannot be retried and can only be adopted by exact identity",
  () =>
    fixture(async (data) => {
      const input = await ready(data),
        { db, jobs, orders, events, ownerKey } = data;
      const { options, provider, advance, submitted, reads } =
        fulfillmentOptions(db);
      const service = createStorefrontFulfillmentService(options);
      expect((await service.runCycle("one"))[0]?.status).toBe("quarantined");
      await expect(service.retry(ownerKey, input.jobId)).rejects.toThrow(
        "job_not_retryable",
      );
      const audit = await service.audit({ ownerKey });
      expect(audit.evidence.counts).toEqual({ recoverable: 1 });
      expect(JSON.stringify(audit.evidence)).not.toContain(input.jobId);
      expect(await service.inspect({ ...input, ownerKey: "other" })).toBe(
        "conflict",
      );
      expect(reads()).toBe(1);
      await expect(
        createStorefrontFulfillmentService({
          ...options,
          allowRecovery: false,
        }).recover(input),
      ).rejects.toThrow();
      expect(
        await service.recover({ ...input, expectedProviderOrderId: "other" }),
      ).toBe("conflict");
      const original = provider.getOrderByExternalId;
      provider.getOrderByExternalId = async () => {
        throw Error("uncertain");
      };
      expect(await service.recover(input)).toBe("unavailable");
      provider.getOrderByExternalId = async () => ({
        ...shippingResult,
        externalOrderId: "other",
      });
      expect(await service.recover(input)).toBe("conflict");
      provider.getOrderByExternalId = original;
      expect(await db.select().from(events)).toHaveLength(0);
      expect(await service.recover(input)).toBe("recovered");
      expect(await service.recover(input)).toBe("matched");
      expect((await db.select().from(events))[0].payload.operatorId).toBe(
        "ops",
      );
      advance();
      await service.runCycle("one");
      expect(await service.inspect(input)).toBe("matched");
      advance();
      provider.getOrderByExternalId = async () => ({
        ...shippingResult,
        status: "shipped",
        tracking: [{ trackingNumber: "T" }],
      });
      expect((await service.runCycle("one"))[0]?.status).toBe("complete");
      expect((await db.select().from(orders))[0].status).toBe("fulfilled");
      const [job] = await db.select().from(jobs);
      expect(job.result.recovery.operatorId).toBe("ops");
      expect(job.result.raw).toBeUndefined();
      expect(submitted()).toBe(1);
      expect(await service.inspect(input)).toBe("matched");
      await expect(
        service.quarantine(ownerKey, input.jobId, "late"),
      ).rejects.toThrow();
    }),
  30000,
);
test(
  "a worker cannot overwrite quarantine or revive a refunded order",
  () =>
    fixture(async (data) => {
      const input = await ready(data),
        { db, orders, ownerKey, jobs } = data;
      const { options, provider } = fulfillmentOptions(db);
      const service = createStorefrontFulfillmentService(options);
      provider.submitOrder = async () => {
        await service.quarantine(ownerKey, input.jobId, "operator");
        return shippingResult;
      };
      expect((await service.runCycle("one"))[0]?.status).toBe("stale");
      expect((await db.select().from(jobs))[0].status).toBe("quarantined");
      provider.getOrderByExternalId = async () => {
        await db.update(orders).set({ status: "refunded" });
        return shippingResult;
      };
      expect(await service.recover(input)).toBe("conflict");
      expect((await db.select().from(orders))[0].status).toBe("refunded");
      expect((await db.select().from(jobs))[0].status).toBe("quarantined");
    }),
  30000,
);
test(
  "preflight failures can retry and lease expiry cannot overwrite the next generation",
  () =>
    fixture(async (data) => {
      const input = await ready(data),
        { db, ownerKey, jobs } = data;
      const { options, provider, advance } = fulfillmentOptions(db);
      const service = createStorefrontFulfillmentService(options);
      const validate = provider.validateOrder;
      provider.validateOrder = async () => ({
        valid: false,
        errors: [{ message: "invalid" }],
      });
      expect((await service.runCycle("same"))[0]?.status).toBe("failed");
      expect(await service.inspect(input)).toBe("retryable");
      await service.retry(ownerKey, input.jobId);
      provider.validateOrder = validate;
      provider.submitOrder = async () => {
        advance();
        await service.runCycle("same");
        return shippingResult;
      };
      expect((await service.runCycle("same"))[0]?.status).toBe("stale");
      expect((await db.select().from(jobs))[0].status).toBe("quarantined");
      expect(await service.recover(input)).toBe("recovered");
    }),
  30000,
);
test(
  "route multiple installations explicitly and guard a duplicated PO before submission",
  () =>
    fixture(async (data) => {
      const input = await ready(data);
      const { db, ownerKey, jobs, orders } = data;
      const { options, submitted } = fulfillmentOptions(db);
      const [account] = await db
        .select()
        .from(schema.commerceFulfillmentAccounts);
      await db.insert(schema.commerceFulfillmentAccounts).values({
        provider: "dubow",
        owner_key: ownerKey,
        label: "second",
        status: "enabled",
      });
      const service = createStorefrontFulfillmentService(options);
      expect((await service.runCycle("one"))[0]?.status).toBe("failed");
      expect(submitted()).toBe(0);
      const routed = createStorefrontFulfillmentService({
        ...options,
        installationFor: async () => account!.id,
      });
      await routed.retry(ownerKey, input.jobId);
      expect((await routed.runCycle("one"))[0]?.status).toBe("quarantined");
      const [order] = await db.select().from(orders);
      const other = crypto.randomUUID();
      await db.insert(orders).values({
        ...order!,
        id: other,
        intent_id: crypto.randomUUID(),
        provider_session_id: "different",
      });
      await db.insert(jobs).values({ order_id: other, payload: {} });
      // Bun SQL stores a portable JSON parameter as a JSON string.
      await db
        .update(jobs)
        .set({ request: sql`to_jsonb(${jobs.request}::text)` })
        .where(eq(jobs.id, input.jobId));
      expect((await routed.runCycle("two"))[0]?.status).toBe("failed");
      expect(submitted()).toBe(1);
    }),
  30000,
);

test(
  "deny checkout serializes the last unit, expiry, late settlement and reviewed restock",
  () => fixture(inventoryScenario),
  30000,
);

// Optional integration run against a disposable PostgreSQL Unix socket.
if (process.env.COMMERCE_TEST_PG_SOCKET)
  for (const scenario of [
    inventoryScenario,
    discountScenario,
    giftScenario,
    loyaltyScenario,
    discountPlanScenario,
    planScenario,
    selfScenario,
    workerScenario,
    renewalGuardScenario,
    membershipScenario,
    disputeScenario,
  ])
    test(
      scenario.name + " across eight PostgreSQL connections",
      async () => {
        const { SQL } = await import("bun");
        const { drizzle: pgDrizzle } = await import("drizzle-orm/bun-sql");
        const name = "stock_" + crypto.randomUUID().replaceAll("-", "");
        const options = {
          adapter: "postgres",
          path: process.env.COMMERCE_TEST_PG_SOCKET,
          username: "fixture",
          database: "postgres",
        };
        const admin = new SQL({ ...options, max: 1 });
        const client = new SQL({
          ...options,
          max: 8,
          connection: { search_path: name },
        });
        try {
          await admin.unsafe("create schema " + name);
          try {
            const pids = await Promise.all(
              Array.from({ length: 8 }, () =>
                client.unsafe("select pg_backend_pid() as pid, pg_sleep(0.1)"),
              ),
            );
            expect(new Set(pids.map((rows) => rows[0].pid)).size).toBe(8);
            await scenario(
              await setup(
                { exec: (sql) => client.unsafe(sql) },
                pgDrizzle({ client }),
              ),
            );
          } finally {
            await admin.unsafe("drop schema " + name + " cascade");
          }
        } finally {
          await client.close();
          await admin.close();
        }
      },
      30000,
    );

async function inventoryScenario({
  db,
  ownerKey,
  installationId,
  jobs,
  orders,
  events,
}: Awaited<ReturnType<typeof setup>>) {
  const variants = schema.commerceProductVariants,
    holds = schema.commerceInventoryReservations;
  await db.insert(variants).values(
    ["a", "b"].map((id) => ({
      id,
      sku: id,
      product_id: "tee",
      inventory_policy: "deny",
      inventory_quantity: 1,
      options: {},
    })),
  );
  let clock = Date.now(),
    calls = 0,
    offline = false;
  const base = {
    db,
    now: () => new Date(clock),
    enabled: true,
    credentialAvailable: async () => true,
    paymentFor: async () => ({
      createCheckout: async ({ idempotencyKey }: any) => {
        calls++;
        if (offline) throw Error("timeout");
        return { id: "session-" + idempotencyKey };
      },
      verifyWebhook: async (payload: string) => JSON.parse(payload),
    }),
  };
  const service = createStorefrontPaymentService({
    ...base,
    inventoryHoldMs: 60000,
  });
  const catalog = {
    id: crypto.randomUUID(),
    ownerKey,
    status: "active",
    currency: "USD",
    slug: "shop",
  };
  const storefront = {
    catalog,
    listings: [
      {
        listing: {
          id: "listing",
          status: "active",
          basePriceCents: 500,
          customization: {},
          customizationMode: "none",
        },
        product: { title: "tee" },
        variants: ["a", "b"].map((id) => ({
          id,
          inventoryPolicy: "deny",
          available: true,
          inventoryQuantity: 10,
        })),
      },
    ],
  };
  const checkout = (idempotencyKey: string, ids = ["a"]) =>
    service.checkout({
      ownerKey,
      installationId,
      idempotencyKey,
      orderAccessToken: "token",
      lines: ids.map((variantId) => ({
        listingId: "listing",
        variantId,
        quantity: 1,
      })),
      storefront,
      successUrl: "ok",
      cancelUrl: "cancel",
    });
  const pay = (
    checkoutIntentId: string,
    success = true,
    amountTotalCents = 500,
  ) =>
    service.processWebhook({
      ownerKey,
      installationId,
      signature: "fixture",
      payload: JSON.stringify({
        id: crypto.randomUUID(),
        type: success
          ? "checkout.session.completed"
          : "checkout.session.expired",
        isComplete: success,
        isFailed: !success,
        session: {
          id: "session-" + checkoutIntentId,
          paymentStatus: success ? "paid" : "unpaid",
          paymentReferenceId: "pi-" + checkoutIntentId,
          metadata: { ownerKey, checkoutIntentId },
          amountTotalCents,
          currency: "USD",
        },
      }),
    });
  const stock = async () =>
    (await db.select().from(variants).orderBy(variants.id)).map(
      (row) => row.inventory_quantity,
    );
  const count = async () => (await db.select().from(holds)).length;
  expect(() =>
    createStorefrontPaymentService({ ...base, inventoryHoldMs: 0 }),
  ).toThrow();
  const race = await Promise.allSettled(
    Array.from({ length: 8 }, (_, i) => checkout("cart" + i)),
  );
  expect(race.filter((item) => item.status === "fulfilled")).toHaveLength(1);
  for (const item of race)
    if (item.status === "rejected")
      expect(item.reason.code).toBe("variant_unavailable");
  const idx = race.findIndex((item) => item.status === "fulfilled");
  expect(calls).toBe(1);
  const first = (await checkout("cart" + idx)).checkoutIntentId;
  expect(calls).toBe(1);
  expect(await count()).toBe(1);
  await expect(checkout("both", ["b", "a"])).rejects.toThrow(
    "variant_unavailable",
  );
  expect(await count()).toBe(1);
  expect(await stock()).toEqual([1, 1]);
  clock += 60000;
  await expect(checkout("cart" + idx)).rejects.toThrow(
    "inventory_hold_expired",
  );
  const second = (await checkout("second")).checkoutIntentId;
  await pay(first);
  await pay(first);
  const [order] = await db.select().from(orders);
  expect(order.status).toBe("inventory_review");
  expect(await db.select().from(jobs)).toHaveLength(0);
  expect(await stock()).toEqual([1, 1]);
  const action = {
    ownerKey,
    installationId,
    checkoutIntentId: first,
    expectedReference: "session-" + first,
    operatorId: "operator",
  };
  let state = "paid";
  const review = createStorefrontPaymentReconciliation({
    ...base,
    allowRecovery: true,
    readerFor: async () => ({
      readSettlement: async () => ({
        provider: "stripe",
        state,
        live: true,
        ownerKey,
        reference: action.expectedReference,
        paymentId: "pi-" + first,
        merchantOrderId: first,
        currency: "USD",
        amountCents: 500,
      }),
    }),
  });
  const release = { ...action, expectedInventoryOrderId: order.id };
  expect(await review.inspect(action)).toBe("inventory_review");
  expect(
    await review.recover({ ...release, expectedInventoryOrderId: "wrong" }),
  ).toBe("conflict");
  expect(await review.recover(release)).toBe("inventory_review");
  await Promise.all([pay(second), pay(second)]);
  await pay(second, false);
  expect(await stock()).toEqual([0, 1]);
  expect(await count()).toBe(0);
  await db
    .update(variants)
    .set({ inventory_quantity: 1 })
    .where(eq(variants.id, "a"));
  state = "reversed";
  expect(await review.recover(release)).toBe("reversed");
  state = "paid";
  expect(await review.recover(action)).toBe("inventory_review");
  expect(
    (
      await Promise.all([review.recover(release), review.recover(release)])
    ).sort(),
  ).toEqual(["matched", "recovered"]);
  expect(await stock()).toEqual([0, 1]);
  expect(await db.select().from(jobs)).toHaveLength(2);
  const audit = await db
    .select()
    .from(events)
    .where(eq(events.kind, "inventory_released_for_fulfillment"));
  expect(audit).toHaveLength(1);
  expect(audit[0].payload.operatorId).toBe("operator");
  offline = true;
  await expect(checkout("timeout", ["b"])).rejects.toThrow("timeout");
  offline = false;
  await expect(checkout("other", ["b"])).rejects.toThrow("variant_unavailable");
  const retry = await checkout("timeout", ["b"]);
  await pay(retry.checkoutIntentId, false);
  expect(await count()).toBe(0);
  const next = await checkout("other", ["b"]);
  await pay(next.checkoutIntentId);
  expect(await stock()).toEqual([0, 0]);
  await pay(retry.checkoutIntentId);
  const [held] = await db
    .select()
    .from(orders)
    .where(eq(orders.intent_id, retry.checkoutIntentId));
  expect(held.status).toBe("inventory_review");
  let refunds = 0;
  const actions = schema.createStorefrontOrderService({
    db,
    actionsEnabled: true,
    refundPayment: async () => {
      refunds++;
      return { status: "succeeded" };
    },
    cancelFulfillment: async () => {
      throw Error("unexpected supplier cancellation");
    },
  });
  await actions.requestCancellation({
    ownerKey,
    orderId: held.id,
    idempotencyKey: "refund",
    reason: "out of stock",
    requestedBy: "ops",
  });
  await actions.runActionCycle("worker");
  expect(refunds).toBe(1);
  expect(
    (await db.select().from(orders).where(eq(orders.id, held.id)))[0].status,
  ).toBe("cancelled_refunded");
  expect(await stock()).toEqual([0, 0]);

  // A recount can invalidate one line after reservation. Never partially debit.
  await db.update(variants).set({ inventory_quantity: 1 });
  const mixed = await checkout("mixed", ["a", "b"]);
  await db
    .update(variants)
    .set({ inventory_quantity: 0 })
    .where(eq(variants.id, "b"));
  await pay(mixed.checkoutIntentId, true, 1000);
  expect(await count()).toBe(0);
  expect(await stock()).toEqual([1, 0]);
  expect(await db.select().from(jobs)).toHaveLength(3);
  // Exchange and checkout compete for the same last unit.
  await db
    .update(variants)
    .set({ inventory_quantity: 6 })
    .where(eq(variants.id, "a"));
  await db
    .update(variants)
    .set({ inventory_quantity: 1 })
    .where(eq(variants.id, "b"));
  const delivered = await checkout("delivered", Array(6).fill("a"));
  const id = delivered.checkoutIntentId;
  await pay(id, true, 3000);
  const [original] = await db
    .update(orders)
    .set({ status: "fulfilled" })
    .where(eq(orders.intent_id, id))
    .returning();
  let wrong = {};
  const care = schema.createStorefrontAftercareService({
    db,
    enabled: true,
    notify: async () => {},
    now: base.now,
    readExchangePayment: async (input) => ({
      ...input,
      status: "paid",
      currency: "USD",
      amountCents: 100,
      ...wrong,
    }),
  });
  const open = (lineIndex: number, k: string, kind = "exchange") =>
    care.openCustomerCase({
      ownerKey,
      accessToken: "token",
      checkoutIntentId: id,
      idempotencyKey: k,
      kind,
      reason: "wrong size",
      subject: "size",
      lines: [{ lineIndex, quantity: 1 }],
    });
  const target = (caseId: string) => ({ ownerKey, caseId, operatorId: "ops" });
  const approve = (caseId: string, price = 600) =>
    care.approveExchange({
      ...target(caseId),
      storefront: {
        ...storefront,
        listings: [
          {
            ...storefront.listings[0],
            listing: {
              ...storefront.listings[0].listing,
              basePriceCents: price,
            },
          },
        ],
      },
      lines: [{ listingId: "listing", variantId: "b", quantity: 1 }],
    });
  const inspect = (caseId: string, lineIndex: number, restock = true) =>
    care.inspectReturn({ ...target(caseId), lines: [{ lineIndex, restock }] });
  const owners = await Promise.allSettled(
    Array.from({ length: 8 }, (_, i) => open(0, "claim" + i)),
  );
  expect(owners.filter((x) => x.status === "fulfilled")).toHaveLength(1);
  const winner = "claim" + owners.findIndex((x) => x.status === "fulfilled");
  const x = await open(0, winner);
  await expect(open(1, winner)).rejects.toThrow();
  await expect(open(0, "duplicate", "return")).rejects.toThrow();
  await expect(open(6, "outside")).rejects.toThrow();
  await expect(inspect(x.id, 0)).rejects.toThrow();
  const blocked = await checkout("competing", ["b"]);
  await expect(approve(x.id)).rejects.toThrow();
  await pay(blocked.checkoutIntentId, false);
  await Promise.all([approve(x.id), approve(x.id)]);
  expect(await stock()).toEqual([0, 0]);
  await expect(checkout("competing2", ["b"])).rejects.toThrow();
  await expect(approve(x.id, 400)).rejects.toThrow();
  await Promise.all([
    care.cancelExchange(target(x.id)),
    care.cancelExchange(target(x.id)),
  ]);
  expect(await stock()).toEqual([0, 1]);
  const up = await open(0, "upgrade");
  const accepted = await approve(up.id);
  expect(accepted.claim.exchange.differenceCents).toBe(100);
  const finish = {
    ...target(up.id),
    replacementReference: "fulfillment-1",
    paymentId: "delta-1",
  };
  await expect(care.completeExchange(finish)).rejects.toThrow();
  await expect(inspect(up.id, 1)).rejects.toThrow();
  await Promise.all(Array.from({ length: 8 }, () => inspect(up.id, 0)));
  expect(await stock()).toEqual([1, 0]);
  await expect(inspect(up.id, 0, false)).rejects.toThrow();
  await expect(care.cancelExchange(target(up.id))).rejects.toThrow();
  for (wrong of [
    { caseId: x.id },
    { installationId: "bad" },
    { ownerKey: "other" },
    { currency: "EUR" },
    { status: "pending" },
    { amountCents: 101 },
    { paymentId: "other" },
  ])
    await expect(care.completeExchange(finish)).rejects.toThrow();
  wrong = {};
  await Promise.all([
    care.completeExchange(finish),
    care.completeExchange(finish),
  ]);
  await expect(
    care.completeExchange({ ...finish, replacementReference: "new" }),
  ).rejects.toThrow();
  await expect(open(0, "again")).rejects.toThrow();
  await db
    .update(variants)
    .set({ inventory_quantity: 3 })
    .where(eq(variants.id, "b"));
  const down = await open(1, "downgrade");
  await approve(down.id, 400);
  await inspect(down.id, 1, false);
  const reduce = { ...target(down.id), replacementReference: "fulfillment-2" };
  await expect(
    care.completeExchange({ ...reduce, replacementReference: "fulfillment-1" }),
  ).rejects.toThrow();
  const credits = await Promise.all(
    Array.from({ length: 8 }, () => care.completeExchange(reduce)),
  );
  expect(new Set(credits.map((r) => r.credit.id)).size).toBe(1);
  expect(credits[0].credit.balance_cents).toBe(100);
  expect((await schema.auditGiftCards(db, { ownerKey })).evidence.matched).toBe(
    1,
  );
  expect(await stock()).toEqual([1, 2]);
  const nextUp = await open(2, "next-up");
  await approve(nextUp.id);
  await inspect(nextUp.id, 2, false);
  await expect(
    care.completeExchange({
      ...finish,
      caseId: nextUp.id,
      replacementReference: "fulfillment-3",
    }),
  ).rejects.toThrow();
  await care.completeExchange({
    ...finish,
    caseId: nextUp.id,
    replacementReference: "fulfillment-3",
    paymentId: "delta-2",
  });
  const even = await open(3, "even");
  await approve(even.id, 500);
  await inspect(even.id, 3, false);
  await care.completeExchange({
    ...target(even.id),
    replacementReference: "even",
  });
  expect(await stock()).toEqual([1, 0]);
  const r = await open(4, "return", "return");
  const approveReturn = {
    ownerKey,
    caseId: r.id,
    idempotencyKey: "approve",
    expectedUpdatedAt: r.updated_at,
    status: "approved",
  };
  await care.transition(approveReturn);
  const refund = {
    ownerKey,
    caseId: r.id,
    orderId: original.id,
    requestedBy: "ops",
    reason: "retained fee",
    amountCents: 490,
    idempotencyKey: "partial",
  };
  const partial = schema.createStorefrontOrderService({
    db,
    actionsEnabled: true,
    refundPayment: async () => {
      throw Error();
    },
    refundPaymentAmount: async (i) => ({
      amountCents: i.amountCents,
      status: "succeeded",
      providerRefundId: "partial",
    }),
  });
  await expect(partial.requestRefund(refund)).rejects.toThrow();
  await inspect(r.id, 4);
  await expect(
    partial.requestRefund({ ...refund, amountCents: 501 }),
  ).rejects.toThrow();
  await expect(
    partial.requestRefund({ ...refund, reason: " " }),
  ).rejects.toThrow();
  // A cancellation refused because the order had shipped keeps its record and
  // does not block the return's refund.
  const {
    commerceStorefrontOrders: placed,
    commerceStorefrontFulfillmentJobs,
  } = schema;
  await db
    .update(placed)
    .set({ status: "fulfillment_submitted" })
    .where(eq(placed.id, original.id));
  await db
    .update(commerceStorefrontFulfillmentJobs)
    .set({ status: "complete" })
    .where(eq(commerceStorefrontFulfillmentJobs.order_id, original.id));
  await partial.requestCancellation({
    ownerKey,
    orderId: original.id,
    requestedBy: "customer",
    reason: "changed my mind",
    idempotencyKey: "too-late",
  });
  expect((await partial.runActionCycle("ops"))[0].status).toBe("rejected");
  const [shipped] = await db
    .select()
    .from(placed)
    .where(eq(placed.id, original.id));
  expect(shipped.status).toBe("fulfilled");
  await partial.requestRefund(refund);
  await care.addCustomerMessage({
    ownerKey,
    caseId: r.id,
    accessToken: "token",
    checkoutIntentId: id,
    body: "hello",
    idempotencyKey: "question",
  });
  expect((await care.getOwnerCase(ownerKey, r.id)).status).toBe("approved");
  expect((await partial.runActionCycle("ops"))[0].status).toBe("complete");
  await expect(open(4, "duplicate2")).rejects.toThrow();
  expect(await stock()).toEqual([2, 0]);
  const abandoned = await open(5, "abandoned", "return");
  await care.transition({
    ...approveReturn,
    caseId: abandoned.id,
    expectedUpdatedAt: abandoned.updated_at,
  });
  clock += 86400000 * 8;
  expect((await care.auditReturns({ ownerKey })).evidence.conflicts).toBe(1);
  await care.cancelReturn(target(abandoned.id));
  expect((await care.auditReturns({ ownerKey })).evidence.conflicts).toBe(0);
  const reopened = await open(5, "new", "return");
  expect(reopened.lines).toEqual([{ lineIndex: 5, quantity: 1 }]);
  await expect(
    care.assignReturn({
      ...target(reopened.id),
      ownerKey: "other",
      lines: reopened.lines,
    }),
  ).rejects.toThrow();
}

test(
  "discount holds, exact charges, capacity review and refunds",
  () => fixture(discountScenario),
  30000,
);

async function discountScenario({
  db,
  ownerKey,
  installationId,
  jobs,
  orders,
  events,
}: Awaited<ReturnType<typeof setup>>) {
  const codes = schema.commerceDiscounts,
    uses = schema.commerceDiscountRedemptions,
    variants = schema.commerceProductVariants;
  let clock = Date.now();
  const code = "SAVE",
    now = () => new Date(clock);
  const offer = {
    owner_key: ownerKey,
    code,
    currency: "USD",
    max_uses: 1,
    amount_off: 1,
  };
  await db
    .insert(codes)
    .values([
      offer,
      { ...offer, code: "OTHER", owner_key: "other" },
      { ...offer, code: "OLD", owner_key: null },
      { ...offer, code: "EUR", currency: "EUR" },
      { ...offer, code: "ENDED", expires_at: now() },
      { ...offer, code: "BROKEN", percent_off: 20 },
      { ...offer, code: "FREE", amount_off: null, percent_off: 100 },
    ]);
  const storefront = {
    catalog: {
      id: crypto.randomUUID(),
      ownerKey,
      currency: "USD",
      slug: "shop",
      status: "active",
    },
    listings: [
      {
        listing: {
          id: "listing",
          status: "active",
          basePriceCents: 100,
          customization: {},
          customizationMode: "none",
        },
        product: { title: "Shirt" },
        variants: [
          {
            id: "shirt",
            inventoryPolicy: "deny",
            inventoryQuantity: 90,
            available: true,
          },
        ],
      },
    ],
  };
  const sessions = new Map();
  const service = createStorefrontPaymentService({
    db,
    now,
    enabled: true,
    inventoryHoldMs: 1000,
    credentialAvailable: async () => true,
    paymentFor: async () => ({
      createCheckout: async (input) => {
        sessions.set(input.idempotencyKey, input);
        return { id: "cs_" + input.idempotencyKey };
      },
      verifyWebhook: async (body) => JSON.parse(body),
    }),
  });
  const checkout = (idempotencyKey: string, discountCode = code, extra = {}) =>
    service.checkout({
      ownerKey,
      installationId,
      idempotencyKey,
      discountCode,
      orderAccessToken: "token",
      storefront,
      lines: [{ listingId: "listing", variantId: "shirt", quantity: 3 }],
      successUrl: "ok",
      cancelUrl: "cancel",
      ...extra,
    });
  const pay = (id: string, amount = 299, failed = false) =>
    service.processWebhook({
      ownerKey,
      installationId,
      signature: "fixture",
      payload: JSON.stringify({
        id: crypto.randomUUID(),
        type: failed
          ? "checkout.session.expired"
          : "checkout.session.completed",
        isComplete: !failed,
        isFailed: failed,
        session: {
          id: "cs_" + id,
          metadata: { checkoutIntentId: id, ownerKey },
          currency: "usd",
          amountTotalCents: amount,
          paymentReferenceId: amount ? "pi_" + id : null,
          paymentStatus: failed
            ? "unpaid"
            : amount
              ? "paid"
              : "no_payment_required",
        },
      }),
    });
  const used = async () =>
    (await db.select().from(codes).where(eq(codes.code, code)))[0]!.used_count;
  const stock = async () =>
    (await db.select().from(variants))[0]!.inventory_quantity;
  const order = async (id: string) =>
    (await db.select().from(orders).where(eq(orders.intent_id, id)))[0]!;
  for (const bad of [
    "OTHER",
    "OLD",
    "EUR",
    "BROKEN",
    "ENDED",
    "unknown",
    "",
    " SAVE",
    ["SAVE", "FREE"],
  ])
    await expect(checkout("bad", bad)).rejects.toThrow("discount_unavailable");
  await expect(checkout("stack", code, { couponId: "two" })).rejects.toThrow(
    "discount_unavailable",
  );
  await expect(
    checkout("stack", code, { discountCodes: [code] }),
  ).rejects.toThrow("discount_unavailable");
  await expect(checkout("no-stock")).rejects.toThrow("variant_unavailable");
  expect(await db.select().from(uses)).toHaveLength(0);
  await db.insert(variants).values({
    id: "shirt",
    sku: "shirt",
    product_id: "tee",
    inventory_policy: "deny",
    inventory_quantity: 30,
    options: {},
  });
  const contenders = await Promise.allSettled(
    Array.from({ length: 8 }, (_, i) => checkout("limited" + i)),
  );
  expect(contenders.filter((row) => row.status === "fulfilled")).toHaveLength(
    1,
  );
  for (const row of contenders)
    if (row.status === "rejected")
      expect(row.reason.code).toBe("discount_unavailable");
  const winner =
    "limited" + contenders.findIndex((row) => row.status === "fulfilled");
  const first = (await checkout(winner)).checkoutIntentId;
  await expect(checkout(winner, "FREE")).rejects.toThrow(
    "checkout_identity_conflict",
  );
  expect(sessions.size).toBe(1);
  expect(
    sessions
      .get(first)
      .lineItems.map((item) => [item.amountCents, item.quantity]),
  ).toEqual([
    [99, 1],
    [100, 2],
  ]);
  expect(await used()).toBe(0);
  expect(await db.select().from(uses)).toHaveLength(1);
  await expect(pay(first, 300)).rejects.toThrow("payment_amount_mismatch");
  await pay(first, 299, true);
  const second = (await checkout("replacement")).checkoutIntentId;
  clock += 1000;
  await expect(checkout("replacement")).rejects.toThrow("hold_expired");
  const third = (await checkout("current")).checkoutIntentId;
  await pay(second);
  const held = await order(second);
  expect(held.status).toBe("discount_review");
  expect(held.amount_cents).toBe(299);
  expect(await db.select().from(jobs)).toHaveLength(0);
  expect(await stock()).toBe(30);
  await Promise.all([pay(third), pay(third)]);
  await pay(third, 299, true);
  expect(await used()).toBe(1);
  expect(await stock()).toBe(27);
  const target = { ownerKey, installationId, checkoutIntentId: second };
  const action = {
    ...target,
    expectedReference: "cs_" + second,
    operatorId: "ops",
  };
  let state = "paid";
  const review = createStorefrontPaymentReconciliation({
    db,
    now,
    allowRecovery: true,
    readerFor: async () => ({
      readSettlement: async () => ({
        state,
        provider: "stripe",
        live: true,
        ownerKey,
        reference: action.expectedReference,
        paymentId: "pi_" + second,
        merchantOrderId: second,
        currency: "USD",
        amountCents: 299,
      }),
    }),
  });
  const release = { ...action, expectedDiscountOrderId: held.id };
  expect(await review.inspect(target)).toBe("discount_review");
  expect(
    await review.recover({ ...release, expectedDiscountOrderId: "wrong" }),
  ).toBe("conflict");
  expect(await review.recover(release)).toBe("discount_review");
  await db.update(codes).set({ max_uses: 2 }).where(eq(codes.code, code));
  expect(await review.recover(action)).toBe("discount_review");
  state = "reversed";
  expect(await review.recover(release)).toBe("reversed");
  state = "paid";
  expect(
    (
      await Promise.all([review.recover(release), review.recover(release)])
    ).sort(),
  ).toEqual(["matched", "recovered"]);
  expect(await used()).toBe(2);
  expect(await stock()).toBe(24);
  expect(await db.select().from(jobs)).toHaveLength(2);
  expect(
    await db
      .select()
      .from(events)
      .where(eq(events.kind, "discount_redeemed_after_review")),
  ).toHaveLength(1);
  await pay(first);
  expect((await order(first)).status).toBe("discount_review");
  const actions = schema.createStorefrontOrderService({
    db,
    actionsEnabled: true,
    refundPayment: async () => ({ status: "succeeded" }),
  });
  for (const id of [first, third]) {
    await actions.requestCancellation({
      ownerKey,
      orderId: (await order(id)).id,
      idempotencyKey: id,
      requestedBy: "ops",
      reason: "test",
    });
    await actions.runActionCycle("ops");
    expect((await order(id)).status).toBe("cancelled_refunded");
  }
  expect(await used()).toBe(2);
  await expect(checkout("capped")).rejects.toThrow("discount_unavailable");
  const free = await checkout("free", "FREE");
  expect(free.quote.discount.totalCents).toBe(0);
  await pay(free.checkoutIntentId, 0);
  expect((await order(free.checkoutIntentId)).amount_cents).toBe(0);
  await db
    .insert(codes)
    .values({ ...offer, code: "SOON", expires_at: new Date(clock + 500) });
  const soon = await checkout("near", "SOON");
  expect(soon.quote.discount.holdExpiresAt).toBe(clock + 500);
  const [reservation] = await db
    .select()
    .from(schema.commerceInventoryReservations)
    .where(
      eq(schema.commerceInventoryReservations.intent_id, soon.checkoutIntentId),
    );
  expect(reservation.expires_at.getTime()).toBe(clock + 500);
  clock += 500;
  await pay(soon.checkoutIntentId);
  expect((await order(soon.checkoutIntentId)).status).toBe("discount_review");
  await db.insert(codes).values({ ...offer, code: "CHANGE" });
  const changed = await checkout("change", "CHANGE");
  await db.update(codes).set({ amount_off: 2 }).where(eq(codes.code, "CHANGE"));
  await pay(changed.checkoutIntentId);
  expect((await order(changed.checkoutIntentId)).status).toBe(
    "discount_review",
  );
  expect(await used()).toBe(2);
}

test(
  "gift cards share held capacity, exact spends and original-source refunds",
  () => fixture(giftScenario),
  30000,
);

async function giftScenario({
  db,
  ownerKey,
  installationId,
  orders,
  jobs,
}: Awaited<ReturnType<typeof setup>>) {
  const buyer = { ownerKey, currency: "USD", customerId: "PRIVATE-BUYER" },
    parent = { ...buyer, customerId: "PRIVATE-PARENT" };
  const policy = {
    customerId: buyer.customerId,
    pointsPerUnit: 2,
    unitCents: 100,
    referralPoints: 5,
  };
  const points = async (c = buyer) => (await schema.getLoyalty(db, c)).points;
  const enroll = (c, referralCode, referredBy?) =>
    schema.ensureLoyalty(db, { ...c, referralCode, referredBy });
  await enroll(parent, "parent");
  await expect(enroll(parent, "new", "parent")).rejects.toThrow();
  await expect(
    enroll({ ...buyer, currency: "EUR" }, "buyer", "parent"),
  ).rejects.toThrow();
  await expect(
    enroll({ ...buyer, ownerKey: "elsewhere" }, "buyer", "parent"),
  ).rejects.toThrow();
  const registrations = await Promise.all(
    Array.from({ length: 8 }, (_, i) =>
      enroll(buyer, "buyer", i % 2 ? "parent" : "PARENT"),
    ),
  );
  expect(new Set(registrations.map((a) => a.id)).size).toBe(1);
  await expect(
    enroll({ ...buyer, customerId: "impostor" }, "buyer"),
  ).rejects.toThrow();
  expect(
    await schema.getLoyalty(db, { ...buyer, customerId: "impostor" }),
  ).toBeNull();
  await expect(enroll(parent, "parent", "buyer")).rejects.toThrow();
  const account = { ownerKey, currency: "USD", code: "PRIVATE-GIFT" };
  const {
    issueGiftCard,
    assignGiftCard,
    getGiftCard,
    redeemGiftCard,
    auditGiftCards,
    commerceGiftCards: cards,
  } = schema;
  const direct = (idempotencyKey: string, amountCents = 100) =>
    redeemGiftCard(db, { ...account, idempotencyKey, amountCents });
  await db
    .insert(cards)
    .values({ code: account.code, initial_cents: 150, balance_cents: 100 });
  expect(await direct("unassigned")).toBeNull();
  await expect(
    assignGiftCard(db, { ...account, expectedBalanceCents: 150 }),
  ).rejects.toThrow();
  await assignGiftCard(db, { ...account, expectedBalanceCents: 100 });
  expect(await getGiftCard(db, { ...account, ownerKey: "other" })).toBeNull();
  expect(await getGiftCard(db, { ...account, currency: "EUR" })).toBeNull();
  const debits = await Promise.all(
    Array.from({ length: 8 }, (_, i) => direct(String(i))),
  );
  expect(debits.reduce((n, d) => n + d.appliedCents, 0)).toBe(100);
  const key = String(debits.findIndex((d) => d.appliedCents === 100));
  expect((await direct(key)).appliedCents).toBe(100);
  await expect(direct(key, 40)).rejects.toThrow();
  await expect(direct("bad", -1)).rejects.toThrow();
  account.code = "PRIVATE-STORE-CREDIT";
  await issueGiftCard(db, { ...account, cents: 500 });
  await expect(issueGiftCard(db, { ...account, cents: 500 })).rejects.toThrow();
  const balance = async () => (await getGiftCard(db, account)).balance_cents;
  let clock = Date.now(),
    calls = 0;
  const now = () => new Date(clock);
  const service = createStorefrontPaymentService({
    db,
    enabled: true,
    inventoryHoldMs: 60000,
    now,
    credentialAvailable: async () => true,
    paymentFor: async () => ({
      createCheckout: async (input) => {
        calls++;
        expect(JSON.stringify(input)).not.toContain("PRIVATE");
        const charged = input.lineItems.reduce(
          (sum, line) => sum + line.amountCents * line.quantity,
          0,
        );
        return { id: "cs_" + input.idempotencyKey, charged };
      },
      verifyWebhook: async (body) => JSON.parse(body),
    }),
  });
  const storefront = {
    catalog: {
      id: crypto.randomUUID(),
      ownerKey,
      currency: "USD",
      slug: "shop",
      status: "active",
    },
    listings: [
      {
        listing: {
          id: "listing",
          status: "active",
          basePriceCents: 500,
          customization: {},
          customizationMode: "none",
        },
        product: { title: "Shirt" },
        variants: [
          { id: "shirt", inventoryPolicy: "external", available: true },
        ],
      },
    ],
  };
  storefront.listings = [278, 500, 222].map((price, i) => ({
    ...storefront.listings[0],
    listing: {
      ...storefront.listings[0].listing,
      basePriceCents: price,
      id: "listing" + i,
    },
  }));
  await db.insert(schema.commerceDiscounts).values({
    owner_key: ownerKey,
    code: "SAVE",
    currency: "USD",
    amount_off: 100,
  });
  const checkout = (
    idempotencyKey: string,
    limitCents = 500,
    reward = policy,
  ) =>
    service.checkout(
      {
        ownerKey,
        installationId,
        idempotencyKey,
        orderAccessToken: "token",
        giftCard: { code: account.code, limitCents },
        discountCode: "SAVE",
        storefront,
        lines: storefront.listings.map(({ listing }) => ({
          listingId: listing.id,
          variantId: "shirt",
          quantity: 1,
        })),
        successUrl: "ok",
        cancelUrl: "cancel",
      },
      reward,
    );
  const pay = (id: string, amount = 400, failed = false) =>
    service.processWebhook({
      ownerKey,
      installationId,
      signature: "fixture",
      payload: JSON.stringify({
        id: crypto.randomUUID(),
        type: failed
          ? "checkout.session.expired"
          : "checkout.session.completed",
        isComplete: !failed,
        isFailed: failed,
        session: {
          id: "cs_" + id,
          metadata: { checkoutIntentId: id, ownerKey },
          currency: "usd",
          amountTotalCents: amount,
          paymentReferenceId: "pi_" + id,
          paymentStatus: failed ? "unpaid" : "paid",
        },
      }),
    });
  const order = async (id: string) =>
    (await db.select().from(orders).where(eq(orders.intent_id, id)))[0]!;
  const race = await Promise.allSettled(
    Array.from({ length: 8 }, (_, i) => checkout("compete" + i)),
  );
  expect(race.filter((r) => r.status === "fulfilled")).toHaveLength(1);
  for (const r of race)
    if (r.status === "rejected")
      expect(r.reason.code).toBe("gift_card_unavailable");
  const winner = "compete" + race.findIndex((r) => r.status === "fulfilled");
  const first = await checkout(winner);
  expect(first.checkout.charged).toBe(400);
  expect(first.quote.giftCard.appliedCents).toBe(500);
  expect(JSON.stringify(first)).not.toContain("PRIVATE");
  expect(calls).toBe(1);
  await expect(checkout(winner, 300)).rejects.toThrow();
  expect((await direct("blocked")).appliedCents).toBe(0);
  await pay(first.checkoutIntentId, 400, true);
  expect((await getGiftCard(db, account)).availableCents).toBe(500);
  const second = await checkout("second", 300);
  expect(await points()).toBe(0);
  await expect(
    checkout("second", 300, { ...policy, referralPoints: 10 }),
  ).rejects.toThrow();
  expect(second.checkout.charged).toBe(600);
  await expect(pay(second.checkoutIntentId, 900)).rejects.toThrow();
  await Promise.all([
    pay(second.checkoutIntentId, 600),
    pay(second.checkoutIntentId, 600),
  ]);
  expect(await balance()).toBe(200);
  const paid = await order(second.checkoutIntentId);
  expect(paid.gift_card_cents).toBe(300);
  expect(await points()).toBe(18);
  expect(await points(parent)).toBe(5);
  const spend = (c, points, idempotencyKey = "once") =>
    schema.redeemLoyalty(db, { ...c, points, creditCents: 10, idempotencyKey });
  await spend(buyer, 10);
  await spend(parent, 5);
  await db
    .update(orders)
    .set({ status: "fulfilled" })
    .where(eq(orders.id, paid.id));
  const amounts: number[] = [];
  let pending = true;
  const actions = schema.createStorefrontOrderService({
    db,
    actionsEnabled: true,
    now,
    retryMs: 1,
    refundPayment: async () => {
      throw Error("unexpected full refund");
    },
    refundPaymentAmount: async (input) => {
      amounts.push(input.amountCents);
      return {
        amountCents: input.amountCents,
        providerRefundId: input.idempotencyKey,
        status: pending ? "pending" : "succeeded",
      };
    },
  });
  const care = schema.createStorefrontAftercareService({
    db,
    enabled: true,
    notify: async () => {},
  });
  let index = 0;
  const request = async (amountCents: number) => {
    const [entry] = await db
      .insert(schema.commerceStorefrontCases)
      .values({
        order_id: paid.id,
        owner_key: ownerKey,
        kind: "return",
        status: "approved",
        subject: "test",
        requested_by: "operator",
        reason: "test",
        idempotency_key: crypto.randomUUID(),
      })
      .returning();
    const lineIndex = index++;
    const t = { ownerKey, caseId: entry.id, operatorId: "ops" };
    expect((await care.auditReturns({ ownerKey })).evidence.conflicts).toBe(1);
    const assigned = await care.assignReturn({
      ...t,
      lines: [{ lineIndex, quantity: 1 }],
    });
    expect(assigned.claim.valueCents).toBe(amountCents);
    await care.transition({
      ownerKey,
      caseId: entry.id,
      status: "approved",
      expectedUpdatedAt: assigned.updated_at,
      idempotencyKey: entry.id,
    });
    await expect(
      care.inspectReturn({ ...t, lines: [{ lineIndex, restock: true }] }),
    ).rejects.toThrow();
    await care.inspectReturn({ ...t, lines: [{ lineIndex, restock: false }] });
    return {
      ownerKey,
      caseId: entry.id,
      orderId: paid.id,
      idempotencyKey: entry.id,
      amountCents,
      requestedBy: "ops",
      reason: "return",
    };
  };
  const run = async () => (await actions.runActionCycle("ops", 1))[0]?.status;
  const a = await request(250),
    b = await request(450),
    c = await request(200);
  const a1 = await actions.requestRefund(a);
  expect((await actions.requestRefund(a)).id).toBe(a1.id);
  await expect(actions.requestRefund(b)).rejects.toThrow();
  expect(await run()).toBe("pending");
  expect(await points()).toBe(8);
  expect(await balance()).toBe(200);
  clock += 10;
  pending = false;
  expect(await run()).toBe("complete");
  expect(await balance()).toBe(200);
  expect(await points()).toBe(2);
  const b1 = await actions.requestRefund(b);
  expect([b1.provider_cents, b1.credit_cents]).toEqual([350, 100]);
  pending = true;
  expect(await run()).toBe("pending");
  expect(await balance()).toBe(200);
  clock += 10;
  pending = false;
  expect(await run()).toBe("complete");
  expect(await balance()).toBe(300);
  await expect(
    actions.requestRefund({ ...c, amountCents: 201 }),
  ).rejects.toThrow();
  await actions.requestRefund(c);
  await Promise.all([run(), run()]);
  expect(await balance()).toBe(500);
  expect(amounts).toEqual([250, 250, 350, 350]);
  expect((await order(second.checkoutIntentId)).status).toBe("refunded");
  await expect(
    actions.quarantineAction(ownerKey, a1.id, "stale"),
  ).rejects.toThrow();
  expect(await points()).toBe(0);
  const reviewRows = () => schema.reviewLoyalty(db, { ownerKey });
  const rows = await reviewRows();
  expect(rows.map((r) => r.shortfall).sort()).toEqual([4, 5, 6]);
  expect((await schema.auditLoyalty(db, { ownerKey })).evidence.conflicts).toBe(
    2,
  );
  const resolve = (r, resolution, override = {}) =>
    schema.resolveLoyaltyReview(db, {
      ...buyer,
      customerId: r.customerId,
      reviewId: r.id,
      expectedShortfall: r.shortfall,
      operatorId: "ops",
      resolution,
      ...override,
    });
  await expect(resolve(rows[0], "recover")).rejects.toThrow();
  await expect(
    resolve(rows[0], "waive", { ownerKey: "other" }),
  ).rejects.toThrow();
  const expired = await checkout("expired");
  clock += 61000;
  const current = await checkout("current");
  await pay(expired.checkoutIntentId);
  const held = await order(expired.checkoutIntentId);
  expect(held.status).toBe("gift_card_review");
  expect(await points()).toBe(0);
  expect(held.gift_card_cents).toBe(0);
  expect(
    await db.select().from(jobs).where(eq(jobs.order_id, held.id)),
  ).toHaveLength(0);
  const action = {
    ownerKey,
    installationId,
    checkoutIntentId: expired.checkoutIntentId,
    operatorId: "ops",
    expectedReference: "cs_" + expired.checkoutIntentId,
    expectedGiftCardOrderId: held.id,
  };
  const review = createStorefrontPaymentReconciliation({
    db,
    now,
    allowRecovery: true,
    readerFor: async () => ({
      readSettlement: async () => ({
        state: "paid",
        provider: "stripe",
        live: true,
        ownerKey,
        reference: action.expectedReference,
        paymentId: "pi_" + expired.checkoutIntentId,
        merchantOrderId: expired.checkoutIntentId,
        currency: "USD",
        amountCents: 400,
      }),
    }),
  });
  expect(await review.recover(action)).toBe("gift_card_review");
  await pay(current.checkoutIntentId, 400, true);
  expect(
    await review.recover({ ...action, expectedGiftCardOrderId: "wrong" }),
  ).toBe("conflict");
  expect(
    (
      await Promise.all([review.recover(action), review.recover(action)])
    ).sort(),
  ).toEqual(["matched", "recovered"]);
  expect(await balance()).toBe(0);
  expect(await points()).toBe(18);
  expect(await points(parent)).toBe(0);
  await expect(spend(buyer, 1, "blocked")).rejects.toThrow();
  for (const row of rows)
    await resolve(row, row.shortfall === 4 ? "recover" : "waive");
  expect(await points()).toBe(14);
  await expect(resolve(rows[0], "waive")).rejects.toThrow();
  expect(await reviewRows()).toHaveLength(0);
  let providerCalls = 0;
  const cancellation = schema.createStorefrontOrderService({
    db,
    actionsEnabled: true,
    now,
    refundPayment: async () => {
      providerCalls++;
      await db
        .update(cards)
        .set({ balance_cents: 1 })
        .where(eq(cards.code, account.code));
      return { providerRefundId: "refund", status: "succeeded" };
    },
  });
  const cancel = await cancellation.requestCancellation({
    ownerKey,
    orderId: held.id,
    idempotencyKey: "refund",
    reason: "test",
    requestedBy: "ops",
  });
  expect((await cancellation.runActionCycle("cancel"))[0].status).toBe(
    "quarantined",
  );
  await db
    .update(cards)
    .set({ balance_cents: 0 })
    .where(eq(cards.code, account.code));
  await cancellation.retryAction(ownerKey, cancel.id);
  expect((await cancellation.runActionCycle("cancel"))[0].status).toBe(
    "complete",
  );
  expect(providerCalls).toBe(1);
  expect(await balance()).toBe(500);
  expect(await points()).toBe(0);
  const [extra] = await reviewRows();
  expect(extra.shortfall).toBe(4);
  await resolve(extra, "waive");
  const failed = await checkout("failed-refund");
  await pay(failed.checkoutIntentId);
  const rejected = schema.createStorefrontOrderService({
    db,
    actionsEnabled: true,
    now,
    refundPayment: async () => ({
      providerRefundId: "failed",
      status: "failed",
    }),
  });
  await rejected.requestCancellation({
    ownerKey,
    orderId: (await order(failed.checkoutIntentId)).id,
    idempotencyKey: "failed",
    requestedBy: "ops",
    reason: "test",
  });
  expect((await rejected.runActionCycle("failed"))[0].status).toBe("rejected");
  expect(await balance()).toBe(0);
  const full = { ...account, code: "PRIVATE-FULL" };
  await issueGiftCard(db, { ...full, cents: 900 });
  account.code = full.code;
  const covered = await checkout("covered", 900);
  expect(covered.checkout.charged).toBe(0);
  await pay(covered.checkoutIntentId, 0);
  expect(await points()).toBe(36);
  expect(await balance()).toBe(0);
  await cancellation.requestCancellation({
    ownerKey,
    orderId: (await order(covered.checkoutIntentId)).id,
    idempotencyKey: "covered",
    requestedBy: "ops",
    reason: "test",
  });
  expect((await cancellation.runActionCycle("covered"))[0].status).toBe(
    "complete",
  );
  expect(providerCalls).toBe(1);
  expect(await balance()).toBe(900);
  const audit = await auditGiftCards(db, { ownerKey });
  expect(await points()).toBe(18);
  expect(audit.evidence.matched).toBe(5);
  const twin = { ...buyer, customerId: "second-buyer" };
  await enroll(twin, "twin", "parent");
  const twins = await Promise.all(
    ["x", "y"].map((k) =>
      checkout(k, 100, { ...policy, customerId: twin.customerId }),
    ),
  );
  await Promise.all(twins.map((t) => pay(t.checkoutIntentId, 800)));
  expect(await points(parent)).toBe(5);
  expect(await points(twin)).toBe(36);
  expect((await schema.auditLoyalty(db, { ownerKey })).evidence.conflicts).toBe(
    0,
  );
  expect(JSON.stringify(audit)).not.toContain("PRIVATE");
  await db
    .update(cards)
    .set({ balance_cents: 1 })
    .where(eq(cards.code, account.code));
  expect((await auditGiftCards(db, { ownerKey })).evidence.conflicts).toBe(1);
  await expect(direct("drift")).rejects.toThrow();
}
test(
  "loyalty migration and serialized store credit",
  () => fixture(loyaltyScenario),
  30000,
);
async function loyaltyScenario({
  db,
  ownerKey,
}: Awaited<ReturnType<typeof setup>>) {
  const c = { ownerKey, currency: "USD", customerId: "PRIVATE" };
  const m = {
    ...c,
    legacyEmail: "old@example.test",
    referralCode: "fresh",
    expectedPoints: 100,
  };
  await db.insert(schema.commerceLoyalty).values({
    email: m.legacyEmail,
    referral_code: "old",
    points: 100,
    referred_by: "stale",
  });
  await expect(
    schema.assignLoyalty(db, { ...m, expectedPoints: 99 }),
  ).rejects.toThrow();
  const a = await schema.assignLoyalty(db, m);
  expect(a.referrer_id).toBeNull();
  await expect(
    schema.assignLoyalty(db, { ...m, ownerKey: "other" }),
  ).rejects.toThrow();
  const spend = (idempotencyKey: string, points = 100, creditCents = 500) =>
    schema.redeemLoyalty(db, { ...c, idempotencyKey, points, creditCents });
  for (const points of [0, 1.5, -1, 101])
    await expect(spend("bad", points)).rejects.toThrow();
  const race = await Promise.allSettled(
    Array.from({ length: 8 }, (_, i) => spend(String(i))),
  );
  expect(race.filter((r) => r.status === "fulfilled")).toHaveLength(1);
  const key = String(race.findIndex((r) => r.status === "fulfilled"));
  const cards = await Promise.all(Array.from({ length: 8 }, () => spend(key)));
  expect(new Set(cards.map((c) => c.id)).size).toBe(1);
  await expect(spend(key, 99)).rejects.toThrow();
  await expect(spend(key, 100, 501)).rejects.toThrow();
  expect((await schema.getLoyalty(db, c)).points).toBe(0);
  expect((await schema.auditGiftCards(db, { ownerKey })).evidence.matched).toBe(
    1,
  );
  expect((await schema.auditLoyalty(db, { ownerKey })).evidence.matched).toBe(
    1,
  );
  await db
    .update(schema.commerceLoyaltyAccounts)
    .set({ points: 100 })
    .where(eq(schema.commerceLoyaltyAccounts.id, a.id));
  const audit = await schema.auditLoyalty(db, { ownerKey });
  expect(audit.evidence.conflicts).toBe(1);
  expect(JSON.stringify(audit.evidence)).not.toContain("PRIVATE");
  await expect(spend("drift")).rejects.toThrow();
}

test(
  "dispute loss is monotonic and a verified late win restores debits exactly once",
  () => fixture(disputeScenario),
  30000,
);
async function disputeScenario({
  db,
  ownerKey,
  installationId,
  checkoutIntentId,
  intents,
  orders,
}: Awaited<ReturnType<typeof setup>>) {
  const customer = { ownerKey, currency: "USD", customerId: "buyer" },
    parent = { ...customer, customerId: "parent" };
  await schema.ensureLoyalty(db, { ...parent, referralCode: "parent" });
  const account = await schema.ensureLoyalty(db, {
    ...customer,
    referralCode: "buyer",
    referredBy: "parent",
  });
  const points = async (c = customer) =>
    (await schema.getLoyalty(db, c)).points;
  const payments = createStorefrontPaymentService({
    db,
    enabled: true,
    credentialAvailable: async () => true,
    paymentFor: async () => ({ verifyEvent: async (p) => JSON.parse(p) }),
  });
  const deliver = (event: any) =>
    payments.processWebhook({
      installationId,
      ownerKey,
      payload: JSON.stringify(event),
      signature: "test",
    });
  async function purchase(id: string, session: string, payment: string) {
    await db
      .update(intents)
      .set({
        loyalty: {
          accountId: account.id,
          unitCents: 100,
          pointsPerUnit: 2,
          referralPoints: 5,
        },
      })
      .where(eq(intents.id, id));
    await deliver({
      kind: "checkout",
      checkout: {
        id: "paid-" + id,
        type: "checkout.session.completed",
        isComplete: true,
        isFailed: false,
        session: {
          id: session,
          paymentStatus: "paid",
          paymentReferenceId: payment,
          metadata: { ownerKey, checkoutIntentId: id },
          amountTotalCents: 500,
          currency: "USD",
        },
      },
    });
    return (await db.select().from(orders).where(eq(orders.intent_id, id)))[0];
  }
  const o = await purchase(checkoutIntentId, "cs_test", "pi_one");
  const d = {
    amountCents: 500,
    currency: "USD",
    providerPaymentId: "pi_one",
    providerDisputeId: "dp_one",
    reason: "other",
    evidenceDueAt: new Date(Date.now() + 3600000),
  };
  const send = (status: string, overrides = {}, id = crypto.randomUUID()) =>
    deliver({
      kind: "dispute",
      type: "charge.dispute.updated",
      id,
      dispute: { ...d, status, ...overrides },
    });
  let live = { ...d, status: "lost" };
  const care = schema.createStorefrontAftercareService({
    enabled: true,
    db,
    notify: async () => {},
    readDispute: async (s) => {
      expect(s.installationId).toBe(installationId);
      return live;
    },
  });
  const audit = () => care.auditDisputes({ ownerKey });
  const actions = schema.createStorefrontOrderService({
    db,
    actionsEnabled: true,
    refundPayment: async () => {
      throw Error("unexpected");
    },
    refundPaymentAmount: async (i) => ({
      amountCents: i.amountCents,
      providerRefundId: "re",
      status: "succeeded",
    }),
  });
  const race = await Promise.all(
    Array.from({ length: 8 }, () => send("needs_response")),
  );
  expect(race).toHaveLength(8);
  const [c] = await db.select().from(schema.commerceStorefrontCases);
  const entry = () => care.getOwnerCase(ownerKey, c.id);
  expect(c.due_at.getTime()).toBe(d.evidenceDueAt.getTime());
  expect((await audit()).evidence.conflicts).toBe(1);
  const { options, submitted } = fulfillmentOptions(db);
  expect(
    await createStorefrontFulfillmentService(options).runCycle("worker"),
  ).toHaveLength(0);
  expect(submitted()).toBe(0);
  const t = {
    ownerKey,
    caseId: c.id,
    operatorId: "ops",
    expectedAmountCents: 500,
    netLossCents: 0,
    expectedStatus: "won",
  };
  await expect(
    actions.requestCancellation({
      ownerKey,
      orderId: o.id,
      requestedBy: "ops",
      reason: "cancel",
      idempotencyKey: "cancel",
    }),
  ).rejects.toThrow();
  await expect(
    care.transition({
      ...t,
      expectedUpdatedAt: c.updated_at,
      idempotencyKey: "force",
      status: "closed",
    }),
  ).rejects.toThrow();
  await expect(send("lost", { currency: "EUR" })).rejects.toThrow();
  await expect(send("lost", { amountCents: 499 })).rejects.toThrow();
  let clock = Date.now(),
    submissions = 0;
  const evidence = schema.createStorefrontAftercareEvidenceService({
    db,
    evidenceEnabled: true,
    now: () => new Date(clock),
    submitEvidence: async () => {
      submissions++;
      throw Error();
    },
  });
  const proof = {
    caseId: c.id,
    ownerKey,
    attachmentIds: [],
    submit: true,
    evidence: { productDescription: "test" },
    idempotencyKey: "test",
  };
  await evidence.queueEvidence(proof);
  clock = d.evidenceDueAt.getTime();
  await expect(
    evidence.queueEvidence({ ...proof, idempotencyKey: "after" }),
  ).rejects.toThrow();
  expect((await evidence.runEvidenceCycle("evidence"))[0].status).toBe(
    "quarantined",
  );
  expect(submissions).toBe(0);
  await send("warning_closed");
  expect((await entry()).provider_status).toBe("needs_response");
  await send("under_review");
  await send("needs_response");
  expect((await entry()).provider_status).toBe("under_review");
  await schema.redeemLoyalty(db, {
    ...customer,
    points: 6,
    creditCents: 6,
    idempotencyKey: "spend",
  });
  await schema.redeemLoyalty(db, {
    ...parent,
    points: 4,
    creditCents: 4,
    idempotencyKey: "spend",
  });
  await Promise.all(Array.from({ length: 8 }, () => send("lost")));
  await send("needs_response");
  expect((await entry()).dispute.lossCents).toBe(500);
  expect(await points()).toBe(0);
  expect(await points(parent)).toBe(0);
  const reviews = await schema.reviewLoyalty(db, { ownerKey });
  expect(reviews.map((r) => r.shortfall).sort()).toEqual([4, 6]);
  await schema.resolveLoyaltyReview(db, {
    ...parent,
    reviewId: reviews.find((r) => r.customerId === "parent").id,
    operatorId: "ops",
    resolution: "waive",
    expectedShortfall: 4,
  });
  await send("won");
  expect(await points()).toBe(0);
  await expect(care.reviewDispute(t)).rejects.toThrow();
  live = { ...d, status: "won", providerPaymentId: "pi_other" };
  await expect(care.reviewDispute(t)).rejects.toThrow();
  live = { ...d, status: "won" };
  await Promise.all(Array.from({ length: 8 }, () => care.reviewDispute(t)));
  await send("lost");
  expect(await points()).toBe(4);
  expect(await points(parent)).toBe(1);
  expect(await schema.reviewLoyalty(db, { ownerKey })).toHaveLength(0);
  expect((await audit()).evidence.conflicts).toBe(0);
  expect((await entry()).provider_status).toBe("won");
  expect((await schema.auditLoyalty(db, { ownerKey })).evidence.conflicts).toBe(
    0,
  );
  const [next] = await db
    .insert(intents)
    .values({
      owner_key: ownerKey,
      installation_id: installationId,
      catalog_id: o.catalog_id,
      idempotency_key: "second",
      request_digest: "two",
      status: "open",
      cart: [],
      quote: { subtotalCents: 500, currency: "USD", lines: [] },
      provider_session_id: "cs_2",
    })
    .returning();
  const second = await purchase(next.id, "cs_2", "pi_two");
  await expect(send("lost", { providerPaymentId: "pi_two" })).rejects.toThrow();
  await db
    .update(orders)
    .set({ status: "fulfilled" })
    .where(eq(orders.id, second.id));
  const request = async (amountCents: number) => {
    const [item] = await db
      .insert(schema.commerceStorefrontCases)
      .values({
        kind: "return",
        owner_key: ownerKey,
        order_id: second.id,
        idempotency_key: crypto.randomUUID(),
        reason: "r",
        requested_by: "ops",
        status: "approved",
        subject: "r",
        claim: {
          lines: [],
          valueCents: 500,
          inspection: { operatorId: "ops", lines: [] },
        },
      })
      .returning();
    return {
      caseId: item.id,
      ownerKey,
      orderId: second.id,
      idempotencyKey: item.id,
      reason: "r",
      requestedBy: "ops",
      amountCents,
    };
  };
  const first = await request(500);
  const pending = await actions.requestRefund(first);
  const partial = {
    ...d,
    providerPaymentId: "pi_two",
    providerDisputeId: "dp_two",
    amountCents: 300,
  };
  await send("needs_response", partial);
  expect(await actions.runActionCycle("refund")).toHaveLength(0);
  await send("lost", partial);
  const x = (
    await db
      .select()
      .from(schema.commerceStorefrontCases)
      .where(eq(schema.commerceStorefrontCases.provider_case_id, "dp_two"))
  )[0];
  expect(x.dispute.state).toBe("review");
  expect(await points()).toBe(14);
  const confirm = {
    ...t,
    caseId: x.id,
    expectedStatus: "lost",
    expectedAmountCents: 300,
    netLossCents: 300,
  };
  live = { ...partial, status: "lost" };
  await expect(care.reviewDispute(confirm)).rejects.toThrow();
  await expect(
    care.reviewDispute({ ...confirm, withdrawPendingRefundId: "wrong" }),
  ).rejects.toThrow();
  await care.reviewDispute({ ...confirm, withdrawPendingRefundId: pending.id });
  await expect(actions.requestRefund(first)).rejects.toThrow();
  await actions.requestRefund({
    ...first,
    idempotencyKey: "new",
    amountCents: 100,
  });
  expect(await points()).toBe(8);
  expect((await actions.runActionCycle("refund"))[0].status).toBe("complete");
  expect(await points()).toBe(6);
  const last = await request(101);
  await expect(actions.requestRefund(last)).rejects.toThrow();
  await actions.requestRefund({ ...last, amountCents: 100 });
  expect((await actions.runActionCycle("refund"))[0].status).toBe("complete");
  expect(await points()).toBe(4);
  live = { ...partial, status: "won" };
  await care.reviewDispute({
    ...confirm,
    expectedStatus: "won",
    netLossCents: 0,
  });
  expect(await points()).toBe(10);
  expect((await audit()).evidence.conflicts).toBe(0);
}

const limit80 = { maximum: 1000, currency: "usd" };
const ops80 = {
  operatorId: "operator",
  reason: "verified purchase",
  authorize: async () => true,
};
const mockGuard = (itemKey?: string) => ({
  armRenewals: async ({ guardId }: { guardId: string }) => ({
    guardId,
    from: Date.now() + 500000000,
    itemKey,
  }),
});
test("membership reconciliation", () => fixture(membershipScenario), 30000);
async function membershipScenario({
  db,
  ownerKey,
  installationId,
}: Awaited<ReturnType<typeof setup>>) {
  const s = { ownerKey, installationId, customerId: "customer", planId: "pro" };
  const remote = {
    subscriptionId: "sub",
    providerCustomerId: "cus",
    priceId: "price",
  };
  const binding = {
    ...s,
    ...remote,
    provider: "stripe",
    renewal: limit80,
    allowance: 50,
    graceMs: 600000,
  };
  await db
    .insert(schema.commerceMemberships)
    .values({ email: "old@example.org", subscription_id: "sub" });
  await expect(
    schema.bindMembership(db, binding, mockGuard()),
  ).rejects.toThrow();
  const id = await schema.bindMembership(
    db,
    {
      ...binding,
      legacyEmail: "old@example.org",
    },
    mockGuard(),
  );
  await expect(
    schema.bindMembership(
      db,
      {
        ...binding,
        legacyEmail: "old@example.org",
        customerId: "other",
      },
      mockGuard(),
    ),
  ).rejects.toThrow();
  expect((await schema.getMembership(db, s)).active).toBe(false);
  await expect(
    schema.getMembership(db, { ...s, ownerKey: "foreign" }),
  ).rejects.toThrow();
  const now = Date.now();
  const trial = {
    ...remote,
    cancelAt: null,
    status: "trial" as const,
    start: now - 800000,
    end: now + 50000,
  };
  let proof: schema.MembershipProof = trial;
  const readSubscription = async () => ({ ...proof, guardId: id });
  const commands = new Map<string, schema.MembershipCredit>();
  const applyCredit = async (id: string, c: schema.MembershipCredit) => {
    commands.set(id, c);
  };
  const run = () =>
    schema.reconcileMembership(db, s, { readSubscription, applyCredit });
  expect((await run()).active).toBe(true);
  proof = {
    ...trial,
    status: "discounted",
    invoiceId: "free",
    end: now - 300000,
  };
  expect((await run()).active).toBe(false);
  expect(commands.size).toBe(0);
  const paid = {
    ...trial,
    status: "paid" as const,
    invoiceId: "one",
    start: now - 300000,
    end: now - 100000,
  };
  proof = paid;
  await Promise.all(Array.from({ length: 8 }, run));
  expect(commands.size).toBe(1);
  proof = { ...remote, status: "failed", cancelAt: null };
  expect((await run()).through).toBe(paid.end + 600000);
  expect((await run()).active).toBe(true);
  expect(commands.size).toBe(1);
  const renewed = {
    ...paid,
    start: paid.end,
    end: now + 500000,
    invoiceId: "two",
  };
  proof = { ...renewed, priceId: "wrong" };
  await expect(run()).rejects.toThrow();
  proof = { ...renewed, invoiceId: "one" };
  await expect(run()).rejects.toThrow();
  proof = renewed;
  await expect(
    schema.reconcileMembership(db, s, {
      readSubscription,
      applyCredit: async () => {
        throw Error("down");
      },
    }),
  ).rejects.toThrow();
  expect(
    (await schema.auditMemberships(db, { ownerKey }, { readSubscription }))
      .evidence.conflicts,
  ).toBe(1);
  expect((await run()).creditPending).toBe(false);
  expect(commands.size).toBe(2);
  proof = paid;
  await expect(run()).rejects.toThrow();
  proof = { ...renewed, cancelAt: renewed.end };
  expect((await run()).active).toBe(true);
  expect(commands.size).toBe(2);
  const audit = await schema.auditMemberships(
    db,
    { ownerKey },
    { readSubscription },
  );
  expect(audit.evidence.matched).toBe(1);
  expect(JSON.stringify(audit.evidence)).not.toContain("customer");
  proof = { ...remote, status: "cancelled", cancelAt: null };
  expect((await run()).active).toBe(false);
  expect([...commands.values()].at(-1)?.revoked).toBe(true);
  proof = renewed;
  await expect(run()).rejects.toThrow();
  expect((await schema.getMembership(db, s)).active).toBe(false);
}

test(
  "paid upgrades and scheduled downgrades",
  () => fixture(planScenario),
  30000,
);
async function planScenario({
  db,
  ownerKey,
  installationId,
}: Awaited<ReturnType<typeof setup>>) {
  const { setSystemTime } = await import("bun:test");
  const now = Math.floor(Date.now() / 1000) * 1000;
  setSystemTime(new Date(now));
  try {
    const scope = {
      ownerKey,
      installationId,
      customerId: "user",
      planId: "basic",
    };
    const remote = {
      subscriptionId: "sub_one",
      providerCustomerId: "cus_one",
      priceId: "price_basic",
    };
    const id = await schema.bindMembership(
      db,
      {
        ...scope,
        ...remote,
        provider: "stripe",
        graceMs: 60000,
        renewal: limit80,
        allowance: 100,
      },
      mockGuard(),
    );
    const old = {
      ...remote,
      start: now - 100000000,
      end: now + 100000000,
      status: "paid" as const,
      cancelAt: null,
      invoiceId: "initial",
    };
    let proof: schema.MembershipProof = old;
    const credits = new Map<string, schema.MembershipCredit>();
    const services = {
      readSubscription: async () => ({ ...proof, guardId: id }),
      applyCredit: async (key: string, c: schema.MembershipCredit) => {
        credits.set(key, c);
      },
    };
    const provider = {
      restoreRenewals: async () => {},
      previewPlanChange: async () => ({ amount: 500, currency: "usd" }),
      submitPlanChange: async (r: schema.MembershipChangeRequest) => ({
        reference: r.kind === "upgrade" ? "upgrade" : "sched_one",
      }),
    };
    await schema.reconcileMembership(db, scope, services);
    const target = {
      renewal: limit80,
      kind: "upgrade" as const,
      planId: "pro",
      priceId: "price_pro",
      allowance: 151,
    };
    const quote = await schema.previewMembershipChange(
      db,
      scope,
      target,
      provider,
    );
    const other = await schema.previewMembershipChange(
      db,
      scope,
      target,
      provider,
    );
    await expect(
      schema.confirmMembershipChange(
        db,
        scope,
        { ...quote, amount: 499 },
        provider,
      ),
    ).rejects.toThrow();
    await expect(
      schema.confirmMembershipChange(db, scope, quote, provider),
    ).rejects.toThrow();
    await expect(
      schema.confirmMembershipChange(
        db,
        scope,
        { ...quote, renewal: { ...limit80, maximum: 9999 } },
        provider,
        ops80,
      ),
    ).rejects.toThrow();
    let calls = 0;
    const results = await Promise.allSettled(
      Array.from({ length: 8 }, () =>
        schema.confirmMembershipChange(
          db,
          scope,
          quote,
          {
            ...provider,
            submitPlanChange: async () => {
              calls++;
              throw Error("timeout");
            },
          },
          ops80,
        ),
      ),
    );
    expect(calls).toBe(1);
    expect(results.every((r) => r.status === "rejected")).toBe(true);
    expect(
      (await schema.auditMemberships(db, { ownerKey }, services)).evidence
        .conflicts,
    ).toBe(1);
    await expect(
      schema.confirmMembershipChange(db, scope, other, provider, ops80),
    ).rejects.toThrow();
    await schema.reviewMembershipChange(db, scope, quote.changeId, {
      ...services,
      inspectPlanChange: async () => ({ reference: "upgrade" }),
    });
    expect(credits.size).toBe(1);
    const pro = { ...scope, planId: "pro" };
    const upgrade = {
      ...old,
      priceId: "price_pro",
      invoiceId: "upgrade",
      proration: {
        amount: 500,
        currency: "usd",
        oldPriceId: remote.priceId,
        effectiveAt: now,
      },
    };
    proof = { ...upgrade, proration: { ...upgrade.proration, amount: 400 } };
    await expect(
      schema.reconcileMembership(db, scope, services),
    ).rejects.toThrow();
    proof = upgrade;
    expect((await schema.reconcileMembership(db, scope, services)).planId).toBe(
      "pro",
    );
    await expect(schema.getMembership(db, scope)).rejects.toThrow();
    await schema.reconcileMembership(db, pro, services);
    expect([...credits.values()].at(-1)).toMatchObject({
      membershipId: id,
      allowance: 125,
      increasedFrom: 100,
    });
    expect(credits.size).toBe(2);
    const down = await schema.previewMembershipChange(
      db,
      pro,
      {
        renewal: limit80,
        kind: "downgrade",
        priceId: remote.priceId,
        planId: "basic",
        allowance: 100,
      },
      provider,
    );
    await expect(
      schema.confirmMembershipChange(db, pro, down, {
        ...provider,
        submitPlanChange: async () => {
          throw Error("lost acknowledgement");
        },
      }),
    ).rejects.toThrow();
    expect(
      (
        await schema.reviewMembershipChange(db, pro, down.changeId, {
          ...services,
          inspectPlanChange: async () => ({ reference: "sched_one" }),
        })
      ).planId,
    ).toBe("pro");
    const renewed = {
      ...old,
      invoiceId: "renew",
      scheduleId: "sched_one",
      renewal: { amount: 500, currency: "usd" },
      start: old.end,
      end: old.end + 120000000,
    };
    proof = renewed;
    await expect(
      schema.reconcileMembership(db, pro, services),
    ).rejects.toThrow();
    setSystemTime(new Date(old.end + 1));
    proof = { ...remote, cancelAt: null, status: "failed" };
    expect(await schema.reconcileMembership(db, pro, services)).toMatchObject({
      active: true,
      planId: "pro",
      through: old.end + 60000,
    });
    expect(credits.size).toBe(2);
    proof = { ...renewed, scheduleId: "other" };
    await expect(
      schema.reconcileMembership(db, pro, services),
    ).rejects.toThrow();
    proof = renewed;
    expect(await schema.reconcileMembership(db, pro, services)).toMatchObject({
      active: true,
      planId: "basic",
    });
    expect([...credits.values()].at(-1)).toMatchObject({
      membershipId: id,
      allowance: 100,
    });
    expect(credits.size).toBe(3);
    const abandoned = await schema.previewMembershipChange(
      db,
      scope,
      target,
      provider,
    );
    await expect(
      schema.confirmMembershipChange(
        db,
        scope,
        abandoned,
        {
          ...provider,
          submitPlanChange: async () => {
            throw Error("changed preview");
          },
        },
        ops80,
      ),
    ).rejects.toThrow();
    const absent = {
      ...services,
      inspectPlanChange: async () => ({ reference: null }),
    };
    await expect(
      schema.reviewMembershipChange(db, scope, abandoned.changeId, absent),
    ).rejects.toThrow();
    setSystemTime(new Date(abandoned.expiresAt));
    await schema.reviewMembershipChange(db, scope, abandoned.changeId, absent);
    await expect(
      schema.confirmMembershipChange(db, scope, abandoned, provider),
    ).rejects.toThrow();
    await expect(
      schema.confirmMembershipChange(db, scope, other, provider),
    ).rejects.toThrow();
  } finally {
    setSystemTime();
  }
}

test("discounted plan transitions", () => fixture(discountPlanScenario), 30000);
async function discountPlanScenario({
  db,
  ownerKey,
  installationId,
}: Awaited<ReturnType<typeof setup>>) {
  const { setSystemTime } = await import("bun:test");
  const now = Math.floor(Date.now() / 1000) * 1000;
  try {
    setSystemTime(new Date(now));
    const s = {
      ownerKey,
      installationId,
      customerId: "customer",
      planId: "base",
    };
    const remote = {
      subscriptionId: "sub_offer",
      providerCustomerId: "cus",
      priceId: "price_base",
    };
    const id = await schema.bindMembership(
      db,
      {
        ...s,
        ...remote,
        provider: "stripe",
        renewal: limit80,
        allowance: 100,
      },
      mockGuard("mapped"),
    );
    const old = {
      ...remote,
      cancelAt: null,
      status: "paid" as const,
      start: now - 100000000,
      end: now + 100000000,
      invoiceId: "initial",
    };
    let proof: schema.MembershipProof = old;
    const grants: schema.MembershipCredit[] = [];
    const services = {
      readSubscription: async () => ({ ...proof, guardId: id }),
      applyCredit: async (_k: string, c: schema.MembershipCredit) =>
        grants.push(c),
    };
    await schema.reconcileMembership(db, s, services);
    const free = {
      amount: 0,
      membershipAmount: 0,
      currency: "usd",
      tax: 0,
      discount: 500,
      itemKey: "mapped",
    };
    let quote = { ...free };
    const provider = {
      restoreRenewals: async () => {},
      previewPlanChange: async () => quote,
      submitPlanChange: async (r: schema.MembershipChangeRequest) => ({
        reference: r.kind === "upgrade" ? "offer" : "schedule",
      }),
    };
    const offer = await schema.previewMembershipChange(
      db,
      s,
      {
        planId: "high",
        priceId: "price_high",
        allowance: 200,
        renewal: limit80,
        kind: "upgrade",
      },
      provider,
    );
    await expect(
      schema.confirmMembershipChange(db, s, { ...offer, tax: 1 }, provider),
    ).rejects.toThrow();
    await schema.confirmMembershipChange(db, s, offer, provider, ops80);
    const changed = {
      ...old,
      priceId: "price_high",
      invoiceId: "offer",
      status: "discounted" as const,
      proration: { ...free, oldPriceId: old.priceId, effectiveAt: now },
    };
    proof = { ...changed, status: "paid" };
    await expect(schema.reconcileMembership(db, s, services)).rejects.toThrow();
    proof = changed;
    expect(await schema.reconcileMembership(db, s, services)).toMatchObject({
      active: true,
      planId: "high",
      status: "discounted",
    });
    const high = { ...s, planId: "high" };
    await schema.reconcileMembership(db, high, services);
    expect(grants.map((c) => c.allowance)).toEqual([100]);
    quote = {
      ...free,
      amount: 700,
      membershipAmount: 500,
      tax: 50,
      discount: 0,
    };
    const down = await schema.previewMembershipChange(
      db,
      high,
      {
        planId: "base",
        priceId: old.priceId,
        allowance: 100,
        renewal: limit80,
        kind: "downgrade",
      },
      provider,
    );
    await schema.confirmMembershipChange(db, high, down, provider);
    setSystemTime(new Date(old.end + 1));
    const next = {
      ...old,
      start: old.end,
      end: old.end + 200000,
      scheduleId: "schedule",
      invoiceId: "renewed",
    };
    for (const renewal of [
      { ...quote, amount: 701 },
      { ...quote, membershipAmount: undefined },
      { ...quote, amount: 600, itemKey: "other" },
      { ...quote, currency: "eur" },
      { ...quote, membershipAmount: 0 },
    ]) {
      proof = { ...next, renewal };
      await expect(
        schema.reconcileMembership(db, high, services),
      ).rejects.toThrow();
    }
    proof = {
      ...next,
      status: "discounted",
      renewal: { ...free, amount: 200 },
    };
    expect(await schema.reconcileMembership(db, high, services)).toMatchObject({
      active: true,
      status: "discounted",
      planId: "base",
    });
    expect(grants).toHaveLength(1);
    setSystemTime(new Date(next.end + 1));
    proof = {
      ...old,
      start: next.end,
      end: next.end + 10000,
      invoiceId: "full",
    };
    await schema.reconcileMembership(db, s, services);
    expect(grants.map((c) => c.allowance)).toEqual([100, 100]);
  } finally {
    setSystemTime();
  }
}

test(
  "membership renewal hold and reviewed release",
  () => fixture(renewalGuardScenario),
  30000,
);
async function renewalGuardScenario({
  db,
  ownerKey,
  installationId,
}: Awaited<ReturnType<typeof setup>>) {
  const { setSystemTime } = await import("bun:test");
  const now = Date.now(),
    start = now + 90000,
    end = start + 90000;
  setSystemTime(new Date(now));
  try {
    const s = {
      ownerKey,
      installationId,
      customerId: "verified",
      planId: "monthly",
    };
    const remote = {
      subscriptionId: "sub_renew",
      priceId: "price_1",
      providerCustomerId: "cus_1",
    };
    let lost = true;
    const arm = {
      armRenewals: async ({ guardId }: { guardId: string }) => {
        if (lost) {
          lost = false;
          throw Error("response lost");
        }
        return { guardId, from: start };
      },
    };
    await expect(
      schema.bindMembership(
        db,
        {
          ...s,
          ...remote,
          renewal: limit80,
          provider: "stripe",
          allowance: 50,
        },
        arm,
      ),
    ).rejects.toThrow();
    await expect(
      schema.enrollMembershipRenewals(
        db,
        s,
        { ...limit80, maximum: 2000 },
        arm,
      ),
    ).rejects.toThrow();
    const id = await schema.enrollMembershipRenewals(db, s, limit80, arm);
    const paid = {
      ...remote,
      guardId: id,
      start: now - 50000,
      end: start,
      cancelAt: null,
      status: "paid" as const,
      invoiceId: "old",
      renewal: { amount: 950, currency: "usd" },
    };
    let proof: schema.MembershipProof = paid;
    let snapshot: schema.RenewalSnapshot = {
      invoiceId: "renewal",
      amount: 950,
      currency: "usd",
      start,
      end,
    };
    let status: "draft" | "open" | "paid" = "draft",
      automatic = false,
      finalizations = 0,
      releases = 0,
      restored = 0;
    const credits = new Set<string>();
    const services: schema.RenewalProvider & schema.MembershipServices = {
      ...arm,
      readSubscription: async () => proof,
      applyCredit: async (k) => credits.add(k),
      restoreRenewals: async () => {
        restored++;
      },
      inspectRenewal: async () => ({ ...snapshot, status, automatic }),
      advanceRenewal: async (_, expected, step) => {
        if (step === "finalize" && status === "draft") {
          finalizations++;
          status = "open";
          snapshot = { ...snapshot, amount: 1050, tax: 100 };
        }
        if (step === "release" && !automatic) {
          expect(expected.amount).toBe(snapshot.amount);
          automatic = true;
          releases++;
          throw Error("lost release response");
        }
      },
    };
    await schema.reconcileMembership(db, s, services);
    expect(
      (await schema.processMembershipRenewal(db, s, services)).status,
    ).toBe("waiting");
    setSystemTime(new Date(start + 1));
    const process = () => schema.processMembershipRenewal(db, s, services);
    const blocked = await process();
    expect(blocked.status).toBe("blocked");
    expect(finalizations).toBe(1);
    expect(releases).toBe(0);
    expect(
      (await schema.auditMemberships(db, { ownerKey }, services)).evidence
        .conflicts,
    ).toBe(1);
    proof = {
      ...paid,
      start,
      end,
      invoiceId: "renewal",
      renewal: { amount: 1050, tax: 100, currency: "usd" },
    };
    await expect(schema.reconcileMembership(db, s, services)).rejects.toThrow();
    expect(credits.size).toBe(1);
    await expect(
      schema.processMembershipRenewal(db, s, services, {
        ...ops80,
        expected: snapshot,
        authorize: async () => false,
      }),
    ).rejects.toThrow();
    expect(
      (
        await schema.processMembershipRenewal(db, s, services, {
          ...ops80,
          expected: { ...snapshot, amount: 1049 },
        })
      ).status,
    ).toBe("blocked");
    await expect(
      schema.processMembershipRenewal(db, s, services, {
        ...ops80,
        expected: snapshot,
      }),
    ).rejects.toThrow("lost release response");
    expect((await process()).status).toBe("released");
    expect(releases).toBe(1);
    const [row] = await db.select().from(schema.commerceMembershipCollections);
    expect(row?.operator).toMatchObject({
      reason: ops80.reason,
      operatorId: "operator",
    });
    status = "paid";
    automatic = false;
    expect((await process()).status).toBe("paid");
    expect(credits.size).toBe(2);
    // Webhooks can be duplicated and arrive after recovery. Only a fresh
    // installation-scoped read can determine the current entitlement.
    for (const event of ["paid", "paid", "old_failure", "old_cancel"]) {
      const result = await schema.reconcileMembershipEvent(
        db,
        { ownerKey, installationId, provider: "stripe" },
        event,
        "signature",
        {
          ...services,
          verifySubscriptionEvent: async () => remote.subscriptionId,
        },
      );
      expect(result?.active).toBeTrue();
    }
    expect(credits.size).toBe(2);
    setSystemTime(new Date(end + 1));
    snapshot = { ...snapshot, invoiceId: "next", start: end, end: end + 90000 };
    status = "draft";
    const batch = await schema.runMembershipRenewals(
      db,
      { ownerKey },
      async () => services,
    );
    expect(batch.findings[0]?.status).toBe("blocked");
    expect(releases).toBe(1);
    snapshot = { ...snapshot, amount: 900 };
    const auto = {
      ...services,
      advanceRenewal: async (_r: unknown, _s: unknown, step: string) => {
        if (step === "finalize") status = "open";
        else if (!automatic) {
          automatic = true;
          releases++;
        }
      },
    };
    const jobs = await Promise.allSettled(
      Array.from({ length: 8 }, () =>
        schema.processMembershipRenewal(db, s, auto),
      ),
    );
    expect(
      jobs.some(
        (x) => x.status === "fulfilled" && x.value.status === "released",
      ),
    ).toBeTrue();
    expect(releases).toBe(2);
    const [account] = await db.select().from(schema.commerceMembershipAccounts);
    await db.update(schema.commerceMembershipAccounts).set({
      renewal_guard: {
        ...account!.renewal_guard!,
        window: { id: "crashed", until: end },
      },
    });
    await schema.processMembershipRenewal(db, s, auto);
    expect(restored).toBe(1);
  } finally {
    setSystemTime();
  }
}

test(
  "merchant sweep leases, recovery and private evidence",
  () => fixture(workerScenario),
  30000,
);
async function workerScenario({
  db,
  ownerKey,
  installationId,
}: Awaited<ReturnType<typeof setup>>) {
  const workers = schema.commerceRenewalWorkers,
    accounts = schema.commerceMembershipAccounts;
  const audit = () => schema.auditRenewalWorker(db, ownerKey);
  expect((await audit()).stalled).toBe(true);
  const seen: string[] = [];
  const services: schema.RenewalProvider & schema.MembershipServices = {
    armRenewals: async ({ guardId }) => ({
      guardId,
      from: Date.now() + 600000,
    }),
    readSubscription: async (id) => {
      seen.push(id);
      throw Error("PRIVATE_MARKER");
    },
    inspectRenewal: async () => null,
    advanceRenewal: async () => {
      throw Error();
    },
    restoreRenewals: async () => {
      restored++;
    },
  };
  let restored = 0;
  for (let n = 0; n < 3; n++)
    await schema.bindMembership(
      db,
      {
        ownerKey,
        installationId,
        customerId: "customer" + n,
        planId: "plan",
        provider: "stripe",
        providerCustomerId: "cus" + n,
        subscriptionId: "sub_" + n,
        priceId: "price_1",
        renewal: limit80,
      },
      services,
    );
  const rows = await db.select().from(accounts).orderBy(accounts.id);
  const options = { ownerKey, limit: 1, resolve: async () => services };
  const run = () => schema.runRenewalSweep(db, options);
  let competing = false;
  const first = await schema.runRenewalSweep(db, {
    ...options,
    resolve: async () => {
      if (!competing) {
        competing = true;
        expect((await run()).status).toBe("busy");
      }
      return services;
    },
  });
  expect(first).toMatchObject({ status: "complete", processed: 3, reviews: 3 });
  expect(new Set(seen).size).toBe(3);
  const report = await audit();
  expect(report).toMatchObject({
    stalled: false,
    incomplete: false,
    reviews: 3,
    overdue: 0,
    windows: 0,
  });
  expect(JSON.stringify(report)).not.toContain("PRIVATE_MARKER");
  const firstRow = rows[0]!;
  await db
    .update(accounts)
    .set({
      renewal_guard: {
        ...firstRow.renewal_guard!,
        window: { id: "crash", until: Date.now() - 1 },
      },
    })
    .where(eq(accounts.id, firstRow.id));
  await db.update(workers).set({
    token: crypto.randomUUID(),
    after_account_id: rows[1]!.id,
    lease_until: new Date(0),
  });
  expect(await audit()).toMatchObject({
    expired: 1,
    windows: 1,
    stalled: true,
  });
  expect(await run()).toMatchObject({ processed: 1 });
  expect(restored).toBe(1);
  expect((await audit()).windows).toBe(0);
  await expect(
    schema.runRenewalSweep(db, {
      ...options,
      resolve: async () => {
        await db.update(workers).set({ token: crypto.randomUUID() });
        return services;
      },
    }),
  ).rejects.toThrow("lease expired");
  expect((await run()).status).toBe("busy");
  expect((await schema.auditRenewalWorker(db, "other")).stalled).toBeTrue();
}

test(
  "self-service membership approval, card replacement and cancellation",
  () => fixture(selfScenario),
  30000,
);
async function selfScenario({
  db,
  ownerKey,
  installationId,
}: Awaited<ReturnType<typeof setup>>) {
  const now = Date.now();
  let customerId = "a",
    calls = 0,
    cardWrites = 0,
    verified = false,
    lost = true,
    cancelCalls = 0;
  const proof = new Map<string, schema.MembershipProof>();
  const credits = new Map<string, schema.MembershipCredit>();
  const provider: schema.MembershipSelfServiceProvider = {
    readSubscription: async (id) => proof.get(id)!,
    applyCredit: async (id, c) => credits.set(id, c),
    restoreRenewals: async () => {},
    previewPlanChange: async () => ({ amount: 500, currency: "usd" }),
    submitPlanChange: async (r) => {
      calls++;
      return { reference: r.changeId };
    },
    inspectMembershipCancellation: async () => null,
    startMembershipCard: async () => ({
      setupId: "seti_1",
      clientSecret: "PRIVATE_MARKER",
    }),
    verifyMembershipCard: async () => {
      if (!verified) throw Error("unfinished");
    },
    applyMembershipCard: async (_r, id) => {
      expect(id).toBe("seti_1");
      cardWrites++;
    },
    changeMembershipCancellation: async (r, mode) => {
      cancelCalls++;
      const old = proof.get(r.subscriptionId)!;
      proof.set(
        r.subscriptionId,
        mode === "now"
          ? { ...old, status: "cancelled", cancelAt: null }
          : { ...old, cancelAt: mode === "resume" ? null : r.end },
      );
      if (lost) {
        lost = false;
        throw Error("lost response");
      }
    },
  };
  const identify = async () => ({
    ownerKey,
    installationId,
    customerId,
    planId: "basic",
  });
  const self = schema.createMembershipSelfService(db, {
    identify,
    resolve: async () => provider,
    catalog: async (_s, planId) => ({
      kind: planId === "small" ? "downgrade" : "upgrade",
      planId,
      priceId: "price_" + planId,
      allowance: planId === "small" ? 10 : 200,
      renewal: limit80,
    }),
  });
  for (const c of ["a", "b", "c"]) {
    const remote = {
      subscriptionId: "sub_" + c,
      providerCustomerId: "cus_" + c,
      priceId: "price_basic",
    };
    const s = { ...(await identify()), customerId: c };
    const id = await schema.bindMembership(
      db,
      { ...s, ...remote, provider: "stripe", allowance: 100, renewal: limit80 },
      mockGuard(),
    );
    proof.set(remote.subscriptionId, {
      ...remote,
      guardId: id,
      start: now - 100000,
      end: now + 100000000,
      status: "paid",
      cancelAt: null,
      invoiceId: "in_" + c,
    });
    await schema.reconcileMembership(db, s, provider);
  }
  const version = async () => (await self.summary()).version;
  const quote = await self.previewPlan("pro");
  await expect(
    schema.confirmMembershipChange(
      db,
      await identify(),
      quote,
      provider,
      ops80,
    ),
  ).rejects.toThrow();
  await expect(self.approvePlan({ ...quote, amount: 499 })).rejects.toThrow();
  await expect(
    self.approvePlan({ ...quote, planId: "small" }),
  ).rejects.toThrow();
  await expect(
    self.approvePlan({ ...quote, renewal: { ...limit80, maximum: 2000 } }),
  ).rejects.toThrow();
  expect((await self.approvePlan(quote)).status).toBe("awaiting_operator");
  expect(calls).toBe(0);
  await expect(
    schema.authorizeMembershipUpgrade(
      db,
      await identify(),
      quote.changeId,
      provider,
      { ...ops80, authorize: async () => false },
    ),
  ).rejects.toThrow();
  const v = await version();
  const race = await Promise.allSettled(
    [500, 300].map((maximum) =>
      self.approveRenewal({ version: v, maximum, currency: "usd" }),
    ),
  );
  expect(race.filter((r) => r.status === "fulfilled")).toHaveLength(1);
  await expect(
    schema.authorizeMembershipUpgrade(
      db,
      await identify(),
      quote.changeId,
      provider,
      ops80,
    ),
  ).rejects.toThrow();
  await expect(
    self.approveRenewal({
      version: await version(),
      maximum: 2000,
      currency: "eur",
    }),
  ).rejects.toThrow();
  await self.approveRenewal({
    version: await version(),
    maximum: 2000,
    currency: "usd",
  });
  const card = await self.beginCard({
    version: await version(),
    consent: true,
  });
  expect(
    JSON.stringify(await db.select().from(schema.commerceMembershipActions)),
  ).not.toContain("PRIVATE_MARKER");
  await expect(self.finishCard(card.actionId)).rejects.toThrow();
  verified = true;
  customerId = "b";
  await expect(self.finishCard(card.actionId)).rejects.toThrow();
  await expect(self.approvePlan(quote)).rejects.toThrow();
  const approved = await self.previewPlan("pro");
  await self.approvePlan(approved);
  const { setSystemTime } = await import("bun:test");
  try {
    setSystemTime(new Date(approved.expiresAt));
    await expect(
      schema.authorizeMembershipUpgrade(
        db,
        await identify(),
        approved.changeId,
        provider,
        ops80,
      ),
    ).rejects.toThrow();
  } finally {
    setSystemTime();
  }
  const revoked = await self.previewPlan("pro");
  await self.approvePlan(revoked);
  expect((await self.summary()).awaitingOperator?.changeId).toBe(
    revoked.changeId,
  );
  await self.withdrawUpgrade(revoked.changeId);
  await expect(
    schema.authorizeMembershipUpgrade(
      db,
      await identify(),
      revoked.changeId,
      provider,
      ops80,
    ),
  ).rejects.toThrow();
  const fresh = await self.previewPlan("pro");
  await self.approvePlan(fresh);
  await schema.authorizeMembershipUpgrade(
    db,
    await identify(),
    fresh.changeId,
    provider,
    ops80,
  );
  expect(calls).toBe(1);
  customerId = "c";
  expect((await self.approvePlan(await self.previewPlan("small"))).status).toBe(
    "scheduled",
  );
  expect((await self.summary()).pendingPlan).toBe("small");
  expect((await self.summary()).cancellationReview).toBe("plan_change");
  await expect(
    self.cancellation({ version: await version(), mode: "period_end" }),
  ).rejects.toThrow();
  const otherCard = await self.beginCard({
    version: await version(),
    consent: true,
  });
  await self.finishCard(otherCard.actionId);
  await expect(
    self.approveRenewal({
      version: await version(),
      maximum: 3000,
      currency: "usd",
    }),
  ).rejects.toThrow();
  customerId = "a";
  await self.finishCard(card.actionId);
  await self.finishCard(card.actionId);
  expect(cardWrites).toBe(2);
  await expect(
    self.cancellation({
      version: await version(),
      mode: "now",
      confirmNoRefund: false,
    } as never),
  ).rejects.toThrow();
  expect(cancelCalls).toBe(0);
  await expect(
    self.cancellation({ version: await version(), mode: "period_end" }),
  ).rejects.toThrow("lost response");
  const pending = await self.summary();
  expect(pending.pendingAction).toBeTruthy();
  await expect(
    self.approveRenewal({
      version: pending.version,
      maximum: 3000,
      currency: "usd",
    }),
  ).rejects.toThrow();
  await self.retryPending(pending.pendingAction!);
  expect((await self.summary()).cancelAt).toBe(now + 100000000);
  expect(
    (await self.cancellation({ version: await version(), mode: "resume" }))
      .active,
  ).toBeTrue();
  expect((await self.summary()).cancelAt).toBeNull();
  expect(
    (
      await self.cancellation({
        version: await version(),
        mode: "now",
        confirmNoRefund: true,
      })
    ).active,
  ).toBeFalse();
  expect([...credits.values()].at(-1)?.revoked).toBeTrue();
  await expect(
    self.cancellation({ version: await version(), mode: "resume" }),
  ).rejects.toThrow();
}

test("payment events and checkouts are recorded for the health checks", () =>
  fixture(async ({ db, ownerKey, installationId, checkoutIntentId }) => {
    const { clearCommerceHealthLog, createCommerceHealthChecks } =
      await import("../health");
    clearCommerceHealthLog();
    let secretMatches = false;
    const service = createStorefrontPaymentService({
      db,
      enabled: true,
      credentialAvailable: async () => true,
      paymentFor: async () => ({
        verifyWebhook: async (payload: string) => {
          if (!secretMatches)
            throw Object.assign(
              new Error("No signatures found matching the expected signature"),
              { type: "StripeSignatureVerificationError" },
            );
          return JSON.parse(payload);
        },
      }),
    });
    const deliver = (id: string) =>
      service.processWebhook({
        ownerKey,
        installationId,
        signature: "fixture",
        payload: JSON.stringify({
          id,
          type: "checkout.session.completed",
          isComplete: true,
          isFailed: false,
          session: {
            id: "cs_test",
            paymentStatus: "paid",
            metadata: { checkoutIntentId, ownerKey },
            amountTotalCents: 500,
            currency: "usd",
          },
        }),
      });
    const webhooks = async () =>
      createCommerceHealthChecks({ graceMs: 0 })
        .find((check) => check.name === "commerce_webhooks")!
        .check();
    // One forged request is someone else's, not this app failing.
    await expect(deliver("forged")).rejects.toThrow();
    expect((await webhooks()).status).toBe("pass");
    await expect(deliver("forged-2")).rejects.toThrow();
    await expect(deliver("forged-3")).rejects.toThrow();
    const wrongSecret = await webhooks();
    expect(wrongSecret.status).toBe("fail");
    expect(wrongSecret.message).toBe(
      "3 payment events in a row failed verification: the signatures don't match the signing secret",
    );
    secretMatches = true;
    await deliver("real");
    const fixed = await webhooks();
    expect(fixed.status).toBe("pass");
    expect(fixed.observed).toMatchObject({ applied: 1, verified: 1 });
    clearCommerceHealthLog();
  }));

test(
  "MiCamp recovery requires a live owner-bound settlement",
  () =>
    fixture(
      async ({
        db,
        installs,
        ownerKey,
        installationId,
        checkoutIntentId,
        jobs,
      }) => {
        await db.update(installs).set({ provider: "micamp" });
        const action = {
          ownerKey,
          installationId,
          checkoutIntentId,
          expectedReference: "cs_test",
          operatorId: "operator",
        };
        const current: CheckoutSettlement = {
          provider: "micamp",
          state: "paid",
          paymentId: "235",
          merchantOrderId: checkoutIntentId,
          reference: "cs_test",
          amountCents: 500,
          currency: "USD",
          ownerKey,
          live: false,
        };
        const service = createStorefrontPaymentReconciliation({
          db,
          allowRecovery: true,
          readerFor: async () => ({ readSettlement: async () => current }),
        });
        expect(await service.recover(action)).toBe("conflict");
        current.live = true;
        current.ownerKey = "foreign";
        expect(await service.recover(action)).toBe("conflict");
        current.ownerKey = ownerKey;
        await service.recover(action);
        expect(await db.select().from(jobs)).toHaveLength(1);
      },
    ),
  30000,
);
