import { db } from "@/lib/db";
import { OfficeParser } from "officeparser";
import { getOpportunitySourceDefinition } from "../source-engine/registry";
import { canonicalizeSourceUrl } from "../source-engine/identity";
import { runOpportunitySourceImport } from "../source-engine/runner";
import type {
  NormalizedOpportunitySourceItem,
  OpportunitySourceDefinition,
  OpportunitySourceImportResult,
} from "../source-engine/types";

const REQUEST_TIMEOUT_MS = 30_000;
const PDF_REQUEST_TIMEOUT_MS = 150_000;
const MAX_HTML_BYTES = 5 * 1024 * 1024;
const MAX_PDF_BYTES = 18 * 1024 * 1024;
const MAX_NEW_NOTICES_PER_RUN = 2;
const MAX_LISTING_AGE_DAYS = 120;
const MAX_LISTING_PAGES_PER_TYPE_PER_RUN = 8;
const PDF_FILENAME_PATTERN = /^20\d{6}_\d+_[14]_02\.pdf$/i;
const OFFICIAL_HOSTS = new Set(["www2.jica.go.jp", "jica.go.jp", "www.jica.go.jp"]);
const LISTINGS = [
  {
    contractType: "1" as const,
    url: "https://www2.jica.go.jp/ja/announce/index.php?contract=1",
  },
  {
    contractType: "4" as const,
    url: "https://www2.jica.go.jp/ja/announce/index.php?contract=4",
  },
];

type JicaContractType = "1" | "4";

export interface JicaListingNotice {
  contractType: JicaContractType;
  externalId: string;
  sourceUrl: string;
  title: string;
  countryLabel: string;
  country: string | null;
  publishedAt: Date;
}

export interface JicaListingParseResult {
  notices: JicaListingNotice[];
  scanned: number;
  skipped: number;
}

export interface JicaDeadlineExtraction {
  deadline: Date;
  precision: "date-and-time" | "date-only";
  evidence: string;
}

const COUNTRY_NAMES: Record<string, string> = {
  "アンゴラ": "Angola",
  "インドネシア": "Indonesia",
  "インド": "India",
  "パキスタン": "Pakistan",
  "バングラデシュ": "Bangladesh",
  "モザンビーク": "Mozambique",
  "トルコ": "Türkiye",
  "ブータン": "Bhutan",
  "パプアニューギニア": "Papua New Guinea",
  "スーダン": "Sudan",
  "マダガスカル": "Madagascar",
  "東ティモール": "Timor-Leste",
  "ウクライナ": "Ukraine",
  "エジプト": "Egypt",
  "コートジボワール": "Côte d’Ivoire",
  "ケニア": "Kenya",
  "タンザニア": "Tanzania",
  "ウガンダ": "Uganda",
  "ルワンダ": "Rwanda",
  "エチオピア": "Ethiopia",
  "ガーナ": "Ghana",
  "ナイジェリア": "Nigeria",
  "セネガル": "Senegal",
  "ザンビア": "Zambia",
  "ジンバブエ": "Zimbabwe",
  "南アフリカ": "South Africa",
  "カンボジア": "Cambodia",
  "ベトナム": "Vietnam",
  "フィリピン": "Philippines",
  "ネパール": "Nepal",
  "スリランカ": "Sri Lanka",
  "モンゴル": "Mongolia",
  "ヨルダン": "Jordan",
  "イラク": "Iraq",
  "パレスチナ": "Palestine",
  "セルビア": "Serbia",
  "アルバニア": "Albania",
  "ボスニア・ヘルツェゴビナ": "Bosnia and Herzegovina",
};

function decodeHtmlEntities(value: string): string {
  const named: Record<string, string> = {
    amp: "&", apos: "'", gt: ">", lt: "<", nbsp: " ", quot: '"',
    ndash: "–", mdash: "—", rsquo: "’", lsquo: "‘", rdquo: "”", ldquo: "“",
  };
  return value.replace(/&(#x[\da-f]+|#\d+|[a-z]+);/gi, (entity, code: string) => {
    if (code.startsWith("#x") || code.startsWith("#X")) {
      const point = Number.parseInt(code.slice(2), 16);
      return Number.isFinite(point) && point > 0 && point <= 0x10ffff
        ? String.fromCodePoint(point) : " ";
    }
    if (code.startsWith("#")) {
      const point = Number.parseInt(code.slice(1), 10);
      return Number.isFinite(point) && point > 0 && point <= 0x10ffff
        ? String.fromCodePoint(point) : " ";
    }
    return named[code.toLowerCase()] ?? entity;
  });
}

function htmlToText(value: string): string {
  return decodeHtmlEntities(
    value
      .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
      .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ")
      .replace(/<br\s*\/?>/gi, " ")
      .replace(/<[^>]+>/g, " "),
  ).replace(/\s+/g, " ").trim();
}

function parseJapaneseDate(value: string): Date | null {
  const match = value.match(/(20\d{2})年\s*(\d{1,2})月\s*(\d{1,2})日/);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(Date.UTC(year, month - 1, day, 12));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) {
    return null;
  }
  return date;
}

function getCellHtml(row: string): string[] {
  return Array.from(row.matchAll(/<td\b[^>]*>([\s\S]*?)<\/td\s*>/gi), (match) => match[1] ?? "");
}

function getOfficialPdfLinks(row: string, contractType: JicaContractType): string[] {
  const links: string[] = [];
  const anchorPattern = /<a\b([^>]*?)href\s*=\s*(?:(["'])(.*?)\2|([^\s>]+))([^>]*)>/gi;
  for (const match of row.matchAll(anchorPattern)) {
    const href = decodeHtmlEntities(match[3] ?? match[4] ?? "").trim();
    if (!href) continue;
    try {
      const url = new URL(href, "https://www2.jica.go.jp/");
      const filename = url.pathname.split("/").pop() ?? "";
      const expectedFilename = contractType === "1"
        ? /^20\d{6}_\d+_1_02\.pdf$/i
        : /^20\d{6}_\d+_4_02\.pdf$/i;
      if (
        url.protocol === "https:" &&
        url.hostname.toLowerCase() === "www2.jica.go.jp" &&
        url.pathname.startsWith("/ja/announce/pdf/") &&
        !url.username && !url.password && !url.port &&
        PDF_FILENAME_PATTERN.test(filename) && expectedFilename.test(filename)
      ) {
        links.push(url.toString());
      }
    } catch {
      // Ignore malformed or non-official links in the publisher table.
    }
  }
  return Array.from(new Set(links));
}

export function mapJicaCountry(countryLabel: string): string | null {
  return COUNTRY_NAMES[countryLabel.trim()] ?? null;
}

export function parseJicaConsultantListing(
  html: string,
  contractType: JicaContractType,
  now: Date = new Date(),
): JicaListingParseResult {
  const notices: JicaListingNotice[] = [];
  const seen = new Set<string>();
  let scanned = 0;
  let skipped = 0;
  const minimumDate = now.getTime() - MAX_LISTING_AGE_DAYS * 24 * 60 * 60 * 1000;

  for (const rowMatch of html.matchAll(/<tr\b[^>]*>[\s\S]*?<\/tr\s*>/gi)) {
    const row = rowMatch[0];
    const cells = getCellHtml(row);
    if (cells.length < 5) continue;

    const publishedAt = parseJapaneseDate(htmlToText(cells[0] ?? ""));
    const countryLabel = htmlToText(cells[1] ?? "");
    const title = htmlToText(cells[2] ?? "");
    const links = getOfficialPdfLinks(row, contractType);
    if (!publishedAt && !title && links.length === 0) continue;
    scanned += 1;

    const sourceUrl = links[0];
    if (!publishedAt || !countryLabel || !title || !sourceUrl) {
      skipped += 1;
      continue;
    }
    const age = now.getTime() - publishedAt.getTime();
    if (age < -24 * 60 * 60 * 1000 || publishedAt.getTime() < minimumDate) {
      skipped += 1;
      continue;
    }
    if (seen.has(sourceUrl)) {
      skipped += 1;
      continue;
    }
    seen.add(sourceUrl);

    const filename = new URL(sourceUrl).pathname.split("/").pop() ?? "";
    notices.push({
      contractType,
      externalId: `jica-consultant-${contractType}-${filename.replace(/\.pdf$/i, "")}`,
      sourceUrl,
      title: title.slice(0, 500),
      countryLabel,
      country: mapJicaCountry(countryLabel),
      publishedAt,
    });
  }

  return { notices, scanned, skipped };
}

export function selectBalancedJicaNotices(
  notices: JicaListingNotice[],
  limit: number,
): JicaListingNotice[] {
  if (!Number.isInteger(limit) || limit <= 0) return [];

  const byType: Record<JicaContractType, JicaListingNotice[]> = {
    "1": [],
    "4": [],
  };

  for (const notice of notices) {
    byType[notice.contractType].push(notice);
  }

  for (const type of ["1", "4"] as const) {
    byType[type].sort(
      (a, b) =>
        b.publishedAt.getTime() - a.publishedAt.getTime() ||
        a.externalId.localeCompare(b.externalId),
    );
  }

  const selected: JicaListingNotice[] = [];
  const positions: Record<JicaContractType, number> = {
    "1": 0,
    "4": 0,
  };

  while (selected.length < limit) {
    const previousLength = selected.length;

    for (const type of ["1", "4"] as const) {
      const notice = byType[type][positions[type]];
      if (!notice) continue;

      selected.push(notice);
      positions[type] += 1;

      if (selected.length >= limit) break;
    }

    if (selected.length === previousLength) break;
  }

  return selected;
}

function japaneseCompact(value: string): string {
  return value.replace(/[\s\u3000]+/g, "");
}

export function detectJicaPartnerSubmissionPortal(pdfText: string): boolean {
  const compact = japaneseCompact(pdfText);
  const submissionContexts = Array.from(
    compact.matchAll(/(?:提出方法|提出手続(?:き)?)[：:]?(.{0,260})/gi),
    (match) => match[1] ?? "",
  );

  return submissionContexts.some((context) =>
    /(?:国際キャリア総合情報サイト)?PARTNER|partner\\.jica\\.go\\.jp/i.test(context),
  );
}

function extractJicaReferencedScheduleDeadline(
  compact: string,
): JicaDeadlineExtraction | null {
  const headingCandidates = ["（３）日程", "(３)日程", "(3)日程", "３）日程", "3)日程"];
  const headingPositions = headingCandidates
    .map((heading) => compact.indexOf(heading))
    .filter((position) => position >= 0);

  if (headingPositions.length === 0) return null;

  const scheduleStart = Math.min(...headingPositions);

  const stopTokens = [
    "３．競争参加資格",
    "3．競争参加資格",
    "４．資料の配付",
    "４．資料の配布",
    "第２章",
  ];

  const stopPositions = stopTokens
    .map((token) => compact.indexOf(token, scheduleStart + 1))
    .filter((position) => position >= 0);

  const scheduleEnd = stopPositions.length > 0
    ? Math.min(...stopPositions)
    : Math.min(compact.length, scheduleStart + 6000);

  const schedule = compact.slice(scheduleStart, scheduleEnd);

  // Only use the date attached to 本見積額 in the schedule.
  // This avoids accidentally selecting the earlier question deadline.
  const match = schedule.match(
    /本見積額.{0,240}?(20\d{2})年(\d{1,2})月(\d{1,2})日(?:(\d{1,2})時(?:(\d{1,2})分)?)?/,
  );

  if (!match) return null;

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hasTime = match[4] !== undefined;
  const hour = hasTime ? Number(match[4]) : 23;
  const minute = hasTime ? Number(match[5] ?? 0) : 59;

  if (hour > 23 || minute > 59) return null;

  const localDate = new Date(Date.UTC(year, month - 1, day));

  if (
    localDate.getUTCFullYear() !== year ||
    localDate.getUTCMonth() !== month - 1 ||
    localDate.getUTCDate() !== day
  ) return null;

  return {
    deadline: new Date(Date.UTC(year, month - 1, day, hour - 9, minute)),
    precision: hasTime ? "date-and-time" : "date-only",
    evidence: match[0],
  };
}

export function extractJicaProposalDeadline(pdfText: string): JicaDeadlineExtraction | null {
  const compact = japaneseCompact(pdfText);
  const markers = [
    /本見積書及び別見積書.{0,100}?提出期限/g,
    /プロポーザル等の提出期限/g,
    /業務提案書.{0,60}?提出期限/g,
    /技術提案書.{0,60}?提出期限/g,
    /提案書.{0,60}?提出期限/g,
    /見積書.{0,80}?提出期限/g,
  ];

  let markerIndex = -1;
  let markerText = "";
  for (const pattern of markers) {
    const match = pattern.exec(compact);
    if (match && (markerIndex < 0 || match.index < markerIndex)) {
      markerIndex = match.index;
      markerText = match[0];
    }
  }
  if (markerIndex < 0) return extractJicaReferencedScheduleDeadline(compact);

  const afterMarker = compact.slice(markerIndex, markerIndex + 180);
  const dateMatch = afterMarker.match(/(20\d{2})年(\d{1,2})月(\d{1,2})日/);
  if (!dateMatch || dateMatch.index === undefined) return extractJicaReferencedScheduleDeadline(compact);

  // JICA sometimes puts the weekday and submission time in separate
  // Japanese parentheses, e.g. 2026年12月9日（水）（12時まで）.
  const afterDate = afterMarker.slice(dateMatch.index + dateMatch[0].length);

  // Skip an optional Japanese weekday, but do not consume the time
  // parentheses themselves, e.g. （水）（12時まで）.
  const timeMatch = afterDate.match(
    /^(?:[（(][日月火水木金土曜日]{1,3}[）)])*[（(]?(\d{1,2})時(?:(\d{1,2})分)?/,
  );

  const year = Number(dateMatch[1]);
  const month = Number(dateMatch[2]);
  const day = Number(dateMatch[3]);
  const hasTime = timeMatch !== null;
  const hour = hasTime ? Number(timeMatch[1]) : 23;
  const minute = hasTime ? Number(timeMatch[2] ?? 0) : 59;
  if (hour > 23 || minute > 59) return null;

  // JICA dates/times are published in Japan Standard Time (UTC+09:00).
  const localDate = new Date(Date.UTC(year, month - 1, day));
  if (localDate.getUTCFullYear() !== year || localDate.getUTCMonth() !== month - 1 || localDate.getUTCDate() !== day) {
    return null;
  }
  const deadline = new Date(Date.UTC(year, month - 1, day, hour - 9, minute));

  const evidenceStart = Math.max(0, markerIndex - 20);
  const evidenceEnd = Math.min(compact.length, markerIndex + markerText.length + 45);
  return {
    deadline,
    precision: hasTime ? "date-and-time" : "date-only",
    evidence: compact.slice(evidenceStart, evidenceEnd),
  };
}

async function readBoundedBytes(response: Response, maximumBytes: number, label: string): Promise<Uint8Array> {
  const contentLength = Number(response.headers.get("content-length"));
  if (Number.isFinite(contentLength) && contentLength > maximumBytes) {
    throw new Error(`${label} exceeds the allowed response size.`);
  }
  if (!response.body) throw new Error(`${label} has no readable response body.`);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maximumBytes) {
      await reader.cancel();
      throw new Error(`${label} exceeds the allowed response size.`);
    }
    chunks.push(value);
  }
  const output = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    output.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return output;
}

async function fetchJicaListing(url: string): Promise<string> {
  const response = await fetch(url, {
    method: "GET",
    headers: {
      Accept: "text/html,application/xhtml+xml",
      "User-Agent": "Keren Opportunity Discovery/1.0 (+official source monitoring)",
    },
    cache: "no-store",
    redirect: "follow",
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`JICA listing returned HTTP ${response.status}.`);
  const finalUrl = new URL(response.url || url);
  if (!OFFICIAL_HOSTS.has(finalUrl.hostname.toLowerCase())) {
    throw new Error("JICA listing redirected outside the official JICA domain.");
  }
  const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
  if (!contentType.includes("text/html") && !contentType.includes("application/xhtml+xml")) {
    throw new Error("JICA listing did not return an HTML document.");
  }
  const bytes = await readBoundedBytes(response, MAX_HTML_BYTES, "JICA listing");
  return new TextDecoder("utf-8").decode(bytes);
}


type JicaListingDefinition = (typeof LISTINGS)[number];

interface JicaListingCursor {
  listing: JicaListingDefinition;
  nextPage: number | null;
  pagesFetched: number;
}

interface JicaCollectedListings {
  notices: JicaListingNotice[];
  scanned: number;
  skipped: number;
  listingsFetched: number;
  listingFailures: number;
  listingFailureReasons: string[];
}

function buildJicaListingUrl(
  listing: JicaListingDefinition,
  page: number,
  now: Date,
): string {
  if (
    !Number.isInteger(page) ||
    page < 1 ||
    page > MAX_LISTING_PAGES_PER_TYPE_PER_RUN
  ) {
    throw new Error("Invalid JICA listing page number.");
  }

  const startDate = new Date(
    now.getTime() - MAX_LISTING_AGE_DAYS * 24 * 60 * 60 * 1000,
  );

  const dateParts = (date: Date) => ({
    year: String(date.getUTCFullYear()),
    month: String(date.getUTCMonth() + 1).padStart(2, "0"),
    day: String(date.getUTCDate()).padStart(2, "0"),
  });

  const from = dateParts(startDate);
  const to = dateParts(now);
  const url = new URL(listing.url);

  // These parameter names and values were verified against JICA's
  // actual announceSearch form.
  url.searchParams.set("contract", listing.contractType);
  url.searchParams.set("from_year", from.year);
  url.searchParams.set("from_month", from.month);
  url.searchParams.set("from_day", from.day);
  url.searchParams.set("to_year", to.year);
  url.searchParams.set("to_month", to.month);
  url.searchParams.set("to_day", to.day);
  url.searchParams.set("area", "指定なし");
  url.searchParams.set("country", "指定なし");
  url.searchParams.set("repub", "all");
  url.searchParams.set("search", "検索");

  url.searchParams.delete("p");
  if (page > 1) {
    url.searchParams.set("p", String(page));
  }

  return url.toString();
}

function extractJicaNextPage(
  html: string,
  currentUrl: string,
  currentPage: number,
  contractType: JicaContractType,
): number | null {
  const nextItem = html.match(
    /<li\b[^>]*class\s*=\s*["'][^"']*\bnext\b[^"']*["'][^>]*>([\s\S]*?)<\/li>/i,
  );

  // No next-page list item means this is the final result page.
  if (!nextItem) return null;

  const hrefMatch = (nextItem[1] ?? "").match(
    /<a\b[^>]*\bhref\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>]+))/i,
  );

  const rawHref = hrefMatch?.[1] ?? hrefMatch?.[2] ?? hrefMatch?.[3];

  if (!rawHref) {
    throw new Error("JICA pagination link has no usable href.");
  }

  const nextUrl = new URL(
    decodeHtmlEntities(rawHref),
    currentUrl,
  );

  if (
    nextUrl.protocol !== "https:" ||
    nextUrl.hostname.toLowerCase() !== "www2.jica.go.jp" ||
    nextUrl.pathname !== "/ja/announce/index.php" ||
    nextUrl.username ||
    nextUrl.password ||
    nextUrl.port
  ) {
    throw new Error("JICA pagination redirected outside its official listing.");
  }

  if (nextUrl.searchParams.get("contract") !== contractType) {
    throw new Error("JICA pagination changed the contract type.");
  }

  const nextPage = Number(nextUrl.searchParams.get("p"));

  if (
    !Number.isInteger(nextPage) ||
    nextPage !== currentPage + 1
  ) {
    throw new Error("JICA returned an unexpected next-page number.");
  }

  return nextPage;
}

async function collectJicaListingNotices(
  knownIds: ReadonlySet<string>,
  limit: number,
  now: Date = new Date(),
): Promise<JicaCollectedListings> {
  const cursors: JicaListingCursor[] = LISTINGS.map((listing) => ({
    listing,
    nextPage: 1,
    pagesFetched: 0,
  }));

  const noticesById = new Map<string, JicaListingNotice>();
  const listingFailureReasons: string[] = [];

  let scanned = 0;
  let skipped = 0;
  let listingsFetched = 0;
  let listingFailures = 0;

  const hasUnseenForType = (type: JicaContractType): boolean =>
    Array.from(noticesById.values()).some(
      (notice) =>
        notice.contractType === type && !knownIds.has(notice.externalId),
    );

  for (
    let round = 0;
    round < MAX_LISTING_PAGES_PER_TYPE_PER_RUN;
    round += 1
  ) {
    // Do not fetch further pages for a contract type once it already
    // has unseen notices. Continue the other type to preserve balance.
    const fetchable = cursors.filter(
      (cursor) =>
        cursor.nextPage !== null &&
        (cursor.pagesFetched === 0 ||
          !hasUnseenForType(cursor.listing.contractType)),
    );

    if (fetchable.length === 0) break;

    const results = await Promise.allSettled(
      fetchable.map(async (cursor) => {
        const page = cursor.nextPage;

        if (page === null) {
          throw new Error("JICA listing page cursor is empty.");
        }

        const url = buildJicaListingUrl(cursor.listing, page, now);
        const html = await fetchJicaListing(url);
        const parsed = parseJicaConsultantListing(
          html,
          cursor.listing.contractType,
          now,
        );
        const nextPage = extractJicaNextPage(
          html,
          url,
          page,
          cursor.listing.contractType,
        );

        return { page, parsed, nextPage };
      }),
    );

    for (let index = 0; index < results.length; index += 1) {
      const cursor = fetchable[index];
      const result = results[index];

      if (!cursor || !result) continue;

      if (result.status === "rejected") {
        cursor.nextPage = null;
        listingFailures += 1;

        const reason = result.reason;
        const message =
          reason instanceof Error ? reason.message : String(reason);

        listingFailureReasons.push(
          `contract ${cursor.listing.contractType}, page ${
            cursor.nextPage ?? cursor.pagesFetched + 1
          }: ${message}`,
        );
        continue;
      }

      cursor.pagesFetched += 1;
      listingsFetched += 1;
      scanned += result.value.parsed.scanned;
      skipped += result.value.parsed.skipped;

      for (const notice of result.value.parsed.notices) {
        if (noticesById.has(notice.externalId)) {
          skipped += 1;
          continue;
        }

        noticesById.set(notice.externalId, notice);
      }

      const nextPage = result.value.nextPage;

      if (
        nextPage !== null &&
        cursor.pagesFetched >= MAX_LISTING_PAGES_PER_TYPE_PER_RUN
      ) {
        cursor.nextPage = null;
        listingFailures += 1;
        listingFailureReasons.push(
          `contract ${cursor.listing.contractType}: reached the ` +
          `${MAX_LISTING_PAGES_PER_TYPE_PER_RUN}-page safety limit.`,
        );
      } else {
        cursor.nextPage = nextPage;
      }
    }

    const collected = Array.from(noticesById.values()).sort(
      (a, b) =>
        b.publishedAt.getTime() - a.publishedAt.getTime(),
    );

    const unseen = collected.filter(
      (notice) => !knownIds.has(notice.externalId),
    );

    const balancedBatch = selectBalancedJicaNotices(unseen, limit);

    const typeStillNeedsNotices = cursors.some(
      (cursor) =>
        cursor.nextPage !== null &&
        !hasUnseenForType(cursor.listing.contractType),
    );

    if (
      balancedBatch.length >= limit &&
      !typeStillNeedsNotices
    ) {
      break;
    }

    if (!cursors.some((cursor) => cursor.nextPage !== null)) {
      break;
    }
  }

  return {
    notices: Array.from(noticesById.values()).sort(
      (a, b) =>
        b.publishedAt.getTime() - a.publishedAt.getTime(),
    ),
    scanned,
    skipped,
    listingsFetched,
    listingFailures,
    listingFailureReasons,
  };
}


async function fetchJicaPdf(url: string): Promise<Uint8Array> {
  const parsed = new URL(url);
  if (parsed.protocol !== "https:" || parsed.hostname.toLowerCase() !== "www2.jica.go.jp" ||
      !parsed.pathname.startsWith("/ja/announce/pdf/") || parsed.username || parsed.password || parsed.port) {
    throw new Error("Refusing to fetch a non-official JICA PDF URL.");
  }
  const response = await fetch(url, {
    method: "GET",
    headers: {
      Accept: "application/pdf,application/octet-stream;q=0.9",
      "User-Agent": "Keren Opportunity Discovery/1.0 (+official source monitoring)",
    },
    cache: "no-store",
    redirect: "follow",
    signal: AbortSignal.timeout(PDF_REQUEST_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`JICA notice PDF returned HTTP ${response.status}.`);
  const finalUrl = new URL(response.url || url);
  if (!OFFICIAL_HOSTS.has(finalUrl.hostname.toLowerCase())) {
    throw new Error("JICA PDF redirected outside the official JICA domain.");
  }
  const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
  if (!contentType.includes("application/pdf") && !contentType.includes("application/octet-stream")) {
    throw new Error("JICA notice did not return a PDF document.");
  }
  const bytes = await readBoundedBytes(response, MAX_PDF_BYTES, "JICA notice PDF");
  if (bytes.length < 5 || new TextDecoder().decode(bytes.slice(0, 5)) !== "%PDF-") {
    throw new Error("JICA notice response is not a valid PDF file.");
  }
  return bytes;
}

async function extractPdfText(bytes: Uint8Array): Promise<string> {
  const ast = await OfficeParser.parseOffice(Buffer.from(bytes));
  const result = await ast.to("text", {
    includeImages: false,
    textConfig: { preserveLayout: true, renderNotes: false },
  });
  const text = String(result.value ?? "").trim();
  if (text.length < 100) throw new Error("JICA PDF text extraction returned too little readable text.");
  return text;
}

function makeNormalizedItem(
  notice: JicaListingNotice,
  pdfText: string,
  source: OpportunitySourceDefinition,
): NormalizedOpportunitySourceItem {
  const deadline = extractJicaProposalDeadline(pdfText);
  const hasPartnerRoute = detectJicaPartnerSubmissionPortal(pdfText);
  const publishedDate = notice.publishedAt.toISOString().slice(0, 10);
  const deadlineDescription = deadline
    ? deadline.precision === "date-only"
      ? "The official PDF publishes a proposal-submission date but no confirmed time. For internal date handling only, Keren represents it as end-of-day Japan Standard Time (23:59 JST). This is an assumption, not a time stated by JICA. An administrator must verify the actual cutoff in the official PDF before publication."
      : "The proposal-submission deadline was extracted from the submission-deadline section of the official PDF, including its stated time in Japan Standard Time."
    : "A proposal-submission deadline could not be confidently extracted. Check the official PDF before advising the applicant.";
  const originalTitle = notice.title;
  const countryDescription = notice.country
    ? `The official listing identifies ${notice.country} as the project country.`
    : `The official listing's country/region label is ${notice.countryLabel}.`;
  const description = [
    `Official JICA consultant-contract procurement notice published ${publishedDate}.`,
    `Original Japanese title: ${originalTitle}`,
    countryDescription,
    "This is a competitive consultancy contract, not a grant. The full scope, proposal conditions and qualification requirements are defined in the official Japanese-language notice PDF.",
    deadlineDescription,
    hasPartnerRoute
      ? "The notice directs proposals and estimates through JICA's PARTNER portal. Applicants should confirm registration and account requirements before applying."
      : "The submission route must be confirmed in the official notice before applying.",
    "Keren has not translated or independently certified the eligibility requirements. Administrator review is required before publication.",
  ].join("\n\n");

  const keywords = ["JICA", "consultancy", "consultant contract", "procurement", "Japan", ...(notice.country ? [notice.country] : [])];
  const canonicalUrl = canonicalizeSourceUrl(notice.sourceUrl);
  return {
    externalId: notice.externalId,
    identityReference: notice.externalId,
    sourceUrl: notice.sourceUrl,
    canonicalUrl,
    title: `JICA Consultant Contract — ${originalTitle}`.slice(0, 500),
    sourceStatus: "OFFICIAL_CONSULTANT_NOTICE_PDF",
    sourcePublishedAt: notice.publishedAt,
    metadata: {
      publisher: "Japan International Cooperation Agency (JICA)",
      listingUrl: LISTINGS.find((item) => item.contractType === notice.contractType)?.url ?? source.listingUrl,
      contractType: notice.contractType,
      officialPdfUrl: notice.sourceUrl,
      originalJapaneseTitle: originalTitle,
      originalJapaneseCountryLabel: notice.countryLabel,
      mappedCountry: notice.country,
      sourceLanguage: "ja",
      translationReviewed: false,
      pdfTextExtracted: true,
      proposalDeadlineExtracted: Boolean(deadline),
      proposalDeadlinePrecision: deadline?.precision ?? null,
      proposalDeadlineUsesAssumedEndOfDay: deadline?.precision === "date-only",
      proposalDeadlineEvidence: deadline?.evidence ?? null,
      submissionPortalDetected: hasPartnerRoute ? "https://partner.jica.go.jp/" : null,
      eligibilityRequiresManualReview: true,
    },
    opportunity: {
      title: `JICA Consultant Contract — ${originalTitle}`.slice(0, 500),
      funder: source.organization,
      type: "TENDER",
      description,
      country: notice.country,
      eligibleCountries: [],
      sector: null,
      industry: "Consultancy and development cooperation",
      applicantTypes: [],
      businessStages: [],
      fundingType: null,
      fundingAmount: null,
      currency: null,
      minFunding: null,
      maxFunding: null,
      minRevenue: null,
      minEmployees: null,
      openingDate: notice.publishedAt,
      deadline: deadline?.deadline ?? null,
      applicationUrl: hasPartnerRoute ? "https://partner.jica.go.jp/" : null,
      sourceUrl: notice.sourceUrl,
      sourceName: source.name,
      eligibilityRequirements: [
        "Japanese-language consultancy procurement notice; review the original PDF and arrange a reliable translation before applying.",
        "Applicant eligibility has not been verified by Keren. Review the notice's competition-participation qualification section and current JICA consultant-contract guidelines.",
        "Confirm JICA/PARTNER registration requirements and whether the applicant's legal form and country of registration are acceptable.",
        "Do not assume that the project country is also the eligible applicant country.",
      ],
      requiredDocuments: [],
      keywords,
      status: "DRAFT",
      verificationStatus: "NEEDS_VERIFICATION",
    },
  };
}

async function mapWithConcurrency<T, R>(
  items: T[],
  concurrency: number,
  mapper: (item: T) => Promise<R>,
): Promise<Array<{ value?: R; error?: unknown }>> {
  const output: Array<{ value?: R; error?: unknown }> = new Array(items.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (true) {
      const index = cursor++;
      if (index >= items.length) return;
      try {
        output[index] = { value: await mapper(items[index]!) };
      } catch (error) {
        output[index] = { error };
      }
    }
  });
  await Promise.all(workers);
  return output;
}

export interface JicaDryRunPreviewItem {
  contractType: JicaContractType;
  externalId: string;
  title: string;
  originalJapaneseTitle: string;
  country: string | null;
  originalCountryLabel: string;
  publishedAt: string;
  deadline: string | null;
  deadlinePrecision: "date-and-time" | "date-only" | null;
  deadlineEvidence: string | null;
  officialPdfUrl: string;
  sourceLanguage: "ja";
  submissionPortal: string | null;
  status: "DRAFT";
  verificationStatus: "NEEDS_VERIFICATION";
  eligibilityStatus: "NEEDS_REVIEW";
  duplicateStatus: "not_checked_without_database_access";
}

export interface JicaDryRunPreviewResult {
  mode: "READ_ONLY_DRY_RUN";
  databaseReads: 0;
  databaseWrites: 0;
  listingsFetched: number;
  listingFailures: number;
  listingFailureReasons: string[];
  itemFailures: Array<{ externalId: string; error: string }>;
  scanned: number;
  skipped: number;
  failed: number;
  totalAvailable: number;
  processed: number;
  deferredForNextRun: number;
  batchLimit: number;
  items: JicaDryRunPreviewItem[];
}

/**
 * Fetches the two official JICA consultant listings and inspects at most the
 * configured batch of official PDFs. It deliberately does not query Prisma or
 * call runOpportunitySourceImport, so it cannot create or update database rows.
 */

export async function previewJicaConsultantOpportunities(): Promise<JicaDryRunPreviewResult> {
  const source = getOpportunitySourceDefinition("jica-consultant-contracts");

  if (!source) {
    throw new Error("JICA consultant source is not registered.");
  }

  if (source.method !== "HTML") {
    throw new Error("JICA consultant source must use the HTML listing connector.");
  }

  // This path deliberately uses an empty in-memory ID set. It does not
  // query Prisma and cannot create or update database records.
  const collected = await collectJicaListingNotices(
    new Set<string>(),
    MAX_NEW_NOTICES_PER_RUN,
    new Date(),
  );

  if (collected.listingsFetched === 0) {
    throw new Error(
      `Both official JICA listings failed: ${
        collected.listingFailureReasons.join("; ")
      }`,
    );
  }

  const uniqueNotices = collected.notices;
  const batch = selectBalancedJicaNotices(
    uniqueNotices,
    MAX_NEW_NOTICES_PER_RUN,
  );

  const outcomes = await mapWithConcurrency(batch, 2, async (notice) => {
    const bytes = await fetchJicaPdf(notice.sourceUrl);
    const pdfText = await extractPdfText(bytes);
    return makeNormalizedItem(notice, pdfText, source);
  });

  const items: JicaDryRunPreviewItem[] = [];
  const itemFailures: Array<{ externalId: string; error: string }> = [];
  let failed = collected.listingFailures;

  for (let index = 0; index < outcomes.length; index += 1) {
    const outcome = outcomes[index];

    if (!outcome?.value) {
      failed += 1;
      const notice = batch[index];
      const reason = outcome?.error;

      itemFailures.push({
        externalId: notice?.externalId ?? "unknown",
        error:
          reason instanceof Error
            ? reason.message
            : String(reason ?? "Unknown PDF processing error"),
      });
      continue;
    }

    const normalized = outcome.value;
    const metadata = normalized.metadata as
      | Record<string, unknown>
      | undefined;
    const deadline = normalized.opportunity.deadline;
    const notice = batch[index];

    if (!notice) continue;

    items.push({
      contractType: notice.contractType,
      externalId: notice.externalId,
      title: normalized.opportunity.title,
      originalJapaneseTitle: notice.title,
      country: notice.country,
      originalCountryLabel: notice.countryLabel,
      publishedAt: notice.publishedAt.toISOString(),
      deadline: deadline instanceof Date ? deadline.toISOString() : null,
      deadlinePrecision:
        metadata?.proposalDeadlinePrecision === "date-and-time" ||
        metadata?.proposalDeadlinePrecision === "date-only"
          ? metadata.proposalDeadlinePrecision
          : null,
      deadlineEvidence:
        typeof metadata?.proposalDeadlineEvidence === "string"
          ? metadata.proposalDeadlineEvidence
          : null,
      officialPdfUrl: notice.sourceUrl,
      sourceLanguage: "ja",
      submissionPortal:
        typeof metadata?.submissionPortalDetected === "string"
          ? metadata.submissionPortalDetected
          : null,
      status: "DRAFT",
      verificationStatus: "NEEDS_VERIFICATION",
      eligibilityStatus: "NEEDS_REVIEW",
      duplicateStatus: "not_checked_without_database_access",
    });
  }

  return {
    mode: "READ_ONLY_DRY_RUN",
    databaseReads: 0,
    databaseWrites: 0,
    listingsFetched: collected.listingsFetched,
    listingFailures: collected.listingFailures,
    listingFailureReasons: collected.listingFailureReasons,
    itemFailures,
    scanned: collected.scanned,
    skipped: collected.skipped,
    failed,
    totalAvailable: uniqueNotices.length,
    processed: batch.length,
    deferredForNextRun: Math.max(0, uniqueNotices.length - batch.length),
    batchLimit: MAX_NEW_NOTICES_PER_RUN,
    items,
  };
}



export async function importJicaConsultantOpportunities(
  adminUserId: string | null,
  trigger: "MANUAL" | "SCHEDULED" | "RETRY" = "MANUAL",
): Promise<OpportunitySourceImportResult> {
  const source = getOpportunitySourceDefinition("jica-consultant-contracts");

  if (!source) {
    throw new Error("JICA consultant source is not registered.");
  }

  if (source.method !== "HTML") {
    throw new Error("JICA consultant source must use the HTML listing connector.");
  }

  return runOpportunitySourceImport({
    source,
    adminUserId,
    trigger,
    fetchItems: async () => {
      // Read known IDs before crawling so pagination can stop as soon
      // as it finds enough unseen notices for the balanced batch.
      const sourceRecord = await db.opportunitySource.findUnique({
        where: { key: source.key },
        select: { id: true },
      });

      const knownIds = new Set<string>();

      if (sourceRecord) {
        const knownItems = await db.opportunitySourceItem.findMany({
          where: { sourceId: sourceRecord.id },
          select: { externalId: true },
        });

        for (const item of knownItems) {
          knownIds.add(item.externalId);
        }
      }

      const collected = await collectJicaListingNotices(
        knownIds,
        MAX_NEW_NOTICES_PER_RUN,
        new Date(),
      );

      if (collected.listingsFetched === 0) {
        throw new Error(
          `Both official JICA listings failed: ${
            collected.listingFailureReasons.join("; ")
          }`,
        );
      }

      const unseenNotices = collected.notices.filter(
        (notice) => !knownIds.has(notice.externalId),
      );

      const alreadyKnownCount =
        collected.notices.length - unseenNotices.length;

      const batch = selectBalancedJicaNotices(
        unseenNotices,
        MAX_NEW_NOTICES_PER_RUN,
      );

      const outcomes = await mapWithConcurrency(batch, 2, async (notice) => {
        const bytes = await fetchJicaPdf(notice.sourceUrl);
        const pdfText = await extractPdfText(bytes);
        return makeNormalizedItem(notice, pdfText, source);
      });

      const items: NormalizedOpportunitySourceItem[] = [];
      let failed = collected.listingFailures;

      for (const outcome of outcomes) {
        if (outcome.value) {
          items.push(outcome.value);
        } else {
          failed += 1;
        }
      }

      return {
        items,
        scanned: collected.scanned,
        skipped: collected.skipped + alreadyKnownCount,
        failed,
        totalAvailable: collected.notices.length,
      };
    },
  });
}
