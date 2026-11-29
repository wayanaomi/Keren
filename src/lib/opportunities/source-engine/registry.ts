import type { OpportunitySourceDefinition } from "./types";

/**
 * Only sources with an implemented connector belong here.
 * All database records are created disabled by default.
 */
export const OPPORTUNITY_SOURCE_REGISTRY: OpportunitySourceDefinition[] = [
  {
    key: "grants-gov",
    name: "Grants.gov",
    organization: "United States Government",
    category: "Government grants",
    method: "API",
    opportunityType: "GRANT",
    websiteUrl: "https://www.grants.gov/",
    listingUrl: "https://www.grants.gov/",
    pollIntervalMinutes: 1440,
  },
  {
    key: "ted",
    name: "Tenders Electronic Daily",
    organization: "European Union",
    category: "Public procurement",
    method: "API",
    opportunityType: "TENDER",
    websiteUrl: "https://ted.europa.eu/",
    listingUrl: "https://ted.europa.eu/",
    pollIntervalMinutes: 720,
  },
  {
    key: "jica-consultant-contracts",
    name: "JICA — Consultant Contract Procurement",
    organization: "Japan International Cooperation Agency (JICA)",
    category: "International consultancy procurement",
    method: "HTML",
    opportunityType: "TENDER",
    websiteUrl: "https://www.jica.go.jp/english/",
    listingUrl: "https://www2.jica.go.jp/ja/announce/index.php?contract=1",
    termsUrl: "https://www.jica.go.jp/announce/manual/guideline/consultant/20220330.html",
    pollIntervalMinutes: 1440,
  },
  {
    key: "fcdo-international-development-funding",
    name: "FCDO — International Development Funding",
    organization: "Foreign, Commonwealth & Development Office",
    category: "International development funding",
    method: "ATOM",
    opportunityType: "OTHER",
    websiteUrl: "https://www.gov.uk/international-development-funding",
    listingUrl:
      "https://www.gov.uk/international-development-funding.atom?fund_state%5B%5D=open",
    pollIntervalMinutes: 1440,
  },
  {
    key: "ncair-opportunities",
    name: "NCAIR — Official Opportunities",
    organization: "National Centre for Artificial Intelligence and Robotics (NCAIR), NITDA",
    category: "Nigerian AI, technology and innovation opportunities",
    method: "RSS",
    opportunityType: "OTHER",
    websiteUrl: "https://ncair.nitda.gov.ng/",
    listingUrl: "https://ncair.nitda.gov.ng/opportunities/",
    feedUrl: "https://ncair.nitda.gov.ng/feed/",
    // The official Opportunities page uses Jobs, Grants and Scholarships
    // categories. Do not ingest general news or learning articles as funding.
    feedCategoryAllowlist: [
      "jobs",
      "grants",
      "scholarships",
    ],
    // Older articles on the publisher page include closed 2025 programmes.
    // Require a recent publication date and retain all accepted records as drafts.
    maxFeedPublicationAgeDays: 180,
    pollIntervalMinutes: 1440,
  },
  {
    key: "tetfund-opportunities",
    name: "TETFund — Official Procurement and Funding Notices",
    organization: "Tertiary Education Trust Fund (TETFund), Nigeria",
    category: "Nigerian public-sector procurement and research funding",
    method: "HTML",
    opportunityType: "OTHER",
    websiteUrl: "https://www.tetfund.gov.ng/",
    listingUrl: "https://www.tetfund.gov.ng/news",
    pollIntervalMinutes: 1440,
  },
  {
    key: "tef-entrepreneurship-programme",
    automated: false,
    name: "Tony Elumelu Foundation — Entrepreneurship Programme",
    organization: "Tony Elumelu Foundation",
    category: "African entrepreneurship funding and training programme",
    method: "HTML",
    opportunityType: "GRANT",
    websiteUrl: "https://www.tonyelumelufoundation.org/",
    listingUrl: "https://www.tonyelumelufoundation.org/media/press-releases",
    termsUrl: "https://www.tonyelumelufoundation.org/terms-conditions",
    pollIntervalMinutes: 1440,
  },
  {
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
  },
  {
    key: "seedstars-open-calls",
    automated: false,
    name: "Seedstars — Public Open Calls",
    organization: "Seedstars",
    category: "Accelerators and startup programmes",
    method: "HTML",
    opportunityType: "OTHER",
    websiteUrl: "https://www.seedstars.com/",
    listingUrl: "https://www.seedstars.com/community/entrepreneurs/programs/",
    pollIntervalMinutes: 1440,
  },
  {
    key: "act-foundation-grant-cycle",
    automated: true,
    name: "ACT Foundation — 2027 Grant Cycle",
    organization: "Aspire Coronation Trust Foundation (ACT Foundation)",
    category: "African social-impact grants",
    method: "HTML",
    opportunityType: "GRANT",
    websiteUrl: "https://www.actrustfoundation.org/",
    listingUrl: "https://www.actrustfoundation.org/grant_application",
    pollIntervalMinutes: 1440,
  },
  {
    key: "wellcome-research-schemes",
    name: "Wellcome — Research Funding Schemes",
    organization: "Wellcome",
    category: "International health and biomedical research funding",
    method: "HTML",
    opportunityType: "GRANT",
    websiteUrl: "https://wellcome.org/",
    listingUrl:
      "https://wellcome.org/research-funding/guidance/prepare-to-apply/scheme-application-deadlines",
    termsUrl:
      "https://wellcome.org/about-us/our-people/governance/privacy-and-terms",
    pollIntervalMinutes: 1440,
  },
];

export function getOpportunitySourceDefinition(
  key: string,
): OpportunitySourceDefinition | undefined {
  return OPPORTUNITY_SOURCE_REGISTRY.find(
    (source) => source.key === key,
  );
}
