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
 * Z 27 UStG) map the same way. Nothing here checks Austrian law beyond the rates (for example the
 * customer's UID for reverse charge): the preview says so. Austrian accounts on Update 2.0 were
 * not seen and stay refused.
 */
import { z } from "zod";

import { SevdeskError } from "../../sevdesk/errors.js";
import { parseUpstream, zBool01, zId } from "../../sevdesk/schema.js";
import type { SystemVersion } from "../../sevdesk/system-version.js";
import type { SevdeskClient } from "../../sevdesk/types.js";
import { austrianAccountMessage, type TaxRegime } from "../account-settings.js";
import { type TaxRule, taxRuleById } from "../reference-data.js";

/** Austrian VAT rates a domestic sale may carry: 0, 10, 13 and 20 % (§ 10 UStG 1994). */
const AUSTRIAN_TAX_RATES: readonly number[] = [0, 10, 13, 20];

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
export function austrianRule(id: number, documents: string): TaxRule {
  const spec = Object.hasOwn(AUSTRIAN_RULES, id) ? AUSTRIAN_RULES[id] : undefined;
  const base = taxRuleById(id);
  if (spec === undefined || base === undefined) {
    throw new SevdeskError({
      kind: "validation",
      message:
        `On this Austrian sevDesk account ${documents} take tax rule ` +
        `${AUSTRIAN_SALES_RULE_IDS.join(", ")}: 1 domestic (0, 10, 13 or 20 %), 21 reverse ` +
        "charge to EU business customers, 3 intra-community supply of goods, 2 export and 17 " +
        "services to customers outside the EU (0 %), 11 Kleinunternehmer. Tax rule " +
        `${id} is German law only.`,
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
export function austrianRegimeMessage(rule: TaxRule, regime: TaxRegime): string {
  return regime === "small_business"
    ? "This Austrian sevDesk account uses the Kleinunternehmer exemption (§ 6 Abs. 1 Z 27 UStG " +
        `1994), so its documents charge no Austrian VAT and tax rule ${rule.id} does not fit. ` +
        "Use 11 (Kleinunternehmer) for supplies in Austria, 21 (reverse charge) for services to " +
        "EU business customers, 2 or 17 for customers outside the EU."
    : "This Austrian sevDesk account charges VAT (regular taxation), and tax rule " +
        `${rule.id} is for Kleinunternehmer only. Use 1 (domestic), 21, 3, 2 or 17.`;
}

/**
 * Refuses rates the drafts do not write on an Austrian account although Austrian law has them:
 * 4.9 % (certain basic foods since 1 July 2026) is not verified with sevDesk on bookkeeping 1.0,
 * and 19 % applies only in Jungholz and Mittelberg. Throws `validation` (trusted text).
 */
export function checkAustrianRates(rates: readonly (string | number | undefined)[]): void {
  const numbers = rates.filter((rate) => rate !== undefined).map(Number);
  if (numbers.includes(4.9)) {
    throw new SevdeskError({
      kind: "validation",
      message:
        "The 4.9 % rate (certain basic foods since 1 July 2026) is not written by this server: " +
        "whether sevDesk accepts it on a bookkeeping 1.0 account is not verified yet. Create " +
        "the document in the sevDesk web app.",
    });
  }
  if (numbers.includes(19)) {
    throw new SevdeskError({
      kind: "validation",
      message:
        "The 19 % rate applies in Jungholz and Mittelberg only and is not written by this " +
        "server. Create the document in the sevDesk web app.",
    });
  }
}

/**
 * The Austrian rule for a stored 1.0 `taxType`, or `undefined` for an unknown one and for
 * `custom`, whose tax set decides ({@link austrianCustomRule}).
 */
export function austrianRuleForTaxType(taxType: string | undefined): TaxRule | undefined {
  const byType: Readonly<Record<string, number>> = { default: 1, eu: 3, noteu: 17, ss: 11 };
  const key = taxType?.trim().toLowerCase();
  const id = key !== undefined && Object.hasOwn(byType, key) ? byType[key] : undefined;
  return id === undefined ? undefined : austrianRule(id, "documents");
}

/** Refuses an Austrian account that is not on bookkeeping system 1.0 (not seen yet). */
export function checkAustrianVersion(version: SystemVersion, feature: string): void {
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

/** The tax fields for Austrian `rule`; `taxSetId` is needed for the reverse-charge rule only. */
export function austrianTaxFields(
  rule: TaxRule,
  taxText: string | undefined,
  taxSetId: number | undefined,
): AustrianTaxFields {
  const text = taxText ?? rule.nameDe;
  const taxType = rule.legacyTaxType as AustrianTaxType;
  const smallSettlement = taxType === "ss";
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

/** Whether `rule` (an Austrian variant) needs the account's reverse-charge tax set. */
export function needsTaxSet(rule: TaxRule): boolean {
  return rule.legacyTaxType === "custom";
}

/**
 * The rate of the account's tax set `id` (`GET /TaxSet`), or `undefined` when the list does not
 * have it or gives no rate.
 */
export async function loadTaxSetRate(
  client: SevdeskClient,
  id: number,
  signal: AbortSignal | undefined,
): Promise<number | undefined> {
  const page = await client.list("/TaxSet", undefined, {
    limit: TAX_SET_LIMIT,
    ...(signal === undefined ? {} : { signal }),
  });
  const set = page.items
    .map((row) => parseUpstream(taxSetSchema, row, "a tax set"))
    .find((candidate) => candidate.id === id);
  const rate = set?.taxRate == null ? Number.NaN : Number(set.taxRate);
  return Number.isFinite(rate) ? rate : undefined;
}

/**
 * The Austrian rule of a stored `custom` document: rule 21 when its tax set is at 0 % (the
 * reverse-charge set), else `undefined` (a tax set this server cannot place, e.g. 13 %).
 */
export async function austrianCustomRule(
  client: SevdeskClient,
  taxSetId: number | undefined,
  signal: AbortSignal | undefined,
): Promise<TaxRule | undefined> {
  if (taxSetId === undefined) return undefined;
  const rate = await loadTaxSetRate(client, taxSetId, signal);
  return rate === 0 ? austrianRule(AUSTRIAN_REVERSE_CHARGE_RULE_ID, "documents") : undefined;
}

/** One read of `GET /TaxSet` (sevDesk's maximum `limit`). */
const TAX_SET_LIMIT = 1000;

const taxSetSchema = z.object({
  id: zId,
  taxRate: z.union([z.string(), z.number()]).nullish(),
  active: zBool01.nullish(),
  hidden: zBool01.nullish(),
});

/**
 * The id of the account's reverse-charge tax set (`GET /TaxSet`): its only active, visible tax
 * set at 0 %. sevDesk keeps tax sets per account and the API gives them no code (`code` and
 * `taxSetCode` were null on the recorded account), so the server does not pick by name: with
 * none or several such sets it refuses and the user picks in the sevDesk web app.
 */
export async function loadReverseChargeTaxSet(
  client: SevdeskClient,
  signal: AbortSignal | undefined,
): Promise<number> {
  const page = await client.list("/TaxSet", undefined, {
    limit: TAX_SET_LIMIT,
    ...(signal === undefined ? {} : { signal }),
  });
  // Uniqueness holds only over the whole list: a full page, or a total above what was read,
  // may hide a second eligible set (one page, D-146: pages of a list are not stable either).
  const complete =
    page.items.length < TAX_SET_LIMIT &&
    (page.total === undefined || page.total <= page.items.length);
  if (!complete) {
    throw new SevdeskError({
      kind: "validation",
      message:
        "This Austrian sevDesk account has more tax sets than one read returns, so the server " +
        "cannot tell that only one is for reverse charge, and tax rule 21 is not written. " +
        "Create the document in the sevDesk web app.",
    });
  }
  const candidates = page.items
    .map((row) => parseUpstream(taxSetSchema, row, "a tax set"))
    .filter(
      (set) =>
        set.active !== false && set.hidden !== true && Number(set.taxRate ?? Number.NaN) === 0,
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
  return only.id;
}

/** Preview warning on every Austrian draft (trusted text). */
export const AUSTRIAN_DRAFT_WARNING =
  "Austrian account (chart of accounts skrAt, bookkeeping 1.0): the tax rule is written as the " +
  "matching 1.0 tax type with Austrian rates (0, 10, 13, 20 %). The server checks the rates only, " +
  "not other requirements of Austrian law (for example the customer's UID for reverse charge).";

/** {@link AUSTRIAN_DRAFT_WARNING} in German, for the two-language previews. */
export const AUSTRIAN_DRAFT_WARNING_DE =
  "Österreichisches Konto (Kontenrahmen skrAt, Buchhaltung 1.0): Die Steuerregel wird als " +
  "passende 1.0-Steuerart mit österreichischen Steuersätzen (0, 10, 13, 20 %) geschrieben. Der " +
  "Server prüft nur die Steuersätze, keine weiteren Vorgaben des österreichischen Rechts (zum " +
  "Beispiel die UID des Kunden bei Reverse Charge).";
