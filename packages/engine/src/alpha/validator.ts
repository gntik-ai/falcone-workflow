import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { ContractValidator } from '../api/index.js';

/** Pinned contract validators from the immutable contract directory shipped in the image. */
export async function loadContractValidator(contractsDir: string): Promise<ContractValidator> {
  const oracle = await import(pathToFileURL(join(contractsDir, 'engine-definition-v1/contract.mjs')).href) as { valid(name: string, value: unknown): boolean };
  const schema = JSON.parse(readFileSync(join(contractsDir, 'engine-run-v1/schema.json'), 'utf8')) as { $id: string };
  const { Ajv } = createRequire(import.meta.url)('ajv') as { Ajv: new (o: object) => { addSchema(s: object): void; validate(s: object, v: unknown): boolean } };
  const ajv = new Ajv({ strict: false, validateFormats: false }); ajv.addSchema(schema);
  return (contract, name, value) => contract === 'definition' ? oracle.valid(name, value) : ajv.validate({ $ref: `${schema.$id}#/definitions/${name}` }, value);
}
