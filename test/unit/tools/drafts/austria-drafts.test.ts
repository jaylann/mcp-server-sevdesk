/**
 * Sales drafts on an Austrian sevDesk account (chart skrAt) on bookkeeping system 1.0 (issue #10):
 * tax rules map to the 1.0 tax types the account's own documents carry, with Austrian rates
 * (0, 10, 13, 20 %): `default` for domestic sales, `custom` with the account's 0 % tax set for
 * reverse charge to EU business customers, `noteu` for customers outside the EU. German-only
 * rules, German rates and Update 2.0 are refused before anything is sent.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  AUSTRIAN_DRAFT_WARNING,
  AUSTRIAN_DRAFT_WARNING_DE,
} from "../../../../src/domain/drafts/austria.js";
import { SevdeskError } from "../../../../src/sevdesk/errors.js";
import { creditNoteCreateDraftTool } from "../../../../src/tools/credit-notes/draft-create.js";
import { invoiceCreateDraftTool } from "../../../../src/tools/invoices/draft-create.js";
import { invoiceCreateRecurringTool } from "../../../../src/tools/invoices/recurring-create.js";
import { invoiceUpdateRecurringTool } from "../../../../src/tools/invoices/recurring-update.js";
import { orderCreateDraftTool } from "../../../../src/tools/orders/draft-create.js";
import { orderUpdateDraftTool } from "../../../../src/tools/orders/draft-update.js";
import type { AnyWriteToolDefinition } from "../../../../src/tools/types.js";
import { type FakeRoute, FakeSevdeskClient, loadFixture } from "../../../helpers/fake-client.js";
import { prepareWrite } from "../../../helpers/write-tools.js";
import {
  templateChangeRoutes,
  templatePositionRows,
  templateRow,
} from "../invoices/recurring-manage-routes.js";
import { recurringCreateArgs, recurringCreateRoutes } from "../invoices/recurring-routes.js";
import {
  creditNoteCreateArgs,
  creditNoteCreateRoutes,
  invoiceCreateRoutes,
  orderCreateRoutes,
  orderUpdateRoutes,
  version1Route,
  withRoutes,
} from "./routes.js";

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-11T12:00:00+01:00") });
});

afterEach(() => {
  vi.useRealTimers();
});

const AUSTRIA: FakeRoute = {
  path: "/SevClient",
  response: { fixture: "meta/sev-client-austria.json" },
};
const TAX_SETS: FakeRoute = {
  path: "/TaxSet",
  response: { fixture: "meta/tax-sets-austria.json" },
};

/** An Austrian 1.0 account in front of `routes`. */
function austrian(routes: readonly FakeRoute[], ...extra: FakeRoute[]): FakeRoute[] {
  return withRoutes(routes, AUSTRIA, version1Route, TAX_SETS, ...extra);
}

/** The Austrian account as a Kleinunternehmer (§ 6 Abs. 1 Z 27 UStG 1994). */
const AUSTRIA_SMALL: FakeRoute = (() => {
  const row = (
    loadFixture("meta/sev-client-austria.json").body as {
      objects: Record<string, unknown>[];
    }
  ).objects[0];
  return { path: "/SevClient", response: { body: { objects: [{ ...row, smallSettlement: 1 }] } } };
})();

/** An Austrian 1.0 Kleinunternehmer account in front of `routes`. */
function austrianSmall(routes: readonly FakeRoute[], ...extra: FakeRoute[]): FakeRoute[] {
  return withRoutes(routes, AUSTRIA_SMALL, version1Route, TAX_SETS, ...extra);
}

const offerAt20 = {
  contactId: 1001,
  type: "offer",
  positions: [
    { name: "Entwicklung", quantity: 3, unitPrice: "10.00", taxRate: 20 },
    { name: "Bauteile", quantity: 1, unitPrice: "25.00", taxRate: 10 },
  ],
};

interface Prepared {
  readonly preview: { readonly warnings: readonly string[]; readonly facts: readonly unknown[] };
  readonly state: { readonly body: Record<string, Record<string, unknown> & unknown[]> };
}

async function plan(tool: AnyWriteToolDefinition, args: unknown, routes: readonly FakeRoute[]) {
  const client = new FakeSevdeskClient(routes);
  const prepared = (await prepareWrite(tool, args, client)) as Prepared;
  expect(client.writes()).toEqual([]);
  return { client, prepared };
}

async function refusal(
  tool: AnyWriteToolDefinition,
  args: unknown,
  routes: readonly FakeRoute[],
): Promise<SevdeskError> {
  const client = new FakeSevdeskClient(routes);
  const error: unknown = await prepareWrite(tool, args, client).catch((thrown: unknown) => thrown);
  expect(error).toBeInstanceOf(SevdeskError);
  expect(client.writes()).toEqual([]);
  return error as SevdeskError;
}

describe("offers (sevdesk_order_create_draft) on an Austrian 1.0 account", () => {
  it("writes domestic sales as taxType default with Austrian rates and texts", async () => {
    const { prepared } = await plan(orderCreateDraftTool, offerAt20, austrian(orderCreateRoutes));
    const order = prepared.state.body["order"] as Record<string, unknown>;
    expect(order).toMatchObject({
      taxType: "default",
      taxRate: 0,
      taxText: "Umsatzsteuerpflichtige Umsätze (Österreich)",
      smallSettlement: false,
    });
    expect(order).not.toHaveProperty("taxRule");
    expect(order).not.toHaveProperty("taxSet");
    const positions = prepared.state.body["orderPosSave"] as unknown as Record<string, unknown>[];
    expect(positions.map((position) => position["taxRate"])).toEqual([20, 10]);
    expect(prepared.preview.warnings).toContain(AUSTRIAN_DRAFT_WARNING);
  });

  it("refuses German rates with the Austrian ones in the message", async () => {
    const error = await refusal(
      orderCreateDraftTool,
      {
        ...offerAt20,
        positions: [{ name: "Beratung", quantity: 1, unitPrice: "10", taxRate: 7 }],
      },
      austrian(orderCreateRoutes),
    );
    expect(error.kind).toBe("validation");
    expect(error.message).toContain("Tax rule 1 allows 0, 4.9, 10, 13, 20 %.");
  });

  it("writes 4.9 % (basic foods since July 2026) and refuses 19 % (Jungholz, Mittelberg)", async () => {
    const at = (taxRate: number) => ({
      ...offerAt20,
      positions: [{ name: "Brot", quantity: 1, unitPrice: "10", taxRate }],
    });
    const { prepared } = await plan(orderCreateDraftTool, at(4.9), austrian(orderCreateRoutes));
    const positions = prepared.state.body["orderPosSave"] as unknown as Record<string, unknown>[];
    expect(positions.map((position) => position["taxRate"])).toEqual([4.9]);
    const enclave = await refusal(orderCreateDraftTool, at(19), austrian(orderCreateRoutes));
    expect(enclave.message).toContain("Jungholz and Mittelberg");
  });

  it("writes reverse charge (rule 21) as taxType custom with the account's 0 % tax set", async () => {
    const { client, prepared } = await plan(
      orderCreateDraftTool,
      {
        ...offerAt20,
        taxRuleId: 21,
        positions: [{ name: "Entwicklung", quantity: 1, unitPrice: "100.00" }],
      },
      austrian(orderCreateRoutes),
    );
    expect(prepared.state.body["order"]).toMatchObject({
      taxType: "custom",
      taxSet: { id: 7001, objectName: "TaxSet" },
      taxRate: 0,
      taxText: "Übergang der Steuerschuld auf den Leistungsempfänger (Reverse Charge)",
    });
    expect(client.callsTo("/TaxSet")).toHaveLength(1);
  });

  it("refuses reverse charge when the account has no single 0 % tax set", async () => {
    const two = loadFixture("meta/tax-sets-austria.json").body as {
      objects: Record<string, unknown>[];
    };
    const error = await refusal(
      orderCreateDraftTool,
      { ...offerAt20, taxRuleId: 21, positions: [{ name: "X", quantity: 1, unitPrice: "1" }] },
      withRoutes(orderCreateRoutes, AUSTRIA, version1Route, {
        path: "/TaxSet",
        response: {
          body: { objects: [...two.objects, { ...two.objects[0], id: "7004", text: "Kopie" }] },
        },
      }),
    );
    expect(error.kind).toBe("validation");
    expect(error.message).toContain("2 active 0 % tax sets (ids 7001, 7004)");
  });

  it("refuses reverse charge when the tax set list may be incomplete", async () => {
    const sets = loadFixture("meta/tax-sets-austria.json").body as {
      objects: Record<string, unknown>[];
    };
    // One eligible set on the page, but sevDesk counts more rows than were read.
    const error = await refusal(
      orderCreateDraftTool,
      { ...offerAt20, taxRuleId: 21, positions: [{ name: "X", quantity: 1, unitPrice: "1" }] },
      withRoutes(orderCreateRoutes, AUSTRIA, version1Route, {
        path: "/TaxSet",
        response: { body: { objects: sets.objects, total: 1001 } },
      }),
    );
    expect(error.kind).toBe("validation");
    expect(error.message).toContain("more tax sets than one read returns");
  });

  it("maps customers outside the EU (rule 17) to taxType noteu", async () => {
    const { prepared } = await plan(
      orderCreateDraftTool,
      { ...offerAt20, taxRuleId: 17, positions: [{ name: "X", quantity: 1, unitPrice: "1" }] },
      austrian(orderCreateRoutes),
    );
    expect(prepared.state.body["order"]).toMatchObject({
      taxType: "noteu",
      taxText: "Nicht im Inland steuerbare Leistung",
    });
  });

  it("refuses a German-only rule", async () => {
    const error = await refusal(
      orderCreateDraftTool,
      { ...offerAt20, taxRuleId: 5, positions: [{ name: "X", quantity: 1, unitPrice: "1" }] },
      austrian(orderCreateRoutes),
    );
    expect(error.kind).toBe("validation");
    expect(error.message).toMatch(
      /^On this Austrian sevDesk account orders take tax rule 1, 2, 3, 11, 17, 21/,
    );
  });

  it("refuses an Austrian account on Update 2.0 (not seen yet)", async () => {
    const error = await refusal(
      orderCreateDraftTool,
      offerAt20,
      withRoutes(orderCreateRoutes, AUSTRIA, TAX_SETS),
    );
    expect(error.kind).toBe("blocked");
    expect(error.message).toContain("Writing orders on sevDesk Update 2.0");
  });
});

describe("other sales drafts on an Austrian 1.0 account", () => {
  it("invoices use the same mapping", async () => {
    const { prepared } = await plan(
      invoiceCreateDraftTool,
      { contactId: 1001, positions: offerAt20.positions },
      austrian(invoiceCreateRoutes),
    );
    expect(prepared.state.body["invoice"]).toMatchObject({ taxType: "default", taxRate: 0 });
    expect(prepared.preview.warnings).toContain(AUSTRIAN_DRAFT_WARNING);
  });

  it("an offer update keeps a stored reverse-charge tax set and checks new rates against it", async () => {
    const stored = loadFixture("drafts/order-3102-draft.json").body as {
      objects: Record<string, unknown>[];
    };
    const order = {
      ...stored.objects[0],
      taxRule: null,
      taxType: "custom",
      taxSet: { id: "7001", objectName: "TaxSet" },
      taxText: "Reverse Charge",
    };
    const positions = loadFixture("drafts/order-positions-3102.json").body as {
      objects: Record<string, unknown>[];
    };
    const zeroRated = positions.objects.map((row) => ({ ...row, taxRate: "0" }));
    const routes = austrian(
      orderUpdateRoutes,
      {
        path: "/Order/3102",
        query: { embed: "contact" },
        response: { body: { objects: [order] } },
      },
      { path: "/Order/3102", response: { body: { objects: [order] } } },
      {
        path: "/OrderPos",
        query: { "order[id]": 3102 },
        response: { body: { objects: zeroRated } },
      },
    );
    const { client, prepared } = await plan(
      orderUpdateDraftTool,
      { id: 3102, positions: [{ name: "Entwicklung", quantity: 2, unitPrice: "50" }] },
      routes,
    );
    expect(prepared.state.body["order"]).toMatchObject({
      taxType: "custom",
      taxSet: { id: 7001, objectName: "TaxSet" },
    });
    // Read once to see that the stored set is at 0 %; the account's set is not picked again.
    expect(client.callsTo("/TaxSet")).toHaveLength(1);

    const error = await refusal(
      orderUpdateDraftTool,
      { id: 3102, positions: [{ name: "Entwicklung", quantity: 2, unitPrice: "50", taxRate: 20 }] },
      routes,
    );
    expect(error.kind).toBe("validation");
    expect(error.message).toContain("Tax rule 21 allows 0 %.");
  });
});

describe("underachievement credit notes on an Austrian 1.0 account", () => {
  const source = loadFixture("invoices/invoice-1001.json").body as {
    objects: Record<string, unknown>[];
  };
  const positions = loadFixture("invoices/invoice-positions-1001.json").body as {
    objects: Record<string, unknown>[];
  };
  /** Invoice 1001 as an Austrian 1.0 invoice with `fields`, its positions at `rate`. */
  function sourceRoutes(fields: Record<string, unknown>, rate: string): FakeRoute[] {
    const invoice = { ...source.objects[0], taxRule: null, ...fields };
    return [
      {
        path: "/Invoice/1001",
        query: { embed: "contact" },
        response: { body: { objects: [invoice] } },
      },
      {
        path: "/InvoicePos",
        query: { "invoice[id]": 1001 },
        response: {
          body: { objects: positions.objects.map((row) => ({ ...row, taxRate: rate })) },
        },
      },
    ];
  }
  const args = {
    ...creditNoteCreateArgs,
    positions: [{ name: "Teilgutschrift", quantity: 1, unitPrice: 10 }],
  };

  it("keeps the source invoice's tax type (eu) when the call names no rule", async () => {
    const { prepared } = await plan(
      creditNoteCreateDraftTool,
      args,
      austrian(creditNoteCreateRoutes, ...sourceRoutes({ taxType: "eu" }, "0")),
    );
    expect(prepared.state.body["creditNote"]).toMatchObject({ taxType: "eu", taxRate: 0 });
  });

  it("keeps a custom source invoice's own 0 % tax set", async () => {
    // Two 0 % sets: the account's set could not be picked, the source's own one is kept.
    const twoSets: FakeRoute = {
      path: "/TaxSet",
      response: {
        body: {
          objects: [
            { id: "7001", objectName: "TaxSet", taxRate: "0", active: "1", hidden: "0" },
            { id: "7009", objectName: "TaxSet", taxRate: "0", active: "1", hidden: "0" },
          ],
        },
      },
    };
    const { prepared } = await plan(
      creditNoteCreateDraftTool,
      args,
      withRoutes(
        creditNoteCreateRoutes,
        AUSTRIA,
        version1Route,
        twoSets,
        ...sourceRoutes({ taxType: "custom", taxSet: { id: "7009", objectName: "TaxSet" } }, "0"),
      ),
    );
    expect(prepared.state.body["creditNote"]).toMatchObject({
      taxType: "custom",
      taxSet: { id: 7009, objectName: "TaxSet" },
    });
  });

  it("asks for taxRuleId when the source invoice's custom tax set is not at 0 %", async () => {
    const error = await refusal(
      creditNoteCreateDraftTool,
      args,
      austrian(
        creditNoteCreateRoutes,
        ...sourceRoutes({ taxType: "custom", taxSet: { id: "7002", objectName: "TaxSet" } }, "20"),
      ),
    );
    expect(error.kind).toBe("validation");
    expect(error.message).toContain("Pass taxRuleId");
  });

  it("asks for taxRuleId when the source invoice's tax type does not say", async () => {
    const error = await refusal(
      creditNoteCreateDraftTool,
      args,
      austrian(creditNoteCreateRoutes, ...sourceRoutes({ taxType: null }, "20")),
    );
    expect(error.kind).toBe("validation");
    expect(error.message).toContain("Pass taxRuleId");

    const { prepared } = await plan(
      creditNoteCreateDraftTool,
      { ...args, taxRuleId: 1 },
      austrian(creditNoteCreateRoutes, ...sourceRoutes({ taxType: null }, "20")),
    );
    expect(prepared.state.body["creditNote"]).toMatchObject({ taxType: "default" });
  });
});

describe("Austrian Kleinunternehmer accounts", () => {
  it("default to rule 11 and allow reverse charge and services abroad", async () => {
    const small = await plan(
      orderCreateDraftTool,
      {
        ...offerAt20,
        positions: [{ name: "Beratung", quantity: 1, unitPrice: "10" }],
      },
      austrianSmall(orderCreateRoutes),
    );
    expect(small.prepared.state.body["order"]).toMatchObject({
      taxType: "ss",
      smallSettlement: true,
    });
    for (const [taxRuleId, taxType] of [
      [21, "custom"],
      [17, "noteu"],
    ] as const) {
      const { prepared } = await plan(
        orderCreateDraftTool,
        {
          ...offerAt20,
          taxRuleId,
          positions: [{ name: "Beratung", quantity: 1, unitPrice: "10" }],
        },
        austrianSmall(orderCreateRoutes),
      );
      expect(prepared.state.body["order"]).toMatchObject({ taxType });
    }
  });

  it("refuses domestic VAT in Austrian terms, not with the German § 19 UStG", async () => {
    const error = await refusal(
      orderCreateDraftTool,
      { ...offerAt20, taxRuleId: 1 },
      austrianSmall(orderCreateRoutes),
    );
    expect(error.kind).toBe("validation");
    expect(error.message).toContain("§ 6 Abs. 1 Z 27 UStG 1994");
    expect(error.message).not.toContain("§19 UStG");
  });

  it("an underachievement credit note of an ss invoice keeps ss without taxRuleId", async () => {
    const source = loadFixture("invoices/invoice-1001.json").body as {
      objects: Record<string, unknown>[];
    };
    const positions = loadFixture("invoices/invoice-positions-1001.json").body as {
      objects: Record<string, unknown>[];
    };
    const { prepared } = await plan(
      creditNoteCreateDraftTool,
      { ...creditNoteCreateArgs, positions: [{ name: "Teil", quantity: 1, unitPrice: 10 }] },
      austrianSmall(
        creditNoteCreateRoutes,
        {
          path: "/Invoice/1001",
          query: { embed: "contact" },
          response: { body: { objects: [{ ...source.objects[0], taxRule: null, taxType: "ss" }] } },
        },
        {
          path: "/InvoicePos",
          query: { "invoice[id]": 1001 },
          response: {
            body: { objects: positions.objects.map((row) => ({ ...row, taxRate: "0" })) },
          },
        },
      ),
    );
    expect(prepared.state.body["creditNote"]).toMatchObject({
      taxType: "ss",
      smallSettlement: true,
    });
  });
});

describe("custom tax sets other than reverse charge", () => {
  it("an offer update with a 20 % custom set asks for taxRuleId instead of writing 0 %", async () => {
    const stored = loadFixture("drafts/order-3102-draft.json").body as {
      objects: Record<string, unknown>[];
    };
    const order = {
      ...stored.objects[0],
      taxRule: null,
      taxType: "custom",
      taxSet: { id: "7002", objectName: "TaxSet" },
    };
    const error = await refusal(
      orderUpdateDraftTool,
      { id: 3102, positions: [{ name: "Entwicklung", quantity: 2, unitPrice: "50" }] },
      austrian(
        orderUpdateRoutes,
        {
          path: "/Order/3102",
          query: { embed: "contact" },
          response: { body: { objects: [order] } },
        },
        { path: "/Order/3102", response: { body: { objects: [order] } } },
      ),
    );
    expect(error.kind).toBe("validation");
    expect(error.message).toContain("Pass taxRuleId as well");
  });
});

describe("documents this server does not write on an Austrian account", () => {
  it("refuses provision credit notes up front", async () => {
    const error = await refusal(
      creditNoteCreateDraftTool,
      {
        contactId: 1001,
        bookingCategory: "provision",
        positions: [{ name: "Provision", quantity: 1, unitPrice: 10 }],
      },
      austrian(creditNoteCreateRoutes),
    );
    expect(error.kind).toBe("blocked");
    expect(error.message).toContain("provision credit notes");
  });
});

describe("recurring invoice templates on an Austrian 1.0 account", () => {
  it("the create preview carries the Austrian warning in English and German", async () => {
    const client = new FakeSevdeskClient(austrian(recurringCreateRoutes));
    const prepared = (await prepareWrite(
      invoiceCreateRecurringTool,
      { ...recurringCreateArgs, startDate: "2026-12-15", positions: offerAt20.positions },
      client,
    )) as unknown as {
      preview: { warnings: string[] };
      previewDe: { warnings: string[] };
    };
    expect(prepared.preview.warnings).toContain(AUSTRIAN_DRAFT_WARNING);
    expect(prepared.previewDe.warnings).toContain(AUSTRIAN_DRAFT_WARNING_DE);
    expect(client.writes()).toEqual([]);
  });

  it("the update preview carries it when positions change", async () => {
    const row = templateRow({ taxRule: null, taxType: "default" });
    const client = new FakeSevdeskClient(
      austrian(templateChangeRoutes(row, templatePositionRows())),
    );
    const prepared = (await prepareWrite(
      invoiceUpdateRecurringTool,
      { id: 2301, positions: [{ name: "Wartung", quantity: 1, unitPrice: "200.00", taxRate: 20 }] },
      client,
    )) as unknown as { preview: { warnings: string[] }; previewDe: { warnings: string[] } };
    expect(prepared.preview.warnings).toContain(AUSTRIAN_DRAFT_WARNING);
    expect(prepared.previewDe.warnings).toContain(AUSTRIAN_DRAFT_WARNING_DE);
    expect(client.writes()).toEqual([]);
  });
});
