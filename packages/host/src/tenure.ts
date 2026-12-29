/**
 * WHAT EVERY ODU TENURE SHARES, whichever rows its root names.
 *
 * Two roots serve a daemon now: `./web` (`odu web`, every row) and
 * `./cacheServe` (`odu cache serve`, the cache alone, issue #204). They differ
 * in their roster and in their listeners; they do not differ in how an exit
 * becomes an exit code, how a half-started roster is refused, how a blank
 * environment variable reads, or how a foreground tenure narrates itself. Those
 * are here, once, and name no row — the roots pass in what is a row's.
 */

import { type DaemonExit, type Logger, stderrLogger } from "@kolu/surface-daemon";
import type { ServedSurfaceMcp } from "@kolu/surface-mcp";
import type { RootedSurfacesRuntime, SurfaceHandlers } from "@kolu/surface/server";
import {
  closeHost,
  type Host,
  mountPlugin,
  offered,
  openHost,
  provide,
  rowReport,
  type RowReport,
  settled,
  standing,
} from "@olai/effect-cordis";
import { type Effect, Layer, type Scope } from "effect";
import type { PathInput } from "effect/http/FindMyWay";
import { type Admission, PrincipalBroker } from "@odu/cordis/principal";
import { type MetricsSources, metricsBroker } from "@odu/cordis/metrics";
import {
  METRICS_AGENT,
  METRICS_KEY,
  METRICS_ROW,
  oduMetricsSurface,
} from "@odu/cordis/metricsSurface";
import {
  BoundOrigin,
  Build,
  type BuildFacts,
  Bundle,
  CacheGrants,
  CachePurge,
  type ClaimedRoutes,
  DaemonHome,
  grantsBroker,
  type HttpRoutes,
  Log,
  Metrics,
  NixStore,
  PublicOrigin,
  purgeBroker,
  RootToken,
  type Row,
  type RowAgent,
  RowContracts,
  type RowRoutes,
  Routes,
  Shutdown,
  StateDir,
} from "@odu/cordis/services";
import { mcpGetRoute, mcpRoute, RouteTransport, serveServiceMcpInProcess } from "./mcpRoute";
import { metricsFragment } from "./metricsFragment";
import { metricsRoute } from "./metricsRoute";
import { type MetricsTokenStore, openMetricsTokens } from "./metricsTokens";
import { admissionDispatch, admissionStore, doorRoute, liveDispatch, rowsRoute } from "./principal";
import { type UnhandledGuard, unhandledReading } from "./unhandled";

/** The exit code a daemon tenure ends with. `@kolu/surface-daemon` computes
 *  this too, but only inside `daemonProcessMain`, which owns `process.exit` —
 *  and odu's binary owns its own exit edge for every command (see `main.ts`'s
 *  `exitAfterFlush`, which exists because a large answer must drain before the
 *  process ends). Two owners of one exit is one too many, so the mapping is
 *  spelled here instead. */
export function exitCodeOf(exit: DaemonExit): number {
  switch (exit.kind) {
    // Yielding to a live instance is a SUCCESS: the caller wanted a service and
    // there is one.
    case "already-running":
      return 0;
    case "shutdown":
      return exit.reason === "runtime-fault" ? 1 : 0;
    case "serve-failed":
      return 1;
  }
}

/** An environment variable's value, or `null` when it is unset or blank. A
 *  blank `$ODU_ROOT_TOKEN=` is the same absence as no variable at all, and
 *  reading it as a real token would make an empty string a credential. */
export function configured(value: string | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed === undefined || trimmed === "" ? null : trimmed;
}

/**
 * A ROSTER THAT DID NOT COME UP WHOLE, as the sentence a tenure refuses with —
 * or `null` when every row is running.
 *
 * Refusing is the point: a missing row answers `unknown verb` to every member
 * it owns, which reads as a build skew rather than as the fault it is.
 */
export function brokenRoster(report: ReadonlyMap<string, RowReport>): string | null {
  const broken = [...report].filter(([, row]) => row.state !== "running");
  if (broken.length === 0) return null;
  return (
    `odu: ${broken
      .map(([name, row]) =>
        row.state === "failed"
          ? `the "${name}" row failed to start${row.fault === undefined ? "" : `: ${row.fault}`}`
          : `the "${name}" row is ${row.state}${
              row.state === "waiting" && row.missing !== undefined
                ? ` on ${row.missing.join(", ")}`
                : ""
            }`,
      )
      .join("; ")}.\n` +
    "odu: refusing to serve half a surface — a missing row answers " +
    "`unknown verb` to every member it owns, which reads as a build skew " +
    "rather than as the fault it is.\n"
  );
}

/**
 * A FOREGROUND TENURE'S NARRATION: quiet about the spine, visible for a ROW's
 * operational facts. A person watching a terminal wants the URL and the way to
 * stop it, not "listener bound"; but a cache migration, a refused push and a
 * NAR served are exactly what they are watching for, and those arrive at
 * `info` under a prefix the ROOT names (`visible`), because which row's lines
 * those are is a root's knowledge. Warnings and faults always come through.
 */
export function foregroundNarration(
  visible: (message: string) => boolean,
  sink: Logger = stderrLogger(),
): Logger {
  return {
    debug: () => {},
    info: (fields, message, ...rest) => {
      if (typeof message !== "string" || !visible(message)) return;
      sink.info(fields, message, ...rest);
    },
    warn: sink.warn,
    error: sink.error,
  };
}

// ── the host's spine ────────────────────────────────────────────────────────

/** What {@link hostDoors} opens — closed by the root, listener first. */
export interface HostDoors {
  readonly mcp: ServedSurfaceMcp;
  /** The host's own metrics fragment on the bundle — dropped before the host
   *  closes, so no verb reads a token file after its tenure ended. */
  readonly metricsMounted: { drop: () => Promise<void> };
  /** The host's routes for a board's listener. */
  readonly routes: RowRoutes;
  /** `/metrics` alone, for a listener that serves no board. */
  readonly scrape: RowRoutes;
}

/**
 * THE ROUTE LAYERS a tenure's rows register, collected for the tenure and read
 * once, at bind, so the list dies with the tenure. The LIST is a tenure's
 * rather than `@odu/cordis`'s for the same reason a roster is: the tag and the
 * interface a row registers into are shared vocabulary, a mutable list is one
 * daemon's.
 */
export interface RouteRegistry extends HttpRoutes {
  /** Every registered layer merged onto `base` — what a listener serves. */
  composed(base: RowRoutes): RowRoutes;
}

function routeRegistry(): RouteRegistry {
  const layers: ClaimedRoutes[] = [];
  return {
    add: (layer) => {
      layers.push(layer);
      return () => {
        const at = layers.indexOf(layer);
        if (at !== -1) layers.splice(at, 1);
      };
    },
    layers: () => layers,
    composed: (base) => layers.reduce<RowRoutes>((all, one) => Layer.merge(all, one.layer), base),
  };
}

/** What a ROOT knows and every row may name: the facts `openTenure` provides. */
export interface TenureFacts {
  /** The rows this tenure mounts, fixed at boot. */
  readonly rows: ReadonlyArray<Row>;
  readonly stateDir: string;
  readonly rootToken: string | null;
  readonly nixStore: string | null;
  /** The daemon's own home directory. */
  readonly home: string;
  readonly boundOrigin: string;
  readonly publicOrigin: string | null;
  readonly build: BuildFacts;
  readonly log: Logger;
  /** End the tenure — the control fragment's `drain`. */
  readonly shutdown: () => void;
  /** Who a connection is. A root decides whether there is a door. */
  readonly principals: PrincipalBroker;
  /** This process's uncaught faults, counted for the scrape. */
  readonly unhandled: UnhandledGuard;
  /** THE ROOTED BUNDLE, when the root builds it — from the roster's versions,
   *  which its identity cell publishes. Absent when a row offers it (the runs'
   *  row does, under `odu web`). */
  readonly bundle?: (contracts: Readonly<Record<string, string>>) => RootedSurfacesRuntime<never>;
}

/** One tenure's host: the Cordis context and the brokers its rows meet on. */
export interface Tenure {
  readonly run: <A>(work: Effect.Effect<A, never, Scope.Scope>) => Promise<A>;
  readonly host: Host;
  readonly routes: RouteRegistry;
  /** Where a run asks for its write token. A row or a root registers the
   *  answerer; with none every question answers "no bucket here". */
  readonly grants: CacheGrants;
  readonly metrics: MetricsSources;
  readonly metricsTokens: MetricsTokenStore;
  /** EVERY MOUNTED ROW'S OWN VERSION, the host's fragment included — what the
   *  identity cell's `rows` publishes. */
  readonly contracts: Readonly<Record<string, string>>;
  /** Close the host, once: every row's finalizer runs, in reverse. */
  readonly close: () => Promise<void>;
}

/**
 * OPEN A TENURE'S HOST and provide every fact a row may name — the same set
 * whichever root this is, so a row that settles under one root settles under
 * the other.
 *
 * The brokers are made here, one per tenure, and named by the rows that meet
 * on them: PURGE (a collection announces what it deleted, a CDN row forgets
 * it — with none registered `announce` does nothing), GRANTS (a run asks for
 * its write token, a cache answers — the cache row in process, or a root's
 * client of a separate cache), and METRICS (many rows register, one route
 * reads; the host contributes this process's own fault counts, which belong to
 * no row). The scrape credential is kept under the state root, because a token
 * an operator minted must survive a restart.
 */
export async function openTenure(facts: TenureFacts): Promise<Tenure> {
  const run = standing();
  const host = await run(openHost);
  const routes = routeRegistry();
  const grants = grantsBroker();
  const metrics = metricsBroker();
  const withdrawUnhandled = metrics.add({
    name: "host/unhandled",
    read: () => unhandledReading(facts.unhandled),
  });
  const contracts: Readonly<Record<string, string>> = {
    ...Object.fromEntries(facts.rows.map((row) => [row.name, row.contract])),
    // THE HOST'S OWN FRAGMENT, which is mounted on every daemon. Its record
    // carries its version, like a row's — a root never spells one.
    [METRICS_ROW.name]: METRICS_ROW.contract,
  };
  await run(provide(host, PrincipalBroker, () => facts.principals));
  await run(provide(host, CachePurge, () => purgeBroker()));
  await run(provide(host, StateDir, () => facts.stateDir));
  await run(provide(host, RootToken, () => facts.rootToken));
  await run(provide(host, CacheGrants, () => grants));
  await run(provide(host, NixStore, () => facts.nixStore));
  await run(provide(host, DaemonHome, () => facts.home));
  await run(provide(host, BoundOrigin, () => facts.boundOrigin));
  await run(provide(host, PublicOrigin, () => facts.publicOrigin));
  await run(provide(host, Build, () => facts.build));
  await run(provide(host, Log, () => facts.log));
  await run(provide(host, Shutdown, () => facts.shutdown));
  await run(provide(host, Routes, () => routes));
  await run(provide(host, Metrics, () => metrics));
  await run(provide(host, RowContracts, () => contracts));
  if (facts.bundle !== undefined) {
    const bundle = facts.bundle(contracts);
    await run(provide(host, Bundle, () => bundle));
  }
  let closed = false;
  return {
    run,
    host,
    routes,
    grants,
    metrics,
    metricsTokens: openMetricsTokens(facts.stateDir),
    contracts,
    close: async () => {
      if (closed) return;
      closed = true;
      withdrawUnhandled();
      await run(closeHost(host));
    },
  };
}

/**
 * MOUNT THE ROSTER and wait for it to SETTLE — not merely mount: a row
 * provides services its siblings may name, and mounting returns as soon as a
 * fibre exists rather than once its `apply` has finished. The answer is the
 * rooted bundle every row joined, or the sentence a tenure refuses with.
 */
export async function mountRoster(
  tenure: Tenure,
  rows: ReadonlyArray<Row>,
): Promise<{ ok: true; runtime: RootedSurfacesRuntime<never> } | { ok: false; message: string }> {
  for (const row of rows) await tenure.run(mountPlugin(tenure.host, row.plugin));
  await tenure.run(settled(tenure.host, rows.map((row) => row.name)));
  const refusal = brokenRoster(await tenure.run(rowReport(tenure.host, rows.map((row) => row.name))));
  if (refusal !== null) return { ok: false, message: refusal };
  // A host that is not a plugin reads a service with `offered`.
  const runtime = offered(tenure.host, Bundle);
  if (runtime === undefined) {
    return { ok: false, message: "odu: no row offered a runtime — refusing to serve\n" };
  }
  return { ok: true, runtime };
}

/**
 * THE HOST'S OWN DOORS ONTO THE COMPOSED BUNDLE — every one a root serves on
 * its board's listener, whichever rows it mounted:
 *
 *   - the METRICS FRAGMENT, mounted on the bundle: the verbs that mint the
 *     credential `/metrics` is read with. The host's, because the scrape is —
 *     no row owns both a cache's paths and the runs — and so is the token file;
 *   - the `/mcp` ADAPTER, one per listener's life (an MCP `Server` binds one
 *     transport), dispatching through the record `handlers` reads per call;
 *     its core is the root row's agent, or none on a daemon with no root row;
 *   - and the host ROUTES: `/mcp`, the door fact, which rows are here (by
 *     name, the root's included), and the scrape.
 *
 * `scrape` is also handed back alone, for a listener that serves rows' routes
 * and the scrape but no board (`odu cache serve`'s cache address).
 */
export async function hostDoors(
  tenure: Tenure,
  opts: {
    readonly runtime: RootedSurfacesRuntime<never>;
    readonly handlers: () => SurfaceHandlers;
    readonly rows: ReadonlyArray<Row>;
    readonly principals: PrincipalBroker;
    readonly fallback: Admission;
    readonly hasDoor: boolean;
    readonly allowedOrigins: readonly string[];
    readonly mcpPath: PathInput;
    readonly rootToken: string | null;
    readonly version: string;
  },
): Promise<HostDoors> {
  const metricsMounted = opts.runtime.mount(
    METRICS_KEY,
    oduMetricsSurface,
    metricsFragment({ tokens: tenure.metricsTokens, rootToken: opts.rootToken }),
  );
  const admissions = admissionStore(opts.fallback);
  const transport = new RouteTransport();
  const core: RowAgent | null = opts.rows.find((row) => row.key === null)?.agent ?? null;
  const mcp = await serveServiceMcpInProcess({
    path: opts.mcpPath,
    dispatch: admissionDispatch(liveDispatch(opts.handlers), admissions),
    version: opts.version,
    transport,
    core,
    siblings: {
      ...Object.fromEntries(
        opts.rows.flatMap((row) => (row.key === null ? [] : [[row.key, row.agent] as const])),
      ),
      // THE HOST'S FRAGMENT IS A SIBLING TO AN AGENT, because that is what it
      // is on the wire: `metrics_token_mint` is reached exactly as
      // `cache_token_mint` is, on every daemon.
      [METRICS_KEY]: METRICS_AGENT,
    },
  });
  const scrape = metricsRoute({
    sources: tenure.metrics,
    rootToken: opts.rootToken,
    tokens: tenure.metricsTokens,
  });
  const routes = Layer.mergeAll(
    mcpRoute(transport, opts.allowedOrigins, opts.mcpPath, {
      store: admissions,
      broker: opts.principals,
    }),
    mcpGetRoute(opts.mcpPath),
    // THE DOOR FACT, the host's own: whether this daemon has a door is a fact
    // about its composition. The browser asks once before it draws anything.
    doorRoute(opts.hasDoor),
    // AND WHICH ROWS ARE HERE, by name — a control for a row that is not
    // mounted opens a subscription nobody answers, and a board served with no
    // runs draws none. The host's fragment is on it: the MCP bridge advertises
    // a daemon's verbs from this roster.
    rowsRoute([...opts.rows.map((row) => row.name), METRICS_KEY]),
    scrape,
  );
  return { mcp, metricsMounted, routes, scrape };
}
