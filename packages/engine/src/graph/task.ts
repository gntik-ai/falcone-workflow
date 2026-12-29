import type { Evaluation, Node } from './types.js';
export function task(node: Extract<Node, {type: 'task'}>, context: Record<string, unknown>, evaluator: Evaluation) {
  const value = evaluator.value(node.input ?? {}, context);
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('INVALID_EXPRESSION');
  if (Buffer.byteLength(JSON.stringify(value)) > 1024 * 1024) throw new Error('INVALID_EXPRESSION');
  if (node.taskType !== 'functions.invoke') return { kind: 'start_task' as const, nodeId: node.id, taskType: node.taskType, input: value };
  const { actionId, params } = value as Record<string, unknown>;
  if (typeof actionId !== 'string' || !actionId) throw new Error('INVALID_EXPRESSION');
  return { kind: 'start_task' as const, nodeId: node.id, taskType: node.taskType, target: actionId, input: Object.hasOwn(value, 'params') ? params : {} };
}

export function childInput(node: Extract<Node, {type: 'sub-flow'}>, context: Record<string, unknown>, evaluator: Evaluation) {
  const input = evaluator.value(node.input ?? {}, context);
  if (!input || typeof input !== 'object' || Array.isArray(input) || Buffer.byteLength(JSON.stringify(input)) > 256 * 1024) throw new Error('INVALID_EXPRESSION');
  return { flowRef: node.flowRef, definitionVersion: node.definitionVersion, compiledPlanHash: node.compiledPlanHash, input: input as Record<string, unknown> };
}
