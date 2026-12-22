/**
 * Where a position goes on the Austrian VAT return (Umsatzsteuervoranmeldung, form U 30), and when:
 * the rules behind `u30.ts`, for documents with sevDesk's bookkeeping 1.0 tax types
 * (`src/domain/drafts/austria.ts` writes the same types; spec/deviations.md D-148).
 *
 * Sources: UStG 1994; the BMF guides U 1a (what each Kennzahl holds) and U 13a (the ZM). A
 * position the rules cannot place for certain goes `apart` with its reason, never on a line.
 *
 * Revenue:
 * - `default` at 20, 13, 10 and (supplies since 1 July 2026) 4.9 %: Kz 000 and the rate line. At
 *   19 % apart: Kz 037 needs a business in Jungholz or Mittelberg (U 1a point 15), and a German
 *   19 % sale is no Austrian VAT. At 0 % and any other rate apart.
 * - `custom` at 0 % (the reverse-charge tax set the account uses for EU business customers): only
 *   for a buyer with a valid UID of another member state, taken as a service supplied there (§ 3a
 *   Abs. 6): in the ZM as a service, in neither Kz 000 nor 021 (U 1a point 3).
 * - `eu`: only for such a buyer or one from Northern Ireland, taken as goods (Art. 6 Abs. 1, whose
 *   exemption needs the UID, U 1a point 7): Kz 000, Kz 017 and the ZM. Apart on a Kleinunternehmer
 *   account, whose own exemption may come first.
 * - `ss`: Kz 000 and Kz 016 (Kleinunternehmer, § 6 Abs. 1 Z 27).
 * - `noteu`: apart; it stands for exports (Kz 011) and for services not taxable in Austria (no line).
 * Expenses:
 * - `default` at an Austrian rate: input VAT (Kz 060), unless the supplier is abroad (its VAT is
 *   foreign, or the recipient owes it). On a Kleinunternehmer account not deductible.
 * - `ss`: no VAT, no line. `eu`, `noteu`, `custom`: apart (the recipient's own tax is not booked).
 */
import { add, compare, type Decimal, isZero, multiply, negate, subtract } from "../money.js";
import { customerVatIdOf, type PartyFacts, vatIdArea } from "./audit/parties.js";
import type { DocumentHeader, ScannedDocument } from "./positions-scan.js";
import { sameRate } from "./ustva-boxes.js";
import { isCorrection, lastDayOfNextMonth, taxPoint } from "./vat.js";

/** A U 30 line this preview fills. */
export interface U30Line {
  readonly kz: string;
  readonly labelDe: string;
}

export const U30_LINES = {
  "000": {
    kz: "000",
    labelDe: "Gesamtbetrag der Bemessungsgrundlage für Lieferungen und sonstige Leistungen",
  },
  "017": {
    kz: "017",
    labelDe: "Davon steuerfrei: innergemeinschaftliche Lieferungen (Art. 6 Abs. 1)",
  },
  "016": { kz: "016", labelDe: "Davon steuerfrei: § 6 Abs. 1 Z 27 (Kleinunternehmer)" },
  "022": { kz: "022", labelDe: "20 % Normalsteuersatz" },
  "124": { kz: "124", labelDe: "4,9 % ermäßigter Steuersatz" },
  "029": { kz: "029", labelDe: "10 % ermäßigter Steuersatz" },
  "006": { kz: "006", labelDe: "13 % ermäßigter Steuersatz" },
  "060": {
    kz: "060",
    labelDe: "Gesamtbetrag der Vorsteuern (ohne die gesondert anzuführenden Beträge)",
  },
} as const satisfies Readonly<Record<string, U30Line>>;

export type U30LineKey = keyof typeof U30_LINES;

/** Order of the lines on the form. */
export const U30_LINE_ORDER: readonly U30LineKey[] = [
  "000",
  "017",
  "016",
  "022",
  "124",
  "029",
  "006",
  "060",
];

const RATE_LINES: readonly (readonly [string, U30LineKey])[] = [
  ["20", "022"],
  ["4.9", "124"],
  ["10", "029"],
  ["13", "006"],
];

/** The lines that carry output VAT. */
export const U30_RATE_LINE_KEYS: readonly U30LineKey[] = RATE_LINES.map(([, key]) => key);

/** Austrian VAT rates, to name the rate of a document without positions (tax ÷ net). */
export const AUSTRIAN_RATES: readonly string[] = ["20", "13", "10", "4.9", "0"];

/** The first day of the 4.9 % rate (§ 10 UStG 1994, Kz 124). */
const REDUCED_RATE_FROM = "2026-07-01";

/** ZM kinds: L supplies of goods, S services. */
export type U30ZmKind = "L" | "S";

export type U30Target =
  | {
      readonly kind: "revenue";
      /** Lines of the base; none for services supplied in another member state (ZM only). */
      readonly lines: readonly U30LineKey[];
      readonly zm?: U30ZmKind;
    }
  | { readonly kind: "taxed"; readonly line: U30LineKey }
  | { readonly kind: "input_tax" }
  /** Read and understood, but on no line of the form. */
  | { readonly kind: "no_line" }
  | { readonly kind: "apart"; readonly reason: string };

/** One position group of a document, with what is known about the other party. */
export interface U30Position {
  readonly header: DocumentHeader;
  readonly rate: string;
  readonly net: Decimal;
  readonly tax: Decimal;
  readonly party: Pick<PartyFacts, "vatId" | "countries">;
  readonly smallBusiness: boolean;
  /**
   * How far the tax may be from net × rate; `undefined` when it cannot be judged (the rate was
   * derived from the tax). See {@link taxTolerance}.
   */
  readonly tolerance: Decimal | undefined;
}

function apart(reason: string): U30Target {
  return { kind: "apart", reason };
}

/** Where one position goes; reasons are trusted texts (no sevDesk text). */
export function u30TargetOf(position: U30Position): U30Target {
  const { header, rate } = position;
  const taxType = header.legacyTaxType;
  if (taxType === undefined) {
    return apart("No bookkeeping 1.0 tax type (none, or an Update 2.0 tax rule).");
  }
  if (header.creditNoteCategoryUnknown === true) {
    return apart(
      "Credit note without a booking category this server knows (for example a commission " +
        "credit note): it may not reduce revenue. Place it by hand.",
    );
  }
  if (sameRate(rate, "4.9") && beforeReducedRate(header)) {
    return apart(
      "4.9 % on a supply before 1 July 2026, when the rate did not exist yet. Check the document.",
    );
  }
  const target =
    header.direction === "expense"
      ? expenseTarget(position, taxType)
      : revenueTarget(position, taxType);
  // A Kleinunternehmer's expense tax is on no line, so its amount does not matter.
  const taxed = target.kind === "taxed" || (target.kind === "input_tax" && !position.smallBusiness);
  return taxed && !taxFitsRate(position)
    ? apart(
        `The VAT recorded at ${rate} % does not fit the rate, so one of the two is wrong or missing ` +
          "in sevDesk. Check the document.",
      )
    : target;
}

/** Whether the tax of a position group is its net times its rate, but for rounding. */
function taxFitsRate({ net, tax, rate, tolerance }: U30Position): boolean {
  if (tolerance === undefined) return true;
  const difference = subtract(tax, multiply(multiply(net, rate), "0.01"));
  return compare(absolute(difference), tolerance) <= 0;
}

/**
 * How far the tax of one of the document's position groups may be from net × rate: 2 cents and one
 * per position, since each position's net and tax are rounded for themselves. When the document's
 * totals were split over its groups (a discount, foreign currency), also 1 % of the net.
 */
export function taxTolerance(
  document: Pick<ScannedDocument, "adjusted" | "derivedRate" | "positionCount">,
  net: Decimal,
): Decimal | undefined {
  if (document.derivedRate) return undefined;
  const rounding = add("0.02", multiply(document.positionCount ?? 0, "0.01"));
  return document.adjusted ? add(rounding, multiply(absolute(net), "0.01")) : rounding;
}

function absolute(value: Decimal): Decimal {
  return compare(value, 0) < 0 ? negate(value) : value;
}

function beforeReducedRate(header: DocumentHeader): boolean {
  const supply = supplyDate(header);
  return supply !== undefined && supply < REDUCED_RATE_FROM;
}

function expenseTarget(position: U30Position, taxType: string): U30Target {
  const { rate, tax, party } = position;
  if (taxType === "ss") {
    return isZero(tax)
      ? { kind: "no_line" }
      : apart("Expense with tax type ss (no VAT) that carries VAT. Check the document.");
  }
  if (taxType !== "default") {
    return apart(
      `Expense with tax type ${knownType(taxType)}: acquisitions, reverse charge received and ` +
        "imports need the recipient's own tax (Kz 070 ff., 057/066, 061/083), which sevDesk 1.0 " +
        "does not book. Place it by hand.",
    );
  }
  if (supplierPlace(party) === "abroad") {
    return apart(
      "Expense (default) of a supplier abroad (by UID or address): its VAT is foreign and no " +
        "Austrian input VAT, or the recipient owes the tax (acquisition, reverse charge, import " +
        "VAT). Place it by hand.",
    );
  }
  if (!AUSTRIAN_RATES.some((known) => sameRate(rate, known))) {
    return apart(
      `Expense (default) at ${rate} %: not an Austrian rate, so likely foreign VAT (for example a ` +
        "German invoice), which is no Austrian input VAT (Vorsteuer). 19 % is Austrian only in " +
        "Jungholz and Mittelberg. Place it by hand.",
    );
  }
  if (sameRate(rate, "0") && !isZero(tax)) {
    return apart("Expense at 0 % (or without a rate) that carries VAT. Check the document.");
  }
  return { kind: "input_tax" };
}

function revenueTarget(position: U30Position, taxType: string): U30Target {
  const { rate, party, smallBusiness } = position;
  switch (taxType) {
    case "default":
      return domesticTarget(rate);
    case "custom": {
      if (!sameRate(rate, "0")) {
        return apart(`Custom tax set at ${rate} %: this server cannot place it.`);
      }
      const problem = buyerProblem(party.vatId, "S");
      return problem === undefined ? { kind: "revenue", lines: [], zm: "S" } : apart(problem);
    }
    case "eu": {
      if (smallBusiness) {
        return apart(
          "Tax type eu on a Kleinunternehmer account: the small-business exemption (Kz 016) may " +
            "come before the one for intra-community supplies (Kz 017, ZM). Place it by hand.",
        );
      }
      const problem = buyerProblem(party.vatId, "L");
      return problem === undefined
        ? { kind: "revenue", lines: ["000", "017"], zm: "L" }
        : apart(problem);
    }
    case "ss":
      return { kind: "revenue", lines: ["000", "016"] };
    case "noteu":
      return apart(
        "Tax type noteu: an export of goods (Kz 011) or a service not taxable in Austria (no U 30 " +
          "line); sevDesk does not tell them apart. Place it by hand.",
      );
    default:
      return apart("Unknown bookkeeping 1.0 tax type: place it by hand.");
  }
}

function domesticTarget(rate: string): U30Target {
  const line = RATE_LINES.find(([lineRate]) => sameRate(rate, lineRate))?.[1];
  if (line !== undefined) return { kind: "taxed", line };
  if (sameRate(rate, "19")) {
    return apart(
      "Domestic revenue (default) at 19 %: Austrian only for a business in Jungholz or Mittelberg " +
        "(Kz 037); otherwise German VAT, which belongs in the One-Stop-Shop or a German return. " +
        "Place it by hand.",
    );
  }
  return apart(
    `Domestic revenue (default) at ${rate} %: no Austrian rate line. A tax-free sale needs its ` +
      "own Kennzahl, another country's rate belongs in the One-Stop-Shop. Place it by hand.",
  );
}

/** The tax type for a reason, only when it is one of sevDesk's known words. */
function knownType(taxType: string): string {
  return ["eu", "noteu", "custom"].includes(taxType) ? taxType : "unknown";
}

/**
 * Why a sale without Austrian VAT cannot go into the ZM for this buyer, or `undefined` when the
 * UID shows a business of another member state (for goods also one of Northern Ireland).
 */
function buyerProblem(vatId: string | undefined, kind: U30ZmKind): string | undefined {
  if (vatId?.startsWith("AT") === true) {
    return (
      "Reverse-charge or tax-free sale to a buyer with an Austrian UID: not a service or supply " +
      "to another EU state (no ZM). Domestic reverse charge (§ 19 Abs. 1a–1e) belongs in Kz 000 " +
      "and 021; place it by hand."
    );
  }
  switch (customerVatIdOf(vatId)) {
    case "eu":
    case "germany":
      return undefined;
    case "northern_ireland":
      return kind === "L"
        ? undefined
        : "Service to a buyer with a Northern Irish UID (XI), which counts as EU for goods only: " +
            "no ZM. Place it by hand.";
    case "non_eu":
      return (
        "Tax type for EU customers, but the buyer's UID is from outside the EU: no ZM and no " +
        "intra-community supply. Place it by hand."
      );
    case "wrong_format":
      return (
        "The buyer's UID does not have the format of its member state, so it cannot go into the " +
        "ZM. Correct it on the contact."
      );
    case "unreadable":
      return "What is stored as the buyer's UID is not one. Correct it on the contact.";
    case "none":
      return (
        "No UID is known for the buyer (none stored, or the contact could not be read): without " +
        "it there is no ZM entry, and the sale may be a domestic exemption or reverse charge " +
        "(Kz 000 with 019, 020 or 021). Place it by hand."
      );
  }
}

/**
 * Where a supplier is, by UID first and else by its addresses; `unknown` without either, and with
 * addresses both in Austria and abroad.
 */
export function supplierPlace(
  party: Pick<PartyFacts, "vatId" | "countries">,
): "austria" | "abroad" | "unknown" {
  if (vatIdArea(party.vatId) !== undefined) {
    return party.vatId?.startsWith("AT") === true ? "austria" : "abroad";
  }
  const inAustria = party.countries.includes("AT");
  const abroad = party.countries.some((country) => country !== "AT");
  if (inAustria === abroad) return "unknown";
  return inAustria ? "austria" : "abroad";
}

/** The day of the supply (the end of a service period), else the document date. */
export function supplyDate(header: DocumentHeader): string | undefined {
  return header.deliveryDateUntil ?? header.deliveryDate ?? header.date;
}

/**
 * The day that decides the period of `header` in the U 30 (Sollbesteuerung):
 * - revenue, tax-free sales included (Kz 000, U 1a point 1): the month of supply, one month later
 *   at most when the invoice is written after that month (§ 19 Abs. 2 Z 1 lit. a UStG 1994). The
 *   ZM takes supplies of goods in the same month (U 13a: the month of the invoice, at the latest
 *   the one after the supply);
 * - `custom` revenue: the month of supply; U 13a says a later invoice changes nothing for
 *   services;
 * - expenses: once both the supply and the invoice exist (§ 12 Abs. 1 Z 1 lit. a; one paid before
 *   the supply is deductible earlier, lit. b, see {@link movesWithPayment});
 * - credit notes that reduce revenue and cancellations: the document date.
 */
export function u30TaxPoint(header: DocumentHeader): string | undefined {
  if (header.direction === "expense") return taxPoint(header, "supply_and_invoice").date;
  const supply = taxPoint(header, "supply");
  if (
    supply.by !== "delivery" ||
    supply.date === undefined ||
    header.date === undefined ||
    header.date <= supply.date ||
    header.legacyTaxType === "custom"
  ) {
    return supply.date;
  }
  const latest = lastDayOfNextMonth(supply.date);
  return header.date < latest ? header.date : latest;
}

/**
 * Whether the period of `header` changes when it is paid before the supply: a sale with VAT (due
 * when the money comes in, § 19 Abs. 2 Z 1 lit. a UStG 1994) or a purchase with deductible VAT
 * (deductible once invoice and payment exist, § 12 Abs. 1 Z 1 lit. b).
 */
export function movesWithPayment(header: DocumentHeader, smallBusiness: boolean): boolean {
  if (header.legacyTaxType !== "default" || isCorrection(header)) return false;
  if (header.direction === "expense" && smallBusiness) return false;
  const tax = header.eur?.tax ?? header.taxInCurrency;
  return tax === undefined || !isZero(tax);
}
