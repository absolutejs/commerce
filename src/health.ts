/**
 * `@absolutejs/commerce/health` — the health checks of commerce, for
 * `@absolutejs/health`. Each check is described, so a status page can import
 * it: what it is called, what a failure means, and whether the public sees it.
 * `commerce_checkout` is public; the rest are for the team.
 *
 *   const checker = createHealthChecker({ checks: createCommerceHealthChecks() });
 *
 * Commerce records the providers it is handed (`paymentFor`, `providerFor`,
 * catalog providers, renewal services) by itself; wrap the ones the app calls
 * directly with `watchCommerceProvider`. Quiet is never broken. No message
 * holds an order, customer, amount, address or provider id.
 */
import type {
  CheckResult,
  HealthCheckDefinition,
  HealthDescription,
  HealthStatus,
} from "@absolutejs/health";
import {
  commerceCounts,
  commerceHealthEvents,
  commerceKeyProvider,
  type CommerceFailureKind,
  type CommerceHealthEvent,
  type CommerceHealthSeries,
} from "./healthLog";

export {
  clearCommerceHealthLog,
  commerceProviderKey,
  watchCommerceProvider,
  type CommerceFailureHint,
  type CommerceFailureKind,
  type CommerceHealthEvent,
  type CommerceProviderKind,
} from "./healthLog";

export type CommerceHealthCheckName =
  | "commerce_checkout"
  | "commerce_payments"
  | "commerce_webhooks"
  | "commerce_fulfillment"
  | "commerce_catalog"
  | "commerce_inventory"
  | "commerce_renewals"
  | "commerce_email"
  | "commerce_shipping"
  | "commerce_terminal";

/** What `auditRenewalWorker` from `@absolutejs/commerce/drizzle` returns. */
export type CommerceRenewalAudit = {
  expired: number;
  incomplete: boolean;
  overdue: number;
  stalled: boolean;
};

/** A row of `listCatalogSyncSources` from `@absolutejs/commerce/drizzle`. */
export type CommerceCatalogSourceState = {
  last_synced_at: Date | null;
  status: string;
  sync_lease_expires_at: Date | null;
};

export type CommerceHealthOptions = {
  /** Suggested status page heading, for checks you make public. */
  group?: string;
  /** The window failures are counted over. Default 15 min. */
  windowMs?: number;
  /** Failures in a row, with no success between, that fail a check. Default 3.
   *  A refused key, or webhooks whose signatures never match, fail at once. */
  failAfter?: number;
  /** Read each merchant's renewal worker from the database, so a stalled
   *  sweep in any process shows: `{ ownerKeys, audit: (key) =>
   *  auditRenewalWorker(db, key) }`. */
  renewals?: {
    audit: (ownerKey: string) => Promise<CommerceRenewalAudit>;
    ownerKeys: readonly string[];
  };
  /** Read catalog sources from the database: `{ sources: () =>
   *  listCatalogSyncSources(db) }`. With `staleAfterMs`, a source not synced
   *  for that long warns. */
  catalog?: {
    sources: () => Promise<readonly CommerceCatalogSourceState[]>;
    staleAfterMs?: number;
  };
  /** After the checks are created, how long a failing check passes (with
   *  `observed.wouldBe`). Default 2 min. */
  graceMs?: number;
  /** Leave out checks for parts the app doesn't use. */
  exclude?: readonly CommerceHealthCheckName[];
  /** Per check: change its title, impact, audience, group or summary. */
  describe?: Partial<
    Record<CommerceHealthCheckName, Partial<HealthDescription>>
  >;
  /** Clock, for tests. */
  now?: () => number;
};

const SOURCE = "@absolutejs/commerce";
const MINUTE = 60_000;
const DEFAULT_WINDOW_MS = 15 * MINUTE;
const DEFAULT_GRACE_MS = 2 * MINUTE;
const DEFAULT_FAIL_AFTER = 3;
/* Half of them failing is broken, even when others get through. */
const BROKEN_SHARE = 0.5;
const ATTEMPTS_TO_JUDGE = 5;

/* These stay until something changes, so one is enough. */
const LASTING: readonly CommerceHealthEvent["kind"][] = [
  "allowance",
  "credentials",
];
const REASONS: Partial<Record<CommerceFailureKind, string>> = {
  allowance: ": the provider account's balance, credit or quota is used up",
  busy: ": the provider is rate limiting the calls",
  credentials: ": the provider refuses the key",
  down: ": the provider can't be reached",
  invalid: ": the provider's answers can't be read",
  rejected: ": the provider refuses what is sent",
  signature: ": the signatures don't match the signing secret",
  timeout: ": the provider doesn't answer in time",
};

const verdict = (
  status: HealthStatus,
  message: string,
  observed?: Record<string, unknown>,
): CheckResult => ({ message, status, ...(observed && { observed }) });

const failuresInRow = (events: readonly CommerceHealthEvent[]) =>
  events.slice(events.findLastIndex((event) => event.ok) + 1);

const plural = (count: number, one: string, many: string) =>
  `${count} ${count === 1 ? one : many}`;
const times = (count: number) => plural(count, "time", "times");

const reason = (events: readonly CommerceHealthEvent[]) => {
  const [first] = events;
  return first &&
    first.kind !== "success" &&
    events.every((event) => event.kind === first.kind)
    ? (REASONS[first.kind] ?? "")
    : "";
};

/* For what people can do without: it never takes the status page down. */
const atMostWarn = (result: CheckResult): CheckResult =>
  result.status === "fail" ? { ...result, status: "warn" } : result;

export const createCommerceHealthChecks = (
  options: CommerceHealthOptions = {},
) => {
  const now = options.now ?? Date.now;
  const createdAt = now();
  const windowMs = options.windowMs ?? DEFAULT_WINDOW_MS;
  const failAfter = options.failAfter ?? DEFAULT_FAIL_AFTER;
  const graceMs = options.graceMs ?? DEFAULT_GRACE_MS;
  const excluded = new Set(options.exclude ?? []);
  const inWindow = `in the last ${Math.round(windowMs / MINUTE)} min`;

  const graced = (result: CheckResult): CheckResult =>
    result.status !== "pass" && now() - createdAt < graceMs
      ? verdict("pass", `Starting: ${result.message}`, {
          ...result.observed,
          wouldBe: result.status,
        })
      : result;

  const checks: HealthCheckDefinition[] = [];
  const add = (
    name: CommerceHealthCheckName,
    description: Omit<HealthDescription, "impact"> &
      Partial<Pick<HealthDescription, "impact">>,
    check: () => CheckResult | Promise<CheckResult>,
  ) => {
    if (excluded.has(name)) return;
    const audience =
      options.describe?.[name]?.audience ?? description.audience ?? "team";
    checks.push({
      check: async () => graced(await check()),
      describe: {
        impact: "degraded",
        ...(options.group && audience === "public" && { group: options.group }),
        ...description,
        ...options.describe?.[name],
        audience,
        source: SOURCE,
      },
      kind: "readiness",
      name,
    });
  };

  /* Each part is judged by itself, so one that always fails can't hide behind
   * the others. */
  const judge = (
    series: CommerceHealthSeries,
    words: { failed: string; working: string },
    settings: { share?: number } = {},
  ) => {
    const since = now() - windowMs;
    const tolerated = settings.share ?? 0;
    const events = commerceHealthEvents(series).filter(
      (event) => event.at >= since,
    );
    const byPart = Map.groupBy(events, (event) => event.key);
    const parts = [...byPart].map(([key, own]) => {
      const counts = commerceCounts(series, key, since);
      return {
        counts,
        failures: own.filter((event) => !event.ok),
        key,
        row: failuresInRow(own),
        share: counts.failed / Math.max(1, counts.failed + counts.ok),
      };
    });
    const worst = parts.toSorted((a, b) => b.row.length - a.row.length);
    const observed = {
      failing: parts
        .filter((part) => part.failures.length > 0)
        .map((part) => part.key),
      failures: parts.reduce((sum, part) => sum + part.counts.failed, 0),
      failuresInRow: worst[0]?.row.length ?? 0,
      successes: parts.reduce((sum, part) => sum + part.counts.ok, 0),
      windowMs,
    };
    /* "Calling the payment provider failed (stripe)" when it has a name. */
    const failedFor = (key: string) => {
      const provider = commerceKeyProvider(key);
      return provider ? `${words.failed} (${provider})` : words.failed;
    };
    const stays = worst.find(({ row }) => {
      const last = row.at(-1);
      return last !== undefined && LASTING.includes(last.kind);
    });
    if (stays)
      return verdict(
        "fail",
        `${failedFor(stays.key)}${reason(stays.row.slice(-1))}`,
        observed,
      );
    const [longest] = worst;
    if (longest && longest.row.length >= failAfter)
      return verdict(
        "fail",
        `${failedFor(longest.key)} ${times(longest.row.length)} in a row${reason(longest.row)}`,
        observed,
      );
    const message = (part: (typeof parts)[number]) =>
      `${failedFor(part.key)} ${times(part.counts.failed)} ${inWindow}${reason(part.failures)}`;
    const broken = parts.find(
      ({ counts, share }) =>
        counts.failed + counts.ok >= ATTEMPTS_TO_JUDGE && share >= BROKEN_SHARE,
    );
    if (broken) return verdict("fail", message(broken), observed);
    const some = parts.find(
      ({ failures, share }) => failures.length > 0 && share >= tolerated,
    );
    if (some) return verdict("warn", message(some), observed);
    return verdict("pass", words.working, observed);
  };

  add(
    "commerce_checkout",
    {
      audience: "public",
      impact: "major_outage",
      summary:
        "Customers can't start paying: the payment provider won't open a checkout. A refused key fails at once.",
      title: "Checkout",
    },
    () =>
      judge("checkout", {
        failed: "Opening a checkout failed",
        working: "Checkouts open",
      }),
  );

  add(
    "commerce_payments",
    {
      impact: "partial_outage",
      summary:
        "Calls to the payment provider fail: refunds, dispute evidence, checkout lookups or webhook endpoints. A customer's card being declined is the provider working and doesn't count.",
      title: "Payment provider",
    },
    () =>
      judge("payments", {
        failed: "Calling the payment provider failed",
        working: "The payment provider answers",
      }),
  );

  add(
    "commerce_webhooks",
    {
      impact: "partial_outage",
      summary:
        "Payment events can't be verified or applied, so paid orders aren't marked paid. Signatures that never match mean the stored signing secret is wrong; a stray bad one is someone else's request and only counts when most do.",
      title: "Payment events",
    },
    () => {
      const since = now() - windowMs;
      const events = commerceHealthEvents("webhooks").filter(
        (event) => event.at >= since,
      );
      const verifying = events.filter((event) => event.key !== "process");
      const applying = events.filter((event) => event.key === "process");
      // A bad signature can be anyone's request; only none verifying is ours.
      const unverified = failuresInRow(verifying);
      const signaturesOnly = unverified.every(
        (event) => event.kind === "signature",
      );
      const otherVerifyFailures = verifying.filter(
        (event) => !event.ok && event.kind !== "signature",
      );
      const unapplied = failuresInRow(applying);
      const applyFailures = applying.filter((event) => !event.ok);
      const observed = {
        applied: applying.length - applyFailures.length,
        failedToApply: applyFailures.length,
        failedVerification: verifying.filter((event) => !event.ok).length,
        verified: verifying.filter((event) => event.ok).length,
        windowMs,
      };
      if (unverified.length >= failAfter)
        return verdict(
          "fail",
          `${unverified.length} payment events in a row failed verification${signaturesOnly ? ": the signatures don't match the signing secret" : reason(unverified)}`,
          observed,
        );
      if (unapplied.length >= failAfter)
        return verdict(
          "fail",
          `Applying a payment event failed ${times(unapplied.length)} in a row${reason(unapplied)}`,
          observed,
        );
      if (applyFailures.length > 0)
        return verdict(
          "warn",
          `Applying a payment event failed ${times(applyFailures.length)} ${inWindow}${reason(applyFailures)}`,
          observed,
        );
      if (otherVerifyFailures.length > 0)
        return verdict(
          "warn",
          `Verifying a payment event failed ${times(otherVerifyFailures.length)} ${inWindow}${reason(otherVerifyFailures)}`,
          observed,
        );
      return verdict(
        "pass",
        "Payment events are verified and applied",
        observed,
      );
    },
  );

  add(
    "commerce_fulfillment",
    {
      impact: "partial_outage",
      summary:
        "Orders can't be sent to the fulfillment provider or its state can't be read, so paid orders wait.",
      title: "Fulfillment provider",
    },
    () =>
      judge("fulfillment", {
        failed: "Calling the fulfillment provider failed",
        working: "The fulfillment provider answers",
      }),
  );

  add(
    "commerce_catalog",
    {
      summary:
        "Catalog syncs from the supplier fail, stop partway or stop running, so products and prices go stale. With `catalog.sources`, the state of every source in the database is read.",
      title: "Catalog sync",
    },
    async () => {
      const result = judge("catalog", {
        failed: "Syncing the catalog failed",
        working: "Catalog syncs work",
      });
      if (!options.catalog || result.status === "fail") return result;
      const at = now();
      const sources = await options.catalog.sources();
      const failing = sources.filter((source) => source.status === "error");
      const stuck = sources.filter(
        (source) =>
          source.status === "syncing" &&
          source.sync_lease_expires_at !== null &&
          source.sync_lease_expires_at.getTime() < at,
      );
      const { staleAfterMs } = options.catalog;
      const stale =
        staleAfterMs === undefined
          ? []
          : sources.filter(
              (source) =>
                source.status !== "archived" &&
                (source.last_synced_at === null ||
                  at - source.last_synced_at.getTime() > staleAfterMs),
            );
      const observed = {
        ...result.observed,
        failingSources: failing.length,
        sources: sources.length,
        staleSources: stale.length,
        stuckSources: stuck.length,
      };
      if (failing.length > 0)
        return verdict(
          "warn",
          `${plural(failing.length, "catalog source's", "catalog sources'")} last sync failed`,
          observed,
        );
      if (stuck.length > 0)
        return verdict(
          "warn",
          `${plural(stuck.length, "catalog sync", "catalog syncs")} stopped partway and never finished`,
          observed,
        );
      if (stale.length > 0)
        return verdict(
          "warn",
          `${plural(stale.length, "catalog source hasn't", "catalog sources haven't")} synced in over ${Math.round((staleAfterMs ?? 0) / 3_600_000)} h`,
          observed,
        );
      return { ...result, observed };
    },
  );

  add(
    "commerce_inventory",
    {
      summary:
        "Supplier stock can't be looked up or saved, so availability shown to customers goes stale.",
      title: "Supplier stock",
    },
    () =>
      judge("inventory", {
        failed: "Refreshing supplier stock failed",
        working: "Supplier stock refreshes",
      }),
  );

  add(
    "commerce_renewals",
    {
      impact: "partial_outage",
      summary:
        "Membership renewals aren't processed: the sweep fails or has stalled, or the payment provider can't be reached for them. With `renewals`, each merchant's worker is read from the database.",
      title: "Membership renewals",
    },
    async () => {
      const result = judge("renewals", {
        failed: "Renewing memberships failed",
        working: "Memberships renew",
      });
      if (!options.renewals || result.status === "fail") return result;
      const { audit, ownerKeys } = options.renewals;
      const audits = await Promise.all(ownerKeys.map((key) => audit(key)));
      const stalled = audits.filter((audit) => audit.stalled).length;
      const incomplete = audits.filter((audit) => audit.incomplete).length;
      const overdue = audits.reduce((sum, audit) => sum + audit.overdue, 0);
      const expired = audits.reduce((sum, audit) => sum + audit.expired, 0);
      const observed = {
        ...result.observed,
        expired,
        incomplete,
        merchants: audits.length,
        overdue,
        stalled,
      };
      if (stalled > 0)
        return verdict(
          "fail",
          `The renewal sweep has stalled for ${plural(stalled, "merchant", "merchants")}`,
          observed,
        );
      if (overdue > 0)
        return verdict(
          "warn",
          `${plural(overdue, "membership is", "memberships are")} more than 10 min past renewal`,
          observed,
        );
      if (incomplete > 0)
        return verdict(
          "warn",
          `The renewal sweep hasn't finished in 10 min for ${plural(incomplete, "merchant", "merchants")}`,
          observed,
        );
      if (expired > 0)
        return verdict(
          "warn",
          `${plural(expired, "renewal hold has", "renewal holds have")} expired and wait for recovery`,
          observed,
        );
      return { ...result, observed };
    },
  );

  add(
    "commerce_email",
    {
      summary:
        "Order emails can't be sent (wrap the email provider with `watchCommerceProvider`).",
      title: "Order emails",
    },
    () =>
      atMostWarn(
        judge("email", {
          failed: "Sending an order email failed",
          working: "Order emails send",
        }),
      ),
  );

  add(
    "commerce_shipping",
    {
      summary:
        "Shipping rates, labels or tracking can't be read from the carrier (wrap the shipping provider with `watchCommerceProvider`).",
      title: "Shipping carrier",
    },
    () =>
      judge("shipping", {
        failed: "Calling the shipping carrier failed",
        working: "The shipping carrier answers",
      }),
  );

  add(
    "commerce_terminal",
    {
      summary:
        "In-person card readers can't be reached or started (wrap the terminal provider with `watchCommerceProvider`).",
      title: "Card readers",
    },
    () =>
      judge("terminal", {
        failed: "Calling the card reader provider failed",
        working: "Card readers answer",
      }),
  );

  return checks;
};
