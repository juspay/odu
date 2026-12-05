/**
 * THE DECLARED STORES — read once, refused with a fact, and held as values.
 *
 * The parse is driven with an in-memory `readFile`, so every refusal is a case
 * here rather than a daemon that would not start. The two cache-level rules —
 * `bucket.create` refuses a store nobody declared, and a bucket whose store
 * went away refuses the mount — run against a real cache.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, setSystemTime } from "bun:test";
import { createCache, mountRefusalMessage } from "./cache";
import { objectStores, readCacheStores, storeConfigMessage, storeFacts } from "./stores";
import { asRoot, localStores } from "./testlib";

const R2 = {
  kind: "s3",
  endpoint: "https://acct.r2.cloudflarestorage.com",
  bucket: "odu",
  region: "auto",
  credentialsFile: "/run/credentials/odu-web.service/store-r2",
};
const CREDENTIALS = "# R2\nAWS_ACCESS_KEY_ID=abc\nAWS_SECRET_ACCESS_KEY='s3cr3t'\n";

const files = (map: Record<string, string>) => (path: string): string => {
  const text = map[path];
  if (text === undefined) throw new Error(`ENOENT: ${path}`);
  return text;
};

const read = (declared: unknown, credentials: Record<string, string> = { [R2.credentialsFile]: CREDENTIALS }) =>
  readCacheStores({ ODU_OBJECT_STORES: "/etc/odu/stores.json" }, files({
    "/etc/odu/stores.json": JSON.stringify(declared),
    ...credentials,
  }));

describe("reading the declarations", () => {
  it("is no stores at all when nothing is declared", () => {
    expect(readCacheStores({})).toEqual({ kind: "config", stores: new Map() });
  });

  it("parses a store and its credentials file", () => {
    const reading = read({ r2: R2 });
    expect(reading.kind).toBe("config");
    if (reading.kind !== "config") return;
    expect(reading.stores.get("r2")).toEqual({
      kind: "s3",
      target: {
        endpoint: new URL(R2.endpoint),
        bucket: "odu",
        region: "auto",
        accessKeyId: "abc",
        secretAccessKey: "s3cr3t",
      },
    });
    // WHAT THE BOARD IS TOLD: names, kinds and the public URL, never an
    // endpoint or a key.
    expect(storeFacts(reading.stores)).toEqual([
      { name: "local", kind: "local", default: true, publicUrl: null },
      { name: "r2", kind: "s3", default: false, publicUrl: null },
    ]);
  });

  it("refuses each broken declaration with what is wrong, and never prints a secret", () => {
    const cases = [
      [{ local: R2 }, { kind: "reserved_name", store: "local" }],
      [{ R2: R2 }, { kind: "bad_store", store: "R2" }],
      [{ r2: { ...R2, kind: "gcs" } }, { kind: "bad_store", store: "r2" }],
      [{ r2: { ...R2, endpoint: "" } }, { kind: "bad_store", store: "r2", reason: "endpoint is missing" }],
      [{ r2: { ...R2, endpoint: "not a url" } }, { kind: "bad_store", store: "r2" }],
      [{ r2: { ...R2, endpoint: "ftp://acct.example" } }, { kind: "bad_store", store: "r2" }],
      [[], { kind: "malformed" }],
    ] as const;
    for (const [declared, refusal] of cases) {
      const reading = read(declared);
      expect({ declared, reading }).toMatchObject({ declared, reading: { kind: "refused", refusal } });
    }
    const unreadable = read({ r2: R2 }, {});
    expect(unreadable).toMatchObject({
      kind: "refused",
      refusal: { kind: "missing_credentials", store: "r2", file: R2.credentialsFile },
    });
    const empty = read({ r2: R2 }, { [R2.credentialsFile]: "AWS_ACCESS_KEY_ID=abc\n" });
    expect(empty).toMatchObject({ kind: "refused", refusal: { kind: "missing_credentials", store: "r2" } });
    if (empty.kind === "refused") expect(storeConfigMessage(empty.refusal)).not.toContain("abc");
    expect(readCacheStores({ ODU_OBJECT_STORES: "/nope" }, files({}))).toMatchObject({
      kind: "refused",
      refusal: { kind: "unreadable", file: "/nope" },
    });
  });
});

describe("a store that is asked again", () => {
  it("writes one line per try the store did not answer, and still answers", async () => {
    let answered = 0;
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request) {
        // THE FIRST HEAD IS THE SILENCE, the second is the service's own
        // answer — a blip in the one call the store cannot avoid.
        if (request.method === "HEAD" && answered === 0) {
          answered += 1;
          return new Response(null, { status: 503 });
        }
        return new Response(null, { status: 404 });
      },
    });
    const dir = mkdtempSync(join(tmpdir(), "odu-stores-head-"));
    try {
      const events: { event: string; fields: Record<string, unknown> }[] = [];
      const stores = objectStores(
        new Map([
          [
            "r2",
            {
              kind: "s3" as const,
              target: {
                endpoint: new URL(`http://127.0.0.1:${server.port}`),
                bucket: "b",
                region: "auto",
                accessKeyId: "k",
                secretAccessKey: "s",
              },
            },
          ],
        ]),
        dir,
        (event, fields) => events.push({ event, fields }),
      );
      expect(await stores.get("r2")?.head("main/k")).toBeNull();
      expect(events).toContainEqual({
        event: "cache.store.asked_again",
        fields: { store: "r2", call: "HEAD main/k", said: "503", tries: 1 },
      });
    } finally {
      server.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("writes one line for a try that took ten seconds or more", async () => {
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request) {
        if (request.method === "HEAD") {
          // THE CLOCK, ONCE: past the store's ten-second threshold without a
          // real ten-second wait. The store measures with `Date.now()`.
          setSystemTime(new Date(Date.now() + 10_500));
        }
        return new Response(null, { status: 404 });
      },
    });
    const dir = mkdtempSync(join(tmpdir(), "odu-stores-slow-"));
    try {
      const events: { event: string; fields: Record<string, unknown> }[] = [];
      const stores = objectStores(
        new Map([
          [
            "r2",
            {
              kind: "s3" as const,
              target: {
                endpoint: new URL(`http://127.0.0.1:${server.port}`),
                bucket: "b",
                region: "auto",
                accessKeyId: "k",
                secretAccessKey: "s",
              },
            },
          ],
        ]),
        dir,
        (event, fields) => events.push({ event, fields }),
      );
      expect(await stores.get("r2")?.head("main/k")).toBeNull();
      const slow = events.find((entry) => entry.event === "cache.store.slow_call");
      expect(slow?.fields).toMatchObject({
        store: "r2",
        call: "HEAD main/k",
        limitMs: 60_000,
        status: 404,
      });
      expect(slow?.fields.ms as number).toBeGreaterThanOrEqual(10_000);
    } finally {
      server.stop(true);
      setSystemTime();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("a bucket's store", () => {
  let scratch: string;
  beforeEach(() => {
    scratch = mkdtempSync(join(tmpdir(), "odu-stores-"));
  });
  afterEach(() => {
    rmSync(scratch, { recursive: true, force: true });
  });
  const create = { name: "main", public: true, retentionDays: 30, upstreamKeys: [] };

  it("is local unless named, and a name nobody declared is refused", async () => {
    const cache = createCache({
      stateRoot: scratch,
      stores: localStores(scratch),
      rootToken: "root",
      publicOrigin: "http://cache.test",
    });
    expect(await cache.admin.create({ ...asRoot("root"), ...create })).toMatchObject({
      ok: true,
      value: { store: "local" },
    });
    expect(await cache.admin.create({ ...asRoot("root"), ...create, name: "far", store: "r2" })).toMatchObject({
      ok: false,
      code: "unknown_store",
    });
    await cache.close();
  });

  it("refuses the mount when a bucket's store is no longer declared, naming both", async () => {
    const { diskObjectStore } = await import("@odu/objects");
    const declared = createCache({
      stateRoot: scratch,
      rootToken: "root",
      publicOrigin: "http://cache.test",
      stores: new Map([...localStores(scratch), ["nas", diskObjectStore({ dir: join(scratch, "nas") })]]),
    });
    expect(await declared.admin.create({ ...asRoot("root"), ...create, store: "nas" })).toMatchObject({ ok: true });
    expect(await declared.boot()).toMatchObject({ ok: true });
    await declared.close();

    const forgotten = createCache({
      stateRoot: scratch,
      stores: localStores(scratch),
      rootToken: "root",
      publicOrigin: "http://cache.test",
    });
    const booted = await forgotten.boot();
    expect(booted).toEqual({
      ok: false,
      refusal: { kind: "undeclared_store", bucket: "main", store: "nas", declared: ["local"] },
    });
    if (!booted.ok) expect(mountRefusalMessage(booted.refusal)).toContain('the store "nas"');
    await forgotten.close();
  });
});
