/**
 * THE FORGE CONTRACT — one suite, two implementations.
 *
 * A port is only a port if its implementations are interchangeable, and the
 * only way to state that is to run the same assertions against more than one.
 * `ghForge` is driven through a fake `$ODU_GH_BIN` (the e2e suites' own seam, so
 * what this suite exercises is the argv a real `gh` would receive), and the
 * in-memory fake is the shape a suite or a later installation-token
 * implementation fills in.
 *
 * What is deliberately NOT here: credential decisions, refusal wording, and
 * policy. `no_credential` belongs to the caller that knows how to recover from
 * it (`@odu/cli`'s protect), not to the forge that merely reports what `gh`
 * said.
 */

import { afterEach, describe, expect, it } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ghForge,
  type Forge,
  type RemoteStatus,
  STATUS_PAGE_CAP,
  STATUS_PAGE_SIZE,
  type StatusPayload,
} from "./forge";

const STATUS: StatusPayload = {
  state: "success",
  context: "ci::unit@x86_64-linux",
  description: "Succeeded (1s): .ci/x/y.log",
};

/** Two entries for ONE context, newest first: the list keeps both. */
const STATUS_ROWS: RemoteStatus[] = [
  { id: 2, ...STATUS },
  { id: 1, ...STATUS, state: "pending", description: "Running: .ci/x/y.log" },
];

const BRANCH_RULES = [
  {
    type: "required_status_checks",
    ruleset_id: 7,
    ruleset_source_type: "Repository",
    ruleset_source: "o/r",
  },
];

const RULESET = { id: 7, name: "main", target: "branch", enforcement: "active" };

const trash: string[] = [];
const GH_WAS = process.env.ODU_GH_BIN;

afterEach(() => {
  for (const dir of trash.splice(0)) rmSync(dir, { recursive: true, force: true });
  if (GH_WAS === undefined) delete process.env.ODU_GH_BIN;
  else process.env.ODU_GH_BIN = GH_WAS;
});

/** Install a stand-in `gh` that answers every operation this contract names. */
function fakeGh(): void {
  const dir = mkdtempSync(join(tmpdir(), "odu-forge-gh-"));
  trash.push(dir);
  const at = (name: string): string => join(dir, name);
  writeFileSync(at("statuses.json"), JSON.stringify(STATUS_ROWS));
  writeFileSync(at("branch-rules.json"), JSON.stringify(BRANCH_RULES));
  writeFileSync(at("ruleset.json"), JSON.stringify(RULESET));
  writeFileSync(
    at("created.json"),
    JSON.stringify({ ...RULESET, id: 777 }),
  );
  const script = `#!/bin/sh
cat > /dev/null
printf '%s\\n' "$*" >> '${at("calls.txt")}'
case "$*" in
  *" -f state="*) printf '{}\\n' ;;
  *"page=1"*) cat '${at("statuses.json")}' ;;
  *"--jq .default_branch"*) printf 'master\\n' ;;
  *"/rules/branches/"*) cat '${at("branch-rules.json")}' ;;
  *"--method PUT"*) printf '{}' ;;
  *"--method POST"*) cat '${at("created.json")}' ;;
  *"/rulesets/"*) cat '${at("ruleset.json")}' ;;
  *) printf 'fake gh: unexpected call: %s\\n' "$*" >&2; exit 1 ;;
esac
`;
  const bin = at("gh");
  writeFileSync(bin, script);
  chmodSync(bin, 0o755);
  process.env.ODU_GH_BIN = bin;
}

/** A Forge held in memory — the second implementation the contract is stated
 *  against, and the shape a suite substitutes without a subprocess. */
function memoryForge(): Forge {
  const statuses = [...STATUS_ROWS].reverse();
  return {
    postStatus: async ({ payload }) => {
      statuses.push({ id: statuses.length + 1, ...payload });
      return { ok: true };
    },
    listStatuses: async ({ newerThan }) => ({
      ok: true,
      value: statuses
        .filter((row) => newerThan === undefined || row.id > newerThan)
        .reverse(),
    }),
    defaultBranch: async () => ({ ok: true, value: "master" }),
    readRuleset: async (request) => ({
      ok: true,
      value: JSON.stringify(
        "branch" in request ? BRANCH_RULES : RULESET,
      ),
    }),
    createRuleset: async () => ({
      ok: true,
      value: JSON.stringify({ ...RULESET, id: 777 }),
    }),
    replaceRuleset: async () => ({ ok: true }),
  };
}

/** Run the whole contract against one implementation. */
function contract(label: string, make: () => Forge): void {
  describe(`Forge contract: ${label}`, () => {
    it("posts a status and says it worked", async () => {
      expect(
        await make().postStatus({
          owner: "o",
          repo: "r",
          sha: "abc",
          payload: STATUS,
        }),
      ).toEqual({ ok: true });
    });

    it("lists every entry of a commit's statuses, newest first, with GitHub's ids", async () => {
      const listed = await make().listStatuses({
        owner: "o",
        repo: "r",
        sha: "abc",
      });
      expect(listed.ok).toBe(true);
      if (!listed.ok) return;
      expect(listed.value).toEqual(STATUS_ROWS);
    });

    it("reads the default branch", async () => {
      expect(await make().defaultBranch({ owner: "o", repo: "r" })).toEqual({
        ok: true,
        value: "master",
      });
    });

    it("reads the rules in force on a branch", async () => {
      const rules = await make().readRuleset({
        owner: "o",
        repo: "r",
        branch: "master",
      });
      expect(rules.ok).toBe(true);
      if (!rules.ok) return;
      expect(JSON.parse(rules.value) as unknown).toEqual(BRANCH_RULES);
    });

    it("reads one ruleset in full", async () => {
      const ruleset = await make().readRuleset({
        owner: "o",
        repo: "r",
        id: 7,
      });
      expect(ruleset.ok).toBe(true);
      if (!ruleset.ok) return;
      expect(JSON.parse(ruleset.value) as unknown).toEqual(RULESET);
    });

    it("creates a ruleset", async () => {
      const made = await make().createRuleset({
        owner: "o",
        repo: "r",
        body: "{}",
      });
      expect(made.ok).toBe(true);
      if (!made.ok) return;
      expect((JSON.parse(made.value) as { id: number }).id).toBe(777);
    });

    it("replaces a ruleset and says it worked", async () => {
      expect(
        await make().replaceRuleset({
          owner: "o",
          repo: "r",
          id: 7,
          body: "{}",
        }),
      ).toEqual({ ok: true });
    });
  });
}

/**
 * A `gh` whose statuses list has `count` entries (ids 1…count), paged as
 * GitHub pages it — newest first, `per_page` to a page — or, with `endless`,
 * a list that never ends. Every call's argv is kept, so a test can say which
 * pages were asked for.
 */
function pagedGh(
  list: { count: number } | { endless: true } | { pages: unknown[][] },
): () => string[] {
  const dir = mkdtempSync(join(tmpdir(), "odu-forge-paged-"));
  trash.push(dir);
  const calls = join(dir, "calls.txt");
  const page = (top: number) =>
    JSON.stringify(
      Array.from({ length: Math.max(0, Math.min(STATUS_PAGE_SIZE, top)) }, (_, i) => ({
        id: top - i,
        context: `ci::n${(top - i) % 3}@x`,
        state: "success",
        description: `d${top - i}`,
      })),
    );
  // Pages written up front, so the fake is a `cat`: the cap case reads fifty.
  if ("pages" in list) {
    list.pages.forEach((rows, i) => writeFileSync(join(dir, `page-${i + 1}.json`), JSON.stringify(rows)));
  } else {
    const pages = "endless" in list ? 1 : Math.ceil(list.count / STATUS_PAGE_SIZE);
    for (let p = 1; p <= pages; p++) {
      const top = "endless" in list ? 1_000_000 : list.count - (p - 1) * STATUS_PAGE_SIZE;
      writeFileSync(join(dir, `page-${p}.json`), page(top));
    }
  }
  const bin = join(dir, "gh");
  writeFileSync(
    bin,
    `#!/bin/sh
printf '%s\\n' "$*" >> '${calls}'
p=$(printf '%s' "$2" | sed -n 's/.*[?&]page=\\([0-9]*\\).*/\\1/p')
${"endless" in list ? `cat '${join(dir, "page-1.json")}'` : `cat '${dir}/page-'"$p"'.json' 2>/dev/null || printf '[]'`}
`,
  );
  chmodSync(bin, 0o755);
  process.env.ODU_GH_BIN = bin;
  return () =>
    readFileSync(calls, "utf8")
      .split("\n")
      .filter((line) => line !== "")
      .map((line) => /[?&]page=(\d+)/.exec(line)?.[1] ?? "?");
}

describe("ghForge's statuses list", () => {
  const list = (newerThan?: number) =>
    ghForge().listStatuses({
      owner: "o",
      repo: "r",
      sha: "abc",
      ...(newerThan === undefined ? {} : { newerThan }),
    });

  it("reads every page to the end, newest first", async () => {
    const pages = pagedGh({ count: 250 });
    const listed = await list();
    expect(listed.ok).toBe(true);
    if (!listed.ok) return;
    expect(listed.value.map((row) => row.id)).toEqual(
      Array.from({ length: 250 }, (_, i) => 250 - i),
    );
    expect(pages()).toEqual(["1", "2", "3"]);
  });

  it("stops at the first page holding an id the caller already has, and answers only what is newer", async () => {
    const pages = pagedGh({ count: 250 });
    const listed = await list(120);
    expect(listed.ok).toBe(true);
    if (!listed.ok) return;
    expect(listed.value.map((row) => row.id)).toEqual(
      Array.from({ length: 130 }, (_, i) => 250 - i),
    );
    // Page 2 holds ids 150…51, so page 3 is never asked for.
    expect(pages()).toEqual(["1", "2"]);
  });

  it("reads an entry once when one arriving between two page reads pushes the rest down", async () => {
    const row = (id: number) => ({ id, context: "ci::n@x", state: "success", description: `d${id}` });
    const ids = (from: number, to: number) =>
      Array.from({ length: from - to + 1 }, (_, i) => row(from - i));
    // 250 entries when page 1 is read; one more arrives before page 2, so page
    // 2 starts with the last entry page 1 already gave.
    pagedGh({ pages: [ids(250, 151), ids(151, 52), ids(51, 1)] });
    const listed = await list();
    expect(listed.ok).toBe(true);
    if (!listed.ok) return;
    expect(listed.value.map((one) => one.id)).toEqual(Array.from({ length: 250 }, (_, i) => 250 - i));
  });

  it("refuses a list holding an entry without an id, rather than answering it short", async () => {
    pagedGh({
      pages: [
        [
          { id: 2, context: "ci::n@x", state: "success", description: "d2" },
          { context: "ci::n@x", state: "success", description: "no id" },
        ],
      ],
    });
    const listed = await list();
    expect(listed.ok).toBe(false);
  });

  it("refuses a list that reaches the page cap before its end", async () => {
    const pages = pagedGh({ endless: true });
    const listed = await list();
    expect(listed.ok).toBe(false);
    if (listed.ok) return;
    expect(listed.error).toContain(String(STATUS_PAGE_CAP * STATUS_PAGE_SIZE));
    expect(pages()).toHaveLength(STATUS_PAGE_CAP);
  });
});

contract("ghForge over $ODU_GH_BIN", () => {
  fakeGh();
  return ghForge();
});

contract("an in-memory fake", memoryForge);
