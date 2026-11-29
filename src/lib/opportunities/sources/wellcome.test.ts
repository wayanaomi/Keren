import { describe, expect, it } from "vitest";
import type { OpportunitySourceDefinition } from "../source-engine/types";
import { parseWellcomeSchemeDeadlines } from "./wellcome";

const source = {
  key: "wellcome-research-schemes",
  name: "Wellcome — Research Funding Schemes",
  organization: "Wellcome",
  category: "Research funding",
  method: "HTML",
  opportunityType: "GRANT",
  websiteUrl: "https://wellcome.org/",
  listingUrl:
    "https://wellcome.org/research-funding/guidance/prepare-to-apply/scheme-application-deadlines",
} as OpportunitySourceDefinition;

function row(
  slug: string,
  title: string,
  status = "Apply anytime",
  decision = "May 2027",
): string {
  return `
    <tr>
      <td><a href="/research-funding/schemes/${slug}">${title}</a></td>
      <td>n/a</td>
      <td>${status}</td>
      <td>${decision}</td>
    </tr>
  `;
}

function table(rows: string[]): string {
  return `
    <table>
      <tr>
        <th>Funding opportunity</th>
        <th>Preliminary application</th>
        <th>Full application</th>
        <th>Interviews / decision</th>
      </tr>
      ${rows.join("\n")}
    </table>
  `;
}

describe("parseWellcomeSchemeDeadlines", () => {
  it("imports the three reviewed schemes marked Apply anytime", () => {
    const result = parseWellcomeSchemeDeadlines(
      table([
        row("wellcome-early-career-awards", "Wellcome Early-Career Awards"),
        row("wellcome-career-development-awards", "Wellcome Career Development Awards"),
        row("wellcome-discovery-awards", "Wellcome Discovery Awards", "Apply anytime", "July 2027"),
      ]),
      source,
    );

    expect(result.scanned).toBe(3);
    expect(result.skipped).toBe(0);
    expect(result.items).toHaveLength(3);
    expect(result.items[0]).toMatchObject({
      externalId: "wellcome-early-career-awards",
      sourceUrl:
        "https://wellcome.org/research-funding/schemes/wellcome-early-career-awards",
      sourceStatus: "APPLY_ANYTIME",
    });
    expect(result.items[0].opportunity).toMatchObject({
      type: "GRANT",
      status: "DRAFT",
      verificationStatus: "NEEDS_VERIFICATION",
      deadline: null,
      openingDate: null,
      fundingAmount: null,
      eligibleCountries: [],
      applicationUrl: "https://funding.wellcome.org/",
    });
    expect(result.items[0].metadata).toMatchObject({
      license: "CC BY 4.0",
      attribution: "Wellcome",
      applicationStatus: "Apply anytime",
      interviewDecisionTimelines: ["May 2027"],
    });
    expect(result.items[2].metadata).toMatchObject({
      interviewDecisionTimelines: ["July 2027"],
    });
  });

  it("keeps multiple interview dates without converting them into deadlines", () => {
    const result = parseWellcomeSchemeDeadlines(
      table([
        row("wellcome-early-career-awards", "Wellcome Early-Career Awards", "Apply anytime", "May 2027"),
        row("wellcome-early-career-awards", "Wellcome Early-Career Awards", "Apply anytime", "September 2027"),
      ]),
      source,
    );

    expect(result.items).toHaveLength(1);
    expect(result.items[0].opportunity.deadline).toBeNull();
    expect(result.items[0].metadata).toMatchObject({
      interviewDecisionTimelines: ["May 2027", "September 2027"],
    });
  });

  it("excludes schemes not marked Apply anytime", () => {
    const result = parseWellcomeSchemeDeadlines(
      table([
        row("wellcome-early-career-awards", "Wellcome Early-Career Awards", "Closed to applications"),
        row("wellcome-career-development-awards", "Wellcome Career Development Awards"),
        row("wellcome-discovery-awards", "Wellcome Discovery Awards"),
      ]),
      source,
    );

    expect(result.items).toHaveLength(2);
    expect(result.skipped).toBe(1);
    expect(
      result.items.some((item) => item.externalId === "wellcome-early-career-awards"),
    ).toBe(false);
  });

  it("rejects a matching scheme path hosted outside Wellcome", () => {
    const html = table([
      `
        <tr>
          <td>
            <a href="https://example.com/research-funding/schemes/wellcome-early-career-awards">
              Wellcome Early-Career Awards
            </a>
          </td>
          <td>n/a</td>
          <td>Apply anytime</td>
          <td>May 2027</td>
        </tr>
      `,
    ]);

    const result = parseWellcomeSchemeDeadlines(html, source);
    expect(result.items).toHaveLength(0);
    expect(result.skipped).toBe(1);
  });

  it("fails closed when the publisher changes its table headings", () => {
    const html = `
      <table>
        <tr><th>Programme</th><th>Status</th></tr>
        <tr><td>Wellcome Early-Career Awards</td><td>Apply anytime</td></tr>
      </table>
    `;

    expect(() => parseWellcomeSchemeDeadlines(html, source)).toThrow(
      /expected application table/i,
    );
  });
});
