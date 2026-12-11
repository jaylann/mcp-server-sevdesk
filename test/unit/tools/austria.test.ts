/**
 * Austrian sevDesk accounts (chart of accounts skrAt, issue #10): the server detects them, reports
 * the country in `sevdesk_account_info`, and refuses the features that apply German tax law
 * (UStVA, UStG tax rules, §13b audits, tax-rule drafts and vouchers) instead of answering them
 * with German rules. Nothing is written in any of these cases.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { voucherRegime } from "../../../src/domain/drafts/voucher-checks.js";
import { SevdeskError } from "../../../src/sevdesk/errors.js";
import { invoiceCreateDraftTool } from "../../../src/tools/invoices/draft-create.js";
import { accountInfoTool } from "../../../src/tools/meta/account-info.js";
import { referenceLookupTool } from "../../../src/tools/meta/reference-lookup.js";
import { recordsAuditTool } from "../../../src/tools/reports/audit.js";
import { vatPreviewAtTool, vatSummaryTool } from "../../../src/tools/reports/tax-tools.js";
import { taxRuleSuggestTool } from "../../../src/tools/reports/vat-tools.js";
import { type FakeRoute, FakeSevdeskClient, testContext } from "../../helpers/fake-client.js";
import { prepareWrite } from "../../helpers/write-tools.js";
import { invoiceCreateArgs, invoiceCreateRoutes, withRoutes } from "./drafts/routes.js";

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
      /^Austrian account \(chart of accounts skrAt\): VAT rates/,
    );
    expect(result.data.notes.join(" ")).not.toContain("0, 7 or 19 %");
    expect(result.summary).toBe(
      "sevDesk bookkeeping system 1.0, Austrian account, regular VAT, 2 users; allowed tiers: read.",
    );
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
    expect(error.message).toContain(
      "The VAT summary (UStVA boxes, ZM; use sevdesk_vat_preview_at for the U 30)",
    );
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

  it("a voucher with tax rules", async () => {
    const fake = new FakeSevdeskClient([AUSTRIA]);
    await blocked(voucherRegime(fake, { cacheOwner: {}, files: testContext(fake).files }), fake);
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
