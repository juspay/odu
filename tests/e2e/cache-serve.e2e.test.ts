/**
 * THE CACHE ON ITS OWN (issue #204), end to end — the nix-built binary, two
 * real processes, a real lane, a real `nix build`, and every answer read where
 * its reader would read it.
 *
 *   - **Off loopback, the Nix protocol and nothing else.** `odu cache serve`
 *     bound to EVERY interface answers a bucket's `nix-cache-info` and narinfo
 *     — at a non-loopback address of this machine when it has one — and 404s
 *     the board's shell, `/mcp` and `/rpc/ws`, a websocket upgrade included.
 *   - **Administered on loopback, through the faces `odu web` has.** Buckets
 *     and tokens are made with `odu surface cache … --origin <admin>`, and the
 *     administration address serves the board with only the cache in it.
 *   - **`odu cache push` lands a path with a write token**, at the address a
 *     substituter names.
 *   - **A run on a separate `odu web` pushes with a run-scoped token**, asked
 *     of the cache's push API with a grant token, and that token is revoked
 *     when the run ends — read off the cache, which is the only place that
 *     says what really happened.
 */

import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { networkInterfaces } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { BIG, buildOduBinary, cleanup, scratchDir, suitePortFor } from "./harness";
import { readerFixture } from "./pushFixture";
import { type WebWorld, startWebService } from "./webHarness";

const ROOT = "e2e-cache-serve-root";

let odu: string;
let cache: ChildProcess;
let cacheLog = "";
let runs: WebWorld;
const dirs: string[] = [];

const CACHE_PORT = suitePortFor("cacheAlone");
/** Where clients are TOLD the cache is — the public origin it publishes. */
const CACHE = `http://127.0.0.1:${CACHE_PORT}`;
const ADMIN = `http://127.0.0.1:${suitePortFor("cacheAloneAdmin")}`;
let cacheEnv: NodeJS.ProcessEnv;

/** A non-loopback IPv4 address of this machine, when it has one: the address a
 *  coworker's Nix would dial. */
function lanAddress(): string | null {
  for (const nets of Object.values(networkInterfaces())) {
    for (const net of nets ?? []) {
      if (net.family === "IPv4" && !net.internal) return net.address;
    }
  }
  return null;
}

function oduRun(argv: string[], env: NodeJS.ProcessEnv, cwd?: string) {
  return spawnSync(odu, argv, {
    env,
    encoding: "utf-8",
    maxBuffer: BIG,
    ...(cwd === undefined ? {} : { cwd }),
  });
}

/** One cache verb on the ADMINISTRATION address. */
function admin(verb: string, input: unknown): unknown {
  const res = oduRun(
    ["surface", "cache", verb, "--origin", ADMIN, "--input", JSON.stringify(input), "--json"],
    cacheEnv,
  );
  if (res.status !== 0) {
    throw new Error(`odu surface cache ${verb} exited ${res.status}:\n${res.stderr}\n${cacheLog}`);
  }
  return JSON.parse(res.stdout);
}

/** The status of an HTTP UPGRADE to `/rpc/ws` — what a websocket client meets. */
function upgradeStatus(origin: string): Promise<number> {
  const { promise, resolve, reject } = Promise.withResolvers<number>();
  const asked = request(`${origin}/rpc/ws`, {
    headers: {
      connection: "Upgrade",
      upgrade: "websocket",
      "sec-websocket-version": "13",
      "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
    },
  });
  asked.on("response", (response) => {
    resolve(response.statusCode ?? 0);
    response.resume();
  });
  asked.on("upgrade", () => resolve(101));
  asked.on("error", reject);
  asked.end();
  return promise;
}

beforeAll(async () => {
  odu = buildOduBinary();
  const root = scratchDir("odu-e2e-cache-serve-");
  dirs.push(root);
  const state = join(root, "state");
  mkdirSync(state, { recursive: true });
  cacheEnv = {
    ...process.env,
    ODU_STATE_DIR: state,
    // EVERY INTERFACE, which is the bind this whole issue is about — and so
    // a public origin, because `0.0.0.0` is no name a client can dial.
    ODU_CACHE_ORIGIN: `http://0.0.0.0:${CACHE_PORT}`,
    ODU_PUBLIC_ORIGIN: CACHE,
    ODU_CACHE_ADMIN_ORIGIN: ADMIN,
    ODU_ROOT_TOKEN: ROOT,
    ODU_CACHE_STORE: `local?root=${join(root, "store")}`,
    // No client of this suite may reach a developer's own `odu web`.
    ODU_WEB_ORIGIN: `http://127.0.0.1:${suitePortFor("cacheAloneRuns")}`,
  };
  cache = spawn(odu, ["cache", "serve"], { env: cacheEnv, stdio: ["ignore", "pipe", "pipe"] });
  // READY WHEN IT SAYS SO: the first stdout line is the address it serves at,
  // written once both listeners are bound.
  const served = Promise.withResolvers<string>();
  cache.stdout?.on("data", (chunk: Buffer) => {
    cacheLog += chunk.toString();
    const line = cacheLog.split("\n")[0] ?? "";
    if (cacheLog.includes("\n")) served.resolve(line.trim());
  });
  cache.stderr?.on("data", (chunk: Buffer) => {
    cacheLog += chunk.toString();
  });
  cache.on("exit", (code) => served.reject(new Error(`odu cache serve exited ${code}:\n${cacheLog}`)));
  expect(await served.promise).toBe(`http://0.0.0.0:${CACHE_PORT}`);
}, 1_800_000);

afterAll(() => {
  runs?.dispose();
  cache?.kill("SIGTERM");
  for (const dir of dirs.splice(0)) cleanup(dir);
});

describe("odu cache serve, bound to every interface", () => {
  it("answers the Nix protocol and 404s the board, /mcp and /rpc/ws", async () => {
    admin("bucket_create", { rootToken: ROOT, name: "lan", public: true, upstreamKeys: [] });
    const lan = lanAddress();
    const reached = lan === null ? CACHE : `http://${lan}:${CACHE_PORT}`;
    const info = await fetch(`${reached}/cache/lan/nix-cache-info`);
    expect(info.status).toBe(200);
    expect(await info.text()).toContain(`Odu-Origin: ${CACHE}`);

    for (const path of ["/", "/runs", "/_odu/rows", "/rpc/ws", "/assets/main.js"]) {
      expect({ path, status: (await fetch(`${reached}${path}`)).status }).toEqual({ path, status: 404 });
    }
    const mcp = await fetch(`${reached}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(mcp.status).toBe(404);
    expect(await upgradeStatus(reached)).toBe(404);
  }, 120_000);

  it("is administered on loopback, where the board holds only the cache", async () => {
    const shell = await fetch(`${ADMIN}/`);
    expect(shell.status).toBe(200);
    expect(await shell.text()).toContain("<html");
    const rows = (await (await fetch(`${ADMIN}/_odu/rows`)).json()) as { rows: string[] };
    expect(rows.rows.sort()).toEqual(["cache", "metrics"]);
    // A run verb is refused by name: this daemon mounts no runs.
    const runList = oduRun(["surface", "run_list", "--origin", ADMIN, "--input", "{}", "--json"], cacheEnv);
    expect(runList.status).not.toBe(0);
    expect(runList.stderr).toContain("does not mount the ci row");
  }, 120_000);

  it("lands an `odu cache push` made with a write token", async () => {
    admin("bucket_create", { rootToken: ROOT, name: "pushed", public: true, upstreamKeys: [] });
    const minted = admin("token_mint", { rootToken: ROOT, bucket: "pushed", scope: "write" }) as {
      token: string;
    };
    // ONE SMALL PATH, built here from the lane's own bash — the fixture's
    // derivation, without a run around it.
    const dir = readerFixture(`${CACHE}/cache/pushed`, "unused-1:AAAA");
    dirs.push(dir);
    const bash = spawnSync("sh", ["-c", 'readlink -f "$(command -v bash)"'], { encoding: "utf-8" })
      .stdout.trim()
      .replace(/\/bin\/bash$/, "");
    const built = spawnSync(
      "nix",
      ["build", "--impure", "--file", "build.nix", "--no-link", "--print-out-paths"],
      { cwd: dir, env: { ...process.env, ODU_E2E_BASH: bash }, encoding: "utf-8" },
    );
    expect({ status: built.status, stderr: built.stderr }).toMatchObject({ status: 0 });
    const storePath = built.stdout.trim();

    const pushed = oduRun(["cache", "push", "pushed", storePath, "--origin", CACHE], {
      ...cacheEnv,
      ODU_CACHE_TOKEN: minted.token,
    });
    expect({ status: pushed.status, stderr: pushed.stderr }).toMatchObject({ status: 0 });
    const hash = storePath.slice("/nix/store/".length, "/nix/store/".length + 32);
    const narinfo = await fetch(`${CACHE}/cache/pushed/${hash}.narinfo`);
    expect(narinfo.status).toBe(200);
    expect(await narinfo.text()).toContain(`StorePath: ${storePath}`);
  }, 600_000);
});

describe("an odu web whose cache is the separate process", () => {
  it("pushes a run's build with a run-scoped token, revoked when the run ends", async () => {
    admin("bucket_create", { rootToken: ROOT, name: "team", public: true, retentionDays: 0 });
    const team = admin("bucket_describe", { bucket: "team" }) as { url: string; publicKey: string };
    expect(team.url).toBe(`${CACHE}/cache/team`);
    // THE GRANT TOKEN: what the CI service holds for this cache — it asks for
    // a run's own token and administers nothing.
    const grant = admin("token_mint", { rootToken: ROOT, bucket: "team", scope: "grant" }) as {
      token: string;
    };
    const tokenFile = join(dirs[0] as string, "grant-token");
    writeFileSync(tokenFile, `${grant.token}\n`, { mode: 0o600 });
    runs = await startWebService(
      odu,
      { ODU_CACHE_SERVER: CACHE, ODU_CACHE_SERVER_TOKEN_FILE: tokenFile },
      suitePortFor("cacheAloneRuns"),
    );
    // NO CACHE ROW HERE: its buckets are the other process's.
    const rows = (await (await fetch(`${runs.origin}/_odu/rows`)).json()) as { rows: string[] };
    expect(rows.rows).toContain("ci");
    expect(rows.rows).not.toContain("cache");

    const dir = readerFixture(team.url, team.publicKey);
    dirs.push(dir);
    const ran = oduRun(["ci", "run", "--no-strict"], runs.env, dir);
    expect({ status: ran.status, stderr: ran.stderr }).toMatchObject({ status: 0 });

    const paths = admin("bucket_paths", { bucket: "team", limit: 10 }) as {
      paths: { storePath: string }[];
    };
    expect(paths.paths.map((one) => one.storePath)).toHaveLength(1);
    const storePath = paths.paths[0]?.storePath as string;
    expect(storePath).toContain("-odu-run-push-e2e");

    const listed = JSON.parse(
      oduRun(
        ["surface", "run_list", "--input", JSON.stringify({ checkout: dir, limit: 1 }), "--json"],
        runs.env,
      ).stdout,
    ) as { rows: { runId: string }[] };
    const runId = listed.rows[0]?.runId as string;
    const read = JSON.parse(
      oduRun(["surface", "run_read", "--input", JSON.stringify({ runId }), "--json"], runs.env).stdout,
    ) as { push?: { target: { substituter: string; bucket: string } | null; skipped: string | null } };
    expect(read.push?.target).toEqual({ substituter: team.url, bucket: "team" });
    expect(read.push?.skipped).toBeNull();

    // THE GRANT'S WHOLE LIFE, read off the CACHE: minted for this run, scoped
    // to write, and revoked because the run settled and nothing serves it.
    const tokens = (
      admin("token_list", { rootToken: ROOT, bucket: "team" }) as {
        tokens: { label?: string | null; scope: string; revoked: boolean }[];
      }
    ).tokens.filter((token) => token.label === `run ${runId}`);
    expect(tokens).toHaveLength(1);
    expect(tokens[0]?.scope).toBe("write");
    expect(tokens[0]?.revoked).toBe(true);
    // And the grant token itself is still good: a run's end takes back the
    // run's token, not the credential that asked for it.
    expect(readFileSync(tokenFile, "utf-8").trim()).toBe(grant.token);
  }, 1_800_000);
});
