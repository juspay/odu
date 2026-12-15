/**
 * A lane dies when its machine is gone, never because one answer was slow.
 *
 * `startLane` over a stand-in machine (`standInMachine.testlib.ts`), on a
 * virtual clock. A lane is one-shot — the first link death after attach ends
 * it, and on a sharded platform its unfinished jobs are errored — so a link
 * the coordinator cycles itself, because a busy machine missed one liveness
 * round trip, costs the run real work on a machine that was alive.
 */

import { afterEach, beforeEach, describe, expect, it, jest } from "bun:test";
import { RPC_PING_FATAL_SILENCE_MS } from "@kolu/surface/keepAlive";
import { EMPTY_STATE } from "@odu/run-client/surface";
import { Effect, Stream } from "effect";
import { type Lane, startLane } from "./lane";
import {
  advanceBy,
  noRunnerDrv,
  scriptedMachine,
  type ScriptedMachine,
  wiredMachine,
} from "./standInMachine.testlib";

const tick = (ms: number): void => {
  jest.advanceTimersByTime(ms);
};

/** A runner that accepts the run and publishes its (empty) state. The nodes
 *  stream is `nodes`, by default one empty state and then open forever. */
function laneMachine(
  nodes: () => Stream.Stream<unknown, unknown> = () =>
    Stream.concat(Stream.make(EMPTY_STATE), Stream.never),
): ScriptedMachine {
  return scriptedMachine({
    unary: (tag) => {
      if (tag === "surface/run/configure") {
        return Effect.succeed({ ok: true, error: null });
      }
      return Effect.die(new Error(`stand-in: no script for ${tag}`));
    },
    stream: (tag) => (tag === "surface/nodes/get" ? nodes() : Stream.never),
  });
}

function lane(dial: ScriptedMachine["dial"]): {
  lane: Lane;
  deaths: string[];
  /** The virtual clock when `onDead` ran; null while it has not. */
  diedAt: () => number | null;
} {
  const deaths: string[] = [];
  let at: number | null = null;
  const started = startLane({
    platform: "x86_64-linux",
    host: "box",
    tasks: [{ id: "build", command: "true", needs: [] }],
    pipelineName: "ci",
    origin: null,
    sha: null,
    workspace: null,
    resolveDrvPath: noRunnerDrv,
    onSetupLine: () => {},
    onNodes: () => {},
    onLogFrame: () => {},
    onDead: (error) => {
      deaths.push(error);
      at ??= Date.now();
    },
    dial,
  });
  return { lane: started, deaths, diedAt: () => at };
}

const configured = (machine: ScriptedMachine): boolean =>
  machine.calls.some((call) => call.tag === "surface/run/configure");

beforeEach(() => {
  // Before anything is built: kolu arms its timers at construction.
  jest.useFakeTimers();
});
afterEach(() => {
  jest.useRealTimers();
});

describe("a lane's link", () => {
  it("is not ended when the machine misses a liveness round trip", async () => {
    const machine = laneMachine();
    const run = lane(machine.dial);
    try {
      await advanceBy(tick, 2_000);
      expect(configured(machine)).toBe(true);
      await advanceBy(tick, 60_000, 500);
      expect(run.deaths).toEqual([]);
      expect(machine.teardowns()).toBe(0);
    } finally {
      run.lane.close();
    }
  });

  it("dies once when the nodes stream fails", async () => {
    const fail = Promise.withResolvers<void>();
    const machine = laneMachine(() =>
      Stream.concat(
        Stream.make(EMPTY_STATE),
        Stream.unwrap(
          Effect.as(
            Effect.promise(() => fail.promise),
            Stream.fail(new Error("transport gone")),
          ),
        ),
      ),
    );
    const run = lane(machine.dial);
    try {
      await advanceBy(tick, 2_000);
      expect(configured(machine)).toBe(true);
      expect(run.deaths).toEqual([]);
      fail.resolve();
      await advanceBy(tick, 2_000);
      expect(run.deaths).toHaveLength(1);
    } finally {
      run.lane.close();
    }
  });

  it("dies when the far process exits after attach", async () => {
    const machine = laneMachine();
    const run = lane(machine.dial);
    try {
      await advanceBy(tick, 2_000);
      expect(configured(machine)).toBe(true);
      machine.exit();
      await advanceBy(tick, 1_000);
      expect(run.deaths).toHaveLength(1);
    } finally {
      run.lane.close();
    }
  });

  it("dies within kolu's link keep-alive when the machine really falls silent", async () => {
    const machine = wiredMachine({ holder: "me@desk", run: null, sinceMs: 1 });
    const run = lane(machine.dial);
    try {
      await advanceBy(tick, 2_000);
      expect(run.diedAt()).toBeNull();
      const stalledAt = Date.now();
      machine.stall();
      await advanceBy(tick, RPC_PING_FATAL_SILENCE_MS + 5_000, 1_000);
      const at = run.diedAt();
      expect(at).not.toBeNull();
      expect(run.deaths).toHaveLength(1);
      expect((at as number) - stalledAt).toBeLessThanOrEqual(
        RPC_PING_FATAL_SILENCE_MS,
      );
    } finally {
      run.lane.close();
      jest.useRealTimers();
      await machine.done();
    }
  });
});
