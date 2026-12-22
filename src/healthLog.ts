// What commerce saw while it ran, for the checks in
// `@absolutejs/commerce/health`: calls to payment, fulfillment, catalog,
// renewal, email, shipping and terminal providers, webhook verification and
// processing, catalog syncs, inventory refreshes and renewal sweeps.
//
// The log is per process and lives on `globalThis` under a registered symbol,
// so every bundled entry point shares one log. Only method and job names are
// kept: never an order, customer, amount, address or provider id.

export type CommerceHealthSeries =
  | "catalog"
  | "checkout"
  | "email"
  | "fulfillment"
  | "inventory"
  | "payments"
  | "renewals"
  | "shipping"
  | "terminal"
  | "webhooks";

export type CommerceFailureKind =
  | "allowance"
  | "busy"
  | "credentials"
  | "down"
  | "error"
  | "invalid"
  | "rejected"
  | "signature"
  | "timeout";

export type CommerceHealthEvent = {
  at: number;
  key: string;
  kind: CommerceFailureKind | "success";
  ok: boolean;
};

export type CommerceHealthCounts = { failed: number; ok: number };

type CommerceHealthLog = {
  counts: Map<string, Map<number, CommerceHealthCounts>>;
  lastSuccess: Map<string, number>;
  series: Map<CommerceHealthSeries, CommerceHealthEvent[]>;
};

const MINUTE = 60_000;
const RETENTION_MS = 60 * MINUTE;
const MAX_EVENTS = 500;
const MAX_KEYS = 1_000;
const SUCCESS_SPACING_MS = 1_000;
const STATE = Symbol.for("@absolutejs/commerce/health-log");

const isLog = (value: unknown): value is CommerceHealthLog =>
  value instanceof Object &&
  Reflect.get(value, "series") instanceof Map &&
  Reflect.get(value, "lastSuccess") instanceof Map;

const sharedLog = () => {
  const existing: unknown = Reflect.get(globalThis, STATE);
  if (isLog(existing)) return existing;
  const fresh: CommerceHealthLog = {
    counts: new Map(),
    lastSuccess: new Map(),
    series: new Map(),
  };
  Reflect.set(globalThis, STATE, fresh);
  return fresh;
};

const log = sharedLog();

const capped = <Key>(entries: {
  size: number;
  delete: (key: Key) => boolean;
  keys: () => Iterable<Key>;
}) => {
  for (const key of entries.keys()) {
    if (entries.size <= MAX_KEYS) return;
    entries.delete(key);
  }
};

const count = (
  name: string,
  added: Partial<CommerceHealthCounts>,
  when: number,
) => {
  let minutes = log.counts.get(name);
  if (!minutes) {
    minutes = new Map();
    log.counts.set(name, minutes);
    capped(log.counts);
  }
  const minute = Math.floor(when / MINUTE) * MINUTE;
  let counts = minutes.get(minute);
  if (!counts) {
    counts = { failed: 0, ok: 0 };
    minutes.set(minute, counts);
    for (const at of minutes.keys())
      if (at < when - RETENTION_MS) minutes.delete(at);
  }
  counts.failed += added.failed ?? 0;
  counts.ok += added.ok ?? 0;
};

const append = (series: CommerceHealthSeries, event: CommerceHealthEvent) => {
  const events = log.series.get(series) ?? [];
  events.push(event);
  if (events.length >= MAX_EVENTS * 2) events.splice(0, MAX_EVENTS);
  log.series.set(series, events);
};

/** Success events are spaced a second apart, but the first one after a failure
 *  is always kept: "in a row" must mean nothing worked in between. */
export const recordCommerceSuccess = (
  series: CommerceHealthSeries,
  key: string,
  when = Date.now(),
) => {
  const name = `${series}:${key}`;
  count(name, { ok: 1 }, when);
  const last = log.lastSuccess.get(name);
  if (last !== undefined && when - last < SUCCESS_SPACING_MS) return;
  log.lastSuccess.set(name, when);
  capped(log.lastSuccess);
  append(series, { at: when, key, kind: "success", ok: true });
};

export const recordCommerceProblem = (
  series: CommerceHealthSeries,
  key: string,
  kind: CommerceFailureKind,
  when = Date.now(),
) => {
  const name = `${series}:${key}`;
  count(name, { failed: 1 }, when);
  log.lastSuccess.delete(name);
  append(series, { at: when, key, kind, ok: false });
};

const read = (value: unknown, name: string): unknown =>
  value instanceof Object ? Reflect.get(value, name) : undefined;

const MAX_CAUSES = 5;
const causesOf = (error: unknown) => {
  const chain: unknown[] = [];
  for (
    let link = error;
    link instanceof Object &&
    chain.length < MAX_CAUSES &&
    !chain.includes(link);
    link = read(link, "cause") ?? read(link, "detail")
  )
    chain.push(link);
  return chain;
};

const FAILURE_KINDS: readonly string[] = [
  "allowance",
  "busy",
  "credentials",
  "declined",
  "down",
  "error",
  "invalid",
  "rejected",
  "signature",
  "timeout",
];

const isFailureHint = (
  value: unknown,
): value is CommerceFailureKind | "declined" =>
  typeof value === "string" && FAILURE_KINDS.includes(value);

/** What an adapter says its failure means, on the error itself: a plain
 *  `commerceFailure` property (a kind, or "declined" for a customer's card or
 *  account being refused, which is the provider working). */
export type CommerceFailureHint = {
  commerceFailure?: CommerceFailureKind | "declined";
};

const kindOf = (error: unknown): CommerceFailureKind | "declined" => {
  const hint = read(error, "commerceFailure");
  if (isFailureHint(hint)) return hint;
  // stripe-node names its errors by `type`, not `name`.
  const text = ["name", "type", "code", "message"]
    .map((name) => read(error, name))
    .filter((part) => typeof part === "string")
    .join(" ");
  const status = Number(read(error, "status") ?? read(error, "statusCode"));
  // A customer's card being declined is the provider working.
  if (
    /StripeCardError|card_declined|insufficient_funds|expired_card|incorrect_cvc|do not honor/iu.test(
      text,
    )
  )
    return "declined";
  if (
    /SignatureVerification|signature|webhook_signature|No signatures found/iu.test(
      text,
    )
  )
    return "signature";
  if (/StripeAuthenticationError|StripePermissionError|api.?key/iu.test(text))
    return "credentials";
  if (/StripeRateLimitError|lock_timeout/iu.test(text)) return "busy";
  if (/StripeConnectionError|StripeAPIError/iu.test(text)) return "down";
  if (
    /SyntaxError|Unexpected token|is not valid JSON|Unexpected end of JSON/iu.test(
      text,
    )
  )
    return "invalid";
  if (/StripeInvalidRequestError|StripeIdempotencyError/iu.test(text))
    return "rejected";
  if (
    status === 402 ||
    /insufficient[ _](?:balance|credit|quota)|quota[ _]exceeded|payment required|out of credit/iu.test(
      text,
    )
  )
    return "allowance";
  if (
    status === 401 ||
    status === 403 ||
    /unauthori[sz]ed|access.?denied|forbidden|permission denied|invalid token/iu.test(
      text,
    )
  )
    return "credentials";
  if (
    status === 429 ||
    /rate.?limit|throttl|slow.?down|too many requests/iu.test(text)
  )
    return "busy";
  if (
    status === 408 ||
    status === 504 ||
    /TimeoutError|ETIMEDOUT|timed? ?out/iu.test(text)
  )
    return "timeout";
  if (
    (status >= 500 && status < 600) ||
    /ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|EPIPE|fetch failed|unable to connect/iu.test(
      text,
    )
  )
    return "down";
  if (status >= 400 && status < 500) return "rejected";
  return "error";
};

/** The first cause that says more than "it failed". */
export const commerceFailureKind = (
  error: unknown,
): CommerceFailureKind | "declined" =>
  causesOf(error)
    .map(kindOf)
    .find((kind) => kind !== "error") ?? "error";

export const recordCommerceFailure = (
  series: CommerceHealthSeries,
  key: string,
  error: unknown,
) => {
  const kind = commerceFailureKind(error);
  if (kind === "declined") recordCommerceSuccess(series, key);
  else recordCommerceProblem(series, key, kind);
};

/** Run something and record how it went. */
export const watchCommerce = async <Result>(
  series: CommerceHealthSeries,
  key: string,
  run: () => Promise<Result> | Result,
): Promise<Result> => {
  try {
    const result = await run();
    recordCommerceSuccess(series, key);
    return result;
  } catch (error) {
    recordCommerceFailure(series, key, error);
    throw error;
  }
};

export const commerceCounts = (
  series: CommerceHealthSeries,
  key: string,
  since: number,
) => {
  const total: CommerceHealthCounts = { failed: 0, ok: 0 };
  for (const [minute, counts] of log.counts.get(`${series}:${key}`) ?? []) {
    if (minute + MINUTE <= since) continue;
    total.failed += counts.failed;
    total.ok += counts.ok;
  }
  return total;
};

export const commerceHealthEvents = (series: CommerceHealthSeries) => {
  const oldest = Date.now() - RETENTION_MS;
  return (log.series.get(series) ?? []).filter((event) => event.at >= oldest);
};

/** Forget everything recorded, for tests. */
export const clearCommerceHealthLog = () => {
  log.counts.clear();
  log.lastSuccess.clear();
  log.series.clear();
};

const WATCHED = Symbol.for("@absolutejs/commerce/watched");

export type CommerceProviderKind =
  | "catalog"
  | "email"
  | "fulfillment"
  | "payments"
  | "renewals"
  | "shipping"
  | "terminal";

/* Calls that are their own concern: a customer can't pay without a checkout,
 * and webhooks are judged apart because bad signatures come from outside. */
const seriesOf = (
  kind: CommerceProviderKind,
  method: string,
): CommerceHealthSeries => {
  if (kind === "payments" && method === "createCheckout") return "checkout";
  // Payment events, subscription ones included; a fulfillment provider's
  // parseWebhook stays with its own kind.
  if (/^verify(?:Event|Webhook|SubscriptionEvent)$/u.test(method))
    return "webhooks";
  if (kind === "catalog" && /inventory/iu.test(method)) return "inventory";
  return kind;
};

const isThenable = (value: unknown): value is PromiseLike<unknown> =>
  value instanceof Object && typeof Reflect.get(value, "then") === "function";

/**
 * Record every call to a provider for `@absolutejs/commerce/health`: commerce
 * does this itself wherever it is handed one (`paymentFor`, `providerFor`, a
 * catalog provider, a renewal service), and an app or adapter can wrap the
 * providers it calls directly. Methods run on the provider itself, so private
 * fields keep working; wrapping twice records once.
 */
/* A provider names itself with `name` (catalog providers already carry
 * `provider`, terminals `id`), so each one is judged by itself. */
const providerName = (provider: object) => {
  for (const field of ["name", "provider", "id"]) {
    const value: unknown = Reflect.get(provider, field);
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return undefined;
};

/** The key a provider's method is recorded under: `stripe/createCheckout`
 *  when the provider has a name, the method alone when it doesn't. */
export const commerceProviderKey = (method: string, provider?: string) =>
  provider ? `${provider}/${method}` : method;

/** The provider a recorded key names, if any. */
export const commerceKeyProvider = (key: string) => {
  const at = key.indexOf("/");
  return at > 0 ? key.slice(0, at) : undefined;
};

export const watchCommerceProvider = <Provider extends object>(
  kind: CommerceProviderKind,
  provider: Provider,
): Provider => {
  if (Reflect.get(provider, WATCHED) === true) return provider;
  const name = providerName(provider);
  return new Proxy(provider, {
    get: (target, property) => {
      if (property === WATCHED) return true;
      const value: unknown = Reflect.get(target, property, target);
      if (typeof value !== "function" || typeof property !== "string")
        return value;
      const series = seriesOf(kind, property);
      const key = commerceProviderKey(property, name);
      return (...args: unknown[]) => {
        let result: unknown;
        try {
          result = Reflect.apply(value, target, args);
        } catch (error) {
          recordCommerceFailure(series, key, error);
          throw error;
        }
        if (!isThenable(result)) {
          recordCommerceSuccess(series, key);
          return result;
        }
        return Promise.resolve(result).then(
          (resolved) => {
            recordCommerceSuccess(series, key);
            return resolved;
          },
          (error: unknown) => {
            recordCommerceFailure(series, key, error);
            throw error;
          },
        );
      };
    },
  });
};
