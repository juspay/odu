import type { Lane } from "./lane";
import type { LeaseHandle } from "./lease";

export interface ExecutionLane {
  handle: Lane;
  publicId(localId: string): string;
  routes: Map<string, string>;
  /** The lease this lane runs under — its MACHINE — or null for a lane on a
   *  machine this run did not lease (localhost, an agent-held venue). */
  lease: LeaseHandle | null;
}

/** One lease and every lane this run runs under it: the unit a run loses
 *  when a machine goes, and the unit it moves. */
export interface Machine {
  lease: LeaseHandle;
  /** Whether the platform's primary lane runs (or is to run) here. */
  primary: boolean;
  lanes: readonly ExecutionLane[];
}

interface PlatformExecution {
  cancelled: boolean;
  lanes: ExecutionLane[];
  leases: Set<LeaseHandle>;
  /** The lease under the platform's primary lane, while the run holds it. */
  primary: LeaseHandle | null;
}

/** Runtime ownership and routing for a platform, independent of lane count:
 *  which lanes it runs, which public node each routes, which leases it
 *  holds, and which lanes run under which lease. */
export class ExecutionRoster {
  readonly #platforms = new Map<string, PlatformExecution>();
  readonly #release: (lease: LeaseHandle) => void;

  constructor(release: (lease: LeaseHandle) => void) {
    this.#release = release;
  }

  #for(platform: string): PlatformExecution {
    const current = this.#platforms.get(platform);
    if (current !== undefined) return current;
    const created: PlatformExecution = {
      cancelled: false,
      lanes: [],
      leases: new Set(),
      primary: null,
    };
    this.#platforms.set(platform, created);
    return created;
  }

  ensure(platform: string): void {
    this.#for(platform);
  }

  accepts(platform: string): boolean {
    const execution = this.#platforms.get(platform);
    return execution !== undefined && !execution.cancelled;
  }

  isCancelled(platform: string): boolean {
    return this.#platforms.get(platform)?.cancelled === true;
  }

  /** Hold `lease` for this platform. `primary` marks the lease the platform's
   *  primary lane runs under; every other lease is an extra machine. */
  addLease(
    platform: string,
    lease: LeaseHandle,
    role: "primary" | "extra" = "extra",
  ): boolean {
    const execution = this.#for(platform);
    if (execution.cancelled) return false;
    execution.leases.add(lease);
    if (role === "primary") execution.primary = lease;
    return true;
  }

  /** The lease the platform's primary lane runs under, while it is held. */
  primaryLease(platform: string): LeaseHandle | null {
    return this.#platforms.get(platform)?.primary ?? null;
  }

  /** Every lease this platform holds right now. */
  heldLeases(platform: string): LeaseHandle[] {
    return [...(this.#platforms.get(platform)?.leases ?? [])];
  }

  /** The machine `lease` is, while the platform still holds it; undefined once
   *  it has been given back — which is what makes a late sign from a machine
   *  already retired recognisable as one. */
  machine(platform: string, lease: LeaseHandle): Machine | undefined {
    const execution = this.#platforms.get(platform);
    if (execution === undefined || !execution.leases.has(lease)) return undefined;
    return {
      lease,
      primary: execution.primary === lease,
      lanes: execution.lanes.filter((lane) => lane.lease === lease),
    };
  }

  releaseLease(platform: string, lease: LeaseHandle): void {
    const execution = this.#platforms.get(platform);
    if (execution === undefined || !execution.leases.delete(lease)) return;
    if (execution.primary === lease) execution.primary = null;
    this.#release(lease);
  }

  /** Retire a machine: close every lane under `lease` (`close()` never calls
   *  `onDead`), forget their routes, and give the lease back. Answers the
   *  lanes it closed, so the caller can forget them in its own registries. */
  retireMachine(platform: string, lease: LeaseHandle): Lane[] {
    const execution = this.#platforms.get(platform);
    if (execution === undefined) return [];
    const retired = execution.lanes.filter((lane) => lane.lease === lease);
    execution.lanes = execution.lanes.filter((lane) => lane.lease !== lease);
    for (const lane of retired) lane.handle.close();
    this.releaseLease(platform, lease);
    return retired.map((lane) => lane.handle);
  }

  /** A lane on an extra machine has nothing left to run: forget it, and give
   *  its machine back once no lane runs there any more. The primary's lease
   *  is kept until the platform ends. */
  endLane(platform: string, handle: Lane): void {
    const execution = this.#platforms.get(platform);
    const lane = execution?.lanes.find((entry) => entry.handle === handle);
    if (execution === undefined || lane === undefined) return;
    this.dropLane(platform, handle);
    const lease = lane.lease;
    if (lease === null || execution.primary === lease) return;
    if (execution.lanes.some((entry) => entry.lease === lease)) return;
    this.releaseLease(platform, lease);
  }

  /** Give every box this platform holds back: the whole platform is going (a
   *  cancel). One machine going is `retireMachine`. */
  releaseLeases(platform: string): void {
    const execution = this.#platforms.get(platform);
    if (execution === undefined) return;
    execution.primary = null;
    for (const lease of [...execution.leases]) {
      execution.leases.delete(lease);
      this.#release(lease);
    }
  }

  addLane(
    platform: string,
    handle: Lane,
    localIds: readonly string[],
    publicId: (localId: string) => string,
    lease: LeaseHandle | null = null,
  ): void {
    const execution = this.#for(platform);
    if (execution.cancelled) {
      handle.close();
      return;
    }
    execution.lanes.push({
      handle,
      publicId,
      routes: new Map(localIds.map((localId) => [publicId(localId), localId])),
      lease,
    });
  }

  /** Forget one lane and every route it owned. For a lane being REPLACED — a
   *  dead primary whose successor is about to be registered for the same
   *  nodes: leaving the corpse in would keep it first in `route`'s scan (so a
   *  rerun would be dispatched to a closed session) and would keep it in
   *  `lanes()`, where the log drain would stamp truncation notices on nodes
   *  the run is about to run again. Does NOT close the lane — the caller
   *  decides how it dies. */
  dropLane(platform: string, handle: Lane): void {
    const execution = this.#platforms.get(platform);
    if (execution === undefined) return;
    const index = execution.lanes.findIndex((entry) => entry.handle === handle);
    if (index < 0) return;
    execution.lanes.splice(index, 1);
  }

  /** Add routes after a lane receives its deferred task phase. */
  extendLane(
    platform: string,
    handle: Lane,
    localIds: readonly string[],
    publicId: (localId: string) => string,
  ): boolean {
    const execution = this.#platforms.get(platform);
    if (execution === undefined || execution.cancelled) return false;
    const lane = execution.lanes.find((entry) => entry.handle === handle);
    if (lane === undefined) return false;
    for (const localId of localIds) {
      lane.routes.set(publicId(localId), localId);
    }
    return true;
  }

  route(
    platform: string,
    publicId: string,
  ): { lane: Lane; localId: string } | undefined {
    const execution = this.#platforms.get(platform);
    if (execution === undefined || execution.cancelled) return undefined;
    for (const lane of execution.lanes) {
      const localId = lane.routes.get(publicId);
      if (localId !== undefined) return { lane: lane.handle, localId };
    }
    return undefined;
  }

  cancel(platform: string): boolean {
    const execution = this.#platforms.get(platform);
    if (execution?.cancelled === true) return true;
    if (execution === undefined) return false;
    execution.cancelled = true;
    for (const lane of execution.lanes) lane.handle.close();
    this.releaseLeases(platform);
    return true;
  }

  lanes(): ExecutionLane[] {
    return [...this.#platforms.values()].flatMap((value) => value.lanes);
  }
}
