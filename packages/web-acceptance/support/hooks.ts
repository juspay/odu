/**
 * Lifecycle: one browser and one service per worker, one fresh context and page
 * per scenario.
 *
 * ## The browser is REQUIRED, and that is the whole point
 *
 * odu's previous browser coverage skipped itself where no browser was on PATH —
 * so on a CI runner it silently graded nothing, and the one environment where a
 * regression would be caught by somebody other than its author was the one
 * environment that never checked. This suite has no skip in it. If the browsers
 * are not there, {@link BeforeAll} throws once, before the first scenario, with
 * the sentence that gets them.
 *
 * ## The two gates, and why the second one exists
 *
 * The first gate is the browsers themselves: `PLAYWRIGHT_BROWSERS_PATH`, set by
 * the `e2e` devShell (`flake.nix`), which points at `pkgs.playwright-driver.browsers`.
 *
 * The second is the VERSION MATCH between the npm `playwright` package and that
 * nixpkgs driver, and it exists because nothing else enforces it. The npm side
 * ships only the driver's JavaScript; the browser binaries come from the Nix
 * store, and the driver refuses a build it was not compiled against. A drift
 * installs cleanly, typechecks cleanly, and then fails at `chromium.launch()`
 * with `Executable doesn't exist` naming a store path that IS there — the least
 * legible failure in the whole stack, reached minutes into a lane. Comparing two
 * strings before anything launches turns it into a sentence that names both
 * numbers and says to move them together.
 *
 * ## Isolation is by context, not by browser
 *
 * `After` closes the CONTEXT: storage, cookies and any in-flight WebSocket go
 * with it, so the next scenario's first frame is a genuine cold load. Closing
 * the browser instead would pay a launch per scenario for the same property.
 *
 * ## Teardown order
 *
 * `AfterAll` stops the service BEFORE closing the browser. A Chromium still
 * holding a socket to a live daemon is a `close()` that never returns, and
 * cucumber then never reaches its summary — a hung leg rather than a red one.
 *
 * ## The Solid check
 *
 * On a server built on Solid's development runtime (`e2e-web-solid-dev`), a
 * scenario whose pages raise any Solid finding fails — see `./solidDev.ts`.
 * The server is asked once, in {@link BeforeAll}; every context a scenario
 * opens is watched before its first page; and the verdict is thrown from an
 * `After` hook defined before the teardown one, so it runs after it.
 */

import {
  After,
  AfterAll,
  Before,
  BeforeAll,
  BeforeStep,
  setDefaultTimeout,
  Status,
} from "@cucumber/cucumber";
import { chromium, type Browser, type BrowserContext } from "playwright";
import { createRequire } from "node:module";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BROWSER_ARGS } from "./browser.ts";
import { clearCorpus } from "./corpus.ts";
import { doorEnv, identityOf, OPERATOR_LOGIN, signIn, STUB_LOGIN } from "./authWorld.ts";
import { DEFAULT_STUB_MODE, startGithubStub, type GithubStub } from "./githubStub.ts";
import {
  activeRunsOf,
  cancelRun,
  doorPort,
  oduCli,
  readOduBin,
  removeFixture,
  ROOT_TOKEN,
  startService,
  stopService,
  stubPort,
  reserveWorldPorts,
  verb,
  tunnelPort,
  workerPort,
  type Service,
} from "./service.ts";
import { startCloudflareStub, type CloudflareStub } from "./cloudflareStub.ts";
import {
  type PageDiagnostic,
  SOLID_DIAGNOSTIC_BINDING,
  type SolidDevCheck,
  solidDevCheckFor,
  solidObserveInitScript,
  solidVerdict,
  stampDiagnostic,
} from "./solidDev.ts";
import { OduWorld, RUN_SETUP_TIMEOUT, STEP_TIMEOUT } from "./world.ts";

setDefaultTimeout(STEP_TIMEOUT);

const HERE = import.meta.dirname;
const REPORTS = join(HERE, "..", "reports");
const workerId = (): string => process.env.CUCUMBER_WORKER_ID ?? "0";

/** A desktop this app was designed for, and the phone-width viewport the
 *  `@narrow` scenarios ask for. 380 px is narrower than the 46 rem breakpoint
 *  `@odu/face`'s `theme.css` reflows the board at, so a scenario tagged
 *  `@narrow` is on the other side of that media query rather than near it. */
const DESKTOP = { width: 1280, height: 900 } as const;
const NARROW = { width: 380, height: 720 } as const;

let browser: Browser | undefined;
/** TODAY'S WORLD, and THE DOOR'S — two daemons per worker, started on demand.
 *  `service` is whichever the running scenario's tags named. */
let loopback: Service | undefined;
let door: Service | undefined;
let tunnel: Service | undefined;
let cloudflare: CloudflareStub | undefined;
let service: Service | undefined;
let github: GithubStub | undefined;
/** Where the App's client secret file lives for this worker. */
let secretDir: string | undefined;
/** The Solid check, asked once per worker of the loopback service: present
 *  on a development-build server, absent on a shipped one. */
let solidCheck: SolidDevCheck | undefined;

/**
 * WATCH ONE CONTEXT FOR SOLID, before its first page exists: the binding the
 * init script hands each finding to, the init script itself, and every page's
 * console. Each finding is stamped with the scenario and step that were
 * running, and lands on `world`. Nothing on a shipped build.
 */
async function watchSolid(context: BrowserContext, world: OduWorld): Promise<void> {
  const check = solidCheck;
  if (check === undefined) return;
  await context.exposeBinding(SOLID_DIAGNOSTIC_BINDING, (_source, event: PageDiagnostic) => {
    world.solidEvents.push(
      stampDiagnostic(event, { scenario: world.scenarioName, step: world.currentStep }),
    );
  });
  await context.addInitScript(solidObserveInitScript(check.manifest.observeGlobal));
  // `page` fires for `newPage()` as well as for a window a page opens, so one
  // listener watches every document of the context, once.
  context.on("page", (page) => {
    page.on("console", (message) => {
      const text = message.text();
      if (check.isFooter(text)) world.solidFooters.push(text);
      else if (check.isWarning(text)) world.solidWarnings.push(text);
    });
  });
}

/** The loopback world: unchanged from what every scenario has always used. */
async function loopbackService(odu: string): Promise<Service> {
  loopback ??= await startService(odu, workerPort());
  return loopback;
}

/** The door's world: the same daemon, configured against the stub. */
async function doorService(odu: string): Promise<Service> {
  if (door !== undefined) return door;
  if (github === undefined) throw new Error("web-acceptance: the GitHub stub never started");
  secretDir = mkdtempSync(join(tmpdir(), "odu-wa-secret-"));
  const secretFile = join(secretDir, "client-secret");
  writeFileSync(secretFile, "stub-client-secret\n", { mode: 0o600 });
  door = await startService(
    odu,
    doorPort(),
    doorEnv({
      origin: `http://127.0.0.1:${doorPort()}`,
      stubOrigin: github.origin,
      secretFile,
    }),
  );
  return door;
}

/** THE TUNNEL'S WORLD: loopback, plus the cloudflare row pointed at the stub
 *  and a `cloudflared` that says it registered. Its names are
 *  `<something>.tunnel.test`, which is the stub's one zone.
 *
 *  The PROBE base is the stub too: a name in this suite does not resolve, so the
 *  row confirms it by asking the same server that stands for Cloudflare — which
 *  is what a deployment behind a proxy does, with a proxy. */
async function tunnelService(odu: string): Promise<Service> {
  if (tunnel !== undefined) return tunnel;
  cloudflare ??= startCloudflareStub();
  const dir = mkdtempSync(join(tmpdir(), "odu-wa-tunnel-"));
  const tokenFile = join(dir, "cloudflare-token");
  writeFileSync(tokenFile, "stub-cloudflare-token\n", { mode: 0o600 });
  tunnel = await startService(odu, tunnelPort(), {
    ODU_CLOUDFLARE_API_TOKEN_FILE: tokenFile,
    ODU_CLOUDFLARE_API: cloudflare.origin,
    ODU_CLOUDFLARE_PROBE_BASE: cloudflare.origin,
    PATH: `${cloudflare.binDir}:${process.env.PATH ?? ""}`,
  });
  return tunnel;
}

/** THE OPERATOR'S PERSONAL TOKEN, minted once per worker.
 *
 * The root token may bootstrap exactly ONE owner, so the harness spends it on an
 * account that never changes role (`odu-owner`) and then grants every scenario's
 * role with that account's token. Minting it is a person's route — sign in
 * through the stub, open the profile, create a token — because that is the only
 * way a token comes into existence.
 */
let operatorToken: string | undefined;

async function operator(odu: string, world: Service, scenario: OduWorld): Promise<string> {
  if (operatorToken !== undefined) return operatorToken;
  if (browser === undefined || github === undefined) {
    throw new Error("web-acceptance: no browser or stub to mint the operator");
  }
  // THE FIRST OWNER, through the API face: `user_grant` takes the operator's
  // root token as a FIELD, and the row compares it only because this caller
  // has no session yet (`packages/auth/src/server.ts`).
  const bootstrapped = oduCli(world, [
    "surface",
    "auth",
    "user_grant",
    "--input",
    JSON.stringify({ rootToken: ROOT_TOKEN, login: OPERATOR_LOGIN, role: "owner" }),
    "--json",
  ]);
  if (bootstrapped.status !== 0) {
    throw new Error(
      `web-acceptance: could not bootstrap ${OPERATOR_LOGIN} as the first owner\n` +
        `${bootstrapped.stderr}\n--- daemon log ---\n${readFileSync(world.logPath, "utf-8").slice(-4000)}`,
    );
  }
  // THE WHOLE MODE, not just the login: a scenario may have left the stub
  // refusing this organisation (that is what "a login outside the allow-list is
  // refused" arranges), and the harness's own bootstrap must not depend on what
  // the previous scenario was proving. Restored whole, afterwards.
  const previous = { ...github.mode };
  github.mode = { ...DEFAULT_STUB_MODE, login: OPERATOR_LOGIN };
  const context = await browser.newContext({ baseURL: world.origin });
  try {
    // The mint drives the board too, so what Solid says there is the
    // scenario's that asked for the operator.
    await watchSolid(context, scenario);
    const page = await context.newPage();
    await page.goto(new URL("/auth/github", world.origin).href, {
      waitUntil: "domcontentloaded",
    });
    await page.goto(new URL("#/profile", world.origin).href);
    await page.getByRole("button", { name: "Create token" }).waitFor({ timeout: 60_000 });
    await page.getByPlaceholder("token name, e.g. laptop").fill("operator");
    await page.getByRole("button", { name: "Create token" }).click();
    const block = page.locator("pre.use-block").first();
    await block.waitFor({ timeout: 60_000 });
    operatorToken = (await block.innerText()).trim();
  } finally {
    await context.close();
    github.mode = previous;
  }
  return operatorToken;
}

/** Whichever world a scenario's tags named, started if this worker has not
 *  needed it yet. */
async function worldFor(odu: string, identity: ReturnType<typeof identityOf>): Promise<Service> {
  if (identity.kind === "loopback") return loopbackService(odu);
  if (identity.kind === "tunnel") return tunnelService(odu);
  return doorService(odu);
}

/** What the npm `playwright` in THIS tree says its version is. Read from the
 *  installed manifest rather than from our own `devDependencies`, because the
 *  question the gate asks is about the code that will run, not about what was
 *  asked for. (`pins.test.ts` asks the other half — that what was asked for is
 *  an exact version and cannot float.) */
function installedPlaywrightVersion(): string {
  const resolve = createRequire(import.meta.url);
  const manifest = JSON.parse(
    readFileSync(resolve.resolve("playwright/package.json"), "utf-8"),
  ) as { version: string };
  return manifest.version;
}

BeforeAll({ timeout: RUN_SETUP_TIMEOUT }, async () => {
  // Once, here, rather than per scenario: an unset ODU_BIN is a setup mistake,
  // and reporting it twenty-six times buries it.
  const odu = readOduBin();

  const browsers = process.env.PLAYWRIGHT_BROWSERS_PATH;
  if (browsers === undefined || browsers === "") {
    throw new Error(
      "PLAYWRIGHT_BROWSERS_PATH is unset. This suite drives a REAL browser and " +
        "never skips: a browser gate that can skip is a gate that grades nothing " +
        "on the machine where it matters most. Get the browsers from nixpkgs — " +
        "`just e2e-web` does it for you, or enter the shell yourself with " +
        "`nix develop .#e2e --accept-flake-config`.",
    );
  }

  const npm = installedPlaywrightVersion();
  const driver = process.env.PLAYWRIGHT_DRIVER_VERSION;
  if (driver === undefined || driver === "") {
    throw new Error(
      `PLAYWRIGHT_BROWSERS_PATH is set (${browsers}) but PLAYWRIGHT_DRIVER_VERSION is not, ` +
        "so the version match cannot be checked. Both are exported together by the `e2e` " +
        "devShell in flake.nix; a shell that supplies browsers without saying which driver " +
        "built them is a shell this suite will not trust.",
    );
  }
  if (npm !== driver) {
    throw new Error(
      `playwright ${npm} (npm) against playwright-driver ${driver} (nixpkgs). The driver ` +
        "refuses a browser build it was not compiled against, and the way it says so is " +
        "`Executable doesn't exist` at a store path that is real but wrong — minutes into a " +
        "lane, with nothing pointing at the version. Move the two together: set " +
        `packages/web-acceptance/package.json's "playwright" to ${driver}, or move the ` +
        "nixpkgs pin back. Never one without the other.",
    );
  }

  browser = await chromium.launch({
    // `HEADLESS=false` is for a person watching a scenario fail, and is the one
    // knob here that changes what the browser IS rather than where it runs.
    headless: process.env.HEADLESS !== "false",
    args: [...BROWSER_ARGS],
  });
  // THE PORTS FIRST, from the kernel, before anything binds: a port picked any
  // other way can be one a daemon from an earlier, killed run still holds.
  await reserveWorldPorts();
  // THE STUB STANDS BESIDE EVERY WORKER, whether or not this worker's features
  // ever sign in: it is one tiny HTTP server, and starting it lazily would put
  // its port inside a scenario's first step. The loopback world is unchanged by
  // it — only a door world points at it.
  github = await startGithubStub(stubPort());
  // Started eagerly for the suite that has always run against it; the door's
  // world is the one started on demand, because most scenarios never need it.
  service = await loopbackService(odu);
  // THE SOLID CHECK, asked once of the loopback service: every world of this
  // worker runs the same odu, so its answer is theirs too. On the lane
  // (`ODU_E2E_SOLID_DEV=1`) a shipped build fails here, before any scenario.
  solidCheck = await solidDevCheckFor(service.origin);
});

BeforeStep(function (this: OduWorld, { pickleStep }) {
  this.currentStep = pickleStep.text;
});

Before({ timeout: RUN_SETUP_TIMEOUT }, async function (this: OduWorld, scenario) {
  if (browser === undefined || github === undefined) {
    throw new Error("web-acceptance: BeforeAll did not complete, so there is nothing to drive");
  }
  const odu = readOduBin();
  // THE WORLD IS THE TAGS' — a daemon with a door or today's loopback one, and
  // for a signed-in scenario the role granted BEFORE the session exists (a
  // grant ends the login's connections, so doing it after would sign the page
  // out).
  const identity = identityOf(scenario.pickle.tags);
  const world = await worldFor(odu, identity);
  this.identity = identity;
  this.signInLogin = STUB_LOGIN;
  this.scenarioName = scenario.pickle.name;
  if (identity.kind === "signed-in") {
    // THE ROLE IS GRANTED BY AN OWNER, not by the root token: that token's one
    // job was bootstrapping `OPERATOR_LOGIN`, above.
    const token = await operator(odu, world, this);
    const granted = oduCli(
      world,
      [
        "surface",
        "auth",
        "user_grant",
        "--input",
        // A signed-in owner carries authority; the root token field is ignored
        // for them, so it goes empty.
        JSON.stringify({ rootToken: "", login: STUB_LOGIN, role: identity.role }),
        "--json",
      ],
      { ODU_TOKEN: token },
    );
    if (granted.status !== 0) {
      throw new Error(
        `web-acceptance: could not grant ${STUB_LOGIN} ${identity.role}\n` +
          `${granted.stderr}\n--- daemon log ---\n${readFileSync(world.logPath, "utf-8").slice(-4000)}`,
      );
    }
  }
  this.browser = browser;
  // A stub answers ONE scenario at a time (a worker runs one at a time), and
  // every scenario starts from the default account: the refusal scenario is the
  // one that changes it, and a mode that survived it would fail the next.
  this.stub = github;
  github.mode = { login: STUB_LOGIN, orgMember: true, teamMember: true, expires: false };
  this.service = world;

  const narrow = scenario.pickle.tags.some((tag) => tag.name === "@narrow");
  this.context = await browser.newContext({
    viewport: narrow ? { ...NARROW } : { ...DESKTOP },
    baseURL: world.origin,
  });
  await watchSolid(this.context, this);
  this.page = await this.context.newPage();

  this.errors = [];
  this.requests = [];
  this.expectedResponses = [];
  this.failedResponses = [];
  this.ownFixtures = [];
  this.ownRuns = [];

  // Registered before the first navigation, because the throw this is here to
  // catch is the app's own boot. A page that renders a plausible board over a
  // client-side exception is exactly what a DOM snapshot cannot tell from a
  // healthy one, and what "there should be no page errors" turns into a failure.
  this.page.on("pageerror", (error) => {
    this.errors.push(`pageerror: ${error.message}\n${error.stack ?? "(no stack)"}`);
  });
  this.page.on("console", (message) => {
    if (message.type() === "error") this.errors.push(`console.error: ${message.text()}`);
  });
  this.page.on("request", (request) => {
    this.requests.push(request.url());
  });
  this.page.on("response", (response) => {
    // A 3xx is a NAVIGATION STEP, not a failed response: `ok()` excludes
    // redirects, and counting them turned every sign-in into an "error".
    if (response.status() >= 400) {
      this.failedResponses.push({ status: response.status(), url: response.url() });
    }
  });

  // AND LAST, so the sign-in's own navigation is one of the requests and its
  // own page errors are this scenario's.
  if (identity.kind === "signed-in") await signIn(this);
});

// THE SOLID VERDICT: a scenario whose pages raised a Solid finding fails,
// naming each (`./solidDev.ts`). Defined BEFORE the teardown hook below because
// Cucumber runs `After` hooks in reverse order of definition, so this runs
// last: the screenshot and the teardown still happen when it throws. On a
// shipped build nothing was collected and it has nothing to say.
After(function (this: OduWorld) {
  const verdict = solidVerdict({
    events: this.solidEvents,
    warnings: this.solidWarnings,
    footers: this.solidFooters,
    pageErrors: this.errors,
  });
  if (verdict === undefined) return;
  if (verdict.fails) throw new Error(verdict.words);
  process.stdout.write(`[worker ${workerId()}] ${verdict.words}\n`);
});

After({ timeout: RUN_SETUP_TIMEOUT }, async function (this: OduWorld, scenario) {
  const failed = scenario.result?.status === Status.FAILED;
  // A screenshot of a FAILURE always, because a failure on a CI runner nobody
  // can attach to is otherwise a locator and a timeout. `ODU_WA_SHOTS` adds the
  // passing ones, which is how this suite produces evidence that the browser
  // really drove the page rather than that the assertions merely agreed.
  if (this.page !== undefined && (failed || process.env.ODU_WA_SHOTS === "1")) {
    const slug =
      scenario.pickle.name
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-|-$/g, "") || "scenario";
    const dir = join(REPORTS, "screenshots");
    try {
      mkdirSync(dir, { recursive: true });
      await this.page.screenshot({
        path: join(dir, `${workerId()}-${failed ? "failed" : "passed"}-${slug}.png`),
        fullPage: true,
      });
    } catch (cause) {
      process.stderr.write(`web-acceptance: could not capture a screenshot: ${String(cause)}\n`);
    }
  }

  // The CONTEXT, not the browser — see this file's header.
  if (this.context !== undefined) await this.context.close();

  // A scenario's stub mode is that scenario's, and the STUB OUTLIVES it (one per
  // worker). "A login outside the allow-list is refused" sets a refusing mode;
  // left standing it refuses the NEXT scenario's sign-in, including the
  // harness's own operator mint. Reset to what a plain GitHub says.
  if (github !== undefined) github.mode = { ...DEFAULT_STUB_MODE };

  // A private run goes down before its checkout does: `SLOW` and `FAST_RED` both
  // sleep for minutes, and a coordinator left running holds a core and a lock on
  // a directory this is about to remove.
  //
  // TWO SOURCES, because one is not enough. `ownRuns` is what the steps noticed
  // — "the address names a run" registers a run the page navigated to — and it
  // misses the run a BUTTON starts: "Run again" is a new run at the same commit
  // and the page never moves, so nothing names it. The world is shared by every
  // scenario a worker runs, so a run missing from that list sits on the next
  // scenario's board and outlives the checkout it needs. The second source is
  // the SERVICE: every run of a fixture this scenario made that is still
  // active, by the board's own definition of active.
  const stopped = new Set(this.ownRuns);
  for (const dir of this.ownFixtures) {
    try {
      for (const runId of activeRunsOf(this.service, dir)) stopped.add(runId);
    } catch (cause) {
      process.stderr.write(`web-acceptance: could not list a fixture's runs: ${String(cause)}\n`);
    }
  }
  for (const runId of stopped) cancelRun(this.service, runId);
  for (const dir of this.ownFixtures) removeFixture(dir);
});

AfterAll({ timeout: RUN_SETUP_TIMEOUT }, async () => {
  await clearCorpus();
  for (const world of [service, loopback, door, tunnel]) {
    if (world === undefined) continue;
    stopService(world);
  }
  service = undefined;
  loopback = undefined;
  door = undefined;
  tunnel = undefined;
  if (github !== undefined) {
    await github.close();
    github = undefined;
  }
  if (cloudflare !== undefined) {
    cloudflare.stop();
    cloudflare = undefined;
  }
  if (secretDir !== undefined) {
    rmSync(secretDir, { recursive: true, force: true });
    secretDir = undefined;
  }
  if (browser !== undefined) {
    await browser.close();
    browser = undefined;
  }
});
