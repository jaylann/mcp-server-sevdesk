/**
 * Sales drafts on Austrian accounts, case by case (final audit of PR #178, 2026-12): regime
 * switches, credit notes against their source invoice, tax sets, the order of the checks, and the
 * rule that every tax rule an error suggests also works.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AUSTRIAN_DRAFT_WARNING } from "../../../../src/domain/drafts/austria.js";
import { creditNoteCreateDraftTool } from "../../../../src/tools/credit-notes/draft-create.js";
import { creditNoteUpdateDraftTool } from "../../../../src/tools/credit-notes/draft-update.js";
import { invoiceUpdateRecurringTool } from "../../../../src/tools/invoices/recurring-update.js";
import { orderCreateDraftTool } from "../../../../src/tools/orders/draft-create.js";
import { orderUpdateDraftTool } from "../../../../src/tools/orders/draft-update.js";
import type { FakeRoute } from "../../../helpers/fake-client.js";
import {
  templateChangeRoutes,
  templatePositionRows,
  templateRow,
} from "../invoices/recurring-manage-routes.js";
import {
  AUSTRIA,
  austrian,
  austrianSmall,
  CREDIT_NOTE_ID,
  plan,
  type Prepared,
  refused,
  rowsOf,
  sourceInvoiceRoutes,
  storedCreditNoteRoutes,
  storedOrderRoutes,
  TAX_SETS,
  taxSetsRoute,
} from "./austria-routes.js";
import {
  creditNoteCreateArgs,
  creditNoteCreateRoutes,
  creditNoteUpdateRoutes,
  orderCreateRoutes,
  orderUpdateRoutes,
  unknownRegimeRoute,
  withRoutes,
} from "./routes.js";

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-11T12:00:00+01:00") });
});

afterEach(() => {
  vi.useRealTimers();
});

const position = { name: "Beratung", quantity: 1, unitPrice: "10" };
const offer = (fields: Record<string, unknown> = {}) => ({
  contactId: 1001,
  type: "offer",
  positions: [position],
  ...fields,
});
const offerAt = (taxRate: number | undefined, fields: Record<string, unknown> = {}) =>
  offer({ positions: [{ ...position, ...(taxRate === undefined ? {} : { taxRate }) }], ...fields });
const credit = (fields: Record<string, unknown> = {}) => ({
  ...creditNoteCreateArgs,
  positions: [position],
  ...fields,
});
const orderOf = (prepared: Prepared) => prepared.state.body["order"];
const creditOf = (prepared: Prepared) => prepared.state.body["creditNote"];
const taxFact = (prepared: Prepared) =>
  prepared.preview.facts.find((fact) => fact.label.startsWith("Tax") && fact.label !== "Tax text")
    ?.value;

/** The tax rules an error text recommends ("Use 11 …, 21 …, 2 or 17 …"; "Pass taxRuleId …"). */
function suggestedRules(message: string): number[] {
  const advice = /(?:Use|Pass taxRuleId) ([^.]*)\./.exec(message)?.[1] ?? "";
  return [...advice.matchAll(/(?<![\d§.])\b(1|2|3|11|17|21)\b(?! ?%)/g)].map((match) =>
    Number(match[1]),
  );
}

describe("smallSettlement on an Austrian Kleinunternehmer account", () => {
  it("is set on every document, whatever the rule", async () => {
    for (const taxRuleId of [undefined, 11, 21, 2, 17]) {
      const { prepared } = await plan(
        orderCreateDraftTool,
        offer(taxRuleId === undefined ? {} : { taxRuleId }),
        austrianSmall(orderCreateRoutes),
      );
      expect(orderOf(prepared), `rule ${String(taxRuleId)}`).toMatchObject({
        smallSettlement: true,
      });
    }
  });

  it("stays set when an update changes only the tax text", async () => {
    for (const fields of [
      { taxType: "noteu" },
      { taxType: "custom", taxSet: { id: "7001", objectName: "TaxSet" } },
    ]) {
      const { prepared } = await plan(
        orderUpdateDraftTool,
        { id: 3102, taxText: "Neuer Text" },
        austrianSmall(
          orderUpdateRoutes,
          ...storedOrderRoutes({ ...fields, smallSettlement: "1" }, "0"),
        ),
      );
      expect(orderOf(prepared)).toMatchObject({
        ...{ taxType: fields.taxType },
        smallSettlement: true,
      });
    }
  });

  it("is not set on a regular account", async () => {
    const { prepared } = await plan(
      orderCreateDraftTool,
      offer({ taxRuleId: 21 }),
      austrian(orderCreateRoutes),
    );
    expect(orderOf(prepared)).toMatchObject({ smallSettlement: false });
  });
});

describe("the tax text of a credit note", () => {
  it("is the source invoice's own text when the call names neither rule nor text", async () => {
    for (const [fields, text] of [
      [{ taxType: "noteu" }, "Steuerfreie Ausfuhrlieferung"],
      [{ taxType: "custom", taxSet: { id: "7001", objectName: "TaxSet" } }, "Steuerfrei § 6"],
    ] as const) {
      const { prepared } = await plan(
        creditNoteCreateDraftTool,
        credit(),
        austrian(creditNoteCreateRoutes, ...sourceInvoiceRoutes({ ...fields, taxText: text }, "0")),
      );
      expect(creditOf(prepared)).toMatchObject({ taxType: fields.taxType, taxText: text });
    }
  });

  it("follows the call's text or rule", async () => {
    const routes = austrian(
      creditNoteCreateRoutes,
      ...sourceInvoiceRoutes({ taxType: "noteu", taxText: "Steuerfreie Ausfuhrlieferung" }, "0"),
    );
    const named = await plan(
      creditNoteCreateDraftTool,
      credit({ taxText: "Eigener Text" }),
      routes,
    );
    expect(creditOf(named.prepared)).toMatchObject({ taxText: "Eigener Text" });
    const ruled = await plan(creditNoteCreateDraftTool, credit({ taxRuleId: 17 }), routes);
    expect(creditOf(ruled.prepared)).toMatchObject({
      taxText: "Nicht im Inland steuerbare Leistung",
    });
  });
});

describe("a regime switch since the document was written", () => {
  it("warns when an update keeps a rule that no longer fits, in both directions", async () => {
    const small = await plan(
      orderUpdateDraftTool,
      { id: 3102, positions: [{ ...position, taxRate: 20 }] },
      austrianSmall(orderUpdateRoutes, ...storedOrderRoutes({ taxType: "default" }, "20")),
    );
    expect(small.prepared.preview.warnings.join("\n")).toMatch(
      /keeps tax rule 1 .*Kleinunternehmer/,
    );
    const regular = await plan(
      orderUpdateDraftTool,
      { id: 3102, header: "Neue Fassung" },
      austrian(orderUpdateRoutes, ...storedOrderRoutes({ taxType: "ss" }, "0")),
    );
    expect(regular.prepared.preview.warnings.join("\n")).toMatch(/keeps tax rule 11 /);
    for (const { prepared } of [small, regular]) {
      expect(prepared.preview.warnings.join("\n")).not.toContain("§19 UStG");
    }
  });

  it("warns on a recurring template too, in both languages", async () => {
    const row = templateRow({ taxRule: null, taxType: "default" });
    const { prepared } = await plan(
      invoiceUpdateRecurringTool,
      { id: 2301, header: "Neue Fassung" },
      austrianSmall(templateChangeRoutes(row, templatePositionRows())),
    );
    expect(prepared.preview.warnings.join("\n")).toContain("keeps tax rule 1 ");
    expect(prepared.previewDe?.warnings.join("\n")).toContain("behält Steuerregel 1 ");
    expect(prepared.previewDe?.warnings).toHaveLength(prepared.preview.warnings.length);
  });

  it("says that a credit note for an invoice of the other regulation belongs in the web app", async () => {
    const taxed = austrianSmall(
      creditNoteCreateRoutes,
      ...sourceInvoiceRoutes({ taxType: "default" }, "20"),
    );
    for (const taxRuleId of [undefined, 1, 11]) {
      const { error } = await refused(
        creditNoteCreateDraftTool,
        credit(taxRuleId === undefined ? {} : { taxRuleId }),
        taxed,
      );
      expect(error.kind).toBe("validation");
      expect(error.message, `rule ${String(taxRuleId)}`).toContain("under the other regulation");
      expect(error.message).toContain("sevDesk web app");
      expect(suggestedRules(error.message)).toEqual([]);
    }
    const exempt = await refused(
      creditNoteCreateDraftTool,
      credit(),
      austrian(creditNoteCreateRoutes, ...sourceInvoiceRoutes({ taxType: "ss" }, "0")),
    );
    expect(exempt.error.message).toContain("under the other regulation");
  });
});

describe("a credit note against its source invoice (review of 2026-12-22)", () => {
  const custom = { taxType: "custom", taxSet: { id: "7001", objectName: "TaxSet" } };
  /** The stored draft credit note with a source invoice, both with these 1.0 tax fields. */
  const stored = (note: Record<string, unknown>, source: Record<string, unknown>, rate: string) => [
    ...storedCreditNoteRoutes(note, rate),
    ...sourceInvoiceRoutes(source, rate),
  ];

  it("writes the invoice's whole tax text, however long", async () => {
    const long = `Steuerschuldnerschaft des Leistungsempfängers ${"gemäß Richtlinie ".repeat(15)}Ende`;
    const { prepared } = await plan(
      creditNoteCreateDraftTool,
      credit(),
      austrian(creditNoteCreateRoutes, ...sourceInvoiceRoutes({ ...custom, taxText: long }, "0")),
    );
    expect(creditOf(prepared)).toMatchObject({ taxText: long });
  });

  it("refuses a rule of another tax type than the invoice's, on create and update", async () => {
    for (const [source, taxRuleId] of [
      [custom, 1],
      [{ taxType: "noteu" }, 21],
      [{ taxType: "eu" }, 17],
    ] as const) {
      const create = await refused(
        creditNoteCreateDraftTool,
        credit({ taxRuleId }),
        austrian(creditNoteCreateRoutes, ...sourceInvoiceRoutes(source, "0")),
      );
      expect(create.error.message).toContain("must keep the tax type of the invoice");
      const update = await refused(
        creditNoteUpdateDraftTool,
        { id: CREDIT_NOTE_ID, taxRuleId },
        austrian(creditNoteUpdateRoutes, ...stored(source, source, "0")),
      );
      expect(update.error.message).toContain("must keep the tax type of the invoice");
    }
  });

  it("takes the invoice's tax set on an update, not the draft's or the account's", async () => {
    const twoSets = taxSetsRoute({ id: "7001", taxRate: "0" }, { id: "7009", taxRate: "0" });
    const source = { taxType: "custom", taxSet: { id: "7009", objectName: "TaxSet" } };
    for (const note of [{ taxType: "default" }, custom]) {
      const { prepared } = await plan(
        creditNoteUpdateDraftTool,
        { id: CREDIT_NOTE_ID, taxRuleId: 21 },
        austrian(creditNoteUpdateRoutes, twoSets, ...stored(note, source, "0")),
      );
      expect(creditOf(prepared)).toMatchObject({ taxType: "custom", taxSet: { id: 7009 } });
    }
  });

  it("names the rule that matches when the draft's tax type is not the invoice's", async () => {
    const routes = austrian(creditNoteUpdateRoutes, ...stored({ taxType: "default" }, custom, "0"));
    for (const args of [{ taxRuleId: 1 }, { positions: [{ ...position, taxRate: 0 }] }]) {
      const { error } = await refused(
        creditNoteUpdateDraftTool,
        { id: CREDIT_NOTE_ID, ...args },
        routes,
      );
      expect(error.message).toContain("Pass taxRuleId 21.");
    }
    const { prepared } = await plan(
      creditNoteUpdateDraftTool,
      { id: CREDIT_NOTE_ID, taxRuleId: 21 },
      routes,
    );
    expect(creditOf(prepared)).toMatchObject({ taxType: "custom" });
  });

  it("still points a 19 % invoice to the web app", async () => {
    const { error } = await refused(
      creditNoteCreateDraftTool,
      credit(),
      austrian(creditNoteCreateRoutes, ...sourceInvoiceRoutes({ taxType: "default" }, "19")),
    );
    expect(error.message).toContain("sevDesk web app");
  });

  it("does not suggest a rule for a rate the invoice does not have", async () => {
    const { error } = await refused(
      creditNoteCreateDraftTool,
      credit({ positions: [{ ...position, taxRate: 20 }] }),
      austrian(creditNoteCreateRoutes, ...sourceInvoiceRoutes(custom, "0")),
    );
    expect(error.message).not.toContain("use tax rule 1");
  });

  it("after a regulation change, an update warns without naming a rule and refuses a new one", async () => {
    for (const [account, tax, rate, rules] of [
      [austrian, { taxType: "ss" }, "0", [1, 17, 21]],
      [austrianSmall, { taxType: "default" }, "20", [11, 21]],
    ] as const) {
      const routes = account(creditNoteUpdateRoutes, ...stored(tax, tax, rate));
      const { prepared } = await plan(
        creditNoteUpdateDraftTool,
        { id: CREDIT_NOTE_ID, header: "Neue Fassung" },
        routes,
      );
      const warnings = prepared.preview.warnings.join("\n");
      expect(warnings).toContain("web app or with your tax adviser");
      expect(warnings).not.toContain("Pass taxRuleId");
      for (const taxRuleId of rules) {
        const { error } = await refused(
          creditNoteUpdateDraftTool,
          { id: CREDIT_NOTE_ID, taxRuleId },
          routes,
        );
        expect(error.message, String(taxRuleId)).toContain("under the other regulation");
      }
    }
  });
});

describe("errors on an Austrian account", () => {
  it("cite Austrian law only, also for a rate that does not fit", async () => {
    for (const [args, routes] of [
      [offerAt(20), austrianSmall(orderCreateRoutes)],
      [offerAt(20, { taxRuleId: 17 }), austrianSmall(orderCreateRoutes)],
      [offerAt(20, { taxRuleId: 21 }), austrianSmall(orderCreateRoutes)],
      [offerAt(20, { taxRuleId: 21 }), austrian(orderCreateRoutes)],
      [offerAt(7), austrian(orderCreateRoutes)],
    ] as const) {
      const { error } = await refused(orderCreateDraftTool, args, routes);
      expect(error.message).not.toMatch(/§ ?19|German|0, 7/);
    }
  });

  it("list only the six Austrian rules for any other rule id", async () => {
    for (const taxRuleId of [4, 5, 9, 18, 99]) {
      const { error } = await refused(
        orderCreateDraftTool,
        offer({ taxRuleId }),
        austrian(orderCreateRoutes),
      );
      expect(error.message).toMatch(/orders take tax rule 1, 2, 3, 11, 17, 21:/);
      expect(error.message).toContain(`Tax rule ${String(taxRuleId)} has no Austrian`);
      expect(error.message).toContain("sevDesk web app");
      expect(error.message).not.toContain("German");
    }
  });

  it("explain 19 % only under the domestic rule", async () => {
    const domestic = await refused(orderCreateDraftTool, offerAt(19), austrian(orderCreateRoutes));
    expect(domestic.error.message).toContain("Jungholz and Mittelberg");
    const reverse = await refused(
      orderCreateDraftTool,
      offerAt(19, { taxRuleId: 21 }),
      austrian(orderCreateRoutes),
    );
    expect(reverse.error.message).toContain("Tax rule 21 allows 0 %.");
    expect(reverse.error.message).not.toContain("Jungholz");
  });

  it("suggest only rules that then work", async () => {
    for (const [taxRuleId, rate, account] of [
      [1, 20, austrianSmall],
      [3, 0, austrianSmall],
      [11, 0, austrian],
    ] as const) {
      const { error } = await refused(
        orderCreateDraftTool,
        offerAt(rate, { taxRuleId }),
        account(orderCreateRoutes),
      );
      const rules = suggestedRules(error.message);
      expect(rules.length).toBeGreaterThan(0);
      for (const rule of rules) {
        await plan(
          orderCreateDraftTool,
          offerAt(rule === 1 ? 20 : undefined, { taxRuleId: rule }),
          account(orderCreateRoutes),
        );
      }
    }
  });
});

describe("Update 2.0 is refused before any other advice", () => {
  const on20 = (routes: readonly FakeRoute[], ...extra: FakeRoute[]) =>
    withRoutes(routes, AUSTRIA, TAX_SETS, ...extra);

  it("on create, whatever else is wrong with the call", async () => {
    for (const args of [offer({ taxRuleId: 21 }), offerAt(7), offer({ taxRuleId: 9 })]) {
      const { client, error } = await refused(
        orderCreateDraftTool,
        args,
        on20(orderCreateRoutes, taxSetsRoute()),
      );
      expect(error.kind).toBe("blocked");
      expect(error.message).toContain("Update 2.0");
      expect(client.callsTo("/TaxSet")).toHaveLength(0);
    }
  });

  it("on a credit note for a 2.0 invoice and on an update with positions", async () => {
    const creditNote = await refused(
      creditNoteCreateDraftTool,
      credit(),
      on20(creditNoteCreateRoutes),
    );
    expect(creditNote.error.kind).toBe("blocked");
    const update = await refused(
      orderUpdateDraftTool,
      { id: 3102, positions: [{ ...position, taxRate: 20 }] },
      on20(orderUpdateRoutes),
    );
    expect(update.error.kind).toBe("blocked");
    expect(update.error.message).toContain("Changing orders on sevDesk Update 2.0");
  });
});

describe("tax sets", () => {
  const twoSets = taxSetsRoute(
    { id: "7001", taxRate: "0", text: "Reverse Charge" },
    { id: "7009", taxRate: "0", text: "Eigener Satz" },
  );
  const own = { taxType: "custom", taxSet: { id: "7009", objectName: "TaxSet" } };

  it("the stored or source set is kept when the call names rule 21 again", async () => {
    const update = await plan(
      orderUpdateDraftTool,
      { id: 3102, taxRuleId: 21 },
      austrian(orderUpdateRoutes, twoSets, ...storedOrderRoutes(own, "0")),
    );
    expect(orderOf(update.prepared)).toMatchObject({ taxSet: { id: 7009 } });
    const creditNote = await plan(
      creditNoteCreateDraftTool,
      credit({ taxRuleId: 21 }),
      austrian(creditNoteCreateRoutes, twoSets, ...sourceInvoiceRoutes(own, "0")),
    );
    expect(creditOf(creditNote.prepared)).toMatchObject({ taxSet: { id: 7009 } });
  });

  it("the preview names the set that is written, with cleaned text", async () => {
    const { prepared } = await plan(
      orderCreateDraftTool,
      offer({ taxRuleId: 21 }),
      austrian(
        orderCreateRoutes,
        taxSetsRoute({ id: "7001", taxRate: "0", text: "Reverse\u202E\nCharge" }),
      ),
    );
    expect(taxFact(prepared)).toContain('tax set 7001 "Reverse Charge"');
  });

  it("a set without a rate does not count as 0 %", async () => {
    for (const taxRate of ["", null]) {
      const { error } = await refused(
        orderCreateDraftTool,
        offer({ taxRuleId: 21 }),
        austrian(orderCreateRoutes, taxSetsRoute({ id: "7001", taxRate, text: "Leer" })),
      );
      expect(error.message).toContain("no active 0 % tax set");
    }
  });

  it("a full page with an unknown total is not taken as complete", async () => {
    const [first] = rowsOf("meta/tax-sets-austria.json");
    const objects = Array.from({ length: 1000 }, (_, index) => ({
      ...first,
      id: String(8000 + index),
      taxRate: index === 0 ? "0" : "20",
    }));
    const { error } = await refused(
      orderCreateDraftTool,
      offer({ taxRuleId: 21 }),
      austrian(orderCreateRoutes, { path: "/TaxSet", response: { body: { objects } } }),
    );
    expect(error.message).toContain("more tax sets than one read returns");
  });

  it("an update of the title only does not read them", async () => {
    const { client, prepared } = await plan(
      orderUpdateDraftTool,
      { id: 3102, header: "Neue Fassung" },
      austrian(orderUpdateRoutes, ...storedOrderRoutes(own, "0")),
    );
    expect(client.callsTo("/TaxSet")).toHaveLength(0);
    expect(orderOf(prepared)).toMatchObject({ taxType: "custom", taxSet: { id: 7009 } });
  });
});

describe("the Austrian warning", () => {
  it("also appears when only the customer or address changes, and says what was never tried", async () => {
    const { prepared } = await plan(
      orderUpdateDraftTool,
      {
        id: 3102,
        addressName: "Muster AG",
        addressStreet: "Weg 1",
        addressZip: "8001",
        addressCity: "Zürich",
      },
      austrian(orderUpdateRoutes, ...storedOrderRoutes({ taxType: "default" }, "20")),
    );
    expect(prepared.preview.warnings).toContain(AUSTRIAN_DRAFT_WARNING);
    expect(prepared.preview.warnings.join("\n")).toContain("still fits");
    expect(AUSTRIAN_DRAFT_WARNING).toContain("check the result in sevDesk");
  });

  it("is on a recurring template's address change in both languages", async () => {
    const row = templateRow({ taxRule: null, taxType: "default" });
    const { prepared } = await plan(
      invoiceUpdateRecurringTool,
      {
        id: 2301,
        addressName: "Muster AG",
        addressStreet: "Weg 1",
        addressZip: "8001",
        addressCity: "Zürich",
      },
      austrian(templateChangeRoutes(row, templatePositionRows())),
    );
    expect(prepared.preview.warnings.join("\n")).toContain("still fits");
    expect(prepared.previewDe?.warnings.join("\n")).toContain("weiterhin passt");
    expect(prepared.previewDe?.warnings).toHaveLength(prepared.preview.warnings.length);
  });
});

describe("every stored tax setting under both regulations", () => {
  const custom = { taxType: "custom", taxSet: { id: "7001", objectName: "TaxSet" } };
  const settings = [
    { taxType: "default" },
    { taxType: "eu" },
    { taxType: "noteu" },
    { taxType: "ss" },
    custom,
  ];
  const changes = [
    { header: "Neue Fassung" },
    { taxText: "Neuer Text" },
    { positions: [{ ...position, taxRate: 0 }] },
  ];
  const accounts = { regular: austrian, small: austrianSmall };

  it.each(
    settings.flatMap((stored) =>
      changes.flatMap((change) =>
        (["regular", "small"] as const).map((regime) => ({ stored, change, regime })),
      ),
    ),
  )(
    "$stored.taxType, $change, $regime: the setting is kept",
    async ({ stored, change, regime }) => {
      const { prepared } = await plan(
        orderUpdateDraftTool,
        { id: 3102, ...change },
        accounts[regime](
          orderUpdateRoutes,
          ...storedOrderRoutes({ ...stored, smallSettlement: regime === "small" ? "1" : "0" }, "0"),
        ),
      );
      expect(orderOf(prepared)).toMatchObject({
        taxType: stored.taxType,
        smallSettlement: regime === "small" || (stored.taxType === "ss" && "taxText" in change),
        ...("taxSet" in stored ? { taxSet: { id: 7001 } } : {}),
      });
      const warnings = prepared.preview.warnings.join("\n");
      expect(warnings).not.toMatch(/§ ?19|German/);
      const fits = { default: "regular", eu: "regular", ss: "small" }[stored.taxType] ?? regime;
      expect(warnings.includes("keeps tax rule")).toBe(fits !== regime);
    },
  );
});

describe("an account whose country is not known", () => {
  it("says that German tax rules were assumed", async () => {
    const chart: FakeRoute = {
      path: "/SevClient",
      response: {
        body: {
          objects: [{ ...rowsOf("meta/sev-client-austria.json")[0], chartOfAccounts: "xyz" }],
        },
      },
    };
    for (const route of [chart, unknownRegimeRoute]) {
      const { prepared } = await plan(
        orderCreateDraftTool,
        offerAt(19),
        withRoutes(orderCreateRoutes, route),
      );
      expect(prepared.preview.warnings.join("\n")).toContain("German tax rules and rates");
    }
  });
});
