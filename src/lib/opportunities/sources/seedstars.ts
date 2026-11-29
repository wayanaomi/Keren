import { getOpportunitySourceDefinition } from "../source-engine/registry";
import { canonicalizeSourceUrl } from "../source-engine/identity";
import { runOpportunitySourceImport } from "../source-engine/runner";
import type {
  NormalizedOpportunitySourceItem,
  OpportunitySourceDefinition,
  OpportunitySourceImportResult,
} from "../source-engine/types";

const SEEDSTARS_HOSTS = new Set(["www.seedstars.com", "seedstars.com"]);
const REQUEST_TIMEOUT_MS = 25_000;
const MAX_PAGE_BYTES = 4 * 1024 * 1024;
const MAX_DETAILS_PER_RUN = 8;

const MONTHS =
  "January|February|March|April|May|June|July|August|September|October|November|December";

export interface SeedstarsOpenCall {
  title: string;
  region: string;
  programmeType: string;
  detailsUrl: string;
  listingStatus: string;
}

export interface SeedstarsListingResult {
  calls: SeedstarsOpenCall[];
  scanned: number;
  skipped: number;
}

export interface SeedstarsNoticeResult {
  item: NormalizedOpportunitySourceItem | null;
  skipped: number;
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
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<\/(?:p|div|li|h[1-6])>/gi, "\n")
      .replace(/<[^>]+>/g, " "),
  )
    .replace(/[ \t]+/g, " ")
    .replace(/\s*\n\s*/g, "\n")
    .trim();
}

function elementText(
  html: string,
  tag: string,
  className?: string,
): string {
  const classPattern = className
    ? `(?=[^>]*\\bclass=["'][^"']*\\b${className}\\b[^"']*["'])`
    : "";

  const pattern = new RegExp(
    `<${tag}\\b${classPattern}[^>]*>([\\s\\S]*?)<\\/${tag}>`,
    "i",
  );

  const match = html.match(pattern);
  return match ? plainText(match[1]) : "";
}

function isSeedstarsUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && SEEDSTARS_HOSTS.has(url.hostname);
  } catch {
    return false;
  }
}

function isAfricaOrGlobal(region: string): boolean {
  return /\bAFRICA\b/i.test(region) || /\bGLOBAL\b/i.test(region);
}

function parseDateToken(value: string): Date | null {
  const iso = value.match(/\b(\d{4})-(\d{2})-(\d{2})\b/);

  if (iso) {
    const year = Number(iso[1]);
    const month = Number(iso[2]) - 1;
    const day = Number(iso[3]);
    const date = new Date(Date.UTC(year, month, day, 23, 59, 59, 999));

    if (
      date.getUTCFullYear() === year &&
      date.getUTCMonth() === month &&
      date.getUTCDate() === day
    ) {
      return date;
    }

    return null;
  }

  const monthFirst = value.match(
    new RegExp(
      `\\b(${MONTHS})\\s+(\\d{1,2})(?:st|nd|rd|th)?[,]?\\s+(\\d{4})\\b`,
      "i",
    ),
  );

  const dayFirst = value.match(
    new RegExp(
      `\\b(\\d{1,2})(?:st|nd|rd|th)?\\s+(?:of\\s+)?(${MONTHS})[,]?\\s+(\\d{4})\\b`,
      "i",
    ),
  );

  let monthName = "";
  let day = 0;
  let year = 0;

  if (monthFirst) {
    monthName = monthFirst[1];
    day = Number(monthFirst[2]);
    year = Number(monthFirst[3]);
  } else if (dayFirst) {
    day = Number(dayFirst[1]);
    monthName = dayFirst[2];
    year = Number(dayFirst[3]);
  } else {
    return null;
  }

  const monthNames = MONTHS.split("|");
  const month = monthNames.findIndex(
    (name) => name.toLowerCase() === monthName.toLowerCase(),
  );

  if (month < 0 || day < 1 || day > 31) return null;

  const date = new Date(Date.UTC(year, month, day, 23, 59, 59, 999));

  return date.getUTCFullYear() === year &&
    date.getUTCMonth() === month &&
    date.getUTCDate() === day
    ? date
    : null;
}

function findLabeledDate(text: string): Date | null {
  const datePattern =
    `(?:${MONTHS})\\s+\\d{1,2}(?:st|nd|rd|th)?[,]?\\s+\\d{4}` +
    `|\\d{1,2}(?:st|nd|rd|th)?\\s+(?:of\\s+)?(?:${MONTHS})[,]?\\s+\\d{4}` +
    `|\\d{4}-\\d{2}-\\d{2}`;

  const labelPattern = new RegExp(
    `\\b(?:application\\s+(?:submission\\s+)?deadline|deadline|closing date|close of applications|applications? close(?:s|d)?|last day to apply|apply by)\\b\\s*(?:(?:is|on|by|:|-)\\s*)?(${datePattern})`,
    "i",
  );

  const match = text.match(labelPattern);
  return match ? parseDateToken(match[1]) : null;
}

function findApplicationUrl(html: string, detailsUrl: string): string | null {
  const anchorPattern = /<a\b([^>]*)>([\s\S]*?)<\/a>/gi;

  for (const match of html.matchAll(anchorPattern)) {
    const attributes = match[1];
    const anchorText = plainText(match[2]);

    if (!/\b(?:apply|application|applications|submit application)\b/i.test(anchorText)) {
      continue;
    }

    const hrefMatch = attributes.match(/\bhref\s*=\s*(["'])(.*?)\1/i);
    if (!hrefMatch) continue;

    try {
      const url = new URL(decodeHtml(hrefMatch[2]), detailsUrl);

      if (
        url.protocol === "https:" &&
        url.href !== detailsUrl &&
        !/^(?:mailto|javascript):/i.test(url.href)
      ) {
        return url.toString();
      }
    } catch {
      // Ignore malformed or unusable application links.
    }
  }

  return null;
}

export function parseSeedstarsOpenCalls(
  html: string,
): SeedstarsListingResult {
  const startMatch = html.match(
    /<div\b[^>]*\bid=["']upcoming-programs["'][^>]*>/i,
  );

  if (!startMatch || startMatch.index === undefined) {
    throw new Error("Seedstars Open Calls section was not found.");
  }

  const start = startMatch.index + startMatch[0].length;
  const remaining = html.slice(start);

  const endMatch = /<h3\b[^>]*>\s*Ongoing Programs\s*<\/h3>/i.exec(
    remaining,
  );

  if (!endMatch || endMatch.index === undefined) {
    throw new Error("Seedstars Open Calls section boundary was not found.");
  }

  // Do not inspect Ongoing Programs or Demo Days.
  const section = remaining.slice(0, endMatch.index);
  const anchors = Array.from(
    section.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/gi),
  );

  const cards = anchors.filter((match) =>
    /\barea-category\b/i.test(match[2]),
  );

  const calls: SeedstarsOpenCall[] = [];
  let skipped = 0;

  for (const match of cards) {
    const attributes = match[1];
    const cardHtml = match[2];

    const title = elementText(cardHtml, "h4");
    const areaCategory = elementText(cardHtml, "p", "area-category");
    const status = elementText(cardHtml, "p", "btn");

    if (!title || !areaCategory) {
      skipped += 1;
      continue;
    }

    const parts = areaCategory
      .split("•")
      .map((part) => part.trim())
      .filter(Boolean);

    const region = parts[0] ?? "";
    const programmeType = parts[1] ?? "";

    // A card must explicitly say that applications are open.
    if (!/\bAPPLICATIONS\s+(?:ARE\s+)?OPEN\b/i.test(status)) {
      skipped += 1;
      continue;
    }

    if (!isAfricaOrGlobal(region)) {
      skipped += 1;
      continue;
    }

    const hrefMatch = attributes.match(/\bhref\s*=\s*(["'])(.*?)\1/i);
    if (!hrefMatch) {
      skipped += 1;
      continue;
    }

    let detailsUrl: string;

    try {
      detailsUrl = new URL(
        decodeHtml(hrefMatch[2]),
        "https://www.seedstars.com/",
      ).toString();
    } catch {
      skipped += 1;
      continue;
    }

    // Do not fetch CAF, SHIFT, Seed Inclusivity or any other partner site.
    if (!isSeedstarsUrl(detailsUrl)) {
      skipped += 1;
      continue;
    }

    calls.push({
      title,
      region,
      programmeType,
      detailsUrl,
      listingStatus: status,
    });
  }

  return {
    calls,
    scanned: cards.length,
    skipped,
  };
}

export function parseSeedstarsApplicationNotice(
  html: string,
  source: OpportunitySourceDefinition,
  call: SeedstarsOpenCall,
  now: Date = new Date(),
): SeedstarsNoticeResult {
  if (!isSeedstarsUrl(call.detailsUrl)) {
    return { item: null, skipped: 1 };
  }

  const heading = elementText(html, "h1");
  const title = heading || call.title;
  const bodyText = plainText(html);

  if (
    !title ||
    /\bAPPLICATIONS\s+CLOSED\b/i.test(bodyText) ||
    !/\b(?:apply now|applications? are open|open call)\b/i.test(bodyText)
  ) {
    return { item: null, skipped: 1 };
  }

  const deadline = findLabeledDate(bodyText);

  if (!deadline || deadline.getTime() <= now.getTime()) {
    return { item: null, skipped: 1 };
  }

  // Extract only the destination of the programme's own application CTA.
  // Never visit or scrape that destination.
  const applicationUrl = findApplicationUrl(html, call.detailsUrl);

  if (!applicationUrl) {
    return { item: null, skipped: 1 };
  }

  const canonicalUrl = canonicalizeSourceUrl(call.detailsUrl);
  const slug =
    new URL(call.detailsUrl).pathname
      .split("/")
      .filter(Boolean)
      .pop()
      ?.slice(0, 100) ?? "open-call";

  const keywords = Array.from(
    new Set(
      `${title} ${call.region} ${call.programmeType}`
        .toLowerCase()
        .split(/[^a-z0-9]+/)
        .filter((word) => word.length > 2),
    ),
  );

  const item: NormalizedOpportunitySourceItem = {
    externalId: `seedstars-${slug}`,
    identityReference: canonicalUrl,
    sourceUrl: call.detailsUrl,
    canonicalUrl,
    title,
    sourceStatus: "APPLICATIONS_OPEN",
    metadata: {
      region: call.region,
      programmeType: call.programmeType,
      listingStatus: call.listingStatus,
      applicationWindowConfirmedBySeedstarsPage: true,
      sourceListingUrl: source.listingUrl,
      applicationLinkHost: new URL(applicationUrl).hostname,
    },
    opportunity: {
      title,
      funder: source.organization,
      type: "OTHER",
      description:
        `A Seedstars public programme opportunity for the ${call.region} region. ` +
        "Review the official programme page and application link to confirm " +
        "the current participation conditions.",
      country: null,
      eligibleCountries: [],
      sector: null,
      industry: null,
      applicantTypes: [],
      businessStages: [],
      fundingType: null,
      fundingAmount: null,
      currency: null,
      minFunding: null,
      maxFunding: null,
      minRevenue: null,
      minEmployees: null,
      openingDate: null,
      deadline,
      applicationUrl,
      sourceUrl: call.detailsUrl,
      sourceName: source.name,
      eligibilityRequirements: [
        `The Seedstars listing classifies this programme as ${call.region}.`,
        "Specific country eligibility has not been confirmed.",
        "Review the official programme page and application destination before approval.",
      ],
      requiredDocuments: [],
      keywords,
      status: "DRAFT",
      verificationStatus: "NEEDS_VERIFICATION",
    },
  };

  return { item, skipped: 0 };
}

async function readBoundedBody(
  response: Response,
  maximumBytes: number,
): Promise<string> {
  const contentLength = Number(response.headers.get("content-length"));

  if (Number.isFinite(contentLength) && contentLength > maximumBytes) {
    throw new Error("Seedstars page exceeds the allowed response size.");
  }

  if (!response.body) {
    throw new Error("Seedstars page has no readable response body.");
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;

    totalBytes += value.byteLength;

    if (totalBytes > maximumBytes) {
      await reader.cancel();
      throw new Error("Seedstars page exceeds the allowed response size.");
    }

    chunks.push(value);
  }

  const bytes = new Uint8Array(totalBytes);
  let offset = 0;

  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }

  return new TextDecoder("utf-8").decode(bytes);
}

async function fetchSeedstarsPage(url: string): Promise<string> {
  if (!isSeedstarsUrl(url)) {
    throw new Error("Seedstars connector may only fetch Seedstars-owned pages.");
  }

  const response = await fetch(url, {
    method: "GET",
    headers: {
      Accept: "text/html,application/xhtml+xml",
      "User-Agent": "Keren Opportunity Discovery/1.0",
    },
    cache: "no-store",
    redirect: "follow",
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });

  if (!response.ok) {
    throw new Error(`Seedstars page returned HTTP ${response.status}.`);
  }

  const finalUrl = response.url || url;

  if (!isSeedstarsUrl(finalUrl)) {
    throw new Error("Seedstars page redirected outside Seedstars.");
  }

  const contentType =
    response.headers.get("content-type")?.toLowerCase() ?? "";

  if (
    !contentType.includes("text/html") &&
    !contentType.includes("application/xhtml+xml")
  ) {
    throw new Error("Seedstars page did not return HTML.");
  }

  return readBoundedBody(response, MAX_PAGE_BYTES);
}

export async function importSeedstarsOpenCalls(
  adminUserId: string | null,
  trigger: "MANUAL" | "SCHEDULED" | "RETRY" = "MANUAL",
): Promise<OpportunitySourceImportResult> {
  const source = getOpportunitySourceDefinition("seedstars-open-calls");

  if (!source) throw new Error("Seedstars source is not registered.");
  if (source.method !== "HTML") {
    throw new Error("Seedstars source is not configured as an HTML listing.");
  }
  if (source.automated !== false || trigger !== "MANUAL") {
    throw new Error("Seedstars imports are manual-only.");
  }

  return runOpportunitySourceImport({
    source,
    adminUserId,
    trigger,
    fetchItems: async () => {
      const listingHtml = await fetchSeedstarsPage(source.listingUrl);
      const listing = parseSeedstarsOpenCalls(listingHtml);

      const candidates = listing.calls.slice(0, MAX_DETAILS_PER_RUN);
      let skipped =
        listing.skipped +
        Math.max(0, listing.calls.length - candidates.length);
      let failed = 0;

      const items: NormalizedOpportunitySourceItem[] = [];

      // Sequential requests only, and only to Seedstars-owned detail pages.
      for (const call of candidates) {
        try {
          const noticeHtml = await fetchSeedstarsPage(call.detailsUrl);
          const parsed = parseSeedstarsApplicationNotice(
            noticeHtml,
            source,
            call,
          );

          if (parsed.item) {
            items.push(parsed.item);
          } else {
            skipped += parsed.skipped;
          }
        } catch (error) {
          failed += 1;
          console.error(
            "[Keren Seedstars] Could not inspect public Seedstars programme page:",
            error,
          );
        }
      }

      return {
        items,
        scanned: listing.scanned + candidates.length,
        skipped,
        failed,
        totalAvailable: listing.scanned,
      };
    },
  });
}
