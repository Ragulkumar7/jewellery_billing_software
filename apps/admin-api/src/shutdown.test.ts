import { test } from "node:test";
import assert from "node:assert/strict";
import { createGracefulShutdown, type GracefulShutdownDeps, type ShutdownLogger } from "./shutdown.js";

// Deterministic fake timers so drain-timeout behavior is testable without
// waiting real wall-clock time. `clear` mirrors the loose runtime type used by
// the module (timer handles are opaque `unknown`); `fire` is test-only.
type FakeTimerRegistry = {
  set: (callback: () => void, _ms: number) => number;
  clear: (timer: unknown) => void;
  fire: (timer: number) => void;
  pending: Map<number, () => void>;
};

function fakeTimers(): FakeTimerRegistry {
  const pending = new Map<number, () => void>();
  let nextId = 1;
  return {
    pending,
    set: (callback, _ms) => {
      const id = nextId++;
      pending.set(id, callback);
      return id;
    },
    clear: (timer) => {
      pending.delete(timer as number);
    },
    fire: (timer) => {
      const callback = pending.get(timer);
      if (!callback) return; // already cleared/fired — idempotent like a real timer
      pending.delete(timer);
      callback();
    },
  };
}

type Captured = Array<{ level: string; obj: Record<string, unknown>; msg: string }>;

function fakeLog(): { log: ShutdownLogger; calls: Captured } {
  const calls: Captured = [];
  const log: ShutdownLogger = {
    info: (obj, msg) => calls.push({ level: "info", obj, msg }),
    warn: (obj, msg) => calls.push({ level: "warn", obj, msg }),
    error: (obj, msg) => calls.push({ level: "error", obj, msg }),
  };
  return { log, calls };
}

// Flushes the promise microtask queue (closeResources' finally → exit) that the
// synchronous shutdown() call schedules asynchronously.
function flushMicrotasks(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

function deps(overrides: Partial<Omit<GracefulShutdownDeps, "timers">> = {}): GracefulShutdownDeps & { exitCodes: number[]; timers: FakeTimerRegistry; closeCount: () => number; recoverCount: () => number } {
  const exitCodes: number[] = [];
  const timers = fakeTimers();
  let closeCount = 0;
  let recoverCount = 0;
  const { log, calls } = fakeLog();
  return {
    log: { ...log, callsCount: () => calls } as ShutdownLogger & { callsCount: () => Captured },
    exitCodes,
    timers,
    closeCount: () => closeCount,
    recoverCount: () => recoverCount,
    closeServer: overrides.closeServer ?? ((callback) => {
      closeCount++;
      callback();
    }),
    closeResources: overrides.closeResources ?? (async () => void recoverCount++),
    forceExitMs: 1000,
    exit: (code) => void exitCodes.push(code),
    ...overrides,
  };
}

test("shutdown: completes a clean drain and exits 0", async () => {
  const d = deps();
  const graceful = createGracefulShutdown(d);

  graceful.shutdown("SIGTERM");
  await flushMicrotasks();

  assert.equal(d.closeCount(), 1);
  assert.equal(d.recoverCount(), 1);
  assert.deepEqual(d.exitCodes, [0]);
  assert.equal(d.timers.pending.size, 0, "force-exit timer must be cleared after a clean drain");
  assert.equal(graceful.isShuttingDown(), true);
});

test("shutdown: repeated signals are ignored while draining (idempotent)", async () => {
  const d = deps();
  const graceful = createGracefulShutdown(d);

  graceful.shutdown("SIGTERM");
  graceful.shutdown("SIGINT");
  graceful.shutdown("SIGTERM");
  await flushMicrotasks();

  assert.equal(d.closeCount(), 1, "closeServer must only be called once");
  assert.equal(d.recoverCount(), 1, "resources must only be closed once");
  assert.deepEqual(d.exitCodes, [0], "process must only exit once");
  assert.equal((d.log as ShutdownLogger & { callsCount: () => Captured }).callsCount().filter((c) => c.level === "warn").length, 2, "repeated signals must be logged as warnings");
});

test("shutdown: drain timeout forces exit(1) when closeServer never completes", () => {
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  const d = deps({ closeServer: (_callback) => {} });
  const graceful = createGracefulShutdown(d);

  graceful.shutdown("SIGTERM");

  // closeServer never calls back → the drain hangs → force-exit fires.
  const [timer] = [...d.timers.pending.keys()];
  assert.ok(typeof timer === "number", "force-exit timer must be scheduled");
  d.timers.fire(timer);

  assert.deepEqual(d.exitCodes, [1]);
  assert.equal(d.recoverCount(), 0, "resources should not be closed on force-exit");
});

test("shutdown: force-exit timer is ignored after it already fired", () => {
  const d = deps({ closeServer: (_callback) => {} });
  const graceful = createGracefulShutdown(d);

  graceful.shutdown("SIGTERM");

  const [timer] = [...d.timers.pending.keys()];
  assert.ok(typeof timer === "number", "force-exit timer must be scheduled");
  d.timers.fire(timer);
  const before = d.exitCodes.length;
  // A repeated fire (same timer) must be a no-op — mimic a real cleared timer.
  d.timers.fire(timer);

  assert.equal(d.exitCodes.length, before, "the force-exit handler must not run twice");
  assert.deepEqual(d.exitCodes, [1]);
});

test("shutdown: failed resource close still logs and exits 0 (cleanest exit)", async () => {
  const d = deps({
    closeResources: async () => {
      throw new Error("pool teardown failed");
    },
  });
  const graceful = createGracefulShutdown(d);

  graceful.shutdown("SIGTERM");
  await flushMicrotasks();

  // closeServer completed → closeResources rejected → still exit(0) with error logged.
  assert.deepEqual(d.exitCodes, [0]);
  const errors = (d.log as ShutdownLogger & { callsCount: () => Captured }).callsCount().filter((c) => c.level === "error");
  assert.ok(errors.some((c) => c.msg.includes("closing resources")));
});