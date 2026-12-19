export type BalancePage = { ownerKey: string; after?: string; limit?: number };
export function auditLimit(input: BalancePage, invalid?: () => never) {
  const limit = input.limit ?? 25;
  if (
    typeof input.ownerKey !== "string" ||
    !input.ownerKey.trim() ||
    input.ownerKey.trim() !== input.ownerKey ||
    input.ownerKey.length > 160 ||
    input.ownerKey.includes("\0") ||
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > 50
  ) {
    if (invalid) invalid();
    throw Error("Invalid balance audit scope or page size");
  }
  return limit;
}
export function auditPage<
  T extends { matched: boolean },
  K extends
    | "gift-card-reconciliation"
    | "loyalty-reconciliation"
    | "return-reconciliation"
    | "membership-reconciliation"
    | "dispute-reconciliation",
>(
  kind: K,
  observedAt: number,
  findings: T[],
  rows: { id: string }[],
  limit: number,
  after?: string,
) {
  const next = rows.length > limit ? rows[limit - 1]!.id : null;
  const matched = findings.filter((f) => f.matched).length;
  return {
    findings,
    next,
    evidence: {
      contract: 1,
      package: "@absolutejs/commerce",
      kind,
      observedAt,
      matched,
      conflicts: findings.length - matched,
      complete: !after && !next,
    } as const,
  };
}
