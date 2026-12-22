import { expect, test } from "bun:test";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { getTableConfig, PgDialect } from "drizzle-orm/pg-core";
import * as schema from "./index";
import type { CommerceDb } from "./queries";

async function setup() {
  const pg = new PGlite();
  const db = drizzle({ client: pg }) as unknown as CommerceDb;
  const dialect = new PgDialect();
  for (const table of [
    schema.commerceStorefrontOrders,
    schema.commerceLoyalty,
    schema.commerceLoyaltyAccounts,
    schema.commerceLoyaltyLedger,
    schema.commerceGiftCards,
    schema.commerceGiftCardLedger,
  ]) {
    const { name, columns, indexes } = getTableConfig(table);
    const defs = columns.map((c) => {
      const value = c.default as { queryChunks?: unknown } | undefined;
      const fallback =
        value === undefined
          ? ""
          : " default " +
            (typeof value?.queryChunks !== "undefined"
              ? dialect.sqlToQuery(value as never).sql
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
          "unique (" +
            config.columns.map((c) => (c as { name: string }).name).join(",") +
            ")",
        );
    await pg.exec("create table " + name + " (" + defs.join(",") + ")");
  }
  return db;
}

const shop = { ownerKey: "shop", currency: "USD" };
const reward = { unitCents: 100, pointsPerUnit: 1 };

test("a host-recorded order earns points once, however often it is retried", async () => {
  const db = await setup();
  const buyer = { ...shop, customerId: "buyer" };
  await schema.ensureLoyalty(db, { ...buyer, referralCode: "BUYER" });
  const first = await schema.awardLoyalty(db, {
    ...buyer,
    ...reward,
    orderRef: "order-1",
    spendCents: 4599,
  });
  const again = await schema.awardLoyalty(db, {
    ...buyer,
    ...reward,
    orderRef: "order-1",
    spendCents: 4599,
  });
  expect(first).toMatchObject({
    points: 45,
    firstOrder: true,
    replayed: false,
  });
  expect(again).toMatchObject({ points: 45, firstOrder: true, replayed: true });
  expect((await schema.getLoyalty(db, buyer))?.points).toBe(45);
  const audit = await schema.auditLoyalty(db, { ownerKey: "shop", limit: 25 });
  expect(JSON.stringify(audit)).not.toContain('"matched":false');
});

test("only the first order names the referrer, and referral points are optional", async () => {
  const db = await setup();
  const parent = { ...shop, customerId: "parent" };
  const child = { ...shop, customerId: "child" };
  await schema.ensureLoyalty(db, { ...parent, referralCode: "PARENT" });
  await schema.ensureLoyalty(db, {
    ...child,
    referralCode: "CHILD",
    referredBy: "PARENT",
  });
  const first = await schema.awardLoyalty(db, {
    ...child,
    ...reward,
    orderRef: "a",
    spendCents: 1000,
  });
  expect(first.firstOrder).toBe(true);
  expect(first.referrer).toEqual({
    customerId: "parent",
    referralCode: "PARENT",
  });
  const second = await schema.awardLoyalty(db, {
    ...child,
    ...reward,
    orderRef: "b",
    spendCents: 1000,
  });
  expect(second).toMatchObject({ firstOrder: false, referrer: null });
  // The host rewarded the referral its own way: no points for the parent.
  expect((await schema.getLoyalty(db, parent))?.points).toBe(0);
});

test("referral points go to the referrer when the host asks for them", async () => {
  const db = await setup();
  const parent = { ...shop, customerId: "parent" };
  const child = { ...shop, customerId: "child" };
  await schema.ensureLoyalty(db, { ...parent, referralCode: "PARENT" });
  await schema.ensureLoyalty(db, {
    ...child,
    referralCode: "CHILD",
    referredBy: "PARENT",
  });
  await schema.awardLoyalty(db, {
    ...child,
    ...reward,
    referralPoints: 50,
    orderRef: "a",
    spendCents: 250,
  });
  expect((await schema.getLoyalty(db, parent))?.points).toBe(50);
  expect((await schema.getLoyalty(db, child))?.points).toBe(2);
});

test("an order refuses a customer without an account", async () => {
  const db = await setup();
  await expect(
    schema.awardLoyalty(db, {
      ...shop,
      customerId: "nobody",
      ...reward,
      orderRef: "x",
      spendCents: 100,
    }),
  ).rejects.toThrow();
});

test("redeemed points can carry a code the customer can type", async () => {
  const db = await setup();
  const buyer = { ...shop, customerId: "buyer" };
  await schema.ensureLoyalty(db, { ...buyer, referralCode: "BUYER" });
  await schema.awardLoyalty(db, {
    ...buyer,
    ...reward,
    orderRef: "big",
    spendCents: 50000,
  });
  const card = await schema.redeemLoyalty(db, {
    ...buyer,
    points: 500,
    creditCents: 500,
    idempotencyKey: "redeem-1",
    code: "GIFT-READABLE1",
    recipientEmail: "buyer@example.com",
  });
  expect(card.code).toBe("GIFT-READABLE1");
  expect(card.recipient_email).toBe("buyer@example.com");
  expect((await schema.getLoyalty(db, buyer))?.points).toBe(0);
});
