/**
 * STATE THAT STARTS AGAIN WHEN WHAT IT IS ABOUT MOVES — a log page that
 * belongs to one node, a filter that belongs to one bucket, a secret that
 * belongs to one bucket's page.
 *
 * Solid 2 spells this as a signal whose initial value is a computation: it is
 * written like any signal, and it goes back to its initial value whenever the
 * computation re-runs. That computation reads its sources only so that it
 * re-runs, which in a page reads as dead code — so the sources are NAMED here,
 * as the first argument, and nowhere else.
 *
 * EACH SOURCE IS COMPARED BY VALUE. A source read off an object the wire sends
 * again on every frame (`props.node?.id`) re-runs whatever reads it on every
 * frame, and a reset keyed on it would reset on every frame: a log a reader
 * scrolled up in pulled back to the bottom whenever any node of the run moved.
 * The sources go through a memo that only passes on a change of some item's
 * value, so the state resets when what it is about moves, and only then.
 */

import { createMemo, createSignal, type Signal } from "solid-js";
import { sameItems } from "./same";

/** A signal that holds what is written to it, and is `initial` again whenever
 *  any of `sources` changes value. */
export function createResettingSignal<T>(sources: () => readonly unknown[], initial: T): Signal<T> {
  const about = createMemo(sources, { equals: sameItems });
  return createSignal<T>(() => {
    // Read for the re-run alone: a change of `about` is the reset.
    about();
    return initial;
  });
}
