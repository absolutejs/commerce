import { watchCommerceProvider } from "../healthLog";
import { exposure, undisputed } from "./storefrontDisputes";
import type {
  FulfillmentOrder,
  FulfillmentOrderRequest,
  FulfillmentProvider,
} from "../core/fulfillment";
import {
  and,
  asc,
  eq,
  gt,
  inArray,
  isNull,
  lte,
  ne,
  or,
  sql,
} from "drizzle-orm";
import type { CommerceDb } from "./queries";
import {
  commerceFulfillmentAccounts,
  commerceStorefrontFulfillmentJobs,
  commerceStorefrontOrders,
} from "./index";
import { emitStorefrontOrderEvent } from "./storefrontOrders";

const DEFAULT_LEASE_MS = 60_000;
const DEFAULT_RECONCILE_MS = 60_000;
const DEFAULT_CYCLE_LIMIT = 10;

export type StorefrontFulfillmentInstallation = {
  config: Record<string, unknown>;
  created_at: Date;
  id: string;
  label: string;
  owner_key: string | null;
  provider: string;
  secret_alias: string | null;
  status: string;
  updated_at: Date;
};

export type StorefrontFulfillmentJob = {
  attempts: number;
  completed_at: Date | null;
  created_at: Date;
  id: string;
  installation_id: string | null;
  last_attempt_at: Date | null;
  last_error: string | null;
  lease_expires_at: Date | null;
  next_attempt_at: Date | null;
  order_id: string;
  payload: Record<string, unknown>;
  provider_order_id: string | null;
  request: FulfillmentOrderRequest | null;
  result: FulfillmentOrder | null;
  status: string;
  updated_at: Date;
  worker_id: string | null;
};

export type StorefrontFulfillmentFleetJob = {
  job: StorefrontFulfillmentJob;
  ownerKey: string;
};

export type StorefrontFulfillmentOrder = {
  amount_cents: number;
  catalog_id: string;
  created_at: Date;
  currency: string;
  customer_email: string | null;
  customer_name: string | null;
  id: string;
  installation_id: string;
  intent_id: string;
  lines: Array<Record<string, unknown>>;
  owner_key: string;
  provider_session_id: string;
  shipping: Record<string, unknown> | null;
  status: string;
  updated_at: Date;
};

export class StorefrontFulfillmentError extends Error {
  constructor(
    readonly code:
      | "credential_unavailable"
      | "fulfillment_disabled"
      | "installation_disabled"
      | "installation_not_found"
      | "job_not_found"
      | "job_not_retryable"
      | "stale_job"
      | "provider_mismatch"
      | "order_invalid",
  ) {
    super(`Storefront fulfillment failed (${code})`);
    this.name = "StorefrontFulfillmentError";
  }
}

const errorMessage = (error: unknown) =>
  error instanceof Error ? error.message : "Unknown fulfillment failure";

export const createStorefrontFulfillmentService = (options: {
  credentialAvailable: (ownerKey: string, alias: string) => Promise<boolean>;
  db: CommerceDb;
  enabled?: boolean;
  allowRecovery?: boolean;
  /** Required for new jobs when the owner has multiple enabled accounts. */
  installationFor?: (order: StorefrontFulfillmentOrder) => Promise<string>;
  leaseMs?: number;
  now?: () => Date;
  prepare: (input: {
    installation: StorefrontFulfillmentInstallation;
    job: StorefrontFulfillmentJob;
    order: StorefrontFulfillmentOrder;
  }) => Promise<FulfillmentOrderRequest>;
  providerFor: (
    installation: StorefrontFulfillmentInstallation,
  ) => Promise<FulfillmentProvider>;
  reconcileMs?: number;
}) => {
  const enabled = options.enabled ?? false;
  const leaseMs = options.leaseMs ?? DEFAULT_LEASE_MS;
  const now = options.now ?? (() => new Date());
  const reconcileMs = options.reconcileMs ?? DEFAULT_RECONCILE_MS;
  if (
    !Number.isSafeInteger(leaseMs) ||
    leaseMs < 1 ||
    !Number.isSafeInteger(reconcileMs) ||
    reconcileMs < 1
  )
    throw Error("Invalid fulfillment intervals");
  const installation = async (ownerKey: string, installationId?: string) => {
    const [row, other] = await options.db
      .select()
      .from(commerceFulfillmentAccounts)
      .where(
        and(
          eq(commerceFulfillmentAccounts.owner_key, ownerKey),
          ...(installationId
            ? [eq(commerceFulfillmentAccounts.id, installationId)]
            : [eq(commerceFulfillmentAccounts.status, "enabled")]),
        ),
      )
      .limit(2);
    if (other) throw new StorefrontFulfillmentError("provider_mismatch");
    if (!row) throw new StorefrontFulfillmentError("installation_not_found");

    return row satisfies StorefrontFulfillmentInstallation;
  };
  const enabledInstallation = async (
    ownerKey: string,
    installationId?: string,
  ) => {
    if (!enabled) throw new StorefrontFulfillmentError("fulfillment_disabled");
    const row = await installation(ownerKey, installationId);
    if (row.status !== "enabled")
      throw new StorefrontFulfillmentError("installation_disabled");

    return row;
  };
  const jobs = commerceStorefrontFulfillmentJobs;
  // Attempts are a generation counter. A reused worker ID cannot finish an older lease.
  const held = (job: StorefrontFulfillmentJob) =>
    and(
      eq(jobs.id, job.id),
      eq(jobs.attempts, job.attempts),
      eq(jobs.status, "processing"),
      eq(jobs.worker_id, job.worker_id!),
      gt(jobs.lease_expires_at, now()),
    );
  const release = async (
    job: StorefrontFulfillmentJob,
    values: Record<string, unknown>,
  ) => {
    const [saved] = await options.db
      .update(commerceStorefrontFulfillmentJobs)
      .set({
        ...values,
        lease_expires_at: null,
        updated_at: now(),
        worker_id: null,
      })
      .where(held(job))
      .returning({ id: jobs.id });
    if (!saved) throw new StorefrontFulfillmentError("stale_job");
  };
  const claim = async (workerId: string) => {
    const timestamp = now();
    await options.db
      .update(commerceStorefrontFulfillmentJobs)
      .set({
        last_error: "Worker lease expired during an ambiguous operation",
        lease_expires_at: null,
        status: "quarantined",
        updated_at: timestamp,
        worker_id: null,
      })
      .where(
        and(
          eq(commerceStorefrontFulfillmentJobs.status, "processing"),
          lte(commerceStorefrontFulfillmentJobs.lease_expires_at, timestamp),
        ),
      );
    const candidates = await options.db
      .select()
      .from(commerceStorefrontFulfillmentJobs)
      .where(
        and(
          or(eq(jobs.status, "submitted"), undisputed(jobs.order_id)),
          inArray(commerceStorefrontFulfillmentJobs.status, [
            "pending",
            "retry",
            "submitted",
          ]),
          or(
            isNull(commerceStorefrontFulfillmentJobs.next_attempt_at),
            lte(commerceStorefrontFulfillmentJobs.next_attempt_at, timestamp),
          ),
          or(
            isNull(commerceStorefrontFulfillmentJobs.lease_expires_at),
            lte(commerceStorefrontFulfillmentJobs.lease_expires_at, timestamp),
          ),
        ),
      )
      .orderBy(asc(commerceStorefrontFulfillmentJobs.created_at))
      .limit(DEFAULT_CYCLE_LIMIT);
    for (const candidate of candidates) {
      const [claimed] = await options.db
        .update(commerceStorefrontFulfillmentJobs)
        .set({
          attempts: candidate.attempts + 1,
          last_attempt_at: timestamp,
          lease_expires_at: new Date(timestamp.getTime() + leaseMs),
          status: "processing",
          updated_at: timestamp,
          worker_id: workerId,
        })
        .where(
          and(
            eq(commerceStorefrontFulfillmentJobs.id, candidate.id),
            eq(commerceStorefrontFulfillmentJobs.status, candidate.status),
            eq(jobs.attempts, candidate.attempts),
            or(
              isNull(jobs.next_attempt_at),
              lte(jobs.next_attempt_at, timestamp),
            ),
          ),
        )
        .returning();
      if (claimed) return { job: claimed, previousStatus: candidate.status };
    }

    return null;
  };
  const orderFor = async (orderId: string) => {
    const [row] = await options.db
      .select()
      .from(commerceStorefrontOrders)
      .where(eq(commerceStorefrontOrders.id, orderId))
      .limit(1);
    if (!row) throw new StorefrontFulfillmentError("order_invalid");

    return row as StorefrontFulfillmentOrder;
  };
  const unique = async (
    db: CommerceDb,
    installationId: string,
    jobId: string,
    reference: string,
    providerId?: string,
  ) => {
    const [other] = await db
      .select({ id: jobs.id })
      .from(jobs)
      .where(
        and(
          eq(jobs.installation_id, installationId),
          ne(jobs.id, jobId),
          or(
            // Bun SQL can wrap a portable JSON parameter as a JSON string.
            sql`(case when jsonb_typeof(${jobs.request})='string' then (${jobs.request}#>>'{}')::jsonb else ${jobs.request} end)->>'externalOrderId' = ${reference}`,
            providerId ? eq(jobs.provider_order_id, providerId) : undefined,
          ),
        ),
      )
      .limit(1);
    return !other;
  };
  const matches = (job: StorefrontFulfillmentJob, result: FulfillmentOrder) =>
    !!job.request?.externalOrderId.trim() &&
    result.externalOrderId === job.request.externalOrderId &&
    !!result.providerOrderId?.trim() &&
    (!job.provider_order_id ||
      job.provider_order_id === result.providerOrderId ||
      (job.provider_order_id === job.request.externalOrderId &&
        job.result?.externalOrderId === result.externalOrderId &&
        job.result?.providerOrderId === job.request.externalOrderId)) &&
    [
      "pending",
      "accepted",
      "in_production",
      "partially_shipped",
      "shipped",
      "cancelled",
      "failed",
    ].includes(result.status) &&
    Array.isArray(result.tracking);
  const read = async (
    provider: FulfillmentProvider,
    job: StorefrontFulfillmentJob,
  ) => {
    const key = job.request?.externalOrderId;
    if (!key?.trim()) throw new StorefrontFulfillmentError("provider_mismatch");
    if (provider.getOrderByExternalId)
      return provider.getOrderByExternalId(key);
    if (!job.provider_order_id)
      throw new StorefrontFulfillmentError("provider_mismatch");
    return provider.getOrder(job.provider_order_id);
  };
  const retainResult = async (
    job: StorefrontFulfillmentJob,
    result: FulfillmentOrder,
    ownerKey: string,
    installation: StorefrontFulfillmentInstallation,
    recovery?: { operatorId: string },
  ) => {
    if (!matches(job, result))
      throw new StorefrontFulfillmentError("provider_mismatch");
    const terminal = ["cancelled", "failed", "shipped"].includes(result.status);
    const status =
      result.status === "cancelled"
        ? "cancelled"
        : result.status === "failed"
          ? "failed"
          : result.status === "shipped"
            ? "complete"
            : "submitted";
    await options.db.transaction(async (transaction) => {
      if (!job.installation_id)
        throw new StorefrontFulfillmentError("provider_mismatch");
      const account = commerceFulfillmentAccounts;
      const [active] = await transaction
        .select()
        .from(account)
        .where(
          and(
            eq(account.id, job.installation_id),
            eq(account.owner_key, ownerKey),
            eq(account.status, "enabled"),
          ),
        )
        .limit(1)
        .for("update");
      if (
        !active ||
        !(await unique(
          transaction,
          active.id,
          job.id,
          result.externalOrderId,
          result.providerOrderId,
        ))
      )
        throw new StorefrontFulfillmentError("provider_mismatch");
      if (
        active.provider !== installation.provider ||
        active.secret_alias !== installation.secret_alias ||
        active.updated_at.getTime() !== installation.updated_at.getTime()
      )
        throw new StorefrontFulfillmentError("stale_job");
      const previous = (
        job.result as (FulfillmentOrder & { recovery?: unknown }) | null
      )?.recovery;
      const audit = recovery
        ? { operatorId: recovery.operatorId, at: now().toISOString() }
        : previous;
      const stored = {
        providerOrderId: result.providerOrderId,
        externalOrderId: result.externalOrderId,
        tracking: result.tracking,
        status: result.status,
        costCents: result.costCents,
        currency: result.currency,
        ...(audit ? { recovery: audit } : {}),
      };
      const [saved] = await transaction
        .update(commerceStorefrontFulfillmentJobs)
        .set({
          completed_at: terminal ? now() : null,
          last_error: null,
          lease_expires_at: null,
          next_attempt_at: terminal
            ? null
            : new Date(now().getTime() + reconcileMs),
          provider_order_id: result.providerOrderId,
          result: stored,
          status,
          updated_at: now(),
          worker_id: null,
        })
        .where(
          recovery
            ? and(
                eq(jobs.id, job.id),
                eq(jobs.order_id, job.order_id),
                eq(jobs.status, job.status),
                eq(jobs.attempts, job.attempts),
                eq(jobs.installation_id, installation.id),
                eq(jobs.request, job.request!),
                job.provider_order_id
                  ? eq(jobs.provider_order_id, job.provider_order_id)
                  : isNull(jobs.provider_order_id),
              )
            : held(job),
        )
        .returning({ id: jobs.id });
      if (!saved) throw new StorefrontFulfillmentError("stale_job");
      const [changed] = await transaction
        .update(commerceStorefrontOrders)
        .set({
          status:
            status === "complete"
              ? "fulfilled"
              : status === "failed" || status === "cancelled"
                ? "fulfillment_failed"
                : "fulfillment_submitted",
          updated_at: now(),
        })
        .where(
          and(
            eq(commerceStorefrontOrders.id, job.order_id),
            eq(commerceStorefrontOrders.owner_key, ownerKey),
            inArray(commerceStorefrontOrders.status, [
              "paid",
              "fulfillment_submitted",
              "fulfillment_failed",
            ]),
          ),
        )
        .returning({ id: commerceStorefrontOrders.id });
      if (!changed) throw new StorefrontFulfillmentError("stale_job");
      const kind =
        status === "complete"
          ? "shipped"
          : status === "failed" || status === "cancelled"
            ? "fulfillment_failed"
            : "fulfillment_submitted";
      await emitStorefrontOrderEvent(transaction, {
        kind,
        orderId: job.order_id,
        ownerKey,
        payload: {
          ...(result.tracking.length ? { tracking: result.tracking } : {}),
          ...(recovery
            ? { source: "reconciliation", operatorId: recovery.operatorId }
            : {}),
        },
      });
    });

    return { jobId: job.id, result, status };
  };

  type Target = { ownerKey: string; jobId: string };
  type Decision = Target & {
    operatorId: string;
    expectedExternalOrderId: string;
    expectedProviderOrderId: string;
  };
  type Outcome =
    | "matched"
    | "pending"
    | "stalled"
    | "retryable"
    | "conflict"
    | "unavailable"
    | "recoverable"
    | "recovered"
    | "failed";
  const owned = (ownerKey: string) =>
    eq(commerceStorefrontOrders.owner_key, ownerKey);
  const check = async (
    input: Target,
    decision?: Decision,
  ): Promise<Outcome> => {
    const [row] = await options.db
      .select({ job: jobs, status: commerceStorefrontOrders.status })
      .from(jobs)
      .innerJoin(
        commerceStorefrontOrders,
        eq(jobs.order_id, commerceStorefrontOrders.id),
      )
      .where(and(owned(input.ownerKey), eq(jobs.id, input.jobId)))
      .limit(1);
    if (!row) return "conflict";
    const { job, status } = row;
    if (job.status === "processing")
      return !job.lease_expires_at || job.lease_expires_at <= now()
        ? "stalled"
        : "pending";
    if (!job.installation_id || !job.request) {
      if (
        job.provider_order_id ||
        job.result ||
        job.status === "submitted" ||
        job.status === "complete" ||
        status !== "paid"
      )
        return "conflict";
      return ["quarantined", "failed"].includes(job.status)
        ? "retryable"
        : now().getTime() - job.updated_at.getTime() >= leaseMs
          ? "stalled"
          : "pending";
    }
    const external = job.request.externalOrderId;
    if (
      !external?.trim() ||
      (decision && external !== decision.expectedExternalOrderId) ||
      !(await unique(
        options.db,
        job.installation_id,
        job.id,
        external,
        job.provider_order_id ?? undefined,
      ))
    )
      return "conflict";
    const start = now().getTime();
    let installation: StorefrontFulfillmentInstallation,
      result: FulfillmentOrder;
    try {
      installation = await enabledInstallation(
        input.ownerKey,
        job.installation_id,
      );
      const provider = watchCommerceProvider(
        "fulfillment",
        await options.providerFor(installation),
      );
      if (provider.id !== installation.provider) return "conflict";
      result = await read(provider, job);
    } catch {
      return "unavailable";
    }
    if (
      !matches(job, result) ||
      (decision &&
        decision.expectedProviderOrderId !== result.providerOrderId) ||
      now().getTime() - start > leaseMs
    )
      return "conflict";
    if (job.status === "complete")
      return status === "fulfilled" && result.status === "shipped"
        ? "matched"
        : "conflict";
    if (
      !["paid", "fulfillment_submitted", "fulfillment_failed"].includes(status)
    )
      return "conflict";
    if (result.status === "failed" || result.status === "cancelled")
      return "failed";
    if (
      job.status === "submitted" &&
      job.result?.status === result.status &&
      job.provider_order_id === result.providerOrderId &&
      status === "fulfillment_submitted"
    )
      return "matched";
    if (!["failed", "quarantined", "submitted", "retry"].includes(job.status))
      return "conflict";
    if (!decision) return "recoverable";
    try {
      await retainResult(job, result, input.ownerKey, installation, {
        operatorId: decision.operatorId,
      });
      return "recovered";
    } catch (error) {
      if (error instanceof StorefrontFulfillmentError) return "conflict";
      throw error;
    }
  };
  return {
    inspect: (input: Target) => check(input),
    async recover(input: Decision) {
      if (
        options.allowRecovery !== true ||
        !input.operatorId?.trim() ||
        input.operatorId.length > 160 ||
        !input.expectedExternalOrderId?.trim() ||
        !input.expectedProviderOrderId?.trim()
      )
        throw new StorefrontFulfillmentError("job_not_retryable");
      return check(input, input);
    },
    async audit(input: { ownerKey: string; after?: string; limit?: number }) {
      const limit = input.limit ?? 10;
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 50)
        throw Error("Audit 1 to 50 fulfillment jobs per page");
      const observedAt = now().getTime();
      const rows = await options.db
        .select({ id: jobs.id })
        .from(jobs)
        .innerJoin(
          commerceStorefrontOrders,
          eq(jobs.order_id, commerceStorefrontOrders.id),
        )
        .where(
          and(
            owned(input.ownerKey),
            input.after ? gt(jobs.id, input.after) : undefined,
          ),
        )
        .orderBy(asc(jobs.id))
        .limit(limit + 1);
      const findings: Array<{ jobId: string; outcome: Outcome }> = [],
        counts: Partial<Record<Outcome, number>> = {};
      for (const { id: jobId } of rows.slice(0, limit)) {
        const outcome = await check({ ownerKey: input.ownerKey, jobId });
        counts[outcome] = (counts[outcome] ?? 0) + 1;
        findings.push({ jobId, outcome });
      }
      const next = rows.length > limit ? rows[limit - 1]!.id : null;
      return {
        findings,
        next,
        evidence: {
          package: "@absolutejs/commerce",
          contract: 1,
          kind: "fulfillment-reconciliation",
          counts,
          observedAt,
          complete: !input.after && !next,
        } as const,
      };
    },
    installationEnabled: async (ownerKey: string, installationId?: string) => {
      try {
        await enabledInstallation(ownerKey, installationId);

        return true;
      } catch {
        return false;
      }
    },
    listFleet: async () => ({
      installations: (await options.db
        .select()
        .from(commerceFulfillmentAccounts)
        .orderBy(
          commerceFulfillmentAccounts.owner_key,
          commerceFulfillmentAccounts.label,
        )) satisfies StorefrontFulfillmentInstallation[],
      jobs: (await options.db
        .select({
          job: commerceStorefrontFulfillmentJobs,
          ownerKey: commerceStorefrontOrders.owner_key,
        })
        .from(commerceStorefrontFulfillmentJobs)
        .innerJoin(
          commerceStorefrontOrders,
          eq(
            commerceStorefrontOrders.id,
            commerceStorefrontFulfillmentJobs.order_id,
          ),
        )
        .orderBy(
          asc(commerceStorefrontFulfillmentJobs.created_at),
        )) satisfies StorefrontFulfillmentFleetJob[],
    }),
    listOwner: async (ownerKey: string) => ({
      installations: (await options.db
        .select()
        .from(commerceFulfillmentAccounts)
        .where(
          eq(commerceFulfillmentAccounts.owner_key, ownerKey),
        )) satisfies StorefrontFulfillmentInstallation[],
      jobs: (
        await options.db
          .select({ job: commerceStorefrontFulfillmentJobs })
          .from(commerceStorefrontFulfillmentJobs)
          .innerJoin(
            commerceStorefrontOrders,
            eq(
              commerceStorefrontOrders.id,
              commerceStorefrontFulfillmentJobs.order_id,
            ),
          )
          .where(eq(commerceStorefrontOrders.owner_key, ownerKey))
          .orderBy(asc(commerceStorefrontFulfillmentJobs.created_at))
      ).map(({ job }) => job) satisfies StorefrontFulfillmentJob[],
    }),
    quarantine: async (ownerKey: string, jobId: string, reason: string) => {
      const order = await orderForJob(options.db, ownerKey, jobId);
      if (!order) throw new StorefrontFulfillmentError("job_not_found");
      const [updated] = await options.db
        .update(commerceStorefrontFulfillmentJobs)
        .set({
          last_error: reason,
          lease_expires_at: null,
          next_attempt_at: null,
          status: "quarantined",
          updated_at: now(),
          worker_id: null,
        })
        .where(
          and(
            eq(jobs.id, jobId),
            inArray(jobs.status, [
              "pending",
              "retry",
              "processing",
              "submitted",
              "failed",
            ]),
          ),
        )
        .returning();
      if (!updated) throw new StorefrontFulfillmentError("job_not_retryable");

      return updated as StorefrontFulfillmentJob;
    },
    retry: async (ownerKey: string, jobId: string) => {
      const order = await orderForJob(options.db, ownerKey, jobId);
      if (!order) throw new StorefrontFulfillmentError("job_not_found");
      const [updated] = await options.db
        .update(commerceStorefrontFulfillmentJobs)
        .set({
          last_error: null,
          lease_expires_at: null,
          next_attempt_at: now(),
          status: "retry",
          updated_at: now(),
          worker_id: null,
        })
        .where(
          and(
            eq(commerceStorefrontFulfillmentJobs.id, jobId),
            isNull(jobs.provider_order_id),
            isNull(jobs.result),
            or(isNull(jobs.request), isNull(jobs.installation_id)),
            inArray(commerceStorefrontFulfillmentJobs.status, [
              "failed",
              "quarantined",
            ]),
          ),
        )
        .returning();
      if (!updated) throw new StorefrontFulfillmentError("job_not_retryable");

      return updated as StorefrontFulfillmentJob;
    },
    runCycle: async (workerId: string, limit = DEFAULT_CYCLE_LIMIT) => {
      if (!enabled)
        throw new StorefrontFulfillmentError("fulfillment_disabled");
      if (
        !workerId.trim() ||
        !Number.isSafeInteger(limit) ||
        limit < 1 ||
        limit > 100
      )
        throw Error("Invalid fulfillment cycle");
      const results: Array<Awaited<ReturnType<typeof runOne>>> = [];
      for (let index = 0; index < limit; index += 1) {
        const result = await runOne(workerId);
        if (!result) break;
        results.push(result);
      }

      return results;
    },
    saveInstallation: async (
      ownerKey: string,
      input: {
        config?: Record<string, unknown>;
        id?: string;
        label: string;
        provider: string;
        secretAlias: string;
      },
    ) => {
      const values = {
        config: input.config ?? {},
        label: input.label,
        owner_key: ownerKey,
        provider: input.provider,
        secret_alias: input.secretAlias,
        status: "disabled",
        updated_at: now(),
      };
      const [saved] = input.id
        ? await options.db
            .update(commerceFulfillmentAccounts)
            .set(values)
            .where(
              and(
                eq(commerceFulfillmentAccounts.id, input.id),
                eq(commerceFulfillmentAccounts.owner_key, ownerKey),
              ),
            )
            .returning()
        : await options.db
            .insert(commerceFulfillmentAccounts)
            .values(values)
            .returning();
      if (!saved)
        throw new StorefrontFulfillmentError("installation_not_found");

      return saved satisfies StorefrontFulfillmentInstallation;
    },
    setInstallationEnabled: async (
      ownerKey: string,
      installationId: string,
      active: boolean,
    ) => {
      if (active && !enabled)
        throw new StorefrontFulfillmentError("fulfillment_disabled");
      const current = await installation(ownerKey, installationId);
      if (
        active &&
        (!current.secret_alias ||
          !(await options.credentialAvailable(ownerKey, current.secret_alias)))
      )
        throw new StorefrontFulfillmentError("credential_unavailable");
      const [updated] = await options.db
        .update(commerceFulfillmentAccounts)
        .set({
          status: active ? "enabled" : "disabled",
          updated_at: now(),
        })
        .where(eq(commerceFulfillmentAccounts.id, current.id))
        .returning();
      if (!updated)
        throw new StorefrontFulfillmentError("installation_not_found");

      return updated satisfies StorefrontFulfillmentInstallation;
    },
  };

  async function runOne(workerId: string) {
    const claimed = await claim(workerId);
    if (!claimed) return null;
    const job = claimed.job as StorefrontFulfillmentJob;
    const order = await orderFor(job.order_id);
    let installed: StorefrontFulfillmentInstallation;
    try {
      installed = await enabledInstallation(
        order.owner_key,
        job.installation_id ?? (await options.installationFor?.(order)),
      );
      if (!["paid", "fulfillment_submitted"].includes(order.status))
        throw new StorefrontFulfillmentError("order_invalid");
      const provider = watchCommerceProvider(
        "fulfillment",
        await options.providerFor(installed),
      );
      if (provider.id !== installed.provider)
        throw new StorefrontFulfillmentError("provider_mismatch");
      if (
        claimed.previousStatus === "submitted" ||
        job.provider_order_id ||
        job.result ||
        (job.request && job.installation_id)
      ) {
        try {
          return await retainResult(
            job,
            await read(provider, job),
            order.owner_key,
            installed,
          );
        } catch (error) {
          await release(job, {
            last_error: errorMessage(error),
            next_attempt_at: new Date(now().getTime() + reconcileMs),
            status: "submitted",
          });

          return { jobId: job.id, status: "submitted" };
        }
      }
      if (order.status !== "paid")
        throw new StorefrontFulfillmentError("order_invalid");
      const request =
        job.request ??
        (await options.prepare({ installation: installed, job, order }));
      if (!request.externalOrderId?.trim())
        throw new StorefrontFulfillmentError("order_invalid");
      const validation = await provider.validateOrder(request);
      if (!validation.valid) {
        await release(job, {
          last_error: validation.errors
            .map(({ message }) => message)
            .join("; "),
          request,
          status: "failed",
        });

        return { jobId: job.id, status: "failed" };
      }
      const [reserved] = await options.db.transaction(async (tx) => {
        const account = commerceFulfillmentAccounts;
        const [active] = await tx
          .select()
          .from(account)
          .where(
            and(
              eq(account.id, installed.id),
              eq(account.owner_key, order.owner_key),
              eq(account.status, "enabled"),
            ),
          )
          .limit(1)
          .for("update");
        if (
          !active ||
          active.updated_at.getTime() !== installed.updated_at.getTime() ||
          active.provider !== installed.provider ||
          active.secret_alias !== installed.secret_alias ||
          !(await unique(tx, installed.id, job.id, request.externalOrderId))
        )
          throw new StorefrontFulfillmentError("provider_mismatch");
        const [paid] = await tx
          .select()
          .from(commerceStorefrontOrders)
          .where(
            and(
              eq(commerceStorefrontOrders.id, job.order_id),
              eq(commerceStorefrontOrders.status, "paid"),
            ),
          )
          .limit(1)
          .for("share");
        if (!paid) throw new StorefrontFulfillmentError("order_invalid");
        if ((await exposure(tx, paid.id)).held) return [];
        return tx
          .update(jobs)
          .set({ installation_id: installed.id, request, updated_at: now() })
          .where(held(job))
          .returning();
      });
      if (!reserved) {
        if ((await exposure(options.db, order.id)).held) {
          await release(job, {
            status: "retry",
            last_error: "Payment dispute pending",
          });
          return { jobId: job.id, status: "retry" as const };
        }
        throw new StorefrontFulfillmentError("stale_job");
      }
      try {
        return await retainResult(
          reserved,
          await provider.submitOrder(structuredClone(reserved.request!)),
          order.owner_key,
          installed,
        );
      } catch (error) {
        await release(job, {
          last_error: errorMessage(error),
          status: "quarantined",
        });

        return { jobId: job.id, status: "quarantined" };
      }
    } catch (error) {
      if (
        error instanceof StorefrontFulfillmentError &&
        error.code === "stale_job"
      )
        return { jobId: job.id, status: "stale" };
      await release(job, {
        last_error: errorMessage(error),
        status: "failed",
      });

      return { jobId: job.id, status: "failed" };
    }
  }
};

const orderForJob = async (db: CommerceDb, ownerKey: string, jobId: string) => {
  const [row] = await db
    .select({ id: commerceStorefrontOrders.id })
    .from(commerceStorefrontFulfillmentJobs)
    .innerJoin(
      commerceStorefrontOrders,
      eq(
        commerceStorefrontOrders.id,
        commerceStorefrontFulfillmentJobs.order_id,
      ),
    )
    .where(
      and(
        eq(commerceStorefrontFulfillmentJobs.id, jobId),
        eq(commerceStorefrontOrders.owner_key, ownerKey),
      ),
    )
    .limit(1);

  return row;
};
