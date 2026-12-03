/**
 * WHAT `odu ci hosts` PRINTS FOR A MACHINE NOBODY CAN USE.
 *
 * The final rows are the service's answer (`venue.probe`), so the sentence for
 * an `error` row is the agent's — and it is long. The HELD BY column is where
 * a reader asks why a machine is not available, so it has to carry that
 * sentence whole rather than a state name that says nothing they can act on.
 */

import { describe, expect, it } from "bun:test";
import type { VenueRow } from "@odu/service-client/surface";
import { renderVenues } from "./serviceVenue";

const NOW = 1_700_000_000_000;

function machine(over: Partial<VenueRow> = {}): VenueRow {
  return {
    platform: "x86_64-linux",
    host: "ci@linux-a",
    slot: 0,
    slots: 1,
    state: "free",
    heldBy: null,
    error: null,
    ...over,
  };
}

describe("renderVenues", () => {
  it("puts the reason a lock cannot be taken in HELD BY", () => {
    const text = renderVenues(
      [
        machine({
          state: "error",
          error:
            "cannot take venue lock /home/ci/.cache/odu/venue.lease: Permission denied",
        }),
      ],
      NOW,
    );
    const row = text.split("\n")[1] ?? "";
    expect(row).toContain("ci@linux-a");
    expect(row).toContain("error");
    expect(row).toContain("cannot take venue lock");
    expect(row).toContain("Permission denied");
  });

  it("keeps the SSH sentence in HELD BY for a machine that did not answer", () => {
    const text = renderVenues(
      [machine({ state: "down", error: "ssh: connect timed out" })],
      NOW,
    );
    expect(text).toContain("ssh: connect timed out");
  });
});
