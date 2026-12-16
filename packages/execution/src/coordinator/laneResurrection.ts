/**
 * Moving a lane's work to another machine: the BUDGET (how many times a run
 * does it before it calls the work errored) and the WORK (what the new lane
 * runs), both as pure functions.
 *
 * A module rather than code inside `orchestrate` because both are rules worth
 * falsifying directly (`laneResurrection.test.ts`), with no socket, no git
 * repo and no lane fake — the way `verdictGate.ts` and `shards.ts` are. The
 * budget is also operator-facing: a flapping VPN wants more attempts, a CI
 * runner that must fail fast wants none.
 *
 * Which platforms qualify, and everything a move DOES (claiming, routing,
 * narrating), stays in `run.ts`: those are the run's state, not a rule.
 */

import { SETUP_NAMEPATH } from "@odu/run-client/nodeId";
import type { NodeStatus } from "@odu/run-client/surface";
import { NON_TERMINAL_STATUSES } from "../common/verdict";
import type { TaskSpec } from "../common/spec";

/** What a moved lane runs.
 *
 *  `tasks` is the lane's configuration: the tasks the lost lane OWED (left
 *  unfinished), and every finished task they build on, transitively — the
 *  PREPARATION. Each keeps its real `needs`, in the platform's own order.
 *
 *  Why preparation at all: every runner starts in a fresh worktree and runs a
 *  node as `just --no-deps <recipe>`, so a retried `typecheck` whose `install`
 *  finished on the lost machine would otherwise run in a tree where `install`
 *  never ran. Running it again is not re-doing the finished node — that node
 *  keeps its verdict, its log and its attempt; the run gives the repeat a
 *  private node of its own (`preparationNamepath`). */
export interface LaneMove {
  tasks: TaskSpec[];
  /** The ids among `tasks` that already finished and run again only as
   *  preparation. Empty when the owed work builds on nothing finished. */
  prepared: ReadonlySet<string>;
  /** Tasks left `pending` or `running` that are NOT owed — a prerequisite of
   *  theirs finished badly — in the platform's order. Nothing will ever run
   *  them, so the caller must mark them, or the run never settles. */
  dropped: string[];
}

/** The private node a task prepared again on a moved lane runs as: named
 *  under `_ci-setup` because, like it, it readies the machine for the work the
 *  run owes, and is never posted as a status of its own. */
export function preparationNamepath(taskId: string): string {
  return `${SETUP_NAMEPATH}::${taskId}`;
}

/** Whether `namepath` names such a private node. */
export function isPreparationNamepath(namepath: string): boolean {
  return namepath.startsWith(`${SETUP_NAMEPATH}::`);
}

/**
 * What a lane that lost its machine leaves to run on the next one.
 *
 * OWED: every task still `pending` or `running` — the ones never started and
 * the one cut off mid-recipe, which is re-run from the start, since live node
 * state dies with the runner. A task whose prerequisite finished BADLY (neither
 * `ok` nor owed itself) is dropped, with its own dependents: the lost lane had
 * already decided it must not run, and a move must not un-decide that.
 *
 * PREPARED: every `ok` task an owed task needs, transitively.
 *
 * DROPPED: what was left unfinished and is not owed — said, rather than left
 * for each caller to work out again from something else.
 *
 * `statusOf` is the caller's reading of each task's node — the caller knows
 * which node a task is judged by. A task it has no status for is not owed.
 * Only truthful once every held verdict has been published: a node that
 * finished `ok` with its log still in flight would read `running` and be owed.
 */
export function planLaneMove(
  tasks: readonly TaskSpec[],
  statusOf: (taskId: string) => NodeStatus | undefined,
): LaneMove {
  const unfinished = (task: TaskSpec): boolean => {
    const status = statusOf(task.id);
    return status !== undefined && NON_TERMINAL_STATUSES.has(status);
  };
  const left = tasks.filter(unfinished).map((task) => task.id);
  const owed = new Set(left);
  const byId = new Map(tasks.map((task) => [task.id, task] as const));
  for (;;) {
    const blocked = [...owed].filter((id) =>
      (byId.get(id)?.needs ?? []).some(
        (dep) => statusOf(dep) !== "ok" && !owed.has(dep),
      ),
    );
    if (blocked.length === 0) break;
    for (const id of blocked) owed.delete(id);
  }
  const prepared = new Set<string>();
  const queue = [...owed].flatMap((id) => byId.get(id)?.needs ?? []);
  for (let dep = queue.pop(); dep !== undefined; dep = queue.pop()) {
    if (owed.has(dep) || prepared.has(dep)) continue;
    prepared.add(dep);
    queue.push(...(byId.get(dep)?.needs ?? []));
  }
  return {
    tasks: tasks.filter((task) => owed.has(task.id) || prepared.has(task.id)),
    prepared,
    dropped: left.filter((id) => !owed.has(id)),
  };
}

/**
 * How many lost machines a run may replace per platform — the primary's or an
 * extra's alike — before the work a lost machine owed is marked errored.
 *
 * Two by default. A budget rather than an unbounded retry because a machine
 * that is lost on attach every time is a broken host, not a flaky network, and
 * re-claiming forever would spend a CI run's whole wall clock discovering
 * that. Two is enough to recover from the failure this exists for — a dropped
 * link, and then the unlucky second one — while a genuinely sick box reaches a
 * red verdict in minutes.
 *
 * `ODU_MAX_LANE_RESURRECTIONS` moves it without a release, the way
 * `ODU_LINGER_IDLE_MS` and `ODU_LEASE_MAX_HOLD_MS` move their budgets. **`0`
 * disables moving entirely** — a lost machine's unfinished work is marked on
 * the spot, exactly as a lane death did before this feature existed — which makes it the
 * field escape hatch as well as a tuning knob, so it is a reachable value and
 * not merely a small one. A value that is not a whole number of attempts is
 * refused rather than acted on: silently rounding an operator's `1.5` would be
 * a budget nobody asked for.
 */
export function maxLaneResurrections(env = process.env): number {
  const raw = env.ODU_MAX_LANE_RESURRECTIONS;
  if (raw === undefined || raw === "") return 2;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 0 ? n : 2;
}

/**
 * One run's move budget, per platform, in machines REPLACED: a unit is spent
 * when a replacement is in hand, primary or extra alike, so an ask that finds
 * nothing spends nothing. An ask still out HOLDS a unit until it answers, so
 * two asks at once never replace past the limit.
 *
 * The limit is read ONCE per run: an operator editing
 * `ODU_MAX_LANE_RESURRECTIONS` mid-run must not have one loss judged against
 * a different budget than the next, or narrated with a different "of N" than
 * the move before it.
 *
 * Not a latch against one loss being acted on twice. A machine's lease and the
 * lanes under it die together, so one loss is usually several signs; the first
 * retires the machine, and the roster no longer knowing its lease is what
 * drops every later sign.
 */
export class MoveBudget {
  readonly limit: number;
  readonly #replaced = new Map<string, number>();
  readonly #asking = new Map<string, number>();

  constructor(limit: number = maxLaneResurrections()) {
    this.limit = limit;
  }

  /** May one more machine on `platform` be replaced? */
  left(platform: string): boolean {
    return this.replaced(platform) + this.asking(platform) < this.limit;
  }

  /** Hold a unit while an ask is out. The answer gives it back. */
  hold(platform: string): () => void {
    this.#asking.set(platform, this.asking(platform) + 1);
    return () => this.#asking.set(platform, this.asking(platform) - 1);
  }

  /** A replacement is in hand: spend a unit, and answer how many now are. */
  spend(platform: string): number {
    const replaced = this.replaced(platform) + 1;
    this.#replaced.set(platform, replaced);
    return replaced;
  }

  replaced(platform: string): number {
    return this.#replaced.get(platform) ?? 0;
  }

  asking(platform: string): number {
    return this.#asking.get(platform) ?? 0;
  }
}
