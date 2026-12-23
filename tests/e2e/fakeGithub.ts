/**
 * A STAND-IN FOR GITHUB'S COMMIT STATUSES, behind the `$ODU_GH_BIN` seam.
 *
 * Every posting run in these suites talks to this and never to github.com: a
 * test that posted a real status would write to somebody's repository.
 * `hermeticEnv`'s default seam execs the real `gh`, so a posting run must be
 * given one of these before any odu process in its world starts.
 *
 * It is STATEFUL, and the state is a file rather than a process, so two worlds
 * — two daemons, two coordinators, standing in for two machines — can share
 * one GitHub by pointing at the same directory:
 *
 *   - a status POST (`gh api …/statuses/<sha> -f state=… -f context=… -f
 *     description=…`) appends ONE line to `statuses.jsonl` in one write, and
 *     its id is its place in that file. GitHub's ids rise with arrival; so do
 *     these.
 *   - a LIST (`gh api …/statuses/<sha>?per_page=N&page=P`) prints that commit's
 *     entries as GitHub's JSON, newest first, `per_page` to a page, each with
 *     `id`, `context`, `state` and `description`.
 *   - every other call exits 0 and prints nothing.
 *
 * Every call, whatever it is, is also appended to `calls.jsonl` as its argv —
 * the log a test reads to say what odu asked of GitHub.
 */

import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

/** One status as this GitHub recorded it. */
export interface FakeStatus {
  id: number;
  sha: string;
  context: string;
  state: string;
  description: string;
}

export interface FakeGithub {
  /** The `gh` to put in `$ODU_GH_BIN`. */
  readonly bin: string;
  /** Every call made, oldest first, as its argv after `gh`. */
  calls(): string[][];
  /** Every status posted, oldest first (ascending id). */
  statuses(): FakeStatus[];
  /** Forget every call and every status. */
  reset(): void;
}

const SCRIPT = (state: string, calls: string): string => `
const { appendFileSync, existsSync, readFileSync } = require("node:fs");
const argv = process.argv.slice(2);
appendFileSync(${JSON.stringify(calls)}, JSON.stringify(argv) + "\\n");
const path = argv[0] === "api" ? argv[1] ?? "" : "";
const statuses = path.match(/\\/statuses\\/([0-9a-f]{40})(\\?.*)?$/);
if (statuses === null) process.exit(0);
const sha = statuses[1];
const fields = {};
for (let i = 2; i < argv.length; i++) {
  if (argv[i] !== "-f" && argv[i] !== "-F") continue;
  const pair = argv[++i] ?? "";
  const eq = pair.indexOf("=");
  fields[pair.slice(0, eq)] = pair.slice(eq + 1);
}
if (statuses[2] === undefined) {
  // ONE write: the append is the post, and its line number is its id.
  appendFileSync(${JSON.stringify(state)}, JSON.stringify({
    sha,
    context: fields.context ?? "",
    state: fields.state ?? "",
    description: fields.description ?? "",
  }) + "\\n");
  process.exit(0);
}
const query = new URLSearchParams(statuses[2].slice(1));
const perPage = Number(query.get("per_page") ?? "30");
const page = Number(query.get("page") ?? "1");
const lines = existsSync(${JSON.stringify(state)})
  ? readFileSync(${JSON.stringify(state)}, "utf8").split("\\n").filter((l) => l !== "")
  : [];
const mine = lines
  .map((line, index) => ({ id: index + 1, ...JSON.parse(line) }))
  .filter((row) => row.sha === sha)
  .reverse()
  .slice((page - 1) * perPage, page * perPage)
  .map(({ id, context, state, description }) => ({ id, context, state, description }));
process.stdout.write(JSON.stringify(mine));
`;

/**
 * A fake GitHub whose state lives in `dir`. Two calls with the same `dir`
 * share one GitHub.
 */
export function fakeGithub(dir: string): FakeGithub {
  mkdirSync(dir, { recursive: true });
  const state = join(dir, "statuses.jsonl");
  const callLog = join(dir, "calls.jsonl");
  const script = join(dir, "gh.cjs");
  const bin = join(dir, "gh");
  writeFileSync(script, SCRIPT(state, callLog));
  writeFileSync(bin, `#!/bin/sh\nexec '${process.execPath}' '${script}' "$@"\n`);
  chmodSync(bin, 0o755);
  const lines = (path: string): string[] =>
    existsSync(path)
      ? readFileSync(path, "utf8").split("\n").filter((line) => line !== "")
      : [];
  return {
    bin,
    calls: () => lines(callLog).map((line) => JSON.parse(line) as string[]),
    statuses: () =>
      lines(state).map((line, index) => ({
        id: index + 1,
        ...(JSON.parse(line) as Omit<FakeStatus, "id">),
      })),
    reset: () => {
      writeFileSync(state, "");
      writeFileSync(callLog, "");
    },
  };
}
