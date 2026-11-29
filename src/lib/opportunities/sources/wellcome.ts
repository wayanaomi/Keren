import { getOpportunitySourceDefinition } from "../source-engine/registry";
import { runOpportunitySourceImport } from "../source-engine/runner";
import type {
  NormalizedOpportunitySourceItem,
  OpportunitySourceFetchResult,
  OpportunitySourceImportResult,
  OpportunitySourceDefinition,
} from "../source-engine/types";

const WELLCOME_ORIGIN = "https://wellcome.org";
const REQUEST_TIMEOUT_MS = 30_000;
const MAX_RESPONSE_BYTES = 3 * 1024 * 1024;
const CRAWL_DELAY_MS = 10_000;

let lastRequestAt = 0;

const SCHEMES = [
  {
    slug: "early-career-awards",
    path: "/research-funding/schemes/wellcome-early-career-awards",
    title: "Wellcome Early-Career Awards",
  },
  {
    slug: "career-development-awards",
    path: "/research-funding/schemes/wellcome-career-development-awards",
    title: "Wellcome Career Development Awards",
  },
  {
    slug: "discovery-awards",
    path: "/research-funding/schemes/wellcome-discovery-awards",
    title: "Wellcome Discovery Awards",
  },
] as const;

type Scheme = (typeof SCHEMES)[number];

interface SchemeRow {
  status: string;
  decision: string;
}

function decodeHtml(value: string): string {
  const entities: Record<string, string> = {
    amp: "&",
    apos: "'",
    gt: ">",
    lt: "<",
    nbsp: " ",
    quot: '"',
    ndash: "–",
    mdash: "—",
    rsquo: "’",
    lsquo: "‘",
    rdquo: "”",
    ldquo: "“",
  };

  return value.replace(
    /&(#x[\da-f]+|#\d+|[a-z]+);/gi,
    (entity, code: string) => {
      if (/^#x/i.test(code)) {
        const point = Number.parseInt(code.slice(2), 16);
        return Number.isFinite(point) && point > 0 && point <= 0x10ffff
          ? String.fromCodePoint(point)
          : " ";
      }

      if (code.startsWith("#")) {
        const point = Number.parseInt(code.slice(1), 10);
        return Number.isFinite(point) && point > 0 && point <= 0x10ffff
          ? String.fromCodePoint(point)
          : " ";
      }

      return entities[code.toLowerCase()] ?? entity;
    },
  );
}

function plainText(value: string): string {
  return decodeHtml(
    value
      .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
      .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ")
      .replace(/<[^>]+>/g, " "),
  )
    .replace(/\s+/g, " ")
    .trim();
}

function getAttribute(attributes: string, name: string): string | null {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = attributes.match(
    new RegExp(
      `(?:^|\\s)${escaped}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`,
      "i",
    ),
  );

  const value = match?.[1] ?? match?.[2] ?? match?.[3] ?? null;
  return value ? decodeHtml(value) : null;
}

function cellsIn(row: string): string[] {
  return Array.from(
    row.matchAll(/<t[dh]\b[^>]*>([\s\S]*?)<\/t[dh]>/gi),
    (match) => match[1] ?? "",
  );
}

function normalize(value: string): string {
  return plainText(value).toLowerCase().replace(/\s+/g, " ").trim();
}

function isOfficialUrl(url: URL): boolean {
  return (
    url.protocol === "https:" &&
    ["wellcome.org", "www.wellcome.org"].includes(
      url.hostname.toLowerCase(),
    ) &&
    !url.username &&
    !url.password &&
    !url.port
  );
}

function schemeForPath(path: string): Scheme | undefined {
  const normalizedPath = path.replace(/\/+$/, "");
  return SCHEMES.find((scheme) => scheme.path === normalizedPath);
}

export interface WellcomeParseResult {
  items: NormalizedOpportunitySourceItem[];
  scanned: number;
  skipped: number;
}

export function parseWellcomeSchemeDeadlines(
  html: string,
  source: OpportunitySourceDefinition,
): WellcomeParseResult {
  const tables = Array.from(
    html.matchAll(/<table\b[^>]*>[\s\S]*?<\/table>/gi),
    (match) => match[0],
  );

  const grouped = new Map<string, { scheme: Scheme; rows: SchemeRow[] }>();
  let expectedTableFound = false;
  let scanned = 0;
  let skipped = 0;

  for (const table of tables) {
    const rows = Array.from(
      table.matchAll(/<tr\b[^>]*>[\s\S]*?<\/tr>/gi),
      (match) => match[0],
    );

    const headerIndex = rows.findIndex((row) => /<th\b/i.test(row));
    if (headerIndex < 0) continue;

    const headers = cellsIn(rows[headerIndex]).map(normalize);
    const fundingIndex = headers.indexOf("funding opportunity");
    const applicationIndex = headers.indexOf("full application");
    const decisionIndex = headers.indexOf("interviews / decision");

    if (
      fundingIndex < 0 ||
      applicationIndex < 0 ||
      decisionIndex < 0
    ) {
      continue;
    }

    expectedTableFound = true;

    for (const row of rows.slice(headerIndex + 1)) {
      const cells = cellsIn(row);
      if (
        cells.length <=
        Math.max(fundingIndex, applicationIndex, decisionIndex)
      ) {
        continue;
      }

      const anchor = cells[fundingIndex].match(
        /<a\b([^>]*)>([\s\S]*?)<\/a\s*>/i,
      );
      if (!anchor) continue;

      const href = getAttribute(anchor[1] ?? "", "href");
      if (!href) continue;

      let url: URL;
      try {
        url = new URL(href, WELLCOME_ORIGIN);
      } catch {
        continue;
      }

      const scheme = schemeForPath(url.pathname);
      if (!scheme) continue;

      scanned += 1;

      if (!isOfficialUrl(url) || url.search || url.hash) {
        skipped += 1;
        continue;
      }

      if (normalize(anchor[2] ?? "") !== normalize(scheme.title)) {
        skipped += 1;
        continue;
      }

      const group = grouped.get(scheme.slug) ?? { scheme, rows: [] };
      group.rows.push({
        status: plainText(cells[applicationIndex]),
        decision: plainText(cells[decisionIndex]),
      });
      grouped.set(scheme.slug, group);
    }
  }

  if (!expectedTableFound) {
    throw new Error(
      "Wellcome deadline page did not contain the expected application table.",
    );
  }

  if (scanned === 0) {
    throw new Error(
      "Wellcome deadline page contained none of the expected scheme rows.",
    );
  }

  const items: NormalizedOpportunitySourceItem[] = [];

  for (const scheme of SCHEMES) {
    const group = grouped.get(scheme.slug);
    if (!group) continue;

    // A conflicting status means this scheme is not imported.
    if (
      !group.rows.every(
        (row) => row.status.toLowerCase().trim() === "apply anytime",
      )
    ) {
      skipped += group.rows.length;
      continue;
    }

    const decisionTimelines = [
      ...new Set(group.rows.map((row) => row.decision).filter(Boolean)),
    ];

    const sourceUrl = `${WELLCOME_ORIGIN}${scheme.path}`;
    const decisionText = decisionTimelines.length
      ? decisionTimelines.join("; ")
      : "No interview or decision date was listed.";

    const description = [
      `${scheme.title} is listed by Wellcome with a full application status of Apply anytime.`,
      `The official Interviews / decision column lists: ${decisionText}.`,
      "These are interview or decision timetable dates, not application deadlines.",
      "Review the official scheme page for research scope, career-stage rules, applicant requirements, administering-organisation eligibility and submission instructions.",
      "Apply-anytime status does not establish eligibility for every applicant or institution.",
      "Wellcome website content is reused with attribution under CC BY 4.0.",
    ].join(" ");

    items.push({
      externalId: `wellcome-${scheme.slug}`,
      identityReference: scheme.slug,
      sourceUrl,
      canonicalUrl: sourceUrl,
      title: scheme.title,
      sourceStatus: "APPLY_ANYTIME",
      sourcePublishedAt: null,
      sourceUpdatedAt: null,
      metadata: {
        license: "CC BY 4.0",
        attribution: "Wellcome",
        attributionUrl: WELLCOME_ORIGIN,
        applicationStatus: "Apply anytime",
        interviewDecisionTimelines: decisionTimelines,
        sourceListingUrl: source.listingUrl,
      },
      opportunity: {
        title: scheme.title,
        funder: "Wellcome",
        type: "GRANT",
        description,
        country: null,
        eligibleCountries: [],
        sector: "Research",
        industry: null,
        applicantTypes: [],
        businessStages: [],
        fundingType: "Research grant",
        fundingAmount: null,
        currency: null,
        minFunding: null,
        maxFunding: null,
        minRevenue: null,
        minEmployees: null,
        openingDate: null,
        deadline: null,
        applicationUrl: "https://funding.wellcome.org/",
        sourceUrl,
        sourceName: source.name,
        eligibilityRequirements: [
          "Check current career-stage and applicant eligibility on the official Wellcome scheme page.",
          "Check whether the proposed administering organisation is eligible for the selected scheme.",
          "Apply-anytime status does not confirm eligibility for an individual applicant or institution.",
        ],
        requiredDocuments: [],
        keywords: [
          "Wellcome",
          "research funding",
          "research grant",
          "health research",
        ],
        status: "DRAFT",
        verificationStatus: "NEEDS_VERIFICATION",
      },
    });
  }

  return { items, scanned, skipped };
}

async function waitForCrawlDelay(): Promise<void> {
  const elapsed = Date.now() - lastRequestAt;
  const remaining = CRAWL_DELAY_MS - elapsed;

  if (lastRequestAt > 0 && remaining > 0) {
    await new Promise<void>((resolve) => setTimeout(resolve, remaining));
  }

  lastRequestAt = Date.now();
}

async function readBoundedBody(response: Response): Promise<string> {
  const contentLength = Number(response.headers.get("content-length"));

  if (
    Number.isFinite(contentLength) &&
    contentLength > MAX_RESPONSE_BYTES
  ) {
    throw new Error("Wellcome listing exceeds the response-size limit.");
  }

  if (!response.body) {
    throw new Error("Wellcome listing has no readable response body.");
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;

    total += value.byteLength;
    if (total > MAX_RESPONSE_BYTES) {
      await reader.cancel();
      throw new Error("Wellcome listing exceeds the response-size limit.");
    }

    chunks.push(value);
  }

  const bytes = new Uint8Array(total);
  let offset = 0;

  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }

  return new TextDecoder("utf-8").decode(bytes);
}

export async function importWellcomeResearchSchemes(
  adminUserId: string | null,
  trigger: "MANUAL" | "SCHEDULED" | "RETRY" = "MANUAL",
): Promise<OpportunitySourceImportResult> {
  const source = getOpportunitySourceDefinition("wellcome-research-schemes");

  if (!source) throw new Error("Wellcome source is not registered.");
  if (source.method !== "HTML") {
    throw new Error("Wellcome source is not configured as an HTML listing.");
  }

  return runOpportunitySourceImport({
    source,
    adminUserId,
    trigger,
    fetchItems: async (): Promise<OpportunitySourceFetchResult> => {
      await waitForCrawlDelay();

      const response = await fetch(source.listingUrl, {
        method: "GET",
        headers: {
          Accept: "text/html,application/xhtml+xml",
          "User-Agent": "Keren Opportunity Discovery/1.0 (+https://keren.chopute.com)",
        },
        cache: "no-store",
        redirect: "follow",
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });

      if (!response.ok) {
        throw new Error(
          `Wellcome deadlines page returned HTTP ${response.status}.`,
        );
      }

      const finalUrl = new URL(response.url || source.listingUrl);
      if (!isOfficialUrl(finalUrl)) {
        throw new Error("Wellcome listing redirected outside its official host.");
      }

      const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
      if (
        !contentType.includes("text/html") &&
        !contentType.includes("application/xhtml+xml")
      ) {
        throw new Error("Wellcome listing did not return an HTML document.");
      }

      const html = await readBoundedBody(response);
      const parsed = parseWellcomeSchemeDeadlines(html, source);

      return {
        items: parsed.items,
        scanned: parsed.scanned,
        skipped: parsed.skipped,
      };
    },
  });
}
