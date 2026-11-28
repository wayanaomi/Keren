import { describe, expect, it } from "vitest";
import { previewJicaConsultantOpportunities } from "./jica";

const runLivePreview = process.env.KEREN_JICA_LIVE_DRY_RUN === "true";

describe("JICA live read-only dry run", () => {
  const test = runLivePreview ? it : it.skip;

  test(
    "fetches official listings and inspects PDFs without reading or writing the database",
    async () => {
      const result = await previewJicaConsultantOpportunities();
      console.log("\n===== JICA LIVE READ-ONLY DRY RUN =====");
      console.log(JSON.stringify(result, null, 2));

      expect(result.mode).toBe("READ_ONLY_DRY_RUN");
      expect(result.databaseReads).toBe(0);
      expect(result.databaseWrites).toBe(0);
      expect(result.listingsFetched).toBeGreaterThan(0);
      expect(result.processed).toBe(result.batchLimit);
      expect(result.failed).toBe(0);
      expect(result.items).toHaveLength(result.processed);
      expect(result.items.some((item) => item.contractType === "1")).toBe(true);
      expect(result.items.some((item) => item.contractType === "4")).toBe(true);

      for (const item of result.items) {
        expect(item.status).toBe("DRAFT");
        expect(item.verificationStatus).toBe("NEEDS_VERIFICATION");
        expect(item.eligibilityStatus).toBe("NEEDS_REVIEW");
        expect(item.officialPdfUrl.startsWith("https://www2.jica.go.jp/")).toBe(true);
      }
    },
    180_000,
  );
});
