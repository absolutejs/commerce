export * from "./core/address";
// @absolutejs/commerce — provider-agnostic commerce primitives for AbsoluteJS.
//
// Agnostic logic lives here; provider implementations live in the
// `commerce-adapters` monorepo (Apache-2.0).
export * from "./core/analytics";
export * from "./core/aftercare";
export * from "./core/cart";
export * from "./core/catalog";
export * from "./core/checkoutAttempts";
export * from "./core/decoration";
export * from "./core/decorationDefaults";
export * from "./core/discounts";
export * from "./core/email";
export * from "./core/fulfillment";
export * from "./core/machineFiles";
export * from "./core/money";
export * from "./core/orders";
export * from "./core/payment";
export * from "./core/decorationPricing";
export * from "./core/pricing";
export * from "./core/productionPackage";
export * from "./core/shipping";
export * from "./core/storefront";
export * from "./core/terminal";
export * from "./core/threads";
export * from "./core/supplierAvailability";

export * from "./core/inventoryRefresh";

// What an adapter says its failure means, read by `@absolutejs/commerce/health`.
export type { CommerceFailureHint, CommerceFailureKind } from "./healthLog";
