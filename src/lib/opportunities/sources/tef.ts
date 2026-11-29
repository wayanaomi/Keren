import { getOpportunitySourceDefinition } from "../source-engine/registry";
import { runOpportunitySourceImport } from "../source-engine/runner";
import type {
  NormalizedOpportunitySourceItem,
  OpportunitySourceDefinition,
  OpportunitySourceFetchResult,
  OpportunitySourceImportResult,
} from "../source-engine/types";

const TEF_ORIGIN = "https://www.tonyelumelufoundation.org";
const REQUEST_TIMEOUT_MS = 30_000;
const MAX_RESPONSE_BYTES = 3 * 1024 * 1024;
const MAX_ANNOUNCEMENTS_PER_RUN = 4;

const MONTHS: Record<string, number> = {
  january: 0, jan: 0,
  february: 1, feb: 1,
  march: 2, mar: 2,
  april: 3, apr: 3,
  may: 4,
  june: 5, jun: 5,
  july: 6, jul: 6,
  august: 7, aug: 7,
  september: 8, sep: 8, sept: 8,
  october: 9, oct: 9,
  november: 10, nov: 10,
  december: 11, dec: 11,
};

export interface TEFAnnouncement {
  title: string;
  url: string;
}

export interface TEFListingParseResult {
  announcements: TEFAnnouncement[];
  scanned: number;
  skipped: number;
}

export interface TEFNoticeParseResult {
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

function isOfficialTEFUrl(url: URL): boolean {
  return (
    url.protocol === "https:" &&
    ["tonyelumelufoundation.org", "www.tonyelumelufoundation.org"].includes(
      url.hostname.toLowerCase(),
    ) &&
    !url.username &&
    !url.password &&
    !url.port
  );
}

function isTEFConnectUrl(url: URL): boolean {
  return (
    url.protocol === "https:" &&
    ["tefconnect.com", "www.tefconnect.com", "tefconnect.net", "www.tefconnect.net"].includes(
      url.hostname.toLowerCase(),
    ) &&
    !url.username &&
    !url.password &&
    !url.port
  );
}

function getTargetCycleYear(now: Date): number {
  // The annual window is January–March. Before the end of March, check
  // the current cycle; after that, check the next cycle.
  return now.getUTCMonth() <= 2
    ? now.getUTCFullYear()
    : now.getUTCFullYear() + 1;
}

export function parseTEFPressReleaseListing(
  html: string,
  source: OpportunitySourceDefinition,
  cycleYear: number,
): TEFListingParseResult {
  const candidates = new Map<string, TEFAnnouncement>();
  let scanned = 0;
  let skipped = 0;

  const anchorPattern = /<a\b([^>]*)>([\s\S]*?)<\/a\s*>/gi;

  for (const match of html.matchAll(anchorPattern)) {
    const attributes = match[1] ?? "";
    const anchorHtml = match[2] ?? "";
    const href = getAttribute(attributes, "href");
    if (!href) continue;

    let url: URL;
    try {
      url = new URL(href, source.websiteUrl);
    } catch {
      continue;
    }

    if (!isOfficialTEFUrl(url)) continue;

    const path = url.pathname.toLowerCase();
    if (
      !path.startsWith("/press-releases/") &&
      !path.startsWith("/articles/")
    ) {
      continue;
    }

    const title =
      getAttribute(attributes, "title") ??
      plainText(anchorHtml);

    if (!title) continue;

    scanned += 1;

    // A past-cycle announcement, a cohort-selection notice or a general
    // programme page is not an application call for the target cycle.
    const isTargetCycleCall =
      new RegExp(`\\b${cycleYear}\\b`).test(title) &&
      /entrepreneurship\s+programme/i.test(title) &&
      /\b(?:open|opens|application|applications|apply)\b/i.test(title);

    if (!isTargetCycleCall) {
      skipped += 1;
      continue;
    }

    url.hash = "";
    url.search = "";

    const canonicalUrl = url.toString();
    const existing = candidates.get(canonicalUrl);

    if (!existing || title.length > existing.title.length) {
      candidates.set(canonicalUrl, {
        title,
        url: canonicalUrl,
      });
    }
  }

  return {
    announcements: [...candidates.values()].slice(
      0,
      MAX_ANNOUNCEMENTS_PER_RUN,
    ),
    scanned,
    skipped,
  };
}

interface ParsedDate {
  date: Date;
  yearWasExplicit: boolean;
}

function parseDatesFromSentence(
  sentence: string,
  cycleYear: number,
): ParsedDate[] {
  const result: ParsedDate[] = [];

  const pattern =
    /\b(\d{1,2})(?:st|nd|rd|th)?\s+(January|February|March|April|May|June|July|August|September|October|November|December|Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)\b(?:\s*,?\s*(20\d{2}))?/gi;

  for (const match of sentence.matchAll(pattern)) {
    const day = Number(match[1]);
    const month = MONTHS[(match[2] ?? "").toLowerCase()];
    const year = Number(match[3] ?? cycleYear);

    if (
      !Number.isInteger(day) ||
      month === undefined ||
      !Number.isInteger(year)
    ) {
      continue;
    }

    const date = new Date(Date.UTC(year, month, day));

    if (
      date.getUTCFullYear() !== year ||
      date.getUTCMonth() !== month ||
      date.getUTCDate() !== day
    ) {
      continue;
    }

    result.push({
      date,
      yearWasExplicit: Boolean(match[3]),
    });
  }

  return result;
}

function getApplicationWindow(
  text: string,
  cycleYear: number,
): { openingDate: Date; deadline: Date } | null {
  const sentences = text
    .split(/(?<=[.!?])\s+/)
    .map((sentence) => sentence.trim())
    .filter(Boolean);

  for (const sentence of sentences) {
    if (
      !/applications?/i.test(sentence) ||
      !/\b(?:open|opens|opened|accepting)\b/i.test(sentence)
    ) {
      continue;
    }

    if (!new RegExp(`\\b${cycleYear}\\b`).test(sentence)) {
      continue;
    }

    const dates = parseDatesFromSentence(sentence, cycleYear);
    if (dates.length < 2) continue;

    const openingDate = dates[0].date;
    const deadline = dates[1].date;

    if (deadline.getTime() <= openingDate.getTime()) continue;

    return { openingDate, deadline };
  }

  return null;
}

function findTEFConnectApplicationUrl(html: string): string | null {
  const anchorPattern = /<a\b([^>]*)>([\s\S]*?)<\/a\s*>/gi;

  for (const match of html.matchAll(anchorPattern)) {
    const attributes = match[1] ?? "";
    const href = getAttribute(attributes, "href");
    if (!href) continue;

    try {
      const url = new URL(href, TEF_ORIGIN);
      if (isTEFConnectUrl(url)) return url.toString();
    } catch {
      // Ignore malformed links.
    }
  }

  return null;
}

function getPublishedAt(html: string): Date | null {
  const metaPattern = /<meta\b([^>]*)>/gi;

  for (const match of html.matchAll(metaPattern)) {
    const attributes = match[1] ?? "";
    const property =
      getAttribute(attributes, "property") ??
      getAttribute(attributes, "name");

    if (property?.toLowerCase() !== "article:published_time") continue;

    const content = getAttribute(attributes, "content");
    if (!content) return null;

    const date = new Date(content);
    return Number.isFinite(date.getTime()) ? date : null;
  }

  return null;
}

export function parseTEFCallNotice(
  html: string,
  source: OpportunitySourceDefinition,
  announcementUrl: string,
  cycleYear: number,
  now: Date = new Date(),
): TEFNoticeParseResult {
  const text = plainText(html);
  const headingMatch = html.match(/<h1\b[^>]*>([\s\S]*?)<\/h1\s*>/i);
  const heading = headingMatch ? plainText(headingMatch[1]) : "";

  if (
    !new RegExp(`\\b${cycleYear}\\b`).test(heading) ||
    !/entrepreneurship\s+programme/i.test(heading) ||
    !/\b(?:open|opens|application|applications|apply)\b/i.test(heading)
  ) {
    return { item: null, skipped: 1 };
  }

  const applicationWindow = getApplicationWindow(text, cycleYear);
  const applicationUrl = findTEFConnectApplicationUrl(html);

  // Do not create a draft unless the exact cycle's notice gives both
  // an application window and its official TEFConnect destination.
  if (!applicationWindow || !applicationUrl) {
    return { item: null, skipped: 1 };
  }

  if (applicationWindow.deadline.getTime() < now.getTime()) {
    return { item: null, skipped: 1 };
  }

  const publishedAt = getPublishedAt(html);
  const amountMatch = text.match(/\bUS\$\s*([\d,]+)\b/i);
  const fundingAmount = amountMatch
    ? Number(amountMatch[1].replace(/,/g, ""))
    : null;

  const title =
    `Tony Elumelu Foundation Entrepreneurship Programme ${cycleYear}`;

  const isUpcoming =
    now.getTime() < applicationWindow.openingDate.getTime();

  const sourceUrl = new URL(announcementUrl, TEF_ORIGIN).toString();

  const description = [
    `The Tony Elumelu Foundation's ${cycleYear} Entrepreneurship Programme is an annual support programme for African entrepreneurs.`,
    "The programme combines entrepreneurship training and mentorship, with seed capital subject to the programme's selection, training and documentation requirements.",
    "The application dates and TEFConnect destination on this record were taken from the official cycle announcement.",
    "Applicants must submit their own applications directly through TEFConnect. Keren does not submit applications or complete application forms on an applicant's behalf.",
  ].join(" ");

  const item: NormalizedOpportunitySourceItem = {
    externalId: `tef-entrepreneurship-programme-${cycleYear}`,
    identityReference: `tef-${cycleYear}`,
    sourceUrl,
    canonicalUrl: sourceUrl,
    title,
    sourceStatus: isUpcoming ? "UPCOMING" : "APPLICATIONS_OPEN",
    sourcePublishedAt: publishedAt,
    sourceUpdatedAt: null,
    metadata: {
      cycleYear,
      applicationWindowConfirmedByOfficialNotice: true,
      applicationPortal: applicationUrl,
      applicationsMustBeSubmittedByApplicant: true,
      automatedOrThirdPartySubmissionAllowed: false,
      eligibilityConflict: {
        formalTermsBusinessAge: "0–3 years from commencement of operations",
        recentTEFConnect2027PreparationPosts: "Up to 5 years",
        reviewRequired: true,
      },
      eligibilityConflictSourceUrl: "https://www.linkedin.com/company/tef-connect/",
      termsUrl: source.termsUrl ?? null,
    },
    opportunity: {
      title,
      funder: "Tony Elumelu Foundation",
      type: "GRANT",
      description,
      country: null,
      eligibleCountries: [],
      sector: "Entrepreneurship",
      industry: null,
      applicantTypes: [],
      businessStages: [],
      fundingType: fundingAmount
        ? "Conditional non-returnable seed capital with training and mentorship"
        : "Entrepreneurship training and mentorship; funding terms to be confirmed",
      fundingAmount,
      currency: fundingAmount ? "USD" : null,
      minFunding: null,
      maxFunding: null,
      minRevenue: null,
      minEmployees: null,
      openingDate: applicationWindow.openingDate,
      deadline: applicationWindow.deadline,
      applicationUrl,
      sourceUrl,
      sourceName: source.name,
      eligibilityRequirements: [
        "Read the official cycle-specific eligibility rules before applying.",
        "The formal TEF Terms currently state that applicants must be at least 18, African, legally resident in an African country, have the legal right to work where the business is located, and operate a business or business idea in Africa.",
        "The formal Terms state a business-age range of 0–3 years, while recent official TEFConnect 2027 preparation posts say up to 5 years. This conflict requires confirmation against the current cycle rules.",
        "TEF requires applications to be submitted directly by the applicant. Scripted, automated, bulk or third-party submissions are prohibited.",
        "Any seed capital is subject to the Foundation's training, selection, documentation and disbursement conditions.",
      ],
      requiredDocuments: [],
      keywords: [
        "Tony Elumelu Foundation",
        "TEF",
        "entrepreneurship",
        "African entrepreneurs",
        "seed capital",
        "business training",
        "mentorship",
      ],
      status: "DRAFT",
      verificationStatus: "NEEDS_VERIFICATION",
    },
  };

  return { item, skipped: 0 };
}

async function readBoundedBody(response: Response): Promise<string> {
  const contentLength = Number(response.headers.get("content-length"));

  if (
    Number.isFinite(contentLength) &&
    contentLength > MAX_RESPONSE_BYTES
  ) {
    throw new Error("TEF page exceeds the allowed response size.");
  }

  if (!response.body) {
    throw new Error("TEF page has no readable response body.");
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
      throw new Error("TEF page exceeds the allowed response size.");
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

async function fetchTEFPage(url: string): Promise<string> {
  const response = await fetch(url, {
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
    throw new Error(`TEF page returned HTTP ${response.status}.`);
  }

  const finalUrl = new URL(response.url || url);
  if (!isOfficialTEFUrl(finalUrl)) {
    throw new Error("TEF request redirected outside the official TEF host.");
  }

  const contentType =
    response.headers.get("content-type")?.toLowerCase() ?? "";

  if (
    !contentType.includes("text/html") &&
    !contentType.includes("application/xhtml+xml")
  ) {
    throw new Error("TEF page did not return an HTML document.");
  }

  return readBoundedBody(response);
}

export async function importTEFEntrepreneurshipProgramme(
  adminUserId: string | null,
  trigger: "MANUAL" | "SCHEDULED" | "RETRY" = "MANUAL",
): Promise<OpportunitySourceImportResult> {
  const source = getOpportunitySourceDefinition(
    "tef-entrepreneurship-programme",
  );

  if (!source) throw new Error("TEF source is not registered.");
  if (source.method !== "HTML") {
    throw new Error("TEF source is not configured as an HTML listing.");
  }

  // TEF is manual-only. Do not add this source to the scheduler importer map.
  if (trigger === "SCHEDULED") {
    throw new Error("TEF imports are manual-only.");
  }

  const cycleYear = getTargetCycleYear(new Date());

  return runOpportunitySourceImport({
    source,
    adminUserId,
    trigger,
    fetchItems: async (): Promise<OpportunitySourceFetchResult> => {
      const listingHtml = await fetchTEFPage(source.listingUrl);
      const listing = parseTEFPressReleaseListing(
        listingHtml,
        source,
        cycleYear,
      );

      const items: NormalizedOpportunitySourceItem[] = [];
      let skipped = listing.skipped;

      for (const announcement of listing.announcements) {
        const noticeHtml = await fetchTEFPage(announcement.url);
        const parsed = parseTEFCallNotice(
          noticeHtml,
          source,
          announcement.url,
          cycleYear,
        );

        if (parsed.item) {
          items.push(parsed.item);
        } else {
          skipped += parsed.skipped;
        }
      }

      return {
        items,
        scanned: listing.scanned + listing.announcements.length,
        skipped,
      };
    },
  });
}
