/**
 * Drain stdout/stderr before exiting (NOT-1111).
 *
 * Node writes to a pipe are async: `console.log(bigString)` only queues the
 * bytes, and `process.exit()` drops whatever is still queued past the pipe
 * buffer. File and TTY destinations write synchronously, which is why the
 * same output survived a redirect but truncated through a pipe at 64 KiB.
 * `exitAfterFlush` queues an empty write behind everything already pending
 * and exits from its callback, so every queued byte has been handed to the
 * kernel (or failed with EPIPE, which `guardBrokenPipes` swallows) first.
 * The forced `process.exit` stays so commands that leave handles open
 * (timers, sockets) still terminate once the streams are drained.
 */

type StreamLike = NodeJS.WriteStream;

let guardsInstalled = false;

/**
 * Swallow `EPIPE` on stdout/stderr: the reader closed early
 * (`agent-deck run list --json | head -c 10`), which is a normal Unix exit
 * shape, not an error worth a stack trace. Any other stream error keeps the
 * default unhandled-`error` crash so real failures stay visible.
 */
export function guardBrokenPipes(): void {
  if (guardsInstalled) {
    return;
  }
  guardsInstalled = true;
  const swallowEpipe = (error: unknown): void => {
    if ((error as NodeJS.ErrnoException)?.code === 'EPIPE') {
      return;
    }
    throw error;
  };
  process.stdout.on('error', swallowEpipe);
  process.stderr.on('error', swallowEpipe);
}

function flushStream(stream: StreamLike): Promise<void> {
  if (stream.destroyed || stream.writableEnded) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    let settled = false;
    const finish = (): void => {
      if (settled) {
        return;
      }
      settled = true;
      stream.off('error', finish);
      stream.off('close', finish);
      resolve();
    };
    stream.once('error', finish);
    stream.once('close', finish);
    try {
      // The empty write queues behind all pending bytes; its callback
      // (or an error/close on a broken stream) means the queue is empty.
      stream.write('', finish);
    } catch {
      finish();
    }
  });
}

/** Resolve once both streams have flushed everything queued so far. */
export async function flushStreams(): Promise<void> {
  await Promise.allSettled([flushStream(process.stdout), flushStream(process.stderr)]);
}

/** Flush stdout/stderr, then force-exit with `code` (never returns). */
export async function exitAfterFlush(code: number): Promise<never> {
  process.exitCode = code;
  await flushStreams();
  process.exit(code);
}
