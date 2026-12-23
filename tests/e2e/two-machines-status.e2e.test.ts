/**
 * TWO MACHINES ON ONE COMMIT: THE ATTEMPT GITHUB SAW START LATER DECIDES.
 *
 * Two private worlds stand in for two machines — two services, two catalogs,
 * two venue locks — each with its own clone of ONE fixture commit, and both
 * posting to ONE fake GitHub (`./fakeGithub`), which is all two real machines
 * share. Nothing here reaches github.com: the origin only looks like GitHub,
 * because a posting run refuses any other, and names an owner GitHub does not
 * allow.
 *
 * The lane blocks on a FIFO the test holds, so the test, not a clock, decides
 * when A's lane finishes.
 */
import { afterAll, beforeAll, expect, it } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { realpathSync, rmSync } from "node:fs";
import { open } from "node:fs/promises";
import { join } from "node:path";
import type { AttentionAnswer } from "@odu/service-client/surface";
import { fakeGithub } from "./fakeGithub";
import {
  BIG,
  buildOduBinary,
  cleanup,
  currentNixSystem,
  privateWorld,
  scratchDir,
  suitePortFor,
} from "./harness";
import { makeWebFixture, until } from "./webHarness";

const machineA = privateWorld(suitePortFor("twoMachinesA"));
const machineB = privateWorld(suitePortFor("twoMachinesB"));
const machines = [machineA, machineB];
const shared = scratchDir("odu-e2e-github-");
// ONE GitHub for both, installed before any odu process starts in either world.
const github = fakeGithub(shared);
for (const world of machines) {
  world.env.ODU_GH_BIN = github.bin;
  // Each machine's own venue lock: two machines never share one.
  world.env.ODU_LEASE_LOCK = join(world.root, "venue.lease");
}

const LANE = "lane";
const CONTEXT = `${LANE}@${currentNixSystem()}`;
/** A FIFO while the test holds A's lane, and nothing at all otherwise. */
const gate = join(shared, "gate");

let odu: string;
let cloneA: string;
let cloneB: string;
const dirs: string[] = [];

type World = typeof machineA;

function json<T>(world: World, dir: string, args: string[], status: number): T {
  const result = spawnSync(odu, args, {
    cwd: dir,
    env: world.env,
    encoding: "utf8",
    maxBuffer: BIG,
    timeout: 300_000,
  });
  if (result.status !== status)
    throw new Error(
      `odu ${args.join(" ")} exited ${result.status}: ${result.stdout}\n${result.stderr}`,
    );
  return JSON.parse(result.stdout) as T;
}

/** A clone of the fixture, with the made-up GitHub origin. */
function cloneOf(fixture: string): string {
  const dir = realpathSync(scratchDir("odu-e2e-clone-"));
  dirs.push(dir);
  execFileSync("git", ["clone", "-q", fixture, dir]);
  execFileSync(
    "git",
    ["remote", "set-url", "origin", "https://github.com/odu--fixture/none.git"],
    { cwd: dir },
  );
  return dir;
}

/** The run tag's `r` for a run: its id's random tail. */
const tail = (runId: string) => runId.split("-")[1];

/** The tag run and state of each status the lane's context got, oldest first. */
function laneStatuses(): string[] {
  return github
    .statuses()
    .filter((row) => row.context === CONTEXT)
    .map((row) => `${/ \[([0-9a-z]+)\.\d+\.\d+\]$/.exec(row.description)?.[1]} ${row.state}`);
}

beforeAll(() => {
  odu = buildOduBinary();
  const fixture = makeWebFixture(
    `[metadata("ci")]\ndefault: ${LANE}\n\n${LANE}:\n    if [ -p '${gate}' ]; then cat '${gate}' > /dev/null; fi\n`,
  );
  dirs.push(fixture);
  cloneA = cloneOf(fixture);
  cloneB = cloneOf(fixture);
}, 600_000);

afterAll(() => {
  for (const world of machines) {
    const cell = spawnSync(odu, ["surface", "get", "service"], {
      env: world.env,
      encoding: "utf8",
    });
    if (cell.status === 0) {
      const service = JSON.parse(cell.stdout) as { identity: { pid: number } };
      try {
        process.kill(service.identity.pid, "SIGTERM");
      } catch {
        /* already stopped */
      }
    }
    cleanup(world.root);
  }
  for (const dir of [...dirs, shared]) cleanup(dir);
});

it("A starts, B runs the lane start to finish, A finishes: GitHub shows B's result, and A owes nothing", async () => {
  github.reset();
  execFileSync("mkfifo", [gate]);
  const started = json<{ runId: string }>(
    machineA,
    cloneA,
    ["ci", "run", "--no-wait", "-o", "json"],
    0,
  );
  // Resolves when A's lane opens the FIFO's other end: A is now held.
  const hold = await open(gate, "w");
  await until("A's lane to report running on GitHub", () =>
    laneStatuses().includes(`${tail(started.runId)} pending`) ? true : null,
  );
  // B's lane must not block: the path goes, A keeps the FIFO it opened.
  rmSync(gate);
  const b = json<AttentionAnswer>(machineB, cloneB, ["ci", "run", "-o", "json"], 0);
  expect(github.statuses().filter((row) => row.context === CONTEXT).at(-1)?.state).toBe(
    "success",
  );

  await hold.close();
  const a = json<AttentionAnswer>(
    machineA,
    cloneA,
    ["ci", "wait", "--run", started.runId, "--settle", "-o", "json"],
    0,
  );

  expect(a.sha).toBe(b.sha);
  // A's verdict in odu is A's own, and A owes GitHub nothing.
  expect(a.outcome).toBe("passed");
  expect(a.reportingDebt).toEqual([]);
  // A said only that it was running; the newest entry is B's result.
  expect(laneStatuses().filter((row) => row.startsWith(`${tail(started.runId)} `))).toEqual([
    `${tail(started.runId)} pending`,
  ]);
  expect(laneStatuses().at(-1)).toBe(`${tail(b.runId)} success`);
}, 600_000);

it("A then B, one after the other: GitHub shows B's result", () => {
  github.reset();
  const a = json<AttentionAnswer>(machineA, cloneA, ["ci", "run", "-o", "json"], 0);
  const b = json<AttentionAnswer>(machineB, cloneB, ["ci", "run", "-o", "json"], 0);
  expect(laneStatuses()).toContain(`${tail(a.runId)} success`);
  expect(laneStatuses().at(-1)).toBe(`${tail(b.runId)} success`);
  expect(a.reportingDebt).toEqual([]);
  expect(b.reportingDebt).toEqual([]);
}, 600_000);
