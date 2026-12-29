/**
 * THE SOLID CHECK — the harness half of `e2e-web-solid-dev`.
 *
 * That lane runs this whole suite against `odu-solid-dev`: the same odu,
 * serving the board built on Solid's DEVELOPMENT runtime
 * (`scripts/build-web-ui.ts` with `NODE_ENV=development`), which reports every
 * rule a page breaks. A scenario whose pages raise any Solid finding fails.
 * kolu's `ci::e2e` lane is the model; this is odu's own, smaller one.
 *
 * WHAT THE CHECK KEYS ON IS SERVED, NOT TYPED HERE, and nothing of the app is
 * imported. The development dist carries `solid-dev.json` at its root —
 * `{ marker, warnings, observeGlobal }`, extracted from the installed Solid
 * runtime when the page was built (`scripts/solid-dev-manifest.ts`) — so the
 * server under test answers `/solid-dev.json` with the strings its own page
 * was built from:
 *
 *   - `marker`, the footer Solid prints after a diagnostic. A console line
 *     carrying it is a footer: the channel below already reports the finding
 *     behind it, so it is kept apart and never counted twice.
 *   - `warnings`, the leading literals of Solid's plain `console.warn` /
 *     `console.error` calls, which print outside the diagnostics channel. A
 *     console line starting with one is a Solid warning, and it fails.
 *   - `observeGlobal`, where the page puts `OBSERVE`, Solid's diagnostics
 *     channel (`packages/web-ui/src/solidDiagnosticsExpose.ts`). The init
 *     script owns that global before the page runs and subscribes when the
 *     page assigns it, so every finding arrives with its code, grade, owner
 *     path and location — which the console cannot carry for a diagnostic
 *     whose call site throws.
 *
 * SERVING THE MANIFEST IS WHAT TURNS THE CHECK ON. A server that answers it is
 * checked, after the harness has measured that a script its shell names really
 * carries the marker; a server that answers the page shell or a 404 is a
 * shipped build, and is not. `ODU_E2E_SOLID_DEV=1` is the lane's assertion that
 * it must be the former: with it, a shipped build is a failure rather than a
 * run that passes for having nothing to report.
 */

/** The lane's own flag. `1` is the lane; unset is the ordinary suite; any
 *  other value is a caller's mistake and fails rather than quietly running
 *  the ordinary suite. */
export const SOLID_DEV_FLAG = "ODU_E2E_SOLID_DEV";

const MANIFEST_PATH = "/solid-dev.json";

/** The Playwright binding the init script hands each finding to. On the
 *  context, so every page of it reports. */
export const SOLID_DIAGNOSTIC_BINDING = "__oduSolidDiagnostic";

/** Is this run the lane? Read where the server is asked, so a misspelt value
 *  fails whatever that server serves. */
export function laneDemandsDevBuild(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env[SOLID_DEV_FLAG];
  if (raw === undefined) return false;
  if (raw === "1") return true;
  throw new Error(
    `${SOLID_DEV_FLAG} must be "1" (the Solid development-build lane) or unset, got ${JSON.stringify(raw)}`,
  );
}

/** What the development dist serves at `/solid-dev.json`. */
export interface SolidDevManifest {
  readonly marker: string;
  readonly warnings: readonly string[];
  readonly observeGlobal: string;
}

/** The check a development-build server turns on, from that server's own
 *  strings: asked once per worker, used by every scenario. */
export interface SolidDevCheck {
  readonly manifest: SolidDevManifest;
  /** A diagnostic's console footer — the channel names the finding itself. */
  isFooter(text: string): boolean;
  /** A plain Solid warning, printed outside the channel. */
  isWarning(text: string): boolean;
}

/** The check over `manifest`. */
export function solidDevCheck(manifest: SolidDevManifest): SolidDevCheck {
  return {
    manifest,
    isFooter: (text) => text.includes(manifest.marker),
    isWarning: (text) =>
      !text.includes(manifest.marker) &&
      manifest.warnings.some((prefix) => text.startsWith(prefix)),
  };
}

/** How a server answered `/solid-dev.json`, as the decision needs it. */
export type ManifestAnswer =
  /** The page shell (every unmatched path answers it) or a 404: a shipped build. */
  | { readonly kind: "absent" }
  | { readonly kind: "manifest"; readonly body: unknown };

/** The manifest in `answer`, or `undefined` for a shipped build — which, on
 *  the lane, is a failure. A body that is not a manifest is a failure either
 *  way: a server this suite cannot read. The lane flag is read FIRST. */
export function manifestFrom(
  answer: ManifestAnswer,
  origin: string,
  env: NodeJS.ProcessEnv = process.env,
): SolidDevManifest | undefined {
  const lane = laneDemandsDevBuild(env);
  if (answer.kind === "absent") {
    if (lane) {
      throw new Error(
        `Solid development-build lane: the server at ${origin} serves no ${MANIFEST_PATH}, ` +
          `so its page is not built on Solid's development runtime. ODU_BIN must be ` +
          "the development-build odu (.#odu-solid-dev).",
      );
    }
    return undefined;
  }
  const { marker, warnings, observeGlobal } = (answer.body ?? {}) as Partial<SolidDevManifest>;
  if (
    typeof marker !== "string" ||
    marker === "" ||
    typeof observeGlobal !== "string" ||
    observeGlobal === "" ||
    !Array.isArray(warnings) ||
    warnings.length === 0 ||
    warnings.some((prefix) => typeof prefix !== "string" || prefix === "")
  ) {
    throw new Error(
      `Solid check: ${origin}${MANIFEST_PATH} is not a { marker, warnings, observeGlobal } ` +
        `manifest: ${JSON.stringify(answer.body)}`,
    );
  }
  return { marker, warnings, observeGlobal };
}

async function fetchText(url: URL): Promise<string> {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`Solid check: GET ${url} answered ${response.status}`);
  return response.text();
}

/**
 * The check for the server at `origin`, or `undefined` when it serves a
 * shipped page.
 *
 * A server that has a manifest is then MEASURED, not trusted: the shell's own
 * scripts and module preloads are fetched and one of them must carry the
 * marker, so a manifest left beside a shipped page cannot turn a check on
 * over it.
 */
export async function solidDevCheckFor(
  origin: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<SolidDevCheck | undefined> {
  laneDemandsDevBuild(env);
  const url = new URL(MANIFEST_PATH, origin);
  const response = await fetch(url);
  const type = response.headers.get("content-type") ?? "";
  let answer: ManifestAnswer;
  if (response.status === 404 || (response.ok && type.startsWith("text/html"))) {
    answer = { kind: "absent" };
  } else if (response.ok && type.startsWith("application/json")) {
    answer = { kind: "manifest", body: await response.json() };
  } else {
    throw new Error(
      `Solid check: GET ${url} answered ${response.status} as "${type}" — neither the ` +
        "manifest nor the page shell",
    );
  }
  const manifest = manifestFrom(answer, origin, env);
  if (manifest === undefined) return undefined;

  const shellUrl = new URL("/", origin);
  const shell = await fetchText(shellUrl);
  const scripts = [
    ...shell.matchAll(/<script\b[^>]*\bsrc="([^"]+)"/g),
    ...shell.matchAll(/<link\b[^>]*\brel="modulepreload"[^>]*\bhref="([^"]+)"/g),
  ].map((match) => new URL(match[1] as string, shellUrl));
  for (const script of scripts) {
    if ((await fetchText(script)).includes(manifest.marker)) return solidDevCheck(manifest);
  }
  throw new Error(
    `Solid check: the server at ${origin} serves ${MANIFEST_PATH} but a page without ` +
      `Solid's development runtime (no script its shell names carries "${manifest.marker}").`,
  );
}

/**
 * THE INIT SCRIPT: it owns `observeGlobal` before any page script runs, and
 * subscribes to `OBSERVE.diagnostics` the moment the page assigns it, handing
 * each event to {@link SOLID_DIAGNOSTIC_BINDING} with a stack taken inside the
 * subscriber — which runs inside the read or write that raised it.
 *
 * Source text, never a compiled function: the page has none of a compiler's
 * helpers.
 */
export function solidObserveInitScript(observeGlobal: string): string {
  return `(function () {
  var subscribe = function (observe) {
    if (!observe || !observe.diagnostics) return;
    observe.diagnostics.subscribe(function (event) {
      var data;
      try { data = JSON.parse(JSON.stringify(event.data)); } catch (e) { data = undefined; }
      window[${JSON.stringify(SOLID_DIAGNOSTIC_BINDING)}]({
        code: event.code,
        severity: event.severity,
        loc: event.loc,
        ownerPath: event.ownerPath,
        nodeName: event.nodeName,
        kind: event.kind,
        message: event.message,
        data: data,
        stack: new Error().stack,
      });
    });
  };
  var held;
  Object.defineProperty(window, ${JSON.stringify(observeGlobal)}, {
    configurable: true,
    get: function () { return held; },
    set: function (value) { held = value; subscribe(value); },
  });
})();`;
}

/** One finding as the page hands it over: the serialisable part of Solid's
 *  diagnostic event, and the stack the subscriber captured. Every field is
 *  `unknown` — it crossed a JSON boundary. */
export interface PageDiagnostic {
  readonly code?: unknown;
  readonly severity?: unknown;
  readonly loc?: unknown;
  readonly ownerPath?: unknown;
  readonly nodeName?: unknown;
  readonly kind?: unknown;
  readonly message?: unknown;
  readonly data?: unknown;
  readonly stack?: unknown;
}

/** A finding with where the run was when it arrived. */
export interface StampedDiagnostic extends PageDiagnostic {
  readonly scenario?: string;
  readonly step?: string;
}

/** Stamp `event` with the scenario and step that were running. A step not
 *  started yet — a finding raised while the page loaded — is left off. */
export function stampDiagnostic(
  event: PageDiagnostic,
  at: { scenario?: string; step?: string },
): StampedDiagnostic {
  return {
    ...event,
    ...(at.scenario === undefined ? {} : { scenario: at.scenario }),
    ...(at.step === undefined ? {} : { step: at.step }),
  };
}

/**
 * A FINDING ODU'S CODE CANNOT AVOID, by name. A row matches one code on one
 * node, and must say what it reads OUTSIDE Solid's graph — layout, focus or
 * time, a fact no signal holds — because that is the only thing that makes a
 * finding the cost of measuring rather than a defect to fix (kolu's rule for
 * its measurement ledger). A finding with no such fact is fixed at its source,
 * never listed.
 */
export interface AllowedFinding {
  readonly code: string;
  /** The node Solid names the finding on (`nodeName`). */
  readonly nodeName: string;
  /** What outside the graph the code reads. */
  readonly outside: "layout" | "focus" | "time";
  /** Where the code is and what it reads, so a reader can check the claim. */
  readonly reads: string;
}

/** THE ALLOW LIST. Empty: every finding fails. Adding a row is a decision
 *  stated in the row ({@link AllowedFinding}), never a way to get a scenario
 *  through. */
export const SOLID_ALLOWED: readonly AllowedFinding[] = [];

/** Is `event` on {@link SOLID_ALLOWED}? */
export function isAllowed(
  event: PageDiagnostic,
  allowed: readonly AllowedFinding[] = SOLID_ALLOWED,
): boolean {
  return allowed.some((row) => row.code === event.code && row.nodeName === event.nodeName);
}

/** One finding in a failure's words: grade, code, where, under which owners,
 *  on which node, what Solid said, and where the run was. A field the event
 *  did not carry is left out. A finding with no location gets its stack,
 *  which is then the only thing that names the frame that raised it. */
export function diagnosticWords(event: StampedDiagnostic, count = 1): string {
  const many = count > 1 ? `×${count} ` : "";
  const grade = typeof event.severity === "string" ? event.severity : "(no grade)";
  const code = typeof event.code === "string" ? event.code : "(no code)";
  const where = typeof event.loc === "string" ? ` at ${event.loc}` : "";
  const owners = Array.isArray(event.ownerPath) ? ` in ${event.ownerPath.join(" > ")}` : "";
  const node = typeof event.nodeName === "string" ? ` on "${event.nodeName}"` : "";
  const said = typeof event.message === "string" ? `: ${event.message}` : "";
  const data = event.data === undefined ? "" : ` ${JSON.stringify(event.data)}`;
  const at =
    event.scenario === undefined && event.step === undefined
      ? ""
      : ` [first in "${event.scenario ?? "(no scenario)"}" at step "${event.step ?? "(before the first step)"}"]`;
  const stack =
    typeof event.loc === "string" || typeof event.stack !== "string"
      ? ""
      : `\n    raised from:\n${event.stack.split("\n").slice(1).join("\n")}`;
  return `${many}[${grade}] ${code}${where}${owners}${node}${said}${data}${at}${stack}`;
}

/** The findings, one entry per site (`code`, `loc`, owner path, node) with how
 *  many there were, keeping the first — the one a reader reproduces from. */
function folded(events: readonly StampedDiagnostic[]): { event: StampedDiagnostic; count: number }[] {
  const bySite = new Map<string, { event: StampedDiagnostic; count: number }>();
  for (const event of events) {
    const key = JSON.stringify([event.code ?? null, event.loc ?? null, event.ownerPath ?? null, event.nodeName ?? null]);
    const seen = bySite.get(key);
    if (seen === undefined) bySite.set(key, { event, count: 1 });
    else seen.count += 1;
  }
  return [...bySite.values()];
}

/** What one scenario's pages raised, for {@link solidVerdict}. */
export interface SolidFindings {
  /** What the channel handed over. */
  readonly events: readonly StampedDiagnostic[];
  /** Console lines that are a Solid warning. */
  readonly warnings: readonly string[];
  /** Console lines that are a diagnostic's footer. */
  readonly footers: readonly string[];
  /** What the pages threw — a diagnostic that throws is also a page error. */
  readonly pageErrors: readonly string[];
}

/** THE VERDICT on one scenario, or `undefined` when its pages raised nothing.
 *
 *  Every event fails, whatever its grade and with no grade at all, unless
 *  {@link SOLID_ALLOWED} names it; every Solid warning fails. The headline
 *  counts each finding ONCE: a footer names nothing an event does not, so it
 *  is listed apart and counted as nothing — unless no event arrived at all,
 *  which is a channel that missed what the console saw, and that fails too. */
export function solidVerdict(
  found: SolidFindings,
  allowed: readonly AllowedFinding[] = SOLID_ALLOWED,
): { readonly fails: boolean; readonly words: string } | undefined {
  if (found.events.length + found.warnings.length + found.footers.length === 0) return undefined;
  const failing = found.events.filter((event) => !isAllowed(event, allowed));
  const listed = found.events.filter((event) => isAllowed(event, allowed));
  const unreported = found.events.length === 0 && found.footers.length > 0;
  const fails = failing.length + found.warnings.length > 0 || unreported;
  const lines: string[] = [];
  if (failing.length + found.warnings.length > 0) {
    lines.push(`Solid findings (${failing.length + found.warnings.length}):`);
    for (const one of folded(failing)) lines.push(`  ${diagnosticWords(one.event, one.count)}`);
    for (const warning of found.warnings) lines.push(`  ${warning}`);
  }
  if (unreported) {
    lines.push(
      "Solid printed diagnostic footers and the diagnostics channel handed over no event — " +
        "the page's channel is not reaching the harness:",
    );
  }
  if (found.footers.length > 0) {
    lines.push(`the console footers (${found.footers.length}), apart from the count:`);
    for (const footer of found.footers) lines.push(`  ${footer}`);
  }
  if (fails && found.pageErrors.length > 0) {
    lines.push(`the pages threw (${found.pageErrors.length}):`);
    for (const error of found.pageErrors) lines.push(`  ${error}`);
  }
  if (listed.length > 0) {
    lines.push(`on the allow list, failing nothing (${listed.length}):`);
    for (const one of folded(listed)) lines.push(`  ${diagnosticWords(one.event, one.count)}`);
  }
  return { fails, words: lines.join("\n") };
}
