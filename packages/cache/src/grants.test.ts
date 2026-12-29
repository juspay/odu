/**
 * A RUN'S GRANT, ASKED OVER HTTP (issue #204) — the client a separate `odu web`
 * holds (`./grants`) against the routes this cache serves it (`./routes`),
 * over the real router and a real cache. What is asserted is what that other
 * odu meets: a URL resolved only inside the grant token's glob, a run token
 * minted the way the in-process broker mints one, and a revoke that reaches a
 * run's token and never an administrator's.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { HttpRouter } from "effect/http";
import { type Cache, createCache } from "./cache";
import { remoteGrantor } from "./grants";
import { cacheRoutes } from "./routes";
import { asRoot, localStores } from "./testlib";

const ROOT = "grants-root-token";
const ORIGIN = "http://cache.test:18441";

let scratch: string;
let cache: Cache;
let dispose: () => Promise<void>;
let send: typeof fetch;
/** Every request the grantor made, so a fire-and-forget revoke can be awaited
 *  on the answer itself rather than on a guessed delay. */
let sent: Promise<Response>[];

beforeEach(async () => {
  scratch = mkdtempSync(join(tmpdir(), "odu-cache-grants-"));
  cache = createCache({
    stateRoot: scratch,
    rootToken: ROOT,
    publicOrigin: ORIGIN,
    stores: localStores(scratch),
  });
  for (const name of ["team", "other"]) {
    const created = await cache.admin.create({
      ...asRoot(ROOT),
      name,
      public: false,
      retentionDays: 30,
      upstreamKeys: [],
    });
    expect(created.ok).toBe(true);
  }
  // The row's own URL rule, reduced to the path form this cache publishes.
  const bucketAt = (substituter: string) => {
    const name = substituter.startsWith(`${ORIGIN}/cache/`)
      ? substituter.slice(`${ORIGIN}/cache/`.length)
      : null;
    const row = name === null ? null : cache.bucket(name);
    return row === null
      ? null
      : { name: row.name, publicKey: row.publicKey, origin: ORIGIN, substituter };
  };
  const web = HttpRouter.toWebHandler(
    cacheRoutes(cache, { substituterUrl: (name) => `${ORIGIN}/cache/${name}`, bucketAt }).layer,
    { disableLogger: true },
  );
  dispose = web.dispose;
  sent = [];
  send = ((input: string | URL | Request, init?: RequestInit) => {
    const answered = web.handler(new Request(input, init));
    sent.push(answered);
    return answered;
  }) as typeof fetch;
});

afterEach(async () => {
  await dispose();
  await cache.close();
  rmSync(scratch, { recursive: true, force: true });
});

async function tokenFor(scope: "write" | "grant", bucket = "team"): Promise<string> {
  const minted = await cache.admin.tokenMint({
    ...asRoot(ROOT),
    bucket,
    bucketGlob: null,
    scope,
    expiresDays: null,
  });
  if (!minted.ok) throw new Error(minted.message);
  return minted.value.token;
}

const grantorWith = (token: string, log: string[] = []) =>
  remoteGrantor({ origin: ORIGIN, token, send, log: (event) => void log.push(event) });

async function tokens() {
  const listed = await cache.admin.tokenList({ ...asRoot(ROOT), bucket: "team" });
  if (!listed.ok) throw new Error(listed.message);
  return listed.value;
}

describe("a separate odu asking this cache for a run's grant", () => {
  it("resolves a substituter, mints a run's write token, and takes it back", async () => {
    const grantor = grantorWith(await tokenFor("grant"));
    const bucket = await grantor.bucketAt(`${ORIGIN}/cache/team`);
    expect(bucket).toMatchObject({ name: "team", origin: ORIGIN });

    const minted = await grantor.mint({ bucket: "team", runId: "r-1" });
    expect(minted).not.toBeNull();
    const run = (await tokens()).find((token) => token.label === "run r-1");
    expect(run).toMatchObject({ scope: "write", bucketGlob: "team", revoked: false });

    // THE RUN'S TOKEN PUSHES; the grant token is not what the lane holds.
    expect(cache.authorize(`Bearer ${minted?.token}`, cache.bucket("team")!, "write").ok).toBe(true);

    grantor.revoke(minted?.id as string);
    // Fire-and-forget on the caller's side: wait for the cache's answer.
    await Promise.all(sent);
    expect((await tokens()).find((token) => token.label === "run r-1")?.revoked).toBe(true);
  });

  it("answers nothing outside the grant token's glob, and nothing it was not told", async () => {
    const grantor = grantorWith(await tokenFor("grant"));
    // Another bucket of this cache is the same 404 as no bucket at all.
    expect(await grantor.bucketAt(`${ORIGIN}/cache/other`)).toBeNull();
    expect(await grantor.bucketAt(`${ORIGIN}/cache/nope`)).toBeNull();
    expect(await grantor.bucketAt("https://evil.example/cache/team")).toBeNull();
    // A mint names its bucket, so it meets the push API's own rule: a held
    // token refused is a 403, which says nothing the holder did not know.
    await expect(grantor.mint({ bucket: "other", runId: "r-2" })).rejects.toThrow(
      /403.*cannot reach "other"/,
    );
    expect(await grantor.mint({ bucket: "nope", runId: "r-2" })).toBeNull();
  });

  it("refuses a credential that is not a grant, and says so", async () => {
    await expect(grantorWith(await tokenFor("write")).bucketAt(`${ORIGIN}/cache/team`)).rejects.toThrow(
      /403.*cannot ask for a run's grant/,
    );
    await expect(grantorWith("odu_not-a-token").mint({ bucket: "team", runId: "r-3" })).rejects.toThrow(
      /403/,
    );
  });

  it("revokes a run's token and never an administrator's", async () => {
    const write = await tokenFor("write");
    const adminMinted = (await tokens()).find((token) => token.label === null);
    expect(adminMinted).toBeDefined();
    const log: string[] = [];
    const grantor = grantorWith(await tokenFor("grant"), log);
    grantor.revoke(adminMinted?.id as string);
    await Promise.all(sent);
    expect((await tokens()).find((token) => token.id === adminMinted?.id)?.revoked).toBe(false);
    expect(cache.authorize(`Bearer ${write}`, cache.bucket("team")!, "write").ok).toBe(true);
    // A 404 is "nothing of mine to take back", not a failure worth a line.
    expect(log).toEqual([]);
  });
});
