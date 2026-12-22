/**
 * What `pnpm fixtures:record` records: one read endpoint per fixture we have (`mirrors`) or need
 * for the write tools, in dependency order (lists first; they supply the ids of the by-id reads).
 *
 * Every committed fixture of a read (its provenance `ref` names a GET) has its endpoint recorded
 * here, is mirrored explicitly, or is listed in {@link NOT_RECORDED} with a reason;
 * `test/unit/scripts/record-fixtures.test.ts` enforces that, so a fixture of a new endpoint cannot
 * be forgotten. Responses of writes (POST/PUT) cannot be recorded read-only: `pnpm probe
 * --allow-writes` captures their shapes as scrubbed evidence.
 *
 * Only GETs, and no endpoint with side effects: PDFs are fetched with `preventSendBy=true` (the
 * client forces it anyway) and only for documents that are no longer drafts, until the probe has
 * confirmed that a preview leaves a 2.0 draft untouched. The DATEV export job and its
 * `/Progress/*` and `/ExportJob/*` reads are never recorded (the job is a side effect; the probe
 * `write-export-datev-csv` captures their shapes), nor are the raw CSV exports (not JSON).
 */
import type { QueryValue } from "../../src/sevdesk/types.js";
import type { ScrubMode } from "./scrub.js";

/** Ids learned from list responses and used by later by-id reads. */
export type IdSlot =
  | "contact"
  | "personContact"
  | "invoice"
  | "invoiceFinal"
  | "creditNote"
  | "creditNoteFinal"
  | "order"
  | "orderFinal"
  | "voucher"
  | "checkAccount"
  | "transaction"
  | "part";

export type Ids = Partial<Record<IdSlot, number>>;

export interface RecordEntry {
  /** Output path below the session folder, e.g. `invoices/invoice-by-id.json`. */
  readonly file: string;
  /** Committed fixtures (below `test/fixtures/`) this recording replaces or cross-checks. */
  readonly mirrors: readonly string[];
  /** Path template; `{invoice}` etc. are replaced with ids from earlier entries. */
  readonly path: string;
  /** Query; string values may contain the same placeholders. */
  readonly query?: Readonly<Record<string, Exclude<QueryValue, undefined>>>;
  /** A collection: `limit`, `offset=0` and `countAll=true` are added (a recorded single page). */
  readonly list?: boolean;
  /** Rows of this list instead of `--limit` (system lists are recorded whole). */
  readonly limit?: number;
  /** `reference` for system lists that may stay verbatim. Default `full`. */
  readonly mode?: ScrubMode;
  /** Ids this entry needs; it is skipped (with the reason) when one is missing. */
  readonly requires?: readonly IdSlot[];
  /** Ids this entry's response provides. */
  readonly collect?: (objects: unknown) => Ids;
  /** Short, trusted remark stored in `_provenance.note`. */
  readonly note?: string;
}

/** Committed fixtures that are deliberately not recorded, with the reason. */
export const NOT_RECORDED: Readonly<Record<string, string>> = {
  "contacts/contact-empty.json":
    "Synthetic: an empty GET-by-id answer. The probe records what sevDesk really returns for an unknown id.",
  "contacts/contacts-page.json":
    "Covered by contacts/contacts-list.json, which is recorded as a single page with total.",
  "meta/bookkeeping-system-version-1.json":
    "Needs an Update 1.0 account; a new trial account is on 2.0.",
  "meta/tax-sets-austria.json":
    "Needs an Austrian 1.0 account (chart skrAt) with its reverse-charge tax set; a new trial account is German. Shape recorded read only on an Austrian account, ids fake, two rows illustrative (see its provenance).",
  "exports/datev-download-info.json":
    "DATEV job answer (GET /ExportJob/jobDownloadInfo): only exists after a job was started, which is a write; shape from the M4 probe, fake values.",
  "exports/datev-progress-done.json":
    "DATEV job progress (GET /Progress/getProgress): only exists after a job was started; shape from the M4 probe.",
  "exports/datev-progress-hash.json":
    "DATEV job progress hash (GET /Progress/generateDownloadHash): only exists after a job was started; shape from the M4 probe.",
  "exports/datev-progress-running.json":
    "DATEV job progress while running (GET /Progress/getProgress): transient, cannot be recorded on demand; shape from the M4 probe.",
};

type Row = Readonly<Record<string, unknown>>;

/** The rows of a list response's `objects` (an array, or a single object as an array of one). */
export function rowsOf(objects: unknown): Row[] {
  const items = Array.isArray(objects) ? objects : [objects];
  return items.filter((item): item is Row => typeof item === "object" && item !== null);
}

/** The id of the first row matching `predicate`, as a number; `undefined` when none matches. */
export function firstId(
  objects: unknown,
  predicate: (row: Row) => boolean = () => true,
): number | undefined {
  for (const row of rowsOf(objects)) {
    if (!predicate(row)) continue;
    const id = Number(row["id"]);
    if (Number.isSafeInteger(id) && id > 0) return id;
  }
  return undefined;
}

const isDraft = (row: Row): boolean => String(row["status"]) === "100";
const isPerson = (row: Row): boolean =>
  (typeof row["surename"] === "string" && row["surename"] !== "") ||
  (typeof row["familyname"] === "string" && row["familyname"] !== "");

function ids(entries: Partial<Record<IdSlot, number | undefined>>): Ids {
  return Object.fromEntries(Object.entries(entries).filter(([, id]) => id !== undefined));
}

/**
 * An endpoint without ids, for comparing fixtures with the plan: `/api/v1` and the query are
 * dropped, id segments and placeholders become `{}`, and a trailing id is dropped, so a by-id
 * read counts as its collection (`/Invoice/{invoice}` → `/Invoice`, `/Invoice/{id}/getPdf` →
 * `/Invoice/{}/getPdf`).
 */
export function endpointKey(path: string): string {
  return (path.replace(/^\/api\/v1(?=\/)/, "").split("?")[0] ?? "")
    .split("/")
    .map((segment) => (/^\{.*\}$|^\d+$/.test(segment) ? "{}" : segment))
    .join("/")
    .replace(/\/\{\}$/, "");
}

/** Placeholders in a path or query value, e.g. `{invoice}`. */
const PLACEHOLDER = /\{([A-Za-z]+)\}/g;

/** The entry's path and query with ids filled in, or the first missing slot. */
export function resolveEntry(
  entry: RecordEntry,
  known: Ids,
):
  | {
      readonly ok: true;
      readonly path: string;
      readonly query: Readonly<Record<string, Exclude<QueryValue, undefined>>>;
    }
  | { readonly ok: false; readonly missing: IdSlot } {
  for (const slot of entry.requires ?? []) {
    if (known[slot] === undefined) return { ok: false, missing: slot };
  }
  const fill = (text: string): string =>
    text.replace(PLACEHOLDER, (_match, slot: string) => String(known[slot as IdSlot] ?? ""));
  const query: Record<string, Exclude<QueryValue, undefined>> = {};
  for (const [key, value] of Object.entries(entry.query ?? {})) {
    query[key] = typeof value === "string" ? fill(value) : value;
  }
  return { ok: true, path: fill(entry.path), query };
}

/** Human-readable request line for logs and provenance, e.g. `GET /Invoice/{invoice}?embed=contact`. */
export function describeEntry(entry: RecordEntry): string {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(entry.query ?? {})) {
    query.append(key, typeof value === "boolean" ? (value ? "1" : "0") : String(value));
  }
  if (entry.list === true) query.append("limit", "<n>");
  const search = query
    .toString()
    .replace(/%5B/g, "[")
    .replace(/%5D/g, "]")
    .replace(/%7B/g, "{")
    .replace(/%7D/g, "}")
    .replace(/%3C|%3E/g, "");
  return `GET ${entry.path}${search === "" ? "" : `?${search}`}`;
}

/** The recording plan, in dependency order. `today` (YYYY-MM-DD) is used for balance reads. */
export function recordPlan(today: string): readonly RecordEntry[] {
  return [
    // --- meta (system reference data stays verbatim) ---------------------------------------
    {
      file: "meta/bookkeeping-system-version.json",
      mirrors: ["meta/bookkeeping-system-version.json"],
      path: "/Tools/bookkeepingSystemVersion",
      mode: "reference",
    },
    {
      file: "meta/tax-rules.json",
      mirrors: ["meta/tax-rules.json"],
      path: "/TaxRule",
      list: true,
      limit: 1000,
      mode: "reference",
    },
    {
      file: "meta/units.json",
      mirrors: ["meta/units.json"],
      path: "/Unity",
      list: true,
      limit: 1000,
      mode: "reference",
    },
    {
      file: "meta/categories.json",
      mirrors: ["meta/categories.json"],
      path: "/Category",
      list: true,
      limit: 1000,
      mode: "reference",
    },
    {
      file: "meta/communication-way-keys.json",
      mirrors: ["meta/communication-way-keys.json"],
      path: "/CommunicationWayKey",
      list: true,
      limit: 1000,
      mode: "reference",
    },
    {
      file: "meta/static-countries.json",
      mirrors: ["meta/static-countries.json"],
      path: "/StaticCountry",
      list: true,
      limit: 1000,
      mode: "reference",
    },
    {
      file: "meta/payment-methods.json",
      mirrors: ["meta/payment-methods.json"],
      path: "/PaymentMethod",
      list: true,
      limit: 1000,
      mode: "reference",
    },
    {
      file: "meta/sev-users.json",
      mirrors: ["meta/sev-users.json"],
      path: "/SevUser",
      list: true,
    },
    {
      file: "meta/account-datev.json",
      mirrors: [],
      path: "/AccountDatev",
      list: true,
      limit: 100,
      mode: "reference",
      note: "Needed for booking accounts (Update 2.0); undocumented endpoint (D-024).",
    },
    {
      file: "meta/receipt-guidance-all.json",
      mirrors: [],
      path: "/ReceiptGuidance/forAllAccounts",
      mode: "reference",
      note: "Needed for ReceiptGuidance validation of tax rule x account x rate.",
    },
    {
      file: "meta/sev-client.json",
      mirrors: [],
      path: "/SevClient",
      note:
        "Account settings: taxation regime (smallSettlement), chart of accounts and the DATEV " +
        "export configuration (D-067); undocumented GET (D-024).",
    },

    // --- advanced: the undocumented reads sevdesk_api_get names (D-024) ---------------------
    {
      file: "advanced/text-templates.json",
      mirrors: ["advanced/text-templates.json"],
      path: "/TextTemplate",
      list: true,
      note: "Head and foot texts; undocumented GET (D-024), read through sevdesk_api_get.",
    },
    {
      file: "advanced/part-unities.json",
      mirrors: ["advanced/part-unities.json"],
      path: "/PartUnity",
      list: true,
      note: "Alternative units of parts; undocumented GET (D-024), read through sevdesk_api_get.",
    },
    {
      file: "advanced/documents.json",
      mirrors: ["advanced/documents.json"],
      path: "/Document",
      list: true,
      note: "Attached documents (metadata); undocumented GET (D-024), read through sevdesk_api_get.",
    },

    // --- contacts -------------------------------------------------------------------------
    {
      file: "contacts/contacts-list.json",
      mirrors: ["contacts/contacts-list.json", "contacts/contacts-page.json"],
      path: "/Contact",
      query: { depth: 1 },
      list: true,
      collect: (objects) =>
        ids({
          contact: firstId(objects, (row) => !isPerson(row)),
          personContact: firstId(objects, isPerson),
        }),
    },
    {
      file: "contacts/contact-by-id.json",
      mirrors: ["contacts/contact-1001.json"],
      path: "/Contact/{contact}",
      requires: ["contact"],
      note: "An organisation.",
    },
    {
      file: "contacts/person-by-id.json",
      mirrors: ["contacts/contact-1002.json"],
      path: "/Contact/{personContact}",
      requires: ["personContact"],
      note: "A person.",
    },
    {
      file: "contacts/contact-addresses.json",
      mirrors: ["contacts/contact-addresses-1001.json"],
      path: "/ContactAddress",
      query: { "contact[id]": "{contact}", "contact[objectName]": "Contact" },
      list: true,
      requires: ["contact"],
    },
    {
      file: "contacts/contact-addresses-unfiltered.json",
      mirrors: ["contacts/contact-addresses-unfiltered.json"],
      path: "/ContactAddress",
      list: true,
      note: "Without contact filter, to compare with the filtered read (D-032).",
    },
    {
      file: "contacts/communication-ways.json",
      mirrors: ["contacts/communication-ways-1001.json"],
      path: "/CommunicationWay",
      query: { "contact[id]": "{contact}", "contact[objectName]": "Contact" },
      list: true,
      requires: ["contact"],
    },
    {
      file: "contacts/next-customer-number.json",
      mirrors: ["contacts/next-customer-number.json"],
      path: "/Contact/Factory/getNextCustomerNumber",
    },

    // --- invoices -------------------------------------------------------------------------
    {
      file: "invoices/invoices-list.json",
      mirrors: ["invoices/invoices-list.json"],
      path: "/Invoice",
      query: { embed: "contact" },
      list: true,
      collect: (objects) =>
        ids({
          invoice: firstId(objects),
          invoiceFinal: firstId(objects, (row) => !isDraft(row)),
        }),
    },
    {
      file: "invoices/invoice-by-id.json",
      mirrors: ["invoices/invoice-1001.json"],
      path: "/Invoice/{invoice}",
      query: { embed: "contact" },
      requires: ["invoice"],
    },
    {
      file: "invoices/invoice-positions.json",
      mirrors: ["invoices/invoice-positions-1001.json"],
      path: "/InvoicePos",
      query: { "invoice[id]": "{invoice}", "invoice[objectName]": "Invoice" },
      list: true,
      requires: ["invoice"],
    },
    {
      file: "invoices/invoice-positions-unfiltered.json",
      mirrors: ["invoices/invoice-positions-unfiltered.json"],
      path: "/InvoicePos",
      list: true,
      note: "Without invoice filter, to compare with the filtered read (D-035).",
    },

    // --- credit notes ---------------------------------------------------------------------
    {
      file: "credit-notes/credit-notes-list.json",
      mirrors: ["credit-notes/credit-notes-list.json"],
      path: "/CreditNote",
      query: { embed: "contact" },
      list: true,
      collect: (objects) =>
        ids({
          creditNote: firstId(objects),
          creditNoteFinal: firstId(objects, (row) => !isDraft(row)),
        }),
    },
    {
      file: "credit-notes/credit-note-by-id.json",
      // drafts/credit-note-2201.json: its ref names no endpoint, so it is mirrored explicitly.
      mirrors: ["credit-notes/credit-note-2001.json", "drafts/credit-note-2201.json"],
      path: "/CreditNote/{creditNote}",
      query: { embed: "contact" },
      requires: ["creditNote"],
    },
    {
      file: "credit-notes/credit-note-positions.json",
      mirrors: ["credit-notes/credit-note-positions-2001.json"],
      path: "/CreditNotePos",
      query: { "creditNote[id]": "{creditNote}", "creditNote[objectName]": "CreditNote" },
      list: true,
      requires: ["creditNote"],
    },

    // --- orders ---------------------------------------------------------------------------
    {
      file: "orders/orders-list.json",
      mirrors: ["orders/orders-list.json"],
      path: "/Order",
      query: { embed: "contact" },
      list: true,
      collect: (objects) =>
        ids({ order: firstId(objects), orderFinal: firstId(objects, (row) => !isDraft(row)) }),
    },
    {
      file: "orders/order-by-id.json",
      mirrors: ["orders/order-3002.json"],
      path: "/Order/{order}",
      query: { embed: "contact" },
      requires: ["order"],
    },
    {
      file: "orders/order-positions.json",
      mirrors: ["orders/order-positions-3002.json"],
      path: "/OrderPos",
      query: { "order[id]": "{order}", "order[objectName]": "Order" },
      list: true,
      requires: ["order"],
    },
    {
      file: "orders/order-related.json",
      mirrors: ["orders/order-related-3002.json"],
      path: "/Order/{order}/getRelatedObjects",
      query: { includeItself: 0 },
      requires: ["order"],
      note: "Shape on Update 2.0 (D-036 was observed on 1.0).",
    },

    // --- order discounts, recurring templates, layouts (issues #89, #91, #94) --------------
    {
      file: "orders/order-discounts.json",
      mirrors: [],
      path: "/Order/{order}/getDiscounts",
      list: true,
      requires: ["order"],
      note: "Document-level discounts of an order (#89, #94); empty unless the order has one.",
    },
    {
      file: "invoices/recurring-templates.json",
      mirrors: [],
      path: "/Invoice",
      query: { showWkr: "all" },
      list: true,
      note: "Recurring invoice templates (WKR) with their schedule fields (D-014, D-049, #91).",
    },
    {
      file: "layouts/letterpapers.json",
      mirrors: [],
      path: "/DocServer/getLetterpapersWithThumb",
      note: "Letterheads for changeParameter (#94); the scrubber replaces PDFs and thumbnails.",
    },
    // GET /DocServer/getTemplatesWithThumb is not recorded: 147 stock templates with their HTML
    // and thumbnails came to 3.2 MB even scrubbed; spec/deviations.md D-114 describes the shape.

    // --- document files (non-drafts only) -------------------------------------------------
    {
      file: "documents/invoice-pdf.json",
      mirrors: ["documents/invoice-pdf.json"],
      path: "/Invoice/{invoiceFinal}/getPdf",
      query: { preventSendBy: "true" },
      requires: ["invoiceFinal"],
      note: "Preview of a non-draft invoice; content replaced by a fake PDF.",
    },
    {
      file: "documents/credit-note-pdf.json",
      mirrors: ["documents/credit-note-pdf.json"],
      path: "/CreditNote/{creditNoteFinal}/getPdf",
      query: { preventSendBy: "true" },
      requires: ["creditNoteFinal"],
      note: "Preview of a non-draft credit note; content replaced by a fake PDF.",
    },
    {
      file: "documents/order-pdf.json",
      mirrors: ["documents/order-pdf.json"],
      path: "/Order/{orderFinal}/getPdf",
      query: { preventSendBy: "true" },
      requires: ["orderFinal"],
      note: "Preview of a non-draft order; content replaced by a fake PDF.",
    },
    {
      file: "documents/invoice-xml.json",
      mirrors: ["documents/invoice-xml.json"],
      path: "/Invoice/{invoiceFinal}/getXml",
      requires: ["invoiceFinal"],
      note: "Only e-invoices have XML (D-033); the body is reduced to its root element.",
    },

    // --- vouchers -------------------------------------------------------------------------
    {
      file: "vouchers/vouchers-list.json",
      mirrors: ["vouchers/vouchers-list.json"],
      path: "/Voucher",
      list: true,
      collect: (objects) => ids({ voucher: firstId(objects) }),
    },
    {
      file: "vouchers/voucher-by-id.json",
      mirrors: ["vouchers/voucher-2001.json", "vouchers/voucher-2002.json"],
      path: "/Voucher/{voucher}",
      requires: ["voucher"],
      note: "Shows whether GET by id carries `document` (D-044).",
    },
    {
      file: "vouchers/voucher-positions.json",
      mirrors: ["vouchers/voucher-positions-2001.json", "vouchers/voucher-positions-2002.json"],
      path: "/VoucherPos",
      query: { "voucher[id]": "{voucher}", "voucher[objectName]": "Voucher" },
      list: true,
      requires: ["voucher"],
      note: "Shows whether 2.0 positions carry accountDatev or accountingType (D-045).",
    },
    {
      file: "vouchers/voucher-positions-embed-account.json",
      mirrors: [],
      path: "/VoucherPos",
      query: {
        "voucher[id]": "{voucher}",
        "voucher[objectName]": "Voucher",
        embed: "accountDatev",
      },
      list: true,
      requires: ["voucher"],
      note: "Whether embed=accountDatev expands the booking account (number, name) per position.",
    },

    // --- banking --------------------------------------------------------------------------
    {
      file: "banking/check-accounts.json",
      mirrors: ["banking/check-accounts.json"],
      path: "/CheckAccount",
      list: true,
      collect: (objects) => ids({ checkAccount: firstId(objects) }),
    },
    {
      file: "banking/balance.json",
      mirrors: ["banking/balance-4001.json"],
      path: "/CheckAccount/{checkAccount}/getBalanceAtDate",
      query: { date: today },
      requires: ["checkAccount"],
    },
    {
      file: "banking/transactions-list.json",
      mirrors: ["banking/transactions-list.json"],
      path: "/CheckAccountTransaction",
      list: true,
      // A transaction that is assigned (200/400) has log entries; else any transaction.
      collect: (objects) =>
        ids({
          transaction:
            firstId(objects, (row) => String(row["status"]) !== "100") ?? firstId(objects),
        }),
    },
    {
      file: "banking/transaction-by-id.json",
      mirrors: [],
      path: "/CheckAccountTransaction/{transaction}",
      requires: ["transaction"],
      note: "GET by id of one transaction (sevdesk_transaction_get).",
    },
    {
      file: "banking/transaction-log.json",
      mirrors: [],
      path: "/CheckAccountTransactionLog",
      query: {
        "checkAccountTransaction[id]": "{transaction}",
        "checkAccountTransaction[objectName]": "CheckAccountTransaction",
      },
      list: true,
      requires: ["transaction"],
      note: "Assignments of one transaction: amountPaid per entry (D-057); undocumented endpoint.",
    },
    {
      file: "banking/transaction-log-unfiltered.json",
      mirrors: [],
      path: "/CheckAccountTransactionLog",
      list: true,
      note: "Without filter: the log entries of the whole account (D-057, paging).",
    },
    // Gap probes (#88): the rules that mark transactions private. The ZIP exports (#95) are not
    // recorded: they may change documents and answer files, not JSON records.
    {
      file: "banking/private-transaction-rules.json",
      mirrors: [],
      path: "/PrivateTransactionRule",
      list: true,
      note: "Rules for marking transactions private (empty unless a rule exists; the probe deletes its own).",
    },

    // --- parts ----------------------------------------------------------------------------
    {
      file: "parts/parts-list.json",
      mirrors: ["parts/parts-list.json"],
      path: "/Part",
      list: true,
      collect: (objects) => ids({ part: firstId(objects) }),
    },
    {
      file: "parts/part-by-id.json",
      mirrors: ["parts/part-6001.json", "parts/part-6002.json"],
      path: "/Part/{part}",
      requires: ["part"],
    },
    {
      file: "parts/part-stock.json",
      mirrors: ["parts/part-stock-6002.json"],
      path: "/Part/{part}/getStock",
      requires: ["part"],
    },

    // --- tags, cost centres, custom contact fields (#86, #87) ------------------------------
    {
      file: "tags/tags-list.json",
      mirrors: [],
      path: "/Tag",
      list: true,
      note: "Tags of documents (#87): whether a row carries a usage count; probe read-tag-lists.",
    },
    {
      file: "tags/tag-relations.json",
      mirrors: [],
      path: "/TagRelation",
      list: true,
      note: "Which document each tag is on (#87): tag and object references.",
    },
    {
      file: "cost-centres/cost-centres-list.json",
      mirrors: [],
      path: "/CostCentre",
      list: true,
      note: "Cost centres (#87); undocumented GET (D-024), probe read-cost-centre-list.",
    },
    {
      file: "contacts/custom-field-settings.json",
      mirrors: [],
      path: "/ContactCustomFieldSetting",
      list: true,
      note: "Custom contact field definitions (#86).",
    },
    {
      file: "contacts/custom-fields.json",
      mirrors: [],
      path: "/ContactCustomField",
      list: true,
      note: "Custom contact field values (#86): contact and setting references.",
    },
  ];
}
