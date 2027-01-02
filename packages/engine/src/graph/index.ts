import { messageKey } from '../runs/message-request.js';
import { mapItemId } from './map-items.js';
import { startApprovalNotices, advanceApprovalNotices, noticeNamespace, closeApprovalNoticeState, type NoticeResult } from './approval-notices.js';
import assert from 'node:assert/strict';
import { wait } from './wait.js';
import { duration } from './duration.js';
import { retryable, retryDelay } from './retry.js';
import { settleFailure } from './failure.js';
import { evaluation } from './expressions.js';
import { childInput, task } from './task.js';
import { branch } from './branch.js';
import { sequence } from './sequence.js';
import { parallel } from './parallel.js';
import type { Activation, Evaluation, GraphEvent, GraphPlan, GraphResult, GraphState, Node, TimerKind } from './types.js';
export * from './types.js';
export { validateGraph, runInput } from './validate.js';
/** Pure state machine. Production calls this inside a bounded worker, never on the event loop. */
function transition(plan: GraphPlan, previous: GraphState | undefined, event: GraphEvent, evaluator: Evaluation = evaluation(), entry?: string): GraphResult {
  const state: GraphState = previous ? structuredClone(previous) : { input: event.kind === 'start' ? event.input : {}, nodes: {}, activations: {}, status: 'running' };
  const result: GraphResult = { state, commands: [], events: [] };
  if (state.status !== 'running') return result;
  // The data an occurrence saw is recorded on its own event, so history never depends on the latest state.
  const emit = (kind: 'node.started' | 'node.ended', nodeId: string, data?: { input?: unknown; output?: unknown; outcome?: 'failed'; error?: unknown }) => {
    const event: GraphResult['events'][number] = { kind, nodeId, ...(data?.input === undefined ? {} : { input: data.input }), ...(data?.output === undefined ? {} : { output: data.output }),
      ...(data?.outcome === undefined ? {} : { outcome: data.outcome, error: data.error }) };
    result.events.push(event); evaluator.observe?.(event); return event;
  };
  const now = event.now ?? 0;
  const definitions = [...plan.graph.nodes, ...(plan.graph.onFailure ? [plan.graph.onFailure] : [])];
  const nodes = new Map(definitions.map(n => [n.id, n]));
  // Item ids are stable, disjoint from all definition ids, and recoverable after restart.
  const itemId = (id: string, index: number) => mapItemId(definitions, id, index);
  for (const node of plan.graph.nodes) if (node.type === 'map') {
    for (let index = 0; index < node.maxItems; index++) {
      const id = itemId(node.id, index);
      nodes.set(id, { ...node.body, id });
    }
  }
  // Earlier graph states had no phase; recover active task leaves using the pinned plan.
  for (const node of plan.graph.nodes) if (node.type === 'task' && Object.hasOwn(state.activations, node.id)) {
    const activation = state.activations[node.id]!;
    if (!activation.done && activation.phase === undefined) activation.phase = 'task';
  }
  let current = event.kind === 'start' || event.kind === 'resume' ? entry ?? plan.graph.nodes[0]!.id : event.nodeId;
  const context = (bare = false) => ({ ...(bare ? state.nodes : {}), input: state.input, nodes: state.nodes, ...(state.originalError ? {error: {code: state.originalError.code, nodeId: state.originalError.nodeId}} : {}) });
  const notices = (activation: Activation, update: NoticeResult) => {
    const previousDue = activation.notices?.nextReminderAt;
    activation.notices = update.state;
    result.events.push(...update.events);
    const node = nodes.get(activation.id)!;
    if (node.type !== 'approval' || !node.notices) return;
    for (const task of update.tasks) {
      result.commands.push({kind:'start_task',nodeId:activation.id,operationId:task.operationId,taskType:task.taskType,...(task.taskType === 'functions.invoke' ? {target:task.input.actionId as string,input:{...task.input.params as Record<string,unknown>,notice:task.input.notice}} : {input:task.input}),attempt:task.attempt,notice:true});
      result.commands.push({kind:'timer',id:JSON.stringify([task.operationId,'noticeAttempt']),dueAt:task.deadline,payload:{nodeId:activation.id,operationId:task.operationId,kind:'noticeAttempt'}});
    }
    if (update.state.nextReminderAt !== undefined && update.state.nextReminderAt !== previousDue) result.commands.push({kind:'timer',id:JSON.stringify([activation.operationId,'notice']),dueAt:update.state.nextReminderAt,payload:{nodeId:activation.id,operationId:activation.operationId!,kind:'notice'}});
  };
  const pumping = new Set<string>();
  const pumpContexts = new Map<string, WeakMap<object, unknown>>();
  const end = (activation: Activation) => {
    const node = nodes.get(activation.id)!;
    // A caught step ends as failed and its chain goes on at onError.next, carrying what the step received.
    const failed = activation.error !== undefined;
    activation.done = true; emit('node.ended', activation.id, failed ? { outcome: 'failed', error: activation.error } : { output: activation.output });
    const next = failed ? errorEdge(activation.id)!.next : 'next' in node ? node.next : undefined;
    if (next) { start(next, activation.parent, activation.output, activation.chainId); return; }
    if (!activation.parent) {
      if (state.failureStarted) { settleFailure(result, state.originalError!.code, state.originalError!.nodeId); return; }
      state.status = 'succeeded'; state.output = activation.output ?? null;
      result.commands.push({ kind: 'finish', output: state.output }); return;
    }
    const parent = state.activations[activation.parent]!;
    const parentNode = nodes.get(parent.id)!;
    if (parentNode.type === 'map') {
      const items = parent.map!.items;
      const output = activation.output ?? null;
      // Bound retained results before accepting another large item into durable state.
      const candidate = items.slice();
      candidate[activation.mapIndex!] = output;
      if (Buffer.byteLength(JSON.stringify(candidate)) > 1024 * 1024) {
        delete state.nodes[activation.id];
        delete activation.output;
        settleFailure(result, 'MAP_RESULT_TOO_LARGE', parent.id);
        result.state.error!.index = activation.mapIndex!;
        return;
      }
      items[activation.mapIndex!] = output;
      parent.pending = parent.pending.filter(id => id !== activation.id);
      // Finished items retain only their ordered result, not a second copy of inputs/output.
      delete state.activations[activation.id]; delete state.nodes[activation.id];
      pump(parent, parentNode); return;
    }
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
  const errorEdge = (id: string) => { const node = nodes.get(id)!; return 'onError' in node ? node.onError : undefined; };
  /** The step has failed for good and has an onError: record code and node only, then follow the edge. */
  const caught = (activation: Activation, code: unknown, index?: number) => {
    const error = { code: typeof code === 'string' && code ? code : 'TASK_FAILED', nodeId: activation.id, ...(index === undefined ? {} : { index }) };
    if (activation.map) {
      abandonItems(activation);
      delete activation.map;
      // The edge may lead back to this map in a sequence; that is a new pump.
      pumping.delete(activation.id); pumpContexts.delete(activation.id);
    }
    activation.error = error;
    Object.defineProperty(state.nodes, activation.id, { value: { error: { ...error } }, enumerable: true, writable: true, configurable: true });
    end(activation);
  };
  /** Close the items of a failed map while the run goes on: nothing of theirs may still be started. */
  const abandonItems = (map: Activation) => {
    const dropped = new Set<string>();
    for (const id of map.pending) {
      const item = state.activations[id];
      if (!item || item.done) continue;
      item.done = true; item.aborted = true; emit('node.ended', id);
      if (item.operationId) dropped.add(item.operationId);
    }
    map.pending = [];
    result.commands = result.commands.filter(c => c.kind === 'start_task' ? !dropped.has(c.operationId ?? c.nodeId) : c.kind !== 'timer' || !dropped.has(c.payload.operationId));
    state.abandoned = [...state.abandoned ?? [], ...dropped];
  };
  const stepFailed = (activation: Activation, code: string) => {
    if (errorEdge(activation.id)) caught(activation, code);
    else settleFailure(result, code, activation.id);
  };
  const start = (id: string, parent: string | null, inherited?: unknown, chainId = id, mapIndex?: number) => {
    current = id;
    const node = nodes.get(id)!;
    const activation: Activation = { id, chainId, parent, pending: [], remaining: [], done: false, ...(inherited === undefined ? {} : { output: inherited }) };
    Object.defineProperty(state.activations, id, { value: activation, enumerable: true, writable: true, configurable: true });
    if (mapIndex !== undefined) activation.mapIndex = mapIndex;
    const started = emit('node.started', id);
    switch (node.type) {
      case 'task': {
        activation.attempt = 1; activation.scheduledAt = now;
        if (node.retryPolicy?.timeouts?.scheduleToClose) activation.deadline = now + duration(node.retryPolicy.timeouts.scheduleToClose);
        try { dispatch(node, activation); } catch (error) {
          if (activation.mapIndex === undefined && !node.onError) throw error;
          failAttempt(activation, { code: 'INVALID_EXPRESSION', retryable: false });
          break;
        }
        activation.scheduleOperationId = activation.operationId!;
        if (activation.task?.input !== undefined) started.input = activation.task.input;
        if (activation.deadline !== undefined) timer(activation, 'scheduleToClose', activation.deadline);
        break;
      }
      case 'sub-flow': {
        try { activation.child = childInput(node, nodeContext(activation), itemEvaluator(activation)); } catch (error) {
          if (activation.mapIndex === undefined && !node.onError) throw error;
          failAttempt(activation, { code: 'INVALID_EXPRESSION', retryable: false });
          break;
        }
        // The parent only waits: the durable 'child' timer creates the child and observes its end.
        activation.operationId = operation(id); activation.phase = 'subflow';
        started.input = activation.child.input;
        timer(activation, 'child', now);
        break;
      }
      case 'map': {
        // A later visit is fresh, even when this run originally reused some of
        // the map's item identities. Resume itself reopens the existing container.
        if (state.reusedMapItems?.length) {
          const ids = new Set(Array.from({length: node.maxItems}, (_, index) => itemId(id, index)));
          state.reusedMapItems = state.reusedMapItems.filter(item => !ids.has(item));
        }
        const source = node.collection;
        let collection: unknown, refused: string | undefined;
        try {
          collection = evaluator.expression(source.startsWith('${') ? source.slice(2, -1) : source, context(), value => {
            refused = !Array.isArray(value) ? 'MAP_COLLECTION_NOT_LIST' : value.length > node.maxItems ? 'MAP_MAX_ITEMS_EXCEEDED' : undefined;
            if (refused) throw new Error(refused);
          });
        } catch (error) {
          if (refused) { stepFailed(activation, refused); break; }
          if (!node.onError) throw error;
          caught(activation, 'INVALID_EXPRESSION'); break;
        }
        assert(Array.isArray(collection));
        activation.map = { collection, cursor: 0, items: [] };
        pump(activation, node); break;
      }
      case 'approval': {
        activation.operationId = operation(id); activation.phase = 'approval';
        result.events.push({kind:'node.waiting',nodeId:id});
        if (node.timeout !== undefined) timer(activation, 'approval', now + duration(node.timeout));
        if (node.notices) {
          const noticeOperation = noticeNamespace(activation.operationId, nodes.keys());
          notices(activation, startApprovalNotices(node.notices, {nodeId:id,operationId:noticeOperation,now,...(activation.nextAt === undefined ? {} : {timeoutAt:activation.nextAt})}, context(), evaluation()));
        }
        break;
      }
      case 'message-wait': {
        try {
          const source = node.key;
          const key = evaluator.expression(source.startsWith('${') && source.endsWith('}') ? source.slice(2, -1) : source, context());
          if (!messageKey(key)) throw new Error('INVALID_MESSAGE_KEY');
          activation.message = {message:node.message,key};
        } catch { stepFailed(activation, 'INVALID_EXPRESSION'); break; }
        activation.operationId = operation(id); activation.phase = 'message';
        result.events.push({kind:'node.waiting',nodeId:id});
        timer(activation, 'message', now + duration(node.timeout));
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
        for (const child of [...activation.pending]) { if (state.status !== 'running') break; start(child, id); }
        if (!activation.pending.length && !activation.done) end(activation);
        break;
      }
    }
  };

  const pump = (activation: Activation, node: Extract<Node, {type: 'map'}>) => {
    if (pumping.has(activation.id)) return;
    pumping.add(activation.id);
    // Shared input/nodes are boxed once per pump, while every item keeps its own result budget.
    pumpContexts.set(activation.id, new WeakMap());
    const map = activation.map!;
    while (state.status === 'running' && !activation.done && activation.pending.length < node.maxConcurrency && map.cursor < map.collection.length) {
      const index = map.cursor++;
      const id = itemId(node.id, index);
      activation.pending.push(id); start(id, activation.id, undefined, id, index);
    }
    pumping.delete(activation.id);
    pumpContexts.delete(activation.id);
    if (state.status === 'running' && !activation.done && !activation.pending.length) {
      activation.output = { items: map.items };
      delete activation.map;
      Object.defineProperty(state.nodes, activation.id, {value:{output:activation.output},enumerable:true,writable:true,configurable:true});
      end(activation);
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
    if (kind === 'approval' || kind === 'message' || kind === 'wait' || kind === 'retry') activation.nextAt = dueAt;
    const payload = { nodeId: activation.id, operationId: activation.operationId!, kind };
    result.commands.push({ kind: 'timer', id: JSON.stringify([payload.operationId, kind]), dueAt, payload });
  };
  const nodeContext = (activation: Activation) => ({ ...context(), ...(activation.mapIndex === undefined ? {} : { index: activation.mapIndex, item: state.activations[activation.parent!]!.map!.collection[activation.mapIndex] }) });
  const itemEvaluator = (activation: Activation) => activation.mapIndex === undefined ? evaluator : evaluation(pumpContexts.get(activation.parent!));
  const dispatch = (node: Extract<Node, {type: 'task'}>, activation: Activation) => {
    activation.operationId = operation(activation.id); activation.phase = 'task'; delete activation.nextAt;
    // Each item owns its input budget; siblings must not exhaust it during a pump.
    const command = activation.task ?? task(node, nodeContext(activation), itemEvaluator(activation));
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
      if (activation.mapIndex !== undefined) {
        const parent = state.activations[activation.parent!]!;
        const mapNode = nodes.get(parent.id)! as Extract<Node, {type:'map'}>;
        if (mapNode.failurePolicy.mode === 'continue') {
          const { code, childCode } = (error ?? {}) as { code?: string; childCode?: string };
          activation.output = { error: { code: code ?? 'TASK_FAILED', ...(childCode === undefined ? {} : { childCode }) } };
          end(activation); return;
        }
        if (errorEdge(parent.id)) { caught(parent, (error as {code?: unknown} | null | undefined)?.code, activation.mapIndex); return; }
      } else if (errorEdge(activation.id)) { caught(activation, (error as {code?: unknown} | null | undefined)?.code); return; }
      if (state.failureStarted) {
        activation.error = error ?? {code:'TASK_FAILED'};
        activation.output = {error:activation.error};
        Object.defineProperty(state.nodes, activation.id, {value:{output:activation.output},enumerable:true,writable:true,configurable:true});
      }
      const failureNodeId = activation.mapIndex === undefined ? activation.id : activation.parent!;
      settleFailure(result, 'TASK_FAILED', failureNodeId);
      if (activation.mapIndex !== undefined) result.state.error!.index = activation.mapIndex!;
      if (error !== undefined) result.state.error = { ...(error && typeof error === 'object' ? error : { reason: error }), code: (error as {code?: string} | null)?.code ?? 'TASK_FAILED', nodeId: failureNodeId, ...(activation.mapIndex === undefined ? {} : {index: activation.mapIndex}) };
    }
  };

  try {
    if (event.kind === 'resume') {
      for (const id of event.containers) if (state.activations[id] && !state.activations[id]!.done) emit('node.started', id);
      for (const id of event.resumedFrom) {
        const activation = state.activations[id];
        // A synchronous failure may already have closed the remaining siblings.
        if (state.status !== 'running' || !activation || activation.done || !activation.restart) continue;
        start(id, activation.parent, activation.output, activation.chainId, activation.mapIndex);
      }
    } else if (event.kind === 'start') start(entry ?? plan.graph.nodes[0]!.id, null);
    else {
      const activation = Object.hasOwn(state.activations, event.nodeId) ? state.activations[event.nodeId] : undefined;
      if (!activation || activation.done) return result;
      if (event.kind === 'notice') {
        const node = nodes.get(activation.id)!;
        if (node.type === 'approval' && node.notices && activation.notices) notices(activation, advanceApprovalNotices(node.notices, activation.notices, event.action, context(), evaluation()));
      } else if (event.kind === 'timer') {
        if (event.timerKind === 'notice' || event.timerKind === 'noticeAttempt') {
          const node = nodes.get(activation.id)!;
          if (node.type === 'approval' && node.notices && activation.notices && (event.timerKind !== 'notice' || event.operationId === activation.operationId)) notices(activation, advanceApprovalNotices(node.notices, activation.notices, event.timerKind === 'notice' ? {kind:'tick',now} : {kind:'expired',operationId:event.operationId,now,began:(event.error as {ambiguous?:boolean} | undefined)?.ambiguous ?? false}, context(), evaluation()));
          return result;
        }
        // Schedule deadline spans all attempts; other timers belong to one operation.
        if (event.operationId !== (event.timerKind === 'scheduleToClose' ? activation.scheduleOperationId : activation.operationId)) return result;
        if (event.timerKind === 'message') {
          if (activation.phase !== 'message' || now < (activation.nextAt ?? Infinity)) return result;
          const node = nodes.get(activation.id)!;
          if (node.type !== 'message-wait') return result;
          if (node.onTimeout !== 'continue') stepFailed(activation, 'MESSAGE_TIMEOUT');
          else {
            activation.output = {received:false,payload:null,receivedAt:null};
            Object.defineProperty(state.nodes, activation.id, {value:{output:activation.output},enumerable:true,writable:true,configurable:true});
            end(activation);
          }
        } else if (event.timerKind === 'approval') {
          if (activation.phase !== 'approval' || now < (activation.nextAt ?? Infinity)) return result;
          const node = nodes.get(activation.id)!;
          if (node.type !== 'approval') return result;
          if (node.onTimeout !== 'reject') stepFailed(activation, 'APPROVAL_TIMEOUT');
          else {
            activation.output = {...(node.form ? {values:{}} : {}),approved:false,comment:null,decidedBy:null,decidedAt:new Date(now).toISOString()};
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
  } catch {
    if (state.failureStarted) {
      const activation = state.activations[current];
      if (activation) {
        activation.error = {code:'INVALID_EXPRESSION'}; activation.output = {error:activation.error};
        Object.defineProperty(state.nodes, current, {value:{output:activation.output},enumerable:true,writable:true,configurable:true});
      }
    }
    settleFailure(result, 'INVALID_EXPRESSION', current);
  }
  return result;
}

/** Durable run-level lifecycle; the run lock serializes deadlines with completions. */
export function interpret(plan: GraphPlan, previous: GraphState | undefined, event: GraphEvent, evaluator: Evaluation = evaluation()): GraphResult {
  const now = event.now ?? 0;
  let prior = previous;
  let result: GraphResult;
  if (!previous && event.kind === 'start' && plan.graph.timeout !== undefined && duration(plan.graph.timeout) === 0) {
    result = settleFailure({state:{input:event.input,nodes:{},activations:{},status:'running',runDeadline:now},commands:[],events:[]},'RUN_TIMEOUT','');
  } else if (prior?.status === 'running' && (prior.failureStarted ? now >= (prior.failureDeadline ?? Infinity) : now >= (prior.runDeadline ?? Infinity))) {
    prior = structuredClone(prior);
    if (prior.failureStarted) {
      const activation = prior.activations[plan.graph.onFailure!.id]!;
      activation.error = {code:'FAILURE_HANDLER_TIMEOUT'}; activation.output = {error:activation.error};
      Object.defineProperty(prior.nodes, activation.id, {value:{output:activation.output},enumerable:true,writable:true,configurable:true});
    }
    result = settleFailure({state:prior,commands:[],events:[]}, prior.failureStarted ? 'FAILURE_HANDLER_TIMEOUT' : 'RUN_TIMEOUT', prior.failureStarted ? plan.graph.onFailure!.id : '');
  } else {
    result = transition(plan, prior, event, evaluator, prior?.failureStarted ? plan.graph.onFailure?.id : undefined);
    if (((!previous && event.kind === 'start') || event.kind === 'resume') && plan.graph.timeout !== undefined) {
      // PostgreSQL's clock has sub-millisecond precision; timer Dates do not.
      result.state.runDeadline = Math.ceil(now + duration(plan.graph.timeout));
      if (result.state.status === 'running') result.commands.push({kind:'timer',id:JSON.stringify(['','runTimeout']),dueAt:result.state.runDeadline,payload:{nodeId:'',operationId:'',kind:'runTimeout'}});
    }
  }
  if (result.state.status === 'failed' && plan.graph.onFailure && !result.state.failureStarted) {
    const originalError = result.state.error!;
    result.state.originalError = originalError;
    result.state.failureStarted = true;
    result.state.failureDeadline = Math.ceil(now + 600_000);
    result.state.status = 'running';
    // A failure may have exhausted the normal transition's expression budget.
    const handlerEvaluation = evaluation();
    if (evaluator.observe) handlerEvaluation.observe = evaluator.observe;
    const handler = transition(plan, result.state, {kind:'start',input:result.state.input,now}, handlerEvaluation, plan.graph.onFailure.id);
    handler.events.unshift(...result.events);
    result = handler;
    if (result.state.status === 'running') result.commands.push({kind:'timer',id:JSON.stringify(['','failureTimeout']),dueAt:result.state.failureDeadline!,payload:{nodeId:'',operationId:'',kind:'failureTimeout'}});
  }
  for (const activation of Object.values(result.state.activations)) {
    if (activation.notices && (activation.done || result.state.status !== 'running')) {
      closeApprovalNoticeState(activation.notices);
    }
  }
  if (result.state.failureStarted) result.state.error = result.state.originalError!;
  return result;
}
