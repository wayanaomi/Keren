import { describe, expect, it } from "vitest";
import type { OpportunitySourceDefinition } from "../source-engine/types";
import {
  parseTEFCallNotice,
  parseTEFPressReleaseListing,
} from "./tef";

const source = {
  key: "tef-entrepreneurship-programme",
  name: "Tony Elumelu Foundation — Entrepreneurship Programme",
  organization: "Tony Elumelu Foundation",
  category: "African entrepreneurship and seed-capital support",
  method: "HTML",
  opportunityType: "GRANT",
  websiteUrl: "https://www.tonyelumelufoundation.org/",
  listingUrl: "https://www.tonyelumelufoundation.org/media/press-releases",
  termsUrl: "https://www.tonyelumelufoundation.org/terms-conditions",
} as OpportunitySourceDefinition;

describe("parseTEFPressReleaseListing", () => {
  it("selects only a target-year entrepreneurship application announcement", () => {
    const html = `
      <a href="/press-releases/apply-tef-entrepreneurship-programme-2026">
        Tony Elumelu Foundation Opens 2026 Entrepreneurship Programme
      </a>
      <a href="/press-releases/tef-2027-cohort-announcement">
        Tony Elumelu Foundation Announces 2027 Cohort
      </a>
      <a href="/press-releases/apply-tef-entrepreneurship-programme-2027">
        Tony Elumelu Foundation Opens 2027 Entrepreneurship Programme
      </a>
    `;

    const result = parseTEFPressReleaseListing(html, source, 2027);

    expect(result.announcements).toHaveLength(1);
    expect(result.announcements[0]).toEqual({
      title: "Tony Elumelu Foundation Opens 2027 Entrepreneurship Programme",
      url: "https://www.tonyelumelufoundation.org/press-releases/apply-tef-entrepreneurship-programme-2027",
    });
  });

  it("rejects links outside the official TEF host", () => {
    const html = `
      <a href="https://example.com/press-releases/apply-tef-entrepreneurship-programme-2027">
        Tony Elumelu Foundation Opens 2027 Entrepreneurship Programme
      </a>
    `;

    const result = parseTEFPressReleaseListing(html, source, 2027);

    expect(result.announcements).toHaveLength(0);
  });

  it("does not treat a cohort selection announcement as an application call", () => {
    const html = `
      <a href="/news/the-tony-elumelu-foundation-announces-2027-cohort">
        The Tony Elumelu Foundation Announces 2027 Cohort
      </a>
    `;

    const result = parseTEFPressReleaseListing(html, source, 2027);

    expect(result.announcements).toHaveLength(0);
  });
});

describe("parseTEFCallNotice", () => {
  it("creates a draft only when the official 2027 notice gives dates and a TEFConnect link", () => {
    const html = `
      <html>
        <head>
          <meta property="article:published_time" content="2026-12-10T09:00:00Z" />
          <title>Tony Elumelu Foundation Opens 2027 Entrepreneurship Programme</title>
        </head>
        <body>
          <h1>Tony Elumelu Foundation Opens 2027 Entrepreneurship Programme</h1>
          <p>
            Applications for the 2027 TEF Entrepreneurship Programme are open
            from 1 January to 1 March 2027 on TEFConnect.
          </p>
          <p>Selected entrepreneurs may receive US$5,000 in conditional seed capital.</p>
          <a href="https://tefconnect.com/">Apply on TEFConnect</a>
        </body>
      </html>
    `;

    const result = parseTEFCallNotice(
      html,
      source,
      "https://www.tonyelumelufoundation.org/press-releases/apply-tef-entrepreneurship-programme-2027",
      2027,
      new Date("2026-12-15T00:00:00Z"),
    );

    expect(result.skipped).toBe(0);
    expect(result.item).toBeDefined();
    expect(result.item).toMatchObject({
      externalId: "tef-entrepreneurship-programme-2027",
      sourceStatus: "UPCOMING",
      title: "Tony Elumelu Foundation Entrepreneurship Programme 2027",
      sourceUrl:
        "https://www.tonyelumelufoundation.org/press-releases/apply-tef-entrepreneurship-programme-2027",
    });

    expect(result.item?.opportunity).toMatchObject({
      type: "GRANT",
      status: "DRAFT",
      verificationStatus: "NEEDS_VERIFICATION",
      openingDate: new Date("2027-01-01T00:00:00.000Z"),
      deadline: new Date("2027-03-01T00:00:00.000Z"),
      applicationUrl: "https://tefconnect.com/",
      fundingAmount: 5000,
      currency: "USD",
    });

    expect(
      JSON.stringify(result.item?.opportunity.eligibilityRequirements ?? []),
    ).toContain("0–3 years");
    expect(result.item?.metadata).toMatchObject({
      cycleYear: 2027,
      applicationWindowConfirmedByOfficialNotice: true,
      applicationsMustBeSubmittedByApplicant: true,
      automatedOrThirdPartySubmissionAllowed: false,
    });
  });

  it("rejects a notice without a TEFConnect application link", () => {
    const html = `
      <h1>Tony Elumelu Foundation Opens 2027 Entrepreneurship Programme</h1>
      <p>Applications for the 2027 TEF Entrepreneurship Programme are open
      from 1 January to 1 March 2027.</p>
    `;

    const result = parseTEFCallNotice(
      html,
      source,
      "https://www.tonyelumelufoundation.org/press-releases/call-2027",
      2027,
      new Date("2026-12-15T00:00:00Z"),
    );

    expect(result.item).toBeNull();
    expect(result.skipped).toBe(1);
  });

  it("rejects notices for another cycle year", () => {
    const html = `
      <h1>Tony Elumelu Foundation Opens 2026 Entrepreneurship Programme</h1>
      <p>Applications for the 2026 TEF Entrepreneurship Programme are open
      from 1 January to 1 March 2026 on TEFConnect.</p>
      <a href="https://tefconnect.com/">Apply</a>
    `;

    const result = parseTEFCallNotice(
      html,
      source,
      "https://www.tonyelumelufoundation.org/press-releases/call-2026",
      2027,
      new Date("2026-12-15T00:00:00Z"),
    );

    expect(result.item).toBeNull();
    expect(result.skipped).toBe(1);
  });

  it("rejects a cycle whose application deadline has passed", () => {
    const html = `
      <h1>Tony Elumelu Foundation Opens 2027 Entrepreneurship Programme</h1>
      <p>Applications for the 2027 TEF Entrepreneurship Programme are open
      from 1 January to 1 March 2027 on TEFConnect.</p>
      <a href="https://tefconnect.com/">Apply</a>
    `;

    const result = parseTEFCallNotice(
      html,
      source,
      "https://www.tonyelumelufoundation.org/press-releases/call-2027",
      2027,
      new Date("2027-03-02T00:00:00Z"),
    );

    expect(result.item).toBeNull();
    expect(result.skipped).toBe(1);
  });
});
