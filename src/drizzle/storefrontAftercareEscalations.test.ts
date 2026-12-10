import { describe, expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/pg-proxy";
import { createStorefrontAftercareEscalationService } from "./storefrontAftercareEscalations";

describe("dispute escalation analytics", () => {
  test("reads raw aggregate rows as typed objects", async () => {
    const calls: string[] = [];
    const db = drizzle(async (query) => {
      calls.push(query);
      if (query.includes("evidence_cases"))
        return {
          rows: [
            {
              active: 2,
              lost: "1",
              lost_with_evidence: 1,
              lost_without_evidence: 0,
              other_terminal: 0,
              total: 5,
              won: "2",
              won_with_evidence: 1,
              won_without_evidence: 1,
            },
          ],
        };

      return {
        rows: [
          {
            acknowledged: 3,
            average_minutes: "12.5",
            open: 1,
            promoted: 0,
          },
        ],
      };
    });
    const service = createStorefrontAftercareEscalationService({
      db,
      promoteIncident: async () => ({ reference: "unused" }),
    });

    const analytics = await service.analytics("owner-1");

    expect(calls).toHaveLength(2);
    expect(analytics).toEqual({
      acknowledgement: {
        acknowledged: 3,
        averageMinutes: 12.5,
        open: 1,
        promoted: 0,
      },
      evidence: {
        lostWithEvidence: 1,
        lostWithoutEvidence: 0,
        wonWithEvidence: 1,
        wonWithoutEvidence: 1,
      },
      outcomes: { active: 2, lost: 1, otherTerminal: 0, total: 5, won: 2 },
    });
  });
});
