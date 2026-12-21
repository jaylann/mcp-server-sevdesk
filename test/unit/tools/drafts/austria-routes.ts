/**
 * Fake-client routes and helpers for sales drafts on Austrian sevDesk accounts (chart skrAt,
 * bookkeeping system 1.0; spec/deviations.md D-147 and D-148).
 */
import { expect } from "vitest";

import { SevdeskError } from "../../../../src/sevdesk/errors.js";
import type { AnyWriteToolDefinition } from "../../../../src/tools/types.js";
import { type FakeRoute, FakeSevdeskClient, loadFixture } from "../../../helpers/fake-client.js";
import { prepareWrite } from "../../../helpers/write-tools.js";
import { version1Route, withRoutes } from "./routes.js";

type Row = Record<string, unknown>;

/** The rows of a list fixture. */
export function rowsOf(fixture: string): Row[] {
  return (loadFixture(fixture).body as { objects: Row[] }).objects;
}

export const AUSTRIA: FakeRoute = {
  path: "/SevClient",
  response: { fixture: "meta/sev-client-austria.json" },
};

/** The Austrian account as a Kleinunternehmer (§ 6 Abs. 1 Z 27 UStG 1994). */
export const AUSTRIA_SMALL: FakeRoute = {
  path: "/SevClient",
  response: {
    body: {
      objects: [{ ...rowsOf("meta/sev-client-austria.json")[0], smallSettlement: "1" }],
    },
  },
};

export const TAX_SETS: FakeRoute = {
  path: "/TaxSet",
  response: { fixture: "meta/tax-sets-austria.json" },
};

/** `GET /TaxSet` answering active, visible sets with these ids, rates and texts. */
export function taxSetsRoute(
  ...sets: { id: string; taxRate: string | null; text?: string }[]
): FakeRoute {
  return {
    path: "/TaxSet",
    response: {
      body: {
        objects: sets.map((set) => ({ objectName: "TaxSet", active: "1", hidden: "0", ...set })),
      },
    },
  };
}

/** An Austrian 1.0 account in front of `routes`; `extra` wins over everything. */
export function austrian(routes: readonly FakeRoute[], ...extra: FakeRoute[]): FakeRoute[] {
  return withRoutes(withRoutes(routes, AUSTRIA, version1Route, TAX_SETS), ...extra);
}

/** An Austrian 1.0 Kleinunternehmer account in front of `routes`; `extra` wins. */
export function austrianSmall(routes: readonly FakeRoute[], ...extra: FakeRoute[]): FakeRoute[] {
  return withRoutes(withRoutes(routes, AUSTRIA_SMALL, version1Route, TAX_SETS), ...extra);
}

/** The stored draft offer 3102 as a 1.0 document with `fields`, its positions at `rate`. */
export function storedOrderRoutes(fields: Row, rate: string): FakeRoute[] {
  const order = { ...rowsOf("drafts/order-3102-draft.json")[0], taxRule: null, ...fields };
  return [
    {
      path: "/Order/3102",
      query: { embed: "contact" },
      response: { body: { objects: [order] } },
    },
    { path: "/Order/3102", response: { body: { objects: [order] } } },
    {
      path: "/OrderPos",
      query: { "order[id]": 3102 },
      response: {
        body: {
          objects: rowsOf("drafts/order-positions-3102.json").map((row) => ({
            ...row,
            taxRate: rate,
          })),
        },
      },
    },
  ];
}

/** The stored draft credit note 2202 of invoice 1001 with `fields`, its positions at `rate`. */
export const CREDIT_NOTE_ID = 2202;
export function storedCreditNoteRoutes(fields: Row, rate: string): FakeRoute[] {
  const row = rowsOf("drafts/credit-note-2202-draft.json");
  const note = { ...(Array.isArray(row) ? row[0] : (row as Row)), taxRule: null, ...fields };
  return [
    { path: "/CreditNote/2202", response: { body: { objects: [note] } } },
    {
      path: "/CreditNotePos",
      query: { "creditNote[id]": CREDIT_NOTE_ID },
      response: {
        body: {
          objects: rowsOf("drafts/credit-note-positions-2202.json").map((position) => ({
            ...position,
            taxRate: rate,
          })),
        },
      },
    },
  ];
}

/** Invoice 1001 as an Austrian 1.0 source invoice with `fields`, its positions at `rate`. */
export function sourceInvoiceRoutes(fields: Row, rate: string): FakeRoute[] {
  const invoice = { ...rowsOf("invoices/invoice-1001.json")[0], taxRule: null, ...fields };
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
        body: {
          objects: rowsOf("invoices/invoice-positions-1001.json").map((row) => ({
            ...row,
            taxRate: rate,
          })),
        },
      },
    },
  ];
}

export interface Prepared {
  readonly preview: {
    readonly warnings: readonly string[];
    readonly facts: readonly { readonly label: string; readonly value: string }[];
  };
  readonly previewDe?: Prepared["preview"];
  readonly state: { readonly body: Record<string, Row & unknown[]> };
}

/** Prepares a write and checks that nothing was sent. */
export async function plan(
  tool: AnyWriteToolDefinition,
  args: unknown,
  routes: readonly FakeRoute[],
): Promise<{ client: FakeSevdeskClient; prepared: Prepared }> {
  const client = new FakeSevdeskClient(routes);
  const prepared = (await prepareWrite(tool, args, client)) as unknown as Prepared;
  expect(client.writes()).toEqual([]);
  return { client, prepared };
}

/** Prepares a write that must be refused, and checks that nothing was sent. */
export async function refused(
  tool: AnyWriteToolDefinition,
  args: unknown,
  routes: readonly FakeRoute[],
): Promise<{ client: FakeSevdeskClient; error: SevdeskError }> {
  const client = new FakeSevdeskClient(routes);
  const error: unknown = await prepareWrite(tool, args, client).then(
    () => undefined,
    (thrown: unknown) => thrown,
  );
  expect(error).toBeInstanceOf(SevdeskError);
  expect(client.writes()).toEqual([]);
  return { client, error: error as SevdeskError };
}
