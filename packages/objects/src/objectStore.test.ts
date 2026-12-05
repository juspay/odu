/**
 * BOTH IMPLEMENTATIONS, through the one contract: the disk store, and the S3
 * store against versitygw. Nothing here names a path the interface does not
 * own, except each fixture's `rewriteBehind`, which is how the suite proves
 * facts are read back rather than recomputed.
 */
import { existsSync, mkdtempSync, mkdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, setSystemTime } from "bun:test";
import { objectStoreContract } from "../test/contract";
import { type Gateway, shortWindowFrom, startGateway } from "../test/testing";
import { createHash } from "node:crypto";
import { diskObjectStore } from "./diskStore";
import { ObjectChanged, StoreUnavailable, UnrecordedObject } from "./objectStore";
import { s3ObjectStore } from "./s3Store";
import { s3Fetch, type S3Target } from "./s3sign";

let scratch: string;
beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), "odu-object-store-"));
});
afterEach(() => {
  rmSync(scratch, { recursive: true, force: true });
});

objectStoreContract("disk", async () => ({
  store: diskObjectStore({ dir: scratch }),
  rewriteBehind: async (key, bytes) => {
    writeFileSync(join(scratch, "objects", key), bytes);
  },
  partSize: null,
  memorySpec: { kind: "disk", dir: scratch },
  dispose: async () => {},
}));

let gateway: Gateway;
beforeAll(async () => {
  gateway = await startGateway();
});
afterAll(async () => {
  await gateway.stop();
});

/** Five MiB parts (S3's floor) and two keys a page, so multipart and paging
 *  are exercised by objects and listings a test can afford. */
const PART = 5 * 1024 * 1024;

objectStoreContract("s3 (versitygw)", async () => {
  const target = await gateway.bucket();
  return {
    store: s3ObjectStore({ target, partSize: PART, listPageSize: 2 }),
    // A PLAIN PUT over the key, carrying the metadata the store wrote: the
    // bytes change, the store's record does not.
    rewriteBehind: async (key, bytes) => {
      const head = await s3Fetch(target, "HEAD", key);
      const meta = Object.fromEntries([...head.headers.entries()].filter(([name]) => name.startsWith("x-amz-meta-")));
      const put = await s3Fetch(target, "PUT", key, {
        headers: { ...meta, "content-length": String(bytes.length) },
        body: bytes as Uint8Array<ArrayBuffer>,
      });
      if (!put.ok) throw new Error(`rewrite ${key}: ${put.status}`);
    },
    partSize: PART,
    memorySpec: { kind: "s3", target, partSize: PART },
    dispose: async () => {},
  };
});

describe("disk object store details", () => {
  it("links a kept file into place, and sweeps only old temp files", async () => {
    const store = diskObjectStore({ dir: scratch });
    const staged = join(scratch, "staged.nar.zst");
    writeFileSync(staged, "kept bytes");
    const facts = { size: 10, sha256: "0".repeat(64) };
    expect(await store.link?.("main/nar/a.nar.zst", staged, facts)).toEqual({ ok: true, facts });
    expect(await store.head("main/nar/a.nar.zst")).toBe(10);
    // THE SOURCE NAME IS GONE: the object never aliases a file its caller holds.
    expect(existsSync(staged)).toBe(false);

    const old = join(scratch, "objects", "main", "nar", ".tmp-old");
    const young = join(scratch, "objects", "main", "nar", ".tmp-young");
    writeFileSync(old, "old");
    writeFileSync(young, "young");
    utimesSync(old, new Date(0), new Date(0));
    expect(await store.sweepTemp("main", Date.now() - 1_000)).toBe(1);
    expect(existsSync(old)).toBe(false);
    expect(existsSync(young)).toBe(true);
  });

  it("hashes an object from before facts were kept, once", async () => {
    // A 3b object: the file, and no sidecar beside it.
    const store = diskObjectStore({ dir: scratch });
    const path = join(scratch, "objects", "main", "nar", "old.nar.zst");
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, "from 3b");
    const facts = await store.facts("main/nar/old.nar.zst");
    expect(facts?.size).toBe(7);
    expect(existsSync(join(scratch, "objects", ".facts", "main", "nar", "old.nar.zst"))).toBe(true);
    expect(await store.list("main")).toEqual([{ key: "main/nar/old.nar.zst", size: 7 }]);
  });
});

/** `bytes`' facts, spelled as a store records them. */
const factsOf = (bytes: Uint8Array) => ({
  size: bytes.length,
  sha256: createHash("sha256").update(bytes).digest("hex"),
});

const once = (stream: Uint8Array) => new Response(stream as Uint8Array<ArrayBuffer>).body as ReadableStream<Uint8Array>;

/**
 * A `send` that answers the first `times` CONDITIONAL writes with `409
 * ConditionalRequestConflict` and forwards everything else to the gateway —
 * the answer versitygw never gives and AWS gives when a delete is in flight.
 * `meanwhile` runs at each 409: whatever the other party did while it stood.
 */
function conflicting(times: number, meanwhile: () => Promise<void> = async () => {}) {
  const seen = { conflicts: 0 };
  const send = (async (url: string | URL | Request, init?: RequestInit) => {
    const headers = (init?.headers ?? {}) as Record<string, string>;
    if (headers["if-none-match"] === "*" && seen.conflicts < times) {
      seen.conflicts += 1;
      await meanwhile();
      return new Response("<Error><Code>ConditionalRequestConflict</Code></Error>", { status: 409 });
    }
    return fetch(url, init);
  }) as typeof fetch;
  return { send, seen };
}

describe("s3 object store: a 409 decides nothing", () => {
  let target: S3Target;
  beforeEach(async () => {
    target = await gateway.bucket();
  });
  const small = new TextEncoder().encode("one part");
  const large = new Uint8Array(PART + 1).map((_, at) => at % 251);

  it("sends a one-part put again, and keeps it", async () => {
    const { send, seen } = conflicting(2);
    const store = s3ObjectStore({ target, partSize: PART, send });
    expect(await store.put("main/nar/a.nar.zst", once(small))).toEqual({ ok: true, facts: factsOf(small) });
    expect(seen.conflicts).toBe(2);
    expect(await store.facts("main/nar/a.nar.zst")).toEqual(factsOf(small));
  });

  it("is refused with the winner's facts when the other writer landed meanwhile", async () => {
    const theirs = new TextEncoder().encode("the other writer's");
    const { send } = conflicting(1, async () => {
      const other = s3ObjectStore({ target, partSize: PART });
      expect((await other.put("main/nar/a.nar.zst", once(theirs))).ok).toBe(true);
    });
    const store = s3ObjectStore({ target, partSize: PART, send });
    expect(await store.put("main/nar/a.nar.zst", once(small))).toEqual({
      ok: false,
      refusal: { kind: "exists", key: "main/nar/a.nar.zst", facts: factsOf(theirs) },
    });
  });

  it("starts a conflicted multipart upload again — from the kept file, or from the temp copy", async () => {
    const file = join(scratch, "staged.nar.zst");
    writeFileSync(file, large);
    const kept = conflicting(1);
    const keeping = s3ObjectStore({ target, partSize: PART, send: kept.send });
    // NO LOCAL FILES, so no `link`: a caller puts the file, and a Blob body is
    // what lets a conflicted upload start over from it.
    expect(keeping.link).toBeUndefined();
    expect(await keeping.put("main/nar/k.nar.zst", Bun.file(file), factsOf(large))).toEqual({
      ok: true,
      facts: factsOf(large),
    });
    expect(kept.seen.conflicts).toBe(1);

    const copied = conflicting(1);
    const putting = s3ObjectStore({ target, partSize: PART, send: copied.send });
    expect(await putting.put("main/nar/p.nar.zst", once(large))).toEqual({ ok: true, facts: factsOf(large) });
    expect(copied.seen.conflicts).toBe(1);
    expect(await putting.list("main")).toEqual([
      { key: "main/nar/k.nar.zst", size: large.length },
      { key: "main/nar/p.nar.zst", size: large.length },
    ]);
  });

  it("gives up refused with `conflict`, naming the key and the tries, and keeps nothing", async () => {
    const store = s3ObjectStore({ target, partSize: PART, send: conflicting(Number.POSITIVE_INFINITY).send });
    expect(await store.put("main/nar/a.nar.zst", once(small))).toEqual({
      ok: false,
      refusal: { kind: "conflict", key: "main/nar/a.nar.zst", tries: 6 },
    });
    expect(await store.head("main/nar/a.nar.zst")).toBeNull();
  });
});

/**
 * A `send` that ANSWERS `DeleteObjects` itself — what each request carried,
 * and whatever the service is being made to say to it — and forwards
 * everything else to the gateway. The keys are read back out of the body, so
 * these cases hold the wire: one request per chunk, each with its own
 * Content-MD5, which S3 requires on this call.
 */
function batchDeletes(answer: (at: number) => Response) {
  const sent: { keys: string[]; md5: string | null; body: Uint8Array }[] = [];
  const send = (async (url: string | URL | Request, init?: RequestInit) => {
    const asked = new URL(url as string | URL);
    if (init?.method !== "POST" || !asked.searchParams.has("delete")) return fetch(url as string | URL, init);
    const body = init.body as Uint8Array;
    const text = new TextDecoder().decode(body);
    const headers = (init.headers ?? {}) as Record<string, string>;
    sent.push({
      keys: [...text.matchAll(/<Key>([^<]*)<\/Key>/g)].map((found) => found[1] as string),
      md5: headers["content-md5"] ?? null,
      body,
    });
    return answer(sent.length);
  }) as typeof fetch;
  return { send, sent };
}

/** What R2 answered the collection that ended, verbatim in shape. */
const slowDown = (): Response =>
  new Response(
    "<Error><Code>ServiceUnavailable</Code><Message>Reduce your concurrent " +
      "request rate for the same object.</Message></Error>",
    { status: 429 },
  );
const deleted = (): Response => new Response("<DeleteResult></DeleteResult>", { status: 200 });

describe("s3 object store: deleting a set of keys", () => {
  let target: S3Target;
  beforeEach(async () => {
    target = await gateway.bucket();
  });
  const keys = Array.from({ length: 2500 }, (_, at) => `main/nar/k${at}.nar.zst`);

  it("sends one DeleteObjects per 1000 keys, each signed with its own Content-MD5", async () => {
    const { send, sent } = batchDeletes(deleted);
    await s3ObjectStore({ target, partSize: PART, send }).deleteMany(keys);
    expect(sent.map((request) => request.keys.length)).toEqual([1000, 1000, 500]);
    expect(sent.flatMap((request) => request.keys)).toEqual(keys);
    expect(sent.map((request) => request.md5)).toEqual(
      sent.map((request) => createHash("md5").update(request.body).digest("base64")),
    );
  });

  it("asks again when the service says it is being asked too fast", async () => {
    // THE INCIDENT: one 429 ended a 6 137-path collection. A service asking
    // for less is not a failure, and the second ask lands.
    const { send, sent } = batchDeletes((at) => (at === 1 ? slowDown() : deleted()));
    await s3ObjectStore({ target, partSize: PART, send }).deleteMany(keys.slice(0, 3));
    expect(sent.length).toBe(2);
    // THE SAME KEYS, all of them: a refused batch is not a partial one.
    expect(sent.map((request) => request.keys)).toEqual([keys.slice(0, 3), keys.slice(0, 3)]);
  });

  it(
    "gives up after five tries, saying what the service said and not its XML",
    async () => {
      const { send, sent } = batchDeletes(slowDown);
      const refused = s3ObjectStore({ target, partSize: PART, send }).deleteMany(keys.slice(0, 3));
      await expect(refused).rejects.toBeInstanceOf(StoreUnavailable);
      await expect(refused).rejects.toThrow(/429 ServiceUnavailable .* after 5 tries/);
      await expect(refused).rejects.toThrow(/Reduce your concurrent request rate/);
      expect(sent.length).toBe(5);
    },
    20_000,
  );
});

describe("s3 object store: an object odu did not write", () => {
  it("is an UnrecordedObject naming the key, never a re-read of its bytes", async () => {
    const target = await gateway.bucket();
    const bytes = new TextEncoder().encode("dropped in by hand");
    const response = await s3Fetch(target, "PUT", "main/nar/x.nar.zst", {
      headers: { "content-length": String(bytes.length) },
      body: bytes as Uint8Array<ArrayBuffer>,
    });
    expect(response.ok).toBe(true);
    const store = s3ObjectStore({ target, partSize: PART });
    const facts = store.facts("main/nar/x.nar.zst");
    await expect(facts).rejects.toBeInstanceOf(UnrecordedObject);
    await facts.catch((err: UnrecordedObject) => expect(err.key).toBe("main/nar/x.nar.zst"));
  });

  it("is one whose bytes no longer measure the size it recorded, when the answer measured them", async () => {
    const target = await gateway.bucket();
    const store = s3ObjectStore({ target, partSize: PART });
    const bytes = new TextEncoder().encode("the bytes the put recorded");
    expect((await store.put("main/nar/y.nar.zst", new Blob([bytes]))).ok).toBe(true);
    // THE BYTES REPLACED BEHIND THE STORE'S BACK, carrying the metadata of
    // the object they displaced and a LENGTH that is not its own.
    const head = await s3Fetch(target, "HEAD", "main/nar/y.nar.zst");
    const meta = Object.fromEntries([...head.headers.entries()].filter(([name]) => name.startsWith("x-amz-meta-")));
    const shorter = new TextEncoder().encode("fewer bytes");
    const put = await s3Fetch(target, "PUT", "main/nar/y.nar.zst", {
      headers: { ...meta, "content-length": String(shorter.length) },
      body: shorter as Uint8Array<ArrayBuffer>,
    });
    expect(put.ok).toBe(true);
    // A PLAIN ANSWER MEASURED THE OBJECT, so the record is still checked.
    await expect(store.facts("main/nar/y.nar.zst")).rejects.toBeInstanceOf(UnrecordedObject);
  });
});

describe("s3 object store: an edge that re-encodes the answer", () => {
  /**
   * AN ANSWER THAT DID NOT MEASURE THE OBJECT, in the two shapes one comes
   * in: a `content-encoding` over a body of its own, and no `content-length`
   * to read at all. Cloudflare in front of R2 sends both at once — measured
   * on `cache.kolu.dev`, a HEAD of a `text/plain` object from a client that
   * accepts an encoding (Bun's `fetch` offers one) answers with
   * `content-encoding` and no length — but the store keys on each
   * independently, and a chunked edge that re-encodes without saying so is
   * the other. The `x-amz-meta-*` the store wrote survive either.
   */
  const reencoding = (encoding: string | null): typeof fetch =>
    (async (url: string | URL | Request, init?: RequestInit) => {
      const response = await fetch(url as string | URL, init);
      if (init?.method !== "HEAD" || !response.ok) return response;
      const headers = new Headers(response.headers);
      headers.delete("content-length");
      if (encoding !== null) headers.set("content-encoding", encoding);
      return new Response(null, { status: response.status, headers });
    }) as typeof fetch;

  /** `nix-cache-info` is the one object of the protocol whose content type an
   *  edge compresses, which is why it alone was refused (#151). */
  const KEY = "main/nix-cache-info";
  const text = "StoreDir: /nix/store\nWantMassQuery: 1\nPriority: 41\n";
  const bytes = new TextEncoder().encode(text);

  for (const encoding of ["gzip", null]) {
    it(`is an object with facts, not one this store did not write (${encoding ?? "no content-encoding"})`, async () => {
      const target = await gateway.bucket();
      const written = s3ObjectStore({ target, partSize: PART });
      expect(await written.put(KEY, new Blob([bytes]), factsOf(bytes), { contentType: "text/plain" })).toEqual({
        ok: true,
        facts: factsOf(bytes),
      });

      const store = s3ObjectStore({ target, partSize: PART, send: reencoding(encoding) });
      // THE RECORD ANSWERS, not the length of a response that carries no bytes.
      expect(await store.facts(KEY)).toEqual(factsOf(bytes));
      expect(await store.head(KEY)).toBe(bytes.length);
      // AND THE REWRITE PATH WORKS: a put of new text over the key is refused
      // with the kept object's facts, which is how the backfill learns the
      // stored text is stale. It used to throw `UnrecordedObject` instead.
      const next = new TextEncoder().encode(`${text}Odu-Origin: https://odu.example\n`);
      expect(await store.put(KEY, new Blob([next]), factsOf(next), { contentType: "text/plain" })).toEqual({
        ok: false,
        refusal: { kind: "exists", key: KEY, facts: factsOf(bytes) },
      });
    });
  }
});

describe("s3 object store: a put killed mid-upload", () => {
  /** The keys of every incomplete multipart upload in the bucket. */
  const uploadsIn = async (target: S3Target): Promise<string[]> => {
    const response = await s3Fetch(target, "GET", "", { query: { uploads: "" } });
    expect(response.ok).toBe(true);
    return [...(await response.text()).matchAll(/<Key>([^<]*)<\/Key>/g)].map((found) => found[1] as string).sort();
  };
  /** What a daemon killed mid-put leaves: an upload with a part, never
   *  completed and never aborted. */
  const abandon = async (target: S3Target, key: string): Promise<void> => {
    const created = await s3Fetch(target, "POST", key, { query: { uploads: "" } });
    const uploadId = /<UploadId>([^<]*)<\/UploadId>/.exec(await created.text())?.[1];
    if (uploadId === undefined) throw new Error(`CreateMultipartUpload ${key}: ${created.status}`);
    const part = new Uint8Array(PART).fill(7);
    const put = await s3Fetch(target, "PUT", key, {
      query: { partNumber: "1", uploadId },
      headers: { "content-length": String(part.length) },
      body: part as Uint8Array<ArrayBuffer>,
    });
    expect(put.ok).toBe(true);
    await put.text();
  };

  it("is aborted by the boot sweep when it began before the boot, and a live one is left", async () => {
    const target = await gateway.bucket();
    await abandon(target, "main/nar/dead.nar.zst");
    await abandon(target, "other/nar/not-ours.nar.zst");
    // `Initiated` is the service's clock, to the second: the boot is placed
    // strictly between the dead upload and the live one.
    await Bun.sleep(1_100);
    const boot = Date.now();
    await Bun.sleep(1_100);
    await abandon(target, "main/nar/live.nar.zst");
    expect(await uploadsIn(target)).toEqual(["main/nar/dead.nar.zst", "main/nar/live.nar.zst", "other/nar/not-ours.nar.zst"]);

    const store = s3ObjectStore({ target, partSize: PART, listPageSize: 1 });
    expect(await store.sweepTemp("main", boot)).toBe(1);
    // Only the bucket's own prefix, and only what began before the boot.
    expect(await uploadsIn(target)).toEqual(["main/nar/live.nar.zst", "other/nar/not-ours.nar.zst"]);
  });
});

describe("s3 object store: round trips", () => {
  /** A `send` that records every request (method and signal), then forwards. */
  const recording = (fail?: (method: string, url: URL) => boolean) => {
    const seen: { method: string; url: URL; signal: AbortSignal | undefined }[] = [];
    const send = (async (url: string | URL | Request, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      const parsed = new URL(String(url));
      seen.push({ method, url: parsed, signal: init?.signal ?? undefined });
      if (fail?.(method, parsed)) return new Response("<Error><Code>InternalError</Code></Error>", { status: 500 });
      return fetch(url, init);
    }) as typeof fetch;
    return { send, seen };
  };

  it("reads with no HEAD: one GET answers absent, size and the first bytes", async () => {
    const target = await gateway.bucket();
    const bytes = new Uint8Array(3 * 1024 * 1024 + 5).map((_, at) => at % 251);
    expect((await s3ObjectStore({ target, partSize: PART }).put("main/nar/r", once(bytes))).ok).toBe(true);
    const { send, seen } = recording();
    const store = s3ObjectStore({ target, partSize: PART, send });

    expect(await store.get("main/nar/missing")).toBeNull();
    expect(seen.map((one) => one.method)).toEqual(["GET"]);

    seen.length = 0;
    const got = await store.get("main/nar/r", { start: 1_000_000, end: 1_000_009 });
    expect(got?.size).toBe(bytes.length);
    expect(new Uint8Array(await new Response(got?.stream).arrayBuffer())).toEqual(bytes.subarray(1_000_000, 1_000_010));
    expect(seen.map((one) => one.method)).toEqual(["GET"]);
  });

  it("keeps one window prefetched, and a cancel aborts every GET in flight", async () => {
    const target = await gateway.bucket();
    const bytes = new Uint8Array(4 * 1024 * 1024).map((_, at) => at % 251);
    expect((await s3ObjectStore({ target, partSize: PART }).put("main/nar/w", once(bytes))).ok).toBe(true);
    // THE PREFETCH IS HELD until the read is cancelled, so a request is in
    // flight when it is: a cancel that came after every GET had answered
    // would not test what happens to one that had not.
    const seen: { method: string; url: URL; signal: AbortSignal | undefined }[] = [];
    const send = (async (url: string | URL | Request, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      const parsed = new URL(String(url));
      seen.push({ method, url: parsed, signal: init?.signal ?? undefined });
      const range = new Headers(init?.headers).get("range");
      if (method === "GET" && range !== null && !range.startsWith("bytes=0-")) {
        const { promise, reject } = Promise.withResolvers<Response>();
        const stop = () => reject(init?.signal?.reason);
        if (init?.signal?.aborted === true) stop();
        else init?.signal?.addEventListener("abort", stop, { once: true });
        return promise;
      }
      return fetch(url as string | URL, init);
    }) as typeof fetch;
    const store = s3ObjectStore({ target, partSize: PART, send });
    const got = await store.get("main/nar/w");
    const reader = (got?.stream as ReadableStream<Uint8Array>).getReader();
    await reader.read();
    // The first window, and the one prefetched behind it — never a third.
    const gets = seen.filter((one) => one.method === "GET");
    expect(gets).toHaveLength(2);
    // ONE SIGNAL FOR EVERY WINDOW, the read's own — as it was before this
    // change.
    expect(new Set(gets.map((one) => one.signal)).size).toBe(1);
    await reader.cancel("enough");
    expect(seen.every((one) => one.signal?.aborted === true)).toBe(true);
    // A CANCELLED READ IS NOT ASKED AGAIN: wait past the loop's first pause
    // (250 ms) and count again. Real time on purpose: the retry's pause is the
    // store's own clock, and there is no event for "no second request".
    await Bun.sleep(400);
    expect(seen.filter((one) => one.method === "GET")).toHaveLength(2);
  });

  // The short window comes from the package's own testing door, so this suite
  // and a consumer's drive their readers with the same lie.
  it("fails the read as a CHANGED OBJECT when a window answers fewer bytes than its range", async () => {
    const target = await gateway.bucket();
    const bytes = new Uint8Array(3 * 1024 * 1024).map((_, at) => at % 251);
    expect((await s3ObjectStore({ target, partSize: PART }).put("main/nar/s", once(bytes))).ok).toBe(true);
    // A later window, and the first one — each is held to its own range: a
    // window that came up short is not the object this read was promised.
    for (const from of [1024 * 1024, 0]) {
      const got = await s3ObjectStore({ target, partSize: PART, send: shortWindowFrom(from) }).get("main/nar/s");
      expect(got?.size).toBe(bytes.length);
      const read = new Response(got?.stream).arrayBuffer();
      await expect(read).rejects.toBeInstanceOf(ObjectChanged);
      await expect(read).rejects.toThrow(
        `main/nar/s changed while it was being read — a window of ${1024 * 1024} bytes answered ${1024 * 1024 - 10}`,
      );
    }
  });

  it("fails the read with the SAME sentence when a later window answers 412", async () => {
    const target = await gateway.bucket();
    const bytes = new Uint8Array(3 * 1024 * 1024).map((_, at) => at % 251);
    expect((await s3ObjectStore({ target, partSize: PART }).put("main/nar/m", once(bytes))).ok).toBe(true);
    // THE KEY REWRITTEN UNDER THE READ, as the service reports it: the
    // `If-Match` on the first window's ETag no longer holds.
    const refusing = (async (url: string | URL | Request, init?: RequestInit) => {
      const range = new Headers(init?.headers).get("range");
      if (range?.startsWith("bytes=1048576-") !== true) return fetch(url, init);
      return new Response("<Error><Code>PreconditionFailed</Code></Error>", { status: 412 });
    }) as typeof fetch;
    const got = await s3ObjectStore({ target, partSize: PART, send: refusing }).get("main/nar/m");
    const read = new Response(got?.stream).arrayBuffer();
    await expect(read).rejects.toBeInstanceOf(ObjectChanged);
    await expect(read).rejects.toThrow("main/nar/m changed while it was being read");
  });

  it("uploads parts in parallel, and one failing part aborts the rest and the upload", async () => {
    const target = await gateway.bucket();
    const bytes = new Uint8Array(4 * PART + 1).map((_, at) => at % 251);
    const { send, seen } = recording((method, url) => method === "PUT" && url.searchParams.get("partNumber") === "2");
    const store = s3ObjectStore({ target, partSize: PART, parallelParts: 4, send });
    await expect(store.put("main/nar/p", once(bytes))).rejects.toThrow("UploadPart");
    expect(await store.head("main/nar/p")).toBeNull();
    // ABORTED ONCE, and nothing left for a sweep to find.
    expect(seen.filter((one) => one.method === "DELETE" && one.url.searchParams.has("uploadId"))).toHaveLength(1);
    const listed = await s3Fetch(target, "GET", "", { query: { uploads: "" } });
    expect(await listed.text()).not.toContain("<Upload>");
  }, 20_000);
});

/** What R2 answered the copy that failed in the pod, and what reaches a
 *  pusher when nothing does: an XML document is not a sentence, so the store
 *  quotes the code and the message out of it. */
const R2_502 =
  '<?xml version="1.0" encoding="UTF-8"?><Error><Code>InternalError</Code>' +
  "<Message>We encountered an internal connectivity issue. Please try again.</Message></Error>";

interface Heard {
  op: string;
  nth: number;
  url: URL;
  headers: Record<string, string>;
  body: Uint8Array | string | undefined;
  signal: AbortSignal | undefined;
}

interface FakeObject {
  bytes: Uint8Array;
  etag: string;
  sha256: string | null;
}

/** What one request is, in the store's own words — the names the store passes
 *  to `ask`, so a case can fail exactly the call it means. */
function opOf(method: string, url: URL, headers: Record<string, string>): string {
  if (method === "POST" && url.searchParams.has("delete")) return "DeleteObjects";
  if (method === "POST" && url.searchParams.has("uploads")) return "CreateMultipartUpload";
  if (method === "PUT" && headers["x-amz-copy-source"] !== undefined) return "UploadPartCopy";
  if (method === "PUT" && url.searchParams.has("partNumber")) return "UploadPart";
  if (method === "POST" && url.searchParams.has("uploadId")) return "CompleteMultipartUpload";
  if (method === "DELETE" && url.searchParams.has("uploadId")) return "AbortMultipartUpload";
  return method;
}

/**
 * AN S3 SERVICE WHOLLY IN MEMORY, through `send` — what a store does with an
 * answer no gateway gives is this suite's question, and a real service cannot
 * be made to answer `502` on the third part of one upload.
 *
 * `answer` sees each request before the default handling and may answer it
 * (a promise included, for a silence) or return null to let the fake serve
 * the object it holds. Everything the fake handed out is in `heard`, in
 * order, so a case can say how many times a call was made and with what.
 */
function memoryS3(answer?: (heard: Heard) => Response | Promise<Response> | null) {
  const objects = new Map<string, FakeObject>();
  const uploads = new Map<string, { key: string; parts: Map<number, Uint8Array> }>();
  const heard: Heard[] = [];
  const counts = new Map<string, number>();
  let uploadIds = 0;
  const keyOf = (url: URL): string => decodeURIComponent(url.pathname).split("/").slice(2).join("/");
  const send = (async (url: string | URL | Request, init?: RequestInit) => {
    const asked = new URL(String(url));
    const headers = Object.fromEntries(new Headers(init?.headers).entries());
    const method = init?.method ?? "GET";
    const op = opOf(method, asked, headers);
    const nth = (counts.get(op) ?? 0) + 1;
    counts.set(op, nth);
    const raw = init?.body;
    const body =
      typeof raw === "string" ? raw : raw instanceof Uint8Array ? new Uint8Array(raw) : undefined;
    const entry: Heard = { op, nth, url: asked, headers, body, signal: init?.signal ?? undefined };
    heard.push(entry);
    const staged = answer?.(entry);
    if (staged !== null && staged !== undefined) return await staged;
    const key = keyOf(asked);
    switch (op) {
      case "CreateMultipartUpload": {
        uploadIds += 1;
        const id = `u${uploadIds}`;
        uploads.set(id, { key, parts: new Map() });
        return new Response(`<InitiateMultipartUploadResult><UploadId>${id}</UploadId></InitiateMultipartUploadResult>`);
      }
      case "UploadPartCopy": {
        const uploadId = asked.searchParams.get("uploadId") ?? "";
        uploads.get(uploadId)?.parts.set(Number(asked.searchParams.get("partNumber")), new Uint8Array(0));
        return new Response('<CopyPartResult><ETag>"copy"</ETag></CopyPartResult>');
      }
      case "UploadPart": {
        const uploadId = asked.searchParams.get("uploadId") ?? "";
        const partNumber = Number(asked.searchParams.get("partNumber"));
        uploads.get(uploadId)?.parts.set(partNumber, body instanceof Uint8Array ? body : new Uint8Array(0));
        return new Response("", { headers: { etag: `"p${partNumber}"` } });
      }
      case "CompleteMultipartUpload": {
        const uploadId = asked.searchParams.get("uploadId") ?? "";
        const upload = uploads.get(uploadId);
        const parts = [...(upload?.parts ?? new Map<number, Uint8Array>())]
          .sort(([a], [b]) => a - b)
          .map(([, bytes]) => bytes);
        const bytes = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
        let at = 0;
        for (const part of parts) {
          bytes.set(part, at);
          at += part.length;
        }
        if (upload !== undefined) objects.set(upload.key, { bytes, etag: `"o${uploadId}"`, sha256: null });
        uploads.delete(uploadId);
        return new Response("<CompleteMultipartUploadResult><ETag>\"done\"</ETag></CompleteMultipartUploadResult>");
      }
      case "AbortMultipartUpload": {
        uploads.delete(asked.searchParams.get("uploadId") ?? "");
        return new Response(null, { status: 204 });
      }
      case "PUT": {
        const bytes = body instanceof Uint8Array ? body : new Uint8Array(0);
        if (headers["if-none-match"] === "*" && objects.has(key)) {
          return new Response("<Error><Code>PreconditionFailed</Code></Error>", { status: 412 });
        }
        objects.set(key, {
          bytes,
          etag: `"o${key}"`,
          sha256: headers["x-amz-meta-odu-sha256"] ?? null,
        });
        return new Response("", { headers: { etag: `"o${key}"` } });
      }
      case "HEAD": {
        const found = objects.get(key);
        if (found === undefined) return new Response(null, { status: 404 });
        const headers: Record<string, string> = {
          "content-length": String(found.bytes.length),
          "x-amz-meta-odu-size": String(found.bytes.length),
          etag: found.etag,
        };
        if (found.sha256 !== null) headers["x-amz-meta-odu-sha256"] = found.sha256;
        return new Response(null, { status: 200, headers });
      }
      case "GET": {
        const found = objects.get(key);
        if (found === undefined) return new Response(null, { status: 404 });
        const ranged = /^bytes=(\d+)-(\d+)$/.exec(headers["range"] ?? "");
        if (ranged === null) {
          return new Response(found.bytes as Uint8Array<ArrayBuffer>, { headers: { etag: found.etag } });
        }
        const start = Number(ranged[1]);
        const end = Math.min(Number(ranged[2]), found.bytes.length - 1);
        return new Response(found.bytes.slice(start, end + 1) as Uint8Array<ArrayBuffer>, {
          status: 206,
          headers: {
            "content-range": `bytes ${start}-${end}/${found.bytes.length}`,
            "content-length": String(end - start + 1),
            etag: found.etag,
          },
        });
      }
      case "DELETE": {
        objects.delete(key);
        return new Response(null, { status: 204 });
      }
      default:
        return new Response("<Error><Code>NotImplemented</Code></Error>", { status: 501 });
    }
  }) as typeof fetch;
  return { send, heard, objects, uploads };
}

/** An answer that never comes, rejecting with the caller's own abort reason
 *  when it comes — which is what `fetch` does. */
const silent = (signal: AbortSignal | undefined): Promise<Response> => {
  const { promise, reject } = Promise.withResolvers<Response>();
  if (signal === undefined) return promise;
  const stop = () => reject(signal.reason);
  if (signal.aborted) stop();
  else signal.addEventListener("abort", stop, { once: true });
  return promise;
};

describe("s3 object store: a service that is failing", () => {
  const target: S3Target = {
    endpoint: new URL("http://127.0.0.1:1"),
    bucket: "b",
    region: "auto",
    accessKeyId: "k",
    secretAccessKey: "s",
  };
  const copied = { size: 10, sha256: "0".repeat(64) };
  const R2_SAID = "502 InternalError (We encountered an internal connectivity issue. Please try again.)";

  it("asks UploadPartCopy again when it answers the pod's 502 once", async () => {
    const pressure: { what: string; said: string; tries: number }[] = [];
    const fake = memoryS3(({ op, nth }) =>
      op === "UploadPartCopy" && nth === 1 ? new Response(R2_502, { status: 502 }) : null,
    );
    const store = s3ObjectStore({ target, send: fake.send, onPressure: (pressed) => pressure.push(pressed) });
    expect(await store.copy?.("main/nar/.tmp-x", "main/nar/a.nar.zst", { facts: copied })).toBe("stored");
    expect(fake.heard.filter((heard) => heard.op === "UploadPartCopy")).toHaveLength(2);
    expect(pressure).toEqual([
      { what: "UploadPartCopy main/nar/a.nar.zst", said: R2_SAID, tries: 1 },
    ]);
  });

  it(
    "gives up after five tries with a StoreUnavailable a pusher may be shown",
    async () => {
      const fake = memoryS3(({ op }) => (op === "UploadPartCopy" ? new Response(R2_502, { status: 502 }) : null));
      const pressure: { what: string; said: string; tries: number }[] = [];
      const store = s3ObjectStore({ target, send: fake.send, onPressure: (pressed) => pressure.push(pressed) });
      let caught: unknown;
      await store.copy?.("main/nar/.tmp-x", "main/nar/a.nar.zst", { facts: copied }).catch((err: unknown) => {
        caught = err;
      });
      expect(caught).toBeInstanceOf(StoreUnavailable);
      const refused = caught instanceof StoreUnavailable ? caught : null;
      expect(refused?.tries).toBe(5);
      expect(refused?.what).toBe("UploadPartCopy main/nar/a.nar.zst");
      expect(refused?.message).toBe(
        "UploadPartCopy main/nar/a.nar.zst: " + R2_SAID + " after 5 tries",
      );
      // FOUR, NOT FIVE: the last try ends the loop and is reported by the
      // failure above, with its sentence and tries.
      expect(pressure.map((pressed) => pressed.tries)).toEqual([1, 2, 3, 4]);
      expect(fake.heard.filter((heard) => heard.op === "UploadPartCopy")).toHaveLength(5);
      expect(fake.heard.filter((heard) => heard.op === "AbortMultipartUpload")).toHaveLength(1);
    },
    20_000,
  );

  it("asks each kind of call again after one fault, and sends the same bytes again", async () => {
    {
      // CreateMultipartUpload — a 429.
      const fake = memoryS3(({ op, nth }) =>
        op === "CreateMultipartUpload" && nth === 1 ? new Response(R2_502, { status: 429 }) : null,
      );
      const store = s3ObjectStore({ target, send: fake.send });
      expect(await store.copy?.("main/nar/.tmp-x", "main/nar/c", { facts: copied })).toBe("stored");
      expect(fake.heard.filter((heard) => heard.op === "CreateMultipartUpload")).toHaveLength(2);
    }
    {
      // CompleteMultipartUpload — a 500.
      const fake = memoryS3(({ op, nth }) =>
        op === "CompleteMultipartUpload" && nth === 1 ? new Response(R2_502, { status: 500 }) : null,
      );
      const store = s3ObjectStore({ target, send: fake.send });
      expect(await store.copy?.("main/nar/.tmp-x", "main/nar/d", { facts: copied })).toBe("stored");
      expect(fake.heard.filter((heard) => heard.op === "CompleteMultipartUpload")).toHaveLength(2);
    }
    {
      // HEAD — a 503, through `facts`.
      const fake = memoryS3(({ op, nth }) => (op === "HEAD" && nth === 1 ? new Response(R2_502, { status: 503 }) : null));
      const bytes = new TextEncoder().encode("recorded");
      const sha256 = createHash("sha256").update(bytes).digest("hex");
      fake.objects.set("main/nar/h.nar.zst", { bytes, etag: '"h"', sha256 });
      const store = s3ObjectStore({ target, send: fake.send });
      expect(await store.facts("main/nar/h.nar.zst")).toEqual({ size: bytes.length, sha256 });
      expect(fake.heard.filter((heard) => heard.op === "HEAD")).toHaveLength(2);
    }
    {
      // The one-part PUT — a 504.
      const fake = memoryS3(({ op, nth }) => (op === "PUT" && nth === 1 ? new Response(R2_502, { status: 504 }) : null));
      const bytes = new TextEncoder().encode("one part");
      const store = s3ObjectStore({ target, send: fake.send, partSize: PART });
      expect(await store.put("main/nar/s.nar.zst", new Blob([bytes]))).toEqual({ ok: true, facts: factsOf(bytes) });
      expect(fake.heard.filter((heard) => heard.op === "PUT")).toHaveLength(2);
    }
    {
      // UploadPart — a 429, and the retry carries the bytes the first did.
      const fake = memoryS3(({ op, nth }) => (op === "UploadPart" && nth === 1 ? new Response(R2_502, { status: 429 }) : null));
      const bytes = new Uint8Array(PART + 1).map((_, at) => at % 251);
      const store = s3ObjectStore({ target, send: fake.send, partSize: PART, parallelParts: 1 });
      expect(await store.put("main/nar/l.nar.zst", new Blob([bytes]), factsOf(bytes))).toEqual({
        ok: true,
        facts: factsOf(bytes),
      });
      const parts = fake.heard.filter((heard) => heard.op === "UploadPart");
      expect(parts).toHaveLength(3);
      expect(parts[0]?.body).toEqual(parts[1]?.body);
    }
    {
      // A GET window — a 500.
      const fake = memoryS3(({ op, nth }) => (op === "GET" && nth === 1 ? new Response(R2_502, { status: 500 }) : null));
      const bytes = new Uint8Array(1024).map((_, at) => at % 251);
      fake.objects.set("main/nar/g.nar.zst", { bytes, etag: '"g"', sha256: null });
      const got = await s3ObjectStore({ target, send: fake.send }).get("main/nar/g.nar.zst");
      expect(got).not.toBeNull();
      if (got === null) return;
      expect(new Uint8Array(await new Response(got.stream).arrayBuffer())).toEqual(bytes);
      expect(fake.heard.filter((heard) => heard.op === "GET")).toHaveLength(2);
    }
    {
      // DELETE — a 503.
      const fake = memoryS3(({ op, nth }) => (op === "DELETE" && nth === 1 ? new Response(R2_502, { status: 503 }) : null));
      const store = s3ObjectStore({ target, send: fake.send });
      await store.delete("main/nar/z.nar.zst");
      expect(fake.heard.filter((heard) => heard.op === "DELETE")).toHaveLength(2);
    }
  });

  it("asks again when the connection threw, and never quotes the endpoint", async () => {
    const pressure: { what: string; said: string; tries: number }[] = [];
    const reset = Object.assign(new Error("The socket connection was closed unexpectedly."), {
      code: "ECONNRESET",
      path: "http://127.0.0.1:1/b/main/nar/a.nar.zst",
    });
    const fake = memoryS3(({ op, nth }) => {
      if (op === "UploadPartCopy" && nth === 1) throw reset;
      return null;
    });
    const store = s3ObjectStore({ target, send: fake.send, onPressure: (pressed) => pressure.push(pressed) });
    expect(await store.copy?.("main/nar/.tmp-x", "main/nar/a.nar.zst", { facts: copied })).toBe("stored");
    expect(pressure).toHaveLength(1);
    expect(pressure[0]?.said).toBe("nothing answered in 0 s (ECONNRESET)");
    expect(pressure[0]?.said).not.toContain("127.0.0.1");
    expect(pressure[0]?.said).not.toContain("socket connection");
  });

  it("starts no further try once its budget has passed", async () => {
    const fake = memoryS3(({ op }) => {
      if (op !== "UploadPartCopy") return null;
      setSystemTime(new Date(Date.now() + 300_000));
      throw new DOMException("The operation timed out.", "TimeoutError");
    });
    try {
      const pressure: { what: string; said: string; tries: number }[] = [];
      let caught: unknown;
      await s3ObjectStore({ target, send: fake.send, onPressure: (pressed) => pressure.push(pressed) })
        .copy?.("main/nar/.tmp-x", "main/nar/a.nar.zst", { facts: copied })
        .catch((err: unknown) => {
          caught = err;
        });
      expect(caught).toBeInstanceOf(StoreUnavailable);
      const refused = caught instanceof StoreUnavailable ? caught : null;
      expect(refused?.tries).toBe(1);
      expect(refused?.message).toBe(
        "UploadPartCopy main/nar/a.nar.zst: nothing answered in 300 s (TimeoutError)",
      );
      // NOTHING WAS ASKED AGAIN, so nothing is reported as if it were.
      expect(pressure).toEqual([]);
      expect(fake.heard.filter((heard) => heard.op === "UploadPartCopy")).toHaveLength(1);
    } finally {
      setSystemTime();
    }
  });

  it("asks a refusal once, and does not call it a store that is unavailable", async () => {
    const fake = memoryS3(({ op }) =>
      op === "UploadPartCopy" ? new Response("<Error><Code>AccessDenied</Code></Error>", { status: 403 }) : null,
    );
    let caught: unknown;
    await s3ObjectStore({ target, send: fake.send })
      .copy?.("main/nar/.tmp-x", "main/nar/a.nar.zst", { facts: copied })
      .catch((err: unknown) => {
        caught = err;
      });
    expect(caught).not.toBeInstanceOf(StoreUnavailable);
    expect((caught as Error).message).toContain("403 AccessDenied");
    expect((caught as Error).message).toContain("UploadPartCopy main/nar/a.nar.zst");
    expect(fake.heard.filter((heard) => heard.op === "UploadPartCopy")).toHaveLength(1);
  });

  it(
    "tells a caller's abort from the store's silence",
    async () => {
      const bytes = new Uint8Array(2 * PART + 1).map((_, at) => at % 251);
      const fake = memoryS3(({ op, url, signal }) => {
        if (op !== "UploadPart") return null;
        return url.searchParams.get("partNumber") === "2"
          ? new Response(R2_502, { status: 500 })
          : silent(signal);
      });
      const store = s3ObjectStore({ target, send: fake.send, partSize: PART, parallelParts: 4 });
      let caught: unknown;
      await store.put("main/nar/p.nar.zst", new Blob([bytes]), factsOf(bytes)).catch((err: unknown) => {
        caught = err;
      });
      expect(caught).toBeInstanceOf(StoreUnavailable);
      const parts = fake.heard.filter((heard) => heard.op === "UploadPart");
      expect(parts.filter((heard) => heard.url.searchParams.get("partNumber") === "2")).toHaveLength(5);
      for (const number of ["1", "3"]) {
        expect(parts.filter((heard) => heard.url.searchParams.get("partNumber") === number)).toHaveLength(1);
      }
    },
    20_000,
  );

  it("cuts a request that never answered at its limit, and moves on", async () => {
    const fake = memoryS3(({ op, signal }) => {
      if (op !== "UploadPartCopy") return null;
      const { promise, reject } = Promise.withResolvers<Response>();
      const stop = () => {
        setSystemTime(new Date(Date.now() + 60_000));
        reject(signal?.reason);
      };
      if (signal?.aborted === true) stop();
      else signal?.addEventListener("abort", stop, { once: true });
      return promise;
    });
    try {
      let caught: unknown;
      await s3ObjectStore({ target, send: fake.send, answerLimitMs: 50 })
        .copy?.("main/nar/.tmp-x", "main/nar/a.nar.zst", { facts: copied })
        .catch((err: unknown) => {
          caught = err;
        });
      expect(caught).toBeInstanceOf(StoreUnavailable);
      const refused = caught instanceof StoreUnavailable ? caught : null;
      expect(refused?.tries).toBe(1);
      expect(refused?.message).toBe(
        "UploadPartCopy main/nar/a.nar.zst: nothing answered in 60 s (TimeoutError)",
      );
      expect(fake.heard.filter((heard) => heard.op === "UploadPartCopy")).toHaveLength(1);
      expect(fake.heard.filter((heard) => heard.op === "AbortMultipartUpload")).toHaveLength(1);
    } finally {
      setSystemTime();
    }
  });

  it("limits the whole small answer, not only its headers", async () => {
    const pressure: { what: string; said: string; tries: number }[] = [];
    const fake = memoryS3(({ op, nth, signal }) => {
      if (op !== "CreateMultipartUpload" || nth !== 1) return null;
      return new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode("<Initiate"));
            const stop = () => controller.error(signal?.reason);
            if (signal?.aborted === true) stop();
            else signal?.addEventListener("abort", stop, { once: true });
          },
        }),
      );
    });
    const store = s3ObjectStore({
      target,
      send: fake.send,
      answerLimitMs: 50,
      onPressure: (pressed) => pressure.push(pressed),
    });
    expect(await store.copy?.("main/nar/.tmp-x", "main/nar/e", { facts: copied })).toBe("stored");
    expect(pressure).toHaveLength(1);
    expect(pressure[0]?.said.startsWith("nothing answered")).toBe(true);
  });

  it("grows a copy's limit with the bytes it moves", async () => {
    // REAL TIME, on purpose: the limit is the store's own real timer. Both
    // waits are under half a second and the store's default is scaled down to
    // 100 ms by `answerLimitMs`.
    const later = (ms: number, signal: AbortSignal | undefined): Promise<Response> => {
      const { promise, resolve, reject } = Promise.withResolvers<Response>();
      const timer = setTimeout(
        () => resolve(new Response('<CopyPartResult><ETag>"late"</ETag></CopyPartResult>')),
        ms,
      );
      const stop = () => {
        clearTimeout(timer);
        reject(signal?.reason);
      };
      if (signal?.aborted === true) stop();
      else signal?.addEventListener("abort", stop, { once: true });
      return promise;
    };
    const copyOf = async (size: number) => {
      const pressure: { what: string; said: string; tries: number }[] = [];
      const fake = memoryS3(({ op, nth, signal }) =>
        op === "UploadPartCopy" && nth === 1 ? later(250, signal) : null,
      );
      const store = s3ObjectStore({
        target,
        send: fake.send,
        answerLimitMs: 100,
        onPressure: (pressed) => pressure.push(pressed),
      });
      const outcome = await store.copy?.("main/nar/.tmp-x", "main/nar/a", {
        facts: { size, sha256: "0".repeat(64) },
      });
      return { outcome, pressure };
    };
    // ONE FULL PART: 100 ms × (1 + 4) = 500 ms, so 250 ms is an answer.
    const large = await copyOf(1024 ** 3);
    expect(large.outcome).toBe("stored");
    expect(large.pressure).toEqual([]);
    // A SIXTEENTH OF A PART: about 106 ms, so the same 250 ms is a silence.
    const small = await copyOf(16 * 1024 * 1024);
    expect(small.outcome).toBe("stored");
    expect(small.pressure).toHaveLength(1);
    expect(small.pressure[0]?.said.startsWith("nothing answered")).toBe(true);
  });

  it("grows the limit with the work a one-part put carries", async () => {
    // THE ONE-PART PUT STILL SCALES: a body near `partSize` gets about 500 ms
    // at this base, and a 1 KiB body gets the base 100 ms.
    const later = (ms: number, signal: AbortSignal | undefined): Promise<Response> => {
      const { promise, resolve, reject } = Promise.withResolvers<Response>();
      const timer = setTimeout(
        () => resolve(new Response("", { status: 200, headers: { etag: '"put"' } })),
        ms,
      );
      const stop = () => {
        clearTimeout(timer);
        reject(signal?.reason);
      };
      if (signal?.aborted === true) stop();
      else signal?.addEventListener("abort", stop, { once: true });
      return promise;
    };
    const putting = async (size: number) => {
      const pressure: { what: string; said: string; tries: number }[] = [];
      const bytes = new Uint8Array(size).fill(7);
      const fake = memoryS3(({ op, nth, signal }) =>
        op === "PUT" && nth === 1 ? later(250, signal) : null,
      );
      const store = s3ObjectStore({
        target,
        send: fake.send,
        partSize: PART,
        answerLimitMs: 100,
        onPressure: (pressed) => pressure.push(pressed),
      });
      const outcome = await store.put("main/nar/p.nar.zst", new Blob([bytes]), factsOf(bytes));
      return { outcome, pressure };
    };
    // A BODY NEARLY A FULL PART: its limit is nearly 500 ms, so 250 ms lands.
    const large = await putting(PART - 1);
    expect(large.outcome.ok).toBe(true);
    expect(large.pressure).toEqual([]);
    // A KIBIBYTE: about 100 ms, so the first 250 ms answer is cut, the retry
    // lands at once, and one try was asked again.
    const small = await putting(1024);
    expect(small.outcome.ok).toBe(true);
    expect(small.pressure).toHaveLength(1);
    expect(small.pressure[0]?.said.startsWith("nothing answered")).toBe(true);
  });

  it("reports a slow try with its status and limit", async () => {
    const slow: { what: string; ms: number; limitMs: number; status: number | null }[] = [];
    const facts = { size: 10, sha256: "a".repeat(64) };
    const fake = memoryS3(({ op, nth }) => {
      if (op !== "HEAD" || nth !== 1) return null;
      return (async () => {
        await Bun.sleep(100);
        return new Response(null, {
          status: 200,
          headers: {
            "content-length": String(facts.size),
            "x-amz-meta-odu-size": String(facts.size),
            "x-amz-meta-odu-sha256": facts.sha256,
            etag: '"h"',
          },
        });
      })();
    });
    const store = s3ObjectStore({
      target,
      send: fake.send,
      answerLimitMs: 300,
      onSlow: (one) => slow.push(one),
    });
    expect(await store.facts("main/nar/slow")).toEqual(facts);
    expect(slow).toHaveLength(1);
    expect(slow[0]).toMatchObject({ what: "HEAD main/nar/slow", limitMs: 300, status: 200 });
    expect(slow[0]?.ms).toBeGreaterThanOrEqual(100);
    expect(slow[0]?.ms).toBeLessThan(300);
  });

  it("does not report a fast try", async () => {
    const slow: { what: string; ms: number; limitMs: number; status: number | null }[] = [];
    const fake = memoryS3();
    fake.objects.set("main/nar/fast", { bytes: new Uint8Array(4), etag: '"f"', sha256: null });
    const store = s3ObjectStore({
      target,
      send: fake.send,
      answerLimitMs: 300,
      onSlow: (one) => slow.push(one),
    });
    expect(await store.head("main/nar/fast")).toBe(4);
    expect(slow).toEqual([]);
  });

  it("reports a slow answer that failed, with the store's status", async () => {
    const slow: { what: string; ms: number; limitMs: number; status: number | null }[] = [];
    const fake = memoryS3(({ op }) => {
      if (op !== "GET") return null;
      return (async () => {
        await Bun.sleep(100);
        setSystemTime(new Date(Date.now() + 300_000));
        return new Response("<Error><Code>InternalError</Code></Error>", { status: 502 });
      })();
    });
    try {
      await s3ObjectStore({ target, send: fake.send, answerLimitMs: 300, onSlow: (one) => slow.push(one) })
        .get("main/nar/x")
        .catch(() => {});
      expect(slow).toHaveLength(1);
      expect(slow[0]).toMatchObject({ what: "GET main/nar/x", limitMs: 300, status: 502 });
    } finally {
      setSystemTime();
    }
  });

  it("reports no status for an answer cut after its headers", async () => {
    const slow: { what: string; ms: number; limitMs: number; status: number | null }[] = [];
    // A COPY WHOSE HEADERS ARRIVE 200 AND WHOSE BODY NEVER ENDS: the limit cuts
    // the answer, so the store never answered it — the trial must not count it
    // as an answer that came late.
    const fake = memoryS3(({ op, signal }) => {
      if (op !== "UploadPartCopy") return null;
      return new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode("<CopyPartResult>"));
            const stop = () => controller.error(signal?.reason);
            if (signal?.aborted === true) stop();
            else signal?.addEventListener("abort", stop, { once: true });
          },
        }),
        { status: 200, headers: { etag: '"cut"' } },
      );
    });
    // PAST THE LOOP'S BUDGET, so the one cut try is all there is.
    const jump = setTimeout(() => setSystemTime(new Date(Date.now() + 300_000)), 100);
    try {
      let caught: unknown;
      await s3ObjectStore({ target, send: fake.send, answerLimitMs: 300, onSlow: (one) => slow.push(one) })
        .copy?.("main/nar/.tmp-x", "main/nar/a", { facts: copied })
        .catch((err: unknown) => {
          caught = err;
        });
      expect(caught).toBeInstanceOf(StoreUnavailable);
      expect(slow).toHaveLength(1);
      expect(slow[0]).toMatchObject({ what: "UploadPartCopy main/nar/a", status: null });
      // A TEN-BYTE COPY IS THE BASE LIMIT: 300 ms here, to the millisecond.
      expect(Math.abs((slow[0]?.limitMs ?? 0) - 300)).toBeLessThanOrEqual(1);
    } finally {
      clearTimeout(jump);
      setSystemTime();
    }
  });

  it("reports a try cut at its limit with no status", async () => {
    const slow: { what: string; ms: number; limitMs: number; status: number | null }[] = [];
    const fake = memoryS3(({ op, signal }) => (op === "GET" ? silent(signal) : null));
    // PAST THE LOOP'S BUDGET, so the one cut try is all there is.
    const jump = setTimeout(() => setSystemTime(new Date(Date.now() + 300_000)), 100);
    try {
      await s3ObjectStore({ target, send: fake.send, answerLimitMs: 300, onSlow: (one) => slow.push(one) })
        .get("main/nar/x")
        .catch(() => {});
      expect(slow).toHaveLength(1);
      expect(slow[0]).toMatchObject({ what: "GET main/nar/x", limitMs: 300, status: null });
      expect(slow[0]?.ms).toBeGreaterThanOrEqual(300_000);
    } finally {
      clearTimeout(jump);
      setSystemTime();
    }
  });

  it("reports nothing for a try the caller aborted", async () => {
    const slow: { what: string; ms: number; limitMs: number; status: number | null }[] = [];
    const held = (signal: AbortSignal | undefined): Promise<Response> => {
      const { promise, reject } = Promise.withResolvers<Response>();
      const stop = () => reject(signal?.reason);
      if (signal?.aborted === true) stop();
      else signal?.addEventListener("abort", stop, { once: true });
      return promise;
    };
    const bytes = new Uint8Array(4 * 1024 * 1024).map((_, at) => at % 251);
    const fake = memoryS3(({ op, headers, signal }) => {
      if (op !== "GET") return null;
      return (headers["range"] ?? "").startsWith("bytes=0-") ? null : held(signal);
    });
    fake.objects.set("main/nar/w", { bytes, etag: '"w"', sha256: null });
    const store = s3ObjectStore({
      target,
      send: fake.send,
      answerLimitMs: 300,
      onSlow: (one) => slow.push(one),
    });
    const got = await store.get("main/nar/w");
    const reader = (got?.stream as ReadableStream<Uint8Array>).getReader();
    await reader.read();
    // PAST THE SLOW THRESHOLD (a sixth of 300 ms), then cancelled while the
    // prefetch is still in flight.
    await Bun.sleep(100);
    await reader.cancel("enough");
    expect(slow).toEqual([]);
  });

  it("lets the reader own a GET's body once its headers are in", async () => {
    const bytes = new Uint8Array(1024).map((_, at) => at % 251);
    const fake = memoryS3(({ op, nth, signal }) => {
      if (op !== "GET" || nth !== 1) return null;
      return new Response(
        new ReadableStream({
          start(controller) {
            // THE BODY FAILS WITH THE SIGNAL IT WAS SENT, as a real `fetch`
            // body does: if the header limit ever reached the body, this read
            // would reject rather than finish.
            const stop = () => controller.error(signal?.reason);
            if (signal?.aborted === true) stop();
            else signal?.addEventListener("abort", stop, { once: true });
            setTimeout(() => {
              controller.enqueue(bytes);
              controller.close();
            }, 200);
          },
        }),
        {
          status: 206,
          headers: {
            "content-range": `bytes 0-${bytes.length - 1}/${bytes.length}`,
            etag: '"slow"',
          },
        },
      );
    });
    const got = await s3ObjectStore({ target, send: fake.send, answerLimitMs: 50 }).get("main/nar/slow");
    expect(got).not.toBeNull();
    if (got === null) return;
    expect(new Uint8Array(await new Response(got.stream).arrayBuffer())).toEqual(bytes);
  });

  it(
    "cuts an error document that never ends, under the same limit",
    async () => {
      const fake = memoryS3(({ op }) => {
        if (op !== "GET") return null;
        return new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode("<Error><Code>InternalError</Code>"));
              // …and never closes: the error document has no end.
            },
          }),
          { status: 502 },
        );
      });
      let caught: unknown;
      await s3ObjectStore({ target, send: fake.send, answerLimitMs: 50 })
        .get("main/nar/x")
        .catch((err: unknown) => {
          caught = err;
        });
      expect(caught).toBeInstanceOf(StoreUnavailable);
      const refused = caught instanceof StoreUnavailable ? caught : null;
      expect(refused?.what).toBe("GET main/nar/x");
      expect(refused?.said).toBe("nothing answered in 0 s (TimeoutError)");
      expect(refused?.tries).toBe(5);
      expect(fake.heard.filter((heard) => heard.op === "GET")).toHaveLength(5);
    },
    20_000,
  );

  it(
    "cuts a GET whose headers never come at the limit, and names the GET",
    async () => {
      const fake = memoryS3(({ op, signal }) => (op === "GET" ? silent(signal) : null));
      let caught: unknown;
      await s3ObjectStore({ target, send: fake.send, answerLimitMs: 50 })
        .get("main/nar/silent")
        .catch((err: unknown) => {
          caught = err;
        });
      expect(caught).toBeInstanceOf(StoreUnavailable);
      const refused = caught instanceof StoreUnavailable ? caught : null;
      expect(refused?.what).toBe("GET main/nar/silent");
      expect(refused?.said).toBe("nothing answered in 0 s (TimeoutError)");
      expect(fake.heard.filter((heard) => heard.op === "GET")).toHaveLength(5);
    },
    20_000,
  );

  it(
    "aborts the GET it gave up on when the read ends",
    async () => {
      const fake = memoryS3(({ op, signal }) => (op === "GET" ? silent(signal) : null));
      await s3ObjectStore({ target, send: fake.send, answerLimitMs: 50 })
        .get("main/nar/silent")
        .catch(() => {});
      const gets = fake.heard.filter((heard) => heard.op === "GET");
      // ONE SIGNAL, THE READ'S OWN — as before this change, not one per
      // request.
      expect(new Set(gets.map((heard) => heard.signal)).size).toBe(1);
      expect(gets.every((heard) => heard.signal?.aborted === true)).toBe(true);
    },
    20_000,
  );
});
