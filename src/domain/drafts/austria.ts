/**
 * Sales drafts (orders, invoices, credit notes) on Austrian sevDesk accounts (chart of accounts
 * skrAt, issue #10) on bookkeeping system 1.0.
 *
 * The draft tools speak tax rules; on an Austrian 1.0 account a rule stands for the `taxType` its
 * documents carry, with Austrian rates and texts instead of German ones. The mapping follows what
 * a live Austrian 1.0 account stores (its orders and invoices, recorded read only on 2026-12-01 and
 * 2026-12-11, spec/deviations.md D-148):
 *
 * - domestic sales: `taxType` `default`, positions at 20 or 0 % (10 and 13 % are the reduced
 *   Austrian rates, § 10 UStG 1994);
 * - EU business customers (reverse charge): `taxType` `custom` with the account's own 0 % tax set
 *   (`taxSet`, "Steuerschuldnerschaft des Leistungsempfängers mit Sitz in der EU");
 * - customers outside the EU: `taxType` `noteu`, 0 %.
 *
 * Intra-community supplies of goods (`eu`) and the Kleinunternehmer exemption (`ss`, § 6 Abs. 1
 * Z 27 UStG) map the same way; no such document was recorded. Nothing here checks Austrian law
 * beyond the rates (for example the customer's UID for reverse charge), and no Austrian document
 * was saved through this server yet: the preview says both. Austrian accounts on Update 2.0 were
 * not seen and stay refused, before anything else is said about the call.
 *
 * `shared.ts` calls {@link resolveAustrianCreate} and {@link resolveAustrianUpdate} instead of the
 * German rule, regime and rate checks (`tax.ts`), so no German advice reaches an Austrian account.
 */
import { z } from "zod";

import { SevdeskError } from "../../sevdesk/errors.js";
import { parseUpstream, zBool01, zId, zText } from "../../sevdesk/schema.js";
import type { SystemVersion } from "../../sevdesk/system-version.js";
import type { SevdeskClient } from "../../sevdesk/types.js";
import { austrianAccountMessage, type TaxRegime } from "../account-settings.js";
import { cleanText } from "../common.js";
import { compare, isDecimal, isZero } from "../money.js";
import { type Phrase, phrase } from "../preview-text.js";
import { type TaxRule, taxRuleById } from "../reference-data.js";
import {
  checkTaxRuleRegime,
  DEFAULT_TAX_RULE_ID,
  type RateHint,
  type RateLimit,
  regimeDefaultRuleId,
  resolveTaxRates,
  type RuleScope,
  SMALL_BUSINESS_RULE_ID,
} from "./tax.js";

/**
 * Austrian VAT rates a domestic sale may carry: 0, 4.9, 10, 13 and 20 % (§ 10 UStG 1994; 4.9 %
 * for certain basic foods since 1 July 2026). sevDesk 1.0 takes the position rate as a free
 * value (the web app has a text field, not a list), so 4.9 % is written like the others.
 */
const AUSTRIAN_TAX_RATES: readonly number[] = [0, 4.9, 10, 13, 20];

/** Rule id → Austrian name, rates and 1.0 tax type. */
interface AustrianRuleSpec {
  readonly nameDe: string;
  readonly nameEn: string;
  readonly rates: readonly number[];
  readonly taxType: AustrianTaxType;
  /** The regulations it fits in Austria (not the German rule's, D-148). */
  readonly regimes: readonly TaxRegime[];
}

/** Regular taxation and Kleinunternehmer (§ 6 Abs. 1 Z 27 UStG 1994). */
const BOTH: readonly TaxRegime[] = ["regular", "small_business"];

/** The 1.0 tax types written on Austrian accounts; `custom` carries the reverse-charge tax set. */
type AustrianTaxType = "default" | "eu" | "noteu" | "ss" | "custom";

/** The rule to name for each tax type (`noteu` is also rule 2, export). */
const RULE_BY_TAX_TYPE: Readonly<Record<AustrianTaxType, string>> = {
  default: "1",
  eu: "3",
  noteu: "2 or 17",
  ss: "11",
  custom: "21",
};

/** The rule written for reverse charge to EU business customers. */
const AUSTRIAN_REVERSE_CHARGE_RULE_ID = 21;

const AUSTRIAN_RULES: Readonly<Record<number, AustrianRuleSpec>> = {
  1: {
    nameDe: "Umsatzsteuerpflichtige Umsätze (Österreich)",
    nameEn: "Taxable domestic revenue (Austria)",
    rates: AUSTRIAN_TAX_RATES,
    taxType: "default",
    regimes: ["regular"],
  },
  2: {
    nameDe: "Steuerfreie Ausfuhrlieferung",
    nameEn: "Tax-free export delivery",
    rates: [0],
    taxType: "noteu",
    regimes: BOTH,
  },
  3: {
    nameDe: "Steuerfreie innergemeinschaftliche Lieferung",
    nameEn: "Tax-free intra-community supply",
    rates: [0],
    taxType: "eu",
    regimes: ["regular"],
  },
  11: {
    nameDe: "Umsatzsteuerbefreit, Kleinunternehmer (§ 6 Abs. 1 Z 27 UStG)",
    nameEn: "VAT exempt small business (§ 6 (1) 27 UStG, Austria)",
    rates: [0],
    taxType: "ss",
    regimes: ["small_business"],
  },
  17: {
    nameDe: "Nicht im Inland steuerbare Leistung",
    nameEn: "Service not taxable in Austria",
    rates: [0],
    taxType: "noteu",
    regimes: BOTH,
  },
  [AUSTRIAN_REVERSE_CHARGE_RULE_ID]: {
    nameDe: "Übergang der Steuerschuld auf den Leistungsempfänger (Reverse Charge)",
    nameEn: "Reverse charge: the EU business customer owes the VAT",
    rates: [0],
    taxType: "custom",
    regimes: BOTH,
  },
};

/** Rule ids a sales draft takes on an Austrian account, ascending. */
const AUSTRIAN_SALES_RULE_IDS: readonly number[] = Object.keys(AUSTRIAN_RULES)
  .map(Number)
  .sort((a, b) => a - b);

/**
 * The Austrian variant of tax rule `id`: the rule with Austrian rates, names and 1.0 tax type.
 * Throws a `validation` error for a rule without an Austrian meaning here.
 */
function austrianRule(id: number, documents: string): TaxRule {
  const spec = Object.hasOwn(AUSTRIAN_RULES, id) ? AUSTRIAN_RULES[id] : undefined;
  const base = taxRuleById(id);
  if (spec === undefined || base === undefined) {
    throw new SevdeskError({
      kind: "validation",
      message:
        `On this Austrian sevDesk account ${documents} take tax rule ` +
        `${AUSTRIAN_SALES_RULE_IDS.join(", ")}: 1 domestic (0, 4.9, 10, 13 or 20 %), 21 reverse ` +
        "charge to EU business customers, 3 intra-community supply of goods, 2 export and 17 " +
        "services to customers outside the EU (0 %), 11 Kleinunternehmer. Tax rule " +
        `${id} has no Austrian tax type in this server; for another case (such as One-Stop-Shop, ` +
        "domestic reverse charge or another exemption) create the document in the sevDesk web app.",
    });
  }
  return {
    ...base,
    nameDe: spec.nameDe,
    nameEn: spec.nameEn,
    allowedTaxRates: spec.rates,
    legacyTaxType: spec.taxType,
    regimes: spec.regimes,
  };
}

/**
 * Refusal for an Austrian rule that does not fit the account's regulation (trusted text, in
 * Austrian terms: the German §19 UStG and its rule 11 advice do not apply here).
 */
function austrianRegimeMessage(rule: TaxRule, regime: TaxRegime): string {
  return regime === "small_business"
    ? "This Austrian sevDesk account uses the Kleinunternehmer exemption (§ 6 Abs. 1 Z 27 UStG " +
        `1994), so its documents charge no Austrian VAT and tax rule ${rule.id} does not fit. ` +
        "Use 11 (Kleinunternehmer) for supplies in Austria, 21 (reverse charge) for services to " +
        "EU business customers, 2 or 17 for customers outside the EU, all at 0 %."
    : "This Austrian sevDesk account charges VAT (regular taxation), and tax rule " +
        `${rule.id} is for Kleinunternehmer only. Use 1 (domestic), 21, 3, 2 or 17.`;
}

/** Why a credit note cannot follow an invoice issued before the account changed its regulation. */
function otherRegulationText(label: string): string {
  return (
    `${label} was issued under the other regulation (regular taxation or Kleinunternehmer) than ` +
    "the account uses now, and a credit note must keep the invoice's tax. Correct it in the " +
    "sevDesk web app or with your tax adviser."
  );
}

/** The hint for the one Austrian rate that is not written, "" for any other. */
const enclaveRateHint: RateHint = (rule, rate) =>
  rule.id === DEFAULT_TAX_RULE_ID && compare(rate, 19) === 0
    ? " 19 % applies in Jungholz and Mittelberg only and is not written by this server: create " +
      "such a document in the sevDesk web app."
    : "";

/** What to add to a rate refusal on an Austrian account (see `RateHint`). */
const austrianRateHint: RateHint = (rule, rate, regime) => {
  const enclave = enclaveRateHint(rule, rate, regime);
  if (enclave !== "") return enclave;
  if (rule.id === DEFAULT_TAX_RULE_ID || compare(rate, 0) <= 0) return "";
  return regime === "small_business"
    ? " This Austrian sevDesk account uses the Kleinunternehmer exemption (§ 6 Abs. 1 Z 27 UStG " +
        "1994): its documents charge no VAT, so every position takes 0 %."
    : " To charge Austrian VAT on a domestic sale use tax rule 1.";
};

/**
 * The Austrian rule for a stored 1.0 `taxType`, or `undefined` for an unknown one and for
 * `custom`, whose tax set decides ({@link storedTax}).
 */
function austrianRuleForTaxType(taxType: string | undefined): TaxRule | undefined {
  const byType: Readonly<Record<string, number>> = { default: 1, eu: 3, noteu: 17, ss: 11 };
  const key = taxType?.trim().toLowerCase();
  const id = key !== undefined && Object.hasOwn(byType, key) ? byType[key] : undefined;
  return id === undefined ? undefined : austrianRule(id, "documents");
}

/** Refuses an Austrian account that is not on bookkeeping system 1.0 (not seen yet). */
function checkAustrianVersion(version: SystemVersion, feature: string): void {
  if (version === "1.0") return;
  throw new SevdeskError({
    kind: "blocked",
    message: austrianAccountMessage(`${feature} on sevDesk Update 2.0`),
  });
}

/** Document-level tax fields of an Austrian 1.0 draft. */
export type AustrianTaxFields =
  | {
      readonly taxType: Exclude<AustrianTaxType, "custom">;
      readonly taxRate: 0;
      readonly taxText: string;
      readonly smallSettlement: boolean;
    }
  | {
      readonly taxType: "custom";
      readonly taxSet: { readonly id: number; readonly objectName: "TaxSet" };
      readonly taxRate: 0;
      readonly taxText: string;
      readonly smallSettlement: boolean;
    };

/**
 * The tax fields for Austrian `rule`; `taxSetId` is needed for the reverse-charge rule only.
 * `smallSettlement` is set for every document of a Kleinunternehmer account, as in
 * `documentTaxFields` (reverse charge and sales abroad included).
 */
export function austrianTaxFields(
  rule: TaxRule,
  taxText: string | undefined,
  taxSetId: number | undefined,
  regime: TaxRegime | undefined,
): AustrianTaxFields {
  const text = taxText ?? rule.nameDe;
  const taxType = rule.legacyTaxType as AustrianTaxType;
  const smallSettlement = rule.id === SMALL_BUSINESS_RULE_ID || regime === "small_business";
  if (taxType !== "custom") return { taxType, taxRate: 0, taxText: text, smallSettlement };
  if (taxSetId === undefined) {
    // Unreachable: callers resolve the tax set first for the reverse-charge rule.
    throw new SevdeskError({
      kind: "validation",
      message: "The reverse-charge tax set of this account is missing.",
    });
  }
  return {
    taxType,
    taxSet: { id: taxSetId, objectName: "TaxSet" },
    taxRate: 0,
    taxText: text,
    smallSettlement,
  };
}

// ---------------------------------------------------------------------------------------------
// Tax sets
// ---------------------------------------------------------------------------------------------

/** A 0 % tax set of the account; `text` is sevDesk's own name for it, cleaned. */
export interface AustrianTaxSet {
  readonly id: number;
  readonly text?: string | undefined;
}

/** One read of `GET /TaxSet` (sevDesk's maximum `limit`). */
const TAX_SET_LIMIT = 1000;

const TAX_SET_TEXT_MAX = 120;

const taxSetSchema = z.object({
  id: zId,
  text: zText,
  taxRate: z.union([z.string(), z.number()]).nullish(),
  active: zBool01.nullish(),
  hidden: zBool01.nullish(),
});

type TaxSetRow = z.output<typeof taxSetSchema>;

/** Whether the set is at 0 %; one without a rate (null or empty) is not. */
function atZero(set: TaxSetRow): boolean {
  const rate = String(set.taxRate ?? "").trim();
  return isDecimal(rate) && isZero(rate);
}

function taxSetOf(set: TaxSetRow): AustrianTaxSet {
  return { id: set.id, text: cleanText(set.text, TAX_SET_TEXT_MAX)?.replace(/\s+/g, " ") };
}

interface TaxSetList {
  readonly sets: readonly TaxSetRow[];
  /** False when the account may have more sets than were read. */
  readonly complete: boolean;
}

async function listTaxSets(
  client: SevdeskClient,
  signal: AbortSignal | undefined,
): Promise<TaxSetList> {
  const page = await client.list("/TaxSet", undefined, {
    limit: TAX_SET_LIMIT,
    ...(signal === undefined ? {} : { signal }),
  });
  return {
    sets: page.items.map((row) => parseUpstream(taxSetSchema, row, "a tax set")),
    // One page only (D-146: pages of a list are not stable either).
    complete:
      page.items.length < TAX_SET_LIMIT &&
      (page.total === undefined || page.total <= page.items.length),
  };
}

/**
 * The tax set rule 21 is written with: `keepId` (the set the stored draft or the source invoice
 * has) when it is at 0 %, else the account's only active, visible set at 0 %. sevDesk keeps tax
 * sets per account and the API gives them no code (`code` and `taxSetCode` were null on the
 * recorded account), so the server does not pick by name: the preview shows the set, and with
 * none or several it refuses and the user picks in the sevDesk web app.
 */
async function reverseChargeTaxSet(
  client: SevdeskClient,
  keepId: number | undefined,
  signal: AbortSignal | undefined,
): Promise<AustrianTaxSet> {
  const { sets, complete } = await listTaxSets(client, signal);
  const kept = keepId === undefined ? undefined : sets.find((set) => set.id === keepId);
  if (kept !== undefined && atZero(kept)) return taxSetOf(kept);
  if (!complete) {
    throw new SevdeskError({
      kind: "validation",
      message:
        "This Austrian sevDesk account has more tax sets than one read returns, so the server " +
        "cannot tell that only one is for reverse charge, and tax rule 21 is not written. " +
        "Create the document in the sevDesk web app.",
    });
  }
  const candidates = sets.filter(
    (set) => set.active !== false && set.hidden !== true && atZero(set),
  );
  const only = candidates.length === 1 ? candidates[0] : undefined;
  if (only === undefined) {
    throw new SevdeskError({
      kind: "validation",
      message:
        candidates.length === 0
          ? "This Austrian sevDesk account has no active 0 % tax set (Steuersatz) for reverse " +
            "charge, so tax rule 21 cannot be written. Create the tax set in sevDesk (Settings, " +
            "tax sets) or the document in the sevDesk web app."
          : `This Austrian sevDesk account has ${candidates.length} active 0 % tax sets ` +
            `(ids ${candidates.map((set) => set.id).join(", ")}), so the server cannot tell ` +
            "which one is for reverse charge. Create the document in the sevDesk web app.",
    });
  }
  return taxSetOf(only);
}

// ---------------------------------------------------------------------------------------------
// The tax setting of a call
// ---------------------------------------------------------------------------------------------

/** The 1.0 tax fields of a stored draft or of the invoice a credit note reduces. */
export interface StoredTax {
  readonly taxType?: string | undefined;
  readonly taxSetId?: number | undefined;
}

/** The invoice an underachievement credit note reduces. */
export interface SourceTax extends StoredTax {
  /** Trusted, capitalized: "The source invoice 1001". */
  readonly label: string;
  /** Reads the invoice's tax text as stored (uncut), for a credit note that takes it over. */
  readonly readTaxText: (
    client: SevdeskClient,
    signal: AbortSignal | undefined,
  ) => Promise<string | undefined>;
}

/** What a draft call says about tax, for the Austrian resolvers. */
export interface AustrianCall {
  readonly version: SystemVersion;
  readonly regime: TaxRegime | undefined;
  readonly scope: RuleScope;
  /** Set for a document type not written on an Austrian account (its plural name). */
  readonly blocked?: string | undefined;
  readonly taxRuleId?: number | undefined;
  readonly rateLimit?: RateLimit | undefined;
  readonly signal?: AbortSignal | undefined;
}

type RateInputs = readonly { readonly taxRate?: string | undefined }[];

interface RuleAndSet {
  readonly rule: TaxRule;
  readonly taxSet?: AustrianTaxSet | undefined;
}

/** The tax setting an Austrian create call resolves to. */
export interface AustrianCreateTax extends RuleAndSet {
  /** The checked rate of every position. */
  readonly rates: readonly string[];
  /** The source invoice's own tax text, when the call takes its tax setting over. */
  readonly sourceText?: string | undefined;
}

/** The tax setting of an Austrian update call. */
export interface AustrianUpdateTax {
  /** The effective rule; `undefined` when the stored setting has none (or was not looked up). */
  readonly rule: TaxRule | undefined;
  readonly taxSet?: AustrianTaxSet | undefined;
}

/**
 * The rule (and tax set) of a stored 1.0 tax setting; `custom` counts only with a 0 % tax set, so
 * a document with, say, a 13 % set is not rewritten at 0 %. `undefined` for any other setting.
 */
async function storedTax(
  client: SevdeskClient,
  stored: StoredTax,
  signal: AbortSignal | undefined,
): Promise<RuleAndSet | undefined> {
  if (!isCustom(stored)) {
    const rule = austrianRuleForTaxType(stored.taxType);
    return rule === undefined ? undefined : { rule };
  }
  if (stored.taxSetId === undefined) return undefined;
  const { sets } = await listTaxSets(client, signal);
  const set = sets.find((candidate) => candidate.id === stored.taxSetId);
  if (set === undefined || !atZero(set)) return undefined;
  return {
    rule: austrianRule(AUSTRIAN_REVERSE_CHARGE_RULE_ID, "documents"),
    taxSet: taxSetOf(set),
  };
}

function isCustom(stored: StoredTax | undefined): boolean {
  return stored?.taxType?.trim().toLowerCase() === "custom";
}

/** The 0 % set a stored `custom` draft names, to be kept when rule 21 is written again. */
function setToKeep(stored: StoredTax | undefined): number | undefined {
  return isCustom(stored) ? stored?.taxSetId : undefined;
}

/** Refuses what is never written on an Austrian account, before the call itself is judged. */
function checkWritable(call: AustrianCall, verb: "Writing" | "Changing"): void {
  if (call.blocked !== undefined) {
    throw new SevdeskError({
      kind: "blocked",
      message:
        `On an Austrian sevDesk account this server does not write ${call.blocked}: their ` +
        "German tax rules have no Austrian 1.0 tax type here. " +
        `${verb === "Writing" ? "Create" : "Change"} them in the sevDesk web app.`,
    });
  }
  checkAustrianVersion(call.version, `${verb} ${call.scope.documents}`);
}

/**
 * The tax setting of a new document: the rule the call names, else the source invoice's own one,
 * else the default of the account's regulation. Throws `blocked` for documents and versions not
 * written on Austrian accounts and `validation` for a rule or rate that does not fit.
 */
export async function resolveAustrianCreate(
  client: SevdeskClient,
  call: AustrianCall,
  positions: RateInputs,
  source: SourceTax | undefined,
): Promise<AustrianCreateTax> {
  checkWritable(call, "Writing");
  const { regime, scope, signal } = call;
  const issued = source === undefined ? undefined : await checkedSource(client, call, source);
  if (source !== undefined && call.taxRuleId === undefined && issued === undefined) {
    throw noSourceTax(source, scope);
  }
  const rule =
    call.taxRuleId === undefined && issued !== undefined
      ? issued.rule
      : austrianRule(
          call.taxRuleId ?? regimeDefaultRuleId(DEFAULT_TAX_RULE_ID, regime),
          scope.documents,
        );
  checkTaxRuleRegime(rule, regime, scope, austrianRegimeMessage);
  const rates = austrianRates(rule, positions, call.rateLimit, regime);
  const takesOver = source !== undefined && call.taxRuleId === undefined;
  return {
    rule,
    rates,
    taxSet: needsTaxSet(rule)
      ? (issued?.taxSet ?? (await reverseChargeTaxSet(client, undefined, signal)))
      : undefined,
    sourceText: takesOver ? nonBlank(await source.readTaxText(client, signal)) : undefined,
  };
}

/**
 * The tax setting of the invoice a credit note reduces, checked against the call: refused when the
 * account changed its regulation since, or when the call names a rule of another tax type (a
 * credit note keeps the invoice's tax). `undefined` when the invoice has a setting this server
 * does not map; then the call has to name the rule.
 */
async function checkedSource(
  client: SevdeskClient,
  call: AustrianCall,
  source: SourceTax,
): Promise<RuleAndSet | undefined> {
  const issued = await storedTax(client, source, call.signal);
  if (issued === undefined) return undefined;
  if (call.regime !== undefined && !issued.rule.regimes.includes(call.regime)) {
    throw refusal(otherRegulationText(source.label));
  }
  const named =
    call.taxRuleId === undefined
      ? undefined
      : austrianRule(call.taxRuleId, call.scope.documents).legacyTaxType;
  if (named !== undefined && named !== issued.rule.legacyTaxType) {
    throw otherTaxType(
      source,
      issued.rule,
      `tax rule ${String(call.taxRuleId)} is written as ${named}`,
    );
  }
  return issued;
}

/** The refusal of a tax type the source invoice does not have; names the rule that matches. */
function otherTaxType(source: SourceTax, issued: TaxRule, problem: string): SevdeskError {
  const taxType = issued.legacyTaxType as AustrianTaxType;
  return refusal(
    `A credit note must keep the tax type of the invoice it reduces: ${source.label} has ` +
      `${taxType}, but ${problem}. Pass taxRuleId ${RULE_BY_TAX_TYPE[taxType]}.`,
  );
}

/** A stored text, or `undefined` when it is blank. */
function nonBlank(text: string | undefined): string | undefined {
  return text === undefined || text.trim() === "" ? undefined : text;
}

/** The refusal for a source invoice without a setting this server maps. */
function noSourceTax(source: SourceTax, scope: RuleScope): SevdeskError {
  return refusal(
    `${source.label} has no bookkeeping 1.0 tax type (or 0 % reverse-charge tax set) this ` +
      `server maps on an Austrian account, so the tax rule of these ${scope.documents} cannot be ` +
      "taken from it. Pass taxRuleId (1, 2, 3, 11, 17 or 21) to match the invoice.",
  );
}

/**
 * The tax setting of an update. A stored `custom` setting is looked up (`GET /TaxSet`) only when
 * the call depends on it (`needed`: new positions or a new tax text), so any other change of such
 * a draft works without the list. `source` is the invoice a credit note reduces, when the change
 * depends on it: a new rule must keep its tax type, as on create.
 */
export async function resolveAustrianUpdate(
  client: SevdeskClient,
  call: AustrianCall,
  stored: StoredTax | undefined,
  needed: boolean,
  source?: SourceTax,
): Promise<AustrianUpdateTax> {
  checkWritable(call, "Changing");
  const { regime, scope, signal } = call;
  if (call.taxRuleId === undefined) {
    if (stored === undefined || (isCustom(stored) && !needed)) return { rule: undefined };
    const kept = await storedTax(client, stored, signal);
    const issued =
      kept === undefined || source === undefined
        ? undefined
        : await storedTax(client, source, signal);
    if (
      source !== undefined &&
      issued !== undefined &&
      issued.rule.legacyTaxType !== kept?.rule.legacyTaxType
    ) {
      throw otherTaxType(source, issued.rule, "the draft has another one");
    }
    return kept ?? { rule: undefined };
  }
  const rule = austrianRule(call.taxRuleId, scope.documents);
  const issued = source === undefined ? undefined : await checkedSource(client, call, source);
  checkTaxRuleRegime(rule, regime, scope, austrianRegimeMessage);
  return {
    rule,
    taxSet: needsTaxSet(rule)
      ? (issued?.taxSet ?? (await reverseChargeTaxSet(client, setToKeep(stored), signal)))
      : undefined,
  };
}

/**
 * Checks the rates of positions in Austrian terms (see `resolveTaxRates`). With a source invoice
 * (`limit`) no other rule is suggested: only the invoice's rates work.
 */
export function austrianRates(
  rule: TaxRule,
  positions: RateInputs,
  limit: RateLimit | undefined,
  regime: TaxRegime | undefined,
): string[] {
  return resolveTaxRates(
    rule,
    positions,
    limit,
    regime,
    limit === undefined ? austrianRateHint : enclaveRateHint,
  );
}

/** Whether `rule` (an Austrian variant) needs the account's reverse-charge tax set. */
function needsTaxSet(rule: TaxRule): boolean {
  return rule.legacyTaxType === "custom";
}

function refusal(message: string): SevdeskError {
  return new SevdeskError({ kind: "validation", message });
}

// ---------------------------------------------------------------------------------------------
// Preview notes
// ---------------------------------------------------------------------------------------------

const DRAFT_NOTE = phrase(
  "Austrian account (chart of accounts skrAt, bookkeeping 1.0): the tax rule is written as the " +
    "matching 1.0 tax type with Austrian rates (0, 4.9, 10, 13 or 20 %). The server checks the " +
    "rates only, not other requirements of Austrian law (for example the customer's UID for " +
    "reverse charge). No Austrian document was saved through this server for testing yet: check " +
    "the result in sevDesk.",
  "Österreichisches Konto (Kontenrahmen skrAt, Buchhaltung 1.0): Die Steuerregel wird als " +
    "passende 1.0-Steuerart mit österreichischen Steuersätzen (0; 4,9; 10; 13 oder 20 %) " +
    "geschrieben. Der Server prüft nur die Steuersätze, keine weiteren Vorgaben des " +
    "österreichischen Rechts (zum Beispiel die UID des Kunden bei Reverse Charge). Über diesen " +
    "Server wurde noch kein österreichischer Beleg testweise gespeichert: Prüfe das Ergebnis in " +
    "sevDesk.",
);

/** Preview warning on every Austrian draft (trusted text). */
export const AUSTRIAN_DRAFT_WARNING = DRAFT_NOTE.en;

/** {@link AUSTRIAN_DRAFT_WARNING} in German, for the two-language previews. */
export const AUSTRIAN_DRAFT_WARNING_DE = DRAFT_NOTE.de;

const CUSTOMER_CHANGED_NOTE = phrase(
  "The customer or address changes and the tax setting stays: check that it still fits (for " +
    "example Austrian VAT, reverse charge or a customer outside the EU).",
  "Kunde oder Adresse ändern sich, die Steuereinstellung bleibt: Prüfe, ob sie weiterhin passt " +
    "(zum Beispiel österreichische Umsatzsteuer, Reverse Charge oder ein Kunde außerhalb der EU).",
);

/** The warnings of an Austrian create preview (trusted text). */
export const AUSTRIAN_CREATE_NOTES: readonly Phrase[] = [DRAFT_NOTE];

/** The warnings of an Austrian update preview (trusted text), in order. */
export function austrianUpdateNotes(update: {
  readonly rule: TaxRule | undefined;
  readonly regime: TaxRegime | undefined;
  /** The call names a tax rule, so nothing is kept. */
  readonly ruleGiven: boolean;
  readonly taxOrPositionsChanged: boolean;
  readonly customerChanged: boolean;
  /** The document is a credit note that reduces an invoice, whose tax it must keep. */
  readonly reducesInvoice: boolean;
}): Phrase[] {
  const { rule, regime } = update;
  const keepsRule =
    !update.ruleGiven &&
    rule !== undefined &&
    regime !== undefined &&
    !rule.regimes.includes(regime);
  return [
    ...(keepsRule ? [keptRuleNote(rule, regime, update.reducesInvoice)] : []),
    ...(update.taxOrPositionsChanged || update.customerChanged ? [DRAFT_NOTE] : []),
    ...(update.customerChanged && !update.ruleGiven ? [CUSTOMER_CHANGED_NOTE] : []),
  ];
}

/** Warning for a stored tax type the update keeps although the account changed its regulation. */
function keptRuleNote(rule: TaxRule, regime: TaxRegime, reducesInvoice: boolean): Phrase {
  const small = regime === "small_business";
  const fix = reducesInvoice
    ? phrase(
        "It must keep the tax of the invoice it reduces, so do not change the rule here: check it " +
          "in the sevDesk web app or with your tax adviser.",
        "Es muss die Steuer der Rechnung behalten, die es mindert. Ändere die Regel deshalb nicht " +
          "hier, sondern prüfe das in der sevDesk-Weboberfläche oder mit deiner Steuerberatung.",
      )
    : small
      ? phrase(
          "Pass taxRuleId 11 with 0 % rates, or 21, 2 or 17 for customers abroad, to fix it.",
          "Gib taxRuleId 11 mit 0 % an, oder 21, 2 oder 17 für Kunden im Ausland.",
        )
      : phrase(
          "Pass taxRuleId 1, 2, 3, 17 or 21 to fix it.",
          "Gib taxRuleId 1, 2, 3, 17 oder 21 an.",
        );
  return phrase(
    `The document keeps tax rule ${rule.id} (${rule.nameDe}), which does not fit this Austrian ` +
      `account's regulation (${small ? "Kleinunternehmer, § 6 Abs. 1 Z 27 UStG 1994" : "regular taxation"}). ` +
      fix.en,
    `Das Dokument behält Steuerregel ${rule.id} (${rule.nameDe}), die nicht zur Regelung dieses ` +
      `österreichischen Kontos passt (${small ? "Kleinunternehmer, § 6 Abs. 1 Z 27 UStG 1994" : "Regelbesteuerung"}). ` +
      fix.de,
  );
}
