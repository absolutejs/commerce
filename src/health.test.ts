import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { checkoutQuote } from "./core/checkoutQuote";
import { refreshSupplierInventory } from "./core/inventoryRefresh";
import type { CatalogSourceProvider } from "./core/catalog";
import {
  clearCommerceHealthLog,
  createCommerceHealthChecks,
  watchCommerceProvider,
  type CommerceHealthCheckName,
  type CommerceHealthOptions,
} from "./health";

beforeEach(() => clearCommerceHealthLog());
afterEach(() => clearCommerceHealthLog());

const run = async (
  name: CommerceHealthCheckName,
  options: CommerceHealthOptions = {},
) => {
  const check = createCommerceHealthChecks({ graceMs: 0, ...options }).find(
    (entry) => entry.name === name,
  );
  if (!check) throw new Error(`no check ${name}`);
  return check.check();
};

const quote = {
  catalogId: "catalog",
  currency: "USD",
  lines: [],
  storefrontSlug: "shop",
  subtotalCents: 0,
} as unknown as Parameters<typeof checkoutQuote>[0];

const open = (createCheckout: () => Promise<never> | Promise<object>) =>
  checkoutQuote(quote, {
    cancelUrl: "https://shop.example/cancel",
    idempotencyKey: crypto.randomUUID(),
    payment: { createCheckout } as Parameters<
      typeof checkoutQuote
    >[1]["payment"],
    successUrl: "https://shop.example/ok",
  });

describe("commerce health", () => {
  test("quiet is never broken: with nothing recorded, every check passes", async () => {
    const checks = createCommerceHealthChecks({ graceMs: 0 });
    expect(checks).toHaveLength(10);
    for (const check of checks) {
      const result = await check.check();
      expect([check.name, result.status]).toEqual([check.name, "pass"]);
      expect(check.describe?.source).toBe("@absolutejs/commerce");
    }
    expect(
      checks.find((check) => check.name === "commerce_checkout")?.describe
        ?.audience,
    ).toBe("public");
  });

  test("a checkout that opens passes", async () => {
    await open(async () => ({ id: "cs_1", url: "https://pay.example" }));
    const result = await run("commerce_checkout");
    expect(result.status).toBe("pass");
    expect(result.observed?.successes).toBe(1);
  });

  test("a refused key fails checkout at once", async () => {
    await expect(
      open(async () => {
        throw Object.assign(new Error("Invalid API Key provided"), {
          type: "StripeAuthenticationError",
        });
      }),
    ).rejects.toThrow();
    const result = await run("commerce_checkout");
    expect(result.status).toBe("fail");
    expect(result.message).toBe(
      "Opening a checkout failed: the provider refuses the key",
    );
  });

  test("a declined card is the provider working", async () => {
    const payments = watchCommerceProvider("payments", {
      refundBySession: async () => {
        throw Object.assign(new Error("Your card was declined."), {
          code: "card_declined",
          type: "StripeCardError",
        });
      },
    });
    await expect(payments.refundBySession()).rejects.toThrow();
    const result = await run("commerce_payments");
    expect(result.status).toBe("pass");
    expect(result.observed?.failures).toBe(0);
  });

  test("provider outages warn, then fail three in a row", async () => {
    const payments = watchCommerceProvider("payments", {
      retrieveRefund: async () => {
        throw Object.assign(new Error("connect ECONNREFUSED"), {
          type: "StripeConnectionError",
        });
      },
    });
    await expect(payments.retrieveRefund()).rejects.toThrow();
    expect((await run("commerce_payments")).status).toBe("warn");
    await expect(payments.retrieveRefund()).rejects.toThrow();
    await expect(payments.retrieveRefund()).rejects.toThrow();
    const result = await run("commerce_payments");
    expect(result.status).toBe("fail");
    expect(result.message).toBe(
      "Calling the payment provider failed 3 times in a row: the provider can't be reached",
    );
    expect(result.observed?.failing).toEqual(["retrieveRefund"]);
  });

  test("the wrapper keeps private fields, sync methods and records once when wrapped twice", async () => {
    class Carrier {
      #key = "secret";
      track() {
        return this.#key.length;
      }
    }
    const carrier = watchCommerceProvider(
      "shipping",
      watchCommerceProvider("shipping", new Carrier()),
    );
    expect(carrier.track()).toBe(6);
    expect((await run("commerce_shipping")).observed?.successes).toBe(1);
  });

  test("supplier stock lookups that fail are recorded, not only skipped", async () => {
    const provider = {
      getProductInventory: async () => {
        throw Object.assign(new Error("Too Many Requests"), { status: 429 });
      },
    } as unknown as CatalogSourceProvider;
    const report = await refreshSupplierInventory({
      persist: async () => {},
      products: ["a", "b", "c"].map((externalId) => ({
        externalId,
        skus: [`${externalId}-1`],
      })),
      provider,
      sourceId: "supplier",
      concurrency: 1,
    });
    expect(report.status).toBe("partial");
    const result = await run("commerce_inventory");
    expect(result.status).toBe("fail");
    expect(result.message).toBe(
      "Refreshing supplier stock failed 3 times in a row: the provider is rate limiting the calls",
    );
  });

  test("a stalled renewal sweep in any process fails; overdue memberships warn", async () => {
    const audits = {
      a: { expired: 0, incomplete: false, overdue: 0, stalled: false },
      b: { expired: 0, incomplete: false, overdue: 2, stalled: false },
    };
    const renewals = {
      audit: async (key: string) => audits[key as "a" | "b"],
      ownerKeys: ["a", "b"],
    };
    const overdue = await run("commerce_renewals", { renewals });
    expect(overdue.status).toBe("warn");
    expect(overdue.message).toBe(
      "2 memberships are more than 10 min past renewal",
    );
    audits.a.stalled = true;
    const stalled = await run("commerce_renewals", { renewals });
    expect(stalled.status).toBe("fail");
    expect(stalled.message).toBe(
      "The renewal sweep has stalled for 1 merchant",
    );
  });

  test("catalog sources that failed, stopped partway or went stale warn", async () => {
    const at = Date.now();
    const sources = [
      {
        last_synced_at: new Date(at - 3_600_000),
        status: "active",
        sync_lease_expires_at: null,
      },
    ];
    const catalog = {
      sources: async () => sources,
      staleAfterMs: 2 * 3_600_000,
    };
    expect((await run("commerce_catalog", { catalog })).status).toBe("pass");
    sources[0]!.last_synced_at = new Date(at - 3 * 3_600_000);
    expect((await run("commerce_catalog", { catalog })).message).toBe(
      "1 catalog source hasn't synced in over 2 h",
    );
    sources.push({
      last_synced_at: null,
      status: "syncing",
      sync_lease_expires_at: new Date(at - 60_000),
    });
    expect((await run("commerce_catalog", { catalog })).message).toBe(
      "1 catalog sync stopped partway and never finished",
    );
    sources.push({
      last_synced_at: null,
      status: "error",
      sync_lease_expires_at: null,
    });
    expect((await run("commerce_catalog", { catalog })).message).toBe(
      "1 catalog source's last sync failed",
    );
  });

  test("an email provider that fails warns but never fails the page", async () => {
    const email = watchCommerceProvider("email", {
      send: async () => {
        throw new Error("fetch failed");
      },
    });
    for (let index = 0; index < 3; index += 1)
      await expect(email.send()).rejects.toThrow();
    expect((await run("commerce_email")).status).toBe("warn");
  });

  test("checks can be left out and described differently", () => {
    const checks = createCommerceHealthChecks({
      describe: { commerce_checkout: { title: "Paying" } },
      exclude: ["commerce_terminal"],
      group: "Shop",
    });
    expect(checks.map((check) => check.name)).not.toContain(
      "commerce_terminal",
    );
    expect(
      checks.find((check) => check.name === "commerce_checkout")?.describe,
    ).toMatchObject({ audience: "public", group: "Shop", title: "Paying" });
  });
});
