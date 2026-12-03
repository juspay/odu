import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, jest } from "bun:test";
import {
  FLOCK_HELD_STATUS,
  type FlockVerdict,
  agentLeaseLockPath,
  claimLocal,
  classifyFlockExit,
  flockErrorReason,
  lockErrorSentence,
  parseHolderBody,
  probeLocal,
} from "./leaseHold";

const flockAvailable = (() => {
  const r = spawnSync("flock", ["--version"], { encoding: "utf8" });
  return r.error === undefined;
})();

describe("parseHolderBody", () => {
  it("parses pipe-encoded holder lines", () => {
    expect(parseHolderBody("a@b|run#1|100")).toEqual({
      holder: "a@b",
      run: "run#1",
      sinceMs: 100,
    });
  });
});

describe("agentLeaseLockPath", () => {
  it("defaults under the account's cache directory, for slot 0 and slot N", () => {
    const prev = process.env.ODU_LEASE_LOCK;
    delete process.env.ODU_LEASE_LOCK;
    expect(agentLeaseLockPath()).toBe(
      join(homedir(), ".cache", "odu", "venue.lease"),
    );
    expect(agentLeaseLockPath({ slot: 2 })).toBe(
      join(homedir(), ".cache", "odu", "venue.lease.2"),
    );
    if (prev !== undefined) process.env.ODU_LEASE_LOCK = prev;
  });

  it("lets a caller's base override win over the agent's own env", () => {
    const prev = process.env.ODU_LEASE_LOCK;
    process.env.ODU_LEASE_LOCK = "/env/venue.lease";
    expect(agentLeaseLockPath()).toBe("/env/venue.lease");
    expect(agentLeaseLockPath({ lockPath: "/custom" })).toBe("/custom");
    expect(agentLeaseLockPath({ lockPath: "/custom", slot: 1 })).toBe(
      "/custom.1",
    );
    if (prev === undefined) delete process.env.ODU_LEASE_LOCK;
    else process.env.ODU_LEASE_LOCK = prev;
  });
});

describe("classifyFlockExit", () => {
  it("names a status neither flock, <sysexits.h> nor the shell produces", () => {
    expect(FLOCK_HELD_STATUS).toBeGreaterThan(78);
    expect(FLOCK_HELD_STATUS).toBeLessThan(256);
    expect([0, 1, 2, 126, 127, 128]).not.toContain(FLOCK_HELD_STATUS);
  });

  it("reads 0 as taken, the named status as held, everything else as error", () => {
    const cases: Array<{
      status: number | null;
      signal: string | null;
      verdict: FlockVerdict;
    }> = [
      { status: 0, signal: null, verdict: "taken" },
      { status: FLOCK_HELD_STATUS, signal: null, verdict: "held" },
      { status: 66, signal: null, verdict: "error" },
      { status: 73, signal: null, verdict: "error" },
      { status: 71, signal: null, verdict: "error" },
      { status: 1, signal: null, verdict: "error" },
      { status: null, signal: "SIGKILL", verdict: "error" },
    ];
    for (const exit of cases) {
      expect({ exit, verdict: classifyFlockExit(exit) }).toEqual({
        exit,
        verdict: exit.verdict,
      });
    }
  });
});

describe("flockErrorReason", () => {
  it("keeps flock's reason without repeating its own wording", () => {
    expect(
      flockErrorReason("/x/odu.lease", {
        status: 66,
        signal: null,
        stderr:
          "flock: cannot open lock file /x/odu.lease: Permission denied\n",
      }),
    ).toBe("Permission denied");
  });

  it("describes an exit that said nothing", () => {
    expect(
      flockErrorReason("/x/odu.lease", {
        status: null,
        signal: "SIGKILL",
        stderr: "",
      }),
    ).toBe("flock was killed by SIGKILL");
  });
});

describe("lockErrorSentence", () => {
  it("names the lock, the reason, and both uids when they differ", () => {
    const sentence = lockErrorSentence("/var/tmp/odu.lease", "Permission denied", {
      fileUid: 1000,
      processUid: 1001,
    });
    expect(sentence).toContain("/var/tmp/odu.lease");
    expect(sentence).toContain("Permission denied");
    expect(sentence).toContain("uid 1000");
    expect(sentence).toContain("uid 1001");
  });

  it("does not mention owners when the lock is this account's", () => {
    expect(
      lockErrorSentence("/var/tmp/odu.lease", "No such file or directory", null),
    ).toBe(
      "cannot take venue lock /var/tmp/odu.lease: No such file or directory",
    );
  });
});

describe.skipIf(!flockAvailable)("claimLocal / probeLocal", () => {
  const locks: string[] = [];
  afterEach(async () => {
    await new Promise((r) => setTimeout(r, 50));
    for (const lock of locks.splice(0)) {
      for (const p of [lock, `${lock}.holder`]) {
        try {
          if (existsSync(p)) unlinkSync(p);
        } catch {
          /* ignore */
        }
      }
    }
  });

  function tmpLock(): string {
    const lock = join(tmpdir(), `odu-lease-test-${process.pid}-${Date.now()}-${Math.random()}`);
    locks.push(lock);
    return lock;
  }

  it("claims, probes busy, releases to free", async () => {
    const lock = tmpLock();
    expect(probeLocal(lock).state).toBe("free");
    const c = await claimLocal(lock, { holder: "t@h", run: "abc#1" }, {
      nowMs: 1_000,
      maxHoldMs: 0,
      deadManMs: 60_000,
    });
    expect(c.status).toBe("held");
    if (c.status !== "held") return;

    expect(c.hold.lockPath).toBe(lock);
    expect(c.hold.heldBy).toEqual({
      holder: "t@h",
      run: "abc#1",
      sinceMs: 1_000,
    });
    expect(c.hold.isHeld()).toBe(true);
    expect(c.hold.probe(lock)).toEqual({
      state: "busy",
      heldBy: { holder: "t@h", run: "abc#1", sinceMs: 1_000 },
    });
    expect(c.hold.probe(`${lock}-different`)).toBeNull();

    const p = probeLocal(lock);
    expect(p.state).toBe("busy");
    if (p.state === "busy") {
      expect(p.heldBy?.holder).toBe("t@h");
      expect(p.heldBy?.run).toBe("abc#1");
    }

    c.hold.release();
    expect(c.hold.isHeld()).toBe(false);
    expect(c.hold.probe(lock)).toBeNull();
    await new Promise((r) => setTimeout(r, 200));
    expect(probeLocal(lock).state).toBe("free");
  });

  it("second concurrent claim is busy", async () => {
    const lock = tmpLock();
    const a = await claimLocal(lock, { holder: "a@h", run: null }, {
      maxHoldMs: 0,
      deadManMs: 60_000,
    });
    expect(a.status).toBe("held");
    if (a.status !== "held") return;

    const b = await claimLocal(lock, { holder: "b@h", run: null }, {
      maxHoldMs: 0,
      deadManMs: 60_000,
    });
    expect(b.status).toBe("busy");

    a.hold.release();
    await new Promise((r) => setTimeout(r, 200));
  });

  it("dead-man self-releases after idle without noteActivity", async () => {
    const lock = tmpLock();
    let clock = 1_000;
    const timers: Array<{ cb: () => void; ms: number; at: number }> = [];
    const self = jest.fn();
    const c = await claimLocal(
      lock,
      { holder: "t@h", run: null },
      {
        now: () => clock,
        nowMs: clock,
        deadManMs: 45_000,
        maxHoldMs: 0,
        setIntervalFn: ((cb: () => void, ms: number) => {
          const id = { cb, ms, at: clock + ms };
          timers.push(id);
          return id as unknown as ReturnType<typeof setInterval>;
        }) as typeof setInterval,
        clearIntervalFn: ((id: unknown) => {
          const i = timers.indexOf(id as (typeof timers)[0]);
          if (i >= 0) timers.splice(i, 1);
        }) as typeof clearInterval,
        onSelfRelease: self,
      },
    );
    expect(c.status).toBe("held");
    if (c.status !== "held") return;

    // Advance past dead-man without pulsing.
    clock += 50_000;
    for (const t of [...timers]) t.cb();
    expect(self).toHaveBeenCalledWith("dead-man");
    await new Promise((r) => setTimeout(r, 200));
    expect(probeLocal(lock).state).toBe("free");
  });

  it("noteActivity resets the dead-man window", async () => {
    const lock = tmpLock();
    let clock = 1_000;
    const timers: Array<{ cb: () => void }> = [];
    const self = jest.fn();
    const c = await claimLocal(
      lock,
      { holder: "t@h", run: null },
      {
        now: () => clock,
        nowMs: clock,
        deadManMs: 45_000,
        maxHoldMs: 0,
        setIntervalFn: ((cb: () => void) => {
          const id = { cb };
          timers.push(id);
          return id as unknown as ReturnType<typeof setInterval>;
        }) as typeof setInterval,
        clearIntervalFn: ((id: unknown) => {
          const i = timers.indexOf(id as (typeof timers)[0]);
          if (i >= 0) timers.splice(i, 1);
        }) as typeof clearInterval,
        onSelfRelease: self,
      },
    );
    expect(c.status).toBe("held");
    if (c.status !== "held") return;

    clock += 40_000;
    c.hold.noteActivity();
    clock += 40_000; // would have fired without pulse; still within 45s of pulse
    for (const t of [...timers]) t.cb();
    expect(self).not.toHaveBeenCalled();

    clock += 10_000; // now past dead-man from last pulse
    for (const t of [...timers]) t.cb();
    expect(self).toHaveBeenCalledWith("dead-man");
    c.hold.release();
    await new Promise((r) => setTimeout(r, 200));
  });

  it("max-hold self-releases even when pulsed", async () => {
    const lock = tmpLock();
    let clock = 1_000;
    const timers: Array<{ cb: () => void }> = [];
    const self = jest.fn();
    const c = await claimLocal(
      lock,
      { holder: "t@h", run: null },
      {
        now: () => clock,
        nowMs: clock,
        deadManMs: 45_000,
        maxHoldMs: 3_600_000,
        setIntervalFn: ((cb: () => void) => {
          const id = { cb };
          timers.push(id);
          return id as unknown as ReturnType<typeof setInterval>;
        }) as typeof setInterval,
        clearIntervalFn: ((id: unknown) => {
          const i = timers.indexOf(id as (typeof timers)[0]);
          if (i >= 0) timers.splice(i, 1);
        }) as typeof clearInterval,
        onSelfRelease: self,
      },
    );
    expect(c.status).toBe("held");
    if (c.status !== "held") return;

    clock += 3_600_000;
    c.hold.noteActivity(); // still max-hold
    for (const t of [...timers]) t.cb();
    expect(self).toHaveBeenCalledWith("max-hold");
    await new Promise((r) => setTimeout(r, 200));
  });
});

/**
 * A LOCK NOBODY HOLDS AND NOBODY CAN TAKE IS NOT A BUSY ONE.
 *
 * `busy` tells a run to wait, because whoever holds the lock will let go. A
 * lock file flock(1) cannot even open is held by nobody, so waiting on it never
 * ends: the run queues behind a venue no run could take, and nothing says why.
 * flock(1) reports the two differently — its conflict status (1 unless `-E`
 * names another) for a held lock, a <sysexits.h> status and a sentence on
 * stderr for everything else — and these hold the agent to that difference.
 */
describe.skipIf(!flockAvailable)("a venue lock that cannot be taken", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  function scratch(): string {
    const dir = mkdtempSync(join(tmpdir(), "odu-lease-test-"));
    dirs.push(dir);
    return dir;
  }

  /** A lock path flock itself must open and cannot: a symlink into a directory
   *  that does not exist. The symlink's OWN directory does, so the agent's
   *  directory pre-check passes and the failure is flock's — `open` follows
   *  the link, gets ENOENT, and exits 66 with its own sentence. This is the
   *  staging that reaches the classifier under every uid. */
  function danglingLock(): string {
    const dir = scratch();
    const lock = join(dir, "odu.lease");
    symlinkSync(join(dir, "gone", "target"), lock);
    return lock;
  }

  const identity = { holder: "t@h", run: null };
  const hold = { maxHoldMs: 0, deadManMs: 60_000 };
  const isRoot = process.getuid?.() === 0;

  // The shape that was reported: the lock file exists and this account may not
  // open it. Root opens anything, so the case cannot be staged as root.
  it.skipIf(isRoot)("probe: a lock file this account may not open is an error, not busy", () => {
    const lock = join(scratch(), "odu.lease");
    writeFileSync(lock, "");
    chmodSync(lock, 0o000);

    const probe = probeLocal(lock);
    expect(probe.state).toBe("error");
    if (probe.state !== "error") return;
    expect(probe.error).toContain(lock);
    expect(probe.error).toContain("Permission denied");
  });

  // The same failure, staged so that it holds for every account: a regular
  // file sits where the lock's directory must be, and a file cannot be made a
  // directory. flock(1) does not create directories either.
  it("probe: a lock file whose directory cannot be created is an error, not busy", () => {
    const parent = join(scratch(), "not-a-dir");
    writeFileSync(parent, "");
    const lock = join(parent, "odu.lease");

    const probe = probeLocal(lock);
    expect(probe.state).toBe("error");
    if (probe.state !== "error") return;
    expect(probe.error).toContain(lock);
    expect(probe.error).toContain("EEXIST");
  });

  it("claim: a lock file whose directory cannot be created is an error, not busy", async () => {
    const parent = join(scratch(), "not-a-dir");
    writeFileSync(parent, "");
    const lock = join(parent, "odu.lease");

    const claim = await claimLocal(lock, identity, hold);
    if (claim.status === "held") claim.hold.release();
    expect(claim.status).toBe("error");
    if (claim.status !== "error") return;
    expect(claim.error).toContain(lock);
    expect(claim.error).toContain("EEXIST");
  });

  it("probe: a lock file flock cannot open is an error, with flock's own reason", () => {
    const lock = danglingLock();

    const probe = probeLocal(lock);
    expect(probe.state).toBe("error");
    if (probe.state !== "error") return;
    expect(probe.error).toContain(lock);
    expect(probe.error).toContain("No such file or directory");
  });

  it("claim: a lock file flock cannot open is an error, with flock's own reason", async () => {
    const lock = danglingLock();

    const claim = await claimLocal(lock, identity, hold);
    if (claim.status === "held") claim.hold.release();
    expect(claim.status).toBe("error");
    if (claim.status !== "error") return;
    expect(claim.error).toContain(lock);
    expect(claim.error).toContain("No such file or directory");
  });

  // The lock itself is free here. What fails is the command flock(1) runs once
  // it has the lock, and flock passes that command's status through — a plain 1
  // from the shell, which is also flock's own default status for "held".
  it("claim: a holder file that cannot be written is an error, not busy", async () => {
    const lock = join(scratch(), "odu.lease");
    mkdirSync(`${lock}.holder`);

    const claim = await claimLocal(lock, identity, hold);
    if (claim.status === "held") claim.hold.release();
    expect(claim.status).toBe("error");
    // Nothing is left holding it: the claim's flock exited with its command.
    expect(probeLocal(lock).state).toBe("free");
  });
});
