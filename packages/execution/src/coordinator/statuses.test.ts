import { afterEach, describe, expect, it, jest } from "bun:test";
import { EMPTY_POSTING } from "@odu/run-client/surface";
import type {
  Forge,
  ForgeOutcome,
  ForgeResult,
  RemoteStatus,
  StatusPayload,
} from "../common/forge";
import { parseTag } from "./statusOrder";
import {
  fetchUrlFor,
  interruptStatus,
  parseGithubRemote,
  postingEqual,
  StatusPoster,
  type StatusPosterOptions,
  statusFor,
} from "./statuses";

/**
 * The Forge a delivery suite needs: the two status operations over one
 * in-memory GitHub, where every post `send` acknowledges lands — so a check
 * read finds it. The other operations refuse rather than answering a
 * plausible empty result, so a suite that reached one by accident says so.
 */
function forgeOf(parts: {
  send?: (payload: StatusPayload) => Promise<ForgeResult>;
} = {}): Forge {
  const github = new MemoryGithub();
  return {
    postStatus: async (request) => {
      const result = parts.send === undefined ? { ok: true as const } : await parts.send(request.payload);
      if (result.ok) github.append(request.payload);
      return result;
    },
    listStatuses: async ({ newerThan }) => ({ ok: true, value: github.list(newerThan) }),
    defaultBranch: async () => ({ ok: false, error: "not a statuses concern" }),
    readRuleset: async () => ({ ok: false, error: "not a statuses concern" }),
    createRuleset: async () => ({ ok: false, error: "not a statuses concern" }),
    replaceRuleset: async () => ({ ok: false, error: "not a statuses concern" }),
  };
}

/** A poster whose Forge is built from the status fakes under test. The suite
 *  says which status operation it is faking; the poster still receives a
 *  Forge, which is the only seam it knows. Its run tag is `t`. */
function makePoster(
  opts: Omit<StatusPosterOptions, "forge" | "runTag"> & {
    send?: (payload: StatusPayload) => Promise<ForgeResult>;
  },
): StatusPoster {
  const { send, ...rest } = opts;
  return new StatusPoster({ ...rest, runTag: "t", forge: forgeOf({ send }) });
}

/** bun:test's fake timers advance synchronously — there is no
 *  `advanceTimersByTimeAsync`. Drain the microtask queue on both sides of the
 *  advance: before, so the promise chains that arm the timers (the poster's
 *  send queue arms its hang-timeout inside a `.then`) have actually armed them
 *  when the clock moves; after, so the chains those timers kicked off have
 *  settled before the assertion runs. The async advance this replaces
 *  interleaved both itself. */
async function advanceTimersByTimeAsync(ms: number): Promise<void> {
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
  jest.advanceTimersByTime(ms);
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
}

// The context/description/log-path formats are byte-compatible with what
// justci posted (verified against live statuses on merged kolu PRs) — these
// strings are what branch protection matches on. The log-path rule itself is
// `@odu/run-client/nodeId`'s; its own suite pins the spelling there.
describe("statusFor", () => {
  const id = "ci::unit@x86_64-linux";
  const log = ".ci/abc1234/x86_64-linux/ci::unit.log";

  it("posts pending/success/failure in justci's wording", () => {
    expect(statusFor(id, "running", null, "abc1234")).toEqual({
      state: "pending",
      context: id,
      description: `Running: ${log}`,
    });
    expect(statusFor(id, "ok", 25_000, "abc1234")).toEqual({
      state: "success",
      context: id,
      description: `Succeeded (25s): ${log}`,
    });
    expect(statusFor(id, "failed", 8_000, "abc1234")).toEqual({
      state: "failure",
      context: id,
      description: `Failed (8s): ${log}`,
    });
  });

  it("maps infrastructure death to GitHub's error state", () => {
    expect(statusFor(id, "errored", 60_000, "abc1234")).toEqual({
      state: "error",
      context: id,
      description: `Errored (1m0s): ${log}`,
    });
  });

  // An absent required context is what correctly blocks the merge.
  it("posts nothing for skipped and pending", () => {
    expect(statusFor(id, "skipped", null, "abc1234")).toBeNull();
    expect(statusFor(id, "pending", null, "abc1234")).toBeNull();
  });

  it("maps operator cancel to success with Cancelled wording (not a red check)", () => {
    expect(statusFor(id, "cancelled", 12_000, "abc1234")).toEqual({
      state: "success",
      context: id,
      description: `Cancelled (12s): ${log}`,
    });
  });
});

describe("interruptStatus", () => {
  it("routes interrupt wording through the statuses projector", () => {
    expect(
      interruptStatus("ci::unit@x86_64-linux", "cancelled", "abc1234"),
    ).toEqual({
      state: "error",
      context: "ci::unit@x86_64-linux",
      description:
        "Errored (cancelled): .ci/abc1234/x86_64-linux/ci::unit.log",
    });
  });
});

describe("github remote parsing", () => {
  it("understands https and ssh forms", () => {
    expect(parseGithubRemote("https://github.com/juspay/kolu.git")).toEqual({
      owner: "juspay",
      repo: "kolu",
    });
    expect(parseGithubRemote("git@github.com:juspay/kolu.git")).toEqual({
      owner: "juspay",
      repo: "kolu",
    });
    expect(parseGithubRemote("https://example.com/x/y")).toBeNull();
  });

  it("normalizes to the anonymous-https fetch URL lane hosts use", () => {
    expect(fetchUrlFor("git@github.com:juspay/kolu.git")).toBe(
      "https://github.com/juspay/kolu",
    );
    expect(fetchUrlFor("https://git.sr.ht/~x/y")).toBe(
      "https://git.sr.ht/~x/y",
    );
  });
});


describe("postingEqual", () => {
  it("compares owed entries structurally", () => {
    const h = {
      owed: [{ context: "x", lastError: "e", attempts: 1 }],
    };
    expect(postingEqual(h, { ...h, owed: [...h.owed] })).toBe(true);
    expect(postingEqual(undefined, EMPTY_POSTING)).toBe(true);
    expect(postingEqual(h, EMPTY_POSTING)).toBe(false);
  });
});

// ── StatusPoster reliability (juspay/odu#61) ────────────────────────────────

function payload(
  over: Partial<StatusPayload> & Pick<StatusPayload, "context">,
): StatusPayload {
  return {
    state: "success",
    description: "Succeeded (1s): .ci/x/y.log",
    ...over,
  };
}

describe("StatusPoster — delivery and retry", () => {
  afterEach(() => {
    jest.useRealTimers();
  });

  it("retries a failed send until it lands, and owes nothing after", async () => {
    let calls = 0;
    const sendGh = jest.fn(async (): Promise<ForgeResult> => {
      calls += 1;
      if (calls < 3) return { ok: false, error: "403 rate limited" };
      return { ok: true };
    });
    const healthSnaps: number[] = [];
    const poster = makePoster({
      owner: "o",
      repo: "r",
      sha: "abc",
      enabled: true,
      onLine: () => {},
      onHealth: (h) => healthSnaps.push(h.owed.length),
      send: sendGh,
      debounceMs: 0,
      backoffBaseMs: 1,
      backoffCapMs: 1,
    });
    poster.post(payload({ context: C }));
    for (let i = 0; i < 10 && poster.health().owed.length > 0; i++) {
      await poster.settle();
      await new Promise((r) => setTimeout(r, 5));
    }
    await poster.settle();
    expect(sendGh.mock.calls.length).toBe(3);
    expect(poster.health()).toEqual(EMPTY_POSTING);
    expect(poster.unposted()).toEqual([]);
    expect(healthSnaps.some((n) => n > 0)).toBe(true);
    expect(healthSnaps[healthSnaps.length - 1]).toBe(0);
  });

  it("leaves owed contexts unconfirmed when send never succeeds", async () => {
    const sendGh = jest.fn(async (): Promise<ForgeResult> => ({
      ok: false,
      error: "API down",
    }));
    const poster = makePoster({
      owner: "o",
      repo: "r",
      sha: "abc",
      enabled: true,
      onLine: () => {},
      send: sendGh,
      debounceMs: 0,
      backoffBaseMs: 60_000, // don't reschedule during the test window
      backoffCapMs: 60_000,
    });
    poster.post(payload({ context: C }));
    await poster.settle();
    expect(poster.health().owed.length).toBe(1);
    expect(poster.health().owed[0]?.context).toBe(C);
    expect(poster.health().owed[0]?.lastError).toMatch(/API down/);
    expect(poster.pendingContexts()).toEqual([]); // desired is success, not pending
    // One attempt while open, one in `finalize`.
    expect(await poster.finalize()).toEqual([
      { context: C, lastError: "API down", attempts: 2 },
    ]);
    // Closed — further posts are ignored.
    const callsBefore = sendGh.mock.calls.length;
    poster.post(payload({ context: "other" }));
    await poster.settle();
    expect(sendGh.mock.calls.length).toBe(callsBefore);
  });

  it("pendingContexts lists contexts whose latest word is pending", async () => {
    const poster = makePoster({
      owner: "o",
      repo: "r",
      sha: "abc",
      enabled: true,
      onLine: () => {},
      debounceMs: 0,
    });
    poster.post(payload({ context: C, state: "pending", description: "Running: x" }));
    await poster.settle();
    expect(poster.pendingContexts()).toEqual([C]);
    poster.post(payload({ context: C }));
    await poster.settle();
    expect(poster.pendingContexts()).toEqual([]);
  });

  it("still sends a result that arrives while its pending is on the wire", async () => {
    jest.useFakeTimers();
    let release: ((r: ForgeResult) => void) | undefined;
    const sent: string[] = [];
    const poster = makePoster({
      owner: "o",
      repo: "r",
      sha: "abc",
      enabled: true,
      onLine: () => {},
      debounceMs: 0,
      send: (p) => {
        sent.push(p.state);
        if (p.state === "pending") {
          return new Promise((resolve) => {
            release = resolve;
          });
        }
        return Promise.resolve({ ok: true });
      },
    });
    poster.post(payload({ context: C, state: "pending", description: "Running: a" }));
    await Promise.resolve();
    await Promise.resolve();
    poster.post(payload({ context: C, state: "success", description: "Succeeded: a" }));
    release?.({ ok: true });
    await poster.settle();
    await advanceTimersByTimeAsync(0);
    await poster.settle();
    expect(sent).toEqual(["pending", "success"]);
    expect(poster.health().owed).toEqual([]);
  });

  it("times out a hung send and does not block later posts", async () => {
    jest.useFakeTimers();
    const order: string[] = [];
    const poster = makePoster({
      owner: "o",
      repo: "r",
      sha: "abc",
      enabled: true,
      onLine: () => {},
      debounceMs: 0,
      timeoutMs: 50,
      backoffBaseMs: 60_000,
      send: (p) => {
        if (p.context === "hang") {
          // Never resolves — the poster's timeout must free the queue.
          return new Promise(() => {});
        }
        order.push(p.context);
        return Promise.resolve({ ok: true });
      },
    });
    poster.post(payload({ context: "hang", description: "Running: h" }));
    poster.post(payload({ context: "next" }));
    await advanceTimersByTimeAsync(60);
    await poster.settle();
    expect(order).toContain("next");
    expect(poster.health().owed.some((o) => o.context === "hang")).toBe(true);
    expect(poster.health().owed.some((o) => o.context === "next")).toBe(false);
    expect(poster.health().owed.find((o) => o.context === "hang")?.lastError).toMatch(
      /timed out/,
    );
  });

  it("keeps a successful send that landed as the poster closed", async () => {
    // `finalize` flipped to closed while the send was in flight; an ok result
    // must still count, or the run reports a status GitHub has as owed.
    let release = (): void => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const poster = makePoster({
      owner: "o",
      repo: "r",
      sha: "abc",
      enabled: true,
      onLine: () => {},
      debounceMs: 0,
      send: async () => {
        await gate;
        return { ok: true };
      },
    });
    poster.post(payload({ context: "ci::nix@x86_64-linux" }));
    const finalized = poster.finalize();
    release();
    expect(await finalized).toEqual([]);
    expect(poster.unposted()).toEqual([]);
  });

  it("coalesces rapid flips to the latest desired state, tagged with its attempt", async () => {
    jest.useFakeTimers();
    const sent: string[] = [];
    const poster = makePoster({
      owner: "o",
      repo: "r",
      sha: "abc",
      enabled: true,
      onLine: () => {},
      debounceMs: 20,
      send: async (p) => {
        sent.push(`${p.state}:${p.description}`);
        return { ok: true };
      },
    });
    poster.post(payload({ context: C, state: "pending", description: "Running: a" }));
    poster.post(payload({ context: C, state: "failure", description: "Failed: a" }));
    poster.post(payload({ context: C, state: "pending", description: "Running: b" }));
    await advanceTimersByTimeAsync(25);
    await poster.settle();
    // Third payload, and the second `pending`: attempt 2.
    expect(sent).toEqual(["pending:Running: b [t.2.3]"]);
  });

  it("finalize flushes a pending debounce and attempts the payload", async () => {
    jest.useFakeTimers();
    const sent: string[] = [];
    const poster = makePoster({
      owner: "o",
      repo: "r",
      sha: "abc",
      enabled: true,
      onLine: () => {},
      debounceMs: 5_000,
      send: async (p) => {
        sent.push(p.context);
        return { ok: true };
      },
    });
    poster.post(payload({ context: C }));
    expect(sent).toEqual([]);
    const unposted = await poster.finalize();
    expect(sent).toEqual([C]);
    expect(unposted).toEqual([]);
  });

  it("finalize attempts a post that arrives mid-drain", async () => {
    const sent: string[] = [];
    let resolveHang: ((r: ForgeResult) => void) | undefined;
    const poster = makePoster({
      owner: "o",
      repo: "r",
      sha: "abc",
      enabled: true,
      onLine: () => {},
      debounceMs: 0,
      send: (p) => {
        if (p.context === "first") {
          return new Promise((resolve) => {
            resolveHang = resolve;
          });
        }
        sent.push(p.context);
        return Promise.resolve({ ok: true });
      },
    });
    poster.post(payload({ context: "first", description: "Running: f" }));
    const fin = poster.finalize();
    await new Promise((r) => setTimeout(r, 5));
    poster.post(payload({ context: "second" }));
    resolveHang?.({ ok: true });
    const unposted = await fin;
    expect(sent).toContain("second");
    expect(unposted).toEqual([]);
  });
});

// ── two or three machines on one commit ────────────────────────────────────
//
// ONE in-memory GitHub — an array and an id counter — behind every poster's
// forge, and every read and post HELD until the test releases it, so the test
// owns the order in which GitHub sees things. No clock decides anything here.

/** GitHub's statuses list for one commit: append-only, ids rising. */
class MemoryGithub {
  readonly entries: RemoteStatus[] = [];
  append(payload: StatusPayload): RemoteStatus {
    const entry = { id: this.entries.length + 1, ...payload };
    this.entries.push(entry);
    return entry;
  }
  list(newerThan?: number): RemoteStatus[] {
    return this.entries
      .filter((entry) => newerThan === undefined || entry.id > newerThan)
      .reverse();
  }
  /** What GitHub shows for the context: its highest id. */
  top(context = C): RemoteStatus | undefined {
    return this.list().find((entry) => entry.context === context);
  }
  by(run: string): RemoteStatus[] {
    return this.entries.filter((entry) => parseTag(entry.description)?.run === run);
  }
}

/** One forge call the poster is waiting on. */
interface Held {
  kind: "read" | "post";
  payload?: StatusPayload;
  /** Let it through: a post is appended; a read sees the list as it is now,
   *  or — with `asOf` — only its first `asOf` entries, a list that has not yet
   *  caught up with what was posted. */
  release(asOf?: number): void;
  /** Answer it with an error, GitHub untouched. */
  fail(error: string): void;
  /** A post that lands on GitHub and is reported failed anyway. */
  landThenFail(error: string): void;
}

interface Machine {
  poster: StatusPoster;
  lines: string[];
  /** The next call this poster makes. Fails when it has made none. */
  next(): Promise<Held>;
  /** Release `kinds` in order, each the next call this poster makes. */
  step(...kinds: Held["kind"][]): Promise<void>;
  /** Release every call it makes until it makes no more. */
  drain(): Promise<void>;
  /** True when the poster is waiting on nothing. */
  idle(): Promise<boolean>;
}

function machine(github: MemoryGithub, runTag: string): Machine {
  const waiting: Held[] = [];
  /** Who is waiting for the poster's next call, if anyone. */
  let onCall: (() => void) | undefined;
  const offer = (held: Held): void => {
    waiting.push(held);
    onCall?.();
  };
  /** Resolves when a call is held — at once if one already is. */
  const called = (): Promise<"called"> =>
    waiting.length > 0
      ? Promise.resolve("called")
      : new Promise((resolve) => {
          onCall = () => {
            onCall = undefined;
            resolve("called");
          };
        });
  const forge: Forge = {
    postStatus: ({ payload }) =>
      new Promise((resolve) => {
        offer({
          kind: "post",
          payload,
          release: () => {
            github.append(payload);
            resolve({ ok: true });
          },
          fail: (error) => resolve({ ok: false, error }),
          landThenFail: (error) => {
            github.append(payload);
            resolve({ ok: false, error });
          },
        });
      }),
    listStatuses: ({ newerThan }) =>
      new Promise<ForgeOutcome<readonly RemoteStatus[]>>((resolve) => {
        offer({
          kind: "read",
          release: (asOf) =>
            resolve({
              ok: true,
              value: github.list(newerThan).filter((entry) => asOf === undefined || entry.id <= asOf),
            }),
          fail: (error) => resolve({ ok: false, error }),
          landThenFail: () => {
            throw new Error("a read does not land");
          },
        });
      }),
    defaultBranch: async () => ({ ok: false, error: "not a statuses concern" }),
    readRuleset: async () => ({ ok: false, error: "not a statuses concern" }),
    createRuleset: async () => ({ ok: false, error: "not a statuses concern" }),
    replaceRuleset: async () => ({ ok: false, error: "not a statuses concern" }),
  };
  const lines: string[] = [];
  const poster = new StatusPoster({
    owner: "o",
    repo: "r",
    sha: "abc",
    enabled: true,
    runTag,
    onLine: (line) => lines.push(line),
    forge,
    debounceMs: 0,
    backoffBaseMs: 1_000,
    backoffCapMs: 1_000,
  });
  /** Resolves when the poster's own queue has finished. A held call keeps it
   *  open, so this resolving means nothing is held. */
  const quiet = async (): Promise<"quiet"> => {
    for (;;) {
      const queue = poster.settle();
      await queue;
      if (poster.settle() === queue) return "quiet";
    }
  };
  /** Whichever comes first: the poster's next call, or its queue finishing
   *  without one. */
  const nextOrQuiet = async (): Promise<Held | undefined> => {
    await Promise.race([called(), quiet()]);
    return waiting.shift();
  };
  const next = async (): Promise<Held> => {
    const held = await nextOrQuiet();
    if (held === undefined) throw new Error(`${runTag} made no call`);
    return held;
  };
  return {
    poster,
    lines,
    next,
    step: async (...kinds) => {
      for (const kind of kinds) {
        const held = await next();
        expect(`${runTag} ${held.kind}`).toBe(`${runTag} ${kind}`);
        held.release();
      }
    },
    drain: async () => {
      for (;;) {
        const held = await nextOrQuiet();
        if (held === undefined) return;
        held.release();
      }
    },
    idle: async () => {
      if (waiting.length > 0) return false;
      const first = await Promise.race([called(), quiet()]);
      return first === "quiet" && waiting.length === 0;
    },
  };
}

const C = "ci::unit@x86_64-linux";
const RUNNING = payload({ context: C, state: "pending", description: "Running: .ci/x/u.log" });
const PASSED = payload({ context: C, state: "success", description: "Succeeded (1s): .ci/x/u.log" });
const FAILED = payload({ context: C, state: "failure", description: "Failed (1s): .ci/x/u.log" });
/** A second context, for the cases about more than one lane. */
const D = "ci::nix@x86_64-linux";
const D_RUNNING = payload({ context: D, state: "pending", description: "Running: .ci/x/n.log" });
const D_PASSED = payload({ context: D, state: "success", description: "Succeeded (1s): .ci/x/n.log" });

/**
 * A on context `C` with a superseded result on top of B's: A read alone, B
 * started and finished, then A's post landed. A's next call is its check read.
 */
async function buriedUnderA(github: MemoryGithub): Promise<{ a: Machine; b: Machine }> {
  const a = machine(github, "aaaa");
  const b = machine(github, "bbbb");
  a.poster.post(RUNNING);
  await a.step("post");
  a.poster.post(FAILED);
  await a.step("read");
  const aPost = await a.next();
  b.poster.post(RUNNING);
  await b.step("post");
  b.poster.post(PASSED);
  await b.step("read", "post", "read");
  aPost.release();
  return { a, b };
}

/** The run and state of an entry, which is what a test about order compares. */
function said(entry: RemoteStatus | undefined): string {
  if (entry === undefined) return "nothing";
  const tag = parseTag(entry.description);
  return `${tag === null ? "untagged" : `${tag.run}.${tag.attempt}.${tag.seq}`} ${entry.state}`;
}

describe("StatusPoster — the later attempt decides", () => {
  afterEach(() => {
    jest.useRealTimers();
  });

  it("1. A then B, no overlap: the top is B's result", async () => {
    const github = new MemoryGithub();
    const a = machine(github, "aaaa");
    const b = machine(github, "bbbb");
    a.poster.post(RUNNING);
    await a.step("post");
    a.poster.post(PASSED);
    await a.step("read", "post", "read");
    b.poster.post(RUNNING);
    await b.step("post");
    b.poster.post(FAILED);
    await b.step("read", "post", "read");
    expect(said(github.top())).toBe("bbbb.1.2 failure");
    expect(await a.idle()).toBe(true);
    expect(await b.idle()).toBe(true);
  });

  it("2. A starts, B starts, B finishes, A finishes: B's result, and A posts none and owes none", async () => {
    const github = new MemoryGithub();
    const a = machine(github, "aaaa");
    const b = machine(github, "bbbb");
    a.poster.post(RUNNING);
    await a.step("post");
    b.poster.post(RUNNING);
    await b.step("post");
    b.poster.post(PASSED);
    await b.step("read", "post", "read");
    a.poster.post(FAILED);
    await a.step("read");
    expect(await a.idle()).toBe(true);
    expect(said(github.top())).toBe("bbbb.1.2 success");
    expect(github.by("aaaa").map((entry) => entry.state)).toEqual(["pending"]);
    expect(a.poster.health().owed).toEqual([]);
    expect(a.lines.some((line) => line.includes(C) && line.includes("bbbb.1"))).toBe(true);
    const finalized = a.poster.finalize();
    await a.drain();
    expect(await finalized).toEqual([]);
  });

  it("3. A starts, B starts, A finishes, B finishes: B's result, and A posts none", async () => {
    const github = new MemoryGithub();
    const a = machine(github, "aaaa");
    const b = machine(github, "bbbb");
    a.poster.post(RUNNING);
    await a.step("post");
    b.poster.post(RUNNING);
    await b.step("post");
    a.poster.post(PASSED);
    await a.step("read");
    expect(await a.idle()).toBe(true);
    b.poster.post(FAILED);
    await b.step("read", "post", "read");
    expect(said(github.top())).toBe("bbbb.1.2 failure");
    expect(github.by("aaaa").map((entry) => entry.state)).toEqual(["pending"]);
  });

  it("4. A reads alone, B starts and posts its result, A's post lands: A's check repairs it to B's, byte for byte", async () => {
    const github = new MemoryGithub();
    const a = machine(github, "aaaa");
    const b = machine(github, "bbbb");
    a.poster.post(RUNNING);
    await a.step("post");
    a.poster.post(FAILED);
    await a.step("read");
    const aPost = await a.next();
    b.poster.post(RUNNING);
    await b.step("post");
    b.poster.post(PASSED);
    await b.step("read", "post", "read");
    const bResult = github.top();
    aPost.release();
    expect(said(github.top())).toBe("aaaa.1.2 failure");
    await a.step("read", "post", "read");
    expect(await a.idle()).toBe(true);
    const top = github.top();
    expect({ state: top?.state, description: top?.description }).toEqual({
      state: bResult?.state,
      description: bResult?.description,
    });
    expect(a.poster.health().owed).toEqual([]);
  });

  it("5. As 4, but B still running when A's result lands: no copy, and B's result lands on top", async () => {
    const github = new MemoryGithub();
    const a = machine(github, "aaaa");
    const b = machine(github, "bbbb");
    a.poster.post(RUNNING);
    await a.step("post");
    a.poster.post(FAILED);
    await a.step("read");
    const aPost = await a.next();
    b.poster.post(RUNNING);
    await b.step("post");
    aPost.release();
    await a.step("read");
    expect(await a.idle()).toBe(true);
    expect(said(github.top())).toBe("aaaa.1.2 failure");
    b.poster.post(PASSED);
    await b.step("read", "post", "read");
    expect(said(github.top())).toBe("bbbb.1.2 success");
    expect(await b.idle()).toBe(true);
  });

  it("6. A's result send fails, B starts and finishes, A's retry reads, yields and posts nothing", async () => {
    jest.useFakeTimers();
    const github = new MemoryGithub();
    const a = machine(github, "aaaa");
    const b = machine(github, "bbbb");
    a.poster.post(RUNNING);
    await a.step("post");
    a.poster.post(FAILED);
    await a.step("read");
    (await a.next()).fail("HTTP 502");
    expect(await a.idle()).toBe(true);
    expect(a.poster.health().owed[0]?.lastError).toBe("HTTP 502");
    b.poster.post(RUNNING);
    await b.step("post");
    b.poster.post(PASSED);
    await b.step("read", "post", "read");
    await advanceTimersByTimeAsync(1_000);
    await a.step("read");
    expect(await a.idle()).toBe(true);
    expect(said(github.top())).toBe("bbbb.1.2 success");
    expect(github.by("aaaa").map((entry) => entry.state)).toEqual(["pending"]);
    expect(a.poster.health().owed).toEqual([]);
  });

  it("7. The newest attempt's second result lands while a repair copy of its first is in flight: the next read repairs again", async () => {
    const github = new MemoryGithub();
    const a = machine(github, "aaaa");
    const b = machine(github, "bbbb");
    a.poster.post(RUNNING);
    await a.step("post");
    a.poster.post(FAILED);
    await a.step("read");
    const aPost = await a.next();
    b.poster.post(RUNNING);
    await b.step("post");
    b.poster.post(PASSED);
    await b.step("read", "post", "read");
    aPost.release();
    await a.step("read");
    // A's copy of B's first result is on the wire…
    const copy = await a.next();
    expect(said(copy.payload && { id: 0, ...copy.payload })).toBe("bbbb.1.2 success");
    // …when B says its second result for the same attempt.
    b.poster.post(FAILED);
    await b.drain();
    expect(said(github.top())).toBe("bbbb.1.3 failure");
    copy.release();
    expect(said(github.top())).toBe("bbbb.1.2 success");
    await a.drain();
    expect(said(github.top())).toBe("bbbb.1.3 failure");
  });

  it("8. A read that fails before a result posts nothing, owes the result with the reason, and finalize returns it", async () => {
    const github = new MemoryGithub();
    const a = machine(github, "aaaa");
    a.poster.post(RUNNING);
    await a.step("post");
    a.poster.post(PASSED);
    (await a.next()).fail("HTTP 502");
    expect(await a.idle()).toBe(true);
    expect(github.by("aaaa").map((entry) => entry.state)).toEqual(["pending"]);
    expect(a.poster.health().owed).toEqual([
      { context: C, lastError: "could not read GitHub's statuses: HTTP 502", attempts: 1 },
    ]);
    const finalized = a.poster.finalize();
    (await a.next()).fail("HTTP 502"); // finalize's one attempt
    (await a.next()).fail("HTTP 502"); // finalize's last read
    expect(await finalized).toEqual([
      { context: C, lastError: "could not read GitHub's statuses: HTTP 502", attempts: 2 },
    ]);
    expect(github.by("aaaa").map((entry) => entry.state)).toEqual(["pending"]);
  });

  it("9. A check read that fails after a result leaves it owed as posted but unconfirmed", async () => {
    const github = new MemoryGithub();
    const a = machine(github, "aaaa");
    a.poster.post(RUNNING);
    await a.step("post");
    a.poster.post(PASSED);
    await a.step("read", "post");
    (await a.next()).fail("timed out");
    expect(await a.idle()).toBe(true);
    expect(said(github.top())).toBe("aaaa.1.2 success");
    expect(a.poster.health().owed).toEqual([
      {
        context: C,
        lastError: "posted; could not confirm no later run reports this lane: timed out",
        attempts: 1,
      },
    ]);
  });

  it("10. A post that landed but was reported failed is posted again, and the poster does not count itself superseded", async () => {
    jest.useFakeTimers();
    const github = new MemoryGithub();
    const a = machine(github, "aaaa");
    a.poster.post(RUNNING);
    await a.step("post");
    a.poster.post(PASSED);
    await a.step("read");
    (await a.next()).landThenFail("connection reset");
    await advanceTimersByTimeAsync(1_000);
    await a.step("read", "post", "read");
    expect(await a.idle()).toBe(true);
    expect(github.by("aaaa").map(said)).toEqual([
      "aaaa.1.1 pending",
      "aaaa.1.2 success",
      "aaaa.1.2 success",
    ]);
    expect(a.lines.some((line) => line.includes("later attempt"))).toBe(false);
    expect(a.poster.health().owed).toEqual([]);
  });

  it("11. An untagged entry newer than A's attempt is an attempt of its own, and A yields to it", async () => {
    const github = new MemoryGithub();
    const a = machine(github, "aaaa");
    a.poster.post(RUNNING);
    await a.step("post");
    github.append({ context: C, state: "success", description: "Succeeded (3s): elsewhere" });
    a.poster.post(FAILED);
    await a.step("read");
    expect(await a.idle()).toBe(true);
    expect(said(github.top())).toBe("untagged success");
    expect(a.lines.some((line) => line.includes("untagged status 2"))).toBe(true);
  });

  it("12. A re-run inside A's run after B started: A's attempt 2 is the newest", async () => {
    const github = new MemoryGithub();
    const a = machine(github, "aaaa");
    const b = machine(github, "bbbb");
    a.poster.post(RUNNING);
    await a.step("post");
    b.poster.post(RUNNING);
    await b.step("post");
    a.poster.post(FAILED);
    await a.step("read");
    expect(await a.idle()).toBe(true);
    a.poster.post(RUNNING);
    await a.step("post");
    a.poster.post(PASSED);
    await a.step("read", "post", "read");
    expect(said(github.top())).toBe("aaaa.2.4 success");
    // B's result is now the superseded one.
    b.poster.post(FAILED);
    await b.step("read");
    expect(await b.idle()).toBe(true);
    expect(said(github.top())).toBe("aaaa.2.4 success");
  });

  it("13. Three machines, two superseded, both landing in the gap: the top ends on the newest attempt's result", async () => {
    const github = new MemoryGithub();
    const a = machine(github, "aaaa");
    const b = machine(github, "bbbb");
    const c = machine(github, "cccc");
    a.poster.post(RUNNING);
    await a.step("post");
    a.poster.post(FAILED);
    await a.step("read");
    const aPost = await a.next();
    b.poster.post(RUNNING);
    await b.step("post");
    b.poster.post(FAILED);
    await b.step("read");
    const bPost = await b.next();
    c.poster.post(RUNNING);
    await c.step("post");
    c.poster.post(PASSED);
    await c.step("read", "post", "read");
    aPost.release();
    bPost.release();
    expect(said(github.top())).toBe("bbbb.1.2 failure");
    await a.drain();
    await b.drain();
    expect(said(github.top())).toBe("cccc.1.2 success");
  });

  it("14. A superseded result that lands after the newest poster's check is repaired by that poster's finalize read", async () => {
    const github = new MemoryGithub();
    const a = machine(github, "aaaa");
    const b = machine(github, "bbbb");
    a.poster.post(RUNNING);
    await a.step("post");
    a.poster.post(FAILED);
    await a.step("read");
    const aPost = await a.next();
    b.poster.post(RUNNING);
    await b.step("post");
    b.poster.post(PASSED);
    await b.step("read", "post", "read");
    aPost.release();
    // A loses GitHub before it can check, so it repairs nothing.
    (await a.next()).fail("network unreachable");
    expect(said(github.top())).toBe("aaaa.1.2 failure");
    const finalized = b.poster.finalize();
    await b.step("read", "post", "read");
    expect(await finalized).toEqual([]);
    expect(said(github.top())).toBe("bbbb.1.2 success");
  });

  it("an attempt whose first entry is its result is the newest when it lands later, and the other yields", async () => {
    const github = new MemoryGithub();
    const a = machine(github, "aaaa");
    const b = machine(github, "bbbb");
    a.poster.post(RUNNING);
    await a.step("post");
    // B's `pending` is replaced before it is sent: its first entry is its result.
    b.poster.post(RUNNING);
    b.poster.post(PASSED);
    await b.step("read", "post", "read");
    expect(github.by("bbbb").map(said)).toEqual(["bbbb.1.2 success"]);
    a.poster.post(FAILED);
    await a.step("read");
    expect(await a.idle()).toBe(true);
    expect(said(github.top())).toBe("bbbb.1.2 success");
  });

  it("a context a later attempt took over is not pending for this run, so an interrupt posts nothing there", async () => {
    const github = new MemoryGithub();
    const a = machine(github, "aaaa");
    const b = machine(github, "bbbb");
    a.poster.post(RUNNING);
    await a.step("post");
    expect(a.poster.pendingContexts()).toEqual([C]);
    b.poster.post(RUNNING);
    await b.step("post");
    a.poster.post(FAILED);
    await a.step("read");
    expect(await a.idle()).toBe(true);
    expect(a.poster.pendingContexts()).toEqual([]);
  });

  it("two contexts due in one flush share one read before the posts and one after", async () => {
    const github = new MemoryGithub();
    const a = machine(github, "aaaa");
    a.poster.post(RUNNING);
    a.poster.post(D_RUNNING);
    await a.step("post", "post");
    a.poster.post(PASSED);
    a.poster.post(D_PASSED);
    await a.step("read", "post", "post", "read");
    expect(await a.idle()).toBe(true);
    expect([said(github.top(C)), said(github.top(D))]).toEqual([
      "aaaa.1.2 success",
      "aaaa.1.2 success",
    ]);
    expect(a.poster.health().owed).toEqual([]);
  });

  it("a check read that does not hold the result just posted confirms nothing; the retry's read does", async () => {
    jest.useFakeTimers();
    const github = new MemoryGithub();
    const a = machine(github, "aaaa");
    a.poster.post(RUNNING);
    await a.step("post");
    a.poster.post(PASSED);
    await a.step("read", "post");
    // The list has not caught up: it holds the pending, not the result.
    (await a.next()).release(1);
    expect(await a.idle()).toBe(true);
    expect(a.poster.health().owed).toEqual([
      {
        context: C,
        lastError:
          "posted; could not confirm no later run reports this lane: the list does not show it yet",
        attempts: 1,
      },
    ]);
    await advanceTimersByTimeAsync(1_000);
    await a.step("read");
    expect(await a.idle()).toBe(true);
    expect(a.poster.health().owed).toEqual([]);
  });

  it("a read that does not hold a copy just posted sends no second copy; the retry's read settles it", async () => {
    jest.useFakeTimers();
    const github = new MemoryGithub();
    const { a } = await buriedUnderA(github);
    await a.step("read", "post");
    // The re-read is a list from before the copy landed.
    (await a.next()).release(github.entries.length - 1);
    expect(await a.idle()).toBe(true);
    // A's pending, B's pending and result, A's result, and ONE copy.
    expect(github.entries.filter((entry) => entry.context === C)).toHaveLength(5);
    expect(a.poster.health().owed[0]?.lastError).toBe(
      "a later run's result sits under an older one and odu could not put it back: the list does not show it yet",
    );
    await advanceTimersByTimeAsync(1_000);
    await a.step("read");
    expect(await a.idle()).toBe(true);
    expect(said(github.top())).toBe("bbbb.1.2 success");
    expect(a.poster.health().owed).toEqual([]);
  });

  it("a copy that fails to post is owed under its own reason, and the backoff retry lands it", async () => {
    jest.useFakeTimers();
    const github = new MemoryGithub();
    const { a } = await buriedUnderA(github);
    await a.step("read");
    (await a.next()).fail("HTTP 502");
    expect(await a.idle()).toBe(true);
    expect(a.poster.health().owed).toEqual([
      {
        context: C,
        lastError:
          "a later run's result sits under an older one and odu could not put it back: HTTP 502",
        attempts: 1,
      },
    ]);
    expect(a.lines.some((line) => line.includes("status post failed"))).toBe(false);
    await advanceTimersByTimeAsync(1_000);
    await a.step("read", "post", "read");
    expect(await a.idle()).toBe(true);
    expect(said(github.top())).toBe("bbbb.1.2 success");
    expect(a.poster.health().owed).toEqual([]);
  });

  it("a repair that cannot finish fails the result due beside it with the reason, and does not strand it", async () => {
    jest.useFakeTimers();
    const github = new MemoryGithub();
    const { a } = await buriedUnderA(github);
    await a.step("read");
    (await a.next()).fail("HTTP 502"); // C's copy
    expect(await a.idle()).toBe(true);
    // A's other lane finishes while C is still on the backoff.
    a.poster.post(D_RUNNING);
    await a.step("post");
    a.poster.post(D_PASSED);
    await a.step("read");
    (await a.next()).fail("HTTP 502"); // C's copy again, in D's flush
    expect(await a.idle()).toBe(true);
    const owedD = a.poster.health().owed.find((owed) => owed.context === D);
    expect(owedD?.lastError).toBe(
      `not posted: odu could not put a later run's result back on top of ${C} first (HTTP 502)`,
    );
    expect(owedD?.attempts).toBe(1);
    // D is on the backoff, not stranded: the next wake posts it.
    await advanceTimersByTimeAsync(1_000);
    await a.drain();
    expect([said(github.top(C)), said(github.top(D))]).toEqual([
      "bbbb.1.2 success",
      "aaaa.1.2 success",
    ]);
    expect(a.poster.health().owed).toEqual([]);
  });

  it("every debt reason says what happened, for each kind of debt", async () => {
    const reasons: Record<string, string | null | undefined> = {};
    const owedOn = (m: Machine, context: string) =>
      m.poster.health().owed.find((owed) => owed.context === context)?.lastError;

    // post — GitHub refused the post itself.
    {
      const a = machine(new MemoryGithub(), "aaaa");
      a.poster.post(RUNNING);
      (await a.next()).fail("HTTP 422");
      expect(await a.idle()).toBe(true);
      reasons["post refused"] = owedOn(a, C);
    }
    // post — the read before the result failed.
    {
      const a = machine(new MemoryGithub(), "aaaa");
      a.poster.post(RUNNING);
      await a.step("post");
      a.poster.post(PASSED);
      (await a.next()).fail("HTTP 502");
      expect(await a.idle()).toBe(true);
      reasons["post, read failed"] = owedOn(a, C);
    }
    // post — the read worked; another lane's copy failed first.
    {
      const github = new MemoryGithub();
      const { a } = await buriedUnderA(github);
      a.poster.post(D_PASSED); // its flush waits behind C's check
      await a.step("read");
      (await a.next()).fail("HTTP 502"); // C's copy, in C's flush
      const dRead = await a.next(); // C's flush is over once D's read is asked
      reasons["repair, copy failed"] = owedOn(a, C);
      dRead.release();
      (await a.next()).fail("HTTP 502"); // C's copy again, in D's flush
      expect(await a.idle()).toBe(true);
      reasons["post, beside a failed copy"] = owedOn(a, D);
    }
    // post — another lane's copy posted, and the read after it failed.
    {
      const github = new MemoryGithub();
      const { a } = await buriedUnderA(github);
      a.poster.post(D_PASSED);
      await a.step("read");
      (await a.next()).fail("HTTP 502"); // C's copy, in C's flush
      await a.step("read", "post"); // D's read, and C's copy now lands
      (await a.next()).fail("timed out"); // the read after that copy
      expect(await a.idle()).toBe(true);
      reasons["post, beside a failed re-read"] = owedOn(a, D);
    }
    // check — the result posted; the read after it failed.
    {
      const a = machine(new MemoryGithub(), "aaaa");
      a.poster.post(RUNNING);
      await a.step("post");
      a.poster.post(PASSED);
      await a.step("read", "post");
      (await a.next()).fail("timed out");
      expect(await a.idle()).toBe(true);
      reasons["check, read failed"] = owedOn(a, C);
    }

    expect(reasons).toEqual({
      "post refused": "HTTP 422",
      "post, read failed": "could not read GitHub's statuses: HTTP 502",
      "post, beside a failed copy": `not posted: odu could not put a later run's result back on top of ${C} first (HTTP 502)`,
      "repair, copy failed":
        "a later run's result sits under an older one and odu could not put it back: HTTP 502",
      "post, beside a failed re-read": "could not read GitHub's statuses: timed out",
      "check, read failed": "posted; could not confirm no later run reports this lane: timed out",
    });
  });

  it("finalize's last read failing adds no debt for a lane already read back", async () => {
    const github = new MemoryGithub();
    const a = machine(github, "aaaa");
    a.poster.post(RUNNING);
    await a.step("post");
    a.poster.post(PASSED);
    await a.step("read", "post", "read");
    const finalized = a.poster.finalize();
    (await a.next()).fail("HTTP 502");
    expect(await finalized).toEqual([]);
  });
});
