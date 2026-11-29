import { describe, expect, it } from "vitest";
import type { OpportunitySourceDefinition } from "../source-engine/types";
import {
  parseGoogleAfricaApplicationArticle,
  parseGoogleAfricaRss,
} from "./google-startups-africa";

const source: OpportunitySourceDefinition = {
  key: "google-startups-accelerator-africa",
  automated: false,
  name: "Google for Startups Accelerator — Africa",
  organization: "Google for Startups",
  category: "Accelerators and startup programmes",
  method: "RSS",
  opportunityType: "OTHER",
  websiteUrl: "https://startup.google.com/programs/accelerator/africa/",
  listingUrl: "https://blog.google/intl/en-africa/",
  feedUrl: "https://blog.google/intl/en-africa/rss/",
  termsUrl: "https://policies.google.com/terms",
  pollIntervalMinutes: 1440,
};

const now = new Date("2026-11-29T00:00:00.000Z");
const articleUrl =
  "https://blog.google/intl/en-africa/company-news/google-africa-accelerator-2027/";

function article(
  deadline = "18 March 2027",
  applicationUrl =
    "https://docs.google.com/forms/d/e/example-form/viewform",
  title = "Applications are open for the 2027 Google for Startups Accelerator: Africa",
): string {
  return `
    <html>
      <body>
        <h1>${title}</h1>
        <p>Applications are now open for the Google for Startups Accelerator: Africa.</p>
        <p>Applications close on ${deadline}.</p>
        <p>Apply for the programme here:
          <a href="${applicationUrl}">Apply now</a>
        </p>
      </body>
    </html>
  `;
}

describe("parseGoogleAfricaRss", () => {
  it("selects only official continental application-call announcements", () => {
    const xml = `<?xml version="1.0"?>
      <rss version="2.0"><channel>
        <item>
          <title>Applications are open for the 2027 Google for Startups Accelerator: Africa</title>
          <link>${articleUrl}</link>
          <pubDate>Sat, 28 Nov 2026 10:00:00 GMT</pubDate>
        </item>
        <item>
          <title>Introducing the 2027 Cohort for Google for Startups Accelerator: Africa</title>
          <link>https://blog.google/intl/en-africa/cohort-2027/</link>
          <pubDate>Sat, 28 Nov 2026 10:00:00 GMT</pubDate>
        </item>
        <item>
          <title>Applications are open for Google for Startups Accelerator South Africa</title>
          <link>https://blog.google/intl/en-africa/south-africa-call/</link>
          <pubDate>Sat, 28 Nov 2026 10:00:00 GMT</pubDate>
        </item>
      </channel></rss>`;

    const result = parseGoogleAfricaRss(xml, now);

    expect(result.announcements).toHaveLength(1);
    expect(result.announcements[0].url).toBe(articleUrl);
    expect(result.scanned).toBe(3);
    expect(result.skipped).toBe(2);
  });

  it("rejects links outside the official Google Africa Blog host", () => {
    const xml = `<?xml version="1.0"?>
      <rss version="2.0"><channel>
        <item>
          <title>Applications are open for Google for Startups Accelerator: Africa</title>
          <link>https://example.com/fake-call</link>
          <pubDate>Sat, 28 Nov 2026 10:00:00 GMT</pubDate>
        </item>
      </channel></rss>`;

    expect(parseGoogleAfricaRss(xml, now).announcements).toHaveLength(0);
  });
});

describe("parseGoogleAfricaApplicationArticle", () => {
  it("creates a draft only with a future deadline and Google application link", () => {
    const result = parseGoogleAfricaApplicationArticle(
      article(),
      source,
      articleUrl,
      "Applications are open for the 2027 Google for Startups Accelerator: Africa",
      new Date("2026-11-28T10:00:00.000Z"),
      now,
    );

    expect(result.item?.opportunity.title).toBe(
      "Google for Startups Accelerator: Africa 2027",
    );
    expect(result.item?.opportunity.deadline).toEqual(
      new Date("2027-03-18T23:59:59.999Z"),
    );
    expect(result.item?.opportunity.applicationUrl).toBe(
      "https://docs.google.com/forms/d/e/example-form/viewform",
    );
    expect(result.item?.opportunity.status).toBe("DRAFT");
    expect(result.item?.opportunity.verificationStatus).toBe(
      "NEEDS_VERIFICATION",
    );
  });

  it("rejects cohort announcements", () => {
    const title =
      "Introducing the 2027 Cohort for Google for Startups Accelerator: Africa";
    const result = parseGoogleAfricaApplicationArticle(
      article("18 March 2027", undefined, title),
      source,
      articleUrl,
      title,
      new Date("2026-11-28T10:00:00.000Z"),
      now,
    );

    expect(result.item).toBeNull();
    expect(result.skipped).toBe(1);
  });

  it("rejects South Africa-only programmes", () => {
    const title =
      "Applications are open for Google for Startups Accelerator: South Africa";
    const result = parseGoogleAfricaApplicationArticle(
      article("18 March 2027", undefined, title),
      source,
      articleUrl,
      title,
      new Date("2026-11-28T10:00:00.000Z"),
      now,
    );

    expect(result.item).toBeNull();
  });

  it("rejects an announcement without an explicit application deadline", () => {
    const html = `
      <h1>Applications are open for Google for Startups Accelerator: Africa 2027</h1>
      <p>Apply now.</p>
      <a href="https://docs.google.com/forms/d/e/example/viewform">Apply</a>
    `;
    const result = parseGoogleAfricaApplicationArticle(
      html,
      source,
      articleUrl,
      "Applications are open for Google for Startups Accelerator: Africa 2027",
      new Date("2026-11-28T10:00:00.000Z"),
      now,
    );

    expect(result.item).toBeNull();
  });

  it("rejects non-Google application links", () => {
    const result = parseGoogleAfricaApplicationArticle(
      article(
        "18 March 2027",
        "https://example.com/application-form",
      ),
      source,
      articleUrl,
      "Applications are open for Google for Startups Accelerator: Africa 2027",
      new Date("2026-11-28T10:00:00.000Z"),
      now,
    );

    expect(result.item).toBeNull();
  });

  it("rejects expired application windows", () => {
    const result = parseGoogleAfricaApplicationArticle(
      article("18 March 2026"),
      source,
      articleUrl,
      "Applications are open for Google for Startups Accelerator: Africa 2026",
      new Date("2026-02-04T10:00:00.000Z"),
      now,
    );

    expect(result.item).toBeNull();
    expect(result.skipped).toBe(1);
  });
});
