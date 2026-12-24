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
