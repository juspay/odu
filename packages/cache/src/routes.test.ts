/**
 * The ROUTES, over the real router and a fake store.
 *
 * `HttpRouter.toWebHandler` gives the same routing the listener uses — route
 * ranking, parameters, HEAD falling back to GET — as a `fetch`-shaped function,
 * so what is asserted here is what a client meets rather than what a handler
 * returns. The store is the fake, because half the matrix is about the answer
 * and the other half is about whether the store was reached at all.
 *
 * **Every upload here carries REAL bytes.** The cache hashes a staged NAR
 * against the narinfo's `NarHash` before it will import it, and that check is
 * the invariant the private-bucket story rests on — so a fixture that skipped
 * it would be testing a server nobody ships.
 */

import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { asRoot, localStores } from "./testlib";
import { HttpRouter } from "effect/http";
import { base32, storePathHash } from "./narinfo";
import { base32Bytes, storePathHashOf } from "./storePath";
import { type Cache, createCache } from "./cache";
import { openCacheRepo } from "./db";
import { CACHE_MOUNT } from "./paths";
import { nixCacheInfo } from "./staging";
import { cacheRoutes } from "./routes";
import { FakeStore, hashOf } from "../test/fakeStore";
import { type Gateway, startGateway } from "@odu/objects/testing";
import { type ObjectStore, s3ObjectStore, StoreUnavailable } from "@odu/objects";

/** THE S3 GATEWAY the NAR-serving cases also run against: one per file. */
let gateway: Gateway;
beforeAll(async () => {
  gateway = await startGateway();
});
afterAll(async () => {
  await gateway.stop();
});

/** Where a harness's bucket keeps its objects: the daemon's disk, or a store
 *  declared beside it. */
interface Where {
  name: string;
  store?: () => Promise<ObjectStore>;
}
const ON_DISK: Where = { name: "local" };
const ON_S3: Where = {
  name: "s3",
  store: async () => s3ObjectStore({ target: await gateway.bucket() }),
};

/** What R2 answered the copy that failed in the pod — the answer a pusher
 *  must never see an endpoint or an XML document in. */
const R2_INTERNAL_ERROR =
  '<?xml version="1.0" encoding="UTF-8"?><Error><Code>InternalError</Code>' +
  "<Message>We encountered an internal connectivity issue. Please try again.</Message></Error>";

/** The gateway's S3 store with one member replaced or wrapped — what the
 *  cache does when the store hands it an answer no gateway gives. */
function s3With(patch: (store: ObjectStore) => Partial<ObjectStore>): Where {
  return {
    name: "s3",
    store: async () => {
      const store = await (ON_S3.store as () => Promise<ObjectStore>)();
      return { ...store, ...patch(store) };
    },
  };
}

/** An S3 store that refuses every NAR's put as a facts mismatch, once armed —
 *  creating the bucket's `nix-cache-info` must still land, so the fixture seeds
 *  with the flag off. */
function refusingNarPuts(): { where: Where; arm: () => void } {
  let armed = false;
  return {
    where: s3With((store) => ({
      put: async (key, body, expected, options) =>
        armed && key.includes("/nar/")
          ? {
              ok: false,
              refusal: {
                kind: "facts_mismatch",
                key,
                expected: expected ?? { size: 0, sha256: "" },
                actual: { size: 1, sha256: "f".repeat(64) },
              },
            }
          : store.put(key, body, expected, options),
    })),
    arm: () => {
      armed = true;
    },
  };
}

const ROOT = "root-token-please";
const NOW = 1_700_000_000_000;
/** The harness's clock, movable: the sweep's hour is the one thing in here
 *  that a test cannot otherwise reach. Reset per test by `beforeEach`. */
let clock = NOW;
const HELLO = "/nix/store/pa6rydwgjxxmmvdxap7qk9c85h8jbimy-hello-2.12.3";
const GLIBC = "/nix/store/pqyiidz5mi73wv5f91d48s9plcqyj5bz-glibc-2.44-57";

/** Bytes, and the NAR hash a narinfo has to claim for them. */
function nar(text: string): { bytes: Uint8Array; narHash: string } {
  const bytes = new TextEncoder().encode(text);
  return { bytes, narHash: `sha256:${base32(createHash("sha256").update(bytes).digest())}` };
}

interface Harness {
  cache: Cache;
  store: FakeStore;
  fetch: (path: string, init?: RequestInit) => Promise<Response>;
  /** The same listener without the mount prepended. */
  raw: (path: string, init?: RequestInit) => Promise<Response>;
  tokens: { read: string; write: string; admin: string };
  root: string;
  staging: string;
  dispose: () => Promise<void>;
}

let scratch: string;

beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), "odu-cache-routes-"));
  clock = NOW;
});

afterEach(() => {
  rmSync(scratch, { recursive: true, force: true });
});

/** Every file under the staging root, so a test can say "and nothing was
 *  written". */
function stagedFiles(): string[] {
  const root = join(scratch, "cache", "staging");
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else out.push(path.slice(root.length));
    }
  };
  try {
    walk(root);
  } catch {
    return [];
  }
  return out.sort();
}

async function harness(
  publicBucket: boolean,
  boardOrigin = "https://odu.example.org",
  log?: (event: string, fields: Record<string, unknown>) => void,
  where: Where = ON_DISK,
): Promise<Harness> {
  const store = new FakeStore();
  const hello = nar("a NAR, in pieces");
  store.add(
    {
      storePath: HELLO,
      narHash: hello.narHash,
      narSize: hello.bytes.length,
      // A self-reference only: the seed must be importable on its own.
      references: [HELLO],
      deriver: "/nix/store/y1kh9arkh7w7am664yqbnnrfpsisqcdc-hello-2.12.3.drv",
      sigs: ["cache.nixos.org-1:AAAA"],
      bytes: hello.bytes,
      chunks: 3,
    },
    false,
  );
  const cache = createCache({
    stateRoot: scratch,
    rootToken: ROOT,
    // The DAEMON's own origin, which every bucket's `nix-cache-info` names.
    // The same string the board is at here, as it is on a real deployment.
    publicOrigin: boardOrigin,
    legacyStore: { dump: (path) => store.dump(path) },
    now: () => clock,
    log,
    stores: new Map([
      ...localStores(scratch),
      ...(where.store === undefined ? [] : [[where.name, await where.store()] as const]),
    ]),
  });
  const created = await cache.admin.create({
    ...asRoot(ROOT),
    name: "main",
    public: publicBucket,
    retentionDays: 30,
    upstreamKeys: ["cache.nixos.org-1"],
    store: where.name,
  });
  expect(created.ok).toBe(true);

  const tokens = {
    read: await mint(cache, "read"),
    write: await mint(cache, "write"),
    admin: await mint(cache, "admin"),
  };
  const { handler, dispose } = HttpRouter.toWebHandler(
    cacheRoutes(cache, { substituterUrl: (name) => `${CACHE_MOUNT}/${name}`, bucketAt: () => null }).layer,
    { disableLogger: true },
  );
  // The tests below name a path as a BUCKET names it (`/main/nix-cache-info`),
  // and this puts it where the protocol actually is. The mount is pinned on its
  // own, once, in "the protocol's mount is not the origin's first segment".
  const fetchIt = (path: string, init?: RequestInit): Promise<Response> =>
    handler(new Request(`http://127.0.0.1:18440${CACHE_MOUNT}${path}`, init));
  /** The listener as it really is, mount and all — for the one test that asks. */
  const raw = (path: string, init?: RequestInit): Promise<Response> =>
    handler(new Request(`http://127.0.0.1:18440${path}`, init));

  // SEEDED THROUGH THE PROTOCOL, not behind it: an object row exists because a
  // NAR and its narinfo were accepted, so the fixture is a push rather than a
  // row inserted past the code under test.
  expect((await upload(fetchIt, tokens.write, HELLO, hello, { sigs: ["cache.nixos.org-1:AAAA"] })).status).toBe(200);

  return {
    cache,
    store,
    raw,
    tokens,
    root: ROOT,
    staging: join(scratch, "cache", "staging"),
    fetch: fetchIt,
    dispose,
  };
}

/**
 * MAKE A KEPT ROW A ROW FROM BEFORE OBJECTS WERE KEPT: no object file, and no
 * `FileHash` — the state the one-time migration has not reached yet, which is
 * the only state the old store's FIFO dump serves.
 */
function asPreObjectRow(storePath: string, file: string): void {
  rmSync(join(scratch, "cache", "objects", "main", "nar", file), { force: true });
  const repo = openCacheRepo(join(scratch, "cache", "cache.sqlite"));
  const row = repo.object("main", storePath);
  if (row === null) throw new Error(`no row for ${storePath}`);
  repo.putObject({ ...row, fileHash: null, fileSize: null });
  repo.close();
}

/** One complete upload: the NAR, then the narinfo that names it. */
async function upload(
  fetchIt: Harness["fetch"],
  token: string,
  storePath: string,
  payload: { bytes: Uint8Array; narHash: string },
  options: {
    references?: readonly string[];
    narHash?: string;
    compression?: string;
    skipNar?: boolean;
    ca?: string;
    sigs?: readonly string[];
  } = {},
): Promise<Response> {
  const name = `${payload.narHash.replace(/^sha256:/, "")}.nar.zst`;
  if (options.skipNar !== true) {
    const put = await fetchIt(`/main/nar/${name}`, {
      ...bearer(token),
      method: "PUT",
      body: body(payload.bytes),
    });
    expect(put.status).toBe(200);
  }
  const narinfo = [
    `StorePath: ${storePath}`,
    `URL: nar/${name}`,
    `Compression: ${options.compression ?? "none"}`,
    `NarHash: ${options.narHash ?? payload.narHash}`,
    `NarSize: ${payload.bytes.length}`,
    `References: ${(options.references ?? []).map((path) => path.slice("/nix/store/".length)).join(" ")}`,
    ...(options.ca === undefined ? [] : [`CA: ${options.ca}`]),
    ...(options.sigs ?? []).map((sig) => `Sig: ${sig}`),
    "",
  ].join("\n");
  return fetchIt(`/main/${storePathHash(storePath)}.narinfo`, {
    ...bearer(token),
    method: "PUT",
    body: narinfo,
  });
}

async function mint(cache: Cache, scope: "read" | "write" | "admin"): Promise<string> {
  const minted = await cache.admin.tokenMint({
    ...asRoot(ROOT),
    bucket: "main",
    bucketGlob: null,
    scope,
    expiresDays: null,
  });
  if (!minted.ok) throw new Error(minted.message);
  return minted.value.token;
}

/** A `Uint8Array` as a request body. The DOM lib's `BodyInit` does not admit
 *  one directly in this TypeScript version, though every runtime does. */
const body = (bytes: Uint8Array): BodyInit => bytes as unknown as BodyInit;

const bearer = (token: string): RequestInit => ({ headers: { authorization: `Bearer ${token}` } });
const basic = (token: string): RequestInit => ({
  headers: { authorization: `Basic ${Buffer.from(`anyone:${token}`).toString("base64")}` },
});

describe("a bucket's consumer facts", () => {
  it("answers a PUBLIC bucket with no credential, and a private one only to a reader", async () => {
    const h = await harness(true);
    const json = await h.fetch("/main/", { headers: { accept: "application/json" } });
    expect(json.status).toBe(200);
    const facts = (await json.json()) as {
      name: string;
      url: string;
      publicKey: string;
      upstreamKeys: string[];
      use: string;
    };
    expect(facts).toMatchObject({
      name: "main",
      publicKey: expect.stringContaining("main-1:"),
    });
    expect(facts.url).toContain("/cache/main");
    expect(facts.upstreamKeys).toEqual(["cache.nixos.org-1"]);
    expect(facts.use).toContain("extra-substituters");
    // The SAME PAGE WITHOUT THE SLASH: the substituter URL a person pastes
    // into a browser is `…/cache/main`, and it must not fall to the shell.
    const bare = await h.fetch("/main");
    expect(bare.status).toBe(200);
    expect((await bare.text()).includes("extra-substituters")).toBe(true);
    // The PAGE is the same facts for a person with curl, and the key is in it.
    const page = await h.fetch("/main/");
    expect(page.status).toBe(200);
    // The PAGE carries the key too. (Checked as a substring of the key, not
    // of `facts`: a matcher with an asymmetric expectation can rewrite the
    // object it matched.)
    const body = await page.text();
    expect(body.includes("main-1:")).toBe(true);
    // ONE BLOCK PER THING A PERSON PASTES SOMEWHERE, each with a copy button.
    for (const title of ["nix.conf", "NixOS / nix-darwin", "flake.nix", "GitHub Actions"]) {
      expect({ title, heading: body.includes(`<h3>${title}</h3>`) }).toEqual({
        title,
        heading: true,
      });
    }
    expect(body.split(`<button type="button" data-copy>`).length - 1).toBe(5);
    // A PUBLIC BUCKET IS READ WITH NO CREDENTIAL, so netrc is not on its page.
    expect(body.includes("netrc-file")).toBe(false);
    // THE PUSH BLOCK NAMES ONE FACT — the substituter this very page is
    // served at. The bucket and the push origin are what its `nix-cache-info`
    // states, so a page read at a bucket's own domain cannot print a stale
    // daemon address beside it.
    expect(body).toContain(`odu cache push --cache ${facts.url} &lt;paths&gt;`);
    // THE HEALTH FILE, at the substituter's root, as a link a person clicks.
    expect(body).toContain(
      `<a href="/cache/main/nix-cache-info">nix-cache-info</a>`,
    );
    // ATTRIBUTION TO THE PRODUCT, a fixed site — never the instance's board.
    expect(body).toContain(
      `<p class="served">served by <a href="https://odu.kolu.dev/">odu</a></p>`,
    );
    await h.dispose();
  });

  it("does not leak a private bucket's existence to an anonymous reader", async () => {
    const h = await harness(false);
    expect((await h.fetch("/main/")).status).toBe(404);
    // A reader with a read token is answered.
    const withToken = await h.fetch("/main/", {
      ...bearer(h.tokens.read),
      headers: { ...(bearer(h.tokens.read).headers as Record<string, string>), accept: "application/json" },
    });
    expect(withToken.status).toBe(200);
    // The PAGE, not the JSON: the blocks are what a reader pastes.
    const page = await h.fetch("/main/", bearer(h.tokens.read));
    expect(page.status).toBe(200);
    const body = await page.text();
    // READING THIS BUCKET NEEDS A CREDENTIAL, so its page carries the netrc
    // block — and only a private bucket's does.
    expect(body).toContain("<h3>netrc</h3>");
    expect(body).toContain("netrc-file");
    await h.dispose();
  });
});

describe("nix-cache-info", () => {
  it("answers the three lines a client reads first, and loses the tie to nixos.org", async () => {
    const h = await harness(true);
    const response = await h.fetch("/main/nix-cache-info");
    expect(response.status).toBe(200);
    const text = await response.text();
    expect(text).toBe(nixCacheInfo({ origin: "https://odu.example.org", bucket: "main" }));
    // THE NUMBER, not just the constant: 41 is one WORSE than
    // cache.nixos.org's 40, so an upstream-signed path this bucket also
    // holds is fetched from the CDN whatever order a client's
    // `substituters` are in. At 40 the two are equal, and equal means
    // whoever wrote the `nix.conf` decides which uplink pays.
    expect(text).toContain("Priority: 41\n");
    await h.dispose();
  });

  it("names the daemon a push goes to, and the bucket it is pushing to", async () => {
    // THE WHOLE POINT OF THE TWO EXTRA LINES: reads come from the store, so a
    // client holding only a substituter URL cannot derive where a push is
    // taken. `odu cache push --cache <url>` reads exactly these.
    const h = await harness(true);
    const text = await (await h.fetch("/main/nix-cache-info")).text();
    expect(text).toContain("Odu-Origin: https://odu.example.org\n");
    expect(text).toContain("Odu-Bucket: main\n");
    await h.dispose();
  });

  it("is a 404 for a bucket that does not exist", async () => {
    const h = await harness(true);
    expect((await h.fetch("/nope/nix-cache-info")).status).toBe(404);
    await h.dispose();
  });
});

describe("narinfo", () => {
  it("serves the bucket's signature over the path", async () => {
    const h = await harness(true);
    const response = await h.fetch(`/main/${hashOf(HELLO)}.narinfo`);
    expect(response.status).toBe(200);
    const text = await response.text();
    expect(text).toContain(`StorePath: ${HELLO}`);
    expect(text).toContain("Compression: none");
    // The bucket's own signature first, and the client's kept beside it.
    expect(text).toMatch(/^Sig: main-1:/m);
    expect(text).toContain("Sig: cache.nixos.org-1:AAAA");
    await h.dispose();
  });

  it("signs AT READ TIME, so a rotated key cannot survive in a row", async () => {
    const h = await harness(true);
    const first = await (await h.fetch(`/main/${hashOf(HELLO)}.narinfo`)).text();
    // Two reads of one path produce the same signature over the same
    // fingerprint — and the row holds only the CLIENT's, never the bucket's.
    const second = await (await h.fetch(`/main/${hashOf(HELLO)}.narinfo`)).text();
    expect(second).toBe(first);
    expect(first.match(/^Sig: main-1:/gm)).toHaveLength(1);
    await h.dispose();
  });

  it("is a 404 for a path the bucket does not have", async () => {
    const h = await harness(true);
    expect((await h.fetch(`/main/${"0".repeat(32)}.narinfo`)).status).toBe(404);
    await h.dispose();
  });

  it("counts a HEAD as a read", async () => {
    const h = await harness(true);
    expect((await h.fetch(`/main/${hashOf(HELLO)}.narinfo`, { method: "HEAD" })).status).toBe(200);
    expect((await h.fetch(`/main/${"0".repeat(32)}.narinfo`, { method: "HEAD" })).status).toBe(404);
    await h.dispose();
  });

  it("serves the CA its path proves, and ignores the pusher's claim", async () => {
    const h = await harness(true);
    const payload = nar("a content-addressed NAR");
    const hash = payload.narHash.slice(7);
    const name = "ca-route";
    const path = `/nix/store/${storePathHashOf("source", base32Bytes(hash), name)}-${name}`;
    const put = await upload(h.fetch, h.tokens.write, path, payload, {
      ca: `fixed:r:sha256:${"B".repeat(52)}`,
    });
    expect(put.status).toBe(200);
    const served = await (await h.fetch(`/main/${hashOf(path)}.narinfo`)).text();
    expect(served.split("\n")).toContain(`CA: fixed:r:sha256:${hash}`);
    await h.dispose();
  });

  it("refuses a derivation's narinfo", async () => {
    const h = await harness(true);
    const drv = "/nix/store/11111111111111111111111111111111-thing.drv";
    const response = await h.fetch(`/main/${hashOf(drv)}.narinfo`, {
      ...bearer(h.tokens.write),
      method: "PUT",
      body: `StorePath: ${drv}\nURL: nar/x.nar.zst\nNarHash: sha256:${"0".repeat(52)}\nNarSize: 1\nReferences: \n`,
    });
    expect(response.status).toBe(400);
    expect(await response.text()).toContain("is a derivation");
    await h.dispose();
  });

  it("does not answer a name that is not a narinfo", async () => {
    const h = await harness(true);
    const notProtocol = await h.fetch("/main/hello-2.12.3");
    expect(notProtocol.status).toBe(404);
    // The row's sentence, not an empty body: a path under a bucket that names
    // no protocol file must read as the cache's own 404.
    expect(await notProtocol.text()).toContain("no such cache path");
    await h.dispose();
  });
});

describe("the auth matrix", () => {
  it("lets a public bucket read with no token at all", async () => {
    const h = await harness(true);
    expect((await h.fetch(`/main/${hashOf(HELLO)}.narinfo`)).status).toBe(200);
    const name = `${"0".repeat(52)}.nar.zst`;
    expect((await h.fetch(`/main/nar/${name}`)).status).toBe(404);
    await h.dispose();
  });

  it("answers 404 — not 401 — to an anonymous read of a private bucket", async () => {
    // A 401 would confirm the bucket exists, and a private name must not be
    // enumerable.
    const h = await harness(false);
    const path = `/main/${hashOf(HELLO)}.narinfo`;
    expect((await h.fetch(path)).status).toBe(404);
    expect((await h.fetch(path, bearer(h.tokens.read))).status).toBe(200);
    expect((await h.fetch(path, basic(h.tokens.read))).status).toBe(200);
    // The root token is an admin credential, and admin covers read.
    expect((await h.fetch(path, bearer(h.root))).status).toBe(200);
    await h.dispose();
  });

  it("refuses a write without a token, and with a read token", async () => {
    const h = await harness(true);
    const narPath = "/main/nar/0b56hsfzp1d4kx9j095zk64b0zmi189s3ih8mk2zyshpi48fgw76.nar.zst";
    expect((await h.fetch(narPath, { method: "PUT", body: "x" })).status).toBe(401);
    expect((await h.fetch(narPath, { ...bearer(h.tokens.read), method: "PUT", body: "x" })).status).toBe(
      403,
    );
    expect((await h.fetch(narPath, { ...bearer(h.tokens.write), method: "PUT", body: "x" })).status).toBe(
      200,
    );
    await h.dispose();
  });

  it("refuses a revoked token, an expired token, and a token for another bucket", async () => {
    const h = await harness(false);
    const path = `/main/${hashOf(HELLO)}.narinfo`;

    const minted = await h.cache.admin.tokenMint({
      ...asRoot(ROOT),
      bucket: "main",
      bucketGlob: null,
      scope: "read",
      expiresDays: null,
    });
    if (!minted.ok) throw new Error(minted.message);
    await h.cache.admin.tokenRevoke({ ...asRoot(ROOT), id: minted.value.facts.id });
    expect((await h.fetch(path, bearer(minted.value.token))).status).toBe(403);

    // An expired token, written straight into the row: `now()` is frozen for
    // the harness, so the expiry is the only moving part.
    const expired = await h.cache.admin.tokenMint({
      ...asRoot(ROOT),
      bucket: "main",
      bucketGlob: null,
      scope: "read",
      expiresDays: 1,
    });
    if (!expired.ok) throw new Error(expired.message);
    const later = createCache({
      stateRoot: scratch,
      stores: localStores(scratch),
      rootToken: ROOT,
      publicOrigin: "https://odu.example.org",
      legacyStore: { dump: (path) => h.store.dump(path) },
      now: () => NOW + 10 * 24 * 60 * 60 * 1000,
    });
    expect(later.bucket("main")?.name).toBe("main");
    expect(
      later.authorize(`Bearer ${expired.value.token}`, later.bucket("main") as never, "read"),
    ).toMatchObject({
      ok: false,
      status: 403,
      message: expect.stringContaining("expired on 2023-11-15"),
    });
    later.close();

    // A token minted for `main` cannot reach a bucket it does not cover.
    const other = await h.cache.admin.create({
      ...asRoot(ROOT),
      name: "other",
      public: false,
      retentionDays: 30,
      upstreamKeys: [],
    });
    expect(other.ok).toBe(true);
    expect(
      h.cache.authorize(`Bearer ${h.tokens.read}`, h.cache.bucket("other") as never, "read"),
    ).toMatchObject({ ok: false, status: 403 });
    await h.dispose();
  });

  it("reads a credential without backtracking on the header", async () => {
    const h = await harness(true);
    // A header is the one string on this face that arrives before anything is
    // authenticated, and it is somebody else's input. Ten thousand spaces is
    // the shape that made `/^Bearer\\s+(.+)$/i` try every split of `\\s+`
    // against `(.+)$`; the parse is one left-to-right scan, so this is linear
    // and the bound below is generous by three orders of magnitude.
    const spaces = `Bearer${" ".repeat(10_000)}`;
    const started = performance.now();
    const verdict = h.cache.authorize(spaces, h.cache.bucket("main") as never, "read");
    expect(performance.now() - started).toBeLessThan(250);
    // A wholesale-whitespace payload is still a PRESENTED credential: it is
    // refused as a token this service never minted (403), not as an absent one
    // (401) — the distinction costs an attacker nothing and keeps the answer
    // identical to the one the regex gave.
    expect(verdict).toMatchObject({ ok: false, status: 403 });
    // The same header with a failing tail: the case that actually backtracks,
    // because `$` cannot match before a trailing newline.
    const tail = h.cache.authorize(`${spaces}x\n`, h.cache.bucket("main") as never, "read");
    expect(tail).toMatchObject({ ok: false, status: 403 });
    await h.dispose();
  });

  it("mounts under a literal, so a bucket cannot shadow the board", async () => {
    const h = await harness(true);
    // The board serves `/assets/<hashed bundle>` on this same origin, and
    // `/assets` is a legal bucket name — so a bucket at the origin's first
    // segment stole the page's own JavaScript and rendered it blank. The
    // protocol answers under `CACHE_MOUNT` and NOWHERE else.
    expect(CACHE_MOUNT).toBe("/cache");
    expect((await h.fetch("/main/nix-cache-info")).status).toBe(200);
    expect((await h.raw("/main/nix-cache-info")).status).toBe(404);
    expect((await h.raw("/assets/main-abc123.js")).status).toBe(404);
    // A bucket NAMED after the mount still lives under it.
    const created = await h.cache.admin.create({
      ...asRoot(ROOT),
      name: "cache",
      public: true,
      retentionDays: 30,
      upstreamKeys: [],
    });
    expect(created.ok).toBe(true);
    expect((await h.fetch("/cache/nix-cache-info")).status).toBe(200);
    await h.dispose();
  });

  it("is a 404 for an unknown bucket on every route", async () => {
    const h = await harness(true);
    for (const [path, init] of [
      ["/nope/nix-cache-info", {}],
      [`/nope/${hashOf(HELLO)}.narinfo`, {}],
      ["/nope/nar/x.nar.zst", {}],
      ["/nope/nar/x.nar.zst", { method: "PUT", body: "x" }],
      [`/nope/${hashOf(HELLO)}.narinfo`, { method: "PUT", body: "x" }],
      ["/_odu/v1/buckets/nope/missing", { method: "POST", body: '{"paths":[]}' }],
    ] as const) {
      const response = await h.fetch(path, init as RequestInit);
      expect({ path, status: response.status }).toEqual({ path, status: 404 });
    }
    await h.dispose();
  });
});

describe("route parameters", () => {
  it("refuses a narinfo name that is not a store path hash, and writes nothing", async () => {
    const h = await harness(true);
    const before = stagedFiles();
    for (const name of ["..%2F..%2Fetc%2Fpasswd.narinfo", "short.narinfo", `${"z".repeat(32)}.narinfo`]) {
      const response = await h.fetch(`/main/${name}`, {
        ...bearer(h.tokens.write),
        method: "PUT",
        body: "StorePath: /nix/store/x\n",
      });
      expect({ name, status: response.status }).toEqual({ name, status: 400 });
    }
    expect(stagedFiles()).toEqual(before);
    await h.dispose();
  });

  it("refuses a NAR name with a slash or a leading dot", async () => {
    const h = await harness(true);
    const before = stagedFiles();
    for (const name of ["..%2Fescape.nar.zst", ".hidden.nar.zst", "a%2Fb.nar.zst"]) {
      const response = await h.fetch(`/main/nar/${name}`, {
        ...bearer(h.tokens.write),
        method: "PUT",
        body: "x",
      });
      expect({ name, status: response.status }).toEqual({ name, status: 400 });
    }
    expect(stagedFiles()).toEqual(before);
    await h.dispose();
  });
});

describe("operational lines", () => {
  it("logs one line for a served NAR and one for a refusal", async () => {
    const lines: string[] = [];
    const h = await harness(true, "https://odu.example.org", (event, fields) =>
      lines.push(`${event} ${JSON.stringify(fields)}`),
    );
    const hello = nar("a NAR, in pieces");
    const response = await h.fetch(`/main/nar/${hello.narHash.replace(/^sha256:/, "")}.nar.zst`);
    // INTENT IS NOT EVIDENCE: building the response logs nothing; the body
    // finishing does.
    expect(lines.some((line) => line.startsWith("cache.nar.served"))).toBe(false);
    await response.arrayBuffer();
    const servedLine = lines.find((line) => line.startsWith("cache.nar.served"));
    expect(servedLine).toContain('"source":"object"');
    expect(servedLine).toContain(`"bytes":${hello.bytes.length}`);
    expect(servedLine).toContain('"cancelled":false');

    const cancelled = await h.fetch(`/main/nar/${hello.narHash.replace(/^sha256:/, "")}.nar.zst`);
    await cancelled.body?.cancel();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(
      lines.some((line) => line.startsWith("cache.nar.served") && line.includes('"cancelled":true')),
    ).toBe(true);

    await h.fetch("/main/nar/.hidden.nar.zst");
    expect(lines.some((line) => line.startsWith("cache.request.refused") && line.includes("not a NAR file name"))).toBe(true);
    await h.dispose();
  });

  it("logs one narinfo line per read — hit and miss, on both of the routes that serve one", async () => {
    const events: { event: string; fields: Record<string, unknown> }[] = [];
    const h = await harness(true, "https://odu.example.org", (event, fields) =>
      events.push({ event, fields }),
    );
    expect(
      await h.cache.admin.domain({ ...asRoot(ROOT), bucket: "main", domain: "cache.example.org" }),
    ).toMatchObject({ ok: true });
    const host = (path: string, init: RequestInit = {}): Promise<Response> =>
      h.raw(path, { ...init, headers: { host: "cache.example.org" } });
    const absent = hashOf("/nix/store/33333333333333333333333333333333-absent");
    // THE SEEDING PUSH IS NOT THE SUBJECT: only the reads below are.
    events.length = 0;

    expect((await h.fetch(`/main/${hashOf(HELLO)}.narinfo`)).status).toBe(200);
    expect((await h.fetch(`/main/${absent}.narinfo`)).status).toBe(404);
    // A HEAD IS A READ, deliberately — it is how a client asks "do you have
    // this", and the hit rate that ignored it would be the wrong number.
    expect((await h.fetch(`/main/${hashOf(HELLO)}.narinfo`, { method: "HEAD" })).status).toBe(200);
    // And the same two answers at the root of the bucket's own domain.
    expect((await host(`/${hashOf(HELLO)}.narinfo`)).status).toBe(200);
    expect((await host(`/${absent}.narinfo`)).status).toBe(404);

    expect(
      events
        .filter((line) => line.event === "cache.narinfo.served")
        .map((line) => ({ bucket: line.fields.bucket, hit: line.fields.hit })),
    ).toEqual([
      { bucket: "main", hit: true },
      { bucket: "main", hit: false },
      { bucket: "main", hit: true },
      { bucket: "main", hit: true },
      { bucket: "main", hit: false },
    ]);
    await h.dispose();
  });
});

// ODU STREAMS THE DISK ITSELF. Every case below is the whole serving path for
// a bucket whose objects are files on this machine: a length, the file's own
// hash, each twin's compression, and `Range` arithmetic odu does. Since 2.8
// an S3-backed bucket answers none of it — it answers a 307 and the store
// does all of this instead — and that contrast is the point of keeping the
// two groups side by side.
describe("the NAR, from local disk", () => {
  const where = ON_DISK;

  it("serves the KEPT file with a length and the file's own hash", async () => {
    const h = await harness(true, undefined, undefined, where);
    const hello = nar("a NAR, in pieces");
    const name = `${hello.narHash.replace(/^sha256:/, "")}.nar.zst`;
    const response = await h.fetch(`/main/nar/${name}`);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("application/x-nix-nar");
    expect(response.headers.get("content-length")).toBe(String(hello.bytes.length));
    const body = new Uint8Array(await response.arrayBuffer());
    expect(Array.from(body)).toEqual(Array.from(hello.bytes));
    // NOTHING RE-DUMPS THE PATH: the file the pusher sent is the answer.
    expect(h.store.calls.filter((call) => call.op === "dump")).toHaveLength(0);
    const narinfo = await (await h.fetch(`/main/${hashOf(HELLO)}.narinfo`)).text();
    expect(narinfo).toContain(`FileSize: ${hello.bytes.length}`);
    expect(narinfo).toContain(`FileHash: sha256:${base32(createHash("sha256").update(body).digest())}`);
    await h.dispose();
  });

  it("serves each twin's own compression when NarHashes collide", async () => {
    const h = await harness(true, undefined, undefined, where);
    const raw = new TextEncoder().encode("identical NAR, two compression choices");
    const zstd = spawnSync("zstd", ["-q", "-c"], { input: raw });
    const xz = spawnSync("xz", ["-c"], { input: raw });
    expect(zstd.status).toBe(0);
    expect(xz.status).toBe(0);
    const narHash = `sha256:${base32(createHash("sha256").update(raw).digest())}`;
    const zstdBytes = new Uint8Array(zstd.stdout);
    const xzBytes = new Uint8Array(xz.stdout);
    const one = "/nix/store/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-twin-zstd";
    const two = "/nix/store/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb-twin-xz";
    expect((await upload(h.fetch, h.tokens.write, one, { bytes: zstdBytes, narHash }, { compression: "zstd" })).status).toBe(200);
    expect((await upload(h.fetch, h.tokens.write, two, { bytes: xzBytes, narHash }, { compression: "xz" })).status).toBe(200);
    const oneNar = await h.fetch(`/main/nar/${narHash.slice(7)}.nar.zst`);
    const twoNar = await h.fetch(`/main/nar/${narHash.slice(7)}.nar.xz`);
    expect(oneNar.status).toBe(200);
    expect(twoNar.status).toBe(200);
    expect(Array.from(new Uint8Array(await oneNar.arrayBuffer()))).toEqual(Array.from(zstdBytes));
    expect(Array.from(new Uint8Array(await twoNar.arrayBuffer()))).toEqual(Array.from(xzBytes));
    expect(await (await h.fetch(`/main/${hashOf(one)}.narinfo`)).text()).toContain("Compression: zstd");
    expect(await (await h.fetch(`/main/${hashOf(two)}.narinfo`)).text()).toContain("Compression: xz");
    await h.dispose();
  });

  it("keeps an xz upload as xz and serves those exact bytes", async () => {
    const h = await harness(true, undefined, undefined, where);
    const raw = new TextEncoder().encode("a NAR compressed with xz");
    const xz = spawnSync("xz", ["-c"], { input: raw });
    expect(xz.status).toBe(0);
    const payload = {
      bytes: new Uint8Array(xz.stdout),
      narHash: `sha256:${base32(createHash("sha256").update(raw).digest())}`,
    };
    const path = "/nix/store/dddddddddddddddddddddddddddddddd-xz";
    const response = await upload(h.fetch, h.tokens.write, path, payload, { compression: "xz" });
    expect(response.status).toBe(200);
    const narinfo = await (await h.fetch(`/main/${hashOf(path)}.narinfo`)).text();
    expect(narinfo).toContain("Compression: xz");
    expect(narinfo).toContain(`FileSize: ${payload.bytes.length}`);
    const name = `${payload.narHash.slice(7)}.nar.xz`;
    const nar = await h.fetch(`/main/nar/${name}`);
    expect(nar.status).toBe(200);
    expect(nar.headers.get("content-length")).toBe(String(payload.bytes.length));
    expect(Array.from(new Uint8Array(await nar.arrayBuffer()))).toEqual(Array.from(payload.bytes));
    await h.dispose();
  });

  it("answers a Range from the file", async () => {
    const h = await harness(true, undefined, undefined, where);
    const hello = nar("a NAR, in pieces");
    const response = await h.fetch(`/main/nar/${hello.narHash.replace(/^sha256:/, "")}.nar.zst`, {
      headers: { range: "bytes=2-5" },
    });
    expect(response.status).toBe(206);
    expect(response.headers.get("content-range")).toBe(
      `bytes 2-5/${hello.bytes.length}`,
    );
    expect(response.headers.get("content-length")).toBe("4");
    expect(Array.from(new Uint8Array(await response.arrayBuffer()))).toEqual(
      Array.from(hello.bytes.subarray(2, 6)),
    );
    await h.dispose();
  });

  it("answers suffix and open-ended ranges, and refuses past the end", async () => {
    const h = await harness(true, undefined, undefined, where);
    const hello = nar("a NAR, in pieces");
    const name = `${hello.narHash.slice(7)}.nar.zst`;
    const suffix = await h.fetch(`/main/nar/${name}`, { headers: { range: "bytes=-4" } });
    expect(suffix.status).toBe(206);
    expect(suffix.headers.get("content-range")).toBe(
      `bytes ${hello.bytes.length - 4}-${hello.bytes.length - 1}/${hello.bytes.length}`,
    );
    expect(Array.from(new Uint8Array(await suffix.arrayBuffer()))).toEqual(
      Array.from(hello.bytes.subarray(hello.bytes.length - 4)),
    );
    const open = await h.fetch(`/main/nar/${name}`, {
      headers: { range: `bytes=${hello.bytes.length - 2}-` },
    });
    expect(open.status).toBe(206);
    expect(Array.from(new Uint8Array(await open.arrayBuffer()))).toEqual(
      Array.from(hello.bytes.subarray(hello.bytes.length - 2)),
    );
    for (const range of [
      `bytes=${hello.bytes.length}-`,
      `bytes=${hello.bytes.length + 1}-`,
      "bytes=-0",
      "bytes=-",
    ]) {
      expect({ range, status: (await h.fetch(`/main/nar/${name}`, { headers: { range } })).status }).toEqual({
        range,
        status: 416,
      });
    }
    await h.dispose();
  });

  it("finds the path by the hash alone, whatever compression the client asked for", async () => {
    const h = await harness(true, undefined, undefined, where);
    const hello = nar("a NAR, in pieces");
    const hash = hello.narHash.replace(/^sha256:/, "");
    expect((await h.fetch(`/main/nar/${hash}.nar.xz`)).status).toBe(200);
    expect((await h.fetch(`/main/nar/${"1".repeat(52)}.nar.zst`)).status).toBe(404);
    await h.dispose();
  });
});

/**
 * THE S3 STORE, with every presigned URL it mints counted.
 *
 * The count is how the private-bucket case says what it means: a refusal that
 * happened BEFORE a URL was signed, rather than one that signed a URL and
 * then thought better of handing it over.
 */
function countingS3(): { where: Where; minted: () => number } {
  let minted = 0;
  return {
    where: {
      name: "s3",
      store: async () => {
        const store = await (ON_S3.store as () => Promise<ObjectStore>)();
        const sign = store.presignGet;
        if (sign === undefined) throw new Error("an S3 store signs reads; this one does not");
        return {
          ...store,
          presignGet: (key: string, seconds: number) => {
            minted += 1;
            return sign(key, seconds);
          },
        };
      },
    },
    minted: () => minted,
  };
}

// READS LEAVE ODU (PLAN 2.8). A bucket whose store can sign a URL is not
// served by this daemon at all: the NAR route answers a 307 and the client
// fetches the bytes from the store. Everything below is asserted THROUGH the
// route, because the only thing that matters is what a Nix client meets.
describe("the NAR, from S3", () => {
  it("redirects to a signed URL on the store's own host, with no body", async () => {
    const lines: string[] = [];
    const { where } = countingS3();
    const h = await harness(true, "https://odu.example.org", (event, fields) =>
      lines.push(`${event} ${JSON.stringify(fields)}`), where);
    const hello = nar("a NAR, in pieces");
    const name = `${hello.narHash.replace(/^sha256:/, "")}.nar.zst`;
    const response = await h.fetch(`/main/nar/${name}`);

    // 307, NOT 302: the method has to survive the hop (see the HEAD case).
    expect(response.status).toBe(307);
    const location = new URL(response.headers.get("location") as string);
    expect(location.origin).toBe(gateway.endpoint.origin);
    expect(location.origin).not.toBe("http://127.0.0.1:18440");
    // A SIGNATURE IN THE QUERY is what makes this URL usable by a reader who
    // holds no credential of the store's — the whole point of the hop.
    expect(location.searchParams.get("X-Amz-Signature")).not.toBeNull();
    expect(location.searchParams.get("X-Amz-Expires")).toBe("600");
    // PUBLIC BUCKET, PRIVATE REDIRECT: the signature expires, so an edge that
    // cached this 307 would hand out a dead URL long after it stopped working.
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(await response.text()).toBe("");

    // AND THE URL WORKS: the bytes come back from the store itself, with no
    // credential of odu's travelling with the request.
    const fromStore = await fetch(location.href);
    expect(fromStore.status).toBe(200);
    expect(Array.from(new Uint8Array(await fromStore.arrayBuffer()))).toEqual(Array.from(hello.bytes));

    // THE LINE 2.8 TRADES AWAY ITS BYTE COUNT FOR: odu streamed nothing, and
    // says so rather than logging a served NAR it never touched.
    const served = lines.find((line) => line.startsWith("cache.nar.served"));
    expect(served).toContain('"source":"redirect"');
    expect(served).toContain('"bytes":0');
    await h.dispose();
  });

  it("answers a HEAD with the same redirect, so a HEAD never becomes a GET", async () => {
    const { where } = countingS3();
    const h = await harness(true, undefined, undefined, where);
    const hello = nar("a NAR, in pieces");
    const name = `${hello.narHash.replace(/^sha256:/, "")}.nar.zst`;
    const response = await h.fetch(`/main/nar/${name}`, { method: "HEAD" });
    expect(response.status).toBe(307);
    const location = new URL(response.headers.get("location") as string);
    expect(location.origin).toBe(gateway.endpoint.origin);
    expect(location.searchParams.get("X-Amz-Signature")).not.toBeNull();
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    await h.dispose();
  });

  it("hands a Range to the store instead of answering it, and the store answers it", async () => {
    const { where } = countingS3();
    const h = await harness(true, undefined, undefined, where);
    const hello = nar("a NAR, in pieces");
    const name = `${hello.narHash.replace(/^sha256:/, "")}.nar.zst`;
    const response = await h.fetch(`/main/nar/${name}`, { headers: { range: "bytes=2-5" } });
    // NOT a 206: odu does not proxy a resumed download. The client re-sends
    // its own `Range` to the store, which is between those two from here on.
    expect(response.status).toBe(307);
    expect(response.headers.get("content-range")).toBeNull();

    const location = response.headers.get("location") as string;
    const ranged = await fetch(location, { headers: { range: "bytes=2-5" } });
    expect(ranged.status).toBe(206);
    expect(ranged.headers.get("content-range")).toBe(`bytes 2-5/${hello.bytes.length}`);
    expect(Array.from(new Uint8Array(await ranged.arrayBuffer()))).toEqual(
      Array.from(hello.bytes.subarray(2, 6)),
    );
    await h.dispose();
  });

  it("404s an anonymous reader of a private bucket before it signs anything", async () => {
    const { where, minted } = countingS3();
    const h = await harness(false, undefined, undefined, where);
    const hello = nar("a NAR, in pieces");
    const name = `${hello.narHash.replace(/^sha256:/, "")}.nar.zst`;
    const refused = await h.fetch(`/main/nar/${name}`);
    // The private bucket's answer is unchanged by 2.8 — and a URL that was
    // never minted cannot leak: admission comes first, signing second.
    expect(refused.status).toBe(404);
    expect(refused.headers.get("location")).toBeNull();
    expect(minted()).toBe(0);

    // A READER WITH A TOKEN still gets the hop, which is what makes the count
    // above a fact about admission rather than about this store.
    const allowed = await h.fetch(`/main/nar/${name}`, bearer(h.tokens.read));
    expect(allowed.status).toBe(307);
    expect(minted()).toBe(1);
    await h.dispose();
  });
});

describe("the NAR before its object", () => {
  it("falls back to the FIFO dump when the file is not there yet", async () => {
    const h = await harness(true);
    const hello = nar("a NAR, in pieces");
    const name = `${hello.narHash.replace(/^sha256:/, "")}.nar.zst`;
    asPreObjectRow(HELLO, `${hello.narHash.slice(7)}.nar`);
    const response = await h.fetch(`/main/nar/${name}`);
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("a NAR, in pieces");
    expect(h.store.calls.filter((call) => call.op === "dump")).toHaveLength(1);
    await h.dispose();
  });

});

describe("missing", () => {
  it("drops what the bucket has and what an upstream key signed", async () => {
    const h = await harness(true);
    const other = "/nix/store/00000000000000000000000000000000-unbuilt";
    const response = await h.raw("/_odu/v1/buckets/main/missing", {
      ...bearer(h.tokens.write),
      method: "POST",
      headers: { ...bearer(h.tokens.write).headers, "content-type": "application/json" },
      body: JSON.stringify({
        paths: [
          { path: HELLO },
          { path: GLIBC, sigs: ["cache.nixos.org-1:AAAA"] },
          { path: other },
        ],
      }),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      missing: [other],
      skippedUpstream: [GLIBC],
      // THE ADDRESS NIX ASKS, from the same builder the board's row uses, so a
      // pusher proving its push asks what a substituter will be asked.
      substituter: "/cache/main",
    });
    await h.dispose();
  });

  it("asks a whole push for what an upstream key signed", async () => {
    // THE SAME QUESTION as the case above, from a pusher whose closure is
    // fetched from this bucket alone: the upstream-signed path is missing like
    // any other, and the path the bucket holds is still not asked for.
    const h = await harness(true);
    const other = "/nix/store/00000000000000000000000000000000-unbuilt";
    const response = await h.raw("/_odu/v1/buckets/main/missing", {
      ...bearer(h.tokens.write),
      method: "POST",
      headers: { ...bearer(h.tokens.write).headers, "content-type": "application/json" },
      body: JSON.stringify({
        paths: [
          { path: HELLO },
          { path: GLIBC, sigs: ["cache.nixos.org-1:AAAA"] },
          { path: other },
        ],
        whole: true,
      }),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      missing: [GLIBC, other],
      skippedUpstream: [],
      substituter: "/cache/main",
    });
    await h.dispose();
  });

  it("refuses a `whole` that is not true or false, with a sentence", async () => {
    const h = await harness(true);
    const response = await h.raw("/_odu/v1/buckets/main/missing", {
      ...bearer(h.tokens.write),
      method: "POST",
      headers: { ...bearer(h.tokens.write).headers, "content-type": "application/json" },
      body: JSON.stringify({ paths: [{ path: GLIBC }], whole: "yes" }),
    });
    expect(response.status).toBe(400);
    expect(await response.text()).toContain('"whole" is true or false');
    await h.dispose();
  });

  it("takes everything when the bucket has no upstream keys", async () => {
    // A server whose store is not the machine that built the paths — a chroot
    // store on a volume, a fresh host — never holds nixpkgs, so a bucket that
    // skips upstream-signed paths leaves every referrer at 202 for ever. An
    // EMPTY list is the answer the surface already documents ("takes
    // everything"); this pins that the skip really is off, not just unused.
    const h = await harness(true);
    const created = await h.cache.admin.create({
      ...asRoot(ROOT),
      name: "everything",
      public: true,
      retentionDays: 30,
      upstreamKeys: [],
    });
    expect(created.ok).toBe(true);
    // A token minted for `main` cannot ask about this bucket, so mint one that
    // can: the point of the test is the upstream rule, not the scope rule.
    const scoped = await h.cache.admin.tokenMint({
      ...asRoot(ROOT),
      bucket: "everything",
      bucketGlob: null,
      scope: "write",
      expiresDays: null,
    });
    if (!scoped.ok) throw new Error(scoped.message);
    const write = bearer(scoped.value.token);
    const response = await h.raw("/_odu/v1/buckets/everything/missing", {
      ...write,
      method: "POST",
      headers: { ...write.headers, "content-type": "application/json" },
      body: JSON.stringify({ paths: [{ path: GLIBC, sigs: ["cache.nixos.org-1:AAAA"] }] }),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      missing: [GLIBC],
      skippedUpstream: [],
      substituter: "/cache/everything",
    });
    await h.dispose();
  });

  it("needs write scope, and a body it can read", async () => {
    const h = await harness(true);
    expect((await h.raw("/_odu/v1/buckets/main/missing", { method: "POST", body: "{}" })).status).toBe(
      401,
    );
    const bad = await h.raw("/_odu/v1/buckets/main/missing", {
      ...bearer(h.tokens.write),
      method: "POST",
      headers: { ...bearer(h.tokens.write).headers, "content-type": "application/json" },
      body: '{"paths": "nope"}',
    });
    expect(bad.status).toBe(400);
    await h.dispose();
  });
});

describe("a pin made with a write token", () => {
  it("holds the closure, and re-points when the same name is pinned again", async () => {
    // WHY A WRITE TOKEN MAY DO THIS: it can already keep any closure alive by
    // pushing it again — a stored push renews `lastWanted` — so the pin is
    // the same promise made once. It is how CI keeps a master closure out of
    // collection (`.github/actions/push`'s `pin:`).
    const h = await harness(true);
    const write = bearer(h.tokens.write);
    // A SECOND path to re-point at, pushed the way everything else here is.
    const second = "/nix/store/00000000000000000000000000000001-second";
    expect((await upload(h.fetch, h.tokens.write, second, nar("a second NAR"))).status).toBe(200);
    const pin = (paths: readonly string[]): Promise<Response> =>
      h.raw("/_odu/v1/buckets/main/pin", {
        ...write,
        method: "POST",
        headers: { ...write.headers, "content-type": "application/json" },
        body: JSON.stringify({ name: "master", paths }),
      });

    const first = await pin([HELLO]);
    expect(first.status).toBe(200);
    expect(await first.json()).toMatchObject({ bucket: "main", name: "master" });

    const again = await pin([second]);
    expect(again.status).toBe(200);
    expect(await again.json()).toMatchObject({ name: "master", rootPaths: [second] });
    const listed = await h.cache.admin.pinList({ ...asRoot(ROOT), bucket: "main" });
    expect(listed).toMatchObject({ ok: true });
    // ONE pin, re-pointed — not two, and yesterday's roots let go.
    if (listed.ok) expect(listed.value.map((one) => one.rootPaths)).toEqual([[second]]);
    await h.dispose();
  });

  it("may not re-point an ADMIN's pin, which an admin may still re-point", async () => {
    // RE-POINTING IS RELEASING: the roots a pin held are let go in the same
    // statement, so a leaked CI token — or a typo in a workflow's `pin:` —
    // must not be able to drop the retention an administrator asked for.
    const h = await harness(true);
    const second = "/nix/store/00000000000000000000000000000001-second";
    expect((await upload(h.fetch, h.tokens.write, second, nar("a second NAR"))).status).toBe(200);
    expect(
      await h.cache.admin.pin({ ...asRoot(ROOT), bucket: "main", name: "release-1.0", paths: [HELLO] }),
    ).toMatchObject({ ok: true });

    const write = bearer(h.tokens.write);
    const stolen = await h.raw("/_odu/v1/buckets/main/pin", {
      ...write,
      method: "POST",
      headers: { ...write.headers, "content-type": "application/json" },
      body: JSON.stringify({ name: "release-1.0", paths: [second] }),
    });
    // 403: the token is real and may not move THIS pin.
    expect(stolen.status).toBe(403);
    expect(await stolen.text()).toContain("made by an administrator");
    const held = await h.cache.admin.pinList({ ...asRoot(ROOT), bucket: "main" });
    if (held.ok) expect(held.value.map((one) => one.rootPaths)).toEqual([[HELLO]]);

    // AN ADMIN MAY MOVE EITHER. The write token's own pin first, to prove the
    // rule is about who made it rather than about who is asking.
    expect(
      (
        await h.raw("/_odu/v1/buckets/main/pin", {
          ...write,
          method: "POST",
          headers: { ...write.headers, "content-type": "application/json" },
          body: JSON.stringify({ name: "master", paths: [HELLO] }),
        })
      ).status,
    ).toBe(200);
    expect(
      await h.cache.admin.pin({ ...asRoot(ROOT), bucket: "main", name: "master", paths: [second] }),
    ).toMatchObject({ ok: true, value: { createdBy: "admin" } });
    expect(
      await h.cache.admin.pin({
        ...asRoot(ROOT),
        bucket: "main",
        name: "release-1.0",
        paths: [second],
      }),
    ).toMatchObject({ ok: true });
    await h.dispose();
  });

  it("refuses a read token, a path the bucket lacks, and a body it cannot read", async () => {
    const h = await harness(true);
    const read = bearer(h.tokens.read);
    expect(
      (
        await h.raw("/_odu/v1/buckets/main/pin", {
          ...read,
          method: "POST",
          headers: { ...read.headers, "content-type": "application/json" },
          body: JSON.stringify({ name: "master", paths: [HELLO] }),
        })
      ).status,
    ).toBe(403);

    const write = bearer(h.tokens.write);
    const absent = await h.raw("/_odu/v1/buckets/main/pin", {
      ...write,
      method: "POST",
      headers: { ...write.headers, "content-type": "application/json" },
      body: JSON.stringify({
        name: "master",
        paths: ["/nix/store/00000000000000000000000000000000-nope"],
      }),
    });
    expect(absent.status).toBe(400);
    expect(await absent.text()).toContain("no such path in the bucket");

    const malformed = await h.raw("/_odu/v1/buckets/main/pin", {
      ...write,
      method: "POST",
      headers: { ...write.headers, "content-type": "application/json" },
      body: '{"name": "master"}',
    });
    expect(malformed.status).toBe(400);
    await h.dispose();
  });
});

describe("uploading", () => {
  it("records a path whose bytes match its narinfo", async () => {
    const h = await harness(true);
    const staged = "/nix/store/11111111111111111111111111111111-uploaded";
    const payload = nar("uploaded bytes");
    const response = await upload(h.fetch, h.tokens.write, staged, payload);
    expect(response.status).toBe(200);
    const read = await h.fetch(`/main/${hashOf(staged)}.narinfo`);
    expect(read.status).toBe(200);
    const narinfo = await read.text();
    expect(narinfo).toContain("Sig: main-1:");
    expect(narinfo).toContain(`FileSize: ${payload.bytes.length}`);
    await h.dispose();
  });

  it("refuses a narinfo with no NAR behind it — even for a path the store already has", async () => {
    // THE HOLE: `nix copy --from` copies zero paths and exits 0 when the path
    // is already valid, never opening the NAR. Without the byte check, a write
    // token for one bucket publishes any path the store holds.
    const h = await harness(true);
    const priv = "/nix/store/22222222222222222222222222222222-private";
    const payload = nar("somebody else's bytes");
    // Valid in the store, and NOT in this bucket.
    h.store.add({ storePath: priv, narHash: payload.narHash, narSize: 1, references: [] }, true);

    const response = await upload(h.fetch, h.tokens.write, priv, payload, { skipNar: true });
    expect(response.status).toBe(400);
    // The BODY is the contract here, not prose: `odu cache push` reads this
    // sentence to decide whether to re-send the bytes, so the string is pinned
    // on purpose and the client's fallback is tested against the same words.
    expect(await response.text()).toContain("never uploaded");
    await h.dispose();
  });

  it("refuses bytes that do not hash to the narinfo's NarHash", async () => {
    const h = await harness(true);
    const staged = "/nix/store/33333333333333333333333333333333-truncated";
    const real = nar("the real bytes");
    const claimed = nar("the bytes somebody claimed");

    const response = await upload(h.fetch, h.tokens.write, staged, real, {
      narHash: claimed.narHash,
    });
    expect(response.status).toBe(400);
    // Pinned for the same reason: the 400 body is what a pusher is told.
    expect(await response.text()).toContain("hashes to");
    expect((await h.fetch(`/main/${hashOf(staged)}.narinfo`)).status).toBe(404);
    await h.dispose();
  });

  it("refuses a narinfo whose name does not match the path it names", async () => {
    const h = await harness(true);
    const payload = nar("x");
    await h.fetch(`/main/nar/${payload.narHash.replace(/^sha256:/, "")}.nar.zst`, {
      ...bearer(h.tokens.write),
      method: "PUT",
      body: body(payload.bytes),
    });
    const response = await h.fetch(`/main/${"2".repeat(32)}.narinfo`, {
      ...bearer(h.tokens.write),
      method: "PUT",
      body: `StorePath: ${HELLO}\nURL: nar/x.nar.zst\nCompression: none\nNarHash: ${payload.narHash}\nNarSize: 1\nReferences: \n`,
    });
    expect(response.status).toBe(400);
    await h.dispose();
  });

  it("refuses a narinfo it cannot parse", async () => {
    const h = await harness(true);
    const response = await h.fetch(`/main/${hashOf(HELLO)}.narinfo`, {
      ...bearer(h.tokens.write),
      method: "PUT",
      body: "this is not a narinfo",
    });
    expect(response.status).toBe(400);
    await h.dispose();
  });

  it("records a parent whose reference is not in the bucket — a name, not a path", async () => {
    const h = await harness(true);
    const child = "/nix/store/44444444444444444444444444444444-child";
    const parent = "/nix/store/55555555555555555555555555555555-parent";
    const parentPayload = nar("parent bytes");
    const early = await upload(h.fetch, h.tokens.write, parent, parentPayload, {
      references: [child],
    });
    expect(early.status).toBe(200);
    expect((await h.fetch(`/main/${hashOf(parent)}.narinfo`)).status).toBe(200);
    const childPayload = nar("child bytes");
    const late = await upload(h.fetch, h.tokens.write, child, childPayload);
    expect(late.status).toBe(200);
    await h.dispose();
  });

  it("records twins whose NARs both land before either narinfo does", async () => {
    // THE INTERLEAVING A PUSH PRODUCES: one wave of four sends NAR A, NAR B,
    // narinfo A, narinfo B. Two store paths with identical content share one
    // NAR name, so recording A takes the file — and B's narinfo must still be
    // accepted, proved by the object A wrote and rebuilt from it.
    const h = await harness(true);
    const one = "/nix/store/66666666666666666666666666666666-one";
    const two = "/nix/store/77777777777777777777777777777777-two";
    const payload = nar("identical bytes");

    const name = `${payload.narHash.replace(/^sha256:/, "")}.nar.zst`;
    for (const path of [one, two]) {
      const put = await h.fetch(`/main/nar/${name}`, {
        ...bearer(h.tokens.write),
        method: "PUT",
        body: body(payload.bytes),
      });
      expect({ path, status: put.status }).toEqual({ path, status: 200 });
    }
    // ONE staged NAR, not two: both uploads named the same file.
    expect(
      stagedFiles().filter((file) => file.endsWith(".nar.zst")),
    ).toHaveLength(1);

    const narinfo = (storePath: string): string =>
      `StorePath: ${storePath}\nURL: nar/${name}\nCompression: none\nNarHash: ${payload.narHash}\nNarSize: 1\nReferences: \n`;
    for (const path of [one, two]) {
      const put = await h.fetch(`/main/${hashOf(path)}.narinfo`, {
        ...bearer(h.tokens.write),
        method: "PUT",
        body: narinfo(path),
      });
      expect({ path, status: put.status }).toEqual({ path, status: 200 });
    }
    expect((await h.fetch(`/main/${hashOf(one)}.narinfo`)).status).toBe(200);
    expect((await h.fetch(`/main/${hashOf(two)}.narinfo`)).status).toBe(200);
    await h.dispose();
  });

  it("reassembles a chunked NAR, refusing a gap", async () => {
    const h = await harness(true);
    const staged = "/nix/store/88888888888888888888888888888888-chunked";
    const payload = nar("bytes that arrive in pieces");
    const name = `${payload.narHash.replace(/^sha256:/, "")}.nar.zst`;
    const split = [payload.bytes.subarray(0, 5), payload.bytes.subarray(5)];
    const part = (index: number) =>
      // THE PROTOCOL'S PATH FORM, which is where `odu cache push` addresses a
      // part (`<bucket>/nar/<file>/parts/<index>`); the admin API's path is a
      // second spelling of the same verbs.
      h.fetch(`/main/nar/${name}/parts/${index}`, {
        ...bearer(h.tokens.write),
        method: "PUT",
        body: body(split[index] as Uint8Array),
      });
    const complete = () =>
      h.fetch(`/main/nar/${name}/complete`, {
        ...bearer(h.tokens.write),
        method: "POST",
        headers: {
          authorization: `Bearer ${h.tokens.write}`,
          "x-odu-parts": "2",
        },
      });

    expect((await part(0)).status).toBe(204);
    // A GAP IS THE CLIENT'S TO FILL: the answer names the index, not a
    // half-assembled NAR.
    const gap = await complete();
    expect(gap.status).toBe(409);
    expect(await gap.json()).toEqual({ missing: [1] });

    expect((await part(1)).status).toBe(204);
    expect((await complete()).status).toBe(200);
    // The narinfo then proves the joined bytes exactly as it would a single
    // request — the chunking is invisible to the proof.
    const narinfo = await h.fetch(`/main/${hashOf(staged)}.narinfo`, {
      ...bearer(h.tokens.write),
      method: "PUT",
      body: `StorePath: ${staged}\nURL: nar/${name}\nCompression: none\nNarHash: ${payload.narHash}\nNarSize: ${payload.bytes.length}\nReferences: \n`,
    });
    expect(narinfo.status).toBe(200);
    expect((await h.fetch(`/main/${hashOf(staged)}.narinfo`)).status).toBe(200);
    await h.dispose();
  });

  it("keeps each session's parts apart, and refuses a malformed session", async () => {
    const h = await harness(true);
    const staged = "/nix/store/cccccccccccccccccccccccccccccccc-sessions";
    const payload = nar("parts that belong to one upload");
    const other = nar("parts that belong to another upload!");
    const name = `${payload.narHash.replace(/^sha256:/, "")}.nar.zst`;
    const part = (session: string, bytes: Uint8Array) =>
      h.fetch(`/main/nar/${name}/parts/0`, {
        method: "PUT",
        headers: { authorization: `Bearer ${h.tokens.write}`, "x-odu-upload": session },
        body: body(bytes),
      });
    // TWO UPLOADS OF ONE NAME, index 0 each: neither overwrites the other.
    expect((await part("mine", payload.bytes)).status).toBe(204);
    expect((await part("theirs", other.bytes)).status).toBe(204);
    expect(stagedFiles().filter((file) => file.includes(".part-0")).sort()).toEqual([
      `/main/nar/${name}.s-mine.part-0`,
      `/main/nar/${name}.s-theirs.part-0`,
    ]);
    const complete = (session: string, parts: number) =>
      h.fetch(`/main/nar/${name}/complete`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${h.tokens.write}`,
          "x-odu-upload": session,
          "x-odu-parts": String(parts),
        },
      });
    expect((await complete("mine", 1)).status).toBe(200);
    // A RETRIED JOIN is answered from THIS session's join; another session
    // with a gap is not told its NAR exists because someone else's does.
    expect((await complete("mine", 1)).status).toBe(200);
    const gap = await complete("theirs", 2);
    expect(gap.status).toBe(409);
    expect(await gap.json()).toEqual({ missing: [1] });
    const narinfo = await h.fetch(`/main/${hashOf(staged)}.narinfo`, {
      ...bearer(h.tokens.write),
      method: "PUT",
      body: `StorePath: ${staged}\nURL: nar/${name}\nCompression: none\nNarHash: ${payload.narHash}\nNarSize: ${payload.bytes.length}\nReferences: \n`,
    });
    expect(narinfo.status).toBe(200);
    // A SESSION IS PART OF A FILE NAME: anything but a plain token is refused.
    expect((await part("../escape", payload.bytes)).status).toBe(400);
    await h.dispose();
  });

  it("names the path, parts and bytes when a joined upload fails its proof", async () => {
    const lines: string[] = [];
    const h = await harness(true, "https://odu.example.org", (event, fields) =>
      lines.push(`${event} ${JSON.stringify(fields)}`),
    );
    const staged = "/nix/store/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-bad-nar";
    const payload = nar("three parts that will not match the narinfo");
    const wrong = nar("some other bytes");
    const name = `${payload.narHash.slice(7)}.nar.zst`;
    const split = [
      payload.bytes.subarray(0, 5),
      payload.bytes.subarray(5, 10),
      payload.bytes.subarray(10),
    ];
    const put = (index: number) =>
      h.fetch(`/main/nar/${name}/parts/${index}`, {
        ...bearer(h.tokens.write),
        method: "PUT",
        body: body(split[index] as Uint8Array),
      });
    expect((await Promise.all([put(2), put(0), put(1)])).map((r) => r.status)).toEqual([
      204, 204, 204,
    ]);
    expect(
      (
        await h.fetch(`/main/nar/${name}/complete`, {
          ...bearer(h.tokens.write),
          method: "POST",
          headers: { authorization: `Bearer ${h.tokens.write}`, "x-odu-parts": "3" },
        })
      ).status,
    ).toBe(200);
    const refused = await h.fetch(`/main/${hashOf(staged)}.narinfo`, {
      ...bearer(h.tokens.write),
      method: "PUT",
      body: `StorePath: ${staged}\nURL: nar/${name}\nCompression: none\nNarHash: ${wrong.narHash}\nNarSize: ${payload.bytes.length}\nReferences: \n`,
    });
    expect(refused.status).toBe(400);
    const line = lines.find((entry) => entry.startsWith("cache.request.refused"));
    expect(line).toContain(`"storePath":"${staged}"`);
    expect(line).toContain('"parts":3');
    expect(line).toContain(`"bytesReceived":${payload.bytes.length}`);
    // THE FILE THIS PROOF READ: the name it claimed, and its size then.
    expect(line).toMatch(new RegExp(`"stagedFile":"main/nar/${name.replaceAll(".", "\\.")}\\.[0-9a-f-]{36}\\.claimed"`));
    expect(line).toContain(`"stagedBytes":${payload.bytes.length}`);
    await h.dispose();
  });

  it("says nothing was staged when a narinfo names a NAR nobody uploaded", async () => {
    const lines: string[] = [];
    const h = await harness(true, "https://odu.example.org", (event, fields) =>
      lines.push(`${event} ${JSON.stringify(fields)}`),
    );
    const missing = "/nix/store/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb-never-sent";
    const refused = await upload(h.fetch, h.tokens.write, missing, nar("never sent"), {
      skipNar: true,
    });
    expect(refused.status).toBe(400);
    const line = lines.find((entry) => entry.startsWith("cache.request.refused"));
    expect(line).toContain('"stagedFile":null');
    expect(line).not.toContain("stagedBytes");
    await h.dispose();
  });

  it("joins 3+ parts uploaded concurrently and out of index order", async () => {
    const h = await harness(true);
    const staged = "/nix/store/99999999999999999999999999999999-concurrent";
    // REAL PART SIZES: 64 MiB, 64 MiB, remainder — the agent-distro shape.
    const MB = 1024 * 1024;
    const bytes = new Uint8Array(130 * MB);
    for (let i = 0; i < bytes.length; i += 4096) bytes[i] = i & 0xff;
    const narHash = `sha256:${base32(createHash("sha256").update(bytes).digest())}`;
    const payload = { bytes, narHash };
    const name = `${narHash.slice(7)}.nar.zst`;
    const split = [
      bytes.subarray(0, 64 * MB),
      bytes.subarray(64 * MB, 128 * MB),
      bytes.subarray(128 * MB),
    ];
    const part = (index: number) =>
      h.fetch(`/main/nar/${name}/parts/${index}`, {
        ...bearer(h.tokens.write),
        method: "PUT",
        body: body(split[index] as Uint8Array),
      });
    // THE AGENT-DISTRO SHAPE: three parts, concurrent, lines in any order.
    const uploaded = await Promise.all([part(2), part(1), part(0)]);
    expect(uploaded.map((response) => response.status)).toEqual([204, 204, 204]);
    const complete = await h.fetch(`/main/nar/${name}/complete`, {
      ...bearer(h.tokens.write),
      method: "POST",
      headers: {
        authorization: `Bearer ${h.tokens.write}`,
        "x-odu-parts": "3",
      },
    });
    expect(complete.status).toBe(200);
    const narinfo = await h.fetch(`/main/${hashOf(staged)}.narinfo`, {
      ...bearer(h.tokens.write),
      method: "PUT",
      body: `StorePath: ${staged}\nURL: nar/${name}\nCompression: none\nNarHash: ${payload.narHash}\nNarSize: ${payload.bytes.length}\nReferences: \n`,
    });
    expect(await narinfo.text()).toBe("");
    expect(narinfo.status).toBe(200);
    const read = await h.fetch(`/main/nar/${name}`);
    expect(Array.from(new Uint8Array(await read.arrayBuffer()))).toEqual(
      Array.from(payload.bytes),
    );
    await h.dispose();
  });
});

describe("a private read is not shareable", () => {
  it("marks a public bucket's read shareable, with no cache header", async () => {
    const pub = await harness(true);
    expect(
      (await pub.fetch(`/main/${hashOf(HELLO)}.narinfo`)).headers.get("cache-control"),
    ).toBeNull();
    await pub.dispose();
  });

  it("marks a private bucket's narinfo and NAR private, no-store", async () => {
    const priv = await harness(false);
    const narinfo = await priv.fetch(`/main/${hashOf(HELLO)}.narinfo`, bearer(priv.tokens.read));
    expect(narinfo.status).toBe(200);
    expect(narinfo.headers.get("cache-control")).toBe("private, no-store");
    const url = (await narinfo.text())
      .split("\n")
      .find((line) => line.startsWith("URL: "))!
      .slice(5);
    const nar = await priv.fetch(`/main/${url}`, bearer(priv.tokens.read));
    expect(nar.status).toBe(200);
    expect(nar.headers.get("cache-control")).toBe("private, no-store");
    await priv.dispose();
  });
});

describe("a bucket's domain", () => {
  it("answers the Nix protocol at the root of its name, and 404s another name", async () => {
    const h = await harness(true);
    const named = await h.cache.admin.domain({
      ...asRoot(ROOT),
      bucket: "main",
      domain: "cache.example.org",
    });
    expect(named.ok).toBe(true);
    const host = (path: string, init: RequestInit = {}): Promise<Response> =>
      h.raw(path, {
        ...init,
        headers: { ...(init.headers as Record<string, string>), host: "cache.example.org" },
      });

    const info = await host("/nix-cache-info");
    expect(info.status).toBe(200);
    const infoText = await info.text();
    expect(infoText).toContain("WantMassQuery");
    // THE DAEMON'S ORIGIN, NOT THE NAME THE READER ARRIVED ON. A bucket's
    // domain may be a store's own, which answers GET and takes no push: the
    // address a pusher needs is odu's.
    expect(infoText).toBe(nixCacheInfo({ origin: "https://odu.example.org", bucket: "main" }));

    const narinfo = await host(`/${hashOf(HELLO)}.narinfo`);
    expect(narinfo.status).toBe(200);
    const text = await narinfo.text();
    expect(text).toContain("Sig: main-1:");
    const nar = await host(`/${text.split("\n").find((line) => line.startsWith("URL: "))!.slice(5)}`);
    expect(nar.status).toBe(200);

    // THE WRONG NAME IS A 404, not the path form and not the shell.
    expect(
      (await h.raw("/nix-cache-info", { headers: { host: "other.example.org" } })).status,
    ).toBe(404);
    // And the claim is the hash's shape, not every one-segment path.
    expect((await host("/sw.js")).status).toBe(404);
    await h.dispose();
  });
});

describe("the shell's own paths", () => {
  it("is not reached by the cache's two-segment GET", async () => {
    // `/:bucket/:name` is the narinfo route, and the shell serves fixed assets
    // beside it. None of these is two segments, so none can match — pinned
    // because a future fixed path that IS two segments belongs above this
    // layer, not beside it.
    const h = await harness(true);
    for (const path of ["/sw.js", "/manifest.webmanifest", "/_app/assets/x.js"]) {
      const status = await h
        .fetch(path)
        .then((response) => response.status)
        .catch(() => 404);
      expect({ path, handled: status === 200 }).toEqual({ path, handled: false });
    }
    await h.dispose();
  });
});

/** A stream of `count` repeated `size`-byte chunks: large in TOTAL BYTES, small
 *  on the heap. The same buffer is handed out every pull, so a leaking server
 *  shows up as RSS and not as this fixture's allocation. */
function pattern(size: number): Uint8Array {
  const chunk = new Uint8Array(size);
  let x = 0x9e3779b9;
  for (let at = 0; at < chunk.length; at++) {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    chunk[at] = x & 0xff;
  }
  return chunk;
}

function bigStream(count: number, size = 64 * 1024): ReadableStream<Uint8Array> {
  const chunk = pattern(size);
  let sent = 0;
  return new ReadableStream({
    pull(controller) {
      if (sent >= count) {
        controller.close();
        return;
      }
      sent += 1;
      controller.enqueue(chunk);
    },
  });
}

/** Highest RSS growth while `work` runs, sampled every 10 ms. */
async function rssGrowth(work: () => Promise<void>): Promise<number> {
  const baseline = process.memoryUsage().rss;
  let peak = baseline;
  const timer = setInterval(() => {
    peak = Math.max(peak, process.memoryUsage().rss);
  }, 10);
  try {
    await work();
  } finally {
    clearInterval(timer);
  }
  return peak - baseline;
}

describe("a large NAR stays off the heap", () => {
  const CHUNKS = 5000; // ~320 MiB of NAR bytes
  const LIMIT = 64 * 1024 * 1024;

  it("serves it to a slow reader at constant memory", async () => {
    const h = await harness(true);
    const hello = nar("a NAR, in pieces");
    // LARGE SOURCE CHUNKS, on purpose: zstd hands out ~1.5 MB buffers, and
    // Bun keeps a `res.write` chunk alive until the socket drains.
    const chunks = 214;
    const size = 1_500_000;
    h.store.dump = () => bigStream(chunks, size);
    const file = `${hello.narHash.replace(/^sha256:/, "")}.nar`;
    // The FIFO FALLBACK's fixed point: a row from before objects were kept, so
    // the route has no length and must stream the dump without buffering.
    asPreObjectRow(HELLO, file);
    const growth = await rssGrowth(async () => {
      const response = await h.fetch(`/main/nar/${file}`);
      expect(response.status).toBe(200);
      const reader = (response.body as ReadableStream<Uint8Array>).getReader();
      const digest = createHash("sha256");
      let reads = 0;
      let bytes = 0;
      for (;;) {
        const next = await reader.read();
        if (next.done) break;
        digest.update(next.value);
        bytes += next.value.length;
        reads += 1;
        // A SLOW CLIENT: the server must stop producing, not buffer.
        if (reads % 16 === 0) await new Promise((resolve) => setTimeout(resolve, 5));
      }
      const expected = createHash("sha256");
      const chunk = pattern(size);
      for (let i = 0; i < chunks; i++) expected.update(chunk);
      expect(bytes).toBe(chunks * size);
      // CONTENT, not just length: the pieces must arrive in order.
      expect(digest.digest("hex")).toBe(expected.digest("hex"));
    });
    expect({ growth, within: growth < LIMIT }).toEqual({ growth, within: true });
    await h.dispose();
  });

  it("accepts an upload of it at constant memory", async () => {
    const h = await harness(true);
    const growth = await rssGrowth(async () => {
      const response = await h.fetch(`/main/nar/big.nar.zst`, {
        ...bearer(h.tokens.write),
        method: "PUT",
        body: bigStream(CHUNKS),
        duplex: "half",
      } as RequestInit);
      expect(response.status).toBe(200);
    });
    expect({ growth, within: growth < LIMIT }).toEqual({ growth, within: true });
    await h.dispose();
  });
});

/**
 * UPLOADS THAT GO STRAIGHT TO THE STORE (PLAN 2.9).
 *
 * These drive the real routes against a real S3 service, and the PUTs go to
 * the presigned URLs odu minted — through plain `fetch`, with no odu
 * credential — so what is proved is the thing the client will actually do.
 *
 * The invariant under all of it: **odu signs no hash it did not take.** A
 * narinfo is answered 200 only after odu has streamed the object back out of
 * the store and hashed it, and the bytes become `nar/<file>` by a copy INSIDE
 * the store, never by anything the client said.
 */
describe("a direct upload", () => {
  /** Begin, send the bytes to the part URL the plan carries, and join.
   *  Answers the plan and the completion, so a case can assert on either. */
  async function direct(
    h: Harness,
    file: string,
    bytes: Uint8Array,
  ): Promise<{
    plan: { mode: string; upload?: string; partSize?: number; part?: string };
    complete: Response;
  }> {
    const begun = await h.fetch(`/main/nar/${file}/upload`, {
      ...bearer(h.tokens.write),
      method: "POST",
      body: JSON.stringify({ partSize: 1 }),
    });
    expect(begun.status).toBe(200);
    const plan = (await begun.json()) as { mode: string; upload?: string; part?: string };
    if (plan.mode !== "direct") throw new Error(`the bucket answered ${plan.mode}`);
    const put = await fetch(plan.part as string, { method: "PUT", body: body(bytes) });
    expect(put.status).toBe(200);
    const complete = await h.fetch(`/main/nar/${file}/upload/${plan.upload}/complete`, {
      ...bearer(h.tokens.write),
      method: "POST",
      body: JSON.stringify({ parts: [{ index: 0, etag: put.headers.get("etag") }] }),
    });
    return { plan, complete };
  }

  /**
   * A STORE WHOSE TEMP OBJECT CHANGES UNDER THE COPY, however it got there:
   * it rewrites the source the moment odu asks to copy it. Odu's own shape
   * makes this unreachable for a client — the only URLs it signs for the key
   * are parts of an upload the completion closes — so this stages the hazard
   * the shape removes, and holds the SECOND line of defence to its promise
   * where the store honours it (AWS, versitygw; R2 does not implement the
   * source condition on `UploadPartCopy`).
   */
  function racingS3(rewrite: Uint8Array): { where: Where; raced: () => number } {
    let raced = 0;
    return {
      where: {
        name: "s3",
        store: async () => {
          const store = await (ON_S3.store as () => Promise<ObjectStore>)();
          const copy = store.copy;
          if (copy === undefined) throw new Error("an S3 store copies; this one does not");
          return {
            ...store,
            copy: async (from: string, to: string, options: Parameters<typeof copy>[2]) => {
              if (from.includes("/.tmp-")) {
                raced += 1;
                // The client's own URL would do this; writing it through the
                // store is the same request with the same effect.
                await store.delete(from);
                const put = await store.put(from, new Blob([rewrite as BlobPart]));
                expect(put.ok).toBe(true);
              }
              return copy(from, to, options);
            },
          };
        },
      },
      raced: () => raced,
    };
  }

  it("is what an S3 bucket negotiates", async () => {
    const onS3 = await harness(true, "https://odu.example.org", undefined, ON_S3);
    const begun = await onS3.fetch("/main/nar/whatever.nar.zst/upload", {
      ...bearer(onS3.tokens.write),
      method: "POST",
      body: "",
    });
    const plan = (await begun.json()) as Record<string, unknown>;
    expect(plan.mode).toBe("direct");
    // THE PART SIZE IS THE STORE'S FLOOR, never the 1 byte a client may ask
    // for: S3 refuses a short part in the middle of an upload.
    expect(plan.partSize as number).toBeGreaterThanOrEqual(5 * 1024 * 1024);
    // A URL THAT CARRIES ITS OWN AUTHORITY, at the store and not at odu —
    // and it is a PART of one upload, not a plain PUT. That is the whole of
    // why the object odu proves later cannot be rewritten: completing the
    // upload ends every URL odu ever signed for the key.
    const part = new URL(plan.part as string);
    expect(part.searchParams.get("X-Amz-Signature")).not.toBeNull();
    expect(part.searchParams.get("partNumber")).toBe("1");
    expect(part.searchParams.get("uploadId")).not.toBeNull();
    expect(part.pathname).toContain("/nar/.tmp-");
    expect(Object.keys(plan).sort()).toEqual(["mode", "part", "partSize", "upload"]);
    await onS3.dispose();
  });

  it("is never what a disk bucket negotiates", async () => {
    const onDisk = await harness(true);
    const staged = await onDisk.fetch("/main/nar/whatever.nar.zst/upload", {
      ...bearer(onDisk.tokens.write),
      method: "POST",
      body: "",
    });
    expect(await staged.json()).toEqual({ mode: "staged" });
    await onDisk.dispose();
  });

  it("reads the object back, proves it, copies it into place and records it", async () => {
    const events: { event: string; fields: Record<string, unknown> }[] = [];
    const h = await harness(
      true,
      "https://odu.example.org",
      (event, fields) => events.push({ event, fields }),
      ON_S3,
    );
    const payload = nar("a NAR that went straight to the store");
    const file = `${payload.narHash.replace(/^sha256:/, "")}.nar.zst`;
    const { complete } = await direct(h, file, payload.bytes);
    expect(complete.status).toBe(200);
    expect(await complete.json()).toEqual({ parts: 1, bytes: payload.bytes.length });
    // THIS NAR's line — the harness seeded a staged one before it, which is
    // the same event for the other mode.
    expect(
      events.find((line) => line.event === "cache.nar.uploaded" && line.fields.file === file)
        ?.fields,
    ).toMatchObject({ bucket: "main", file, mode: "direct", parts: 1, bytes: payload.bytes.length });

    // NOTHING IS RECORDED YET: bytes with no proof are not a path.
    expect(h.cache.narinfoText(h.cache.bucket("main") as never, storePathHash(GLIBC))).toBeNull();

    const landed = await upload(h.fetch, h.tokens.write, GLIBC, payload, { skipNar: true });
    expect(landed.status).toBe(200);
    // THE PATH IS SERVED, from the object the copy made — and the NAR reads
    // back through the store exactly as a staged one does.
    const read = await h.fetch(`/main/nar/${file}`, bearer(h.tokens.read));
    expect([200, 307]).toContain(read.status);
    const bytes =
      read.status === 307
        ? new Uint8Array(await (await fetch(read.headers.get("location") as string)).arrayBuffer())
        : new Uint8Array(await read.arrayBuffer());
    expect(new TextDecoder().decode(bytes)).toBe("a NAR that went straight to the store");
    // AND THE TEMP OBJECT IS GONE: the copy's source is this request's alone.
    expect(stagedFiles().filter((name) => name.includes(".tmp-"))).toEqual([]);
    await h.dispose();
  });

  it("refuses a narinfo whose hash the object does not carry, and keeps nothing", async () => {
    const events: { event: string; fields: Record<string, unknown> }[] = [];
    const h = await harness(
      true,
      "https://odu.example.org",
      (event, fields) => events.push({ event, fields }),
      ON_S3,
    );
    const payload = nar("bytes that are not what the narinfo claims");
    const claimed = nar("the bytes the narinfo claims");
    const file = `${claimed.narHash.replace(/^sha256:/, "")}.nar.zst`;
    const { complete } = await direct(h, file, payload.bytes);
    expect(complete.status).toBe(200);

    const refused = await upload(h.fetch, h.tokens.write, GLIBC, claimed, { skipNar: true });
    expect(refused.status).toBe(400);
    expect(await refused.text()).toContain("hashes to");
    expect(
      events.find((line) => line.event === "cache.nar.verify_failed")?.fields,
    ).toMatchObject({ bucket: "main", mode: "direct", reason: "nar_hash_mismatch" });
    // NOTHING RECORDED, and nothing left in the store: no row, and the NAR
    // the narinfo named is not there to be read.
    expect(h.cache.narinfoText(h.cache.bucket("main") as never, storePathHash(GLIBC))).toBeNull();
    const read = await h.fetch(`/main/nar/${file}`, bearer(h.tokens.read));
    expect(read.status).toBe(404);
    await h.dispose();
  });

  it("refuses a part or a completion for an upload it does not hold", async () => {
    const h = await harness(true, "https://odu.example.org", undefined, ON_S3);
    const file = "0000000000000000000000000000000000000000000000000000.nar.zst";
    const part = await h.fetch(`/main/nar/${file}/upload/not-an-upload/parts/0`, bearer(h.tokens.write));
    expect(part.status).toBe(404);
    const joined = await h.fetch(`/main/nar/${file}/upload/not-an-upload/complete`, {
      ...bearer(h.tokens.write),
      method: "POST",
      body: JSON.stringify({ parts: [] }),
    });
    expect(joined.status).toBe(404);
    await h.dispose();
  });

  it("takes no upload from a token that may only read", async () => {
    const h = await harness(true, "https://odu.example.org", undefined, ON_S3);
    const begun = await h.fetch("/main/nar/whatever.nar.zst/upload", {
      ...bearer(h.tokens.read),
      method: "POST",
      body: "",
    });
    expect(begun.status).toBe(403);
    await h.dispose();
  });

  it("hands the client no URL that can rewrite the object it will prove", async () => {
    // THE FIX FOR THE ONE INVARIANT 2.9 EXISTS FOR, and it is structural
    // rather than conditional: the plan's only write URL is PART 0 of one
    // multipart upload, and completing that upload ends it. A precondition
    // on the copy cannot be the guarantee, because R2 does not implement
    // `x-amz-copy-source-if-match` on `UploadPartCopy`.
    const h = await harness(true, "https://odu.example.org", undefined, ON_S3);
    const payload = nar("bytes the client cannot take back");
    const file = `${payload.narHash.replace(/^sha256:/, "")}.nar.zst`;
    const { plan, complete } = await direct(h, file, payload.bytes);
    expect(complete.status).toBe(200);

    // THE CLIENT STILL HOLDS PART 0'S URL. It no longer writes anything: the
    // upload it names was consumed by the completion.
    const again = await fetch(plan.part as string, {
      method: "PUT",
      body: body(new TextEncoder().encode("bytes nobody proved")),
    });
    expect(again.ok).toBe(false);
    // AND THE PATH STILL LANDS, over the bytes odu read back.
    expect((await upload(h.fetch, h.tokens.write, GLIBC, payload, { skipNar: true })).status).toBe(200);
    const read = await h.fetch(`/main/nar/${file}`, bearer(h.tokens.read));
    const bytes =
      read.status === 307
        ? new Uint8Array(await (await fetch(read.headers.get("location") as string)).arrayBuffer())
        : new Uint8Array(await read.arrayBuffer());
    expect(new TextDecoder().decode(bytes)).toBe("bytes the client cannot take back");
    await h.dispose();
  });

  it("refuses bytes that changed between the verify and the copy, and keeps none of them", async () => {
    // THE SECOND LINE OF DEFENCE, held to its promise. No client can reach
    // the source any more (the case above), so this stages the hazard at the
    // store and asserts what the copy does WHERE the service honours the
    // source precondition — versitygw here, AWS too, and NOT R2, which is
    // exactly why the guarantee rests on the shape rather than on this.
    const events: { event: string; fields: Record<string, unknown> }[] = [];
    const honest = nar("the bytes odu verified");
    const swapped = new TextEncoder().encode("the bytes a racing client slipped in");
    const { where, raced } = racingS3(swapped);
    const h = await harness(
      true,
      "https://odu.example.org",
      (event, fields) => events.push({ event, fields }),
      where,
    );
    const file = `${honest.narHash.replace(/^sha256:/, "")}.nar.zst`;
    expect((await direct(h, file, honest.bytes)).complete.status).toBe(200);

    const refused = await upload(h.fetch, h.tokens.write, GLIBC, honest, { skipNar: true });
    expect(raced()).toBe(1);
    expect(refused.status).toBe(400);
    expect(await refused.text()).toContain("was rewritten while odu was verifying it");
    expect(
      events.find((line) => line.event === "cache.nar.verify_failed")?.fields,
    ).toMatchObject({ bucket: "main", mode: "direct", reason: "source_changed" });
    // NOTHING RECORDED AND NOTHING SERVED — in particular no `nar/<file>`
    // holding the swapped bytes under the honest hash, which `nar/<file>`
    // being put-if-absent would have made permanent.
    expect(h.cache.narinfoText(h.cache.bucket("main") as never, storePathHash(GLIBC))).toBeNull();
    expect((await h.fetch(`/main/nar/${file}`, bearer(h.tokens.read))).status).toBe(404);
    await h.dispose();
  });

  it("records both of two twin paths that share one NAR name", async () => {
    // TWO STORE PATHS OF IDENTICAL CONTENT share a NarHash and therefore the
    // file name — and `runWave` pushes a wave several paths at a time, so
    // their narinfos can arrive before either proof has run. The first proof
    // consumes the upload; the second must find the object the first kept,
    // not "never uploaded".
    const h = await harness(true, "https://odu.example.org", undefined, ON_S3);
    const twin = nar("one NAR, two store paths");
    const file = `${twin.narHash.replace(/^sha256:/, "")}.nar.zst`;
    const other = "/nix/store/zzdhrfdsqgnqrsipbdfg1m1h1i17pmg1-twin-2.0";
    expect((await direct(h, file, twin.bytes)).complete.status).toBe(200);

    // BOTH AT ONCE, which is what the client does.
    const [first, second] = await Promise.all([
      upload(h.fetch, h.tokens.write, GLIBC, twin, { skipNar: true }),
      upload(h.fetch, h.tokens.write, other, twin, { skipNar: true }),
    ]);
    expect({ first: first.status, second: second.status }).toEqual({ first: 200, second: 200 });
    // ONE ROW EACH, both served, over the one object the first proof kept.
    for (const path of [GLIBC, other]) {
      const narinfo = h.cache.narinfoText(h.cache.bucket("main") as never, storePathHash(path));
      expect(narinfo).toContain(`StorePath: ${path}`);
      // The SERVED extension is the row's compression, not the staged name's.
      expect(narinfo).toContain(`URL: nar/${twin.narHash.replace(/^sha256:/, "")}.nar`);
      expect(narinfo).toContain(`NarHash: ${twin.narHash}`);
    }
    await h.dispose();
  });

  it("does not reap an upload that is still moving, however long it takes", async () => {
    // THE SWEEP'S CLOCK IS LITTER, a push's is PROGRESS. A closure big enough
    // to upload for more than the hour would be reaped mid-flight if the
    // record aged from when it BEGAN — the temp object deleted and the
    // multipart upload aborted under a client still sending parts, which no
    // number of retries can get past. Asking for a part is the sign of life
    // that keeps the record alive, exactly as the staged path's marker is.
    const h = await harness(true, "https://odu.example.org", undefined, ON_S3);
    const payload = nar("a NAR that took its time");
    const file = `${payload.narHash.replace(/^sha256:/, "")}.nar.zst`;
    const begun = await h.fetch(`/main/nar/${file}/upload`, {
      ...bearer(h.tokens.write),
      method: "POST",
      body: "",
    });
    const plan = (await begun.json()) as { upload: string; part: string };

    // Fifty minutes in, the client asks for its next part…
    clock += 50 * 60 * 1000;
    const signed = await h.fetch(
      `/main/nar/${file}/upload/${plan.upload}/parts/1`,
      bearer(h.tokens.write),
    );
    expect(signed.status).toBe(200);
    // …and twenty more minutes later — over the hour from BEGIN — another
    // push runs the sweep. The upload is an hour young by its last part.
    clock += 20 * 60 * 1000;
    const other = await h.fetch("/main/nar/other.nar.zst/upload", {
      ...bearer(h.tokens.write),
      method: "POST",
      body: "",
    });
    expect(other.status).toBe(200);

    // IT IS STILL THERE: the part lands, the completion joins it, and the
    // narinfo records the path.
    const put = await fetch(plan.part, { method: "PUT", body: body(payload.bytes) });
    expect(put.status).toBe(200);
    const complete = await h.fetch(`/main/nar/${file}/upload/${plan.upload}/complete`, {
      ...bearer(h.tokens.write),
      method: "POST",
      body: JSON.stringify({ parts: [{ index: 0, etag: put.headers.get("etag") }] }),
    });
    expect(complete.status).toBe(200);
    expect((await upload(h.fetch, h.tokens.write, GLIBC, payload, { skipNar: true })).status).toBe(200);
    await h.dispose();
  });

  it("asks a copy again through the real store when the store answers 502 once", async () => {
    let copies = 0;
    const send = (async (url: string | URL | Request, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      if (init?.method === "PUT" && headers.has("x-amz-copy-source")) {
        copies += 1;
        if (copies === 1) return new Response(R2_INTERNAL_ERROR, { status: 502 });
      }
      return fetch(url as string | URL, init);
    }) as typeof fetch;
    const h = await harness(true, "https://odu.example.org", undefined, {
      name: "s3",
      store: async () => s3ObjectStore({ target: await gateway.bucket(), send }),
    });
    const payload = nar("a NAR that met a blip on its way into place");
    const file = `${payload.narHash.replace(/^sha256:/, "")}.nar.zst`;
    expect((await direct(h, file, payload.bytes)).complete.status).toBe(200);
    const landed = await upload(h.fetch, h.tokens.write, GLIBC, payload, { skipNar: true });
    expect(landed.status).toBe(200);
    expect(copies).toBe(2);
    expect(h.cache.narinfoText(h.cache.bucket("main") as never, storePathHash(GLIBC))).not.toBeNull();
    await h.dispose();
  }, 30_000);

  it("answers 503 with the store's words when a copy cannot reach it, and keeps nothing", async () => {
    const lost = new StoreUnavailable(
      "UploadPartCopy main/nar/x.nar.zst",
      "502 InternalError (We encountered an internal connectivity issue. Please try again.)",
      5,
    );
    const events: { event: string; fields: Record<string, unknown> }[] = [];
    const h = await harness(
      true,
      "https://odu.example.org",
      (event, fields) => events.push({ event, fields }),
      s3With(() => ({
        copy: async () => {
          throw lost;
        },
      })),
    );
    const payload = nar("bytes whose copy never reached the store");
    const file = `${payload.narHash.replace(/^sha256:/, "")}.nar.zst`;
    expect((await direct(h, file, payload.bytes)).complete.status).toBe(200);
    const answered = await upload(h.fetch, h.tokens.write, GLIBC, payload, { skipNar: true });
    expect(answered.status).toBe(503);
    const body = await answered.text();
    expect(body).toContain(lost.message);
    expect(body).toContain("send it again");
    expect(body).not.toContain("refused");
    expect(events.find((line) => line.event === "cache.object.put_failed")?.fields).toMatchObject({
      bucket: "main",
      path: GLIBC,
      tries: 5,
    });
    expect(events.find((line) => line.event === "cache.request.refused")?.fields).toMatchObject({
      status: 503,
    });
    expect(h.cache.narinfoText(h.cache.bucket("main") as never, storePathHash(GLIBC))).toBeNull();
    await h.dispose();
  }, 30_000);

  it("answers 503 when the store cannot join the parts", async () => {
    const lost = new StoreUnavailable(
      "CompleteMultipartUpload main/nar/.tmp-x",
      "nothing answered in 60 s (TimeoutError)",
      1,
    );
    const h = await harness(
      true,
      "https://odu.example.org",
      undefined,
      s3With(() => ({
        completeUpload: async () => {
          throw lost;
        },
      })),
    );
    const begun = await h.fetch("/main/nar/whatever.nar.zst/upload", {
      ...bearer(h.tokens.write),
      method: "POST",
      body: "",
    });
    const plan = (await begun.json()) as { upload: string };
    const complete = await h.fetch(`/main/nar/whatever.nar.zst/upload/${plan.upload}/complete`, {
      ...bearer(h.tokens.write),
      method: "POST",
      body: JSON.stringify({ parts: [{ index: 0, etag: '"x"' }] }),
    });
    expect(complete.status).toBe(503);
    expect(await complete.text()).toContain(lost.message);
    await h.dispose();
  });

  it("answers 503 when the store cannot confirm the upload landed", async () => {
    const lost = new StoreUnavailable(
      "HEAD main/nar/.tmp-x",
      "nothing answered in 60 s (TimeoutError)",
      1,
    );
    const h = await harness(
      true,
      "https://odu.example.org",
      undefined,
      s3With((store) => ({
        head: async (key) => {
          if (key.includes("/.tmp-")) throw lost;
          return store.head(key);
        },
      })),
    );
    const begun = await h.fetch("/main/nar/whatever.nar.zst/upload", {
      ...bearer(h.tokens.write),
      method: "POST",
      body: "",
    });
    const plan = (await begun.json()) as { upload: string; part: string };
    const put = await fetch(plan.part, {
      method: "PUT",
      body: body(new TextEncoder().encode("one part")),
    });
    expect(put.status).toBe(200);
    const complete = await h.fetch(`/main/nar/whatever.nar.zst/upload/${plan.upload}/complete`, {
      ...bearer(h.tokens.write),
      method: "POST",
      body: JSON.stringify({ parts: [{ index: 0, etag: put.headers.get("etag") }] }),
    });
    expect(complete.status).toBe(503);
    expect(await complete.text()).toContain(lost.message);
    await h.dispose();
  });

  it("answers 400 when the store cannot confirm the upload, and drops it once", async () => {
    let aborts = 0;
    let deletes = 0;
    const h = await harness(
      true,
      "https://odu.example.org",
      undefined,
      s3With((store) => ({
        head: async (key) => {
          if (key.includes("/.tmp-")) throw new Error("HEAD broke");
          return store.head(key);
        },
        abortUpload: async (key, upload) => {
          aborts += 1;
          await store.abortUpload?.(key, upload);
        },
        delete: async (key) => {
          deletes += 1;
          await store.delete(key);
        },
      })),
    );
    const begun = await h.fetch("/main/nar/whatever.nar.zst/upload", {
      ...bearer(h.tokens.write),
      method: "POST",
      body: "",
    });
    const plan = (await begun.json()) as { upload: string; part: string };
    const put = await fetch(plan.part, {
      method: "PUT",
      body: body(new TextEncoder().encode("one part")),
    });
    expect(put.status).toBe(200);
    const complete = await h.fetch(`/main/nar/whatever.nar.zst/upload/${plan.upload}/complete`, {
      ...bearer(h.tokens.write),
      method: "POST",
      body: JSON.stringify({ parts: [{ index: 0, etag: put.headers.get("etag") }] }),
    });
    expect(complete.status).toBe(400);
    expect(await complete.text()).toContain("never landed");
    // THE UPLOAD IS DROPPED ONCE: one abort, one delete — not two of each.
    expect({ aborts, deletes }).toEqual({ aborts: 1, deletes: 1 });
    await h.dispose();
  });

  it("answers 503 when the store cannot open a direct upload", async () => {
    const lost = new StoreUnavailable(
      "CreateMultipartUpload main/nar/.tmp-x",
      "nothing answered in 60 s (TimeoutError)",
      1,
    );
    const h = await harness(
      true,
      "https://odu.example.org",
      undefined,
      s3With((store) => ({
        createUpload: async (key) => {
          if (key.includes("/.tmp-")) throw lost;
          if (store.createUpload === undefined) throw new Error("the gateway store opens uploads");
          return store.createUpload(key);
        },
      })),
    );
    const begun = await h.fetch("/main/nar/whatever.nar.zst/upload", {
      ...bearer(h.tokens.write),
      method: "POST",
      body: "",
    });
    expect(begun.status).toBe(503);
    expect(await begun.text()).toContain(lost.message);
    await h.dispose();
  });

  it("answers 503 when the store cannot deliver the readback, and logs no verdict", async () => {
    const lost = new StoreUnavailable(
      "GET main/nar/.tmp-x",
      "nothing answered in 60 s (TimeoutError)",
      1,
    );
    const events: { event: string; fields: Record<string, unknown> }[] = [];
    const h = await harness(
      true,
      "https://odu.example.org",
      (event, fields) => events.push({ event, fields }),
      s3With((store) => ({
        get: async (key, range) => {
          if (key.includes("/.tmp-")) throw lost;
          return store.get(key, range);
        },
      })),
    );
    const payload = nar("bytes odu could not read back");
    const file = `${payload.narHash.replace(/^sha256:/, "")}.nar.zst`;
    expect((await direct(h, file, payload.bytes)).complete.status).toBe(200);
    const answered = await upload(h.fetch, h.tokens.write, GLIBC, payload, { skipNar: true });
    expect(answered.status).toBe(503);
    expect(await answered.text()).toContain(lost.message);
    expect(events.some((line) => line.event === "cache.nar.verify_failed")).toBe(false);
    expect(h.cache.narinfoText(h.cache.bucket("main") as never, storePathHash(GLIBC))).toBeNull();
    await h.dispose();
  }, 30_000);

  it("still answers 400 when the store refuses the copy, and adds no tries to the line", async () => {
    const failure = new Error("UploadPartCopy main/nar/x: 403 AccessDenied");
    const events: { event: string; fields: Record<string, unknown> }[] = [];
    const h = await harness(
      true,
      "https://odu.example.org",
      (event, fields) => events.push({ event, fields }),
      s3With(() => ({
        copy: async () => {
          throw failure;
        },
      })),
    );
    const payload = nar("bytes the store refuses to copy");
    const file = `${payload.narHash.replace(/^sha256:/, "")}.nar.zst`;
    expect((await direct(h, file, payload.bytes)).complete.status).toBe(200);
    const answered = await upload(h.fetch, h.tokens.write, GLIBC, payload, { skipNar: true });
    expect(answered.status).toBe(400);
    expect(await answered.text()).toContain(`${GLIBC} could not be stored: the object store refused it`);
    const line = events.find((entry) => entry.event === "cache.object.put_failed");
    expect(line?.fields).toMatchObject({ bucket: "main", path: GLIBC, reason: failure.message });
    expect(line?.fields).not.toHaveProperty("tries");
    await h.dispose();
  }, 30_000);

  it("still answers 400 when the store refuses the put, and names the refusal", async () => {
    const { where, arm } = refusingNarPuts();
    const events: { event: string; fields: Record<string, unknown> }[] = [];
    const h = await harness(
      true,
      "https://odu.example.org",
      (event, fields) => events.push({ event, fields }),
      where,
    );
    arm();
    const payload = nar("bytes the store refuses to keep");
    const answered = await upload(h.fetch, h.tokens.write, GLIBC, payload);
    expect(answered.status).toBe(400);
    expect(await answered.text()).toContain("could not be stored: the object store refused it");
    expect(events.find((line) => line.event === "cache.object.put_failed")?.fields).toMatchObject({
      bucket: "main",
      path: GLIBC,
      reason: "facts_mismatch",
    });
    await h.dispose();
  });
});
