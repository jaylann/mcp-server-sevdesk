import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";

import { afterEach, describe, expect, it } from "vitest";

import { localFileAccess } from "../../../../src/safety/file-sources.js";
import { SevdeskError } from "../../../../src/sevdesk/errors.js";
import type { ConfirmationPreview } from "../../../../src/tools/types.js";
import { voucherCreateDraftTool as tool } from "../../../../src/tools/vouchers/draft-create.js";
import { type FakeRoute, FakeSevdeskClient } from "../../../helpers/fake-client.js";
import { fakeLinks, LINK, LINK_HOST, LINK_PDF, served } from "../../../helpers/links.js";
import { executeWrite, prepareWrite } from "../../../helpers/write-tools.js";
import {
  accountsRoute,
  contactRoute,
  CREATE_READ_ROUTES,
  draftRow,
  guidanceRoute,
  PDF_BYTES,
  positionRow,
  readBackRoutes,
  receiptFolder,
  regularRoute,
  saveRoute,
  smallBusinessRoute,
  uploadRoute,
  version1Route,
  version2Route,
  voucherListRoute,
} from "./routes.js";

const args = {
  supplierId: 1001,
  number: "ER-2026-0815",
  date: "2026-11-02",
  positions: [
    { accountDatevId: 4266, amount: "119.00", taxRate: 19, comment: "Druckerpapier und Toner" },
  ],
};

const expectedBody = {
  voucher: {
    objectName: "Voucher",
    mapAll: true,
    voucherDate: "02.11.2026",
    supplier: { id: 1001, objectName: "Contact" },
    description: "ER-2026-0815",
    deliveryDate: "02.11.2026",
    status: 50,
    taxRule: { id: 9, objectName: "TaxRule" },
    creditDebit: "C",
    voucherType: "VOU",
    currency: "EUR",
  },
  voucherPosSave: [
    {
      objectName: "VoucherPos",
      mapAll: true,
      accountDatev: { id: 4266, objectName: "AccountDatev" },
      taxRate: 19,
      net: false,
      sumGross: 119,
      comment: "Druckerpapier und Toner",
      isAsset: false,
    },
  ],
  voucherPosDelete: null,
};

function client(routes: readonly FakeRoute[] = []): FakeSevdeskClient {
  return new FakeSevdeskClient([
    ...routes,
    ...CREATE_READ_ROUTES,
    saveRoute(),
    uploadRoute,
    ...readBackRoutes(),
  ]);
}

async function refusal(promise: Promise<unknown>): Promise<string> {
  const error = await promise.then(
    () => undefined,
    (caught: unknown) => caught,
  );
  expect(error).toBeInstanceOf(SevdeskError);
  expect((error as SevdeskError).kind).toBe("validation");
  return (error as SevdeskError).message;
}

/**
 * The receipt's facts in `preview`, from the one labelled `label`: the file, its SHA-256 and, for a
 * file from a link, where it came from.
 */
function receiptFacts(
  preview: ConfirmationPreview | undefined,
  label: string,
): ConfirmationPreview["facts"] {
  const facts = preview?.facts ?? [];
  const at = facts.findIndex((entry) => entry.label === label);
  if (at === -1) return [];
  const host = facts[at + 2]?.label;
  const fromLink = host === "Downloaded from" || host === "Heruntergeladen von";
  return facts.slice(at, at + (fromLink ? 3 : 2));
}

let cleanup: (() => Promise<void>) | undefined;
afterEach(async () => {
  await cleanup?.();
  cleanup = undefined;
});

describe("sevdesk_voucher_create_draft", () => {
  it("is a write tool that may read local files or download one from a link", () => {
    expect(tool.tier).toBe("write");
    expect(tool.localEffects).toBe("reads-files");
    expect(tool.annotations).toEqual({
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    });
    expect(tool.description.length).toBeLessThanOrEqual(1000);
  });

  it("creates an expense draft with tax rule 9 and the exact body (D-004: voucherPosSave)", async () => {
    const fake = client();
    const { plan, output } = await executeWrite(tool, args, fake);

    const [save] = fake.writes();
    expect(fake.writes()).toHaveLength(1);
    expect(save).toMatchObject({ method: "POST", path: "/Voucher/Factory/saveVoucher" });
    expect(save?.tier).toBe("write");
    expect(save?.body).toEqual(expectedBody);
    expect(Object.keys(save?.body as object)).toEqual([
      "voucher",
      "voucherPosSave",
      "voucherPosDelete",
    ]);
    expect(JSON.stringify(save?.body)).not.toContain('voucherPos"');

    expect(plan.preview.action).toBe(
      "Create a draft expense voucher (Beleg) dated 2026-11-02, with 1 position, gross 119.00 EUR.",
    );
    expect(plan.preview.facts).toContainEqual({
      label: "Supplier (Lieferant)",
      value: "Musterfirma GmbH (contact 1001)",
    });
    expect(plan.preview.facts).toContainEqual({ label: "Belegnummer", value: "ER-2026-0815" });
    expect(plan.preview.facts).toContainEqual({
      label: "Position 1",
      value:
        "6815 Bürobedarf (account 4266): 119.00 EUR gross, 19 % VAT → net 100.00, tax 19.00, " +
        "gross 119.00; Druckerpapier und Toner",
    });
    expect(plan.preview.facts).toContainEqual({
      label: "Tax rule (Steuerregel)",
      value: "9 Vorsteuerabziehbare Aufwendungen",
    });
    expect(plan.preview.facts).toContainEqual({
      label: "Total (expected)",
      value: "net 100.00 EUR, tax 19.00 EUR, gross 119.00 EUR",
    });
    expect(plan.preview.irreversible).toBe(false);

    expect(output.data.voucher.id).toBe(2101);
    expect(output.data.positions).toHaveLength(1);
    expect(output.data.notes).toBeUndefined();
    expect(output.affected).toEqual([{ objectName: "Voucher", id: "2101" }]);
    expect(output.summary).toBe("Created draft voucher 2101 (1 position, gross 119.00 EUR).");
  });

  it("reads before it writes and writes nothing in prepare", async () => {
    const fake = client();
    await prepareWrite(tool, args, fake);
    expect(fake.writes()).toEqual([]);
    expect(fake.calls.map((call) => call.path)).toContain("/ReceiptGuidance/forAllAccounts");
  });

  it("books revenue with tax rule 1 and creditDebit D, amounts net when asked", async () => {
    const fake = client();
    await executeWrite(
      tool,
      {
        kind: "revenue",
        supplierName: "Barverkauf Markt",
        date: "2026-11-02",
        amountMode: "net",
        positions: [{ accountDatevId: 5192, amount: "100", taxRate: "19" }],
      },
      fake,
    );
    const body = fake.writes()[0]?.body as typeof expectedBody;
    expect(body.voucher).toMatchObject({
      supplier: null,
      supplierName: "Barverkauf Markt",
      taxRule: { id: 1, objectName: "TaxRule" },
      creditDebit: "D",
    });
    expect(body.voucherPosSave[0]).toEqual({
      objectName: "VoucherPos",
      mapAll: true,
      accountDatev: { id: 5192, objectName: "AccountDatev" },
      taxRate: 19,
      net: true,
      sumNet: 100,
      isAsset: false,
    });
  });

  it("defaults to tax rule 10 with 0 % on a Kleinunternehmer account", async () => {
    // The recorded guidance is a regular-VAT account: 4266 does not allow rule 10, which shows
    // the default reached the ReceiptGuidance check with rule 10 and rate 0.
    const message = await refusal(
      prepareWrite(
        tool,
        { ...args, positions: [{ accountDatevId: 4266, amount: "119.00" }] },
        client([smallBusinessRoute]),
      ),
    );
    expect(message).toContain(
      "Position 1: Tax rule 10 (NICHT_VORST_ABZUGSF_AUFW) is not allowed with account 4266 " +
        "(no. 6815).",
    );
  });

  it("attaches a receipt: uploads first, then sends filename at the top level, last (B5)", async () => {
    const folder = await receiptFolder();
    cleanup = folder.undo;
    const fake = client();
    const { plan, output } = await executeWrite(
      tool,
      { ...args, file: "Rechnung-0815.pdf" },
      fake,
      { fileDirs: [folder.dir] },
    );

    expect(fake.writes().map((call) => call.path)).toEqual([
      "/Voucher/Factory/uploadTempFile",
      "/Voucher/Factory/saveVoucher",
    ]);
    const [upload, save] = fake.writes();
    expect(upload?.tier).toBe("write");
    const part = upload?.form?.get("file");
    expect(part).toBeInstanceOf(Blob);
    expect((part as File).name).toBe("Rechnung-0815.pdf");
    expect((part as File).type).toBe("application/pdf");
    expect(new Uint8Array(await (part as Blob).arrayBuffer())).toEqual(PDF_BYTES);

    expect(Object.keys(save?.body as object)).toEqual([
      "voucher",
      "voucherPosSave",
      "voucherPosDelete",
      "filename",
    ]);
    expect((save?.body as { filename: string }).filename).toBe(
      "f019bec36c65f5a0e7d2c63cc33f0681.pdf",
    );
    expect((save?.body as { voucher: object }).voucher).not.toHaveProperty("filename");

    expect(plan.preview.action).toContain(", and attach the receipt file.");
    expect(plan.preview.action).not.toContain("Rechnung-0815");
    // Name, kind and size, then the full SHA-256 (what fileSha256 takes) as a fact of its own.
    const receiptAt = plan.preview.facts.findIndex((f) => f.label === "Receipt file (Belegbild)");
    expect(plan.preview.facts.slice(receiptAt, receiptAt + 2)).toEqual([
      {
        label: "Receipt file (Belegbild)",
        value: `Rechnung-0815.pdf (PDF, ${String(PDF_BYTES.length)} bytes)`,
      },
      { label: "SHA-256", value: createHash("sha256").update(PDF_BYTES).digest("hex") },
    ]);
    expect(plan.preview.facts.map((f) => f.label)).not.toContain("Downloaded from");
    expect(output.data.receipt).toEqual({
      name: "Rechnung-0815.pdf",
      kind: "pdf",
      bytes: PDF_BYTES.length,
      sha256: createHash("sha256").update(PDF_BYTES).digest("hex"),
      pages: 1,
    });
    expect(output.summary).toContain("receipt attached");
    // The read-back draft has `document: null`: the read-back says so.
    expect(output.data.notes).toEqual([
      "sevDesk reports no attached file although the receipt was uploaded and sent as the " +
        "voucher's filename. Check the voucher in sevDesk and attach the receipt there.",
    ]);
  });

  it("notes when the read-back does not say whether the file is attached (D-044)", async () => {
    const folder = await receiptFolder();
    cleanup = folder.undo;
    const withoutKey = draftRow();
    delete withoutKey["document"];
    const fake = new FakeSevdeskClient([
      ...CREATE_READ_ROUTES,
      saveRoute(),
      uploadRoute,
      ...readBackRoutes(withoutKey),
    ]);
    const { output } = await executeWrite(tool, { ...args, file: folder.file }, fake, {
      fileDirs: [folder.dir],
    });
    expect(output.data.notes?.[0]).toContain("does not say whether the receipt file is attached");
  });

  it("hints at the e-invoice import when sevDesk recognizes the file as an e-invoice", async () => {
    const folder = await receiptFolder();
    cleanup = folder.undo;
    const upload = {
      method: "POST" as const,
      path: "/Voucher/Factory/uploadTempFile",
      response: { body: { objects: { filename: "abc.pdf", pages: 1, isEInvoice: true } } },
    };
    const fake = new FakeSevdeskClient([
      ...CREATE_READ_ROUTES,
      upload,
      saveRoute(),
      ...readBackRoutes(draftRow({ document: { id: "7101", objectName: "Document" } })),
    ]);
    const { output } = await executeWrite(tool, { ...args, file: folder.file }, fake, {
      fileDirs: [folder.dir],
    });
    expect(output.data.notes).toEqual([
      "sevDesk recognized the attached file as an e-invoice. Its data was not used: " +
        "sevdesk_voucher_import_einvoice can check it and prefill a voucher from it.",
    ]);
  });

  it("refuses a file when SEVDESK_FILE_DIRS is not set, before any request", async () => {
    const fake = client();
    const message = await refusal(prepareWrite(tool, { ...args, file: "beleg.pdf" }, fake));
    expect(message).toContain("SEVDESK_FILE_DIRS is not set");
    expect(fake.calls).toEqual([]);
  });

  it("attaches a receipt from an allowed https link: hash and host in preview and result", async () => {
    const links = fakeLinks();
    const config = { fileUrlHosts: [LINK_HOST] };
    const files = localFileAccess({ fileDirs: [], outputDir: undefined, ...config }, links.reader);
    const fake = client();
    const { plan, output } = await executeWrite(tool, { ...args, file: LINK }, fake, config, files);

    const digest = createHash("sha256").update(LINK_PDF).digest("hex");
    expect(links.requests).toHaveLength(1);
    const [upload] = fake.writes();
    const part = upload?.form?.get("file") as File;
    expect(part.name).toBe("Rechnung-4711.pdf");
    expect(part.type).toBe("application/pdf");
    expect(new Uint8Array(await part.arrayBuffer())).toEqual(LINK_PDF);

    expect(receiptFacts(plan.preview, "Receipt file (Belegbild)")).toEqual([
      {
        label: "Receipt file (Belegbild)",
        value: `Rechnung-4711.pdf (PDF, ${String(LINK_PDF.length)} bytes)`,
      },
      { label: "SHA-256", value: digest },
      { label: "Downloaded from", value: `https://${LINK_HOST}` },
    ]);
    expect(receiptFacts(plan.previewDe, "Belegdatei")).toEqual([
      { label: "Belegdatei", value: `Rechnung-4711.pdf (PDF, ${String(LINK_PDF.length)} Bytes)` },
      { label: "SHA-256", value: digest },
      { label: "Heruntergeladen von", value: `https://${LINK_HOST}` },
    ]);
    expect(output.data.receipt).toMatchObject({
      name: "Rechnung-4711.pdf",
      sha256: digest,
      downloadedFrom: `https://${LINK_HOST}`,
    });
    // The link's path and query (its signature) appear nowhere in what the model gets back.
    const everything = JSON.stringify({ plan: plan.preview, de: plan.previewDe, output });
    expect(everything).not.toContain("SIGNATURE-7f3a");
    expect(everything).not.toContain("/portal");
  });

  it.each([
    ["an 80-character last segment (not taken as the name)", `Rechnung_${"0".repeat(67)}.pdf`],
    ["the longest name taken from a link (64 characters)", `${"R".repeat(60)}.pdf`],
  ])(
    "keeps host and full SHA-256 whole in English and German behind %s",
    async (_name, segment) => {
      const config = { fileUrlHosts: [LINK_HOST] };
      const links = fakeLinks();
      const files = localFileAccess(
        { fileDirs: [], outputDir: undefined, ...config },
        links.reader,
      );
      const link = `https://${LINK_HOST}/portal/${segment}?sig=SIGNATURE-7f3a`;
      const plan = await prepareWrite(tool, { ...args, file: link }, client(), config, files);

      const shown = segment.length <= 64 ? segment : "download.pdf";
      const digest = createHash("sha256").update(LINK_PDF).digest("hex");
      expect(receiptFacts(plan.preview, "Receipt file (Belegbild)")).toEqual([
        {
          label: "Receipt file (Belegbild)",
          value: `${shown} (PDF, ${String(LINK_PDF.length)} bytes)`,
        },
        { label: "SHA-256", value: digest },
        { label: "Downloaded from", value: `https://${LINK_HOST}` },
      ]);
      expect(receiptFacts(plan.previewDe, "Belegdatei")).toEqual([
        { label: "Belegdatei", value: `${shown} (PDF, ${String(LINK_PDF.length)} Bytes)` },
        { label: "SHA-256", value: digest },
        { label: "Heruntergeladen von", value: `https://${LINK_HOST}` },
      ]);
    },
  );

  describe("fileSha256", () => {
    const LINK_DIGEST = createHash("sha256").update(LINK_PDF).digest("hex");
    const linkConfig = { fileUrlHosts: [LINK_HOST] };

    it("is a 64-character hex argument, any case", () => {
      const parse = (fileSha256: string) =>
        tool.input.safeParse({ ...args, file: "a.pdf", fileSha256 }).success;
      expect(parse(LINK_DIGEST)).toBe(true);
      expect(parse(LINK_DIGEST.toUpperCase())).toBe(true);
      expect(parse(LINK_DIGEST.slice(1))).toBe(false);
      expect(parse(`${LINK_DIGEST.slice(1)}g`)).toBe(false);
    });

    it("attaches a link's file when its bytes have the SHA-256 the dry run showed", async () => {
      const links = fakeLinks();
      const files = localFileAccess(
        { fileDirs: [], outputDir: undefined, ...linkConfig },
        links.reader,
      );
      const dryRun = await prepareWrite(tool, { ...args, file: LINK }, client(), linkConfig, files);
      const shown = receiptFacts(dryRun.preview, "Receipt file (Belegbild)")[1]?.value;
      expect(shown).toBe(LINK_DIGEST);

      const fake = client();
      const { output } = await executeWrite(
        tool,
        { ...args, file: LINK, fileSha256: shown?.toUpperCase() },
        fake,
        linkConfig,
        files,
      );
      expect(fake.writes().map((write) => write.path)).toEqual([
        "/Voucher/Factory/uploadTempFile",
        "/Voucher/Factory/saveVoucher",
      ]);
      expect(output.data.receipt).toMatchObject({ sha256: LINK_DIGEST });
    });

    it("refuses a link that serves other bytes on the real call, before any request", async () => {
      const other = new TextEncoder().encode("%PDF-1.7\nein anderer Beleg\n%%EOF");
      const links = fakeLinks({ respond: () => served(other) });
      const files = localFileAccess(
        { fileDirs: [], outputDir: undefined, ...linkConfig },
        links.reader,
      );
      const fake = client();
      const message = await refusal(
        executeWrite(
          tool,
          { ...args, file: LINK, fileSha256: LINK_DIGEST },
          fake,
          linkConfig,
          files,
        ),
      );
      const otherDigest = createHash("sha256").update(other).digest("hex");
      expect(message).toBe(
        `The file's SHA-256 (${otherDigest.slice(0, 12)}…) differs from fileSha256 ` +
          `(${LINK_DIGEST.slice(0, 12)}…): these are not the bytes that were checked before (a ` +
          "link is downloaded again on every call, and a file can be replaced). Check the file " +
          "again (a dry run shows its SHA-256) and pass the new value. Nothing was sent to sevDesk.",
      );
      expect(message).not.toContain("SIGNATURE");
      expect(fake.calls).toEqual([]);
    });

    it("refuses a local file that was replaced after the dry run, also in a dry run", async () => {
      const folder = await receiptFolder();
      cleanup = folder.undo;
      const config = { fileDirs: [folder.dir] };
      const dryRun = await prepareWrite(tool, { ...args, file: folder.file }, client(), config);
      const digest = receiptFacts(dryRun.preview, "Receipt file (Belegbild)")[1]?.value ?? "";
      expect(digest).toBe(createHash("sha256").update(PDF_BYTES).digest("hex"));

      await writeFile(folder.file, "%PDF-1.7\nersetzt\n%%EOF");
      const fake = client();
      for (const run of [
        () => prepareWrite(tool, { ...args, file: folder.file, fileSha256: digest }, fake, config),
        () => executeWrite(tool, { ...args, file: folder.file, fileSha256: digest }, fake, config),
      ]) {
        const message = await refusal(run());
        expect(message).toContain(`differs from fileSha256 (${digest.slice(0, 12)}…)`);
        expect(message).not.toContain(folder.dir);
      }
      expect(fake.calls).toEqual([]);
    });

    it("is refused without a file, before any request", async () => {
      const fake = client();
      const message = await refusal(
        prepareWrite(tool, { ...args, fileSha256: LINK_DIGEST }, fake, linkConfig),
      );
      expect(message).toContain("fileSha256 pins the bytes of file; pass it together with file");
      expect(fake.calls).toEqual([]);
    });
  });

  it("refuses a link while SEVDESK_FILE_URL_HOSTS is empty, before any request", async () => {
    const fake = client();
    const message = await refusal(prepareWrite(tool, { ...args, file: LINK }, fake));
    expect(message).toContain("SEVDESK_FILE_URL_HOSTS is not set");
    expect(message).not.toContain("SIGNATURE");
    expect(fake.calls).toEqual([]);
  });

  it("says the upload happened but nothing was saved when the save fails", async () => {
    const folder = await receiptFolder();
    cleanup = folder.undo;
    const fake = new FakeSevdeskClient([
      ...CREATE_READ_ROUTES,
      uploadRoute,
      {
        method: "POST",
        path: "/Voucher/Factory/saveVoucher",
        response: {
          error: new SevdeskError({ kind: "validation", status: 422, message: "Rejected." }),
        },
      },
    ]);
    const error = await executeWrite(tool, { ...args, file: folder.file }, fake, {
      fileDirs: [folder.dir],
    }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(SevdeskError);
    const failure = error as SevdeskError;
    expect(failure.kind).toBe("validation");
    expect(failure.status).toBe(422);
    expect(failure.message).toBe(
      "Rejected. The receipt file had been uploaded to sevDesk's temporary file storage first; " +
        "that upload is not a voucher or a document and needs no cleanup. The voucher was not " +
        "saved.",
    );
    expect(failure.completedWrites).toEqual([]);
  });

  it("says the outcome is unknown when the save times out after the upload", async () => {
    const folder = await receiptFolder();
    cleanup = folder.undo;
    const fake = new FakeSevdeskClient([
      ...CREATE_READ_ROUTES,
      uploadRoute,
      {
        method: "POST",
        path: "/Voucher/Factory/saveVoucher",
        response: { error: new SevdeskError({ kind: "timeout", message: "Timed out." }) },
      },
    ]);
    const error = (await executeWrite(tool, { ...args, file: folder.file }, fake, {
      fileDirs: [folder.dir],
    }).catch((caught: unknown) => caught)) as SevdeskError;
    expect(error.kind).toBe("timeout");
    expect(error.message).toContain("Whether the voucher itself was saved is unknown");
  });

  it("passes a save failure without upload through unchanged", async () => {
    const failure = new SevdeskError({ kind: "validation", message: "Rejected." });
    const fake = new FakeSevdeskClient([
      ...CREATE_READ_ROUTES,
      { method: "POST", path: "/Voucher/Factory/saveVoucher", response: { error: failure } },
    ]);
    await expect(executeWrite(tool, args, fake)).rejects.toBe(failure);
  });

  it("refuses a bookkeeping 1.0 account", async () => {
    const message = await refusal(prepareWrite(tool, args, client([version1Route])));
    expect(message).toContain("still uses bookkeeping system 1.0. Voucher writes need sevDesk");
  });

  it("refuses an Austrian 1.0 account as Austrian, without advice to move to Update 2.0", async () => {
    const fake = client([
      version1Route,
      { path: "/SevClient", response: { fixture: "meta/sev-client-austria.json" } },
    ]);
    const error = (await prepareWrite(tool, args, fake).catch(
      (caught: unknown) => caught,
    )) as SevdeskError;
    expect(error).toBeInstanceOf(SevdeskError);
    expect(error.kind).toBe("blocked");
    expect(error.message).not.toContain("move the account to Update 2.0");
    expect(fake.writes()).toEqual([]);
  });

  it("refuses a revenue rule on an expense voucher", async () => {
    const message = await refusal(prepareWrite(tool, { ...args, taxRuleId: 1 }, client()));
    expect(message).toBe(
      "Tax rule 1 (Umsatzsteuerpflichtige Umsätze) cannot be used for expense vouchers. Use " +
        "tax rule 8, 9, 10, 12, 13, 14, 15, 16; sevdesk_reference_lookup kind=tax_rules " +
        "explains them.",
    );
  });

  it("refuses tax rules 18–21 on vouchers", async () => {
    const message = await refusal(
      prepareWrite(
        tool,
        {
          ...args,
          kind: "revenue",
          taxRuleId: 21,
          positions: [{ accountDatevId: 5192, amount: "1" }],
        },
        client(),
      ),
    );
    expect(message).toContain("is not supported for vouchers");
  });

  it("refuses a rule that does not fit the Kleinunternehmer regime", async () => {
    const message = await refusal(
      prepareWrite(tool, { ...args, taxRuleId: 9 }, client([smallBusinessRoute])),
    );
    expect(message).toContain("Kleinunternehmer regulation (§19 UStG), so tax rule 9");
    expect(message).toContain("Use tax rule 10 or 13 or 15 or 16.");
  });

  it("refuses a rate the rule does not allow", async () => {
    const message = await refusal(
      prepareWrite(
        tool,
        { ...args, positions: [{ accountDatevId: 4266, amount: "116", taxRate: 16 }] },
        client(),
      ),
    );
    expect(message).toContain("Position 1 has a tax rate of 16 %");
  });

  it("refuses account × rule × rate combinations the ReceiptGuidance rejects (B2)", async () => {
    const fake = client();
    const message = await refusal(
      prepareWrite(
        tool,
        { ...args, positions: [{ accountDatevId: 5192, amount: "119", taxRate: 19 }] },
        fake,
      ),
    );
    expect(message).toContain("Position 1: account 5192 (no. 4400) cannot be used for expense");
    expect(message).toContain("Tax rule 9 (VORST_ABZUGSF_AUFW) is not allowed");
    expect(message).toContain("Nothing was sent to sevDesk.");
    expect(fake.writes()).toEqual([]);
  });

  it("refuses an unknown supplier contact", async () => {
    const message = await refusal(
      prepareWrite(tool, { ...args, supplierId: 4242 }, client([missingContact(4242)])),
    );
    expect(message).toBe(
      "Contact 4242 does not exist in sevDesk. Find the supplier with sevdesk_contacts_search, " +
        "or pass supplierName instead of supplierId.",
    );
  });

  it("needs exactly one of supplierId and supplierName", async () => {
    expect(await refusal(prepareWrite(tool, { ...args, supplierName: "X" }, client()))).toBe(
      "Pass either supplierId (a contact) or supplierName (text), not both.",
    );
    const { supplierId: _drop, ...noSupplier } = args;
    expect(await refusal(prepareWrite(tool, noSupplier, client()))).toContain(
      "Name the supplier (Lieferant",
    );
  });

  it("refuses a delivery period that ends before it starts", async () => {
    const message = await refusal(
      prepareWrite(
        tool,
        { ...args, deliveryDate: "2026-11-02", deliveryDateUntil: "2026-11-01" },
        client(),
      ),
    );
    expect(message).toContain("deliveryDateUntil 2026-11-01 is before the delivery date");
  });

  it("refuses a duplicate unless allowDuplicate, then warns", async () => {
    const duplicate = {
      ...draftRow(),
      id: "2050",
      voucherDate: "2026-11-02T00:00:00+01:00",
      status: "100",
    };
    const routes = [voucherListRoute([duplicate])];
    const message = await refusal(prepareWrite(tool, args, client(routes)));
    expect(message).toBe(
      "Possible duplicate: voucher 2050 with the same Belegnummer, date (2026-11-02) and gross " +
        "total (119.00 EUR) and a matching or unlinked supplier already exists. Check it with " +
        "sevdesk_voucher_get; if this really is another receipt, call again with " +
        "allowDuplicate: true.",
    );
    const { preview } = await prepareWrite(tool, { ...args, allowDuplicate: true }, client(routes));
    expect(preview.warnings[0]).toContain(
      "Possible duplicate (allowDuplicate is set): voucher 2050",
    );
  });

  it("finds the same receipt drafted once with a contact and once with only a supplier text (review 2026-11-20)", async () => {
    // A recognition draft has no contact, only a supplier text (D-100).
    const textOnly = {
      ...draftRow(),
      id: "2060",
      voucherDate: "2026-11-02T00:00:00+01:00",
      supplier: null,
      supplierName: "Bürobedarf Muster",
    };
    const fake = client([voucherListRoute([textOnly])]);
    const message = await refusal(prepareWrite(tool, args, fake));
    expect(message).toContain("Possible duplicate: voucher 2060 with the same Belegnummer");
    // sevDesk's contact filter would have dropped the text-only copy.
    expect(fake.calls.find((call) => call.path === "/Voucher")?.query).not.toHaveProperty(
      "contact[id]",
    );
  });

  it("ignores vouchers that differ in Belegnummer, gross or supplier", async () => {
    const rows = [
      { ...draftRow(), id: "2051", description: "ER-2026-0816" },
      { ...draftRow(), id: "2052", sumGross: "118" },
      { ...draftRow(), id: "2053", supplier: { id: "1002", objectName: "Contact" } },
    ];
    const { preview } = await prepareWrite(tool, args, client([voucherListRoute(rows)]));
    expect(preview.warnings.join(" ")).not.toContain("duplicate");
  });

  it("says in the preview and the result when the duplicate check could not read every row", async () => {
    // sevDesk's filters leave 140 vouchers; one page of 100 is read, none of them a duplicate.
    const other = { ...draftRow(), id: "2054", description: "ER-2026-0999" };
    const cut: FakeRoute = {
      path: "/Voucher",
      response: { body: { total: 140, objects: Array.from({ length: 100 }, () => other) } },
    };
    const fake = new FakeSevdeskClient([
      cut,
      ...CREATE_READ_ROUTES,
      saveRoute(),
      ...readBackRoutes(),
    ]);
    const { plan, output } = await executeWrite(tool, args, fake);
    expect(fake.calls.find((call) => call.path === "/Voucher")?.query).toMatchObject({
      limit: 100,
    });
    const warning =
      "The duplicate check read the first 100 vouchers sevDesk lists for this supplier and " +
      "date, and sevDesk has more: a duplicate among the others would not be found. Check " +
      "with sevdesk_vouchers_list before finalizing.";
    const warningDe =
      "Die Dublettenprüfung hat die ersten 100 Belege gelesen, die sevDesk zu diesem " +
      "Lieferanten und Datum listet, und sevDesk hat mehr: Eine Dublette darunter würde nicht " +
      "erkannt. Prüfe vor dem Fertigstellen mit sevdesk_vouchers_list.";
    expect(plan.preview.warnings[0]).toBe(warning);
    expect(plan.previewDe?.warnings[0]).toBe(warningDe);
    expect(output.data.notes).toEqual([warning]);
    expect(output.data.notesDe).toEqual([warningDe]);
  });

  it("counts a full page without total as cut, and a short one as complete", async () => {
    const other = { ...draftRow(), id: "2054", description: "ER-2026-0999" };
    // `total: null`: a page without a usable count (see the fake client).
    const page = (length: number): FakeRoute => ({
      path: "/Voucher",
      response: { body: { total: null, objects: Array.from({ length }, () => other) } },
    });
    const full = await prepareWrite(tool, args, client([page(100)]));
    expect(full.preview.warnings.join(" ")).toContain("The duplicate check read the first 100");
    const short = await prepareWrite(tool, args, client([page(99)]));
    expect(short.preview.warnings.join(" ")).not.toContain("duplicate check");
  });

  it("notes a gross total that differs from the preview", async () => {
    const fake = new FakeSevdeskClient([
      ...CREATE_READ_ROUTES,
      saveRoute(),
      ...readBackRoutes(draftRow({ sumGross: "120" }), [positionRow()]),
    ]);
    const { output } = await executeWrite(tool, args, fake);
    expect(output.data.notes).toEqual([
      "sevDesk computed a gross total of 120.00 EUR; the preview expected 119.00 EUR. Check the " +
        "positions and amountMode (gross/net) before finalizing.",
    ]);
  });

  it("warns that a draft without a Belegnummer cannot be finalized yet (D-080)", async () => {
    const warning =
      "No Belegnummer: sevDesk saves the draft but books it only with one (D-080); add it with " +
      "sevdesk_voucher_update_draft (number) before finalizing.";
    const { number: _number, ...withoutNumber } = args;
    const without = await prepareWrite(tool, withoutNumber, client());
    expect(without.preview.warnings).toContain(warning);
    const withNumber = await prepareWrite(tool, args, client());
    expect(withNumber.preview.warnings).not.toContain(warning);
  });

  it("warns about a payment deadline before the voucher date", async () => {
    const { preview } = await prepareWrite(
      tool,
      { ...args, paymentDeadline: "2026-11-01" },
      client(),
    );
    expect(preview.warnings).toContain(
      "The payment deadline 2026-11-01 is before the voucher date 2026-11-02.",
    );
    expect(preview.facts).toContainEqual({
      label: "Payment deadline (Fälligkeit)",
      value: "2026-11-01",
    });
  });

  it("keeps working when the undocumented AccountDatev list fails (labels from the guidance)", async () => {
    const fake = new FakeSevdeskClient([
      {
        path: "/AccountDatev",
        response: { error: new SevdeskError({ kind: "server", message: "Down." }) },
      },
      version2Route,
      regularRoute,
      guidanceRoute,
      contactRoute,
      voucherListRoute(),
    ]);
    const { preview } = await prepareWrite(tool, args, fake);
    expect(preview.facts.find((f) => f.label === "Position 1")?.value).toMatch(
      /^6815 Bürobedarf \(account 4266\)/,
    );
  });

  it("rethrows an AccountDatev failure that breaks every read (auth)", async () => {
    const auth = new SevdeskError({ kind: "auth", status: 401, message: "Token rejected." });
    const fake = new FakeSevdeskClient([
      { path: "/AccountDatev", response: { error: auth } },
      ...CREATE_READ_ROUTES.filter((route) => route !== accountsRoute),
    ]);
    await expect(prepareWrite(tool, args, fake)).rejects.toBe(auth);
  });
});

function missingContact(id: number): FakeRoute {
  return {
    path: `/Contact/${String(id)}`,
    response: { error: new SevdeskError({ kind: "not_found", message: "Not found." }) },
  };
}
