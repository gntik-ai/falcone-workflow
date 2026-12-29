import type { GraphResult } from './types.js';
/** All failures discard pending tasks and close every active node in one place. */
export function settleFailure(result: GraphResult, code: string, nodeId: string): GraphResult {
  result.state.status = 'failed'; result.state.error = result.state.originalError ?? { code, nodeId };
  result.commands = [{ kind: 'fail', code:result.state.error.code, nodeId:result.state.error.nodeId }];
  for (const activation of Object.values(result.state.activations)) if (!activation.done) {
    activation.done = true; activation.aborted = true; result.events.push({ kind: 'node.ended', nodeId: activation.id });
  }
  return result;
}
