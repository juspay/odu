/**
 * WHAT EVERY ODU TENURE SHARES, whichever rows its root names.
 *
 * Two roots serve a daemon now: `./web` (`odu web`, every row) and
 * `./cacheServe` (`odu cache serve`, the cache alone, issue #204). They differ
 * in their roster and in their listeners; they do not differ in how an exit
 * becomes an exit code, how a half-started roster is refused, how a blank
 * environment variable reads, or how a foreground tenure narrates itself. Those
 * are here, once, and name no row — the roots pass in what is a row's.
 */

import { type DaemonExit, type Logger, stderrLogger } from "@kolu/surface-daemon";
import type { RowReport } from "@olai/effect-cordis";

/** The exit code a daemon tenure ends with. `@kolu/surface-daemon` computes
 *  this too, but only inside `daemonProcessMain`, which owns `process.exit` —
 *  and odu's binary owns its own exit edge for every command (see `main.ts`'s
 *  `exitAfterFlush`, which exists because a large answer must drain before the
 *  process ends). Two owners of one exit is one too many, so the mapping is
 *  spelled here instead. */
export function exitCodeOf(exit: DaemonExit): number {
  switch (exit.kind) {
    // Yielding to a live instance is a SUCCESS: the caller wanted a service and
    // there is one.
    case "already-running":
      return 0;
    case "shutdown":
      return exit.reason === "runtime-fault" ? 1 : 0;
    case "serve-failed":
      return 1;
  }
}

/** An environment variable's value, or `null` when it is unset or blank. A
 *  blank `$ODU_ROOT_TOKEN=` is the same absence as no variable at all, and
 *  reading it as a real token would make an empty string a credential. */
export function configured(value: string | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed === undefined || trimmed === "" ? null : trimmed;
}

/**
 * A ROSTER THAT DID NOT COME UP WHOLE, as the sentence a tenure refuses with —
 * or `null` when every row is running.
 *
 * Refusing is the point: a missing row answers `unknown verb` to every member
 * it owns, which reads as a build skew rather than as the fault it is.
 */
export function brokenRoster(report: ReadonlyMap<string, RowReport>): string | null {
  const broken = [...report].filter(([, row]) => row.state !== "running");
  if (broken.length === 0) return null;
  return (
    `odu: ${broken
      .map(([name, row]) =>
        row.state === "failed"
          ? `the "${name}" row failed to start${row.fault === undefined ? "" : `: ${row.fault}`}`
          : `the "${name}" row is ${row.state}${
              row.state === "waiting" && row.missing !== undefined
                ? ` on ${row.missing.join(", ")}`
                : ""
            }`,
      )
      .join("; ")}.\n` +
    "odu: refusing to serve half a surface — a missing row answers " +
    "`unknown verb` to every member it owns, which reads as a build skew " +
    "rather than as the fault it is.\n"
  );
}

/**
 * A FOREGROUND TENURE'S NARRATION: quiet about the spine, visible for a ROW's
 * operational facts. A person watching a terminal wants the URL and the way to
 * stop it, not "listener bound"; but a cache migration, a refused push and a
 * NAR served are exactly what they are watching for, and those arrive at
 * `info` under a prefix the ROOT names (`visible`), because which row's lines
 * those are is a root's knowledge. Warnings and faults always come through.
 */
export function foregroundNarration(
  visible: (message: string) => boolean,
  sink: Logger = stderrLogger(),
): Logger {
  return {
    debug: () => {},
    info: (fields, message, ...rest) => {
      if (typeof message !== "string" || !visible(message)) return;
      sink.info(fields, message, ...rest);
    },
    warn: sink.warn,
    error: sink.error,
  };
}
