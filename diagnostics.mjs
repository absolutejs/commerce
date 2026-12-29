// Package-owned offline checks. Only static call metadata is inspected.
const targets = [
  { from: "@absolutejs/commerce", name: "evaluateSupplierStock" },
  { from: "@absolutejs/commerce", name: "inventoryObservation" },
  { from: "@absolutejs/commerce", name: "refreshSupplierInventory" },
  { from: "@absolutejs/commerce", name: "resolveStorefrontCart" },
];
function inspect(input, { absent, unknown }) {
  function commerce(r, c) {
    if (c.name === "inventoryObservation") {
      check(r, "source ID", c.argumentLiteral(0), text);
      check(r, "supplier SKU", c.argumentLiteral(1, "sku"), text);
      check(r, "availability", c.argumentLiteral(1, "available"), bool);
      check(
        r,
        "inventory quantity",
        c.argumentLiteral(1, "quantity"),
        (v) => v === null || integer(0, 2147483647)(v),
        true,
      );
      check(
        r,
        "inventory transport",
        c.argumentLiteral(1, "transport"),
        choice("api", "file", "manual"),
        true,
      );
      const at = c.argumentLiteral(1, "updatedAt"),
        received = c.argumentLiteral(2);
      if (at === unknown || received === unknown)
        r.pending.add("inventory timestamps");
      if (
        typeof at === "string" &&
        (!Number.isFinite(Date.parse(at)) ||
          (typeof received === "string" &&
            Date.parse(at) > Date.parse(received)))
      )
        r.warnings.add("The supplier timestamp will be discarded");
      return;
    }
    if (c.name === "resolveStorefrontCart") return cart(r, c);
    if (!r.object("$self")) return;
    if (c.name === "evaluateSupplierStock") {
      field(r, "quantity", integer());
      field(r, "saleEnabled", bool);
      field(r, "policy.uncertain", choice("block", "allow-review"));
      field(r, "policy.maxAgeMs", positive, true);
      if (r.get("saleEnabled") === true && r.get("policy.maxAgeMs") === absent)
        r.warnings.add(
          "Set a stock freshness window before treating supplier inventory as available",
        );
      return;
    }
    r.text("sourceId");
    r.callback("persist");
    r.callback("progress", true);
    field(r, "concurrency", integer(1, 16), true);
    if (r.object("provider")) {
      const fns = [
        "getInventory",
        "getProductInventory",
        "getCatalogInventory",
      ].map((k) => c.callback?.("provider." + k));
      if (fns.includes(false)) r.errors.add("Use inventory callbacks");
      if (!fns.includes(true)) {
        if (fns.includes(unknown)) r.pending.add("inventory callbacks");
        else r.errors.add("Supply a catalog, product or SKU inventory lookup");
      }
    }
    for (const p of list(r, c, "products") ?? []) {
      check(r, "product external ID", p.literal("externalId"), text);
      const skus = p.items?.("skus");
      if (!skus) {
        if (p.literal("skus") === unknown) r.pending.add("product SKUs");
        else r.errors.add("Supply product SKUs");
      }
      for (const sku of skus ?? []) check(r, "SKU", sku.literal("$self"), text);
    }
  }
  function check(r, key, v, valid, optional = false) {
    if (v === unknown) r.pending.add(key);
    else if (!(optional && v === absent) && !valid(v))
      r.errors.add("Invalid " + key);
  }
  const text = (v) => typeof v === "string" && !!v.trim();
  const bool = (v) => typeof v === "boolean";
  const integer =
    (min = 1, max = Number.MAX_SAFE_INTEGER) =>
    (v) =>
      typeof v === "number" && Number.isSafeInteger(v) && v >= min && v <= max;
  const choice =
    (...names) =>
    (v) =>
      typeof v === "string" && names.includes(v);
  function cart(r, c) {
    if (c.invalidOptions) r.errors.add("Supply a storefront object");
    const count = c.argumentArrayLength?.(1);
    if (count !== undefined && (count === 0 || count > 100)) {
      r.errors.add("Use 1 to 100 cart lines");
      return;
    }
    const input = c.argumentMembers?.(1, "$self", "list");
    const items = list(r, c, "listings");
    field(r, "catalog.status", choice("active"));
    field(r, "catalog.currency", text);
    if (!input) {
      if (
        c.argumentLiteral(1) === unknown &&
        !c.argumentMembers?.(1, "$self", "registry")
      )
        r.pending.add("cart lines");
      else r.errors.add("Supply a cart line array");
      return;
    }
    const demand = new Map();
    let total = 0;
    for (const line of input) {
      const get = line.literal,
        id = get("variantId"),
        quantity = get("quantity");
      check(r, "listing ID", get("listingId"), text);
      check(r, "variant ID", id, text);
      check(r, "quantity (1 to 1000)", quantity, integer(1, 1000));
      const entry = findBy(r, items, "listing.id", get("listingId"), "listing");
      if (!entry) continue;
      check(
        r,
        "listing status",
        entry.literal("listing.status"),
        choice("active"),
      );
      const variants = entry.items?.("variants");
      if (!variants) {
        if (entry.literal("variants") === unknown) r.pending.add("variants");
        else r.errors.add("Supply listing variants");
      }
      const variant = findBy(r, variants, "id", id, "variant");
      if (!variant) continue;
      check(
        r,
        "variant availability",
        variant.literal("available"),
        (v) => v === true,
      );
      const inventory = variant.literal("inventoryPolicy");
      if (inventory === unknown) r.pending.add("inventory policy");
      if (
        inventory === "deny" &&
        typeof id === "string" &&
        typeof quantity === "number"
      ) {
        const count = (demand.get(id) ?? 0) + quantity;
        demand.set(id, count);
        check(
          r,
          "inventory for combined cart lines",
          variant.literal("inventoryQuantity"),
          integer(count),
        );
      }
      const base = entry.literal("listing.basePriceCents");
      const useVariant = base === absent || base === null;
      const price = useVariant ? variant.literal("priceCents") : base;
      check(r, "unit price in cents", price, integer(0));
      if (useVariant) {
        const currency = variant.literal("currency"),
          expected = r.get("catalog.currency");
        check(r, "variant currency", currency, text);
        if (
          typeof currency === "string" &&
          typeof expected === "string" &&
          currency.toUpperCase() !== expected.toUpperCase()
        )
          r.errors.add("Match variant currency to the catalog");
      }
      if (typeof price === "number" && typeof quantity === "number") {
        total += price * quantity;
        if (!Number.isSafeInteger(total))
          r.errors.add("Keep cart totals within safe integer cents");
      }
    }
  }
  function list(r, c, key) {
    const items = c.members?.(key, "list");
    if (!items) {
      if (
        r.get(key) === unknown &&
        !c.objectLiteral?.(key) &&
        c.callback?.(key) !== true
      )
        r.pending.add(key);
      else r.errors.add("Supply an array for " + key);
    }
    return items;
  }
  function field(r, key, valid, optional = false) {
    if (r.structured(key)) r.errors.add("Invalid " + key);
    else check(r, key, r.get(key), valid, optional);
  }
  function findBy(r, rows, key, id, label) {
    if (id === unknown || !rows) return;
    const match = rows.find((x) => x.literal(key) === id);
    if (!match) {
      if (rows.some((x) => x.literal(key) === unknown)) r.pending.add(label);
      else r.errors.add("Unknown " + label);
    }
    return match;
  }
  const positive = (v) => typeof v === "number" && Number.isFinite(v) && v > 0;
  commerce(input, input.call);
}
export default {
  contract: 1,
  check(context) {
    if (!context.reviewSource)
      return [
        {
          id: "source",
          label: "commerce diagnostics",
          status: "skip",
          detail: "Use Doctor 0.147.0 or later for package source checks.",
        },
      ];
    return context.reviewSource(targets, inspect);
  },
};
