import { duration, MAX_DURATION_MS } from './duration.js';
import type { Evaluation, Node } from './types.js';
/** Evaluate and bound a dynamic duration only when its node starts. */
export function wait(node: Extract<Node, {type: 'wait'}>, context: Record<string, unknown>, evaluator: Evaluation): number {
  return duration(evaluator.value(node.duration, context), MAX_DURATION_MS);
}
