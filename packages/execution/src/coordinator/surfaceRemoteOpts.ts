/**
 * Shared plugs for `@kolu/surface-remote` call sites in the coordinator.
 *
 * surface-remote is policy-free: every dial must hand a COMPLETE `localEnv` for
 * a localhost spawn (unused on real ssh), and `makeSession` takes a structured
 * `Logger` rather than a bare line callback. One place so lane + lease can't
 * drift.
 */

import type { Logger } from "@kolu/log";
import type { AgentClient, Session, SshProv } from "@kolu/surface-remote";
import { type LaneClient, laneClientOver } from "../common/laneSurface";

/**
 * odu's links to a machine carry NO one-question watchdog — every session the
 * coordinator opens to odu-runner (a lease, a probe, a lane) passes this as
 * `makeSession`'s `liveness`. A link ends only through a party that KNOWS the
 * far end is gone, or through an answer.
 *
 * Why not the watchdog kolu arms by default (`@kolu/surface/heartbeat`: one
 * `system.live` round trip every 15s, 10s to answer, and one miss is the
 * verdict): on an ssh link a miss force-cycles the link, which tears down the
 * ssh child — and the far end of that child is the odu-runner whose own child
 * holds the venue `flock`, or the runner carrying a lane's live state. The
 * cure IS the loss it was meant to detect: odu released its own lease, or
 * killed its own lane, because a busy machine took eleven seconds to answer
 * one question. The redial kolu then narrates starts a fresh runner that holds
 * nothing and knows nothing.
 *
 * Who ends a link instead, and how long each takes:
 *
 *   - The far process exits or the machine reboots: the pipe closes at once
 *     and the session reports `disconnected`.
 *   - The machine or the network is gone silently: ssh's own keepalive
 *     (`DEFAULT_SSH_KEEPALIVE`, every 10s, giving up after three unanswered)
 *     ends ssh, and the session reports `disconnected` — within about 40s.
 *   - The far end says nothing at all, not one frame, for 60s: kolu's link
 *     keep-alive (`@kolu/surface/keepAlive`) ends the link by 65s. Every
 *     parked call and every open stream on it then FAILS
 *     (`SurfaceStdioTransportClosed`, `death: "keepAliveUnanswered"`) — and
 *     the session keeps saying `connected`. Those failing calls are the only
 *     report, which is why a lease pulse that fails and a lane state stream
 *     that fails each count as the machine lost.
 *   - On the machine, the lock holder lets go by itself after 45s without any
 *     inbound bytes (`deadManMs`, `runner/leaseHold.ts`) and exits, which the
 *     coordinator sees as a closed pipe. ssh gives up first (40s ≤ 45s), so
 *     the coordinator never believes it holds a lock the machine has already
 *     handed on.
 *
 * An answer that is merely slow decides nothing: a question in flight stays in
 * flight until one of the parties above ends the link under it.
 */
export const LINK_LIVENESS = false as const;

/** Wait for the session to hold a client, then build odu's TYPED lane face over
 *  the same wire.
 *
 *  `sshConnector` hands back the structural `AgentClient` (= `SurfaceFace`):
 *  the dial is surface-generic, so per-member precision cannot live in the
 *  connector (kolu PLAN D2). It also hands back the link's own tag-keyed
 *  `dispatch` precisely so a consumer can build a second, precise face over it
 *  — which is what `laneClientOver` is. Re-deriving the face from odu's OWN
 *  surface value means the tags can only agree with what the runner serves;
 *  casting the connector's erased face would have been a second projection free
 *  to drift.
 *
 *  A missing dispatch is a framework bug, not a degraded mode, so it throws.
 *  Reading it right after `pin()` is honest here because odu's lanes and lease
 *  holds are ONE-SHOT: the first link death after attach is terminal, so there
 *  is no reconnect that could replace the dispatch under a cached face. */
export async function pinLaneFace(
  session: Session<AgentClient, SshProv>,
): Promise<LaneClient> {
  await session.pin();
  const dispatch = session.currentDispatch?.();
  if (dispatch === undefined) {
    throw new Error(
      "odu: the lane session produced no dispatch — surface-remote's ssh " +
        "connector always supplies one, so this is a framework bug, not a " +
        "reachable state",
    );
  }
  return laneClientOver(dispatch);
}

/** Non-secret runtime state a localhost runner needs from its host session.
 *
 * In particular, nix-quick-install-action configures macOS through the three
 * NIX_* variables below. Dropping NIX_SSL_CERT_FILE lets the already-realised
 * runner start, but makes recipe-level `nix develop` fail on its first fetch.
 */
const LOCALHOST_ENV_ALLOWLIST = [
  "HOME",
  "USER",
  "LOGNAME",
  "PATH",
  "SHELL",
  "TMPDIR",
  "NIX_PROFILES",
  "NIX_USER_PROFILE_DIR",
  "NIX_SSL_CERT_FILE",
] as const;

/** Clean environment for a localhost odu-runner spawn — never ambient
 *  `process.env`. */
export function localhostSpawnEnv(
  env: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  return Object.fromEntries(
    LOCALHOST_ENV_ALLOWLIST
      .map((k): [string, string | undefined] => [k, env[k]])
      .filter((e): e is [string, string] => e[1] !== undefined),
  );
}

/** Adapt a plain line sink into the structured {@link Logger} makeSession
 *  expects. Session emits `log[severity]({ line }, label)` — we surface the
 *  line (or the msg if the payload has none). */
export function lineLogger(onLine: (line: string) => void): Logger {
  const emit =
    (_severity: keyof Logger) =>
    (obj: Record<string, unknown>, msg: string): void => {
      const line = obj.line;
      onLine(typeof line === "string" && line.length > 0 ? line : msg);
    };
  return {
    debug: emit("debug"),
    info: emit("info"),
    warn: emit("warn"),
    error: emit("error"),
  };
}
