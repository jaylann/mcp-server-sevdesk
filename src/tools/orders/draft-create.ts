import { z } from "zod";

import {
  executeOrderDraft,
  orderCreateInputShape,
  prepareOrderCreate,
} from "../../domain/drafts/order.js";
import { ORDER_TYPE_FILTERS } from "../../domain/orders.js";
import { defineWriteTool } from "../define-tool.js";
import { ACCOUNT_ORDER_NUMBERS } from "../types.js";
import { dryRunInputShape } from "../write-input.js";
import { orderDraftOutput, orderDraftToolOutput } from "./draft-output.js";

/** `sevdesk_order_create_draft`: a new draft offer, order confirmation or delivery note. */
export const orderCreateDraftTool = defineWriteTool({
  name: "sevdesk_order_create_draft",
  title: "Create a draft order",
  description:
    "Create a draft offer (Angebot, AN), order confirmation (Auftragsbestätigung, AB) or " +
    "delivery note (Lieferschein, LI) for a contact with its positions (Positionen; offers may " +
    "have optional positions). Tier write: it only creates a draft; nothing is sent to the " +
    "customer. Its number comes from sevDesk's number range: the preview shows the next one, " +
    "saving reserves it. Defaults: today's date, net prices, EUR, the contact's invoice " +
    "address, the account's only user as contact person (several users: pass contactPersonId), " +
    "and the tax rule follows the account: 1 for regular VAT (0/7/19 %, Austria 0/4.9/10/13/20 %), 11 for " +
    "Kleinunternehmer (0 %). Rules that do not fit the account and rates the rule does not " +
    "allow are refused before anything is sent; the preview warns about a possible duplicate. " +
    "discount: a discount on the whole order (Rabatt, percent or a fixed net amount). " +
    "headTextTemplate, footTextTemplate: a text template's text, by name. " +
    "dryRun previews without saving. Before: " +
    "sevdesk_contacts_search. After: sevdesk_order_update_draft, sevdesk_document_set_layout " +
    "for language, template or letterhead, sevdesk_order_pdf, sevdesk_order_finalize, " +
    "sevdesk_invoice_create_from_order.",
  toolset: "orders",
  tier: "write",
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: false,
  },
  input: z.strictObject({ ...orderCreateInputShape, ...dryRunInputShape }),
  output: orderDraftOutput,
  // The number is reserved by one sevDesk request, but the order factory tools hand out the AB or
  // LI counter's current number and move the counter on only afterwards (#134): an AB or LI draft
  // takes the range's key so that its reservation cannot fall in between. Offers have no factory:
  // no lock.
  locks: (args) => {
    const code = ORDER_TYPE_FILTERS[args.type];
    return code === "AN" ? [] : [ACCOUNT_ORDER_NUMBERS[code]];
  },
  prepare: (args, ctx) =>
    prepareOrderCreate(ctx.client, args, { signal: ctx.signal, cacheOwner: ctx.config }),
  execute: async (_args, plan, ctx) =>
    orderDraftToolOutput(
      await executeOrderDraft(ctx.client, plan.state, {
        signal: ctx.signal,
        cacheOwner: ctx.config,
      }),
      "Created",
    ),
});
