/**
 * `odu cache serve` — THE CACHE ON ITS OWN (issue #204): the cache row, and no
 * other, on a listener that may face a LAN.
 *
 * `odu web` is safe only on loopback: without server mode whoever reaches its
 * listener is the owner, and the owner starts runs, which execute recipes on
 * that machine. A cache has nothing like that to protect — public reads are
 * anonymous by design, and every write and private read already needs a cache
 * token — so a process that mounts the cache row and nothing else can be bound
 * to the address coworkers substitute from. That is this root.
 *
 * ## Two listeners, and the split is the boundary
 *
 *   - **The cache** (`$ODU_CACHE_ORIGIN`, default `127.0.0.1:18441`): the Nix
 *     protocol, the push API (and the grant routes a separate `odu web` asks
 *     for a run's token), each bucket's page, and `/metrics` behind its token.
 *     NOTHING ELSE — no shell, no `/rpc/ws`, no `/mcp`: an unclaimed path is
 *     the router's 404 and an upgrade is refused before a socket exists
 *     (`./routesListener`). This is what may be bound off loopback.
 *   - **Administration** (`$ODU_CACHE_ADMIN_ORIGIN`, default
 *     `127.0.0.1:18442`, LOOPBACK ONLY): the board's bucket pages, the surface
 *     over the websocket and `/mcp` — the same three faces `odu web` serves
 *     the cache through, so `odu surface cache …`, an agent and a browser
 *     administer this cache the way they administer that one. It is refused
 *     anywhere but loopback, so the root token is never typed into a page
 *     another machine served, nor sent across a network in the clear.
 *
 * ## Its own namespace
 *
 * Home and state are `odu-cache` (`CACHE_APP`), beside `odu web`'s and never
 * the same: a cache served here never opens the `cache.sqlite` an `odu web`
 * has open, so the two run side by side. ONE per state root rather than one
 * per address — what the gate guards is the database, and moving this cache
 * from loopback to a LAN address must not move its buckets.
 *
 * ## The bundle is the host's here
 *
 * Under `odu web` the runs' row builds the rooted runtime and offers it, and
 * the cache row mounts itself on that. With no runs, THIS root builds it — a
 * root carrying only the host's identity cell (`oduHostSurface`), which every
 * client reads before it adopts a daemon — offers it as `Bundle`, and closes it
 * after the rows that mounted on it are gone.
 *
 * It is a FOREGROUND tenure, like bare `odu web`: it serves in this terminal,
 * Ctrl-C stops it, and it ends when whatever started it ends.
 */

import {
  claimPidGate,
  daemonHome,
  daemonMain,
  type DaemonLifetime,
  type Logger,
} from "@kolu/surface-daemon";
import { serveSurfaceApp } from "@kolu/surface-app/serve";
import type { ServedSurfaceMcp } from "@kolu/surface-mcp";
import {
  implementRootedSurfaces,
  inMemoryStore,
  type RootedSurfacesRuntime,
} from "@kolu/surface/server";
import {
  closeHost,
  mountPlugin,
  offered,
  openHost,
  provide,
  rowReport,
  settled,
  standing,
} from "@olai/effect-cordis";
import { Effect, Exit, Layer, Scope } from "effect";
import { join } from "node:path";
import { cacheRowRecord, readCacheStores, storeConfigMessage } from "@odu/cache/server";
import { CACHE_KEY, CACHE_ROW } from "@odu/cache/surface";
import { localBroker, LOCAL_ADMISSION, PrincipalBroker } from "@odu/cordis/principal";
import { metricsBroker } from "@odu/cordis/metrics";
import {
  METRICS_AGENT,
  METRICS_KEY,
  METRICS_ROW,
  oduMetricsSurface,
} from "@odu/cordis/metricsSurface";
import {
  BoundOrigin,
  BucketDomains,
  Bundle,
  CacheGrants,
  CachePurge,
  type ClaimedRoutes,
  grantsBroker,
  type HttpRoutes,
  Log,
  Metrics,
  NixStore,
  PublicOrigin,
  purgeBroker,
  RootToken,
  Routes,
  type RowRoutes,
  StateDir,
} from "@odu/cordis/services";
import { assertPackaged, bakedBuild } from "@odu/launch/webDaemonLaunch";
import { readProcessIdentity, selfProcessIdentity } from "@odu/launch/processIdentity";
import { stateRoot } from "@odu/run-history/paths";
import {
  readOriginVariable,
  readPublicOrigin,
  SERVICE_MCP_PATH,
  serviceBind,
  serviceMcpUrl,
} from "@odu/service-client/endpoint";
import { homeOptions } from "@odu/service-client/socket";
import {
  HOST_CONTRACT_VERSION,
  oduHostSurface,
  type ServiceCell,
} from "@odu/service-client/surface";
import { bucketDomainGate } from "./bucketDomain";
import { mcpGetRoute, mcpRoute, RouteTransport, serveServiceMcpInProcess } from "./mcpRoute";
import { metricsFragment } from "./metricsFragment";
import { metricsRoute } from "./metricsRoute";
import { openMetricsTokens } from "./metricsTokens";
import {
  admissionDispatch,
  admissionStore,
  connectionLayer,
  doorRoute,
  liveDispatch,
  rowsRoute,
  UPGRADE_HEADERS,
} from "./principal";
import { serveRoutes } from "./routesListener";
import { servingOptions } from "./serving";
import { readStarter } from "./starter";
import { brokenRoster, configured, exitCodeOf, foregroundNarration } from "./tenure";
import { installUnhandledGuard, unhandledReading } from "./unhandled";

/**
 * THE TWO ADDRESSES, and the two halves of the split are the reason there are
 * two. Both default to loopback, one port apart from each other and from `odu
 * web`'s, so a cache and a CI service run side by side out of the box.
 */
const CACHE_ORIGIN_ENV = "ODU_CACHE_ORIGIN";
const DEFAULT_CACHE_ORIGIN = "http://127.0.0.1:18441";
const CACHE_ADMIN_ORIGIN_ENV = "ODU_CACHE_ADMIN_ORIGIN";
const DEFAULT_CACHE_ADMIN_ORIGIN = "http://127.0.0.1:18442";

/** The namespace its home and its state are both named. */
const CACHE_APP = "odu-cache";

/** A loopback host, as `serviceBind` hands it (an IPv6 literal unbracketed).
 *  NOT kolu's `isLoopbackHostname`, which counts `0.0.0.0` — "this machine" for
 *  a printed dev URL, and every interface for a bind. */
function isLoopbackBind(host: string): boolean {
  return host === "localhost" || host === "::1" || /^127(?:\.\d{1,3}){3}$/.test(host);
}

/** Every interface: a bind address, never a name a client could dial. */
function isWildcardBind(host: string): boolean {
  return host === "0.0.0.0" || host === "::";
}

/** What the two addresses and the public name came to, or the sentence that
 *  refuses them. */
type Addresses =
  | { ok: true; served: string; admin: string; published: string | null }
  | { ok: false; message: string };

/**
 * READ THE ADDRESSES — the one place this root reads where it listens.
 *
 * Refused at boot: an administration address that is not loopback (the whole
 * boundary), and a cache bound to EVERY interface with no `$ODU_PUBLIC_ORIGIN`
 * to say what name it is reached by — every substituter URL it published would
 * be `http://0.0.0.0:…/cache/<bucket>`, an address that works for nobody, and
 * a separate odu's run would be handed it to push to.
 */
export function readCacheAddresses(env: Record<string, string | undefined>): Addresses {
  const cache = readOriginVariable(env, CACHE_ORIGIN_ENV);
  if (!cache.ok) return { ok: false, message: cache.message };
  const admin = readOriginVariable(env, CACHE_ADMIN_ORIGIN_ENV);
  if (!admin.ok) return { ok: false, message: admin.message };
  const published = readPublicOrigin(env);
  if (!published.ok) return { ok: false, message: published.message };
  const cacheOrigin = cache.origin ?? DEFAULT_CACHE_ORIGIN;
  const adminOrigin = admin.origin ?? DEFAULT_CACHE_ADMIN_ORIGIN;
  if (!isLoopbackBind(serviceBind(adminOrigin).host)) {
    return {
      ok: false,
      message:
        `$${CACHE_ADMIN_ORIGIN_ENV}=${adminOrigin} is not a loopback address — ` +
        "administration answers on this machine only; bind the cache itself " +
        `elsewhere with $${CACHE_ORIGIN_ENV}`,
    };
  }
  if (isWildcardBind(serviceBind(cacheOrigin).host) && published.origin === null) {
    return {
      ok: false,
      message:
        `$${CACHE_ORIGIN_ENV}=${cacheOrigin} binds every interface, which is no ` +
        "name a client can reach — set $ODU_PUBLIC_ORIGIN to the address " +
        "substituters and pushes use (http://<this machine's LAN or tailnet name>:<port>)",
    };
  }
  return { ok: true, served: cacheOrigin, admin: adminOrigin, published: published.origin };
}

/** `odu cache serve`: serve the cache here, until Ctrl-C or the starter ends. */
export async function cacheServeCommand(opts: { json: boolean }): Promise<number> {
  // FIRST, before anything awaits (see `./starter`).
  const starter = readStarter();
  const log = foregroundNarration((message) => message.startsWith(`odu ${CACHE_KEY}:`));
  if (starter.kind === "gone") {
    log.warn({}, "odu cache serve: the process that started it has ended, so it is not serving");
    return 0;
  }
  return serveCache({
    log,
    lifetime:
      starter.kind === "parent" ? { kind: "boundToPid", pid: starter.pid } : { kind: "forever" },
    json: opts.json,
  });
}

async function serveCache(tenure: {
  log: Logger;
  lifetime: DaemonLifetime;
  json: boolean;
}): Promise<number> {
  // A misbuilt package must not take the gate and then serve a board with no
  // page — the same refusal `odu web` makes, before anything is claimed.
  assertPackaged();
  const dist = process.env.ODU_WEB_DIST as string;
  const { log } = tenure;
  const addresses = readCacheAddresses(process.env);
  if (!addresses.ok) {
    process.stderr.write(`odu: ${addresses.message}\n`);
    return 1;
  }
  const cacheStores = readCacheStores(process.env);
  if (cacheStores.kind === "refused") {
    process.stderr.write(`${storeConfigMessage(cacheStores.refusal)}\n`);
    return 1;
  }
  const home = daemonHome(homeOptions(CACHE_APP, process.env));
  const stateDir = join(stateRoot(process.env), CACHE_APP);
  const rootToken = configured(process.env.ODU_ROOT_TOKEN);

  const gate = await claimPidGate(
    home.gatePath,
    home.socketPath,
    selfProcessIdentity(),
    readProcessIdentity,
  );
  if (gate.kind === "held") {
    process.stderr.write(
      `odu: this cache is already being served (pid ${gate.pid}) — one process ` +
        `serves the cache under ${stateDir}\n`,
    );
    return 1;
  }
  if (gate.kind === "dir-not-private") {
    process.stderr.write(
      `odu: ${gate.dir} is not a private owner-only directory — the cache ` +
        "service's home must be yours alone (mode 0700)\n",
    );
    return 1;
  }

  const controller = new AbortController();
  const stopHandlers: (() => void)[] = [];
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    const onSignal = (): void => controller.abort();
    process.on(signal, onSignal);
    stopHandlers.push(() => process.off(signal, onSignal));
  }
  const unhandled = installUnhandledGuard({ log });
  stopHandlers.push(unhandled.remove);

  // ── THE ROSTER: the cache, and nothing else ──────────────────────────────
  const ROWS = [cacheRowRecord(cacheStores.stores)];
  const build = bakedBuild();
  const startedAt = Date.now();
  /** The identity every client adopts a daemon on. The runs' fields say there
   *  are none: no catalog, no record format. */
  const identity: ServiceCell = {
    identity: {
      pid: process.pid,
      startedAt,
      home: home.dir,
      // WHERE THE SURFACE IS: a client that read this cell dialled the
      // administration address, and that is the address it should report.
      origin: addresses.admin,
      catalog: "",
      protocolVersion: HOST_CONTRACT_VERSION,
      storageVersion: 0,
      rows: Object.fromEntries([
        ...ROWS.map((row) => [row.name, row.contract]),
        [METRICS_ROW.name, METRICS_ROW.contract],
      ]),
    },
    build,
    // READY AT BIND: rows settle before either listener binds, and there are
    // no runs to reconcile first.
    readiness: { state: "ready", since: startedAt, reconciled: 0 },
  };
  const runtime = implementRootedSurfaces(
    oduHostSurface,
    {},
    { cells: { service: { store: inMemoryStore<ServiceCell>(identity) } } },
  );
  // A runtime that has faulted answers nothing while the process and its
  // sockets stay up — the zombie `@kolu/surface` documents. Fatal, as the runs'
  // row treats its own.
  runtime.done.catch((err: unknown) => {
    log.error({ err: String(err) }, "odu cache serve: surface runtime faulted");
    process.exit(1);
  });

  const run = standing();
  const host = await run(openHost);
  const layers: ClaimedRoutes[] = [];
  const routes: HttpRoutes = {
    add: (layer) => {
      layers.push(layer);
      return () => {
        const at = layers.indexOf(layer);
        if (at !== -1) layers.splice(at, 1);
      };
    },
    layers: () => layers,
  };
  let mcp: ServedSurfaceMcp | null = null;
  let metricsMounted: { drop: () => Promise<void> } | null = null;
  const scope = Scope.makeUnsafe();
  try {
    // NO DOOR: administration is loopback, so its caller is the local owner,
    // and the cache row's own rule — the root token — is what administers.
    const principals = localBroker({ door: false });
    const admissions = admissionStore(LOCAL_ADMISSION);
    const metrics = metricsBroker();
    stopHandlers.push(
      metrics.add({ name: "host/unhandled", read: () => unhandledReading(unhandled) }),
    );
    const metricsTokens = openMetricsTokens(stateDir);
    await run(provide(host, PrincipalBroker, () => principals));
    // Nothing fronts these URLs and nothing asks for a grant in this process:
    // the brokers stand so the row's `needs` are met, and with nobody
    // registered they answer nothing. A separate odu asks over the push API.
    await run(provide(host, CachePurge, () => purgeBroker()));
    await run(provide(host, CacheGrants, () => grantsBroker()));
    await run(provide(host, StateDir, () => stateDir));
    await run(provide(host, RootToken, () => rootToken));
    await run(provide(host, NixStore, () => configured(process.env.ODU_CACHE_STORE)));
    await run(provide(host, BoundOrigin, () => addresses.served));
    await run(provide(host, PublicOrigin, () => addresses.published));
    await run(provide(host, Log, () => log));
    await run(provide(host, Routes, () => routes));
    await run(provide(host, Metrics, () => metrics));
    await run(provide(host, Bundle, () => runtime as unknown as RootedSurfacesRuntime<never>));

    for (const row of ROWS) await run(mountPlugin(host, row.plugin));
    await run(settled(host, ROWS.map((row) => row.name)));
    const refusal = brokenRoster(await run(rowReport(host, ROWS.map((row) => row.name))));
    if (refusal !== null) {
      process.stderr.write(refusal);
      return 1;
    }
    metricsMounted = runtime.mount(
      METRICS_KEY,
      oduMetricsSurface,
      metricsFragment({ tokens: metricsTokens, rootToken }),
    );

    // THE AGENT'S DOOR, on the administration address: no core — there are no
    // runs — and the cache and the metrics fragment as the siblings they are.
    const transport = new RouteTransport();
    mcp = await serveServiceMcpInProcess({
      path: SERVICE_MCP_PATH,
      dispatch: admissionDispatch(liveDispatch(() => runtime.handlers), admissions),
      version: build.oduVersion,
      transport,
      core: null,
      siblings: { [CACHE_KEY]: CACHE_ROW.agent, [METRICS_KEY]: METRICS_AGENT },
    });
    const scrape = metricsRoute({ sources: metrics, rootToken, tokens: metricsTokens });
    const rowRoutes = (base: RowRoutes): RowRoutes =>
      routes.layers().reduce<RowRoutes>((all, one) => Layer.merge(all, one.layer), base);
    const adminRoutes = rowRoutes(
      Layer.mergeAll(
        mcpRoute(transport, [], SERVICE_MCP_PATH, { store: admissions, broker: principals }),
        mcpGetRoute(SERVICE_MCP_PATH),
        doorRoute(false),
        rowsRoute([...ROWS.map((row) => row.name), METRICS_KEY]),
        scrape,
      ),
    );

    let admin: string;
    let bound: string;
    try {
      const { host: adminHost, port: adminPort } = serviceBind(addresses.admin);
      admin = await Effect.runPromise(
        serveSurfaceApp(
          servingOptions({
            live: () => ({ group: runtime.group, handlers: runtime.handlers }),
            dist,
            host: adminHost,
            port: adminPort,
            allowedOrigins: [],
            routes: adminRoutes,
            upgradeHeaders: UPGRADE_HEADERS,
            services: (connection) => connectionLayer(principals, connection),
          }),
        ).pipe(Scope.provide(scope)),
      );
      const { host: cacheHost, port: cachePort } = serviceBind(addresses.served);
      bound = await Effect.runPromise(
        serveRoutes({
          host: cacheHost,
          port: cachePort,
          routes: rowRoutes(scrape),
          // A bucket's own name still serves only that bucket, as on `odu web`.
          middleware: bucketDomainGate(() => offered(host, BucketDomains)),
        }).pipe(Scope.provide(scope)),
      );
    } catch (err) {
      process.stderr.write(
        `odu: ${(err as Error).message} — another program is on that port. The ` +
          "cache has fixed addresses so its clients can find it; it will not move.\n",
      );
      return 1;
    }

    const exit = await daemonMain({
      home,
      gate,
      processIdentity: selfProcessIdentity(),
      readProcessIdentity,
      group: runtime.group,
      handlers: runtime.handlers,
      lifetime: tenure.lifetime,
      log,
      signal: controller.signal,
      onReady: ({ pid }) => {
        if (tenure.json) {
          process.stdout.write(
            `${JSON.stringify({ ok: true, action: "serving", origin: bound, admin, pid }, null, 2)}\n`,
          );
          return;
        }
        process.stdout.write(`${bound}\n`);
        process.stderr.write(
          `odu · serving the cache in this terminal (pid ${pid}) — Ctrl-C stops it\n` +
            `odu · substituters and pushes: ${addresses.published ?? bound}\n` +
            `odu · administration, this machine only: ${admin}\n` +
            `odu · MCP (Streamable HTTP), this machine only: ${serviceMcpUrl(admin)}\n`,
        );
      },
    });
    return exitCodeOf(exit);
  } finally {
    for (const stop of stopHandlers) stop();
    // THE LISTENERS FIRST, THEN THE ROWS, THEN THE BUNDLE THEY MOUNTED ON: the
    // cache row's finalizer drops its mount and closes its database, and the
    // runtime it mounted on is this root's to close, after it.
    await mcp?.close();
    await metricsMounted?.drop();
    await Effect.runPromise(Scope.close(scope, Exit.void));
    await run(closeHost(host));
    await runtime.close();
    gate.release();
  }
}
