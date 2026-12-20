export interface Scheduler {
  every(ms: number, fn: () => void | Promise<void>, opts?: { name?: string }): () => void;
  after(ms: number, fn: () => void | Promise<void>): () => void;
}

function runJob(fn: () => void | Promise<void>): void {
  try {
    const result = fn();
    if (result && typeof (result as Promise<void>).catch === 'function') {
      (result as Promise<void>).catch((err) => {
        console.error('[scheduler] background job failed:', err);
      });
    }
  } catch (err) {
    // A failed background pass (including one racing a shutdown) must not
    // surface as an unhandled rejection to the process safety net.
    console.error('[scheduler] background job failed:', err);
  }
}

export class NodeScheduler implements Scheduler {
  every(ms: number, fn: () => void | Promise<void>, _opts?: { name?: string }): () => void {
    const id = setInterval(() => { runJob(fn); }, ms);
    return () => clearInterval(id);
  }

  after(ms: number, fn: () => void | Promise<void>): () => void {
    const id = setTimeout(() => { runJob(fn); }, ms);
    return () => clearTimeout(id);
  }
}
