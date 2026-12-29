import { checkoutQuote } from "./checkoutQuote";
import type {
  Catalog,
  CatalogCollection,
  ResolvedCatalogListing,
} from "./catalog";
import { listingPriceCents, variantIsAvailable } from "./catalog";
import type { CheckoutResult, PaymentProvider } from "./payment";

const MAX_CART_LINES = 100;
const MAX_LINE_QUANTITY = 1_000;

export type PublishedStorefront = {
  catalog: Catalog;
  collections: CatalogCollection[];
  listings: ResolvedCatalogListing[];
  memberships: Array<{
    collectionId: string;
    listingId: string;
    position: number;
  }>;
};

export type StorefrontCartCustomization = {
  approvedArtworkId?: string;
  artworkAssetId?: string;
  buyerFields?: Record<string, string>;
  placement?: string;
};

export type StorefrontCartLineInput = {
  customization?: StorefrontCartCustomization;
  listingId: string;
  quantity: number;
  variantId: string;
};

export type ResolvedStorefrontCartLine = {
  amountCents: number;
  customization: StorefrontCartCustomization;
  description?: string;
  listingId: string;
  name: string;
  quantity: number;
  unitAmountCents: number;
  variantId: string;
};

export type StorefrontCartQuote = {
  giftCard?: {
    cardId: string;
    appliedCents: number;
    providerCents: number;
    holdExpiresAt: number;
  };
  /** Original lines and subtotal remain gross. Charge the discounted total. */
  discount?: {
    code: string;
    campaignId: string;
    holdExpiresAt: number;
    percentOff: number | null;
    amountOff: number | null;
    discountCents: number;
    totalCents: number;
  };
  /** Server-resolved demand for locally counted variants. */
  inventory?: { variantId: string; quantity: number }[];
  catalogId: string;
  currency: string;
  lines: ResolvedStorefrontCartLine[];
  storefrontSlug: string;
  subtotalCents: number;
};

export type StorefrontCartErrorCode =
  | "gift_card_unavailable"
  | "gift_card_hold_expired"
  | "discount_unavailable"
  | "discount_hold_expired"
  | "cart_empty"
  | "cart_too_large"
  | "customization_invalid"
  | "inventory_reservation_required"
  | "listing_unavailable"
  | "price_unavailable"
  | "quantity_invalid"
  | "storefront_unavailable"
  | "variant_unavailable";

export class StorefrontCartError extends Error {
  constructor(readonly code: StorefrontCartErrorCode) {
    super(`Storefront cart failed (${code})`);
    this.name = "StorefrontCartError";
  }
}

const normalizedCustomization = (
  listing: ResolvedCatalogListing["listing"],
  input: StorefrontCartCustomization = {},
) => {
  const policy = listing.customization;
  const mode = listing.customizationMode;
  const approvedArtwork = input.approvedArtworkId
    ? policy.approvedArtwork?.find(({ id }) => id === input.approvedArtworkId)
    : undefined;
  const buyerFields = input.buyerFields ?? {};
  const knownFields = new Set((policy.buyerFields ?? []).map(({ id }) => id));
  const invalidField = Object.keys(buyerFields).some(
    (fieldId) => !knownFields.has(fieldId),
  );
  const invalidValue = (policy.buyerFields ?? []).some((field) => {
    const value = buyerFields[field.id]?.trim() ?? "";
    if (field.required && !value) return true;

    return field.type === "select" && value
      ? !field.options?.includes(value)
      : false;
  });
  const placementAllowed =
    !input.placement ||
    !policy.allowedPlacements?.length ||
    policy.allowedPlacements.includes(input.placement);
  const artworkPlacementAllowed =
    !input.placement ||
    !approvedArtwork?.placements?.length ||
    approvedArtwork.placements.includes(input.placement);
  const hasApproved = Boolean(approvedArtwork);
  const hasCustom = Boolean(input.artworkAssetId?.trim());
  const modeIsValid =
    (mode === "none" && !hasApproved && !hasCustom && !input.placement) ||
    (mode === "approved" && hasApproved && !hasCustom) ||
    (mode === "customizable" && !hasApproved) ||
    (mode === "both" && !(hasApproved && hasCustom));
  if (
    (input.approvedArtworkId && !approvedArtwork) ||
    invalidField ||
    invalidValue ||
    !placementAllowed ||
    !artworkPlacementAllowed ||
    !modeIsValid
  )
    throw new StorefrontCartError("customization_invalid");

  return {
    ...(hasApproved ? { approvedArtworkId: approvedArtwork!.id } : {}),
    ...(hasCustom ? { artworkAssetId: input.artworkAssetId!.trim() } : {}),
    ...(Object.keys(buyerFields).length > 0 ? { buyerFields } : {}),
    ...(input.placement ? { placement: input.placement } : {}),
  };
};

export const normalizeStorefrontCart = (
  raw: unknown,
): StorefrontCartLineInput[] => {
  if (!Array.isArray(raw)) return [];

  return raw.flatMap((candidate) => {
    if (!candidate || typeof candidate !== "object") return [];
    const line = candidate as Record<string, unknown>;
    if (
      typeof line.listingId !== "string" ||
      typeof line.variantId !== "string" ||
      typeof line.quantity !== "number"
    )
      return [];

    return [candidate as StorefrontCartLineInput];
  });
};

export const storefrontCartLineKey = (line: StorefrontCartLineInput) =>
  JSON.stringify([
    line.listingId,
    line.variantId,
    line.customization?.approvedArtworkId ?? "",
    line.customization?.artworkAssetId ?? "",
    line.customization?.placement ?? "",
    Object.entries(line.customization?.buyerFields ?? {}).sort(
      ([left], [right]) => left.localeCompare(right),
    ),
  ]);

export const upsertStorefrontCartLine = (
  lines: StorefrontCartLineInput[],
  line: StorefrontCartLineInput,
) => {
  const key = storefrontCartLineKey(line);
  const existing = lines.findIndex(
    (candidate) => storefrontCartLineKey(candidate) === key,
  );
  if (existing < 0) return [...lines, line];

  return lines.map((candidate, index) =>
    index === existing
      ? {
          ...candidate,
          quantity: Math.min(
            MAX_LINE_QUANTITY,
            candidate.quantity + line.quantity,
          ),
        }
      : candidate,
  );
};

export const removeStorefrontCartLine = (
  lines: StorefrontCartLineInput[],
  key: string,
) => lines.filter((line) => storefrontCartLineKey(line) !== key);

export const resolveStorefrontCart = (
  storefront: PublishedStorefront,
  input: StorefrontCartLineInput[],
): StorefrontCartQuote => {
  if (storefront.catalog.status !== "active")
    throw new StorefrontCartError("storefront_unavailable");
  if (input.length === 0) throw new StorefrontCartError("cart_empty");
  if (input.length > MAX_CART_LINES)
    throw new StorefrontCartError("cart_too_large");

  const demand = new Map<string, number>();
  const lines = input.map((requested): ResolvedStorefrontCartLine => {
    if (
      !Number.isSafeInteger(requested.quantity) ||
      requested.quantity < 1 ||
      requested.quantity > MAX_LINE_QUANTITY
    )
      throw new StorefrontCartError("quantity_invalid");
    const entry = storefront.listings.find(
      ({ listing }) => listing.id === requested.listingId,
    );
    if (!entry || entry.listing.status !== "active")
      throw new StorefrontCartError("listing_unavailable");
    const variant = entry.variants.find(({ id }) => id === requested.variantId);
    if (!variant || !variantIsAvailable(variant))
      throw new StorefrontCartError("variant_unavailable");
    if (variant.inventoryPolicy === "deny") {
      const total = (demand.get(variant.id) ?? 0) + requested.quantity;
      if (
        !Number.isSafeInteger(variant.inventoryQuantity) ||
        total > (variant.inventoryQuantity ?? 0)
      )
        throw new StorefrontCartError("variant_unavailable");
      demand.set(variant.id, total);
    }
    const unitAmountCents = listingPriceCents(entry.listing, variant);
    if (
      unitAmountCents == null ||
      !Number.isSafeInteger(unitAmountCents) ||
      unitAmountCents < 0 ||
      (entry.listing.basePriceCents == null &&
        variant.currency.toUpperCase() !==
          storefront.catalog.currency.toUpperCase())
    )
      throw new StorefrontCartError("price_unavailable");
    const amountCents = unitAmountCents * requested.quantity;
    if (!Number.isSafeInteger(amountCents))
      throw new StorefrontCartError("price_unavailable");

    return {
      amountCents,
      customization: normalizedCustomization(
        entry.listing,
        requested.customization,
      ),
      description: entry.listing.description ?? entry.product.description,
      listingId: entry.listing.id,
      name: entry.listing.title ?? entry.product.title,
      quantity: requested.quantity,
      unitAmountCents,
      variantId: variant.id,
    };
  });
  const subtotalCents = lines.reduce((sum, line) => sum + line.amountCents, 0);
  if (!Number.isSafeInteger(subtotalCents))
    throw new StorefrontCartError("price_unavailable");

  return {
    ...(demand.size
      ? {
          inventory: Array.from(demand, ([variantId, quantity]) => ({
            variantId,
            quantity,
          })),
        }
      : {}),
    catalogId: storefront.catalog.id,
    currency: storefront.catalog.currency,
    lines,
    storefrontSlug: storefront.catalog.slug,
    subtotalCents,
  };
};

export const createStorefrontCheckout = async (options: {
  cancelUrl: string;
  idempotencyKey: string;
  input: StorefrontCartLineInput[];
  metadata?: Record<string, string>;
  payment: Pick<PaymentProvider, "createCheckout">;
  storefront: PublishedStorefront;
  successUrl: string;
  uiMode?: "hosted" | "embedded" | "elements";
}): Promise<{ checkout: CheckoutResult; quote: StorefrontCartQuote }> => {
  if ("giftCard" in options || "giftCards" in options)
    throw new StorefrontCartError("gift_card_unavailable");
  if (
    "discountCode" in options ||
    "discountCodes" in options ||
    "couponId" in options
  )
    throw new StorefrontCartError("discount_unavailable");
  const quote = resolveStorefrontCart(options.storefront, options.input);
  if (quote.inventory?.length)
    throw new StorefrontCartError("inventory_reservation_required");
  return checkoutQuote(quote, options);
};
