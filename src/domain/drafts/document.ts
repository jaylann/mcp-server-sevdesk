/**
 * Helpers the three document modules (invoice, credit note, order) share for previews, payload
 * fragments and update bookkeeping. Kept apart from `shared.ts`, which resolves inputs.
 */
import { SevdeskError } from "../../sevdesk/errors.js";
import { cleanText, currencyCode, splitTotals, type SumFields } from "../common.js";
import type { DiscountRow } from "../document-discounts.js";
import type { PreviewLanguage } from "../preview-text.js";
import type { TaxRule } from "../reference-data.js";
import type { AustrianTaxSet } from "./austria.js";
import {
  type CreateTotals,
  type DiscountChange,
  discountText,
  storedDiscountText,
  type UpdateTotals,
} from "./discount.js";
import type { PriceMode } from "./positions.js";
import { addressText, type DraftPreview, fact, type PreviewFact, totalsText } from "./preview.js";
import type { DocumentAddress } from "./recipient.js";
import {
  addressBlock,
  type StoredAddressFields,
  type StoredDocument,
  type UpdateBasics,
} from "./shared.js";
import { taxRuleLabel } from "./tax.js";

/** `{id, objectName}` for a payload. */
export function ref<N extends string>(id: number, objectName: N): { id: number; objectName: N } {
  return { id, objectName };
}

/** The optional stored reference as a payload reference with its stored `objectName`. */
export function storedRef<N extends string>(
  value: { readonly id: number } | undefined,
  objectName: N,
): { id: number; objectName: N } | undefined {
  return value === undefined ? undefined : { id: value.id, objectName };
}

/**
 * The structured address fields of invoices and credit notes (sent by sevdesk-rs, echoed in its
 * recorded responses). Every
 * part is sent, `null` when empty, so a changed address never keeps a stale part.
 */
export function structuredAddress(address: DocumentAddress): {
  addressName: string;
  addressStreet: string | null;
  addressZip: string | null;
  addressCity: string | null;
  addressCountry: { id: number; objectName: "StaticCountry" };
} {
  return {
    addressName: address.name,
    addressStreet: address.street ?? null,
    addressZip: address.zip ?? null,
    addressCity: address.city ?? null,
    addressCountry: ref(address.countryId, "StaticCountry"),
  };
}

/**
 * The address fields of an invoice or credit note update: the stored text and parts carried over
 * unchanged, or a new address written both ways (printed text and every structured part).
 */
export function updatedAddressFields(
  stored: StoredAddressFields,
  address: DocumentAddress | undefined,
): {
  address?: string | undefined;
  addressName?: string | undefined;
  addressStreet?: string | null | undefined;
  addressZip?: string | null | undefined;
  addressCity?: string | null | undefined;
  addressCountry?: { id: number; objectName: "StaticCountry" } | undefined;
} {
  if (address === undefined) {
    return {
      address: stored.address,
      addressName: stored.addressName,
      addressStreet: stored.addressStreet,
      addressZip: stored.addressZip,
      addressCity: stored.addressCity,
      addressCountry: storedRef(stored.addressCountry, "StaticCountry"),
    };
  }
  return { address: addressBlock(address), ...structuredAddress(address) };
}

/**
 * The stored gross total for a preview, in the document's own currency (foreign-currency
 * documents keep it in `sum…ForeignCurrency`, spec/deviations.md D-043), plus the EUR amount
 * sevDesk books when the two differ.
 */
function storedTotalText(doc: SumFields & { readonly currency?: string | undefined }): string {
  const { totals, eur } = splitTotals(doc, currencyCode(doc.currency));
  if (totals.gross === undefined) return "as stored";
  const booked = eur?.gross === undefined ? "" : ` (${eur.gross.amount} EUR booked)`;
  return `gross ${totals.gross.amount} ${totals.gross.currency}${booked}`;
}

/** `, tax set 7001 "Reverse Charge"` for a document with a tax set (its text cleaned), else "". */
export function taxSetText(taxSet: AustrianTaxSet | undefined, lang: PreviewLanguage): string {
  if (taxSet === undefined) return "";
  const de = lang === "de";
  const name = taxSet.text === undefined ? "" : de ? ` „${taxSet.text}“` : ` "${taxSet.text}"`;
  return `, ${de ? "Steuersatz-Eintrag" : "tax set"} ${String(taxSet.id)}${name}`;
}

/** The preview text of the tax setting, e.g. "tax rule 1 Umsatzsteuerpflichtige Umsätze". */
export function taxText(
  rule: TaxRule | undefined,
  fields: { readonly taxRule?: unknown; readonly taxType?: string | undefined },
  taxSet?: AustrianTaxSet,
): string {
  if (fields.taxType !== undefined) {
    const from = rule === undefined ? "" : ` (from tax rule ${taxRuleLabel(rule)})`;
    return `tax type ${fields.taxType}${from}, bookkeeping 1.0${taxSetText(taxSet, "en")}`;
  }
  return rule === undefined ? "stored tax rule" : `tax rule ${taxRuleLabel(rule)}`;
}

/**
 * Throws a `validation` error when an update call changes nothing; returns the names of the
 * fields it gives (besides `id` and `dryRun`). `flags` names boolean arguments that ask for
 * something only when true, such as `removeCostCentre`: `false` counts as left out, so a call with
 * nothing but `false` is refused instead of saving the draft unchanged.
 */
export function assertChanges(
  args: object,
  noun: string,
  flags: readonly string[] = [],
): readonly string[] {
  const given = Object.entries(args)
    .filter(
      ([key, value]) =>
        key !== "id" &&
        key !== "dryRun" &&
        value !== undefined &&
        !(value === false && flags.includes(key)),
    )
    .map(([key]) => key);
  if (given.length === 0) {
    throw new SevdeskError({
      kind: "validation",
      message: `Nothing to change: give at least one field of the ${noun} besides id.`,
    });
  }
  return given;
}

/** Records what an update changes, for the preview's action and facts. */
export class ChangeLog {
  private readonly names: string[] = [];
  readonly facts: PreviewFact[] = [];

  constructor(private readonly missing = "(none)") {}

  /** Adds a change when `before` and `after` differ (both compared as given). */
  value(name: string, label: string, before: string | undefined, after: string | undefined): void {
    if (before === after) return;
    this.names.push(name);
    this.facts.push(fact(label, `${before ?? this.missing} → ${after ?? this.missing}`));
  }

  /** Adds a change whose details are given as one text (e.g. "changed"). */
  note(name: string, label: string, value: string): void {
    this.names.push(name);
    this.facts.push(fact(label, value));
  }

  /** Adds a change shown as several facts (each built with {@link fact}), in their order. */
  noteFacts(name: string, facts: readonly PreviewFact[]): void {
    this.names.push(name);
    this.facts.push(...facts);
  }

  get changed(): readonly string[] {
    return this.names;
  }
}

/** Logs a new contact and a new address: the first changes of every draft update preview. */
export function logRecipientChanges(
  log: ChangeLog,
  stored: StoredDocument,
  basics: UpdateBasics,
): void {
  if (basics.contactChanged) {
    log.value(
      "contact",
      "Customer",
      `contact ${stored.contact?.id ?? "none"}`,
      `contact ${basics.contact.contact.id}`,
    );
  }
  if (basics.address !== undefined) {
    log.value("address", "Address", basics.addressBefore, addressText(basics.address));
  }
}

/** Logs a new contact person (after the dates and terms of each document type). */
export function logContactPersonChange(
  log: ChangeLog,
  stored: StoredDocument,
  basics: UpdateBasics,
): void {
  if (!basics.contactPersonChanged) return;
  log.value(
    "contact person",
    "Contact person",
    stored.contactPerson === undefined ? undefined : `user ${stored.contactPerson.id}`,
    `${basics.contactPerson.name ?? "user"} (user ${basics.contactPerson.id})`,
  );
}

/** Logs a new title, intro text (Kopftext) and closing text (Fußtext). */
export function logTextChanges(
  log: ChangeLog,
  storedHeader: string | undefined,
  args: {
    readonly header?: string | undefined;
    readonly headText?: string | undefined;
    readonly footText?: string | undefined;
  },
): void {
  if (args.header !== undefined) log.value("title", "Title", storedHeader, args.header);
  if (args.headText !== undefined) log.note("intro text", "Intro text", "replaced");
  if (args.footText !== undefined) log.note("closing text", "Closing text", "replaced");
}

/**
 * Logs price mode, tax, currency and replaced positions: the last changes of every draft update
 * preview. `storedPositions` is the number of stored rows a new list replaces.
 */
export function logPricingChanges(
  log: ChangeLog,
  stored: StoredDocument,
  basics: UpdateBasics,
  storedPositions: number,
): void {
  if (basics.modeChanged) {
    log.value(
      "price mode",
      "Prices entered as",
      basics.mode === "net" ? "gross" : "net",
      basics.mode,
    );
  }
  if (basics.taxChanged) {
    log.note(
      "tax",
      "Tax",
      `${taxText(basics.rule, basics.tax, basics.taxSet)}; text: ${basics.tax.taxText ?? "(none)"}`,
    );
  }
  if (basics.currencyChanged) log.value("currency", "Currency", stored.currency, basics.currency);
  if (basics.positions !== undefined) {
    log.note(
      "positions",
      "Positions",
      `replace ${positionCount(storedPositions)} with ${positionCount(basics.positions.length)}`,
    );
  }
}

/**
 * Logs a replaced or removed document discount (D-116); a kept one comes back as a fact, so the
 * preview of every update says which discount the draft carries. `mode` is the draft's price mode
 * after the call, on which sevDesk applies a stored fixed amount (`appliedDiscount`).
 */
export function logDiscountChange(
  log: ChangeLog,
  change: DiscountChange,
  stored: readonly DiscountRow[],
  currency: string,
  mode: PriceMode,
): PreviewFact[] {
  const before = storedDiscountText(stored, currency, mode);
  if (change.changed) {
    const planned = change.planned;
    log.value(
      "discount",
      "Discount",
      before,
      planned === null || planned === undefined ? undefined : discountText(planned, currency, mode),
    );
    return [];
  }
  return before === undefined ? [] : [fact("Discount (unchanged)", before)];
}

/** The total of a create preview: net, tax and gross (see `createTotals`). */
export function createTotalFact(totals: CreateTotals, currency: string): PreviewFact {
  return fact("Total (expected)", totalsText(totals.expected, currency));
}

/**
 * The total of an update preview: the expected one, or the stored one, called unchanged only when
 * the call does not change it (see `updateTotals`).
 */
export function updateTotalFact(
  totals: UpdateTotals,
  stored: SumFields & { readonly currency?: string | undefined },
  currency: string,
): PreviewFact {
  if (totals.expected !== undefined) {
    return fact("Total (expected)", totalsText(totals.expected, currency));
  }
  return fact(
    totals.changes ? "Total (before this change)" : "Total (unchanged)",
    storedTotalText(stored),
  );
}

/** A preview with trusted `action`, ordered facts and warnings; drafts are never irreversible. */
export function draftPreview(
  action: string,
  facts: readonly PreviewFact[],
  warnings: readonly (string | undefined)[],
): DraftPreview {
  return {
    action,
    facts,
    warnings: warnings.filter((warning): warning is string => warning !== undefined),
    irreversible: false,
  };
}

/** "1 position" / "3 positions". */
export function positionCount(count: number, lang: PreviewLanguage = "en"): string {
  if (lang === "de") return `${count} Position${count === 1 ? "" : "en"}`;
  return `${count} position${count === 1 ? "" : "s"}`;
}

/** A stored document number for an update body: kept exactly as stored, never invented (B4). */
export function storedNumber(value: string | undefined): string | undefined {
  return value === undefined || value.trim() === "" ? undefined : value;
}

/** A stored number for a preview (cleaned upstream text). */
export function numberLabel(value: string | undefined): string {
  const cleaned = cleanText(value, 100);
  return cleaned === undefined ? "no number yet" : `number ${cleaned}`;
}
