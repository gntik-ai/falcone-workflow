import type { GraphPlan, GraphState } from './types.js';

/** Stable item identity, disjoint from every definition (including the failure handler). */
export function mapItemId(definitions: readonly { id: string }[], parent: string, index: number): string {
  let id = JSON.stringify(['map', parent, index]);
  while (definitions.some(node => node.id === id)) id = JSON.stringify([id]);
  return id;
}

/** Finished items are compacted out of activations; the ordered map result is authoritative. */
export function completedMapItems(plan: GraphPlan, state: GraphState) {
  const definitions = [...plan.graph.nodes, ...(plan.graph.onFailure ? [plan.graph.onFailure] : [])];
  return plan.graph.nodes.flatMap(node => {
    if (node.type !== 'map') return [];
    const activation = state.activations[node.id];
    if (!activation) return [];
    const items = activation.map?.items ?? (!activation.error && activation.done
      ? (activation.output as { items?: unknown[] } | undefined)?.items : undefined);
    if (!Array.isArray(items)) return [];
    const count = activation.map?.cursor ?? items.length;
    return Array.from({length: count}, (_, index) => {
      const id = mapItemId(definitions, node.id, index);
      return {id, parent: node.id, index, output: items[index]};
    }).filter(item => !activation.pending.includes(item.id));
  });
}
