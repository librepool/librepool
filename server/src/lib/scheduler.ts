export interface Scheduler {
  every(ms: number, fn: () => void | Promise<void>, opts?: { name?: string }): () => void;
  after(ms: number, fn: () => void | Promise<void>): () => void;
}

export class NodeScheduler implements Scheduler {
  private readonly stops = new Set<() => void>();
  private stopping = false;

  /** Stop every armed timer and refuse further scheduling. Called on shutdown
   *  before the database closes so no job can start against a closed DB. */
  stop(): void {
    this.stopping = true;
    for (const stop of this.stops) stop();
    this.stops.clear();
  }

  private reportFailure(err: unknown, name?: string): void {
    const scope = name ? `[scheduler:${name}]` : '[scheduler]';
    console.error(`${scope} background job failed${this.stopping ? ' during shutdown' : ''}:`, err);
  }

  private runJob(
    fn: () => void | Promise<void>,
    name: string | undefined,
    onSettled: () => void,
  ): void {
    let settled = false;
    const settle = () => {
      if (settled) return;
      settled = true;
      onSettled();
    };
    try {
      const result = fn();
      if (result && typeof (result as Promise<void>).then === 'function') {
        Promise.resolve(result).then(
          () => { settle(); },
          (err) => {
            settle();
            this.reportFailure(err, name);
          },
        );
      } else {
        settle();
      }
    } catch (err) {
      settle();
      this.reportFailure(err, name);
    }
  }

  every(ms: number, fn: () => void | Promise<void>, opts?: { name?: string }): () => void {
    if (this.stopping) return () => {};
    let running = false;
    const id = setInterval(() => {
      // A pass that outlives the interval owns the job until it settles; the
      // missed tick is skipped rather than queued.
      if (running) return;
      running = true;
      this.runJob(fn, opts?.name, () => { running = false; });
    }, ms);
    const stop = () => { clearInterval(id); this.stops.delete(stop); };
    this.stops.add(stop);
    return stop;
  }

  after(ms: number, fn: () => void | Promise<void>): () => void {
    if (this.stopping) return () => {};
    const id = setTimeout(() => {
      this.stops.delete(stop);
      this.runJob(fn, undefined, () => {});
    }, ms);
    const stop = () => { clearTimeout(id); this.stops.delete(stop); };
    this.stops.add(stop);
    return stop;
  }
}
