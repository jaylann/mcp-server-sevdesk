/**
 * The finalize (draft 50 → open 100) and the delete of a draft voucher (Beleg).
 *
 * Finalize: sevDesk documents no finalize endpoint for vouchers; `resetToDraft`'s description
 * says "To change to higher status use /Voucher/Factory/saveVoucher" and `saveVoucher` takes
 * status 50 or 100; `PUT /Voucher/{id}` with `status: 100` answers 400 "You cannot change the
 * status this way. Use /Voucher/Factory/saveVoucher instead." (M4 probe, 2026-11-08). So
 * `saveVoucher` with `voucher.id`, `status: 100`, every stored field carried over and the
 * positions left alone (`voucherPosSave`/`voucherPosDelete` null) books the voucher (probe:
 * 50 → 100); built in {@link finalizeBody}. The HTTP client requires the commit tier
 * for a `saveVoucher` body whose status is not 50. The save itself runs through
 * `executeVoucherSave` (`voucher.ts`).
 *
 * Delete: `DELETE /Voucher/{voucherId}` is undocumented (spec/deviations.md D-024); the M4 probe
 * deleted a draft (GET then 404) and saw 409 "Voucher can only be deleted in status 50 but is
 * status 100" on an open one. Drafts only, refused locally first; a GET afterwards confirms it.
 */
import { canonicalJson, sha256Hex } from "../../safety/hashing.js";
import { SevdeskError } from "../../sevdesk/errors.js";
import { sevdeskPath } from "../../sevdesk/paths.js";
import type { SevdeskClient } from "../../sevdesk/types.js";
import { COST_CENTRE_UNREAD, costCentreFacts, showCostCentre } from "../cost-centres.js";
import type { CountryReadOptions } from "../country-codes.js";
import { type LifecycleDocument, readLifecycleDocument, statusOf } from "../lifecycle/documents.js";
import { documentFacts, documentTitle } from "../lifecycle/preview.js";
import {
  bothPreviews,
  dateText,
  inLanguage,
  type Phrase,
  phrase,
  type PreviewLanguage,
} from "../preview-text.js";
import type { TaxRule } from "../reference-data.js";
import type { VoucherDetailDto } from "../vouchers.js";
import { todayInBerlin } from "./fields.js";
import { strictBody } from "./payloads.js";
import { type DraftPreview, fact, type PreviewFact } from "./preview.js";
import { checkTaxRuleRegime, checkTaxRuleUseCase, regimeReason, taxRuleLabel } from "./tax.js";
import type { VoucherSavePlan } from "./voucher.js";
import {
  type AmountMode,
  assertUpdate2,
  checkVoucherAccounts,
  kindText,
  partyLabel,
  refuseAustrianVouchers,
  supplierText,
  type VoucherCallOptions,
  voucherRegime,
  voucherRuleScope,
} from "./voucher-checks.js";
import {
  carriedVoucher,
  checkDraft,
  loadStoredVoucher,
  nonBlank,
  storedAmountMode,
  storedPositionsFor,
  storedPositionText,
  storedRule,
  storedTotal,
  type StoredVoucher,
  type StoredVoucherPosition,
} from "./voucher-current.js";
import {
  type SaveVoucherBody,
  saveVoucherBodySchema,
  VOUCHER_DRAFT_STATUS,
  VOUCHER_OPEN_STATUS,
} from "./voucher-payload.js";

function refuse(message: string): never {
  throw new SevdeskError({ kind: "validation", message });
}

// ---------------------------------------------------------------------------------------------
// Finalize
// ---------------------------------------------------------------------------------------------

/** The fact labels and fixed values of the finalize preview, per language. */
const FINALIZE_TEXT = {
  en: {
    voucher: "Voucher (Beleg)",
    draft: "draft",
    open: "open",
    kind: "Kind",
    noNumber: "(none)",
    date: "Voucher date (Belegdatum)",
    noDate: "(none)",
    delivery: "Service date or period (Leistungsdatum)",
    deadline: "Payment deadline (Fälligkeit)",
    rule: "Tax rule (Steuerregel)",
    account: "account",
    asset: ", asset (Anlagegut)",
    total: "Total",
    receipt: "Receipt file (Belegdatei)",
    receiptYes: "attached (its content is not shown here)",
    receiptNo: "none attached",
  },
  de: {
    voucher: "Beleg",
    draft: "Entwurf",
    open: "offen",
    kind: "Art",
    noNumber: "(keine)",
    date: "Belegdatum",
    noDate: "(keins)",
    delivery: "Leistungsdatum oder -zeitraum",
    deadline: "Fälligkeit",
    rule: "Steuerregel",
    account: "Konto",
    asset: ", Anlagegut",
    total: "Summe",
    receipt: "Belegdatei",
    receiptYes: "angehängt (ihr Inhalt wird hier nicht gezeigt)",
    receiptNo: "keine angehängt",
  },
} as const;

/** The stored service date, or `from – until` when the period has an end; in `lang`'s notation. */
function servicePeriod(
  from: string | undefined,
  until: string | undefined,
  lang: PreviewLanguage,
): string | undefined {
  if (from !== undefined && (until === undefined || until === from)) return dateText(from, lang);
  if (until === undefined) return undefined;
  return `${from === undefined ? "?" : dateText(from, lang)} – ${dateText(until, lang)}`;
}

/**
 * One position of the finalize preview: account, amount and rate (short values, cleaned and
 * capped like every other fact), then the asset flag and the comment as stored. The comment is
 * not cut: it is free text a `write` tool sets, and the human approves all of it
 * (`displayPreview` removes invisible characters where the preview is shown).
 */
function positionFact(
  label: string,
  account: string,
  row: StoredVoucherPosition,
  mode: AmountMode,
  lang: PreviewLanguage,
): PreviewFact {
  const head = fact(
    label,
    `${account}: ${storedPositionText({ ...row, comment: undefined }, mode, lang)}`,
  ).value;
  const asset = row.isAsset === true ? FINALIZE_TEXT[lang].asset : "";
  const comment = nonBlank(row.comment)?.trim();
  return { label, value: `${head}${asset}${comment === undefined ? "" : `; ${comment}`}` };
}

/**
 * Prepares the finalize of a draft voucher (50 → open 100): the stored voucher must be a complete
 * Update 2.0 draft whose tax rule fits the account's regime and whose every position passes the
 * ReceiptGuidance check, since sevDesk refuses those only when booking.
 */
export async function prepareVoucherFinalize(
  client: SevdeskClient,
  voucherId: number,
  options: VoucherCallOptions,
): Promise<VoucherSavePlan & { readonly previewDe: DraftPreview; readonly binding: string }> {
  const { signal } = options;
  // The first request: no other advice helps on an account whose vouchers are not written.
  const account = await refuseAustrianVouchers(client, options);
  const stored = await loadStoredVoucher(client, voucherId, signal);
  const id = stored.record.id;
  if (stored.record.status === VOUCHER_OPEN_STATUS || stored.record.status > VOUCHER_OPEN_STATUS) {
    refuse(
      `Voucher ${String(id)} is already finalized (status ${String(stored.record.status)}); ` +
        "there is nothing to do. Book its payment with sevdesk_voucher_book_payment.",
    );
  }
  const kind = checkDraft(stored, "finalized");
  await assertUpdate2(client, signal, options.cacheOwner);
  if (stored.positions.length === 0) {
    refuse(
      `Voucher ${String(id)} has no positions. Add them with sevdesk_voucher_update_draft first.`,
    );
  }
  // D-080: a draft may lack the Belegnummer, but sevDesk refuses to book one without it.
  if (nonBlank(stored.record.description) === undefined) {
    refuse(
      `Voucher ${String(id)} has no Belegnummer, and sevDesk books no voucher without one. Set ` +
        "it with sevdesk_voucher_update_draft (number) first: the receipt's invoice or receipt " +
        "number, or your own reference if it has none.",
    );
  }
  const regime = await voucherRegime(client, options, account);
  const rule = storedRule(stored, "Set one with sevdesk_voucher_update_draft (taxRuleId) first.");
  const scope = voucherRuleScope(kind);
  if (!scope.allowedRuleIds.includes(rule.id)) {
    refuse(
      `Voucher ${String(id)} has tax rule ${String(rule.id)} (${rule.nameDe}), which is not a ` +
        `rule for ${kind} vouchers. Change it with sevdesk_voucher_update_draft (taxRuleId) first.`,
    );
  }
  checkTaxRuleRegime(
    rule,
    regime,
    scope,
    (bad, actual) =>
      `${regimeReason(bad, actual, "vouchers")} Change the tax rule of voucher ${String(id)} ` +
      "with sevdesk_voucher_update_draft (taxRuleId) first.",
  );
  checkTaxRuleUseCase(rule, "vouchers", "voucher");
  const kept = storedPositionsFor(stored, rule, regime);
  const date = stored.dates.voucherDate ?? todayInBerlin();
  const accounts = await checkVoucherAccounts(client, kind, rule, kept, date, options);
  // Display only (the id is in the bound record): the id alone, with a warning, when the list
  // cannot be read.
  const centre =
    stored.record.costCentre === undefined
      ? undefined
      : await showCostCentre(client, stored.record.costCentre.id, signal);

  const body = finalizeBody(stored, rule);
  const mode = storedAmountMode(stored.positions);
  const facts = (lang: PreviewLanguage): PreviewFact[] => {
    const t = FINALIZE_TEXT[lang];
    const period = servicePeriod(stored.dates.deliveryDate, stored.dates.deliveryDateUntil, lang);
    return [
      fact(t.voucher, `${String(id)}, ${t.draft}`),
      fact(t.kind, kindText(kind, lang)),
      fact(
        partyLabel(kind, lang),
        supplierText(nonBlank(stored.record.supplierName), stored.record.supplier?.id, lang),
      ),
      fact("Belegnummer", stored.record.description ?? t.noNumber),
      fact(
        t.date,
        stored.dates.voucherDate === undefined
          ? t.noDate
          : dateText(stored.dates.voucherDate, lang),
      ),
      // Everything else sevdesk_voucher_update_draft writes without confirmation is listed too
      // (review 2026-11, round 3): the service period, the payment deadline, the cost centre,
      // each position's asset flag and whole comment, and whether a receipt file is attached.
      // Dates sevDesk does not store are left out, so the preview changes only when the voucher
      // does.
      ...(period === undefined ? [] : [fact(t.delivery, period)]),
      ...(stored.dates.paymentDeadline === undefined
        ? []
        : [fact(t.deadline, dateText(stored.dates.paymentDeadline, lang))]),
      fact(t.rule, taxRuleLabel(rule)),
      ...costCentreFacts(centre?.centre, lang),
      ...stored.positions.map((row, index) =>
        positionFact(
          `Position ${String(index + 1)}`,
          (lang === "de" ? accounts.labelsDe : accounts.labels).get(row.accountDatev?.id ?? 0) ??
            t.account,
          row,
          mode,
          lang,
        ),
      ),
      fact(t.total, storedTotal(stored, lang)),
      ...(stored.hasDocument === undefined
        ? []
        : [fact(t.receipt, stored.hasDocument ? t.receiptYes : t.receiptNo)]),
      fact(
        "Status",
        `${t.draft} ${String(VOUCHER_DRAFT_STATUS)} → ${t.open} ${String(VOUCHER_OPEN_STATUS)}`,
      ),
    ];
  };
  const warnings: Phrase[] = [
    phrase(
      "Finalizing books the voucher (open 100): it counts in the books (EÜR, UStVA) from now " +
        "on and its payment can be booked (sevdesk_voucher_book_payment). While it is not " +
        "enshrined it can be reset to draft with sevdesk_voucher_reset.",
      "Das Fertigstellen verbucht den Beleg (offen 100): Er zählt ab jetzt in der Buchhaltung " +
        "(EÜR, UStVA), und seine Zahlung kann gebucht werden (sevdesk_voucher_book_payment). " +
        "Solange er nicht festgeschrieben ist, lässt er sich mit sevdesk_voucher_reset auf " +
        "Entwurf zurücksetzen.",
    ),
    ...(stored.hasDocument === false
      ? [
          phrase(
            "The voucher has no receipt file attached; GoBD expects the receipt with the " +
              "voucher.",
            "An diesem Beleg hängt keine Belegdatei; nach den GoBD gehört der Originalbeleg dazu.",
          ),
        ]
      : []),
    ...(regime === undefined
      ? [
          phrase(
            "The VAT regulation of this sevDesk account could not be read, so the tax rule " +
              "was not checked against it; sevDesk refuses to book a rule that does not fit.",
            "Die Umsatzsteuerregelung dieses sevDesk-Kontos konnte nicht gelesen werden, daher " +
              "wurde die Steuerregel nicht dagegen geprüft; eine unpassende Regel lehnt sevDesk " +
              "beim Buchen ab.",
          ),
        ]
      : []),
    ...accounts.warnings,
    ...(centre?.unread === true ? [COST_CENTRE_UNREAD] : []),
  ];
  return {
    ...bothPreviews((lang) => ({
      action:
        lang === "de"
          ? `Belegentwurf ${String(id)} fertigstellen (${kind === "expense" ? "Ausgabe" : "Einnahme"}, ` +
            `brutto ${storedTotal(stored, lang)}): Entwurf → offen, verbucht.`
          : `Finalize draft voucher ${String(id)} (${kind}, gross ${storedTotal(stored)}): ` +
            `draft → open, booked.`,
      facts: facts(lang),
      warnings: inLanguage(warnings, lang),
      irreversible: false,
    })),
    // The approval covers the exact save payload and the stored voucher, positions included: a
    // draft changed after the human was asked must be asked about again, also in what the
    // preview does not show, such as which file is attached (security review 2026-11, wave 2).
    binding: sha256Hex(canonicalJson({ body, record: stored.record, positions: stored.positions })),
    state: {
      body,
      voucherId: id,
      expectStatus: VOUCHER_OPEN_STATUS,
      recheckDraft: true,
      keepsDocument: stored.hasDocument === true,
    },
  };
}

/**
 * The body that finalizes a stored draft (see the module doc): every stored field carried over,
 * `status: 100`, positions untouched (`voucherPosSave`/`voucherPosDelete` null), no file.
 */
function finalizeBody(stored: StoredVoucher, rule: TaxRule): SaveVoucherBody {
  const record = stored.record;
  return strictBody(
    saveVoucherBodySchema,
    {
      voucher: carriedVoucher(stored, {
        status: VOUCHER_OPEN_STATUS,
        voucherDate: stored.dates.voucherDate ?? todayInBerlin(),
        supplierId: record.supplier?.id,
        supplierName: nonBlank(record.supplierName),
        description: nonBlank(record.description),
        paymentDeadline: stored.dates.paymentDeadline,
        deliveryDate: stored.dates.deliveryDate ?? stored.dates.voucherDate ?? todayInBerlin(),
        deliveryDateUntil: stored.dates.deliveryDateUntil,
        taxRuleId: rule.id,
      }),
      voucherPosSave: null,
      voucherPosDelete: null,
    },
    "voucher",
  );
}

// ---------------------------------------------------------------------------------------------
// Delete
// ---------------------------------------------------------------------------------------------

export interface VoucherDeletePlan {
  readonly preview: DraftPreview;
  /** The German preview, for the approval page (see `preview-text.ts`). */
  readonly previewDe: DraftPreview;
  readonly state: { readonly voucher: VoucherDetailDto };
}

/** Prepares deleting a draft voucher that is not enshrined (`DELETE /Voucher/{id}`). */
export async function prepareVoucherDelete(
  client: SevdeskClient,
  voucherId: number,
  options: CountryReadOptions,
): Promise<VoucherDeletePlan> {
  const { signal, cacheOwner } = options;
  let doc: LifecycleDocument<"voucher">;
  try {
    doc = await readLifecycleDocument(client, "voucher", voucherId, { signal, cacheOwner });
  } catch (error) {
    if (error instanceof SevdeskError && error.kind === "not_found") {
      refuse(`Voucher ${String(voucherId)} does not exist in sevDesk (or was deleted already).`);
    }
    throw error;
  }
  if (doc.enshrined) {
    refuse(
      `Voucher ${String(doc.id)} is enshrined (festgeschrieben) and can never be deleted (GoBD).`,
    );
  }
  if (doc.status !== statusOf(doc).draft) {
    refuse(
      `Voucher ${String(doc.id)} is not a draft (status ${String(doc.status)}, ` +
        `${doc.statusLabel}); only drafts are deleted here. A booked voucher stays in the ` +
        'books: reset it to draft first with sevdesk_voucher_reset (to "draft"), if that is ' +
        "really intended.",
    );
  }
  const warnings = [
    phrase(
      "The draft and all its positions are deleted from sevDesk; this cannot be undone.",
      "Der Entwurf und alle seine Positionen werden aus sevDesk gelöscht; das lässt sich nicht " +
        "rückgängig machen.",
    ),
  ];
  if (doc.dto.hasDocument === true) {
    warnings.push(
      phrase(
        "The voucher has an attached receipt file, and sevDesk deletes it with the draft " +
          "(recorded, D-100). If it is the only copy, save it first with " +
          "sevdesk_voucher_receipt_save.",
        "Am Beleg hängt eine Belegdatei, und sevDesk löscht sie mit dem Entwurf (beobachtet, " +
          "D-100). Ist sie die einzige Kopie, sichere sie vorher mit " +
          "sevdesk_voucher_receipt_save.",
      ),
    );
  }
  return {
    ...bothPreviews((lang) => ({
      action:
        lang === "de"
          ? `${documentTitle(doc, lang)} (Entwurf) aus sevDesk löschen.`
          : `Delete ${documentTitle(doc)} (draft) from sevDesk.`,
      facts: documentFacts(doc, lang),
      warnings: inLanguage(warnings, lang),
      irreversible: true,
    })),
    state: { voucher: doc.dto },
  };
}

/** Result of a delete: whether a read afterwards confirmed it. */
export interface VoucherDeleteResult {
  readonly deleted: boolean;
  readonly notes: readonly string[];
}

/** Sends `DELETE /Voucher/{id}` (never retried), then checks with a GET that it is gone. */
export async function executeVoucherDelete(
  client: SevdeskClient,
  voucherId: number,
  signal: AbortSignal | undefined,
): Promise<VoucherDeleteResult> {
  const withSignal = signal === undefined ? {} : { signal };
  try {
    await client.request({
      method: "DELETE",
      path: sevdeskPath("Voucher", voucherId),
      ...withSignal,
    });
  } catch (error) {
    if (error instanceof SevdeskError && error.status === 409) {
      throw new SevdeskError({
        kind: error.kind,
        status: 409,
        message:
          `sevDesk refused to delete voucher ${String(voucherId)}: only drafts (status 50) can ` +
          "be deleted, and it is no longer one (probably finalized in the meantime). Nothing was " +
          "deleted; check it with sevdesk_voucher_get.",
        ...(error.upstreamMessage === undefined ? {} : { upstreamMessage: error.upstreamMessage }),
        // Our own sentence for a known refusal: shown instead of the generic advice.
        explained: true,
        cause: error,
      });
    }
    throw error;
  }
  try {
    await client.request({ method: "GET", path: sevdeskPath("Voucher", voucherId), ...withSignal });
  } catch (error) {
    if (error instanceof SevdeskError && error.kind === "not_found") {
      return { deleted: true, notes: [] };
    }
    if (error instanceof SevdeskError) {
      throw new SevdeskError({
        kind: error.kind,
        message:
          `sevDesk accepted the deletion of voucher ${String(voucherId)}, but the check ` +
          `afterwards failed: ${error.message} Do not delete again; check with ` +
          "sevdesk_voucher_get.",
        cause: error,
        completedWrites: [{ objectName: "Voucher", id: String(voucherId) }],
      });
    }
    throw error;
  }
  return {
    deleted: false,
    notes: [
      `sevDesk accepted the deletion, but still returns voucher ${String(voucherId)}. Check it ` +
        "with sevdesk_voucher_get.",
    ],
  };
}
