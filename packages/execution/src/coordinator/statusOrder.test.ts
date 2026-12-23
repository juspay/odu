/**
 * The ordering rule on its own: what a list of entries says, with no poster,
 * no clock and no I/O. The poster's suite (`./statuses.test.ts`) holds the
 * delivery around it.
 */

import { describe, expect, it } from "bun:test";
import { DESCRIPTION_MAX, type RemoteStatus, type StatusPayload } from "../common/forge";
import { holds, parseTag, rule, withTag } from "./statusOrder";

const C = "ci::unit@x86_64-linux";

/** An entry: id, state, and the description's tag (`null` for untagged). */
function entry(id: number, state: string, tag: string | null): RemoteStatus {
  return { id, context: C, state, description: tag === null ? `${state} elsewhere` : `${state} [${tag}]` };
}

describe("the run tag", () => {
  it("ends every description with [r.a.n], shortening the text before it to fit GitHub's limit", () => {
    const tag = { run: "k3x9a0bq", attempt: 2, seq: 5 };
    const base: StatusPayload = { state: "success", context: C, description: "Succeeded (1s): .ci/x/y.log" };
    const short = withTag(base, tag);
    expect(short.description).toBe("Succeeded (1s): .ci/x/y.log [k3x9a0bq.2.5]");
    expect(parseTag(short.description)).toEqual(tag);

    const long = withTag({ ...base, description: "é".repeat(300) }, tag);
    expect(Array.from(long.description)).toHaveLength(DESCRIPTION_MAX);
    expect(long.description.endsWith("… [k3x9a0bq.2.5]")).toBe(true);
    expect(parseTag(long.description)).toEqual(tag);
  });

  it("reads no tag off a description odu did not tag", () => {
    expect(parseTag("Succeeded (1s): .ci/x/y.log")).toBeNull();
    expect(parseTag("Build finished [ci]")).toBeNull();
  });
});

describe("rule", () => {
  const OWN_A1 = { run: "aaaa", attempt: 1, seq: 9 };
  const cases: Array<{
    name: string;
    entries: RemoteStatus[];
    own: typeof OWN_A1 | null;
    newer: string | null;
    copy: string | null;
  }> = [
    { name: "nothing listed", entries: [], own: OWN_A1, newer: null, copy: null },
    {
      name: "own attempt with no entry yet is the newest",
      entries: [entry(1, "pending", "bbbb.1.1")],
      own: OWN_A1,
      newer: null,
      copy: null,
    },
    {
      name: "a later attempt's pending makes own the older",
      entries: [entry(1, "pending", "aaaa.1.1"), entry(2, "pending", "bbbb.1.1")],
      own: OWN_A1,
      newer: "bbbb.1",
      copy: null,
    },
    {
      name: "position is the FIRST entry: own's later entries do not make it newer",
      entries: [
        entry(1, "pending", "aaaa.1.1"),
        entry(2, "pending", "bbbb.1.1"),
        entry(3, "failure", "aaaa.1.2"),
      ],
      own: OWN_A1,
      newer: "bbbb.1",
      copy: null,
    },
    {
      name: "an older result on top of the newest attempt's result is copied over",
      entries: [
        entry(1, "pending", "aaaa.1.1"),
        entry(2, "success", "bbbb.1.2"),
        entry(3, "failure", "aaaa.1.2"),
      ],
      own: null,
      newer: null,
      copy: "success [bbbb.1.2]",
    },
    {
      name: "a newest attempt still pending needs no copy",
      entries: [
        entry(1, "pending", "aaaa.1.1"),
        entry(2, "pending", "bbbb.1.1"),
        entry(3, "failure", "aaaa.1.2"),
      ],
      own: null,
      newer: null,
      copy: null,
    },
    {
      name: "the latest entry is the highest n, not the highest id",
      entries: [
        entry(1, "pending", "bbbb.1.1"),
        entry(2, "failure", "bbbb.1.3"),
        entry(3, "success", "bbbb.1.2"),
      ],
      own: null,
      newer: null,
      copy: "failure [bbbb.1.3]",
    },
    {
      name: "a byte-for-byte copy on top is right",
      entries: [
        entry(1, "pending", "aaaa.1.1"),
        entry(2, "pending", "bbbb.1.1"),
        entry(3, "success", "bbbb.1.2"),
        entry(4, "failure", "aaaa.1.2"),
        entry(5, "success", "bbbb.1.2"),
      ],
      own: null,
      newer: null,
      copy: null,
    },
    {
      name: "an untagged entry is an attempt of its own",
      entries: [entry(1, "pending", "aaaa.1.1"), entry(2, "success", null)],
      own: OWN_A1,
      newer: "untagged status 2",
      copy: null,
    },
    {
      name: "own's second attempt after another started is the newest",
      entries: [
        entry(1, "pending", "aaaa.1.1"),
        entry(2, "pending", "bbbb.1.1"),
        entry(3, "pending", "aaaa.2.3"),
      ],
      own: { run: "aaaa", attempt: 2, seq: 4 },
      newer: null,
      copy: null,
    },
  ];
  for (const one of cases) {
    it(one.name, () => {
      const ruling = rule(C, one.entries, one.own);
      expect({
        newer: ruling.newer,
        copy: ruling.copy === null ? null : `${ruling.copy.state} ${ruling.copy.description.split(" ").at(-1)}`,
      }).toEqual({
        newer: one.newer,
        copy: one.copy === null ? null : one.copy,
      });
      if (ruling.copy !== null) expect(ruling.copy.context).toBe(C);
    });
  }
});

describe("holds", () => {
  const posted: StatusPayload = { state: "success", context: C, description: "success [bbbb.1.2]" };

  it("finds a post by its state and exact text", () => {
    expect(holds([entry(2, "success", "bbbb.1.2")], posted)).toBe(true);
    expect(holds([entry(2, "success", "bbbb.1.3")], posted)).toBe(false);
    expect(holds([entry(2, "failure", "bbbb.1.2")], posted)).toBe(false);
  });

  it("counts only entries above `after` for a copy, whose text another entry already has", () => {
    const listed = [entry(2, "success", "bbbb.1.2")];
    expect(holds(listed, posted, 4)).toBe(false);
    expect(holds([...listed, entry(5, "success", "bbbb.1.2")], posted, 4)).toBe(true);
  });
});
