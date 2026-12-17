import { expect, test } from "bun:test";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { getTableConfig, PgDialect } from "drizzle-orm/pg-core";
import * as schema from "./index";
import { createStorefrontPaymentService } from "./storefrontPayments";

test("a delayed checkout creates exactly one paid order and fulfillment job across retries", async () => {
  const pg = new PGlite();
  try {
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
    await db
      .insert(installs)
      .values({
        id: installationId,
        owner_key: ownerKey,
        provider: "stripe",
        label: "test",
        secret_alias: "secret",
        webhook_secret_alias: "wh",
        status: "enabled",
      });
    await db
      .insert(intents)
      .values({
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
      (await deliver("success", "async_payment_succeeded", "paid")).duplicate,
    ).toBe(true);
    await check("paid", 1);
  } finally {
    await pg.close();
  }
}, 20000);
