import { describe, expect, it } from "vitest";
import { getPublicOpportunityAccessError } from "./public-access";

const validOpportunity = {
  status: "PUBLISHED",
  verificationStatus: "VERIFIED",
  eligibilityStatus: "VERIFIED_ELIGIBLE",
  openingDate: null,
  deadline: null,
  applicationUrl: "https://example.org/apply",
};

describe("getPublicOpportunityAccessError", () => {
  it("allows a verified, eligible opportunity with an HTTPS application route", () => {
    expect(
      getPublicOpportunityAccessError(validOpportunity, new Date("2026-11-29T12:00:00Z")),
    ).toBeNull();
  });

  it("allows a valid email application route", () => {
    expect(
      getPublicOpportunityAccessError(
        { ...validOpportunity, applicationUrl: "mailto:apply@example.org" },
      ),
    ).toBeNull();
  });

  it("blocks drafts", () => {
    expect(
      getPublicOpportunityAccessError({
        ...validOpportunity,
        status: "DRAFT",
      }),
    ).toContain("not published");
  });

  it("blocks opportunities that are not officially verified", () => {
    expect(
      getPublicOpportunityAccessError({
        ...validOpportunity,
        verificationStatus: "NEEDS_VERIFICATION",
      }),
    ).toContain("officially verified");
  });

  it("blocks opportunities without a verified eligible assessment", () => {
    expect(
      getPublicOpportunityAccessError({
        ...validOpportunity,
        eligibilityStatus: "NEEDS_REVIEW",
      }),
    ).toContain("verified as eligible");
  });

  it("blocks opportunities before their opening date", () => {
    expect(
      getPublicOpportunityAccessError(
        {
          ...validOpportunity,
          openingDate: new Date("2026-12-01T00:00:00Z"),
        },
        new Date("2026-11-29T12:00:00Z"),
      ),
    ).toContain("have not opened");
  });

  it("blocks opportunities after their deadline", () => {
    expect(
      getPublicOpportunityAccessError(
        {
          ...validOpportunity,
          deadline: new Date("2026-11-28T23:59:00Z"),
        },
        new Date("2026-11-29T12:00:00Z"),
      ),
    ).toContain("deadline");
  });

  it("blocks missing and non-HTTPS web application routes", () => {
    expect(
      getPublicOpportunityAccessError({
        ...validOpportunity,
        applicationUrl: null,
      }),
    ).toContain("valid official application route");

    expect(
      getPublicOpportunityAccessError({
        ...validOpportunity,
        applicationUrl: "http://example.org/apply",
      }),
    ).toContain("valid official application route");
  });
});
