/**
 * A catalog on disk, and a service over it — the world these tests state.
 *
 * Every test here drives REAL FILES: `registerRun`, `openJournal` and the
 * attempt store are the catalog's own writers, so what a projection reads is
 * what a coordinator would have written. Faking the catalog would make these
 * tests about a stand-in, and the whole class of bug this package can have is a
 * disagreement between a projection and the records it projects.
 *
 * What IS stubbed is the three PORTS — launching, retrying, cancelling — for
 * the reason the ports exist: none of them can be exercised without a process,
 * and every path through acceptance, receipts and reconciliation can be
 * exercised without one.
 */

import {
  appendFileSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { hostname } from "node:os";
import { join } from "node:path";
import { RUN_FILES } from "@odu/run-history/paths";
import { mintRunId } from "@odu/run-history/ids";
import {
  appendEvent,
  openJournal,
  readJournal,
  registerRun,
  type RunHandle,
  sealAttempt,
  startAttempt,
  writeAttemptLog,
  writeVerdict,
} from "@odu/run-history/store";
import type { OwnershipToken } from "@odu/run-history/owner";
import type { RunScope } from "@odu/run-history/schema";
import type {
  CancelOutcome,
  CancelRequest,
  CheckoutFacts,
  CheckoutMoveOutcome,
  CheckoutMoveRequest,
  LaunchReceipt,
  LaunchRequest,
  RetryOutcome,
  RetryRequest,
  PushResolution,
  ServicePorts,
} from "./ports";

/** A throwaway world: a catalog root, a service state root, and a cleanup. */
export interface World {
  catalogRoot: string;
  requestsRoot: string;
  dispose: () => void;
}

export function makeWorld(): World {
  const root = mkdtempSync(join(tmpdir(), "odu-service-"));
  return {
    catalogRoot: join(root, "runs"),
    requestsRoot: join(root, "service"),
    dispose: () => rmSync(root, { recursive: true, force: true }),
  };
}

const SCOPE: RunScope = { selectors: [], platforms: [], noDeps: false };

/** Register a run the way a coordinator does, and hand back its writer. */
export function registerFixtureRun(
  world: World,
  opts: {
    repoRoot: string;
    sha: string;
    /** The `owner/repo` slug the coordinator parsed from the origin, or null
     *  for a checkout with no GitHub remote — which is what makes the run's
     *  commit link derivable, or honestly absent. */
    repo?: string | null;
    seq?: number | null;
    branch?: string;
    runId?: string;
    endpoint?: string;
    now?: number;
    scope?: RunScope;
    parentRunId?: string | null;
    /** Who started it, when a suite is about PLAN 4.4's record. */
    actor?: string;
    /** Whether it posts statuses. Absent writes a record without the key —
     *  what a build before the field left. */
    posts?: boolean;
    /** Where this run pushed, when a suite is about PLAN 4.1's record. */
    push?: {
      target: { substituter: string; bucket: string; tokenId: string } | null;
      skipped: string | null;
      keyWarning: string | null;
    };
  },
): { handle: RunHandle; token: OwnershipToken; runId: string } {
  const now = opts.now ?? Date.now();
  const runId = opts.runId ?? mintRunId(now);
  const registered = registerRun(
    {
      runId,
      repo: opts.repo ?? null,
      sha: opts.sha,
      seq: opts.seq === undefined ? 1 : opts.seq,
      pipeline: "default",
      repoRoot: opts.repoRoot,
      createdAt: now,
      scope: opts.scope ?? SCOPE,
      snapshot: {
        mode: "strict",
        expectedSha: opts.sha,
        dirty: false,
        retryable: true,
      },
      build: { oduVersion: "0.0.0", self: null, runnerFlake: null },
      parentRunId: opts.parentRunId ?? null,
      requestId: null,
      ...(opts.actor === undefined ? {} : { actor: opts.actor }),
      ...(opts.posts === undefined ? {} : { posts: opts.posts }),
      ...(opts.push === undefined ? {} : { push: opts.push }),
      ...(opts.branch === undefined ? {} : { branch: opts.branch }),
    },
    {
      root: world.catalogRoot,
      endpoint: opts.endpoint ?? join(opts.repoRoot, ".ci", "odu.sock"),
      now,
    },
  );
  if (!registered.ok) throw new Error(`fixture: could not register ${runId}`);
  return { handle: registered.handle, token: registered.token, runId };
}

/**
 * Rewrite a run's ownership record as a coordinator that CRASHED.
 *
 * A pid on this host that is not running, and a heartbeat as old as the caller
 * says. This is the one state a projection cannot see by watching files: a dead
 * coordinator writes nothing, so nothing about the run's directory changes when
 * its grace runs out — the ownership fence's answer is the only thing that
 * moves, and a board that did not ask would show it running forever.
 */
export function crashOwner(
  handle: RunHandle,
  opts: { heartbeatAt: number; pid?: number },
): void {
  const path = join(handle.dir, RUN_FILES.owner);
  const owner = JSON.parse(readFileSync(path, "utf-8")) as Record<string, unknown>;
  writeFileSync(
    path,
    `${JSON.stringify(
      {
        ...owner,
        // A pid that cannot be alive. `kill(0)` on it answers ESRCH, which is
        // what the fence requires before it will call an owner gone.
        pid: opts.pid ?? 0x7ffffff0,
        host: hostname(),
        heartbeatAt: opts.heartbeatAt,
      },
      null,
      2,
    )}\n`,
  );
}

/**
 * Write one node's whole life: started, output, sealed at a status.
 *
 * The journal and the attempt store are written in the coordinator's own order
 * — `attempt_started`, then the log, then `node_status`, then `log_finalized` —
 * because the attention fold reads exactly that ordering and a fixture that
 * wrote it differently would be testing a shape nothing produces.
 */
export function writeNode(
  world: World,
  handle: RunHandle,
  token: OwnershipToken,
  node: {
    id: string;
    attempt?: number;
    status: "ok" | "failed" | "errored" | "cancelled";
    exitCode?: number | null;
    host?: string | null;
    log?: string;
    complete?: boolean;
    at?: number;
  },
): void {
  const attempt = node.attempt ?? 1;
  const at = node.at ?? Date.now();
  const platform = node.id.slice(node.id.lastIndexOf("@") + 1);
  const placement = { platform, host: node.host ?? "localhost" };
  const journal = openJournal(handle, token);
  journal.append({ kind: "attempt_started", node: node.id, attempt, placement }, at);
  startAttempt(handle, token, { node: node.id, attempt, placement, startedAt: at });
  const text = node.log ?? "";
  writeAttemptLog(handle, node.id, attempt, text);
  journal.append(
    {
      kind: "node_status",
      node: node.id,
      attempt,
      status: node.status,
      exitCode: node.exitCode ?? (node.status === "ok" ? 0 : 1),
      durationMs: 5,
      placement,
    },
    at + 5,
  );
  journal.append(
    {
      kind: "log_finalized",
      node: node.id,
      attempt,
      complete: node.complete ?? true,
      bytes: Buffer.byteLength(text),
      reason: null,
    },
    at + 6,
  );
  sealAttempt(handle, token, node.id, attempt, {
    endedAt: at + 5,
    status: node.status,
    exitCode: node.exitCode ?? (node.status === "ok" ? 0 : 1),
    signal: null,
    logComplete: node.complete ?? true,
    logTruncationReason: null,
  });
}

/**
 * Journal a lane's whole state, the way the coordinator does.
 *
 * `pool` and `hostsSource` are OMITTED when not given rather than spelled as
 * empty, because that is the shape a run written before those fields existed
 * has on disk — and "an old record still folds" is a property a fixture that
 * always wrote them could not state.
 */
export function writeLane(
  handle: RunHandle,
  token: OwnershipToken,
  lane: {
    platform: string;
    state: "claiming" | "leased";
    host?: string | null;
    pool?: readonly string[];
    hostsSource?: string | null;
  },
  at: number = Date.now(),
): void {
  appendEvent(
    handle,
    token,
    {
      kind: "lane",
      platform: lane.platform,
      state: lane.state,
      host: lane.host ?? null,
      ...(lane.pool === undefined ? {} : { pool: [...lane.pool] }),
      ...(lane.hostsSource === undefined ? {} : { hostsSource: lane.hostsSource }),
    },
    at,
  );
}

/** Journal where the run is in its lifecycle. */
export function writePhase(
  handle: RunHandle,
  token: OwnershipToken,
  phase: "provisioning" | "lanes" | "no_lanes",
  at: number = Date.now(),
): void {
  appendEvent(handle, token, { kind: "phase", phase }, at);
}

/** Journal a GitHub context this run owes — the debt `RunEnv.owed` itemises. */
export function writeDebt(
  handle: RunHandle,
  token: OwnershipToken,
  debt: { context: string; lastError: string; attempts: number },
  at: number = Date.now(),
): void {
  appendEvent(handle, token, { kind: "posting_debt", ...debt }, at);
}

/**
 * Append `lines` journal entries in ONE write — a long run's history, cheaply.
 *
 * `appendEvent` re-derives the sequence floor from the file on every call, so
 * a fixture that wrote fifteen hundred events through it would be quadratic in
 * the thing it is trying to make big. The lines are `phase` events: well-formed,
 * decoded by every reader, and neutral to a row's state.
 */
export function writeBulkJournal(
  handle: RunHandle,
  lines: number,
  at: number = Date.now(),
): void {
  const from = readJournal(handle).highestSeq + 1;
  const out: string[] = [];
  for (let seq = from; seq < from + lines; seq += 1) {
    out.push(JSON.stringify({ seq, at, event: { kind: "phase", phase: "lanes" } }));
  }
  appendFileSync(join(handle.dir, RUN_FILES.events), `${out.join("\n")}\n`);
}

/** Publish a roster, which is what makes "is this settled" answerable. */
export function writeRoster(
  handle: RunHandle,
  token: OwnershipToken,
  order: readonly string[],
  at: number = Date.now(),
): void {
  appendEvent(handle, token, { kind: "roster", order: [...order] }, at);
}

/** Finalize a run the way `finalize` does — the journal line AND the verdict,
 *  because a reader that trusted only one of them is exactly the bug the
 *  catalog's own `resumedSinceFinal` exists to prevent. */
export function finalizeRun(
  handle: RunHandle,
  token: OwnershipToken,
  outcome: "passed" | "failed" | "incomplete",
  failed: readonly string[] = [],
  at: number = Date.now(),
): void {
  appendEvent(handle, token, { kind: "finalized", outcome }, at);
  writeVerdict(handle, token, {
    runId: handle.runId,
    outcome,
    startedAt: at - 100,
    finishedAt: at,
    failed: [...failed],
    errored: [],
    cancelled: [],
    unposted: [],
  });
}

/** Ports that record rather than act. */
export interface RecordingPorts extends ServicePorts {
  launches: LaunchRequest[];
  retries: RetryRequest[];
  cancels: CancelRequest[];
  /** Every checkout the service asked to have MOVED, in order — the
   *  assertion for "it moved nothing", which is what most of these tests are
   *  about. */
  moves: CheckoutMoveRequest[];
  /** Every probe, hold, release and protect the service ASKED FOR. A repeat
   *  that replays leaves these unchanged, which is the assertion. */
  probes: VenueProbeRequest[];
  holds: VenueHoldRequest[];
  releases: VenueReleaseRequest[];
  protects: ProtectRequest[];
  /** Every push target this service RESOLVED, every grant it minted and every
   *  token it let go — the three a suite asserts PLAN 4.1 against. */
  pushResolves: string[];
  pushGrants: { bucket: string; runId: string }[];
  pushRevokes: string[];
}

type VenueProbeRequest = Parameters<ServicePorts["probeVenues"]>[0];
type VenueHoldRequest = Parameters<ServicePorts["holdVenue"]>[0];
type VenueReleaseRequest = Parameters<ServicePorts["releaseVenue"]>[0];
type ProtectRequest = Parameters<ServicePorts["protect"]>[0];
type VenueHoldOutcome = Awaited<ReturnType<ServicePorts["holdVenue"]>>;
type VenueReleaseResult = Awaited<
  ReturnType<ServicePorts["releaseVenue"]>
>["results"][number];
type ProtectOutcome = Awaited<ReturnType<ServicePorts["protect"]>>;

export function recordingPorts(opts: {
  checkout?: (path: string) => CheckoutFacts;
  /** What moving that checkout comes to. The default MOVES it — to the sha
   *  it was asked for — because the interesting cases are the refusals, and
   *  a suite states each of those by naming it here. Pair it with a
   *  `checkout` stub that answers the new head on its second call. */
  move?: (request: CheckoutMoveRequest) => CheckoutMoveOutcome;
  launch?: (request: LaunchRequest) => LaunchReceipt;
  retry?: (request: RetryRequest) => RetryOutcome;
  /** What the stub coordinator says back. `false` is the declined arm; a whole
   *  outcome is how a suite states `unresolved` without a socket. */
  cancelOk?: boolean | CancelOutcome;
  /** The three shared-daemon mutations, when a suite is about THEM rather than
   *  about a run. Each records what it was asked, so a test can assert that a
   *  repeat performed nothing — which is the only way to see the difference
   *  between a replayed answer and a second act. */
  hold?: (request: VenueHoldRequest) => VenueHoldOutcome;
  release?: (request: VenueReleaseRequest) => { results: readonly VenueReleaseResult[] };
  protect?: (request: ProtectRequest) => ProtectOutcome;
  /** Where a checkout pushes. The default is the ordinary world of a unit
   *  suite: nothing resolves, so no run pushes and no token is minted. */
  push?: (checkout: string) => PushResolution;
} = {}): RecordingPorts {
  const launches: LaunchRequest[] = [];
  const retries: RetryRequest[] = [];
  const cancels: CancelRequest[] = [];
  const moves: CheckoutMoveRequest[] = [];
  const probes: VenueProbeRequest[] = [];
  const holds: VenueHoldRequest[] = [];
  const releases: VenueReleaseRequest[] = [];
  const protects: ProtectRequest[] = [];
  const pushResolves: string[] = [];
  const pushGrants: { bucket: string; runId: string }[] = [];
  const pushRevokes: string[] = [];
  return {
    launches,
    retries,
    cancels,
    moves,
    moveCheckout: async (request) => {
      moves.push(request);
      return opts.move?.(request) ?? { kind: "moved", head: request.sha };
    },
    probes,
    holds,
    releases,
    protects,
    pushResolves,
    pushGrants,
    pushRevokes,
    push: {
      resolve: async (checkout) => {
        pushResolves.push(checkout);
        return (
          opts.push?.(checkout) ?? {
            kind: "skipped",
            reason: "the stub resolves no cache",
          }
        );
      },
      grant: async (request) => {
        pushGrants.push(request);
        return {
          tokenId: `tok-${pushGrants.length}`,
          token: `odu_stub_${pushGrants.length}`,
        };
      },
      revoke: (tokenId) => {
        pushRevokes.push(tokenId);
      },
    },
    launch: async (request) => {
      launches.push(request);
      return (
        opts.launch?.(request) ?? {
          ok: true,
          runId: request.runId,
          endpoint: join(request.checkout, ".ci", "odu.sock"),
          lifetime: "a stub launcher started nothing",
        }
      );
    },
    retry: async (request) => {
      retries.push(request);
      return (
        opts.retry?.(request) ?? {
          ok: true,
          replayed: false,
          receipt: {
            request_id: request.requestId ?? null,
            mode: "live",
            effective_run: request.runId,
            parent_run: null,
            roots: [request.selector],
            reset_dependants: [],
            attempts: [{ node: request.selector, attempt: 2 }],
            scope: SCOPE,
            sha: "0".repeat(40),
            cursor: `${request.runId}@0`,
          },
        }
      );
    },
    cancel: async (request) => {
      cancels.push(request);
      if (typeof opts.cancelOk === "object") return opts.cancelOk;
      return opts.cancelOk === false
        ? { kind: "declined", detail: "the stub declined" }
        : { kind: "cancelled", detail: null };
    },
    probeCheckout: (path) =>
      opts.checkout?.(path) ?? {
        isRepo: true,
        head: "a".repeat(40),
        branch: "main",
        liveRunId: null,
      },
    // The four ports below reach a machine, a checkout's justfile, or GitHub —
    // none of which a unit suite has. They refuse rather than answering a
    // plausible empty inventory, so a test that reaches one by accident says so
    // instead of asserting against a fiction.
    pipeline: () => ({ ok: false, message: "the stub reads no pipeline" }),
    probeVenues: async (request) => {
      probes.push(request);
      return { ok: false, message: "the stub probes nothing" };
    },
    holdVenue: async (request) => {
      holds.push(request);
      return (
        opts.hold?.(request) ?? { ok: false, message: "the stub holds nothing" }
      );
    },
    releaseVenue: async (request) => {
      releases.push(request);
      return opts.release?.(request) ?? { results: [] };
    },
    protect: async (request) => {
      protects.push(request);
      return (
        opts.protect?.(request) ?? {
          ok: false,
          code: "checkout_refused",
          message: "the stub writes no rulesets",
        }
      );
    },
  };
}
