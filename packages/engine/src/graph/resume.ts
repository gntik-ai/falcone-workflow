import { completedMapItems } from './map-items.js';
import type { Activation, GraphPlan, GraphState } from './types.js';

export interface Continuation {
  state: GraphState;
  /** Leaves in the current visit which must start a new operation. */
  resumedFrom: string[];
  /** Containers whose current visit is reopened, in parent-before-child order. */
  containers: string[];
}

/** Prepare a private copy. Historical aborted items of a caught map are never reopened. */
export function continuation(plan: GraphPlan, previous: GraphState): Continuation | undefined {
  if (previous.status !== 'failed' || !previous.error || !Object.keys(previous.activations).length) return undefined;
  const state = structuredClone(previous);
  state.reusedMapItems = completedMapItems(plan, previous).map(item => item.id);
  const definitions = new Map(plan.graph.nodes.map(node => [node.id, node]));
  const resumedFrom: string[] = [], containers: string[] = [];
  const visited = new Set<string>();
  const reopen = (activation: Activation, fresh = false) => {
    if (visited.has(activation.id)) return;
    visited.add(activation.id);
    const node = definitions.get(activation.id);
    // A container whose initialization failed has no child visit to reopen.
    // Re-evaluate that step itself. This also starts
    // containers in parallel branches which the original failure never visited.
    const uninitialized = fresh || node?.type === 'branch' && !activation.pending.length || node?.type === 'map' && !activation.map;
    const container = node && !uninitialized && ['sequence', 'parallel', 'branch', 'map'].includes(node.type);
    activation.done = false;
    delete activation.aborted;
    delete activation.error;
    delete activation.reused;
    if (container) {
      containers.push(activation.id);
      // pending is authoritative for maps, including an oversized result which was
      // rejected after its item's node.ended event. Other containers retain chains.
      const children = Object.values(state.activations).filter(child => child.parent === activation.id &&
        (node.type === 'map' ? activation.pending.includes(child.id) : child.aborted &&
          (node.type !== 'parallel' || activation.pending.includes(child.chainId))));
      for (const child of children) reopen(child);
      if (node.type === 'parallel') for (const chainId of activation.pending) {
        // A synchronous failure may have stopped start() before a later branch
        // was visited. It still belongs to this visit, even without an old row.
        if (children.some(child => child.chainId === chainId)) continue;
        const child: Activation = { id: chainId, chainId, parent: activation.id, pending: [], remaining: [], done: false };
        Object.defineProperty(state.activations, chainId, { value: child, enumerable: true, writable: true, configurable: true });
        reopen(child, true);
      }
    } else {
      activation.restart = true;
      resumedFrom.push(activation.id);
    }
  };
  for (const activation of Object.values(state.activations)) {
    if (activation.parent === null && activation.aborted && activation.id !== plan.graph.onFailure?.id) reopen(activation);
  }
  if (!resumedFrom.length) return undefined;
  for (const activation of Object.values(state.activations)) if (!visited.has(activation.id)) activation.reused = true;
  if (plan.graph.onFailure) {
    delete state.activations[plan.graph.onFailure.id];
    delete state.nodes[plan.graph.onFailure.id];
  }
  state.status = 'running';
  delete state.output;
  delete state.error;
  delete state.runDeadline;
  delete state.failureDeadline;
  delete state.failureStarted;
  delete state.originalError;
  delete state.abandoned;
  return { state, resumedFrom, containers };
}
