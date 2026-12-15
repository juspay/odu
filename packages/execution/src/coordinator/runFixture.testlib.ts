/**
 * What a test of the REAL `runCommand` needs around it, with every ssh-shaped
 * collaborator injected: a throwaway checkout, hand-driven lanes and leases,
 * and the fan-in socket read the way every out-of-process reader reads it.
 *
 * Shared by `run.resurrection.test.ts` (a lane's machine lost on an unsharded
 * platform) and `run.shardResurrection.test.ts` (a machine lost on a sharded
 * one), which ask the same questions of the same run and differ only in the
 * justfile and the pool.
 */

import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type DialedRun, dialRun } from "@odu/run-client/dial";
import { handleFor, readJournal } from "@odu/run-history/store";
import {
  type NodeStatus,
  type PipelineState,
  pendingNode,
  type RunHeader,
} from "@odu/run-client/surface";
import { subscribe } from "../common/effectEdge";
import { waitFor } from "../common/scaffoldForTest";
import type { LeaseHandle } from "./lease";
import type { RunArgs } from "./run";

export const PLATFORM =
  process.platform === "darwin" ? "aarch64-darwin" : "x86_64-linux";

export const hasJust =
  spawnSync("just", ["--version"], { encoding: "utf-8" }).status === 0;

export const runArgs = (): RunArgs => ({
  selectors: [],
  platforms: [],
  hostPins: [],
  noDeps: false,
  noStrict: true,
  noSnapshot: false,
  noPost: true,
  supersede: false,
  linger: false,
  noWait: false,
});

export interface Fixture {
  dir: string;
  /** Put back the cwd and the environment, and delete the checkout. */
  restore: () => void;
}

/**
 * A throwaway checkout of `justfile`, whose pool for this platform is `hosts`
 * — or, for a run over several platforms, whose pools are `pools`.
 *
 * The pools name REMOTE hosts so a platform enters the venue claim at all (a
 * localhost lane is out of scope for moving work). Nothing ever dials them:
 * the claim and the lanes are injected. The process moves into the checkout
 * and takes `env` until `restore`.
 */
export function checkoutFixture(opts: {
  prefix: string;
  justfile: string;
  hosts?: string | string[];
  pools?: Record<string, string | string[]>;
  env?: Record<string, string>;
}): Fixture {
  const dir = mkdtempSync(join(tmpdir(), opts.prefix));
  const git = (...args: string[]): void => {
    const r = spawnSync("git", args, { cwd: dir, encoding: "utf-8" });
    if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  };
  writeFileSync(join(dir, "justfile"), opts.justfile);
  writeFileSync(
    join(dir, "hosts.json"),
    JSON.stringify(opts.pools ?? { [PLATFORM]: opts.hosts }),
  );
  // The run writes under `.ci/`; ignoring it keeps the tree clean, which a
  // remote-pool run in live-tree mode requires.
  writeFileSync(join(dir, ".gitignore"), ".ci/\n");
  git("init", "-q");
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "test");
  git("add", "-A");
  git("commit", "-qm", "fixture");
  git("remote", "add", "origin", "file:///nonexistent/origin.git");

  const prevCwd = process.cwd();
  // Never dialled: the coordinator refuses a wrapper that baked no agent source
  // (a MISBUILT PACKAGE), so the suite has to supply one — but nothing ever
  // resolves from it, because the lane that would is injected.
  const env: Record<string, string> = {
    ODU_HOSTS: join(dir, "hosts.json"),
    ODU_STATE_DIR: join(dir, ".ci", "state"),
    SURFACE_AGENT_FLAKE_REF: "path:/nonexistent",
    ...opts.env,
  };
  const previous = new Map(
    Object.keys(env).map((key) => [key, process.env[key]] as const),
  );
  process.chdir(dir);
  Object.assign(process.env, env);
  return {
    dir,
    restore: () => {
      process.chdir(prevCwd);
      for (const [key, value] of previous) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

export function sha7Of(dir: string): string {
  return spawnSync("git", ["rev-parse", "--short=7", "HEAD"], {
    cwd: dir,
    encoding: "utf-8",
  }).stdout.trim();
}

/** Where a node's checkout log lives. */
export const logPath = (dir: string, node: string, platform = PLATFORM): string =>
  join(dir, ".ci", sha7Of(dir), platform, `${node}.log`);

/** A log the run has not written YET reads as empty rather than throwing,
 *  which is what makes it safe to poll inside a `waitFor`. */
export const logOf = (dir: string, node: string, platform = PLATFORM): string => {
  const path = logPath(dir, node, platform);
  return existsSync(path) ? readFileSync(path, "utf-8") : "";
};

/** One lane-local state frame, the shape a runner publishes. */
export function laneState(statuses: Record<string, NodeStatus>): PipelineState {
  const ids = Object.keys(statuses);
  return {
    name: "ci",
    sha7: "",
    dirty: false,
    order: ids,
    nodes: Object.fromEntries(
      ids.map((id) => {
        const status = statuses[id] as NodeStatus;
        return [
          id,
          {
            ...pendingNode({ id, name: id, command: "true", needs: [] }),
            status,
            exitCode: status === "ok" ? 0 : null,
            startedAt: status === "pending" ? null : 1_000,
            durationMs: status === "ok" ? 5 : null,
          },
        ];
      }),
    ),
  };
}

export interface FakeLease extends LeaseHandle {
  released: boolean;
  /** Fire the lease's `lost` — the machine lost, seen from the venue hold. */
  die: () => void;
}

export function fakeLease(
  host: string,
  opts: {
    slot?: number;
    /** The machine's answer to "is the lock still ours". Absent: the lease
     *  has no such question, like every fake before the handoff asked it. */
    verifyHeld?: (lease: FakeLease) => Promise<boolean>;
  } = {},
): FakeLease {
  const { promise: lost, resolve: fire } = Promise.withResolvers<void>();
  const lease: FakeLease = {
    host,
    slot: opts.slot ?? 0,
    lost,
    released: false,
    release: () => {
      lease.released = true;
    },
    die: () => fire(),
  };
  const verify = opts.verifyHeld;
  if (verify === undefined) return lease;
  return Object.assign(lease, { verifyHeld: () => verify(lease) });
}

/** Poll the checkout socket until the coordinator answers. */
export async function dialUntilServing(
  socketPath: string,
  timeoutMs = 20_000,
): Promise<DialedRun> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const dialed = await dialRun(socketPath);
    if (dialed !== null) return dialed;
    if (Date.now() > deadline) throw new Error("the coordinator never served");
    await new Promise((r) => setTimeout(r, 25));
  }
}

/** Follow the fan-in `nodes` cell the way every out-of-process reader does,
 *  reading nodes on `platform`. */
export async function watchNodes(
  socketPath: string,
  platform = PLATFORM,
): Promise<{
  statusOf: (namepath: string) => NodeStatus | undefined;
  /** The run's node order, as namepaths on this platform. */
  namepaths: () => string[];
  close: () => Promise<void>;
}> {
  const dialed = await dialUntilServing(socketPath);
  let latest: PipelineState | undefined;
  void (async () => {
    try {
      for await (const state of subscribe(
        dialed.client.surface.nodes.get(undefined),
      )) {
        latest = state;
      }
    } catch {
      // The socket closes when the run exits; that is not a failure here.
    }
  })();
  return {
    statusOf: (namepath) => latest?.nodes[`${namepath}@${platform}`]?.status,
    namepaths: () =>
      (latest?.order ?? [])
        .filter((id) => id.endsWith(`@${platform}`))
        .map((id) => id.slice(0, id.lastIndexOf("@"))),
    close: () => dialed.close().catch(() => {}),
  };
}

/** Follow the fan-in `header` cell the way a face does, and keep every roster
 *  it published: what the terminal's lane line and the run's phase were
 *  painted from, in order. */
export async function watchHeader(socketPath: string): Promise<{
  /** Every header seen, oldest first. */
  seen: () => readonly RunHeader[];
  latest: () => RunHeader | undefined;
  close: () => Promise<void>;
}> {
  const dialed = await dialUntilServing(socketPath);
  const seen: RunHeader[] = [];
  void (async () => {
    try {
      for await (const header of subscribe(
        dialed.client.surface.header.get(undefined),
      )) {
        seen.push(header);
      }
    } catch {
      // The socket closes when the run exits; that is not a failure here.
    }
  })();
  return {
    seen: () => seen,
    latest: () => seen.at(-1),
    close: () => dialed.close().catch(() => {}),
  };
}

/** What a header says of `platform`, as a face would print it: `leased <host>`,
 *  `claiming`, or `absent` when the roster does not list it at all. */
export function rosterLine(
  header: RunHeader | undefined,
  platform = PLATFORM,
): string {
  const lane = header?.lanes.find((entry) => entry.platform === platform);
  if (lane === undefined) return "absent";
  return lane.state === "leased" ? `leased ${lane.host}` : "claiming";
}

/** Every phase the run journalled, in order — what `odu ci status` and the
 *  catalog read the run's progress from after the fact. */
export function journalledPhases(dir: string, runId: string): string[] {
  const handle = handleFor(runId, { root: join(dir, ".ci", "state", "runs") });
  return readJournal(handle).entries.flatMap((entry) =>
    entry.event.kind === "phase" ? [entry.event.phase] : [],
  );
}

/** Follow one node's log on the fan-in the way `odu ci logs -f` does, and say
 *  whether its terminal `end` frame has arrived — the promise to a reader that
 *  nothing more is coming. `id` is the full `<namepath>@<platform>`. */
export async function watchLogEnd(
  socketPath: string,
  id: string,
): Promise<{ ended: () => boolean; close: () => Promise<void> }> {
  const dialed = await dialUntilServing(socketPath);
  let ended = false;
  void (async () => {
    try {
      for await (const frame of subscribe(
        dialed.client.surface.nodeLog.get({ id }),
      )) {
        if (frame.kind === "end") {
          ended = true;
          break;
        }
      }
    } catch {
      // The socket closes when the run exits; that is not a terminal.
    }
  })();
  return { ended: () => ended, close: () => dialed.close().catch(() => {}) };
}

/** Wait for a condition, and fail with the RUN's own error if the run ends
 *  first. A coordinator that refused at startup (a misbuilt binary, an
 *  unparseable justfile) would otherwise surface as an anonymous poll timeout
 *  twenty seconds later, with the actual message swallowed by the promise
 *  nobody looked at. */
export async function waitForLive(
  outcome: Promise<unknown>,
  pred: () => boolean,
  timeoutMs = 20_000,
): Promise<void> {
  await Promise.race([
    waitFor(pred, timeoutMs),
    outcome.then((result) => {
      throw new Error(`the run ended before the test drove it: ${String(result)}`);
    }),
  ]);
}

/** Wait for the run to end — but only for a bounded while. A run whose lanes
 *  are hand-driven never settles once an assertion has stopped driving them,
 *  and a `finally` that waited forever would replace the assertion's message
 *  with a bare suite timeout. */
export async function settleOrGiveUp(outcome: Promise<unknown>): Promise<void> {
  let backstop: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    outcome,
    new Promise((resolve) => {
      backstop = setTimeout(resolve, 3_000);
    }),
  ]);
  clearTimeout(backstop);
}

/**
 * Read a file the RUN writes, once it exists.
 *
 * Every assertion that drives the run through an in-process seam and then
 * reads a `.ci` artifact has the same race: the status a test awaited and the
 * bytes it then reads travel on different paths, so the await does not imply
 * the file. On a fast machine it always does; on a slow, contended one (the
 * macOS runner, three separate times, three different assertions) it
 * sometimes does not, and the failure is an ENOENT that looks nothing like the
 * property under test.
 *
 * Waiting weakens no assertion: the content checks that follow still have to
 * hold, and a file that never appears fails on the deadline with its own path
 * named.
 */
export async function readWhenWritten(path: string): Promise<string> {
  await waitFor(() => existsSync(path), 20_000);
  return readFileSync(path, "utf-8");
}

/** The final status of every node, from the run's timings artifact. */
export async function finalStatuses(
  dir: string,
): Promise<(namepath: string) => string | undefined> {
  const timings = (await readWhenWritten(join(dir, ".ci", sha7Of(dir), "timings.jsonl")))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as { node: string; status: string });
  return (namepath) =>
    timings.find((t) => t.node === `${namepath}@${PLATFORM}`)?.status;
}
