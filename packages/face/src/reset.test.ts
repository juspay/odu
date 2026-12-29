/**
 * THE RESET RULE, held: `createResettingSignal` compares each source by
 * VALUE.
 *
 * Fourteen signals on the run, cache and people pages reset through it, and
 * the one that shows is the log pane's follow-the-tail flag: its source is
 * the node's id, read off a node object the wire sends again on every frame.
 * Without the inner memo's comparison the flag would reset on every frame and
 * pull a reader who scrolled up back to the bottom while the run moves — and
 * the memo looks removable. These two cases are what it is for.
 *
 * IN A CHILD BUN, WITH THE BROWSER CONDITION. `bun test` resolves `solid-js`
 * to its SERVER build, which skips a memo's `equals` — under it the first case
 * fails whatever `reset.ts` says, so it would test the wrong runtime. The
 * pages run the browser build, so the cases run there: one `bun
 * --conditions=browser` per case, importing `reset.ts` and `solid-js` from
 * this package, so both resolve to the same instance.
 */

import { describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { join } from "node:path";

const RESET = JSON.stringify(join(import.meta.dirname, "reset.ts"));

/** `stuck()` after writing `false`, then moving the node to `next`. */
function stuckAfter(next: { id: string; attempt: number }): unknown {
  const script = `
    import { createRoot, createSignal, flush } from "solid-js";
    import { createResettingSignal } from ${RESET};
    createRoot((dispose) => {
      const [node, setNode] = createSignal({ id: "a", attempt: 1 });
      const [stuck, setStuck] = createResettingSignal(() => [node().id], true);
      setStuck(false);
      flush();
      setNode(${JSON.stringify(next)});
      flush();
      console.log(JSON.stringify(stuck()));
      dispose();
    });
  `;
  const child = spawnSync(process.execPath, ["--conditions=browser", "-e", script], {
    cwd: import.meta.dirname,
    encoding: "utf-8",
  });
  if (child.status !== 0) throw new Error(`child bun exited ${child.status}: ${child.stderr}`);
  return JSON.parse(child.stdout.trim());
}

describe("a resetting signal", () => {
  it("keeps what was written while its source is a new object with the same value", () => {
    expect(stuckAfter({ id: "a", attempt: 2 })).toBe(false);
  });

  it("is its initial value again when a source's value changes", () => {
    expect(stuckAfter({ id: "b", attempt: 1 })).toBe(true);
  });
});
