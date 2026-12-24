import { settleFailure } from './failure.js';
import { evaluation } from './expressions.js';
import { task } from './task.js';
import { branch } from './branch.js';
import { sequence } from './sequence.js';
import { parallel } from './parallel.js';
import type { Activation, Evaluation, GraphEvent, GraphPlan, GraphResult, GraphState } from './types.js';
export * from './types.js';
export { validateGraph, runInput } from './validate.js';
/** Pure state machine. Production calls this inside a bounded worker, never on the event loop. */
export function interpret(plan: GraphPlan, previous: GraphState | undefined, event: GraphEvent, evaluator: Evaluation = evaluation()): GraphResult {
  const state: GraphState = previous ? structuredClone(previous) : { input: event.kind === 'start' ? event.input : {}, nodes: {}, activations: {}, status: 'running' };
  const result: GraphResult = { state, commands: [], events: [] };
  if (state.status !== 'running') return result;
  const emit = (kind: 'node.started' | 'node.ended', nodeId: string) => { const event = { kind, nodeId }; result.events.push(event); evaluator.observe?.(event); };
  const nodes = new Map(plan.graph.nodes.map(n => [n.id, n]));
  let current = event.kind === 'start' ? plan.graph.nodes[0]!.id : event.nodeId;
  const context = (bare = false) => ({ ...(bare ? state.nodes : {}), input: state.input, nodes: state.nodes });
  const end = (activation: Activation) => {
    activation.done = true; emit('node.ended', activation.id);
    const node = nodes.get(activation.id)!;
    if ('next' in node && node.next) { start(node.next, activation.parent, activation.output, activation.chainId); return; }
    if (!activation.parent) {
      state.status = 'succeeded'; state.output = activation.output ?? null;
      result.commands.push({ kind: 'finish', output: state.output }); return;
    }
    const parent = state.activations[activation.parent]!;
    const parentNode = nodes.get(parent.id)!;
    parent.pending = parent.pending.filter(id => id !== activation.chainId);
    if (parentNode.type === 'parallel') {
      // Chain continuations keep the branch's original key in pending, see start().
      Object.defineProperty(parent.output, activation.chainId, { value: activation.output ?? null, enumerable: true, writable: true, configurable: true });
      if (!parent.pending.length) end(parent);
    } else {
      parent.output = activation.output;
      const next = parent.remaining.shift();
      if (next) start(next, parent.id, parent.output); else end(parent);
    }
  };
  const start = (id: string, parent: string | null, inherited?: unknown, chainId = id) => {
    current = id;
    const node = nodes.get(id)!;
    const activation: Activation = { id, chainId, parent, pending: [], remaining: [], done: false, ...(inherited === undefined ? {} : { output: inherited }) };
    Object.defineProperty(state.activations, id, { value: activation, enumerable: true, writable: true, configurable: true });
    emit('node.started', id);
    switch (node.type) {
      case 'task': {
        state.counts ??= {};
        let count = (Object.hasOwn(state.counts, id) ? state.counts[id]! : 0) + 1;
        let operationId = id;
        if (count > 1) { operationId = JSON.stringify([id, count]); while (nodes.has(operationId)) operationId = JSON.stringify([id, ++count]); }
        Object.defineProperty(state.counts, id, { value: count, enumerable: true, writable: true, configurable: true });
        const command = task(node, context(), evaluator);
        result.commands.push(operationId === id ? command : { ...command, operationId }); break;
      }
      case 'branch': {
        const selected = branch(node, context(true), evaluator);
        if (selected) { activation.pending = [selected]; start(selected, id, inherited); } else end(activation);
        break;
      }
      case 'sequence': {
        activation.remaining = sequence(node); const first = activation.remaining.shift();
        if (first) { activation.pending = [first]; start(first, id, inherited); } else end(activation);
        break;
      }
      case 'parallel': {
        activation.pending = parallel(node); activation.output = {};
        for (const child of [...activation.pending]) start(child, id);
        if (!activation.pending.length && !activation.done) end(activation);
        break;
      }
    }
  };

  try {
    if (event.kind === 'start') start(plan.graph.nodes[0]!.id, null);
    else {
      const activation = Object.hasOwn(state.activations, event.nodeId) ? state.activations[event.nodeId] : undefined;
      if (!activation || activation.done) return result;
      if (event.kind === 'failed') settleFailure(result, 'TASK_FAILED', event.nodeId);
      else {
        Object.defineProperty(state.nodes, event.nodeId, { value: { output: event.output }, enumerable: true, writable: true, configurable: true });
        activation.output = event.output; end(activation);
      }
    }
  } catch { settleFailure(result, 'INVALID_EXPRESSION', current); }
  return result;
}
