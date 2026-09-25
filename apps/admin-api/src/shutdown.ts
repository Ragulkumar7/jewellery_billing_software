// Graceful shutdown with an idempotent drain.
//
// Production orchestrators (Railway in deploy, local Ctrl+C) may deliver
// SIGTERM/SIGINT more than once — especially during a slow drain. Every
// handler must therefore be safe to call repeatedly: only the FIRST signal
// starts the drain (stop accepting new connections, wait for in-flight work
// to finish, close the database pool), and repeated signals are logged and
// ignored instead of double-closing the pool or double-exiting.
//
// A bounded force-exit timer guarantees the process cannot hang past the
// orchestrator's own SIGTERM grace period: if the drain does not complete in
// time the process exits with code 1 so the platform can restart it cleanly.

export type ShutdownLogger = {
  info: (obj: Record<string, unknown>, msg: string) => void;
  warn: (obj: Record<string, unknown>, msg: string) => void;
  error: (obj: Record<string, unknown>, msg: string) => void;
};

export type GracefulShutdownDeps = {
  /** Stops the HTTP server from accepting new connections. */
  closeServer: (callback: (error?: Error) => void) => void;
  /** Releases long-lived resources (e.g. the pg pool). Runs after close(). */
  closeResources: () => Promise<unknown>;
  log: ShutdownLogger;
  /** Force-exit timeout in ms. Default 15s (Railway SIGTERM grace period). */
  forceExitMs?: number;
  /** Exits the process. Overridable for tests. */
  exit?: (code: number) => void;
  /** Timers to clear after a clean drain (tests can supply a registry). */
  timers?: { set: (callback: () => void, ms: number) => unknown; clear: (timer: unknown) => void };
};

export type GracefulShutdown = {
  shutdown: (signal: string) => void;
  isShuttingDown: () => boolean;
};

const DEFAULT_FORCE_EXIT_MS = 15_000;

export function createGracefulShutdown(deps: GracefulShutdownDeps): GracefulShutdown {
  const { closeServer, closeResources, log, forceExitMs = DEFAULT_FORCE_EXIT_MS, exit = (code) => process.exit(code) } = deps;

  // Inject small timer helpers so tests can use deterministic fake timers.
  const timers = deps.timers ?? {
    set: (callback: () => void, ms: number) => setTimeout(callback, ms),
    clear: (timer: unknown) => clearTimeout(timer as NodeJS.Timeout),
  };

  let shuttingDown = false;
  let forceTimer: unknown;
  let drained = false;

  function shutdown(signal: string): void {
    if (shuttingDown) {
      // Second signal during the drain: log and keep draining. Re-entering
      // close() would double-close the pool and double-call process.exit.
      log.warn({ signal }, "Ignoring repeated shutdown signal while draining");
      return;
    }
    shuttingDown = true;

    log.info({ signal }, "Received shutdown signal, draining");

    // Bound the drain: if closeServer never finishes (e.g. a connection that
    // refuses to end), do not hang past the platform's grace period.
    forceTimer = timers.set(() => {
      log.error({ signal }, "Force-exit after drain timeout");
      exit(1);
    }, forceExitMs);

    closeServer((error) => {
      if (error) {
        // Prefer a clean exit(0) — remaining cleanup is still attempted.
        log.error({ err: error }, "Error while closing HTTP server");
      }
      void closeResources()
        .catch((resourceError: unknown) => {
          log.error({ err: resourceError }, "Error while closing resources");
        })
        .finally(() => {
          if (!drained) {
            drained = true;
            timers.clear(forceTimer);
            log.info({}, "Drain complete, exiting");
            exit(0);
          }
        });
    });
  }

  return {
    shutdown,
    isShuttingDown: () => shuttingDown,
  };
}