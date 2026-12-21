import {
  recordCommerceFailure,
  recordCommerceSuccess,
  watchCommerceProvider,
} from "../healthLog";
import { and, eq, sql, gt, or, isNull, lte } from "drizzle-orm";
import {
  commerceRenewalWorkers as workers,
  commerceMembershipAccounts as accounts,
} from "./index";
import { runMembershipRenewals, processMembershipRenewal } from "./membership";
import type { CommerceDb } from "./queries";
import { auditLimit } from "./balanceAudit";

type Resolve = Parameters<typeof runMembershipRenewals>[2];
type Options = { ownerKey: string; resolve: Resolve; limit?: number };
const now = sql`clock_timestamp()`;
const expiry = sql`clock_timestamp()+interval '2 minutes'`;
const expiredWindow = () =>
  sql`(((${accounts.renewal_guard} #>> '{}')::jsonb)->'window'->>'until')::bigint <= extract(epoch from clock_timestamp())*1000`;

/** One fenced traversal per merchant. No transaction spans a Stripe call. */
export async function runRenewalSweep(db: CommerceDb, options: Options) {
  const limit = auditLimit(options),
    owner = options.ownerKey,
    token = crypto.randomUUID();
  const scope = eq(workers.owner_key, owner);
  await db.insert(workers).values({ owner_key: owner }).onConflictDoNothing();
  const [claim] = await db
    .update(workers)
    .set({ token, lease_until: expiry, last_progress: now })
    .where(and(scope, or(isNull(workers.token), lte(workers.lease_until, now))))
    .returning();
  if (!claim) return { status: "busy" } as const;
  const held = and(
    scope,
    eq(workers.token, token),
    gt(workers.lease_until, now),
  );
  async function renew() {
    const [active] = await db
      .update(workers)
      .set({ last_progress: now, lease_until: expiry })
      .where(held)
      .returning({ id: workers.token });
    if (!active) throw Error("Renewal lease expired");
  }
  const resolve: Resolve = async (id, provider) => {
    await renew();
    const service = watchCommerceProvider(
      "renewals",
      await options.resolve(id, provider),
    );
    return {
      readSubscription: (...args) => service.readSubscription(...args),
      applyCredit: service.applyCredit?.bind(service),
      inspectRenewal: (...args) => service.inspectRenewal(...args),
      armRenewals: (...args) => service.armRenewals(...args),
      restoreRenewals: async (...args) => {
        await renew();
        return service.restoreRenewals(...args);
      },
      advanceRenewal: async (...args) => {
        await renew();
        return service.advanceRenewal(...args);
      },
    };
  };
  let after = claim.after_account_id ?? undefined,
    reviews = claim.pending_reviews,
    processed = 0;
  try {
    // Recover expired holds ahead of a resumed cursor, including earlier pages.
    const urgent = await db
      .select()
      .from(accounts)
      .where(and(eq(accounts.owner_key, owner), expiredWindow()))
      .orderBy(accounts.id)
      .limit(50);
    for (const a of urgent) {
      try {
        await processMembershipRenewal(
          db,
          {
            ownerKey: owner,
            installationId: a.installation_id,
            customerId: a.customer_id,
            planId: a.plan_id,
          },
          await resolve(a.installation_id, a.provider),
        );
      } catch (error) {
        // Held for review, as before; recorded so a provider outage shows.
        recordCommerceFailure("renewals", "account", error);
        reviews++;
      }
    }
    for (;;) {
      await renew();
      const { findings, next } = await runMembershipRenewals(
        db,
        { ownerKey: owner, limit, after },
        resolve,
      );
      processed += findings.length;
      reviews += findings.filter(
        (f) =>
          f.status === "review" ||
          f.status === "blocked" ||
          f.status === "change_pending",
      ).length;
      const [progress] = await db
        .update(workers)
        .set({
          after_account_id: next,
          last_progress: now,
          ...(next
            ? { pending_reviews: reviews, lease_until: expiry }
            : {
                token: null,
                lease_until: null,
                last_complete: now,
                last_reviews: reviews,
                pending_reviews: 0,
              }),
        })
        .where(held)
        .returning({ id: workers.owner_key });
      if (!progress) throw Error("Renewal lease expired");
      if (!next) {
        recordCommerceSuccess("renewals", "sweep");
        return { status: "complete", processed, reviews } as const;
      }
      after = next;
    }
  } catch (error) {
    await db
      .update(workers)
      .set({ token: null, lease_until: null })
      .where(and(scope, eq(workers.token, token)));
    recordCommerceFailure("renewals", "sweep", error);
    throw error;
  }
}

/** Inject @absolutejs/queue's createWakeScheduler so the adapter stays optional. */
export function createMembershipRenewalWorker<
  S extends { start: () => void; stop: () => Promise<void>; drain: () => void },
>(
  db: CommerceDb,
  options: Options & {
    createWakeScheduler: (config: {
      entries: { id: string; tenant: string; every: number }[];
      catchUp: "once";
      wake: () => Promise<void>;
      onError: (error: unknown) => void;
    }) => S;
    onError: (error: unknown) => void;
    onComplete?: (result: Awaited<ReturnType<typeof runRenewalSweep>>) => void;
  },
) {
  auditLimit(options);
  return options.createWakeScheduler({
    entries: [
      { id: "membership-renewals", tenant: options.ownerKey, every: 60000 },
    ],
    catchUp: "once",
    onError: options.onError,
    wake: async () => {
      const result = await runRenewalSweep(db, options);
      options.onComplete?.(result);
    },
  });
}

export async function auditRenewalWorker(db: CommerceDb, ownerKey: string) {
  auditLimit({ ownerKey });
  const [worker] = await db
    .select({
      stale: sql<boolean>`coalesce(${workers.last_progress} < clock_timestamp()-interval '3 minutes',true) or (${workers.token} is not null and ${workers.lease_until}<=clock_timestamp())`,
      incomplete: sql<boolean>`coalesce(${workers.last_complete}<clock_timestamp()-interval '10 minutes',true)`,
      reviews: workers.last_reviews,
      pending: workers.pending_reviews,
    })
    .from(workers)
    .where(eq(workers.owner_key, ownerKey));
  const [stats] = await db
    .select({
      windows: sql<number>`count(*) filter(where ((${accounts.renewal_guard} #>> '{}')::jsonb)->'window' is not null)::int`,
      expired: sql<number>`count(*) filter(where ${expiredWindow()})::int`,
      overdue: sql<number>`count(*) filter(where (((${accounts.state} #>> '{}')::jsonb)->>'status') is distinct from 'cancelled' and coalesce(greatest((((${accounts.renewal_guard} #>> '{}')::jsonb)->>'from')::bigint,(((${accounts.state} #>> '{}')::jsonb)->>'end')::bigint),0) < extract(epoch from clock_timestamp())*1000-600000)::int`,
    })
    .from(accounts)
    .where(eq(accounts.owner_key, ownerKey));
  if (!stats) throw Error("No renewal statistics");
  return {
    contract: 1,
    package: "@absolutejs/commerce",
    kind: "renewal-worker",
    observedAt: Date.now(),
    stalled: !worker || worker.stale,
    incomplete: !worker || worker.incomplete,
    reviews: (worker?.reviews ?? 0) + (worker?.pending ?? 0),
    ...stats,
  } as const;
}
