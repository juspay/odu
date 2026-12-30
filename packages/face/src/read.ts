/**
 * ONE READ'S STORY — asked, then an answer or the sentence saying why there is
 * none, and read again on request — for every row's face.
 *
 * The write's story is `./control`; this is the read's, for the same reason:
 * four places (the profile, the people page, the tunnel, a bucket's gated
 * lists) each spelled the ask, the refusal-to-sentence rule, "is it loading"
 * and the re-read by hand, and had begun to drift. It is also the part of
 * Solid 2 most likely to move, so one module follows it.
 *
 * **Built on Solid 2's own async computation.** Unkeyed, it is an async memo:
 * asked when the page opens. Keyed by a QUESTION, it is a deferred memo: a new
 * question keeps the answer on screen until the next one lands. Either way
 * `null` is the declared loading value, so nothing waits on it and no
 * `<Loading>` is needed.
 *
 * **A refusal is a value, never a rejection.** A read that rejected would throw
 * at whoever touched it, and a refusal would read as "reading…" for ever. It is
 * caught inside the computation and comes back as the sentence `fault` says.
 *
 * **The question is ONE memoized value**, compared field by field: what is
 * asked, or `null` when nothing is. The computation and `loading` both read it,
 * so "is this read asked" is decided once. `ask` is called before anything is
 * awaited, so what it reads is part of the question too — but a page should
 * put what it asks with IN the question and read it from there.
 */

import {
  affects,
  createDeferred,
  createMemo,
  isPending,
  refresh,
  type SourceAccessor,
} from "solid-js";
import { refusalText } from "./refusal";
import { sameFields } from "./same";

export interface Read<T> {
  /** The answer, or `null`: not asked, not answered yet, or refused. */
  readonly value: () => T | null;
  /** The refusal's sentence, or `null`. */
  readonly fault: () => string | null;
  /** Asked and not answered yet, or being read again. */
  readonly loading: () => boolean;
  /** Ask again, DECLARED as a reload, so the read is loading until it lands. */
  readonly reread: () => void;
}

type Answer<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly message: string };

async function answered<T>(asking: Promise<T>): Promise<Answer<T>> {
  try {
    return { ok: true, value: await asking };
  } catch (err) {
    return { ok: false, message: refusalText(err) };
  }
}

/** A read asked once, when the page opens. */
export function createRead<T>(ask: () => Promise<T>): Read<T>;
/** A read of `question`: asked again when it changes, not asked while it is
 *  `null`. */
export function createRead<Q, T>(
  question: () => Q | null,
  ask: (question: Q) => Promise<T>,
): Read<T>;
export function createRead<Q, T>(
  first: (() => Promise<T>) | (() => Q | null),
  keyed?: (question: Q) => Promise<T>,
): Read<T> {
  let answer: SourceAccessor<Answer<T> | null>;
  let asked: () => boolean;
  if (keyed === undefined) {
    const ask = first as () => Promise<T>;
    answer = createMemo<Answer<T> | null>(() => answered(ask()), { loadingValue: null });
    asked = () => true;
  } else {
    const question = createMemo(first as () => Q | null, { equals: sameFields });
    answer = createDeferred<Answer<T> | null>(
      () => {
        const now = question();
        return now === null ? null : answered(keyed(now));
      },
      { loadingValue: null },
    );
    asked = () => question() !== null;
  }
  return {
    value: () => {
      const one = answer();
      return one !== null && one.ok ? one.value : null;
    },
    fault: () => {
      const one = answer();
      return one === null || one.ok ? null : one.message;
    },
    loading: () => asked() && (answer() === null || isPending(answer)),
    reread: () => {
      affects(answer);
      void refresh(answer);
    },
  };
}
