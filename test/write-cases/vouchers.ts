import { copyFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { type AnyWriteToolDefinition, isWriteTool } from "../../src/tools/types.js";
import { VOUCHER_WRITE_TOOLS } from "../../src/tools/vouchers/write-tools.js";
import type { WriteToolCase } from "../helpers/write-cases.js";
import { accountRoute, accountRow, positionRoutes } from "../unit/tools/lifecycle/helpers.js";
import {
  CREATE_READ_ROUTES,
  draftRow,
  openVoucherRow,
  positionRow,
  positionsRoute,
  readBackRoutes,
  receiptFolder,
  recognisedPositionRow,
  recognisedRow,
  recognitionRoute,
  regularRoute,
  sameFileRoute,
  saveRoute,
  storedReceiptRow,
  uploadRoute,
  version2Route,
  voucherListRoute,
  voucherRoute,
  writeRoute,
} from "../unit/tools/vouchers/routes.js";

/** A KoSIT XRechnung sample (Apache-2.0): 314.86 EUR net at 7 %, gross 336.90 EUR. */
const KOSIT_SAMPLE = fileURLToPath(
  new URL("../fixtures/einvoice/kosit/01.01a-INVOICE_uncefact.xml", import.meta.url),
);

/** A shipped voucher write tool by name (fails loudly when it is missing). */
function tool(name: string): AnyWriteToolDefinition {
  const found = VOUCHER_WRITE_TOOLS.find((candidate) => candidate.name === name);
  if (found === undefined || !isWriteTool(found)) throw new Error(`no write tool ${name}`);
  return found;
}

const createArgs = {
  supplierId: 1001,
  number: "ER-2026-0815",
  date: "2026-11-02",
  positions: [{ accountDatevId: 4266, amount: "119.00", taxRate: 19 }],
};

/** The stored draft 2101 and what an update or finalize reads besides it. */
const draftRoutes = [
  voucherRoute(draftRow()),
  positionsRoute(2101, [positionRow()]),
  ...CREATE_READ_ROUTES,
  saveRoute(),
];

/** Open expense voucher 2001 (gross 298.10, nothing paid, not enshrined). */
const openVoucher = openVoucherRow({ enshrined: null });
const usd = {
  currency: "USD",
  sumNet: "90",
  sumTax: "17.1",
  sumGross: "107.1",
  sumNetForeignCurrency: "100",
  sumTaxForeignCurrency: "19",
  sumGrossForeignCurrency: "119",
};

/** Known-good cases of the M4 vouchers write tools (owned by the agent that ships the tools). */
export const VOUCHERS_CASES: readonly WriteToolCase[] = [
  {
    label: "create a USD draft voucher with an exact rate",
    tool: tool("sevdesk_voucher_create_draft"),
    args: { ...createArgs, currency: "USD", exchangeRate: "0.9" },
    routes: [...CREATE_READ_ROUTES, saveRoute(), ...readBackRoutes(draftRow(usd))],
    writes: [{ method: "POST", path: "/Voucher/Factory/saveVoucher" }],
  },
  {
    label: "create a USD draft voucher with an exchange-rate date",
    tool: tool("sevdesk_voucher_create_draft"),
    args: { ...createArgs, currency: "USD", foreignCurrencyDeadline: "2026-11-02" },
    routes: [...CREATE_READ_ROUTES, saveRoute(), ...readBackRoutes(draftRow(usd))],
    writes: [{ method: "POST", path: "/Voucher/Factory/saveVoucher" }],
  },
  {
    label: "change a USD draft exchange rate with replacement positions",
    tool: tool("sevdesk_voucher_update_draft"),
    args: { id: 2101, exchangeRate: "0.8", positions: createArgs.positions },
    routes: [
      voucherRoute(draftRow(usd)),
      positionsRoute(2101, [positionRow()]),
      ...CREATE_READ_ROUTES,
      saveRoute(),
    ],
    writes: [{ method: "POST", path: "/Voucher/Factory/saveVoucher" }],
  },
  {
    label: "change a USD draft exchange-rate date with replacement positions",
    tool: tool("sevdesk_voucher_update_draft"),
    args: { id: 2101, foreignCurrencyDeadline: "2026-11-12", positions: createArgs.positions },
    routes: [
      voucherRoute(draftRow(usd)),
      positionsRoute(2101, [positionRow()]),
      ...CREATE_READ_ROUTES,
      saveRoute(),
    ],
    writes: [{ method: "POST", path: "/Voucher/Factory/saveVoucher" }],
  },
  {
    label: "import a USD XRechnung with an exact rate",
    tool: tool("sevdesk_voucher_import_einvoice"),
    args: { file: "usd.xml", accountDatevId: 4266, exchangeRate: "0.9" },
    routes: [
      ...CREATE_READ_ROUTES,
      { path: "/Contact", response: { fixture: "contacts/contacts-list.json" } },
      uploadRoute,
      saveRoute(),
      ...readBackRoutes(
        draftRow({
          ...usd,
          sumNetForeignCurrency: "314.86",
          sumTaxForeignCurrency: "22.04",
          sumGrossForeignCurrency: "336.90",
          sumNet: "283.37",
          sumTax: "19.84",
          sumGross: "303.21",
        }),
      ),
    ],
    writes: [
      { method: "POST", path: "/Voucher/Factory/uploadTempFile" },
      { method: "POST", path: "/Voucher/Factory/saveVoucher" },
    ],
    setup: async () => {
      const dir = await mkdtemp(join(tmpdir(), "sevdesk-usd-einvoice-"));
      await writeFile(
        join(dir, "usd.xml"),
        (await readFile(KOSIT_SAMPLE, "utf8")).replaceAll("EUR", "USD"),
      );
      return { config: { fileDirs: [dir] }, undo: () => rm(dir, { recursive: true, force: true }) };
    },
  },
  {
    label: "create a draft voucher",
    tool: tool("sevdesk_voucher_create_draft"),
    args: createArgs,
    routes: [...CREATE_READ_ROUTES, saveRoute(), ...readBackRoutes()],
    writes: [{ method: "POST", path: "/Voucher/Factory/saveVoucher" }],
  },
  {
    label: "create a draft voucher with its receipt file",
    tool: tool("sevdesk_voucher_create_draft"),
    args: { ...createArgs, file: "Rechnung-0815.pdf" },
    routes: [...CREATE_READ_ROUTES, uploadRoute, saveRoute(), ...readBackRoutes()],
    writes: [
      { method: "POST", path: "/Voucher/Factory/uploadTempFile" },
      { method: "POST", path: "/Voucher/Factory/saveVoucher" },
    ],
    setup: async () => {
      const folder = await receiptFolder();
      return { config: { fileDirs: [folder.dir] }, undo: folder.undo };
    },
  },
  {
    label: "import an XRechnung as a draft voucher",
    tool: tool("sevdesk_voucher_import_einvoice"),
    args: { file: "xrechnung.xml", accountDatevId: 4266 },
    routes: [
      ...CREATE_READ_ROUTES,
      { path: "/Contact", response: { fixture: "contacts/contacts-list.json" } },
      uploadRoute,
      saveRoute(),
      ...readBackRoutes(),
    ],
    writes: [
      { method: "POST", path: "/Voucher/Factory/uploadTempFile" },
      { method: "POST", path: "/Voucher/Factory/saveVoucher" },
    ],
    setup: async () => {
      const dir = await mkdtemp(join(tmpdir(), "sevdesk-einvoice-"));
      await copyFile(KOSIT_SAMPLE, join(dir, "xrechnung.xml"));
      return {
        config: { fileDirs: [dir] },
        undo: () => rm(dir, { recursive: true, force: true }),
      };
    },
  },
  {
    // Recognised on the first read, so the registered tool (real timer) never waits here.
    label: "draft a voucher with sevDesk's receipt recognition",
    tool: tool("sevdesk_voucher_recognize_receipt"),
    args: { file: "Rechnung-0815.pdf" },
    routes: [
      version2Route,
      regularRoute,
      // The checksum check before the upload: one receipt without a checksum (D-100), no match.
      sameFileRoute([storedReceiptRow(null)]),
      recognitionRoute(),
      voucherRoute(recognisedRow()),
      positionsRoute(2301, [recognisedPositionRow()]),
      voucherListRoute([recognisedRow()]),
    ],
    writes: [{ method: "POST", path: "/Voucher/Factory/createVoucherFromFile" }],
    setup: async () => {
      const folder = await receiptFolder();
      return { config: { fileDirs: [folder.dir] }, undo: folder.undo };
    },
  },
  {
    label: "update a draft voucher",
    tool: tool("sevdesk_voucher_update_draft"),
    args: { id: 2101, number: "ER-2026-0816" },
    routes: draftRoutes,
    writes: [{ method: "POST", path: "/Voucher/Factory/saveVoucher" }],
  },
  {
    label: "update a voucher supplier named like a preview placeholder",
    tool: tool("sevdesk_voucher_update_draft"),
    args: { id: 2101, supplierName: "(unnamed)" },
    routes: [
      voucherRoute(draftRow({ supplier: null, supplierName: null })),
      positionsRoute(2101, [positionRow()]),
      ...CREATE_READ_ROUTES,
      saveRoute(),
    ],
    writes: [{ method: "POST", path: "/Voucher/Factory/saveVoucher" }],
  },
  {
    label: "convert a USD draft voucher to EUR",
    tool: tool("sevdesk_voucher_update_draft"),
    args: {
      id: 2101,
      currency: "EUR",
      amountMode: "net",
      number: "ER-EUR-0815",
      positions: [{ accountDatevId: 4266, amount: "50.01", taxRate: 19 }],
    },
    routes: [
      voucherRoute(
        draftRow({
          currency: "USD",
          sumNetForeignCurrency: "100.00",
          sumTaxForeignCurrency: "19.00",
          sumGrossForeignCurrency: "119.00",
        }),
      ),
      positionsRoute(2101, [positionRow()]),
      ...CREATE_READ_ROUTES,
      saveRoute(),
    ],
    writes: [{ method: "POST", path: "/Voucher/Factory/saveVoucher" }],
  },
  {
    label: "delete a draft voucher",
    tool: tool("sevdesk_voucher_delete_draft"),
    args: { id: 2101 },
    routes: [
      voucherRoute(draftRow()),
      writeRoute("DELETE", "/Voucher/2101", "voucher-delete.json"),
    ],
    writes: [{ method: "DELETE", path: "/Voucher/2101" }],
  },
  {
    label: "finalize a draft voucher",
    tool: tool("sevdesk_voucher_finalize"),
    args: { id: 2101 },
    routes: draftRoutes,
    writes: [{ method: "POST", path: "/Voucher/Factory/saveVoucher" }],
  },
  {
    label: "book the payment of an expense voucher",
    tool: tool("sevdesk_voucher_book_payment"),
    args: { id: 2001, amount: "298.10", date: "2026-11-02", checkAccountId: 4001 },
    routes: [
      voucherRoute(openVoucher),
      accountRoute(accountRow(4001)),
      writeRoute("PUT", "/Voucher/2001/bookAmount", "voucher-book-amount.json"),
    ],
    writes: [{ method: "PUT", path: "/Voucher/2001/bookAmount" }],
  },
  {
    label: "reset an open voucher to draft",
    tool: tool("sevdesk_voucher_reset"),
    args: { id: 2001, to: "draft" },
    routes: [
      voucherRoute(openVoucher),
      writeRoute("PUT", "/Voucher/2001/resetToDraft", "voucher-reset.json"),
    ],
    writes: [{ method: "PUT", path: "/Voucher/2001/resetToDraft" }],
  },
  {
    label: "enshrine an open voucher",
    tool: tool("sevdesk_voucher_enshrine"),
    args: { id: 2001 },
    routes: [
      voucherRoute(openVoucher),
      ...positionRoutes(),
      writeRoute("PUT", "/Voucher/2001/enshrine", "voucher-delete.json"),
    ],
    writes: [{ method: "PUT", path: "/Voucher/2001/enshrine" }],
  },
];
