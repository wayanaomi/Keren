import { describe, expect, it } from "vitest";
import type { OpportunitySourceDefinition } from "../source-engine/types";
import {
  parseACTFoundationGrantCycle,
  validateACTFoundationApplicationDestination,
} from "./act-foundation";

const source = {
  key: "act-foundation-grant-cycle",
  name: "ACT Foundation — 2027 Grant Cycle",
  organization: "Aspire Coronation Trust Foundation (ACT Foundation)",
  category: "African social-impact grants",
  method: "HTML",
  opportunityType: "GRANT",
  websiteUrl: "https://www.actrustfoundation.org/",
  listingUrl: "https://www.actrustfoundation.org/grant_application",
  pollIntervalMinutes: 1440,
} as OpportunitySourceDefinition;

const script = `
(function(){
  const opens=Date.parse('2026-11-30T08:00:00+01:00');
  const closes=Date.parse('2026-12-18T23:59:00+01:00');
  const applicationUrl='https://tinyurl.com/ACT2027GRANTCYCLE';
})();
`;

function priorityArticle(name: string, text: string): string {
  return `<article class="grant-focus"><h3>${name}</h3><p>${text}</p><h4>Priority areas</h4><ul><li>${text} programmes</li></ul></article>`;
}

const html = `
<html>
  <head><script src="/public/assets/js/grant-2027.js?v=20261127"></script></head>
  <body>
    <h1>2027 Grant Cycle</h1>
    <section class="grant-section">
      <h2>Scaling proven solutions</h2>
      <p>Scale-up grants for proven interventions creating sustainable impact across Africa.</p>
      <p>We prioritise scalable, high-impact programmes with measurable results.</p>
    </section>
    <section class="grant-section">
      <p class="sub-heading">2027 FUNDING PRIORITIES</p>
      <h2>Our focus areas</h2>
      ${priorityArticle("Health", "Improve access to quality healthcare")}
      ${priorityArticle("Environment", "Promote sustainable waste management")}
      ${priorityArticle("Entrepreneurship", "Promote skills acquisition and financial inclusion")}
      ${priorityArticle("Leadership", "Enhance leadership development")}
    </section>
    <section class="grant-section grant-tint">
      <p>Funding duration: 6–12 months</p>
      <h2>Is your organisation eligible?</h2>
      <ul>
        <li>Non-profits and social enterprises working in the four focus areas.</li>
        <li>Legally registered African nonprofit, NGO/CBO or eligible social enterprise.</li>
        <li>Have at least 24 months of registration and operation.</li>
        <li>Functioning Board/Trustee and management oversight.</li>
        <li>Minimum of three paid full- or part-time staff.</li>
        <li>Must directly implement the proposed intervention.</li>
        <li>Intervention must be delivered in Africa.</li>
      </ul>
      <p>Matching funds are not required.</p>
      <h3>Who cannot receive a grant?</h3>
      <ul>
        <li>Individuals.</li>
        <li>Non-profits without a legal Board of Directors or Trustees.</li>
        <li>Political parties, campaign groupings, institutions or affiliates.</li>
      </ul>
    </section>
  </body>
</html>
`;

const applicationUrl =
  "https://actconnect.actrustfoundation.org/secure/subscriber/programmes/6b0449db6a0818b94dc7b8d4?programmeName=2027%20GRANT%20APPLICATION";

describe("ACT Foundation 2027 grant-cycle parser", () => {
  it("extracts the official cycle, dates, application route, focus areas and organisation rules", () => {
    const result = parseACTFoundationGrantCycle(
      html,
      script,
      applicationUrl,
      source,
      new Date("2026-11-29T10:00:00+01:00"),
    );

    expect(result.scanned).toBe(1);
    expect(result.skipped).toBe(0);
    expect(result.items).toHaveLength(1);
    expect(result.items[0]).toMatchObject({
      externalId: "act-foundation-2027-grant-cycle",
      sourceStatus: "UPCOMING",
      sourceUrl: "https://www.actrustfoundation.org/grant_application",
      canonicalUrl: "https://www.actrustfoundation.org/grant_application",
    });
    expect(result.items[0].opportunity).toMatchObject({
      title: "ACT Foundation 2027 Grant Cycle",
      type: "GRANT",
      fundingType: "Scale-up grant",
      openingDate: new Date("2026-11-30T08:00:00+01:00"),
      deadline: new Date("2026-12-18T23:59:00+01:00"),
      applicationUrl,
      status: "DRAFT",
      verificationStatus: "NEEDS_VERIFICATION",
      fundingAmount: null,
      minFunding: null,
      maxFunding: null,
    });
    expect(result.items[0].opportunity.eligibilityRequirements).toEqual(
      expect.arrayContaining([
        "Legally registered African nonprofit, NGO/CBO or eligible social enterprise.",
        "Have at least 24 months of registration and operation.",
        "Minimum of three paid full- or part-time staff.",
      ]),
    );
    expect(result.items[0].metadata).toMatchObject({
      grantCycle: "2027",
      sourceStatus: "UPCOMING",
      fundingDuration: "6–12 months",
      matchingFundsRequired: false,
      previousFundingEvidenceRequired: false,
    });
  });

  it("marks the source OPEN and CLOSED using the publisher's exact WAT timestamps", () => {
    const openResult = parseACTFoundationGrantCycle(
      html,
      script,
      applicationUrl,
      source,
      new Date("2026-11-30T08:00:00+01:00"),
    );
    const closedResult = parseACTFoundationGrantCycle(
      html,
      script,
      applicationUrl,
      source,
      new Date("2026-12-18T23:59:00+01:00"),
    );

    expect(openResult.items[0].sourceStatus).toBe("OPEN");
    expect(closedResult.items[0].sourceStatus).toBe("CLOSED");
  });

  it("rejects an application destination outside the ACT Connect programme", () => {
    expect(() => validateACTFoundationApplicationDestination("https://example.com/apply"))
      .toThrow(/official ACT Connect programme/i);
  });

  it("fails closed when the publisher removes the grant-cycle dates", () => {
    expect(() => parseACTFoundationGrantCycle(
      html,
      script.replace("const closes=Date.parse('2026-12-18T23:59:00+01:00');", ""),
      applicationUrl,
      source,
    )).toThrow(/valid closes date/i);
  });

  it("fails closed when the required eligibility section is missing", () => {
    expect(() => parseACTFoundationGrantCycle(
      html.replace(/<section class="grant-section grant-tint">[\s\S]*?<\/section>/, ""),
      script,
      applicationUrl,
      source,
    )).toThrow(/eligibility section/i);
  });
});
