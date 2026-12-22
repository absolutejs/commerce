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
    schema.commerceLoyaltyAccounts,
    schema.commerceLoyaltyLedger,
    schema.commerceGiftCards,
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
              : "'" + value + "'");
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
const sale = (orderRef: string, spendCents: number) => ({
  ...reward,
  orderRef,
  spendCents,
});

test("a rewards card is private, stable, and finds its account", async () => {
  const db = await setup();
  const buyer = { ...shop, customerId: "buyer" };
  const account = await schema.ensureLoyalty(db, {
    ...buyer,
    referralCode: "BUYER",
  });
  const card = await schema.loyaltyCard(db, buyer);
  expect(card).toMatch(/^[0-9A-Z]{16}$/);
  expect(card).not.toBe("BUYER");
  expect(await schema.loyaltyCard(db, buyer)).toBe(card);
  expect(
    (
      await schema.findLoyaltyByCard(db, {
        ...shop,
        cardCode: card.toLowerCase(),
      })
    )?.id,
  ).toBe(account.id);
  expect(
    await schema.findLoyaltyByCard(db, { ...shop, cardCode: "BUYER" }),
  ).toBeNull();
  const fresh = await schema.rotateLoyaltyCard(db, buyer);
  expect(fresh).not.toBe(card);
  expect(
    await schema.findLoyaltyByCard(db, { ...shop, cardCode: card }),
  ).toBeNull();
});

test("a walk-in's points wait on their email and join the account they sign up with", async () => {
  const db = await setup();
  const walkIn = { ...shop, email: "Pat@Example.com" };
  const first = await schema.awardHeldLoyalty(db, {
    ...walkIn,
    ...sale("counter-1", 2550),
  });
  const again = await schema.awardHeldLoyalty(db, {
    ...walkIn,
    ...sale("counter-1", 2550),
  });
  expect(first).toEqual({ points: 25, replayed: false });
  expect(again).toEqual({ points: 25, replayed: true });
  await schema.awardHeldLoyalty(db, { ...walkIn, ...sale("counter-2", 1000) });
  expect(
    (await schema.getHeldLoyalty(db, { ...shop, email: "pat@example.com" }))
      ?.points,
  ).toBe(35);

  const pat = { ...shop, customerId: "google:pat" };
  await schema.ensureLoyalty(db, { ...pat, referralCode: "PAT" });
  expect(
    await schema.claimHeldLoyalty(db, {
      ...pat,
      contact: { email: "pat@example.com" },
    }),
  ).toEqual({ moved: 35 });
  expect(
    await schema.claimHeldLoyalty(db, {
      ...pat,
      contact: { email: "pat@example.com" },
    }),
  ).toEqual({ moved: 0 });
  expect((await schema.getLoyalty(db, pat))?.points).toBe(35);
  const audit = await schema.auditLoyalty(db, { ownerKey: "shop", limit: 25 });
  expect(audit.findings.every((f) => f.matched)).toBe(true);
});

test("phone numbers are held by their digits", async () => {
  const db = await setup();
  await schema.awardHeldLoyalty(db, {
    ...shop,
    phone: "(973) 234-7426",
    ...sale("counter-3", 1999),
  });
  expect(
    (await schema.getHeldLoyalty(db, { ...shop, phone: "973.234.7426" }))
      ?.points,
  ).toBe(19);
  expect(() => schema.heldCustomerId({ phone: "12" })).toThrow();
});

test("points come off a sale once, and come back once if it is voided", async () => {
  const db = await setup();
  const buyer = { ...shop, customerId: "buyer" };
  await schema.ensureLoyalty(db, { ...buyer, referralCode: "BUYER" });
  await schema.awardLoyalty(db, { ...buyer, ...sale("order-1", 15000) });
  const spend = {
    ...buyer,
    idempotencyKey: "sale-9",
    points: 100,
    creditCents: 500,
  };
  const [one, two] = await Promise.all([
    schema.spendLoyalty(db, spend),
    schema.spendLoyalty(db, spend),
  ]);
  expect([one.replayed, two.replayed].sort()).toEqual([false, true]);
  expect((await schema.getLoyalty(db, buyer))?.points).toBe(50);
  await expect(
    schema.spendLoyalty(db, { ...spend, idempotencyKey: "sale-10" }),
  ).rejects.toThrow();
  expect(
    await schema.restoreLoyaltySpend(db, {
      ...buyer,
      idempotencyKey: "sale-9",
    }),
  ).toMatchObject({ points: 100, replayed: false });
  expect(
    await schema.restoreLoyaltySpend(db, {
      ...buyer,
      idempotencyKey: "sale-9",
    }),
  ).toMatchObject({ replayed: true });
  expect((await schema.getLoyalty(db, buyer))?.points).toBe(150);
});

test("held points cannot be spent, carded, or used as a referrer", async () => {
  const db = await setup();
  await schema.awardHeldLoyalty(db, {
    ...shop,
    email: "walkin@example.com",
    ...sale("counter-4", 5000),
  });
  const held = {
    ...shop,
    customerId: schema.heldCustomerId({ email: "walkin@example.com" }),
  };
  await expect(
    schema.spendLoyalty(db, {
      ...held,
      idempotencyKey: "x",
      points: 10,
      creditCents: 50,
    }),
  ).rejects.toThrow();
  await expect(schema.loyaltyCard(db, held)).rejects.toThrow();
  const row = await schema.getLoyalty(db, held);
  await expect(
    schema.ensureLoyalty(db, {
      ...shop,
      customerId: "someone",
      referralCode: "SOMEONE",
      referredBy: row!.referral_code,
    }),
  ).rejects.toThrow();
});
