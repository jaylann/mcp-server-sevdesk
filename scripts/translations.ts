/**
 * Keeps the German docs (`*.de.md`) in step with their English pages.
 *
 * Every German page starts with `<!-- translated-from: <english path> sha256:<prefix> -->`, the
 * first 12 hex digits of the SHA-256 of the English text it was translated from. The website
 * (jaylann/mcp-server-sevdesk-web) reads that header: a German page whose English text changed
 * since gets an "English is newer" note. This script applies the same rule here, so a pull request
 * shows the pages it leaves behind before a release ships them.
 *
 * The rule matches the website's `isTranslatedFrom` (lib/docs/snapshot.ts there): release-please
 * rewrites the versions inside `x-release-please-*` markers on every release, which changes the
 * hash without changing what the page says, so each release in CHANGELOG.md is tried in their place.
 *
 * - `node scripts/translations.ts` lists the stale translations and exits 0. With `--github` it
 *   prints them as workflow warnings (CI); with `--strict` it exits 1 when one is stale.
 * - `node scripts/translations.ts --refresh <file.de.md>…` writes the current English hash into
 *   those German pages: run it after bringing a translation up to date.
 *
 * Dependency-free, run with plain Node 24 (type stripping).
 * Exit codes: 0 ok, 1 stale translations with `--strict` or a refresh failed, 2 usage error.
 */
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
/** Folders that are never searched for German pages. */
const SKIP = new Set([".git", "node_modules", "dist", "build", "coverage", ".claude"]);
const HEADER = /^\s*<!--\s*translated-from:\s*(\S+)\s+sha256:([0-9a-f]+)\s*-->/;
const PREFIX_LENGTH = 12;
const SEMVER = /\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?/g;

export function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/**
 * The text with every version release-please maintains set to `version`: the lines marked
 * `x-release-please-version` and everything between `x-release-please-start-version` and
 * `x-release-please-end`.
 */
function withReleaseVersion(text: string, version: string): string {
  let inBlock = false;
  return text
    .split("\n")
    .map((line) => {
      if (line.includes("x-release-please-start-version")) {
        inBlock = true;
        return line;
      }
      if (line.includes("x-release-please-end")) {
        inBlock = false;
        return line;
      }
      return inBlock || line.includes("x-release-please-version")
        ? line.replace(SEMVER, version)
        : line;
    })
    .join("\n");
}

/** Every release CHANGELOG.md lists ("1.6.0", …). */
export function changelogReleases(changelog: string | undefined): string[] {
  return [...(changelog ?? "").matchAll(/^#{2,3}\s*\[?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/gm)].map(
    (match) => match[1] ?? "",
  );
}

/** Whether `english` is the text whose hash starts with `prefix`, apart from release bumps. */
export function isTranslatedFrom(english: string, prefix: string, releases: string[]): boolean {
  if (sha256(english).startsWith(prefix)) return true;
  if (!english.includes("x-release-please")) return false;
  return releases.some((version) =>
    sha256(withReleaseVersion(english, version)).startsWith(prefix),
  );
}

/**
 * The German pages among `texts` (repository path → text) that lack a header or whose English
 * page changed since the translation, one message each, sorted by path.
 */
export function staleTranslations(texts: Map<string, string>): string[] {
  const releases = changelogReleases(texts.get("CHANGELOG.md"));
  const problems: string[] = [];
  for (const [path, text] of [...texts].sort(([a], [b]) => a.localeCompare(b))) {
    if (!path.endsWith(".de.md")) continue;
    const header = HEADER.exec(text);
    if (!header) {
      problems.push(`${path} has no translated-from header`);
      continue;
    }
    const english = texts.get(header[1] ?? "");
    if (english === undefined) problems.push(`${path}: ${header[1]} does not exist`);
    else if (!isTranslatedFrom(english, header[2] ?? "", releases))
      problems.push(`${path}: ${header[1]} changed since it was translated`);
  }
  return problems;
}

/** The German text with its header's hash set to that of `english`. */
export function refreshHeader(german: string, english: string): string {
  const header = HEADER.exec(german);
  if (!header) throw new Error("no translated-from header");
  const fresh = `<!-- translated-from: ${header[1]} sha256:${sha256(english).slice(0, PREFIX_LENGTH)} -->`;
  return german.replace(HEADER, (match) => match.replace(/<!--[\s\S]*-->/, fresh));
}

function germanPages(dir: string): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (SKIP.has(entry.name)) continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) found.push(...germanPages(path));
    else if (entry.name.endsWith(".de.md")) found.push(relative(ROOT, path).split("\\").join("/"));
  }
  return found;
}

/** The German pages, their English pages and the changelog, keyed by repository path. */
export function readTexts(): Map<string, string> {
  const read = (path: string): string | undefined => {
    try {
      return readFileSync(join(ROOT, path), "utf8");
    } catch {
      return undefined;
    }
  };
  const texts = new Map<string, string>();
  for (const path of [...germanPages(ROOT), "CHANGELOG.md"]) {
    const text = read(path);
    if (text === undefined) continue;
    texts.set(path, text);
    const source = HEADER.exec(text)?.[1];
    const english = source === undefined ? undefined : read(source);
    if (source !== undefined && english !== undefined) texts.set(source, english);
  }
  return texts;
}

function main(argv: string[]): number {
  let args;
  try {
    args = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        refresh: { type: "boolean", default: false },
        github: { type: "boolean", default: false },
        strict: { type: "boolean", default: false },
      },
    });
  } catch (error) {
    console.error((error as Error).message);
    return 2;
  }

  if (args.values.refresh) {
    if (args.positionals.length === 0) {
      console.error("usage: node scripts/translations.ts --refresh <file.de.md>…");
      return 2;
    }
    let failed = false;
    for (const path of args.positionals) {
      try {
        const german = readFileSync(join(ROOT, path), "utf8");
        const source = HEADER.exec(german)?.[1];
        if (source === undefined) throw new Error("no translated-from header");
        const english = readFileSync(join(ROOT, source), "utf8");
        writeFileSync(join(ROOT, path), refreshHeader(german, english));
        console.log(`${path}: translated from ${source} as it is now`);
      } catch (error) {
        console.error(`${path}: ${(error as Error).message}`);
        failed = true;
      }
    }
    return failed ? 1 : 0;
  }

  const problems = staleTranslations(readTexts());
  for (const problem of problems) {
    const file = problem.split(/[: ]/, 1)[0];
    console.log(args.values.github ? `::warning file=${file}::${problem}` : problem);
  }
  console.log(
    problems.length === 0
      ? "Every German page is up to date with its English page."
      : `${problems.length} German page(s) behind their English page: update them, then run ` +
          "`node scripts/translations.ts --refresh <file.de.md>…`.",
  );
  return args.values.strict && problems.length > 0 ? 1 : 0;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  process.exitCode = main(process.argv.slice(2));
}
