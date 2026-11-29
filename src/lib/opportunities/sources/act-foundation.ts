import { getOpportunitySourceDefinition } from "../source-engine/registry";
import { runOpportunitySourceImport } from "../source-engine/runner";
import type {
  NormalizedOpportunitySourceItem,
  OpportunitySourceFetchResult,
  OpportunitySourceImportResult,
  OpportunitySourceDefinition,
} from "../source-engine/types";

const ACT_PUBLISHER_HOSTS = new Set([
  "actrustfoundation.org",
  "www.actrustfoundation.org",
]);
const ACT_CONNECT_HOST = "actconnect.actrustfoundation.org";
const ACT_GRANT_PAGE_TITLE = "2027 Grant Cycle";
const ACT_PROGRAMME_NAME = "2027 GRANT APPLICATION";
const ACT_SHORT_URL = "https://tinyurl.com/ACT2027GRANTCYCLE";
const REQUEST_TIMEOUT_MS = 30_000;
const MAX_HTML_BYTES = 4 * 1024 * 1024;
const MAX_SCRIPT_BYTES = 512 * 1024;
const REQUEST_DELAY_MS = 1_500;

const lastRequestAtByHost = new Map<string, number>();

interface GrantCycleConfig {
  opensAt: Date;
  closesAt: Date;
  shortApplicationUrl: string;
}

export interface ACTFoundationParseResult {
  items: NormalizedOpportunitySourceItem[];
  scanned: number;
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

function normalize(value: string): string {
  return plainText(value).toLowerCase().replace(/[?!.:]+$/g, "").trim();
}

function isOfficialPublisherUrl(url: URL): boolean {
  return (
    url.protocol === "https:" &&
    ACT_PUBLISHER_HOSTS.has(url.hostname.toLowerCase()) &&
    !url.username &&
    !url.password &&
    !url.port
  );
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

function extractGrantScriptUrl(html: string, pageUrl: string): string {
  const scripts = Array.from(
    html.matchAll(/<script\b([^>]*)>/gi),
    (match) => getAttribute(match[1] ?? "", "src"),
  );
  const scriptPath = scripts.find(
    (value): value is string => Boolean(value && /\/grant-2027\.js(?:\?|$)/i.test(value)),
  );

  if (!scriptPath) {
    throw new Error("ACT Foundation page did not reference its 2027 grant-cycle script.");
  }

  const scriptUrl = new URL(scriptPath, pageUrl);
  if (!isOfficialPublisherUrl(scriptUrl)) {
    throw new Error("ACT Foundation grant-cycle script is not hosted on the official publisher domain.");
  }
  return scriptUrl.toString();
}

function parseDateConstant(script: string, name: "opens" | "closes"): Date {
  const pattern = new RegExp(
    `const\\s+${name}\\s*=\\s*Date\\.parse\\(\\s*(['"])(.*?)\\1\\s*\\)`,
    "i",
  );
  const match = script.match(pattern);
  const parsed = match?.[2] ? new Date(match[2]) : new Date(Number.NaN);
  if (!Number.isFinite(parsed.getTime())) {
    throw new Error(`ACT Foundation script did not contain a valid ${name} date.`);
  }
  return parsed;
}

function parseGrantCycleConfig(script: string): GrantCycleConfig {
  const applicationMatch = script.match(
    /const\s+applicationUrl\s*=\s*(['"])(.*?)\1\s*;/i,
  );
  const shortApplicationUrl = applicationMatch?.[2];
  if (!shortApplicationUrl) {
    throw new Error("ACT Foundation script did not contain the 2027 application URL.");
  }

  const parsedUrl = new URL(shortApplicationUrl);
  if (
    parsedUrl.toString() !== ACT_SHORT_URL ||
    parsedUrl.protocol !== "https:" ||
    parsedUrl.hostname !== "tinyurl.com"
  ) {
    throw new Error("ACT Foundation published an unexpected application redirect; refusing to trust it automatically.");
  }

  const opensAt = parseDateConstant(script, "opens");
  const closesAt = parseDateConstant(script, "closes");
  if (closesAt.getTime() <= opensAt.getTime()) {
    throw new Error("ACT Foundation grant-cycle closing date is not after its opening date.");
  }

  return { opensAt, closesAt, shortApplicationUrl };
}

function extractHeadingBlocks(html: string): Array<{
  level: number;
  text: string;
  end: number;
  start: number;
}> {
  return Array.from(
    html.matchAll(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1\s*>/gi),
    (match) => ({
      level: Number(match[1]),
      text: plainText(match[2] ?? ""),
      start: match.index ?? 0,
      end: (match.index ?? 0) + match[0].length,
    }),
  );
}

function findSectionByHeading(html: string, heading: string): string | null {
  const sections = Array.from(html.matchAll(/<section\b[^>]*>[\s\S]*?<\/section\s*>/gi));
  for (const match of sections) {
    const sectionHtml = match[0];
    if (extractHeadingBlocks(sectionHtml).some((item) => normalize(item.text) === normalize(heading))) {
      return sectionHtml;
    }
  }
  return null;
}

function contentAfterHeading(sectionHtml: string, heading: string): string {
  const headings = extractHeadingBlocks(sectionHtml);
  const index = headings.findIndex((item) => normalize(item.text) === normalize(heading));
  if (index < 0) return "";
  const current = headings[index];
  const next = headings[index + 1];
  return sectionHtml.slice(current.end, next?.start ?? sectionHtml.length);
}

function listItems(html: string): string[] {
  return Array.from(html.matchAll(/<li\b[^>]*>([\s\S]*?)<\/li\s*>/gi))
    .map((match) => plainText(match[1] ?? ""))
    .filter(Boolean);
}

function extractPriorityAreas(html: string): Array<{ name: string; details: string[] }> {
  const articles = Array.from(
    html.matchAll(/<article\b(?=[^>]*\bclass\s*=\s*(['"])[^'"]*\bgrant-focus\b[^'"]*\1)[^>]*>([\s\S]*?)<\/article\s*>/gi),
  );

  const areas = articles.map((match) => {
    const articleHtml = match[2] ?? "";
    const heading = extractHeadingBlocks(articleHtml).find((item) => item.level === 3)?.text;
    const details = [
      ...Array.from(articleHtml.matchAll(/<p\b[^>]*>([\s\S]*?)<\/p\s*>/gi), (item) => plainText(item[1] ?? "")),
      ...listItems(articleHtml),
    ].filter(Boolean);
    return { name: heading ?? "", details };
  }).filter((area) => area.name && area.details.length > 0);

  const expected = ["Health", "Environment", "Entrepreneurship", "Leadership"];
  const found = new Set(areas.map((area) => area.name.toLowerCase()));
  if (expected.some((name) => !found.has(name.toLowerCase()))) {
    throw new Error("ACT Foundation funding-priority section is incomplete or has changed; refusing to import a partial grant record.");
  }

  return areas;
}

function resolveApplicationDateStatus(opensAt: Date, closesAt: Date, now: Date): "UPCOMING" | "OPEN" | "CLOSED" {
  if (now.getTime() < opensAt.getTime()) return "UPCOMING";
  if (now.getTime() < closesAt.getTime()) return "OPEN";
  return "CLOSED";
}

export function validateACTFoundationApplicationDestination(value: string): string {
  const url = new URL(value);
  if (
    url.protocol !== "https:" ||
    url.hostname.toLowerCase() !== ACT_CONNECT_HOST ||
    !url.pathname.startsWith("/secure/subscriber/programmes/") ||
    url.searchParams.get("programmeName") !== ACT_PROGRAMME_NAME ||
    url.username ||
    url.password ||
    url.port
  ) {
    throw new Error("ACT Foundation application redirect did not resolve to the expected official ACT Connect programme.");
  }
  return url.toString();
}

export function parseACTFoundationGrantCycle(
  html: string,
  script: string,
  resolvedApplicationUrl: string,
  source: OpportunitySourceDefinition,
  now = new Date(),
): ACTFoundationParseResult {
  const normalizedPage = normalize(plainText(html));
  if (!normalizedPage.includes(normalize(ACT_GRANT_PAGE_TITLE))) {
    throw new Error("ACT Foundation page does not identify the 2027 Grant Cycle.");
  }

  const config = parseGrantCycleConfig(script);
  const applicationUrl = validateACTFoundationApplicationDestination(resolvedApplicationUrl);
  const priorityAreas = extractPriorityAreas(html);

  const eligibilitySection = findSectionByHeading(html, "Is your organisation eligible?");
  if (!eligibilitySection) {
    throw new Error("ACT Foundation eligibility section was not found.");
  }
  const eligibilityRequirements = listItems(
    contentAfterHeading(eligibilitySection, "Is your organisation eligible?"),
  );
  if (eligibilityRequirements.length < 5) {
    throw new Error("ACT Foundation eligibility requirements appear incomplete; refusing to import.");
  }

  const exclusions = listItems(
    contentAfterHeading(eligibilitySection, "Who cannot receive a grant?"),
  );
  if (exclusions.length < 3) {
    throw new Error("ACT Foundation applicant-exclusion rules appear incomplete; refusing to import.");
  }

  const fullText = plainText(html);
  const durationMatch = fullText.match(/Funding duration\s*:\s*([\d]+\s*[–-]\s*[\d]+\s*months)/i);
  if (!durationMatch) {
    throw new Error("ACT Foundation funding duration was not found.");
  }

  const aboutSection = findSectionByHeading(html, "Scaling proven solutions");
  const aboutText = aboutSection
    ? Array.from(aboutSection.matchAll(/<p\b[^>]*>([\s\S]*?)<\/p\s*>/gi), (match) => plainText(match[1] ?? ""))
        .filter(Boolean)
        .join(" ")
    : "ACT Foundation supports scalable, high-impact interventions across Africa.";

  const opensAt = config.opensAt;
  const closesAt = config.closesAt;
  const sourceStatus = resolveApplicationDateStatus(opensAt, closesAt, now);
  const priorityNames = priorityAreas.map((area) => area.name);
  const priorityText = priorityAreas
    .map((area) => `${area.name}: ${area.details.join(" ")}`)
    .join(" ");
  const description = [
    `${ACT_GRANT_PAGE_TITLE} offers scale-up grants for proven interventions creating sustainable impact across Africa.`,
    aboutText,
    `Funding priorities: ${priorityText}`,
    `Funding duration: ${durationMatch[1]}.`,
    `Applications open ${opensAt.toISOString()} and close ${closesAt.toISOString()}.`,
    "Applicants must review the official eligibility criteria and submit one application per organisation in English. Applications cannot be revised after submission.",
  ].join(" ");

  const item: NormalizedOpportunitySourceItem = {
    externalId: "act-foundation-2027-grant-cycle",
    identityReference: "act-foundation-2027-grant-cycle",
    sourceUrl: source.listingUrl,
    canonicalUrl: source.listingUrl,
    title: "ACT Foundation 2027 Grant Cycle",
    sourceStatus,
    sourcePublishedAt: null,
    sourceUpdatedAt: null,
    metadata: {
      publisher: "Aspire Coronation Trust Foundation (ACT Foundation)",
      grantCycle: "2027",
      sourceListingUrl: source.listingUrl,
      officialPublisherHost: "www.actrustfoundation.org",
      grantCycleScript: "grant-2027.js (loaded from the official grant page)",
      originalApplicationRedirect: config.shortApplicationUrl,
      resolvedApplicationUrl: applicationUrl,
      applicationProgrammeName: ACT_PROGRAMME_NAME,
      sourceStatus,
      opensAt: opensAt.toISOString(),
      closesAt: closesAt.toISOString(),
      fundingType: "Scale-up grants",
      fundingDuration: durationMatch[1],
      priorityAreas: priorityAreas.map((area) => ({ name: area.name, details: area.details })),
      eligibilityRequirements,
      excludedApplicants: exclusions,
      matchingFundsRequired: false,
      previousFundingEvidenceRequired: false,
      applicationInstructions: [
        "Submit one application per organisation.",
        "Applications must be in English.",
        "Applications cannot be revised after submission.",
      ],
    },
    opportunity: {
      title: "ACT Foundation 2027 Grant Cycle",
      funder: "Aspire Coronation Trust Foundation (ACT Foundation)",
      type: "GRANT",
      description,
      country: null,
      eligibleCountries: [],
      sector: "Social Impact",
      industry: null,
      applicantTypes: [],
      businessStages: [],
      fundingType: "Scale-up grant",
      fundingAmount: null,
      currency: null,
      minFunding: null,
      maxFunding: null,
      minRevenue: null,
      minEmployees: null,
      openingDate: opensAt,
      deadline: closesAt,
      applicationUrl,
      sourceUrl: source.listingUrl,
      sourceName: source.name,
      eligibilityRequirements,
      requiredDocuments: [],
      keywords: [
        "ACT Foundation",
        "2027 Grant Cycle",
        "Africa",
        "Health",
        "Environment",
        "Entrepreneurship",
        "Leadership",
        "Scale-up grant",
        "Social impact",
      ],
      status: "DRAFT",
      verificationStatus: "NEEDS_VERIFICATION",
    },
  };

  // Guard against accidental loss of one of the four official focus areas.
  if (priorityNames.length !== 4) {
    throw new Error("ACT Foundation priority-area count changed; review the parser before importing.");
  }

  return { items: [item], scanned: 1, skipped: 0 };
}

async function waitForHostDelay(url: URL): Promise<void> {
  const host = url.hostname.toLowerCase();
  const lastRequestAt = lastRequestAtByHost.get(host) ?? 0;
  const remaining = REQUEST_DELAY_MS - (Date.now() - lastRequestAt);
  if (lastRequestAt > 0 && remaining > 0) {
    await new Promise<void>((resolve) => setTimeout(resolve, remaining));
  }
  lastRequestAtByHost.set(host, Date.now());
}

async function readBoundedBody(response: Response, maxBytes: number, label: string): Promise<string> {
  const contentLength = Number(response.headers.get("content-length"));
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    throw new Error(`${label} exceeds the response-size limit.`);
  }
  if (!response.body) throw new Error(`${label} has no readable response body.`);

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      throw new Error(`${label} exceeds the response-size limit.`);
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

async function fetchOfficialText(urlValue: string, label: string, maxBytes: number): Promise<{ text: string; finalUrl: string; contentType: string }> {
  const requestedUrl = new URL(urlValue);
  if (!isOfficialPublisherUrl(requestedUrl)) {
    throw new Error(`${label} URL is not on the official ACT Foundation domain.`);
  }
  await waitForHostDelay(requestedUrl);

  const response = await fetch(requestedUrl, {
    method: "GET",
    headers: {
      Accept: "text/html,application/xhtml+xml,application/javascript,text/javascript,*/*;q=0.8",
      "User-Agent": "Keren Opportunity Discovery/1.0 (+https://keren.chopute.com)",
    },
    cache: "no-store",
    redirect: "follow",
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });

  if (!response.ok) {
    throw new Error(`${label} returned HTTP ${response.status}.`);
  }
  const finalUrl = new URL(response.url || requestedUrl.toString());
  if (!isOfficialPublisherUrl(finalUrl)) {
    throw new Error(`${label} redirected outside the official ACT Foundation domain.`);
  }
  const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
  const text = await readBoundedBody(response, maxBytes, label);
  return { text, finalUrl: finalUrl.toString(), contentType };
}

async function resolveApplicationRedirect(shortUrl: string): Promise<string> {
  if (shortUrl !== ACT_SHORT_URL) {
    throw new Error("ACT Foundation application redirect differs from the reviewed publisher URL.");
  }
  const short = new URL(shortUrl);
  await waitForHostDelay(short);
  const response = await fetch(short, {
    method: "GET",
    headers: {
      Accept: "text/html,application/xhtml+xml",
      "User-Agent": "Keren Opportunity Discovery/1.0 (+https://keren.chopute.com)",
    },
    cache: "no-store",
    redirect: "follow",
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });

  const finalUrl = response.url;
  // The response is only used to inspect the final redirect destination, not to ingest portal content.
  await response.body?.cancel();
  if (!response.ok) {
    throw new Error(`ACT Foundation application redirect returned HTTP ${response.status}.`);
  }
  return validateACTFoundationApplicationDestination(finalUrl);
}

async function fetchACTFoundationGrantCycle(
  source: OpportunitySourceDefinition,
): Promise<OpportunitySourceFetchResult> {
  if (source.method !== "HTML") {
    throw new Error("ACT Foundation source must be configured as an HTML source.");
  }

  const page = await fetchOfficialText(source.listingUrl, "ACT Foundation grant page", MAX_HTML_BYTES);
  if (!page.contentType.includes("text/html") && !page.contentType.includes("application/xhtml+xml")) {
    throw new Error("ACT Foundation grant page did not return an HTML document.");
  }

  const scriptUrl = extractGrantScriptUrl(page.text, page.finalUrl);
  const scriptResponse = await fetchOfficialText(scriptUrl, "ACT Foundation grant-cycle script", MAX_SCRIPT_BYTES);
  if (
    !scriptResponse.contentType.includes("javascript") &&
    !scriptResponse.contentType.includes("ecmascript") &&
    !scriptResponse.contentType.includes("text/plain")
  ) {
    throw new Error("ACT Foundation grant-cycle script did not return JavaScript content.");
  }

  const config = parseGrantCycleConfig(scriptResponse.text);
  const resolvedApplicationUrl = await resolveApplicationRedirect(config.shortApplicationUrl);
  const parsed = parseACTFoundationGrantCycle(
    page.text,
    scriptResponse.text,
    resolvedApplicationUrl,
    source,
  );

  return {
    items: parsed.items,
    scanned: parsed.scanned,
    skipped: parsed.skipped,
    totalAvailable: parsed.items.length,
  };
}

function getACTFoundationSource(): OpportunitySourceDefinition {
  const source = getOpportunitySourceDefinition("act-foundation-grant-cycle");
  if (!source) throw new Error("ACT Foundation source is not registered.");
  if (source.method !== "HTML") throw new Error("ACT Foundation source is not configured as an HTML listing.");
  return source;
}

/** Fetch and normalize the official source without writing any database records. */
export async function previewACTFoundationGrantCycle(): Promise<OpportunitySourceFetchResult> {
  return fetchACTFoundationGrantCycle(getACTFoundationSource());
}

/** Import the official ACT Foundation 2027 grant cycle through Keren's shared runner. */
export async function importACTFoundationGrantCycle(
  adminUserId: string | null,
  trigger: "MANUAL" | "SCHEDULED" | "RETRY" = "MANUAL",
): Promise<OpportunitySourceImportResult> {
  const source = getACTFoundationSource();
  return runOpportunitySourceImport({
    source,
    adminUserId,
    trigger,
    fetchItems: () => fetchACTFoundationGrantCycle(source),
  });
}
