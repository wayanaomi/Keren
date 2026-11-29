import { XMLParser, XMLValidator } from "fast-xml-parser";
import { canonicalizeSourceUrl } from "../source-engine/identity";
import { getOpportunitySourceDefinition } from "../source-engine/registry";
import { runOpportunitySourceImport } from "../source-engine/runner";
import type {
  NormalizedOpportunitySourceItem,
  OpportunitySourceDefinition,
  OpportunitySourceImportResult,
} from "../source-engine/types";

type XmlRecord = Record<string, unknown>;

const GOOGLE_BLOG_HOST = "blog.google";
const MAX_FEED_BYTES = 4 * 1024 * 1024;
const MAX_ARTICLE_BYTES = 3 * 1024 * 1024;
const MAX_FEED_ITEMS = 150;
const MAX_CANDIDATES_PER_RUN = 5;
const REQUEST_TIMEOUT_MS = 25_000;

const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: "@_",
  textNodeName: "#text",
  parseTagValue: false,
  parseAttributeValue: false,
  trimValues: true,
});

const MONTHS: Record<string, number> = {
  january: 0,
  february: 1,
  march: 2,
  april: 3,
  may: 4,
  june: 5,
  july: 6,
  august: 7,
  september: 8,
  october: 9,
  november: 10,
  december: 11,
};

export interface GoogleAfricaAnnouncement {
  title: string;
  url: string;
  publishedAt: Date;
}

export interface GoogleAfricaListingResult {
  announcements: GoogleAfricaAnnouncement[];
  scanned: number;
  skipped: number;
}

export interface GoogleAfricaNoticeResult {
  item: NormalizedOpportunitySourceItem | null;
  skipped: number;
}

function asRecord(value: unknown): XmlRecord {
  return value !== null &&
    typeof value === "object" &&
    !Array.isArray(value)
    ? (value as XmlRecord)
    : {};
}

function asArray(value: unknown): unknown[] {
  if (value === null || value === undefined) return [];
  return Array.isArray(value) ? value : [value];
}

function textValue(value: unknown): string | null {
  if (typeof value === "string" || typeof value === "number") {
    const result = String(value).trim();
    return result || null;
  }

  if (Array.isArray(value)) {
    for (const item of value) {
      const result = textValue(item);
      if (result) return result;
    }
  }

  if (value && typeof value === "object") {
    const record = asRecord(value);
    return textValue(record["#text"]) ?? textValue(record["#cdata"]);
  }

  return null;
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

function htmlToText(value: string): string {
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

function parseDate(value: string | null): Date | null {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

function isGoogleBlogUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && url.hostname === GOOGLE_BLOG_HOST;
  } catch {
    return false;
  }
}

function isTargetProgrammeTitle(value: string): boolean {
  const title = value.toLowerCase();

  return (
    title.includes("google for startups") &&
    title.includes("accelerator") &&
    /\bafrica\b/.test(title) &&
    !title.includes("south africa") &&
    !/\b(cohort|selected startups|graduates|graduation)\b/.test(title) &&
    /\b(application|applications|apply|open)\b/.test(title)
  );
}

function getEntryLink(value: unknown): string | null {
  for (const candidate of asArray(value)) {
    if (typeof candidate === "string") {
      const link = candidate.trim();
      if (link) return link;
    }

    const record = asRecord(candidate);
    const href =
      textValue(record["@_href"]) ??
      textValue(record.href);

    const rel =
      textValue(record["@_rel"]) ??
      textValue(record.rel);

    if (href && (!rel || rel === "alternate")) return href;
  }

  return null;
}

function parseNamedDate(
  value: string,
  endOfDay: boolean,
): Date | null {
  const monthPattern =
    "January|February|March|April|May|June|July|August|September|October|November|December";

  const monthFirst = value.match(
    new RegExp(
      `\\b(${monthPattern})\\s+(\\d{1,2})(?:st|nd|rd|th)?[,]?\\s+(\\d{4})\\b`,
      "i",
    ),
  );

  const dayFirst = value.match(
    new RegExp(
      `\\b(\\d{1,2})(?:st|nd|rd|th)?\\s+(${monthPattern})[,]?\\s+(\\d{4})\\b`,
      "i",
    ),
  );

  let monthName: string;
  let day: number;
  let year: number;

  if (monthFirst) {
    monthName = monthFirst[1].toLowerCase();
    day = Number(monthFirst[2]);
    year = Number(monthFirst[3]);
  } else if (dayFirst) {
    day = Number(dayFirst[1]);
    monthName = dayFirst[2].toLowerCase();
    year = Number(dayFirst[3]);
  } else {
    return null;
  }

  const month = MONTHS[monthName];
  if (month === undefined || day < 1 || day > 31) return null;

  const result = new Date(
    Date.UTC(
      year,
      month,
      day,
      endOfDay ? 23 : 0,
      endOfDay ? 59 : 0,
      endOfDay ? 59 : 0,
      endOfDay ? 999 : 0,
    ),
  );

  if (
    result.getUTCFullYear() !== year ||
    result.getUTCMonth() !== month ||
    result.getUTCDate() !== day
  ) {
    return null;
  }

  return result;
}

function dateAfterPhrase(
  text: string,
  phrase: RegExp,
  endOfDay: boolean,
): Date | null {
  const match = phrase.exec(text);
  if (!match || match.index === undefined) return null;

  const excerpt = text.slice(match.index, match.index + 220);
  return parseNamedDate(excerpt, endOfDay);
}

function isGoogleApplicationUrl(value: string): boolean {
  try {
    const url = new URL(value);
    if (url.protocol !== "https:") return false;

    const host = url.hostname.toLowerCase();

    return (
      host === "startup.google.com" ||
      host === "docs.google.com" ||
      host === "forms.gle" ||
      host === "g.co"
    );
  } catch {
    return false;
  }
}

function findApplicationUrl(
  html: string,
  articleUrl: string,
): string | null {
  const anchorPattern =
    /<a\b[^>]*href\s*=\s*(["'])(.*?)\1[^>]*>([\s\S]*?)<\/a>/gi;

  for (const match of html.matchAll(anchorPattern)) {
    const rawHref = decodeHtml(match[2]);
    const anchorText = htmlToText(match[3]);
    const start = match.index ?? 0;
    const surroundingText = htmlToText(
      html.slice(Math.max(0, start - 180), start) + " " + match[3],
    );

    const mentionsApplication =
      /\b(apply|application|applications)\b/i.test(anchorText) ||
      /\b(apply|application|applications)\b/i.test(surroundingText) ||
      /\/(?:apply|application|forms?)(?:\/|$)/i.test(rawHref);

    if (!mentionsApplication) continue;

    try {
      const url = new URL(rawHref, articleUrl).toString();
      if (isGoogleApplicationUrl(url)) return url;
    } catch {
      // Reject malformed links and continue checking other anchors.
    }
  }

  return null;
}

export function parseGoogleAfricaRss(
  xml: string,
  now: Date = new Date(),
): GoogleAfricaListingResult {
  if (XMLValidator.validate(xml) !== true) {
    throw new Error("Google Africa Blog returned invalid RSS XML.");
  }

  const parsed = asRecord(parser.parse(xml));
  const rss = asRecord(parsed.rss);
  const channel = asRecord(rss.channel);
  const entries = asArray(channel.item).slice(0, MAX_FEED_ITEMS);

  const announcements: GoogleAfricaAnnouncement[] = [];
  let skipped = 0;

  for (const rawEntry of entries) {
    const entry = asRecord(rawEntry);
    const title = textValue(entry.title) ?? "";
    const rawLink = getEntryLink(entry.link);
    const publishedAt = parseDate(
      textValue(entry.pubDate) ??
        textValue(entry.published) ??
        textValue(entry.date),
    );

    if (
      !isTargetProgrammeTitle(title) ||
      !rawLink ||
      !publishedAt ||
      publishedAt.getTime() > now.getTime()
    ) {
      skipped += 1;
      continue;
    }

    try {
      const url = new URL(rawLink, "https://blog.google/").toString();

      if (!isGoogleBlogUrl(url)) {
        skipped += 1;
        continue;
      }

      announcements.push({ title, url, publishedAt });
    } catch {
      skipped += 1;
    }
  }

  return {
    announcements,
    scanned: entries.length,
    skipped,
  };
}

export function parseGoogleAfricaApplicationArticle(
  html: string,
  source: OpportunitySourceDefinition,
  articleUrl: string,
  listingTitle: string,
  publishedAt: Date,
  now: Date = new Date(),
): GoogleAfricaNoticeResult {
  if (!isGoogleBlogUrl(articleUrl)) {
    return { item: null, skipped: 1 };
  }

  const heading =
    html.match(/<h1\b[^>]*>([\s\S]*?)<\/h1>/i)?.[1] ?? "";
  const articleTitle = htmlToText(heading) || listingTitle;
  const combinedTitle = `${listingTitle} ${articleTitle}`;

  if (
    !isTargetProgrammeTitle(combinedTitle) ||
    /south africa|\b(cohort|selected startups|graduates|graduation)\b/i.test(
      `${listingTitle} ${articleTitle}`,
    )
  ) {
    return { item: null, skipped: 1 };
  }

  const bodyText = htmlToText(html);
  const hasOpenCallSignal =
    /\bapplications?\s+(?:(?:are|now)\s+){0,2}open\b|\baccepting applications\b|\bapply now\b/i.test(
      `${listingTitle}\n${articleTitle}\n${bodyText}`,
    );

  if (!hasOpenCallSignal) {
    return { item: null, skipped: 1 };
  }

  const deadline = dateAfterPhrase(
    bodyText,
    /(?:applications?\s+(?:(?:are|will be)\s+)?(?:now\s+)?clos(?:e|es)|deadline|apply\s+by|last\s+day\s+to\s+apply)/i,
    true,
  );

  const openingDate = dateAfterPhrase(
    bodyText,
    /(?:applications?\s+(?:will\s+)?open|application window opens)/i,
    false,
  );

  if (
    !deadline ||
    deadline.getTime() <= now.getTime() ||
    (openingDate && openingDate.getTime() > deadline.getTime())
  ) {
    return { item: null, skipped: 1 };
  }

  const applicationUrl = findApplicationUrl(html, articleUrl);
  if (!applicationUrl) {
    return { item: null, skipped: 1 };
  }

  const canonicalUrl = canonicalizeSourceUrl(articleUrl);
  const cycleYear = deadline.getUTCFullYear();
  const slug =
    new URL(articleUrl).pathname
      .split("/")
      .filter(Boolean)
      .pop()
      ?.slice(0, 100) ?? "application";

  const item: NormalizedOpportunitySourceItem = {
    externalId: `google-africa-${cycleYear}-${slug}`,
    identityReference: canonicalUrl,
    sourceUrl: articleUrl,
    canonicalUrl,
    title: `Google for Startups Accelerator: Africa ${cycleYear}`,
    sourceStatus: openingDate && openingDate.getTime() > now.getTime()
      ? "UPCOMING"
      : "APPLICATIONS_OPEN",
    sourcePublishedAt: publishedAt,
    metadata: {
      cycleYear,
      publisher: "Official Google Africa Blog",
      applicationWindowConfirmedByOfficialNotice: true,
      applicationLinkHost: new URL(applicationUrl).hostname,
      publicationDate: publishedAt.toISOString(),
      sourceTermsUrl: "https://policies.google.com/terms",
    },
    opportunity: {
      title: `Google for Startups Accelerator: Africa ${cycleYear}`,
      funder: source.organization,
      type: "OTHER",
      description:
        "A three-month hybrid accelerator for growth-stage technology startups across Africa. This draft was identified from an official Google Africa Blog application announcement. Applicants and administrators must confirm the current cohort conditions in the linked official application notice.",
      country: null,
      eligibleCountries: [],
      sector: "Technology",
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
      openingDate,
      deadline,
      applicationUrl,
      sourceUrl: articleUrl,
      sourceName: source.name,
      eligibilityRequirements: [
        "Designed for growth-stage technology startups demonstrating traction.",
        "The product or service should be scalable and have a defensible growth model.",
        "The programme favours deeply technical startups, preferably using or exploring AI and machine learning.",
        "The CTO and/or relevant technical team members must be available for required programme sessions.",
        "Confirm country, founder and cohort-specific requirements in the official application notice.",
      ],
      requiredDocuments: [],
      keywords: [
        "Google for Startups",
        "Africa",
        "accelerator",
        "technology startups",
        "growth stage",
      ],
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
    throw new Error("Google source response exceeds the allowed size.");
  }

  if (!response.body) {
    throw new Error("Google source response has no readable body.");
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
      throw new Error("Google source response exceeds the allowed size.");
    }

    chunks.push(value);
  }

  const merged = new Uint8Array(totalBytes);
  let offset = 0;

  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }

  return new TextDecoder("utf-8").decode(merged);
}

async function fetchGooglePage(
  url: string,
  kind: "rss" | "article",
): Promise<string> {
  const response = await fetch(url, {
    method: "GET",
    headers: {
      Accept: kind === "rss"
        ? "application/rss+xml, application/xml, text/xml"
        : "text/html, application/xhtml+xml",
      "User-Agent": "Keren Opportunity Discovery/1.0",
    },
    cache: "no-store",
    redirect: "follow",
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });

  if (!response.ok) {
    throw new Error(`Google ${kind} request failed with HTTP ${response.status}.`);
  }

  const finalUrl = response.url || url;
  if (!isGoogleBlogUrl(finalUrl)) {
    throw new Error("Google source redirected outside the official blog host.");
  }

  const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
  if (
    kind === "rss" &&
    !/(?:rss|xml|atom)/i.test(contentType)
  ) {
    throw new Error("Google Africa Blog did not return an XML feed.");
  }

  if (
    kind === "article" &&
    !/(?:text\/html|application\/xhtml\+xml)/i.test(contentType)
  ) {
    throw new Error("Google article did not return an HTML document.");
  }

  return readBoundedBody(
    response,
    kind === "rss" ? MAX_FEED_BYTES : MAX_ARTICLE_BYTES,
  );
}

export async function importGoogleAfricaAccelerator(
  adminUserId: string | null,
  trigger: "MANUAL" | "SCHEDULED" | "RETRY" = "MANUAL",
): Promise<OpportunitySourceImportResult> {
  const source = getOpportunitySourceDefinition(
    "google-startups-accelerator-africa",
  );

  if (!source) throw new Error("Google Africa source is not registered.");
  if (source.method !== "RSS" || !source.feedUrl) {
    throw new Error("Google Africa source is not configured as an RSS feed.");
  }
  if (source.automated !== false || trigger !== "MANUAL") {
    throw new Error("Google Africa imports are manual-only.");
  }

  return runOpportunitySourceImport({
    source,
    adminUserId,
    trigger,
    fetchItems: async () => {
      const xml = await fetchGooglePage(source.feedUrl!, "rss");
      const listing = parseGoogleAfricaRss(xml);

      const candidates = listing.announcements.slice(
        0,
        MAX_CANDIDATES_PER_RUN,
      );

      let skipped =
        listing.skipped +
        Math.max(0, listing.announcements.length - candidates.length);
      let failed = 0;

      const items: NormalizedOpportunitySourceItem[] = [];

      for (const announcement of candidates) {
        try {
          const html = await fetchGooglePage(announcement.url, "article");
          const parsed = parseGoogleAfricaApplicationArticle(
            html,
            source,
            announcement.url,
            announcement.title,
            announcement.publishedAt,
          );

          if (parsed.item) {
            items.push(parsed.item);
          } else {
            skipped += parsed.skipped;
          }
        } catch (error) {
          failed += 1;
          console.error(
            "[Keren Google Africa] Could not inspect official announcement:",
            error,
          );
        }
      }

      return {
        items,
        scanned: listing.scanned,
        skipped,
        failed,
        totalAvailable: listing.scanned,
      };
    },
  });
}
