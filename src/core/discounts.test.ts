import { expect, test } from "bun:test";
import { discountAmountCents, isDiscountValid } from "./discounts";
const offer = {
  active: true,
  code: "SAVE",
  maxUses: 1,
  usedCount: 0,
  expiresAt: 100,
  amountOff: null,
  percentOff: 50,
};
test("expiry is exclusive and malformed discounts fail closed", () => {
  expect(isDiscountValid(offer, 99)).toBe(true);
  expect(isDiscountValid(offer, 0)).toBe(true);
  expect(isDiscountValid(offer, 100)).toBe(false);
  for (const change of [
    { usedCount: -1 },
    { usedCount: 1 },
    { maxUses: 0 },
    { amountOff: 1 },
    { percentOff: null },
    { percentOff: 0 },
    { percentOff: 101 },
    { expiresAt: NaN },
    { code: " " },
  ])
    expect(isDiscountValid({ ...offer, ...change }, 1)).toBe(false);
});
test("discounts are exact bounded minor units", () => {
  expect(discountAmountCents(offer, 5)).toBe(3);
  expect(
    discountAmountCents({ ...offer, amountOff: 4, percentOff: null }, 3),
  ).toBe(3);
  expect(
    discountAmountCents({ ...offer, percentOff: 100 }, Number.MAX_SAFE_INTEGER),
  ).toBe(Number.MAX_SAFE_INTEGER);
  expect(() =>
    discountAmountCents({ ...offer, percentOff: 150 }, 500),
  ).toThrow();
  expect(() => discountAmountCents(offer, -1)).toThrow();
});
