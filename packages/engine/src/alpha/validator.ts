import { retryPolicySchema, waitSchema } from '../graph/schema.js';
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
  definition.definitions.GraphNode.oneOf.push(waitSchema);
  const schema = JSON.parse(readFileSync(join(contractsDir, 'engine-run-v1/schema.json'), 'utf8')) as { $id: string };
  const { Ajv } = createRequire(import.meta.url)('ajv') as { Ajv: new (o: object) => { addSchema(s: object): void; validate(s: object, v: unknown): boolean } };
  const ajv = new Ajv({ strict: false, validateFormats: false }); ajv.addSchema(schema); ajv.addSchema(definition);
  return (contract, name, value) => ajv.validate({ $ref: `${contract === 'definition' ? definition.$id : schema.$id}#/definitions/${name}` }, value);
}
