import type { IncomingMessage, Server } from 'node:http';
import type { Interface as ReadlineInterface } from 'node:readline';

export const DEFAULT_SHUTDOWN_TIMEOUT_MS = 10_000;
export const DEFAULT_MAX_BODY_BYTES = 256 * 1024;

export class PayloadTooLargeError extends Error {
  readonly statusCode = 413;
  readonly maxBytes: number;

  constructor(maxBytes: number) {
    super(`Request body exceeds the ${maxBytes}-byte limit.`);
    this.name = 'PayloadTooLargeError';
    this.maxBytes = maxBytes;
  }
}

export function resolvePositiveInt(value: unknown, fallback: number): number {
  if (value !== undefined && value !== null && value !== '') {
    const parsed = Number(value);
    if (Number.isFinite(parsed) && parsed > 0) {
      return Math.floor(parsed);
    }
  }
  return fallback;
}

export function formatServerBindError(
  err: unknown,
  options: { host?: string; port?: number; serviceName?: string } = {},
): string {
  const host = options.host ?? '127.0.0.1';
  const serviceName = options.serviceName ?? 'hypergit-bridge';
  const target = options.port !== undefined ? `http://${host}:${options.port}` : host;

  if (err && typeof err === 'object') {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'EADDRINUSE') {
      return `[${serviceName}] Failed to bind ${target}: port is already in use (EADDRINUSE).`;
    }
    if (code === 'EACCES') {
      return `[${serviceName}] Failed to bind ${target}: permission denied (EACCES).`;
    }
    if (code === 'EADDRNOTAVAIL') {
      return `[${serviceName}] Failed to bind ${target}: address not available (EADDRNOTAVAIL).`;
    }
    const msg = (err as Error).message;
    if (typeof msg === 'string' && msg.length > 0) {
      return `[${serviceName}] Server error on ${target}: ${msg}`;
    }
  }
  return `[${serviceName}] Server error on ${target}: ${String(err)}`;
}

export function attachServerErrorHandler(
  server: Server,
  options: {
    host?: string;
    port?: number;
    serviceName?: string;
    stderr?: Pick<NodeJS.WriteStream, 'write'>;
    onError?: (err: Error, message: string) => void;
  } = {},
): () => void {
  const stderr = options.stderr ?? process.stderr;
  const handleError = (err: Error): void => {
    const message = formatServerBindError(err, options);
    stderr.write(`${message}\n`);
    if (options.onError) {
      options.onError(err, message);
    } else {
      process.exitCode = 1;
    }
  };
  server.on('error', handleError);
  return () => {
    server.off('error', handleError);
  };
}

/**
 * Reads an HTTP request body up to maxBytes without buffering the full stream on overflow.
 */
export function readLimitedBody(
  req: IncomingMessage,
  maxBytes = DEFAULT_MAX_BODY_BYTES,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const contentLengthHeader = req.headers['content-length'];
    if (contentLengthHeader !== undefined) {
      const declared = Number(
        Array.isArray(contentLengthHeader) ? contentLengthHeader[0] : contentLengthHeader,
      );
      if (Number.isFinite(declared) && declared > maxBytes) {
        req.pause();
        reject(new PayloadTooLargeError(maxBytes));
        return;
      }
    }

    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;

    const cleanup = (): void => {
      req.off('data', onData);
      req.off('end', onEnd);
      req.off('error', onError);
      req.off('aborted', onAborted);
    };

    const onData = (chunk: Buffer | string): void => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      totalBytes += buf.length;
      if (totalBytes > maxBytes) {
        settled = true;
        cleanup();
        chunks.length = 0;
        req.pause();
        reject(new PayloadTooLargeError(maxBytes));
        return;
      }
      chunks.push(buf);
    };

    const onEnd = (): void => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(Buffer.concat(chunks, totalBytes).toString('utf8'));
    };

    const onError = (err: Error): void => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const onAborted = (): void => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error('Request aborted by client.'));
    };

    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
    req.on('aborted', onAborted);
  });
}

export interface HttpLifecycleOptions {
  serviceName?: string;
  shutdownTimeoutMs?: number | string;
  signals?: NodeJS.Signals[];
  processRef?: Pick<NodeJS.Process, 'on' | 'off'>;
  stderr?: Pick<NodeJS.WriteStream, 'write'>;
  onShutdownComplete?: (result: { reason: string; forced: boolean; error: Error | null }) => void;
}

export interface HttpLifecycle {
  isDraining: () => boolean;
  shutdown: (reason?: string) => Promise<{ reason: string; forced: boolean; error: Error | null }>;
  attachSignals: () => () => void;
  detachSignals: () => void;
  shutdownTimeoutMs: number;
}

export function createHttpLifecycle(
  server: Server,
  options: HttpLifecycleOptions = {},
): HttpLifecycle {
  const serviceName = options.serviceName ?? 'hypergit-bridge';
  const shutdownTimeoutMs = resolvePositiveInt(
    options.shutdownTimeoutMs ?? process.env.HYPERGIT_SHUTDOWN_TIMEOUT_MS,
    DEFAULT_SHUTDOWN_TIMEOUT_MS,
  );
  const signals: NodeJS.Signals[] = options.signals ?? ['SIGINT', 'SIGTERM'];
  const processRef = options.processRef ?? process;
  const stderr = options.stderr ?? process.stderr;

  let draining = false;
  let shutdownPromise: Promise<{ reason: string; forced: boolean; error: Error | null }> | null =
    null;
  const signalHandlers = new Map<NodeJS.Signals, () => void>();

  const isDraining = (): boolean => draining;

  const detachSignals = (): void => {
    for (const [signal, handler] of signalHandlers.entries()) {
      processRef.off(signal, handler);
    }
    signalHandlers.clear();
  };

  const shutdown = (
    reason = 'shutdown',
  ): Promise<{ reason: string; forced: boolean; error: Error | null }> => {
    if (shutdownPromise) {
      return shutdownPromise;
    }

    draining = true;
    detachSignals();
    stderr.write(
      `[${serviceName}] Received ${reason}; draining connections (timeout: ${shutdownTimeoutMs}ms)...\n`,
    );

    shutdownPromise = new Promise((resolve) => {
      let settled = false;
      let forced = false;

      const finish = (err: Error | null): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (err && (err as NodeJS.ErrnoException).code !== 'ERR_SERVER_NOT_RUNNING') {
          stderr.write(`[${serviceName}] Error during server close: ${err.message}\n`);
        }
        const result = { reason, forced, error: err };
        options.onShutdownComplete?.(result);
        resolve(result);
      };

      const timer = setTimeout(() => {
        forced = true;
        stderr.write(
          `[${serviceName}] Shutdown deadline (${shutdownTimeoutMs}ms) reached; forcing remaining connections closed.\n`,
        );
        if (typeof server.closeAllConnections === 'function') {
          server.closeAllConnections();
        }
        finish(null);
      }, shutdownTimeoutMs);
      timer.unref();

      if (!server.listening) {
        finish(null);
        return;
      }

      server.close((err) => {
        finish(err ?? null);
      });

      if (typeof server.closeIdleConnections === 'function') {
        server.closeIdleConnections();
      }
    });

    return shutdownPromise;
  };

  const attachSignals = (): (() => void) => {
    if (signalHandlers.size > 0) {
      return detachSignals;
    }
    for (const signal of signals) {
      const handler = (): void => {
        void shutdown(signal);
      };
      signalHandlers.set(signal, handler);
      processRef.on(signal, handler);
    }
    return detachSignals;
  };

  return {
    isDraining,
    shutdown,
    attachSignals,
    detachSignals,
    shutdownTimeoutMs,
  };
}

export interface McpLifecycleOptions {
  serviceName?: string;
  rl: ReadlineInterface;
  waitForDrain?: () => Promise<void>;
  onForceShutdown?: () => void;
  shutdownTimeoutMs?: number | string;
  signals?: NodeJS.Signals[];
  processRef?: Pick<NodeJS.Process, 'on' | 'off'>;
  stderr?: Pick<NodeJS.WriteStream, 'write'>;
}

export interface McpLifecycle {
  isShuttingDown: () => boolean;
  shutdown: (reason?: string) => Promise<{ reason: string; forced: boolean }>;
  attachSignals: () => () => void;
  detachSignals: () => void;
  shutdownTimeoutMs: number;
}

/**
 * Bounded SIGINT/SIGTERM lifecycle wrapper for stdio MCP servers.
 * Writes diagnostics strictly to stderr so stdout carries only valid JSON-RPC frames.
 */
export function createMcpLifecycle(options: McpLifecycleOptions): McpLifecycle {
  const serviceName = options.serviceName ?? 'hypergit-mcp';
  const shutdownTimeoutMs = resolvePositiveInt(
    options.shutdownTimeoutMs ?? process.env.HYPERGIT_SHUTDOWN_TIMEOUT_MS,
    DEFAULT_SHUTDOWN_TIMEOUT_MS,
  );
  const signals: NodeJS.Signals[] = options.signals ?? ['SIGINT', 'SIGTERM'];
  const processRef = options.processRef ?? process;
  const stderr = options.stderr ?? process.stderr;

  let shuttingDown = false;
  let shutdownPromise: Promise<{ reason: string; forced: boolean }> | null = null;
  const signalHandlers = new Map<NodeJS.Signals, () => void>();

  const isShuttingDown = (): boolean => shuttingDown;

  const detachSignals = (): void => {
    for (const [signal, handler] of signalHandlers.entries()) {
      processRef.off(signal, handler);
    }
    signalHandlers.clear();
  };

  const shutdown = (reason = 'shutdown'): Promise<{ reason: string; forced: boolean }> => {
    if (shutdownPromise) {
      return shutdownPromise;
    }

    shuttingDown = true;
    detachSignals();
    stderr.write(
      `[${serviceName}] Received ${reason}; shutting down MCP stdio server (timeout: ${shutdownTimeoutMs}ms)...\n`,
    );
    options.rl.close();

    shutdownPromise = new Promise((resolve) => {
      let settled = false;
      let forced = false;

      const finish = (): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ reason, forced });
      };

      const timer = setTimeout(() => {
        forced = true;
        stderr.write(
          `[${serviceName}] MCP shutdown deadline (${shutdownTimeoutMs}ms) reached; forcing teardown.\n`,
        );
        options.onForceShutdown?.();
        finish();
      }, shutdownTimeoutMs);
      timer.unref();

      const drain = options.waitForDrain ? options.waitForDrain() : Promise.resolve();
      drain.then(finish, finish);
    });

    return shutdownPromise;
  };

  const attachSignals = (): (() => void) => {
    if (signalHandlers.size > 0) {
      return detachSignals;
    }
    for (const signal of signals) {
      const handler = (): void => {
        void shutdown(signal);
      };
      signalHandlers.set(signal, handler);
      processRef.on(signal, handler);
    }
    return detachSignals;
  };

  return {
    isShuttingDown,
    shutdown,
    attachSignals,
    detachSignals,
    shutdownTimeoutMs,
  };
}
