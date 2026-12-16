/**
 * A held lease is lost when the machine says so, never because one answer was
 * slow.
 *
 * The rule, tested here end to end through `tryClaim` over a stand-in machine
 * (`standInMachine.testlib.ts`), on a virtual clock: a held lease is lost when,
 * and only when, a pulse is answered and the lock is not ours, a pulse fails,
 * or the link reports the far end gone. A pulse with no answer yet decides
 * nothing. The case this exists for is the first one: a machine busy enough to
 * miss one liveness round trip used to have its link force-cycled, which ended
 * the runner holding the lock — odu releasing its own lease, and the run
 * ending with the machine alive.
 */

import { afterEach, beforeEach, describe, expect, it, jest } from "bun:test";
import {
  RPC_PING_FATAL_SILENCE_MS,
  RPC_PING_TIMEOUT_MS,
} from "@kolu/surface/keepAlive";
import { DEFAULT_SSH_KEEPALIVE } from "@kolu/surface-remote";
import { Effect } from "effect";
import { deadManMs } from "../runner/leaseHold";
import { type LeaseHandle, type LeaseIdentity, tryClaim } from "./lease";
import {
  advanceBy,
  noRunnerDrv,
  scriptedMachine,
  type ScriptedMachine,
  wiredMachine,
} from "./standInMachine.testlib";

const identity: LeaseIdentity = { holder: "me@desk", run: "abc1234#1" };
const ours = {
  state: "busy" as const,
  heldBy: { ...identity, sinceMs: 1 },
};
const theirs = {
  state: "busy" as const,
  heldBy: { holder: "other@desk", run: "def5678#1", sinceMs: 2 },
};

const tick = (ms: number): void => {
  jest.advanceTimersByTime(ms);
};

/** A machine that grants the lock and answers each `lease.probe` with
 *  `probe(n)`, `n` counting from 0. */
function leaseMachine(
  probe: (n: number) => Effect.Effect<unknown, unknown>,
): ScriptedMachine & { probes: () => number } {
  let probes = 0;
  const machine = scriptedMachine({
    unary: (tag) => {
      switch (tag) {
        case "surface/lease/claim":
          return Effect.succeed({ status: "held" });
        case "surface/lease/probe":
          return probe(probes++);
        case "surface/lease/release":
          return Effect.succeed({ ok: true });
        default:
          return Effect.die(new Error(`stand-in: no script for ${tag}`));
      }
    },
  });
  return { ...machine, probes: () => probes };
}

/** Claim `box` through `dial`, moving the clock while the claim settles. */
async function claim(
  dial: ScriptedMachine["dial"],
): Promise<LeaseHandle> {
  let settled = false;
  const pending = tryClaim("box", identity, {
    resolveDrvPath: noRunnerDrv,
    dial,
  }).finally(() => {
    settled = true;
  });
  for (let i = 0; i < 50 && !settled; i += 1) await advanceBy(tick, 100);
  const result = await pending;
  if (result.kind !== "held") {
    throw new Error(`stand-in claim was not held: ${JSON.stringify(result)}`);
  }
  return result.lease;
}

/** When `lease.lost` resolved, in virtual ms after this call; null while it
 *  has not. */
function watchLost(lease: LeaseHandle): () => number | null {
  const t0 = Date.now();
  let at: number | null = null;
  void lease.lost?.then(() => {
    at = Date.now() - t0;
  });
  return () => at;
}

beforeEach(() => {
  // Before anything is built: kolu arms its timers at construction.
  jest.useFakeTimers();
});
afterEach(() => {
  jest.useRealTimers();
});

describe("a held lease", () => {
  it("is not lost when the machine misses a liveness round trip but holds the lock", async () => {
    const machine = leaseMachine(() => Effect.succeed(ours));
    const lease = await claim(machine.dial);
    const lostAt = watchLost(lease);
    try {
      await advanceBy(tick, 60_000, 500);
      expect(lostAt()).toBeNull();
      expect(machine.teardowns()).toBe(0);
      expect(machine.probes()).toBeGreaterThan(20);
    } finally {
      lease.release();
    }
  });

  it("is lost when a pulse is answered by another holder", async () => {
    const machine = leaseMachine((n) =>
      Effect.succeed(n < 2 ? ours : theirs),
    );
    const lease = await claim(machine.dial);
    const lostAt = watchLost(lease);
    try {
      await advanceBy(tick, 10_000);
      expect(lostAt()).not.toBeNull();
    } finally {
      lease.release();
    }
  });

  it("is not lost by a pulse that answers late, and asks nothing more meanwhile", async () => {
    const late = Promise.withResolvers<unknown>();
    const machine = leaseMachine((n) =>
      n === 0 ? Effect.promise(() => late.promise) : Effect.succeed(ours),
    );
    const lease = await claim(machine.dial);
    const lostAt = watchLost(lease);
    try {
      await advanceBy(tick, 50_000, 500);
      expect(machine.probes()).toBe(1);
      late.resolve(ours);
      await advanceBy(tick, 5_000);
      expect(lostAt()).toBeNull();
      expect(machine.probes()).toBeGreaterThan(1);
      expect(machine.teardowns()).toBe(0);
    } finally {
      lease.release();
    }
  });

  it("is lost when a pulse fails", async () => {
    const machine = leaseMachine((n) =>
      n < 1 ? Effect.succeed(ours) : Effect.fail(new Error("transport gone")),
    );
    const lease = await claim(machine.dial);
    const lostAt = watchLost(lease);
    try {
      await advanceBy(tick, 10_000);
      expect(lostAt()).not.toBeNull();
    } finally {
      lease.release();
    }
  });

  it("is lost when the far process exits", async () => {
    const machine = leaseMachine(() => Effect.succeed(ours));
    const lease = await claim(machine.dial);
    const lostAt = watchLost(lease);
    try {
      await advanceBy(tick, 3_000);
      expect(lostAt()).toBeNull();
      machine.exit();
      await advanceBy(tick, 500);
      expect(lostAt()).not.toBeNull();
    } finally {
      lease.release();
    }
  });

  it("is never lost after release, and stops asking", async () => {
    const machine = leaseMachine(() => Effect.succeed(ours));
    const lease = await claim(machine.dial);
    const lostAt = watchLost(lease);
    await advanceBy(tick, 3_000);
    lease.release();
    const asked = machine.probes();
    await advanceBy(tick, 30_000, 500);
    expect(lostAt()).toBeNull();
    expect(machine.probes()).toBe(asked);
  });

  it("is lost within kolu's link keep-alive when the machine really falls silent", async () => {
    const machine = wiredMachine({ ...identity, sinceMs: 1 });
    const lease = await claim(machine.dial);
    try {
      await advanceBy(tick, 3_000);
      const lostAt = watchLost(lease);
      machine.stall();
      await advanceBy(tick, RPC_PING_FATAL_SILENCE_MS + 5_000, 1_000);
      const at = lostAt();
      expect(at).not.toBeNull();
      expect(at as number).toBeGreaterThan(RPC_PING_TIMEOUT_MS);
      expect(at as number).toBeLessThanOrEqual(RPC_PING_FATAL_SILENCE_MS + 2_000);
    } finally {
      lease.release();
      jest.useRealTimers();
      await machine.done();
    }
  });
});

/** What `verifyHeld()` answered, and the virtual clock when it did. */
function watchVerify(
  lease: LeaseHandle,
): () => { held: boolean; at: number } | null {
  let answer: { held: boolean; at: number } | null = null;
  const verify = lease.verifyHeld;
  if (verify === undefined) throw new Error("a held lease can verify itself");
  void verify().then((held) => {
    answer = { held, at: Date.now() };
  });
  return () => answer;
}

describe("the start-of-run check that a lease is still held", () => {
  it("waits for a late answer, and says held when it is ours", async () => {
    const late = Promise.withResolvers<void>();
    // Every probe — the pulse's and the check's — waits until the machine
    // answers, 30s in.
    const machine = leaseMachine(() =>
      Effect.promise(() => late.promise.then(() => ours)),
    );
    const lease = await claim(machine.dial);
    const lostAt = watchLost(lease);
    try {
      const verdict = watchVerify(lease);
      await advanceBy(tick, 30_000, 500);
      expect(verdict()).toBeNull();
      late.resolve();
      await advanceBy(tick, 500);
      expect(verdict()?.held).toBe(true);
      expect(lostAt()).toBeNull();
    } finally {
      lease.release();
    }
  });

  it("says not held when the lock is someone else's", async () => {
    const machine = leaseMachine(() => Effect.succeed(theirs));
    const lease = await claim(machine.dial);
    try {
      const verdict = watchVerify(lease);
      await advanceBy(tick, 500);
      expect(verdict()?.held).toBe(false);
    } finally {
      lease.release();
    }
  });

  it("says not held when the question fails", async () => {
    const machine = leaseMachine(() =>
      Effect.fail(new Error("transport gone")),
    );
    const lease = await claim(machine.dial);
    try {
      const verdict = watchVerify(lease);
      await advanceBy(tick, 500);
      expect(verdict()?.held).toBe(false);
    } finally {
      lease.release();
    }
  });

  it("says not held when the far process exits while it waits", async () => {
    const machine = leaseMachine(() => Effect.never);
    const lease = await claim(machine.dial);
    try {
      const verdict = watchVerify(lease);
      await advanceBy(tick, 3_000);
      expect(verdict()).toBeNull();
      machine.exit();
      await advanceBy(tick, 500);
      expect(verdict()?.held).toBe(false);
    } finally {
      lease.release();
    }
  });

  it("says not held within kolu's link keep-alive when the machine really falls silent", async () => {
    const machine = wiredMachine({ ...identity, sinceMs: 1 });
    const lease = await claim(machine.dial);
    try {
      await advanceBy(tick, 3_000);
      machine.stall();
      const stalledAt = Date.now();
      const verdict = watchVerify(lease);
      await advanceBy(tick, RPC_PING_FATAL_SILENCE_MS + 5_000, 1_000);
      const answer = verdict();
      expect(answer?.held).toBe(false);
      expect((answer?.at as number) - stalledAt).toBeLessThanOrEqual(
        RPC_PING_FATAL_SILENCE_MS,
      );
    } finally {
      lease.release();
      jest.useRealTimers();
      await machine.done();
    }
  });
});

describe("who ends a silent link", () => {
  it("the coordinator's ssh gives up before the machine hands the lock on", () => {
    // With no watchdog of odu's own, a silently gone machine is noticed by
    // ssh's keepalive. The machine's lock holder lets go after its dead-man
    // window without inbound bytes. If the machine could let go FIRST, another
    // run could take the lock while this coordinator still believed it held
    // it — two runs on one venue.
    const sshGivesUpMs =
      DEFAULT_SSH_KEEPALIVE.intervalS * (DEFAULT_SSH_KEEPALIVE.countMax + 1) * 1000;
    expect(sshGivesUpMs).toBeLessThanOrEqual(deadManMs());
  });
});
