import { describe, expect, it } from "vitest";
import {
  detectJicaPartnerSubmissionPortal,
  extractJicaProposalDeadline,
  mapJicaCountry,
  parseJicaConsultantListing,
  selectBalancedJicaNotices,
} from "./jica";

const now = new Date("2026-11-27T12:00:00.000Z");

function listingRow(args: {
  date?: string;
  country?: string;
  title?: string;
  pdf?: string;
}) {
  return `<tr>
    <td>${args.date ?? "2026年 11月25日"}</td>
    <td>${args.country ?? "アンゴラ"}</td>
    <td>${args.title ?? "アンゴラ国港湾運営管理アドバイザー"}</td>
    <td>1034KB</td>
    <td><a href="${args.pdf ?? "/ja/announce/pdf/20261125_265930_1_02.pdf"}">1034KB</a></td>
  </tr>`;
}

describe("JICA consultant listing parser", () => {
  it("accepts official contract-type 1 notice PDFs and preserves the Japanese title", () => {
    const html = `<table>${listingRow({})}</table>`;
    const result = parseJicaConsultantListing(html, "1", now);
    expect(result.scanned).toBe(1);
    expect(result.skipped).toBe(0);
    expect(result.notices).toHaveLength(1);
    expect(result.notices[0]).toMatchObject({
      externalId: "jica-consultant-1-20261125_265930_1_02",
      title: "アンゴラ国港湾運営管理アドバイザー",
      countryLabel: "アンゴラ",
      country: "Angola",
      sourceUrl: "https://www2.jica.go.jp/ja/announce/pdf/20261125_265930_1_02.pdf",
    });
  });

  it("accepts official PDF links when href is unquoted", () => {
    const html = listingRow({}).replace(
      'href="/ja/announce/pdf/20261125_265930_1_02.pdf"',
      'href=/ja/announce/pdf/20261125_265930_1_02.pdf',
    );

    const result = parseJicaConsultantListing(html, "1", now);

    expect(result.notices).toHaveLength(1);
    expect(result.notices[0]?.sourceUrl).toBe(
      "https://www2.jica.go.jp/ja/announce/pdf/20261125_265930_1_02.pdf",
    );
  });

  it("excludes Q&A PDFs and links from the wrong contract category", () => {
    const qAndA = listingRow({ pdf: "/ja/announce/pdf/20261125_000000_1_01.pdf" });
    const wrongType = listingRow({ pdf: "/ja/announce/pdf/20261125_265930_4_02.pdf" });
    const result = parseJicaConsultantListing(`<table>${qAndA}${wrongType}</table>`, "1", now);
    expect(result.notices).toHaveLength(0);
    expect(result.skipped).toBe(2);
  });

  it("rejects a non-JICA PDF URL", () => {
    const html = listingRow({ pdf: "https://example.com/notice.pdf" });
    const result = parseJicaConsultantListing(html, "1", now);
    expect(result.notices).toHaveLength(0);
    expect(result.skipped).toBe(1);
  });

  it("does not ingest stale notices", () => {
    const html = listingRow({ date: "2025年 01月31日" });
    const result = parseJicaConsultantListing(html, "1", now);
    expect(result.notices).toHaveLength(0);
    expect(result.skipped).toBe(1);
  });

  it("maps supported Japanese country labels and leaves unknown regions unmapped", () => {
    expect(mapJicaCountry("モザンビーク")).toBe("Mozambique");
    expect(mapJicaCountry("アジア地域")).toBeNull();
  });
});

describe("JICA batch fairness and submission portal detection", () => {
  it("alternates contract types while retaining newest-first order", () => {
    const typeOne = parseJicaConsultantListing(
      `<table>
        ${listingRow({
          title: "Type 1 newest",
          pdf: "/ja/announce/pdf/20261125_265930_1_02.pdf",
        })}
        ${listingRow({
          title: "Type 1 next",
          date: "2026年 11月24日",
          pdf: "/ja/announce/pdf/20261124_265931_1_02.pdf",
        })}
      </table>`,
      "1",
      now,
    ).notices;

    const typeFour = parseJicaConsultantListing(
      `<table>${listingRow({
        title: "Type 4 notice",
        pdf: "/ja/announce/pdf/20261125_265932_4_02.pdf",
      })}</table>`,
      "4",
      now,
    ).notices;

    const selected = selectBalancedJicaNotices(
      [...typeOne, ...typeFour],
      3,
    );

    expect(selected.map((notice) => notice.contractType)).toEqual([
      "1", "4", "1",
    ]);
    expect(selected.map((notice) => notice.title)).toEqual([
      "Type 1 newest",
      "Type 4 notice",
      "Type 1 next",
    ]);
  });

  it("does not infer PARTNER from an unrelated mention", () => {
    expect(
      detectJicaPartnerSubmissionPortal(
        "The applicant should register with PARTNER. 提出方法は郵送です。",
      ),
    ).toBe(false);
  });

  it("detects PARTNER in the submission-method section", () => {
    expect(
      detectJicaPartnerSubmissionPortal(
        "提出方法：国際キャリア総合情報サイトPARTNERから提出してください。",
      ),
    ).toBe(true);
  });
});

describe("JICA referenced schedule deadline and multi-section portal detection", () => {
  it("follows a proposal deadline reference to the section 2(3) schedule", () => {
    const text = `質問提出期限 2026年12月2日12時まで
      ６．プロポーザル等の提出（１）提出期限：上記２．（３）参照
      ２．担当部署・日程等（３）日程
      1資料ダウンロード期限2026年12月1日まで
      2企画競争説明書に対する質問2026年12月2日12時まで
      3質問への回答2026年12月7日まで
      4本見積額（電子入札システムへ2026年12月11日12時まで送信）、本見積書及び別見積書、プロポーザル等の提出日
      7見積書の開封2026年12月24日14時
      ３．競争参加資格`;

    const result = extractJicaProposalDeadline(text);

    expect(result).not.toBeNull();
    expect(result?.precision).toBe("date-and-time");
    expect(result?.deadline.toISOString()).toBe("2026-12-11T03:00:00.000Z");
    expect(result?.evidence).toContain("本見積額");
  });

  it("finds PARTNER in a later proposal-submission method section", () => {
    const text = `質問提出期限 2026年12月2日12時まで
      提出方法は Microsoft Forms とします。
      ６．プロポーザル等の提出（２）提出方法：国際キャリア総合情報サイトPARTNERを通じて行います。`;

    expect(detectJicaPartnerSubmissionPortal(text)).toBe(true);
  });
});

describe("JICA proposal deadline extraction", () => {
  it("extracts the proposal submission deadline rather than the questions deadline", () => {
    const text = `質問提出期限 2026年 12月 2日 12時まで\n質問への回答 2026年 12月 7日 まで\n4 本見積書及び別見積書、プロポ\nーザル等の提出期限 2026年 12月 11日 12時まで`;
    const result = extractJicaProposalDeadline(text);
    expect(result).not.toBeNull();
    expect(result?.precision).toBe("date-and-time");
    expect(result?.deadline.toISOString()).toBe("2026-12-11T03:00:00.000Z");
    expect(result?.evidence).toContain("提出期限");
  });

  it("extracts noon when the weekday and time are in Japanese parentheses", () => {
    const text =
      "本見積書及び別見積書、プロポーザル等の提出期限 2026年 12月 9日（水）（12時まで）";
    const result = extractJicaProposalDeadline(text);

    expect(result?.precision).toBe("date-and-time");
    expect(result?.deadline.toISOString()).toBe("2026-12-09T03:00:00.000Z");
  });

  it("does not mistake a question deadline for a proposal deadline", () => {
    const text = "質問提出期限 2026年 12月 2日 12時まで";
    expect(extractJicaProposalDeadline(text)).toBeNull();
  });

  it("uses end-of-day Japan time for a date-only proposal deadline", () => {
    const result = extractJicaProposalDeadline("提案書の提出期限 2026年 12月 11日まで");
    expect(result?.precision).toBe("date-only");
    expect(result?.deadline.toISOString()).toBe("2026-12-11T14:59:00.000Z");
  });
});
