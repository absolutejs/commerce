// Turnkey Drizzle (Postgres) tables for a commerce shop: orders, quotes,
// discounts, and a shared design library. Spread `commerceDrizzleSchema` into
// your own Drizzle schema (alongside your auth/users tables) so drizzle-kit and
// Drizzle Studio manage them.
//
// drizzle-orm is a peer dependency — the consuming app provides it.

/*
 * Every timestamp here carries its zone.
 *
 * These are instants. A driver writes a Date as its UTC wall clock and reads a
 * naive value back as local, so a process outside UTC gets them back shifted
 * by its own offset. Postgres compares them correctly either way, which is why
 * this stayed invisible -- but `sync_lease_expires_at` is read into JavaScript
 * and compared against the clock, and a lease that reads hours late is a stuck
 * sync nobody reclaims.
 */
import {
  bigint,
  boolean,
  customType,
  index,
  integer,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
  varchar,
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";

import type {
  BrandKit,
  CatalogCustomizationPolicy,
  DecorationArea,
  ProductMedia,
} from "../core/catalog";
import type {
  StorefrontCartLineInput,
  StorefrontCartQuote,
} from "../core/storefront";
import type {
  CheckoutResult,
  CheckoutSession,
  PaymentWebhookEvent,
  PaymentDisputeEvidenceReconciliationDiagnostics,
  WebhookEvent,
} from "../core/payment";
import type {
  FulfillmentOrder,
  FulfillmentOrderRequest,
} from "../core/fulfillment";
import type {
  ReturnClaim,
  StorefrontCaseAttachment,
  StorefrontCaseAttachmentPurpose,
  StorefrontCaseAttachmentStatus,
  StorefrontCaseEvidenceStatus,
  StorefrontCaseEvidenceText,
  StorefrontCaseResolution,
  StorefrontDisputeDeadlinePolicy,
  StorefrontDisputeEscalationStatus,
} from "../core/aftercare";

// Drizzle's native jsonb codec and Bun SQL do not yet agree on object
// parameters. This portable boundary preserves typed JSON for Bun, node-postgres,
// Neon, and Postgres.js consumers without requiring each host to fork the schema.
const portableJsonb = customType<{ data: unknown; driverData: unknown }>({
  dataType: () => "jsonb",
  fromDriver: (value) =>
    typeof value === "string" ? JSON.parse(value) : value,
  toDriver: (value) => JSON.stringify(value),
});

export type CommerceOrderLine = {
  amountTotal: number;
  product: string;
  quantity: number;
};

export type CommerceShippingAddress = {
  name: string | null;
  line1: string | null;
  line2: string | null;
  city: string | null;
  state: string | null;
  postalCode: string | null;
  country: string | null;
};

// Shared design library — customers can publish an uploaded design for reuse.
export const commerceDesigns = pgTable("designs", {
  created_at: timestamp({ withTimezone: true }).notNull().defaultNow(),
  id: uuid().defaultRandom().primaryKey(),
  image_url: varchar({ length: 600 }).notNull(),
  name: varchar({ length: 120 }).notNull(),
  public: boolean().notNull().default(true),
});

// A B2B company account: net terms, tax-exempt status, PO requirement, and a
// brand kit (saved logo URLs) for fast reorders.
/** Where a business account is invoiced. */
export type CompanyBillingAddress = {
  line1: string;
  line2?: string;
  city: string;
  state?: string;
  postalCode: string;
  /** ISO 3166-1 alpha-2. */
  country: string;
};

export const commerceCompanies = pgTable("companies", {
  /** Where invoices are sent when it differs from the main contact. */
  ap_email: varchar({ length: 320 }),
  billing_address: portableJsonb().$type<CompanyBillingAddress>(),
  brand_kit: portableJsonb().$type<BrandKit>(),
  brand_logos: portableJsonb().$type<string[]>().default([]),
  contact_email: varchar({ length: 320 }),
  contact_name: varchar({ length: 160 }),
  contact_phone: varchar({ length: 40 }),
  created_at: timestamp({ withTimezone: true }).notNull().defaultNow(),
  id: uuid().defaultRandom().primaryKey(),
  name: varchar({ length: 200 }).notNull(),
  net_terms: integer().notNull().default(0),
  notes: text(),
  po_required: boolean().notNull().default(false),
  tax_exempt: boolean().notNull().default(false),
  tax_exempt_id: varchar({ length: 80 }),
  /** The business's own tax ID (e.g. US EIN), printed on invoices. */
  tax_id: varchar({ length: 40 }),
});

// A storefront/tenant catalog. Canonical products may be listed in any number
// of catalogs with different copy, prices, approved art, and visibility.
export const commerceCatalogs = pgTable(
  "commerce_catalogs",
  {
    brand_kit: portableJsonb().$type<BrandKit>(),
    created_at: timestamp({ withTimezone: true }).notNull().defaultNow(),
    currency: varchar({ length: 10 }).notNull().default("USD"),
    id: uuid().defaultRandom().primaryKey(),
    locale: varchar({ length: 20 }).notNull().default("en-US"),
    name: varchar({ length: 200 }).notNull(),
    owner_key: varchar({ length: 160 }).notNull(),
    settings: portableJsonb().$type<Record<string, unknown>>().default({}),
    slug: varchar({ length: 120 }).notNull(),
    status: varchar({ length: 20 }).notNull().default("draft"),
    updated_at: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("commerce_catalogs_owner_slug_idx").on(
      table.owner_key,
      table.slug,
    ),
    index("commerce_catalogs_owner_status_idx").on(
      table.owner_key,
      table.status,
    ),
  ],
);

// Supplier feed checkpoint. `settings` may contain account/store identifiers,
// but credentials belong in the host's secret manager rather than this table.
export const commerceCatalogSources = pgTable("commerce_catalog_sources", {
  cursor: varchar({ length: 500 }),
  id: varchar({ length: 120 }).primaryKey(),
  last_error: text(),
  last_synced_at: timestamp({ withTimezone: true }),
  name: varchar({ length: 200 }).notNull(),
  owner_key: varchar({ length: 160 }),
  products_synced: integer().notNull().default(0),
  provider: varchar({ length: 120 }).notNull(),
  settings: portableJsonb().$type<Record<string, unknown>>().default({}),
  status: varchar({ length: 20 }).notNull().default("active"),
  sync_generation: varchar({ length: 64 }),
  sync_lease_expires_at: timestamp({ withTimezone: true }),
  sync_started_at: timestamp({ withTimezone: true }),
  variants_synced: integer().notNull().default(0),
  updated_at: timestamp({ withTimezone: true }).notNull().defaultNow(),
});

export const commerceCatalogTaxa = pgTable(
  "commerce_catalog_taxa",
  {
    created_at: timestamp({ withTimezone: true }).notNull().defaultNow(),
    external_id: varchar({ length: 240 }).notNull(),
    id: varchar({ length: 160 }).primaryKey(),
    kind: varchar({ length: 32 }).notNull(),
    metadata: portableJsonb().$type<Record<string, unknown>>().default({}),
    name: varchar({ length: 240 }).notNull(),
    parent_external_id: varchar({ length: 240 }),
    slug: varchar({ length: 240 }).notNull(),
    source_id: varchar({ length: 120 }).notNull(),
    updated_at: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("commerce_catalog_taxa_source_external_idx").on(
      table.source_id,
      table.external_id,
    ),
    index("commerce_catalog_taxa_source_kind_idx").on(
      table.source_id,
      table.kind,
    ),
  ],
);

export const commerceCatalogSyncRuns = pgTable(
  "commerce_catalog_sync_runs",
  {
    completed_at: timestamp({ withTimezone: true }),
    cursor: varchar({ length: 500 }),
    error_code: varchar({ length: 120 }),
    generation: varchar({ length: 64 }).notNull(),
    id: uuid().defaultRandom().primaryKey(),
    products_synced: integer().notNull().default(0),
    source_id: varchar({ length: 120 }).notNull(),
    started_at: timestamp({ withTimezone: true }).notNull().defaultNow(),
    status: varchar({ length: 20 }).notNull().default("running"),
    trigger: varchar({ length: 20 }).notNull().default("scheduled"),
    variants_synced: integer().notNull().default(0),
  },
  (table) => [
    index("commerce_catalog_sync_runs_source_started_idx").on(
      table.source_id,
      table.started_at,
    ),
  ],
);

// Supplier/manufacturer truth shared by every catalog. IDs should be stable
// and namespaced when imported (for example `sanmar:PC54`).
export const commerceProducts = pgTable(
  "commerce_products",
  {
    attributes: portableJsonb()
      .$type<Record<string, string | number | boolean | string[]>>()
      .default({}),
    brand: varchar({ length: 160 }).notNull(),
    category: varchar({ length: 160 }).notNull(),
    created_at: timestamp({ withTimezone: true }).notNull().defaultNow(),
    decoration_areas: portableJsonb().$type<DecorationArea[]>().default([]),
    description: text().notNull().default(""),
    external_id: varchar({ length: 200 }),
    id: varchar({ length: 160 }).primaryKey(),
    last_seen_at: timestamp({ withTimezone: true }),
    media: portableJsonb().$type<ProductMedia[]>().default([]),
    metadata: portableJsonb().$type<Record<string, unknown>>().default({}),
    option_names: portableJsonb().$type<string[]>().default([]),
    product_type: varchar({ length: 120 }).notNull(),
    slug: varchar({ length: 180 }).notNull(),
    source_id: varchar({ length: 120 }),
    status: varchar({ length: 20 }).notNull().default("draft"),
    style_code: varchar({ length: 120 }).notNull(),
    sync_generation: varchar({ length: 64 }),
    tags: portableJsonb().$type<string[]>().default([]),
    title: varchar({ length: 240 }).notNull(),
    updated_at: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("commerce_products_source_external_idx").on(
      table.source_id,
      table.external_id,
    ),
    index("commerce_products_source_status_idx").on(
      table.source_id,
      table.status,
    ),
    index("commerce_products_search_idx").using(
      "gin",
      sql`to_tsvector('simple', ${table.title} || ' ' || ${table.brand} || ' ' || ${table.style_code} || ' ' || ${table.category} || ' ' || ${table.product_type})`,
    ),
  ],
);

// An exact purchasable SKU, normally one color/size combination.
export const commerceProductVariants = pgTable(
  "commerce_product_variants",
  {
    available: boolean().notNull().default(true),
    barcode: varchar({ length: 120 }),
    compare_at_cents: integer(),
    cost_cents: integer(),
    created_at: timestamp({ withTimezone: true }).notNull().defaultNow(),
    currency: varchar({ length: 10 }).notNull().default("USD"),
    external_id: varchar({ length: 200 }),
    id: varchar({ length: 200 }).primaryKey(),
    inventory_policy: varchar({ length: 20 }).notNull().default("external"),
    inventory_quantity: integer(),
    media: portableJsonb().$type<ProductMedia[]>().default([]),
    metadata: portableJsonb().$type<Record<string, unknown>>().default({}),
    last_seen_at: timestamp({ withTimezone: true }),
    options: portableJsonb().$type<Record<string, string>>().notNull(),
    price_cents: integer(),
    product_id: varchar({ length: 160 }).notNull(),
    sku: varchar({ length: 200 }).notNull(),
    source_id: varchar({ length: 120 }),
    supplier_sku: varchar({ length: 200 }),
    sync_generation: varchar({ length: 64 }),
    updated_at: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("commerce_variants_product_external_idx").on(
      table.product_id,
      table.external_id,
    ),
    uniqueIndex("commerce_variants_source_sku_idx").on(
      table.source_id,
      table.sku,
    ),
    index("commerce_variants_product_idx").on(table.product_id),
    index("commerce_variants_source_available_idx").on(
      table.source_id,
      table.available,
    ),
  ],
);

// Store-specific merchandising and customization rules for a product.
export const commerceCatalogListings = pgTable(
  "commerce_catalog_listings",
  {
    base_price_cents: integer(),
    catalog_id: uuid().notNull(),
    compare_at_cents: integer(),
    created_at: timestamp({ withTimezone: true }).notNull().defaultNow(),
    customization: portableJsonb()
      .$type<CatalogCustomizationPolicy>()
      .default({}),
    customization_mode: varchar({ length: 20 })
      .notNull()
      .default("customizable"),
    description: text(),
    id: uuid().defaultRandom().primaryKey(),
    metadata: portableJsonb().$type<Record<string, unknown>>().default({}),
    position: integer().notNull().default(0),
    product_id: varchar({ length: 160 }).notNull(),
    slug: varchar({ length: 180 }).notNull(),
    status: varchar({ length: 20 }).notNull().default("draft"),
    tags: portableJsonb().$type<string[]>().default([]),
    title: varchar({ length: 240 }),
    updated_at: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("commerce_listings_catalog_product_idx").on(
      table.catalog_id,
      table.product_id,
    ),
    uniqueIndex("commerce_listings_catalog_slug_idx").on(
      table.catalog_id,
      table.slug,
    ),
    index("commerce_listings_catalog_status_position_idx").on(
      table.catalog_id,
      table.status,
      table.position,
    ),
  ],
);

export const commerceCatalogCollections = pgTable(
  "commerce_catalog_collections",
  {
    catalog_id: uuid().notNull(),
    created_at: timestamp({ withTimezone: true }).notNull().defaultNow(),
    description: text(),
    id: uuid().defaultRandom().primaryKey(),
    image_url: varchar({ length: 600 }),
    position: integer().notNull().default(0),
    slug: varchar({ length: 180 }).notNull(),
    status: varchar({ length: 20 }).notNull().default("draft"),
    title: varchar({ length: 200 }).notNull(),
    updated_at: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("commerce_collections_catalog_slug_idx").on(
      table.catalog_id,
      table.slug,
    ),
    index("commerce_collections_catalog_status_position_idx").on(
      table.catalog_id,
      table.status,
      table.position,
    ),
  ],
);

export const commerceCatalogCollectionListings = pgTable(
  "commerce_catalog_collection_listings",
  {
    collection_id: uuid().notNull(),
    id: uuid().defaultRandom().primaryKey(),
    listing_id: uuid().notNull(),
    position: integer().notNull().default(0),
  },
  (table) => [
    uniqueIndex("commerce_collection_listing_idx").on(
      table.collection_id,
      table.listing_id,
    ),
    index("commerce_collection_listing_position_idx").on(
      table.collection_id,
      table.position,
    ),
  ],
);

export const commercePaymentInstallations = pgTable(
  "commerce_payment_installations",
  {
    config: portableJsonb()
      .$type<Record<string, unknown>>()
      .notNull()
      .default({}),
    created_at: timestamp({ withTimezone: true }).notNull().defaultNow(),
    id: uuid().defaultRandom().primaryKey(),
    label: varchar({ length: 160 }).notNull(),
    owner_key: varchar({ length: 160 }).notNull(),
    provider: varchar({ length: 120 }).notNull(),
    secret_alias: varchar({ length: 120 }).notNull(),
    status: varchar({ length: 20 }).notNull().default("disabled"),
    updated_at: timestamp({ withTimezone: true }).notNull().defaultNow(),
    webhook_secret_alias: varchar({ length: 120 }).notNull(),
  },
  (table) => [
    uniqueIndex("commerce_payment_installations_owner_provider_idx").on(
      table.owner_key,
      table.provider,
    ),
    index("commerce_payment_installations_owner_status_idx").on(
      table.owner_key,
      table.status,
    ),
  ],
);

export const commerceCheckoutIntents = pgTable(
  "commerce_checkout_intents",
  {
    access_token_hash: varchar({ length: 64 }),
    cart: portableJsonb().$type<StorefrontCartLineInput[]>().notNull(),
    catalog_id: uuid().notNull(),
    loyalty: portableJsonb().$type<{
      accountId: string;
      pointsPerUnit: number;
      unitCents: number;
      referralPoints: number;
    }>(),
    checkout_result: portableJsonb().$type<CheckoutResult>(),
    created_at: timestamp({ withTimezone: true }).notNull().defaultNow(),
    id: uuid().defaultRandom().primaryKey(),
    idempotency_key: varchar({ length: 200 }).notNull(),
    installation_id: uuid().notNull(),
    last_error: text(),
    owner_key: varchar({ length: 160 }).notNull(),
    provider_session_id: varchar({ length: 255 }),
    quote: portableJsonb().$type<StorefrontCartQuote>().notNull(),
    request_digest: varchar({ length: 64 }).notNull(),
    status: varchar({ length: 20 }).notNull().default("creating"),
    updated_at: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("commerce_checkout_intents_owner_idempotency_idx").on(
      table.owner_key,
      table.idempotency_key,
    ),
    uniqueIndex("commerce_checkout_intents_provider_session_idx").on(
      table.installation_id,
      table.provider_session_id,
    ),
    index("commerce_checkout_intents_owner_status_idx").on(
      table.owner_key,
      table.status,
    ),
  ],
);

// Holds reduce sellable units, never on-hand units. Expired rows are inert.
export const commerceInventoryReservations = pgTable(
  "commerce_inventory_reservations",
  {
    intent_id: uuid()
      .notNull()
      .references(() => commerceCheckoutIntents.id, { onDelete: "cascade" }),
    variant_id: varchar({ length: 200 }).notNull(),
    quantity: integer().notNull(),
    expires_at: timestamp({ withTimezone: true }).notNull(),
  },
  (table) => [
    uniqueIndex("commerce_inventory_reservations_intent_variant_idx").on(
      table.intent_id,
      table.variant_id,
    ),
    index("commerce_inventory_reservations_variant_expiry_idx").on(
      table.variant_id,
      table.expires_at,
    ),
  ],
);

export const commercePaymentEvents = pgTable(
  "commerce_payment_events",
  {
    created_at: timestamp({ withTimezone: true }).notNull().defaultNow(),
    event: portableJsonb()
      .$type<PaymentWebhookEvent | WebhookEvent>()
      .notNull(),
    event_type: varchar({ length: 120 }).notNull(),
    id: uuid().defaultRandom().primaryKey(),
    installation_id: uuid().notNull(),
    intent_id: uuid(),
    provider_event_id: varchar({ length: 255 }).notNull(),
  },
  (table) => [
    uniqueIndex("commerce_payment_events_installation_event_idx").on(
      table.installation_id,
      table.provider_event_id,
    ),
    index("commerce_payment_events_intent_idx").on(table.intent_id),
  ],
);

export const commercePaymentWebhookReceipts = pgTable(
  "commerce_payment_webhook_receipts",
  {
    applied_at: timestamp({ withTimezone: true }),
    attempt_count: integer().notNull().default(0),
    event: portableJsonb().$type<PaymentWebhookEvent>().notNull(),
    event_type: varchar({ length: 120 }).notNull(),
    id: uuid().defaultRandom().primaryKey(),
    installation_id: uuid().notNull(),
    last_error: text(),
    owner_key: varchar({ length: 160 }).notNull(),
    provider_event_id: varchar({ length: 255 }).notNull(),
    received_at: timestamp({ withTimezone: true }).notNull().defaultNow(),
    result_status: varchar({ length: 40 }),
    status: varchar({ length: 20 }).notNull().default("received"),
    updated_at: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("commerce_payment_webhook_receipts_installation_event_idx").on(
      table.installation_id,
      table.provider_event_id,
    ),
    index("commerce_payment_webhook_receipts_owner_status_idx").on(
      table.owner_key,
      table.status,
      table.updated_at,
    ),
  ],
);

export const commercePaymentWebhookConnections = pgTable(
  "commerce_payment_webhook_connections",
  {
    canary_status: varchar({ length: 20 }).notNull().default("unverified"),
    created_at: timestamp({ withTimezone: true }).notNull().defaultNow(),
    desired_events: portableJsonb().$type<string[]>().notNull(),
    desired_url: varchar({ length: 2048 }).notNull(),
    installation_id: uuid().primaryKey(),
    incident_acknowledged_at: timestamp({ withTimezone: true }),
    incident_kind: varchar({ length: 40 }),
    incident_opened_at: timestamp({ withTimezone: true }),
    incident_resolved_at: timestamp({ withTimezone: true }),
    incident_status: varchar({ length: 20 }).notNull().default("none"),
    last_canary_at: timestamp({ withTimezone: true }),
    last_delivery_at: timestamp({ withTimezone: true }),
    last_error: text(),
    last_inspected_at: timestamp({ withTimezone: true }),
    last_reconciled_at: timestamp({ withTimezone: true }),
    last_repair_at: timestamp({ withTimezone: true }),
    last_repair_status: varchar({ length: 20 }),
    livemode: boolean(),
    max_apply_latency_ms: integer().notNull().default(5_000),
    max_failure_rate_bps: integer().notNull().default(100),
    observed_events: portableJsonb().$type<string[]>(),
    observed_url: varchar({ length: 2048 }),
    owner_key: varchar({ length: 160 }).notNull(),
    reconciliation_attempt_count: integer().notNull().default(0),
    reconciliation_healthy_count: integer().notNull().default(0),
    reconciliation_lease_expires_at: timestamp({ withTimezone: true }),
    reconciliation_worker_id: varchar({ length: 160 }),
    next_reconciliation_at: timestamp({ withTimezone: true })
      .notNull()
      .defaultNow(),
    provider_endpoint_id: varchar({ length: 255 }),
    provider_status: varchar({ length: 20 }),
    status: varchar({ length: 20 }).notNull().default("draft"),
    updated_at: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("commerce_payment_webhook_connections_owner_status_idx").on(
      table.owner_key,
      table.status,
    ),
    index("commerce_payment_webhook_connections_reconcile_idx").on(
      table.next_reconciliation_at,
      table.reconciliation_lease_expires_at,
    ),
    uniqueIndex("commerce_payment_webhook_connections_provider_idx").on(
      table.provider_endpoint_id,
    ),
  ],
);

export const commercePaymentWebhookConnectionEvents = pgTable(
  "commerce_payment_webhook_connection_events",
  {
    created_at: timestamp({ withTimezone: true }).notNull().defaultNow(),
    id: uuid().defaultRandom().primaryKey(),
    installation_id: uuid().notNull(),
    kind: varchar({ length: 40 }).notNull(),
    metadata: portableJsonb().$type<Record<string, unknown>>().notNull(),
    owner_key: varchar({ length: 160 }).notNull(),
  },
  (table) => [
    index("commerce_payment_webhook_connection_events_owner_idx").on(
      table.owner_key,
      table.created_at,
    ),
    index("commerce_payment_webhook_connection_events_installation_idx").on(
      table.installation_id,
      table.created_at,
    ),
  ],
);

export const commerceStorefrontOrders = pgTable(
  "commerce_storefront_orders",
  {
    gift_card_cents: integer().notNull().default(0),
    access_token_hash: varchar({ length: 64 }),
    amount_cents: integer().notNull(),
    catalog_id: uuid().notNull(),
    created_at: timestamp({ withTimezone: true }).notNull().defaultNow(),
    currency: varchar({ length: 10 }).notNull(),
    customer_email: varchar({ length: 320 }),
    customer_name: varchar({ length: 320 }),
    id: uuid().defaultRandom().primaryKey(),
    installation_id: uuid().notNull(),
    intent_id: uuid().notNull(),
    lines: portableJsonb().$type<StorefrontCartQuote["lines"]>().notNull(),
    owner_key: varchar({ length: 160 }).notNull(),
    provider_session_id: varchar({ length: 255 }).notNull(),
    provider_payment_id: varchar({ length: 255 }),
    shipping: portableJsonb().$type<CheckoutSession["shippingAddress"]>(),
    status: varchar({ length: 40 }).notNull().default("paid"),
    updated_at: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("commerce_storefront_orders_intent_idx").on(table.intent_id),
    uniqueIndex("commerce_storefront_orders_session_idx").on(
      table.installation_id,
      table.provider_session_id,
    ),
    index("commerce_storefront_orders_owner_created_idx").on(
      table.owner_key,
      table.created_at,
    ),
  ],
);

export const commerceStorefrontFulfillmentJobs = pgTable(
  "commerce_storefront_fulfillment_jobs",
  {
    attempts: integer().notNull().default(0),
    completed_at: timestamp({ withTimezone: true }),
    created_at: timestamp({ withTimezone: true }).notNull().defaultNow(),
    id: uuid().defaultRandom().primaryKey(),
    installation_id: uuid(),
    last_attempt_at: timestamp({ withTimezone: true }),
    last_error: text(),
    lease_expires_at: timestamp({ withTimezone: true }),
    next_attempt_at: timestamp({ withTimezone: true }),
    order_id: uuid().notNull(),
    payload: portableJsonb().$type<Record<string, unknown>>().notNull(),
    provider_order_id: varchar({ length: 255 }),
    request: portableJsonb().$type<FulfillmentOrderRequest>(),
    result: portableJsonb().$type<FulfillmentOrder>(),
    status: varchar({ length: 20 }).notNull().default("pending"),
    updated_at: timestamp({ withTimezone: true }).notNull().defaultNow(),
    worker_id: varchar({ length: 160 }),
  },
  (table) => [
    uniqueIndex("commerce_storefront_fulfillment_jobs_order_idx").on(
      table.order_id,
    ),
    index("commerce_storefront_fulfillment_jobs_status_lease_idx").on(
      table.status,
      table.lease_expires_at,
    ),
    index("commerce_storefront_fulfillment_jobs_status_next_idx").on(
      table.status,
      table.next_attempt_at,
    ),
  ],
);

export const commerceStorefrontOrderActions = pgTable(
  "commerce_storefront_order_actions",
  {
    provider_cents: integer(),
    credit_cents: integer(),
    requested_cents: integer(),
    attempts: integer().notNull().default(0),
    case_id: uuid(),
    completed_at: timestamp({ withTimezone: true }),
    created_at: timestamp({ withTimezone: true }).notNull().defaultNow(),
    fulfillment_result: portableJsonb().$type<FulfillmentOrder>(),
    id: uuid().defaultRandom().primaryKey(),
    idempotency_key: varchar({ length: 200 }).notNull(),
    last_error: text(),
    lease_expires_at: timestamp({ withTimezone: true }),
    next_attempt_at: timestamp({ withTimezone: true }),
    order_id: uuid().notNull(),
    owner_key: varchar({ length: 160 }).notNull(),
    payment_refund: portableJsonb().$type<Record<string, unknown>>(),
    phase: varchar({ length: 40 }).notNull().default("requested"),
    reason: text().notNull(),
    requested_by: varchar({ length: 200 }).notNull(),
    status: varchar({ length: 30 }).notNull().default("pending"),
    type: varchar({ length: 40 }).notNull().default("cancel_refund"),
    updated_at: timestamp({ withTimezone: true }).notNull().defaultNow(),
    worker_id: varchar({ length: 160 }),
  },
  (table) => [
    uniqueIndex("commerce_storefront_order_actions_idempotency_idx").on(
      table.owner_key,
      table.idempotency_key,
    ),
    uniqueIndex("commerce_storefront_order_actions_cancel_idx")
      .on(table.order_id)
      .where(sql`${table.type} = 'cancel_refund'`),
    uniqueIndex("commerce_storefront_order_actions_return_idx").on(
      table.case_id,
    ),
    index("commerce_storefront_order_actions_status_next_idx").on(
      table.status,
      table.next_attempt_at,
    ),
    index("commerce_storefront_order_actions_order_idx").on(table.order_id),
  ],
);

export const commerceStorefrontOrderEvents = pgTable(
  "commerce_storefront_order_events",
  {
    attempts: integer().notNull().default(0),
    created_at: timestamp({ withTimezone: true }).notNull().defaultNow(),
    id: uuid().defaultRandom().primaryKey(),
    kind: varchar({ length: 50 }).notNull(),
    last_error: text(),
    lease_expires_at: timestamp({ withTimezone: true }),
    next_attempt_at: timestamp({ withTimezone: true }),
    notified_at: timestamp({ withTimezone: true }),
    order_id: uuid().notNull(),
    owner_key: varchar({ length: 160 }).notNull(),
    payload: portableJsonb()
      .$type<Record<string, unknown>>()
      .notNull()
      .default({}),
    status: varchar({ length: 30 }).notNull().default("pending"),
    updated_at: timestamp({ withTimezone: true }).notNull().defaultNow(),
    worker_id: varchar({ length: 160 }),
  },
  (table) => [
    uniqueIndex("commerce_storefront_order_events_order_kind_idx").on(
      table.order_id,
      table.kind,
    ),
    index("commerce_storefront_order_events_status_next_idx").on(
      table.status,
      table.next_attempt_at,
    ),
    index("commerce_storefront_order_events_owner_created_idx").on(
      table.owner_key,
      table.created_at,
    ),
  ],
);

export const commerceStorefrontCases = pgTable(
  "commerce_storefront_cases",
  {
    dispute:
      portableJsonb().$type<import("./storefrontDisputes").DisputeAccounting>(),
    claim: portableJsonb().$type<ReturnClaim>(),
    exchange_card_id: uuid(),
    exchange_reference: varchar({ length: 160 }),
    exchange_payment_id: varchar({ length: 160 }),
    assigned_to: varchar({ length: 200 }),
    closed_at: timestamp({ precision: 3, withTimezone: true }),
    created_at: timestamp({ precision: 3, withTimezone: true })
      .notNull()
      .defaultNow(),
    due_at: timestamp({ precision: 3, withTimezone: true }),
    id: uuid().defaultRandom().primaryKey(),
    idempotency_key: varchar({ length: 200 }).notNull(),
    kind: varchar({ length: 30 }).notNull(),
    order_id: uuid().notNull(),
    owner_key: varchar({ length: 160 }).notNull(),
    priority: varchar({ length: 20 }).notNull().default("normal"),
    provider_case_id: varchar({ length: 255 }),
    provider_status: varchar({ length: 80 }),
    reason: text().notNull(),
    requested_by: varchar({ length: 200 }).notNull(),
    resolution: portableJsonb().$type<StorefrontCaseResolution>(),
    status: varchar({ length: 30 }).notNull().default("open"),
    subject: varchar({ length: 240 }).notNull(),
    updated_at: timestamp({ precision: 3, withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    uniqueIndex("commerce_exchange_payment_idx").on(
      table.owner_key,
      table.exchange_payment_id,
    ),
    uniqueIndex("commerce_exchange_reference_idx").on(
      table.owner_key,
      table.exchange_reference,
    ),
    uniqueIndex("commerce_storefront_cases_owner_idempotency_idx").on(
      table.owner_key,
      table.idempotency_key,
    ),
    uniqueIndex("commerce_storefront_cases_provider_idx").on(
      table.owner_key,
      table.kind,
      table.provider_case_id,
    ),
    index("commerce_storefront_cases_owner_status_idx").on(
      table.owner_key,
      table.status,
    ),
    index("commerce_storefront_cases_order_created_idx").on(
      table.order_id,
      table.created_at,
    ),
  ],
);

export const commerceStorefrontCaseMessages = pgTable(
  "commerce_storefront_case_messages",
  {
    attachments: portableJsonb()
      .$type<StorefrontCaseAttachment[]>()
      .notNull()
      .default([]),
    author_kind: varchar({ length: 30 }).notNull(),
    author_ref: varchar({ length: 200 }).notNull(),
    body: text().notNull(),
    case_id: uuid().notNull(),
    created_at: timestamp({ precision: 3, withTimezone: true })
      .notNull()
      .defaultNow(),
    id: uuid().defaultRandom().primaryKey(),
    idempotency_key: varchar({ length: 200 }).notNull(),
    internal: boolean().notNull().default(false),
    owner_key: varchar({ length: 160 }).notNull(),
  },
  (table) => [
    uniqueIndex("commerce_storefront_case_messages_idempotency_idx").on(
      table.case_id,
      table.idempotency_key,
    ),
    index("commerce_storefront_case_messages_case_created_idx").on(
      table.case_id,
      table.created_at,
    ),
  ],
);

export const commerceStorefrontCaseAttachments = pgTable(
  "commerce_storefront_case_attachments",
  {
    blob_key: varchar({ length: 700 }).notNull(),
    byte_count: integer().notNull(),
    case_id: uuid().notNull(),
    content_type: varchar({ length: 160 }).notNull(),
    created_at: timestamp({ precision: 3, withTimezone: true })
      .notNull()
      .defaultNow(),
    id: uuid().defaultRandom().primaryKey(),
    internal: boolean().notNull().default(false),
    label: varchar({ length: 240 }).notNull(),
    last_error: text(),
    lease_expires_at: timestamp({ precision: 3, withTimezone: true }),
    owner_key: varchar({ length: 160 }).notNull(),
    purpose: varchar({ length: 60 })
      .$type<StorefrontCaseAttachmentPurpose>()
      .notNull()
      .default("uncategorized_file"),
    retention_expires_at: timestamp({ precision: 3, withTimezone: true }),
    scan_details: text(),
    scan_provider: varchar({ length: 160 }),
    scanned_at: timestamp({ precision: 3, withTimezone: true }),
    sha256: varchar({ length: 64 }).notNull(),
    status: varchar({ length: 30 })
      .$type<StorefrontCaseAttachmentStatus>()
      .notNull()
      .default("pending_scan"),
    updated_at: timestamp({ precision: 3, withTimezone: true })
      .notNull()
      .defaultNow(),
    worker_id: varchar({ length: 160 }),
  },
  (table) => [
    uniqueIndex("commerce_storefront_case_attachments_blob_idx").on(
      table.owner_key,
      table.blob_key,
    ),
    index("commerce_storefront_case_attachments_case_created_idx").on(
      table.case_id,
      table.created_at,
    ),
    index("commerce_storefront_case_attachments_status_idx").on(
      table.status,
      table.created_at,
    ),
    index("commerce_storefront_case_attachments_retention_idx").on(
      table.retention_expires_at,
    ),
  ],
);

export const commerceStorefrontCaseEvidenceSubmissions = pgTable(
  "commerce_storefront_case_evidence_submissions",
  {
    attachment_ids: portableJsonb().$type<string[]>().notNull().default([]),
    attempts: integer().notNull().default(0),
    case_id: uuid().notNull(),
    created_at: timestamp({ precision: 3, withTimezone: true })
      .notNull()
      .defaultNow(),
    evidence: portableJsonb()
      .$type<StorefrontCaseEvidenceText>()
      .notNull()
      .default({}),
    id: uuid().defaultRandom().primaryKey(),
    idempotency_key: varchar({ length: 200 }).notNull(),
    last_error: text(),
    lease_expires_at: timestamp({ precision: 3, withTimezone: true }),
    next_attempt_at: timestamp({ precision: 3, withTimezone: true }),
    owner_key: varchar({ length: 160 }).notNull(),
    provider_file_ids: portableJsonb()
      .$type<Record<string, string>>()
      .notNull()
      .default({}),
    provider_status: varchar({ length: 80 }),
    reconciliation_diagnostics:
      portableJsonb().$type<PaymentDisputeEvidenceReconciliationDiagnostics>(),
    reconciled_at: timestamp({ precision: 3, withTimezone: true }),
    submission_count: integer(),
    submit: boolean().notNull().default(false),
    status: varchar({ length: 30 })
      .$type<StorefrontCaseEvidenceStatus>()
      .notNull()
      .default("pending"),
    submitted_at: timestamp({ precision: 3, withTimezone: true }),
    updated_at: timestamp({ precision: 3, withTimezone: true })
      .notNull()
      .defaultNow(),
    worker_id: varchar({ length: 160 }),
  },
  (table) => [
    uniqueIndex("commerce_storefront_case_evidence_idempotency_idx").on(
      table.owner_key,
      table.case_id,
      table.idempotency_key,
    ),
    index("commerce_storefront_case_evidence_status_next_idx").on(
      table.status,
      table.next_attempt_at,
    ),
    index("commerce_storefront_case_evidence_case_created_idx").on(
      table.case_id,
      table.created_at,
    ),
  ],
);

export const commerceStorefrontAftercarePolicies = pgTable(
  "commerce_storefront_aftercare_policies",
  {
    created_at: timestamp({ precision: 3, withTimezone: true })
      .notNull()
      .defaultNow(),
    deadline_policy: portableJsonb()
      .$type<StorefrontDisputeDeadlinePolicy>()
      .notNull()
      .default({
        alertsEnabled: true,
        escalationAfterMinutes: 60,
        escalationEnabled: true,
        notificationAudiences: ["owner", "admin"],
        overdueEnabled: true,
        warningHours: [72, 24],
      }),
    owner_key: varchar({ length: 160 }).primaryKey(),
    updated_at: timestamp({ precision: 3, withTimezone: true })
      .notNull()
      .defaultNow(),
  },
);

export const commerceStorefrontCaseEscalations = pgTable(
  "commerce_storefront_case_escalations",
  {
    acknowledged_at: timestamp({ precision: 3, withTimezone: true }),
    acknowledged_by: varchar({ length: 200 }),
    assigned_to: varchar({ length: 200 }),
    bucket: varchar({ length: 40 }).notNull(),
    case_id: uuid().notNull(),
    created_at: timestamp({ precision: 3, withTimezone: true })
      .notNull()
      .defaultNow(),
    due_at: timestamp({ precision: 3, withTimezone: true }).notNull(),
    event_key: varchar({ length: 220 }).notNull(),
    id: uuid().defaultRandom().primaryKey(),
    incident_reference: varchar({ length: 255 }),
    last_error: text(),
    lease_expires_at: timestamp({ precision: 3, withTimezone: true }),
    next_promotion_at: timestamp({ precision: 3, withTimezone: true }),
    notification_audiences: portableJsonb()
      .$type<Array<"admin" | "owner">>()
      .notNull()
      .default(["owner", "admin"]),
    owner_key: varchar({ length: 160 }).notNull(),
    promotion_attempts: integer().notNull().default(0),
    promoted_at: timestamp({ precision: 3, withTimezone: true }),
    resolved_at: timestamp({ precision: 3, withTimezone: true }),
    status: varchar({ length: 30 })
      .$type<StorefrontDisputeEscalationStatus>()
      .notNull()
      .default("open"),
    updated_at: timestamp({ precision: 3, withTimezone: true })
      .notNull()
      .defaultNow(),
    worker_id: varchar({ length: 160 }),
  },
  (table) => [
    uniqueIndex("commerce_storefront_case_escalations_event_idx").on(
      table.case_id,
      table.event_key,
    ),
    index("commerce_storefront_case_escalations_owner_status_idx").on(
      table.owner_key,
      table.status,
    ),
    index("commerce_storefront_case_escalations_promotion_idx").on(
      table.status,
      table.next_promotion_at,
    ),
  ],
);

export const commerceStorefrontCaseEvents = pgTable(
  "commerce_storefront_case_events",
  {
    attempts: integer().notNull().default(0),
    case_id: uuid().notNull(),
    created_at: timestamp({ precision: 3, withTimezone: true })
      .notNull()
      .defaultNow(),
    event_key: varchar({ length: 220 }).notNull(),
    id: uuid().defaultRandom().primaryKey(),
    kind: varchar({ length: 50 }).notNull(),
    last_error: text(),
    lease_expires_at: timestamp({ precision: 3, withTimezone: true }),
    next_attempt_at: timestamp({ precision: 3, withTimezone: true }),
    notified_at: timestamp({ precision: 3, withTimezone: true }),
    order_id: uuid().notNull(),
    owner_key: varchar({ length: 160 }).notNull(),
    payload: portableJsonb()
      .$type<Record<string, unknown>>()
      .notNull()
      .default({}),
    status: varchar({ length: 30 }).notNull().default("pending"),
    updated_at: timestamp({ precision: 3, withTimezone: true })
      .notNull()
      .defaultNow(),
    worker_id: varchar({ length: 160 }),
  },
  (table) => [
    uniqueIndex("commerce_storefront_case_events_key_idx").on(
      table.case_id,
      table.event_key,
    ),
    index("commerce_storefront_case_events_status_next_idx").on(
      table.status,
      table.next_attempt_at,
    ),
    index("commerce_storefront_case_events_owner_created_idx").on(
      table.owner_key,
      table.created_at,
    ),
  ],
);

// Merchant-scoped fulfillment connection. Secrets stay in the host secret
// store; config only contains non-secret routing/default settings.
export const commerceFulfillmentAccounts = pgTable(
  "fulfillment_accounts",
  {
    config: portableJsonb()
      .$type<Record<string, unknown>>()
      .notNull()
      .default({}),
    created_at: timestamp({ withTimezone: true }).notNull().defaultNow(),
    id: uuid().defaultRandom().primaryKey(),
    label: varchar({ length: 160 }).notNull(),
    owner_key: varchar({ length: 160 }),
    provider: varchar({ length: 120 }).notNull(),
    secret_alias: varchar({ length: 120 }),
    status: varchar({ length: 20 }).notNull().default("disabled"),
    updated_at: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("fulfillment_accounts_owner_provider_idx").on(
      table.owner_key,
      table.provider,
    ),
    index("fulfillment_accounts_owner_status_idx").on(
      table.owner_key,
      table.status,
    ),
  ],
);

// Maps a canonical commerce variant to an exact provider-side SKU.
export const commerceFulfillmentVariantMappings = pgTable(
  "fulfillment_variant_mappings",
  {
    account_id: uuid().notNull(),
    id: uuid().defaultRandom().primaryKey(),
    metadata: portableJsonb().$type<Record<string, unknown>>().default({}),
    provider_sku: varchar({ length: 200 }).notNull(),
    variant_id: varchar({ length: 200 }).notNull(),
  },
  (table) => [
    uniqueIndex("fulfillment_mapping_account_variant_idx").on(
      table.account_id,
      table.variant_id,
    ),
  ],
);

// One idempotent provider submission. Mixed-provider checkouts create one job
// per provider account through core routeFulfillmentOrder.
export const commerceFulfillmentJobs = pgTable("fulfillment_jobs", {
  account_id: uuid().notNull(),
  cost_cents: integer(),
  created_at: timestamp({ withTimezone: true }).notNull().defaultNow(),
  currency: varchar({ length: 10 }),
  error: text(),
  id: uuid().defaultRandom().primaryKey(),
  idempotency_key: varchar({ length: 255 }).notNull().unique(),
  order_session_id: varchar({ length: 255 }).notNull(),
  provider: varchar({ length: 120 }).notNull(),
  provider_order_id: varchar({ length: 255 }),
  request: portableJsonb().$type<Record<string, unknown>>().notNull(),
  response: portableJsonb().$type<Record<string, unknown>>(),
  status: varchar({ length: 30 }).notNull().default("pending"),
  updated_at: timestamp({ withTimezone: true }).notNull().defaultNow(),
});

export const commerceFulfillmentEvents = pgTable(
  "fulfillment_events",
  {
    created_at: timestamp({ withTimezone: true }).notNull().defaultNow(),
    id: uuid().defaultRandom().primaryKey(),
    job_id: uuid().notNull(),
    occurred_at: timestamp({ withTimezone: true }),
    payload: portableJsonb().$type<Record<string, unknown>>().notNull(),
    provider_event_id: varchar({ length: 255 }),
    type: varchar({ length: 60 }).notNull(),
  },
  (table) => [
    uniqueIndex("fulfillment_events_job_provider_event_idx").on(
      table.job_id,
      table.provider_event_id,
    ),
  ],
);

export type CommerceInvoiceLine = {
  description: string;
  quantity: number;
  amountCents: number;
};

// A B2B invoice (net terms / PO / tax-exempt). `status` is draft | sent | paid.
export const commerceInvoices = pgTable("invoices", {
  amount_cents: integer().notNull().default(0),
  company_id: uuid(),
  created_at: timestamp({ withTimezone: true }).notNull().defaultNow(),
  customer_email: varchar({ length: 320 }),
  due_date: timestamp({ withTimezone: true }),
  id: uuid().defaultRandom().primaryKey(),
  line_items: portableJsonb().$type<CommerceInvoiceLine[]>().default([]),
  notes: text(),
  number: varchar({ length: 40 }).notNull(),
  order_session: varchar({ length: 255 }),
  po_number: varchar({ length: 80 }),
  status: varchar({ length: 20 }).notNull().default("draft"),
  tax_exempt: boolean().notNull().default(false),
});

// Discount codes. Exactly one of percent_off / amount_off (cents) is set.
export const commerceDiscounts = pgTable("discounts", {
  // Existing codes are ineligible until explicitly assigned.
  owner_key: varchar({ length: 160 }),
  currency: varchar({ length: 3 }),
  campaign_id: uuid().defaultRandom().notNull(),
  active: boolean().notNull().default(true),
  amount_off: integer(),
  code: varchar({ length: 60 }).primaryKey(),
  created_at: timestamp({ withTimezone: true }).notNull().defaultNow(),
  expires_at: timestamp({ withTimezone: true }),
  max_uses: integer(),
  percent_off: integer(),
  used_count: integer().notNull().default(0),
});

// One redemption per intent. A consumed row survives refunds.
export const commerceDiscountRedemptions = pgTable(
  "commerce_discount_redemptions",
  {
    intent_id: uuid()
      .primaryKey()
      .references(() => commerceCheckoutIntents.id),
    campaign_id: uuid().notNull(),
    code: varchar({ length: 60 }).notNull(),
    owner_key: varchar({ length: 160 }).notNull(),
    discount_cents: integer().notNull(),
    currency: varchar({ length: 3 }).notNull(),
    expires_at: timestamp({ withTimezone: true }).notNull(),
    redeemed_at: timestamp({ withTimezone: true }),
  },
  (table) => [
    index("commerce_discount_redemptions_capacity_idx")
      .on(table.campaign_id, table.expires_at)
      .where(sql`${table.redeemed_at} is null`),
  ],
);

// One checkout, keyed by the payment session id so the webhook can upsert
// idempotently. `status` is paid | failed | shipped | rejected | refunded.
export const commerceOrders = pgTable("orders", {
  amount_total: integer(),
  /** What `amount_total` is made of, as charged: goods, minus discount, plus
   *  shipping and tax. Written from the payment session so a receipt never
   *  has to be re-derived from a rate card that has since moved. */
  subtotal_cents: integer(),
  discount_cents: integer(),
  shipping_cents: integer(),
  tax_cents: integer(),
  artwork_urls: portableJsonb().$type<string[]>().default([]),
  assignee: varchar({ length: 120 }),
  carrier: varchar({ length: 80 }),
  cart_snapshot: portableJsonb().$type<unknown[]>().default([]),
  created_at: timestamp({ withTimezone: true }).notNull().defaultNow(),
  currency: varchar({ length: 10 }),
  customer_email: varchar({ length: 320 }),
  digitized_at: timestamp({ withTimezone: true }),
  digitized_url: varchar({ length: 600 }),
  due_date: timestamp({ withTimezone: true }),
  fulfillment: varchar({ length: 20 }),
  label_url: varchar({ length: 600 }),
  pickup_at: timestamp({ withTimezone: true }),
  line_items: portableJsonb().$type<CommerceOrderLine[]>().default([]),
  payment_status: varchar({ length: 50 }),
  /** Digitized stitch files + cut files, one per design (digitized_url is the legacy single slot). */
  production_files:
    portableJsonb().$type<
      { url: string; filename?: string | null; artworkUrl?: string | null }[]
    >(),
  production_stage: varchar({ length: 20 }),
  proof_note: text(),
  proof_status: varchar({ length: 20 }),
  proof_token: varchar({ length: 64 }),
  proof_url: varchar({ length: 600 }),
  rejection_reason: text(),
  rush: boolean().notNull().default(false),
  /** Stitched-sample sign-off for first-run designs: none|sent|approved|changes. */
  sewout_status: varchar({ length: 20 }),
  sewout_url: varchar({ length: 600 }),
  session_id: varchar({ length: 255 }).primaryKey(),
  shipped_at: timestamp({ withTimezone: true }),
  shipping: portableJsonb().$type<CommerceShippingAddress>(),
  spoilage: integer().notNull().default(0),
  status: varchar({ length: 50 }).notNull(),
  tracking_number: varchar({ length: 160 }),
});

// On-hand blank-garment stock, keyed by product + size + color.
export const commerceInventory = pgTable("inventory", {
  color: varchar({ length: 60 }).notNull(),
  created_at: timestamp({ withTimezone: true }).notNull().defaultNow(),
  id: uuid().defaultRandom().primaryKey(),
  low_threshold: integer().notNull().default(0),
  product_id: varchar({ length: 40 }).notNull(),
  quantity: integer().notNull().default(0),
  size: varchar({ length: 20 }).notNull(),
});

// A bulk / B2B quote request. Not a paid order; the shop replies with a price.
// `status` is new | priced | won | lost.
export const commerceQuotes = pgTable("quotes", {
  artwork_urls: portableJsonb().$type<string[]>().default([]),
  company: varchar({ length: 200 }),
  created_at: timestamp({ withTimezone: true }).notNull().defaultNow(),
  customer_email: varchar({ length: 320 }).notNull(),
  deadline: varchar({ length: 120 }),
  deposit_amount: integer(),
  deposit_status: varchar({ length: 20 }),
  id: uuid().defaultRandom().primaryKey(),
  locations: text(),
  name: varchar({ length: 200 }).notNull(),
  notes: text(),
  phone: varchar({ length: 60 }),
  product: varchar({ length: 120 }),
  quantity: integer(),
  quote_message: text(),
  quoted_amount: integer(),
  quoted_at: timestamp({ withTimezone: true }),
  status: varchar({ length: 20 }).notNull().default("new"),
});

// A started-but-unpaid checkout, for abandoned-cart recovery reminders.
export const commerceAbandonedCarts = pgTable("abandoned_carts", {
  cart: portableJsonb().$type<unknown[]>().notNull(),
  created_at: timestamp({ withTimezone: true }).notNull().defaultNow(),
  customer_email: varchar({ length: 320 }).notNull(),
  id: uuid().defaultRandom().primaryKey(),
  recovered: boolean().notNull().default(false),
  reminded: boolean().notNull().default(false),
});

// Store gift cards. `code` is the redeemable handle; balance decrements as it's
// applied to orders.
export const commerceGiftCards = pgTable("gift_cards", {
  id: uuid().notNull().defaultRandom().unique(),
  owner_key: varchar({ length: 160 }),
  currency: varchar({ length: 3 }),
  balance_cents: integer().notNull(),
  code: varchar({ length: 40 }).primaryKey(),
  created_at: timestamp({ withTimezone: true }).notNull().defaultNow(),
  initial_cents: integer().notNull(),
  recipient_email: varchar({ length: 320 }),
});

// Codes are bearer credentials. Only reference the opaque ID outside gift_cards.
export const commerceGiftCardLedger = pgTable(
  "commerce_gift_card_ledger",
  {
    id: uuid().primaryKey().defaultRandom(),
    card_id: uuid()
      .notNull()
      .references(() => commerceGiftCards.id),
    owner_key: varchar({ length: 160 }).notNull(),
    currency: varchar({ length: 3 }).notNull(),
    operation: varchar({ length: 230 }).notNull(),
    requested_cents: integer().notNull(),
    delta_cents: integer().notNull(),
    balance_cents: integer().notNull(),
    created_at: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("commerce_gift_card_operation_idx").on(t.card_id, t.operation),
  ],
);
export const commerceGiftCardHolds = pgTable(
  "commerce_gift_card_holds",
  {
    intent_id: uuid()
      .primaryKey()
      .references(() => commerceCheckoutIntents.id),
    card_id: uuid()
      .notNull()
      .references(() => commerceGiftCards.id),
    amount_cents: integer().notNull(),
    expires_at: timestamp({ withTimezone: true }).notNull(),
  },
  (t) => [index("commerce_gift_card_hold_idx").on(t.card_id, t.expires_at)],
);

// A shared team/group store: members order their own size + name under one
// store with a deadline, and the shop batches them. `slug` is the public handle.
// `cause` + `fundraise_cents` turn it into a fundraiser (a per-item markup that
// goes to the named cause).
export const commerceGroupStores = pgTable("group_stores", {
  active: boolean().notNull().default(true),
  cause: varchar({ length: 160 }),
  created_at: timestamp({ withTimezone: true }).notNull().defaultNow(),
  deadline: varchar({ length: 60 }),
  fundraise_cents: integer().notNull().default(0),
  id: uuid().defaultRandom().primaryKey(),
  message: text(),
  name: varchar({ length: 160 }).notNull(),
  organizer_email: varchar({ length: 320 }),
  product_id: varchar({ length: 40 }).notNull(),
  slug: varchar({ length: 80 }).notNull().unique(),
});

// A group-gift "chip-in" pool: many contributors fund one custom order. `slug`
// is the public handle; `raised_cents` accrues as contributions clear.
export const commerceGiftPools = pgTable("gift_pools", {
  created_at: timestamp({ withTimezone: true }).notNull().defaultNow(),
  deadline: varchar({ length: 60 }),
  id: uuid().defaultRandom().primaryKey(),
  message: text(),
  organizer_email: varchar({ length: 320 }),
  product_id: varchar({ length: 40 }),
  raised_cents: integer().notNull().default(0),
  slug: varchar({ length: 80 }).notNull().unique(),
  status: varchar({ length: 20 }).notNull().default("open"),
  target_cents: integer().notNull().default(0),
  title: varchar({ length: 160 }).notNull(),
});

// One contribution toward a gift pool.
export const commerceGiftContributions = pgTable("gift_contributions", {
  amount_cents: integer().notNull().default(0),
  contributor_email: varchar({ length: 320 }),
  contributor_name: varchar({ length: 160 }),
  created_at: timestamp({ withTimezone: true }).notNull().defaultNow(),
  id: uuid().defaultRandom().primaryKey(),
  message: text(),
  pool_id: uuid().notNull(),
});

// A recurring membership (e.g. "Stitch Club"), keyed by email. `subscription_id`
// is the provider's subscription handle; `status` is active | canceled.
export const commerceMemberships = pgTable("memberships", {
  created_at: timestamp({ withTimezone: true }).notNull().defaultNow(),
  email: varchar({ length: 320 }).primaryKey(),
  started_at: timestamp({ withTimezone: true }),
  status: varchar({ length: 20 }).notNull().default("active"),
  subscription_id: varchar({ length: 255 }),
});

export const commerceMembershipActions = pgTable(
  "commerce_membership_actions",
  {
    id: uuid().primaryKey(),
    account_id: uuid().notNull(),
    plan_id: text().notNull(),
    version: text().notNull(),
    created_at: timestamp({ withTimezone: true }).notNull().defaultNow(),
    action: portableJsonb()
      .$type<import("./membership").MembershipAction>()
      .notNull(),
    status: text().notNull(),
  },
  (t) => [index("membership_action_account").on(t.account_id, t.created_at)],
);

export const commerceRenewalWorkers = pgTable("commerce_renewal_workers", {
  owner_key: varchar({ length: 160 }).primaryKey(),
  token: uuid(),
  lease_until: timestamp({ withTimezone: true }),
  after_account_id: uuid(),
  last_progress: timestamp({ withTimezone: true }),
  last_complete: timestamp({ withTimezone: true }),
  pending_reviews: integer().notNull().default(0),
  last_reviews: integer().notNull().default(0),
});

export const commerceMembershipAccounts = pgTable(
  "commerce_membership_accounts",
  {
    id: uuid().defaultRandom().primaryKey(),
    owner_key: varchar({ length: 160 }).notNull(),
    installation_id: uuid().notNull(),
    customer_id: text().notNull(),
    plan_id: text().notNull(),
    provider: text().notNull(),
    subscription_id: text().notNull(),
    provider_customer_id: text().notNull(),
    price_id: text().notNull(),
    legacy_email: text(),
    allowance: integer().notNull(),
    grace_ms: bigint({ mode: "number" }).notNull(),
    revision: integer().notNull().default(0),
    synced_revision: integer().notNull().default(0),
    renewal_guard: portableJsonb().$type<import("./membership").RenewalGuard>(),
    state: portableJsonb().$type<import("./membership").MembershipState>(),
  },
  (t) => [
    uniqueIndex("membership_scope").on(
      t.owner_key,
      t.installation_id,
      t.customer_id,
      t.plan_id,
    ),
    uniqueIndex("membership_subscription").on(
      t.installation_id,
      t.subscription_id,
    ),
    uniqueIndex("membership_assignment").on(t.legacy_email),
  ],
);
export const commerceMembershipCollections = pgTable(
  "commerce_membership_collections",
  {
    id: uuid().defaultRandom().primaryKey(),
    account_id: uuid().notNull(),
    installation_id: uuid().notNull(),
    invoice_id: text().notNull(),
    period_start: bigint({ mode: "number" }).notNull(),
    status: text().notNull(),
    snapshot: portableJsonb()
      .$type<import("./membership").RenewalSnapshot>()
      .notNull(),
    overrides: portableJsonb()
      .$type<
        {
          snapshot: import("./membership").RenewalSnapshot;
          operator: import("./membership").MembershipOperator;
        }[]
      >()
      .notNull(),
    ceiling: integer().notNull(),
    operator:
      portableJsonb().$type<import("./membership").MembershipOperator>(),
    created_at: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("membership_collection_invoice").on(
      t.installation_id,
      t.invoice_id,
    ),
    uniqueIndex("membership_collection_period").on(
      t.account_id,
      t.period_start,
    ),
  ],
);

export const commerceMembershipChanges = pgTable(
  "commerce_membership_changes",
  {
    id: uuid().primaryKey(),
    account_id: uuid().notNull(),
    installation_id: uuid().notNull(),
    status: text().notNull(),
    reference: text(),
    operator:
      portableJsonb().$type<import("./membership").MembershipOperator>(),
    proposal: portableJsonb()
      .$type<import("./membership").MembershipProposal>()
      .notNull(),
  },
  (t) => [
    index("membership_change_account").on(t.account_id, t.status),
    uniqueIndex("membership_change_reference").on(
      t.installation_id,
      t.reference,
    ),
  ],
);
export const commerceMembershipInvoices = pgTable(
  "commerce_membership_invoices",
  {
    id: uuid().defaultRandom().primaryKey(),
    account_id: uuid().notNull(),
    installation_id: uuid().notNull(),
    invoice_id: text().notNull(),
    period_start: bigint({ mode: "number" }).notNull(),
    period_end: bigint({ mode: "number" }).notNull(),
  },
  (t) => [
    uniqueIndex("membership_invoice").on(t.installation_id, t.invoice_id),
    uniqueIndex("membership_period").on(t.account_id, t.period_start),
  ],
);

export const commerceLoyaltyAccounts = pgTable(
  "commerce_loyalty_accounts",
  {
    id: uuid().defaultRandom().primaryKey(),
    owner_key: varchar({ length: 160 }).notNull(),
    currency: varchar({ length: 3 }).notNull(),
    customer_id: varchar({ length: 200 }).notNull(),
    legacy_email: varchar({ length: 320 }),
    referral_code: varchar({ length: 20 }).notNull(),
    referrer_id: uuid(),
    first_order_id: uuid(),
    points: bigint({ mode: "number" }).notNull().default(0),
    // The private code on the customer's rewards card, scanned at a counter.
    // Never the referral code: that one is shared, and spending needs proof.
    card_code: varchar({ length: 32 }),
    created_at: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("commerce_loyalty_card_code_idx").on(
      t.owner_key,
      t.currency,
      t.card_code,
    ),
    uniqueIndex("commerce_loyalty_customer_idx").on(
      t.owner_key,
      t.currency,
      t.customer_id,
    ),
    uniqueIndex("commerce_loyalty_referral_idx").on(
      t.owner_key,
      t.currency,
      t.referral_code,
    ),
    uniqueIndex("commerce_loyalty_legacy_idx").on(t.legacy_email),
  ],
);
export const commerceLoyaltyLedger = pgTable(
  "commerce_loyalty_ledger",
  {
    id: uuid().defaultRandom().primaryKey(),
    account_id: uuid()
      .notNull()
      .references(() => commerceLoyaltyAccounts.id),
    operation: varchar({ length: 240 }).notNull(),
    delta: bigint({ mode: "number" }).notNull(),
    card_id: uuid().references(() => commerceGiftCards.id),
    credit_cents: integer(),
    order_id: uuid().references(() => commerceStorefrontOrders.id),
    shortfall: bigint({ mode: "number" }).notNull().default(0),
    resolution: varchar({ length: 16 }),
    operator_id: varchar({ length: 160 }),
    resolved_at: timestamp({ withTimezone: true }),
    created_at: timestamp({ withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("commerce_loyalty_operation_idx").on(t.account_id, t.operation),
    uniqueIndex("commerce_loyalty_card_idx").on(t.card_id),
    index("commerce_loyalty_order_idx").on(t.order_id),
  ],
);

// Legacy only. A customer's loyalty record (one per email): points balance + a shareable
// referral code. Store credit is delivered as gift cards, so it rides the
// existing gift-card rails rather than a separate ledger.
export const commerceLoyalty = pgTable("loyalty", {
  created_at: timestamp({ withTimezone: true }).notNull().defaultNow(),
  email: varchar({ length: 320 }).primaryKey(),
  points: integer().notNull().default(0),
  referral_code: varchar({ length: 20 }).notNull().unique(),
  referred_by: varchar({ length: 20 }),
});

// A Web Push subscription (one per browser/device). `role`/`email` let the app
// target the owner's devices vs a specific customer's. `endpoint` is unique.
export const commercePushSubscriptions = pgTable("push_subscriptions", {
  auth: varchar({ length: 255 }).notNull(),
  created_at: timestamp({ withTimezone: true }).notNull().defaultNow(),
  email: varchar({ length: 320 }),
  endpoint: varchar({ length: 600 }).notNull().unique(),
  id: uuid().defaultRandom().primaryKey(),
  p256dh: varchar({ length: 255 }).notNull(),
  role: varchar({ length: 20 }),
});

// A finished-work portfolio item for the shop's "our work" gallery.
export const commerceGalleryItems = pgTable("gallery_items", {
  created_at: timestamp({ withTimezone: true }).notNull().defaultNow(),
  featured: boolean().notNull().default(false),
  id: uuid().defaultRandom().primaryKey(),
  image_url: varchar({ length: 600 }).notNull(),
  method: varchar({ length: 40 }),
  product_id: varchar({ length: 40 }),
  tags: portableJsonb().$type<string[]>().default([]),
  title: varchar({ length: 160 }).notNull(),
});

// Links a placed order to a group store (written when its checkout clears).
export const commerceGroupOrders = pgTable("group_orders", {
  created_at: timestamp({ withTimezone: true }).notNull().defaultNow(),
  group_slug: varchar({ length: 80 }).notNull(),
  id: uuid().defaultRandom().primaryKey(),
  order_session_id: varchar({ length: 255 }).notNull(),
});

// A signed-in customer's favorited products (one row per email+product).
export const commerceFavorites = pgTable("favorites", {
  created_at: timestamp({ withTimezone: true }).notNull().defaultNow(),
  customer_email: varchar({ length: 320 }).notNull(),
  id: uuid().defaultRandom().primaryKey(),
  product_id: varchar({ length: 40 }).notNull(),
});

// Return / exchange requests. `kind` is return | exchange; `status` is
// pending | approved | denied | done.
export const commerceReturnRequests = pgTable("return_requests", {
  created_at: timestamp({ withTimezone: true }).notNull().defaultNow(),
  customer_email: varchar({ length: 320 }).notNull(),
  id: uuid().defaultRandom().primaryKey(),
  kind: varchar({ length: 20 }).notNull(),
  order_session_id: varchar({ length: 255 }).notNull(),
  reason: text().notNull(),
  status: varchar({ length: 20 }).notNull().default("pending"),
});

// Product reviews. `status` is pending | approved | hidden; `order_session_id`
// links a review to a real order (verified buyer).
export const commerceReviews = pgTable("reviews", {
  author_name: varchar({ length: 120 }).notNull(),
  body: text().notNull(),
  created_at: timestamp({ withTimezone: true }).notNull().defaultNow(),
  id: uuid().defaultRandom().primaryKey(),
  order_session_id: varchar({ length: 255 }),
  product_id: varchar({ length: 40 }).notNull(),
  rating: integer().notNull(),
  status: varchar({ length: 20 }).notNull().default("pending"),
  title: varchar({ length: 160 }),
});

// A saved customizer design — a re-addable configured cart item.
export const commerceSavedDesigns = pgTable("saved_designs", {
  created_at: timestamp({ withTimezone: true }).notNull().defaultNow(),
  customer_email: varchar({ length: 320 }).notNull(),
  id: uuid().defaultRandom().primaryKey(),
  label: varchar({ length: 120 }),
  product_id: varchar({ length: 40 }).notNull(),
  snapshot: portableJsonb().$type<Record<string, unknown>>().notNull(),
});

// Admin-editable quantity-break pricing, keyed by whatever grouping the shop
// prices with (product category, collection, SKU…). Breaks are applied by
// core/pricing quantityDiscount after normalizeQuantityBreaks.
export const commercePricingTiers = pgTable("pricing_tiers", {
  breaks: portableJsonb()
    .$type<{ min: number; discount: number }[]>()
    .notNull(),
  tier_key: varchar({ length: 80 }).primaryKey(),
  updated_at: timestamp({ withTimezone: true }).notNull().defaultNow(),
});

// Newsletter subscribers — the marketing-consent record. `email` is the
// primary key so signups are idempotent. A row with `unsubscribed_at` set is
// kept (not deleted) so an opt-out is remembered and auditable; subscribing
// again clears it and restamps `consented_at`.
export const commerceSubscribers = pgTable("subscribers", {
  consented_at: timestamp({ withTimezone: true }),
  created_at: timestamp({ withTimezone: true }).notNull().defaultNow(),
  email: varchar({ length: 320 }).primaryKey(),
  // Where the consent was given ('newsletter' | 'checkout' | 'account' | …).
  source: varchar({ length: 40 }),
  unsubscribed_at: timestamp({ withTimezone: true }),
});

// Full machine-readable production spec per checkout (decoration shops) —
// checkout metadata is tiny, so the real spec (dimensions, thread sequence,
// placement measurements, puff flags) lives here, written at checkout-session
// creation and linked to the order by the payment webhook via its spec id.
export const commerceProductionSpecs = pgTable("production_specs", {
  created_at: timestamp({ withTimezone: true }).notNull().defaultNow(),
  payload: portableJsonb().$type<Record<string, unknown>>().notNull(),
  session_id: varchar({ length: 255 }),
  spec_id: varchar({ length: 64 }).primaryKey(),
});

// Every commerce table in one object — spread into your own Drizzle schema.
export const commerceDrizzleSchema = {
  abandonedCarts: commerceAbandonedCarts,
  catalogCollectionListings: commerceCatalogCollectionListings,
  catalogCollections: commerceCatalogCollections,
  catalogListings: commerceCatalogListings,
  catalogSources: commerceCatalogSources,
  catalogSyncRuns: commerceCatalogSyncRuns,
  catalogTaxa: commerceCatalogTaxa,
  catalogs: commerceCatalogs,
  checkoutIntents: commerceCheckoutIntents,
  inventoryReservations: commerceInventoryReservations,
  companies: commerceCompanies,
  designs: commerceDesigns,
  discounts: commerceDiscounts,
  discountRedemptions: commerceDiscountRedemptions,
  fulfillmentAccounts: commerceFulfillmentAccounts,
  fulfillmentEvents: commerceFulfillmentEvents,
  fulfillmentJobs: commerceFulfillmentJobs,
  fulfillmentVariantMappings: commerceFulfillmentVariantMappings,
  paymentEvents: commercePaymentEvents,
  paymentInstallations: commercePaymentInstallations,
  paymentWebhookConnections: commercePaymentWebhookConnections,
  paymentWebhookConnectionEvents: commercePaymentWebhookConnectionEvents,
  paymentWebhookReceipts: commercePaymentWebhookReceipts,
  invoices: commerceInvoices,
  favorites: commerceFavorites,
  galleryItems: commerceGalleryItems,
  giftCards: commerceGiftCards,
  giftCardLedger: commerceGiftCardLedger,
  giftCardHolds: commerceGiftCardHolds,
  giftContributions: commerceGiftContributions,
  giftPools: commerceGiftPools,
  memberships: commerceMemberships,
  membershipCollections: commerceMembershipCollections,
  membershipChanges: commerceMembershipChanges,
  renewalWorkers: commerceRenewalWorkers,
  membershipActions: commerceMembershipActions,
  membershipAccounts: commerceMembershipAccounts,
  membershipInvoices: commerceMembershipInvoices,
  groupOrders: commerceGroupOrders,
  groupStores: commerceGroupStores,
  inventory: commerceInventory,
  loyalty: commerceLoyalty,
  loyaltyAccounts: commerceLoyaltyAccounts,
  loyaltyLedger: commerceLoyaltyLedger,
  orders: commerceOrders,
  products: commerceProducts,
  productVariants: commerceProductVariants,
  productionSpecs: commerceProductionSpecs,
  pushSubscriptions: commercePushSubscriptions,
  quotes: commerceQuotes,
  returnRequests: commerceReturnRequests,
  reviews: commerceReviews,
  savedDesigns: commerceSavedDesigns,
  pricingTiers: commercePricingTiers,
  subscribers: commerceSubscribers,
  storefrontFulfillmentJobs: commerceStorefrontFulfillmentJobs,
  storefrontCaseAttachments: commerceStorefrontCaseAttachments,
  storefrontCaseEscalations: commerceStorefrontCaseEscalations,
  storefrontAftercarePolicies: commerceStorefrontAftercarePolicies,
  storefrontCaseEvidenceSubmissions: commerceStorefrontCaseEvidenceSubmissions,
  storefrontCaseEvents: commerceStorefrontCaseEvents,
  storefrontCaseMessages: commerceStorefrontCaseMessages,
  storefrontCases: commerceStorefrontCases,
  storefrontOrderActions: commerceStorefrontOrderActions,
  storefrontOrderEvents: commerceStorefrontOrderEvents,
  storefrontOrders: commerceStorefrontOrders,
};

export * from "./queries";
export * from "./membership";
export * from "./renewalWorker";
export * from "./catalogQueries";
export * from "./storefrontMerchandising";
export * from "./storefrontPayments";
export * from "./storefrontFulfillment";
export * from "./storefrontAftercareEvidence";
export * from "./storefrontAftercareEscalations";
export * from "./storefrontOrders";
export * from "./storefrontAftercare";
export * from "./catalogSync";

export * from "./inventoryRefresh";
