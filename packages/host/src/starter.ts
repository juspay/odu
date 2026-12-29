/**
 * WHO STARTED THIS PROCESS — and whether they are still there to serve.
 *
 * Bare `odu web` serves HERE: in a terminal, a script, a tool call. When that
 * place ends, so does the server. A foreground server that outlived it would be
 * a service nobody asked for, holding the singleton's port and gate with no
 * terminal to stop it from — which is what `nohup odu web &` used to leave.
 *
 * The starter is this process's parent. The catch is WHEN that is read. A shell
 * that runs `odu web &` and exits is gone in microseconds, long before this
 * process has loaded, and by then the kernel has handed it to an adopter — init,
 * or the nearest subreaper — which is alive and would be watched forever.
 *
 * The session tells the two apart. A process inherits its parent's session at
 * fork, and only `setsid` changes it, which makes the caller the session's
 * LEADER. So a process that does not lead its session was started by a process
 * in that same session; a parent in ANOTHER session is not the one that started
 * it, but the one that adopted it.
 *
 * A session leader was put in its own session on purpose: systemd starts every
 * unit that way, and so does `setsid` and a detaching launcher. Its parent is
 * whoever did that, and its lifetime is theirs to decide.
 *
 * A pid is not an identity: once the starter is gone the kernel hands its
 * number to another process, and a server watching the number would serve that
 * stranger's lifetime instead. So the starter is read as a `ProcessIdentity`,
 * pid AND start time, at the one moment it is certainly the starter — right
 * after the session check — and the server is tied to that pair.
 *
 * The reader is the caller's (`@odu/launch/processIdentity`'s
 * `readProcessIdentity`, which only a root may import), so this leaf names the
 * identity structurally and imports no row.
 */

import { dlopen, FFIType } from "bun:ffi";

/** A process by pid AND start instant — `ProcessIdentity`'s shape. */
type Identity = { pid: number; startUnixUs: number };

/** `undefined` when the process is gone; throws when it is alive but its
 *  start time cannot be read, with the reader's own failure as `cause`. */
export type ReadIdentity = (pid: number) => Identity | undefined;

export type Starter =
  /** Alive: serve for as long as THIS process (pid and start time) is. */
  | { kind: "parent"; run: Identity }
  /** No parent in this pid namespace: this process is a container's first,
   *  and there is nothing above it to outlive. */
  | { kind: "none" }
  /** Already gone: this process was adopted before it could look. */
  | { kind: "gone" }
  /** Alive, but its start time could not be read. Neither "serve forever"
   *  nor "it has gone" is true of it, so the caller refuses, saying why. */
  | { kind: "unreadable"; pid: number; cause: string };

/** Read the starter. Once, and first: the longer a caller waits, the likelier a
 *  starter that has already gone hands it the process that adopted it. */
export function readStarter(readIdentity: ReadIdentity): Starter {
  const parent = process.ppid;
  if (parent === 0) return { kind: "none" };
  // `getsid(2)`. Neither Node nor Bun exposes it, and it is one call in every
  // libc odu runs on.
  const libc = dlopen(
    process.platform === "darwin" ? "libSystem.B.dylib" : "libc.so.6",
    { getsid: { args: [FFIType.i32], returns: FFIType.i32 } },
  );
  try {
    const session = libc.symbols.getsid(0);
    // A parent that died between the two reads answers -1, which is another
    // session as far as this comparison goes — and the right answer.
    const adopted = session !== process.pid && libc.symbols.getsid(parent) !== session;
    if (adopted) return { kind: "gone" };
  } finally {
    libc.close();
  }
  try {
    // `undefined` is a parent that ended between the session check and this
    // read: gone, the same answer the check above gives one step earlier.
    const run = readIdentity(parent);
    return run === undefined ? { kind: "gone" } : { kind: "parent", run };
  } catch (err) {
    // The reader's own sentence is about a gate; the starter's is written by
    // the caller, so only the reader's cause travels.
    const { cause, message } = err as Error;
    return {
      kind: "unreadable",
      pid: parent,
      cause: cause instanceof Error ? cause.message : message,
    };
  }
}

/** The sentence a foreground server refuses with when its starter is
 *  {@link Starter} `unreadable`. One spelling for `odu web` and
 *  `odu cache serve`, named by `command`. */
export function unreadableStarter(
  command: string,
  starter: Extract<Starter, { kind: "unreadable" }>,
): string {
  return (
    `${command}: the process that started it (pid ${starter.pid}) is running, ` +
    `but its start time could not be read (${starter.cause}) — not serving, ` +
    "because a server that cannot tell its starter from a later process " +
    "given the same pid could outlive it"
  );
}
