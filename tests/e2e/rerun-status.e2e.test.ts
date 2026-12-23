/**
 * A RE-RUN OF A FINISHED RUN REPORTS WHERE THE RUN DID.
 *
 * Retrying a lane of a run that has ended starts a new run linked to it. That
 * replay inherits whether its parent posted commit statuses: a posting run's
 * re-run tells GitHub the lane's new result, and a `--no-post` run's re-run
 * stays as silent as the run was.
 *
 * Against the nix-built binary, in a world of its own, with a FAKE GitHub
 * (`./fakeGithub`): nothing here can reach github.com. The fixture's origin
 * looks like GitHub because a posting run refuses any other, and names an owner
 * GitHub does not allow, as a second guard; a localhost lane never fetches it.
 */
import { afterAll, beforeAll, expect, it } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AttentionAnswer } from "@odu/service-client/surface";
import { fakeGithub } from "./fakeGithub";
import {
  BIG,
  buildOduBinary,
  cleanup,
  currentNixSystem,
  privateWorld,
  suitePortFor,
} from "./harness";
import { makeWebFixture } from "./webHarness";

const world = privateWorld(suitePortFor("rerunStatus"));
// BEFORE any odu process starts in this world: the daemon spawns every
// coordinator, and a coordinator reads `$ODU_GH_BIN` from what it inherits.
const github = fakeGithub(join(world.root, "github"));
world.env.ODU_GH_BIN = github.bin;

const LANE = "flaky";
const CONTEXT = `${LANE}@${currentNixSystem()}`;

let odu: string;
const fixtures: string[] = [];

const cli = (dir: string, args: string[]) =>
  spawnSync(odu, args, {
    cwd: dir,
    env: world.env,
    encoding: "utf8",
    maxBuffer: BIG,
    timeout: 300_000,
  });

/** One JSON answer from `odu …-o json`, or the whole transcript as the error. */
function json<T>(dir: string, args: string[], status: number): T {
  const result = cli(dir, args);
  if (result.status !== status)
    throw new Error(
      `odu ${args.join(" ")} exited ${result.status}: ${result.stdout}\n${result.stderr}`,
    );
  return JSON.parse(result.stdout) as T;
}

/** A committed checkout whose one lane fails until `marker` exists. The marker
 *  lives OUTSIDE the checkout, so creating it changes nothing the commit says:
 *  the same commit goes red, then green. */
function fixture(marker: string): { dir: string; sha: string } {
  const dir = makeWebFixture(
    `[metadata("ci")]\ndefault: ${LANE}\n\n${LANE}:\n    test -e '${marker}'\n`,
  );
  fixtures.push(dir);
  execFileSync(
    "git",
    ["remote", "add", "origin", "https://github.com/odu--fixture/none.git"],
    { cwd: dir },
  );
  const sha = execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: dir,
    encoding: "utf8",
  }).trim();
  return { dir, sha };
}

/** The status posts in the fake's call log: `gh api …/statuses/<sha> -f …`. */
function statusPosts(): { path: string; fields: Record<string, string> }[] {
  return github
    .calls()
    .filter((argv) => argv[0] === "api" && /\/statuses\/[^?]*$/.test(argv[1] ?? ""))
    .map((argv) => {
      const fields: Record<string, string> = {};
      for (let i = 2; i < argv.length; i++) {
        if (argv[i] !== "-f") continue;
        const pair = argv[++i] ?? "";
        const eq = pair.indexOf("=");
        fields[pair.slice(0, eq)] = pair.slice(eq + 1);
      }
      return { path: argv[1] ?? "", fields };
    });
}

/** Retry the lane on the ENDED run, then wait for the run that did it. */
function rerun(dir: string, runId: string): { mode: string; effectiveRun: string } {
  const receipt = json<{ mode: string; effectiveRun: string }>(
    dir,
    ["ci", "rerun", "--run", runId, LANE, "-o", "json"],
    0,
  );
  json<AttentionAnswer>(
    dir,
    ["ci", "wait", "--run", receipt.effectiveRun, "--settle", "-o", "json"],
    0,
  );
  return receipt;
}

beforeAll(() => {
  odu = buildOduBinary();
}, 600_000);

afterAll(() => {
  const cell = cli(world.root, ["surface", "get", "service"]);
  if (cell.status === 0) {
    const service = JSON.parse(cell.stdout) as { identity: { pid: number } };
    try {
      process.kill(service.identity.pid, "SIGTERM");
    } catch {
      /* already stopped */
    }
  }
  cleanup(world.root);
  for (const dir of fixtures) cleanup(dir);
});

it("re-running a red lane of a posting run posts the lane's new result, to the same commit", () => {
  github.reset();
  const marker = join(world.root, "marker-posting");
  const { dir, sha } = fixture(marker);

  const red = json<AttentionAnswer>(dir, ["ci", "run", "-o", "json"], 1);
  expect(red.sha).toBe(sha);
  expect(
    statusPosts().some(
      (post) =>
        post.path.endsWith(`/statuses/${sha}`) &&
        post.fields.context === CONTEXT &&
        post.fields.state === "failure",
    ),
  ).toBe(true);

  writeFileSync(marker, "");
  const receipt = rerun(dir, red.runId);
  expect(receipt.mode).toBe("relaunched");

  const posts = statusPosts();
  expect(posts.filter((post) => post.fields.context === CONTEXT).at(-1)?.fields.state).toBe(
    "success",
  );
  // A status describes the commit it ran on: the replay is pinned to it.
  for (const post of posts) expect(post.path).toEndWith(`/statuses/${sha}`);
  // The parent is not rewritten: its verdict is its own (and `show` exits 1,
  // as `wait` does, for a run with a failure to act on).
  const parent = json<AttentionAnswer>(
    dir,
    ["ci", "history", "show", "--run", red.runId, "-o", "json"],
    1,
  );
  expect(parent.outcome).toBe("failed");
}, 600_000);

it("re-running a --no-post run posts nothing", () => {
  github.reset();
  const marker = join(world.root, "marker-silent");
  const { dir } = fixture(marker);

  const red = json<AttentionAnswer>(dir, ["ci", "run", "--no-post", "-o", "json"], 1);
  writeFileSync(marker, "");
  expect(rerun(dir, red.runId).mode).toBe("relaunched");

  expect(github.calls().filter((argv) => argv.some((arg) => arg.includes("statuses")))).toEqual(
    [],
  );
}, 600_000);
