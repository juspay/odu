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
 */

import { dlopen, FFIType } from "bun:ffi";

export type Starter =
  /** Alive: serve for as long as it is. */
  | { kind: "parent"; pid: number }
  /** No parent in this pid namespace: this process is a container's first,
   *  and there is nothing above it to outlive. */
  | { kind: "none" }
  /** Already gone: this process was adopted before it could look. */
  | { kind: "gone" };

/** Read the starter. Once, and first: the longer a caller waits, the likelier a
 *  starter that has already gone hands it the process that adopted it. */
export function readStarter(): Starter {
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
    return adopted ? { kind: "gone" } : { kind: "parent", pid: parent };
  } finally {
    libc.close();
  }
}
