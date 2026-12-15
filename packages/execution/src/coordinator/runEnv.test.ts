/**
 * The venue claim as a VALUE — `claimVenues` lifted out of `orchestrate`'s
 * 1000-line scope (lens review, lowy F1 / hickey F4). Its outputs used to be
 * three mutated bindings behind an `Error | null` return; they are now the
 * return value, which is also what makes this reachable without an ssh host:
 * `leaseLanes`'s injected `claim` is the only thing standing in for one.
 */

import { afterEach, describe, expect, it, mock } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ClaimResult } from "./lease";
import { readLeaseRecord } from "./leaseRecord";
import {
  claimPlatformsIndependently,
  claimVenues,
  prepareVenues,
  type ClaimOutcome,
} from "./runEnv";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function repo(): string {
  const dir = mkdtempSync(join(tmpdir(), "odu-runenv-"));
  dirs.push(dir);
  return dir;
}

const base = (repoRoot: string) => ({
  repoRoot,
  pools: {
    hosts: { "x86_64-linux": ["ci-1"] },
    source: "/home/me/.config/odu/hosts.json",
  },
  platforms: ["x86_64-linux"],
  identity: { holder: "me@box", run: "abc1234#1" },
  noWait: true,
  runLabel: "abc1234#1",
  onLine: (): void => {},
  // Never reached: an injected `claim` is what stands in for the ssh dial that
  // would have needed a resolved runner derivation.
  resolveDrvPath: (): never => {
    throw new Error("resolveDrvPath must not be called with an injected claim");
  },
});

describe("claimVenues", () => {
  it("preflights the complete run before a per-platform claim", async () => {
    const repoRoot = repo();
    const claim = mock(async (host: string): Promise<ClaimResult> => ({
      kind: "held",
      lease: { host, release: () => {} },
    }));
    const outcome = await claimVenues({
      ...base(repoRoot),
      pools: {
        hosts: {
          "x86_64-linux": ["shared-builder"],
          "aarch64-linux": ["shared-builder"],
        },
        source: null,
      },
      platforms: ["x86_64-linux"],
      validatePlatforms: ["x86_64-linux", "aarch64-linux"],
      claim,
    });

    expect(outcome.ok).toBe(false);
    expect(claim).not.toHaveBeenCalled();
  });

  it("returns the lanes and leases it got, instead of mutating them into scope", async () => {
    const repoRoot = repo();
    const outcome = await claimVenues({
      ...base(repoRoot),
      claim: async (host): Promise<ClaimResult> => ({
        kind: "held",
        lease: { host, release: () => {} },
      }),
    });
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.lanes).toEqual({ "x86_64-linux": "ci-1" });
    expect(outcome.leases.map((l) => l.host)).toEqual(["ci-1"]);
  });

  it("returns the failure as a value — a run with a live socket must not unwind", async () => {
    const repoRoot = repo();
    const outcome = await claimVenues({
      ...base(repoRoot),
      claim: async (): Promise<ClaimResult> => ({
        kind: "unreachable",
        error: "down",
      }),
    });
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.error.message).toContain("x86_64-linux");
  });

  it("reports a venue whose lock cannot be taken with its reason, not as a wait", async () => {
    const repoRoot = repo();
    const outcome = await claimVenues({
      ...base(repoRoot),
      claim: async (): Promise<ClaimResult> => ({
        kind: "error",
        error:
          "cannot take venue lock /home/ci/.cache/odu/venue.lease: Permission denied",
      }),
    });
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.error.message).toContain("no usable host");
    expect(outcome.error.message).toContain("Permission denied");
  });

  it("holds the observable waiting rows for exactly the claim, on both exits", async () => {
    // One scope, one `finally`: `odu ci hosts` sees the run waiting while it
    // waits, and never after — including when the claim fails.
    const repoRoot = repo();
    let duringClaim: string[] = [];
    await claimVenues({
      ...base(repoRoot),
      claim: async (host): Promise<ClaimResult> => {
        duringClaim = Object.keys(readLeaseRecord(repoRoot));
        return { kind: "held", lease: { host, release: () => {} } };
      },
    });
    expect(duringClaim).toEqual(["x86_64-linux"]);
    expect(readLeaseRecord(repoRoot)).toEqual({});

    await claimVenues({
      ...base(repoRoot),
      claim: async (): Promise<ClaimResult> => ({
        kind: "unreachable",
        error: "down",
      }),
    });
    expect(readLeaseRecord(repoRoot)).toEqual({});
  });

  it("writes nothing at all when no platform needs a claim", async () => {
    const repoRoot = repo();
    const outcome = await claimVenues({ ...base(repoRoot), platforms: [] });
    expect(outcome).toEqual({ ok: true, lanes: {}, leases: [] });
    expect(readLeaseRecord(repoRoot)).toEqual({});
  });

  it("keeps a successful claim when the bookkeeping write fails", async () => {
    // The clear-out runs in a `finally`, and a throw there REPLACES the value
    // the `try` produced. So an unwritable lease file would have discarded a
    // claim that actually succeeded, rejected out of a function documented not
    // to throw, and stranded the lease: `orchestrate` never reaches the merge
    // into `acquiredLeases`, so nothing left alive can release it. A stale row
    // in an inventory file is the smaller problem, and the one that loses.
    const repoRoot = repo();
    // `.ci` as a FILE, so every mkdir/write beneath it raises ENOTDIR — the
    // real disk failures (ENOSPC, EACCES, a raced rename) take the same path.
    writeFileSync(join(repoRoot, ".ci"), "not a directory");

    const released: string[] = [];
    const outcome = await claimVenues({
      ...base(repoRoot),
      claim: async (host): Promise<ClaimResult> => ({
        kind: "held",
        lease: { host, release: () => released.push(host) },
      }),
    });

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.lanes).toEqual({ "x86_64-linux": "ci-1" });
    // The caller gets the lease and therefore the ability to release it.
    expect(outcome.leases.map((l) => l.host)).toEqual(["ci-1"]);
    expect(released).toEqual([]);
  });

  it("reports an unforeseen throw as a value, honouring its own contract", async () => {
    const repoRoot = repo();
    const outcome = await claimVenues({
      ...base(repoRoot),
      claim: () => {
        throw new Error("odu: something nobody planned for");
      },
    });
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.error.message).toContain("nobody planned for");
  });
});

describe("claimPlatformsIndependently", () => {
  it("publishes a ready platform before a sibling claim settles", async () => {
    let finishLinux: (outcome: ClaimOutcome) => void = () => {};
    const linux = new Promise<ClaimOutcome>((resolve) => {
      finishLinux = resolve;
    });
    const ready: string[] = [];
    const claims = claimPlatformsIndependently(
      ["aarch64-darwin", "x86_64-linux"],
      async (platform) =>
        platform === "aarch64-darwin"
          ? { ok: true, lanes: { [platform]: "mac" }, leases: [] }
          : await linux,
      (platform) => ready.push(platform),
    );

    await Promise.resolve();
    expect(ready).toEqual(["aarch64-darwin"]);

    finishLinux({
      ok: true,
      lanes: { "x86_64-linux": "linux" },
      leases: [],
    });
    await claims;
    expect(ready).toEqual(["aarch64-darwin", "x86_64-linux"]);
  });
});

describe("prepareVenues", () => {
  it("reports a primary that did not confirm, and keeps the capacity collected beside it", async () => {
    const brokenRelease = mock(() => {});
    const broken = {
      host: "ci-primary",
      slot: 0,
      release: brokenRelease,
      verifyHeld: async () => false,
    };
    const collected = {
      host: "ci-burst",
      slot: 0,
      release: () => {},
      verifyHeld: async () => true,
    };
    const lines: string[] = [];
    const outcome = await prepareVenues({
      lanes: { "x86_64-linux": broken.host },
      heldPrimary: () => broken,
      platforms: ["x86_64-linux"],
      bursts: [{ platform: "x86_64-linux", label: "e2e", limit: 1 }],
      pools: {
        hosts: { "x86_64-linux": [broken.host, collected.host] },
        source: null,
      },
      identity: { holder: "me@box", run: "abc1234#1" },
      onLine: (line) => lines.push(line),
      resolveDrvPath: (): never => {
        throw new Error("injected burst acquisition must be used");
      },
      leaseBurst: async () => [collected],
    });

    // Nothing is promoted and the whole call does not fail: a primary that
    // did not confirm is a lost machine, and the run decides what that costs.
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.venues.get("x86_64-linux")).toEqual({
      primaryLost: true,
      bursts: [collected],
    });
    expect(brokenRelease).not.toHaveBeenCalled();
    expect(lines).toEqual([]);
  });

  it("still collects for a platform whose primary was lost before collection began", async () => {
    // The lost primary took its host with it; the first machine collected
    // is the one that will take its place.
    const collected = {
      host: "ci-burst",
      release: () => {},
      verifyHeld: async () => true,
    };
    let asked = 0;
    const outcome = await prepareVenues({
      lanes: {},
      heldPrimary: () => null,
      platforms: ["x86_64-linux"],
      bursts: [{ platform: "x86_64-linux", label: "e2e", limit: 1 }],
      pools: { hosts: { "x86_64-linux": [collected.host] }, source: null },
      identity: { holder: "me@box", run: "abc1234#1" },
      onLine: () => {},
      resolveDrvPath: (): never => {
        throw new Error("injected burst acquisition must be used");
      },
      leaseBurst: async (opts) => {
        asked += 1;
        expect(opts.occupiedHosts).toBeUndefined();
        return [collected];
      },
    });

    expect(asked).toBe(1);
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.venues.get("x86_64-linux")).toEqual({
      primaryLost: false,
      bursts: [collected],
    });
  });

  it("judges the primary the run holds at the handoff, not the one it gave back", async () => {
    const given = {
      host: "ci-old",
      release: () => {},
      verifyHeld: async () => false,
    };
    const current = {
      host: "ci-new",
      release: () => {},
      verifyHeld: async () => true,
    };
    let held = given;
    const outcome = await prepareVenues({
      lanes: { "x86_64-linux": given.host },
      heldPrimary: () => held,
      platforms: ["x86_64-linux"],
      bursts: [{ platform: "x86_64-linux", label: "e2e", limit: 1 }],
      pools: {
        hosts: { "x86_64-linux": [given.host, current.host] },
        source: null,
      },
      identity: { holder: "me@box", run: "abc1234#1" },
      onLine: () => {},
      resolveDrvPath: (): never => {
        throw new Error("injected burst acquisition must be used");
      },
      leaseBurst: async () => {
        // The primary was replaced while capacity was being collected.
        held = current;
        return [];
      },
    });

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.venues.get("x86_64-linux")).toEqual({
      primaryLost: false,
      bursts: [],
    });
  });

  it("rechecks optional leases on an agent-held primary after cold peers finish", async () => {
    const brokenRelease = () => {};
    const broken = {
      host: "ci-broken",
      release: brokenRelease,
      verifyHeld: async () => false,
    };
    const healthy = {
      host: "ci-healthy",
      release: () => {},
      verifyHeld: async () => true,
    };
    const outcome = await prepareVenues({
      lanes: { "x86_64-linux": "agent-held" },
      heldPrimary: () => null,
      platforms: ["x86_64-linux"],
      bursts: [{ platform: "x86_64-linux", label: "e2e", limit: 2 }],
      pools: {
        hosts: { "x86_64-linux": ["agent-held", broken.host, healthy.host] },
        source: null,
      },
      identity: { holder: "me@box", run: "abc1234#1" },
      onLine: () => {},
      resolveDrvPath: (): never => {
        throw new Error("injected burst acquisition must be used");
      },
      leaseBurst: async (opts) => {
        expect(opts.exclude).toBeUndefined();
        return [broken, healthy];
      },
    });

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.venues.get("x86_64-linux")).toEqual({
      primaryLost: false,
      bursts: [healthy],
    });
  });

  it("releases optional handles, leaving caller-owned primaries alone", async () => {
    const released: string[] = [];
    const primary = (host: string) => ({
      host,
      release: () => released.push(host),
      verifyHeld: async () => true,
    });
    const linux = primary("linux-primary");
    const darwin = primary("darwin-primary");
    const extra = primary("linux-extra");
    const outcome = await prepareVenues({
      lanes: {
        "aarch64-darwin": darwin.host,
        "x86_64-linux": linux.host,
      },
      heldPrimary: (platform) =>
        platform === "aarch64-darwin" ? darwin : linux,
      platforms: ["aarch64-darwin", "x86_64-linux"],
      bursts: [
        { platform: "aarch64-darwin", label: "e2e", limit: 1 },
        { platform: "x86_64-linux", label: "e2e", limit: 1 },
      ],
      pools: {
        hosts: {
          "aarch64-darwin": [darwin.host],
          "x86_64-linux": [linux.host],
        },
        source: null,
      },
      identity: { holder: "me@box", run: "abc1234#1" },
      onLine: () => {},
      resolveDrvPath: (): never => {
        throw new Error("injected burst acquisition must be used");
      },
      leaseBurst: async ({ platform }) => {
        if (platform === "aarch64-darwin") {
          await new Promise((resolve) => setTimeout(resolve, 5));
          throw new Error("darwin preparation exploded");
        }
        return [extra];
      },
    });

    expect(outcome.ok).toBe(false);
    expect(released).toEqual([extra.host]);
  });
});
