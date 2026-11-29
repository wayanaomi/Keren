import { describe, expect, it } from "vitest";
import type { OpportunitySourceDefinition } from "../source-engine/types";
import {
  parseSeedstarsApplicationNotice,
  parseSeedstarsOpenCalls,
} from "./seedstars";

const source: OpportunitySourceDefinition = {
  key: "seedstars-open-calls",
  automated: false,
  name: "Seedstars — Public Open Calls",
  organization: "Seedstars",
  category: "Accelerators and startup programmes",
  method: "HTML",
  opportunityType: "OTHER",
  websiteUrl: "https://www.seedstars.com/",
  listingUrl: "https://www.seedstars.com/community/entrepreneurs/programs/",
};

const now = new Date("2026-11-29T00:00:00.000Z");

function card(
  href: string,
  region: string,
  title: string,
  status = "APPLICATIONS OPEN",
): string {
  return `
    <div class="carousel-media-card-2">
      <a href="${href}">
        <p class="area-category">${region} • ACCELERATION • NONE</p>
        <h4>${title}</h4>
        <p class="date">November 1, 2026 -</p>
        <p class="btn btn-light-grey">${status}</p>
      </a>
    </div>
  `;
}

function listing(cards: string[], ongoing = ""): string {
  return `
    <div id="upcoming-programs">
      <h3>Open Calls</h3>
      ${cards.join("\n")}
    </div>
    <div>
      <h3>Ongoing Programs</h3>
      ${ongoing}
    </div>
  `;
}

const internalCall: import("./seedstars").SeedstarsOpenCall = {
  title: "Africa Growth Programme",
  region: "SUB-SAHARAN AFRICA",
  programmeType: "ACCELERATION",
  detailsUrl:
    "https://www.seedstars.com/community/entrepreneurs/programs/africa-growth/",
  listingStatus: "APPLICATIONS OPEN",
};

function notice(
  deadline = "15 March 2027",
  applicationLink = "https://apply.seedstars.com/africa-growth",
): string {
  return `
    <html>
      <body>
        <h1>Africa Growth Programme</h1>
        <p>Applications are open for the Africa Growth Programme.</p>
        <p>Application deadline: ${deadline}.</p>
        <a href="${applicationLink}">Apply Now</a>
      </body>
    </html>
  `;
}

describe("parseSeedstarsOpenCalls", () => {
  it("reads only open Africa and Global calls within the Open Calls section", () => {
    const html = listing([
      card(
        internalCall.detailsUrl,
        "SUB-SAHARAN AFRICA",
        "Africa Growth Programme",
      ),
      card(
        "https://partner.example.com/global-call",
        "GLOBAL",
        "Global Partner Call",
      ),
      card(
        "https://www.seedstars.com/asia-call/",
        "ASIA",
        "Asia Growth Programme",
      ),
      card(
        "https://www.seedstars.com/closed-call/",
        "GLOBAL",
        "Closed Programme",
        "APPLICATIONS CLOSED",
      ),
    ], card(
      "https://www.seedstars.com/ongoing-programme/",
      "GLOBAL",
      "Ongoing Programme",
    ));

    const result = parseSeedstarsOpenCalls(html);

    expect(result.scanned).toBe(4);
    expect(result.skipped).toBe(3);
    expect(result.calls).toHaveLength(1);
    expect(result.calls[0]).toMatchObject({
      title: "Africa Growth Programme",
      region: "SUB-SAHARAN AFRICA",
      detailsUrl: internalCall.detailsUrl,
    });
  });

  it("rejects partner pages even when a partner card is Global and open", () => {
    const result = parseSeedstarsOpenCalls(
      listing([
        card(
          "https://partner.example.com/call/",
          "GLOBAL",
          "Partner Programme",
        ),
      ]),
    );

    expect(result.calls).toHaveLength(0);
    expect(result.skipped).toBe(1);
  });

  it("fails closed if the Open Calls section boundary changes", () => {
    expect(() =>
      parseSeedstarsOpenCalls("<div id='upcoming-programs'><h3>Open Calls</h3></div>"),
    ).toThrow("Open Calls section boundary");
  });
});

describe("parseSeedstarsApplicationNotice", () => {
  it("creates a draft only with an explicit future deadline and application link", () => {
    const result = parseSeedstarsApplicationNotice(
      notice(),
      source,
      internalCall,
      now,
    );

    expect(result.item?.opportunity.title).toBe("Africa Growth Programme");
    expect(result.item?.opportunity.deadline).toEqual(
      new Date("2027-03-15T23:59:59.999Z"),
    );
    expect(result.item?.opportunity.applicationUrl).toBe(
      "https://apply.seedstars.com/africa-growth",
    );
    expect(result.item?.opportunity.status).toBe("DRAFT");
    expect(result.item?.opportunity.verificationStatus).toBe(
      "NEEDS_VERIFICATION",
    );
    expect(result.item?.opportunity.eligibleCountries).toEqual([]);
  });

  it("rejects an expired deadline", () => {
    const result = parseSeedstarsApplicationNotice(
      notice("15 March 2026"),
      source,
      internalCall,
      now,
    );

    expect(result.item).toBeNull();
    expect(result.skipped).toBe(1);
  });

  it("rejects notices without a labelled deadline", () => {
    const html = `
      <h1>Africa Growth Programme</h1>
      <p>Applications are open.</p>
      <a href="https://apply.seedstars.com/africa-growth">Apply Now</a>
    `;

    const result = parseSeedstarsApplicationNotice(
      html,
      source,
      internalCall,
      now,
    );

    expect(result.item).toBeNull();
  });

  it("rejects notices without an application link", () => {
    const html = `
      <h1>Africa Growth Programme</h1>
      <p>Applications are open.</p>
      <p>Application deadline: 15 March 2027.</p>
    `;

    const result = parseSeedstarsApplicationNotice(
      html,
      source,
      internalCall,
      now,
    );

    expect(result.item).toBeNull();
  });

  it("rejects a detail URL outside the Seedstars host", () => {
    const result = parseSeedstarsApplicationNotice(
      notice(),
      source,
      {
        ...internalCall,
        detailsUrl: "https://partner.example.com/africa-growth/",
      },
      now,
    );

    expect(result.item).toBeNull();
  });
});
