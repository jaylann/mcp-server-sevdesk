/**
 * The file tools over HTTP with remote file transfer (`deployment.files`): registration, receipt
 * and e-invoice uploads (`upload:<id>` as `file`), and deliveries as download links. The local
 * folder behaviour is tested next to each tool; the transfer store and the file accesses in
 * `test/unit/safety/`.
 */
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

import type { Client } from "@modelcontextprotocol/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { VoucherSuggestion } from "../../../src/domain/drafts/voucher-import.js";
import type { ParsedEInvoice } from "../../../src/domain/einvoice/model.js";
import { money } from "../../../src/domain/money.js";
import { openBlobStore } from "../../../src/safety/blob-store.js";
import { remoteFileAccess } from "../../../src/safety/file-sources.js";
import { createTransferStore } from "../../../src/safety/transfer-store.js";
import { SevdeskError } from "../../../src/sevdesk/errors.js";
import { swapPresignedFetch } from "../../../src/sevdesk/export-download.js";
import { DOCUMENT_FILE_TOOLS } from "../../../src/tools/documents/index.js";
import { ALL_TOOLS } from "../../../src/tools/index.js";
import { selectTools } from "../../../src/tools/registry.js";
import { csvExportTool, datevExportTool } from "../../../src/tools/reports/export-tools.js";
import { voucherCreateDraftTool } from "../../../src/tools/vouchers/draft-create.js";
import { voucherUpdateDraftTool } from "../../../src/tools/vouchers/draft-update.js";
import { einvoiceParseTool } from "../../../src/tools/vouchers/einvoice-parse.js";
import { voucherImportEInvoiceTool } from "../../../src/tools/vouchers/import-einvoice.js";
import { voucherRecognizeReceiptTool } from "../../../src/tools/vouchers/recognize-receipt.js";
import { allEnabledConfig, TEST_TOKEN } from "../../helpers/config.js";
import { connectInProcess } from "../../helpers/connect.js";
import { type FakeRoute, FakeSevdeskClient, testContext } from "../../helpers/fake-client.js";
import {
  FILES_ORIGIN,
  filesConfig,
  filesOffDeployment,
  OWNER,
  useTransfer,
} from "../../helpers/transfer.js";
import { grantAuthInfo, resultData, resultSummary, resultText } from "../../helpers/write-flow.js";
import { executeWrite, prepareWrite } from "../../helpers/write-tools.js";
import { DATEV_ROUTES, DATEV_ZIP, zipFetch } from "../../write-cases/reports.js";
import {
  CREATE_READ_ROUTES,
  createdFromFileRow,
  draftRow,
  PDF_BYTES,
  positionsRoute,
  readBackRoutes,
  recognisedPositionRow,
  recognisedRow,
  recognitionRoute,
  regularRoute,
  saveRoute,
  uploadRoute,
  version2Route,
  voucherListRoute,
  voucherRoute,
} from "./vouchers/routes.js";

const openTransfer = useTransfer();
const clients: Client[] = [];
let restoreFetch: (() => void) | undefined;

afterEach(async () => {
  await Promise.all(clients.splice(0).map((client) => client.close()));
  restoreFetch?.();
  restoreFetch = undefined;
  vi.restoreAllMocks();
});

const FILE_TOOLS = [
  "sevdesk_csv_export",
  "sevdesk_datev_export",
  "sevdesk_document_save",
  "sevdesk_einvoice_parse",
  "sevdesk_upload_request",
  "sevdesk_uploads_list",
  "sevdesk_voucher_import_einvoice",
  "sevdesk_voucher_recognize_receipt",
];
const DRAFT_ARGS = {
  supplierId: 1001,
  number: "ER-2026-0815",
  date: "2026-11-02",
  positions: [{ accountDatevId: 4266, amount: "119.00", taxRate: 19 }],
};
const XRECHNUNG = fileURLToPath(
  new URL("../../fixtures/einvoice/kosit/01.01a-INVOICE_uncefact.xml", import.meta.url),
);
const CII = fileURLToPath(
  new URL("../../fixtures/einvoice/generated/cii-en16931-invoice.xml", import.meta.url),
);

function names(config: Parameters<typeof selectTools>[1]): string[] {
  return selectTools(ALL_TOOLS, config).map((tool) => tool.name);
}

function voucherClient(
  document: unknown = { id: "9001", objectName: "Document" },
  previousDocument: unknown = null,
): FakeSevdeskClient {
  const row = draftRow({ document: previousDocument });
  if (previousDocument === "unknown") delete row["document"];
  const fake = new FakeSevdeskClient([
    ...CREATE_READ_ROUTES,
    uploadRoute,
    saveRoute(),
    ...readBackRoutes(row),
  ]);
  const request = fake.request.bind(fake);
  fake.request = async (req) => {
    const result = await request(req);
    if (req.method === "POST" && req.path === "/Voucher/Factory/saveVoucher") {
      row["document"] = document;
      if (document === "unknown") delete row["document"];
    }
    return result;
  };
  return fake;
}

function planner(parsed: ParsedEInvoice): Promise<VoucherSuggestion> {
  return Promise.resolve({
    kind: "expense",
    counterparty: { name: parsed.seller.name },
    supplierCandidates: [],
    taxRuleId: 9,
    taxRuleReason: "VAT category S: input VAT deductible (rule 9).",
    positions: parsed.vatBreakdown.map((row) => ({
      vatCategory: row.category,
      taxRate: row.rate ?? "0",
      net: money(row.taxableAmount),
      tax: money(row.taxAmount),
      gross: money(parsed.totals.gross),
    })),
    voucherDate: parsed.issueDate,
    number: parsed.number,
    currency: parsed.currency,
    totals: {
      net: money(parsed.totals.net),
      tax: money(parsed.totals.tax),
      gross: money(parsed.totals.gross),
      due: money(parsed.totals.due),
    },
    blocking: [],
    warnings: [],
  });
}

/** The id at the end of a download link. */
function linkId(url: unknown): string {
  return String(url).split("/").pop() ?? "";
}

describe("file tools with remote file transfer: registration", () => {
  it("offers the file tools and the upload request in OAuth mode without any folder", () => {
    const offered = names(filesConfig());
    for (const name of FILE_TOOLS) expect(offered, name).toContain(name);

    const off = names(allEnabledConfig({ deployment: filesOffDeployment() }));
    for (const name of FILE_TOOLS) expect(off, name).not.toContain(name);
    expect(names(allEnabledConfig())).not.toContain("sevdesk_upload_request");
  });
});

describe("a draft from sevDesk's receipt recognition, from an upload", () => {
  // The answer to the upload already carries the receipt (D-103): an upload it shows attached is
  // released at once, so a read that fails afterwards cannot leave an upload id that a retry turns
  // into a second draft. Without the receipt in the answer, the read-back decides.
  it.each([
    { stage: "attached", answer: "document", readBack: "ok", released: true },
    {
      stage: "read fails after an attached answer",
      answer: "document",
      readBack: "fails",
      released: true,
    },
    { stage: "attached per read-back only", answer: "none", readBack: "ok", released: true },
    { stage: "attached nowhere", answer: "none", readBack: "noDocument", released: false },
    {
      stage: "read fails, answer without receipt",
      answer: "none",
      readBack: "fails",
      released: false,
    },
    { stage: "upload refused", answer: "refused", readBack: "ok", released: false },
  ] as const)("$stage: released $released", async ({ answer, readBack, released }) => {
    const transfer = await openTransfer();
    const ref = await transfer.upload(PDF_BYTES);
    const fake = new FakeSevdeskClient([
      version2Route,
      regularRoute,
      answer === "refused"
        ? {
            method: "POST",
            path: "/Voucher/Factory/createVoucherFromFile",
            response: {
              error: new SevdeskError({ kind: "validation", status: 415, message: "Rejected." }),
            },
          }
        : recognitionRoute(createdFromFileRow(answer === "none" ? { document: null } : {})),
      readBack === "fails"
        ? {
            path: "/Voucher/2301",
            response: { error: new SevdeskError({ kind: "server", status: 500, message: "x" }) },
          }
        : voucherRoute(recognisedRow(readBack === "noDocument" ? { document: null } : {})),
      positionsRoute(2301, [recognisedPositionRow()]),
      voucherListRoute([]),
    ]);
    const run = executeWrite(
      voucherRecognizeReceiptTool(),
      { file: ref },
      fake,
      filesConfig(),
      transfer.access(),
    );
    if (answer === "refused") {
      await expect(run).rejects.toBeInstanceOf(SevdeskError);
    } else if (readBack === "fails") {
      const error = await run.catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(SevdeskError);
      // The draft exists: the error names it as a completed write.
      expect((error as SevdeskError).completedWrites).toEqual([
        { objectName: "Voucher", id: "2301" },
      ]);
    } else {
      await run;
    }
    expect(fake.writes()).toHaveLength(1);
    const form = fake.writes()[0]?.form;
    expect(new Uint8Array(await (form?.get("voucher") as Blob).arrayBuffer())).toEqual(PDF_BYTES);
    const kept = await transfer.store.readUpload(OWNER, ref.slice("upload:".length));
    expect(kept === undefined).toBe(released);
  });

  it("refuses an upload with other bytes than fileSha256 before any request, and keeps it", async () => {
    const transfer = await openTransfer();
    const ref = await transfer.upload(PDF_BYTES);
    const digest = createHash("sha256").update(PDF_BYTES).digest("hex");
    const fake = new FakeSevdeskClient([version2Route, regularRoute, recognitionRoute()]);
    const error = await executeWrite(
      voucherRecognizeReceiptTool(),
      { file: ref, fileSha256: "c".repeat(64) },
      fake,
      filesConfig(),
      transfer.access(),
    ).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(SevdeskError);
    expect((error as SevdeskError).message).toContain(
      `The file's SHA-256 (${digest.slice(0, 12)}…) differs from fileSha256 (cccccccccccc…)`,
    );
    expect((error as SevdeskError).message).not.toContain(ref.slice("upload:".length));
    expect(fake.calls).toEqual([]);
    expect(transfer.store.usage().records).toBe(1);
  });
});

describe("receipts and e-invoices from uploads", () => {
  const attachmentTools = [
    { tool: voucherCreateDraftTool, args: DRAFT_ARGS, xml: false },
    { tool: voucherUpdateDraftTool, args: { id: 2101 }, xml: false },
    { tool: voucherImportEInvoiceTool(planner), args: { accountDatevId: 4266 }, xml: true },
  ];

  describe.each(attachmentTools)("upload lifecycle: $tool.name", ({ tool, args, xml }) => {
    it.each([
      "success",
      "dryRun",
      "uploadFailure",
      "saveFailure",
      "readBackFailure",
      "noDocument",
      "unknownDocument",
    ])("%s releases only a confirmed attachment and retains retryable uploads", async (stage) => {
      const transfer = await openTransfer();
      const ref = await transfer.upload(
        xml ? await readFile(XRECHNUNG) : PDF_BYTES,
        xml
          ? {
              name: "xrechnung.xml",
              kind: "xml",
              purpose: "einvoice",
            }
          : {},
      );
      const fake = voucherClient(
        stage === "noDocument"
          ? null
          : stage === "unknownDocument"
            ? "unknown"
            : { id: "9001", objectName: "Document" },
      );
      const request = fake.request.bind(fake);
      let fail = true;
      vi.spyOn(fake, "request").mockImplementation((req) => {
        const shouldFail =
          (stage === "uploadFailure" && req.path === "/Voucher/Factory/uploadTempFile") ||
          (stage === "saveFailure" && req.path === "/Voucher/Factory/saveVoucher") ||
          (stage === "readBackFailure" &&
            req.path === "/Voucher/2101" &&
            fake.callsTo("/Voucher/Factory/saveVoucher").length > 0);
        return fail && shouldFail
          ? Promise.reject(new SevdeskError({ kind: "server", message: "Fixture failure." }))
          : request(req);
      });
      const client = await connectInProcess(
        { config: filesConfig(), client: fake, tools: [tool], transfer: transfer.store },
        { authInfo: grantAuthInfo({ accountId: "4711", token: TEST_TOKEN, grantId: "grant-1" }) },
      );
      clients.push(client);
      const result = await client.callTool({
        name: tool.name,
        arguments: {
          ...args,
          file: ref,
          ...(stage === "dryRun" ? { dryRun: true } : {}),
        },
      });
      if (stage.endsWith("Failure")) {
        expect(result.isError, resultText(result)).toBe(true);
      } else {
        expect(result.isError, resultText(result)).toBeFalsy();
        expect(resultData(result)["status"]).toBe(stage === "dryRun" ? "dry_run" : "done");
      }
      if (stage === "success") {
        expect(transfer.store.usage()).toEqual({ records: 0, bytes: 0 });
        expect(await transfer.store.readUpload(OWNER, ref.slice("upload:".length))).toBeUndefined();
      } else {
        expect(await transfer.store.readUpload(OWNER, ref.slice("upload:".length))).toBeDefined();
        expect(transfer.store.usage().records).toBe(1);
      }
      if (stage === "dryRun") expect(fake.writes()).toEqual([]);
      if (stage === "saveFailure") {
        fail = false;
        const retry = await client.callTool({ name: tool.name, arguments: { ...args, file: ref } });
        expect(retry.isError, resultText(retry)).toBeFalsy();
        expect(transfer.store.usage()).toEqual({ records: 0, bytes: 0 });
      }
    });
  });

  it.each([
    { before: "9001", after: "9001", released: false },
    { before: "9001", after: "9002", released: true },
    { before: null, after: "9002", released: true },
    { before: "unknown", after: "9002", released: false },
  ])(
    "checks the updated attachment identity: $before → $after",
    async ({ before, after, released }) => {
      const transfer = await openTransfer();
      const ref = await transfer.upload(PDF_BYTES);
      const previous =
        before === null || before === "unknown" ? before : { id: before, objectName: "Document" };
      const fake = voucherClient({ id: after, objectName: "Document" }, previous);
      const { output } = await executeWrite(
        voucherUpdateDraftTool,
        { id: 2101, file: ref },
        fake,
        filesConfig(),
        transfer.access(),
      );
      expect(output.data.voucher.hasDocument).toBe(true);
      expect(fake.callsTo("/Voucher/Factory/saveVoucher")).toHaveLength(1);
      const uploaded = await transfer.store.readUpload(OWNER, ref.slice("upload:".length));
      if (released) {
        expect(uploaded).toBeUndefined();
        expect(transfer.store.usage()).toEqual({ records: 0, bytes: 0 });
      } else {
        expect(uploaded?.bytes).toEqual(Buffer.from(PDF_BYTES));
        expect(transfer.store.usage()).toEqual({ records: 1, bytes: PDF_BYTES.byteLength });
      }
    },
  );

  it("uses the attachment identity rechecked just before the update, not the preview's", async () => {
    const transfer = await openTransfer();
    const ref = await transfer.upload(PDF_BYTES);
    const fake = voucherClient(
      { id: "9002", objectName: "Document" },
      { id: "9002", objectName: "Document" },
    );
    const request = fake.request.bind(fake);
    let firstRead = true;
    vi.spyOn(fake, "request").mockImplementation((req) => {
      if (firstRead && req.method === "GET" && req.path === "/Voucher/2101") {
        firstRead = false;
        return Promise.resolve([draftRow({ document: { id: "9001", objectName: "Document" } })]);
      }
      return request(req);
    });
    await executeWrite(
      voucherUpdateDraftTool,
      { id: 2101, file: ref },
      fake,
      filesConfig(),
      transfer.access(),
    );
    expect(await transfer.store.readUpload(OWNER, ref.slice("upload:".length))).toBeDefined();
    expect(transfer.store.usage()).toEqual({ records: 1, bytes: PDF_BYTES.byteLength });
  });

  it("accepts an eleventh receipt immediately after attaching ten", async () => {
    const transfer = await openTransfer();
    const refs: string[] = [];
    for (let index = 0; index < 10; index += 1) refs.push(await transfer.upload(PDF_BYTES));
    expect(transfer.store.usage().records).toBe(10);
    expect(() => transfer.access().requestUpload("receipt")).toThrow(/already has 10 uploads/);
    for (const file of refs) {
      await executeWrite(
        voucherCreateDraftTool,
        { ...DRAFT_ARGS, file },
        voucherClient(),
        filesConfig(),
        transfer.access(),
      );
    }
    expect(transfer.store.usage()).toEqual({ records: 0, bytes: 0 });
    expect(transfer.access().requestUpload("receipt").uploadId).toMatch(/^upload:/);
    expect(transfer.clock.now()).toBe(Date.parse("2026-11-09T12:00:00.000Z"));
  });

  it("attaches an uploaded receipt: sevDesk gets its bytes under the cleaned name", async () => {
    const transfer = await openTransfer();
    const ref = await transfer.upload(PDF_BYTES, { name: "Rechnung-0815.pdf" });
    const fake = voucherClient();

    const { plan, output } = await executeWrite(
      voucherCreateDraftTool,
      { ...DRAFT_ARGS, file: ref },
      fake,
      filesConfig(),
      transfer.access(),
    );

    expect(fake.writes().map((call) => call.path)).toEqual([
      "/Voucher/Factory/uploadTempFile",
      "/Voucher/Factory/saveVoucher",
    ]);
    const part = fake.writes()[0]?.form?.get("file") as File;
    expect(part.name).toBe("Rechnung-0815.pdf");
    expect(part.type).toBe("application/pdf");
    expect(new Uint8Array(await part.arrayBuffer())).toEqual(PDF_BYTES);
    const at = plan.preview.facts.findIndex((f) => f.label === "Receipt file (Belegbild)");
    expect(plan.preview.facts.slice(at, at + 2)).toEqual([
      {
        label: "Receipt file (Belegbild)",
        value: `Rechnung-0815.pdf (PDF, ${String(PDF_BYTES.length)} bytes)`,
      },
      { label: "SHA-256", value: createHash("sha256").update(PDF_BYTES).digest("hex") },
    ]);
    expect(output.data.receipt).toMatchObject({ name: "Rechnung-0815.pdf", kind: "pdf" });
    expect(JSON.stringify([plan.preview, output])).not.toContain(ref.slice("upload:".length));
  });

  it("attaches an upload only when it has the SHA-256 of fileSha256, and keeps it otherwise", async () => {
    const transfer = await openTransfer();
    const ref = await transfer.upload(PDF_BYTES, { name: "Rechnung-0815.pdf" });
    const digest = createHash("sha256").update(PDF_BYTES).digest("hex");

    const refused = voucherClient();
    const error = await executeWrite(
      voucherCreateDraftTool,
      { ...DRAFT_ARGS, file: ref, fileSha256: "c".repeat(64) },
      refused,
      filesConfig(),
      transfer.access(),
    ).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(SevdeskError);
    expect((error as SevdeskError).message).toContain(
      `The file's SHA-256 (${digest.slice(0, 12)}…) differs from fileSha256 (cccccccccccc…)`,
    );
    expect((error as SevdeskError).message).not.toContain(ref.slice("upload:".length));
    expect(refused.calls).toEqual([]);
    // Nothing was attached, so the upload stays for the next try.
    expect(transfer.store.usage().records).toBe(1);

    const fake = voucherClient();
    await executeWrite(
      voucherCreateDraftTool,
      { ...DRAFT_ARGS, file: ref, fileSha256: digest },
      fake,
      filesConfig(),
      transfer.access(),
    );
    expect(fake.writes().map((call) => call.path)).toEqual([
      "/Voucher/Factory/uploadTempFile",
      "/Voucher/Factory/saveVoucher",
    ]);
  });

  it("refuses another grant's upload and a wrong kind before any request", async () => {
    const transfer = await openTransfer();
    const ref = await transfer.upload(PDF_BYTES);
    const xml = await transfer.upload(new TextEncoder().encode("<Invoice/>"), {
      name: "RE.xml",
      kind: "xml",
      purpose: "einvoice",
    });
    const other = { grantKey: "grant-2", accountScope: OWNER.accountScope };

    for (const [file, access, expected] of [
      [ref, transfer.access(filesConfig(), other), "no uploaded file"],
      [xml, transfer.access(), "is a XML file; accepted here: PDF, PNG, JPEG"],
    ] as const) {
      const fake = voucherClient();
      const error = await prepareWrite(
        voucherCreateDraftTool,
        { ...DRAFT_ARGS, file },
        fake,
        filesConfig(),
        access,
      ).catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(SevdeskError);
      expect((error as Error).message).toContain(expected);
      expect(fake.calls).toEqual([]);
    }
  });

  it("imports an uploaded XRechnung as a draft with the XML attached", async () => {
    const transfer = await openTransfer();
    const ref = await transfer.upload(await readFile(XRECHNUNG), {
      name: "xrechnung.xml",
      kind: "xml",
      purpose: "einvoice",
    });
    const fake = voucherClient();

    const { output } = await executeWrite(
      voucherImportEInvoiceTool(planner),
      { file: ref, accountDatevId: 4266 },
      fake,
      filesConfig(),
      transfer.access(),
    );

    const part = fake.writes()[0]?.form?.get("file") as File;
    expect(part.type).toBe("application/xml");
    expect(part.name).toBe("xrechnung.xml");
    expect(output.data.receipt).toMatchObject({ name: "xrechnung.xml", kind: "xml" });
  });

  it("parses an uploaded e-invoice", async () => {
    const transfer = await openTransfer();
    const bytes = await readFile(CII);
    const ref = await transfer.upload(bytes, {
      name: "RE-2026-0001.xml",
      kind: "xml",
      purpose: "einvoice",
    });
    const routes: FakeRoute[] = [
      {
        path: "/SevClient",
        response: { body: { objects: [{ smallSettlement: "0", name: "Musterfirma GmbH" }] } },
      },
      { path: "/Contact", response: { fixture: "contacts/contacts-list.json" } },
    ];
    const client = new FakeSevdeskClient(routes);

    const result = await einvoiceParseTool.handler(einvoiceParseTool.input.parse({ file: ref }), {
      ...testContext(client),
      config: filesConfig(),
      files: transfer.access(),
    });

    expect(result.data.file).toEqual({
      name: "RE-2026-0001.xml",
      kind: "xml",
      sha256: createHash("sha256").update(bytes).digest("hex"),
    });
    expect(result.data.invoice.number).toBe("RE-2026-0001");
    expect(client.writes()).toEqual([]);
    expect(transfer.store.usage().records).toBe(1);
  });

  it("keeps upload ids out of error results and the server log", async () => {
    const transfer = await openTransfer();
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const fake = voucherClient();
    const client = await connectInProcess(
      {
        config: filesConfig(),
        client: fake,
        tools: [voucherCreateDraftTool],
        transfer: transfer.store,
      },
      { authInfo: grantAuthInfo({ accountId: "4711", token: TEST_TOKEN, grantId: "grant-1" }) },
    );
    clients.push(client);
    const id = "Q".repeat(43);

    const result = await client.callTool({
      name: "sevdesk_voucher_create_draft",
      arguments: { ...DRAFT_ARGS, file: `upload:${id}` },
    });

    expect(result.isError).toBe(true);
    expect(resultText(result)).toContain("no uploaded file for this uploadId");
    expect(JSON.stringify(result)).not.toContain(id);
    expect(stderr.mock.calls.map(([chunk]) => String(chunk)).join("")).not.toContain(id);
    expect(fake.calls).toEqual([]);
  });
});

describe("deliveries as download links", () => {
  it("sevdesk_document_save returns a link the account's browser session can download", async () => {
    const transfer = await openTransfer();
    const fake = new FakeSevdeskClient([
      {
        path: "/Invoice/12/getPdf",
        query: { preventSendBy: true },
        response: { fixture: "documents/invoice-pdf.json" },
      },
    ]);
    const client = await connectInProcess(
      { config: filesConfig(), client: fake, tools: DOCUMENT_FILE_TOOLS, transfer: transfer.store },
      { authInfo: grantAuthInfo({ accountId: "4711", token: TEST_TOKEN, grantId: "grant-1" }) },
    );
    clients.push(client);

    const result = await client.callTool({
      name: "sevdesk_document_save",
      arguments: { document: "invoice_pdf", id: 12 },
    });

    expect(result.isError).toBeFalsy();
    const data = resultData(result);
    expect(data).not.toHaveProperty("savedTo");
    const download = data["download"] as { url: string; reference: string; expiresAt: string };
    expect(download.url.startsWith(`${FILES_ORIGIN}/files/`)).toBe(true);
    expect(download.expiresAt).toBe("2026-11-09T12:30:00.000Z");
    expect(resultSummary(result)).toBe(
      `Invoice 12: the PDF file (${String(data["bytes"])} bytes) is ready as a download link ` +
        `(reference ${download.reference}, valid until ${download.expiresAt}): give the user the ` +
        "link in download.url; they open it in the browser they connected this server with " +
        "(any other browser asks for the account's sevDesk API token); " +
        "nothing changed in sevDesk.",
    );
    expect(resultSummary(result)).not.toContain(linkId(download.url));
    expect(result.content[1]).toMatchObject({ type: "resource_link" });
    expect(fake.calls.map((call) => [call.path, call.query])).toEqual([
      ["/Invoice/12/getPdf", { preventSendBy: true }],
    ]);
    const served = await transfer.store.takeDownload(linkId(download.url), "4711");
    expect(served).toMatchObject({
      status: "served",
      file: { filename: "RE-1001.pdf", kind: "pdf", reference: download.reference },
    });
  });

  it("sevdesk_csv_export returns a link instead of a path", async () => {
    const transfer = await openTransfer();
    const csv = new TextEncoder().encode(`"Nummer";"Name"\n"K-1";"Muster"\n`);
    const client = new FakeSevdeskClient([
      { path: "/Export/contactListCsv", response: { bytes: csv } },
    ]);

    const result = await csvExportTool.handler(csvExportTool.input.parse({ subject: "contacts" }), {
      ...testContext(client),
      config: filesConfig(),
      files: transfer.access(),
    });

    const data = csvExportTool.output.parse(result.data);
    expect(data.savedTo).toBeUndefined();
    expect(data.download?.url.startsWith(`${FILES_ORIGIN}/files/`)).toBe(true);
    expect(result.summary).toMatch(
      /^CSV export of contacts: 1 rows \(\d+ bytes\) ready as a download link \(reference [A-Z2-9]{6}, valid until 2026-11-09T12:30:00\.000Z\): give the user the link in download\.url; .*; nothing changed in sevDesk\.$/,
    );
    const served = await transfer.store.takeDownload(linkId(data.download?.url), "4711");
    expect(served).toMatchObject({
      status: "served",
      file: { kind: "csv", bytes: Buffer.from(csv) },
    });
  });

  it("sevdesk_datev_export previews and delivers the ZIP as a link", async () => {
    restoreFetch = swapPresignedFetch(zipFetch());
    const transfer = await openTransfer();

    const { plan, output } = await executeWrite(
      datevExportTool,
      { year: 2026, quarter: 1 },
      new FakeSevdeskClient(DATEV_ROUTES),
      filesConfig(),
      transfer.access(),
    );

    const delivered = transfer.access().describeDelivery();
    expect(plan.preview.action).toBe(
      `Start a DATEV export (CSV ZIP) in sevDesk for 2026-Q1 and provide the ZIP as ${delivered}.`,
    );
    expect(plan.preview.facts).toContainEqual({ label: "Delivered as", value: delivered });
    expect(output.data).not.toHaveProperty("savedTo");
    expect(output.data.download?.url.startsWith(`${FILES_ORIGIN}/files/`)).toBe(true);
    expect(output.summary).toContain("DATEV export 2026-Q1: the ZIP (8 bytes) is ready as");
    const served = await transfer.store.takeDownload(linkId(output.data.download?.url), "4711");
    expect(served).toMatchObject({
      status: "served",
      file: { kind: "zip", bytes: Buffer.from(DATEV_ZIP) },
    });
  });

  it("names the started DATEV job when the link cannot be stored", async () => {
    restoreFetch = swapPresignedFetch(zipFetch());
    const store = createTransferStore({
      blobs: await openBlobStore(),
      maxBytes: 4,
      fileTtlMs: 60_000,
      pruneIntervalMs: 0,
    });
    try {
      const error = await executeWrite(
        datevExportTool,
        { year: 2026, quarter: 1 },
        new FakeSevdeskClient(DATEV_ROUTES),
        filesConfig(),
        remoteFileAccess(filesConfig(), store, OWNER),
      ).catch((caught: unknown) => caught);

      expect(error).toBeInstanceOf(SevdeskError);
      expect(error).toMatchObject({
        kind: "validation",
        completedWrites: [{ objectName: "ExportJob" }],
      });
      expect((error as Error).message).toContain("Download it in sevDesk instead");
    } finally {
      await store.close();
    }
  });
});
