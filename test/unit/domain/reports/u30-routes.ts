/** Fake-client routes and documents for the U 30 tests (invented Austrian 1.0 documents). */
import type { FakeRoute } from "../../../helpers/fake-client.js";
import { contactRow } from "../../tools/reports/records.js";
import {
  creditNoteDoc,
  creditNotePositions,
  type DocumentSpec,
  invoiceDoc,
  invoicePositions,
  type PositionSpec,
  type ScenarioDocument,
  scenarioRoutes,
  voucherDoc,
  voucherPositions,
} from "./builders.js";

type Raw = Record<string, unknown>;

/** StaticCountry ids of these tests. */
const COUNTRY_IDS = { DE: "1", AT: "3", IE: "20", IT: "21" } as const;

export interface PartySpec {
  readonly id: number;
  readonly vatNumber?: string | null;
  readonly country?: keyof typeof COUNTRY_IDS;
}

/** The default supplier of `voucherDoc`, an Austrian business. */
export const AUSTRIAN_SUPPLIER: PartySpec = { id: 1003, vatNumber: "ATU12345678" };

/** `GET /Contact`, `GET /ContactAddress` and the country table for `parties`. */
export function partyRoutes(parties: readonly PartySpec[]): FakeRoute[] {
  return [
    {
      path: "/Contact",
      response: {
        body: {
          objects: parties.map((party) =>
            contactRow({ id: String(party.id), vatNumber: party.vatNumber ?? null }),
          ),
        },
      },
    },
    {
      path: "/ContactAddress",
      response: {
        body: {
          objects: parties.flatMap((party) =>
            party.country === undefined
              ? []
              : [
                  {
                    id: String(party.id + 5000),
                    objectName: "ContactAddress",
                    contact: { id: String(party.id), objectName: "Contact" },
                    country: { id: COUNTRY_IDS[party.country], objectName: "StaticCountry" },
                  },
                ],
          ),
        },
      },
    },
    {
      path: "/StaticCountry",
      response: {
        body: {
          objects: Object.entries(COUNTRY_IDS).map(([code, id]) => ({
            id,
            objectName: "StaticCountry",
            code: code.toLowerCase(),
            name: code,
          })),
        },
      },
    },
  ];
}

/** `scenarioRoutes` with the contact lists the preview reads for suppliers and buyers. */
export function u30Routes(
  input: Parameters<typeof scenarioRoutes>[0],
  parties: readonly PartySpec[] = [AUSTRIAN_SUPPLIER],
): FakeRoute[] {
  return [...scenarioRoutes(input), ...partyRoutes(parties)];
}

export interface DocSpec extends Partial<Omit<DocumentSpec, "id" | "date" | "net" | "tax">> {
  readonly id?: number;
  readonly kind?: "invoice" | "credit_note" | "revenue_voucher" | "expense_voucher";
  readonly taxType?: string | null;
  readonly date: string;
  readonly rate: string;
  readonly net?: string;
  readonly tax?: string;
  readonly extra?: Raw;
  readonly positions?: readonly PositionSpec[];
}

/** One document with one position (net 100 at `rate` unless given). */
export function u30Doc(spec: DocSpec): ScenarioDocument {
  const { kind = "invoice", taxType = "default", rate, extra = {}, positions, ...rest } = spec;
  const id = spec.id ?? 1;
  const net = spec.net ?? "100";
  const tax = spec.tax ?? String(Math.round(Number(net) * Number(rate)) / 100);
  const document = { rule: null, ...rest, id, net, tax };
  const rows = positions ?? [{ rate, net, tax }];
  const fields = { taxType, ...extra };
  switch (kind) {
    case "invoice":
      return { row: invoiceDoc(document, fields), positions: invoicePositions(id, rows) };
    case "credit_note":
      return {
        row: creditNoteDoc(document, { bookingCategory: "UNDERACHIEVEMENT", ...fields }),
        positions: creditNotePositions(id, rows),
      };
    case "revenue_voucher":
    case "expense_voucher":
      return {
        row: voucherDoc({ ...document, kind: kind === "revenue_voucher" ? "D" : "C" }, fields),
        positions: voucherPositions(id, rows),
      };
  }
}

/** Sorts documents built by {@link u30Doc} into the lists of a scenario. */
export function u30Scenario(specs: readonly DocSpec[]): Parameters<typeof scenarioRoutes>[0] {
  const numbered = specs.map((spec, index) => ({ id: index + 1, ...spec }));
  const of = (...kinds: string[]): ScenarioDocument[] =>
    numbered.filter((spec) => kinds.includes(spec.kind ?? "invoice")).map(u30Doc);
  return {
    invoices: of("invoice"),
    creditNotes: of("credit_note"),
    vouchers: of("revenue_voucher", "expense_voucher"),
  };
}
