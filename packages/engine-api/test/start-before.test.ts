import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { Ajv } from 'ajv';
const root = new URL('../../',import.meta.url);
const read = (path: string) => readFileSync(new URL(path,root),'utf8');
test('additive deadline contract pins, fixtures and OpenAPI agree', () => {
  const manifest = JSON.parse(read('contracts/engine-run-controls-v1/start-before-manifest.json'));
  for(const [path,hash] of Object.entries(manifest.files)) assert.equal(createHash('sha256').update(read(path)).digest('hex'),hash);
  const schema=JSON.parse(read('contracts/engine-run-controls-v1/schema.json'));
  const openapi=JSON.parse(read('openapi/runs.yaml'));
  const request=structuredClone(openapi.components.schemas.StartRunRequest);
  request.properties.attributes.additionalProperties=openapi.components.schemas.StartAttribute;
  assert.deepEqual(schema.definitions.DeadlineStartRequest,request);
  assert.deepEqual(schema.definitions.DeadlineStartRejection,openapi.components.schemas.StartRejection);
  const ajv=new Ajv({strict:false,validateFormats:false});ajv.addSchema(schema);
  for(const fixture of JSON.parse(read('contracts/engine-run-controls-v1/start-before-fixtures.json'))) assert.equal(ajv.validate({$ref:`${schema.$id}#/definitions/${fixture.schema}`},fixture.value),true);
});
