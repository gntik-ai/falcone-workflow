import { approvalSchema, messageWaitSchema, mapSchema, onErrorSchema, runLifecycleSchema, retryPolicySchema, subFlowSchema, waitSchema } from '../graph/schema.js';
import { TASK_TYPES } from '../graph/types.js';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import type { ContractValidator } from '../api/index.js';

/** Pinned contract validators from the immutable contract directory shipped in the image. */
export async function loadContractValidator(contractsDir: string): Promise<ContractValidator> {
  // Extend beta graph fields only; immutable alpha contract artifacts stay pinned.
  const definition = JSON.parse(readFileSync(join(contractsDir, 'engine-definition-v1/schema.json'), 'utf8'));
  definition.definitions.GraphNode.oneOf[0].properties.taskType = { enum: TASK_TYPES };
  definition.definitions.GraphNode.oneOf[0].properties.retryPolicy = retryPolicySchema;
  definition.definitions.GraphNode.oneOf[0].properties.onError = onErrorSchema;
  definition.definitions.GraphNode.oneOf.push(waitSchema, approvalSchema, messageWaitSchema, subFlowSchema, mapSchema(definition.definitions.GraphNode.oneOf[0], subFlowSchema));
  definition.definitions.Refusal.properties.reason.enum.push('unknown_plan', 'sub_flow_recursion', 'sub_flow_depth_exceeded');
  Object.assign(definition.definitions.Graph.properties, runLifecycleSchema(definition.definitions.GraphNode.oneOf[0]));
  const schema = JSON.parse(readFileSync(join(contractsDir, 'engine-run-v1/schema.json'), 'utf8')) as { $id: string; definitions: Record<string, unknown> };
  // Additive beta run controls; the pinned alpha artifacts are never edited.
  const controls = JSON.parse(readFileSync(join(contractsDir, 'engine-run-controls-v1/schema.json'), 'utf8')) as { definitions: Record<string, unknown> };
  for (const name of Object.keys(controls.definitions)) if (Object.hasOwn(schema.definitions, name)) throw new Error(`Run controls redefine ${name}`);
  Object.assign(schema.definitions, controls.definitions);
  const messages = JSON.parse(readFileSync(join(contractsDir, 'engine-messages-v1/schema.json'), 'utf8')) as {definitions:Record<string,unknown>};
  for (const name of Object.keys(messages.definitions)) if (Object.hasOwn(schema.definitions,name)) throw new Error('Messages redefine run contract');
  Object.assign(schema.definitions,messages.definitions);
  Object.assign((schema.definitions.RunView as { properties: object }).properties, (controls.definitions.RunLineage as { properties: object }).properties);
  const { Ajv } = createRequire(import.meta.url)('ajv') as { Ajv: new (o: object) => { addSchema(s: object): void; validate(s: object, v: unknown): boolean } };
  const ajv = new Ajv({ strict: false, validateFormats: false }); ajv.addSchema(schema); ajv.addSchema(definition);
  return (contract, name, value) => ajv.validate({ $ref: `${contract === 'definition' ? definition.$id : schema.$id}#/definitions/${name}` }, value);
}
