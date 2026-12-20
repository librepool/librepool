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

  private runJob(fn: () => void | Promise<void>): void {
    try {
      const result = fn();
      if (result && typeof (result as Promise<void>).catch === 'function') {
        (result as Promise<void>).catch((err) => {
          if (this.stopping) {
            // A pass racing a shutdown may fail on a closed DB; suppress only
            // during teardown. Otherwise let the rejection surface like before.
            console.error('[scheduler] background job failed during shutdown:', err);
            return;
          }
          throw err;
        });
      }
    } catch (err) {
      if (this.stopping) {
        console.error('[scheduler] background job failed during shutdown:', err);
        return;
      }
      throw err;
    }
  }

  every(ms: number, fn: () => void | Promise<void>, _opts?: { name?: string }): () => void {
    if (this.stopping) return () => {};
    const id = setInterval(() => { this.runJob(fn); }, ms);
    const stop = () => { clearInterval(id); this.stops.delete(stop); };
    this.stops.add(stop);
    return stop;
  }

  after(ms: number, fn: () => void | Promise<void>): () => void {
    if (this.stopping) return () => {};
    const id = setTimeout(() => { this.stops.delete(stop); this.runJob(fn); }, ms);
    const stop = () => { clearTimeout(id); this.stops.delete(stop); };
    this.stops.add(stop);
    return stop;
  }
}
