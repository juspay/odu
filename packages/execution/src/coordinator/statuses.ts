/**
 * GitHub commit statuses — byte-compatible with what justci posted, so
 * kolu's branch protection is satisfied without touching its required
 * contexts (decomposed from live API data on merged PRs):
 *
 *   context      ci::<recipe>@<platform>     (setup: _ci-setup@<platform>)
 *   description  Running: <log> | Succeeded (<dur>): <log> | Failed (<dur>): <log>
 *   log path     .ci/<sha7>/<platform>/<context-prefix>.log
 *   target_url   never set
 *
 * `Errored (<dur>): <log>` (GitHub state `error`) is odu's own addition for
 * infrastructure death — justci's wording for that case was never observed
 * in the wild, so this is a decision, not parity.
 *
 * The CONTEXTS stay justci-compatible. The DESCRIPTION carries one addition:
 * every description odu posts ends with a run tag, ` [<r>.<a>.<n>]` — `r` the
 * random tail of the run id, `a` the attempt on that context (a new one begins
 * at each `pending`), `n` the payloads this run has had for the context. The
 * text before the tag is shortened to fit GitHub's 140 characters; the tag
 * never is.
 *
 * WHY THE TAG: two machines can run one commit, and the only thing they share
 * is GitHub's list of statuses for it — append-only, newest first, every entry
 * an id that rises with arrival, the highest id per context the one GitHub
 * shows. There is no "post only if nothing newer". So the order is read from
 * the list, never from a clock or a timer:
 *
 *   - An attempt's POSITION is the lowest id among its tagged entries; an
 *     untagged entry (an older odu, anything else) is an attempt of its own.
 *     The NEWEST attempt has the highest position, and its LATEST entry is its
 *     highest `n`.
 *   - R1. A `pending` is an attempt's first word and is posted without a read.
 *   - R2. Before a RESULT the poster reads the list, and drops the result when
 *     its attempt is not the newest: a later attempt reports this lane.
 *   - R3. After any read, every context this poster posted to whose newest
 *     attempt's latest entry is a result and is not on top gets a byte-for-byte
 *     copy of that entry, and the poster reads again until the top is right.
 *   - R4. A read that fails, or cannot reach the end of the list, means no
 *     result post: the context stays owed with the reason, and a result posted
 *     whose check read failed stays owed too.
 *
 * What this cannot close: a poster that dies or loses GitHub between its post
 * and its repair can leave an older result on top, and a machine on an older
 * odu follows none of this. Nothing here waits to paper over either.
 *
 * Posts go through the {@link Forge} port over `gh api` (the `$ODU_GH_BIN`
 * override is baked to the pinned gh in the nix wrapper) from the coordinator
 * only — lane hosts never see credentials. Posting is diff-driven off the
 * fan-in state. Debounce and backoff are delivery timing only: a failed send is
 * retried with exponential backoff for the life of the run, and the forge kills
 * the `gh` child after a timeout so one hung TCP can't wedge the post queue.
 */

import { logPathFor } from "@odu/run-client/nodeId";
import {
  type GithubState,
  type NodeStatus,
  type OwedStatus,
  type PostingHealth,
  EMPTY_POSTING,
  STATUS_META,
} from "@odu/run-client/surface";
import { formatGoDuration } from "../common/duration";
import {
  DEFAULT_GH_TIMEOUT_MS,
  type Forge,
  type ForgeOutcome,
  type ForgeResult,
  type RemoteStatus,
  type StatusPayload,
} from "../common/forge";
import { projectUnposted, type UnpostedEntry } from "@odu/run-history/legacy/record";
import { holds, parseTag, rule, withTag } from "./statusOrder";

export type { GithubState, OwedStatus, PostingHealth, UnpostedEntry };

/** Default debounce: rapid pending→failed→pending flips collapse to latest. */
export const DEFAULT_DEBOUNCE_MS = 1_500;
/** First backoff after a failed send; doubles per attempt, capped. */
export const DEFAULT_BACKOFF_BASE_MS = 5_000;
export const DEFAULT_BACKOFF_CAP_MS = 60_000;

/** The status to post for a node transition; `null` = nothing to post
 *  (pending resets and skips post nothing — a skipped required context stays
 *  absent and correctly blocks the merge, as observed under justci). */
export function statusFor(
  nodeId: string,
  status: NodeStatus,
  durationMs: number | null,
  sha7: string,
): StatusPayload | null {
  // The state + the post/no-post decision come from the shared projection;
  // only the justci wording (with duration) is assembled locally.
  const state = STATUS_META[status].github;
  if (state === null) return null;
  const log = logPathFor(sha7, nodeId);
  const dur = formatGoDuration(durationMs ?? 0);
  // justci wording for posts that fire — keyed by status so a new NodeStatus
  // is one table row, not another nest of ternaries.
  const descriptions: Partial<
    Record<NodeStatus, (d: string, l: string) => string>
  > = {
    running: (_d, l) => `Running: ${l}`,
    ok: (d, l) => `Succeeded (${d}): ${l}`,
    failed: (d, l) => `Failed (${d}): ${l}`,
    cancelled: (d, l) => `Cancelled (${d}): ${l}`,
    errored: (d, l) => `Errored (${d}): ${l}`,
  };
  const format = descriptions[status];
  if (format === undefined) {
    // Defensive: github non-null should only land for statuses in the table.
    return { state, context: nodeId, description: `${status}: ${log}` };
  }
  return {
    state,
    context: nodeId,
    description: format(dur, log),
  };
}

/**
 * Interrupt/error status wording — the one projector for cancel/SIGINT/idle
 * `error` posts so descriptions never bypass the statuses surface (Lowy #11).
 */
export function interruptStatus(
  context: string,
  reason: string,
  sha7: string,
): StatusPayload {
  return {
    state: "error",
    context,
    description: `Errored (${reason}): ${logPathFor(sha7, context)}`,
  };
}

export interface StatusPosterOptions {
  owner: string;
  repo: string;
  sha: string;
  enabled: boolean;
  /** The `r` of every tag this poster writes: the random tail of the run id. */
  runTag: string;
  onLine: (line: string) => void;
  /** Fired whenever posting health changes (owed set / last error / attempts). */
  onHealth?: (health: PostingHealth) => void;
  /** WHERE statuses are posted. The coordinator constructs the one `ghForge`
   *  here; a suite hands in a fake, which is why the poster has no `gh` of its
   *  own. */
  forge: Forge;
  debounceMs?: number;
  timeoutMs?: number;
  backoffBaseMs?: number;
  backoffCapMs?: number;
}

/** Why the last try at what a context owes failed, and how many tries failed. */
interface Failure {
  reason: string;
  attempts: number;
}

/**
 * WHAT ONE CONTEXT STILL OWES, as a value that says its kind. `health`, the
 * reason text and the retry each read the kind rather than a pair of flags.
 */
type Owed =
  /** A payload this run accepted and has not had acknowledged — not sent yet,
   *  or sent and refused. */
  | { kind: "post"; payload: StatusPayload; failure?: Failure }
  /** This run's result was acknowledged, and no read since has held it. */
  | { kind: "check"; payload: StatusPayload; failure?: Failure }
  /** A later run's result sits under an older one. `copy` is the copy last
   *  acknowledged, and `after` the highest id read before it was sent: only an
   *  entry above that proves the copy landed. */
  | {
      kind: "repair";
      copy?: { payload: StatusPayload; after: number | undefined };
      failure?: Failure;
    };

/** The words a failure is owed with, by what is owed. */
function reasonFor(kind: Owed["kind"], detail: string): string {
  switch (kind) {
    case "post":
      return detail;
    case "check":
      return `posted; could not confirm no later run reports this lane: ${detail}`;
    case "repair":
      return `a later run's result sits under an older one and odu could not put it back: ${detail}`;
  }
}

/** Per-context posting state. */
interface ContextPost {
  /** Payloads {@link StatusPoster.post} was handed for this context — `n`. */
  handed: number;
  /** The attempt the latest payload belongs to — `a`. */
  attempt: number;
  owed?: Owed;
  /** This run's latest standing word on the context: its last acknowledged
   *  post, or nothing once a later attempt took the context over. */
  lastWord?: StatusPayload;
  /** True once anything was sent here: the contexts a repair looks after. */
  sent: boolean;
  /** Set when a wake fires (debounce, backoff) or `finalize` asks: the next
   *  flush handles this context. */
  due: boolean;
  /** Single wake timer: debounce before first send, or backoff after failure. */
  wake?: ReturnType<typeof setTimeout>;
}

type PosterPhase = "open" | "finalizing" | "closed";

/** Why a flush could not finish its reading of the list. */
type Unfinished = { ok: true } | { ok: false; detail: string };

export class StatusPoster {
  private readonly posts = new Map<string, ContextPost>();
  /** Every entry of GitHub's list read so far, by context. The list is
   *  append-only, so a read asks only for what is newer than `highestId`. */
  private readonly listed = new Map<string, RemoteStatus[]>();
  private highestId: number | undefined;
  private queue: Promise<void> = Promise.resolve();
  private phase: PosterPhase = "open";
  /** `finalize`'s one attempt per owed thing. */
  private readonly finalAttempts = new Set<string>();

  constructor(private readonly opts: StatusPosterOptions) {}

  private currentPhase(): PosterPhase {
    return this.phase;
  }

  private entry(context: string): ContextPost {
    let post = this.posts.get(context);
    if (post === undefined) {
      post = { handed: 0, attempt: 0, sent: false, due: false };
      this.posts.set(context, post);
    }
    return post;
  }

  private clearWake(post: ContextPost): void {
    if (post.wake !== undefined) {
      clearTimeout(post.wake);
      post.wake = undefined;
    }
  }

  /** Owed on the surface: a payload not yet acknowledged, or anything whose
   *  last try failed. A check or a repair still in hand is not yet debt. */
  private shown(owed: Owed | undefined): owed is Owed {
    return owed !== undefined && (owed.kind === "post" || owed.failure !== undefined);
  }

  /** Current posting health for the live surface. */
  health(): PostingHealth {
    if (!this.opts.enabled) return EMPTY_POSTING;
    const owed: OwedStatus[] = [];
    for (const [context, post] of this.posts) {
      if (!this.shown(post.owed)) continue;
      owed.push({
        context,
        lastError: post.owed.failure?.reason ?? null,
        attempts: post.owed.failure?.attempts ?? 0,
      });
    }
    return { owed };
  }

  /** Durable form of still-unconfirmed contexts (empty when healthy). */
  unposted(): UnpostedEntry[] {
    return projectUnposted(this.health().owed);
  }

  /** Accept the next payload for a context: tag it, and send it after the
   *  debounce (at once during {@link finalize}). A `pending` begins a new
   *  attempt; the first payload is attempt 1 whatever its state. */
  post(payload: StatusPayload): void {
    if (!this.opts.enabled || this.phase === "closed") return;
    const post = this.entry(payload.context);
    post.handed += 1;
    if (post.handed === 1) post.attempt = 1;
    else if (payload.state === "pending") post.attempt += 1;
    const tagged = withTag(payload, {
      run: this.opts.runTag,
      attempt: post.attempt,
      seq: post.handed,
    });
    post.owed = { kind: "post", payload: tagged };
    this.emitHealth();
    if (this.phase === "finalizing") {
      this.clearWake(post);
      this.finalAttempts.add(finalMark(payload.context, post.owed));
      post.due = true;
      this.enqueue();
      return;
    }
    this.scheduleDebounce(post);
  }

  /**
   * Contexts whose latest word from this run is still `pending` — the
   * interrupt finalizer's worklist for posting `error`. A context a later
   * attempt took over has no word from this run.
   */
  pendingContexts(): string[] {
    if (!this.opts.enabled) return [];
    const out: string[] = [];
    for (const [context, post] of this.posts) {
      const latest = post.owed?.kind === "post" ? post.owed.payload : post.lastWord;
      if (latest?.state === "pending") out.push(context);
    }
    return out;
  }

  /**
   * Flush debounced posts, cancel backoff, make one final attempt at everything
   * owed (including posts that arrive mid-drain), read the list once more to
   * repair what a later run left under an older result, then stop. Returns the
   * contexts still owed.
   */
  async finalize(): Promise<UnpostedEntry[]> {
    if (!this.opts.enabled) return [];
    this.phase = "finalizing";
    for (const post of this.posts.values()) this.clearWake(post);
    for (;;) {
      let marked = false;
      for (const [context, post] of this.posts) {
        if (post.owed === undefined) continue;
        const mark = finalMark(context, post.owed);
        if (this.finalAttempts.has(mark)) continue;
        this.finalAttempts.add(mark);
        post.due = true;
        marked = true;
      }
      if (marked) this.enqueue();
      const q = this.queue;
      await q;
      if (this.queue !== q) continue;
      if (!marked) break;
    }
    // The last read: a superseded run's result may have landed on top after
    // this run's own check, and this is the newest run's chance to repair it.
    // A read that fails here adds no debt: every lane this run owes nothing
    // for was read back once already.
    if ([...this.posts.values()].some((post) => post.sent)) {
      this.queue = this.queue.then(async () => {
        const read = await this.read();
        if (read.ok) await this.repair(new Set());
      });
      await this.queue;
    }
    this.phase = "closed";
    for (const post of this.posts.values()) this.clearWake(post);
    return this.unposted();
  }

  /** Wait for the post queue to drain (call before process exit). Prefer
   *  {@link finalize} when ending a run so owed posts get a last attempt. */
  settle(): Promise<void> {
    return this.queue;
  }

  private scheduleDebounce(post: ContextPost): void {
    this.clearWake(post);
    const ms = this.opts.debounceMs ?? DEFAULT_DEBOUNCE_MS;
    if (ms <= 0) {
      post.due = true;
      this.enqueue();
      return;
    }
    this.arm(post, ms);
  }

  /** One wake for one context: when it fires, the context is due. */
  private arm(post: ContextPost, ms: number): void {
    const t = setTimeout(() => {
      post.wake = undefined;
      if (this.phase !== "open") return;
      post.due = true;
      this.enqueue();
    }, ms);
    t.unref?.();
    post.wake = t;
  }

  /** A follow-up for a context whose payload moved while a send was out. */
  private ensureWake(post: ContextPost): void {
    if (post.wake !== undefined) return;
    const phase = this.currentPhase();
    if (phase === "closed") return;
    if (phase === "finalizing") {
      post.due = true;
      this.enqueue();
    } else this.scheduleDebounce(post);
  }

  private enqueue(): void {
    this.queue = this.queue.then(() => this.flush());
  }

  /**
   * Handle every context that is due, in one pass, and leave each with an
   * outcome — sent, dropped, or failed with a reason and on the backoff. The
   * `pending`s go first, without a read; then ONE read serves every result and
   * every check or repair due now, the repairs it shows, each result posted or
   * dropped, and one more read checks what was posted.
   */
  private async flush(): Promise<void> {
    if (this.currentPhase() === "closed") return;
    const due: [string, ContextPost][] = [];
    for (const [context, post] of this.posts) {
      if (!post.due) continue;
      post.due = false;
      due.push([context, post]);
    }
    if (due.length === 0) return;
    // What each context owed when this flush began. A payload `post()` hands
    // over while this flush is out arms a flush of its own, so it is left to
    // that one rather than handled twice.
    const began = new Map(due.map(([context, post]) => [context, post.owed]));

    for (const [context, post] of due) {
      const owed = post.owed;
      if (owed?.kind === "post" && owed.payload.state === "pending") {
        await this.deliver(context, post, owed.payload);
      }
    }
    if (this.currentPhase() === "closed") return;
    const results = due.filter(
      ([context, post]) =>
        post.owed?.kind === "post" &&
        post.owed === began.get(context) &&
        post.owed.payload.state !== "pending",
    );
    const subjects = new Set(
      due
        .filter(([, post]) => post.owed?.kind === "check" || post.owed?.kind === "repair")
        .map(([context]) => context),
    );
    if (results.length === 0 && subjects.size === 0) return;

    const read = await this.read();
    if (!read.ok) {
      for (const [context, post] of results) {
        this.fail(context, post, `could not read GitHub's statuses: ${read.error}`);
      }
      for (const context of subjects) {
        const post = this.posts.get(context);
        if (post !== undefined) this.fail(context, post, read.error);
      }
      return;
    }
    const repaired = await this.repair(subjects);
    if (!repaired.ok) {
      // R4: a list this flush could not finish reading decides no result.
      for (const [context, post] of results) {
        this.fail(context, post, `could not read GitHub's statuses: ${repaired.detail}`);
      }
      return;
    }

    const posted = new Set<string>();
    for (const [context, post] of results) {
      const owed = post.owed;
      if (owed?.kind !== "post") continue;
      const { newer } = rule(context, this.listed.get(context) ?? [], parseTag(owed.payload.description));
      if (newer !== null) {
        // A later attempt reports this lane: not owed, and not this run's word.
        this.opts.onLine(
          `[odu] ${context}: not posting ${owed.payload.state} — a later attempt (${newer}) reports this lane`,
        );
        post.owed = undefined;
        post.lastWord = undefined;
        this.clearWake(post);
        this.emitHealth();
        continue;
      }
      if (await this.deliver(context, post, owed.payload)) posted.add(context);
    }
    if (posted.size === 0 || this.currentPhase() === "closed") return;
    const check = await this.read();
    if (!check.ok) {
      for (const context of posted) {
        const post = this.posts.get(context);
        if (post !== undefined) this.fail(context, post, check.error);
      }
      return;
    }
    await this.repair(posted);
  }

  /**
   * After a read: settle every check and repair the read can speak for, and
   * put the newest attempt's latest result back on top wherever something
   * else is there — then read again, until a read shows every top right.
   *
   * A read speaks for a context only when it HOLDS this run's last post there:
   * its result by its exact tag, a copy as an entry above the highest id read
   * before it was sent. A read that does not is "cannot find out" for the
   * context — owed, on the backoff, and no second copy. `subjects` are the
   * contexts this flush answers for, and every one of them leaves with an
   * outcome; any other context is only tidied when the read can speak for it.
   */
  private async repair(subjects: Set<string>): Promise<Unfinished> {
    for (;;) {
      const copies: [string, ContextPost, StatusPayload][] = [];
      for (const [context, post] of this.posts) {
        const owed = post.owed;
        if (!post.sent || owed?.kind === "post") continue;
        const entries = this.listed.get(context) ?? [];
        const unheld =
          (owed?.kind === "check" && !holds(entries, owed.payload)) ||
          (owed?.kind === "repair" &&
            owed.copy !== undefined &&
            !holds(entries, owed.copy.payload, owed.copy.after));
        if (unheld) {
          if (subjects.has(context)) {
            subjects.delete(context);
            this.fail(context, post, "the list does not show it yet");
          }
          continue;
        }
        const { copy } = rule(context, entries, null);
        if (copy === null) {
          if (owed !== undefined) {
            post.owed = undefined;
            this.clearWake(post);
          }
          subjects.delete(context);
          continue;
        }
        copies.push([context, post, copy]);
      }
      if (copies.length === 0) {
        this.emitHealth();
        return { ok: true };
      }
      let failed: string | undefined;
      for (const [context, post, copy] of copies) {
        this.opts.onLine(`[odu] ${context}: putting the newest attempt's ${copy.state} back on top`);
        const after = this.highestId;
        post.sent = true;
        if (post.owed?.kind !== "repair") post.owed = { kind: "repair" };
        subjects.add(context);
        const result = await this.send(copy);
        if (!result.ok) {
          failed = `putting ${context}'s newest result back failed: ${result.error.trim()}`;
          subjects.delete(context);
          this.fail(context, post, result.error);
          continue;
        }
        post.owed = { kind: "repair", copy: { payload: copy, after } };
      }
      if (failed !== undefined) {
        for (const context of subjects) {
          const post = this.posts.get(context);
          if (post !== undefined && post.owed !== undefined) this.fail(context, post, failed);
        }
        return { ok: false, detail: failed };
      }
      const again = await this.read();
      if (!again.ok) {
        for (const context of subjects) {
          const post = this.posts.get(context);
          if (post !== undefined && post.owed !== undefined) this.fail(context, post, again.error);
        }
        return { ok: false, detail: again.error.trim() };
      }
    }
  }

  /** Post one payload this run accepted. True when GitHub acknowledged it. */
  private async deliver(
    context: string,
    post: ContextPost,
    payload: StatusPayload,
  ): Promise<boolean> {
    post.sent = true;
    const owedAtSend = post.owed;
    const result = await this.send(payload);
    // Recorded before the phase check: a status that reached GitHub as the
    // poster closed is still on GitHub.
    if (result.ok) post.lastWord = payload;
    const moved = post.owed !== owedAtSend;
    if (result.ok && !moved) {
      post.owed = payload.state === "pending" ? undefined : { kind: "check", payload };
      this.clearWake(post);
    }
    if (this.currentPhase() === "closed") return result.ok;
    if (result.ok) {
      if (moved) this.ensureWake(post);
      this.emitHealth();
      return true;
    }
    // A failure about a payload that has since been replaced is not debt.
    if (moved) this.ensureWake(post);
    else this.fail(context, post, result.error);
    return false;
  }

  /** Record a failed try at what `post` owes, worded by its kind, and retry on
   *  the backoff while the run is open. During `finalize` there is no retry:
   *  what is still owed becomes debt. */
  private fail(context: string, post: ContextPost, detail: string): void {
    const owed = post.owed;
    if (owed === undefined) return;
    const attempts = (owed.failure?.attempts ?? 0) + 1;
    owed.failure = { reason: reasonFor(owed.kind, detail.trim()), attempts };
    this.opts.onLine(
      owed.kind === "post"
        ? `[odu] status post failed for ${context} (attempt ${attempts}): ${owed.failure.reason}`
        : `[odu] status for ${context} still owed (attempt ${attempts}): ${owed.failure.reason}`,
    );
    this.emitHealth();
    if (this.currentPhase() !== "open") return;
    const base = this.opts.backoffBaseMs ?? DEFAULT_BACKOFF_BASE_MS;
    const cap = this.opts.backoffCapMs ?? DEFAULT_BACKOFF_CAP_MS;
    this.clearWake(post);
    this.arm(post, Math.min(base * 2 ** (attempts - 1), cap));
  }

  /** Bring {@link listed} up to date with GitHub: only the entries newer than
   *  the highest id already read. */
  private async read(): Promise<ForgeResult> {
    const timeoutMs = this.opts.timeoutMs ?? DEFAULT_GH_TIMEOUT_MS;
    const listed = await withTimeout(
      this.opts.forge.listStatuses({
        owner: this.opts.owner,
        repo: this.opts.repo,
        sha: this.opts.sha,
        ...(this.highestId === undefined ? {} : { newerThan: this.highestId }),
      }),
      timeoutMs,
      `gh timed out after ${timeoutMs}ms`,
    );
    if (!listed.ok) {
      this.opts.onLine(`[odu] could not read GitHub's statuses: ${listed.error.trim()}`);
      return listed;
    }
    for (const entry of listed.value) {
      if (this.highestId !== undefined && entry.id <= this.highestId) continue;
      const entries = this.listed.get(entry.context);
      if (entries === undefined) this.listed.set(entry.context, [entry]);
      else entries.push(entry);
    }
    for (const entry of listed.value) {
      if (this.highestId === undefined || entry.id > this.highestId) this.highestId = entry.id;
    }
    return { ok: true };
  }

  private emitHealth(): void {
    this.opts.onHealth?.(this.health());
  }

  /**
   * One send, through the forge. The forge owns the KILL — its `ghForge` bound
   * has the timeout, and a poster-configured number must not shorten a child
   * some other caller handed it. This race stays only as a guard against a fake
   * that never answers (`$ODU_GH_BIN` in a suite), so one stuck promise cannot
   * wedge the serialized queue.
   */
  private send(payload: StatusPayload): Promise<ForgeResult> {
    const timeoutMs = this.opts.timeoutMs ?? DEFAULT_GH_TIMEOUT_MS;
    return withTimeout(
      this.opts.forge.postStatus({
        owner: this.opts.owner,
        repo: this.opts.repo,
        sha: this.opts.sha,
        payload,
      }),
      timeoutMs,
      `gh timed out after ${timeoutMs}ms`,
    );
  }
}

/** `finalize`'s key for one owed thing: a payload by its tagged text, a check
 *  of one, or a repair. */
function finalMark(context: string, owed: Owed): string {
  return `${context}\0${owed.kind}\0${owed.kind === "repair" ? "" : owed.payload.description}`;
}

/** Race a promise against a timeout; does not cancel the underlying work. */
function withTimeout<T extends ForgeResult | ForgeOutcome<unknown>>(
  attempt: Promise<T>,
  timeoutMs: number,
  error: string,
): Promise<T | { ok: false; error: string }> {
  return new Promise((resolve) => {
    let settled = false;
    const done = (r: T | { ok: false; error: string }): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(r);
    };
    const timer = setTimeout(() => {
      done({ ok: false, error });
    }, timeoutMs);
    timer.unref?.();
    void attempt.then(
      (r) => done(r),
      (err: unknown) =>
        done({
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        }),
    );
  });
}

/** Parse `git remote get-url origin` output into {owner, repo} for the
 *  statuses API; understands https and ssh GitHub remotes. */
export function parseGithubRemote(
  url: string,
): { owner: string; repo: string } | null {
  const match =
    /github\.com[/:]([^/]+)\/([^/]+?)(?:\.git)?$/.exec(url.trim()) ?? null;
  if (match === null) return null;
  const [, owner, repo] = match;
  if (owner === undefined || repo === undefined) return null;
  return { owner, repo };
}

/** Format a parsed GitHub remote as its `owner/repo` slug — the durable run
 *  record's repo identity. */
export function repoSlug(gh: { owner: string; repo: string }): string {
  return `${gh.owner}/${gh.repo}`;
}

/** Normalize a GitHub remote to the anonymous-https form lane hosts fetch
 *  from (they have no GitHub ssh identity — the repo being public is what
 *  makes remote lanes work). */
export function fetchUrlFor(url: string): string {
  const gh = parseGithubRemote(url);
  if (gh === null) return url.trim();
  return `https://github.com/${gh.owner}/${gh.repo}`;
}

/** Shared "N statuses never reached GitHub" note for verdict lines. */


/** Structural equality for posting health — avoids JSON.stringify on the hot path. */
export function postingEqual(
  a: PostingHealth | undefined | null,
  b: PostingHealth,
): boolean {
  const left = a ?? EMPTY_POSTING;
  if (left.owed.length !== b.owed.length) return false;
  for (let i = 0; i < left.owed.length; i++) {
    const x = left.owed[i];
    const y = b.owed[i];
    if (x === undefined || y === undefined) return false;
    if (
      x.context !== y.context ||
      x.attempts !== y.attempts ||
      x.lastError !== y.lastError
    ) {
      return false;
    }
  }
  return true;
}
