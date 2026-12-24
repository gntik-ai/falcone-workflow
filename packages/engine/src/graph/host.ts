import { Worker } from 'node:worker_threads';
import type { GraphEvent, GraphPlan, GraphResult, GraphState } from './types.js';
export const TRANSITION_MS = 5000;
export const GRAPH_WORKERS = 2;
export interface GraphWorker { transition(plan: GraphPlan, state: GraphState | undefined, event: GraphEvent): Promise<GraphResult>; close(): Promise<void> }
/** Infrastructure failures reject the transaction; they are never interpreter results. */
export class GraphWorkerError extends Error {
  readonly retryable = true;
  constructor() { super('Graph worker unavailable; retry the request'); }
}
export class GraphTransitionError extends Error {
  constructor() { super('GRAPH_TRANSITION_FAILED'); }
}
const idle: Worker[] = [];
const dead = new WeakSet<Worker>();
const waiters: (() => void)[] = [];
let count = 0;
async function acquire(): Promise<Worker> {
  for (;;) {
    const available = idle.pop();
    if (available) {
      if (dead.has(available)) { count--; continue; }
      available.ref(); return available;
    }
    if (count < GRAPH_WORKERS) {
      count++;
      let worker: Worker;
      try {
        worker = new Worker(new URL('./worker.js', import.meta.url), { resourceLimits: { maxOldGenerationSizeMb: 128, stackSizeMb: 4 } });
      } catch {
        count--; waiters.shift()?.(); throw new GraphWorkerError();
      }
      worker.on('error', () => dead.add(worker));
      worker.on('exit', () => dead.add(worker));
      try {
        await new Promise<void>((resolve, reject) => {
          const ready = () => { cleanup(); resolve(); };
          const failed = () => { cleanup(); reject(new GraphWorkerError()); };
          const cleanup = () => { worker.off('message', ready); worker.off('error', failed); worker.off('exit', failed); };
          worker.once('message', ready); worker.once('error', failed); worker.once('exit', failed);
        });
        return worker;
      } catch (error) { count--; void worker.terminate(); waiters.shift()?.(); throw error; }
    }
    await new Promise<void>(resolve => waiters.push(resolve));
  }
}
/** Exclusive lease of a warmed worker. Closing returns it to the bounded pool. */
export async function prepareGraphWorker(): Promise<GraphWorker> {
  const worker = await acquire();
  let broken = false, closed = false, busy = false;
  return {
    async close() {
      if (closed) return;
      closed = true;
      if (broken || dead.has(worker)) { await worker.terminate(); count--; }
      else { worker.unref(); idle.push(worker); }
      waiters.shift()?.();
    },
    transition(plan, state, event) {
      if (closed || broken || busy || dead.has(worker)) return Promise.reject(new GraphWorkerError());
      busy = true;
      return new Promise<GraphResult>((resolve, reject) => {
        const cleanup = () => { busy = false; clearTimeout(timer); worker.off('message', message); worker.off('error', fail); worker.off('exit', fail); };
        const fail = () => { broken = true; cleanup(); void worker.terminate(); reject(new GraphWorkerError()); };
        const message = (value: { result?: GraphResult; transitionFailed?: boolean }) => { if (value.transitionFailed) { cleanup(); reject(new GraphTransitionError()); return; } if (value.result) { cleanup(); resolve(value.result); } };
        const timer = setTimeout(fail, TRANSITION_MS);
        worker.on('message', message); worker.once('error', fail); worker.once('exit', fail);
        try { worker.postMessage({ plan, state, event }); } catch { fail(); }
      });
    },
  };
}
