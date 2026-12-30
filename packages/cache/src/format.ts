/**
 * WHAT THE CACHE VIEW SAYS — the sentences and the table rows `./face` draws,
 * in a plain module beside it.
 *
 * Pure, and plain `.ts`, so `./face.test.ts` pins the wording and the rows by
 * importing them, without loading the view itself, which only Solid's
 * compiler can build. `./face` is the only other reader.
 */

import { ago, ahead, bytes } from "@odu/cordis/format";
import {
  type CacheBucket,
  type CacheKeptBy,
  type CacheMigration,
  type CachePath,
  type CachePaths,
  storePathParts,
} from "./surface";

/**
 * WHO ANSWERS A READ OF THIS BUCKET, as the facts line says it (PLAN 2.8).
 *
 * `readsFrom` is the row's own answer and the URL beside it is where it
 * points, so the sentence names the HOST rather than repeating the whole
 * substituter line the "Use it" block already carries. Exported and pure, so
 * both halves are pinned by a unit test rather than by reading JSX.
 */
export function readsFromText(bucket: Pick<CacheBucket, "readsFrom" | "url">): string {
  if (bucket.readsFrom !== "store") return "reads served by odu";
  try {
    return `reads served from ${new URL(bucket.url).host}`;
  } catch {
    // A URL this row could not parse is still the fact it advertised; printing
    // it whole beats printing nothing where a person is checking a domain.
    return `reads served from ${bucket.url}`;
  }
}

/**
 * WHAT AN EMPTY CACHE SAYS, to whoever is looking — the one sentence that
 * depends on the person rather than on the data. Exported and pure so the three
 * answers are pinned by a unit test rather than by reading JSX.
 */
export function emptyBucketsText(viewer: { canAdminister: boolean; local: boolean }): string {
  // No door: the person at this machine owns it, and a shell is how they have
  // always done it — the form below works too, with the root token.
  if (viewer.local) {
    return "No buckets yet — odu surface cache bucket_create makes one, or use the form below.";
  }
  if (viewer.canAdminister) return "No buckets yet — name one in the form below to create it.";
  return "There are no buckets yet.";
}

/**
 * ONE LINE OF THE PATHS TABLE — a package, or a single path.
 *
 * GROUPED is the default because a bucket is mostly one package over and
 * over: a screen of `odu-base-0.1.0` six times, `odu-runner` five times and
 * `odu-web-ui` three times says nothing about what is in the bucket.
 *
 * BOTH KINDS ARE COUNTED BY THE ROW. A group's `versions`, `bytes` and `hits`
 * are the bucket's, counted in SQL over everything that matched the filter —
 * never over the page on screen, which would state one number and then change
 * it at **Show 100 more**. An ungrouped path is the same shape with one
 * version, so the table draws one kind of row either way.
 */
export interface PathRow {
  /** The package name, which is also the key its disclosure is held by. */
  readonly name: string;
  /** The NEWEST version's store path: what the hash cell shows and copies. */
  readonly storePath: string;
  /** How many versions the BUCKET holds — 1 for an ungrouped path. */
  readonly versions: number;
  readonly bytes: number;
  readonly hits: number;
  readonly pushed: number;
  readonly wanted: number;
  /** WHAT BUILT IT, as the push stated it: the run that put it there and the
   *  commit it was built from, or null where nothing was said. A group's are
   *  the NEWEST version's, read off the same row the hash is. */
  readonly run: string | null;
  readonly commit: string | null;
  /** WHAT KEEPS IT, and until when (cache 4.9) — the row's verdict, never
   *  the page's: a page holding twenty rows cannot see the reference graph.
   *  A group's is its version held longest. Null from an older daemon. */
  readonly keptBy: CacheKeptBy | null;
}

/**
 * ONE STORED PATH AS A ROW, and the NAME is the caller's.
 *
 * A path listed on its own is labelled by its package; one listed UNDER its
 * package's row is labelled by nothing, because the row above it already says
 * the name. Everything else is the same reading of the same answer, and said
 * twice — once for the ungrouped page, once for an open package's versions —
 * it was two places to correct when a column moved.
 */
export const pathRow = (path: CachePath, name: string): PathRow => ({
  name,
  storePath: path.storePath,
  versions: 1,
  bytes: path.narSize,
  hits: path.hits,
  pushed: path.created,
  wanted: path.lastWanted,
  // A DAEMON OLDER THAN 4.7 ANSWERS NEITHER FIELD, and a path pushed before
  // this said nothing: both read as "unknown", which the cells draw as empty.
  run: path.run ?? null,
  commit: path.commit ?? null,
  keptBy: path.keptBy ?? null,
});

/**
 * THE TABLE, FROM THE PAGE THE ROW ANSWERED — a view, and only a view.
 *
 * Grouping, aggregation and order are the row's (`bucket.paths` takes
 * `group`, `sort` and `descending`), so this is the one mapping left: two
 * answer shapes into the one row the table draws.
 */
export function pathRows(page: CachePaths): readonly PathRow[] {
  if (page.groups !== undefined) {
    return page.groups.map((group) => ({
      name: group.name,
      storePath: group.storePath,
      versions: group.versions,
      bytes: group.bytes,
      hits: group.hits,
      pushed: group.pushed,
      wanted: group.wanted,
      run: group.run ?? null,
      commit: group.commit ?? null,
      keptBy: group.keptBy ?? null,
    }));
  }
  return page.paths.map((path) => pathRow(path, storePathParts(path.storePath).name));
}

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * WHY A PATH IS STILL HERE, AND WHEN IT GOES — a cell short enough to scan
 * down a column, and the whole sentence as its `title`.
 *
 * The VERDICT is the row's (`kind`, decided when the page was answered); the
 * "in 83d" is drawn against the page's clock from the absolute `until`, the
 * way `wanted` is. `retentionDays` is the bucket's, and it is what turns
 * `until` back into the moment the clock was last wound: `until` is that
 * want plus the bucket's days, for the path's own clock and for `via`'s.
 *
 * `grouped` is a package row of several versions, which shows the one held
 * longest and says so. Exported and pure, so the wording is pinned by a unit
 * test rather than by reading JSX.
 */
export function keptByText(
  keptBy: CacheKeptBy,
  now: number,
  options: { grouped: boolean; retentionDays: number },
): { cell: string; title: string } {
  const leaves = `leaves at the first collection after ${new Date(keptBy.until).toISOString().slice(0, 10)}`;
  const wanted = ago(keptBy.until - options.retentionDays * DAY_MS, now);
  // A PACKAGE ROW says whose verdict it is showing; a path's says nothing more.
  const said = (cell: string, title: string): { cell: string; title: string } => ({
    cell,
    title: options.grouped ? `${title} — the version held longest; open the row for each` : title,
  });
  switch (keptBy.kind) {
    case "pin": {
      const [first, ...rest] = keptBy.pins;
      const one = rest.length === 0;
      return said(
        `pin ${first ?? ""}${one ? "" : ` +${rest.length}`}`,
        `held by ${one ? "the pin" : "the pins"} ${keptBy.pins.join(", ")}; ` +
          `it stays until ${one ? "the pin is" : "every one of them is"} deleted or re-pointed; ` +
          `after that: ${now > keptBy.until ? "the next collection" : ahead(keptBy.until, now)}`,
      );
    }
    case "retention":
      return said(
        `retention · ${ahead(keptBy.until, now)}`,
        `wanted ${wanted}; the bucket keeps a path ${options.retentionDays} ` +
          `day${options.retentionDays === 1 ? "" : "s"} after the last want; ${leaves}`,
      );
    case "reference":
      return said(
        `reference · ${ahead(keptBy.until, now)}`,
        `${keptBy.via ?? "a path"} still needs it, and was wanted ${wanted}; ${leaves}`,
      );
    case "nothing":
      return said(
        "nothing · next collection",
        `expired ${ago(keptBy.until, now)}; nothing references it and no pin holds it; ` +
          "the daily collection or Run GC takes it",
      );
  }
}

/**
 * A MOVE IN PROGRESS, as one sentence (PLAN 2.8).
 *
 * The three states are three different things to be waiting for — the copy,
 * the moment the bucket changes hands, and the old copies going away — so the
 * sentence names which, rather than printing a bar that means "something is
 * happening". Exported and pure: the wording is pinned by a unit test, and
 * the panel below is then only the subscription.
 */
export function migrationText(migration: CacheMigration): string {
  const progress =
    `${migration.copied} of ${migration.total} object${migration.total === 1 ? "" : "s"}` +
    `, ${bytes(migration.bytes)}`;
  switch (migration.state) {
    case "copying":
      return `Copying to ${migration.to}: ${progress}.`;
    case "flipping":
      return `Flipping to ${migration.to}: ${progress}.`;
    default:
      return `Deleting the old copies on the way to ${migration.to}: ${progress}.`;
  }
}

/**
 * WHAT A PIN'S NAME SAYS.
 *
 * A pin CI keeps current is named by the push action, never typed:
 * `<owner>/<repo>@<ref>/<system>`. That is three facts in one string, and a
 * flat list of forty of them is forty strings a person reads character by
 * character to find the one branch they care about. Split here so the page
 * can group by the repository and draw the ref and the system as what they
 * are.
 *
 * A name that is NOT that shape is a person's own (`release-1.2`), and it
 * keeps its whole name: inventing a repository for it would be a guess
 * printed as a fact.
 */
export interface PinName {
  /** `<owner>/<repo>`, or null for a hand-made pin. */
  readonly repo: string | null;
  /** The ref the push was on, or the whole name when there is no repo. */
  readonly ref: string;
  readonly system: string | null;
}

/**
 * SPLIT, NEVER MATCHED — and that is a security property, not a style.
 *
 * This was one regex with `.+` between the `@` and the last `/`. A pin name
 * arrives from the API, so it is input; CodeQL's `js/polynomial-redos` is
 * right that `!/!/!/!/…` makes that pattern backtrack quadratically, and a
 * bucket holding one hostile pin would hang the tab that listed it.
 *
 * A regex was buying nothing here. Three index scans answer the same
 * question in one pass of the string, and each shape check below is a
 * bounded test on a slice:
 *
 *   - the repo is everything before the FIRST `@`, and must be
 *     `<owner>/<name>` — exactly one slash, neither half empty;
 *   - the system is everything after the LAST `/` of the rest, and must look
 *     like a Nix double (`x86_64-linux`): hyphenated, no whitespace;
 *   - the ref is what is left between them, and MAY contain slashes
 *     (`release/2.0`), which is why the system is taken from the end.
 *
 * A name that fails any of them is somebody's own and keeps all of itself:
 * inventing a repository for `release-1.2` would be a guess printed as a
 * fact.
 */
export function pinName(name: string): PinName {
  const whole: PinName = { repo: null, ref: name, system: null };
  const at = name.indexOf("@");
  if (at <= 0) return whole;

  const repo = name.slice(0, at);
  const slash = repo.indexOf("/");
  if (slash <= 0 || slash === repo.length - 1) return whole;
  if (repo.indexOf("/", slash + 1) !== -1) return whole;
  if (hasSpace(repo)) return whole;

  const rest = name.slice(at + 1);
  const last = rest.lastIndexOf("/");
  if (last <= 0 || last === rest.length - 1) return whole;
  const system = rest.slice(last + 1);
  if (!system.includes("-") || hasSpace(system)) return whole;

  return { repo, ref: rest.slice(0, last), system };
}

/** Whitespace, without a pattern: every check in {@link pinName} is a single
 *  pass, and a `\s` test is the one place a regex could creep back in. */
function hasSpace(text: string): boolean {
  for (const ch of text) if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r") return true;
  return false;
}
