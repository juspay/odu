/**
 * WHAT THE PAGE HANDS SOLID'S DEVELOPMENT-BUILD LANE — two constants, and
 * this module imports nothing, because `./solidDiagnosticsExpose` imports it
 * before any module of the app has run.
 *
 * `e2e-web-solid-dev` serves this board built on Solid's DEVELOPMENT runtime
 * and fails a scenario on any Solid diagnostic. The page's half of that is
 * `./solidDiagnosticsExpose`; the harness's half is
 * `packages/web-acceptance/support/solidDev.ts`, which imports nothing of the
 * app's and learns the global's name from `/solid-dev.json`, the manifest the
 * development dist carries (`scripts/build-web-ui.ts` writes it from here).
 */

/** Where the page puts `OBSERVE`, Solid's diagnostics channel. `solid-js`
 *  exports it from its development runtime only, and nothing in a bundle
 *  hands it to a page script, so the page assigns it to this global as it
 *  boots and the harness's init script owns the property beforehand. */
export const SOLID_OBSERVE_GLOBAL = "__SOLID_OBSERVE__";

/**
 * THE OPTIONS SOLID'S ATTRIBUTION ENGINE IS ENABLED WITH on the development
 * build — kolu's judged set (`SOLID_ATTRIBUTION_OPTIONS`), for kolu's reason.
 *
 * The engine (`solid-js/attribution`) raises nineteen of Solid's codes, and
 * only once `attribution.enable()` has installed it. Every check left on
 * judges the code: what the graph a change built looks like. Every check
 * folded off judges the CLOCK of the machine that ran it, so on a loaded CI
 * box it would fail a scenario for the daemon's latency rather than for
 * anything in the page:
 */
export const SOLID_ATTRIBUTION_OPTIONS = {
  // The per-re-run console print. Findings still reach `OBSERVE.diagnostics`,
  // which is what the harness reads.
  log: false,
  // `HOT_SCOPE_RERUNS` and `HOT_SCOPE_FANOUT`: runs counted inside a window
  // of wall-clock time.
  hotRuns: false,
  // `HOT_SCOPE_TIME`: milliseconds of compute inside a window of time.
  hotTime: false,
  // `WASTED_RECOMPUTE`: a threshold that includes milliseconds of compute.
  wastedRecompute: false,
  // `SILENT_HOLD` and `UNTRACKED_ASYNC_HANDLER`, and with them the verdicts
  // on a recorded hold: how long a write waited on a real answer.
  holds: false,
  // `LONG_HOLD`: a hold's length in time.
  longHolds: false,
  // `ASYNC_WATERFALL`: the milliseconds each flight in a chain took.
  waterfalls: false,
} as const;
