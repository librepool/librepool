// #368: total duration and byte ceiling for a committed provider stream.
//
// The stall watchdog only measures the gap BETWEEN bytes, so a provider that
// drips one token every few seconds forever (or streams an unbounded amount)
// kept a committed request open indefinitely even though no single read ever
// timed out. The ceiling bounds the WHOLE provider stream per attempt:
//
//   PROVIDER_STREAM_MAX_DURATION_MS  total wall-clock time per attempt
//   PROVIDER_STREAM_MAX_BYTES        total provider payload bytes per attempt
//
// Both default to generous values (30 minutes / 32 MiB) and 0 disables them.
// The ceiling owns an AbortController composed into the provider fetch signal
// so tripping it cancels the upstream; `account()` / `race()` additionally
// enforce the limits on the pump side, so a synthetic/uncancellable upstream
// body still terminates. Pre-commit trips throw for failover; post-commit trips
// surface the surface's existing honest mid-stream error frame and the attempt
// is recorded as `committed`.

import { streamMaxBytes, streamMaxDurationMs } from './provider-timeout.js';

export class StreamCeilingError extends Error {
  status = 504;
  constructor(message: string) {
    super(message);
    this.name = 'StreamCeilingError';
  }
}

/** UTF-8 byte size of one provider chunk, used for byte accounting. */
export function chunkByteLength(value: unknown): number {
  try {
    const serialized = JSON.stringify(value);
    return serialized ? Buffer.byteLength(serialized) : 0;
  } catch {
    return 0;
  }
}

export class StreamCeiling {
  readonly controller = new AbortController();
  readonly signal: AbortSignal;
  private readonly maxDurationMs: number;
  private readonly maxBytes: number;
  private readonly startedAt = Date.now();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private bytes = 0;
  private error: StreamCeilingError | null = null;
  private readonly aborted: Promise<never>;
  private rejectAborted!: (err: unknown) => void;
  private disposed = false;

  constructor() {
    this.maxDurationMs = streamMaxDurationMs();
    this.maxBytes = streamMaxBytes();
    this.signal = this.controller.signal;
    this.aborted = new Promise<never>((_, reject) => {
      this.rejectAborted = reject;
    });
    // Keep a handled reference so a trip with no in-flight race never turns
    // into an unhandled rejection.
    this.aborted.catch(() => {});
    if (this.maxDurationMs > 0) {
      this.timer = setTimeout(() => {
        try {
          this.tripDuration();
        } catch { /* surfaced by the pump/race */ }
      }, this.maxDurationMs);
      this.timer.unref?.();
    }
  }

  /** The ceiling error once tripped, otherwise null. */
  get tripped(): StreamCeilingError | null {
    return this.error;
  }

  private tripDuration(): StreamCeilingError {
    return this.trip(`stream exceeded maximum duration (${this.maxDurationMs}ms)`);
  }

  private tripSize(): StreamCeilingError {
    return this.trip(`stream exceeded maximum size (${this.maxBytes} bytes)`);
  }

  private trip(message: string): StreamCeilingError {
    if (!this.error) {
      this.error = new StreamCeilingError(message);
      this.controller.abort(this.error);
      this.rejectAborted(this.error);
    }
    return this.error;
  }

  /** Throw if either ceiling has already tripped or elapsed. */
  throwIfTripped(): void {
    if (this.error) throw this.error;
    if (this.maxDurationMs > 0 && Date.now() - this.startedAt >= this.maxDurationMs) {
      throw this.tripDuration();
    }
  }

  /** Account bytes for one provider chunk and enforce both ceilings. */
  account(bytes: number): void {
    this.throwIfTripped();
    if (this.maxBytes > 0) {
      this.bytes += Math.max(0, bytes);
      if (this.bytes > this.maxBytes) throw this.tripSize();
    }
    if (this.maxDurationMs > 0 && Date.now() - this.startedAt >= this.maxDurationMs) {
      throw this.tripDuration();
    }
  }

  /** Resolve with `promise`, or reject with the ceiling error on trip. */
  race<T>(promise: Promise<T>): Promise<T> {
    this.throwIfTripped();
    return Promise.race([promise, this.aborted]);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
  }
}

/**
 * Wrap a provider stream so every chunk is accounted by `ceiling` and a trip
 * interrupts a pending read (cancelling the underlying iterator) instead of
 * waiting for the provider to yield or hang up.
 */
export async function* withStreamCeiling<T>(
  source: AsyncIterable<T>,
  ceiling: StreamCeiling,
  bytesOf: (value: T) => number = chunkByteLength,
): AsyncGenerator<T> {
  const iterator = source[Symbol.asyncIterator]();
  let done = false;
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    try {
      const ret = iterator.return?.();
      if (ret && typeof (ret as Promise<unknown>).catch === 'function') {
        (ret as Promise<unknown>).catch(() => {});
      }
    } catch { /* upstream already gone */ }
  };
  try {
    while (true) {
      ceiling.throwIfTripped();
      let result: IteratorResult<T>;
      try {
        result = await ceiling.race(iterator.next());
      } catch (err) {
        if (ceiling.tripped) throw ceiling.tripped;
        throw err;
      }
      if (result.done) {
        done = true;
        return;
      }
      try {
        ceiling.account(bytesOf(result.value));
      } catch (err) {
        close();
        throw err;
      }
      yield result.value;
    }
  } finally {
    if (!done) close();
  }
}
