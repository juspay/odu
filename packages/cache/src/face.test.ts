/**
 * THE COMPILER IS PART OF THIS VIEW TOO.
 *
 * `./face` is Solid JSX in a package that is mostly not — and it ships into
 * `@odu/web-ui`'s bundle, where `scripts/build-web-ui.ts` claims every `.tsx`
 * there is. That is what makes a compiler check worth repeating here: the day
 * the view moves again, or a bundler changes its loader, the failure is a page
 * that looks right in a screenshot and loses the caret in a field, the focus
 * ring on a button and the scroll position of a list somebody was reading. It
 * passes a typecheck and it bundles.
 *
 * The claim is the same one `@odu/web-ui`'s `compile.test.ts` makes for its own
 * views, over the same pinned compiler: DOM-mode Solid, cloned templates, no
 * `jsx-runtime`. The compiler is reached through the ROOT's toolchain — it is a
 * build-time dependency, never a runtime one.
 */

import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { describe, expect, it } from "bun:test";
import type { CacheMigration } from "./surface";

const require_ = createRequire(import.meta.url);
const babel = require_("@babel/core") as {
  transformSync: (
    code: string,
    options: Record<string, unknown>,
  ) => { code?: string | null } | null;
};
const solidPlugin: unknown = require_("@solidjs/babel-plugin");
const typescriptPreset: unknown = require_("@babel/preset-typescript");

describe("the Solid compiler that builds the Cache view", () => {
  it("compiles ./face to cloned templates, not to component calls", () => {
    const source = readFileSync(join(import.meta.dirname, "face.tsx"), "utf-8");
    const out = babel.transformSync(source, {
      filename: "face.tsx",
      babelrc: false,
      configFile: false,
      plugins: [[solidPlugin, {}]],
      presets: [[typescriptPreset, { isTSX: true, allExtensions: true }]],
    });
    const code = out?.code;
    expect(code).toBeTruthy();
    // `template` is the clone-a-parsed-fragment helper: its presence is the
    // signature of the DOM-mode Solid transform.
    expect(code).toContain('from "@solidjs/web"');
    expect(code).toContain("_$template(");
    // The tell of a generic React-shaped transform, which would bundle and
    // render and re-run the whole component on every update.
    expect(code).not.toContain("jsx-runtime");
  });
});

/**
 * WHAT AN EMPTY CACHE SAYS DEPENDS ON WHO IS LOOKING — and a mistake here is a
 * sentence pointing a member at a form they cannot see, or an admin at a verb
 * they do not need. Pure, so it is pinned here rather than in a browser.
 */
describe("the empty state names what this person can do", () => {
  it("points an admin at the form below it", async () => {
    const { emptyBucketsText } = await import("./format");
    expect(emptyBucketsText({ canAdminister: true, local: false })).toContain("form below");
    expect(emptyBucketsText({ canAdminister: true, local: false })).not.toContain("odu cache");
  });

  it("tells a member only that there are none", async () => {
    const { emptyBucketsText } = await import("./format");
    expect(emptyBucketsText({ canAdminister: false, local: false })).toBe(
      "There are no buckets yet.",
    );
  });

  it("keeps the API verb only for a daemon with no door", async () => {
    const { emptyBucketsText } = await import("./format");
    expect(emptyBucketsText({ canAdminister: true, local: true })).toContain(
      "odu surface cache bucket_create",
    );
  });
});

/**
 * A PIN'S NAME IS THREE FACTS, and the page reads them out of it.
 *
 * CI never types a pin name: the push action derives
 * `<owner>/<repo>@<ref>/<system>`, so a busy bucket's list is forty of them
 * and the table draws the ref and the system as the separate things they
 * are. The parse is pure, so it is pinned here rather than in a browser.
 *
 * The cases that matter are the ones a regex gets wrong: a ref with a slash
 * in it (`release/2.0`), which is legal and common, and a name that is NOT a
 * derived one at all — inventing a repository for `release-1.2` would be a
 * guess printed as a fact.
 */
describe("a pin's name is split into the facts it carries", () => {
  it("splits a derived name into repository, ref and system", async () => {
    const { pinName } = await import("./format");
    expect(pinName("juspay/odu@master/x86_64-linux")).toEqual({
      repo: "juspay/odu",
      ref: "master",
      system: "x86_64-linux",
    });
  });

  it("keeps a slash inside the ref, where it belongs", async () => {
    const { pinName } = await import("./format");
    const parsed = pinName("juspay/odu@release/2.0/aarch64-darwin");
    expect(parsed.ref).toBe("release/2.0");
    expect(parsed.system).toBe("aarch64-darwin");
  });

  it("invents no repository for a pin somebody named by hand", async () => {
    const { pinName } = await import("./format");
    expect(pinName("release-1.2")).toEqual({ repo: null, ref: "release-1.2", system: null });
  });
});

/**
 * A HOSTILE NAME IS JUST A NAME — bounded, whatever it looks like.
 *
 * The parse used to be a regex with `.+` between the `@` and the last `/`,
 * and CodeQL was right about it: `a/b@!/!/!/…` is quadratic backtracking,
 * and a pin name comes off the API, so a bucket with one of these in it
 * would hang the tab that listed it. The parse is three index scans now, so
 * the claim is a BUDGET rather than a shape — ten thousand slashes, answered
 * at once, and still answered correctly.
 */
describe("a pin name is parsed in one pass", () => {
  it("answers a pathological name promptly, and reads it as nobody's repository", async () => {
    const { pinName } = await import("./format");
    const hostile = `a/b@${"!/".repeat(10_000)}`;
    const started = performance.now();
    const parsed = pinName(hostile);
    const took = performance.now() - started;
    // A trailing `/` means no system, so the whole string is the name.
    expect(parsed).toEqual({ repo: null, ref: hostile, system: null });
    expect(took, `the parse took ${took}ms on a 20k-character name`).toBeLessThan(100);
  });

  it("still finds the system when a hostile ref ends in one", async () => {
    const { pinName } = await import("./format");
    const name = `a/b@${"!/".repeat(10_000)}x86_64-linux`;
    const started = performance.now();
    const parsed = pinName(name);
    const took = performance.now() - started;
    expect(parsed.repo).toBe("a/b");
    expect(parsed.system).toBe("x86_64-linux");
    expect(took, `the parse took ${took}ms on a 20k-character name`).toBeLessThan(100);
  });
});

/**
 * WHERE A READ IS ANSWERED is the fact 2.8 added to the bucket page, and it is
 * the one fact on that line a person checks after binding a domain: a bucket
 * whose reads still come from odu looks identical otherwise. What is pinned
 * here is the HOST it extracts from a substituter URL — the part that can be
 * wrong — and not the sentence it is put in.
 */
describe("the facts line says who answers a read", () => {
  it("names the store's host when the reads left odu", async () => {
    const { readsFromText } = await import("./format");
    expect(
      readsFromText({ readsFrom: "store", url: "https://cache.example.org/kolu" }),
    ).toBe("reads served from cache.example.org");
  });

  it("keeps the port, because a host with one is a different origin", async () => {
    const { readsFromText } = await import("./format");
    expect(readsFromText({ readsFrom: "store", url: "http://localhost:9000/kolu" })).toBe(
      "reads served from localhost:9000",
    );
  });

  it("prints a URL it could not parse rather than nothing", async () => {
    const { readsFromText } = await import("./format");
    expect(readsFromText({ readsFrom: "store", url: "not a url" })).toBe(
      "reads served from not a url",
    );
  });
});

/**
 * THE ONE COMPUTATION IN A MOVE'S SENTENCE is its count: "1 object" against
 * "12 objects", on a number that arrives from the row. The wording around it
 * is wording, and is not pinned.
 */
describe("a migration counts what it has moved", () => {
  const moving = (over: Partial<CacheMigration> = {}): CacheMigration => ({
    to: "r2",
    state: "copying",
    copied: 12,
    total: 40,
    bytes: 3_100_000,
    ...over,
  });

  it("keeps the plural for a bucket with many objects in it", async () => {
    const { migrationText } = await import("./format");
    expect(migrationText(moving())).toContain("12 of 40 objects");
  });

  it("keeps the singular for a bucket with one object in it", async () => {
    const { migrationText } = await import("./format");
    expect(migrationText(moving({ copied: 1, total: 1, bytes: 0 }))).toContain("1 of 1 object,");
  });
});

/**
 * THE PATHS TABLE IS A VIEW OVER THE PAGE THE ROW ANSWERED — and since round
 * 3, only a view: the counting, the summing and the order are the database's
 * (`db.test.ts`, "a bucket's paths, by package"), because a client holding
 * one page cannot count a bucket. What is left here is the mapping of two
 * answer shapes onto the one row the table draws.
 */
describe("the paths table draws what the row answered", () => {
  const path = (
    name: string,
    hash: string,
    over: {
      narSize?: number;
      created?: number;
      hits?: number;
      lastWanted?: number;
      run?: string;
      commit?: string;
    } = {},
  ) => ({
    storePath: `/nix/store/${hash}-${name}`,
    narSize: over.narSize ?? 1_000,
    created: over.created ?? 1_000,
    hits: over.hits ?? 0,
    lastWanted: over.lastWanted ?? 1_000,
    // OMITTED, not `undefined`: the fields are optional on the wire, so a
    // case that states neither is answering as a 4.6 daemon does.
    ...(over.run === undefined ? {} : { run: over.run }),
    ...(over.commit === undefined ? {} : { commit: over.commit }),
  });

  it("draws a group as the row counted it, newest version's path and all", async () => {
    const { pathRows } = await import("./format");
    expect(
      pathRows({
        paths: [],
        groups: [
          {
            name: "odu-base-0.1.0",
            versions: 6,
            bytes: 1_300,
            hits: 7,
            pushed: 30,
            wanted: 50,
            storePath: "/nix/store/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb-odu-base-0.1.0",
            run: "run-9",
            commit: "f".repeat(40),
          },
        ],
      }),
    ).toEqual([
      {
        name: "odu-base-0.1.0",
        storePath: "/nix/store/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb-odu-base-0.1.0",
        versions: 6,
        bytes: 1_300,
        hits: 7,
        pushed: 30,
        wanted: 50,
        // The newest version's, carried straight through — the row decided
        // which version that is.
        run: "run-9",
        commit: "f".repeat(40),
        // A DAEMON OLDER THAN 4.9 SAYS NOTHING about what keeps it, and the
        // cell draws nothing rather than a guess.
        keptBy: null,
      },
    ]);
  });

  it("draws a path as a row of one version, in the order it arrived", async () => {
    const { pathRows } = await import("./format");
    const rows = pathRows({
      paths: [
        path("zlib-1.3", "cccccccccccccccccccccccccccccccc", { narSize: 900, hits: 9 }),
        path("odu-base-0.1.0", "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", { narSize: 100, hits: 1 }),
      ],
    });
    // THE ORDER IS THE ROW'S: the view re-sorts nothing, or a sort click
    // would answer twice and disagree with the next page's cursor.
    expect(rows.map((row) => row.name)).toEqual(["zlib-1.3", "odu-base-0.1.0"]);
    expect(rows.every((row) => row.versions === 1)).toBe(true);
    expect(rows.map((row) => row.bytes)).toEqual([900, 100]);
    expect(rows[0]?.pushed).toBe(1_000);
    // A DAEMON OLDER THAN 4.7 ANSWERS NEITHER FIELD, and the table draws
    // "nothing known" rather than carrying `undefined` into a cell.
    expect(rows[0]).toMatchObject({ run: null, commit: null });
  });

  it("carries a path's own run and commit through to its row", async () => {
    const { pathRows } = await import("./format");
    const rows = pathRows({
      paths: [
        path("odu-base-0.1.0", "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", {
          run: "run-3",
          commit: "9".repeat(40),
        }),
      ],
    });
    expect(rows[0]).toMatchObject({ run: "run-3", commit: "9".repeat(40) });
  });

  it("carries what keeps a path, and a package, through to the row", async () => {
    const { pathRows } = await import("./format");
    const kept = { kind: "pin" as const, pins: ["release"], via: null, until: 9 };
    const [row] = pathRows({
      paths: [{ ...path("zlib-1.3", "cccccccccccccccccccccccccccccccc"), keptBy: kept }],
    });
    expect(row?.keptBy).toEqual(kept);
    const [group] = pathRows({
      paths: [],
      groups: [
        {
          name: "zlib-1.3",
          versions: 2,
          bytes: 1,
          hits: 0,
          pushed: 1,
          wanted: 1,
          storePath: "/nix/store/cccccccccccccccccccccccccccccccc-zlib-1.3",
          keptBy: kept,
        },
      ],
    });
    expect(group?.keptBy).toEqual(kept);
  });

  it("splits a store path into the hash a person compares and the name they read", async () => {
    // THE RULE IS THE CONTRACT'S: the row groups a bucket by this name when
    // it stores a path, and the board labels a row and splits the hash off
    // with the same function.
    const { storePathParts } = await import("./surface");
    expect(storePathParts("/nix/store/abcd1234abcd1234abcd1234abcd1234-hello-2.12")).toEqual({
      hash: "abcd1234abcd1234abcd1234abcd1234",
      name: "hello-2.12",
    });
    // A path that is not that shape keeps all of itself rather than being
    // given a hash it does not have.
    expect(storePathParts("not-a-store-path")).toEqual({
      hash: "",
      name: "not-a-store-path",
    });
  });
});

/**
 * WHY A PATH IS STILL HERE, AND WHEN IT GOES — the cell a reader scans and
 * the sentence behind it, per kind. The verdict is the row's; what is pinned
 * here is what the page makes of it against its own clock.
 */
describe("the kept by column says why a path stays, and until when", () => {
  const DAY = 24 * 60 * 60 * 1000;
  const NOW = Date.UTC(2026, 10, 13);
  const own = { grouped: false, retentionDays: 90 };

  it("names one pin, counts the rest, and says what the clock under it does", async () => {
    const { keptByText } = await import("./format");
    const one = keptByText({ kind: "pin", pins: ["release"], via: null, until: NOW + 83 * DAY }, NOW, own);
    expect(one.cell).toBe("pin release");
    expect(one.title).toContain("until the pin is deleted or re-pointed");
    expect(one.title).toContain("after that: in 83d");
    const many = keptByText(
      { kind: "pin", pins: ["release", "nightly", "beta"], via: null, until: NOW - DAY },
      NOW,
      own,
    );
    expect(many.cell).toBe("pin release +2");
    expect(many.title).toContain("release, nightly, beta");
    expect(many.title).toContain("after that: the next collection");
  });

  it("says retention with the day it leaves, and the want that wound it", async () => {
    const { keptByText } = await import("./format");
    const said = keptByText(
      { kind: "retention", pins: [], via: null, until: NOW + 83 * DAY },
      NOW,
      own,
    );
    expect(said.cell).toBe("retention · in 83d");
    expect(said.title).toContain("wanted 7d ago");
    expect(said.title).toContain("90 days after the last want");
    expect(said.title).toContain("first collection after 2027-02-04");
  });

  it("names the path that still needs it", async () => {
    const { keptByText } = await import("./format");
    const via = "/nix/store/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-app";
    const said = keptByText({ kind: "reference", pins: [], via, until: NOW + 2 * DAY }, NOW, own);
    expect(said.cell).toBe("reference · in 2d");
    expect(said.title.startsWith(`${via} still needs it, and was wanted 88d ago`)).toBe(true);
  });

  it("says nothing holds an expired path, and the next collection takes it", async () => {
    const { keptByText } = await import("./format");
    const said = keptByText({ kind: "nothing", pins: [], via: null, until: NOW - 3 * DAY }, NOW, own);
    expect(said.cell).toBe("nothing · next collection");
    expect(said.title).toContain("expired 3d ago");
  });

  it("says a package's verdict is its version held longest", async () => {
    const { keptByText } = await import("./format");
    const said = keptByText(
      { kind: "retention", pins: [], via: null, until: NOW + DAY },
      NOW,
      { grouped: true, retentionDays: 90 },
    );
    expect(said.cell).toBe("retention · in 24h");
    expect(said.title).toContain("the version held longest; open the row for each");
  });
});
