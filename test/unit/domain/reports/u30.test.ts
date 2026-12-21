/**
 * The Austrian U 30 preview (issue #10): Austrian 1.0 documents carry tax types, not tax rules
 * (D-148). Invented documents only.
 */
import { describe, expect, it } from "vitest";

import { checkU30Account, u30Preview, u30Sentence } from "../../../../src/domain/reports/u30.js";
import { resolvePeriod } from "../../../../src/domain/reports/vat.js";
import { SevdeskError } from "../../../../src/sevdesk/errors.js";
import { FakeSevdeskClient } from "../../../helpers/fake-client.js";
import {
  creditNoteDoc,
  creditNotePositions,
  invoiceDoc,
  invoicePositions,
  type ScenarioDocument,
  voucherDoc,
  voucherPositions,
} from "./builders.js";
import { u30Routes } from "./u30-routes.js";

const Q1 = resolvePeriod({ year: 2026, quarter: 1 });
const TODAY = "2026-11-08";

const doc = (
  row: Record<string, unknown>,
  positions: readonly Record<string, unknown>[],
): ScenarioDocument => ({ row, positions });

function legacy(taxType: string): Record<string, unknown> {
  return { taxType };
}

const domestic = doc(
  invoiceDoc({ id: 1, date: "2026-02-01", rule: null, net: "300", tax: "50" }, legacy("default")),
  invoicePositions(1, [
    { rate: "20", net: "200", tax: "40" },
    { rate: "10", net: "100", tax: "10" },
  ]),
);
const reverseCharge = doc(
  invoiceDoc(
    { id: 2, date: "2026-02-10", rule: null, net: "500", tax: "0", vatNumber: "DE123456789" },
    legacy("custom"),
  ),
  invoicePositions(2, [{ rate: "0", net: "500", tax: "0" }]),
);
const credit = doc(
  creditNoteDoc({ id: 3, date: "2026-03-01", rule: null, net: "50", tax: "10" }, legacy("default")),
  creditNotePositions(3, [{ rate: "20", net: "50", tax: "10" }]),
);
const expense = doc(
  voucherDoc({ id: 4, date: "2026-03-05", rule: null, net: "100", tax: "20" }, legacy("default")),
  voucherPositions(4, [{ rate: "20", net: "100", tax: "20" }]),
);

describe("u30Preview", () => {
  it("places Austrian 1.0 tax types on the U 30 lines and estimates Kz 095", async () => {
    const client = new FakeSevdeskClient(
      u30Routes({
        invoices: [domestic, reverseCharge],
        creditNotes: [credit],
        vouchers: [expense],
      }),
    );
    const report = await u30Preview(client, { period: Q1, today: TODAY });

    const kz = (code: string) => report.lines.find((line) => line.kz === code);
    // 200 + 100 − 50 (the credit note reduces revenue); the € 500 EU service is ZM only.
    expect(kz("000")?.base?.amount).toBe("250.00");
    expect(kz("021")).toBeUndefined();
    expect(kz("022")).toMatchObject({ base: { amount: "150.00" }, tax: { amount: "30.00" } });
    expect(kz("029")).toMatchObject({ base: { amount: "100.00" }, tax: { amount: "10.00" } });
    expect(kz("060")?.tax?.amount).toBe("20.00");
    // 30 + 10 − 20
    expect(report.estimate).toEqual({ kz: "095", amount: { amount: "20.00", currency: "EUR" } });
    expect(report.coverage.searched).toEqual({ from: "2025-10-31", to: "2026-06-01" });
    expect(report.notes.join(" ")).toContain("not in Kz 000 or 021, only in the ZM");
    expect(report.zm.entries).toEqual([
      {
        vatId: "DE123456789",
        kind: "S",
        amount: { amount: "500.00", currency: "EUR" },
        documents: 1,
      },
    ]);
    expect(report.apart).toEqual([]);
    expect(report.caveat).toContain("Vorschau, keine Steuererklärung");
    expect(report.form).toEqual({ name: "U 30", year: 2026, version: "13.03.2026" });
    expect(u30Sentence(report)).toBe(
      "U 30 preview 2026-Q1 (not a filing): Kz 000 250.00 EUR, Kz 095 20.00 EUR.",
    );
    expect(client.writes()).toEqual([]);
  });

  it("lists noteu and German rates apart and gives no Kz 095 when VAT is unplaced", async () => {
    const noteu = doc(
      invoiceDoc({ id: 5, date: "2026-01-20", rule: null, net: "80", tax: "0" }, legacy("noteu")),
      invoicePositions(5, [{ rate: "0", net: "80", tax: "0" }]),
    );
    const german = doc(
      invoiceDoc(
        { id: 6, date: "2026-01-21", rule: null, net: "100", tax: "19" },
        legacy("default"),
      ),
      invoicePositions(6, [{ rate: "19.5", net: "100", tax: "19.5" }]),
    );
    const client = new FakeSevdeskClient(u30Routes({ invoices: [domestic, noteu, german] }));
    const report = await u30Preview(client, { period: Q1, today: TODAY });

    expect(report.apart.map((entry) => [entry.taxType, entry.rate])).toEqual([
      ["noteu", "0"],
      ["default", "19.5"],
    ]);
    expect(report.apart[0]?.reason).toContain("Kz 011");
    expect(report.estimate).toBeUndefined();
    expect(report.notes.join(" ")).toContain("Kz 095 is not estimated");
  });

  it("places intra-community supplies and the Kleinunternehmer exemption", async () => {
    const eu = doc(
      invoiceDoc(
        { id: 7, date: "2026-02-02", rule: null, net: "40", tax: "0", vatNumber: "IT12345678901" },
        legacy("eu"),
      ),
      invoicePositions(7, [{ rate: "0", net: "40", tax: "0" }]),
    );
    const small = doc(
      invoiceDoc({ id: 8, date: "2026-02-03", rule: null, net: "30", tax: "0" }, legacy("ss")),
      invoicePositions(8, [{ rate: "0", net: "30", tax: "0" }]),
    );
    const client = new FakeSevdeskClient(u30Routes({ invoices: [eu, small] }));
    const report = await u30Preview(client, { period: Q1, today: TODAY });

    expect(report.lines.map((line) => [line.kz, line.base?.amount])).toEqual([
      ["000", "70.00"],
      ["017", "40.00"],
      ["016", "30.00"],
    ]);
    expect(report.zm.entries[0]).toMatchObject({ vatId: "IT12345678901", kind: "L" });
  });

  it("gives no Kz 095 while a zero-tax EU expense still needs classification", async () => {
    const acquisition = doc(
      voucherDoc({ id: 9, date: "2026-02-04", rule: null, net: "100", tax: "0" }, legacy("eu")),
      voucherPositions(9, [{ rate: "0", net: "100", tax: "0" }]),
    );
    const client = new FakeSevdeskClient(
      u30Routes({ invoices: [domestic], vouchers: [acquisition] }),
    );
    const report = await u30Preview(client, { period: Q1, today: TODAY });

    expect(report.apart).toMatchObject([
      { taxType: "eu", direction: "expense", tax: { amount: "0.00" } },
    ]);
    expect(report.estimate).toBeUndefined();
    expect(report.notes.join(" ")).toContain("not every amount is classified");
  });

  it("says which document dates were read and misses an invoice written long after the supply", async () => {
    const late = doc(
      invoiceDoc(
        { id: 10, date: "2026-06-05", delivery: "2026-03-31", rule: null, net: "100", tax: "20" },
        legacy("default"),
      ),
      invoicePositions(10, [{ rate: "20", net: "100", tax: "20" }]),
    );
    const client = new FakeSevdeskClient(u30Routes({ invoices: [late] }));
    const report = await u30Preview(client, { period: Q1, today: TODAY });

    expect(report.coverage.searched.to).toBe("2026-06-01");
    expect(report.coverage.documentsInPeriod).toBe(0);
    expect(report.notes.join(" ")).toContain(
      "Documents dated 2025-10-31 to 2026-06-01 were read (62 days around the period)",
    );
    expect(report.notes.join(" ")).toContain("invoices written long after the supply");
  });
});

describe("u30Preview timing and classification (review 2026-12, round 2)", () => {
  const APRIL = resolvePeriod({ year: 2026, month: 4 });
  const MARCH = resolvePeriod({ year: 2026, month: 3 });
  const FEBRUARY = resolvePeriod({ year: 2026, month: 2 });

  it("moves the tax point by one month when the invoice is written after the month of supply", async () => {
    const monthly = doc(
      invoiceDoc(
        { id: 20, date: "2026-04-05", delivery: "2026-03-31", rule: null, net: "100", tax: "20" },
        legacy("default"),
      ),
      invoicePositions(20, [{ rate: "20", net: "100", tax: "20" }]),
    );
    const late = doc(
      invoiceDoc(
        { id: 21, date: "2026-04-10", delivery: "2026-01-15", rule: null, net: "50", tax: "10" },
        legacy("default"),
      ),
      invoicePositions(21, [{ rate: "20", net: "50", tax: "10" }]),
    );
    const routes = u30Routes({ invoices: [monthly, late] });
    const at = async (period: typeof MARCH) =>
      (await u30Preview(new FakeSevdeskClient(routes), { period, today: TODAY })).estimate?.amount
        .amount;

    expect(await at(MARCH)).toBe("0.00");
    expect(await at(APRIL)).toBe("20.00");
    // One month at most: the January supply invoiced in April counts in February.
    expect(await at(FEBRUARY)).toBe("10.00");
  });

  it("claims input VAT only once the invoice exists", async () => {
    const supplier = doc(
      voucherDoc(
        { id: 22, date: "2026-04-10", delivery: "2026-03-28", rule: null, net: "1000", tax: "200" },
        legacy("default"),
      ),
      voucherPositions(22, [{ rate: "20", net: "1000", tax: "200" }]),
    );
    const routes = u30Routes({ vouchers: [supplier] });
    const march = await u30Preview(new FakeSevdeskClient(routes), { period: MARCH, today: TODAY });
    const april = await u30Preview(new FakeSevdeskClient(routes), { period: APRIL, today: TODAY });

    expect(march.lines.find((line) => line.kz === "060")).toBeUndefined();
    expect(april.lines.find((line) => line.kz === "060")?.tax?.amount).toBe("200.00");
  });

  it("lists foreign VAT on expenses apart instead of counting it as input VAT", async () => {
    const german = doc(
      voucherDoc(
        { id: 23, date: "2026-02-10", rule: null, net: "1000", tax: "190" },
        legacy("default"),
      ),
      voucherPositions(23, [{ rate: "19", net: "1000", tax: "190" }]),
    );
    const report = await u30Preview(new FakeSevdeskClient(u30Routes({ vouchers: [german] })), {
      period: Q1,
      today: TODAY,
    });

    expect(report.lines.find((line) => line.kz === "060")).toBeUndefined();
    expect(report.apart).toMatchObject([{ taxType: "default", direction: "expense", rate: "19" }]);
    expect(report.apart[0]?.reason).toContain("foreign VAT");
    expect(report.estimate).toBeUndefined();
  });

  it("lists credit notes without a known booking category apart", async () => {
    for (const bookingCategory of [null, "ACCOUNTING_TYPE"]) {
      const commission = doc(
        creditNoteDoc(
          { id: 24, date: "2026-02-15", rule: null, net: "1000", tax: "200" },
          { taxType: "default", bookingCategory },
        ),
        creditNotePositions(24, [{ rate: "20", net: "1000", tax: "200" }]),
      );
      const report = await u30Preview(
        new FakeSevdeskClient(u30Routes({ creditNotes: [commission] })),
        { period: Q1, today: TODAY },
      );

      expect(report.lines).toEqual([]);
      expect(report.apart[0]?.reason).toContain("booking category");
      expect(report.estimate).toBeUndefined();
    }
  });

  it("flags an advance invoice paid in the period and withholds Kz 095", async () => {
    const advance = doc(
      invoiceDoc(
        {
          id: 25,
          date: "2026-02-03",
          delivery: "2026-06-30",
          rule: null,
          net: "10000",
          tax: "2000",
          status: "1000",
          payDate: "2026-02-20",
        },
        { taxType: "default", invoiceType: "AR" },
      ),
      invoicePositions(25, [{ rate: "20", net: "10000", tax: "2000" }]),
    );
    const report = await u30Preview(
      new FakeSevdeskClient(u30Routes({ invoices: [domestic, advance] })),
      { period: FEBRUARY, today: TODAY },
    );

    expect(report.coverage.paidBeforeSupply).toEqual({
      countedInPeriod: 0,
      paidBeforeCounted: 1,
      paidAfterCounted: 0,
    });
    expect(report.estimate).toBeUndefined();
    expect(report.notes.join(" ")).toContain("advance invoice");
  });

  it("keeps a Kleinunternehmer's input VAT out of Kz 060 and 095", async () => {
    const small = doc(
      invoiceDoc({ id: 26, date: "2026-02-03", rule: null, net: "3000", tax: "0" }, legacy("ss")),
      invoicePositions(26, [{ rate: "0", net: "3000", tax: "0" }]),
    );
    const purchase = doc(
      voucherDoc(
        { id: 27, date: "2026-02-05", rule: null, net: "2500", tax: "500" },
        legacy("default"),
      ),
      voucherPositions(27, [{ rate: "20", net: "2500", tax: "500" }]),
    );
    const report = await u30Preview(
      new FakeSevdeskClient(u30Routes({ invoices: [small], vouchers: [purchase] })),
      { period: Q1, today: TODAY, smallBusiness: true },
    );

    expect(report.lines.find((line) => line.kz === "060")).toBeUndefined();
    expect(report.estimate?.amount.amount).toBe("0.00");
    expect(report.inputTaxNotDeductible?.amount).toBe("500.00");
    expect(report.notes.join(" ")).toContain("not deductible");
  });

  it("lists reverse-charge and eu sales to Austrian buyers (ATU) apart, not in the ZM", async () => {
    const construction = doc(
      invoiceDoc(
        {
          id: 28,
          date: "2026-02-10",
          rule: null,
          net: "10000",
          tax: "0",
          vatNumber: "ATU12345678",
        },
        legacy("custom"),
      ),
      invoicePositions(28, [{ rate: "0", net: "10000", tax: "0" }]),
    );
    const report = await u30Preview(
      new FakeSevdeskClient(u30Routes({ invoices: [construction] })),
      { period: Q1, today: TODAY },
    );

    expect(report.zm.entries).toEqual([]);
    expect(report.apart[0]?.reason).toContain("Austrian UID");
    expect(report.estimate).toBeUndefined();
  });
});

describe("checkU30Account", () => {
  it("says the country is not known when the settings cannot be read", async () => {
    const error: unknown = await checkU30Account(new FakeSevdeskClient([]), undefined, {
      cacheOwner: {},
    }).catch((thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(SevdeskError);
    expect((error as SevdeskError).kind).toBe("blocked");
    expect((error as SevdeskError).message).toContain("its country is not known");
  });
});
