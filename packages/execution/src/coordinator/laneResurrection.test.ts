/**
 * The resurrection budget, with no socket, no git repo and no lane fake — the
 * point of it being a function of an env bag rather than a constant in a
 * 2 900-line orchestrator.
 */

import { describe, expect, it } from "bun:test";
import type { NodeStatus } from "@odu/run-client/surface";
import type { TaskSpec } from "../common/spec";
import { maxLaneResurrections, planLaneMove } from "./laneResurrection";

const task = (id: string, ...needs: string[]): TaskSpec => ({
  id,
  command: "true",
  needs,
});

/** `install` → `build` → {`test`, `lint`}; `docs` stands alone. */
const DAG = [
  task("install"),
  task("build", "install"),
  task("test", "build"),
  task("lint", "build"),
  task("docs"),
];

const move = (statuses: Record<string, NodeStatus>) => {
  const planned = planLaneMove(DAG, (id) => statuses[id]);
  return {
    ids: planned.tasks.map((t) => t.id),
    needs: Object.fromEntries(planned.tasks.map((t) => [t.id, [...t.needs]])),
    prepared: [...planned.prepared].sort(),
    dropped: [...planned.dropped],
  };
};

describe("planLaneMove", () => {
  it("brings the finished work the owed tasks build on, transitively, with real needs", () => {
    const planned = move({
      install: "ok",
      build: "ok",
      test: "running",
      lint: "pending",
      docs: "ok",
    });
    expect(planned.ids).toEqual(["install", "build", "test", "lint"]);
    expect(planned.prepared).toEqual(["build", "install"]);
    expect(planned.needs).toEqual({
      install: [],
      build: ["install"],
      test: ["build"],
      lint: ["build"],
    });
  });

  it("prepares nothing when the owed work builds on nothing finished", () => {
    const planned = move({
      install: "running",
      build: "pending",
      test: "pending",
      lint: "pending",
      docs: "ok",
    });
    expect(planned.ids).toEqual(["install", "build", "test", "lint"]);
    expect(planned.prepared).toEqual([]);
  });

  it("drops what a badly finished prerequisite already ruled out, and prepares nothing for it", () => {
    const planned = move({
      install: "ok",
      build: "failed",
      test: "pending",
      lint: "pending",
      docs: "running",
    });
    expect(planned.ids).toEqual(["docs"]);
    expect(planned.prepared).toEqual([]);
    // Left unfinished and owed by nobody: the caller marks them, or a run
    // whose machine was lost never settles.
    expect(planned.dropped).toEqual(["test", "lint"]);
  });

  it("owes nothing when everything finished", () => {
    const planned = move({
      install: "ok",
      build: "ok",
      test: "ok",
      lint: "failed",
      docs: "ok",
    });
    expect(planned.ids).toEqual([]);
  });
});

describe("maxLaneResurrections", () => {
  it("defaults to two — three lanes in total", () => {
    expect(maxLaneResurrections({})).toBe(2);
    expect(maxLaneResurrections({ ODU_MAX_LANE_RESURRECTIONS: "" })).toBe(2);
  });

  it("takes an operator's budget", () => {
    expect(maxLaneResurrections({ ODU_MAX_LANE_RESURRECTIONS: "4" })).toBe(4);
    expect(maxLaneResurrections({ ODU_MAX_LANE_RESURRECTIONS: "1" })).toBe(1);
  });

  it("reaches ZERO, which is the feature's off switch", () => {
    // `spent < 0` is false on the very first death, so the platform is
    // terminalized on the spot — the pre-feature behaviour. This is the field
    // escape hatch, so it must be genuinely reachable rather than falling back
    // to the default the way a malformed value does.
    expect(maxLaneResurrections({ ODU_MAX_LANE_RESURRECTIONS: "0" })).toBe(0);
  });

  it("refuses what is not a whole number of attempts", () => {
    for (const raw of ["-1", "1.5", "two", "NaN", "Infinity"]) {
      expect(maxLaneResurrections({ ODU_MAX_LANE_RESURRECTIONS: raw })).toBe(2);
    }
  });
});
