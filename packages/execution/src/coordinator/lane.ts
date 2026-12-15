/**
 * One platform's lane, coordinator side: provision the runner closure on the
 * host (the ssh session: warm probe → remote-store provisioning → spawn over
 * ssh), configure the run over the surface, and pump node state + logs back.
 *
 * A lane itself is still **one-shot**: the first link death after attach ends
 * IT. The runner process died with the pipe, taking live state with it, so the
 * lane reports `onDead` rather than letting the session's reconnect loop
 * respawn a fresh idle runner that would silently re-run completed work.
 * Pre-attach, a bounded number of connect attempts (a down host fails fast
 * instead of retrying forever on ssh's exit 255).
 *
 * What is no longer one-shot is the PLATFORM. A lane is a lane, and rebuilding
 * one on a new box is not something a dead session can do for itself — so the
 * coordinator does it: `run.ts` answers `onDead` on a remote primary lane by
 * claiming a fresh venue and starting a new lane over the unfinished nodes,
 * up to `MAX_LANE_RESURRECTIONS` times. Sharded lanes, localhost lanes and an
 * exhausted budget still take the old road and mark unfinished nodes `errored`.
 * Which is why this module gained no retry loop: the death is reported here,
 * and what a run makes of it belongs to the run.
 *
 * A lane's link carries no one-question watchdog (`LINK_LIVENESS` in
 * `surfaceRemoteOpts.ts`, which is also where the account of who ends a link
 * lives). Being one-shot is exactly why: a watchdog that force-cycles the ssh
 * link because a busy machine answered one round trip late would end the
 * runner, and the lane with it, on a machine that was alive. What ends a lane
 * instead is a party that knows: the far process exiting (a closed pipe), ssh's
 * own keepalive giving up on a silently gone machine or network, or kolu's link
 * keep-alive ending a link that has said nothing for 60s — which the session
 * does not report, so the lane hears it as its state stream FAILING, and dies
 * of that. Resurrection is what makes the RUN survive a lane death, at the
 * cost of re-running whichever node was in flight.
 */

import {
  type AgentClient,
  type Connector,
  makeSession,
  type SessionState,
  type SshProv,
  sshConnector,
} from "@kolu/surface-remote";
import {
  type LogStream,
  logStreamKey,
  SETUP_NAMEPATH,
} from "@odu/run-client/nodeId";
import { type NodeLogFrame, type PipelineState } from "@odu/run-client/surface";
import { absorbSealedLogAppend } from "../common/logTail";
import type { TaskSpec } from "../common/spec";
import { runUnary, subscribe } from "../common/effectEdge";
import { type LaneClient, laneSurface } from "../common/laneSurface";
import type { ResolveRunnerDrv } from "./runnerFlake";
import { withTimeout } from "../common/withTimeout";
import {
  LINK_LIVENESS,
  localhostSpawnEnv,
  pinLaneFace,
} from "./surfaceRemoteOpts";

import { uploadSnapshot, type LaneSnapshot } from "./snapshotTransport";

const MAX_CONNECT_ATTEMPTS = 3;
const CONNECT_DEADLINE_MS = Number(
  process.env.ODU_LANE_CONNECT_TIMEOUT_MS ?? 30 * 60 * 1000,
);

/** How long a lane may go completely SILENT during the end-of-run log drain
 *  before what it still owes is declared lost. Not a budget for the drain — a
 *  lane with a huge backlog on a slow link keeps every second it needs, because
 *  each frame that lands resets the clock. This bounds only the failure case: a
 *  lane that has stopped talking altogether and will not resume.
 *
 *  It lives HERE, beside `CONNECT_DEADLINE_MS`, because "how long may this
 *  transport be unresponsive before we call it dead" is a property of the ssh
 *  link, not of the DAG the orchestrator runs over it.
 *
 *  Must stay comfortably above the runner's post-exit stdio-close latency
 *  (`TERM_GRACE_MS` in packages/execution/src/runner/reap.ts, 2s): a recipe that backgrounds a
 *  process holding its stdio delays `close` — and so the log's `end` — until
 *  the reaper escalates. Fall below it and a completed node is stamped
 *  truncated, which is exactly the lie that notice exists to prevent. */
const LOG_DRAIN_IDLE_MS = 15_000;

/** The idle bound above is unbounded in TOTAL time by construction (every
 *  frame resets it), so a lane that keeps narrating — just under the idle
 *  window, forever, without ever reaching a terminal — would hold the
 *  coordinator's exit open with no backstop at all. This is that backstop: a
 *  bump can never move it. Generous on purpose — it is the last resort for a
 *  genuinely stuck stream, not a budget for a slow one, mirroring
 *  `PIN_CEILING_MS` in `lease.ts` for the identical shape of risk. */
const LOG_DRAIN_CEILING_MS = 30 * 60_000;

export interface LaneOptions {
  platform: string;
  host: string;
  /** Recipe tasks for this lane — the runner prepends `_ci-setup` itself. */
  tasks: TaskSpec[];
  pipelineName: string;
  /** Fetch source for remote lanes; null when `workspace` is provided. */
  origin: string | null;
  sha: string | null;
  /** Pre-existing checkout (the coordinator's HEAD snapshot) for localhost
   *  lanes; null for remote lanes. */
  workspace: string | null;
  snapshot?: LaneSnapshot | null;
  resolveDrvPath: ResolveRunnerDrv;
  /** Provision / lifecycle lines — land in `_ci-setup@<platform>`'s log. */
  onSetupLine: (line: string) => void;
  onNodes: (state: PipelineState) => void;
  /** One frame off one of a node's two log streams. `stream` says which —
   *  the lane taps both for every task node, and the two are routed to
   *  different files and different terminals downstream. */
  onLogFrame: (nodeId: string, frame: NodeLogFrame, stream: LogStream) => void;
  /** Terminal lane death (never called after `close()`). */
  onDead: (error: string) => void;
  /** Injected dial — tests supply a stand-in machine; production uses the
   *  ssh connector to odu-runner on `host`. */
  dial?: Connector<AgentClient, SshProv>;
}

/** Why a lane stopped owing output, and what it still owes.
 *
 *  The reason is part of the ANSWER because only the lane knows it, and a
 *  caller that has to guess writes the guess into a durable log: a bare list of
 *  unfinished nodes cannot tell "went quiet mid-stream" from "was cancelled out
 *  from under us", and stamping a measured silence that never elapsed makes the
 *  truncation notice itself untrustworthy — which defeats the point of having
 *  one. */
export type LaneDrain =
  /** Every node delivered its log terminal; nothing is owed, and there is no
   *  loss to describe — which is why this arm carries no list at all. */
  | { reason: "complete" }
  /** The lane went silent with output still owed. `idleMs` is the silence that
   *  actually elapsed, carried on the answer so a truncation notice quotes a
   *  measured number instead of the caller re-deriving one. */
  | { reason: "idle"; idleMs: number; undrained: readonly [string, ...string[]] }
  /** The lane was closed or died, so nothing further was ever coming; its own
   *  cancel/death line is already in each affected node's log and is the honest
   *  account of why. No stopwatch ran, so no duration is offered. */
  | { reason: "gone"; undrained: readonly [string, ...string[]] };

export interface Lane {
  readonly platform: string;
  /** Add tasks to a configured lane, preserving completed prerequisites. */
  extend(tasks: TaskSpec[]): Promise<boolean>;
  rerun(nodeId: string): Promise<boolean>;
  /** Cancel one lane-local node (pending/running → cancelled). */
  cancel(nodeId: string): Promise<boolean>;
  /**
   * Wait until every node on this lane has streamed its log to completion —
   * i.e. each `nodeLog` subscription has seen the terminal `end` frame — and
   * resolve with the ids of any that did not.
   *
   * A node's status and its output travel on two different streams, and the
   * status one wins: a recipe's last chunks are still in flight through the
   * runner's channel and the stdio wire when its node already reads `ok`. So a
   * run that tears its lanes down the instant the DAG settles throws that
   * backlog away — silently, and worst on exactly the long noisy recipes whose
   * logs you need, because they build the largest backlog. That is the bug in
   * juspay/odu#87, where a 3m42s `e2e` node kept its head and lost its summary.
   *
   * Bounded by SILENCE, not by a wall clock: as long as frames keep arriving
   * the drain keeps waiting, however big the backlog, so a slow link costs
   * time rather than output. `LOG_DRAIN_IDLE_MS` with nothing arriving means
   * the lane has stopped talking and never will — give up and name the nodes,
   * so the caller can mark the truncation in the log instead of leaving it to
   * be discovered. The bound is the lane's own (see the constant): a caller
   * that had to pass it in would have to know the drain is silence-bounded at
   * all, and would then be picking the ssh link's liveness threshold.
   */
  drain(): Promise<LaneDrain>;
  /** Graceful teardown at end of run — never triggers `onDead`. */
  close(): void;
}

/**
 * Announce a lane death so neither teardown nor `onDead` can be skipped if
 * an earlier step throws: `dead` is already latched by the caller. Nested
 * finally so a throw from `teardown()` still runs `onDead` — otherwise
 * nodes stay `running` and `allSettled` parks with no stack.
 */
export function runLaneDeath(
  announce: () => void,
  teardown: () => void,
  onDead: (error: string) => void,
  error: string,
): void {
  try {
    announce();
  } finally {
    try {
      teardown();
    } finally {
      onDead(error);
    }
  }
}

/**
 * The attachLogs tap's feed-death path. Exported so a test can pin:
 *
 *   - `die` only when the transport is already down (an isolated stream
 *     fault stays a per-node note; a handler bug must not error the lane).
 *   - `die` runs BEFORE the note, outside the absorb, so `onDead` is not
 *     wrapped in a swallow that could hang `allSettled`.
 *   - the only throw this absorbs is the sealed-log class. Anything else
 *     rethrows — a genuine handler bug still dies loudly.
 *
 * The sink's `isEnded` is the skip, not the lane's `logComplete`: those two
 * bookkeepings disagree at the moments that matter (an `end` frame seals
 * the log before the node's status leaves `running`). Asking the party that
 * sealed the log is the same rule as `stampTruncated`.
 */
export function reportLogStreamDeath(opts: {
  silenced: boolean;
  transportDown: boolean;
  die: (error: string) => void;
  onLogFrame: (nodeId: string, frame: NodeLogFrame, stream: LogStream) => void;
  nodeId: string;
  /** WHICH subscription died. The note goes on that stream and no other: a
   *  push tap that lost its feed has nothing to say about the recipe's
   *  output, and writing there would put an `[odu]` line in the one log whose
   *  whole promise is that it holds the recipe's bytes and nothing else. */
  stream: LogStream;
  error: unknown;
}): void {
  if (opts.silenced) return;
  const message = (opts.error as Error).message;
  if (opts.transportDown) {
    opts.die(`log stream died (${opts.nodeId}): ${message}`);
  }
  try {
    opts.onLogFrame(
      opts.nodeId,
      { kind: "append", text: `\n[odu] log stream error: ${message}\n` },
      opts.stream,
    );
  } catch (err) {
    absorbSealedLogAppend(err);
  }
}

export function startLane(opts: LaneOptions): Lane {
  let closed = false;
  let dead = false;
  let attached = false;
  let disconnects = 0;
  /** ONE cancellation scope for every subscription this lane opens — the state
   *  pump and the per-node log taps. Under Effect a subscription is a fiber and
   *  unsubscribing is closing it, so the array of per-stream `AbortController`s
   *  this used to keep has nothing left to distinguish: teardown wants them all
   *  gone at once, and that is exactly one abort. */
  const lifetime = new AbortController();
  let readyResolve: ((client: LaneClient) => void) | undefined;
  let readyReject: ((error: Error) => void) | undefined;
  const ready = new Promise<LaneClient>((resolve, reject) => {
    readyResolve = resolve;
    readyReject = reject;
  });
  // A lane may never be extended. Its readiness promise is a control handle,
  // not background work whose rejection should become unhandled.
  void ready.catch(() => {});

  const session = makeSession<AgentClient, SshProv>({
    // The ssh connector opens at its first provisioning phase: the arch/warm
    // realise probe (`probing`), advancing to `provisioning` itself only on a
    // cold host.
    initialConnection: "probing",
    // The surface travels as a VALUE now, not a type argument: Effect RPC needs
    // the flat `RpcGroup` to build the wire client, which oRPC could conjure
    // from a type alone. It is also what makes the dialled face and the served
    // group provably the same tag set.
    connectOnce:
      opts.dial ??
      sshConnector({
        surface: laneSurface,
        host: opts.host,
        binary: "odu-runner",
        resolveDrvPath: opts.resolveDrvPath,
        // Required (kolu#1884 / #1872): localhost arm refuses ambient inherit.
        // Unused on a real ssh host. See surfaceRemoteOpts.localhostSpawnEnv.
        localEnv: localhostSpawnEnv(),
      }),
    label: `host:${opts.host}`,
    liveness: LINK_LIVENESS,
  });

  /** Every in-flight drain's progress listener. A SET, not a slot: two drains
   *  on one lane are a legal question, and a second must not disarm the first
   *  by overwriting its callback — nothing in `drain`'s type says it is
   *  single-shot, and `--linger` already calls back on every settle. Woken by
   *  each log frame (the liveness signal) and by teardown (the lane going
   *  away), which are the only two things that can change a drain's answer. */
  const logWaiters = new Set<() => void>();
  const wakeDrains = (): void => {
    for (const wake of [...logWaiters]) wake();
  };

  const die = (error: string): void => {
    if (dead || closed) return;
    dead = true;
    readyReject?.(new Error(error));
    runLaneDeath(
      () =>
        opts.onSetupLine(`[odu] lane ${opts.platform} died: ${error}`),
      teardown,
      opts.onDead,
      error,
    );
  };

  const teardown = (): void => {
    lifetime.abort();
    clearTimeout(deadline);
    session.destroy();
    // A lane going away is an EVENT, not something a drain should discover by
    // polling: whatever it is still owed is never coming now.
    wakeDrains();
  };

  const deadline = setTimeout(() => {
    if (!attached) die(`no runner attach within ${CONNECT_DEADLINE_MS}ms`);
  }, CONNECT_DEADLINE_MS);
  deadline.unref?.();

  let seenProgress = 0;
  session.onState((state: SessionState<SshProv>) => {
    // The session's `log` is CURRENT-episode-scoped (reset on each down→up
    // reconnect), so a shrink means a fresh episode began — rewind the cursor
    // before slicing so a reconnect's early lines aren't skipped.
    if (state.log.length < seenProgress) seenProgress = 0;
    for (const entry of state.log.slice(seenProgress)) {
      opts.onSetupLine(entry.line);
    }
    seenProgress = state.log.length;
    if (closed || dead) return;
    if (state.phase === "failed") {
      die(state.error);
      return;
    }
    if (state.phase === "disconnected") {
      if (attached) {
        // One-shot: the runner died with the pipe; its state is gone.
        die(state.error);
        return;
      }
      disconnects += 1;
      if (disconnects >= MAX_CONNECT_ATTEMPTS) {
        die(
          `could not reach ${opts.host} (${disconnects} attempts): ${state.error}`,
        );
      }
    }
  });

  const pump = async (): Promise<void> => {
    const client = await pinLaneFace(session);

    // First RPC must be cheap (a cold configure would trip the connect
    // watchdog): pump the nodes cell; flip the session to connected on the
    // first frame; configure once, after.
    //
    // Note the laziness this depends on: `nodes.get(...)` only makes a stream
    // VALUE — nothing is dialled until the loop's first pull. Which is the
    // order we want, and the same order the old `await …get()` produced, but
    // for a different reason worth naming.
    let configured = false;
    for await (const state of subscribe(
      client.surface.nodes.get(undefined),
      lifetime.signal,
    )) {
      if (closed || dead) return;
      if (!configured) {
        configured = true;
        attached = true;
        session.markConnected();
        let bundle = false;
        try {
          if (opts.snapshot != null && opts.workspace === null) {
            bundle = await uploadSnapshot(client.surface, opts.snapshot, opts.origin as string, opts.host, opts.onSetupLine);
          }
        } catch (error) { die(`snapshot upload failed: ${String(error)}`); return; }
        if (closed || dead) return;
        const ack = await runUnary(
          client.surface.run.configure({
            name: opts.pipelineName,
            origin: opts.origin,
            sha: opts.sha,
            workspace: opts.workspace,
            tasks: opts.tasks,
            ...(opts.snapshot == null ? {} : { snapshot: { commit: opts.snapshot.commit, requires: opts.snapshot.requires, bundle } }),
          }),
        );
        if (!ack.ok) {
          die(`configure rejected: ${ack.error ?? "unknown"}`);
          return;
        }
        attachLogs(client);
        readyResolve?.(client);
        continue; // the pre-configure EMPTY_STATE frame carries nothing
      }
      opts.onNodes(state);
    }
    if (!closed && !dead) die("lane state stream ended");
  };

  /** Every node this lane taps logs for — the runner prepends `_ci-setup`
   *  itself, and ends the logs of every node it owns, skipped ones included. */
  const loggedIds = new Set([SETUP_NAMEPATH, ...opts.tasks.map((t) => t.id)]);
  /** Which (node, stream) pairs have delivered their terminal `end` frame.
   *  Keyed by the same `logStreamKey` the runner pumps under, so the lane's
   *  bookkeeping and the producer's cannot drift on what a stream IS. */
  const logComplete = new Set<string>();
  /** The streams this lane is owed a terminal for, per node. Two for a task
   *  node — its recipe and its push — and ONE for `_ci-setup`, which runs no
   *  recipe and pushes nothing: nobody subscribes to a setup push log, so
   *  expecting its terminal would park every drain for the full idle window
   *  on a stream that was never tapped. */
  const streamsOf = (id: string): readonly LogStream[] =>
    id === SETUP_NAMEPATH ? ["recipe"] : ["recipe", "push"];

  const attachLog = (client: LaneClient, id: string, stream: LogStream): void => {
    const key = logStreamKey(id, stream);
    void (async () => {
        // Pull and handler are separate tries: a sealed-log throw from
        // `onLogFrame` must not be recast as feed death, and a handler bug
        // must not be recast as lane death. `for await` would put both in
        // one catch.
        const frames = subscribe(
          client.surface.nodeLog.get({ id, stream }),
          lifetime.signal,
        );
        for (;;) {
          let next: IteratorResult<NodeLogFrame>;
          try {
            next = await frames.next();
          } catch (err) {
            // A torn-down subscription reports NOTHING: an interruption is
            // not a failure, so `subscribe` ends the loop cleanly rather
            // than throwing. Anything that lands here is the feed dying.
            const phase = session.currentState().phase;
            reportLogStreamDeath({
              silenced: lifetime.signal.aborted || closed || dead,
              transportDown: phase === "disconnected" || phase === "failed",
              die,
              onLogFrame: opts.onLogFrame,
              nodeId: id,
              stream,
              error: err,
            });
            return;
          }
          if (next.done) return;
          const frame = next.value;
          if (closed || dead) return;
          // Completion is not a latch: a rerun re-opens the node's logs, and
          // the snapshot that starts its new output withdraws it again. PER
          // STREAM, because a node is drained only when both of its streams
          // have said their last word.
          if (frame.kind === "end") logComplete.add(key);
          else if (frame.kind === "snapshot") logComplete.delete(key);
          // Every frame is forwarded, `end` included — the fan-in serves the
          // same three-frame protocol to attach clients, so completion is a
          // fact readers downstream get too, not one this lane keeps.
          try {
            opts.onLogFrame(id, frame, stream);
          } catch (err) {
            absorbSealedLogAppend(err);
          }
          wakeDrains();
        }
    })();
  };

  const attachLogs = (client: LaneClient): void => {
    for (const id of loggedIds) {
      for (const stream of streamsOf(id)) attachLog(client, id, stream);
    }
  };

  const extend = async (tasks: TaskSpec[]): Promise<boolean> => {
    if (closed || dead || tasks.length === 0) return false;
    try {
      const client = await ready;
      const ack = await runUnary(client.surface.run.extend({ tasks }));
      if (!ack.ok) {
        die(`extend rejected: ${ack.error ?? "unknown"}`);
        return false;
      }
      for (const task of tasks) {
        loggedIds.add(task.id);
        for (const stream of streamsOf(task.id)) {
          attachLog(client, task.id, stream);
        }
      }
      return true;
    } catch {
      return false;
    }
  };

  void pump().catch((err: unknown) => {
    die((err as Error).message);
  });

  const nodeCall = async (
    op: "rerun" | "cancel",
    nodeId: string,
  ): Promise<boolean> => {
    // `currentClient()` is the liveness-blind "dialing-or-connected" pointer,
    // read here only to avoid opening a dial for a mutation nobody can serve;
    // the typed face is rebuilt off the CURRENT dispatch rather than cached,
    // since a face outlives no reconnect.
    if (session.currentClient() === null) return false;
    try {
      const client = await pinLaneFace(session);
      const result = await runUnary(client.surface.node[op]({ id: nodeId }));
      return result.ok;
    } catch {
      return false;
    }
  };

  /** Nodes still owing output — the drain's remaining work, and its answer.
   *  A node owes until EVERY stream it was tapped for has delivered its
   *  terminal; the answer is in node ids, because what a caller does with it
   *  is stamp a truncation notice on a node. */
  const undrained = (): string[] =>
    [...loggedIds].filter((id) =>
      streamsOf(id).some((stream) => !logComplete.has(logStreamKey(id, stream))),
    );

  /** The drain's answer, built from what the lane actually still owes rather
   *  than from the branch that noticed: a lane that went quiet having
   *  nonetheless delivered every terminal is `complete`, and only a genuinely
   *  non-empty loss can wear a losing reason. The type carries that coupling,
   *  so no consumer has to re-derive "did I actually lose anything". */
  const answer = (reason: "idle" | "gone"): LaneDrain => {
    const [first, ...rest] = undrained();
    if (first === undefined) return { reason: "complete" };
    return reason === "idle"
      ? { reason, idleMs: LOG_DRAIN_IDLE_MS, undrained: [first, ...rest] }
      : { reason, undrained: [first, ...rest] };
  };

  const drain = async (): Promise<LaneDrain> => {
    // A lane that is closed or dead will never send another frame: whatever
    // has not arrived never will, and saying so at once beats idling out.
    // (`answer` collapses to `complete` on its own when nothing is undrained,
    // so an already-drained live lane needs no separate arm here.)
    if (closed || dead || undrained().length === 0) return answer("gone");
    // Three events feeding one combinator: a frame arriving (which may complete
    // the drain, and always restarts the silence clock), the lane going away,
    // and the idle bound expiring. `withTimeout`'s heartbeat is what makes the
    // bound an IDLE one — the same primitive, and the same reason for it, as
    // the lease's cold-host provisioning pin.
    let bump: (() => void) | undefined;
    let arrive: () => void = () => {};
    const nothingMoreIsComing = new Promise<void>((resolve) => {
      arrive = resolve;
    });
    const listener = (): void => {
      bump?.();
      // Either every terminal has landed, or the lane went away with output
      // still owed. Which one it was is not this callback's to decide — it is
      // read off what is still owed, once, in `answer`.
      if (undrained().length === 0 || closed || dead) arrive();
    };
    logWaiters.add(listener);
    const label = `lane ${opts.platform} log drain`;
    try {
      await withTimeout(nothingMoreIsComing, LOG_DRAIN_IDLE_MS, label, {
        heartbeat: (b) => {
          bump = b;
        },
        ceilingMs: LOG_DRAIN_CEILING_MS,
      });
      // The wait ended before the idle bound: a lane that went away mid-drain is
      // `gone`, not silent — the run has its cancel/death narration already and
      // must not be told a stopwatch ran that never did.
      return answer("gone");
    } catch (e) {
      // `nothingMoreIsComing` only ever RESOLVES (see `arrive` above) — it has
      // no reject path of its own — so the one thing this call can throw is
      // `withTimeout`'s own idle/ceiling expiry, and that error's message
      // always starts with the label we gave it. Anything else is a bug
      // somewhere in the drain machinery, not a lane that went quiet, and
      // relabeling it "idle" would stamp a fabricated reason into a truncation
      // notice this whole feature exists to keep honest — so it is rethrown
      // instead of swallowed into an answer.
      if (!(e instanceof Error) || !e.message.startsWith(`odu: ${label}`)) {
        throw e;
      }
      return answer("idle");
    } finally {
      logWaiters.delete(listener);
    }
  };

  return {
    platform: opts.platform,
    extend,
    rerun: (nodeId) => nodeCall("rerun", nodeId),
    cancel: (nodeId) => nodeCall("cancel", nodeId),
    drain,
    close: (): void => {
      if (closed || dead) return;
      closed = true;
      teardown();
    },
  };
}
