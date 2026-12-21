/**
 * The audit steps of `month_end_close` and `vat_precheck` (#92) on the real tool catalog: the
 * audit checks with the period's arguments, and the receipt folder step only where the server
 * reads local folders, without a "needs" line elsewhere (uploads would not enable it).
 */
import { describe, expect, it } from "vitest";

import type { Config, Deployment } from "../../../src/config.js";
import { PROMPTS } from "../../../src/prompts/catalog.js";
import { type PlannedPrompt, planPrompts, renderPrompt } from "../../../src/prompts/index.js";
import { ALL_TOOLS } from "../../../src/tools/index.js";
import { selectTools } from "../../../src/tools/registry.js";
import { testConfig } from "../../helpers/config.js";

/** 2026-11-09 12:00 UTC: the previous month is 2026-10. */
const NOW = () => Date.UTC(2026, 10, 9, 12);
const FOLDER_TOOL = "sevdesk_receipt_folder_check";

const OAUTH_FILES: Deployment = {
  kind: "http",
  auth: "oauth",
  publicOrigin: "https://mcp.example.com",
  approvalsUrl: undefined,
  files: { ttlSeconds: 900 },
};

function planned(name: string, config: Config): PlannedPrompt {
  const prompt = PROMPTS.find((candidate) => candidate.name === name);
  if (prompt === undefined) throw new Error(`no prompt ${name}`);
  const [plan] = planPrompts(config, selectTools(ALL_TOOLS, config), ALL_TOOLS, [prompt]);
  if (plan === undefined) throw new Error(`${name} is not offered`);
  return plan;
}

function textOf(plan: PlannedPrompt): string {
  const content = renderPrompt(plan, {}, NOW).messages[0]?.content;
  return content?.type === "text" ? content.text : "";
}

describe.each(["month_end_close", "vat_precheck"])("%s", (name) => {
  it("runs the audit checks for the period", () => {
    const text = textOf(planned(name, testConfig()));
    for (const check of ["vat", "reverse_charge", "duplicates", "recurring_gaps"]) {
      expect(text).toContain(`\`check: "${check}"\``);
    }
    expect(text).toContain(
      '`sevdesk_records_audit` with `check: "vat"` and `year: 2026, month: 10`',
    );
  });

  it("names the Austrian way before the German VAT steps", () => {
    const text = textOf(planned(name, testConfig()));
    const austria = text.indexOf("`sevdesk_vat_preview_at` with `year: 2026, month: 10`");
    expect(austria).toBeGreaterThan(0);
    expect(austria).toBeLessThan(text.indexOf("`sevdesk_vat_summary` with"));
    expect(text).toContain("15th of the second month after the period");
  });

  it("checks a receipt folder only where the server reads local folders", () => {
    const local = textOf(planned(name, testConfig({ fileDirs: ["/srv/belege"] })));
    expect(local).toContain(`\`${FOLDER_TOOL}\` with that folder (ask me which one) and`);
    expect(local).toContain("no match is a hint, not proof");

    for (const config of [testConfig(), testConfig({ deployment: OAUTH_FILES })]) {
      const plan = planned(name, config);
      expect(textOf(plan)).not.toContain(FOLDER_TOOL);
      // No "needs" line: the folder step has no fallback, so nothing names uploads for it.
      expect(plan.unavailable.join(" ")).not.toMatch(
        /SEVDESK_FILE_DIRS|SEVDESK_HTTP_FILES|receipt/i,
      );
    }
  });
});

describe("vat_precheck", () => {
  it("claims a match of the § 13b sums with the summary only on the accrual basis, up to cents", () => {
    const text = textOf(planned("vat_precheck", testConfig()));
    // The wording of the guide (docs/guides/evaluations.md, "§13b base"): bases match, tax
    // amounts up to a cent.
    expect(text).toContain(
      "Against the summary on the accrual basis its bases should match Kz 46, 84 (rules 12 and " +
        "13 together), 60 and 21, and its tax amounts (Kz 47, 85, 67) up to a cent of rounding; " +
        "on the cash basis they can differ",
    );
    expect(text).not.toContain("its sums match the summary");
  });
});
