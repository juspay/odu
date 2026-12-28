/**
 * `@odu/service-client/surface` — `oduServiceSurface`, the typed contract the
 * singleton odu web service serves on `http://127.0.0.1:18440`, and the whole
 * vocabulary its three faces speak.
 *
 * The coordinator's own surface (`@odu/run-client/surface`) is about ONE run:
 * it is served on a checkout's `.ci/odu.sock`, it exists only while that run
 * does, and everything it says is about the pipeline in front of it. This
 * surface is about EVERY run — the ones still going, the ones that finished
 * last week, the ones started from a checkout that has since been deleted —
 * because the question the web face exists to answer ("what is my CI doing,
 * across all my repositories") is not a question any one coordinator can be
 * asked.
 *
 *   service.cells.service      — who is serving, which build, and is it ready
 *   service.collections.runs   — the board: every registered run, one row each
 *   service.collections.logTails — one attempt's live tail, addressed by log key
 *   service.streams.nodes      — one run's DAG and environment: snapshot, then
 *                                updates
 *   service.streams.checkout   — one checkout, whole: the run it stands for,
 *                                that run's work, and what ran before
 *   service.run.start          — start a run, addressed by an explicit checkout
 *   service.run.wait           — bounded, resumable attention on one run
 *   service.run.read           — the same answer, without waiting
 *   service.run.list           — the board, filtered, in one call
 *   service.run.retry          — live attempt or linked replay; odu decides which
 *   service.run.cancel         — explicit run / node / lane scope
 *   service.log.read           — one attempt's bytes, by offset — and, with
 *                                `waitMs`, the follow
 *   service.catalog.import     — bring a checkout's legacy records in
 *   service.catalog.prune      — expire finished runs past the window
 *   service.pipeline.read      — the resolved DAG a checkout declares
 *   service.venue.probe        — the machines, and the holds on them
 *   service.venue.hold         — take a venue across runs
 *   service.venue.release      — drop one
 *   service.protect.apply      — required status checks on a branch
 *
 * **...and the cache's verbs are NOT here any more.** A bucket is a row of this
 * board, served by its own surface (`@odu/cache/surface`) beside this one, so
 * `cache_bucket_create` and its neighbours are the cache's verbs rather than
 * this contract's. The cut is the point: the cache owns its contract, its
 * refusals and its URLs, and this file stops spelling a bucket at all.
 *
 * **AND THE VERSION HERE COVERS ONLY THIS SURFACE.** {@link CI_CONTRACT_VERSION}
 * versions the runs; the cache, the door and the tunnel each version their own
 * surface beside it, and the host versions its own verbs and the admission
 * cell ({@link HOST_CONTRACT_VERSION}). One number for the whole composed wire
 * meant a change to the cache refused kolu, which reads nothing but the runs.
 *
 * **Every public command is one of these.** Not most of them: the inventory is
 * the contract. A capability odu offers a person that has no operation here
 * would be a capability the browser and an agent cannot reach, and — worse —
 * one whose implementation lives in whichever face happened to grow it. That
 * is not a hypothetical; it is where `odu ci status`, `odu ci hosts` and
 * `odu ci history import` each held an authority of their own, and each of them
 * held a DIFFERENT one.
 *
 * **Three faces, one contract.** The browser dials this over the framework's
 * websocket route; the generated CLI (`odu surface run_start …`) dials the same
 * route from a terminal; an agent reaches it as MCP tools and resources, over
 * Streamable HTTP at `/mcp` or over the `odu mcp` stdio bridge. None of them
 * carries domain logic: the procedures below ARE the vocabulary, and the
 * projections are derived from this spec by `@kolu/surface-cli` and
 * `@kolu/surface-mcp` rather than hand-written per face. That is why a verb
 * cannot mean one thing to an agent and another to a terminal.
 *
 * **Run keys are host-global.** Every address on this surface is a run id, or a
 * key built from one — never a path relative to whoever is calling. An MCP host
 * whose cwd is somebody's home directory must be able to name the same run the
 * browser is looking at, so nothing here is scoped to a working directory. The
 * one place a filesystem path appears is `run.start`'s `checkout`, where it is
 * the SUBJECT of the call rather than an implicit frame around it.
 *
 * The zod→Effect Schema laws this repo already keeps apply here verbatim:
 * `.optional()` is `Schema.optionalKey` (absent means ABSENT), never
 * `Schema.optional`, which would round-trip an explicit `undefined` through
 * `null` and put a `null` where a key used to be missing.
 */

import {
  defineSurface,
  type SurfaceTypes,
} from "@kolu/surface/define";
import { buildSurfaceFace } from "@kolu/surface/client";
import type { SurfaceDispatch } from "@kolu/surface/link";
import type { SurfaceClientOf } from "@kolu/surface/project";
import { LogStreamSchema, NodeIdSchema } from "@odu/run-client/nodeId";
import {
  type NodeStatus,
  NodePushSchema,
  NodeStatusSchema,
} from "@odu/run-client/surface";
import { RunScopeSchema } from "@odu/run-history/schema";
import { Schema } from "effect";

/** A node's status, re-exported from the live wire's own vocabulary.
 *
 *  RE-EXPORTED rather than re-declared, and reachable from here rather than
 *  from `@odu/run-client`, so a consumer of this surface — the browser, a
 *  generated face — imports ONE contract module. The values are the coordinator
 *  surface's: a node means the same seven things whether it is being watched
 *  live or read out of the catalog, and a second enum would be a second answer
 *  to what "errored" is. */
export type { NodeStatus };

/** The glyph and the semantic hue a status is DRAWN with, re-exported for the
 *  same reason `NodeStatus` is: a face reads its vocabulary out of ONE contract
 *  module, and `STATUS_META`'s own doc says no face keeps a second table. What
 *  a status is on the wire and what it means to a reader arrive together. */
export { STATUS_META, type StatusHue } from "@odu/run-client/surface";

/** What a node's push is doing, and which of its two logs a reader means —
 *  re-exported for `STATUS_META`'s reason: one contract module, one
 *  vocabulary. A face branches on `push.state` and names a `stream` without
 *  reaching past this surface for either. */
export { type NodePush } from "@odu/run-client/surface";
export { type LogStream, LOG_STREAMS } from "@odu/run-client/nodeId";

/**
 * THE HOST'S CONTRACT VERSION, `major.minor` — its own verbs (the frozen control
 * fragment), the identity cell below, and the rule a client is admitted by.
 *
 * A daemon and the client that dialled it are routinely DIFFERENT BUILDS — the
 * whole point of a singleton is that it outlives the process that started it,
 * including across an upgrade — so the two have to be able to discover they
 * disagree. {@link admitService} is the one judge, and its rule is ADDITIVE, for
 * this number and for every row's:
 *
 *   - **the MINOR moves when the surface only GROWS** — a new verb, a new row
 *     member, a new optional input key, a new output field a reader may
 *     ignore. Every reader on the same major is adopted, in BOTH directions: an
 *     older reader never names the new member, and a newer reader that calls
 *     one an older daemon lacks is refused at that one control (an unknown
 *     tag), not stranded at the handshake.
 *   - **the MAJOR moves when something a reader already uses CHANGES** — a verb
 *     removed or renamed, a required input added, an output field removed or
 *     retyped, a refusal code a reader branches on taken away. A different
 *     major is refused, with a sentence.
 *
 * **EACH ROW VERSIONS ITS OWN SURFACE.** This number used to version the whole
 * composed wire, so a change to the cache refused a client that reads only the
 * runs. Now the runs are {@link CI_CONTRACT_VERSION}, the cache, the door and
 * the tunnel each declare theirs beside their surface, the host publishes every
 * mounted row's version on the identity cell (`rows`), and a client is admitted
 * against the rows it NEEDS. Each version is pinned to a fingerprint of the
 * surface it describes (`contract.test.ts` beside each), so a surface cannot
 * move without its number.
 *
 * 2.2: `auth.grant.list` and the `venues` cell (PR 2.5); six kinds of input
 * loosened so the verb, not the schema, refuses an empty field. Additive.
 *
 * 2.3: `cache.bucket.domain`, the `held` collection, `Bucket.domain` and
 * `Bucket.pushUrl`, and `auth.token.create`'s optional `expiresDays`. Additive.
 *
 * 2.4: a chunked upload's parts may carry `x-odu-upload: <session>`. Additive.
 *
 * — until here this number versioned the composed wire; each row starts at the
 * 2.4 it already spoke —
 *
 * 2.5: the identity cell's `rows`, every mounted row's own version, and
 * admission per row. Additive: a 2.x client ignores the field and is admitted as
 * before.
 */
export const HOST_CONTRACT_VERSION = "2.5";

/**
 * THE RUNS' CONTRACT VERSION — this surface, and nothing served beside it. The
 * rule is {@link HOST_CONTRACT_VERSION}'s.
 *
 * The identity cell is SERVED on this surface (its tag is the root's, and every
 * deployed reader dials it there) but it is the host's fact, so its shape is the
 * host's version, not this one.
 *
 * 2.4: where the composed wire stood when each row took a version of its own.
 * 2.5: a run's `push` — where it pushes and what it warmed — on a board row
 *      and on `run_read`/`run_wait`, and `pushed` on a node (PLAN 4.1). Three
 *      optional output fields; additive.
 * 2.6: TWO unreleased changes, one number, because a version describes a
 *      SURFACE and there is one of those.
 *
 *      A run's `actor` — who started it, a login or `@local` — on a board row
 *      and on `run_read`/`run_wait` (PLAN 4.4), and `probing` as a fifth
 *      venue state, so the kept reading can be republished while a probe is
 *      still dialling. Two optional output fields and one widened literal.
 *
 *      And the push became a STEP (PLAN 4.1): a node's `pushed` becomes
 *      `push` — `pushing | pushed | failed`, carrying `stored` and `present`
 *      apart, so the run page can draw the push while it is still running and
 *      say what it failed at — `log_read` takes `stream: "recipe" | "push"`,
 *      the node's two logs having been split apart, and the wait/read
 *      answer's `push` gains `failedOn` and `present`. MINOR, and this is
 *      what each direction costs, plainly:
 *
 *      A 2.5 READER ON A 2.6 DAEMON ignores the node's `push` and the
 *      answer's `failedOn` — excess output properties on both — and loses the
 *      push readout. Nothing else.
 *
 *      A 2.6 READER ON A 2.5 DAEMON gets no `push` on a node, so no push step
 *      — and reads `failedOn` as ABSENT, which is why it is `optionalKey`
 *      rather than required: the answer's `push` SHIPPED in 2.5, so a
 *      required field added to it would make every `run_read`/`run_wait`
 *      answer about a run with a push target fail to decode outright, losing
 *      the whole answer rather than one readout. The same reasoning keeps
 *      that struct's `paths` where it is, with `present` optional beside it.
 *      The one thing such a reader genuinely cannot have is the push LOG:
 *      `stream` is an excess INPUT property on a 2.5 daemon, dropped on the
 *      way in, and what came back would be the recipe's log wearing the
 *      push's name. That is the one place a version has to be read before a
 *      call rather than after — `odu ci logs --stream push` refuses on
 *      {@link CI_LOG_STREAM_SINCE} instead of answering with the wrong file.
 *
 *      Neither reader is stranded, and neither branches on a refusal that
 *      moved.
 * 2.7: `run.start`'s `branch` — the branch a service-side clone should be ON
 *      for the commit it is being handed (PLAN 4.4). One optional INPUT key;
 *      additive. A 2.6 daemon drops it as excess and keeps today's rule, so
 *      a clone that is not already on the commit is REFUSED rather than
 *      moved — the answer a caller gets without the field at all, and the
 *      reason this needs no `*_SINCE` constant: the skew shows up as the
 *      refusal it always was, not as a run against the wrong commit.
 * 2.8: `venue_probe`'s row `state` gained `error` — a machine that ANSWERED
 *      and whose venue lock cannot be taken (an unopenable lock file, a failed
 *      holder write). `busy` will free itself; `error` is held by nobody and
 *      will not, so it is the state a caller must not wait behind. MINOR: the
 *      union only grows. The skew costs decoding, not an excess property: a
 *      2.7 reader decodes `VenueRowSchema` against five literals, so ONE
 *      `error` row makes the whole `venue_probe` answer fail to decode, while
 *      admission (which compares majors) lets the call through. That decode
 *      failure is pinned by "a 2.7 reader's five literals refuse an error
 *      row" in `packages/ci/src/contract.test.ts`. A reader on a 2.8 daemon
 *      therefore reads the fleet only while every machine can take its lock;
 *      a 2.8 reader on a 2.7 daemon never sees the value. The same answer as
 *      `probing` in 2.6: update the reader.
 * 2.9: a run's `posts` — whether it posts a commit status per node, and so
 *      whether its re-run does — on a board row and on `run_read`/`run_wait`.
 *      One optional output field on each; additive. A 2.8 reader ignores it;
 *      a 2.9 reader on a 2.8 daemon reads it as ABSENT, the answer it gives
 *      for a run recorded before the field, and the board keeps its older
 *      rule for **Run again**.
 */
export const CI_CONTRACT_VERSION = "2.9";

/**
 * THE RUNS' VERSION THAT INTRODUCED `log_read`'s `stream`, named because one
 * caller must read it BEFORE it calls.
 *
 * The additive rule's usual cost is an "unknown verb" a caller can report. A
 * new optional INPUT key has no such answer: a daemon from before it drops the
 * key as excess and serves the request it understood — here, the attempt's
 * RECIPE log in place of its push log, with nothing in the page to say which
 * file it came from. Silence is the one skew a caller cannot be left to
 * discover from the answer, so a face that means `stream: "push"` compares
 * this against what the daemon publishes for {@link CI_ROW}
 * ({@link rowSpeaks}) and refuses when it is behind.
 */
export const CI_LOG_STREAM_SINCE = "2.6";

/** THE RUNS' ROW NAME — the word the identity cell's `rows` publishes them
 *  under, a face's needs name them by, and the plugin's own name (what the
 *  runtime binds its fibre under and `settled()` waits on). One word, one
 *  constant: the runs are the wire's ROOT, so it is never a sibling segment. */
export const CI_ROW = "ci";

// ── refusals ────────────────────────────────────────────────────────────────

/**
 * Why a call was refused, as data.
 *
 * A REFUSAL is not a failure of the transport and not a failure of CI: it is
 * this service declining to do what it was asked, for a reason the caller can
 * act on. The three outcomes stay separate all the way out to a process exit
 * code (`0` answered — including an answer that reports red CI, `1` refused,
 * `3` nothing serving), which is only possible if the refusal travels on the
 * procedure's DECLARED error channel rather than as a field on a success.
 *
 * `code` is what a caller branches on; `message` is the sentence a person
 * reads. `resync` and `suggestion` carry the recovery where there is one —
 * `suggestion` as ARGV, never a string anything evals, the same rule the retry
 * policy already keeps.
 */
export const RefusalCodeSchema = Schema.Literals([
  /** The caller's input could not have meant anything — a malformed run id, a
   *  negative limit, a request id outside the grammar. */
  "bad_input",
  /** No such run in the catalog, or its evidence aged out. */
  "unknown_run",
  /** The run existed and its evidence has been expired by retention. */
  "expired",
  /** A cursor that belongs to another run, or is ahead of this run's journal.
   *  Carries `resync`. */
  "bad_cursor",
  /** The checkout named by `run.start` is not a git repository, or the commit
   *  it is on is not the one the caller expected. */
  "checkout_refused",
  /** A run is already live in that checkout. Carries the existing run so the
   *  caller can observe it instead — or repeat with `supersede`. */
  "checkout_busy",
  /** The run cannot be replayed from recorded inputs (a dirty live tree), or
   *  the checkout it ran in is gone. */
  "not_replayable",
  /** The named request id was used before for a DIFFERENT input. */
  "request_conflict",
  /** The request was accepted and its outcome is genuinely unknown. Never
   *  "retry with a fresh id" — that would be a licence to perform the mutation
   *  twice. */
  "request_unresolved",
  /** The node moved past the attempt the caller authorized. */
  "stale_attempt",
  /** No lane could be resolved for the requested platforms, or the host pool
   *  refused. */
  "no_venue",
  /** The service could not start the coordinator. */
  "launch_failed",
  /** The checkout has no `justfile`, or the one it has could not be read as a
   *  pipeline. Distinct from `checkout_refused`, which is about the repository:
   *  a perfectly good git checkout with a broken recipe file is a different
   *  problem with a different fix. */
  "pipeline_refused",
  /** A forge write was asked for and the service has no credential to make it.
   *  Carries the `gh auth login` recovery as `suggestion`, as ARGV. */
  "no_credential",
  /** The caller is not allowed to do this. The service is not in loopback mode,
   *  so "who is asking" is a real question — and this row's answer is its own
   *  (a state change needs a member). Reaching it means a signed-in person
   *  whose role is below what the verb needs. */
  "not_permitted",
]);
export type RefusalCode = typeof RefusalCodeSchema.Type;

/**
 * The one declared failure every procedure on this surface can raise.
 *
 * ONE tag rather than one per code, and the reason is the wire: this error
 * crosses a re-serve hop (the MCP bridge decodes what the service encoded and
 * re-encodes it to its host), and a closed union of a dozen tags would have to
 * be extended in lockstep on both ends for every new reason. `code` is a
 * literal union INSIDE one tag, so adding a reason is additive on the wire and
 * a caller that does not know the new code still gets the tag, the message and
 * the recovery.
 */
export class ServiceRefused extends Schema.TaggedError<ServiceRefused>(
  "@odu/service/ServiceRefused",
)("ServiceRefused", {
  code: RefusalCodeSchema,
  message: Schema.String,
  /** The exact command that re-synchronises a caller whose cursor was refused. */
  resync: Schema.optionalKey(Schema.String),
  /** A recovery the caller can run, as ARGV. */
  suggestion: Schema.optionalKey(Schema.Array(Schema.String)),
  /** The run this refusal is about, when it is about one. */
  runId: Schema.optionalKey(Schema.String),
}) {}

/** Every procedure declares the same error channel. Named once so no member can
 *  quietly declare a narrower one and leave a face unable to branch. */
const REFUSES = ServiceRefused;

// ── the service cell ────────────────────────────────────────────────────────

/**
 * WHO is serving, and whether a caller may believe what it says.
 *
 * `protocolVersion` with `rows`, and `storageVersion`, are the two axes a
 * compatible reuse is decided on: the first is the host's contract and each
 * mounted row's own (judged by {@link admitService} against the rows a caller
 * reads), the second is the on-disk record format the catalog is written in. A
 * service speaking a contract a caller cannot decode is a recycle, and one
 * writing a storage format it cannot read is a refusal a person has to settle.
 */
export const ServiceIdentitySchema = Schema.Struct({
  /** The daemon's own process, so an operator can find it. */
  pid: Schema.Int,
  /** `Date.now()` at boot — how long this instance has been up. */
  startedAt: Schema.Number,
  /** The per-user daemon home (gate + control socket live under it). */
  home: Schema.String,
  /** The origin it is actually bound to — the OS's answer, not the request. */
  origin: Schema.String,
  /** The catalog directory whose runs this service is a face onto. */
  catalog: Schema.String,
  /** The HOST's contract ({@link HOST_CONTRACT_VERSION}) — its own verbs, this
   *  cell, and the admission rule. */
  protocolVersion: Schema.String,
  storageVersion: Schema.Int,
  /** EVERY MOUNTED ROW'S OWN CONTRACT VERSION, by row name (`ci`, `cache`, …),
   *  filled by the host from the rows it mounted. Absent on a daemon from
   *  before 2.5, whose `protocolVersion` covered every row at once. */
  rows: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
});
export type ServiceIdentity = typeof ServiceIdentitySchema.Type;

/** Which BUILD is serving.
 *
 *  `buildId` and `self` identify the PACKAGE and are baked unconditionally by
 *  the Nix wrapper — a daemon reporting null for either is misbuilt, and
 *  `assertPackaged` refuses to start one. `commit` is separate PROVENANCE and
 *  is genuinely optional: a dirty tree is still a complete Nix package, it just
 *  has no navigable commit to offer.
 *
 *  The fields stay NULLABLE on the wire even so, because `UNKNOWN_SERVICE` is
 *  what a client reads before the first frame arrives — a pre-connect default
 *  is not a claim about a build. The packaging rule is enforced at the daemon's
 *  own startup, which is where it belongs. */
export const ServiceBuildSchema = Schema.Struct({
  oduVersion: Schema.String,
  /** The commit the build was made from, when the build baked one. */
  commit: Schema.NullOr(Schema.String),
  /** The build's stale key — what a supervisor recognises a daemon by across a
   *  restart, and what an upgrade compares. */
  buildId: Schema.NullOr(Schema.String),
  /** The `odu` executable this service is running as (`ODU_SELF`). */
  self: Schema.NullOr(Schema.String),
});
export type ServiceBuild = typeof ServiceBuildSchema.Type;

/**
 * Whether the service is answering, and about what.
 *
 * `starting` is a real state and not a gap: the service reconciles surviving
 * coordinators and terminal records before it claims to know the board, and a
 * caller that read the board during that window would see a partial catalog
 * and no way to tell. `draining` is the upgrade window — the service is still
 * answering reads, but it has been told to hand over.
 */
export const ServiceReadinessSchema = Schema.Struct({
  state: Schema.Literals(["starting", "ready", "draining"]),
  /** `Date.now()` when the service entered this state. */
  since: Schema.Number,
  /** Runs reconciled at startup, once `state` leaves `starting`. */
  reconciled: Schema.Int,
});
export type ServiceReadiness = typeof ServiceReadinessSchema.Type;

export const ServiceCellSchema = Schema.Struct({
  identity: ServiceIdentitySchema,
  build: ServiceBuildSchema,
  readiness: ServiceReadinessSchema,
});
export type ServiceCell = typeof ServiceCellSchema.Type;

/** What a client reads before the first frame arrives — a service that has
 *  said nothing about itself, spelled as such rather than as a plausible
 *  zero. `pid: 0` is not a process and `protocolVersion: ""` matches no
 *  contract, so no compatibility check can pass on the default by accident. */
export const UNKNOWN_SERVICE: ServiceCell = {
  identity: {
    pid: 0,
    startedAt: 0,
    home: "",
    origin: "",
    catalog: "",
    protocolVersion: "",
    storageVersion: 0,
  },
  build: { oduVersion: "", commit: null, buildId: null, self: null },
  readiness: { state: "starting", since: 0, reconciled: 0 },
};

/**
 * WHAT A BUILD READS OF ONE ROW — the version its code was written against.
 *
 * Two values, each carrying its version:
 *
 *   - `{ requires }` — the client is refused when that row is not mounted,
 *     because a face that needs the cache and is admitted without it would meet
 *     `unknown verb` on its first call and read it as a skew;
 *   - `{ ifMounted }` — for a face that draws a row only when the daemon has it
 *     (the door, the tunnel): absent is fine, mounted at another major is not.
 */
export type RowNeed = { readonly requires: string } | { readonly ifMounted: string };

/** The rows a face reads, by row name, and at which version. */
export type RowNeeds = Readonly<Record<string, RowNeed>>;

/** A row this build cannot work without. */
export const requires = (version: string): RowNeed => ({ requires: version });

/** A row read only when the daemon mounts it. */
export const ifMounted = (version: string): RowNeed => ({ ifMounted: version });

/**
 * THE RUNS AND NOTHING ELSE — the need of every consumer that reads only the
 * board: kolu's padi, a socket dial, `odu ci run`/`wait`/`logs`. A daemon is
 * adopted on this however far the cache, the door or the tunnel has moved.
 */
export const CI_NEEDS: RowNeeds = { [CI_ROW]: requires(CI_CONTRACT_VERSION) };

/** The verdict on a daemon that ANSWERED — whether this build can speak to it.
 *
 *  THE ONE COMPARISON. A daemon and the client that dialled it are routinely
 *  different builds, so somebody has to decide whether the two can talk; the
 *  decision is made here, once, and every face receives it as a VALUE. A
 *  consumer that compared versions against the cell itself would be a second
 *  judge of compatibility — and the second judge is the one that gets the
 *  direction of the comparison wrong, because "older client, newer daemon" is
 *  fine and its mirror is not.
 *
 *  A refusal is {@link ServiceRefusal}: which contract it is ON, and only the
 *  facts that arm has. */
export type ServiceAdmission =
  | { kind: "adopt"; identity: ServiceIdentity }
  | ({ kind: "refuse" } & ServiceRefusal);

/**
 * WHY A DAEMON WAS REFUSED — three different facts, so three arms, each
 * carrying only its own:
 *
 *   - `host` — the host's major differs;
 *   - `row` — a row this build reads is mounted at another major;
 *   - `absent` — a row this build requires is not mounted at all (so there is
 *     nothing it `speaks`).
 *
 * `expected` is always the version this build reads; `message` is the whole
 * sentence, for a face that only has somewhere to print.
 */
export type ServiceRefusal =
  | { on: "host"; speaks: string; expected: string; message: string }
  | { on: "row"; row: string; speaks: string; expected: string; message: string }
  | { on: "absent"; row: string; expected: string; message: string };

/** `major.minor` (an optional patch or prerelease suffix allowed), or null —
 *  the framework's grammar, so `2.1garbage` is not read as 2.1. */
function contractMajor(version: string): number | null {
  const match = /^(\d+)\.(\d+)(?:\.\d+)?(?:-[0-9A-Za-z.-]+)?$/.exec(version);
  return match === null ? null : Number(match[1]);
}

function contractMinor(version: string): number | null {
  const match = /^(\d+)\.(\d+)/.exec(version);
  return match === null ? null : Number(match[2]);
}

const needReads = (need: RowNeed): string =>
  "requires" in need ? need.requires : need.ifMounted;

/** The version a daemon publishes for one row, or `null` when it does not
 *  mount it. A daemon from before 2.5 publishes no `rows`: its one number
 *  versioned the whole composed wire, so it is read as every row's.
 *
 *  EXPORTED because it is the one spelling of this reading. A face that has
 *  to know what the daemon it dialled serves for a row — to refuse a member
 *  the daemon would answer WRONGLY rather than not at all, see
 *  {@link CI_LOG_STREAM_SINCE} — must not re-derive `rows?.[row] ??
 *  protocolVersion`, because the fallback is the easy half to forget and the
 *  one that decides what a pre-2.5 daemon is read as. */
export function rowSpeaks(identity: ServiceIdentity, row: string): string | null {
  if (identity.rows === undefined) return identity.protocolVersion;
  return identity.rows[row] ?? null;
}

/** Is what a daemon SPEAKS older, on the minor, than what a caller READS?
 *
 *  The majors are not compared: a differing major was already refused by
 *  {@link admitService}, and this question is only ever asked about a daemon
 *  that was adopted. `null` — a row the daemon does not mount — is not
 *  "behind": there is nothing to compare, and the absence is admission's to
 *  refuse, not a skew to warn about. A version neither side can parse is not
 *  behind either, for the same reason: a guess here would refuse a daemon
 *  over a string it could not read.
 *
 *  One spelling, two askers: {@link skewNote}, which explains every verb
 *  added since, and a caller that must check ONE member before it uses it. */
export function minorBehind(speaks: string | null, reads: string): boolean {
  if (speaks === null) return false;
  const theirs = contractMinor(speaks);
  const ours = contractMinor(reads);
  return theirs !== null && ours !== null && theirs < ours;
}

const UPGRADE = "upgrade the daemon (`odu web --upgrade`) or this build.";

/** Read a daemon's own greeting and say whether this build may adopt it.
 *
 *  THE ADDITIVE RULE (see {@link HOST_CONTRACT_VERSION}), applied twice: the
 *  host's MAJOR must match, and so must every NEEDED row's — whatever the
 *  minors. A row this build does not name is not consulted, which is the whole
 *  point: a runs-only reader passes {@link CI_NEEDS} and is never refused
 *  because the cache moved. A needed row the daemon does not mount is refused
 *  with that fact (unless it was asked for {@link ifMounted}).
 *
 *  Not the framework's `isContractVersionCompatible`, which also refuses a
 *  daemon whose minor is behind — that made every added verb a flag day for
 *  every reader built after it. A malformed or empty version is refused: a
 *  daemon that has said nothing about itself is not a compatible one. */
export function admitService(
  cell: ServiceCell,
  where: string,
  /** The rows this build reads, and at which version. */
  needs: RowNeeds,
): ServiceAdmission {
  const host = HOST_CONTRACT_VERSION;
  const identity = cell.identity;
  const hostSpeaks = identity.protocolVersion;
  const hostMajor = contractMajor(hostSpeaks);
  if (hostMajor === null || hostMajor !== contractMajor(host)) {
    return {
      kind: "refuse",
      on: "host",
      speaks: hostSpeaks,
      expected: host,
      message:
        `the odu service at ${where} speaks host contract ${hostSpeaks || "nothing"}; ` +
        `this build reads ${host} — ${UPGRADE}`,
    };
  }
  for (const row of Object.keys(needs).sort()) {
    const need = needs[row] as RowNeed;
    const reads = needReads(need);
    const speaks = rowSpeaks(identity, row);
    if (speaks === null) {
      if ("ifMounted" in need) continue;
      return {
        kind: "refuse",
        on: "absent",
        row,
        expected: reads,
        message:
          `the odu service at ${where} does not mount the ${row} row, ` +
          `which this build reads at ${reads} — enable the row on the daemon, or use a build that does not need it.`,
      };
    }
    const major = contractMajor(speaks);
    if (major === null || major !== contractMajor(reads)) {
      return {
        kind: "refuse",
        on: "row",
        row,
        speaks,
        expected: reads,
        message:
          `the odu service at ${where} serves the ${row} row at ${speaks || "nothing"}; ` +
          `this build reads ${row} ${reads} — ${UPGRADE}`,
      };
    }
  }
  return { kind: "adopt", identity };
}

/** THE ONE COST OF THE ADDITIVE RULE, said where it can be acted on: a daemon
 *  ADOPTED on the same major whose minor is behind this build lacks the verbs
 *  added since, and calling one answers "unknown" from inside the RPC layer. A
 *  face that adopted such a daemon prints this once, so that answer arrives
 *  already explained. PER ROW: it names every needed row (and the host) that is
 *  behind, and is `null` when none is. */
export function skewNote(
  cell: ServiceCell,
  where: string,
  needs: RowNeeds,
): string | null {
  const host = HOST_CONTRACT_VERSION;
  const lines: string[] = [];
  if (minorBehind(cell.identity.protocolVersion, host)) {
    lines.push(`host ${cell.identity.protocolVersion} (this build ${host})`);
  }
  for (const row of Object.keys(needs).sort()) {
    const reads = needReads(needs[row] as RowNeed);
    const speaks = rowSpeaks(cell.identity, row);
    if (minorBehind(speaks, reads)) lines.push(`${row} ${speaks as string} (this build ${reads})`);
  }
  if (lines.length === 0) return null;
  return (
    `odu: the service at ${where} is behind this build on ${lines.join(", ")} — ` +
    "a verb added since answers as unknown; `odu web --upgrade` replaces the daemon."
  );
}

/**
 * How long a handshake waits for the cell, EVERYWHERE one is read.
 *
 * One in-memory snapshot, so the number is far beyond any healthy answer and
 * short enough that a person learns the daemon is wedged while still looking.
 * Unbounded is the failure this constant exists against: a daemon that accepts
 * the connection and never publishes (juspay/odu#113's wedged refresh loop)
 * leaves every caller waiting on a promise that has no reason to settle, and
 * the three-way answer the dial is written to give — absent, refused,
 * connected — simply never arrives.
 */
export const SERVICE_HANDSHAKE_MS = 10_000;

/** The sentence for a daemon that accepted the connection and then said
 *  nothing within its handshake deadline. Beside {@link admitService} because
 *  it is the same kind of fact — a verdict on a daemon that answered the
 *  socket — and because a face must not have to invent its own words for it:
 *  wedged reads the same whether a thin client, the launcher or a local socket
 *  dial met it. */
export function handshakeTimedOut(where: string, deadlineMs: number): string {
  return (
    `the odu service at ${where} accepted the connection but did not answer ` +
    `the handshake within ${deadlineMs / 1000}s — it may be wedged; ` +
    "`odu web --upgrade` will drain and replace it."
  );
}

// ── the board ───────────────────────────────────────────────────────────────

/**
 * Where a run stands, on the board.
 *
 * The four durable states come straight from the catalog's own attention fold
 * (`AttentionState`), because a board that classified runs by its own rules
 * would be a second authority on what "still running" means — and the whole
 * reason the catalog exists is that there was more than one. `provisioning` is
 * the one addition, and it is not a fifth state so much as a refinement of
 * `still_running`: a run holding a checkout while it waits for a cold box to
 * finish a `nix copy` has no lane yet, and telling an operator "running" about
 * a run with nothing running is how a multi-minute provision reads as a hang.
 */
export const RunBoardStateSchema = Schema.Literals([
  "provisioning",
  "running",
  "settled",
  "owner_lost",
  "expired",
]);
export type RunBoardState = typeof RunBoardStateSchema.Type;

/** The run's terminal word, as a bare union — the non-null half of the row's
 *  nullable `outcome`, which is what a total label table is written against. */
export type RunOutcome = typeof RunOutcomeSchema.Type;

/** The run's own terminal word. Beside `passed` rather than derived from it,
 *  for the reason the attention payload gives: `passed: false` covers both a
 *  red node and a run torn down before every node finished, and reporting the
 *  second as "failed" sends an operator looking for a test that broke. */
export const RunOutcomeSchema = Schema.Literals([
  "passed",
  "failed",
  "incomplete",
]);

/**
 * WHERE A RUN PUSHED, as every reader of a run is told it (PLAN 4.1) — the
 * target, and the two sentences a setup log owed about it.
 *
 * ONE declaration for the board row and for `run_read`'s answer, because they
 * are one fact about one run and a second spelling is where two readers of the
 * same record learn to disagree. The answer adds counts; the shape they agree
 * on is this.
 *
 * The token's ID is deliberately ABSENT from both. It is on the MANIFEST,
 * because the service revokes by it; it is a revocation handle, and a board
 * row is read by every client that can list runs.
 */
const PushedToSchema = Schema.Struct({
  target: Schema.NullOr(
    Schema.Struct({ substituter: Schema.String, bucket: Schema.String }),
  ),
  /** WHY nothing was pushed — null when something was. */
  skipped: Schema.NullOr(Schema.String),
  /** What is wrong while something WAS: the bucket's key is missing from the
   *  repository's `trusted-public-keys`, so what this run warmed will not be
   *  substituted from. Null when there is nothing to say. Two fields rather
   *  than one sentence, because a run that pushed and a run that did not are
   *  opposite states and a reader must not have to guess which it holds. */
  keyWarning: Schema.NullOr(Schema.String),
});

/**
 * One run, as a board row — everything needed to CHOOSE a run without opening
 * it, and nothing that would need the run's journal to produce.
 *
 * `sha` is the base commit; `contentSha`, when present, identifies the tested
 * working-tree snapshot. `dirty` says whether
 * the verdict is about that commit or about a working tree that merely claimed
 * it. Both are on the row rather than one line down, because "which commit is
 * this green about" is the question a board exists to answer and a row that
 * makes you click to find out has not answered it.
 */
export const RunRowSchema = Schema.Struct({
  contentSha: Schema.optionalKey(Schema.String),
  runId: Schema.String,
  /** `owner/repo` for a GitHub origin, null for a local-only checkout. */
  repo: Schema.NullOr(Schema.String),
  /** The checkout the run was started from. It may no longer exist. */
  repoRoot: Schema.String,
  /** The branch the run was started on, when one could be read. Null for a
   *  detached HEAD or a checkout that is gone. */
  branch: Schema.NullOr(Schema.String),
  /** Full 40-hex commit. `sha7` is derived at read sites, never stored twice. */
  sha: Schema.String,
  dirty: Schema.Boolean,
  /** The checkout-scoped ordinal, so a row can print the `<sha7>#<seq>` ref
   *  every existing face already prints. Null when none was reserved. */
  seq: Schema.NullOr(Schema.Int),
  pipeline: Schema.String,
  createdAt: Schema.Number,
  /** When the run STOPPED, from its own verdict — null while it has not. On the
   *  row because how long a run took is a durable fact about it, and the only
   *  other way to have it was to subtract against `now`: that makes every
   *  settled row's duration a function of when somebody looked, and a board
   *  reopened tomorrow would say yesterday's green took a day. Read it through
   *  `runElapsedMs` (`@odu/service-client/board`), which is the one rule that
   *  turns this pair into a duration. */
  finishedAt: Schema.NullOr(Schema.Number),
  state: RunBoardStateSchema,
  settled: Schema.Boolean,
  passed: Schema.Boolean,
  outcome: Schema.NullOr(RunOutcomeSchema),
  /** There is a red node whose evidence is ready to read. */
  actionable: Schema.Boolean,
  /** How many unresolved failures the run HAS — the whole count, not the
   *  number that fit in some page. */
  unresolvedFailures: Schema.Int,
  /** What a green here actually covers. */
  scope: RunScopeSchema,
  /** GitHub contexts this run still owes. Debt, kept apart from the verdict:
   *  a run whose statuses did not land still passed or failed on its own. */
  reportingDebt: Schema.Int,
  /** Where a live owner serves, when one does. Null for every other state, so
   *  a reader cannot mistake a stale address for a reachable one. */
  endpoint: Schema.NullOr(Schema.String),
  /** The run this one replays, when it is a linked retry. */
  parentRunId: Schema.NullOr(Schema.String),
  /**
   * WHO STARTED THIS RUN (PLAN 4.4) — the login of the person whose
   * connection asked for it, or `@local` for a loopback caller, which has no
   * login because it is the machine's own owner.
   *
   * `optionalKey`, so a run recorded before this is a row WITHOUT the field
   * rather than a row claiming nobody started it. PROVENANCE: it is stamped
   * once from the connection's principal and never from input, and it does
   * not grant or withhold anything.
   */
  actor: Schema.optionalKey(Schema.String),
  /**
   * Whether this run POSTS A COMMIT STATUS for each node it runs. A finalized
   * retry inherits it, so this is also whether a re-run of it reports to
   * GitHub. `optionalKey`: a run recorded before odu wrote it down is a row
   * WITHOUT the field, which a reader must not read as either answer.
   */
  posts: Schema.optionalKey(Schema.Boolean),
  /** A cursor positioned at the row's own reading of the journal, so a caller
   *  that starts watching from the board resumes rather than replaying. */
  cursor: Schema.String,
  /**
   * WHERE THIS RUN PUSHES WHAT IT BUILDS (PLAN 4.1) — the cache its
   * `flake.nix` already reads from, when this daemon serves it.
   *
   * `target` is null for a run that pushes nothing and `note` says why;
   * with a target, `note` carries the `trusted-public-keys` warning when there
   * is one. `optionalKey`, so a run recorded before this is a row without it
   * rather than a row claiming it pushed nowhere.
   *
   * The token's ID is deliberately ABSENT. It is on the MANIFEST, because the
   * service revokes by it; it is a revocation handle, and a board row is read
   * by every client that can list runs.
   */
  push: Schema.optionalKey(PushedToSchema),
});
export type RunRow = typeof RunRowSchema.Type;

// ── one run's DAG ───────────────────────────────────────────────────────────

/**
 * One node of a run, as the board's detail view draws it.
 *
 * Exactly what the durable record knows, and nothing that would have to be
 * guessed at. Two absences are deliberate:
 *
 *   - **No `needs`.** The journal records the roster's ORDER, not its edges — a
 *     run's DAG is a fact about the `justfile` at the commit it ran, and the
 *     catalog never stored one. A field here would be filled from the live
 *     coordinator when there is one and left empty when there is not, which is
 *     a view that quietly changes shape as a run finishes. The order IS the
 *     schedule, and it is what a reader can act on.
 *   - **No `platform`.** A node id is `<namepath>@<platform>` and every face in
 *     this tree already reads it with `@odu/run-client/nodeId`. A second copy
 *     on the row would be a second thing to keep true. `host` stays, because
 *     which MACHINE the work landed on is not in the id and is exactly what a
 *     placement failure is about.
 */
export const RunNodeSchema = Schema.Struct({
  id: NodeIdSchema,
  status: NodeStatusSchema,
  /** 1-based; the highest attempt recorded for this node. */
  attempt: Schema.Int,
  exitCode: Schema.NullOr(Schema.Int),
  /** When this attempt began, from the journal's own clock; null for a node
   *  that has not started. */
  startedAt: Schema.NullOr(Schema.Number),
  durationMs: Schema.NullOr(Schema.Number),
  /** The machine the work ran on, null while a lane is still claiming one. */
  host: Schema.NullOr(Schema.String),
  /** How to ask for this attempt's output — derived once, here, so no face
   *  reassembles the three fields a log is addressed by. */
  logKey: Schema.String,
  /** WHAT THIS NODE'S PUSH IS DOING (PLAN 4.1), read off the journal's
   *  `pushing` / `pushed` / `push_failed` lines. Absent for a node with no
   *  push step — a run with no target, or a recipe that built no `result`.
   *
   *  The lane wire's own shape, re-used rather than restated: the two hops
   *  carry the same three states, and a second spelling here would be a
   *  second thing to keep true. */
  push: Schema.optionalKey(NodePushSchema),
});
export type RunNode = typeof RunNodeSchema.Type;

// ── one run's environment ───────────────────────────────────────────────────

/** Where the run is in its lifecycle. The catalog's own three, which are the
 *  coordinator's `RunPhase` minus the `unstarted` a REGISTERED run cannot be
 *  in. */
export const RunPhaseSchema = Schema.Literals([
  "provisioning",
  "lanes",
  "no_lanes",
]);
export type RunPhase = typeof RunPhaseSchema.Type;

/**
 * One platform lane, as two states that carry different facts.
 *
 * A union rather than one struct with nullable fields, for the reason the
 * coordinator's own `RunLaneSchema` gives: a lane waiting for a venue HAS a
 * pool and HAS NO host, and one that landed has the opposite. Spelled as
 * optional fields, every reader would have to re-derive which pair is
 * meaningful, and a face that got it wrong would print `host: null` as though
 * the machine were unknown rather than not yet chosen.
 */
export const RunLaneSchema = Schema.Union([
  Schema.Struct({
    state: Schema.Literal("claiming"),
    platform: Schema.String,
    /** The candidates this lane may land on. Empty for a run recorded before
     *  odu journalled pools — reported as "not recorded", never as "none". */
    pool: Schema.Array(Schema.String),
  }),
  Schema.Struct({
    state: Schema.Literal("leased"),
    platform: Schema.String,
    host: Schema.String,
  }),
]);
export type RunLane = typeof RunLaneSchema.Type;

/**
 * The run's ENVIRONMENT — where its work is placed, and what it still owes.
 *
 * This is what `odu ci status` used to dial the checkout's `.ci/odu.sock` for,
 * and dialling was the whole reason a public command still held a run
 * authority of its own. Every field here is folded out of the durable journal,
 * which the service already owns and already reads: the coordinator has
 * written `lane` and `phase` lines all along and no reader read them.
 *
 * Reading it from the catalog rather than from a socket is not merely a
 * refactor. It changes what is ANSWERABLE: a run that finished last week, or
 * whose coordinator was killed, can still say which machines it landed on and
 * which statuses it never managed to post. A socket cannot be asked either.
 */
export const RunEnvSchema = Schema.Struct({
  phase: RunPhaseSchema,
  /** ms from the run's registration to now — or to its verdict, once it has
   *  one, so a settled run's elapsed time stops rather than counting forever. */
  elapsedMs: Schema.NullOr(Schema.Number),
  lanes: Schema.Array(RunLaneSchema),
  /** The hosts file the lane map was declared in. Null for a run recorded
   *  before odu journalled it — which is a different fact from "no file", and
   *  is why this is nullable rather than an empty string. */
  hostsSource: Schema.NullOr(Schema.String),
  /** The forge page for the commit under test, or null for a checkout with no
   *  GitHub origin. Derived ONCE, here, so no face assembles a URL. */
  commitUrl: Schema.NullOr(Schema.String),
  /** GitHub contexts this run still owes. The same debt `RunRow.reportingDebt`
   *  counts, itemised — a count tells an operator something is wrong, and this
   *  tells them which context and why. */
  owed: Schema.Array(
    Schema.Struct({
      context: Schema.String,
      lastError: Schema.String,
      attempts: Schema.Int,
    }),
  ),
});
export type RunEnv = typeof RunEnvSchema.Type;

/** What a reader sees for a run whose environment has not been established —
 *  spelled as such rather than as a plausible zero, the same rule
 *  `UNKNOWN_SERVICE` keeps. */
export const UNKNOWN_ENV: RunEnv = {
  phase: "provisioning",
  elapsedMs: null,
  lanes: [],
  hostsSource: null,
  commitUrl: null,
  owed: [],
};

/**
 * A frame of `streams.nodes` — one whole picture of a run's work.
 *
 * **Every frame is self-contained, and that is a decision.** A delta protocol
 * would carry less on the wire and would make every consumer a fold: the
 * browser, a CLI watcher and a test would each keep a copy of the roster and
 * each re-derive it, and the three copies would be three chances to disagree
 * about which attempt a node is on. A run's roster is tens of nodes and a frame
 * is only sent when something actually moved, so the traffic this trades away
 * is small and the concept it removes is not.
 *
 * `done` is the terminal, and it rides the frame rather than being an arm of a
 * union for the reason the log wire learned the hard way: a terminal that
 * carried no payload would replace the last real frame with an empty one, and a
 * consumer holding "the latest frame" would watch its own view go blank at the
 * exact moment the run finished. A stream that cannot say it is finished leaves
 * "is more coming?" unobservable; one that says so by throwing away its content
 * has answered a different question.
 */
export const NodesFrameSchema = Schema.Struct({
  /** Node ids in scheduling order — the row order a dashboard paints. */
  order: Schema.Array(NodeIdSchema),
  nodes: Schema.Array(RunNodeSchema),
  state: RunBoardStateSchema,
  /** Where the work is placed and what the run owes. On the FRAME rather than
   *  in a second subscription, for the reason the frame is self-contained at
   *  all: a caller holding "the latest nodes" and "the latest environment" from
   *  two streams can hold two readings of one moment, and the moment they most
   *  often straddle is a phase change — exactly when the two disagree most
   *  visibly. */
  env: RunEnvSchema,
  /** No further frame will arrive: the run has settled, expired, or lost its
   *  owner. In none of those three will anything move again. */
  done: Schema.Boolean,
});
export type NodesFrame = typeof NodesFrameSchema.Type;

// ── one checkout ────────────────────────────────────────────────────────────

/** How many of a checkout's runs a {@link CheckoutFrameSchema} carries. The
 *  head of the list is the run the checkout STANDS FOR; the rest is the short
 *  history a reader scans without opening anything. A bound rather than the
 *  whole catalog, because a checkout accumulates runs forever and a frame that
 *  grew without limit would make an old repository the expensive one. */
export const CHECKOUT_RECENT_RUNS = 5;

/**
 * A frame of `streams.checkout` — EVERYTHING ONE CHECKOUT IS DOING, as one
 * whole picture.
 *
 * This is the question every board asks and no member answered: a checkout is
 * what a person works in, and "what is my CI doing HERE" needs three facts
 * that used to be assembled by whoever was asking — which of a checkout's runs
 * stands for it, what that run's lanes are up to, and what ran before it. The
 * assembly is the service's, for the reason the registry exists at all: it is
 * a reading of the catalog on the catalog's own clock, and a consumer folding
 * it is a consumer that must re-fold on every row delta AND re-open a nodes
 * subscription every time the latest run swaps under it.
 *
 * Like {@link NodesFrameSchema}, every frame is SELF-CONTAINED — a full
 * replacement, sent only when something actually moved — so a consumer needs
 * no accumulator and a re-subscribe is a fresh snapshot rather than a delta
 * appended to a stale one.
 *
 * `latest` is null for a checkout with no runs at all, which is the honest
 * answer for the ordinary case of a repository nobody has run CI in — and the
 * same answer {@link CHECKOUT_NONE} gives for a service that is not there.
 */
export const CheckoutFrameSchema = Schema.Struct({
  /** The run this checkout stands for — its newest — and that run's work.
   *  The nodes ride the SAME frame as the run they belong to, for the reason
   *  `NodesFrameSchema` keeps its `env` on the frame: two subscriptions are two
   *  readings of one moment, and the moment they straddle is a run swapping. */
  latest: Schema.NullOr(
    Schema.Struct({
      run: RunRowSchema,
      /** In the run's own scheduling order — the order a dashboard paints. */
      nodes: Schema.Array(RunNodeSchema),
    }),
  ),
  /** The checkout's runs, newest first, at most {@link CHECKOUT_RECENT_RUNS}
   *  of them. Its head IS `latest.run`, so a face painting a list does not
   *  special-case the first row. */
  recent: Schema.Array(RunRowSchema),
  /** How many runs this checkout has in the catalog — the whole count, not the
   *  number that fit in `recent`. A board collapsing a checkout to one row says
   *  how many it stands for, and a count cut off at the page size would be a
   *  promise the History button then contradicts. */
  total: Schema.Int,
});
export type CheckoutFrame = typeof CheckoutFrameSchema.Type;

/** What a checkout looks like when there is NOTHING to say about it — no runs,
 *  or no service to ask.
 *
 *  Named here, beside the frame, for the reason {@link UNKNOWN_SERVICE} is: a
 *  consumer that has to draw "nothing" needs the shape of nothing to come from
 *  the contract rather than from its own idea of a plausible zero. A relay that
 *  holds this member open while its upstream is absent sends exactly this, so
 *  a face clears rather than keeping the last live frame on screen. */
export const CHECKOUT_NONE: CheckoutFrame = {
  latest: null,
  recent: [],
  total: 0,
};

// ── log tails ───────────────────────────────────────────────────────────────

/**
 * One attempt's log, as a subscribable tail.
 *
 * The COLLECTION is the live read: a browser watching a running node, an agent
 * subscribing to `surface://collections/logTails/<key>`. `log.read` below is
 * the paged read — bytes at an offset, for a caller that wants the whole thing
 * or a specific window. Two members because they answer different questions:
 * "show me what is happening" is unbounded and wants the end, "give me the
 * evidence" is bounded and wants an address.
 *
 * The key is the encoded log key (`@odu/service-client/logKey`), which is what
 * makes this addressable from a host with no cwd.
 */
export const LogTailSchema = Schema.Struct({
  /** The key this tail is for, echoed so a frame is self-describing. */
  key: Schema.String,
  /** The tail's bytes, decoded as text. Bounded — see `LOG_TAIL_BYTES`. */
  text: Schema.String,
  /** Total bytes in the whole log, so a reader can say the tail is a tail. */
  totalBytes: Schema.Int,
  /** Did this attempt's log get its producer's last word? A `false` with a
   *  non-empty tail is the honest "there was more and it is gone". */
  complete: Schema.Boolean,
  /** Can this log still GROW? See {@link LogPageSchema}'s `open`. */
  open: Schema.Boolean,
});
export type LogTail = typeof LogTailSchema.Type;

/** How much of a log a TAIL carries. The same bound the live wire already
 *  promises (`MAX_LOG_CHARS`), stated in bytes because this one is clamped on
 *  a byte budget: a log of box-drawing characters would blow a
 *  character-counted bound by a factor of three. */
export const LOG_TAIL_BYTES = 64 * 1024;

/**
 * IS THERE MORE OF THIS LOG TO READ? The one rule, for every follower.
 *
 * A page carries THREE facts and they are not interchangeable. `eof` is about
 * THIS read — the page reached the end of the file as it stands. `complete` is
 * about the PRODUCER — it said its last word. `open` is about the FUTURE — the
 * file can still grow. A follower needs two of them together, and each face
 * that wrote its own version got a different pair wrong:
 *
 *   - stopping on `!open` alone drops whatever the closing page carried. A read
 *     is bounded by `limit`, so a producer that finished after appending more
 *     than one page hands back `{open: false, eof: false}` with unread bytes
 *     behind it — and the follower discards the rest of the output, including
 *     the final diagnosis, which is the part somebody was reading it for.
 *   - stopping on `eof` alone spins forever on the log of a coordinator that
 *     was killed: that log is at EOF, is not complete, and is never getting
 *     another byte.
 *
 * So: keep reading while the file can still grow, OR while this read did not
 * reach the end. Stop only when both are settled. It cannot spin — with
 * `offset < size` and a positive limit the store always returns at least one
 * byte, so `nextOffset` strictly advances until `eof`.
 */
export function logHasMore(page: Pick<LogPage, "open" | "eof">): boolean {
  return page.open || !page.eof;
}

// ── procedures ──────────────────────────────────────────────────────────────

/** A caller's idempotency key. Present on every mutating verb, and not
 *  optional on `start` and `retry`: those are the two calls whose lost reply
 *  costs a second execution, and a caller that cannot name its request cannot
 *  be told what happened to it. */
const RequestId = Schema.String.check(Schema.isMinLength(1));

/**
 * A checkout's path, as the verbs that take one OUTSIDE `run.start` declare it:
 * a plain string, with the rule (absolute, therefore non-empty) checked by the
 * VERB — `notAbsolute` / the catalog's own guard — rather than by the schema.
 *
 * Because a schema check is not a refusal. It fails the decode as a
 * `SchemaError` before any handler runs, so the caller is told nothing a person
 * can act on, and the board — which sends an empty field rather than greying a
 * button out — would show a defect where the row has a sentence. Loosening an
 * input is additive (2.2).
 */
const CheckoutPath = Schema.String;

const StartInputSchema = Schema.Struct({
  /** ABSOLUTE path of the checkout to run in, ON THE SERVICE'S MACHINE.
   *  Explicit, never the caller's cwd: an MCP host's cwd is not a fact about
   *  what the user meant, and against a daemon on another machine it is not
   *  even a path that exists. From a shell this is `odu ci run --checkout
   *  <path> --sha <sha>`; without those flags the CLI resolves the checkout
   *  it is standing in, which is a claim about the caller's own filesystem. */
  checkout: Schema.String.check(Schema.isMinLength(1)),
  /** The commit the caller believes that checkout is on. Validated before
   *  acceptance — a checkout that has moved on is a REFUSAL, never a quiet
   *  different run. */
  expectedSha: Schema.String.check(Schema.isMinLength(7)),
  requestId: RequestId,
  /**
   * THE BRANCH THAT CLONE SHOULD BE ON, when the caller is handing the
   * service a commit rather than reading one back (PLAN 4.4).
   *
   * Absent — today's rule, unchanged: a checkout that is not already on
   * `expectedSha` is REFUSED. That is the only safe answer about a directory
   * somebody else may be working in, and it is what `odu ci run` means from
   * the checkout you are standing in, which never sends this.
   *
   * Present — the caller is naming a clone the SERVICE keeps (the pod's
   * `/data/checkouts/<repo>`), so the service fetches `origin/<branch>`,
   * refuses unless `expectedSha` is an ancestor of it, and moves the clone to
   * that commit ON that branch. A workflow calling this with the commit it
   * just pushed is the case: the clone has never heard of it yet.
   *
   * ON A BRANCH, never a detached HEAD, because a run's pins are read from
   * the branch its checkout is on — a detached clone pins nothing.
   *
   * A BRANCH NAME, held to git's own grammar and refused with a sentence
   * when it is not one — a name beginning with `-` most of all, because git
   * reads it as an option and this one ends up on a `git fetch` command
   * line.
   */
  branch: Schema.optionalKey(Schema.String),
  /** `recipe[@platform]` selectors. Empty means the whole `[metadata("ci")]`
   *  DAG. */
  selectors: Schema.optionalKey(Schema.Array(Schema.String)),
  platforms: Schema.optionalKey(Schema.Array(Schema.String)),
  /** `P=ADDR` host pins, the same spelling `odu ci run --host` takes. */
  hostPins: Schema.optionalKey(Schema.Array(Schema.String)),
  /**
   * The CALLER's `$ODU_HOSTS`, forwarded verbatim.
   *
   * The service is a per-user singleton, so the process that launches the
   * coordinator is not the process the person typed into, and `loadHosts`
   * reads an environment. Without this field a run resolves its inventory
   * from whatever shell happened to start the daemon — which is how a
   * hermetic test that pins one platform still fanned out to the operator's
   * real builders, and how `$ODU_HOSTS` stopped meaning anything at all.
   *
   * Only this one variable travels: the rest of the chain is `homedir()`, and
   * the daemon is the same user on the same machine, so forwarding the
   * variable makes the coordinator's chain EXACTLY the caller's chain.
   *
   * THREE READINGS, and the third is why an empty string is legal:
   *
   *   - a PATH — resolve hosts from this file.
   *   - `""` — the caller HAS a shell and it has no `$ODU_HOSTS`. Unset on the
   *     child, so the chain falls to `~/.config/odu/hosts.json` the way it
   *     does in that shell. (`loadHosts` already reads `""` as unset, so this
   *     is the same spelling, not a second one.)
   *   - ABSENT — the caller has no shell to speak of: an agent, a browser. It
   *     is expressing no preference, so the SERVICE's own configuration
   *     stands. A service started with an explicit hosts file was configured
   *     on purpose, and a verb that quietly discarded that would be its own
   *     kind of surprise.
   */
  hostsFile: Schema.optionalKey(Schema.String),
  root: Schema.optionalKey(Schema.String),
  noDeps: Schema.optionalKey(Schema.Boolean),
  noStrict: Schema.optionalKey(Schema.Boolean),
  noSnapshot: Schema.optionalKey(Schema.Boolean),
  noPost: Schema.optionalKey(Schema.Boolean),
  /** Take the checkout from a run already live in it. Explicit, because the
   *  default answer to "a run is already going there" is to show the caller
   *  that run rather than to kill it. */
  supersede: Schema.optionalKey(Schema.Boolean),
  /** Park the coordinator at settle instead of tearing down, so its socket
   *  stays answerable after the verdict. The shape an agent's loop wants —
   *  settle, then read — and the one a test uses to observe a settled run
   *  without racing a teardown. */
  linger: Schema.optionalKey(Schema.Boolean),
});
export type StartInput = typeof StartInputSchema.Encoded;

/**
 * What a start ANSWERS with: an addressed receipt.
 *
 * `accepted` is false for the one non-refusal case — the caller asked for a
 * checkout that already has a live run and did not say `supersede`, so odu is
 * showing them that run instead of starting a second one. It is an ANSWER and
 * not a refusal: nothing went wrong, and the run the caller is pointed at is
 * the one they almost certainly wanted.
 */
const StartReceiptSchema = Schema.Struct({
  accepted: Schema.Boolean,
  /** The run this call is about — the one it started, or the one already
   *  running in that checkout. */
  runId: Schema.String,
  requestId: Schema.String,
  /** True when this receipt was REPLAYED from a recorded request rather than
   *  produced by work this call did. */
  replayed: Schema.Boolean,
  sha: Schema.String,
  scope: RunScopeSchema,
  /** Where the coordinator serves, once it does. */
  endpoint: Schema.NullOr(Schema.String),
  /** A cursor positioned at the new run's beginning, so the caller's very next
   *  `run_wait` resumes rather than replaying. */
  cursor: Schema.String,
  /** How independent the coordinator actually is, and why. */
  lifetime: Schema.optionalKey(Schema.String),
  /** Present when `accepted` is false: what the existing run is, so the caller
   *  can decide between observing it and superseding it. */
  existing: Schema.optionalKey(
    Schema.Struct({ runId: Schema.String, sha: Schema.String }),
  ),
});
export type StartReceipt = typeof StartReceiptSchema.Type;

const WaitInputSchema = Schema.Struct({
  runId: Schema.String.check(Schema.isMinLength(1)),
  /** Resume from here. A cursor belonging to another run is REFUSED with a
   *  resync route rather than silently restarted — which matters most exactly
   *  where it is hardest to notice, because a finalized retry mints a NEW run
   *  and an agent that kept its cursor is holding the parent's. */
  after: Schema.optionalKey(Schema.String),
  /** Bounded observation deadline in ms. Reaching it is `still_running`, which
   *  is a fact rather than an error. Defaults to 30 seconds. */
  deadlineMs: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))),
  /** Return only when the run has fully settled, rather than on the first
   *  actionable red. */
  settle: Schema.optionalKey(Schema.Boolean),
  /** Page size for `events`. */
  limit: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))),
});
export type WaitInput = typeof WaitInputSchema.Encoded;

/**
 * The same question as `wait`, asked without waiting.
 *
 * One answer shape, deliberately: `run.read` and `run.wait` return the identical
 * `AttentionAnswer`, because "what is this run's state" has one answer and a
 * second shape for the non-blocking case would be a second thing to keep true.
 * The difference is entirely in whether the service holds the call open.
 *
 * This is what `odu ci history show` is: a bounded read of one run's attention,
 * from the catalog, with no deadline. It used to open the catalog in the
 * caller's own process — beside a daemon reading the same files — which is why
 * it is here.
 */
const ReadInputSchema = Schema.Struct({
  runId: Schema.String.check(Schema.isMinLength(1)),
  after: Schema.optionalKey(Schema.String),
  limit: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))),
});
export type ReadInput = typeof ReadInputSchema.Encoded;

/**
 * The board, filtered on the service's side — one call for "which run".
 *
 * Every face that needed ONE run by where it came from (`odu ci status`,
 * `attach`, `--run latest`, `<sha7>#<seq>`, `history list`) used to read the
 * whole `runs` collection a row per round trip and filter locally, so the cost
 * of naming one run grew with the catalog (juspay/odu#113). The filters are
 * those faces' own, ANDed, and every one absent is the whole board.
 *
 * `checkout` is the SUBJECT of the query, as an absolute path the caller
 * resolved — the same rule `run.start` keeps. This does not scope the surface
 * to a working directory; it names one, explicitly, as data.
 */
const ListInputSchema = Schema.Struct({
  /** ABSOLUTE path of a checkout: only runs started there (`repoRoot`). */
  checkout: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1))),
  /** A commit prefix — see {@link isCommitPrefix} — matched case-insensitively. */
  sha: Schema.optionalKey(Schema.String),
  /** The run's per-commit ordinal — the `#N` in `<sha7>#<seq>`. Requires `sha`. */
  seq: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))),
  /** At most this many rows. `total` still counts every match. */
  limit: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))),
});
export type ListInput = typeof ListInputSchema.Encoded;

/**
 * A commit PREFIX as `run.list` takes it: at least 7 hex digits.
 *
 * One rule, stated on the contract both sides import — the procedure refuses a
 * `sha` that fails it, and the CLI's `<sha7>#<seq>` grammar declines to ask.
 * Two copies of the regex would be two answers to "is this a commit", kept in
 * step by nothing. The procedure keeps its own `bad_input` wording; only the
 * rule is shared.
 */
export const isCommitPrefix = (s: string): boolean => /^[0-9a-fA-F]{7,}$/.test(s);

const ListOutputSchema = Schema.Struct({
  /** Matching rows, newest run first. */
  rows: Schema.Array(RunRowSchema),
  /** How many rows matched before `limit` cut them. */
  total: Schema.Int,
});
export type ListOutput = typeof ListOutputSchema.Type;

/** One node whose failure is still unresolved, with the evidence to act on it.
 *  Every field is the attention payload's own — this surface re-publishes the
 *  catalog's answer rather than deriving a second one, so the browser, the CLI
 *  and `odu ci wait --run` cannot disagree about what is red. */
const FailureSchema = Schema.Struct({
  node: Schema.String,
  attempt: Schema.Int,
  status: Schema.Literals(["failed", "errored"]),
  exitCode: Schema.NullOr(Schema.Int),
  /** The signal the shell's exit status implies (`128 + N`). A READING. */
  signal: Schema.NullOr(Schema.String),
  platform: Schema.String,
  host: Schema.NullOr(Schema.String),
  /** How to ask for this evidence again — the encoded log key, so an agent
   *  echoes rather than reassembles. */
  logKey: Schema.String,
  logComplete: Schema.Boolean,
  logBytes: Schema.Int,
  excerpt: Schema.String,
  /** Where the excerpt came from. `none` means the log was unreadable, which
   *  is reported as itself and never as a passing or flaky node. */
  excerptSource: Schema.Literals(["attempt_log", "none"]),
  excerptTruncated: Schema.Boolean,
});

/**
 * The answer to a wait: attention, and the state it was read against.
 *
 * `reason` is what a caller branches on and it is deliberately not a verdict:
 * `failure` means there is something to act on NOW (which does not mean the
 * run has settled — a red unit lane beside a lane with ninety seconds to go is
 * already actionable), `still_running` means nothing red at the deadline, and
 * `settled` means the whole run is done. A red CI answer is a normal, exit-0
 * answer on every face; only a REFUSAL is an error.
 */
const AttentionAnswerSchema = Schema.Struct({
  dirty: Schema.optionalKey(Schema.Boolean),
  contentSha: Schema.optionalKey(Schema.String),
  runId: Schema.String,
  reason: Schema.Literals(["failure", "still_running", "settled", "owner_lost"]),
  settled: Schema.Boolean,
  passed: Schema.Boolean,
  outcome: Schema.NullOr(RunOutcomeSchema),
  actionable: Schema.Boolean,
  sha: Schema.NullOr(Schema.String),
  scope: Schema.NullOr(RunScopeSchema),
  failures: Schema.Array(FailureSchema),
  /** How many the run HAS, whether or not they all fit in `failures`. */
  failuresTotal: Schema.Int,
  failuresOmitted: Schema.Int,
  /** Feed this back as `after`. */
  cursor: Schema.String,
  /** Events after `cursor` this page did not carry. */
  remaining: Schema.Int,
  hasMore: Schema.Boolean,
  /** Journal lines this reader could not parse. Reported rather than
   *  swallowed, so "nothing happened" and "I could not read what happened"
   *  stay different answers. */
  unreadableEvents: Schema.Int,
  /** This payload is larger than the budget it was asked for — reachable only
   *  because a caller must always be able to drain a journal, so one event is
   *  carried even when nothing else fits. */
  overBudget: Schema.Boolean,
  reportingDebt: Schema.Array(
    Schema.Struct({
      context: Schema.String,
      lastError: Schema.String,
      attempts: Schema.Int,
    }),
  ),
  endpoint: Schema.NullOr(Schema.String),
  /**
   * WHO STARTED THIS RUN (PLAN 4.4) — a login, or `@local` for a loopback
   * caller.
   *
   * On the ANSWER as well as on the board row, because an agent that reads a
   * run through `run_read` and nothing else must be able to answer "whose run
   * is this" without listing the board. Absent for a run recorded before the
   * field.
   */
  actor: Schema.optionalKey(Schema.String),
  /**
   * Whether this run POSTS A COMMIT STATUS for each node it runs, and so
   * whether a re-run of it does. On the answer for the reason `actor` is.
   * Absent for a run recorded before the field.
   */
  posts: Schema.optionalKey(Schema.Boolean),
  /**
   * WHERE THIS RUN PUSHED WHAT IT BUILT (PLAN 4.1) — the bucket a green run
   * warmed, or the sentence saying why it warmed nothing.
   *
   * On the ANSWER, not only on the board row, because an agent that reads a
   * run through `run_read` and nothing else must be able to tell "green, and
   * the cache has it" from "green, and the next machine will build it again".
   */
  push: Schema.optionalKey(
    Schema.Struct({
      ...PushedToSchema.fields,
      /** WHAT THE BUCKET SERVES as a result of this run, summed over its
       *  nodes, and the NAR bytes the uploads cost. The pushes that LANDED
       *  only: a node still pushing, or one whose push failed, adds nothing
       *  to a count that claims the bucket serves it. */
      paths: Schema.Int,
      /**
       * Of `paths`, how many the bucket ALREADY served — so `paths - present`
       * is what this run actually sent. The split is what lets a reader say
       * "3 pushed · 66 present" instead of "69 paths", which claimed
       * sixty-nine closures crossed the network when three did.
       *
       * THE TOTAL IS NOT MOVED, and this is OPTIONAL, for the reason
       * `failedOn` below is: `push` with its `paths` SHIPPED in 2.5. A 2.5
       * daemon answers this struct without this key, and renaming `paths`
       * (or requiring this one) would make every answer about a run with a
       * push target fail to DECODE on a 2.6 client — losing the whole answer
       * to gain one readout. Absent means "this daemon does not record the
       * split"; read it as `0`, which says every path went up, and is what
       * those daemons' own headers claimed.
       */
      present: Schema.optionalKey(Schema.Int),
      bytes: Schema.Int,
      /**
       * The nodes whose push FAILED, in roster order — empty when none did.
       * Without it a reader of a red run cannot tell a recipe that failed
       * from one that passed and could not reach the cache, which are
       * different problems with different fixes.
       *
       * OPTIONAL, and that is the whole reason 2.6 may be a minor. `push`
       * itself shipped in 2.5 — `paths` and `bytes` with it — so a 2.5 daemon
       * ALREADY answers this struct, without this field. A required key here
       * would make a 2.6 client fail to DECODE every `run_read`/`run_wait`
       * answer about a run with a push target, losing the whole answer rather
       * than one readout. Absent means "this daemon does not record which
       * node's push failed"; read it as `[]`, never as "none failed".
       */
      failedOn: Schema.optionalKey(Schema.Array(Schema.String)),
    }),
  ),
});
export type AttentionAnswer = typeof AttentionAnswerSchema.Type;

const RetryInputSchema = Schema.Struct({
  runId: Schema.String.check(Schema.isMinLength(1)),
  /** `ci::unit@plat`, `@plat`, or a recipe name — the same grammar
   *  `odu ci rerun` has always taken. */
  selector: Schema.String.check(Schema.isMinLength(1)),
  requestId: RequestId,
  /** Refuse unless the named node is on exactly this attempt — the guard
   *  against acting on a stale reading of a run that has moved on. Validated
   *  where it can be enforced, not at the caller. */
  expectAttempt: Schema.optionalKey(
    Schema.Struct({
      node: Schema.String,
      attempt: Schema.Int.check(Schema.isGreaterThan(0)),
    }),
  ),
});
export type RetryInput = typeof RetryInputSchema.Encoded;

/** What a retry actually did — and `mode` is the field that matters, because
 *  the caller did not choose it. `live` reset nodes on a coordinator still up;
 *  `relaunched` started a NEW run linked to the one retried, from its recorded
 *  inputs. The two need different next moves and a caller that could not tell
 *  them apart would resume the wrong run. */
const RetryReceiptSchema = Schema.Struct({
  requestId: Schema.String,
  mode: Schema.Literals(["live", "relaunched"]),
  replayed: Schema.Boolean,
  /** The run the caller should now watch. For `relaunched` this is the CHILD. */
  effectiveRun: Schema.String,
  parentRun: Schema.NullOr(Schema.String),
  /** The nodes actually reset — the minimal roots, not the closure. */
  roots: Schema.Array(Schema.String),
  /** Dependants reset as a consequence. Sibling work is preserved and is
   *  deliberately absent from both lists. */
  resetDependants: Schema.Array(Schema.String),
  attempts: Schema.Array(
    Schema.Struct({ node: Schema.String, attempt: Schema.Int }),
  ),
  /** What the effective run's selection covers. A selection is not a pipeline,
   *  and this is where a caller reads which one it got. */
  scope: RunScopeSchema,
  sha: Schema.String,
  cursor: Schema.String,
  lifetime: Schema.optionalKey(Schema.String),
});
export type RetryReceipt = typeof RetryReceiptSchema.Type;

/**
 * What to cancel, spelled as one of three explicit scopes.
 *
 * A tagged union rather than three optional fields, because a request that
 * named both a node and a lane would have to be resolved by precedence — and a
 * precedence rule is exactly how a caller who meant to stop one node stops the
 * whole run. Cancellation is the verb where an ambiguous input costs the most,
 * so it is not expressible.
 */
const CancelScopeSchema = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("run") }),
  Schema.Struct({ kind: Schema.Literal("node"), node: NodeIdSchema }),
  Schema.Struct({
    kind: Schema.Literal("lane"),
    platform: Schema.String.check(Schema.isMinLength(1)),
  }),
]);

const CancelInputSchema = Schema.Struct({
  runId: Schema.String.check(Schema.isMinLength(1)),
  scope: CancelScopeSchema,
  requestId: RequestId,
});
export type CancelInput = typeof CancelInputSchema.Encoded;

const CancelResultSchema = Schema.Struct({
  runId: Schema.String,
  requestId: Schema.String,
  replayed: Schema.Boolean,
  /** What was actually cancelled. Echoed rather than assumed: a caller asking
   *  to cancel a lane on a run whose coordinator has already gone gets
   *  `effective: "nothing"` and the reason, not a cheerful ok. */
  effective: Schema.Literals(["run", "node", "lane", "nothing"]),
  /** Why nothing was cancelled, when nothing was. */
  detail: Schema.NullOr(Schema.String),
});
export type CancelResult = typeof CancelResultSchema.Type;

const LogReadInputSchema = Schema.Struct({
  /** The encoded log key — `@odu/service-client/logKey` owns the format. A run
   *  id, a node and an attempt travel as ONE token so a caller echoes the key
   *  a failure handed it rather than reassembling three fields. */
  key: Schema.String.check(Schema.isMinLength(1)),
  /** Byte offset from the start. NEGATIVE is a tail (`-4096` is the last 4 KiB),
   *  the same spelling `odu ci logs --offset` already takes. */
  offset: Schema.optionalKey(Schema.Int),
  limit: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))),
  /**
   * Wait up to this many ms for the log to grow past the end of this page,
   * rather than answering an empty one at EOF. Absent means answer now — a
   * paged read must never block.
   *
   * **This is the follow, and it is a parameter rather than another verb.** The
   * log's exact analogue of `run.wait`: bounded, resumable, and cursored by a
   * value the CALLER holds (`nextOffset`), so a call that dies is re-issued
   * from where it stopped rather than resumed from state a server was keeping
   * for it. A stream member would have been the obvious shape and is the wrong
   * one — a stream taking an input cannot be a static MCP resource (the same
   * rule that keeps `nodes` off the agent face), so it would have given the
   * browser and the terminal a follow and given an agent nothing.
   *
   * `collections.logTails` is NOT this. It is a live view of the last
   * {@link LOG_TAIL_BYTES}, with no cursor, and a writer that outruns its tick
   * by more than that loses bytes with nothing to say so. "Show me what is
   * happening" and "give me every byte, resumably" are different questions.
   */
  waitMs: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))),
  /**
   * WHICH of the node's two logs: the recipe's output, or the push that sent
   * what it built to the cache. Absent is `"recipe"`, so every existing
   * caller reads exactly what it always read.
   *
   * A PARAMETER rather than a fourth segment in the key, because the key is an
   * address a failure hands out and a caller echoes verbatim — widening it
   * would have retyped a token every agent, every CLI invocation and the
   * browser's address bar already hold. The stream is a choice the READER
   * makes about an address, like `offset`.
   */
  stream: Schema.optionalKey(LogStreamSchema),
});
export type LogReadInput = typeof LogReadInputSchema.Encoded;

const LogPageSchema = Schema.Struct({
  key: Schema.String,
  /** The bytes, decoded as text. */
  text: Schema.String,
  /** Where this page starts in the file. */
  offset: Schema.Int,
  /** Total bytes in the whole log. */
  size: Schema.Int,
  /** Where a caller asks for the next page. Equal to `size` at EOF. */
  nextOffset: Schema.Int,
  eof: Schema.Boolean,
  /** Did the log get its producer's last word? Distinct from `eof`, which is
   *  only about this read: a complete-false log that has been read to its end
   *  is a truncated log, and saying so is the difference between "the recipe
   *  was quiet" and "the evidence is gone". */
  complete: Schema.Boolean,
  /**
   * Can this log still grow? False once the producer said its last word, and
   * false once the run reached a terminal record — after either, nothing will
   * ever append again.
   *
   * THREE facts, not two, and the third is what makes a follow terminate.
   * `eof` is about THIS read, `complete` is about the producer, `open` is about
   * the future. A follower that had to infer the future from the other two
   * would spin forever on the one case that matters most: the log of a writer
   * that was killed, which is not complete, is at EOF, and is never getting
   * another byte.
   */
  open: Schema.Boolean,
});
export type LogPage = typeof LogPageSchema.Type;

// ── the catalog itself ──────────────────────────────────────────────────────

/**
 * The per-user run catalog, as operations rather than as a directory.
 *
 * `odu ci history import` and `odu ci history prune` used to open the catalog
 * and mutate it from the caller's own process, beside a daemon that was
 * reading and writing the same files. That is two writers on one store, and
 * the fact that it mostly worked is not the same as it being safe: a prune
 * deleting a run's directory while the service held its journal open is a race
 * with no owner.
 *
 * These are also the only two verbs on this surface whose SUBJECT is the
 * catalog rather than a run, which is why they get a namespace of their own
 * rather than joining `run.*`.
 */
const CatalogImportInputSchema = Schema.Struct({
  /** ABSOLUTE path of the checkout whose legacy `.ci` records to bring in.
   *  Explicit, never the caller's cwd — the same rule `run.start` keeps. */
  checkout: CheckoutPath,
  dryRun: Schema.optionalKey(Schema.Boolean),
  requestId: RequestId,
});
export type CatalogImportInput = typeof CatalogImportInputSchema.Encoded;

const ImportedRunSchema = Schema.Struct({
  runId: Schema.String,
  /** The `<sha7>#<seq>` a person recognises the run by. */
  ref: Schema.String,
  /** Why it was skipped, for a row that was. Null for one that was imported. */
  reason: Schema.NullOr(Schema.String),
});

const CatalogImportReportSchema = Schema.Struct({
  imported: Schema.Array(ImportedRunSchema),
  skipped: Schema.Array(ImportedRunSchema),
  /** The catalog directory the runs landed in — the service's, which is the
   *  point: a caller cannot import into a catalog nobody is serving. */
  catalog: Schema.String,
  dryRun: Schema.Boolean,
  replayed: Schema.Boolean,
});
export type CatalogImportReport = typeof CatalogImportReportSchema.Type;

const CatalogPruneInputSchema = Schema.Struct({
  /** Positive whole days. Checked by the VERB, not here — see {@link CheckoutPath}. */
  retentionDays: Schema.optionalKey(Schema.Number),
  dryRun: Schema.optionalKey(Schema.Boolean),
  requestId: RequestId,
});
export type CatalogPruneInput = typeof CatalogPruneInputSchema.Encoded;

const CatalogPruneReportSchema = Schema.Struct({
  /** Runs whose evidence was expired. */
  expired: Schema.Array(Schema.String),
  /** Runs inside the window, or held back for a reason — a live owner, most
   *  often. Carried with the reason so "why is this still here" is answerable
   *  without a second call. */
  kept: Schema.Array(
    Schema.Struct({ runId: Schema.String, reason: Schema.String }),
  ),
  retentionDays: Schema.Int,
  dryRun: Schema.Boolean,
  replayed: Schema.Boolean,
});
export type CatalogPruneReport = typeof CatalogPruneReportSchema.Type;

// ── the pipeline a checkout declares ────────────────────────────────────────

/** One recipe in a checkout's CI DAG, as the resolved pipeline sees it.
 *
 *  Re-spelled here rather than imported from `@odu/execution`, and that is not
 *  duplication for its own sake: this package is browser-safe by construction
 *  and may not import the engine. The engine's spec is the AUTHORITY; this is
 *  its projection onto the wire, and the service's own implementation is what
 *  proves the two agree. */
export const TaskRowSchema = Schema.Struct({
  id: NodeIdSchema,
  /** The `[name(...)]` label, when the recipe carries one. */
  name: Schema.NullOr(Schema.String),
  command: Schema.String,
  needs: Schema.Array(NodeIdSchema),
  /** OS attributes constraining where this recipe may run. Empty means any. */
  os: Schema.Array(Schema.String),
  /** Shard count for a sharded recipe; null for an ordinary one. */
  shards: Schema.NullOr(Schema.Int),
});
export type TaskRow = typeof TaskRowSchema.Type;

const PipelineReadInputSchema = Schema.Struct({
  checkout: CheckoutPath,
  root: Schema.optionalKey(Schema.String),
});
export type PipelineReadInput = typeof PipelineReadInputSchema.Encoded;

const PipelineSchema = Schema.Struct({
  checkout: Schema.String,
  name: Schema.String,
  tasks: Schema.Array(TaskRowSchema),
  /** The DAG as Mermaid. Rendered ONCE, here, because `odu ci graph` and a
   *  browser drawing the same pipeline must not be two renderers that drift. */
  mermaid: Schema.String,
});
export type Pipeline = typeof PipelineSchema.Type;

// ── venues: the machines, and the holds on them ─────────────────────────────

/** Who holds a venue lock, and since when. */
export const VenueHolderSchema = Schema.Struct({
  /** `user@short-hostname`. */
  holder: Schema.String,
  /** The run holding it, when a run is. Null for a hand-taken `odu ci lease`. */
  run: Schema.NullOr(Schema.String),
  sinceMs: Schema.Number,
});
export type VenueHolder = typeof VenueHolderSchema.Type;

/**
 * One venue — a slot on one machine, for one platform.
 *
 * A machine with four slots is four rows, because a slot is what a run
 * actually takes: reporting the machine as one "busy" row would make a box with
 * three free slots indistinguishable from a full one.
 */
export const VenueRowSchema = Schema.Struct({
  platform: Schema.String,
  host: Schema.String,
  slot: Schema.Int,
  slots: Schema.Int,
  /** `down` is `unreachable` under the name an operator reads. `local` is a
   *  localhost lane, which takes no remote lock at all. `probing` is a host
   *  that has been DIALLED and has not answered yet: the kept reading is
   *  republished as the probe runs, so the fleet is on screen while an
   *  unreachable box burns its ssh timeout rather than after it. `error` is a
   *  venue that ANSWERED and whose lock cannot be taken — an unopenable lock
   *  file or a failed holder write. Nobody holds that lock, so it will not
   *  free itself the way a `busy` one will. */
  state: Schema.Literals(["probing", "free", "busy", "local", "down", "error"]),
  heldBy: Schema.NullOr(VenueHolderSchema),
  /** Why the probe failed, for a `down` or `error` row. Null otherwise. */
  error: Schema.NullOr(Schema.String),
});
export type VenueRow = typeof VenueRowSchema.Type;

/** Which venues to probe. Empty means every configured platform.
 *
 *  A filter and not decoration: a probe SSH-dials each machine, so
 *  `odu ci hosts` on a big inventory is as slow as the slowest box, and asking
 *  about the one platform you care about should not wait for a datacentre you
 *  do not.
 *
 *  It is also why this input is not `Schema.Struct({})`. An empty struct is
 *  what the verb wanted to say, and `@kolu/surface-cli` cannot project one —
 *  `odu surface --help` fails outright on it, which is the sort of thing only
 *  running the built binary tells you. */
const VenueProbeInputSchema = Schema.Struct({
  platforms: Schema.optionalKey(Schema.Array(Schema.String)),
  /**
   * The CALLER's `$ODU_HOSTS`, on the same three readings `run.start` takes it
   * on — a path, `""` for "my shell has none", absent for "I have no shell,
   * use the service's own".
   *
   * Present on EVERY verb that resolves a host inventory, because the service
   * is a per-user singleton and the ports resolve that inventory in the
   * SERVICE's process. Without it, `ODU_HOSTS=A odu ci hosts` and
   * `ODU_HOSTS=A odu ci run` addressed different fleets — the first the
   * daemon's, the second the caller's — which is a disagreement about what
   * machines exist, reported by two commands a person would reasonably expect
   * to agree.
   */
  hostsFile: Schema.optionalKey(Schema.String),
});
export type VenueProbeInput = typeof VenueProbeInputSchema.Encoded;

const VenueProbeOutputSchema = Schema.Struct({
  /** The hosts file that won, or null when none existed. */
  source: Schema.NullOr(Schema.String),
  /** Configuration problems worth reporting but not worth refusing over — a
   *  pool mixing localhost with remote hosts, most of all. Reported here
   *  because the inventory view is where an operator diagnoses their hosts
   *  file, and before this the rule's only messenger was a run that refused
   *  later. */
  warnings: Schema.Array(Schema.String),
  rows: Schema.Array(VenueRowSchema),
});

/**
 * THE LAST PROBE, as a FACT — what the Machines page reads on open.
 *
 * A probe SSH-dials every machine it is asked about, so a page that fired one
 * per open would cost a fleet's worth of connections per glance, and wait on
 * the slowest unreachable box. So the service keeps the answer of the most
 * recent `venue.probe` of ITS OWN fleet — a probe with no caller `hostsFile`;
 * one naming a caller's file is that person's machines and is answered but not
 * kept — on this cell, with WHEN and FOR WHICH platforms, and the page draws
 * that with its age and offers "probe now". `null` until the first probe since the daemon
 * started. Read-only on the wire: the service is its one writer.
 */
export const VenueReadingSchema = Schema.NullOr(
  Schema.Struct({
    /** When the probe answered. */
    at: Schema.Number,
    /** The platforms it was narrowed to; empty means every configured one. */
    platforms: Schema.Array(Schema.String),
    source: Schema.NullOr(Schema.String),
    warnings: Schema.Array(Schema.String),
    rows: Schema.Array(VenueRowSchema),
  }),
);
export type VenueReading = typeof VenueReadingSchema.Type;
export type VenueProbeOutput = typeof VenueProbeOutputSchema.Type;

const VenueHoldInputSchema = Schema.Struct({
  /** The checkout the hold is FOR. A lease is recorded per checkout because
   *  that is what a subsequent `odu ci run` there consults. */
  checkout: CheckoutPath,
  /** Empty means every configured platform. */
  platforms: Schema.optionalKey(Schema.Array(Schema.String)),
  /**
   * The CALLER's `$ODU_HOSTS`, on the same three readings `run.start` takes it
   * on — a path, `""` for "my shell has none", absent for "I have no shell,
   * use the service's own".
   *
   * Present on EVERY verb that resolves a host inventory, because the service
   * is a per-user singleton and the ports resolve that inventory in the
   * SERVICE's process. Without it, `ODU_HOSTS=A odu ci hosts` and
   * `ODU_HOSTS=A odu ci run` addressed different fleets — the first the
   * daemon's, the second the caller's — which is a disagreement about what
   * machines exist, reported by two commands a person would reasonably expect
   * to agree.
   */
  hostsFile: Schema.optionalKey(Schema.String),
  /** Do not queue behind an existing holder — answer `waiting` and return. */
  noWait: Schema.optionalKey(Schema.Boolean),
  /** Correlates a call with its answer in the service's log. NOT an
   *  idempotency key, and the three venue/protect verbs are the only mutations
   *  here where that distinction is worth spelling out: taking a hold you
   *  already hold, dropping one you already dropped, and writing a ruleset that
   *  already says what you asked for are all indistinguishable from doing it
   *  once. There is nothing for a receipt to protect, so none is claimed — and
   *  no `replayed` is reported, because a caller could never observe it true. */
  requestId: RequestId,
});
export type VenueHoldInput = typeof VenueHoldInputSchema.Encoded;

const VenueHoldOutputSchema = Schema.Struct({
  results: Schema.Array(
    Schema.Struct({
      platform: Schema.String,
      status: Schema.Literals(["held", "waiting", "already"]),
      host: Schema.NullOr(Schema.String),
      /** The holder process, which is now the SERVICE's child rather than the
       *  caller's — a hold outlives the shell that asked for it, which is the
       *  whole reason to take one. */
      holderPid: Schema.NullOr(Schema.Int),
      waitingBehind: Schema.NullOr(VenueHolderSchema),
      message: Schema.String,
    }),
  ),
  /** TRUE when this answer came from the request's RECEIPT rather than from
   *  work this call did. The mutation happened once; you are being told what it
   *  did. A caller that cannot tell the two apart cannot tell whether its first
   *  attempt landed, which is the whole reason it repeated the call. */
  replayed: Schema.Boolean,
});
export type VenueHoldOutput = typeof VenueHoldOutputSchema.Type;

const VenueReleaseInputSchema = Schema.Struct({
  checkout: CheckoutPath,
  platforms: Schema.optionalKey(Schema.Array(Schema.String)),
  /** The caller's `$ODU_HOSTS` — see `venue.hold`. A release resolves the same
   *  inventory a hold did, and the two disagreeing about which fleet a platform
   *  names is how a hold becomes unreleasable. */
  hostsFile: Schema.optionalKey(Schema.String),
  requestId: RequestId,
});
export type VenueReleaseInput = typeof VenueReleaseInputSchema.Encoded;

const VenueReleaseOutputSchema = Schema.Struct({
  released: Schema.Array(
    Schema.Struct({
      platform: Schema.String,
      /** `nothing` is an ANSWER: releasing a platform nobody held is not an
       *  error, and telling the caller it worked would be a lie about state
       *  they are about to act on. */
      effective: Schema.Literals(["released", "nothing"]),
      host: Schema.NullOr(Schema.String),
      detail: Schema.NullOr(Schema.String),
    }),
  ),
  /** TRUE when this answer came from the request's RECEIPT rather than from
   *  work this call did. The mutation happened once; you are being told what it
   *  did. A caller that cannot tell the two apart cannot tell whether its first
   *  attempt landed, which is the whole reason it repeated the call. */
  replayed: Schema.Boolean,
});
export type VenueReleaseOutput = typeof VenueReleaseOutputSchema.Type;

// ── branch protection ───────────────────────────────────────────────────────

const ProtectInputSchema = Schema.Struct({
  checkout: CheckoutPath,
  /** The branch to protect. Absent means the repository's default branch,
   *  which the service resolves from the forge. */
  branch: Schema.optionalKey(Schema.String),
  /** The platform set whose lanes become required contexts. Absent DERIVES it
   *  from the hosts file, which is a machine-local fact rather than a repo one
   *  — so a derived set is reported in `derivedFrom` and a caller can refuse
   *  it. */
  platforms: Schema.optionalKey(Schema.Array(Schema.String)),
  /** The CALLER's `$ODU_HOSTS`, on the same three readings `run.start` takes
   *  it on — a path, `""` for "my shell has none", absent for "I have no
   *  shell, use the service's own". Present here for the same reason it is
   *  present there: the platform set is DERIVED from the hosts file when
   *  `platforms` is absent, and that derivation runs in the service, whose
   *  environment belongs to whoever started it. */
  hostsFile: Schema.optionalKey(Schema.String),
  /** Compute and report the contexts without writing anything. */
  dryRun: Schema.optionalKey(Schema.Boolean),
  /** Create the branch's ruleset when there is none. Explicit, because
   *  creating protection somebody did not ask for is not a recovery. */
  create: Schema.optionalKey(Schema.Boolean),
  requestId: RequestId,
});
export type ProtectInput = typeof ProtectInputSchema.Encoded;

const ProtectOutputSchema = Schema.Struct({
  /** `owner/repo`, once the forge has been consulted. NULL under `dryRun`:
   *  the required contexts are the checkout's recipes crossed with a platform
   *  set, which is knowable from the checkout alone — so a dry run answers
   *  without a network round trip and without needing a GitHub remote at all.
   *  Making these non-nullable would have turned "show me what this would
   *  require" into a command that fails on a repository with no origin, which
   *  is exactly the repository somebody is most likely to be experimenting in. */
  repo: Schema.NullOr(Schema.String),
  branch: Schema.NullOr(Schema.String),
  /** Exactly the contexts `odu ci run` posts for this platform set. */
  contexts: Schema.Array(Schema.String),
  /** The ruleset that carries them, once one does. */
  rulesetId: Schema.NullOr(Schema.Int),
  applied: Schema.Boolean,
  created: Schema.Boolean,
  dryRun: Schema.Boolean,
  /** The hosts file a derived platform set came from — null when the caller
   *  named the platforms, which is the case a repo should be pinned to. */
  derivedFrom: Schema.NullOr(Schema.String),
  detail: Schema.NullOr(Schema.String),
  /** TRUE when this answer came from the request's RECEIPT rather than from
   *  work this call did. The mutation happened once; you are being told what it
   *  did. A caller that cannot tell the two apart cannot tell whether its first
   *  attempt landed, which is the whole reason it repeated the call. */
  replayed: Schema.Boolean,
});
export type ProtectOutput = typeof ProtectOutputSchema.Type;

// ── the surface ─────────────────────────────────────────────────────────────

/** THE IDENTITY CELL, declared once for the two roots that serve it: the runs'
 *  surface below, and {@link oduHostSurface} on a daemon that has no runs. One
 *  declaration is one tag (`surface/service/…`), so every client's handshake
 *  reads either root the same way. */
const SERVICE_CELL = { schema: ServiceCellSchema, default: UNKNOWN_SERVICE } as const;

/**
 * THE HOST'S IDENTITY, AND NOTHING ELSE — the wire's root on a daemon that
 * mounts no runs (`odu cache serve`, issue #204).
 *
 * Every client adopts a daemon by reading `service` first (`admitService`
 * judges the rows it names), so a root with no runs still has to answer it;
 * it is the only member a daemon owes whatever it mounts. Its `rows` then name
 * what is there — `cache` and the host's `metrics`, no `ci` — and a face that
 * needs the runs is refused by name rather than meeting `unknown verb`.
 */
export const oduHostSurface = defineSurface({ cells: { service: SERVICE_CELL } });

export const oduServiceSurface = defineSurface({
  cells: {
    service: SERVICE_CELL,
    venues: { schema: VenueReadingSchema, default: null, verbs: ["get"] },
  },
  collections: {
    runs: {
      keySchema: Schema.String,
      schema: RunRowSchema,
      // `deltas` on top of the default set, because the BOARD is the one member
      // a reader follows rather than samples: a browser painting forty rows and
      // a `odu surface watch runs` in a terminal both want "here is the set,
      // then here is what changed", and without this verb each would have to
      // re-read every row to notice one moved. `logTails` deliberately has no
      // deltas — its key set is what happens to be watched, so a delta stream
      // over it would describe subscriptions rather than runs.
      verbs: ["keys", "get", "upsert", "delete", "deltas"],
    },
    logTails: { keySchema: Schema.String, schema: LogTailSchema },
  },
  streams: {
    nodes: {
      inputSchema: Schema.Struct({ runId: Schema.String }),
      outputSchema: NodesFrameSchema,
    },
    /** ONE CHECKOUT, whole — addressed by the absolute path a run was started
     *  in. The input is a stable KEY (a path), never a live fact, so a relay
     *  that re-subscribes after a dropped transport replays an input that is
     *  still true. */
    checkout: {
      inputSchema: Schema.Struct({ repoRoot: Schema.String }),
      outputSchema: CheckoutFrameSchema,
    },
  },
  procedures: {
    run: {
      start: {
        input: StartInputSchema,
        output: StartReceiptSchema,
        error: REFUSES,
      },
      wait: {
        input: WaitInputSchema,
        output: AttentionAnswerSchema,
        error: REFUSES,
      },
      read: {
        input: ReadInputSchema,
        output: AttentionAnswerSchema,
        error: REFUSES,
      },
      list: {
        input: ListInputSchema,
        output: ListOutputSchema,
        error: REFUSES,
      },
      retry: {
        input: RetryInputSchema,
        output: RetryReceiptSchema,
        error: REFUSES,
      },
      cancel: {
        input: CancelInputSchema,
        output: CancelResultSchema,
        error: REFUSES,
      },
    },
    log: {
      read: { input: LogReadInputSchema, output: LogPageSchema, error: REFUSES },
    },
    catalog: {
      import: {
        input: CatalogImportInputSchema,
        output: CatalogImportReportSchema,
        error: REFUSES,
      },
      prune: {
        input: CatalogPruneInputSchema,
        output: CatalogPruneReportSchema,
        error: REFUSES,
      },
    },
    pipeline: {
      read: {
        input: PipelineReadInputSchema,
        output: PipelineSchema,
        error: REFUSES,
      },
    },
    venue: {
      probe: {
        input: VenueProbeInputSchema,
        output: VenueProbeOutputSchema,
        error: REFUSES,
      },
      hold: {
        input: VenueHoldInputSchema,
        output: VenueHoldOutputSchema,
        error: REFUSES,
      },
      release: {
        input: VenueReleaseInputSchema,
        output: VenueReleaseOutputSchema,
        error: REFUSES,
      },
    },
    protect: {
      apply: {
        input: ProtectInputSchema,
        output: ProtectOutputSchema,
        error: REFUSES,
      },
    },
  },
});

type ServiceSF = SurfaceTypes<typeof oduServiceSurface.spec>;
export type ServiceSnapshot = ServiceSF["cells"]["service"]["Value"];
export type NodesStreamInput = ServiceSF["streams"]["nodes"]["InputWire"];
export type CheckoutStreamInput = ServiceSF["streams"]["checkout"]["InputWire"];

/** The service face — `runs`, `logTails`, `nodes`, `checkout`, and every
 *  procedure. */
export type OduServiceClient = SurfaceClientOf<typeof oduServiceSurface.spec>;

/** Build the service face over any dispatch. ONE cast, here, so no consumer
 *  writes its own: the runtime object carries every member the type names
 *  (minted by `defineSurface`'s own tag algebra); the cast only tells the
 *  compiler which projection of that walk it is looking at. The same idiom
 *  `oduClientOver` keeps for the coordinator surface, and for the same
 *  reason. */
export function oduServiceClientOver(
  dispatch: SurfaceDispatch,
): OduServiceClient {
  return buildSurfaceFace(
    oduServiceSurface,
    dispatch,
  ) as unknown as OduServiceClient;
}
