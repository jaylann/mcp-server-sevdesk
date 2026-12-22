/**
 * Austrian sevDesk accounts (chart of accounts skrAt, issue #10): the server detects them, reports
 * the country in `sevdesk_account_info`, and refuses the features that apply German tax law
 * (UStVA, UStG tax rules, §13b audits, tax-rule drafts and vouchers) instead of answering them
 * with German rules. Nothing is written in any of these cases.
 */
import { copyFile, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { parseEInvoice } from "../../../src/domain/einvoice/parse.js";
import { planVoucherFromEInvoice } from "../../../src/domain/einvoice/voucher-suggestion.js";
import { SevdeskError } from "../../../src/sevdesk/errors.js";
import { invoiceCreateDraftTool } from "../../../src/tools/invoices/draft-create.js";
import { invoiceEInvoicePreflightTool } from "../../../src/tools/invoices/einvoice-preflight.js";
import { accountInfoTool } from "../../../src/tools/meta/account-info.js";
import { referenceLookupTool } from "../../../src/tools/meta/reference-lookup.js";
import { recordsAuditTool } from "../../../src/tools/reports/audit.js";
import { vatPreviewAtTool, vatSummaryTool } from "../../../src/tools/reports/tax-tools.js";
import { taxRuleSuggestTool } from "../../../src/tools/reports/vat-tools.js";
import type { AnyWriteToolDefinition } from "../../../src/tools/types.js";
import { voucherCreateDraftTool } from "../../../src/tools/vouchers/draft-create.js";
import { voucherUpdateDraftTool } from "../../../src/tools/vouchers/draft-update.js";
import { voucherFinalizeTool } from "../../../src/tools/vouchers/finalize.js";
import { voucherImportEInvoiceTool } from "../../../src/tools/vouchers/import-einvoice.js";
import { voucherRecognizeReceiptTool } from "../../../src/tools/vouchers/recognize-receipt.js";
import { type FakeRoute, FakeSevdeskClient, testContext } from "../../helpers/fake-client.js";
import { prepareWrite } from "../../helpers/write-tools.js";
import { u30Routes, u30Scenario } from "../domain/reports/u30-routes.js";
import { AUSTRIA_SMALL } from "./drafts/austria-routes.js";
import { invoiceCreateArgs, invoiceCreateRoutes, withRoutes } from "./drafts/routes.js";
import {
  draftRow,
  positionsRoute,
  version1Route,
  version2Route,
  voucherRoute,
} from "./vouchers/routes.js";
import { CREATE_ARGS as VOUCHER_ARGS } from "./vouchers/wire.js";

const E_INVOICE = fileURLToPath(
  new URL("../../fixtures/einvoice/kosit/01.01a-INVOICE_uncefact.xml", import.meta.url),
);

const RECEIPT = fileURLToPath(
  new URL("../../fixtures/einvoice/generated/plain-receipt.pdf", import.meta.url),
);

const AUSTRIA: FakeRoute = {
  path: "/SevClient",
  response: { fixture: "meta/sev-client-austria.json" },
};

const REFUSAL = /^This is an Austrian sevDesk account \(chart of accounts skrAt\)\. /;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-01T12:00:00+01:00") });
});

afterEach(() => {
  vi.useRealTimers();
});

async function blocked(run: Promise<unknown>, client: FakeSevdeskClient): Promise<SevdeskError> {
  const error: unknown = await run.then(
    () => undefined,
    (thrown: unknown) => thrown,
  );
  expect(error).toBeInstanceOf(SevdeskError);
  expect((error as SevdeskError).kind).toBe("blocked");
  expect((error as SevdeskError).message).toMatch(REFUSAL);
  expect(client.writes()).toEqual([]);
  return error as SevdeskError;
}

describe("sevdesk_account_info on an Austrian account", () => {
  it("reports country AT, the chart and a note on what is refused", async () => {
    const fake = new FakeSevdeskClient([
      {
        path: "/Tools/bookkeepingSystemVersion",
        response: { body: { objects: { version: "1.0" } } },
      },
      { path: "/SevUser", response: { fixture: "meta/sev-users.json" } },
      AUSTRIA,
    ]);
    const result = await accountInfoTool.handler({}, testContext(fake));
    expect(accountInfoTool.output.parse(result.data)).toEqual(result.data);
    expect(result.data.country).toBe("AT");
    expect(result.data.chartOfAccounts).toBe("skrat");
    expect(result.data.taxRegime).toBe("regular");
    expect(result.data.notes[1]).toMatch(
      /^Austrian account \(chart of accounts skrAt\)\. It charges VAT: .*0, 4\.9, 10, 13 or 20 %/,
    );
    expect(result.data.notes.join(" ")).not.toContain("0, 7 or 19 %");
    expect(result.summary).toBe(
      "sevDesk bookkeeping system 1.0, Austrian account, regular VAT, 2 users; allowed tiers: read.",
    );
  });
});

describe("the account notes follow the regulation and the version", () => {
  const info = async (account: FakeRoute, version: FakeRoute) => {
    const fake = new FakeSevdeskClient([
      version,
      { path: "/SevUser", response: { fixture: "meta/sev-users.json" } },
      account,
    ]);
    const result = await accountInfoTool.handler({}, testContext(fake));
    return { notes: result.data.notes.join(" "), summary: result.summary };
  };

  it("offer a Kleinunternehmer only the rules that work there, in Austrian terms", async () => {
    const { notes, summary } = await info(AUSTRIA_SMALL, version1Route);
    expect(notes).toContain("use tax rule 11 (the default)");
    expect(notes).toContain("1 and 3 are refused");
    expect(`${notes} ${summary}`).not.toContain("§19");
    expect(summary).toContain("Austrian account, Kleinunternehmer,");
  });

  it("offer nothing but reading on Update 2.0", async () => {
    const { notes } = await info(AUSTRIA, version2Route);
    expect(notes).toContain("on Update 2.0, which this server has not seen yet");
    expect(notes).not.toContain("take taxRuleId 1");
  });
});

describe("German-law features are refused on an Austrian account", () => {
  it("sevdesk_vat_summary (UStVA)", async () => {
    const fake = new FakeSevdeskClient([AUSTRIA]);
    const error = await blocked(
      vatSummaryTool.handler(
        vatSummaryTool.input.parse({ year: 2026, month: 11 }),
        testContext(fake),
      ),
      fake,
    );
    expect(error.message).toContain("Use sevdesk_vat_preview_at");
    expect(error.message).not.toContain("web app");
    expect(fake.calls.map((call) => call.path)).toEqual(["/SevClient"]);
  });

  it("sevdesk_tax_rule_suggest", async () => {
    const fake = new FakeSevdeskClient([AUSTRIA]);
    await blocked(
      taxRuleSuggestTool.handler(
        taxRuleSuggestTool.input.parse({
          country: "AT",
          customerType: "business",
          supply: "services",
        }),
        testContext(fake),
      ),
      fake,
    );
  });

  it("sevdesk_records_audit check vat and reverse_charge", async () => {
    for (const check of ["vat", "reverse_charge"] as const) {
      const fake = new FakeSevdeskClient([AUSTRIA]);
      await blocked(
        recordsAuditTool.handler(
          recordsAuditTool.input.parse({ check, year: 2026, month: 11 }),
          testContext(fake),
        ),
        fake,
      );
    }
  });

  it("sevdesk_reference_lookup kind=receipt_guidance explains sevDesk's 500", async () => {
    const fake = new FakeSevdeskClient([
      {
        path: "/ReceiptGuidance/forAllAccounts",
        response: {
          error: new SevdeskError({
            kind: "server",
            status: 500,
            message: "sevDesk had an internal error.",
          }),
        },
      },
      AUSTRIA,
    ]);
    const error = await blocked(
      referenceLookupTool.handler(
        referenceLookupTool.input.parse({ kind: "receipt_guidance" }),
        testContext(fake),
      ),
      fake,
    );
    expect(error.message).toContain("Kontierungshilfe");
  });

  it("the receipt guidance error stays when the settings cannot be read either", async () => {
    const failing = (path: string, message: string): FakeRoute => ({
      path,
      response: { error: new SevdeskError({ kind: "server", status: 500, message }) },
    });
    const timeout: FakeRoute = {
      path: "/SevClient",
      response: { error: new SevdeskError({ kind: "timeout", message: "settings timeout" }) },
    };
    await expect(
      referenceLookupTool.handler(
        referenceLookupTool.input.parse({ kind: "receipt_guidance" }),
        testContext(
          new FakeSevdeskClient([
            failing("/ReceiptGuidance/forAllAccounts", "guidance error"),
            timeout,
          ]),
        ),
      ),
    ).rejects.toThrow("guidance error");
  });

  it("an invoice draft on Update 2.0 (Austrian 2.0 accounts were not seen; nothing is sent)", async () => {
    const fake = new FakeSevdeskClient(withRoutes(invoiceCreateRoutes, AUSTRIA));
    await blocked(
      prepareWrite(
        invoiceCreateDraftTool,
        {
          ...invoiceCreateArgs,
          positions: [{ name: "X", quantity: 1, unitPrice: "1", taxRate: 20 }],
        },
        fake,
      ),
      fake,
    );
  });

  describe("every voucher write, before any other advice", () => {
    const VERSIONS: Readonly<Record<string, FakeRoute>> = {
      "1.0": version1Route,
      "2.0": version2Route,
    };
    // Each draft has a problem of its own, whose German advice would name a refused tool.
    const incomplete = [
      voucherRoute(draftRow({ description: null, currency: "USD", taxRule: null })),
      positionsRoute(2101, []),
    ];
    const calls: readonly (readonly [string, AnyWriteToolDefinition, unknown])[] = [
      ["create", voucherCreateDraftTool, { ...VOUCHER_ARGS }],
      ["update", voucherUpdateDraftTool, { id: 2101, number: "X" }],
      ["finalize", voucherFinalizeTool, { id: 2101 }],
      ["import", voucherImportEInvoiceTool(planVoucherFromEInvoice), { file: "rechnung.xml" }],
      ["recognize", voucherRecognizeReceiptTool(), { file: "beleg.pdf" }],
    ];
    it.each(calls)("%s", async (_name, tool, args) => {
      const dir = await mkdtemp(join(tmpdir(), "sevdesk-austria-"));
      try {
        await copyFile(E_INVOICE, join(dir, "rechnung.xml"));
        await copyFile(RECEIPT, join(dir, "beleg.pdf"));
        for (const [version, route] of Object.entries(VERSIONS)) {
          const fake = new FakeSevdeskClient([AUSTRIA, route, ...incomplete]);
          const error = await blocked(prepareWrite(tool, args, fake, { fileDirs: [dir] }), fake);
          expect(error.message, version).not.toMatch(/sevdesk_voucher_|Update 2\.0/);
          expect(fake.calls.map((call) => call.path)).toEqual(["/SevClient"]);
        }
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });
  });

  it("sevdesk_einvoice_parse: the reason comes first, and no German tax rule is suggested", async () => {
    const parsed = await parseEInvoice(await readFile(E_INVOICE), { fileName: "rechnung.xml" });
    const fake = new FakeSevdeskClient([
      AUSTRIA,
      { path: "/Contact", response: { fixture: "contacts/contacts-list.json" } },
    ]);
    const suggestion = await planVoucherFromEInvoice(parsed, { client: fake, cacheOwner: {} });
    expect(suggestion.blocking[0]).toMatch(REFUSAL);
    expect(suggestion).not.toHaveProperty("taxRuleId");
    expect(suggestion.taxRuleReason).toContain("Austrian account");
  });

  it("sevdesk_invoice_einvoice_preflight", async () => {
    const fake = new FakeSevdeskClient([
      AUSTRIA,
      { path: "/Invoice/1001", response: { fixture: "invoices/invoice-1001.json" } },
    ]);
    const error = await blocked(
      invoiceEInvoicePreflightTool.handler(
        invoiceEInvoicePreflightTool.input.parse({ id: 1001 }),
        testContext(fake),
      ),
      fake,
    );
    expect(error.message).toContain("XRechnung");
  });
});

describe("sevdesk_vat_preview_at (U 30)", () => {
  const VERSION_1: FakeRoute = {
    path: "/Tools/bookkeepingSystemVersion",
    response: { body: { objects: { version: "1.0" } } },
  };
  const VERSION_2: FakeRoute = {
    path: "/Tools/bookkeepingSystemVersion",
    response: { fixture: "meta/bookkeeping-system-version.json" },
  };
  const EMPTY_LISTS: FakeRoute[] = ["/Invoice", "/CreditNote", "/Voucher"].map((path) => ({
    path,
    response: { body: { objects: [] } },
  }));
  const args = vatPreviewAtTool.input.parse({ year: 2026, month: 11 });

  it("answers on an Austrian 1.0 account", async () => {
    const fake = new FakeSevdeskClient([AUSTRIA, VERSION_1, ...EMPTY_LISTS]);
    const result = await vatPreviewAtTool.handler(args, testContext(fake));
    expect(vatPreviewAtTool.output.parse(result.data)).toEqual(result.data);
    expect(result.data.lines).toEqual([]);
    expect(result.summary).toContain("(not a filing)");
  });

  it("passes the account's regulation on: no input VAT for a Kleinunternehmer", async () => {
    const purchase = u30Scenario([{ kind: "expense_voucher", date: "2026-11-05", rate: "20" }]);
    const fake = new FakeSevdeskClient([AUSTRIA_SMALL, VERSION_1, ...u30Routes(purchase)]);
    const { data } = await vatPreviewAtTool.handler(args, testContext(fake));
    expect(vatPreviewAtTool.output.parse(data)).toEqual(data);
    expect(data.inputTaxNotDeductible?.amount).toBe("20.00");
    expect(data.estimate?.amount.amount).toBe("0.00");
    expect(fake.writes()).toEqual([]);
  });

  it("is refused on a German account and on an Austrian account on Update 2.0", async () => {
    const german = new FakeSevdeskClient([
      { path: "/SevClient", response: { fixture: "drafts/sev-client.json" } },
    ]);
    const notAustrian: unknown = await vatPreviewAtTool
      .handler(args, testContext(german))
      .catch((thrown: unknown) => thrown);
    expect((notAustrian as SevdeskError).kind).toBe("validation");

    const fake = new FakeSevdeskClient([AUSTRIA, VERSION_2]);
    const error: unknown = await vatPreviewAtTool
      .handler(args, testContext(fake))
      .catch((thrown: unknown) => thrown);
    expect((error as SevdeskError).kind).toBe("blocked");
    expect((error as SevdeskError).message).toContain("Update 2.0");
  });
});
