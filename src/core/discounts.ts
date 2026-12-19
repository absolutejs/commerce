// Discount-code engine. A code carries exactly one of percentOff (1–100) or
// amountOff (minor units / cents). Validity is active + not expired + under cap.

export type Discount = {
  code: string;
  percentOff: number | null;
  /** Fixed amount off in minor units (cents). */
  amountOff: number | null;
  active: boolean;
  maxUses: number | null;
  usedCount: number;
  /** Expiry as epoch ms, or null for no expiry. */
  expiresAt: number | null;
};

function validBenefit(discount: Discount) {
  if (discount.percentOff === null)
    return Number.isSafeInteger(discount.amountOff) && discount.amountOff! > 0;
  return (
    discount.amountOff === null &&
    Number.isSafeInteger(discount.percentOff) &&
    discount.percentOff > 0 &&
    discount.percentOff <= 100
  );
}

/** Whether a code can be redeemed right now. */
export const isDiscountValid = (
  discount: Discount | null | undefined,
  now = Date.now(),
) =>
  Boolean(
    discount &&
    discount.active === true &&
    typeof discount.code === "string" &&
    discount.code.trim() &&
    validBenefit(discount) &&
    Number.isSafeInteger(now) &&
    (discount.expiresAt === null ||
      (Number.isSafeInteger(discount.expiresAt) && now < discount.expiresAt)) &&
    Number.isSafeInteger(discount.usedCount) &&
    discount.usedCount >= 0 &&
    (discount.maxUses === null ||
      (Number.isSafeInteger(discount.maxUses) &&
        discount.usedCount < discount.maxUses)),
  );

/** Round once on the whole cart, including when multiplication exceeds 2^53. */
export const discountAmountCents = (
  discount: Discount,
  subtotalCents: number,
) => {
  if (
    !validBenefit(discount) ||
    !Number.isSafeInteger(subtotalCents) ||
    subtotalCents < 0
  )
    throw new RangeError("Invalid discount or subtotal");
  return discount.percentOff === null
    ? Math.min(subtotalCents, discount.amountOff!)
    : Number(
        (BigInt(subtotalCents) * BigInt(discount.percentOff) + 50n) / 100n,
      );
};
