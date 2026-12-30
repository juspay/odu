/**
 * THE DEVELOPMENT BUILD'S WINDOW ONTO SOLID, opened before the app exists.
 *
 * On the board built with `NODE_ENV=development` (`.#odu-solid-dev`, the page
 * `e2e-web-solid-dev` drives), this module does two things:
 *
 *   - assigns `OBSERVE`, Solid's diagnostics channel, to
 *     {@link SOLID_OBSERVE_GLOBAL}, so the harness's init script can subscribe
 *     to every finding with its code, owner path and location — which the
 *     console cannot carry for a diagnostic whose call site throws;
 *   - enables Solid's attribution engine with
 *     {@link SOLID_ATTRIBUTION_OPTIONS}. Nineteen of Solid's codes are raised
 *     by that engine alone, and nothing else on this page installs it.
 *
 * `process.env.NODE_ENV` is a literal Bun inlines at build time, so the
 * shipped build drops this branch; there `solid-js` exports `OBSERVE` as
 * `undefined` and `solid-js/attribution` resolves to its inert twin anyway.
 * `scripts/build-web-ui.ts` holds the shipped page to that: neither the
 * global's name nor an option name only this call contributes may appear in
 * it.
 *
 * THE FIRST IMPORT OF `./main`, AND IT IMPORTS NOTHING OF THE APP'S. ES
 * modules are evaluated in import order, so a diagnostic raised while any
 * module of the app evaluates is seen only if the channel was handed over,
 * and the engine enabled, before that module ran.
 */

import { OBSERVE } from "solid-js";
import { attribution } from "solid-js/attribution";
import { SOLID_ATTRIBUTION_OPTIONS, SOLID_OBSERVE_GLOBAL } from "./solidDiagnostics";

if (process.env.NODE_ENV === "development") {
  (window as unknown as Record<string, unknown>)[SOLID_OBSERVE_GLOBAL] = OBSERVE;
  attribution.enable(SOLID_ATTRIBUTION_OPTIONS);
}
