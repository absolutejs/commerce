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

async function setup(pg: PGlite) {
  const db = drizzle({ client: pg });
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
      if (config.unique)
        defs.push(
          "unique (" + config.columns.map((c) => c.name).join(",") + ")",
        );
    await pg.exec("create table " + name + " (" + defs.join(",") + ")");
  }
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
    await run(await setup(pg));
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
      expect((await routed.runCycle("two"))[0]?.status).toBe("failed");
      expect(submitted()).toBe(1);
    }),
  30000,
);
