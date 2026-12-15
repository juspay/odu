import { describe, expect, it, jest } from "bun:test";
import type { Lane } from "./lane";
import type { LeaseHandle } from "./lease";
import { ExecutionRoster } from "./executionRoster";

function lane(platform: string): Lane {
  return {
    platform,
    extend: jest.fn(async () => true),
    rerun: jest.fn(async () => true),
    cancel: jest.fn(async () => true),
    drain: jest.fn(async () => ({ reason: "complete" as const })),
    close: jest.fn(),
  };
}

function lease(host: string): LeaseHandle {
  return { host, release: jest.fn() };
}

describe("ExecutionRoster", () => {
  it("routes public shard nodes to the runner that owns their local node", () => {
    const roster = new ExecutionRoster(() => {});
    const primary = lane("x86_64-linux");
    const burst = lane("x86_64-linux");
    roster.addLane(
      "x86_64-linux",
      primary,
      ["install", "e2e"],
      (id) => `${id}@x86_64-linux`,
    );
    roster.addLane(
      "x86_64-linux",
      burst,
      ["install", "e2e"],
      (id) => `e2e[2-of-2]::${id}@x86_64-linux`,
    );

    expect(roster.route("x86_64-linux", "install@x86_64-linux")).toEqual({
      lane: primary,
      localId: "install",
    });
    expect(
      roster.route(
        "x86_64-linux",
        "e2e[2-of-2]::install@x86_64-linux",
      ),
    ).toEqual({ lane: burst, localId: "install" });
  });

  it("routes a deferred task phase onto its existing lane", () => {
    const roster = new ExecutionRoster(() => {});
    const primary = lane("x86_64-linux");
    roster.addLane(
      "x86_64-linux",
      primary,
      ["install"],
      (id) => `${id}@x86_64-linux`,
    );
    expect(
      roster.extendLane(
        "x86_64-linux",
        primary,
        ["e2e"],
        (id) => `e2e[1-of-4]::${id}@x86_64-linux`,
      ),
    ).toBe(true);
    expect(roster.route("x86_64-linux", "e2e[1-of-4]::e2e@x86_64-linux"))
      .toEqual({ lane: primary, localId: "e2e" });
  });

  it("cancels every lane and releases every lease in one platform execution", () => {
    const released: LeaseHandle[] = [];
    const roster = new ExecutionRoster((value) => {
      released.push(value);
      value.release();
    });
    const primary = lane("x86_64-linux");
    const burst = lane("x86_64-linux");
    const primaryLease = lease("ci-1");
    const burstLease = lease("ci-2");
    roster.ensure("x86_64-linux");
    roster.addLane("x86_64-linux", primary, [], (id) => id);
    roster.addLane("x86_64-linux", burst, [], (id) => id);
    roster.addLease("x86_64-linux", primaryLease);
    roster.addLease("x86_64-linux", burstLease);

    expect(roster.cancel("x86_64-linux")).toBe(true);
    expect(primary.close).toHaveBeenCalledTimes(1);
    expect(burst.close).toHaveBeenCalledTimes(1);
    expect(released).toEqual([primaryLease, burstLease]);
    expect(primaryLease.release).toHaveBeenCalledTimes(1);
    expect(burstLease.release).toHaveBeenCalledTimes(1);
    expect(roster.accepts("x86_64-linux")).toBe(false);
  });

  it("refuses resources that arrive after a mid-claim cancellation", () => {
    const roster = new ExecutionRoster(() => {});
    roster.ensure("x86_64-linux");
    roster.cancel("x86_64-linux");
    const lateLane = lane("x86_64-linux");

    roster.addLane("x86_64-linux", lateLane, [], (id) => id);

    expect(lateLane.close).toHaveBeenCalledTimes(1);
    expect(roster.addLease("x86_64-linux", lease("ci-1"))).toBe(false);
  });

  it("retires one machine whole and forgets it, leaving the others running", () => {
    const released: LeaseHandle[] = [];
    const roster = new ExecutionRoster((value) => released.push(value));
    const primaryLease = lease("ci-1");
    const extraLease = lease("ci-2");
    const primary = lane("x86_64-linux");
    const check = lane("x86_64-linux");
    const lint = lane("x86_64-linux");
    roster.addLease("x86_64-linux", primaryLease, "primary");
    roster.addLease("x86_64-linux", extraLease);
    roster.addLane("x86_64-linux", primary, ["check"], (id) => `${id}@x`, primaryLease);
    roster.addLane("x86_64-linux", check, ["check"], (id) => `check[2-of-2]::${id}@x`, extraLease);
    roster.addLane("x86_64-linux", lint, ["lint"], (id) => `lint[2-of-2]::${id}@x`, extraLease);

    expect(roster.machine("x86_64-linux", extraLease)?.lanes).toHaveLength(2);
    expect(roster.retireMachine("x86_64-linux", extraLease)).toEqual([check, lint]);
    expect(check.close).toHaveBeenCalledTimes(1);
    expect(lint.close).toHaveBeenCalledTimes(1);
    expect(primary.close).not.toHaveBeenCalled();
    expect(released).toEqual([extraLease]);
    // A later sign from the same machine finds nothing to act on.
    expect(roster.machine("x86_64-linux", extraLease)).toBeUndefined();
    expect(roster.route("x86_64-linux", "check[2-of-2]::check@x")).toBeUndefined();
    expect(roster.heldLeases("x86_64-linux")).toEqual([primaryLease]);
    expect(roster.machine("x86_64-linux", primaryLease)?.primary).toBe(true);
  });

  it("gives an extra machine back with its last lane, and keeps the primary's", () => {
    const released: LeaseHandle[] = [];
    const roster = new ExecutionRoster((value) => released.push(value));
    const primaryLease = lease("ci-1");
    const extraLease = lease("ci-2");
    const primary = lane("x86_64-linux");
    const check = lane("x86_64-linux");
    const lint = lane("x86_64-linux");
    roster.addLease("x86_64-linux", primaryLease, "primary");
    roster.addLease("x86_64-linux", extraLease);
    roster.addLane("x86_64-linux", primary, [], (id) => id, primaryLease);
    roster.addLane("x86_64-linux", check, [], (id) => id, extraLease);
    roster.addLane("x86_64-linux", lint, [], (id) => id, extraLease);

    roster.endLane("x86_64-linux", check);
    expect(released).toEqual([]);
    roster.endLane("x86_64-linux", lint);
    expect(released).toEqual([extraLease]);
    roster.endLane("x86_64-linux", primary);
    expect(released).toEqual([extraLease]);
  });
});
