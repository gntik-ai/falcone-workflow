import type { Evaluation, Node } from './types.js';
export function branch(node: Extract<Node, {type: 'branch'}>, context: Record<string, unknown>, evaluator: Evaluation): string | undefined {
  for (const arm of node.arms) {
    const source = arm.when.startsWith('${') ? arm.when.slice(2, -1) : arm.when;
    const result = evaluator.expression(source, context);
    if (typeof result !== 'boolean') throw new Error('INVALID_EXPRESSION');
    if (result) return arm.next;
  }
  return node.default;
}
