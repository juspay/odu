/**
 * Venue lock held *inside* the odu-runner agent process.
 *
 * The coordinator never runs flock over raw ssh. It dials this agent via
 * surface-remote and calls `lease.claim` / `lease.probe` / `lease.release`.
 * Flock comes from odu-runner's Nix-wrapped PATH (`util-linux`), so builders
 * do not need a system-installed flock.
 *
 * Hold model: a child `flock -n -E 100 -x <lock> -c '…; cat'` keeps the
 * exclusive lock while its stdin stays open. Release closes stdin (and kills
 * the child); agent process death drops the ssh pipe → child dies → flock
 * frees. `-E 100` is what makes a held lock sayable apart from a command that
 * failed (see `FLOCK_HELD_STATUS`).
 *
 * Box-side dead-man (juspay/odu#54): half-open TCP never EOFs the agent, so
 * the flock would stick until remote sshd times out (~2h). While holding we
 * treat any inbound stdio activity (including ownership probes) as a pulse;
 * ~45s without a pulse releases the flock and exits.
 * Max-hold (default 1h, `ODU_LEASE_MAX_HOLD_MS`) self-releases forgotten holds.
 * No separate `lease.beat` — normal RPC traffic and ownership probes pulse it.
 */

import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  unlinkSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { shellQuoteArg } from "@kolu/shell-quote";
import { type LeaseHolder, slotLockPath } from "../common/laneSurface";

/** Idle without inbound activity before the hold self-releases (ms). */
export function deadManMs(): number {
  return envNumber("ODU_LEASE_DEAD_MAN_MS", 45_000, 1_000);
}

/** Absolute hold ceiling (ms). Default 1h; `0` = unlimited. */
export function maxHoldMs(): number {
  return envNumber("ODU_LEASE_MAX_HOLD_MS", 3_600_000, 0);
}

function envNumber(name: string, fallback: number, min: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= min ? n : fallback;
}

/**
 * The lock file for one claim/probe, named by the AGENT.
 *
 * Order: the caller's base override, then this agent's own `ODU_LEASE_LOCK`,
 * then the account's cache directory. The default lives in the account's own
 * `~/.cache/odu` rather than `/tmp`, because a lock file in a world-writable
 * sticky directory can be created by one account and then be unopenable for
 * another (`fs.protected_regular`), which this subtree reads as a venue nobody
 * can use. An account's own directory has no other account in it.
 *
 * The slot suffix is applied here, after the base is chosen, so the
 * coordinator cannot compute a different path than the agent.
 */
export function agentLeaseLockPath(
  input: { lockPath?: string; slot?: number } = {},
): string {
  // `||` and not `??`: an empty override means "no override", the same rule
  // the lease inputs keep for an absent `lockPath`.
  const base =
    input.lockPath ||
    process.env.ODU_LEASE_LOCK ||
    join(homedir(), ".cache", "odu", "venue.lease");
  return slotLockPath(base, input.slot ?? 0);
}

export function parseHolderBody(body: string): LeaseHolder | null {
  const line = body.trim().split("\n")[0]?.trim() ?? "";
  if (line === "") return null;
  const parts = line.split("|");
  if (parts.length >= 3) {
    const holder = parts[0] ?? "";
    const runRaw = parts[1] ?? "";
    const since = Number(parts[2]);
    if (holder === "" || !Number.isFinite(since)) return null;
    return {
      holder,
      run: runRaw === "" || runRaw === "-" ? null : runRaw,
      sinceMs: since,
    };
  }
  return { holder: line, run: null, sinceMs: Date.now() };
}

function readHolderFile(lockPath: string): LeaseHolder | null {
  const path = `${lockPath}.holder`;
  if (!existsSync(path)) return null;
  try {
    return parseHolderBody(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
}

function flockMissingError(): string {
  return "flock(1) missing on agent PATH — odu-runner must ship util-linux";
}

/**
 * The status our flock(1) calls name with `-E` for a held lock.
 *
 * flock(1): "The command uses <sysexits.h> exit status values for everything,
 * except when using either of the options -n or -w which report a failure to
 * acquire the lock with an exit status given by the -E option, or 1 by
 * default. […] When using the command variant, and executing the child worked,
 * then the exit status is that of the child command."
 *
 * So without `-E`, a held lock and an ordinary failing command — the holder
 * write in a claim, say — both exit 1, and a run told "busy" waits forever on a
 * lock nobody holds. 100 is produced neither by flock itself (<sysexits.h> is
 * 64–78, otherwise the child's status) nor by the shell (1, 2, 126+) nor by a
 * signal (128+n), so on the lock file it can only mean "held".
 */
export const FLOCK_HELD_STATUS = 100;

/** How one flock(1) process ended: its status, its signal, what it said. */
export interface FlockExit {
  status: number | null;
  signal: NodeJS.Signals | null;
  stderr: string;
}

/** What a flock(1) exit means. ONE function decides, for probe and claim.
 *
 *  `taken` is exit 0: flock took the lock, and the command it ran ended. A
 *  probe's command is `true`, so a taken probe means the lock is free; a
 *  claim's command holds the lock, so a taken claim means the hold ended
 *  before READY. The verdict names the EXIT, not one caller's reading of it —
 *  naming it `free` made the claim read a taken exit as a contradiction. */
export type FlockVerdict = "taken" | "held" | "error";

export function classifyFlockExit(exit: {
  status: number | null;
  signal: string | null;
}): FlockVerdict {
  if (exit.signal !== null) return "error";
  if (exit.status === 0) return "taken";
  return exit.status === FLOCK_HELD_STATUS ? "held" : "error";
}

/** Why flock(1) could not take the lock, as a sentence fragment: the first
 *  non-empty line of its stderr without the `flock: ` and
 *  `cannot open lock file <path>: ` prefixes, or the exit itself when it said
 *  nothing (killed by a signal, exited silently, or flock missing). */
export function flockErrorReason(lockPath: string, exit: FlockExit): string {
  const line = exit.stderr
    .split("\n")
    .map((l) => l.trim())
    .find((l) => l !== "");
  if (line !== undefined) {
    const reason = line
      .replace(/^flock: /, "")
      .replace(`cannot open lock file ${lockPath}: `, "")
      .trim();
    if (reason !== "") return reason;
  }
  if (exit.signal !== null) return `flock was killed by ${exit.signal}`;
  if (exit.status !== null) return `flock exited with status ${exit.status}`;
  return "flock exited without a status";
}

/** The lock file's owner and this process's uid, when they differ: the
 *  sticky-directory case a person can fix, and `Permission denied` alone does
 *  not tell them who owns the file. */
export interface LockOwnership {
  fileUid: number;
  processUid: number;
}

function lockOwnerMismatch(lockPath: string): LockOwnership | null {
  const processUid = process.getuid?.();
  if (processUid === undefined) return null;
  try {
    const { uid } = statSync(lockPath);
    return uid === processUid ? null : { fileUid: uid, processUid };
  } catch {
    // Missing or unreadable: the flock reason already says which.
    return null;
  }
}

/** The sentence a person reads when the lock cannot be taken. Pure, so the
 *  wording is unit-tested rather than assembled three ways. */
export function lockErrorSentence(
  lockPath: string,
  reason: string,
  ownership: LockOwnership | null,
): string {
  const sentence = `cannot take venue lock ${lockPath}: ${reason}`;
  return ownership === null
    ? sentence
    : `${sentence} (the lock file is owned by uid ${ownership.fileUid}; this agent runs as uid ${ownership.processUid})`;
}

/** Make the lock's parent directory, or say why it cannot exist. A lock that
 *  cannot exist is the same class of failure as one flock cannot open: nobody
 *  holds it, and waiting never helps. */
function ensureLockDir(lockPath: string): string | null {
  try {
    mkdirSync(dirname(lockPath), { recursive: true });
    return null;
  } catch (e) {
    return lockErrorSentence(
      lockPath,
      e instanceof Error ? e.message : String(e),
      null,
    );
  }
}

/** Non-blocking probe; never holds.
 *
 *  `error` means flock(1) could not open the lock file at all: nobody holds
 *  the lock, so a run that waits for `busy` to clear would wait forever. */
export function probeLocal(
  lockPath: string,
):
  | { state: "free"; heldBy: null }
  | { state: "busy"; heldBy: LeaseHolder | null }
  | { state: "error"; error: string } {
  const dirError = ensureLockDir(lockPath);
  if (dirError !== null) return { state: "error", error: dirError };
  const r = spawnSync(
    "flock",
    ["-n", "-E", String(FLOCK_HELD_STATUS), lockPath, "-c", "true"],
    { encoding: "utf8" },
  );
  if (r.error !== undefined) {
    const code = (r.error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      return { state: "error", error: flockMissingError() };
    }
    return { state: "error", error: r.error.message };
  }
  const exit: FlockExit = {
    status: r.status,
    signal: r.signal,
    stderr: r.stderr ?? "",
  };
  switch (classifyFlockExit(exit)) {
    case "taken":
      return { state: "free", heldBy: null };
    case "held":
      return { state: "busy", heldBy: readHolderFile(lockPath) };
    case "error":
      return {
        state: "error",
        error: lockErrorSentence(
          lockPath,
          flockErrorReason(lockPath, exit),
          lockOwnerMismatch(lockPath),
        ),
      };
  }
}

export interface LocalHold {
  /** The one lock this child actually owns. */
  readonly lockPath: string;
  /** Stable identity written beside the lock when it was acquired. */
  readonly heldBy: LeaseHolder;
  /** False after explicit release, self-release, or unexpected child exit. */
  isHeld: () => boolean;
  /**
   * Answer an ownership probe for this hold without forking `flock`.
   * `null` means this hold cannot answer (different path or no longer held).
   */
  probe: (
    lockPath: string,
  ) => { state: "busy"; heldBy: LeaseHolder } | null;
  release: () => void;
  /** Mark inbound activity (RPC / stdio pulse) for the dead-man timer. */
  noteActivity: () => void;
}

export interface ClaimLocalOpts {
  nowMs?: number;
  settleTimeoutMs?: number;
  /** Injected clock for tests. */
  now?: () => number;
  /** Injected timers for tests. */
  setIntervalFn?: typeof setInterval;
  clearIntervalFn?: typeof clearInterval;
  deadManMs?: number;
  maxHoldMs?: number;
  /** Called when dead-man or max-hold fires (after release). */
  onSelfRelease?: (reason: "dead-man" | "max-hold" | "hold-exit") => void;
}

/**
 * Non-blocking claim. On success, keeps a child flock session until
 * `release()` or dead-man / max-hold self-release.
 */
export async function claimLocal(
  lockPath: string,
  identity: { holder: string; run: string | null },
  opts: ClaimLocalOpts = {},
): Promise<
  | { status: "held"; hold: LocalHold }
  | { status: "busy"; heldBy: LeaseHolder | null }
  | { status: "error"; error: string }
> {
  const nowMs = opts.nowMs ?? (opts.now?.() ?? Date.now());
  const settleTimeoutMs = opts.settleTimeoutMs ?? 5_000;
  const now = opts.now ?? Date.now;
  const setInt = opts.setIntervalFn ?? setInterval;
  const clearInt = opts.clearIntervalFn ?? clearInterval;
  const deadMs = opts.deadManMs ?? deadManMs();
  const maxMs = opts.maxHoldMs ?? maxHoldMs();

  const dirError = ensureLockDir(lockPath);
  if (dirError !== null) return { status: "error", error: dirError };

  const holderFile = `${lockPath}.holder`;
  const run = identity.run ?? "-";
  const body = `${identity.holder}|${run}|${nowMs}`;
  const cmd = [
    `printf '%s\\n' ${shellQuoteArg(body)} > ${shellQuoteArg(holderFile)}`,
    `printf 'READY\\n'`,
    `cat`,
    `rm -f ${shellQuoteArg(holderFile)}`,
  ].join(" && ");

  let child: ChildProcess;
  try {
    child = spawn(
      "flock",
      ["-n", "-E", String(FLOCK_HELD_STATUS), "-x", lockPath, "-c", cmd],
      { stdio: ["pipe", "pipe", "pipe"] },
    );
  } catch (e) {
    const err = e as NodeJS.ErrnoException;
    if (err.code === "ENOENT") {
      return { status: "error", error: flockMissingError() };
    }
    return { status: "error", error: err.message ?? String(e) };
  }

  const settle = await settleClaimChild(child, settleTimeoutMs);
  if (settle.kind === "ready") {
    let released = false;
    let lastActivity = now();
    const heldSince = now();
    const heldBy: LeaseHolder = {
      holder: identity.holder,
      run: identity.run,
      sinceMs: nowMs,
    };

    const doRelease = (): void => {
      if (released) return;
      released = true;
      clearInt(watch);
      try {
        child.stdin?.end();
      } catch {
        /* already closed */
      }
      setTimeout(() => {
        if (!child.killed) child.kill("SIGTERM");
      }, 500).unref?.();
      try {
        unlinkSync(holderFile);
      } catch {
        /* child may have removed it */
      }
    };

    const watch = setInt(() => {
      if (released) return;
      const t = now();
      if (maxMs > 0 && t - heldSince >= maxMs) {
        doRelease();
        opts.onSelfRelease?.("max-hold");
        return;
      }
      if (t - lastActivity >= deadMs) {
        doRelease();
        opts.onSelfRelease?.("dead-man");
      }
    }, Math.min(5_000, deadMs, maxMs > 0 ? maxMs : deadMs));
    watch.unref?.();

    // A direct child failure is ownership loss even though the runner itself
    // is still alive. Surface that through the same teardown path as the two
    // timers; otherwise an in-process self probe could report a dead hold as
    // healthy until an external flock probe happened to run.
    child.once("close", () => {
      if (released) return;
      released = true;
      clearInt(watch);
      try {
        unlinkSync(holderFile);
      } catch {
        /* child may have removed it */
      }
      opts.onSelfRelease?.("hold-exit");
    });

    return {
      status: "held",
      hold: {
        lockPath,
        heldBy,
        isHeld: () => !released,
        probe: (requestedPath) => {
          if (released || requestedPath !== lockPath) return null;
          lastActivity = now();
          return { state: "busy", heldBy };
        },
        release: doRelease,
        noteActivity: () => {
          lastActivity = now();
        },
      },
    };
  }

  try {
    if (!child.killed) child.kill("SIGTERM");
  } catch {
    /* ignore */
  }

  if (settle.kind === "enoent") {
    return { status: "error", error: flockMissingError() };
  }
  if (settle.kind === "exit") {
    switch (classifyFlockExit(settle.exit)) {
      case "held":
        return { status: "busy", heldBy: readHolderFile(lockPath) };
      case "taken":
        return {
          status: "error",
          error: "flock hold exited before READY",
        };
      case "error":
        return {
          status: "error",
          error: lockErrorSentence(
            lockPath,
            flockErrorReason(lockPath, settle.exit),
            lockOwnerMismatch(lockPath),
          ),
        };
    }
  }
  if (settle.kind === "error") {
    return { status: "error", error: settle.message };
  }
  return {
    status: "error",
    error: "lease claim timed out waiting for flock hold",
  };
}

type Settle =
  | { kind: "ready" }
  | { kind: "exit"; exit: FlockExit }
  | { kind: "enoent" }
  | { kind: "error"; message: string }
  | { kind: "timeout" };

function settleClaimChild(
  child: ChildProcess,
  timeoutMs: number,
): Promise<Settle> {
  const { promise, resolve } = Promise.withResolvers<Settle>();
  let done = false;
  let stdout = "";
  let stderr = "";
  const finish = (s: Settle): void => {
    if (done) return;
    done = true;
    clearTimeout(timer);
    resolve(s);
  };

  const timer = setTimeout(() => finish({ kind: "timeout" }), timeoutMs);

  child.stdout?.setEncoding("utf8");
  child.stdout?.on("data", (chunk: string) => {
    stdout += chunk;
    if (/\bREADY\b/.test(stdout)) finish({ kind: "ready" });
  });

  // Read rather than ignore: a claim that fails before READY says why here
  // (flock's own "cannot open lock file …", or the shell's holder write).
  child.stderr?.setEncoding("utf8");
  child.stderr?.on("data", (chunk: string) => {
    stderr += chunk;
  });

  child.on("error", (e: NodeJS.ErrnoException) => {
    if (e.code === "ENOENT") finish({ kind: "enoent" });
    else finish({ kind: "error", message: e.message });
  });

  child.on("close", (code, signal) => {
    finish({ kind: "exit", exit: { status: code, signal, stderr } });
  });

  return promise;
}
