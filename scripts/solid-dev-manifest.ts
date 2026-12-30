/**
 * THE STRINGS THE DEVELOPMENT-BUILD LANE KEYS ON, read out of the INSTALLED
 * Solid development runtime — never typed.
 *
 * `scripts/build-web-ui.ts` calls {@link solidDevManifest} on every build: the
 * development page ships the answer as `solid-dev.json` at its root, so the
 * server under test answers `/solid-dev.json` with the exact strings its own
 * bundle was built from, and both pages are checked against it.
 *
 *   - `marker` is the footer Solid's development runtime prints after a
 *     diagnostic (`installConsoleFooter` in `solid-js`'s `dist/solid.dev.js`:
 *     `[CODE] <marker> <guide url>`). The production runtime has no footer, so
 *     a console line carrying it is a diagnostic whatever its code, and a
 *     script carrying it is the development runtime.
 *   - `warnings` are the leading literals of every plain `console.warn` /
 *     `console.error` in `solid-js`, `@solidjs/web` and `@solidjs/signals`'
 *     development builds, cut at the first interpolation. Those print outside
 *     the diagnostics channel and carry no footer.
 *
 * {@link attributionStrings} holds the build's two TYPED strings — the
 * attribution engine's code and its enable option — to the same installed
 * files, so this is the one module that knows how Solid's runtime is laid out.
 *
 * Every miss stops the build: a footer found other than exactly once, or a
 * package that contributes no prefix, means the runtime moved and the lane
 * would otherwise pass for having nothing to report. kolu's
 * `scripts/solid-dev-manifest.mjs` is the model; this is odu's own, over the
 * one tree odu resolves Solid from.
 */

import { readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, dirname, join } from "node:path";

/** What the development page serves at `/solid-dev.json`, less the global's
 *  name, which is the page's own constant. */
export interface SolidDevStrings {
  readonly marker: string;
  readonly warnings: readonly string[];
}

/** The three dists the page bundles Solid from. */
export interface SolidDists {
  readonly solid: string;
  readonly web: string;
  readonly signals: string;
}

/** Shorter than this and a prefix is not distinctive enough to attribute a
 *  console line to Solid — kolu's figure, which keeps the shortest real one
 *  (`useHead: <`) and drops calls whose first argument is not a literal. */
const MIN_PREFIX_LENGTH = 8;

function fail(message: string): never {
  throw new Error(`solid-dev-manifest: ${message}`);
}

/** The `dist/` a package's resolved entry sits in — the nearest `dist`
 *  ancestor, since `@solidjs/signals` resolves two levels down. */
function distOf(from: string, specifier: string): string {
  let entry: string;
  try {
    entry = createRequire(from).resolve(specifier);
  } catch (err) {
    fail(`cannot resolve ${specifier} from ${from}: ${(err as Error).message}`);
  }
  for (let dir = dirname(entry); dir !== dirname(dir); dir = dirname(dir)) {
    if (basename(dir) === "dist") return dir;
  }
  fail(`${specifier} resolved to ${entry}, which is not inside a dist/`);
}

/** Where Solid is resolved from for the page in `packageDir`: `solid-js` and
 *  `@solidjs/web` from the page's own manifest, and `@solidjs/signals` from
 *  the `solid-js` it resolved — the one instance whose strings are bundled. */
export function solidDists(packageDir: string): SolidDists {
  const manifest = join(packageDir, "package.json");
  const solid = distOf(manifest, "solid-js");
  return {
    solid,
    web: distOf(manifest, "@solidjs/web"),
    signals: distOf(join(solid, "..", "package.json"), "@solidjs/signals"),
  };
}

/** The leading literal of the string or template literal at `source[at]`:
 *  everything before the first `${`, or `undefined` when `at` is no quote. */
function leadingLiteral(source: string, at: number): string | undefined {
  const quote = source[at];
  if (quote !== '"' && quote !== "'" && quote !== "`") return undefined;
  let text = "";
  for (let i = at + 1; i < source.length; i++) {
    const char = source[i] as string;
    if (char === "\\") {
      const escaped = source[++i] as string;
      text += ({ n: "\n", t: "\t", r: "\r" } as Record<string, string>)[escaped] ?? escaped;
      continue;
    }
    if (char === quote) return text;
    if (quote === "`" && char === "$" && source[i + 1] === "{") return text;
    if (quote !== "`" && char === "\n") return undefined;
    text += char;
  }
  return undefined;
}

/** Every prefix one package's development files contribute. */
function prefixesOf(files: readonly string[]): Set<string> {
  const found = new Set<string>();
  for (const file of files) {
    const source = readFileSync(file, "utf-8");
    for (const call of source.matchAll(/console\.(?:warn|error)\(\s*/g)) {
      const text = leadingLiteral(source, (call.index ?? 0) + call[0].length)?.trimStart();
      if (text !== undefined && text.length >= MIN_PREFIX_LENGTH) found.add(text);
    }
  }
  return found;
}

/** The marker and the warning prefixes of the development runtime in `dists`. */
export function solidDevManifest(dists: SolidDists): SolidDevStrings {
  const solidDev = join(dists.solid, "solid.dev.js");
  const footers = [
    ...readFileSync(solidDev, "utf-8").matchAll(
      /`\[\$\{event\.code\}\]([^`$]+)\$\{guideUrl\(event\.code\)\}`/g,
    ),
  ];
  if (footers.length !== 1) {
    fail(
      `expected exactly one console footer in ${solidDev}, found ${footers.length} — ` +
        "installConsoleFooter changed shape",
    );
  }
  const marker = (footers[0]?.[1] ?? "").trim();
  if (marker.length < MIN_PREFIX_LENGTH) fail(`the footer text "${marker}" is too short to key on`);

  // EACH PACKAGE MUST STILL SPEAK. One package's prefixes moving behind a
  // helper would leave the list long and the lane blind to that package.
  const packages: { name: string; files: string[] }[] = [
    { name: "solid-js", files: [solidDev] },
    { name: "@solidjs/web", files: [join(dists.web, "web.dev.js")] },
    {
      name: "@solidjs/signals",
      files: readdirSync(dists.signals)
        .filter((name) => name.startsWith("dev") && name.endsWith(".js"))
        .sort()
        .map((name) => join(dists.signals, name)),
    },
  ];
  const warnings = new Set<string>();
  for (const one of packages) {
    const own = prefixesOf(one.files);
    if (own.size === 0) {
      fail(
        `${one.name} contributes no console.warn/console.error literal (${one.files.join(", ")}) — ` +
          "its development runtime moved its warnings, and the lane would stop seeing them",
      );
    }
    for (const prefix of own) warnings.add(prefix);
  }
  return { marker, warnings: [...warnings].sort() };
}

/**
 * A code only Solid's ATTRIBUTION ENGINE raises, in its development build.
 * Nineteen of Solid's codes come from that engine, and it does nothing until
 * `attribution.enable()` installs it (`solidDiagnosticsExpose.ts`), so a
 * development page must carry it and a shipped one must not.
 */
const ATTRIBUTION_CODE = "EFFECT_WRITES_OWN_SOURCE";

/**
 * An option name only `solidDiagnosticsExpose.ts`'s `attribution.enable()`
 * call contributes (`SOLID_ATTRIBUTION_OPTIONS`). A bundler keeps the keys of
 * an object handed to another package, so its presence proves the CALL is in
 * the page — which is what proves the shipped page dropped the branch: the
 * engine's own code alone would still be absent there if the branch survived,
 * because the shipped page resolves the inert engine.
 */
const ENABLE_OPTION = "wastedRecompute";

/** Every `.js` file under `dir`. */
function scriptsUnder(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true, recursive: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".js"))
    .map((entry) => join(entry.parentPath, entry.name));
}

/**
 * THE TWO STRINGS THAT SAY THE ATTRIBUTION ENGINE AND ITS ENABLE CALL ARE IN A
 * PAGE — typed, unlike the manifest's, and so held to the installed engine
 * here before the build checks a page for them. The code must be in the
 * engine's own development file and in no other development file, or a hit in
 * a page would say nothing about the engine; the option must still be one the
 * engine takes, and absent from Solid's production tier, or a hit in a
 * shipped page would not prove the enable call escaped. Here, beside the rest
 * of what knows Solid's file layout, so a release that moves a file touches
 * this module alone.
 */
export function attributionStrings(dists: SolidDists): {
  readonly code: string;
  readonly option: string;
} {
  const engineFile = join(dists.signals, "dev.attribution.js");
  const engine = readFileSync(engineFile, "utf-8");
  if (!engine.includes(ATTRIBUTION_CODE)) {
    fail(`${ATTRIBUTION_CODE} is not in ${engineFile} — Solid renamed the code these checks key on.`);
  }
  for (const other of ["dev.js", "dev-shared.js"]) {
    if (readFileSync(join(dists.signals, other), "utf-8").includes(ATTRIBUTION_CODE)) {
      fail(
        `${ATTRIBUTION_CODE} is in ${dists.signals}/${other} as well — it no longer proves ` +
          "the attribution engine is in a page.",
      );
    }
  }
  if (!engine.includes(ENABLE_OPTION)) {
    fail(
      `${ENABLE_OPTION} is not an option of ${engineFile} — Solid renamed the option the ` +
        "shipped-page check keys on.",
    );
  }
  const carried = scriptsUnder(join(dists.signals, "prod")).filter((file) =>
    readFileSync(file, "utf-8").includes(ENABLE_OPTION),
  );
  if (carried.length > 0) {
    fail(
      `${ENABLE_OPTION} is in Solid's production tier (${carried.join(", ")}) — it no longer ` +
        "proves the enable call escaped.",
    );
  }
  return { code: ATTRIBUTION_CODE, option: ENABLE_OPTION };
}
