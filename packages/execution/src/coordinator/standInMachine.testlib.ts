/**
 * Two stand-in machines for the coordinator's links to odu-runner — test-only.
 *
 * The coordinator dials a machine through `@kolu/surface-remote`'s session,
 * and what a lease or a lane makes of that machine going quiet, answering
 * late, or going away is decided by the session and by kolu's link, not by
 * anything ssh does. So both stand-ins plug in BELOW the session, at the
 * `Connector` seam (`AgentDialOpts.dial`, `LaneOptions.dial`): everything above
 * it — the session's state machine, its watchdog if one is armed, the typed
 * face, the lease pulse, the lane pump — is the code production runs.
 *
 *   - {@link scriptedMachine} answers each call from a script the test writes,
 *     and lets the test decide when (or whether) `isAlive` answers and when the
 *     far process exits. No wire: it is for "what does odu do with THIS answer".
 *   - {@link wiredMachine} serves the real lane surface over kolu's real stdio
 *     link on an in-memory wire, so `stall()` is the machine falling silent and
 *     what ends the link is kolu's own keep-alive. It is for "how long does a
 *     really gone machine take to be noticed".
 *
 * No `Effect.run*` here (the run-edge budget, `common/effectEdges.test.ts`):
 * answers are Effect VALUES the face runs, and the one probe this file makes
 * goes through `runUnary`, the sanctioned edge.
 */

import { createLoopbackPair, greetLoopback, stallLoopback } from "@kolu/surface/loopback";
import { stdioLink } from "@kolu/surface/links/stdio";
import { serveOverStdio } from "@kolu/surface/peer-server";
import { implementSurface, inMemoryStore } from "@kolu/surface/server";
import type {
  AgentClient,
  ClosedInfo,
  Connector,
  SshProv,
} from "@kolu/surface-remote";
import { EMPTY_STATE, type PipelineState } from "@odu/run-client/surface";
import { Effect, Stream } from "effect";
import { runUnary } from "../common/effectEdge";
import { laneSurface, type LeaseHolder } from "../common/laneSurface";
import type { ResolveRunnerDrv } from "./runnerFlake";

/** Never called through a stand-in dial: resolving the runner's derivation is
 *  the ssh connector's job, and a stand-in replaces the connector whole. */
export const noRunnerDrv: ResolveRunnerDrv = () => {
  throw new Error("stand-in machine: resolveDrvPath is never called");
};

/** How the far process ended when the coordinator tore the link down. */
const KILLED: ClosedInfo = { kind: "exit", code: null, signal: "SIGKILL" };

/** Let every promise chain and every queued I/O callback run, without moving
 *  the clock. The real wire moves its bytes on the event loop, so a few turns
 *  of it are needed beside the microtask queue. */
export async function letRun(): Promise<void> {
  for (let turn = 0; turn < 5; turn += 1) {
    for (let i = 0; i < 10; i += 1) await Promise.resolve();
    const { promise, resolve } = Promise.withResolvers<void>();
    setImmediate(resolve);
    await promise;
  }
}

/** Move a faked clock forward by `ms`, in `step`s, letting everything run
 *  between steps — so a timer that a promise chain arms is armed before the
 *  clock passes it. `tick` is the test runner's own advance
 *  (`jest.advanceTimersByTime`): this file stays free of `bun:test`. */
export async function advanceBy(
  tick: (ms: number) => void,
  ms: number,
  step = 100,
): Promise<void> {
  await letRun();
  for (let moved = 0; moved < ms; moved += step) {
    tick(Math.min(step, ms - moved));
    await letRun();
  }
}

/** A promise that never settles — a question nobody answers. */
const never = (): Promise<never> => new Promise<never>(() => {});

export interface ScriptedMachineScript {
  /** Answer one unary call, by tag (`surface/lease/probe`, …). */
  unary: (tag: string, payload: unknown) => Effect.Effect<unknown, unknown>;
  /** Answer one stream subscription, by tag. Default: a stream that never
   *  emits. Whatever it returns is delayed one turn before its first frame —
   *  the `SurfaceDispatch.stream` invariant (`@kolu/surface/link`). */
  stream?: (tag: string, payload: unknown) => Stream.Stream<unknown, unknown>;
  /** The session watchdog's probe. Default: never answers. */
  isAlive?: () => Promise<void>;
}

export interface ScriptedMachine {
  readonly dial: Connector<AgentClient, SshProv>;
  /** Every call the coordinator made, in order. */
  readonly calls: { tag: string; payload: unknown }[];
  /** Links the coordinator dialled. */
  dials(): number;
  /** Links the coordinator (or its session) tore down. */
  teardowns(): number;
  /** The far process exits: the current link's `closed` resolves. */
  exit(info?: ClosedInfo): void;
}

export function scriptedMachine(script: ScriptedMachineScript): ScriptedMachine {
  const calls: { tag: string; payload: unknown }[] = [];
  let dials = 0;
  let teardowns = 0;
  let closeCurrent: (info: ClosedInfo) => void = () => {};
  const dial: Connector<AgentClient, SshProv> = async (ctx) => {
    dials += 1;
    const { promise: closed, resolve: close } =
      Promise.withResolvers<ClosedInfo>();
    closeCurrent = close;
    ctx.connecting();
    return {
      client: {} as AgentClient,
      dispatch: {
        unary: (tag, payload) => {
          calls.push({ tag, payload });
          return script.unary(tag, payload);
        },
        stream: (tag, payload) => {
          calls.push({ tag, payload });
          const frames = script.stream?.(tag, payload) ?? Stream.never;
          return Stream.unwrap(Effect.as(Effect.yieldNow, frames));
        },
      },
      closed,
      isAlive: script.isAlive ?? never,
      teardown: () => {
        teardowns += 1;
        close(KILLED);
      },
    };
  };
  return {
    dial,
    calls,
    dials: () => dials,
    teardowns: () => teardowns,
    exit: (info = KILLED) => closeCurrent(info),
  };
}

export interface WiredMachine {
  readonly dial: Connector<AgentClient, SshProv>;
  /** The machine falls silent: nothing in either direction, nothing closed. */
  stall(): void;
  /** Links the coordinator (or its session) tore down. */
  teardowns(): number;
  /** Close every wire this machine served and wait for its server to end. */
  done(): Promise<void>;
}

/**
 * A healthy odu-runner, served over kolu's real stdio link: it holds the lock
 * for `holder`, accepts any configure, publishes the empty pipeline state, and
 * keeps every log stream open. What it is FOR is `stall()` — the five steps
 * below are the ones `@kolu/surface/links/loopbackWired.testlib.ts` names as
 * the real sequence, so the death a stall leads to is kolu's own.
 */
export function wiredMachine(holder: LeaseHolder): WiredMachine {
  let teardowns = 0;
  const wires: { stall: () => void; shutdown: () => Promise<void> }[] = [];
  const dial: Connector<AgentClient, SshProv> = async (ctx) => {
    const runtime = implementSurface(laneSurface, {
      cells: { nodes: { store: inMemoryStore<PipelineState>(EMPTY_STATE) } },
      streams: { nodeLog: { source: () => Stream.never } },
      procedures: {
        snapshot: {
          has: () => Effect.succeed({ present: false }),
          put: () => Effect.succeed({ ok: true, error: null, received: 0 }),
        },
        node: {
          rerun: () => Effect.succeed({ ok: false }),
          cancel: () => Effect.succeed({ ok: false }),
        },
        run: {
          configure: () => Effect.succeed({ ok: true, error: null }),
          extend: () => Effect.succeed({ ok: true, error: null }),
        },
        lease: {
          claim: () => Effect.succeed({ status: "held" as const }),
          probe: () =>
            Effect.succeed({ state: "busy" as const, heldBy: holder }),
          release: () => Effect.succeed({ ok: true }),
        },
      },
    });
    const pair = createLoopbackPair();
    const serving = serveOverStdio({
      group: runtime.group,
      handlers: runtime.handlers,
      transport: pair.server,
    });
    const readiness = await greetLoopback(pair, "stand-in odu-runner");
    const link = await stdioLink({
      group: laneSurface.group,
      read: pair.client.read,
      write: pair.client.write,
      readiness,
    });
    let shut: Promise<void> | null = null;
    const shutdown = (): Promise<void> => {
      shut ??= (async () => {
        await link.dispose();
        pair.client.write.end();
        pair.server.write.end();
        await serving;
        await runtime.close();
      })();
      return shut;
    };
    wires.push({ stall: stallLoopback(pair).stall, shutdown });
    const { promise: closed, resolve: close } =
      Promise.withResolvers<ClosedInfo>();
    ctx.connecting();
    return {
      client: {} as AgentClient,
      dispatch: link.dispatch,
      closed,
      isAlive: () =>
        runUnary(link.dispatch.unary("surface/system/live", {})).then(
          () => undefined,
        ),
      teardown: () => {
        teardowns += 1;
        void shutdown();
        close(KILLED);
      },
    };
  };
  return {
    dial,
    stall: () => {
      for (const wire of wires) wire.stall();
    },
    teardowns: () => teardowns,
    done: async () => {
      await Promise.all(wires.map((wire) => wire.shutdown()));
    },
  };
}
