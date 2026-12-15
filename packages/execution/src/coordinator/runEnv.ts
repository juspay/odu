/**
 * The run environment: how a run's lanes get their machines.
 *
 * `orchestrate` is a SEQUENCE — serve the socket, seed the reporter, open the
 * provisioning bracket, claim, publish, start lanes. *How* a lane's machine is
 * obtained is a different axis of change entirely (an agent-held `odu ci lease`
 * holder, a `--host` pin, a pool claim with rotation and wait-in-line, and
 * whatever comes next), and juspay/odu#84 is the receipt for keeping the two
 * apart: reordering the sequence forced six unrelated activities to be
 * rewritten because they all lived in one 1000-line closure scope.
 *
 * So the claim lives here, as a free function whose OUTPUT IS A VALUE. The
 * previous shape returned `Error | null` while its real products were entries
 * written into a `Record` declared 500 lines earlier and handles pushed into an
 * array owned two stack frames up — a signature that actively misled, and the
 * reason three sites downstream needed `as string` casts to assert an invariant
 * the return type declined to carry.
 */

import type { ResolvedPools } from "./hosts";
import {
  assertLeasePools,
  hostSlotKey,
  leaseBurstSlots,
  type LeaseHandle,
  type LeaseIdentity,
  leaseLanes,
  type LeaseLanesOpts,
  settleLeaseHandoff,
} from "./lease";
import { removePlatformLease, upsertPlatformLease } from "./leaseRecord";
import type { ResolveRunnerDrv } from "./runnerFlake";

/** What one claim produced. `orchestrate` invokes this once per platform so a
 * ready lane can run while sibling platforms keep claiming. */
export type ClaimOutcome =
  | { ok: true; lanes: Record<string, string>; leases: LeaseHandle[] }
  | { ok: false; error: Error };

export type PreparedVenues =
  | {
      ok: true;
      venues: ReadonlyMap<string, PreparedVenue>;
    }
  | { ok: false; error: Error };

export interface PreparedVenue {
  /** The primary the run held at the handoff did not confirm its lock is
   *  still the run's. It is NOT released: it is the caller's machine to
   *  retire. */
  primaryLost: boolean;
  /** Optional lane leases that confirmed, in stable order. */
  bursts: LeaseHandle[];
}

export interface BurstRequest {
  platform: string;
  /** Used only to distinguish the lease holder in `odu ci hosts`. */
  label: string;
  /** Additional slots; mandatory primary capacity was already claimed. */
  limit: number;
}

export interface PlatformClaimResult {
  platform: string;
  outcome: ClaimOutcome;
}

/** Start every platform claim eagerly and publish each success before the
 * complete set settles. `Promise.all` belongs outside the per-platform
 * continuation: putting the callback after it recreates the setup barrier this
 * helper exists to remove. */
export async function claimPlatformsIndependently(
  platforms: readonly string[],
  claim: (platform: string) => Promise<ClaimOutcome>,
  onReady: (
    platform: string,
    outcome: Extract<ClaimOutcome, { ok: true }>,
  ) => void,
): Promise<PlatformClaimResult[]> {
  return await Promise.all(
    platforms.map(async (platform) => {
      const outcome = await claim(platform);
      if (outcome.ok) onReady(platform, outcome);
      return { platform, outcome };
    }),
  );
}

export interface PrepareVenuesOpts {
  /** Where each platform's primary runs: a claimed host or an agent-held one.
   *  A platform whose primary was lost before collection has none. */
  lanes: Readonly<Record<string, string>>;
  /** The primary lease the run holds for `platform` right now, or null — none
   *  to judge (agent-held, or being claimed again). Asked at the start and
   *  again at the handoff. */
  heldPrimary: (platform: string) => LeaseHandle | null;
  platforms: readonly string[];
  bursts: readonly BurstRequest[];
  pools: ResolvedPools;
  identity: LeaseIdentity;
  onLine: (msg: string, platform: string) => void;
  resolveDrvPath: ResolveRunnerDrv;
  /** Injectable because optional capacity otherwise dials ssh. */
  leaseBurst?: typeof leaseBurstSlots;
}

export interface ClaimVenuesOpts {
  repoRoot: string;
  pools: ResolvedPools;
  /** The platforms that still need a machine — NOT every active platform. An
   *  agent-held lane already has its host and is not part of this claim, which
   *  is also the scope its failure may be reported over. */
  platforms: readonly string[];
  /** Optional wider preflight set. The coordinator claims one platform at a
   * time so a ready lane can start immediately, but shared-host legality is a
   * property of the complete run and must be checked before either claim. */
  validatePlatforms?: readonly string[];
  identity: LeaseIdentity;
  noWait: boolean;
  runLabel: string;
  onLine: (msg: string, platform: string) => void;
  resolveDrvPath: ResolveRunnerDrv;
  /** Injected by the unit test in place of a real ssh claim. */
  claim?: LeaseLanesOpts["claim"];
}

/** Run one lease-file bookkeeping write, and never let it decide the claim's
 *  fate. These rows are OBSERVABILITY — they tell `odu ci hosts` in another
 *  process that this run is queueing — while the claim's result is a real ssh
 *  lease on a real machine.
 *
 *  Load-bearing because `writeLeaseRecord` does uncaught `mkdirSync` /
 *  `writeFileSync` / `renameSync`, and the clear-out below runs in a `finally`:
 *  a throw there REPLACES the value the `try` already produced. So a disk that
 *  filled up between the claim succeeding and its row being cleared would
 *  discard a successful `ClaimOutcome`, reject out of a function documented not
 *  to throw, and strand the leases it had just taken — `orchestrate` never
 *  reaches the merge into `acquiredLeases`, so nothing left can release them.
 *  A stale row in an inventory file is a far smaller problem than an orphaned
 *  remote flock, so it is the one that loses. Narrated, never silent. */
function bookkeep(what: string, write: () => void, warn: Warn): void {
  try {
    write();
  } catch (err) {
    warn(`odu: lease bookkeeping (${what}) failed: ${String(err)}`);
  }
}

type Warn = (msg: string) => void;

/** Hold the observable "waiting" rows in `.ci/odu-lease.json` for exactly the
 *  duration of `fn`, so the cross-process inventory (`odu ci hosts`) and this
 *  run's own claim cannot disagree about whether it is still waiting. One
 *  scope, one `finally` — not two clear-out paths kept in step by memory. */
async function withWaitingRecords<T>(
  repoRoot: string,
  platforms: readonly string[],
  runLabel: string,
  warn: Warn,
  fn: () => Promise<T>,
): Promise<T> {
  for (const platform of platforms) {
    bookkeep(
      `mark ${platform} waiting`,
      () =>
        upsertPlatformLease(repoRoot, platform, {
          host: null,
          holderPid: process.pid,
          since: Date.now(),
          state: "waiting",
          waitingBehind: null,
          run: runLabel,
        }),
      warn,
    );
  }
  try {
    return await fn();
  } finally {
    // Drop run-owned waiting records (this pid). Agent-held platforms were
    // never in `platforms`, so their records stay.
    for (const platform of platforms) {
      bookkeep(
        `clear ${platform}`,
        () => removePlatformLease(repoRoot, platform),
        warn,
      );
    }
  }
}

/**
 * Claim a venue for every platform that still needs one.
 *
 * Returns the failure rather than throwing it. By the time this runs the run
 * already has a socket, an ordinal and a fan-in state that observers are
 * reading, so a failure to get a machine is a fact ABOUT this run — it belongs
 * in the run's own state (a red `_ci-setup`, a durable record, a verdict)
 * rather than in an exception that unwinds past all three and leaves every
 * reader with a socket that simply vanished.
 */
export async function claimVenues(
  opts: ClaimVenuesOpts,
): Promise<ClaimOutcome> {
  if (opts.platforms.length === 0) {
    return { ok: true, lanes: {}, leases: [] };
  }
  const asError = (err: unknown): Error =>
    err instanceof Error ? err : new Error(String(err));
  // The lane narration sink doubles as the warning sink; a bookkeeping failure
  // is a run-level fact, not one platform's, so it carries no platform.
  const warn: Warn = (msg) => opts.onLine?.(msg, opts.platforms[0] ?? "");
  try {
    assertLeasePools(opts.pools, opts.validatePlatforms ?? opts.platforms);
    return await withWaitingRecords(
      opts.repoRoot,
      opts.platforms,
      opts.runLabel,
      warn,
      async (): Promise<ClaimOutcome> => {
        try {
          const claimed = await leaseLanes({
            pools: opts.pools,
            platforms: opts.platforms,
            identity: opts.identity,
            noWait: opts.noWait,
            onLine: opts.onLine,
            resolveDrvPath: opts.resolveDrvPath,
            ...(opts.claim === undefined ? {} : { claim: opts.claim }),
          });
          return { ok: true, lanes: claimed.lanes, leases: claimed.leases };
        } catch (err) {
          return { ok: false, error: asError(err) };
        }
      },
    );
  } catch (err) {
    // The contract in this function's doc, made true rather than merely stated.
    // `bookkeep` already stops the expected escape route, so reaching here means
    // something genuinely unforeseen threw — and the caller has a socket, an
    // ordinal and a published state that an exception would unwind straight
    // past. It gets a value it can terminalize, like every other failure.
    return { ok: false, error: asError(err) };
  }
}

/** Who holds a platform's extra machines: the run's holder, under the run
 *  label suffixed with the sharded roots they serve — so a holder line on a
 *  machine says which recipes took it. One spelling, shared by the startup
 *  collection and every replacement for a lost extra. */
export function burstIdentity(
  identity: LeaseIdentity,
  label: string,
): LeaseIdentity {
  return {
    holder: identity.holder,
    run: `${identity.run ?? "run"}:${label}`,
  };
}

/**
 * Collect each platform's optional capacity, and judge what the run holds
 * before the caller freezes TOTAL over it.
 *
 * Optional shard slots are allowed to bootstrap in parallel across platforms.
 * Only after every bootstrap has finished is every lease rechecked: that is
 * the ownership handoff where a framework may safely freeze TOTAL. This
 * function owns only the optional candidates it acquires. Primary leases
 * remain the caller's throughout, so their primary lanes may execute while
 * cold optional capacity is still bootstrapping — and a primary that does not
 * confirm is reported (`primaryLost`), never released or replaced here: it is
 * a lost machine, and what that costs is the caller's to decide.
 *
 * The primary judged is the one the caller holds AT THE HANDOFF
 * (`heldPrimary`, asked then), not the one it held when collection began: a
 * platform whose primary was replaced meanwhile is judged by the machine it
 * runs on now, never by the handle it gave back.
 */
export async function prepareVenues(
  opts: PrepareVenuesOpts,
): Promise<PreparedVenues> {
  const lanes = { ...opts.lanes };
  const burst = opts.leaseBurst ?? leaseBurstSlots;
  const requests = new Map(opts.bursts.map((request) => [request.platform, request]));

  const attempts = await Promise.allSettled(
    opts.platforms.map(async (platform) => {
      const request = requests.get(platform);
      if (request === undefined) return { platform, extras: [] };
      // A platform whose primary was lost before collection began has no
      // host here, and still collects: the first machine it gets will take
      // the primary's place.
      const primaryHost = lanes[platform];
      const primary = opts.heldPrimary(platform);
      const extras = await burst({
        platform,
        pool: opts.pools.hosts[platform] ?? [],
        identity: burstIdentity(opts.identity, request.label),
        limit: request.limit,
        ...(primary === null
          ? {}
          : { exclude: new Set([hostSlotKey(primary.host, primary.slot ?? 0)]) }),
        ...(primaryHost === undefined
          ? {}
          : { occupiedHosts: new Set([primaryHost]) }),
        onLine: (line) => opts.onLine(line, platform),
        resolveDrvPath: opts.resolveDrvPath,
      });
      return { platform, extras };
    }),
  );

  const candidates = attempts.flatMap((attempt) =>
    attempt.status === "fulfilled" ? [attempt.value] : [],
  );
  const failed = attempts.find(
    (attempt): attempt is PromiseRejectedResult => attempt.status === "rejected",
  );
  if (failed !== undefined) {
    const all = new Set<LeaseHandle>(
      candidates.flatMap(({ extras }) => extras),
    );
    for (const lease of all) lease.release();
    return {
      ok: false,
      error:
        failed.reason instanceof Error
          ? failed.reason
          : new Error(String(failed.reason)),
    };
  }

  const handoffs = await Promise.all(
    candidates.map(async ({ platform, extras }) => ({
      platform,
      handoff: await settleLeaseHandoff(opts.heldPrimary(platform), extras),
    })),
  );
  return {
    ok: true,
    venues: new Map(
      handoffs.map(({ platform, handoff }) => [
        platform,
        {
          primaryLost: handoff.primaryLost,
          bursts: requests.has(platform) ? handoff.extras : [],
        },
      ]),
    ),
  };
}
