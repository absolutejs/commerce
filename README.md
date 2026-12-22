# @absolutejs/commerce

Provider-agnostic commerce primitives for [AbsoluteJS](https://absolutejs.ai)
apps — so every shop isn't rebuilding cart, checkout, orders, and fulfillment
from scratch.

## Multi-store product catalogs

The catalog domain separates canonical supplier truth from storefront
merchandising:

- `CatalogProduct` is a branded style such as SanMar `PC54`.
- `ProductVariant` is one exact purchasable supplier SKU (color/size/options).
- `CatalogListing` exposes that product in a particular corporate store with
  store-specific copy, pricing, approved artwork, and customization rules.
- `CatalogCollection` organizes large assortments without duplicating products.
- `CatalogSourceProvider` is the adapter contract for supplier feeds and live
  inventory.
- Optional provider taxonomy discovery feeds durable categories and
  subcategories without hardcoded provider lists.
- Supplier sync checkpoints and batch variant upserts make large feed imports
  resumable and efficient; listing queries filter by search, brand, category,
  and product type.

That model supports one supplier product being reused across hundreds of
tenant catalogs while every store remains independently merchandised.

```ts
import {
  findVariantByOptions,
  listingPriceCents,
  type CatalogSourceProvider,
} from "@absolutejs/commerce";

const variant = findVariantByOptions(product.variants, {
  Color: "Navy",
  Size: "XL",
});
const price = listingPriceCents(product.listing, variant);
```

The `@absolutejs/commerce/drizzle` export includes normalized catalog,
products, variants, listings, collections, and collection-membership tables,
plus idempotent supplier-ingestion and storefront query helpers.
`synchronizeCatalogSource()` adds generation-fenced full synchronization,
source-namespaced product/SKU identity for account-scoped costs, missing-item
archival, durable run evidence, safe failure codes, and indexed database-backed
search. The schema uses a portable JSON codec compatible with Bun SQL and other
Postgres drivers.

`createStorefrontMerchandisingService()` is the tenant-fenced authoring and
publication boundary. It owns draft/active/archive workflows for catalogs,
listings, collections, membership ordering, price overrides, approved artwork,
allowed placements, and buyer fields. A listing cannot publish unless its
owner-scoped supplier product is active with an available variant; a storefront
cannot publish without a ready listing. Published projections contain only
active product truth and available variants, while fleet posture identifies an
active storefront that later became unhealthy after a supplier sync.

`resolveStorefrontCart()` is the checkout trust boundary. Browser carts retain
only listing, variant, quantity, and customization identities; the server
resolves those identities against the current ready-only storefront projection,
rechecks availability and buyer-field/artwork policy, and calculates every
price from canonical data. `createStorefrontCheckout()` forwards only that
resolved quote plus a host-owned idempotency key to a `PaymentProvider`.

`createStorefrontPaymentService()` adds the durable merchant-payment boundary.
Provider installations are tenant fenced, reference host-owned secret aliases,
and are disabled unless both the host feature gate and installation state allow
payments. Checkout intent identity is persisted before provider work. Signed
webhooks are verified before persistence, deduplicated by provider event id,
and transactionally record payment after checking the tenant, installation,
session, amount, and currency. Only allocated orders enter fulfillment.

### Migrating disputes in beta.76

Pause payment, refund, evidence and fulfillment workers. Reconcile in-flight external operations. Back up the tables and add nullable `dispute jsonb` to `commerce_storefront_cases` through your Drizzle migration. Keep previous case and action history. Run `care.auditDisputes({ownerKey})` and follow `after: page.next` to null. Every legacy dispute without an accounting snapshot blocks the order until an authorized review. Reconcile historical adjustments made outside Commerce before applying any loss. Resume only with updated workers and a transaction-capable PostgreSQL driver.

Use verified payment events. Subscribe to the dispute lifecycle and monitor failed webhook receipts, especially missing or ambiguous order links. Each dispute must match a single payment on the original owner and installation. Use the signed webhook path for normal ingestion. The lower-level `recordStorefrontDispute` trusts its caller to authenticate the event. Generic case transitions cannot settle provider disputes. Customer messages, support and evidence remain available subject to their usual permissions and deadlines.

```ts
const care = createStorefrontAftercareService({
  db,
  enabled: true,
  notify,
  readDispute: async ({ ownerKey, installationId, providerDisputeId }) => {
    // Resolve a trusted gateway with the original merchant credentials.
    const gateway = await paymentForOwner(ownerKey, installationId);
    return gateway.readDispute(providerDisputeId);
  },
});
await care.reviewDispute({
  ownerKey,
  caseId,
  operatorId,
  expectedStatus: "lost",
  expectedAmountCents: 500,
  netLossCents: 300,
});
```

Use Stripe adapter beta.19 or a provider reader that independently retrieves the current normalized dispute. The example assumes 200 cents of verified overlap. Confirm the principal still lost after overlapping refunds or exchanges. Exclude fees. Supply zero net loss for a win. Derive the owner and operator from an authenticated session, restrict reviews to authorized staff and never echo user input as a provider lookup. The reader must use the original account and environment. Review checks identity, currency, amount and status again under the order lock. Retries cannot increase an already recorded loss.

Active and unresolved cases pause refunds, cancellation, exchanges and new fulfillment submissions. Already submitted shipments can still be reconciled. An isolated loss counts once and reverses points on remaining spend. Overlaps, oversized amounts and multiple losses require review before applying the additional loss. A confirmed net loss allows inspected refunds up to the remaining provider and gift card funds. Fulfillment, exchanges and cancellation stay blocked for a lost dispute. A dispute never issues money, gift cards or stock adjustments by itself.

If a pending refund exceeds the remaining provider funds, review the action and supply its exact `withdrawPendingRefundId` with the loss confirmation. Only an unattempted request can be withdrawn. Create a replacement using a new key and an explicit amount. Investigate any attempted, pending-provider or quarantined operation at the gateway before retrying. A local hold cannot recall an external call already in flight.

A win after a loss requires `reviewDispute` with a fresh provider read and explicit operator confirmation. Earned points are recalculated on net spend. Outstanding dispute shortfalls offset the restoration. Waived shortfalls never mint points. A verified win releases the hold when no other dispute blocks the order. Review paused actions before resuming.

Queue evidence only during a response window. The worker rechecks the deadline and case before dispatch and quarantines unsent evidence once the window closes. Configure alerts and check overdue cases independently. Save only `auditDisputes` page evidence for Doctor. An active case requires review even before the deadline.

### Migrating returns and exchanges in beta.75

Pause aftercare writes and drain existing refund jobs. Back up the case and order tables. Generate and review the Drizzle migration for `commerce_storefront_cases`. Add nullable `claim` (jsonb), `exchange_card_id` (uuid), `exchange_payment_id` and `exchange_reference` (varchar 160), with merchant-scoped unique indexes on each reference. Apply before restarting. Use the same transactional PostgreSQL database for checkout, aftercare and orders.

Run `care.auditReturns({ ownerKey })` from an enabled `createStorefrontAftercareService`. Follow `after: page.next` to null. Review historical refunds and actual receipts first. For each unassigned case call `care.assignReturn({ ownerKey, caseId, operatorId, lines })` with verified original units. Assign completed cases first. Resolved cases consume units without replaying refunds or stock changes. Old approvals require reapproval. Closed and rejected cases release units. Reconcile any historical closed case that actually paid out before enabling writes. The separate legacy `return_requests` inbox cannot authorize money or inventory changes. Reconcile those requests manually. Do not replay old restocks.

```ts
const care = createStorefrontAftercareService({
  db,
  enabled: true,
  notify,
  readExchangePayment,
});
const entry = await care.openCustomerCase({
  ...customerAccess,
  ownerKey,
  kind: "return",
  subject,
  reason,
  idempotencyKey,
  lines: [{ lineIndex: 0, quantity: 1 }],
});
const target = { ownerKey, caseId: entry.id, operatorId };
await care.transition({
  ownerKey,
  caseId: entry.id,
  status: "approved",
  expectedUpdatedAt: entry.updated_at,
  idempotencyKey: approvalKey,
});
// After physical receipt and inspection of every claimed unit
await care.inspectReturn({
  ...target,
  lines: [{ lineIndex: 0, restock: true }],
});
await orders.requestRefund({
  ownerKey,
  caseId: entry.id,
  orderId: entry.order_id,
  requestedBy: operatorId,
  idempotencyKey: refundKey,
  reason,
});
```

Only fulfilled orders accept claims. Use distinct zero-based order line indexes. Open and resolved claims consume the corresponding units. Rejection or pre-inspection cancellation frees them. Use `cancelReturn(target)` for approved returns. Each inspected line requires an explicit boolean. Restock only original counted stock still managed under `deny`. Choose false for damaged goods and externally managed stock. Split units into separate claims if dispositions differ. Inspection is final. Zero-value returns close there.

The cap allocates the discounted total, including captured card credit, proportionally across lines with whole-cent rounding. Omit the amount for the claim value. A smaller positive refund requires a reason and closes the whole claim on success. Provider-first refunds, original card restoration and loyalty reversals use the existing order worker.

For an exchange, open with kind `exchange` and call `care.approveExchange({ ...target, storefront, lines: replacementCartLines })` with a trusted current storefront for the original merchant, catalog and currency. Match the unit count. Commerce reserves counted replacements by immediately subtracting from saleable stock under checkout locks. Holds persist until completion or `cancelExchange(target)` before inspection. Keep external and continue stock under host control. Reconcile inventory feeds with outstanding reservations.

Inspect before settling. Read `approved.claim.exchange.differenceCents`. For a positive amount collect a separate payment with a stable case key. The host's read-only `readExchangePayment` must retrieve an authentic receipt from the original installation and independently extract the merchant, case, installation, payment ID, uppercase currency, paid status and exact amount. Never echo request fields as proof. Call `care.completeExchange({ ...target, replacementReference, paymentId })` using a unique durable fulfillment reference. Omit paymentId for equal or cheaper replacements. A downgrade returns one scoped gift card in `credit`. Deliver its bearer code privately. A retry with the same references returns the original result.

Keep all operator methods behind authorization. The host owns charging, shipping and retry reconciliation. Allocate a stable fulfillment reference before completion and dispatch only after commit. The exchange settles the difference separately from the original order. It does not recalculate loyalty or issue another storefront order. Review disputes or returns on replacement shipments separately. Save only `auditReturns` page evidence for Doctor. The default stale approval threshold is seven days.

### Migrating loyalty in beta.73

Stop every legacy points writer and referral job before upgrading. Back up and reconcile the email balances and historical rewards. Generate and review the Drizzle migration for `commerce_loyalty_accounts`, `commerce_loyalty_ledger`, their indexes and the nullable `commerce_checkout_intents.loyalty` snapshot. Keep the original `loyalty` table read-only. The legacy `Loyalty` and `NewLoyalty` types describe that archive. Use a transaction-capable PostgreSQL driver.

Resolve each old email to one verified merchant, currency and stable customer identity before opening enrollment. Call `assignLoyalty(db, { ...customer, legacyEmail, expectedPoints, referralCode })` once. Conflicting or ambiguous rows require private reconciliation. Old referral links retire and migrated customers cannot be newly referred. Settle pre-upgrade purchases and refunds manually. They have no reward snapshot.

```ts
// Server only. Import helpers from @absolutejs/commerce/drizzle.
const customer = { ownerKey, currency: "USD", customerId: session.user.id };
await ensureLoyalty(db, { ...customer, referralCode: freshCode, referredBy });
const account = await getLoyalty(db, customer);
await payments.checkout(cart, {
  customerId: customer.customerId,
  unitCents: 100,
  pointsPerUnit: 2,
  referralPoints: 50,
});
const card = await redeemLoyalty(db, {
  ...customer,
  points: 100,
  creditCents: 500,
  idempotencyKey,
});
```

The example rates are merchant policy. Derive the account, earn rates and conversion amounts on the server. Never forward arbitrary request data as the second checkout argument or the redemption options. Enforce verified signups, rate limits, merchant eligibility and protections against multiple identities at the host. Keep the value earned per unit below the spend required, including purchases funded by reward cards. Return the bearer code only to the authenticated beneficiary.

Replace email arguments to `getLoyalty` and `ensureLoyalty` with scoped options. Use `listLoyalty(db, { ownerKey, currency, limit })` for authorized operators. Enrollment accepts one existing in-scope referral code once. This replaces `setReferredBy` and `getLoyaltyByReferralCode`. Remove `addLoyaltyPoints` callbacks. Checkout locks the policy for retries and credits whole units of post-discount spend including captured gift cards when fulfillment is queued. The first positive settled order at that stage consumes referral eligibility permanently. A full refund reverses the bonus. Replace `spendLoyaltyPoints` plus independent issuance with `redeemLoyalty`. A stable per-account key returns the original card on replay.

Confirmed Commerce refunds recalculate points on cumulative remaining spend. Each shortfall freezes new redemption on the affected account. Use `reviewLoyalty(db, { ownerKey, limit: 25 })` and pass the last ID as `after` until empty. Authorized operators call `resolveLoyaltyReview(db, { ...customer, reviewId, expectedShortfall, operatorId, resolution: "recover" })` to debit subsequently earned points, or explicitly choose `"waive"`. Already issued cards stay valid. Reconcile external refunds and disputes separately.

Use `auditLoyalty(db, { ownerKey })` and follow `after: page.next` to null. Only save `page.evidence` for Doctor. It checks balances against journal sums, openings and pending reviews. It cannot establish historical entitlement.

### Migrating gift cards and store credit in beta.72

This is a breaking beta. Pause old writers and drain refund workers before switching. Back up and reconcile existing balances and outstanding refunds. Apply a reviewed Drizzle migration from `commerceDrizzleSchema` including the generated unique card ID, owner and currency, gift card ledger and holds, order credit and action amount columns. Replace the old order/type unique index with the cancellation and return indexes. Review any duplicate case IDs first. Resume only after all writers use the new helpers. A legacy balance cannot be spent until an operator assigns it.

```ts
const card = { ownerKey, currency: "USD", code };
// For an existing unassigned card, once, after checking the current balance
await assignGiftCard(db, { ...card, expectedBalanceCents: 1200 });
// For a different, new card or store credit
await issueGiftCard(db, { ...card, code: newCode, cents: 500 });
const snapshot = await getGiftCard(db, card);
const result = await redeemGiftCard(db, {
  ...card,
  amountCents: 400,
  idempotencyKey: paymentId,
});
```

Use trusted owner and currency values. Card codes are globally unique bearer credentials. Keep them and lookup results private. The current card table still stores the redeemable code. The new ledger, holds and checkout quotes use the opaque card ID. A direct spend applies up to the available balance and returns its original result on a same-card key retry. Check `appliedCents` even for zero. Use `availableCents` for a current view including holds. Never debit manually alongside durable checkout.

For durable checkout pass `giftCard: { code, limitCents: 400 }` to the payment service. The limit is optional. One code applies after the optional discount. The shared hold ends at the checkout or discount deadline. Confirmed failure releases it. The provider receives the remainder as net line prices and must support zero-total checkout when the card covers everything. The order records the provider amount in `amount_cents` and captured credit in `gift_card_cents`. After a late payment, `gift_card_review` means no debit or fulfillment occurred. Verify the original payment and available card balance and use authorized checkout recovery with `expectedGiftCardOrderId`, or cancel and refund. Review any remaining inventory hold separately.

For a fulfilled order, call `requestRefund` with one approved, inspected return case and one stable key per refund. Omit `amountCents` for the claim value. Provider funds return first. For a smaller provider portion configure `refundPaymentAmount` and pass the exact amount and action key to the gateway. Return the verified `amountCents`, `providerRefundId` and status. Poll an existing refund ID instead of creating a new one. The original full-charge `refundPayment` callback still handles an entire provider payment. A card-only restoration skips the provider. A pending or failed provider refund restores no credit. Review ambiguous outcomes before retrying quarantined actions. A retained success lets the worker retry only local restoration.

Use `auditGiftCards(db, { ownerKey, limit: 25 })` and follow `after: page.next` to null. Check unassigned legacy cards separately. Save only `page.evidence` for Doctor. The audit compares scoped ledger totals and active holds with stored balances. It cannot verify historic activity before the opening entry.

### Migrating discounts in beta.71

Use `createStorefrontPaymentService().checkout({ ...checkout, discountCode: "SAVE" })`.
The server resolves one exact, case-sensitive code. Omit the field for ordinary
checkout. Do not pass an array, a provider coupon or a second code. The
standalone checkout helper cannot reserve a redemption and rejects these fields.

1. Apply the Drizzle migration for `commerceDiscounts` (nullable `owner_key`,
   nullable `currency` and generated `campaign_id`) and
   `commerceDiscountRedemptions` with its capacity index. Update payment,
   reconciliation and refund workers together before enabling codes.
2. Assign existing codes to the owning catalog merchant and an uppercase
   three-letter currency. Preserve `used_count`. Unassigned codes remain
   ineligible. Codes retain their global primary key. Retire old direct
   counter writers before routing traffic through durable checkout.
3. Set exactly one positive integer benefit, either `amount_off` in minor units
   or `percent_off` up to 100. The public helpers now reject invalid benefits,
   malformed counters and expiry at the current instant. Invalid arithmetic
   inputs throw. A null cap permits unlimited redemptions.

The hold ends at the earlier of code expiry and the checkout hold deadline
(`inventoryHoldMs`, 30 minutes by default). A verified payment failure releases
the unpaid hold. Reuse the same checkout key for a lost response and reconcile
an expired session before opening another. The quote keeps gross lines and
subtotal. Its `discount` records the benefit, savings, hold expiry in epoch
milliseconds and `totalCents` due. Commerce sends net unit prices, splitting
a line between adjacent prices when needed to preserve exact cents. Verify
your gateway accepts the resulting line count and any zero-priced items.

A paid checkout consumes one use even if inventory must be reviewed or the
order is later refunded. If a delayed payment cannot claim the same offer,
the paid order enters `discount_review` with no fulfillment job or stock debit.
Check the payment, campaign and capacity before an authorized reconciliation
`recover` with the normal owner, installation, checkout intent, operator and
expected provider reference plus `expectedDiscountOrderId: order.id`. Recheck
the outcome. Stock shortages can still require a separate inventory review.
Alternatively, request cancellation and run the refund worker. Never reset
counters to force a checkout through.

### Migrating counted stock in beta.70

Before switching workers, stop new checkouts and reconcile or expire outstanding
sessions for counted products. Earlier intents have no stock snapshot. Apply
the new `commerceInventoryReservations` table and both indexes from
`commerceDrizzleSchema` through your normal Drizzle migration. Upgrade checkout,
webhook, order and recovery workers together. Reload published storefronts when
changing inventory policies.

For `deny` variants, use `createStorefrontPaymentService().checkout` with a
server-loaded catalog whose owner matches the installation. The standalone
`createStorefrontCheckout` helper rejects these lines with
`inventory_reservation_required`. External and continue policies retain their
existing behavior. Keep one stable variant ID per shared stock pool. Its
`inventory_quantity` is on-hand stock. Use current counts for recounts and
keep supplier refreshes away from locally managed quantities.

Checkout combines demand across listings, locks variants in ID order and
reserves before calling the provider. The default `inventoryHoldMs` is 30
minutes (1 to 86,400,000 ms). Match it to your payment window and synchronize
worker clocks. Retry an ambiguous creation with the same key. A timeout keeps
the hold until expiry. Verified failure releases it immediately. Expired holds
stop counting without a scheduled task and are pruned on the next successful
reservation for that SKU. On `inventory_hold_expired`, reconcile the old
session before starting a new checkout.

Payment rechecks all lines together, including after expiry. If stock is
short, the intent remains paid, the order enters `inventory_review` and no
fulfillment job exists. Treat `payment_confirmed` as a receipt only. Inspect
the order and provider record, then restock and call the authorized payment
reconciliation service's `recover` with the owner, installation, checkout
intent, operator, expected provider reference and `expectedInventoryOrderId`.
Only a fresh verified payment and sufficient stock permit the audited release.
Alternatively request cancellation and run the refund worker. A refund does
not automatically restock physical goods.

Run `bun test src/drizzle/settlement.test.ts` for the embedded tests. To also
exercise eight connections, point `COMMERCE_TEST_PG_SOCKET` at a disposable
PostgreSQL socket file with a fixture user permitted to create schemas in
the postgres database. The test creates and removes its own random schema.

Verified webhook ingress is retained separately from its applied payment event.
The receipt stores the normalized provider event, never the raw signed body or
signature, and tracks processing, failure, quarantine, and application attempts.
`listWebhookReceipts()` selects a bounded privacy-safe projection without even
loading event or customer fields, while `paymentWebhookReceiptTotals()`
aggregates the complete ledger in SQL. `retryWebhookReceipt()` replays only the
already-verified normalized event through the same tenant and installation
checks. Invalid signatures remain untrusted and are never persisted.

`createStorefrontFulfillmentService()` owns the separately gated provider-effect
boundary after payment. It leases pending jobs with compare-and-set ownership,
quarantines expired or ambiguous submissions, validates a host-prepared exact
provider request before submission, and polls retained provider order IDs until
terminal state. Retry and quarantine controls are tenant fenced; provider
credentials are resolved only after both the platform gate and installation are
enabled.

`createStorefrontOrderService()` closes the post-purchase loop. Checkout stores
only a SHA-256 digest of a browser-generated order-access token, allowing a
guest to retrieve exactly its checkout/order without exposing order inventory
by email or identifier. The service exposes redacted owner/fleet history,
transactional lifecycle events, leased idempotent notification delivery, and a
separately gated cancellation/refund coordinator. Cancellation confirms or
skips fulfillment before invoking a payment refund with the durable action ID;
ambiguous fulfillment or payment effects quarantine until an explicit
tenant-fenced retry.

## Product decoration previews and production packets

Use an authorized, verified, and licensed photograph of the exact supplier SKU
or the exact store-owned blank as the default customization truth. Retain the
source, SKU match, usage rights, and review evidence with the catalog record:

```tsx
import { ProductPhotoPreview } from "@absolutejs/commerce/decoration-preview-react";
```

`ProductPhotoPreview` has no Three.js dependency. It renders bounded artwork
overlays against the contained source image and uses the same
`clampPlacementTransform()` geometry as `designDimensions()`, so preview and
operator measurements cannot disagree. Decoration zones accept a normalized
`previewBox` tied to that evidenced product image.

The optional `@absolutejs/commerce/decoration-react` entrypoint provides the 3D
R3F/drei surface. Load it progressively and describe it as an approximate
visualization unless the model is authored for the exact supplier variant.

`DecorationItemInput.identity` carries brand, style, SKU, supplier SKU,
catalog/listing, and variant identity into `OrderProductionSpec`,
`spec.json`, and the printable work order. Operators can therefore pull the
exact blank without relying on a separate admin screen.

`createStorefrontAftercareService()` replaces one-off return tables with a
single durable order-linked case substrate for returns, exchanges, payment
disputes, and customer support. Guest access reuses the secret checkout token;
owner and fleet views retain assignment, internal notes, public conversation,
structured resolutions, optimistic transition fencing, and stable lifecycle
events. Customer requests and notification delivery are separately gated.
Signed payment dispute events correlate through the provider payment identity
and upsert one case without exposing raw provider payloads. Approved and inspected
returns can enqueue a distinct post-delivery refund action, so shipped-order
refunds never run through fulfillment cancellation.

`createStorefrontAftercareEvidenceService()` owns the private attachment and
payment-dispute evidence lifecycle. Uploads begin in `pending_scan`, use leased
inspection, and remain hidden from customers unless clean. Infected bytes stay
quarantined, scanner failures fail closed, and terminal-case retention cleanup
deletes through a host-supplied blob boundary. Dispute evidence jobs accept
only clean case-owned attachments, preserve stable provider idempotency, and
quarantine ambiguous submission outcomes. A retry is prohibited until a leased
provider reconciliation confirms the intended effect was not applied; applied
effects converge on the retained staged/submitted record. Reconciliation also
retains non-secret field/purpose mismatch diagnostics without copying customer
evidence values into operational metadata. Tenant-owned deadline policies
control whether alerts run, whether overdue alerts are emitted, and up to six
unique warning thresholds from 1 to 720 hours. The service emits idempotent
deadline events through the case event substrate and records durable,
audience-routed escalations with bounded acknowledgement deadlines.
`createStorefrontAftercareEscalationService()` adds optimistic acknowledgement
and assignment, leased and retryable host-supplied incident promotion, terminal
resolution, and privacy-safe SLA/outcome analytics. Evidence effectiveness
counts whether a staged/submitted bundle existed; it never returns evidence
values, file identifiers, or customer content. Provider adapters implement
`reconcileDisputeEvidence` and `submitDisputeEvidence`; the host independently
gates reconciliation, staging, final payment-network submission, notification
delivery, and incident promotion.

### Cross-origin provider journey evidence

Hosted checkout and invoice pages run outside the application's origin, so no
browser SDK can directly capture errors rendered there. Use
`withProviderJourneyCorrelation()` to stamp a host-owned identity into provider
metadata. Providers with fixed metadata slots can pass that slot as the third
argument. Retain privacy-safe `ProviderJourneyEvidence` from host requests,
provider APIs, webhooks, reconciliation, and customer reports, then call
`summarizeProviderJourney()`.

These Commerce names are compatibility adapters over `@absolutejs/handoff`.
New cross-domain integrations should import the neutral handoff vocabulary
directly; Commerce retains payment-specific naming for existing consumers.

The summary keeps customer-reported hosted-page outcomes separate from
authoritative provider evidence and flags contradictions such as a hosted page
reporting failure after a webhook confirmed success. Evidence intentionally
excludes raw webhook payloads, credentials, card data, and customer data; hosts
keep those in their own protected stores.

### Checkout attempt funnels

`CheckoutAttemptEvidence` is the provider-neutral lifecycle record for every
way money can move: interactive checkout, saved-card renewal, plan changes,
payment-method replacement, invoices, refunds, voids, and chargebacks. Append
constrained observations from the browser, host, provider API, webhook,
reconciliation, scheduler, or admin surface, then use
`summarizeCheckoutAttempt()` for one journey and `summarizeCheckoutFunnel()`
for conversion and loss counts. Cancellations and abandonment remain valuable
commerce outcomes without becoming application errors.

`canAdvanceCheckoutAttempt()` gives host projections the same precedence rules:
confirmed terminal outcomes survive late browser progress, while an authoritative
success can resolve an earlier failure. `checkoutAttemptStageLabel()` and
`CHECKOUT_ATTEMPT_STAGES` share stage terminology across operator screens.
`summarizeCheckoutStages()` counts observed stages once per attempt without
inventing skipped steps. Group retries with `summarizeCheckoutJourneys()` using
a host-owned `journeyKey`; keep acquisition and each renewal cycle separate.
Filter flows before computing acquisition conversion rates.

The contract deliberately has no general metadata or raw-payload field. Store
only host-owned correlation, amount/currency, product key, lifecycle stage,
method, outcome, and a constrained failure code. Payment tokens, wallet
payloads, card details, addresses, provider responses, and customer data stay
outside this analytics projection.

The `./react` export includes a reusable `StorefrontRenderer` and listing/card
controls, while `./client` includes a storefront-scoped persistent cart store.
Both remain provider-neutral and can be styled by the host without replacing
the cart or checkout contracts.

`FulfillmentCostQuoteProvider` is the read-only preflight seam for providers
that can price an exact set of fulfillment lines and destination. Quotes expose
normalized item, shipping, and adjustment costs, but deliberately do not claim
to reserve provider inventory or pricing. Spending applications refresh the
quote immediately before authorization and bind final settlement to the
provider's accepted cost.

Follows the same shape as `@absolutejs/voice`: a host package holds the
**agnostic logic + adapter contracts**, and provider implementations live in
the [`commerce-adapters`](https://github.com/absolutejs/commerce-adapters)
monorepo (Apache-2.0).

## Health checks

`@absolutejs/commerce/health` gives `@absolutejs/health` ten described checks. `commerce_checkout` is public; the rest are for the team.

```ts
import { createHealthChecker } from "@absolutejs/health";
import {
  createCommerceHealthChecks,
  watchCommerceProvider,
} from "@absolutejs/commerce/health";
import {
  auditRenewalWorker,
  listCatalogSyncSources,
} from "@absolutejs/commerce/drizzle";

const checker = createHealthChecker({
  checks: createCommerceHealthChecks({
    catalog: {
      sources: () => listCatalogSyncSources(db),
      staleAfterMs: 86_400_000,
    },
    renewals: {
      audit: (key) => auditRenewalWorker(db, key),
      ownerKeys: ["shop"],
    },
  }),
});

// Providers the app calls itself:
const email = watchCommerceProvider("email", createResendEmail(options));
```

Commerce records the providers it is handed (`paymentFor`, `webhookEndpointFor`, fulfillment `providerFor`, catalog providers, renewal services). A customer's card being declined is the provider working and doesn't count. No message holds an order, customer, amount, address or provider id.

A provider that has a `name` (catalog providers use `provider`, terminals `id`) is judged by itself and named in the message, so a failing carrier can't hide behind one that works: "Calling the shipping carrier failed (easypost) 3 times in a row". The name is the provider's kind, never an account id.

An adapter says what a failure means with a plain `commerceFailure` property on the error, anywhere in its `cause` chain: `credentials`, `allowance` (a used-up balance, credit or quota), `busy`, `timeout`, `down`, `rejected`, `invalid` (an answer that can't be read), `signature`, or `declined` (a customer's card or account refused, which counts as the provider working). Refused credentials and used-up allowances fail at once; other kinds fail after 3 in a row or half of 5 or more. Without a hint, commerce reads the status, stripe-node's error `type`, and the message.

| Check                  | Fails or warns when                                                                                                                                                           |
| ---------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `commerce_checkout`    | A checkout won't open. A refused key fails at once; 3 in a row, or half of 5 or more, fails.                                                                                  |
| `commerce_payments`    | Refunds, dispute evidence, checkout lookups or webhook endpoint calls fail.                                                                                                   |
| `commerce_webhooks`    | 3 payment events in a row fail verification (a wrong signing secret), or applying them fails. A stray forged request doesn't count.                                           |
| `commerce_fulfillment` | The fulfillment provider fails.                                                                                                                                               |
| `commerce_catalog`     | Syncs fail. With `catalog`: warns for a source whose last sync failed, one that stopped partway, or one not synced in `staleAfterMs`.                                         |
| `commerce_inventory`   | Supplier stock lookups or saving them fail.                                                                                                                                   |
| `commerce_renewals`    | Sweeps or the provider's renewal calls fail. With `renewals`: fails when a merchant's sweep has stalled; warns for overdue memberships, an unfinished sweep or expired holds. |
| `commerce_email`       | Warns when order emails can't be sent.                                                                                                                                        |
| `commerce_shipping`    | The carrier fails.                                                                                                                                                            |
| `commerce_terminal`    | The card reader provider fails.                                                                                                                                               |

Options: `windowMs` (15 min), `failAfter` (3), `graceMs` (2 min), `renewals`, `catalog`, `exclude`, `describe` and `group`. `@absolutejs/health` is an optional peer.

## v0 — shipping contract

The first slice is the carrier-agnostic shipping interface. Apps program against
`ShippingProvider`; a carrier adapter (e.g. `@absolutejs/commerce-easypost`)
implements it, so a shop can plug in whatever carrier account it already uses.

```ts
import type { ShippingProvider } from "@absolutejs/commerce";
import { createEasyPostProvider } from "@absolutejs/commerce-easypost";

const shipping: ShippingProvider = createEasyPostProvider({
  apiKey: process.env.EASYPOST_API_KEY!,
});

const label = await shipping.buyCheapestLabel({ from, to, parcel });
// → { trackingNumber, labelUrl, carrier, service, amount, … }
```

## Roadmap

Being lifted from real AbsoluteJS shops next, against the same adapter pattern:

- Additional supplier adapters and incremental catalog synchronization
- Order lifecycle + production-stage state machine
- Multi-provider storefront order splitting and fulfillment webhook ingestion
- Discount-code engine
- B2B quotes → deposit → fulfill
- Branded transactional emails, proof-approval, `./drizzle` schema builders,
  and a `./client` cart SDK

## License

BSL-1.1 (converts to Apache-2.0 on the Change Date in `LICENSE`).

### Supplier inventory refresh

`CatalogSourceProvider.getProductInventory(externalId)` optionally supplies all SKU
stock observations for one product. `refreshSupplierInventory` prefers that lookup
over `getInventory`, limits concurrent requests, validates SKU identity/timestamps,
and isolates provider failures. Observations without a source timestamp remain
unconfirmed. A successful re-download never makes an old file observation fresh.

`refreshCatalogInventory` from `@absolutejs/commerce/drizzle` persists observations
without touching catalog listings, prices, product presentation, or merchant
permissions. It shares the catalog-source lease to prevent overlapping refreshes,
preserves successful observations on partial failures, and records progress/results
in source settings under `inventoryRefresh`. Use the application's existing sync
scheduler to invoke it according to an explicit source/account policy. Catalog
refreshes retain newer dedicated stock observations when the catalog omits stock.

### Check provider wiring

Use `absolute doctor --commerce` or `bunx @absolutejs/doctor --commerce`
with Doctor 0.15. Direct Stripe, EasyPost and Resend calls are independent.
Only the payment provider goes in createStorefrontCheckout's payment field.
Doctor checks declared contracts and literal inputs without calling vendors.
Custom providers and dynamic secrets need runtime verification.

## Delayed payments

The payment service serializes webhook updates per checkout. Late failures cannot reopen a paid order. It checks settlement again when processing older Stripe receipts. Review orders processed by older versions against provider settlement records before fulfillment. Upgrading leaves historical orders unchanged.

## Checkout reconciliation

Use `createStorefrontPaymentReconciliation` from `@absolutejs/commerce/drizzle` in a trusted server job. Choose a reader from the stored installation. Stripe 0.25.1-beta.18 and NMI 0.1.0-beta.3 implement `readSettlement`.

```ts
const review = createStorefrontPaymentReconciliation({
  db,
  readerFor: async (installation) => loadReader(installation),
  nmiOrderIdFor: async ({
    ownerKey,
    installationId,
    checkoutIntentId,
    transactionId,
  }) =>
    lookupMerchantOrder(
      ownerKey,
      installationId,
      checkoutIntentId,
      transactionId,
    ),
});
const page = await review.audit({ ownerKey, installationId, limit: 10 });
await Bun.write("reconciliation.json", JSON.stringify(page.evidence));
```

The default is read-only. Use `page.next` as `after` until null. Each page examines 1 to 50 local intents in ID order, one request at a time. Keep findings private. Only the counts in `page.evidence` belong in `absolute doctor --commerce --evidence reconciliation.json`. Empty or partial pages cannot confirm full coverage. Inspect a single checkout with `review.inspect({ownerKey, installationId, checkoutIntentId})`. Stalled means pending for 30 minutes by default. Multiple attempts indicate risk and require checking the fulfillment provider before retrying.

For NMI, persist the exact transaction ID in `provider_session_id` and use the intent ID as merchant order ID. Omit the mapping above for that default. Legacy mappings must come from trusted storage scoped to all four inputs. For a white-label merchant use `providerFor` to select the NMI protocol explicitly. Bind the reader to that merchant's live query credentials. The NMI report does not prove live mode. This audit starts from existing intents and cannot discover unlinked charges.

After authenticating the operator, checking downstream fulfillment history and confirming shipping data, construct a separate service with `allowRecovery: true`. Call `recover({ownerKey, installationId, checkoutIntentId, expectedReference, operatorId})` only for a reviewed `missing_order`. The expected reference is the Stripe session ID or NMI transaction ID. Recovery reads the provider again and atomically records the order, fulfillment job and operator in the confirmation event. It never charges, refunds, changes an existing order or retries an existing job. A provider change after readback remains possible. Repeat the audit after recovery and keep webhook processing enabled.

## Fulfillment recovery and migration

Use `createStorefrontFulfillmentService` from `@absolutejs/commerce/drizzle`. Supply a stable, unique merchant order ID in `prepare`. The provider ID must match the enabled installation. Configure `installationFor(order)` on owners with multiple enabled accounts. Choose a trusted installation ID per order. A persisted job stays bound to the original account.

Run `audit({ownerKey, limit: 10})` and continue with `after: page.next` until null. Save only `page.evidence` for Doctor. Each page reads up to 50 jobs serially. `inspect({ownerKey,jobId})` reads one job. Review private findings against the actual order contents and shipping address at the supplier. Matching identity alone does not compare artwork or garment details.

**Retry behavior changed.** Use `retry(ownerKey,jobId)` only for a pre-submission failure. A retained request with an installation, or any stored provider result, prevents a fresh submission. A worker that loses its lease cannot write a late result. Existing retry jobs with ambiguous submissions query the provider. Never reset the stored request or change the merchant order ID to bypass this check.

For an independently verified order, enable `allowRecovery` in a separate operator service. Authenticate the operator and pass `ownerKey`, `jobId`, `operatorId`, `expectedExternalOrderId` and `expectedProviderOrderId` to `recover`. It reads the supplier again, checks both IDs, and updates the job, order and event transactionally. It retains the operator and time on the job result. It never creates another provider order. Without authoritative confirmation keep the job quarantined. A missing provider ID needs a provider implementing `getOrderByExternalId`, such as CustomCat or Dubow. Verify carrier labels and procurement receipts separately before any additional purchase.

## Migrating memberships in beta.77

Stop email-based writers and revoke access derived from the legacy table. Apply the additive Drizzle migration for commerce_membership_accounts and commerce_membership_invoices including all unique indexes. Keep memberships as an archive. Resolve duplicate or absent legacy subscription IDs manually with provider evidence before assignment. Replace upsertMembership and setMembershipStatus with bindMembership followed by reconcileMembership. Replace email reads and listMemberships with scoped getMembership and operator-only queries over commerceMembershipAccounts. Historical status never grants access.

Bind once from trusted server configuration and authenticated customer identity. Use a single provider installation per provider account, one subscription per customer and plan, a fixed recurring price and a verified provider customer. Select the reader by trusted installation. Route only signed subscription notifications to the binding through reconcileMembershipEvent. Retry errors with a fresh lookup and reconcile periodically for missing webhooks. Provider scheduling and retries stay with the provider. Unexpected prices, overlapping invoices, and terminal subscription changes require review. Issue a new plan identity for a replacement contract after terminal cancellation.

```ts
const scope = { ownerKey, installationId, customerId, planId };
const membershipId = await bindMembership(
  db,
  {
    ...scope,
    provider: "stripe",
    subscriptionId,
    providerCustomerId,
    priceId,
    legacyEmail, // only for an explicitly verified legacy assignment
    allowance: 100,
    graceMs: 0,
    renewal: customerApprovedLimit,
  },
  stripe,
);
// Initialize a dedicated Billing 0.21 account for membershipId with zero
// period allowance and an earlier UTC seed before reconciling.
const services = {
  ...stripe,
  applyCredit: (id, cmd) => ledger.execute(cmd.membershipId, id, cmd),
};
await reconcileMembership(db, scope, services);
const { active, creditPending } = await getMembership(db, scope);
```

Authorize portal access only while active. Block period spending during creditPending and retry syncMembershipCredit with the same ledger. Omit allowance and applyCredit when credits are disabled. Paid periods grant once. Verified trials and fully discounted invoices grant time only. A failed renewal keeps access until paid-through plus optional graceMs (default zero, maximum 365 days). Grace never extends credits. A scheduled cancellation caps access at the verified cutoff. Immediate cancellation revokes remaining period funds. Reservations already made may settle. Purchased and promotional funds remain independent.

Run auditMemberships(db, { ownerKey }, services) for read-only provider comparison and pending delivery checks. Follow next with after. Keep findings private. Export only evidence to Doctor. Review unassigned legacy rows separately.

## Migrating plan changes in beta.78

Before starting **any** membership reconciliation workers, add commerce_membership_changes with its primary key, lookup index and unique installation/reference index from commerceDrizzleSchema. Keep the existing accounts and invoice history. Upgrade the credit writer to Billing 0.22 and the Stripe adapter to beta.21 first. Stop old writers during rollout.

Resolve scope from the authenticated customer and the installation. Resolve the target plan, provider price and full allowance from a server-owned catalog. Never let the browser specify credits, provider IDs, provider methods or tenant identity. Use the same installation-specific adapter for each step.

```ts
const quote = await previewMembershipChange(
  db,
  scope,
  {
    kind: "upgrade",
    planId: "pro",
    priceId: catalog.pro.priceId,
    allowance: 151,
    renewal: customerApprovedLimit,
  },
  stripe,
);
// Show planId, amount in minor units, currency, effectiveAt and expiresAt.
// In a separate authenticated confirmation handler, accept the approved quote.
const reference = await confirmMembershipChange(
  db,
  scope,
  quote,
  stripe,
  operator,
);
// After provider settlement, on a signed event or explicit fresh reconciliation
const result = await reconcileMembership(db, scope, {
  ...stripe,
  applyCredit: (id, command) =>
    ledger.execute(command.membershipId, id, command),
});
```

Quotes expire after five minutes or at the current period end, whichever comes first. Use the original changeId on retries. Stripe rechecks the upgrade preview at the same timestamp. It can still change between API calls. Serialize other changes to this subscription. A reference confirms submission only. Route signed events to reconcileMembershipEvent. Read result.planId for the verified plan and update subsequent scope lookups. The account ID stays fixed. Persist the account ID for recovery if credit delivery fails after the switch. Retry syncMembershipCredit using the new scope. Block period spending while creditPending.

A paid upgrade requires the exact new invoice, price pair, approved amount, currency, period and effective time. Unused balances, reservations and spending stay on the ledger. The increase equals the difference between full allowances multiplied by the remaining fraction of the period, rounded down. For example, a change from 100 to 151 halfway through adds 25. The next renewal uses 151.

For a downgrade pass kind "downgrade" with the lower recurring price and allowance. Display the next invoice amount and effective boundary. The current plan remains in force through the paid period. A failed renewal keeps existing grace without new credits. Verify the invoice against the approved schedule and plan using the beta.79 rules below.

If the provider response is lost, use reviewMembershipChange(db, scope, changeId, { ...stripe, applyCredit }) to inspect the live invoice or schedule without submitting again. Only an expired proposal with verified absence of a pending change can be withdrawn this way. Review an unfinished schedule in Stripe before releasing it. Use auditMemberships and Doctor 0.43 for redacted conflicts including uncertain submissions, overdue switches and pending credit delivery. Retain private history and clean up unused expired quotes according to your retention policy.

## Discounted plan changes and add-ons in beta.79

Use Commerce Stripe beta.24 with Commerce beta.80. Keep the beta.78 tables and Billing 0.22. Drain old workers, expire unused previews and review in-flight schedules before upgrading. Older base-price previews can omit tax or add-ons. Reconcile them privately. Apply the beta.80 schema changes below. Keep verified item mappings in server configuration per installation. See the [Stripe adapter guide](https://github.com/absolutejs/commerce-adapters/tree/main/stripe#discounted-memberships-and-add-ons-in-beta22).

Display the approved amount in minor units, currency, effective time and expiry. Where present, show membershipAmount, tax, exclusiveTax and discount. Tax includes both inclusive and exclusive amounts. Discounts already embedded in proration lines are reflected in the total and may have no separate discount amount. Preserve the complete quote including itemKey on confirmation. The key binds the item mapping, not customer identity. Authenticate each operation.

An immediate change requires the same verified proration. A fully discounted upgrade grants access without additional credits. Previously earned credits keep their expiry and can still be revoked on cancellation. On a scheduled downgrade the whole verified invoice can equal or fall below the approved amount. A higher amount or changed mapping requires review. Use the beta.80 renewal guard below before releasing a charge.

Only a paid membership line qualifies for an allowance. If a coupon covers the entire plan and a storage add-on costs 200, the customer keeps access but receives no fresh service credits. The next paid period uses the verified plan allowance. Use auditMemberships with Doctor to identify drift or a blocked transition.

## Guarding renewals in beta.80

**Breaking migration.** Use Commerce Stripe beta.25 and Commerce beta.81. Stop old membership writers. Add the nullable renewal_guard JSONB column on commerce_membership_accounts, the nullable operator JSONB column on commerce_membership_changes and the commerce_membership_collections table including both unique indexes from commerceDrizzleSchema. Preserve invoice history. Resolve in-flight plan changes and previous unpaid invoices before enrollment. Expire old quotes. No worker should use an old proposal to authorize a charge.

Save the customer's explicit approval for the recurring maximum in minor units and the lowercase currency. This approval is separate from the initial purchase or upgrade proration. Supply renewal on bindMembership and every target. Do not derive consent from past spending. For each existing account, run enrollMembershipRenewals(db, scope, renewal, stripe) with that approval. Existing access still follows its verified period, but unguarded memberships cannot reconcile new paid periods. Run enrollment again with identical scope and limit to recover a lost binding response. Inspect failed migrations privately. An incomplete enrollment does not prove Stripe has stopped collection.

Use one trusted adapter per installation. Remove competing invoice automation and verify in Stripe test mode before rollout. The guard covers future subscription invoices after enrollment. It cannot reverse charges or control earlier invoices, external manual changes or credit balances applied by Stripe. It does not guard the initial checkout payment.

### Schedule the worker

Run this server-side for each merchant on a frequent schedule, for example every minute. Finish every page, monitor elapsed time, alert on stalled runs and inspect blocked, change_pending or review findings privately. Polling is required even when webhooks are configured. Stripe can omit notifications while collection is paused.

```ts
const resolve = async (installationId, provider) => ({
  ...(await adapterFor(ownerKey, installationId, provider)),
  applyCredit: (id, cmd) => ledger.execute(cmd.membershipId, id, cmd),
});
let after;
do {
  const page = await runMembershipRenewals(
    db,
    { ownerKey, after, limit: 25 },
    resolve,
  );
  await recordPrivateFindings(page.findings);
  after = page.next ?? undefined;
} while (after);
```

New invoices stay in draft while the worker is offline. Commerce checks the full mapped invoice and period. It finalizes eligible drafts with automatic advancement off and checks the final amount again. A downgrade also uses the lower of the accepted renewal quote and the recurring maximum. Only that verified invoice is released for Stripe collection and retries. A release is not a payment. Only a live paid or fully discounted invoice can advance access. Continue signed event reconciliation. If an outage spans multiple billing cycles, review missed invoices directly before resuming. There is no automatic back-charge.

### Operator exceptions

An override applies once to the exact blocked snapshot. An increase during finalization requires another review. The recurring maximum stays unchanged. Use the authenticated operator, a nonempty reason and a server-owned authorization function that checks the tenant, customer, plan, action, invoice or change ID, amount and currency. Never take an authorization decision from the client. Confirm your authority to charge before granting an exception.

```ts
const operator = {
  operatorId: session.operatorId,
  reason: review.reason,
  authorize: (request) => policy.permits(session, request),
};
await processMembershipRenewal(db, scope, services, {
  ...operator,
  expected: reviewedBlockedSnapshot,
});
```

For an immediate upgrade, pass operator as the fifth argument of confirmMembershipChange. Commerce requires at least 24 hours before renewal and records a window for one change lasting up to two minutes or quote expiry. The adapter temporarily lifts the hold, attempts the approved change and restores the hold in finally. The scheduled worker restores expired windows before resuming processing. If a crash interrupts restoration the subscription may be unpaused until recovery. Alert on these windows and restore the hold in Stripe if workers are unavailable. Review ambiguous submissions using reviewMembershipChange. Do not blindly submit again. Downgrades keep the hold in place.

Use auditMemberships for read-only checks. Only the aggregate evidence belongs in Doctor. Enrollment gaps, open windows, blocked collections and provider drift require private investigation.

## Managed renewals in beta.81

Stop older workers and pair with Commerce Stripe beta.25. Apply the beta.80 guard migration and add commerce_renewal_workers from commerceDrizzleSchema, including the merchant primary key. Inspect previously released invoices that are still open and unattempted before cutover. Never issue a replacement charge to resolve an uncertain payment. The adapter enables invoice automation, rechecks the approved total and explicitly initiates the first off-session payment. Stripe manages subsequent retries according to the account settings.

Install @absolutejs/queue and run the following on a long-lived server per merchant. The scheduler receives the owner key as its tenant. Use opaque internal keys. Keep findings, installation credentials and errors on the server.

```ts
import { createWakeScheduler } from "@absolutejs/queue";
import {
  createMembershipRenewalWorker,
  auditRenewalWorker,
} from "@absolutejs/commerce/drizzle";

const worker = createMembershipRenewalWorker(db, {
  ownerKey,
  createWakeScheduler,
  resolve: resolveInstallationServices,
  onError: reportPrivateError,
  onComplete: (result) => {
    if (result.status === "complete" && result.reviews) alertOperations();
  },
});
worker.start();
// During shutdown
worker.drain();
await worker.stop();
```

For a platform cron job, call runRenewalSweep(db, {ownerKey, resolve}) once per minute instead. Resolve the original installation and provider into the same trusted services as runMembershipRenewals. Set bounded request timeouts. A sweep prioritizes expired holds, then saves progress after each page. The two-minute database lease excludes competing sweeps and fences stale checkpoints. A crash can replay an unfinished page. Keep provider and credit operations idempotent. Manual runMembershipRenewals calls bypass the sweep lease.

Monitor independently with auditRenewalWorker(db, ownerKey). Save only its aggregate return value and run `absolute doctor --commerce --evidence worker.json` within one minute using Doctor 0.44+. Missing progress for three minutes, expired leases, a sweep older than ten minutes, expired upgrade windows, overdue periods and unresolved reviews require investigation. A current upgrade window produces a warning. Worker health and auditMemberships cover separate concerns. Continue live provider reconciliation.

## Membership self-service in beta.82

Use Commerce Stripe beta.26 and apply the existing guarded renewal migrations. Create commerce_membership_actions with its primary key and account index from commerceDrizzleSchema. Older accounts need no invented consent. Restart all membership writers and workers on this version before accepting actions. Older writers cannot enforce a reserved customer action.

```ts
import {
  createMembershipSelfService,
  getMembershipUpgradeApproval,
  authorizeMembershipUpgrade,
} from "@absolutejs/commerce/drizzle";

const account = createMembershipSelfService(db, {
  identify: async () => verifiedMembershipScope(session),
  resolve: resolveInstallationServices,
  catalog: resolveAllowedTarget,
});
const summary = await account.summary();
```

The host supplies these three callbacks. Resolve ownerKey, installationId, verified customerId and current planId from the authenticated session and trusted records on every call. Authorize writes, enforce CSRF protection, validate and rate-limit requests, and require fresh authentication for sensitive actions. Keep the service on the server. Resolve the matching provider and Billing credit sink by installation. Resolve every allowed target from a trusted catalog including plan, provider price, direction, allowance and recurring maximum. Return safe error messages to clients. Keep private provider errors and action records server-side.

- **Card replacement.** Use [Stripe Payment Element](https://github.com/absolutejs/commerce-adapters/tree/main/stripe#embedded-membership-cards-in-beta26). Call beginCard with the current version and explicit consent. Return the short-lived setup to the authenticated client with Cache-Control no-store. Finish using only the action ID within 30 minutes. The server retrieves the saved SetupIntent. A failed renewal can still accept a replacement card.
- **Renewal limits.** Display the amount in minor units and currency. Pass the confirmed maximum, currency and summary.version to approveRenewal. Increases and decreases apply from the next unprocessed period. Existing blocked or reviewed invoices, plan transitions and currency changes require separate review. Keep the approval history for disputes.
- **Plans.** Call previewPlan with a catalog plan ID. Present the full quote and separate recurring maximum. Pass the exact returned object to approvePlan after consent. A downgrade schedules the next renewal. An upgrade returns awaiting_operator. Display summary.awaitingOperator and allow withdrawUpgrade(changeId) until submission. A new approval supersedes previous pending approvals. A plan submission is not proof of payment.
- **Operators.** On a separate privileged route, read getMembershipUpgradeApproval(db, scope) and call authorizeMembershipUpgrade(db, scope, changeId, services, operator) for that exact approved quote. Enforce the five-minute expiry from preview and the 24-hour lead time. Never construct operator credentials from customer input. Keep the renewal worker and signed event reconciliation active.
- **Cancellation.** Inspect summary.cancellationReview before showing controls. For invoice, explain that a payment is unresolved. For plan_change, explain that a plan change is pending. For review or pending, route to support or refresh after processing. A null result permits a request subject to fresh verification. Use cancellation({ version, mode: "period_end" }) or mode "resume" before expiry. For immediate loss of access, present an explicit no-refund confirmation and require cancellation({ version, mode: "now", confirmNoRefund: true }). No refund or proration is issued. Verify the result before changing entitlements.
- **Recovery.** Refresh summary after each mutation. For an interrupted card or cancellation write, retryPending(summary.pendingAction) resumes the exact reserved action. Investigate persistent failures privately. A pending action blocks conflicting collection until verified. Keep credit delivery idempotent and watch Doctor for reviews.
