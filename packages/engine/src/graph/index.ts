import { wait } from './wait.js';
import { duration } from './duration.js';
import { retryable, retryDelay } from './retry.js';
import { settleFailure } from './failure.js';
import { evaluation } from './expressions.js';
import { task } from './task.js';
import { branch } from './branch.js';
import { sequence } from './sequence.js';
import { parallel } from './parallel.js';
import type { Activation, Evaluation, GraphEvent, GraphPlan, GraphResult, GraphState, Node, TimerKind } from './types.js';
export * from './types.js';
export { validateGraph, runInput } from './validate.js';
/** Pure state machine. Production calls this inside a bounded worker, never on the event loop. */
export function interpret(plan: GraphPlan, previous: GraphState | undefined, event: GraphEvent, evaluator: Evaluation = evaluation()): GraphResult {
  const state: GraphState = previous ? structuredClone(previous) : { input: event.kind === 'start' ? event.input : {}, nodes: {}, activations: {}, status: 'running' };
  const result: GraphResult = { state, commands: [], events: [] };
  if (state.status !== 'running') return result;
  // The data an occurrence saw is recorded on its own event, so history never depends on the latest state.
  const emit = (kind: 'node.started' | 'node.ended', nodeId: string, data?: { input?: unknown; output?: unknown }) => {
    const event: GraphResult['events'][number] = { kind, nodeId, ...(data?.input === undefined ? {} : { input: data.input }), ...(data?.output === undefined ? {} : { output: data.output }) };
    result.events.push(event); evaluator.observe?.(event); return event;
  };
  const now = event.now ?? 0;
  const nodes = new Map(plan.graph.nodes.map(n => [n.id, n]));
  // Earlier graph states had no phase; recover active task leaves using the pinned plan.
  for (const node of plan.graph.nodes) if (node.type === 'task' && Object.hasOwn(state.activations, node.id)) {
    const activation = state.activations[node.id]!;
    if (!activation.done && activation.phase === undefined) activation.phase = 'task';
  }
  let current = event.kind === 'start' ? plan.graph.nodes[0]!.id : event.nodeId;
  const context = (bare = false) => ({ ...(bare ? state.nodes : {}), input: state.input, nodes: state.nodes });
  const end = (activation: Activation) => {
    activation.done = true; emit('node.ended', activation.id, { output: activation.output });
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
    const started = emit('node.started', id);
    switch (node.type) {
      case 'task': {
        activation.attempt = 1; activation.scheduledAt = now;
        if (node.retryPolicy?.timeouts?.scheduleToClose) activation.deadline = now + duration(node.retryPolicy.timeouts.scheduleToClose);
        dispatch(node, activation); activation.scheduleOperationId = activation.operationId!;
        if (activation.task?.input !== undefined) started.input = activation.task.input;
        if (activation.deadline !== undefined) timer(activation, 'scheduleToClose', activation.deadline);
        break;
      }
      case 'approval': {
        activation.operationId = operation(id); activation.phase = 'approval';
        result.events.push({kind:'node.waiting',nodeId:id});
        if (node.timeout !== undefined) timer(activation, 'approval', now + duration(node.timeout));
        break;
      }
      case 'wait': {
        activation.operationId = operation(id); activation.phase = 'wait';
        timer(activation, 'wait', now + wait(node, context(), evaluator));
        break;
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

  const operation = (id: string) => {
    state.counts ??= {};
    let count = (Object.hasOwn(state.counts, id) ? state.counts[id]! : 0) + 1;
    let operationId = id;
    if (count > 1) { operationId = JSON.stringify([id, count]); while (nodes.has(operationId)) operationId = JSON.stringify([id, ++count]); }
    Object.defineProperty(state.counts, id, { value: count, enumerable: true, writable: true, configurable: true });
    return operationId;
  };
  const timer = (activation: Activation, kind: TimerKind, dueAt: number) => {
    if (kind === 'approval' || kind === 'wait' || kind === 'retry') activation.nextAt = dueAt;
    const payload = { nodeId: activation.id, operationId: activation.operationId!, kind };
    result.commands.push({ kind: 'timer', id: JSON.stringify([payload.operationId, kind]), dueAt, payload });
  };
  const dispatch = (node: Extract<Node, {type: 'task'}>, activation: Activation) => {
    activation.operationId = operation(node.id); activation.phase = 'task'; delete activation.nextAt;
    const command = activation.task ?? task(node, context(), evaluator);
    activation.task = command;
    result.commands.push({ ...command, ...(activation.operationId === node.id ? {} : { operationId: activation.operationId }),
      ...(node.retryPolicy ? { attempt: activation.attempt ?? 1, retryPolicy: node.retryPolicy } : {}) });
    if (node.retryPolicy) result.events.push({ kind: 'task.scheduled', nodeId: node.id, attempt: activation.attempt ?? 1, operationId: activation.operationId, nextAt: now });
  };
  const failAttempt = (activation: Activation, error: unknown) => {
    const node = nodes.get(activation.id)!;
    result.events.push({ kind: 'task.failed', nodeId: activation.id, attempt: activation.attempt ?? 1, error });
    if (node.type === 'task' && retryable(node.retryPolicy, activation.attempt ?? 1, error) && (activation.deadline === undefined || now < activation.deadline)) {
      activation.phase = 'retry';
      const nextAt = now + retryDelay(node.retryPolicy!, activation.attempt ?? 1);
      timer(activation, 'retry', nextAt);
      result.events.push({ kind: 'task.retry_scheduled', nodeId: activation.id, attempt: (activation.attempt ?? 1) + 1, nextAt });
    } else {
      settleFailure(result, 'TASK_FAILED', activation.id);
      if (error !== undefined) result.state.error = { ...(error && typeof error === 'object' ? error : { reason: error }), code: (error as {code?: string} | null)?.code ?? 'TASK_FAILED', nodeId: activation.id };
    }
  };

  try {
    if (event.kind === 'start') start(plan.graph.nodes[0]!.id, null);
    else {
      const activation = Object.hasOwn(state.activations, event.nodeId) ? state.activations[event.nodeId] : undefined;
      if (!activation || activation.done) return result;
      if (event.kind === 'timer') {
        // Schedule deadline spans all attempts; other timers belong to one operation.
        if (event.operationId !== (event.timerKind === 'scheduleToClose' ? activation.scheduleOperationId : activation.operationId)) return result;
        if (event.timerKind === 'approval') {
          if (activation.phase !== 'approval' || now < (activation.nextAt ?? Infinity)) return result;
          const node = nodes.get(activation.id)!;
          if (node.type !== 'approval') return result;
          if (node.onTimeout !== 'reject') settleFailure(result, 'APPROVAL_TIMEOUT', activation.id);
          else {
            activation.output = {approved:false,comment:null,decidedBy:null,decidedAt:new Date(now).toISOString()};
            Object.defineProperty(state.nodes, activation.id, {value:{output:activation.output},enumerable:true,writable:true,configurable:true});
            result.events.push({kind:'node.decided',nodeId:activation.id,output:activation.output}); end(activation);
          }
        } else if (event.timerKind === 'wait' || event.timerKind === 'retry') {
          if (activation.phase !== event.timerKind || now < (activation.nextAt ?? Infinity)) return result;
          if (event.timerKind === 'wait') end(activation);
          else if (activation.deadline !== undefined && now >= activation.deadline) failAttempt(activation, { code: 'TASK_TIMEOUT', timeout: 'scheduleToClose', retryable: false });
          else { activation.attempt = (activation.attempt ?? 1) + 1; dispatch(nodes.get(activation.id)! as Extract<Node, {type: 'task'}>, activation); }
        } else {
          if (event.timerKind === 'scheduleToClose' && (activation.deadline === undefined || now < activation.deadline)) return result;
          if (event.timerKind !== 'scheduleToClose' && activation.phase !== 'task') return result;
          failAttempt(activation, event.error ?? { code: 'TASK_TIMEOUT', timeout: event.timerKind, retryable: event.timerKind === 'startToClose' });
        }
      } else if (event.kind === 'failed') failAttempt(activation, event.error);
      else {
        Object.defineProperty(state.nodes, event.nodeId, { value: { output: event.output }, enumerable: true, writable: true, configurable: true });
        activation.output = event.output; end(activation);
      }
    }
  } catch { settleFailure(result, 'INVALID_EXPRESSION', current); }
  return result;
}
