/**
 * THE FLEET'S SENTENCES — what the Machines page says about a reading and
 * about a row, in a plain module beside the page as `./format` is.
 *
 * Plain `.ts` so `./ops.test.ts` can import them without loading the page,
 * which only Solid's compiler can build. `./ops` draws them.
 */

import type { VenueReading, VenueRow } from "./types";

/**
 * WHY A MACHINE IS NOT ANSWERING — the ssh sentence, as the row's second line.
 *
 * Every configured host is a row whether or not it answered: `probeHost`
 * returns an `unreachable` result carrying ssh's own words rather than
 * dropping the machine. This is the half of that row no column can hold — a
 * sentence as long as ssh wants it — so it is a note UNDER the row, clipped to
 * one line with the whole of it in the cell's `title`.
 *
 * A machine in `error` gets the same treatment: it answered, and the sentence
 * says why its lock cannot be taken (a lock file it may not open, a failed
 * holder write). `down` is the absence of an answer; `error` is an answer that
 * no amount of waiting improves.
 *
 * The age is NOT here: it is a column now, which is where a fact every row
 * has belongs. `null` for a machine that answered — a note under every row
 * would bury the ones that matter.
 */
export function venueNote(row: VenueRow): string | null {
  if (row.state !== "down" && row.state !== "error") return null;
  if (row.error !== null && row.error !== "") return row.error;
  return row.state === "error"
    ? "the venue answered, and its lock cannot be taken"
    : "did not answer, and the probe gave no reason";
}

/**
 * THE HOSTS FILE, IN THE WIDTH OF A TOOLBAR.
 *
 * The path that won is a fact worth having and a `/nix/store/…-hosts.json` is
 * 60 characters of hash nobody reads — printed in full it was the longest
 * string on the page and the reason the toolbar wrapped. The last segment is
 * what distinguishes one from another; the whole path rides `title`, so
 * nothing is lost and the line stays one line.
 */
export function venueSource(source: string | null): { label: string; title: string } {
  if (source === null) return { label: "local lanes only", title: "no hosts file was found" };
  const last = source.split("/").filter((part) => part !== "").at(-1) ?? source;
  return { label: last, title: source };
}

/**
 * WHAT THIS READING IS — a probe still running, or how much of the fleet is
 * up (PLAN 4.4).
 *
 * WHILE IT IS RUNNING it says so, and says HOW MANY machines it is waiting
 * on. The inventory is known the moment the hosts file is read and the states
 * are not, so the service publishes the rows first, every one `probing`; this
 * is the line that makes that visible instead of `no probe yet` sitting there
 * for the length of an ssh timeout. The count is the one a reader can check
 * against the rows under it.
 *
 * ONCE IT HAS ANSWERED, a machine that is `down` is the only one no answer
 * came from, and an `error` machine answered but cannot take its lock; those
 * are the two work cannot land on. Busy is a machine doing exactly what it is
 * for.
 *
 * The slice clause is the correction. A probe narrowed by the Platforms field
 * REPLACES the kept reading, so after one narrowed probe this page drew two
 * rows and said "2 of 2 up" — a sentence about the whole inventory, made out
 * of a question about a tenth of it, with the machines it did not probe
 * nowhere on the screen. Naming the platforms is what makes the number true.
 *
 * `undefined` for either ABSENCE — the cell has not answered (`undefined`),
 * or it answered that nothing has probed since this service started (`null`).
 * Both of them here rather than one here and one at the caller: "when is there
 * no line" is one rule, and neither "not asked yet" nor "asked and empty" is a
 * count, so a confident `0 of 0 up` is worse than no line either way.
 *
 * NO AGE. It was here and in the toolbar and in a third `Probed …` facts
 * line, three readings of one clock stacked above a five-row table. The age
 * belongs beside the control that refreshes it, and on each row.
 */
export function fleetLine(reading: VenueReading | undefined): string | undefined {
  if (reading === undefined || reading === null) return undefined;
  const slice =
    reading.platforms.length === 0
      ? ""
      : ` · ${reading.platforms.join(" ")} only, not the whole inventory`;
  const waiting = reading.rows.filter((row) => row.state === "probing").length;
  if (waiting > 0) {
    return `probing ${waiting} host${waiting === 1 ? "" : "s"}…${slice}`;
  }
  // `error` is not up: the machine answered, but no work can land on it. It
  // gets its own count rather than being folded into either side, because
  // "down" sends a reader to the network and "up" would send them nowhere.
  const errored = reading.rows.filter((row) => row.state === "error").length;
  const up = reading.rows.filter(
    (row) => row.state !== "down" && row.state !== "error",
  ).length;
  const lockNote =
    errored === 0
      ? ""
      : ` · ${errored} lock${errored === 1 ? "" : "s"} cannot be taken`;
  return `${up} of ${reading.rows.length} up${lockNote}${slice}`;
}
