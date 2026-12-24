import { parentPort } from 'node:worker_threads';
import { interpret } from './index.js';
import { evaluation } from './expressions.js';
import type { GraphEvent, GraphPlan, GraphState } from './types.js';
parentPort!.on('message', ({ plan, state, event }: { plan: GraphPlan; state: GraphState | undefined; event: GraphEvent }) => {
  try {
    const evaluator = evaluation();
    evaluator.observe = event => parentPort!.postMessage({ event });
    parentPort!.postMessage({ ready: false, result: interpret(plan, state, event, evaluator) });
  } catch { parentPort!.postMessage({ transitionFailed: true }); }
});
// Importing cel-js and compiling its parser happens before readiness, outside a transaction.
parentPort!.postMessage({ ready: true });
