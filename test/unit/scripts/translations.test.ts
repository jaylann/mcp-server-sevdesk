/**
 * scripts/translations.ts applies the website's rule for a stale German page (a `translated-from`
 * hash that no longer matches the English text, release-please's version bumps aside). In
 * 2026-12 sixteen German pages carried the new text but an old hash, so the website's build
 * refused the 1.7.0 docs; CI now lists such pages on the PR.
 */
import { describe, expect, it } from "vitest";

import {
  changelogReleases,
  isTranslatedFrom,
  readTexts,
  refreshHeader,
  sha256,
  staleTranslations,
} from "../../../scripts/translations.js";

const header = (path: string, english: string): string =>
  `<!-- translated-from: ${path} sha256:${sha256(english).slice(0, 12)} -->`;

describe("staleTranslations", () => {
  it("accepts a German page whose hash matches its English page", () => {
    const english = "# FAQ\n\nText.\n";
    const texts = new Map([
      ["docs/faq.md", english],
      ["docs/faq.de.md", `${header("docs/faq.md", english)}\n\n# Häufige Fragen\n`],
    ]);
    expect(staleTranslations(texts)).toEqual([]);
  });

  it("reports a German page whose English page changed, and one without a header", () => {
    const texts = new Map([
      ["docs/faq.md", "# FAQ\n\nNew text.\n"],
      ["docs/faq.de.md", `${header("docs/faq.md", "# FAQ\n\nOld text.\n")}\n\n# Häufige Fragen\n`],
      ["docs/glossary.de.md", "# Glossar\n"],
    ]);
    expect(staleTranslations(texts)).toEqual([
      "docs/faq.de.md: docs/faq.md changed since it was translated",
      "docs/glossary.de.md has no translated-from header",
    ]);
  });

  it("ignores the versions release-please bumps in the English text", () => {
    const at = (version: string): string =>
      `Install \`mcp-server-sevdesk@${version}\` <!-- x-release-please-version -->\n`;
    const texts = new Map([
      ["CHANGELOG.md", "# Changelog\n\n## [1.7.0](…)\n\n## [1.6.0](…)\n"],
      ["README.md", at("1.7.0")],
      ["README.de.md", `${header("README.md", at("1.6.0"))}\n`],
    ]);
    expect(staleTranslations(texts)).toEqual([]);
  });
});

describe("refreshHeader", () => {
  it("writes the hash of the current English text and keeps the rest", () => {
    const german = `${header("docs/faq.md", "old")}\n\n# Häufige Fragen\n`;
    const refreshed = refreshHeader(german, "new");
    expect(refreshed).toBe(`${header("docs/faq.md", "new")}\n\n# Häufige Fragen\n`);
    expect(isTranslatedFrom("new", sha256("new").slice(0, 12), [])).toBe(true);
  });

  it("refuses a page without a header", () => {
    expect(() => refreshHeader("# Glossar\n", "new")).toThrow(/no translated-from header/);
  });
});

describe("changelogReleases", () => {
  it("lists the versions of the changelog's release headings", () => {
    expect(changelogReleases("## [1.7.0](x) (2026-12-13)\n### 1.6.1\n## Unreleased\n")).toEqual([
      "1.7.0",
      "1.6.1",
    ]);
  });
});

describe("this repository", () => {
  it("finds its German pages, each with a header naming an English page that exists", () => {
    const texts = readTexts();
    expect([...texts.keys()].filter((path) => path.endsWith(".de.md")).length).toBeGreaterThan(20);
    expect(
      staleTranslations(texts).filter((problem) => !problem.endsWith("since it was translated")),
    ).toEqual([]);
  });
});
