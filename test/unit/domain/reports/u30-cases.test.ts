/**
 * The U 30 preview case by case (final audit of PR #178, 2026-12): which line, which period, and
 * above all whether Kz 095 is withheld as long as anything is missing or unclassified. Rules after
 * the BMF guides U 1a (points 1, 7, 15, 25, 35) and U 13a. Invented documents only.
 */
import { describe, expect, it } from "vitest";

import type { ReportDeadline } from "../../../../src/domain/reports/shared.js";
import { checkU30Account, u30Preview, u30Sentence } from "../../../../src/domain/reports/u30.js";
import { resolvePeriod } from "../../../../src/domain/reports/vat.js";
import { SevdeskError } from "../../../../src/sevdesk/errors.js";
import { type FakeRoute, FakeSevdeskClient } from "../../../helpers/fake-client.js";
import {
  AUSTRIAN_SUPPLIER,
  type DocSpec,
  type PartySpec,
  u30Routes,
  u30Scenario,
} from "./u30-routes.js";

const TODAY = "2026-12-20";
const month = (value: number, year = 2026) => resolvePeriod({ year, month: value });

interface RunOptions {
  readonly period?: ReturnType<typeof month> | undefined;
  readonly smallBusiness?: boolean | undefined;
  readonly parties?: readonly PartySpec[] | undefined;
  readonly before?: readonly FakeRoute[] | undefined;
  readonly maxDocuments?: number | undefined;
  readonly deadline?: ReportDeadline | undefined;
}

async function preview(specs: readonly DocSpec[], options: RunOptions = {}) {
  const client = new FakeSevdeskClient([
    ...(options.before ?? []),
    ...u30Routes(u30Scenario(specs), options.parties),
  ]);
  const report = await u30Preview(
    client,
    {
      period: options.period ?? month(3),
      today: TODAY,
      smallBusiness: options.smallBusiness,
      maxDocuments: options.maxDocuments,
    },
    { deadline: options.deadline },
  );
  return {
    client,
    report,
    /** "000=100.00 022=100.00/20.00": base and tax per line. */
    lines: report.lines
      .map((line) =>
        [
          line.kz,
          [line.base?.amount, line.tax?.amount].filter((x) => x !== undefined).join("/"),
        ].join("="),
      )
      .join(" "),
    kz095: report.estimate?.amount.amount,
    reasons: report.apart.map((entry) => entry.reason).join("\n"),
    notes: report.notes.join("\n"),
    zm: report.zm.entries.map((entry) => `${entry.kind} ${entry.vatId} ${entry.amount.amount}`),
  };
}

const MARCH = "2026-03-15";
const supplier = (fields: Omit<PartySpec, "id">): PartySpec => ({ id: 1003, ...fields });

describe("where one document goes", () => {
  interface Case {
    readonly name: string;
    readonly doc: DocSpec;
    readonly smallBusiness?: boolean;
    readonly parties?: readonly PartySpec[];
    /** Lines, or a word of the reason when it is listed apart (then there is no Kz 095). */
    readonly lines?: string;
    readonly apart?: string | RegExp;
    readonly kz095?: string;
    readonly zm?: readonly string[];
  }
  const EU = "DE123456789";
  const cases: readonly Case[] = [
    {
      name: "20 % sale",
      doc: { date: MARCH, rate: "20" },
      lines: "000=100.00 022=100.00/20.00",
      kz095: "20.00",
    },
    {
      name: "13 % sale",
      doc: { date: MARCH, rate: "13" },
      lines: "000=100.00 006=100.00/13.00",
      kz095: "13.00",
    },
    {
      name: "10 % sale",
      doc: { date: MARCH, rate: "10" },
      lines: "000=100.00 029=100.00/10.00",
      kz095: "10.00",
    },
    { name: "0 % default sale", doc: { date: MARCH, rate: "0" }, apart: "0 %" },
    { name: "19 % sale", doc: { date: MARCH, rate: "19" }, apart: /Kz 037.*One-Stop-Shop/s },
    { name: "7 % sale", doc: { date: MARCH, rate: "7" }, apart: "One-Stop-Shop" },
    {
      name: "4.9 % sale before July 2026",
      doc: { date: MARCH, rate: "4.9" },
      apart: "1 July 2026",
    },
    {
      name: "20 % revenue voucher",
      doc: { kind: "revenue_voucher", date: MARCH, rate: "20" },
      lines: "000=100.00 022=100.00/20.00",
      kz095: "20.00",
    },
    {
      name: "20 % credit note",
      doc: { kind: "credit_note", date: MARCH, rate: "20" },
      lines: "000=-100.00 022=-100.00/-20.00",
      kz095: "-20.00",
    },
    {
      name: "credit note without category",
      doc: { kind: "credit_note", date: MARCH, rate: "20", extra: { bookingCategory: null } },
      apart: "booking category",
    },
    {
      name: "commission credit note",
      doc: {
        kind: "credit_note",
        date: MARCH,
        rate: "20",
        vatNumber: "ATU12345678",
        extra: { bookingCategory: "PROVISION" },
      },
      lines: "060=20.00",
      kz095: "-20.00",
    },
    {
      name: "cancellation",
      doc: { date: MARCH, rate: "20", net: "-100", tax: "-20", extra: { invoiceType: "SR" } },
      lines: "000=-100.00 022=-100.00/-20.00",
      kz095: "-20.00",
    },
    {
      name: "missing tax type",
      doc: { date: MARCH, rate: "20", taxType: null },
      apart: "tax type",
    },
    { name: "noteu", doc: { date: MARCH, rate: "0", taxType: "noteu" }, apart: "Kz 011" },
    {
      name: "custom above 0 %",
      doc: { date: MARCH, rate: "13", taxType: "custom", vatNumber: EU },
      apart: "13 %",
    },
    {
      name: "custom, EU buyer",
      doc: { date: MARCH, rate: "0", taxType: "custom", vatNumber: EU },
      lines: "",
      kz095: "0.00",
      zm: [`S ${EU} 100.00`],
    },
    { name: "custom, no UID", doc: { date: MARCH, rate: "0", taxType: "custom" }, apart: "No UID" },
    {
      name: "custom, Austrian buyer",
      doc: { date: MARCH, rate: "0", taxType: "custom", vatNumber: "ATU12345678" },
      apart: "Austrian UID",
    },
    {
      name: "custom, malformed Austrian UID",
      doc: { date: MARCH, rate: "0", taxType: "custom", vatNumber: "AT 1234" },
      apart: "Austrian UID",
    },
    {
      name: "custom, bare U number",
      doc: { date: MARCH, rate: "0", taxType: "custom", vatNumber: "U12345678" },
      apart: "UID",
    },
    {
      name: "custom, Swiss buyer",
      doc: { date: MARCH, rate: "0", taxType: "custom", vatNumber: "CHE123456789" },
      apart: "outside the EU",
    },
    {
      name: "custom, British buyer",
      doc: { date: MARCH, rate: "0", taxType: "custom", vatNumber: "GB123456789" },
      apart: "outside the EU",
    },
    {
      name: "custom, Northern Irish buyer",
      doc: { date: MARCH, rate: "0", taxType: "custom", vatNumber: "XI123456789" },
      apart: "goods only",
    },
    {
      name: "eu, EU buyer",
      doc: { date: MARCH, rate: "0", taxType: "eu", vatNumber: EU },
      lines: "000=100.00 017=100.00",
      kz095: "0.00",
      zm: [`L ${EU} 100.00`],
    },
    {
      name: "eu, Northern Irish buyer",
      doc: { date: MARCH, rate: "0", taxType: "eu", vatNumber: "XI123456789" },
      lines: "000=100.00 017=100.00",
      kz095: "0.00",
      zm: ["L XI123456789 100.00"],
    },
    { name: "eu, no UID", doc: { date: MARCH, rate: "0", taxType: "eu" }, apart: "No UID" },
    {
      name: "eu, wrong format",
      doc: { date: MARCH, rate: "0", taxType: "eu", vatNumber: "DE12" },
      apart: "format",
    },
    {
      name: "eu on a Kleinunternehmer account",
      smallBusiness: true,
      doc: { date: MARCH, rate: "0", taxType: "eu", vatNumber: EU },
      apart: "Kleinunternehmer",
    },
    {
      name: "custom on a Kleinunternehmer account",
      smallBusiness: true,
      doc: { date: MARCH, rate: "0", taxType: "custom", vatNumber: EU },
      lines: "",
      kz095: "0.00",
      zm: [`S ${EU} 100.00`],
    },
    {
      name: "ss sale",
      smallBusiness: true,
      doc: { date: MARCH, rate: "0", taxType: "ss" },
      lines: "000=100.00 016=100.00",
      kz095: "0.00",
    },
    {
      name: "20 % expense",
      doc: { kind: "expense_voucher", date: MARCH, rate: "20" },
      lines: "060=20.00",
      kz095: "-20.00",
    },
    {
      name: "19 % expense",
      doc: { kind: "expense_voucher", date: MARCH, rate: "19" },
      apart: "foreign VAT",
    },
    {
      name: "4.9 % expense before July 2026",
      doc: { kind: "expense_voucher", date: MARCH, rate: "4.9" },
      apart: "1 July 2026",
    },
    {
      name: "0 % expense",
      doc: { kind: "expense_voucher", date: MARCH, rate: "0" },
      lines: "060=0.00",
      kz095: "0.00",
    },
    {
      name: "0 % expense that carries VAT",
      doc: { kind: "expense_voucher", date: MARCH, rate: "0", tax: "19" },
      apart: "carries VAT",
    },
    {
      name: "10 % expense, Italian supplier",
      parties: [supplier({ vatNumber: "IT12345678901" })],
      doc: { kind: "expense_voucher", date: MARCH, rate: "10" },
      apart: "supplier abroad",
    },
    {
      name: "0 % expense, Irish supplier known by address",
      parties: [supplier({ country: "IE" })],
      doc: { kind: "expense_voucher", date: MARCH, rate: "0" },
      apart: "supplier abroad",
    },
    {
      name: "20 % expense, Austrian address only",
      parties: [supplier({ country: "AT" })],
      doc: { kind: "expense_voucher", date: MARCH, rate: "20" },
      lines: "060=20.00",
      kz095: "-20.00",
    },
    {
      name: "20 % expense, Austrian UID and a German address",
      parties: [supplier({ vatNumber: "ATU12345678", country: "DE" })],
      doc: { kind: "expense_voucher", date: MARCH, rate: "20" },
      lines: "060=20.00",
      kz095: "-20.00",
    },
    {
      name: "eu expense",
      doc: { kind: "expense_voucher", date: MARCH, rate: "0", taxType: "eu" },
      apart: "acquisitions",
    },
    {
      name: "ss expense",
      doc: { kind: "expense_voucher", date: MARCH, rate: "0", taxType: "ss" },
      lines: "",
      kz095: "0.00",
    },
    {
      name: "ss expense that carries VAT",
      doc: { kind: "expense_voucher", date: MARCH, rate: "20", taxType: "ss" },
      apart: "ss",
    },
  ];

  it.each(cases)("$name", async (test) => {
    const result = await preview([test.doc], {
      smallBusiness: test.smallBusiness,
      parties: test.parties ?? [AUSTRIAN_SUPPLIER],
    });
    if (test.apart === undefined) {
      expect(result.reasons).toBe("");
      expect(result.lines).toBe(test.lines);
      expect(result.kz095).toBe(test.kz095);
    } else {
      expect(result.lines).toBe("");
      expect(result.reasons).toMatch(test.apart);
      expect(result.kz095).toBeUndefined();
    }
    expect(result.zm).toEqual(test.zm ?? []);
  });
});

describe("the month a document counts in", () => {
  const months = async (doc: DocSpec, parties?: readonly PartySpec[]) => {
    const found: string[] = [];
    for (const [year, value] of [
      [2025, 12],
      [2026, 1],
      [2026, 2],
      [2026, 3],
      [2026, 4],
      [2026, 5],
    ] as const) {
      const { report } = await preview([doc], { period: month(value, year), parties });
      if (report.coverage.documentsInPeriod > 0) found.push(`${String(year)}-${String(value)}`);
    }
    return found;
  };
  const late = { delivery: "2026-03-31", date: "2026-04-05" };

  it.each([
    ["default invoice", { ...late, rate: "20" }, "2026-4"],
    ["default revenue voucher", { ...late, rate: "20", kind: "revenue_voucher" }, "2026-4"],
    ["ss invoice", { ...late, rate: "0", taxType: "ss" }, "2026-4"],
    ["noteu invoice", { ...late, rate: "0", taxType: "noteu" }, "2026-4"],
    ["eu supply (U 13a: the invoice month)", { ...late, rate: "0", taxType: "eu" }, "2026-4"],
    [
      "custom service (U 13a: a later invoice changes nothing)",
      { ...late, rate: "0", taxType: "custom" },
      "2026-3",
    ],
    [
      "at most one month later",
      { delivery: "2026-01-15", date: "2026-03-20", rate: "20" },
      "2026-2",
    ],
    [
      "over the turn of the year",
      { delivery: "2025-12-31", date: "2026-01-04", rate: "20" },
      "2026-1",
    ],
    [
      "the end of a service period",
      { delivery: "2026-01-01", deliveryUntil: "2026-02-28", date: "2026-02-10", rate: "20" },
      "2026-2",
    ],
    ["no delivery date", { delivery: null, date: "2026-03-10", rate: "20" }, "2026-3"],
    [
      "an invoice before the supply",
      { delivery: "2026-03-10", date: "2026-02-10", rate: "20" },
      "2026-3",
    ],
    [
      "an expense counts once supply and invoice exist",
      { ...late, rate: "20", kind: "expense_voucher" },
      "2026-4",
    ],
    ["a credit note counts when written", { ...late, rate: "20", kind: "credit_note" }, "2026-4"],
  ] as const)("%s", async (_name, doc, expected) => {
    expect(await months(doc as DocSpec)).toEqual([expected]);
  });

  it("4.9 % follows the supply date, not the invoice", async () => {
    const june = await preview([{ delivery: "2026-06-30", date: "2026-07-03", rate: "4.9" }], {
      period: month(7),
    });
    expect(june.reasons).toContain("1 July 2026");
    const july = await preview([{ delivery: "2026-07-01", date: "2026-07-03", rate: "4.9" }], {
      period: month(7),
    });
    expect(july.lines).toBe("000=100.00 124=100.00/4.90");
    expect(july.kz095).toBe("4.90");
  });

  it("names invoices of the period that belong to an earlier preview", async () => {
    const { notes, kz095 } = await preview([
      { delivery: "2026-01-15", date: "2026-03-20", rate: "20" },
    ]);
    expect(notes).toContain("1 invoice written in this period belongs to an earlier one");
    expect(kz095).toBe("0.00");
  });
});

describe("money received before the supply", () => {
  it("withholds Kz 095 for any taxable invoice type", async () => {
    for (const invoiceType of ["AR", "RE"]) {
      const doc: DocSpec = {
        date: "2026-01-10",
        delivery: "2026-01-10",
        deliveryUntil: "2026-12-31",
        rate: "20",
        status: "1000",
        payDate: "2026-01-20",
        extra: { invoiceType },
      };
      const { report, kz095, notes } = await preview([doc], { period: month(1) });
      expect(kz095, invoiceType).toBeUndefined();
      expect(report.coverage.paidBeforeSupply).toMatchObject({ paidBeforeCounted: 1 });
      expect(notes).toContain("when the payment is received");
    }
  });

  it("flags an advance invoice in the month it counts and in the month it is paid", async () => {
    const doc: DocSpec = {
      date: "2026-01-20",
      delivery: "2026-01-20",
      rate: "20",
      status: "1000",
      payDate: "2026-02-10",
      extra: { invoiceType: "AR" },
    };
    expect((await preview([doc], { period: month(1) })).kz095).toBeUndefined();
    const paid = await preview([doc], { period: month(2) });
    expect(paid.kz095).toBeUndefined();
    expect(paid.report.coverage.paidBeforeSupply).toMatchObject({ paidAfterCounted: 1 });
  });

  it("flags an invoice paid in an earlier month than its supply", async () => {
    const doc: DocSpec = {
      date: "2026-02-10",
      delivery: "2026-03-10",
      rate: "20",
      status: "1000",
      payDate: "2026-02-15",
    };
    expect((await preview([doc])).kz095).toBeUndefined();
  });

  it("does not flag tax-free documents or an ordinary invoice paid later", async () => {
    const free: DocSpec = {
      date: "2026-03-10",
      rate: "0",
      taxType: "ss",
      status: "1000",
      payDate: "2026-03-11",
      extra: { invoiceType: "AR" },
    };
    expect((await preview([free], { smallBusiness: true })).kz095).toBe("0.00");
    const ordinary: DocSpec = {
      date: "2026-03-10",
      rate: "20",
      status: "1000",
      payDate: "2026-04-10",
    };
    expect((await preview([ordinary])).kz095).toBe("20.00");
    expect((await preview([ordinary], { period: month(4) })).kz095).toBe("0.00");
  });
});

describe("a regulation that changed since the period", () => {
  it("withholds Kz 095 when the documents contradict today's setting", async () => {
    const formerSmall = await preview([
      { date: MARCH, rate: "0", taxType: "ss" },
      { kind: "expense_voucher", date: MARCH, rate: "20" },
    ]);
    expect(formerSmall.kz095).toBeUndefined();
    expect(formerSmall.notes).toContain("regulation changed");
    const formerRegular = await preview(
      [
        { date: MARCH, rate: "20" },
        { kind: "expense_voucher", date: MARCH, rate: "20" },
      ],
      { smallBusiness: true },
    );
    expect(formerRegular.kz095).toBeUndefined();
    expect(formerRegular.notes).toContain("regulation changed");
  });
});

describe("nothing disappears", () => {
  it("counts vouchers without a direction and withholds Kz 095", async () => {
    const { report, kz095, notes } = await preview([
      { date: MARCH, rate: "20" },
      { kind: "expense_voucher", date: MARCH, rate: "20", extra: { creditDebit: null } },
      { date: MARCH, rate: "20", status: "100" },
    ]);
    expect(report.coverage.excluded).toMatchObject({ unknownDirection: 1, drafts: 1 });
    expect(kz095).toBeUndefined();
    expect(notes).toContain("neither income nor expense");
  });

  it("a draft alone does not withhold Kz 095", async () => {
    const { kz095 } = await preview([
      { date: MARCH, rate: "20" },
      { date: MARCH, rate: "20", status: "100" },
    ]);
    expect(kz095).toBe("20.00");
  });

  it("keeps different reasons in different groups, so amounts cannot cancel out", async () => {
    const { report } = await preview([
      { date: MARCH, rate: "0", taxType: "noteu", net: "1000" },
      {
        kind: "credit_note",
        date: MARCH,
        rate: "0",
        taxType: "noteu",
        net: "1000",
        extra: { bookingCategory: null },
      },
    ]);
    expect(report.apart.map((entry) => entry.net.amount)).toEqual(["1000.00", "-1000.00"]);
  });

  it("withholds Kz 095 for foreign currency without EUR values and VAT on a tax-free line", async () => {
    const foreign = await preview([{ date: MARCH, rate: "20", currency: "CHF" }]);
    expect(foreign.report.coverage.unconvertibleCount).toBe(1);
    expect(foreign.kz095).toBeUndefined();
    const taxed = await preview([{ date: MARCH, rate: "0", taxType: "ss", tax: "20" }], {
      smallBusiness: true,
    });
    expect(taxed.kz095).toBeUndefined();
    expect(taxed.notes).toContain("tax-free line");
  });

  it("says why when a cap or the time budget stopped reading", async () => {
    const docs: DocSpec[] = [
      { date: MARCH, rate: "20" },
      { date: MARCH, rate: "20" },
    ];
    const capped = await preview(docs, { maxDocuments: 1 });
    expect(capped.kz095).toBeUndefined();
    expect(capped.notes).toContain("stopped at a cap");
    expect(u30Sentence(capped.report)).toContain("Incomplete");
    const late = await preview(docs, { deadline: { at: 1, now: () => 1 } });
    expect(late.report.coverage.timeBudgetReached).toBe(true);
    expect(late.notes).toContain("time budget");
  });
});

describe("suppliers and buyers the account does not know", () => {
  const purchase: DocSpec = { kind: "expense_voucher", date: MARCH, rate: "20" };

  it("counts suppliers without a UID or address and says they were taken as Austrian", async () => {
    const { kz095, notes, report } = await preview([purchase], { parties: [supplier({})] });
    expect(kz095).toBe("-20.00");
    expect(report.coverage.suppliersUnidentified).toBe(1);
    expect(notes).toContain("taken as Austrian");
  });

  it("withholds Kz 095 when the contacts cannot be read", async () => {
    const forbidden = (path: string): FakeRoute => ({
      path,
      response: { error: new SevdeskError({ kind: "auth", status: 403, message: "Forbidden." }) },
    });
    const { kz095, notes } = await preview([purchase], { before: [forbidden("/Contact")] });
    expect(kz095).toBeUndefined();
    expect(notes).toContain("contacts could not be read completely");
  });

  it("looks a buyer up when the invoice does not embed it, once for all documents", async () => {
    const sale: DocSpec = {
      date: MARCH,
      rate: "0",
      taxType: "custom",
      contactId: 1001,
      embed: false,
    };
    const { client, zm, reasons } = await preview([sale, { ...sale }], {
      parties: [{ id: 1001, vatNumber: "DE123456789" }],
    });
    expect(zm).toEqual(["S DE123456789 200.00"]);
    expect(client.callsTo("/Contact")).toHaveLength(1);
    expect(reasons).toBe("");
    const austrian = await preview([sale], { parties: [{ id: 1001, vatNumber: "ATU12345678" }] });
    expect(austrian.reasons).toContain("Austrian UID");
  });
});

describe("money that moved before the supply, seen from every month (review of 2026-12-22)", () => {
  const early = { date: "2026-03-10", delivery: "2026-04-20", rate: "20" } as const;
  const kz095 = async (doc: DocSpec, value: number, smallBusiness?: boolean) =>
    (await preview([doc], { period: month(value), smallBusiness })).kz095;

  it.each([
    ["part-paid invoice without a payment date", { ...early, status: "750" }],
    ["paid invoice without a payment date", { ...early, status: "1000" }],
    [
      "revenue voucher",
      { ...early, kind: "revenue_voucher", status: "1000", payDate: "2026-03-10" },
    ],
    [
      "prepaid purchase",
      { ...early, kind: "expense_voucher", status: "1000", payDate: "2026-03-10" },
    ],
    ["part-paid purchase", { ...early, kind: "expense_voucher", status: "750" }],
  ] as const)("%s: withheld in both months", async (_name, doc) => {
    expect(await kz095(doc as DocSpec, 3)).toBeUndefined();
    expect(await kz095(doc as DocSpec, 4)).toBeUndefined();
  });

  it("does not touch purchases without VAT, or any purchase of a Kleinunternehmer", async () => {
    const purchase: DocSpec = {
      ...early,
      kind: "expense_voucher",
      status: "1000",
      payDate: "2026-03-10",
    };
    expect(await kz095({ ...purchase, rate: "0" }, 4)).toBe("0.00");
    expect(await kz095(purchase, 4, true)).toBe("0.00");
  });

  it("does not flag a sale paid on or after the supply and invoiced a month later", async () => {
    for (const kind of ["invoice", "revenue_voucher"] as const) {
      for (const [delivery, date, payDate] of [
        ["2026-03-28", "2026-04-05", "2026-03-28"],
        ["2026-03-10", "2026-04-02", "2026-03-20"],
      ] as const) {
        const doc: DocSpec = { kind, delivery, date, payDate, rate: "20", status: "1000" };
        expect(await kz095(doc, 3), kind).toBe("0.00");
        expect(await kz095(doc, 4), kind).toBe("20.00");
      }
    }
  });

  it("does not flag an ordinary purchase or sale paid in or after its month", async () => {
    for (const kind of ["invoice", "expense_voucher"] as const) {
      const doc: DocSpec = {
        kind,
        date: "2026-03-10",
        rate: "20",
        status: "1000",
        payDate: "2026-03-20",
      };
      expect(await kz095(doc, 3), kind).toBeDefined();
    }
  });

  it("always says which payments sevDesk's data cannot show", async () => {
    const { notes } = await preview([]);
    expect(notes).toMatch(/one payment date per document.*instalment/s);
  });

  it("withholds Kz 095 when a final invoice counts", async () => {
    const { kz095: estimate, notes } = await preview([
      { date: MARCH, rate: "20", net: "1000", extra: { invoiceType: "ER" } },
    ]);
    expect(estimate).toBeUndefined();
    expect(notes).toContain("final invoice");
  });

  it("names a final invoice without VAT too, for the ZM, but keeps Kz 095", async () => {
    const {
      kz095: estimate,
      notes,
      report,
    } = await preview([
      {
        date: MARCH,
        rate: "0",
        taxType: "custom",
        vatNumber: "DE123456789",
        extra: { invoiceType: "ER" },
      },
    ]);
    expect(report.coverage.finalInvoices).toBe(1);
    expect(notes).toContain("ZM");
    expect(estimate).toBe("0.00");
  });

  it("takes an invoice to a customer with an advance invoice for a possible final one", async () => {
    const advance: DocSpec = {
      date: "2026-01-20",
      rate: "20",
      net: "400",
      status: "1000",
      payDate: "2026-01-25",
      contactId: 1001,
      extra: { invoiceType: "AR" },
    };
    const final: DocSpec = { date: MARCH, rate: "20", net: "1000", contactId: 1001 };
    expect((await preview([advance, final])).kz095).toBeUndefined();
    expect((await preview([advance, { ...final, contactId: 1002 }])).kz095).toBe("200.00");
  });
});

describe("amounts that do not fit together", () => {
  it.each([
    ["sale at 20 % without tax", { rate: "20", tax: "0" }],
    ["sale at 10 % with 20 % tax", { rate: "10", tax: "20" }],
    ["expense at 20 % with 50 tax", { kind: "expense_voucher", rate: "20", tax: "50" }],
  ] as const)("%s is listed apart", async (_name, doc) => {
    const result = await preview([{ date: MARCH, ...doc }]);
    expect(result.kz095).toBeUndefined();
    expect(result.reasons).toContain("does not fit the rate");
  });

  it("accepts ordinary rounding differences", async () => {
    const result = await preview([
      { date: MARCH, rate: "20", net: "0.02", tax: "0.01" },
      { date: MARCH, rate: "20", net: "33.33", tax: "6.67" },
      { date: MARCH, rate: "10", net: "999.99", tax: "100.00" },
    ]);
    expect(result.reasons).toBe("");
    expect(result.kz095).toBe("106.68");
  });

  it("measures the tax by the number of positions, not by the size of the amount", async () => {
    const wrong = await preview([{ date: MARCH, rate: "20", net: "100000", tax: "19000" }]);
    expect(wrong.reasons).toContain("does not fit the rate");
    const close = await preview([{ kind: "expense_voucher", date: MARCH, rate: "20", tax: "21" }]);
    expect(close.reasons).toContain("does not fit the rate");
    for (const [count, net, tax] of [
      [50, "0.12", "0.02"],
      [200, "0.03", "0.01"],
    ] as const) {
      const many = await preview([
        {
          date: MARCH,
          rate: "20",
          net: String(Math.round(count * Number(net) * 100) / 100),
          tax: String(Math.round(count * Number(tax) * 100) / 100),
          positions: Array.from({ length: count }, () => ({ rate: "20", net, tax })),
        },
      ]);
      expect(many.reasons).toBe("");
      expect(many.kz095).toBeDefined();
    }
  });

  it("leaves a Kleinunternehmer's expense tax alone, which is not deductible anyway", async () => {
    const result = await preview(
      [{ kind: "expense_voucher", date: MARCH, rate: "20", tax: "50" }],
      {
        smallBusiness: true,
      },
    );
    expect(result.kz095).toBe("0.00");
  });

  it("ignores lines of 0.00, whatever their rate or tax type", async () => {
    const result = await preview([
      {
        date: MARCH,
        rate: "20",
        positions: [
          { rate: "20", net: "100", tax: "20" },
          { rate: "0", net: "0", tax: "0" },
        ],
      },
      {
        kind: "expense_voucher",
        date: MARCH,
        rate: "20",
        positions: [
          { rate: "20", net: "100", tax: "20" },
          { rate: "7", net: "0", tax: "0" },
        ],
      },
      { date: MARCH, rate: "0", taxType: "noteu", net: "0", tax: "0" },
    ]);
    expect(result.reasons).toBe("");
    expect(result.kz095).toBe("0.00");
  });

  it("a correction of a 4.9 % sale is judged by its supply date", async () => {
    const result = await preview(
      [{ kind: "credit_note", date: "2026-07-15", delivery: "2026-06-01", rate: "4.9" }],
      { period: month(7) },
    );
    expect(result.reasons).toContain("1 July 2026");
  });
});

describe("what the account data leaves open", () => {
  const purchase: DocSpec = { kind: "expense_voucher", date: MARCH, rate: "20" };

  it("always names the regulation it applied", async () => {
    expect((await preview([purchase])).notes).toMatch(/set today \(regular taxation\)/);
    expect((await preview([purchase], { smallBusiness: true })).notes).toMatch(
      /set today \(Kleinunternehmer\)/,
    );
  });

  it("counts a supplier with addresses here and abroad as unidentified", async () => {
    const { report, notes } = await preview([purchase], {
      parties: [supplier({ country: "AT" }), { ...supplier({ country: "DE" }) }],
    });
    expect(report.coverage.suppliersUnidentified).toBe(1);
    expect(notes).toContain("no address that says where it is");
  });

  it("withholds Kz 095 when a supplier's country cannot be resolved", async () => {
    const unresolved: FakeRoute = {
      path: "/ContactAddress",
      response: {
        body: {
          objects: [
            {
              id: "1",
              objectName: "ContactAddress",
              contact: { id: "1003", objectName: "Contact" },
              country: { id: "999", objectName: "StaticCountry" },
            },
          ],
        },
      },
    };
    const { kz095, notes } = await preview([purchase], {
      parties: [supplier({})],
      before: [unresolved],
    });
    expect(kz095).toBeUndefined();
    expect(notes).toContain("contacts could not be read completely");
  });

  it("reads a supplier's addresses again when the address list came in pages", async () => {
    const address = (id: number, contact: number, country: string) => ({
      id: String(id),
      objectName: "ContactAddress",
      contact: { id: String(contact), objectName: "Contact" },
      country: { id: country, objectName: "StaticCountry" },
    });
    const own: FakeRoute = {
      path: "/ContactAddress",
      query: { "contact[id]": 1003 },
      response: { body: { objects: [address(1, 1003, "1")] } },
    };
    const pages: FakeRoute = {
      path: "/ContactAddress",
      response: {
        body: {
          objects: Array.from({ length: 1000 }, (_, index) => address(index + 10, 7000, "3")),
          total: 1500,
        },
      },
    };
    const { reasons, kz095 } = await preview([purchase], {
      parties: [supplier({})],
      before: [own, pages],
    });
    expect(reasons).toContain("supplier abroad");
    expect(kz095).toBeUndefined();
  });
});

describe("notes", () => {
  it("always say that the preview is accrual only", async () => {
    const { notes } = await preview([]);
    expect(notes).toMatch(/Istbesteuerung.*§ 17/s);
  });

  it("name corrections, goods under eu, and a Kleinunternehmer's filing duty", async () => {
    const { notes } = await preview([
      { kind: "credit_note", date: MARCH, rate: "20" },
      { date: MARCH, rate: "0", taxType: "eu", vatNumber: "DE123456789" },
    ]);
    expect(notes).toContain("Kz 090");
    expect(notes).toContain("taken as goods");
    const small = await preview([], { smallBusiness: true });
    expect(small.notes).toContain("usually files no");
  });

  it("say when the period or year does not match the form", async () => {
    const year = await preview([], { period: resolvePeriod({ year: 2025 }) });
    expect(year.notes).toContain("month or quarter");
    expect(year.notes).toContain("form of 2026");
    const quarter = await preview([], { period: resolvePeriod({ year: 2026, quarter: 1 }) });
    expect(quarter.notes).not.toMatch(/month or quarter|form of 2026/);
  });

  it("snap a rate derived from totals to the Austrian rates", async () => {
    const { lines, reasons } = await preview([
      { date: MARCH, rate: "20", net: "33.33", tax: "6.67", positions: [] },
    ]);
    expect(reasons).toBe("");
    expect(lines).toBe("000=33.33 022=33.33/6.67");
  });
});

describe("checkU30Account", () => {
  it("does not call an unknown chart of accounts German", async () => {
    for (const chartOfAccounts of ["skr07", undefined]) {
      const error: unknown = await checkU30Account(
        new FakeSevdeskClient([]),
        { smallBusiness: false, chartOfAccounts },
        { cacheOwner: {} },
      ).catch((thrown: unknown) => thrown);
      expect((error as SevdeskError).kind).toBe("blocked");
      expect((error as SevdeskError).message).not.toContain("Use sevdesk_vat_summary");
    }
  });
});
