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
import { handleFor, readAttemptRecord } from "@odu/run-history/store";
import type { NodeStatus } from "@odu/run-client/surface";
import { waitFor } from "../common/scaffoldForTest";
import type { TaskSpec } from "../common/spec";
import type { Lane, LaneOptions } from "./lane";
import { type BurstLeaseOpts, hostSlotKey } from "./lease";
import type { ClaimOutcome } from "./runEnv";
import { runCommand } from "./run";
import {
  checkoutFixture,
  type FakeLease,
  fakeLease,
  type Fixture,
  finalStatuses,
  hasJust,
  laneState,
  logOf,
  PLATFORM,
  runArgs,
  settleOrGiveUp,
  waitForLive,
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
}

/** A primary lane runs the pipeline under its own name; an extra lane runs
 *  `<name>:<root>:<i>/<total>`. */
const isExtra = (lane: FakeLane): boolean => lane.opts.pipelineName.includes(":");

/** The injected claim, burst ask and lanes, plus what the assertions read. */
function harness(opts: {
  /** The hosts each `leaseBurstSlots` call answers, in order; a call past the
   *  end answers nothing. A promise holds that call open. */
  bursts: (string[] | Promise<string[]>)[];
  /** The hosts each `claimVenues` call answers, in order. */
  claims?: string[];
}) {
  const lanes: FakeLane[] = [];
  const leases = new Map<string, FakeLease>();
  const burstCalls: BurstLeaseOpts[] = [];
  const claims = opts.claims ?? [HOST_A, HOST_D];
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
    const entry: FakeLane = { opts: laneOpts, closed: false, extended: [] };
    lanes.push(entry);
    snapshotFrames(laneOpts, ["_ci-setup", ...laneOpts.tasks.map((t) => t.id)]);
    return {
      platform: laneOpts.platform,
      extend: async (tasks) => {
        entry.extended.push(...tasks);
        snapshotFrames(laneOpts, tasks.map((t) => t.id));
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
    const made = fakeLease(host);
    leases.set(host, made);
    return made;
  };

  const claimVenues = async (): Promise<ClaimOutcome> => {
    const host = claims[claimCalls] ?? HOST_D;
    claimCalls += 1;
    return { ok: true, lanes: { [PLATFORM]: host }, leases: [lease(host)] };
  };

  const leaseBurstSlots = async (call: BurstLeaseOpts) => {
    const answer = opts.bursts[burstCalls.length] ?? [];
    burstCalls.push(call);
    return (await answer).map(lease);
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
      // Give any second move the chance to be wrongly made.
      await new Promise((r) => setTimeout(r, 150));

      expect(h.burstCalls).toHaveLength(2);
      expect(h.lanesOn(HOST_C)).toHaveLength(2);
      for (const root of ["check", "lint"]) {
        expect(logOf(dir, `${root}[2-of-2]::_ci-setup`)).toContain("(move 1 of 2)");
      }

      for (const c of h.lanesOn(HOST_C)) {
        drive(c, Object.fromEntries(c.opts.tasks.map((t) => [t.id, "ok"])), c.opts.tasks.map((t) => t.id));
      }
      drive(a, { prepare: "ok", check: "ok", lint: "ok" }, ["check", "lint"]);
      expect(await outcome).toBe(0);
      expect(exits).toEqual([]);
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
    const h = harness({ bursts: [[]], claims: [HOST_A, HOST_D] });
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

  it("still ends the run when the primary is lost while extra machines are being collected", async () => {
    const dir = fixture();
    const collecting = Promise.withResolvers<string[]>();
    const h = harness({ bursts: [collecting.promise] });
    const run = runCommand(runArgs(), h.deps);
    const outcome = run.catch((err: unknown) => err);
    const nodes = await watchNodes(`${dir}/.ci/odu.sock`);
    try {
      await waitForLive(outcome, () => h.burstCalls.length === 1 && h.lanesOn(HOST_A).length === 1);
      h.leases.get(HOST_A)!.die();
      await waitFor(() => exits.length > 0, 20_000);
      expect(exits).toEqual([1]);
    } finally {
      collecting.resolve([]);
      await nodes.close();
      await settleOrGiveUp(outcome);
    }
  }, 60_000);
});
