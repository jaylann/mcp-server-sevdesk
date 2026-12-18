/**
 * Austrian VAT return preview (Umsatzsteuervoranmeldung, form U 30) for accounts with the
 * Austrian chart of accounts (skrAt, issue #10) on bookkeeping system 1.0.
 *
 * A preview, not a filing: the server places what sevDesk's 1.0 tax types tell apart and lists
 * the rest. Kennzahlen and wording follow the form "U 30, Version vom 13.03.2026" (BMF, U 30-PDF-
 * 2026). Accrual (Sollbesteuerung) only (§ 19 Abs. 2 Z 1 lit. a UStG 1994, see `u30TaxPoint`):
 * domestic revenue by the month of supply, one month later at most when the invoice is written
 * after that month; `default` expenses when both the supply and the invoice exist; the rest by
 * supply date (else document date). Advance invoices (type AR) are flagged, not timed.
 *
 * Mapping of the 1.0 tax types (`src/domain/drafts/austria.ts` writes the same types):
 * - revenue `default` at 20, 10, 13, 4.9 or 19 %: Kz 000 and the rate line (022, 029, 006, 124,
 *   037) with its tax; at 0 % it is listed apart (a taxable sale at 0 % needs checking).
 * - `custom` and `eu` revenue to a buyer with an Austrian UID (ATU…) and credit notes without a
 *   known booking category are listed apart.
 * - revenue `custom` at 0 % (the reverse-charge tax set the account uses for EU business
 *   customers): taken as services with the place of supply in another EU state (§ 3a Abs. 6
 *   UStG), which the U 30 leaves out of Kz 000 and 021 altogether (BMF, U 1a): only the ZM gets
 *   them, as services (S). The assumption is named in the notes. `custom` above 0 % is listed
 *   apart.
 * - revenue `eu`: Kz 000 and Kz 017 (intra-community supply, Art. 6 Abs. 1), ZM goods (L).
 * - revenue `ss`: Kz 000 and Kz 016 (Kleinunternehmer, § 6 Abs. 1 Z 27).
 * - revenue `noteu`: listed apart. It stands for exports of goods (Kz 011) and for services not
 *   taxable in Austria (no U 30 line), which sevDesk does not tell apart.
 * - expense `default` at an Austrian rate (20, 13, 10, 4.9, 0 %): the tax is input VAT
 *   (Vorsteuer, Kz 060), except on a Kleinunternehmer account (not deductible, left out); other
 *   rates (foreign VAT, 19 %) are listed apart. Deductibility otherwise (§ 12 Abs. 2) is not
 *   checked.
 * - expense `eu`, `noteu`, `custom`, `ss`: listed apart (acquisitions, reverse charge received,
 *   imports need the recipient's own tax, which sevDesk 1.0 does not book).
 * Kz 095 (Zahllast / Gutschrift) is estimated only when everything was read and classified: no
 * group listed apart (whatever its recorded tax, e.g. a 0 % acquisition whose recipient tax is
 * missing), no foreign-currency document without EUR values, no VAT on a tax-free line, no
 * advance invoice that affects the period, no paged day.
 *
 * Documents are listed by document date, from {@link ACCRUAL_MARGIN_DAYS} days before to as many
 * after the period (the German summary's window); `coverage.searched` gives the bounds, and a
 * document dated outside them whose supply falls into the period is missed (the notes say so).
 */
import { z } from "zod";

import { SevdeskError } from "../../sevdesk/errors.js";
import { getBookkeepingSystemVersion } from "../../sevdesk/system-version.js";
import type { SevdeskClient } from "../../sevdesk/types.js";
import type { AccountSettings } from "../account-settings.js";
import { moneySchema } from "../common.js";
import {
  add,
  type Decimal,
  decimal,
  format,
  isZero,
  type Money,
  money,
  subtract,
} from "../money.js";
import {
  contributedAmounts,
  contributionsOf,
  type DocumentHeader,
  headerKey,
  listDocumentHeaders,
  loadContactVatIds,
  pagedRangesNote,
  scanPositions,
} from "./positions-scan.js";
import { invalidReportRequest, plural, REPORT_SOURCE, type ReportRunOptions } from "./shared.js";
import { shiftDays } from "./shared.js";
import { sameRate } from "./ustva-boxes.js";
import {
  ACCRUAL_MARGIN_DAYS,
  ADVANCE_INVOICE_TYPE,
  INVOICE_STATUSES_WITH_PAYMENT,
  lastDayOfNextMonth,
  type ReportPeriod,
  taxPoint,
} from "./vat.js";

/**
 * Refuses an account the preview is not made for: not Austrian (validation), or Austrian on
 * Update 2.0, which was not seen yet (blocked).
 */
export async function checkU30Account(
  client: SevdeskClient,
  settings: AccountSettings | undefined,
  options: { readonly cacheOwner: object; readonly signal?: AbortSignal | undefined },
): Promise<void> {
  if (settings === undefined) {
    throw new SevdeskError({
      kind: "blocked",
      message:
        "The account settings (GET /SevClient) could not be read, so the country of this " +
        "account is not known and the U 30 preview did not run. The German UStVA " +
        "(sevdesk_vat_summary) is no substitute for an Austrian account; try again with a " +
        "token that may read the settings.",
    });
  }
  if (settings.country !== "AT") {
    throw new SevdeskError({
      kind: "validation",
      message:
        "sevdesk_vat_preview_at is for Austrian accounts (chart of accounts skrAt) only; this " +
        "account is not one. Use sevdesk_vat_summary.",
    });
  }
  const version = await getBookkeepingSystemVersion(client, options.signal, {
    cacheOwner: options.cacheOwner,
  });
  if (version !== "1.0") {
    throw new SevdeskError({
      kind: "blocked",
      message:
        "The U 30 preview reads sevDesk's bookkeeping 1.0 tax types; Austrian accounts on " +
        "Update 2.0 were not seen yet (issue #10 of mcp-server-sevdesk), so nothing was read.",
    });
  }
}

/** The form this preview follows. */
const U30_FORM = { name: "U 30", year: 2026, version: "13.03.2026" } as const;

const U30_CAVEAT =
  "Preview computed by this server from sevDesk data (Vorschau, keine Steuererklärung): not a " +
  "filing and not checked by a tax adviser. Check every figure before filing the " +
  "Umsatzsteuervoranmeldung via FinanzOnline.";

/** A U 30 line this preview fills. */
interface U30Line {
  readonly kz: string;
  /** Kennzahl of the tax, for the rate lines. */
  readonly taxKz?: string;
  readonly labelDe: string;
}

const LINES = {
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
  "037": { kz: "037", labelDe: "19 % für Jungholz und Mittelberg" },
  "060": {
    kz: "060",
    labelDe: "Gesamtbetrag der Vorsteuern (ohne die gesondert anzuführenden Beträge)",
  },
} as const satisfies Readonly<Record<string, U30Line>>;

type U30LineKey = keyof typeof LINES;

/** Order of the lines on the form. */
const LINE_ORDER: readonly U30LineKey[] = [
  "000",
  "017",
  "016",
  "022",
  "124",
  "029",
  "006",
  "037",
  "060",
];

const RATE_LINES: readonly (readonly [string, U30LineKey])[] = [
  ["20", "022"],
  ["4.9", "124"],
  ["10", "029"],
  ["13", "006"],
  ["19", "037"],
];

type Target =
  | {
      readonly kind: "revenue";
      /** Lines of the base; none for services supplied in another EU state (ZM only). */
      readonly lines: readonly U30LineKey[];
      readonly zm?: "L" | "S";
    }
  | { readonly kind: "taxed"; readonly line: U30LineKey }
  | { readonly kind: "input_tax" }
  | { readonly kind: "apart"; readonly reason: string };

const NOTEU_REASON =
  "Tax type noteu: an export of goods (Kz 011) or a service not taxable in Austria (no U 30 " +
  "line); sevDesk does not tell them apart. Place it by hand.";

/** Rates of Austrian input VAT (§ 10 UStG 1994; 0 % carries none). 19 % is listed apart. */
const INPUT_TAX_RATES: readonly string[] = ["20", "13", "10", "4.9", "0"];

const ATU_REASON =
  "Reverse-charge or tax-free sale to a buyer with an Austrian UID (ATU): not a service or " +
  "supply to another EU state (no ZM). Domestic reverse charge (§ 19 Abs. 1a–1e) belongs in " +
  "Kz 000 and 021; place it by hand.";

const UNKNOWN_CATEGORY_REASON =
  "Credit note without a booking category this server knows (for example a commission credit " +
  "note): it may not reduce revenue. Place it by hand.";

/** Where one position goes (trusted reasons only). */
function targetOf(
  header: DocumentHeader,
  direction: "revenue" | "expense",
  rate: string,
  austrianBuyer: boolean,
): Target {
  const taxType = header.legacyTaxType;
  if (taxType === undefined) {
    return { kind: "apart", reason: "No Update 1.0 tax type (Update 2.0 tax rule)." };
  }
  if (header.creditNoteCategoryUnknown === true) {
    return { kind: "apart", reason: UNKNOWN_CATEGORY_REASON };
  }
  if (direction === "expense") {
    if (taxType === "default") {
      if (INPUT_TAX_RATES.some((known) => sameRate(rate, known))) return { kind: "input_tax" };
      return {
        kind: "apart",
        reason:
          `Expense (default) at ${rate} %: not an Austrian rate, so likely foreign VAT (for ` +
          "example a German invoice), which is no Austrian input VAT (Vorsteuer). 19 % is " +
          "Austrian only in Jungholz and Mittelberg. Place it by hand.",
      };
    }
    return {
      kind: "apart",
      reason:
        `Expense with tax type ${taxType}: acquisitions, reverse charge received and imports ` +
        "need the recipient's own tax (Kz 070 ff., 057/066, 061/083), which sevDesk 1.0 does " +
        "not book. Place it by hand.",
    };
  }
  switch (taxType) {
    case "default": {
      const line = RATE_LINES.find(([lineRate]) => sameRate(rate, lineRate))?.[1];
      if (line !== undefined) return { kind: "taxed", line };
      return {
        kind: "apart",
        reason: `Taxable domestic revenue (default) at ${rate} %: no U 30 rate line. Check it.`,
      };
    }
    case "custom":
      if (austrianBuyer) return { kind: "apart", reason: ATU_REASON };
      return sameRate(rate, "0")
        ? { kind: "revenue", lines: [], zm: "S" }
        : {
            kind: "apart",
            reason: `Custom tax set at ${rate} %: this server cannot place it.`,
          };
    case "eu":
      if (austrianBuyer) return { kind: "apart", reason: ATU_REASON };
      return { kind: "revenue", lines: ["000", "017"], zm: "L" };
    case "ss":
      return { kind: "revenue", lines: ["000", "016"] };
    case "noteu":
      return { kind: "apart", reason: NOTEU_REASON };
    default:
      return { kind: "apart", reason: "Unknown Update 1.0 tax type: place it by hand." };
  }
}

const lineSchema = z.object({
  kz: z.string().describe("Kennzahl (of the base; of the tax for Kz 060)."),
  taxKz: z.string().optional().describe("Kennzahl of the tax, where the form has its own."),
  labelDe: z.string(),
  base: moneySchema.optional().describe("Bemessungsgrundlage (net, EUR)."),
  tax: moneySchema.optional().describe("Umsatzsteuer or Vorsteuer (EUR)."),
  documents: z.number().int(),
});

export const u30PreviewSchema = z.object({
  source: z.string(),
  caveat: z.string(),
  form: z.object({ name: z.string(), year: z.number().int(), version: z.string() }),
  period: z.object({ from: z.string(), to: z.string(), label: z.string() }),
  basis: z.literal("accrual"),
  lines: z.array(lineSchema),
  estimate: z
    .object({
      kz: z.literal("095"),
      amount: moneySchema.describe("Positive: Vorauszahlung (Zahllast); negative: Überschuss."),
    })
    .optional()
    .describe("Only when every document was read and classified (nothing apart)."),
  zm: z
    .object({
      entries: z.array(
        z.object({
          vatId: z.string(),
          kind: z.enum(["L", "S"]).describe("L intra-community supplies, S services."),
          amount: moneySchema,
          documents: z.number().int(),
        }),
      ),
      withoutVatId: z.object({ documents: z.number().int(), amount: moneySchema }).optional(),
    })
    .describe("Zusammenfassende Meldung (ZM) candidates per buyer UID."),
  apart: z
    .array(
      z.object({
        taxType: z.string(),
        direction: z.enum(["revenue", "expense"]),
        rate: z.string(),
        net: moneySchema,
        tax: moneySchema,
        documents: z.number().int(),
        reason: z.string(),
      }),
    )
    .describe("Amounts this preview does not place; check them by hand."),
  coverage: z.object({
    searched: z
      .object({ from: z.string(), to: z.string() })
      .describe(
        "Document dates listed: the period widened on both sides; a document dated outside " +
          "whose supply falls into the period is missed.",
      ),
    documentsInPeriod: z.number().int(),
    documentsScanned: z.number().int(),
    truncated: z.boolean(),
    pagedRead: z
      .boolean()
      .optional()
      .describe("True when some days were read page by page and may miss documents."),
    advanceInvoices: z
      .object({
        countedInPeriod: z
          .number()
          .int()
          .describe("In this period's lines at their supply date; the VAT may be due earlier."),
        paidBeforeCounted: z
          .number()
          .int()
          .describe("Paid by the end of this period but counted later: their VAT is missing."),
      })
      .optional()
      .describe(
        "Advance invoices (Anzahlungsrechnungen, type AR): VAT on an advance is due when the " +
          "payment is received (§ 19 Abs. 2 Z 1 lit. a UStG 1994); check them by hand.",
      ),
  }),
  inputTaxNotDeductible: moneySchema
    .optional()
    .describe(
      "Kleinunternehmer account: the VAT on expense vouchers, which is not deductible (§ 12 " +
        "Abs. 1 needs taxable supplies) and is not in Kz 060 or 095.",
    ),
  notes: z.array(z.string()),
});

export type U30Preview = z.output<typeof u30PreviewSchema>;

interface Accumulator {
  base: Decimal;
  tax: Decimal;
  readonly documents: Set<string>;
}

function emptyAccumulator(): Accumulator {
  return { base: decimal(0), tax: decimal(0), documents: new Set() };
}

function eur(value: Decimal): Money {
  return money(value, "EUR");
}

export interface U30Params {
  readonly period: ReportPeriod;
  /** Kleinunternehmer (§ 6 Abs. 1 Z 27 UStG 1994): no input VAT deduction. */
  readonly smallBusiness?: boolean | undefined;
  readonly maxDocuments?: number | undefined;
  readonly maxRows?: number | undefined;
  readonly today?: string | undefined;
}

/** Builds the U 30 preview; see the module doc. */
export async function u30Preview(
  client: SevdeskClient,
  params: U30Params,
  options: ReportRunOptions = {},
): Promise<U30Preview> {
  const { period } = params;
  if (period.from > period.to) throw invalidReportRequest("the period starts after it ends.");
  const searched = {
    from: shiftDays(period.from, -ACCRUAL_MARGIN_DAYS),
    to: shiftDays(period.to, ACCRUAL_MARGIN_DAYS),
  };
  const listed = await listDocumentHeaders(
    client,
    { ...searched, maxRows: params.maxRows, today: params.today },
    options,
  );
  const inPeriod = listed.headers.filter((header) => {
    const point = u30TaxPoint(header);
    return point !== undefined && point >= period.from && point <= period.to;
  });
  const advances = advanceInvoicesOf(listed.headers, new Set(inPeriod), period);
  const austrianBuyers = await austrianBuyerKeys(client, inPeriod, options.signal);
  const scan = await scanPositions(client, inPeriod, {
    maxDocuments: params.maxDocuments,
    signal: options.signal,
    onProgress: options.onProgress,
    deadline: options.deadline,
  });

  const lines = new Map<U30LineKey, Accumulator>();
  const line = (key: U30LineKey): Accumulator => {
    const entry = lines.get(key) ?? emptyAccumulator();
    lines.set(key, entry);
    return entry;
  };
  const apart = new Map<
    string,
    Accumulator & {
      taxType: string;
      direction: "revenue" | "expense";
      rate: string;
      reason: string;
    }
  >();
  const zmItems: { header: DocumentHeader; kind: "L" | "S"; net: Decimal }[] = [];
  let taxOnTaxFree = 0;
  let notDeductible = decimal(0);

  for (const { document, share } of contributionsOf(scan.documents, new Map())) {
    const { header } = document;
    const key = headerKey(header);
    const direction = header.direction ?? "revenue";
    for (const group of document.groups) {
      const { net, tax } = contributedAmounts(group, share);
      const target = targetOf(header, direction, group.rate, austrianBuyers.has(key));
      switch (target.kind) {
        case "taxed": {
          for (const lineKey of ["000", target.line] as const) {
            const entry = line(lineKey);
            entry.base = add(entry.base, net);
            entry.documents.add(key);
          }
          const rateLine = line(target.line);
          rateLine.tax = add(rateLine.tax, tax);
          break;
        }
        case "revenue": {
          for (const lineKey of target.lines) {
            const entry = line(lineKey);
            entry.base = add(entry.base, net);
            entry.documents.add(key);
          }
          if (!isZero(tax)) taxOnTaxFree += 1;
          if (target.zm !== undefined) zmItems.push({ header, kind: target.zm, net });
          break;
        }
        case "input_tax": {
          if (params.smallBusiness === true) {
            notDeductible = add(notDeductible, tax);
            break;
          }
          const entry = line("060");
          entry.tax = add(entry.tax, tax);
          entry.documents.add(key);
          break;
        }
        case "apart": {
          const taxType = header.legacyTaxType ?? "none";
          const apartKey = `${taxType}|${direction}|${group.rate}`;
          const entry = apart.get(apartKey) ?? {
            ...emptyAccumulator(),
            taxType,
            direction,
            rate: group.rate,
            reason: target.reason,
          };
          entry.base = add(entry.base, net);
          entry.tax = add(entry.tax, tax);
          entry.documents.add(key);
          apart.set(apartKey, entry);
          break;
        }
      }
    }
  }

  const notes: string[] = [];
  const truncated = listed.truncated || scan.notRead > 0 || scan.timedOut;
  const incomplete = scan.documents.some((doc) => !doc.positionsComplete);
  if (scan.unconvertible.length > 0) {
    notes.push(
      `${plural(scan.unconvertible.length, "foreign-currency document")} without EUR values ` +
        "left out.",
    );
  }
  if (taxOnTaxFree > 0) {
    notes.push(
      `${plural(taxOnTaxFree, "position")} on a tax-free line carry VAT: check the documents.`,
    );
  }
  if (zmItems.some((item) => item.kind === "S")) {
    notes.push(
      "Revenue with the 0 % custom tax set is taken as services to EU business customers with " +
        "the place of supply in another EU state (§ 3a Abs. 6 UStG): not in Kz 000 or 021, " +
        "only in the ZM (services). Check each one: other reverse-charge cases (for example " +
        "§ 19 Abs. 1a–1e, Kz 000 and 021) belong elsewhere.",
    );
  }
  if (params.smallBusiness === true && !isZero(notDeductible)) {
    notes.push(
      `Kleinunternehmer account: the VAT on expense vouchers (${format(notDeductible, 2)} EUR) is ` +
        "not deductible (§ 6 Abs. 1 Z 27 with § 12 Abs. 3 UStG 1994) and is left out of Kz 060 " +
        "and 095 (inputTaxNotDeductible).",
    );
  }
  if (advances !== undefined) notes.push(advanceInvoiceNote(advances));
  const pagedNote = pagedRangesNote(listed);
  if (pagedNote !== undefined) notes.push(pagedNote);
  notes.push(
    `Documents dated ${searched.from} to ${searched.to} were read (${String(ACCRUAL_MARGIN_DAYS)} ` +
      "days around the period); an invoice dated later or earlier whose supply falls into the " +
      "period is missed. Check for invoices written long after the supply.",
  );
  notes.push(
    "Not covered: Eigenverbrauch (Kz 001), intra-community acquisitions (Kz 070 ff.), tax owed as " +
      "recipient (Kz 057, 048, 044, 032), import VAT (Kz 061, 083), corrections (Kz 062, 063, " +
      "067, 090) and OSS. Input VAT (Kz 060) is the VAT on expense vouchers; its deductibility " +
      "is not checked.",
  );
  const unread = truncated || incomplete || pagedNote !== undefined;
  const unclassified =
    apart.size > 0 || scan.unconvertible.length > 0 || taxOnTaxFree > 0 || advances !== undefined;
  const complete = !unread && !unclassified;
  if (!complete) {
    notes.push(
      "Kz 095 is not estimated: " +
        (unread
          ? "not every document was read for certain."
          : "not every amount is classified (see apart, foreign-currency documents, VAT on " +
            "tax-free lines and advance invoices); the missing tax, such as a recipient's own " +
            "VAT, is not known."),
    );
  }

  const output = LINE_ORDER.flatMap((key) => {
    const entry = lines.get(key);
    if (entry === undefined) return [];
    const definition: U30Line = LINES[key];
    const isRate = RATE_LINES.some(([, rateKey]) => rateKey === key);
    return [
      {
        kz: definition.kz,
        labelDe: definition.labelDe,
        ...(key === "060" ? {} : { base: eur(entry.base) }),
        ...(isRate || key === "060" ? { tax: eur(entry.tax) } : {}),
        documents: entry.documents.size,
      },
    ];
  });
  const outputTax = RATE_LINES.reduce(
    (sum, [, key]) => add(sum, lines.get(key)?.tax ?? decimal(0)),
    decimal(0),
  );
  const payable = subtract(outputTax, lines.get("060")?.tax ?? decimal(0));

  return {
    source: REPORT_SOURCE,
    caveat: U30_CAVEAT,
    form: { ...U30_FORM },
    period: { from: period.from, to: period.to, label: period.label },
    basis: "accrual",
    lines: output,
    ...(complete ? { estimate: { kz: "095" as const, amount: eur(payable) } } : {}),
    zm: await buildZm(client, zmItems, options.signal),
    apart: [...apart.values()].map((entry) => ({
      taxType: entry.taxType,
      direction: entry.direction,
      rate: entry.rate,
      net: eur(entry.base),
      tax: eur(entry.tax),
      documents: entry.documents.size,
      reason: entry.reason,
    })),
    coverage: {
      searched,
      documentsInPeriod: inPeriod.length,
      documentsScanned: scan.documents.length,
      truncated: truncated || incomplete,
      ...(pagedNote === undefined ? {} : { pagedRead: true }),
      ...(advances === undefined
        ? {}
        : {
            advanceInvoices: {
              countedInPeriod: advances.counted,
              paidBeforeCounted: advances.paidBeforeCounted,
            },
          }),
    },
    ...(params.smallBusiness === true && !isZero(notDeductible)
      ? { inputTaxNotDeductible: eur(notDeductible) }
      : {}),
    notes,
  };
}

/**
 * The tax point of `header` in the U 30 (Sollbesteuerung, § 19 Abs. 2 Z 1 lit. a UStG 1994):
 * - domestic revenue invoices (`default`): the end of the month of supply, moved by one month
 *   at most when the invoice is written after that month (a January supply invoiced in April
 *   counts in February);
 * - `default` expenses: input VAT needs the invoice as well as the supply (§ 12 Abs. 1 Z 1),
 *   so the later of the two;
 * - everything else: the supply date (else the document date), as before.
 * Credit notes and cancellations keep their document date (`taxPoint`).
 */
function u30TaxPoint(header: DocumentHeader): string | undefined {
  if (header.legacyTaxType === "default" && header.direction === "expense") {
    return taxPoint(header, "supply_and_invoice").date;
  }
  const point = taxPoint(header, "supply");
  if (
    header.kind !== "invoice" ||
    header.legacyTaxType !== "default" ||
    point.by !== "delivery" ||
    point.date === undefined ||
    header.date === undefined ||
    header.date <= point.date
  ) {
    return point.date;
  }
  const latest = lastDayOfNextMonth(point.date);
  return header.date < latest ? header.date : latest;
}

/** Advance invoices (type AR) whose timing the preview cannot compute. */
interface AdvanceInvoices {
  readonly counted: number;
  readonly paidBeforeCounted: number;
}

/**
 * The advance invoices that matter for `period`, or `undefined` when none do (as in the German
 * summary): those in this period's lines (if paid earlier, the VAT was due then), and those with
 * a later tax point that were paid, partly or fully, by the end of the period (their VAT is due
 * on receipt and missing here). One paid before the period belongs to an earlier preview.
 */
function advanceInvoicesOf(
  headers: readonly DocumentHeader[],
  inPeriod: ReadonlySet<DocumentHeader>,
  period: ReportPeriod,
): AdvanceInvoices | undefined {
  let counted = 0;
  let paidBeforeCounted = 0;
  for (const header of headers) {
    if (header.kind !== "invoice" || header.invoiceType !== ADVANCE_INVOICE_TYPE) continue;
    if (inPeriod.has(header)) {
      counted += 1;
      continue;
    }
    const point = u30TaxPoint(header);
    if (point === undefined || point <= period.to) continue;
    if (!INVOICE_STATUSES_WITH_PAYMENT.has(header.statusCode)) continue;
    if (header.payDate !== undefined) {
      if (header.payDate < period.from || header.payDate > period.to) continue;
    } else if (header.date !== undefined && header.date > period.to) {
      continue;
    }
    paidBeforeCounted += 1;
  }
  return counted + paidBeforeCounted === 0 ? undefined : { counted, paidBeforeCounted };
}

function advanceInvoiceNote(advances: AdvanceInvoices): string {
  const parts: string[] = [];
  if (advances.counted > 0) {
    parts.push(
      `${String(advances.counted)} in this period's lines at the supply date (if paid in an ` +
        "earlier period, the VAT was due there)",
    );
  }
  if (advances.paidBeforeCounted > 0) {
    parts.push(
      `${String(advances.paidBeforeCounted)} paid by the end of this period but counted in a ` +
        "later one (their VAT is missing here)",
    );
  }
  return (
    `${plural(advances.counted + advances.paidBeforeCounted, "advance invoice")} (type AR): VAT ` +
    "on an advance is due when the payment is received (§ 19 Abs. 2 Z 1 lit. a UStG 1994), " +
    `which this preview does not compute: ${parts.join("; ")}. Check them by hand ` +
    "(coverage.advanceInvoices)."
  );
}

/** Keys of the `custom` and `eu` sales whose buyer has an Austrian UID (ATU…). */
async function austrianBuyerKeys(
  client: SevdeskClient,
  headers: readonly DocumentHeader[],
  signal: AbortSignal | undefined,
): Promise<ReadonlySet<string>> {
  const candidates = headers.filter(
    (header) =>
      header.direction !== "expense" &&
      (header.legacyTaxType === "custom" || header.legacyTaxType === "eu"),
  );
  const vatIds = await resolveVatIds(client, candidates, signal);
  return new Set(
    candidates
      .filter((header) => /^ATU/i.test(vatIds.get(headerKey(header))?.trim() ?? ""))
      .map((header) => headerKey(header)),
  );
}

/** The buyer's UID per document key (embedded, else read from the contact). */
async function resolveVatIds(
  client: SevdeskClient,
  headers: readonly DocumentHeader[],
  signal: AbortSignal | undefined,
): Promise<ReadonlyMap<string, string | undefined>> {
  const lookups = headers
    .filter((header) => header.contactVatId === undefined && header.contact?.id !== undefined)
    .map((header) => header.contact?.id as number);
  const byContact =
    lookups.length === 0
      ? new Map<number, string | undefined>()
      : await loadContactVatIds(client, lookups, signal);
  return new Map(
    headers.map((header) => {
      const embedded = header.contactVatId;
      const contactId = header.contact?.id;
      const vatId =
        embedded === undefined
          ? contactId === undefined
            ? undefined
            : byContact.get(contactId)
          : (embedded ?? undefined);
      return [headerKey(header), vatId] as const;
    }),
  );
}

/** ZM candidates per (UID, kind). */
async function buildZm(
  client: SevdeskClient,
  items: readonly { header: DocumentHeader; kind: "L" | "S"; net: Decimal }[],
  signal: AbortSignal | undefined,
): Promise<U30Preview["zm"]> {
  const vatIds = await resolveVatIds(
    client,
    items.map((item) => item.header),
    signal,
  );
  const entries = new Map<
    string,
    { vatId: string; kind: "L" | "S"; amount: Decimal; documents: Set<string> }
  >();
  let missing = decimal(0);
  const missingDocs = new Set<string>();
  for (const item of items) {
    const vatId = vatIds.get(headerKey(item.header));
    if (vatId === undefined) {
      missing = add(missing, item.net);
      missingDocs.add(headerKey(item.header));
      continue;
    }
    const key = `${vatId}|${item.kind}`;
    const entry = entries.get(key) ?? {
      vatId,
      kind: item.kind,
      amount: decimal(0),
      documents: new Set<string>(),
    };
    entry.amount = add(entry.amount, item.net);
    entry.documents.add(headerKey(item.header));
    entries.set(key, entry);
  }
  return {
    entries: [...entries.values()]
      .sort((a, b) => a.vatId.localeCompare(b.vatId) || a.kind.localeCompare(b.kind))
      .map((entry) => ({
        vatId: entry.vatId,
        kind: entry.kind,
        amount: eur(entry.amount),
        documents: entry.documents.size,
      })),
    ...(missingDocs.size === 0
      ? {}
      : { withoutVatId: { documents: missingDocs.size, amount: eur(missing) } }),
  };
}

/** One sentence for the tool's summary. */
export function u30Sentence(report: U30Preview): string {
  const kz = (code: string): string | undefined => {
    const entry = report.lines.find((candidate) => candidate.kz === code);
    return entry?.base?.amount ?? entry?.tax?.amount;
  };
  const total = kz("000");
  return (
    `U 30 preview ${report.period.label} (not a filing): ` +
    (total === undefined ? "no revenue placed" : `Kz 000 ${total} EUR`) +
    (report.estimate === undefined
      ? ", Kz 095 not estimated"
      : `, Kz 095 ${report.estimate.amount.amount} EUR`) +
    (report.apart.length === 0
      ? "."
      : `, ${plural(report.apart.length, "group")} to place by hand.`)
  );
}
