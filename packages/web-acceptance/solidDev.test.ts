/**
 * THE SOLID CHECK'S PURE HALF — what fails a scenario, and what turns the
 * check on — without a browser (`support/solidDev.ts`).
 *
 * The lane (`e2e-web-solid-dev`) is only as strict as these decisions: a
 * finding Solid graded `info` or did not grade at all must fail like an
 * `error`, a footer must not double a count, a shipped build must turn the
 * check off, and the lane must refuse both a shipped build and a retry.
 */

import { afterEach, describe, expect, it } from "bun:test";
import { createRequire } from "node:module";
import {
  SOLID_DEV_FLAG,
  solidDevCheck,
  solidDevCheckFor,
  solidVerdict,
  type StampedDiagnostic,
} from "./support/solidDev.ts";

// Plain JS for `cucumber.js`'s loader, with JSDoc rather than a declaration
// file, so it is reached the way the compile tests reach an untyped package.
const { retryBudget } = createRequire(import.meta.url)("./support/retry.js") as {
  retryBudget: (env: NodeJS.ProcessEnv) => number;
};

const MANIFEST = {
  marker: "what it means and how to fix it:",
  warnings: ["Hydration completed with "],
  observeGlobal: "__SOLID_OBSERVE__",
};

const finding = (severity?: string): StampedDiagnostic => ({
  code: "STRICT_READ_UNTRACKED",
  ...(severity === undefined ? {} : { severity }),
  nodeName: "route",
  message: "a reactive read outside a tracking scope",
  scenario: "A loopback board starts a run",
  step: "I open the board",
});

const none = { warnings: [], footers: [], pageErrors: [] };

describe("a Solid finding", () => {
  it.each(["info", "warn", "error", undefined])("fails a scenario when graded %p", (grade) => {
    const verdict = solidVerdict({ ...none, events: [finding(grade)] });
    expect(verdict?.fails).toBe(true);
    expect(verdict?.words).toContain("STRICT_READ_UNTRACKED");
  });

  it("is counted once, with its console footer listed apart", () => {
    const check = solidDevCheck(MANIFEST);
    const footer = `[STRICT_READ_UNTRACKED] ${MANIFEST.marker} https://docs.solidjs.com/…`;
    // The console line is the footer, and nothing else: not a warning too.
    expect(check.isFooter(footer)).toBe(true);
    expect(check.isWarning(footer)).toBe(false);
    const verdict = solidVerdict({ ...none, events: [finding("warn")], footers: [footer] });
    expect(verdict?.fails).toBe(true);
    expect(verdict?.words).toContain("Solid findings (1):");
  });
});

describe("the server under test", () => {
  let server: ReturnType<typeof Bun.serve> | undefined;
  afterEach(async () => {
    await server?.stop(true);
    server = undefined;
  });
  /** A shipped build's answer to `/solid-dev.json`: the page shell, which
   *  every path it does not know answers. */
  const shippedBuild = (): string => {
    server = Bun.serve({
      port: 0,
      fetch: () =>
        new Response("<!doctype html><title>odu</title>", {
          headers: { "content-type": "text/html; charset=utf-8" },
        }),
    });
    return `http://127.0.0.1:${server.port}`;
  };

  it("turns the check off when it answers the page shell", async () => {
    expect(await solidDevCheckFor(shippedBuild(), {})).toBeUndefined();
  });

  it("fails the lane when it serves no manifest", async () => {
    await expect(solidDevCheckFor(shippedBuild(), { [SOLID_DEV_FLAG]: "1" })).rejects.toThrow(
      /serves no \/solid-dev\.json/,
    );
  });
});

describe("the lane's retry budget", () => {
  it("is refused above 0", () => {
    expect(() => retryBudget({ [SOLID_DEV_FLAG]: "1", CUCUMBER_RETRY: "2" })).toThrow(
      /a retry can only hide a Solid finding/,
    );
  });
});
