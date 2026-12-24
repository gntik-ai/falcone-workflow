export const TASK_TYPES = ['functions.invoke'] as const;
export type Node = { id: string; name?: string; description?: string } & (
  { type: 'task'; taskType: typeof TASK_TYPES[number]; input?: unknown; next?: string } |
  { type: 'sequence'; steps: string[]; next?: string } |
  { type: 'branch'; arms: { when: string; next: string }[]; default?: string } |
  { type: 'parallel'; branches: string[]; next?: string });
export interface InputField { type: 'string' | 'number' | 'boolean' | 'object' | 'array'; required?: boolean; default?: unknown; description?: string }
export interface Graph { name?: string; description?: string; inputs?: Record<string, InputField>; nodes: Node[] }
export interface GraphPlan { interpreterVersion: 'beta-graph-v1'; graph: Graph }
export interface Activation { id: string; chainId: string; parent: string | null; pending: string[]; remaining: string[]; output?: unknown; done: boolean }
export interface GraphState {
  counts?: Record<string, number>;
  input: Record<string, unknown>; nodes: Record<string, { output: unknown }>;
  activations: Record<string, Activation>; status: 'running' | 'succeeded' | 'failed';
  output?: unknown; error?: { code: 'INVALID_EXPRESSION' | 'TASK_FAILED'; nodeId: string };
}
export type GraphEvent = { kind: 'start'; input: Record<string, unknown> } |
  { kind: 'completed'; nodeId: string; output: unknown } | { kind: 'failed'; nodeId: string };
export type Command = { kind: 'start_task'; taskType: typeof TASK_TYPES[number]; operationId?: string; nodeId: string; target: string; input: unknown } |
  { kind: 'finish'; output: unknown } | { kind: 'fail'; code: string; nodeId: string };
export interface GraphResult { state: GraphState; commands: Command[]; events: { kind: 'node.started' | 'node.ended'; nodeId: string }[] }
export interface Evaluation { observe?(event: GraphResult['events'][number]): void; expression(source: string, context: Record<string, unknown>): unknown; value(value: unknown, context: Record<string, unknown>): unknown }
