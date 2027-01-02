import { readFile, writeFile } from 'node:fs/promises';
import SwaggerParser from '@apidevtools/swagger-parser';
import { parse } from 'yaml';

const root = new URL('../', import.meta.url);
for (const basename of ['runs', 'run-controls', 'messages']) {
const document = parse(await readFile(new URL(`openapi/${basename}.yaml`, root), 'utf8'));
await SwaggerParser.validate(structuredClone(document), { resolve: { external: false } });
// Deliberately support only the schema vocabulary used by this contract. New
// constructs must gain generation support instead of silently weakening types.
function type(schema) {
  if (schema.nullable) { const {nullable, ...rest} = schema; return type(rest) + ' | null'; }
  if (Object.keys(schema).every(key => key === 'description')) return 'unknown';
  const supported = new Set(['$ref', 'type', 'enum', 'properties', 'required', 'additionalProperties', 'description', 'minLength', 'pattern', 'format', 'x-apiVersion', 'oneOf', 'items', 'minItems', 'minimum', 'maximum', 'maxLength', 'maxItems', 'default']);
  for (const key of Object.keys(schema)) {
    if (!supported.has(key)) throw new Error(`Unsupported generation keyword: ${key}`);
  }
  if (schema.$ref) return schema.$ref.split('/').at(-1);
  if (schema.oneOf) return schema.oneOf.map(branch => '(' + type(branch) + ')').join(' | ');
  if (schema.enum) return schema.enum.map(value => JSON.stringify(value)).join(' | ');
  if (['string', 'number', 'boolean'].includes(schema.type)) return schema.type;
  if (schema.type === 'integer') return 'number';
  if (schema.type === 'array') return 'Array<' + type(schema.items) + '>';
  if (schema.type === 'object' && typeof schema.additionalProperties === 'object') return 'Record<string, ' + type(schema.additionalProperties) + '>';
  if (schema.type === 'object' && schema.properties) {
    return `{\n${Object.entries(schema.properties).map(([name, value]) => `  ${JSON.stringify(name)}${schema.required?.includes(name) ? '' : '?'}: ${type(value)};`).join('\n')}${schema.additionalProperties === false ? '' : '\n  [key: string]: unknown;'}\n}`;
  }
  throw new Error(`Unsupported schema: ${JSON.stringify(schema)}`);
}
let output = `// Generated from openapi/${basename}.yaml by scripts/runs-types.mjs. Do not edit.\n\n`;
for (const [name, schema] of Object.entries(document.components.schemas)) output += `export type ${name} = ${type(schema)};\n\n`;
output += 'export interface RunOperations {\n';
for (const methods of Object.values(document.paths)) for (const operation of Object.values(methods)) {
  const body = operation.requestBody?.content['application/json'].schema;
  const params = operation.parameters ?? [];
  output += `  ${operation.operationId}: { request: ${body ? type(body) : `{ ${params.map(p => `${p.name}: ${type(p.schema)}`).join('; ')} }`}; responses: {\n`;
  for (const [status, response] of Object.entries(operation.responses)) output += `    ${status}: ${type(response.content['application/json'].schema)};\n`;
  output += '  } };\n';
}
output += '}\n';
const target = new URL(`src/${basename}.generated.ts`, root);
if (process.argv.includes('--write')) await writeFile(target, output);
else if (await readFile(target, 'utf8') !== output) throw new Error('Generated run types are stale. Run node scripts/runs-types.mjs --write');

}
