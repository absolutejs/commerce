import { describe, expect, test } from "bun:test";
import { getTableColumns } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pg-proxy";
import { CatalogSyncInProgressError } from "./catalogSync";
import { commerceCatalogSources } from "./index";
import { refreshCatalogInventory } from "./inventoryRefresh";

const sourceRow: Record<string, unknown> = {
  cursor: null,
  id: "source-1",
  last_error: null,
  last_synced_at: null,
  name: "Supplier",
  owner_key: null,
  products_synced: 0,
  provider: "supplier",
  settings: "{}",
  status: "active",
  sync_generation: null,
  sync_lease_expires_at: null,
  sync_started_at: null,
  updated_at: "2026-01-01 00:00:00+00",
  variants_synced: 0,
};

describe("catalog inventory refresh lease claim", () => {
  test("sends the running report as a text param cast to jsonb", async () => {
    const calls: { sql: string; params: unknown[] }[] = [];
    const db = drizzle(async (query, params) => {
      calls.push({ params, sql: query });
      if (query.startsWith("select"))
        return {
          rows: [
            Object.keys(getTableColumns(commerceCatalogSources)).map(
              (key) => sourceRow[key],
            ),
          ],
        };

      return { rows: [] };
    });

    await expect(
      refreshCatalogInventory({
        db,
        provider: {
          getInventory: async () => [],
          id: "supplier",
          listProducts: async () => ({ items: [] }),
        },
        sourceId: "source-1",
      }),
    ).rejects.toBeInstanceOf(CatalogSyncInProgressError);

    const claim = calls.find((call) => call.sql.startsWith("update"));
    expect(claim?.sql).toContain("::text::jsonb)");
    const report = claim?.params.find(
      (param) => typeof param === "string" && param.includes('"running"'),
    );
    expect(typeof report).toBe("string");
    expect(JSON.parse(String(report))).toMatchObject({ status: "running" });
  });
});
