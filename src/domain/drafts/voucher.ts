/**
 * Voucher (Beleg) drafts through `POST /Voucher/Factory/saveVoucher`: create a draft (status 50)
 * or update one by sending its id, and the save every voucher write shares (create, update,
 * finalize in `voucher-finalize.ts`, the e-invoice import in `voucher-import.ts`). The checks
 * live in `voucher-checks.ts`, the wire format in `voucher-payload.ts`, the stored state in
 * `voucher-current.ts`, the tool arguments in `voucher-inputs.ts`.
 *
 * Every `prepare` validates locally first, then reads (bookkeeping generation, regime,
 * ReceiptGuidance, AccountDatev, supplier, duplicates) and builds the exact body; nothing is
 * written. {@link executeVoucherSave} uploads the receipt file when there is one
 * (`POST /Voucher/Factory/uploadTempFile`; the temp-file token goes into the top-level `filename`,
 * B5), sends the one `saveVoucher` request (never retried) and reads the voucher back
 * (`getVoucherDetails`).
 */
import { z } from "zod";

import { expectSingle } from "../../sevdesk/envelope.js";
import { SevdeskError } from "../../sevdesk/errors.js";
import { sevdeskPath } from "../../sevdesk/paths.js";
import { parseUpstream, zIntish, zRef, zText } from "../../sevdesk/schema.js";
import type { SevdeskClient } from "../../sevdesk/types.js";
import type { TaxRegime } from "../account-settings.js";
import { cleanText, currencyCode } from "../common.js";
import {
  COST_CENTRE_FLAGS,
  type CostCentreArg,
  costCentreChange,
  costCentreFacts,
  costCentreRef,
  costCentreUpdate,
  costCentreUpdatePayload,
  resolveCostCentre,
} from "../cost-centres.js";
import { compare, format } from "../money.js";
import {
  bothPreviews,
  dateText,
  inLanguage,
  numberText,
  type Phrase,
  type PreviewLanguage,
} from "../preview-text.js";
import type { TaxRule } from "../reference-data.js";
import {
  creditDebitForKind,
  getVoucherDetails,
  type VoucherDetails,
  type VoucherKind,
} from "../vouchers.js";
import { assertChanges, ChangeLog, draftPreview, positionCount } from "./document.js";
import { formatPeriod, resolveDeliveryPeriod, todayInBerlin, wireDocumentDate } from "./fields.js";
import { savedDocumentId, strictBody } from "./payloads.js";
import type { Amounts } from "./positions.js";
import { type DraftPreview, fact, moneyText, type PreviewFact, totalsText } from "./preview.js";
import { readBack } from "./read-back.js";
import { taxRuleLabel } from "./tax.js";
import {
  type AmountMode,
  assertUpdate2,
  checkVoucherAccounts,
  duplicateCheck,
  duplicateScanCutWarning,
  expectedVoucherTotals,
  findVoucherDuplicates,
  kindText,
  loadSupplierName,
  partyLabel,
  readOptionalReceipt,
  receiptFacts,
  receiptSha256,
  refuseAustrianVouchers,
  resolveVoucherPositions,
  resolveVoucherRule,
  supplierText,
  type VoucherCallOptions,
  type VoucherPosition,
  voucherPositionAmounts,
  type VoucherPositionInput,
  voucherRegime,
  voucherRuleScope,
} from "./voucher-checks.js";
import {
  currencyFacts,
  currencyPayload,
  currencyWarnings,
  type ExchangeArgs,
  foreignReadBackNotes,
  resolveVoucherCurrency,
} from "./voucher-currency.js";
import {
  carriedVoucher,
  checkDraft,
  loadStoredVoucher,
  nonBlank,
  storedAmountMode,
  storedPositionsFor,
  storedRule,
  storedTotal,
} from "./voucher-current.js";
import type { VoucherCreateArgs, VoucherUpdateArgs } from "./voucher-inputs.js";
import {
  exactJsonNumber,
  readUploadAnswer,
  type ReceiptFile,
  type SaveVoucherBody,
  saveVoucherBodySchema,
  type UploadedReceipt,
  uploadForm,
  VOUCHER_DRAFT_STATUS,
  voucherPosDelete,
  type VoucherPositionPayload,
  voucherRef,
} from "./voucher-payload.js";

const FINALIZE_TOOL = "sevdesk_voucher_finalize";

// ---------------------------------------------------------------------------------------------
// Plans
// ---------------------------------------------------------------------------------------------

/** What `execute` needs: the exact body the preview describes, and the file to upload first. */
export interface VoucherSaveState {
  readonly body: SaveVoucherBody;
  readonly file?: ReceiptFile | undefined;
  /** Set for updates and the finalize: the voucher the save must keep. */
  readonly voucherId?: number | undefined;
  /** Expected totals when the call set the positions. */
  readonly expected?: Amounts | undefined;
  /** The status the voucher must have afterwards (50 draft, 100 open). */
  readonly expectStatus: number;
  /** Set by the e-invoice import: no "use the import" hint when sevDesk sees an e-invoice. */
  readonly fromEInvoice?: boolean | undefined;
  /**
   * Updates and the finalize: re-read the voucher right before the save and refuse when it is no
   * longer a draft (it changed after the preview; `saveVoucher` with an id would otherwise rewrite
   * a booked voucher).
   */
  readonly recheckDraft?: boolean | undefined;
  /** The stored voucher had a receipt attached and this save sends no new one: check it stays. */
  readonly keepsDocument?: boolean | undefined;
  /**
   * Set by a create whose duplicate check could not read every voucher sevDesk's filters left
   * (`duplicateScanCutWarning`): repeated as a note of the result, which shows no preview.
   */
  readonly duplicateScanCut?: Phrase | undefined;
}

export interface VoucherSavePlan {
  readonly preview: DraftPreview;
  /** The German preview: set by updates and the finalize (see `preview-text.ts`). */
  readonly previewDe?: DraftPreview;
  readonly state: VoucherSaveState;
}

/** Extra preview content of a create made by another tool (the e-invoice import). */
export interface CreateExtras {
  /** Appended to the action sentence, e.g. " from e-invoice RE-4711". */
  readonly source?: string | undefined;
  readonly facts?: readonly PreviewFact[] | undefined;
  readonly warnings?: readonly string[] | undefined;
  readonly sourceDe?: string | undefined;
  readonly factsDe?: readonly PreviewFact[] | undefined;
  readonly warningsDe?: readonly string[] | undefined;
  /** Called with the computed totals before anything is read; throws to refuse. */
  readonly checkTotals?:
    ((totals: Amounts, positions: readonly VoucherPosition[], rule: TaxRule) => void) | undefined;
}

/** A create call with defaults applied and the file already read. */
export interface VoucherCreateSpec extends ExchangeArgs {
  readonly currency?: string | undefined;
  readonly kind: VoucherKind;
  readonly supplierId?: number | undefined;
  readonly supplierName?: string | undefined;
  readonly number?: string | undefined;
  readonly date: string;
  readonly deliveryDate?: string | undefined;
  readonly deliveryDateUntil?: string | undefined;
  readonly paymentDeadline?: string | undefined;
  readonly taxRuleId?: number | undefined;
  readonly amountMode: AmountMode;
  readonly positions: readonly VoucherPositionInput[];
  readonly allowDuplicate: boolean;
  /** Kostenstelle (id, number or name); the e-invoice import sets none. */
  readonly costCentre?: CostCentreArg | undefined;
}

function refuse(message: string): never {
  throw new SevdeskError({ kind: "validation", message });
}

// ---------------------------------------------------------------------------------------------
// Create
// ---------------------------------------------------------------------------------------------

/** Prepares a new draft voucher: validates, reads the file, checks, builds body and preview. */
export async function prepareVoucherCreate(
  client: SevdeskClient,
  args: VoucherCreateArgs,
  options: VoucherCallOptions,
): Promise<VoucherSavePlan> {
  checkSupplierArgs(args.supplierId, args.supplierName, true);
  resolveVoucherCurrency(args.currency ?? "EUR", args);
  const file = await readOptionalReceipt(options, args.file, args.fileSha256);
  return prepareVoucherCreateSpec(
    client,
    {
      kind: args.kind ?? "expense",
      currency: args.currency,
      exchangeRate: args.exchangeRate,
      foreignCurrencyDeadline: args.foreignCurrencyDeadline,
      supplierId: args.supplierId,
      supplierName: args.supplierName,
      number: args.number,
      date: args.date ?? todayInBerlin(),
      deliveryDate: args.deliveryDate,
      deliveryDateUntil: args.deliveryDateUntil,
      paymentDeadline: args.paymentDeadline,
      taxRuleId: args.taxRuleId,
      amountMode: args.amountMode ?? "gross",
      positions: args.positions,
      allowDuplicate: args.allowDuplicate === true,
      costCentre: args.costCentre,
    },
    file,
    options,
  );
}

/**
 * The create path behind `sevdesk_voucher_create_draft` and the e-invoice import: everything
 * after the arguments are known and the file is read.
 */
export async function prepareVoucherCreateSpec(
  client: SevdeskClient,
  spec: VoucherCreateSpec,
  file: ReceiptFile | undefined,
  options: VoucherCallOptions,
  extras: CreateExtras = {},
): Promise<VoucherSavePlan> {
  const { signal } = options;
  const currency = resolveVoucherCurrency(spec.currency ?? "EUR", spec);
  checkSupplierArgs(spec.supplierId, spec.supplierName, true);
  const delivery = resolveDeliveryPeriod(
    spec.date,
    spec.deliveryDate,
    spec.deliveryDateUntil,
    false,
  );
  // The first request: no other advice helps on an account whose vouchers are not written.
  const account = await refuseAustrianVouchers(client, options);
  const centre =
    spec.costCentre === undefined
      ? undefined
      : await resolveCostCentre(client, spec.costCentre, signal);
  await assertUpdate2(client, signal, options.cacheOwner);
  const regime = await voucherRegime(client, options, account);
  const { rule, warnings: ruleWarnings } = resolveVoucherRule(spec.kind, spec.taxRuleId, regime);
  const positions = resolveVoucherPositions(rule, spec.positions, regime);
  const expected = expectedVoucherTotals(positions, spec.amountMode);
  extras.checkTotals?.(expected, positions, rule);
  const accounts = await checkVoucherAccounts(
    client,
    spec.kind,
    rule,
    positions,
    spec.date,
    options,
  );
  const supplierName =
    spec.supplierId === undefined
      ? spec.supplierName
      : await loadSupplierName(client, spec.supplierId, signal);
  const duplicateQuery = {
    kind: spec.kind,
    supplierId: spec.supplierId,
    supplierName: spec.supplierName,
    number: spec.number,
    date: spec.date,
    gross: expected.gross,
    currency: currency.currency,
  };
  const duplicateScan = await findVoucherDuplicates(client, duplicateQuery, signal);
  const duplicateIds = duplicateScan.ids;
  duplicateCheck(duplicateIds, duplicateQuery, spec.allowDuplicate);
  const scanCut = duplicateScanCutWarning(duplicateScan, spec.kind);

  const body = strictBody(
    saveVoucherBodySchema,
    {
      voucher: {
        objectName: "Voucher",
        mapAll: true,
        voucherDate: wireDocumentDate(spec.date),
        supplier: spec.supplierId === undefined ? null : voucherRef(spec.supplierId, "Contact"),
        supplierName: spec.supplierId === undefined ? spec.supplierName : undefined,
        description: spec.number,
        paymentDeadline:
          spec.paymentDeadline === undefined ? undefined : wireDocumentDate(spec.paymentDeadline),
        deliveryDate: wireDocumentDate(delivery.from),
        deliveryDateUntil:
          delivery.until === undefined ? undefined : wireDocumentDate(delivery.until),
        status: VOUCHER_DRAFT_STATUS,
        taxRule: voucherRef(rule.id, "TaxRule"),
        creditDebit: creditDebitForKind(spec.kind),
        voucherType: "VOU",
        ...currencyPayload(currency),
        costCentre: centre === undefined ? undefined : costCentreRef(centre.id),
      },
      voucherPosSave: positions.map((position) => positionPayload(position, spec.amountMode)),
      voucherPosDelete: null,
    },
    "voucher",
  );

  const previews = bothPreviews((lang) => {
    const de = lang === "de";
    const text = (en: string, german: string): string => (de ? german : en);
    const supplier = supplierText(supplierName, spec.supplierId, lang);
    const facts: PreviewFact[] = [
      fact(text("Kind", "Art"), kindText(spec.kind, lang)),
      fact(partyLabel(spec.kind, lang), supplier),
      fact("Belegnummer", spec.number ?? text("(none)", "(keine Angabe)")),
      fact(text("Voucher date (Belegdatum)", "Belegdatum"), dateText(spec.date, lang)),
      fact(
        text("Delivery date (Leistungsdatum)", "Leistungsdatum"),
        de
          ? dateText(delivery.from, lang) +
              (delivery.until === undefined ? "" : ` – ${dateText(delivery.until, lang)}`)
          : formatPeriod(delivery),
      ),
      ...(spec.paymentDeadline === undefined
        ? []
        : [
            fact(
              text("Payment deadline (Fälligkeit)", "Fälligkeit"),
              dateText(spec.paymentDeadline, lang),
            ),
          ]),
      fact(text("Tax rule (Steuerregel)", "Steuerregel"), taxRuleLabel(rule)),
      ...costCentreFacts(centre, lang),
      fact(
        text("Amounts entered as", "Betragseingabe"),
        de ? (spec.amountMode === "net" ? "netto" : "brutto") : spec.amountMode,
      ),
      ...currencyFacts(currency, expected, lang),
      ...positionFacts(
        positions,
        spec.amountMode,
        de ? accounts.labelsDe : accounts.labels,
        lang,
        currency.currency,
      ),
      fact(
        text("Total (expected)", "Summe (erwartet)"),
        totalsText(expected, currency.currency, lang),
      ),
      ...(file === undefined ? [] : receiptFacts(file, lang)),
      ...((de ? extras.factsDe : extras.facts) ?? extras.facts ?? []),
      fact(
        text("Status after saving", "Status nach dem Speichern"),
        text(
          `draft (${String(VOUCHER_DRAFT_STATUS)}), not booked yet`,
          `Entwurf (${String(VOUCHER_DRAFT_STATUS)}), noch nicht gebucht`,
        ),
      ),
    ];
    // The action holds only our wording, dates and amounts; supplier, Belegnummer and file name are
    // third-party or local text and appear as fact values only.
    return draftPreview(
      text(
        `Create a draft ${spec.kind} voucher (Beleg) dated ${spec.date}${extras.source ?? ""}, ` +
          `with ${positionCount(positions.length)}, gross ${moneyText(expected.gross, currency.currency)}` +
          `${file === undefined ? "" : ", and attach the receipt file"}.`,
        `Belegentwurf (${spec.kind === "expense" ? "Ausgabe" : "Einnahme"}) vom ${dateText(spec.date, lang)}${extras.sourceDe ?? ""} erstellen: ${positionCount(positions.length, lang)}, brutto ${moneyText(expected.gross, currency.currency, lang)}${file === undefined ? "" : "; Belegdatei anhängen"}.`,
      ),
      facts,
      [
        duplicateCheck(duplicateIds, duplicateQuery, spec.allowDuplicate, lang),
        scanCut?.[lang],
        ...(de
          ? resolveVoucherRule(spec.kind, spec.taxRuleId, regime, lang).warnings
          : ruleWarnings),
        ...inLanguage(accounts.warnings, lang),
        ...deadlineWarnings(spec.date, spec.paymentDeadline, lang),
        ...currencyWarnings(currency, lang),
        ...((de ? extras.warningsDe : extras.warnings) ?? extras.warnings ?? []),
        ...(spec.number === undefined
          ? [
              text(
                "No Belegnummer: sevDesk saves the draft but books it only with one (D-080); add " +
                  "it with sevdesk_voucher_update_draft (number) before finalizing.",
                "Ohne Belegnummer speichert sevDesk den Entwurf, bucht ihn aber erst mit Belegnummer (D-080). Ergänze sie vor dem Fertigstellen mit sevdesk_voucher_update_draft (number).",
              ),
            ]
          : []),
        currency.currency === "EUR"
          ? text(
              `The voucher is saved as a draft: it is not booked until ${FINALIZE_TOOL} finalizes it.`,
              `Der Beleg wird als Entwurf gespeichert und erst durch ${FINALIZE_TOOL} gebucht.`,
            )
          : undefined,
      ],
    );
  });
  return {
    ...previews,
    state: {
      body,
      file,
      expected,
      expectStatus: VOUCHER_DRAFT_STATUS,
      ...(scanCut === undefined ? {} : { duplicateScanCut: scanCut }),
    },
  };
}

// ---------------------------------------------------------------------------------------------
// Update
// ---------------------------------------------------------------------------------------------

/** Prepares an update of a draft voucher (header fields, all positions, an attached file). */
export async function prepareVoucherUpdate(
  client: SevdeskClient,
  args: VoucherUpdateArgs,
  options: VoucherCallOptions,
): Promise<VoucherSavePlan> {
  const { signal } = options;
  const given = assertChanges(args, "voucher", COST_CENTRE_FLAGS);
  checkSupplierArgs(args.supplierId, args.supplierName, false);
  const file = await readOptionalReceipt(options, args.file, args.fileSha256);
  // The first request: no other advice helps on an account whose vouchers are not written.
  const account = await refuseAustrianVouchers(client, options);
  const stored = await loadStoredVoucher(client, args.id, signal);
  const kind = checkDraft(stored, "changed");
  const centre = await costCentreUpdate(
    client,
    args,
    { storedId: stored.record.costCentre?.id, given },
    signal,
  );
  const oldCurrency = currencyCode(stored.record.currency);
  const currency = resolveVoucherCurrency(args.currency ?? oldCurrency, args);
  const convertsCurrency = oldCurrency !== currency.currency;
  // D-082: GET omits the rate; only an explicit rate/deadline with fresh positions is verified.
  if ((convertsCurrency || currency.currency !== "EUR") && args.positions === undefined) {
    refuse(
      "Changing currency or saving a foreign-currency draft requires all positions in the target currency. " +
        "Pass positions and, for non-EUR, exchangeRate or foreignCurrencyDeadline: sevDesk can convert stored EUR amounts again, so stored amounts and rates are not reused.",
    );
  }
  await assertUpdate2(client, signal, options.cacheOwner);
  const regime = await voucherRegime(client, options, account);

  const storedMode = storedAmountMode(stored.positions);
  const mode = args.amountMode ?? storedMode;
  if (mode !== storedMode && args.positions === undefined) {
    refuse(
      `Changing amountMode from ${storedMode} to ${mode} would make sevDesk read every stored ` +
        `amount as ${mode}. Pass the positions again with ${mode} amounts.`,
    );
  }

  const rule =
    args.taxRuleId === undefined
      ? storedRule(stored, "Pass taxRuleId to set one.")
      : resolveVoucherRule(kind, args.taxRuleId, regime).rule;
  const accountWarnings: Phrase[] = [];
  let positions: VoucherPosition[] | undefined;
  let labels: ReadonlyMap<number, string> = new Map();
  let labelsDe: ReadonlyMap<number, string> = new Map();
  const date = args.date ?? stored.dates.voucherDate ?? todayInBerlin();
  if (args.positions !== undefined) {
    positions = resolveVoucherPositions(rule, args.positions, regime);
    const check = await checkVoucherAccounts(client, kind, rule, positions, date, options);
    labels = check.labels;
    labelsDe = check.labelsDe;
    accountWarnings.push(...check.warnings);
  } else if (args.taxRuleId !== undefined) {
    const kept = storedPositionsFor(stored, rule, regime);
    const check = await checkVoucherAccounts(client, kind, rule, kept, date, options);
    accountWarnings.push(...check.warnings);
  }

  const delivery = resolveDeliveryPeriod(
    date,
    args.deliveryDate ?? stored.dates.deliveryDate ?? date,
    args.deliveryDateUntil ?? stored.dates.deliveryDateUntil,
    false,
  );
  const paymentDeadline = args.paymentDeadline ?? stored.dates.paymentDeadline;
  const record = stored.record;
  const supplierId =
    args.supplierId ?? (args.supplierName === undefined ? record.supplier?.id : undefined);
  const supplierName =
    args.supplierName ??
    (args.supplierId === undefined ? nonBlank(record.supplierName) : undefined);
  // Decide once from the stored values: a real name can equal a translated missing-name label.
  const supplierChanged =
    supplierId !== record.supplier?.id || supplierName !== nonBlank(record.supplierName);
  const shownName =
    args.supplierId === undefined
      ? supplierName
      : await loadSupplierName(client, args.supplierId, signal);
  const expected = positions === undefined ? undefined : expectedVoucherTotals(positions, mode);

  const body = strictBody(
    saveVoucherBodySchema,
    {
      voucher: {
        ...carriedVoucher(stored, {
          status: VOUCHER_DRAFT_STATUS,
          voucherDate: date,
          supplierId,
          // A new contact gets no stale typed-in name; an unchanged supplier keeps the stored one.
          supplierName,
          description: args.number ?? nonBlank(record.description),
          paymentDeadline,
          deliveryDate: delivery.from,
          deliveryDateUntil: delivery.until,
          taxRuleId: rule.id,
        }),
        ...currencyPayload(currency),
        // Kept as carried over unless the call sets or removes it.
        ...(centre === undefined
          ? {}
          : { costCentre: costCentreUpdatePayload(centre, stored.record.costCentre?.id) }),
      },
      voucherPosSave:
        positions === undefined
          ? null
          : positions.map((position) => positionPayload(position, mode)),
      voucherPosDelete:
        positions === undefined ? null : voucherPosDelete(stored.positions.map((row) => row.id)),
    },
    "voucher",
  );

  const previews = bothPreviews((lang) => {
    const german = lang === "de";
    const text = (en: string, de: string): string => (german ? de : en);
    const day = (value: string | undefined): string | undefined =>
      value === undefined ? undefined : dateText(value, lang);
    const period = (from: string, until: string | undefined): string =>
      until === undefined
        ? dateText(from, lang)
        : `${dateText(from, lang)} – ${dateText(until, lang)}`;
    const basis = (value: AmountMode): string =>
      german ? (value === "net" ? "netto" : "brutto") : value;
    const log = new ChangeLog(text("(none)", "(keine Angabe)"));
    if (convertsCurrency)
      log.value(
        text("currency", "Währung"),
        text("Currency", "Währung"),
        oldCurrency,
        currency.currency,
      );
    if (supplierChanged) {
      log.note(
        text("supplier", "Lieferant/Kunde"),
        partyLabel(kind, lang),
        `${supplierText(nonBlank(record.supplierName), record.supplier?.id, lang)} → ` +
          supplierText(shownName, supplierId, lang),
      );
    }
    if (args.number !== undefined) {
      log.value("Belegnummer", "Belegnummer", cleanText(record.description, 100), args.number);
    }
    log.value(
      text("date", "Belegdatum"),
      text("Voucher date (Belegdatum)", "Belegdatum"),
      day(stored.dates.voucherDate),
      day(date),
    );
    log.value(
      text("delivery date", "Leistungsdatum"),
      text("Delivery date (Leistungsdatum)", "Leistungsdatum"),
      stored.dates.deliveryDate === undefined
        ? undefined
        : period(stored.dates.deliveryDate, stored.dates.deliveryDateUntil),
      period(delivery.from, delivery.until),
    );
    log.value(
      text("payment deadline", "Fälligkeit"),
      text("Payment deadline (Fälligkeit)", "Fälligkeit"),
      day(stored.dates.paymentDeadline),
      day(paymentDeadline),
    );
    if (args.taxRuleId !== undefined) {
      log.value(
        text("tax rule", "Steuerregel"),
        text("Tax rule (Steuerregel)", "Steuerregel"),
        record.taxRule === undefined
          ? undefined
          : `${text("tax rule", "Steuerregel")} ${String(record.taxRule.id)}`,
        taxRuleLabel(rule),
      );
    }
    if (centre !== undefined) {
      log.value(
        text("cost centre", "Kostenstelle"),
        text("Cost centre (Kostenstelle)", "Kostenstelle"),
        ...costCentreChange(centre, lang),
      );
    }
    if (mode !== storedMode)
      log.value(
        text("amount mode", "Betragseingabe"),
        text("Amounts entered as", "Betragseingabe"),
        basis(storedMode),
        basis(mode),
      );
    if (positions !== undefined) {
      log.note(
        text("positions", "Positionen"),
        text("Positions", "Positionen"),
        text(
          `replace ${positionCount(stored.positions.length)} with ${positionCount(positions.length)}`,
          `${positionCount(stored.positions.length, lang)} durch ${positionCount(positions.length, lang)} ersetzen`,
        ),
      );
    }
    if (file !== undefined)
      log.noteFacts(text("file", "Datei"), receiptFacts(file, lang, text("attach ", "anhängen: ")));

    const warnings =
      args.taxRuleId === undefined
        ? keptRuleWarnings(rule, kind, regime, lang)
        : [...resolveVoucherRule(kind, args.taxRuleId, regime, lang).warnings];
    warnings.push(...inLanguage(accountWarnings, lang));
    if (convertsCurrency && currency.currency === "EUR") {
      // D-043: only these fields are the old document-currency sums. Missing and zero differ.
      const oldSum = (value: string | undefined): string =>
        value === undefined
          ? text("not reported", "nicht gemeldet")
          : moneyText(value, oldCurrency, lang);
      warnings.push(
        text(
          "Currency changes to EUR using the supplied position amounts. No exchange rate is calculated; the old amounts are not reused.",
          "Die Währung wird mit den angegebenen Positionsbeträgen auf EUR umgestellt. Es wird kein Wechselkurs berechnet; die alten Beträge werden nicht übernommen.",
        ),
      );
      warnings.push(
        text(
          `Old foreign-currency sums: net ${oldSum(record.sumNetForeignCurrency)}, tax ${oldSum(record.sumTaxForeignCurrency)}, gross ${oldSum(record.sumGrossForeignCurrency)} (sum…ForeignCurrency).`,
          `Alte Fremdwährungssummen: netto ${oldSum(record.sumNetForeignCurrency)}, USt. ${oldSum(record.sumTaxForeignCurrency)}, brutto ${oldSum(record.sumGrossForeignCurrency)} (sum…ForeignCurrency).`,
        ),
      );
      warnings.push(
        text(
          "Check the currency and EUR amounts after saving, before finalizing.",
          "Prüfe nach dem Speichern die Währung und EUR-Beträge vor dem Fertigstellen.",
        ),
      );
    }
    if (file !== undefined && stored.hasDocument === true) {
      warnings.push(
        text(
          "The voucher already has an attached file. sevDesk attaches the new one; whether the earlier file stays attached is not documented.",
          "Am Beleg ist bereits eine Datei angehängt. sevDesk hängt die neue Datei an; ob die bisherige Datei angehängt bleibt, ist nicht dokumentiert.",
        ),
      );
    }
    // GET omits the previous rate/date; name the supplied choice without claiming its old value.
    const changed = [
      ...log.changed,
      ...(currency.exchangeRate !== undefined
        ? [text("exchange rate", "Wechselkurs")]
        : currency.foreignCurrencyDeadline !== undefined
          ? [text("exchange-rate date", "Wechselkursdatum")]
          : []),
    ];
    return draftPreview(
      text(
        `Update draft voucher ${String(record.id)}: change ${changed.join(", ") || "nothing visible"}.`,
        `Belegentwurf ${String(record.id)} aktualisieren: ${changed.join(", ") || "keine sichtbare Änderung"}.`,
      ),
      [
        fact(text("Voucher (Beleg)", "Beleg"), `${String(record.id)}, ${text("draft", "Entwurf")}`),
        fact(text("Kind", "Art"), kindText(kind, lang)),
        ...log.facts,
        ...currencyFacts(currency, expected, lang).slice(convertsCurrency ? 1 : 0),
        ...(positions === undefined
          ? []
          : positionFacts(positions, mode, german ? labelsDe : labels, lang, currency.currency)),
        expected === undefined
          ? fact(text("Total (unchanged)", "Summe (unverändert)"), storedTotal(stored, lang))
          : fact(
              text("Total (expected)", "Summe (erwartet)"),
              totalsText(expected, currency.currency, lang),
            ),
      ],
      [
        ...warnings,
        ...currencyWarnings(currency, lang),
        ...deadlineWarnings(date, paymentDeadline, lang),
      ],
    );
  });
  return {
    ...previews,
    state: {
      body,
      file,
      voucherId: record.id,
      expected,
      expectStatus: VOUCHER_DRAFT_STATUS,
      recheckDraft: true,
      keepsDocument: file === undefined && stored.hasDocument === true,
    },
  };
}

// ---------------------------------------------------------------------------------------------
// Execute (create, update, finalize)
// ---------------------------------------------------------------------------------------------

/** Result of a saved voucher: the read-back voucher and trusted notes. */
export interface VoucherSaveResult {
  readonly id: number;
  readonly details: VoucherDetails;
  readonly notes: readonly string[];
  readonly notesDe?: readonly string[] | undefined;
  /**
   * Attachment identity from the recheck immediately before an update: `null` means no
   * attachment, `undefined` means unknown (or no recheck). A different read-back document id
   * confirms a new attachment; mere document presence cannot confirm replacement of a receipt.
   */
  readonly previousDocumentId?: number | null | undefined;
  /**
   * The uploaded receipt (name, kind, size, SHA-256, pages), when a file was attached; for a file
   * from a link also the origin it was downloaded from.
   */
  readonly receipt?:
    | {
        readonly name: string;
        readonly kind: string;
        readonly bytes: number;
        readonly sha256: string;
        readonly pages?: number;
        readonly downloadedFrom?: string;
      }
    | undefined;
}

/**
 * Uploads the receipt (if any), sends the prepared `saveVoucher` (one request each, never
 * retried) and reads the voucher back.
 */
export async function executeVoucherSave(
  client: SevdeskClient,
  state: VoucherSaveState,
  signal: AbortSignal | undefined,
): Promise<VoucherSaveResult> {
  const withSignal = signal === undefined ? {} : { signal };
  const previousDocumentId =
    state.recheckDraft === true && state.voucherId !== undefined
      ? await assertStillDraft(
          client,
          state.voucherId,
          signal,
          state.expectStatus !== VOUCHER_DRAFT_STATUS,
          state.body.voucherPosSave === null ? state.body.voucher.currency : undefined,
        )
      : undefined;
  let uploaded: UploadedReceipt | undefined;
  if (state.file !== undefined) {
    uploaded = readUploadAnswer(
      await client.request({
        method: "POST",
        path: "/Voucher/Factory/uploadTempFile",
        form: uploadForm(state.file),
        ...withSignal,
      }),
    );
  }
  const body =
    uploaded === undefined
      ? state.body
      : strictBody(
          saveVoucherBodySchema,
          { ...state.body, filename: uploaded.filename },
          "voucher",
        );

  let response: unknown;
  try {
    response = await client.request({
      method: "POST",
      path: "/Voucher/Factory/saveVoucher",
      body,
      ...withSignal,
    });
  } catch (error) {
    if (!(error instanceof SevdeskError)) throw error;
    const mapped = notDraftAnymore(error, state.voucherId);
    throw uploaded === undefined ? mapped : afterUpload(mapped);
  }
  const id = savedId(response, state.voucherId);
  const saved = { objectName: "Voucher", id: String(id) };
  if (state.voucherId !== undefined && id !== state.voucherId) {
    throw new SevdeskError({
      kind: "unexpected_response",
      message:
        `sevDesk saved voucher ${String(id)} instead of changing voucher ` +
        `${String(state.voucherId)}. Check both in sevDesk and delete the extra one there ` +
        "before repeating the call.",
      completedWrites: [saved],
    });
  }
  const details = await readBack(saved, () => getVoucherDetails(client, id, signal));
  const receipt =
    state.file === undefined
      ? undefined
      : {
          name: cleanText(state.file.name, 200) ?? "file",
          kind: state.file.kind,
          bytes: state.file.bytes.length,
          sha256: receiptSha256(state.file),
          ...(uploaded?.pages === undefined ? {} : { pages: uploaded.pages }),
          ...(state.file.host === undefined
            ? {}
            : { downloadedFrom: `https://${state.file.host}` }),
        };
  const notes = readBackNotes(details, state);
  const notesDe = readBackNotes(details, state, "de");
  if (uploaded?.isEInvoice === true && state.fromEInvoice !== true) {
    notes.push(
      "sevDesk recognized the attached file as an e-invoice. Its data was not used: " +
        "sevdesk_voucher_import_einvoice can check it and prefill a voucher from it.",
    );
    notesDe.push(
      "sevDesk hat die angehängte Datei als E-Rechnung erkannt. Ihre Daten wurden nicht übernommen; sevdesk_voucher_import_einvoice kann sie prüfen und daraus einen Belegentwurf erstellen.",
    );
  }
  return { id, details, notes, notesDe, receipt, previousDocumentId };
}

/**
 * Refuses (validation, nothing sent) when the voucher is no longer an unlocked draft right before
 * an update or finalize saves it: it was finalized or enshrined after the preview.
 * Returns the current attachment id, `null` for explicitly absent, `undefined` for unknown.
 * The snapshot from `prepare` may be stale; compare this id with the save's read-back instead.
 */
async function assertStillDraft(
  client: SevdeskClient,
  voucherId: number,
  signal: AbortSignal | undefined,
  finalizing: boolean,
  retainedCurrency: string | undefined,
): Promise<number | null | undefined> {
  const payload = await client.request({
    method: "GET",
    path: sevdeskPath("Voucher", voucherId),
    ...(signal === undefined ? {} : { signal }),
  });
  const record = parseUpstream(
    z.object({
      status: zIntish,
      enshrined: z.unknown().optional(),
      document: zRef().nullish(),
      currency: zText,
    }),
    expectSingle(payload, `voucher ${String(voucherId)}`),
    "a voucher",
  );
  if (finalizing && currencyCode(record.currency) !== "EUR") {
    refuse(
      "The voucher is now in a foreign currency; finalizing it is not supported here. Nothing was sent to sevDesk.",
    );
  }
  if (retainedCurrency !== undefined && currencyCode(record.currency) !== retainedCurrency) {
    refuse(
      "The voucher's currency changed after the preview. Retaining its positions could convert the amounts again. Nothing was sent to sevDesk; prepare the update again with all positions in the target currency.",
    );
  }
  const enshrined =
    record.enshrined !== undefined && record.enshrined !== null && record.enshrined !== "";
  if (record.status !== VOUCHER_DRAFT_STATUS || enshrined) {
    throw new SevdeskError({
      kind: "validation",
      message:
        `Voucher ${String(voucherId)} is no longer an unlocked draft (status ` +
        `${String(record.status)}${enshrined ? ", enshrined" : ""}): it changed after the ` +
        "preview. Nothing was sent to sevDesk; check it with sevdesk_voucher_get and prepare " +
        "the call again.",
    });
  }
  return record.document === null ? null : record.document?.id;
}

/**
 * sevDesk's refusal to save a voucher that is no longer a draft (M4 probe run 4: saveVoucher with
 * an id and status 50 on an open voucher → 400 "You can only update draft documents. Use
 * resetToDraft first.") as a trusted message; any other error is returned unchanged.
 */
function notDraftAnymore(error: SevdeskError, voucherId: number | undefined): SevdeskError {
  if (
    voucherId === undefined ||
    error.kind !== "validation" ||
    !/only update draft/i.test(error.upstreamMessage ?? "")
  ) {
    return error;
  }
  return new SevdeskError({
    kind: "validation",
    message:
      `sevDesk refused to change voucher ${String(voucherId)}: it is no longer a draft (it was ` +
      "finalized after the preview). Nothing was changed. If the change is still needed, reset " +
      'it to draft first with sevdesk_voucher_reset (to "draft").',
    ...(error.status === undefined ? {} : { status: error.status }),
    ...(error.upstreamMessage === undefined ? {} : { upstreamMessage: error.upstreamMessage }),
    // Our own sentence for a known refusal: shown instead of the generic advice.
    explained: true,
    cause: error,
  });
}

/**
 * The voucher id in a save answer. For an update or finalize the voucher is known, so an answer
 * without an id says so in update wording and names the voucher as written.
 */
function savedId(response: unknown, voucherId: number | undefined): number {
  try {
    return savedDocumentId(response, "voucher", "voucher");
  } catch (error) {
    if (voucherId === undefined || !(error instanceof SevdeskError)) throw error;
    throw new SevdeskError({
      kind: error.kind,
      message:
        `sevDesk accepted the save of voucher ${String(voucherId)}, but its answer did not name ` +
        "the voucher, so it could not be read back. Do not repeat the call; check the voucher " +
        "with sevdesk_voucher_get.",
      cause: error,
      completedWrites: [{ objectName: "Voucher", id: String(voucherId) }],
    });
  }
}

/**
 * A failed save after a successful upload: the uploaded temp file is not a record, so there is
 * nothing to clean up (no completed write), but the message says what happened. When the failure
 * leaves it open whether sevDesk saved (timeout, network, server error), it says so.
 */
function afterUpload(error: SevdeskError): SevdeskError {
  const unknownOutcome = ["timeout", "network", "server", "aborted"].includes(error.kind);
  return new SevdeskError({
    kind: error.kind,
    message:
      `${error.message} The receipt file had been uploaded to sevDesk's temporary file storage ` +
      "first; that upload is not a voucher or a document and needs no cleanup. " +
      (unknownOutcome
        ? "Whether the voucher itself was saved is unknown: check sevdesk_vouchers_list before " +
          "repeating the call."
        : "The voucher was not saved."),
    ...(error.status === undefined ? {} : { status: error.status }),
    ...(error.exceptionUuid === undefined ? {} : { exceptionUuid: error.exceptionUuid }),
    ...(error.upstreamMessage === undefined ? {} : { upstreamMessage: error.upstreamMessage }),
    ...(error.method === undefined ? {} : { method: error.method }),
    ...(error.path === undefined ? {} : { path: error.path }),
    // The message stays ours (the explanation plus the upload note), so it is still shown.
    ...(error.explained ? { explained: true } : {}),
    cause: error,
    completedWrites: error.completedWrites,
  });
}

/** Trusted notes about what the read-back shows (empty when everything matches). */
function readBackNotes(
  details: VoucherDetails,
  state: VoucherSaveState,
  lang: PreviewLanguage = "en",
): string[] {
  const notes: string[] = [];
  const de = lang === "de";
  const text = (en: string, german: string): string => (de ? german : en);
  const { voucher } = details;
  const gross = voucher.totals.gross?.amount;
  const currency = state.body.voucher.currency;
  if (voucher.currency !== currency) {
    notes.push(
      text(
        `sevDesk did not return ${currency} after saving ${currency === "EUR" ? "an" : "a"} ${currency} voucher. Check the currency and ` +
          "amounts with sevdesk_voucher_get before finalizing; do not repeat the conversion blindly.",
        `sevDesk hat nach dem Speichern eines ${currency}-Belegs nicht ${currency} zurückgegeben. Prüfe Währung und Beträge mit sevdesk_voucher_get vor dem Fertigstellen; wiederhole die Umstellung nicht ungeprüft.`,
      ),
    );
  }
  if (
    currency === "EUR" &&
    voucher.currency === "EUR" &&
    state.expected !== undefined &&
    gross !== undefined &&
    compare(gross, state.expected.gross) !== 0
  ) {
    notes.push(
      text(
        `sevDesk computed a gross total of ${gross} EUR; the preview expected ` +
          `${state.expected.gross} EUR. Check the positions and amountMode (gross/net) before ` +
          `finalizing.`,
        `sevDesk hat eine Bruttosumme von ${numberText(gross, lang)} EUR berechnet; erwartet waren ${numberText(state.expected.gross, lang)} EUR. Prüfe Positionen und amountMode vor dem Fertigstellen.`,
      ),
    );
  }
  if (currency !== "EUR" && state.expected !== undefined) {
    notes.push(
      ...foreignReadBackNotes(
        details,
        state.expected,
        {
          currency,
          exchangeRate: state.body.voucher.propertyExchangeRate,
          foreignCurrencyDeadline: state.body.voucher.propertyForeignCurrencyDeadline,
        },
        state.body.voucherPosSave?.length ?? 0,
        lang,
      ),
    );
  }
  if (voucher.status !== undefined && voucher.status.code !== state.expectStatus) {
    notes.push(
      text(
        `The voucher reads back with status ${String(voucher.status.code)} ` +
          `(${voucher.status.label}), not ${String(state.expectStatus)}. Check it in sevDesk.`,
        `Der Beleg hat nach dem Speichern Status ${String(voucher.status.code)} statt ${String(state.expectStatus)}. Prüfe ihn in sevDesk.`,
      ),
    );
  }
  if (state.keepsDocument === true && voucher.hasDocument !== true) {
    notes.push(
      text(
        "The voucher had a receipt file attached before this call, and sevDesk's answer after the " +
          "save does not show it anymore. Check the voucher in sevDesk and attach the receipt " +
          "again if it is missing.",
        "Vor diesem Aufruf war eine Belegdatei angehängt; nach dem Speichern zeigt sevDesk sie nicht mehr an. Prüfe den Beleg und hänge die fehlende Datei erneut an.",
      ),
    );
  }
  if (state.file !== undefined) {
    if (voucher.hasDocument === false) {
      notes.push(
        text(
          "sevDesk reports no attached file although the receipt was uploaded and sent as the " +
            "voucher's filename. Check the voucher in sevDesk and attach the receipt there.",
          "sevDesk meldet keine angehängte Datei, obwohl die Belegdatei hochgeladen und übergeben wurde. Prüfe den Beleg und hänge die Datei dort an.",
        ),
      );
    } else if (voucher.hasDocument === undefined) {
      notes.push(
        text(
          "sevDesk's answer does not say whether the receipt file is attached (spec/deviations.md " +
            "D-044); check the voucher in sevDesk once.",
          "sevDesk meldet nicht, ob eine Belegdatei angehängt ist (D-044). Prüfe den Beleg in sevDesk.",
        ),
      );
    }
  }
  if (!details.positionsComplete) {
    notes.push(
      text(
        "sevDesk has more positions than could be read back; positions is partial.",
        "sevDesk hat mehr Positionen, als ausgelesen werden konnten; positions ist unvollständig.",
      ),
    );
  }
  if (state.duplicateScanCut !== undefined) notes.push(state.duplicateScanCut[lang]);
  return notes;
}

// ---------------------------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------------------------

/** One position as sent: `net` and only the sum sevDesk reads with it. */
function positionPayload(position: VoucherPosition, mode: AmountMode): VoucherPositionPayload {
  const sum = exactJsonNumber(position.amount);
  return {
    objectName: "VoucherPos",
    mapAll: true,
    accountDatev: voucherRef(position.accountDatevId, "AccountDatev"),
    taxRate: position.taxRateNumber,
    net: mode === "net",
    ...(mode === "net" ? { sumNet: sum } : { sumGross: sum }),
    ...(position.comment === undefined ? {} : { comment: position.comment }),
    isAsset: position.isAsset,
  };
}

/** Warnings for a stored rule kept by an update although it does not fit. */
function keptRuleWarnings(
  rule: TaxRule,
  kind: VoucherKind,
  regime: TaxRegime | undefined,
  lang: PreviewLanguage = "en",
): string[] {
  const warnings: string[] = [];
  if (!voucherRuleScope(kind).allowedRuleIds.includes(rule.id)) {
    warnings.push(
      lang === "de"
        ? `Der Entwurf behält Steuerregel ${String(rule.id)} (${rule.nameDe}), die nicht für ${kind === "expense" ? "Ausgaben" : "Einnahmen"} gilt. Korrigiere sie vor dem Fertigstellen mit taxRuleId.`
        : `The draft keeps tax rule ${String(rule.id)} (${rule.nameDe}), which is not a rule for ` +
            `${kind} vouchers; pass taxRuleId to fix it before finalizing.`,
    );
  } else if (regime !== undefined && !rule.regimes.includes(regime)) {
    warnings.push(
      lang === "de"
        ? `Der Entwurf behält Steuerregel ${String(rule.id)} (${rule.nameDe}), die nicht zur Umsatzsteuerregelung dieses Kontos passt: sevDesk verweigert die Buchung. Korrigiere sie mit taxRuleId.`
        : `The draft keeps tax rule ${String(rule.id)} (${rule.nameDe}), which does not fit this ` +
            "account's VAT regulation: sevDesk will refuse to book it. Pass taxRuleId to fix it.",
    );
  }
  if (rule.notSupportedFor?.includes("vouchers") === true) {
    warnings.push(
      lang === "de"
        ? `Steuerregel ${String(rule.id)} wird für Belege nicht unterstützt; korrigiere sie mit taxRuleId.`
        : `Tax rule ${String(rule.id)} is not supported for vouchers; pass taxRuleId to fix it.`,
    );
  }
  return warnings;
}

function positionFacts(
  positions: readonly VoucherPosition[],
  mode: AmountMode,
  labels: ReadonlyMap<number, string>,
  lang: PreviewLanguage = "en",
  currency = "EUR",
): PreviewFact[] {
  return positions.map((position, index) => {
    const amounts = voucherPositionAmounts(position, mode);
    const comment = position.comment === undefined ? "" : `; ${position.comment}`;
    const asset = position.isAsset ? " (Anlagegut)" : "";
    return fact(
      `Position ${String(index + 1)}`,
      `${labels.get(position.accountDatevId) ?? `${lang === "de" ? "Konto" : "account"} ${String(position.accountDatevId)}`}: ` +
        `${moneyText(format(position.amount, 2), currency, lang)} ${lang === "de" ? (mode === "net" ? "netto" : "brutto") : mode}, ${numberText(position.taxRate, lang)} % ${lang === "de" ? "USt." : "VAT"} → ` +
        `${lang === "de" ? "netto" : "net"} ${numberText(amounts.net, lang)}, ${lang === "de" ? "USt." : "tax"} ${numberText(amounts.tax, lang)}, ${lang === "de" ? "brutto" : "gross"} ${numberText(amounts.gross, lang)}${asset}${comment}`,
    );
  });
}

/** Refuses both supplier fields together, and (on create) neither. */
function checkSupplierArgs(
  supplierId: number | undefined,
  supplierName: string | undefined,
  required: boolean,
): void {
  if (supplierId !== undefined && supplierName !== undefined) {
    refuse("Pass either supplierId (a contact) or supplierName (text), not both.");
  }
  if (required && supplierId === undefined && supplierName === undefined) {
    refuse(
      "Name the supplier (Lieferant; the customer of a revenue voucher): supplierId from " +
        "sevdesk_contacts_search, or supplierName as text.",
    );
  }
}

function deadlineWarnings(
  date: string,
  deadline: string | undefined,
  lang: PreviewLanguage = "en",
): string[] {
  return deadline !== undefined && deadline < date
    ? [
        lang === "de"
          ? `Die Fälligkeit ${dateText(deadline, lang)} liegt vor dem Belegdatum ${dateText(date, lang)}.`
          : `The payment deadline ${deadline} is before the voucher date ${date}.`,
      ]
    : [];
}
