import type { Node } from './types.js';
export const sequence = (node: Extract<Node, {type: 'sequence'}>): string[] => [...node.steps];
