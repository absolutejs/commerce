import type { PaymentProvider } from "./payment";
import type { StorefrontCartQuote } from "./storefront";

// Both paths send the exact quote validated by the server.
export async function checkoutQuote(
  quote: StorefrontCartQuote,
  options: {
    cancelUrl: string;
    idempotencyKey: string;
    metadata?: Record<string, string>;
    payment: Pick<PaymentProvider, "createCheckout">;
    successUrl: string;
  },
) {
  const checkout = await options.payment.createCheckout({
    cancelUrl: options.cancelUrl,
    currency: quote.currency,
    idempotencyKey: options.idempotencyKey,
    lineItems: quote.lines.map((line) => ({
      amountCents: line.unitAmountCents,
      description: line.description,
      name: line.name,
      quantity: line.quantity,
    })),
    metadata: {
      ...options.metadata,
      catalogId: quote.catalogId,
      storefrontSlug: quote.storefrontSlug,
    },
    shipping: { countries: ["US"], mode: "collect" },
    successUrl: options.successUrl,
    uiMode: "hosted",
  });

  return { checkout, quote };
}
