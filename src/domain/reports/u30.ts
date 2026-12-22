/**
 * Austrian VAT return preview (Umsatzsteuervoranmeldung, form U 30) for accounts with the
 * Austrian chart of accounts (skrAt, issue #10) on bookkeeping system 1.0.
 *
 * A preview, not a filing: the server places what sevDesk's 1.0 tax types tell apart and lists
 * the rest. Which line a position goes to and which period it counts in is decided in
 * `u30-lines.ts`; this module reads the documents, adds them up and says what is missing.
 * Kennzahlen and wording follow the form "U 30, Version vom 13.03.2026" (BMF, U 30-PDF-2026).
 *
 * Accrual (Sollbesteuerung) only: sevDesk's API does not tell the account's setting, and many small
 * businesses are taxed on payment (§ 17 UStG 1994), so a note always says so.
 *
 * Kz 095 (Zahllast / Gutschrift) is estimated only when everything was read and classified: nothing
 * apart (whatever its recorded tax: a recipient's own VAT is exactly what is not booked), no
 * foreign-currency document without EUR values, no VAT on a tax-free line, no payment before the
 * supply, no final invoice, no voucher without a direction, no sign that the account changed its regulation since,
 * no paged day, and readable contacts. A wrong amount that looks complete is the one thing this
 * report must not give.
 *
 * Who the other party is comes from the contact list (one read, `loadPartyDirectory`), for
 * expenses and for buyers the invoice does not embed. A supplier whose UID and addresses do not say
 * where it is, is taken as Austrian; `coverage.suppliersUnidentified` counts them.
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
  loadPartyDirectory,
  type PartyDirectory,
  type PartyFacts,
  rereadPartyAddresses,
  vatIdArea,
} from "./audit/parties.js";
import {
  type DocumentHeader,
  headerKey,
  listDocumentHeaders,
  pagedRangesNote,
  type PositionScan,
  refOf,
  scanPositions,
} from "./positions-scan.js";
import {
  incompleteSuffix,
  incompleteTaxReportNotes,
  invalidReportRequest,
  plural,
  REPORT_SOURCE,
  type ReportRunOptions,
  shiftDays,
} from "./shared.js";
import {
  AUSTRIAN_RATES,
  movesWithPayment,
  supplierPlace,
  supplyDate,
  taxTolerance,
  U30_LINE_ORDER,
  U30_LINES,
  U30_RATE_LINE_KEYS,
  type U30Line,
  type U30LineKey,
  u30TargetOf,
  u30TaxPoint,
  type U30ZmKind,
} from "./u30-lines.js";
import {
  ACCRUAL_MARGIN_DAYS,
  ADVANCE_INVOICE_TYPE,
  documentRefSchema,
  INVOICE_STATUSES_WITH_PAYMENT,
  isCorrection,
  lastDayOfMonth,
  type ReportPeriod,
} from "./vat.js";

/**
 * Refuses an account the preview is not made for: a country that is not known (blocked), a German
 * one (validation), or an Austrian one on Update 2.0, which was not seen yet (blocked).
 */
export async function checkU30Account(
  client: SevdeskClient,
  settings: AccountSettings | undefined,
  options: { readonly cacheOwner: object; readonly signal?: AbortSignal | undefined },
): Promise<void> {
  if (settings?.country === undefined) {
    throw new SevdeskError({
      kind: "blocked",
      message:
        (settings === undefined
          ? "The account settings (GET /SevClient) could not be read"
          : "This account's chart of accounts is neither the Austrian one (skrAt) nor SKR03 or SKR04") +
        ", so its country is not known and the U 30 preview did not run. The German UStVA " +
        "(sevdesk_vat_summary) is no substitute for an Austrian account" +
        (settings === undefined ? "; try again with a token that may read the settings." : "."),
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

const lineSchema = z.object({
  kz: z.string().describe("Kennzahl (of the base; of the tax for Kz 060)."),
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
  basis: z.literal("accrual").describe("Sollbesteuerung only; see the notes for § 17 (payment)."),
  lines: z.array(lineSchema),
  estimate: z
    .object({
      kz: z.literal("095"),
      amount: moneySchema.describe("Positive: Vorauszahlung (Zahllast); negative: Überschuss."),
    })
    .optional()
    .describe("Only when every document was read and classified; the notes say what is missing."),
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
    })
    .describe("Zusammenfassende Meldung (ZM) candidates per buyer UID (format checked only)."),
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
    truncated: z.boolean().describe("True when not everything could be read for certain."),
    timeBudgetReached: z.boolean().optional(),
    pagedRead: z
      .boolean()
      .optional()
      .describe("True when some days were read page by page and may miss documents."),
    positionsIncomplete: z.number().int().describe("Documents whose positions were not all read."),
    positionsIncompleteDocuments: z.array(documentRefSchema).optional(),
    excluded: z
      .object({
        drafts: z.number().int(),
        recurringTemplates: z.number().int(),
        reminders: z.number().int(),
        unknownDirection: z
          .number()
          .int()
          .describe("Vouchers that are neither income nor expense."),
      })
      .describe("Listed documents that do not count, over the searched dates."),
    unconvertibleCount: z
      .number()
      .int()
      .describe("Foreign-currency documents without EUR values, left out."),
    suppliersUnidentified: z
      .number()
      .int()
      .describe(
        "Expense documents whose supplier's UID and addresses do not say where it is; taken as Austrian.",
      ),
    paidBeforeSupply: z
      .object({
        countedInPeriod: z
          .number()
          .int()
          .describe("In this period's lines, but (possibly) paid in an earlier one."),
        paidBeforeCounted: z
          .number()
          .int()
          .describe("Paid by the end of this period but counted later: their VAT is missing."),
        paidAfterCounted: z
          .number()
          .int()
          .describe("Advance invoices paid in this period but counted earlier."),
      })
      .optional()
      .describe(
        "Sales and purchases with VAT that were paid before the supply, and advance invoices " +
          "(Anzahlungsrechnungen, type AR): the VAT is due, or deductible, when paid (§ 19 Abs. 2 " +
          "Z 1 lit. a, § 12 Abs. 1 Z 1 lit. b UStG 1994). Check them by hand.",
      ),
    finalInvoices: z
      .number()
      .int()
      .describe(
        "Final invoices (type ER) in the period, and invoices to a customer with an advance " +
          "invoice: they may repeat the amounts of the advances.",
      ),
  }),
  inputTaxNotDeductible: moneySchema
    .optional()
    .describe(
      "Kleinunternehmer account: the VAT on expense documents, which is not deductible (§ 12 " +
        "Abs. 3 UStG 1994) and is not in Kz 060 or 095.",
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

function addTo(entry: Accumulator, key: string, base: Decimal, tax: Decimal): void {
  entry.base = add(entry.base, base);
  entry.tax = add(entry.tax, tax);
  entry.documents.add(key);
}

function eur(value: Decimal): Money {
  return money(value, "EUR");
}

/** Incomplete documents listed by reference (the count is complete). */
const MAX_LISTED_REFS = 20;

export interface U30Params {
  readonly period: ReportPeriod;
  /** Kleinunternehmer (§ 6 Abs. 1 Z 27 UStG 1994), as the account is set today. */
  readonly smallBusiness?: boolean | undefined;
  /** Object the country table cache belongs to (tools pass `ctx.config`). */
  readonly cacheOwner?: object | undefined;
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
  const parties = await loadParties(client, inPeriod, params.cacheOwner ?? client, options);
  const scan = await scanPositions(client, inPeriod, {
    maxDocuments: params.maxDocuments,
    standardRates: AUSTRIAN_RATES,
    signal: options.signal,
    onProgress: options.onProgress,
    deadline: options.deadline,
  });
  const sums = addUp(scan, parties, params.smallBusiness === true);

  const smallBusiness = params.smallBusiness === true;
  const prepaid = paidBeforeSupplyOf(listed.headers, new Set(inPeriod), period, smallBusiness);
  const finals = finalInvoicesOf(listed.headers, inPeriod);
  const finalWithTax = finals.some((header) => movesWithPayment(header, smallBusiness));
  const incomplete = scan.documents.filter((document) => !document.positionsComplete);
  const capped = listed.truncated || (scan.notRead > 0 && !scan.timedOut);
  const pagedNote = pagedRangesNote(listed);
  const truncated =
    capped ||
    scan.timedOut ||
    incomplete.length > 0 ||
    pagedNote !== undefined ||
    !parties.readable;
  const contradiction = regulationContradiction(sums, params.smallBusiness === true);
  const complete =
    !truncated &&
    sums.apart.size === 0 &&
    sums.taxOnTaxFree === 0 &&
    scan.unconvertible.length === 0 &&
    listed.excluded.unknown_direction === 0 &&
    prepaid === undefined &&
    !finalWithTax &&
    contradiction === undefined;
  const outputTax = U30_RATE_LINE_KEYS.reduce(
    (sum, key) => add(sum, sums.lines.get(key)?.tax ?? decimal(0)),
    decimal(0),
  );
  const payable = subtract(outputTax, sums.lines.get("060")?.tax ?? decimal(0));

  return {
    source: REPORT_SOURCE,
    caveat: U30_CAVEAT,
    form: { ...U30_FORM },
    period: { from: period.from, to: period.to, label: period.label },
    basis: "accrual",
    lines: lineOutput(sums.lines),
    ...(complete ? { estimate: { kz: "095" as const, amount: eur(payable) } } : {}),
    zm: { entries: zmOutput(sums.zm) },
    apart: [...sums.apart.values()].map(({ taxType, direction, rate, reason, ...entry }) => ({
      taxType,
      direction,
      rate,
      net: eur(entry.base),
      tax: eur(entry.tax),
      documents: entry.documents.size,
      reason,
    })),
    coverage: {
      searched,
      documentsInPeriod: inPeriod.length,
      documentsScanned: scan.documents.length,
      truncated,
      ...(scan.timedOut ? { timeBudgetReached: true } : {}),
      ...(pagedNote === undefined ? {} : { pagedRead: true }),
      positionsIncomplete: incomplete.length,
      ...(incomplete.length === 0
        ? {}
        : {
            positionsIncompleteDocuments: incomplete
              .slice(0, MAX_LISTED_REFS)
              .map((document) => refOf(document.header)),
          }),
      excluded: {
        drafts: listed.excluded.draft,
        recurringTemplates: listed.excluded.recurring_template,
        reminders: listed.excluded.reminder,
        unknownDirection: listed.excluded.unknown_direction,
      },
      unconvertibleCount: scan.unconvertible.length,
      suppliersUnidentified: sums.unidentified.size,
      ...(prepaid === undefined ? {} : { paidBeforeSupply: prepaid }),
      finalInvoices: finals.length,
    },
    ...(isZero(sums.notDeductible) ? {} : { inputTaxNotDeductible: eur(sums.notDeductible) }),
    notes: [
      BASIS_NOTE,
      regulationNote(smallBusiness),
      ...formNotes(period),
      ...(params.smallBusiness === true ? smallBusinessNotes(sums.notDeductible) : []),
      ...(capped ? [CAP_NOTE] : []),
      ...incompleteTaxReportNotes({
        timedOut: scan.timedOut,
        documentsScanned: scan.documents.length,
        documentsToScan: inPeriod.length,
        positionsIncomplete: incomplete.length,
      }),
      ...(pagedNote === undefined ? [] : [pagedNote]),
      ...(parties.readable ? [] : [CONTACTS_NOTE]),
      ...documentNotes(sums, scan, listed.excluded.unknown_direction),
      ...(contradiction === undefined ? [] : [contradiction]),
      ...(prepaid === undefined ? [] : [paidBeforeSupplyNote(prepaid)]),
      ...(finals.length === 0 ? [] : [finalInvoiceNote(finals.length)]),
      PAYMENT_DATES_NOTE,
      ...windowNotes(listed.headers, period, searched),
      NOT_COVERED_NOTE,
      ...(complete
        ? []
        : [
            "Kz 095 is not estimated: " +
              (truncated
                ? "not every document was read for certain."
                : "not every amount is classified (see apart and the notes); the missing tax, such " +
                  "as a recipient's own VAT, is not known."),
          ]),
    ],
  };
}

// ---------------------------------------------------------------------------------------------
// Adding up
// ---------------------------------------------------------------------------------------------

interface ApartGroup extends Accumulator {
  readonly taxType: string;
  readonly direction: "revenue" | "expense";
  readonly rate: string;
  readonly reason: string;
}

interface ZmGroup extends Accumulator {
  readonly vatId: string;
  readonly kind: U30ZmKind;
}

interface Sums {
  readonly lines: Map<U30LineKey, Accumulator>;
  /** Per tax type, direction, rate and reason: amounts of different kinds never cancel out. */
  readonly apart: Map<string, ApartGroup>;
  readonly zm: Map<string, ZmGroup>;
  /** Positions on a tax-free line that carry VAT. */
  taxOnTaxFree: number;
  notDeductible: Decimal;
  /** Expense documents whose supplier was taken as Austrian without evidence. */
  readonly unidentified: Set<string>;
  /** Credit notes and cancellations on a revenue line. */
  readonly corrections: Set<string>;
}

/** The entry of `key`, created on first use. */
function entryOf<K, V>(map: Map<K, V>, key: K, create: () => V): V {
  let entry = map.get(key);
  if (entry === undefined) {
    entry = create();
    map.set(key, entry);
  }
  return entry;
}

function addUp(scan: PositionScan, parties: Parties, smallBusiness: boolean): Sums {
  const sums: Sums = {
    lines: new Map(),
    apart: new Map(),
    zm: new Map(),
    taxOnTaxFree: 0,
    notDeductible: decimal(0),
    unidentified: new Set(),
    corrections: new Set(),
  };
  const line = (key: U30LineKey) => entryOf(sums.lines, key, emptyAccumulator);
  for (const scanned of scan.documents) {
    const { header, groups } = scanned;
    const document = headerKey(header);
    const party = parties.of(header);
    const direction = header.direction === "expense" ? "expense" : "revenue";
    for (const { rate, net, tax } of groups) {
      // A line of 0.00 (a free position, a text line) changes nothing, whatever its rate.
      if (isZero(net) && isZero(tax)) continue;
      const target = u30TargetOf({
        header,
        rate,
        net,
        tax,
        party,
        smallBusiness,
        tolerance: taxTolerance(scanned, net),
      });
      switch (target.kind) {
        case "taxed":
          addTo(line("000"), document, net, decimal(0));
          addTo(line(target.line), document, net, tax);
          break;
        case "revenue": {
          for (const key of target.lines) addTo(line(key), document, net, decimal(0));
          if (!isZero(tax)) sums.taxOnTaxFree += 1;
          const { zm: kind } = target;
          const { vatId } = party;
          if (kind !== undefined && vatId !== undefined) {
            const entry = entryOf(sums.zm, `${vatId}|${kind}`, () => ({
              ...emptyAccumulator(),
              vatId,
              kind,
            }));
            addTo(entry, document, net, decimal(0));
          }
          break;
        }
        case "input_tax":
          if (supplierPlace(party) === "unknown") sums.unidentified.add(document);
          if (smallBusiness) sums.notDeductible = add(sums.notDeductible, tax);
          else addTo(line("060"), document, decimal(0), tax);
          break;
        case "no_line":
          break;
        case "apart": {
          const taxType = header.legacyTaxType ?? "none";
          const { reason } = target;
          const entry = entryOf(sums.apart, [taxType, direction, rate, reason].join("|"), () => ({
            ...emptyAccumulator(),
            taxType,
            direction,
            rate,
            reason,
          }));
          addTo(entry, document, net, tax);
          break;
        }
      }
      if (direction === "revenue" && target.kind !== "apart" && isCorrection(header)) {
        sums.corrections.add(document);
      }
    }
  }
  return sums;
}

function lineOutput(lines: Sums["lines"]): U30Preview["lines"] {
  return U30_LINE_ORDER.flatMap((key) => {
    const entry = lines.get(key);
    if (entry === undefined) return [];
    const definition: U30Line = U30_LINES[key];
    return [
      {
        ...definition,
        ...(key === "060" ? {} : { base: eur(entry.base) }),
        ...(U30_RATE_LINE_KEYS.includes(key) || key === "060" ? { tax: eur(entry.tax) } : {}),
        documents: entry.documents.size,
      },
    ];
  });
}

function zmOutput(zm: Sums["zm"]): U30Preview["zm"]["entries"] {
  return [...zm.values()]
    .sort((a, b) => a.vatId.localeCompare(b.vatId) || a.kind.localeCompare(b.kind))
    .map((entry) => ({
      vatId: entry.vatId,
      kind: entry.kind,
      amount: eur(entry.base),
      documents: entry.documents.size,
    }));
}

// ---------------------------------------------------------------------------------------------
// The other party
// ---------------------------------------------------------------------------------------------

interface Parties {
  /** What is known about the document's customer or supplier. */
  readonly of: (header: DocumentHeader) => Pick<PartyFacts, "vatId" | "countries">;
  /** False when the contact lists were needed and could not be read (completely). */
  readonly readable: boolean;
}

/**
 * The customers and suppliers of `headers`: the UID the document row embeds, else the contact
 * list. The lists are read only when a document needs them (an expense, or a sale whose buyer is
 * not embedded and decides the ZM). A list this token may not read leaves the parties unknown.
 */
async function loadParties(
  client: SevdeskClient,
  headers: readonly DocumentHeader[],
  cacheOwner: object,
  options: ReportRunOptions,
): Promise<Parties> {
  const needed = headers.filter((header) =>
    header.direction === "expense"
      ? header.legacyTaxType === "default"
      : header.contactVatId === undefined &&
        (header.legacyTaxType === "custom" || header.legacyTaxType === "eu"),
  );
  let known: ReadonlyMap<number, PartyFacts> = new Map();
  let readable = true;
  if (needed.length > 0) {
    try {
      const directory = await loadPartyDirectory(client, { ...options, cacheOwner });
      const checked = await withCompleteAddresses(client, needed, directory, cacheOwner, options);
      known = checked.parties;
      // A list read in more than one page may miss a contact (D-146): it matters only when one of
      // the needed ones is missing.
      const missing = needed.some(
        ({ contact }) => contact?.id !== undefined && !known.has(contact.id),
      );
      readable =
        checked.complete &&
        !directory.countriesUnread &&
        !(directory.coverage.contactsTruncated && missing);
    } catch (error) {
      if (!(error instanceof SevdeskError) || !isRefusal(error)) throw error;
      readable = false;
    }
  }
  return {
    readable,
    of: (header) => {
      const facts = header.contact?.id === undefined ? undefined : known.get(header.contact.id);
      const vatId =
        header.contactVatId === undefined ? facts?.vatId : (header.contactVatId ?? undefined);
      return { vatId, countries: facts?.countries ?? [] };
    },
  };
}

/**
 * The directory's contacts with the addresses of the suppliers that have no UID complete: when the
 * address list came in more than one page or stopped at its cap, sevDesk may have skipped some
 * (D-146), so theirs are read again, one request each. `complete` is false when a supplier's
 * country stays open: too many to read again, or an address with a country that is not known.
 */
async function withCompleteAddresses(
  client: SevdeskClient,
  needed: readonly DocumentHeader[],
  directory: PartyDirectory,
  cacheOwner: object,
  options: ReportRunOptions,
): Promise<{ readonly parties: ReadonlyMap<number, PartyFacts>; readonly complete: boolean }> {
  const parties = new Map(directory.parties);
  const suppliers = new Map<number, PartyFacts>();
  for (const { direction, contact, contactVatId } of needed) {
    const facts = contact?.id === undefined ? undefined : parties.get(contact.id);
    if (direction !== "expense" || contact?.id === undefined || facts === undefined) continue;
    if (vatIdArea(contactVatId ?? facts.vatId) === undefined) suppliers.set(contact.id, facts);
  }
  let complete = true;
  if (directory.coverage.addressesPaged || directory.coverage.addressesTruncated) {
    const read = await rereadPartyAddresses(client, [...suppliers.keys()], directory, {
      cacheOwner,
      signal: options.signal,
    });
    for (const [id, facts] of suppliers) {
      const own = read.get(id);
      if (own?.complete !== true) complete = false;
      if (own !== undefined) suppliers.set(id, { ...facts, ...own });
    }
  }
  for (const [id, facts] of suppliers) {
    parties.set(id, facts);
    if (facts.countriesUnknown === true) complete = false;
  }
  return { parties, complete };
}

/** sevDesk refuses or breaks this one read; anything else would break the report as a whole. */
function isRefusal(error: SevdeskError): boolean {
  return (
    error.kind === "not_found" ||
    error.kind === "server" ||
    (error.kind === "auth" && error.status === 403)
  );
}

// ---------------------------------------------------------------------------------------------
// Payments before the supply
// ---------------------------------------------------------------------------------------------

type PaidBeforeSupply = NonNullable<U30Preview["coverage"]["paidBeforeSupply"]>;

/** Invoice type of a final invoice after advances (Schlussrechnung). */
const FINAL_INVOICE_TYPE = "ER";

/**
 * The documents whose VAT may belong to another period because money moved before the supply (see
 * `movesWithPayment`), or `undefined` when there are none. The preview does not compute them; it
 * counts such a document at its supply date.
 *
 * sevDesk keeps one payment date per document, and none for a part payment (D-041): without one
 * the document date is the earliest day money can have moved. An advance invoice (type AR) is
 * named in every period it counts or is paid in, because its delivery date is often just the
 * invoice date.
 */
function paidBeforeSupplyOf(
  headers: readonly DocumentHeader[],
  inPeriod: ReadonlySet<DocumentHeader>,
  period: ReportPeriod,
  smallBusiness: boolean,
): PaidBeforeSupply | undefined {
  let countedInPeriod = 0;
  let paidBeforeCounted = 0;
  let paidAfterCounted = 0;
  for (const header of headers) {
    if (!movesWithPayment(header, smallBusiness)) continue;
    const advance = header.invoiceType === ADVANCE_INVOICE_TYPE;
    const paid = INVOICE_STATUSES_WITH_PAYMENT.has(header.statusCode);
    const movedOn = paid ? paymentPoint(header) : undefined;
    const supplied = supplyDate(header);
    // Paid on or after the supply (and perhaps invoiced later): the supply date decides, as usual.
    if (!advance && (movedOn === undefined || supplied === undefined || movedOn >= supplied)) {
      continue;
    }
    if (inPeriod.has(header)) {
      if (advance || (movedOn !== undefined && movedOn < period.from)) countedInPeriod += 1;
      continue;
    }
    const point = u30TaxPoint(header);
    if (point === undefined || movedOn === undefined || movedOn > period.to) continue;
    if (point > period.to) {
      // A known date before the period belongs to an earlier preview; an unknown one may be here.
      if (header.payDate === undefined || movedOn >= period.from) paidBeforeCounted += 1;
    } else if (advance && movedOn >= period.from) {
      paidAfterCounted += 1;
    }
  }
  return countedInPeriod + paidBeforeCounted + paidAfterCounted === 0
    ? undefined
    : { countedInPeriod, paidBeforeCounted, paidAfterCounted };
}

/** The day the payment of `header` counts: for a purchase not before its invoice exists. */
function paymentPoint(header: DocumentHeader): string | undefined {
  const { payDate, date } = header;
  if (payDate === undefined) return date;
  return header.direction === "expense" && date !== undefined && date > payDate ? date : payDate;
}

function paidBeforeSupplyNote(prepaid: PaidBeforeSupply): string {
  const { countedInPeriod, paidBeforeCounted, paidAfterCounted } = prepaid;
  const parts = [
    countedInPeriod === 0
      ? undefined
      : `${String(countedInPeriod)} in this period's lines at the supply date (if paid in an ` +
        "earlier period, the VAT belonged there)",
    paidBeforeCounted === 0
      ? undefined
      : `${String(paidBeforeCounted)} paid by the end of this period but counted in a later one ` +
        "(their VAT is missing here)",
    paidAfterCounted === 0
      ? undefined
      : `${String(paidAfterCounted)} paid in this period but counted in an earlier one`,
  ].filter((part) => part !== undefined);
  return (
    `${plural(countedInPeriod + paidBeforeCounted + paidAfterCounted, "document")} with VAT paid ` +
    "before the supply, or of type AR (advance invoice): VAT on sales is due when the payment is " +
    "received (§ 19 Abs. 2 Z 1 lit. a UStG 1994), input VAT deductible once invoice and payment " +
    "exist (§ 12 Abs. 1 Z 1 lit. b), which this preview does not compute: " +
    `${parts.join("; ")}. Check them by hand (coverage.paidBeforeSupply).`
  );
}

/**
 * The invoices of the period that may settle earlier advances: type ER, and an ordinary invoice to
 * a customer who also has an advance invoice, since sevDesk may give the final one either type
 * (`derived-documents.ts`).
 */
function finalInvoicesOf(
  headers: readonly DocumentHeader[],
  inPeriod: readonly DocumentHeader[],
): DocumentHeader[] {
  const withAdvance = new Set(
    headers
      .filter((header) => header.invoiceType === ADVANCE_INVOICE_TYPE)
      .map((header) => header.contact?.id),
  );
  return inPeriod.filter(
    ({ invoiceType, contact }) =>
      invoiceType === FINAL_INVOICE_TYPE ||
      (invoiceType === "RE" && contact?.id !== undefined && withAdvance.has(contact.id)),
  );
}

function finalInvoiceNote(count: number): string {
  return (
    `${plural(count, "possible final invoice")} after advances (type ER, or to a customer with an ` +
    "advance invoice): whether sevDesk's sums still hold the advances is not known, so amounts " +
    "may be counted twice here and in the ZM. Check them by hand."
  );
}

// ---------------------------------------------------------------------------------------------
// Notes (trusted texts)
// ---------------------------------------------------------------------------------------------

const BASIS_NOTE =
  "Accrual (Sollbesteuerung) only. Freelancers (§ 22 Z 1 EStG) and businesses not required to " +
  "keep books with up to 110,000 EUR turnover are taxed on payment by default (Istbesteuerung, " +
  "§ 17 UStG 1994), usually with input VAT deductible only once paid; sevDesk's API does not tell " +
  "which applies. For them these figures belong to other periods.";

/** Which regulation the figures follow: sevDesk tells only today's, not when it changed. */
function regulationNote(smallBusiness: boolean): string {
  return (
    `The regulation set today (${smallBusiness ? "Kleinunternehmer" : "regular taxation"}) was ` +
    "applied to the whole period. If it was another one then, these figures are wrong."
  );
}

const PAYMENT_DATES_NOTE =
  "Payments before the supply are found only as far as sevDesk's data goes: it keeps one payment " +
  "date per document, so an earlier instalment is not seen, nor is a payment on a document dated " +
  "outside the dates read.";

const CAP_NOTE =
  "Reading stopped at a cap: the figures are incomplete. Use a shorter period (month or quarter).";

const CONTACTS_NOTE =
  "The contacts could not be read completely, or a supplier's country is not known, so suppliers " +
  "abroad and buyers' UIDs may be missing. A shorter period, or UIDs on the suppliers' contacts, " +
  "helps.";

const NOT_COVERED_NOTE =
  "Not covered: Eigenverbrauch (Kz 001), intra-community acquisitions (Kz 070 ff.), tax owed as " +
  "recipient (Kz 057, 048, 044, 032), import VAT (Kz 061, 083), corrections (Kz 062, 063, " +
  "067, 090) and OSS. Input VAT (Kz 060) is the VAT on expense documents; its deductibility " +
  "is not checked.";

/** Notes when the period is no filing period or lies in another year than the form. */
function formNotes(period: ReportPeriod): string[] {
  const notes: string[] = [];
  const month = Number(period.from.slice(5, 7));
  const wholeMonths = period.from.endsWith("-01") && period.to === lastDayOfMonth(period.to);
  const sameYear = period.from.slice(0, 4) === period.to.slice(0, 4);
  const months = Number(period.to.slice(5, 7)) - month + 1;
  const filingPeriod =
    wholeMonths && sameYear && (months === 1 || (months === 3 && month % 3 === 1));
  if (!filingPeriod) {
    notes.push(
      "The U 30 is filed for a calendar month or quarter: use these figures for this range only as " +
        "a check (the annual return is the U 1).",
    );
  }
  if (!sameYear || Number(period.to.slice(0, 4)) !== U30_FORM.year) {
    notes.push(
      `The lines follow the form of ${String(U30_FORM.year)}; other years' forms can differ.`,
    );
  }
  return notes;
}

function smallBusinessNotes(notDeductible: Decimal): string[] {
  return [
    "Kleinunternehmer account (§ 6 Abs. 1 Z 27 UStG 1994): such a business usually files no " +
      "Umsatzsteuervoranmeldung unless it owes tax, for example as recipient of a foreign service.",
    ...(isZero(notDeductible)
      ? []
      : [
          `The VAT on expense documents (${format(notDeductible, 2)} EUR) is not deductible (§ 12 ` +
            "Abs. 3 UStG 1994) and is left out of Kz 060 and 095 (inputTaxNotDeductible).",
        ]),
  ];
}

/**
 * The note when documents contradict the account's setting of today: the period may lie before a
 * change between regular taxation and Kleinunternehmer.
 */
function regulationContradiction(sums: Sums, smallBusiness: boolean): string | undefined {
  const taxed = U30_RATE_LINE_KEYS.some((key) => sums.lines.has(key));
  const inputTax = sums.lines.get("060")?.tax ?? decimal(0);
  const contradicts = smallBusiness ? taxed : sums.lines.has("016") && !isZero(inputTax);
  if (!contradicts) return undefined;
  return (
    (smallBusiness
      ? "The account is set to Kleinunternehmer today, but this period has sales with VAT"
      : "The account charges VAT today, but this period has Kleinunternehmer sales (Kz 016)") +
    ": the regulation changed, and with it whether input VAT is deductible. Check which one " +
    "applied in this period."
  );
}

function documentNotes(sums: Sums, scan: PositionScan, unknownDirection: number): string[] {
  const zmKinds = new Set([...sums.zm.values()].map((entry) => entry.kind));
  return [
    ...(scan.unconvertible.length === 0
      ? []
      : [
          `${plural(scan.unconvertible.length, "foreign-currency document")} without EUR values ` +
            "left out.",
        ]),
    ...(unknownDirection === 0
      ? []
      : [
          `${plural(unknownDirection, "voucher")} around the period marked as neither income nor ` +
            "expense in sevDesk left out: correct them there.",
        ]),
    ...(sums.taxOnTaxFree === 0
      ? []
      : [
          `VAT on a tax-free line in ${plural(sums.taxOnTaxFree, "position group")}: check the ` +
            "documents.",
        ]),
    ...(sums.unidentified.size === 0
      ? []
      : [
          `The supplier of ${plural(sums.unidentified.size, "expense document")} has no UID in ` +
            "sevDesk and no address that says where it is, and was taken as Austrian. For a supplier abroad the VAT is not " +
            "deductible here, or you owe it as recipient.",
        ]),
    ...(zmKinds.has("S")
      ? [
          "Revenue with the 0 % custom tax set is taken as services to EU business customers with " +
            "the place of supply in another EU state (§ 3a Abs. 6 UStG): not in Kz 000 or 021, " +
            "only in the ZM (services). Check each one: other reverse-charge cases (for example " +
            "§ 19 Abs. 1a–1e, Kz 000 and 021) belong elsewhere.",
        ]
      : []),
    ...(zmKinds.has("L")
      ? [
          "Revenue with tax type eu is taken as goods (intra-community supplies, Kz 017); sevDesk " +
            "uses the same type for services, which belong only in the ZM.",
        ]
      : []),
    ...(sums.corrections.size === 0
      ? []
      : [
          `${plural(sums.corrections.size, "credit note or cancellation", "credit notes or cancellations")} ` +
            "counted in the period written. One for a sale of an earlier year belongs in Kz 090 " +
            "(the tax only), not in Kz 000.",
        ]),
  ];
}

/** Notes on what the document dates searched can miss. */
function windowNotes(
  headers: readonly DocumentHeader[],
  period: ReportPeriod,
  searched: { readonly from: string; readonly to: string },
): string[] {
  const earlier = headers.filter((header) => {
    const { date } = header;
    if (header.direction === "expense" || date === undefined) return false;
    const point = u30TaxPoint(header);
    return date >= period.from && date <= period.to && point !== undefined && point < period.from;
  }).length;
  return [
    ...(earlier === 0
      ? []
      : [
          `${plural(earlier, "invoice")} written in this period ` +
            `${earlier === 1 ? "belongs" : "belong"} to an earlier one (the month of supply, or ` +
            "one month later at most) and is not counted here: check that the earlier return has it.",
        ]),
    `Documents dated ${searched.from} to ${searched.to} were read (${String(ACCRUAL_MARGIN_DAYS)} ` +
      "days around the period); an invoice dated later or earlier whose supply falls into the " +
      "period is missed. Check for invoices written long after the supply.",
  ];
}

/** One sentence for the tool's summary. */
export function u30Sentence(report: U30Preview): string {
  const total = report.lines.find((line) => line.kz === "000")?.base?.amount;
  return (
    `U 30 preview ${report.period.label} (not a filing): ` +
    (total === undefined ? "no revenue placed" : `Kz 000 ${total} EUR`) +
    (report.estimate === undefined
      ? ", Kz 095 not estimated"
      : `, Kz 095 ${report.estimate.amount.amount} EUR`) +
    (report.apart.length === 0
      ? "."
      : `, ${plural(report.apart.length, "group")} to place by hand.`) +
    incompleteSuffix(report.coverage)
  );
}
