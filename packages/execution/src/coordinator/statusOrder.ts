/**
 * HOW MACHINES ARE ORDERED on one commit's statuses — a pure reading of
 * GitHub's list, apart from how a status is delivered (`./statuses`).
 *
 * Two machines running one commit share only GitHub's list of its statuses:
 * append-only, every entry an id that rises with arrival, the highest id per
 * context the one GitHub shows. So every description odu posts ends with a run
 * tag, ` [<r>.<a>.<n>]` — `r` the run id's random tail, `a` the attempt on that
 * context (a new one begins at each `pending`), `n` the payloads that run has
 * had for the context — and the order is read from the list:
 *
 *   - An attempt's POSITION is the lowest id among its entries. An entry with
 *     no tag (an older odu, anything else) is an attempt of its own.
 *   - The NEWEST attempt has the highest position; its LATEST entry is its
 *     highest `n`.
 *   - A result of an attempt that is not the newest is dropped. An attempt
 *     with no entry yet is the newest: it has only just begun.
 *   - When the newest attempt's latest entry is a result and something else is
 *     on top, a byte-for-byte copy of that entry puts it back. A newest attempt
 *     still `pending` needs none: its own result will land on top.
 *
 * Nothing here reads a clock.
 */

import type { GithubState } from "@odu/run-client/surface";
import { DESCRIPTION_MAX, type RemoteStatus, type StatusPayload } from "../common/forge";

/** Which run posted an entry, which attempt on its context it belongs to,
 *  and which of that run's payloads for the context it was. */
export interface StatusTag {
  run: string;
  attempt: number;
  seq: number;
}

const TAG = / \[([0-9a-z]+)\.([1-9][0-9]*)\.([1-9][0-9]*)\]$/;

/** The tag a description ends with, or null for one odu did not tag. */
export function parseTag(description: string): StatusTag | null {
  const match = TAG.exec(description);
  if (match === null) return null;
  return { run: match[1] ?? "", attempt: Number(match[2]), seq: Number(match[3]) };
}

/** `payload` with `tag` on the end of its description, the text before it
 *  shortened so the whole fits {@link DESCRIPTION_MAX}; the tag never is. */
export function withTag(payload: StatusPayload, tag: StatusTag): StatusPayload {
  const suffix = ` [${tag.run}.${tag.attempt}.${tag.seq}]`;
  const room = DESCRIPTION_MAX - suffix.length;
  const chars = Array.from(payload.description);
  const text =
    chars.length <= room ? payload.description : `${chars.slice(0, room - 1).join("")}…`;
  return { ...payload, description: `${text}${suffix}` };
}

/** What the list says one context should do next. */
export interface Ruling {
  /** The newest attempt, named `<r>.<a>` or `untagged status <id>`, when it is
   *  not `own`'s: a result of `own` is dropped for it. Null when `own` is the
   *  newest, has no entry yet, or was not given. */
  newer: string | null;
  /** The copy that puts the newest attempt's latest result back on top, or
   *  null when the top is already right, the newest attempt is still
   *  `pending`, or there is nothing on the context at all. */
  copy: StatusPayload | null;
}

/** THE DECISION: what `entries` — every entry read for `context`, any order —
 *  say about a result of `own`'s attempt, and about the top. */
export function rule(
  context: string,
  entries: readonly RemoteStatus[],
  own: StatusTag | null,
): Ruling {
  const attempts = attemptsOf(entries);
  let newest: Attempt | undefined;
  for (const attempt of attempts.values()) {
    if (newest === undefined || attempt.position > newest.position) newest = attempt;
  }
  const ownKey = own === null ? null : `${own.run}.${own.attempt}`;
  const newer =
    newest === undefined || ownKey === null || !attempts.has(ownKey) || newest.label === ownKey
      ? null
      : newest.label;
  const top = topOf(entries);
  const latest = newest?.latest;
  const copy =
    latest === undefined ||
    top === undefined ||
    !isGithubState(latest.state) ||
    latest.state === "pending" ||
    (top.state === latest.state && top.description === latest.description)
      ? null
      : { state: latest.state, context, description: latest.description };
  return { newer, copy };
}

/** Whether `entries` hold `payload`, a post this poster made: an entry with
 *  its state and its exact description. With `after`, only entries above that
 *  id count — a copy repeats another run's text, so only a new entry proves
 *  the copy itself landed. */
export function holds(
  entries: readonly RemoteStatus[],
  payload: StatusPayload,
  after?: number,
): boolean {
  return entries.some(
    (entry) =>
      (after === undefined || entry.id > after) &&
      entry.state === payload.state &&
      entry.description === payload.description,
  );
}

const GITHUB_STATES: Record<GithubState, true> = {
  pending: true,
  success: true,
  failure: true,
  error: true,
};

function isGithubState(state: string): state is GithubState {
  return Object.hasOwn(GITHUB_STATES, state);
}

interface Attempt {
  label: string;
  position: number;
  latest: RemoteStatus;
  seq: number;
}

function keyOf(entry: RemoteStatus): { key: string; seq: number } {
  const tag = parseTag(entry.description);
  return tag === null
    ? { key: `untagged status ${entry.id}`, seq: 0 }
    : { key: `${tag.run}.${tag.attempt}`, seq: tag.seq };
}

/** Every attempt on the context, by its label. */
function attemptsOf(entries: readonly RemoteStatus[]): Map<string, Attempt> {
  const attempts = new Map<string, Attempt>();
  for (const entry of entries) {
    const { key, seq } = keyOf(entry);
    const known = attempts.get(key);
    if (known === undefined) {
      attempts.set(key, { label: key, position: entry.id, latest: entry, seq });
      continue;
    }
    known.position = Math.min(known.position, entry.id);
    if (seq > known.seq || (seq === known.seq && entry.id > known.latest.id)) {
      known.latest = entry;
      known.seq = seq;
    }
  }
  return attempts;
}

function topOf(entries: readonly RemoteStatus[]): RemoteStatus | undefined {
  let top: RemoteStatus | undefined;
  for (const entry of entries) if (top === undefined || entry.id > top.id) top = entry;
  return top;
}
