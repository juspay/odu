/**
 * A sharded platform loses a machine: the run replaces it, or marks its work
 * lost, and carries on.
 *
 * A sharded platform runs on several machines at once: the primary (the
 * claimed one, running every ordinary task and each sharded root as shard 1)
 * and one extra per further shard. A machine is one lease and every lane this
 * run runs under it, and it is the unit of loss: the first sign from it — its
 * lease's `lost`, or `onDead` from any lane under it — retires the whole
 * machine, and what its lanes owed moves to ONE free machine asked for without
 * waiting. Before this, any such loss ended the whole run.
 *
 * These drive the REAL `runCommand` with the claim, the burst ask and the
 * lanes injected (`runFixture.testlib.ts`). A whole-run teardown ends in
 * `process.exit`, which would take the test runner down with it, so it is
 * replaced by a recorder here and asserted on.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { readLedger } from "@odu/run-history/legacy/ledger";
import { handleFor, readAttemptRecord } from "@odu/run-history/store";
import { type NodeStatus, runPhase } from "@odu/run-client/surface";
import { waitFor } from "../common/scaffoldForTest";
import type { TaskSpec } from "../common/spec";
import type { Lane, LaneOptions } from "./lane";
import { type BurstLeaseOpts, hostSlotKey } from "./lease";
import type { ClaimOutcome, ClaimVenuesOpts } from "./runEnv";
import { runCommand } from "./run";
import {
  checkoutFixture,
  type FakeLease,
  fakeLease,
  type Fixture,
  finalStatuses,
  hasJust,
  journalledPhases,
  laneState,
  logOf,
  PLATFORM,
  rosterLine,
  runArgs,
  settleOrGiveUp,
  waitForLive,
  watchHeader,
  watchLogEnd,
  watchNodes,
} from "./runFixture.testlib";

const HOST_A = "primary-a.invalid";
const HOST_B = "extra-b.invalid";
const HOST_C = "spare-c.invalid";
const HOST_D = "spare-d.invalid";

const ONE_ROOT = [
  '[metadata("ci")]',
  "default: check",
  "",
  "prepare:",
  "    true",
  "",
  '[metadata("odu:shard=2")]',
  "check: prepare",
  "    true",
  "",
].join("\n");

const TWO_ROOTS = [
  '[metadata("ci")]',
  "default: check lint",
  "",
  "prepare:",
  "    true",
  "",
  '[metadata("odu:shard=2")]',
  "check: prepare",
  "    true",
  "",
  '[metadata("odu:shard=2")]',
  "lint: prepare",
  "    true",
  "",
].join("\n");

/** One root over three shards: a primary and two extra machines. */
const THREE_SHARDS = [
  '[metadata("ci")]',
  "default: check",
  "",
  "prepare:",
  "    true",
  "",
  '[metadata("odu:shard=3")]',
  "check: prepare",
  "    true",
  "",
].join("\n");

const open: Fixture[] = [];
const exits: number[] = [];
const realExit = process.exit;
beforeEach(() => {
  exits.length = 0;
  process.exit = ((code?: number) => {
    exits.push(code ?? 0);
  }) as typeof process.exit;
});
afterEach(() => {
  process.exit = realExit;
  for (const f of open.splice(0)) f.restore();
});

function fixture(
  justfile = ONE_ROOT,
  env: Record<string, string> = {},
): string {
  const checkout = checkoutFixture({
    prefix: "odu-shard-resurrect-",
    hosts: [HOST_A, HOST_B, HOST_C, HOST_D],
    justfile,
    env,
  });
  open.push(checkout);
  return checkout.dir;
}

/** A lane the test drives by hand. `extended` is what the run added to it
 *  after it started — a primary lane's deferred shard roots. */
interface FakeLane {
  opts: LaneOptions;
  closed: boolean;
  extended: TaskSpec[];
  /** How many `extend` calls have answered. */
  extendsAnswered: number;
}

/** A primary lane runs the pipeline under its own name; an extra lane runs
 *  `<name>:<root>:<i>/<total>`. */
const isExtra = (lane: FakeLane): boolean => lane.opts.pipelineName.includes(":");

/** The injected claim, burst ask and lanes, plus what the assertions read. */
function harness(opts: {
  /** The hosts each `leaseBurstSlots` call answers, in order — per platform
   *  when keyed by it; a call past the end answers nothing. A promise holds
   *  that call open. */
  bursts:
    | (string[] | Promise<string[]>)[]
    | Record<string, (string[] | Promise<string[]>)[]>;
  /** The hosts each platform's `claimVenues` calls answer, in order. */
  claims?: Record<string, string[]>;
  /** A machine's answer to "is the lock still ours", by host. */
  verifyHeld?: Record<string, (lease: FakeLease) => Promise<boolean>>;
  /** Held open before the primary lane on `host` accepts its deferred roots. */
  holdExtend?: { host: string; until: Promise<void> };
}) {
  const lanes: FakeLane[] = [];
  const leases = new Map<string, FakeLease>();
  const burstCalls: BurstLeaseOpts[] = [];
  const burstsMade = new Map<string, number>();
  const claims = opts.claims ?? { [PLATFORM]: [HOST_A, HOST_D] };
  const claimsMade = new Map<string, number>();
  let claimCalls = 0;

  const snapshotFrames = (laneOpts: LaneOptions, ids: string[]): void => {
    // What a REAL lane does the moment it attaches a node's logs: a
    // `snapshot` frame on both streams, empty on a fresh runner.
    for (const id of ids) {
      laneOpts.onLogFrame(id, { kind: "snapshot", text: "" }, "recipe");
      laneOpts.onLogFrame(id, { kind: "snapshot", text: "" }, "push");
    }
  };

  const startLane = (laneOpts: LaneOptions): Lane => {
    const entry: FakeLane = {
      opts: laneOpts,
      closed: false,
      extended: [],
      extendsAnswered: 0,
    };
    lanes.push(entry);
    snapshotFrames(laneOpts, ["_ci-setup", ...laneOpts.tasks.map((t) => t.id)]);
    return {
      platform: laneOpts.platform,
      extend: async (tasks) => {
        entry.extended.push(...tasks);
        if (opts.holdExtend?.host === laneOpts.host) await opts.holdExtend.until;
        snapshotFrames(laneOpts, tasks.map((t) => t.id));
        entry.extendsAnswered += 1;
        return true;
      },
      rerun: async () => true,
      cancel: async () => true,
      drain: async () => ({ reason: "complete" as const }),
      close: () => {
        entry.closed = true;
      },
    };
  };

  const lease = (host: string): FakeLease => {
    const verifyHeld = opts.verifyHeld?.[host];
    const made = fakeLease(host, verifyHeld === undefined ? {} : { verifyHeld });
    leases.set(host, made);
    return made;
  };

  const claimVenues = async (call: ClaimVenuesOpts): Promise<ClaimOutcome> => {
    const platform = call.platforms[0] ?? PLATFORM;
    const made = claimsMade.get(platform) ?? 0;
    claimsMade.set(platform, made + 1);
    claimCalls += 1;
    const host = claims[platform]?.[made] ?? HOST_D;
    return { ok: true, lanes: { [platform]: host }, leases: [lease(host)] };
  };

  const leaseBurstSlots = async (call: BurstLeaseOpts) => {
    const made = burstsMade.get(call.platform) ?? 0;
    burstsMade.set(call.platform, made + 1);
    const answer = Array.isArray(opts.bursts)
      ? opts.bursts[burstCalls.length]
      : opts.bursts[call.platform]?.[made];
    burstCalls.push(call);
    return (await (answer ?? [])).map(lease);
  };

  return {
    lanes,
    leases,
    burstCalls,
    claimCalls: () => claimCalls,
    lanesOn: (host: string) => lanes.filter((lane) => lane.opts.host === host),
    deps: { startLane, claimVenues, leaseBurstSlots },
  };
}

/** Report `statuses` from a lane (its `_ci-setup` done), then end the logs of
 *  `ended` — a node's verdict is published only once its log has ended. */
function drive(
  lane: FakeLane,
  statuses: Record<string, NodeStatus>,
  ended: string[],
): void {
  lane.opts.onNodes(laneState({ "_ci-setup": "ok", ...statuses }));
  for (const id of ended) lane.opts.onLogFrame(id, { kind: "end" }, "recipe");
}

/** Wait for what a loss should lead to — or for the run to end itself, which
 *  is the failure this file exists to catch, and is said as such at once. */
async function afterLoss(pred: () => boolean): Promise<void> {
  await waitFor(() => exits.length > 0 || pred(), 20_000);
  expect(exits).toEqual([]);
}

/** Every node a lane was given — its own and those it was extended with —
 *  reported `ok` with its log ended. */
function finish(lane: FakeLane): void {
  const ids = [...lane.opts.tasks, ...lane.extended].map((task) => task.id);
  drive(lane, Object.fromEntries(ids.map((id) => [id, "ok"])), ids);
}

/** The run's exit code — or a failure saying it never settled, rather than a
 *  suite timeout that says nothing. */
async function settled(outcome: Promise<unknown>): Promise<unknown> {
  let done = false;
  let code: unknown;
  void outcome.then((value) => {
    done = true;
    code = value;
  });
  await waitFor(() => done, 20_000).catch(() => {
    throw new Error("the run never settled");
  });
  return code;
}

const envOf = (lane: FakeLane, id: string): Record<string, string> | undefined =>
  [...lane.opts.tasks, ...lane.extended].find((task) => task.id === id)?.env;

/** The run as it stands once its shard lanes have started: the primary on A
 *  running `prepare` and `check` as shard 1, the extra on B running `check` as
 *  shard 2 — both with `prepare` done and `check` running. */
async function runningOnAandB(
  outcome: Promise<unknown>,
  h: ReturnType<typeof harness>,
  nodes: Awaited<ReturnType<typeof watchNodes>>,
): Promise<{ a: FakeLane; b: FakeLane }> {
  await waitForLive(
    outcome,
    () => h.lanesOn(HOST_B).length === 1 && (h.lanesOn(HOST_A)[0]?.extended.length ?? 0) > 0,
  );
  const a = h.lanesOn(HOST_A)[0]!;
  const b = h.lanesOn(HOST_B)[0]!;
  drive(a, { prepare: "ok", check: "running" }, ["prepare"]);
  drive(b, { prepare: "ok", check: "running" }, ["prepare"]);
  await waitFor(
    () =>
      nodes.statusOf("prepare") === "ok" &&
      nodes.statusOf("check[1-of-2]") === "running" &&
      nodes.statusOf("check[2-of-2]") === "running",
    20_000,
  );
  return { a, b };
}

describe.if(hasJust)("a sharded platform that loses a machine", () => {
  it("replaces a lost primary with a free machine and carries on", async () => {
    const dir = fixture();
    const h = harness({ bursts: [[HOST_B], [HOST_C]] });
    const run = runCommand({ ...runArgs(), runId: "primary-moved" }, h.deps);
    const outcome = run.catch((err: unknown) => err);
    const nodes = await watchNodes(`${dir}/.ci/odu.sock`);
    try {
      const { a, b } = await runningOnAandB(outcome, h, nodes);

      h.leases.get(HOST_A)!.die();
      await afterLoss(() => h.lanesOn(HOST_C).length === 1);

      expect(exits).toEqual([]);
      expect(h.burstCalls[1]?.limit).toBe(1);
      expect(a.closed).toBe(true);
      expect(b.closed).toBe(false);
      const c = h.lanesOn(HOST_C)[0]!;
      expect(isExtra(c)).toBe(false);
      expect(c.opts.tasks.map((t) => t.id)).toEqual(["prepare", "check"]);
      expect(envOf(c, "check")).toEqual({
        ODU_SHARD_INDEX: "0",
        ODU_SHARD_TOTAL: "2",
      });
      await waitFor(
        () => nodes.statusOf("_ci-setup::prepare") === "pending",
        20_000,
      );

      drive(c, { prepare: "ok", check: "ok" }, ["prepare", "check"]);
      drive(b, { prepare: "ok", check: "ok" }, ["check"]);
      expect(await outcome).toBe(0);
      expect(exits).toEqual([]);

      const recorded = handleFor("primary-moved", {
        root: `${dir}/.ci/state/runs`,
      });
      expect(readAttemptRecord(recorded, `prepare@${PLATFORM}`, 1)?.placement.host).toBe(HOST_A);
      expect(readAttemptRecord(recorded, `prepare@${PLATFORM}`, 2)).toBeNull();
      expect(
        readAttemptRecord(recorded, `check[1-of-2]@${PLATFORM}`, 2)?.placement.host,
      ).toBe(HOST_C);
    } finally {
      await nodes.close();
      await settleOrGiveUp(outcome);
    }
  }, 60_000);

  it("marks a lost primary's work when no machine is free, and lets the other machine finish", async () => {
    const dir = fixture();
    const h = harness({ bursts: [[HOST_B], []] });
    const run = runCommand(runArgs(), h.deps);
    const outcome = run.catch((err: unknown) => err);
    const nodes = await watchNodes(`${dir}/.ci/odu.sock`);
    try {
      const { b } = await runningOnAandB(outcome, h, nodes);

      h.leases.get(HOST_A)!.die();
      await afterLoss(() => nodes.statusOf("check[1-of-2]") === "errored");
      expect(h.burstCalls).toHaveLength(2);
      expect(logOf(dir, "check[1-of-2]")).toContain("no free machine");

      drive(b, { prepare: "ok", check: "ok" }, ["check"]);
      expect(await outcome).toBe(1);
      expect(exits).toEqual([]);
      expect(h.lanesOn(HOST_B)).toHaveLength(1);
      const statusOf = await finalStatuses(dir);
      expect(statusOf("prepare")).toBe("ok");
      expect(statusOf("check[2-of-2]")).toBe("ok");
    } finally {
      await nodes.close();
      await settleOrGiveUp(outcome);
    }
  }, 60_000);

  it("replaces a lost extra machine with a free one, its whole shard closure included", async () => {
    const dir = fixture();
    const h = harness({ bursts: [[HOST_B], [HOST_C]] });
    const run = runCommand(runArgs(), h.deps);
    const outcome = run.catch((err: unknown) => err);
    const nodes = await watchNodes(`${dir}/.ci/odu.sock`);
    try {
      const { a } = await runningOnAandB(outcome, h, nodes);

      h.leases.get(HOST_B)!.die();
      await afterLoss(() => h.lanesOn(HOST_C).length === 1);

      const ask = h.burstCalls[1]!;
      expect(ask.limit).toBe(1);
      expect([...(ask.exclude ?? [])]).toEqual([hostSlotKey(HOST_A, 0)]);
      const c = h.lanesOn(HOST_C)[0]!;
      expect(isExtra(c)).toBe(true);
      expect(c.opts.tasks.map((t) => t.id)).toEqual(["prepare", "check"]);
      expect(envOf(c, "check")).toEqual({
        ODU_SHARD_INDEX: "1",
        ODU_SHARD_TOTAL: "2",
      });
      await waitFor(
        () => nodes.statusOf("check[2-of-2]::prepare") === "pending",
        20_000,
      );
      expect(a.closed).toBe(false);

      drive(c, { prepare: "ok", check: "ok" }, ["prepare", "check"]);
      await waitFor(() => h.leases.get(HOST_C)!.released, 20_000);
      drive(a, { prepare: "ok", check: "ok" }, ["check"]);
      expect(await outcome).toBe(0);
      expect(exits).toEqual([]);
    } finally {
      await nodes.close();
      await settleOrGiveUp(outcome);
    }
  }, 60_000);

  it("marks a lost extra machine's shard when no machine is free, and the primary carries on", async () => {
    const dir = fixture();
    const h = harness({ bursts: [[HOST_B], []] });
    const run = runCommand(runArgs(), h.deps);
    const outcome = run.catch((err: unknown) => err);
    const nodes = await watchNodes(`${dir}/.ci/odu.sock`);
    try {
      const { a } = await runningOnAandB(outcome, h, nodes);

      h.leases.get(HOST_B)!.die();
      await afterLoss(() => nodes.statusOf("check[2-of-2]") === "errored");
      expect(nodes.statusOf("check[2-of-2]::prepare")).toBe("ok");

      drive(a, { prepare: "ok", check: "ok" }, ["check"]);
      expect(await outcome).toBe(1);
      expect(exits).toEqual([]);
      expect(h.lanesOn(HOST_A)).toHaveLength(1);
      const statusOf = await finalStatuses(dir);
      expect(statusOf("check[1-of-2]")).toBe("ok");
    } finally {
      await nodes.close();
      await settleOrGiveUp(outcome);
    }
  }, 60_000);

  it("keeps what a lost machine finished, and spends no budget on it", async () => {
    const dir = fixture();
    const h = harness({ bursts: [[HOST_B], [HOST_C]] });
    const run = runCommand(runArgs(), h.deps);
    const outcome = run.catch((err: unknown) => err);
    const nodes = await watchNodes(`${dir}/.ci/odu.sock`);
    try {
      const { b } = await runningOnAandB(outcome, h, nodes);

      // B's shard finished `ok`, its log still on the wire: the verdict is
      // held, so the fan-in still says `running`.
      drive(b, { prepare: "ok", check: "ok" }, []);
      h.leases.get(HOST_B)!.die();
      await afterLoss(() => nodes.statusOf("check[2-of-2]") === "ok");
      expect(h.burstCalls).toHaveLength(1);
      expect(nodes.statusOf("check[2-of-2]::prepare")).toBe("ok");

      // B is gone, so A is the platform's only machine: its loss is claimed
      // again, as the first move of the whole budget.
      h.leases.get(HOST_A)!.die();
      await afterLoss(() => h.lanesOn(HOST_D).length === 1);
      await waitFor(() => logOf(dir, "_ci-setup").includes("(move 1 of 2)"), 20_000);
      expect(h.claimCalls()).toBe(2);

      drive(h.lanesOn(HOST_D)[0]!, { prepare: "ok", check: "ok" }, ["prepare", "check"]);
      expect(await outcome).toBe(0);
      expect(exits).toEqual([]);
    } finally {
      await nodes.close();
      await settleOrGiveUp(outcome);
    }
  }, 60_000);

  it("moves one machine once, however many signs it gives", async () => {
    const dir = fixture(TWO_ROOTS);
    const h = harness({ bursts: [[HOST_B], [HOST_C]] });
    const run = runCommand(runArgs(), h.deps);
    const outcome = run.catch((err: unknown) => err);
    const nodes = await watchNodes(`${dir}/.ci/odu.sock`);
    try {
      await waitForLive(
        outcome,
        () => h.lanesOn(HOST_B).length === 2 && (h.lanesOn(HOST_A)[0]?.extended.length ?? 0) === 2,
      );
      const a = h.lanesOn(HOST_A)[0]!;
      const [b1, b2] = h.lanesOn(HOST_B) as [FakeLane, FakeLane];
      drive(a, { prepare: "ok", check: "running", lint: "running" }, ["prepare"]);
      drive(b1, { prepare: "ok", [b1.opts.tasks.at(-1)!.id]: "running" }, ["prepare"]);
      drive(b2, { prepare: "ok", [b2.opts.tasks.at(-1)!.id]: "running" }, ["prepare"]);
      await waitFor(
        () =>
          nodes.statusOf("check[2-of-2]") === "running" &&
          nodes.statusOf("lint[2-of-2]") === "running",
        20_000,
      );

      b1.opts.onDead("ssh pipe died");
      h.leases.get(HOST_B)!.die();
      b2.opts.onDead("ssh pipe died");
      await afterLoss(() => h.lanesOn(HOST_C).length === 2);
      for (const c of h.lanesOn(HOST_C)) finish(c);
      drive(a, { prepare: "ok", check: "ok", lint: "ok" }, ["check", "lint"]);
      expect(await settled(outcome)).toBe(0);
      expect(exits).toEqual([]);

      // Judged once the run is over, so no second move could still be coming.
      expect(h.burstCalls).toHaveLength(2);
      expect(h.lanesOn(HOST_C)).toHaveLength(2);
      for (const root of ["check", "lint"]) {
        expect(logOf(dir, `${root}[2-of-2]::_ci-setup`)).toContain("(move 1 of 2)");
      }
    } finally {
      await nodes.close();
      await settleOrGiveUp(outcome);
    }
  }, 60_000);

  it("stops moving at the budget, and marks the work the last machine owed", async () => {
    const dir = fixture(ONE_ROOT, { ODU_MAX_LANE_RESURRECTIONS: "1" });
    const h = harness({ bursts: [[HOST_B], [HOST_C], [HOST_D]] });
    const run = runCommand(runArgs(), h.deps);
    const outcome = run.catch((err: unknown) => err);
    const nodes = await watchNodes(`${dir}/.ci/odu.sock`);
    try {
      const { a } = await runningOnAandB(outcome, h, nodes);

      h.leases.get(HOST_B)!.die();
      await afterLoss(() => h.lanesOn(HOST_C).length === 1);
      const c = h.lanesOn(HOST_C)[0]!;
      drive(c, { prepare: "ok", check: "running" }, ["prepare"]);
      await waitFor(() => nodes.statusOf("check[2-of-2]") === "running", 20_000);

      h.leases.get(HOST_C)!.die();
      await afterLoss(() => nodes.statusOf("check[2-of-2]") === "errored");
      expect(h.burstCalls).toHaveLength(2);
      expect(logOf(dir, "check[2-of-2]")).toContain("ODU_MAX_LANE_RESURRECTIONS");

      drive(a, { prepare: "ok", check: "ok" }, ["check"]);
      expect(await outcome).toBe(1);
      expect(exits).toEqual([]);
      const statusOf = await finalStatuses(dir);
      expect(statusOf("check[1-of-2]")).toBe("ok");
    } finally {
      await nodes.close();
      await settleOrGiveUp(outcome);
    }
  }, 60_000);

  it("claims again when the lost primary was the platform's only machine", async () => {
    const dir = fixture();
    const h = harness({ bursts: [[]], claims: { [PLATFORM]: [HOST_A, HOST_D] } });
    const run = runCommand(runArgs(), h.deps);
    const outcome = run.catch((err: unknown) => err);
    const nodes = await watchNodes(`${dir}/.ci/odu.sock`);
    try {
      await waitForLive(
        outcome,
        () => (h.lanesOn(HOST_A)[0]?.extended.length ?? 0) > 0,
      );
      const a = h.lanesOn(HOST_A)[0]!;
      drive(a, { prepare: "ok", check: "running" }, ["prepare"]);
      await waitFor(() => nodes.statusOf("check") === "running", 20_000);

      h.leases.get(HOST_A)!.die();
      await afterLoss(() => h.lanesOn(HOST_D).length === 1);
      expect(h.claimCalls()).toBe(2);
      const d = h.lanesOn(HOST_D)[0]!;
      expect(d.opts.tasks.map((t) => t.id)).toEqual(["prepare", "check"]);
      expect(envOf(d, "check")).toEqual({
        ODU_SHARD_INDEX: "0",
        ODU_SHARD_TOTAL: "1",
      });
      await waitFor(
        () => nodes.statusOf("_ci-setup::prepare") === "pending",
        20_000,
      );

      drive(d, { prepare: "ok", check: "ok" }, ["prepare", "check"]);
      expect(await outcome).toBe(0);
      expect(exits).toEqual([]);
    } finally {
      await nodes.close();
      await settleOrGiveUp(outcome);
    }
  }, 60_000);

});

/** The run while its extra machines are still being collected: the primary
 *  on A has run `prepare` to `ok`, and the burst ask is held open. */
async function collectingWithPrepareDone(
  outcome: Promise<unknown>,
  h: ReturnType<typeof harness>,
  nodes: Awaited<ReturnType<typeof watchNodes>>,
): Promise<FakeLane> {
  await waitForLive(
    outcome,
    () => h.burstCalls.length === 1 && h.lanesOn(HOST_A).length === 1,
  );
  const a = h.lanesOn(HOST_A)[0]!;
  drive(a, { prepare: "ok" }, ["prepare"]);
  await waitFor(() => nodes.statusOf("prepare") === "ok", 20_000);
  return a;
}

/** A primary lane rebuilt by the preparation rule: `prepare` again in
 *  private, `check` as shard 1 of `total`. */
async function expectRebuiltPrimary(
  lane: FakeLane,
  total: number,
  nodes: Awaited<ReturnType<typeof watchNodes>>,
): Promise<void> {
  expect(isExtra(lane)).toBe(false);
  expect(lane.opts.tasks.map((t) => t.id)).toEqual(["prepare", "check"]);
  expect(envOf(lane, "check")).toEqual({
    ODU_SHARD_INDEX: "0",
    ODU_SHARD_TOTAL: String(total),
  });
  await waitFor(() => nodes.statusOf("_ci-setup::prepare") === "pending", 20_000);
}

describe.if(hasJust)("a sharded platform that loses its primary while collecting its machines", () => {
  it("rebuilds the primary on the first machine collected", async () => {
    const dir = fixture();
    const collecting = Promise.withResolvers<string[]>();
    const h = harness({ bursts: [collecting.promise] });
    const run = runCommand(runArgs(), h.deps);
    const outcome = run.catch((err: unknown) => err);
    const nodes = await watchNodes(`${dir}/.ci/odu.sock`);
    try {
      const a = await collectingWithPrepareDone(outcome, h, nodes);
      h.leases.get(HOST_A)!.die();
      await waitFor(() => a.closed || exits.length > 0, 20_000);
      expect(exits).toEqual([]);

      collecting.resolve([HOST_B]);
      await afterLoss(() => h.lanesOn(HOST_B).length === 1);
      const b = h.lanesOn(HOST_B)[0]!;
      await expectRebuiltPrimary(b, 1, nodes);
      expect(h.leases.get(HOST_A)!.released).toBe(true);

      drive(b, { prepare: "ok", check: "ok" }, ["prepare", "check"]);
      expect(await outcome).toBe(0);
      expect(exits).toEqual([]);
    } finally {
      collecting.resolve([]);
      await nodes.close();
      await settleOrGiveUp(outcome);
    }
  }, 60_000);

  it("rebuilds the primary on the first of several machines, and shards over the rest", async () => {
    const dir = fixture();
    const collecting = Promise.withResolvers<string[]>();
    const h = harness({ bursts: [collecting.promise] });
    const run = runCommand(runArgs(), h.deps);
    const outcome = run.catch((err: unknown) => err);
    const nodes = await watchNodes(`${dir}/.ci/odu.sock`);
    try {
      await collectingWithPrepareDone(outcome, h, nodes);
      h.leases.get(HOST_A)!.die();
      collecting.resolve([HOST_B, HOST_C]);
      await afterLoss(
        () => h.lanesOn(HOST_B).length === 1 && h.lanesOn(HOST_C).length === 1,
      );
      const b = h.lanesOn(HOST_B)[0]!;
      const c = h.lanesOn(HOST_C)[0]!;
      await expectRebuiltPrimary(b, 2, nodes);
      expect(isExtra(c)).toBe(true);
      expect(envOf(c, "check")).toEqual({
        ODU_SHARD_INDEX: "1",
        ODU_SHARD_TOTAL: "2",
      });

      drive(b, { prepare: "ok", check: "ok" }, ["prepare", "check"]);
      drive(c, { prepare: "ok", check: "ok" }, ["prepare", "check"]);
      expect(await outcome).toBe(0);
      expect(exits).toEqual([]);
    } finally {
      collecting.resolve([]);
      await nodes.close();
      await settleOrGiveUp(outcome);
    }
  }, 60_000);

  it("claims again when no machine was collected", async () => {
    const dir = fixture();
    const collecting = Promise.withResolvers<string[]>();
    const h = harness({ bursts: [collecting.promise] });
    const run = runCommand(runArgs(), h.deps);
    const outcome = run.catch((err: unknown) => err);
    const nodes = await watchNodes(`${dir}/.ci/odu.sock`);
    try {
      await collectingWithPrepareDone(outcome, h, nodes);
      h.leases.get(HOST_A)!.die();
      collecting.resolve([]);
      await afterLoss(() => h.lanesOn(HOST_D).length === 1);
      expect(h.claimCalls()).toBe(2);
      await expectRebuiltPrimary(h.lanesOn(HOST_D)[0]!, 1, nodes);

      drive(h.lanesOn(HOST_D)[0]!, { prepare: "ok", check: "ok" }, ["prepare", "check"]);
      expect(await outcome).toBe(0);
      expect(exits).toEqual([]);
    } finally {
      collecting.resolve([]);
      await nodes.close();
      await settleOrGiveUp(outcome);
    }
  }, 60_000);

  it("treats the primary lane's death the same, with its lease still alive", async () => {
    const dir = fixture();
    const collecting = Promise.withResolvers<string[]>();
    const h = harness({ bursts: [collecting.promise] });
    const run = runCommand(runArgs(), h.deps);
    const outcome = run.catch((err: unknown) => err);
    const nodes = await watchNodes(`${dir}/.ci/odu.sock`);
    try {
      const a = await collectingWithPrepareDone(outcome, h, nodes);
      a.opts.onDead("ssh pipe died");
      collecting.resolve([HOST_B]);
      await afterLoss(() => h.lanesOn(HOST_B).length === 1);
      await expectRebuiltPrimary(h.lanesOn(HOST_B)[0]!, 1, nodes);
      expect(h.leases.get(HOST_A)!.released).toBe(true);

      drive(h.lanesOn(HOST_B)[0]!, { prepare: "ok", check: "ok" }, ["prepare", "check"]);
      expect(await outcome).toBe(0);
      expect(exits).toEqual([]);
    } finally {
      collecting.resolve([]);
      await nodes.close();
      await settleOrGiveUp(outcome);
    }
  }, 60_000);

  it("treats a primary that does not confirm its lock at the handoff the same", async () => {
    const dir = fixture();
    const h = harness({
      bursts: [[HOST_B]],
      verifyHeld: { [HOST_A]: async () => false },
    });
    const run = runCommand(runArgs(), h.deps);
    const outcome = run.catch((err: unknown) => err);
    const nodes = await watchNodes(`${dir}/.ci/odu.sock`);
    try {
      await afterLoss(() => h.lanesOn(HOST_B).length === 1);
      expect(h.lanesOn(HOST_A)[0]!.closed).toBe(true);
      expect(h.leases.get(HOST_A)!.released).toBe(true);
      const b = h.lanesOn(HOST_B)[0]!;
      expect(isExtra(b)).toBe(false);
      expect(envOf(b, "check")).toEqual({
        ODU_SHARD_INDEX: "0",
        ODU_SHARD_TOTAL: "1",
      });

      drive(b, Object.fromEntries(b.opts.tasks.map((t) => [t.id, "ok"])), b.opts.tasks.map((t) => t.id));
      expect(await outcome).toBe(0);
      expect(exits).toEqual([]);
      for (const namepath of nodes.namepaths()) {
        expect(logOf(dir, namepath)).not.toContain("venue lease stopped answering");
      }
    } finally {
      await nodes.close();
      await settleOrGiveUp(outcome);
    }
  }, 60_000);

  it("judges an unsharded platform rebuilt meanwhile by the machine it holds now", async () => {
    const SHARDED = "x86_64-linux";
    const PLAIN = "aarch64-darwin";
    const MAC_1 = "mac-one.invalid";
    const MAC_2 = "mac-two.invalid";
    const checkout = checkoutFixture({
      prefix: "odu-shard-resurrect-",
      pools: { [SHARDED]: [HOST_A, HOST_B], [PLAIN]: [MAC_1, MAC_2] },
      justfile: [
        '[metadata("ci")]',
        "default: check build",
        "",
        "prepare:",
        "    true",
        "",
        '[metadata("odu:shard=2")]',
        "check: prepare",
        "    true",
        "",
        "build: prepare",
        "    true",
        "",
      ].join("\n"),
    });
    open.push(checkout);
    const collecting = Promise.withResolvers<string[]>();
    const h = harness({
      bursts: [collecting.promise],
      claims: { [SHARDED]: [HOST_A], [PLAIN]: [MAC_1, MAC_2] },
      verifyHeld: {
        [MAC_1]: async (lease) => !lease.released,
        [MAC_2]: async (lease) => !lease.released,
      },
    });
    // One platform sharded, the other not: `check` runs only on the first,
    // `build` only on the second.
    const run = runCommand(
      { ...runArgs(), selectors: [`check@${SHARDED}`, `build@${PLAIN}`] },
      h.deps,
    );
    const outcome = run.catch((err: unknown) => err);
    const nodes = await watchNodes(`${checkout.dir}/.ci/odu.sock`, PLAIN);
    try {
      await waitForLive(
        outcome,
        () => h.burstCalls.length === 1 && h.lanesOn(MAC_1).length === 1,
      );
      const mac1 = h.lanesOn(MAC_1)[0]!;
      drive(mac1, { prepare: "ok", build: "running" }, ["prepare"]);
      await waitFor(() => nodes.statusOf("build") === "running", 20_000);
      mac1.opts.onDead("ssh pipe died");
      await afterLoss(() => h.lanesOn(MAC_2).length === 1);
      expect(h.leases.get(MAC_1)!.released).toBe(true);

      collecting.resolve([]);
      const a = h.lanesOn(HOST_A)[0]!;
      await afterLoss(() => a.extended.length > 0);
      drive(h.lanesOn(MAC_2)[0]!, { prepare: "ok", build: "ok" }, ["prepare", "build"]);
      drive(a, { prepare: "ok", check: "ok" }, ["prepare", "check"]);
      expect(await outcome).toBe(0);
      expect(exits).toEqual([]);
    } finally {
      collecting.resolve([]);
      await nodes.close();
      await settleOrGiveUp(outcome);
    }
  }, 60_000);

  it("moves an extra machine lost after the totals are fixed and before its lane started", async () => {
    const dir = fixture();
    const extending = Promise.withResolvers<void>();
    const h = harness({
      bursts: [[HOST_B], [HOST_C]],
      holdExtend: { host: HOST_A, until: extending.promise },
    });
    const run = runCommand(runArgs(), h.deps);
    const outcome = run.catch((err: unknown) => err);
    const nodes = await watchNodes(`${dir}/.ci/odu.sock`);
    try {
      await waitForLive(
        outcome,
        () => (h.lanesOn(HOST_A)[0]?.extended.length ?? 0) > 0,
      );
      expect(h.lanesOn(HOST_B)).toHaveLength(0);
      h.leases.get(HOST_B)!.die();
      await afterLoss(() => h.lanesOn(HOST_C).length === 1);
      const a = h.lanesOn(HOST_A)[0]!;
      extending.resolve();
      await waitFor(() => a.extendsAnswered > 0, 20_000);

      const c = h.lanesOn(HOST_C)[0]!;
      expect(envOf(c, "check")).toEqual({
        ODU_SHARD_INDEX: "1",
        ODU_SHARD_TOTAL: "2",
      });
      drive(a, { prepare: "ok", check: "ok" }, ["prepare", "check"]);
      drive(c, { prepare: "ok", check: "ok" }, ["prepare", "check"]);
      expect(await settled(outcome)).toBe(0);
      expect(exits).toEqual([]);
      // Judged once the run is over: the lane loop started nothing on B.
      expect(h.lanesOn(HOST_B)).toHaveLength(0);
      expect(h.lanesOn(HOST_C)).toHaveLength(1);
    } finally {
      extending.resolve();
      await nodes.close();
      await settleOrGiveUp(outcome);
    }
  }, 60_000);
});

describe.if(hasJust)("what a run does after a machine is lost", () => {
  it("starts nothing on a lost primary's host, and marks the shard nothing owes", async () => {
    // `prepare` fails on A, so `check` as shard 1 can never run and nothing
    // is owed; then A is lost while two extras are collected.
    const dir = fixture();
    const collecting = Promise.withResolvers<string[]>();
    const h = harness({ bursts: [collecting.promise] });
    const run = runCommand(runArgs(), h.deps);
    const outcome = run.catch((err: unknown) => err);
    const nodes = await watchNodes(`${dir}/.ci/odu.sock`);
    try {
      await waitForLive(
        outcome,
        () => h.burstCalls.length === 1 && h.lanesOn(HOST_A).length === 1,
      );
      drive(h.lanesOn(HOST_A)[0]!, { prepare: "failed" }, ["prepare"]);
      await waitFor(() => nodes.statusOf("prepare") === "failed", 20_000);
      h.leases.get(HOST_A)!.die();
      collecting.resolve([HOST_B, HOST_C]);
      await afterLoss(() => h.lanesOn(HOST_C).length === 1);
      expect(h.lanesOn(HOST_A)).toHaveLength(1);

      finish(h.lanesOn(HOST_C)[0]!);
      expect(await settled(outcome)).toBe(1);
      expect(exits).toEqual([]);
      expect(h.lanesOn(HOST_A)).toHaveLength(1);
      expect(h.lanesOn(HOST_B)).toHaveLength(0);
      const statusOf = await finalStatuses(dir);
      expect(statusOf("check[1-of-2]")).toBe("skipped");
      expect(statusOf("check[2-of-2]")).toBe("ok");
      expect(logOf(dir, "check[1-of-2]")).toContain("machine primary-a lost:");
    } finally {
      collecting.resolve([]);
      await nodes.close();
      await settleOrGiveUp(outcome);
    }
  }, 60_000);

  it("starts one primary lane for a platform whose primary is lost while another platform's lane is extended", async () => {
    const FIRST = "aarch64-linux";
    const SECOND = "x86_64-linux";
    const A1 = "first-a.invalid";
    const B1 = "first-b.invalid";
    const A2 = "second-a.invalid";
    const B2 = "second-b.invalid";
    const C2 = "second-c.invalid";
    const checkout = checkoutFixture({
      prefix: "odu-shard-resurrect-",
      pools: { [FIRST]: [A1, B1], [SECOND]: [A2, B2, C2] },
      justfile: ONE_ROOT,
    });
    open.push(checkout);
    const extending = Promise.withResolvers<void>();
    const asking = Promise.withResolvers<string[]>();
    const h = harness({
      bursts: { [FIRST]: [[B1]], [SECOND]: [[B2], asking.promise] },
      claims: { [FIRST]: [A1], [SECOND]: [A2] },
      holdExtend: { host: A1, until: extending.promise },
    });
    const run = runCommand(runArgs(), h.deps);
    const outcome = run.catch((err: unknown) => err);
    try {
      // The lane loop waits on FIRST's extend; SECOND's totals are fixed.
      await waitForLive(
        outcome,
        () => (h.lanesOn(A1)[0]?.extended.length ?? 0) > 0,
      );
      h.leases.get(A2)!.die();
      await afterLoss(() => h.burstCalls.length === 3);
      const a1 = h.lanesOn(A1)[0]!;
      extending.resolve();
      await waitFor(() => a1.extendsAnswered > 0, 20_000);
      await afterLoss(() => h.lanesOn(B2).length === 1);
      expect(h.lanesOn(A2)).toHaveLength(1);

      asking.resolve([C2]);
      await afterLoss(() => h.lanesOn(C2).length === 1);
      for (const host of [A1, B1, B2, C2]) finish(h.lanesOn(host)[0]!);
      expect(await settled(outcome)).toBe(0);
      expect(exits).toEqual([]);
      expect(h.lanesOn(A2)).toHaveLength(1);
      const secondPrimaries = h.lanes.filter(
        (lane) => lane.opts.platform === SECOND && !isExtra(lane),
      );
      expect(secondPrimaries.map((lane) => lane.opts.host)).toEqual([A2, C2]);
    } finally {
      extending.resolve();
      asking.resolve([]);
      await settleOrGiveUp(outcome);
    }
  }, 60_000);

  it("moves a lost primary's work to the machine its ask finds, though the last other machine was lost meanwhile", async () => {
    const dir = fixture();
    const asking = Promise.withResolvers<string[]>();
    const h = harness({ bursts: [[HOST_B], asking.promise] });
    const run = runCommand(runArgs(), h.deps);
    const outcome = run.catch((err: unknown) => err);
    const nodes = await watchNodes(`${dir}/.ci/odu.sock`);
    try {
      const { b } = await runningOnAandB(outcome, h, nodes);
      h.leases.get(HOST_A)!.die();
      await afterLoss(() => h.burstCalls.length === 2);
      // B's shard has finished — its log is still on the wire — and then B
      // is lost too, while the ask for A's replacement is still out.
      drive(b, { prepare: "ok", check: "ok" }, []);
      h.leases.get(HOST_B)!.die();
      await afterLoss(() => nodes.statusOf("check[2-of-2]") === "ok");

      asking.resolve([HOST_C]);
      await afterLoss(() => h.lanesOn(HOST_C).length === 1);
      const c = h.lanesOn(HOST_C)[0]!;
      expect(isExtra(c)).toBe(false);
      finish(c);
      expect(await settled(outcome)).toBe(0);
      expect(exits).toEqual([]);
      expect(h.leases.get(HOST_C)!.released).toBe(true);
    } finally {
      asking.resolve([]);
      await nodes.close();
      await settleOrGiveUp(outcome);
    }
  }, 60_000);

  it("spends the budget on machines replaced, not on asks that found none", async () => {
    const dir = fixture(ONE_ROOT, { ODU_MAX_LANE_RESURRECTIONS: "1" });
    const h = harness({ bursts: [[HOST_B], []] });
    const run = runCommand(runArgs(), h.deps);
    const outcome = run.catch((err: unknown) => err);
    const nodes = await watchNodes(`${dir}/.ci/odu.sock`);
    try {
      await runningOnAandB(outcome, h, nodes);
      h.leases.get(HOST_B)!.die();
      await afterLoss(() => nodes.statusOf("check[2-of-2]") === "errored");

      // The ask for B found nothing; the one move allowed is still to make.
      h.leases.get(HOST_A)!.die();
      await afterLoss(() => h.lanesOn(HOST_D).length === 1);
      finish(h.lanesOn(HOST_D)[0]!);
      expect(await settled(outcome)).toBe(1);
      expect(exits).toEqual([]);
      expect(logOf(dir, "_ci-setup")).toContain("(move 1 of 1)");
    } finally {
      await nodes.close();
      await settleOrGiveUp(outcome);
    }
  }, 60_000);

  it("ends the logs of what a retired machine had finished, saying why", async () => {
    const dir = fixture();
    const h = harness({ bursts: [[HOST_B]] });
    const run = runCommand({ ...runArgs(), runId: "retired-logs" }, h.deps);
    const outcome = run.catch((err: unknown) => err);
    const socket = `${dir}/.ci/odu.sock`;
    const nodes = await watchNodes(socket);
    const shard = await watchLogEnd(socket, `check[2-of-2]@${PLATFORM}`);
    const shardSetup = await watchLogEnd(socket, `check[2-of-2]::_ci-setup@${PLATFORM}`);
    try {
      const { a, b } = await runningOnAandB(outcome, h, nodes);
      // B's shard finished `ok`; its log's end is still on the wire when B is
      // lost, and nothing on B is owed.
      drive(b, { prepare: "ok", check: "ok" }, []);
      h.leases.get(HOST_B)!.die();
      await afterLoss(() => shard.ended() && shardSetup.ended());

      drive(a, { prepare: "ok", check: "ok" }, ["check"]);
      expect(await settled(outcome)).toBe(0);
      const recorded = handleFor("retired-logs", { root: `${dir}/.ci/state/runs` });
      const attempt = readAttemptRecord(recorded, `check[2-of-2]@${PLATFORM}`, 1);
      expect(attempt?.logComplete).toBe(false);
      expect(attempt?.logTruncationReason).toContain("extra-b was lost");
    } finally {
      await shard.close();
      await shardSetup.close();
      await nodes.close();
      await settleOrGiveUp(outcome);
    }
  }, 60_000);

  it("keeps a platform whose lost primary nothing replaced in the header and the record", async () => {
    const dir = fixture();
    const replacement = Promise.withResolvers<string[]>();
    const h = harness({ bursts: [[HOST_B], replacement.promise] });
    const run = runCommand({ ...runArgs(), runId: "unreplaced-roster" }, h.deps);
    const outcome = run.catch((err: unknown) => err);
    const socket = `${dir}/.ci/odu.sock`;
    const nodes = await watchNodes(socket);
    const header = await watchHeader(socket);
    const said = (): string => rosterLine(header.latest());
    try {
      const { b } = await runningOnAandB(outcome, h, nodes);
      await waitFor(() => said() === `leased ${HOST_A}`, 20_000);

      h.leases.get(HOST_A)!.die();
      // The ask for A's replacement is out and held: the header says so.
      await afterLoss(() => h.burstCalls.length === 2);
      await waitFor(() => said() === "claiming", 20_000);

      // No free machine. A's work is marked; the extra on B keeps running, and
      // the platform keeps its place, on the host its primary last ran on.
      replacement.resolve([]);
      await afterLoss(() => nodes.statusOf("check[1-of-2]") === "errored");
      await waitFor(() => said() === `leased ${HOST_A}`, 20_000);
      expect(b.closed).toBe(false);

      finish(b);
      expect(await settled(outcome)).toBe(1);
      const lines = header.seen().map((seen) => rosterLine(seen));
      expect(lines).not.toContain("absent");
      expect(header.seen().map((seen) => runPhase(seen))).not.toContain("no_lanes");
      expect(journalledPhases(dir, "unreplaced-roster")).not.toContain("no_lanes");
      await waitFor(() => readLedger(dir).length === 1, 20_000);
      expect(readLedger(dir)[0]!.lanes).toContainEqual({
        platform: PLATFORM,
        host: HOST_A,
      });
    } finally {
      await header.close();
      await nodes.close();
      await settleOrGiveUp(outcome);
    }
  }, 60_000);

  it("leaves `claiming` once the last ask answers, whichever machine it was for", async () => {
    const dir = fixture(THREE_SHARDS);
    const primaryAsk = Promise.withResolvers<string[]>();
    const extraAsk = Promise.withResolvers<string[]>();
    const h = harness({
      bursts: [[HOST_B, HOST_C], primaryAsk.promise, extraAsk.promise],
    });
    const run = runCommand({ ...runArgs(), runId: "two-asks-roster" }, h.deps);
    const outcome = run.catch((err: unknown) => err);
    const socket = `${dir}/.ci/odu.sock`;
    const nodes = await watchNodes(socket);
    const header = await watchHeader(socket);
    const said = (): string => rosterLine(header.latest());
    try {
      await waitForLive(
        outcome,
        () =>
          h.lanesOn(HOST_B).length === 1 &&
          h.lanesOn(HOST_C).length === 1 &&
          (h.lanesOn(HOST_A)[0]?.extended.length ?? 0) > 0,
      );
      const [a, b, c] = [HOST_A, HOST_B, HOST_C].map((host) => h.lanesOn(host)[0]!);
      for (const lane of [a!, b!, c!]) {
        drive(lane, { prepare: "ok", check: "running" }, ["prepare"]);
      }
      await waitFor(
        () =>
          nodes.statusOf("check[1-of-3]") === "running" &&
          nodes.statusOf("check[2-of-3]") === "running" &&
          nodes.statusOf("check[3-of-3]") === "running",
        20_000,
      );

      // The primary is lost and its ask held; then an extra, its ask held too.
      h.leases.get(HOST_A)!.die();
      await afterLoss(() => h.burstCalls.length === 2);
      await waitFor(() => said() === "claiming", 20_000);
      h.leases.get(HOST_B)!.die();
      await afterLoss(() => h.burstCalls.length === 3);

      // The primary's ask answers first, the extra's after it.
      primaryAsk.resolve([]);
      await afterLoss(() => nodes.statusOf("check[1-of-3]") === "errored");
      extraAsk.resolve([]);
      await afterLoss(() => nodes.statusOf("check[2-of-3]") === "errored");
      await waitFor(() => said() === `leased ${HOST_A}`, 20_000);

      finish(c!);
      expect(await settled(outcome)).toBe(1);
      expect(journalledPhases(dir, "two-asks-roster").at(-1)).toBe("lanes");
      await waitFor(() => readLedger(dir).length === 1, 20_000);
      expect(readLedger(dir)[0]!.lanes).toContainEqual({
        platform: PLATFORM,
        host: HOST_A,
      });
    } finally {
      primaryAsk.resolve([]);
      extraAsk.resolve([]);
      await header.close();
      await nodes.close();
      await settleOrGiveUp(outcome);
    }
  }, 60_000);
});
