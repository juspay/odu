/**
 * THE SEAM BETWEEN THE AGENT AND EVERY FACE.
 *
 * `venueVerdict` is where a probe becomes the row a person reads: the state
 * and the sentence are decided together, so a reason cannot be dropped by one
 * and kept by the other. The two rows that carry a reason are the two ways a
 * machine cannot be used, and they are not the same failure:
 *
 *   - `unreachable` (the engine's word) is `down`: no answer, so ssh's sentence
 *     is what a person needs.
 *   - `error` is `error`: the machine answered and its lock cannot be taken, so
 *     flock's sentence is what a person needs, and waiting will not free it.
 */

import { describe, expect, it } from "bun:test";
import type { ProbeResult } from "@odu/execution/coordinator/lease";
import { venueVerdict } from "./venueInventory";

const venue = { host: "ci@linux-a", slot: 0, slots: 1 } as const;

describe("venueVerdict", () => {
  it("keeps an engine error as an error row carrying its sentence", () => {
    const sentence =
      "cannot take venue lock /home/ci/.cache/odu/venue.lease: Permission denied";
    const probe: ProbeResult = {
      ...venue,
      state: "error",
      heldBy: null,
      error: sentence,
    };
    expect(venueVerdict(probe)).toEqual({ state: "error", error: sentence });
  });

  it("says down for an unreachable probe and keeps ssh's sentence", () => {
    const probe: ProbeResult = {
      ...venue,
      state: "unreachable",
      heldBy: null,
      error: "ssh: connect to host ci@linux-a port 22: Connection timed out",
    };
    expect(venueVerdict(probe)).toEqual({
      state: "down",
      error: "ssh: connect to host ci@linux-a port 22: Connection timed out",
    });
  });

  it("gives an answered, usable row no reason", () => {
    expect(venueVerdict({ ...venue, state: "free", heldBy: null })).toEqual({
      state: "free",
      error: null,
    });
    expect(venueVerdict({ ...venue, state: "local", heldBy: null })).toEqual({
      state: "local",
      error: null,
    });
    expect(
      venueVerdict({
        ...venue,
        state: "busy",
        heldBy: { holder: "ci@linux-a", run: "a1b2c3d#4", sinceMs: 1 },
      }),
    ).toEqual({ state: "busy", error: null });
  });
});
