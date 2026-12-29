import { watchCommerceProvider } from "../healthLog";
import type { PaymentProvider } from "./payment";
import type { StorefrontCartQuote } from "./storefront";

export const providerTotal = (quote: StorefrontCartQuote) =>
  quote.giftCard?.providerCents ??
  quote.discount?.totalCents ??
  quote.subtotalCents;
export function apportionedCents(gross: number, net: number, subtotal: number) {
  return Number((BigInt(gross) * BigInt(net)) / BigInt(subtotal));
}
// Allocate cumulative net cents proportionally. When a quantity cannot
// divide evenly, split it between the two adjacent unit prices.
export function checkoutLines(quote: StorefrontCartQuote) {
  let gross = 0,
    charged = 0;
  return quote.lines.flatMap((line) => {
    const base = { name: line.name, description: line.description };
    if (!quote.discount && !quote.giftCard)
      return [
        { ...base, amountCents: line.unitAmountCents, quantity: line.quantity },
      ];
    gross += line.amountCents;
    const target = apportionedCents(
      gross,
      providerTotal(quote),
      quote.subtotalCents,
    );
    const net = target - charged;
    charged = target;
    const amountCents = Math.floor(net / line.quantity),
      extra = net % line.quantity;
    const parts = [{ ...base, amountCents, quantity: line.quantity - extra }];
    if (extra)
      parts.push({ ...base, amountCents: amountCents + 1, quantity: extra });
    return parts;
  });
}

// Both paths send the exact quote validated by the server.
export async function checkoutQuote(
  quote: StorefrontCartQuote,
  options: {
    cancelUrl: string;
    idempotencyKey: string;
    metadata?: Record<string, string>;
    payment: Pick<PaymentProvider, "createCheckout">;
    successUrl: string;
    uiMode?: "hosted" | "embedded" | "elements";
  },
) {
  const checkout = await watchCommerceProvider(
    "payments",
    options.payment,
  ).createCheckout({
    cancelUrl: options.cancelUrl,
    currency: quote.currency,
    idempotencyKey: options.idempotencyKey,
    lineItems: checkoutLines(quote),
    metadata: {
      ...options.metadata,
      catalogId: quote.catalogId,
      storefrontSlug: quote.storefrontSlug,
    },
    shipping: { countries: ["US"], mode: "collect" },
    successUrl: options.successUrl,
    uiMode: options.uiMode ?? "hosted",
    ...(options.uiMode && options.uiMode !== "hosted"
      ? { returnUrl: options.successUrl }
      : {}),
  });

  return { checkout, quote };
}
