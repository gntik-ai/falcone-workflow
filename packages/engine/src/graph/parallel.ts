import type { Node } from './types.js';
export const parallel = (node: Extract<Node, {type: 'parallel'}>): string[] => [...node.branches];
