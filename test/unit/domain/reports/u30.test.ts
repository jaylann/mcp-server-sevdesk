/**
 * The Austrian U 30 preview (issue #10): Austrian 1.0 documents carry tax types, not tax rules
 * (D-148). Invented documents only.
 */
import { describe, expect, it } from "vitest";

import { u30Preview, u30Sentence } from "../../../../src/domain/reports/u30.js";
import { resolvePeriod } from "../../../../src/domain/reports/vat.js";
import { FakeSevdeskClient } from "../../../helpers/fake-client.js";
import {
  creditNoteDoc,
  creditNotePositions,
  invoiceDoc,
  invoicePositions,
  type ScenarioDocument,
  scenarioRoutes,
  voucherDoc,
  voucherPositions,
} from "./builders.js";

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
      scenarioRoutes({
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
    const client = new FakeSevdeskClient(scenarioRoutes({ invoices: [domestic, noteu, german] }));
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
    const client = new FakeSevdeskClient(scenarioRoutes({ invoices: [eu, small] }));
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
      scenarioRoutes({ invoices: [domestic], vouchers: [acquisition] }),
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
    const client = new FakeSevdeskClient(scenarioRoutes({ invoices: [late] }));
    const report = await u30Preview(client, { period: Q1, today: TODAY });

    expect(report.coverage.searched.to).toBe("2026-06-01");
    expect(report.coverage.documentsInPeriod).toBe(0);
    expect(report.notes.join(" ")).toContain(
      "Documents dated 2025-10-31 to 2026-06-01 were read (62 days around the period)",
    );
    expect(report.notes.join(" ")).toContain("invoices written long after the supply");
  });
});
