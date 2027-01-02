import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import SwaggerParser from '@apidevtools/swagger-parser';
import { Ajv } from 'ajv';
const read = (path: string) => readFileSync(new URL('../../'+path,import.meta.url),'utf8');
const schema = JSON.parse(read('contracts/engine-messages-v1/schema.json'));
const doc = JSON.parse(read('openapi/messages.yaml'));
const ajv = new Ajv({strict:false,validateFormats:false}); ajv.addSchema(schema);
const valid = (name:string,value:unknown) => ajv.validate({$ref:`${schema.$id}#/definitions/${name}`},value);
test('message contract, OpenAPI and manifest agree', async () => {
  await SwaggerParser.validate(structuredClone(doc),{resolve:{external:false}});
  assert.deepEqual(doc.components.schemas,schema.definitions);
  assert.deepEqual(Object.keys(doc.paths),['/messages','/runs/{runId}']);
  const get = doc.paths['/runs/{runId}'].get;
  assert.deepEqual(get.parameters.find((p: {name:string}) => p.name === 'include').schema.enum,['data']);
  assert.match(get.description,/output is null/);
  assert.match(get.description,/continuations/);
  assert.deepEqual(Object.keys(doc.paths['/messages'].post.responses),['202','400','401','409','429','503']);
  assert(doc.paths['/messages'].post.responses['429'].headers['Retry-After']);
  const manifest = JSON.parse(read('contracts/engine-messages-v1/manifest.json'));
  for (const [path,hash] of Object.entries(manifest.files)) assert.equal(createHash('sha256').update(read(path)).digest('hex'),hash);
  const pinned = JSON.parse(read('contracts/engine-run-v1/schema.json'));
  for (const name of Object.keys(schema.definitions)) {
    assert(!Object.hasOwn(pinned.definitions,name));
    ajv.compile({$ref:`${schema.$id}#/definitions/${name}`});
  }
});
test('message request identity and closed receipt alternatives', () => {
  const request = {idempotencyKey:'key',message:'order.ready',key:'order',payload:{answer:42}};
  assert(valid('MessageRequest',{...request,flowRef:'x'.repeat(256)}));
  assert(!valid('MessageRequest',{...request,flowRef:'x'.repeat(257)}));
  assert(valid('MessageRequest',request)); assert(valid('MessageRequest',{...request,flowRef:'orders'}));
  for (const bad of [{...request,tenantId:'spoof'}, {...request,message:'Upper'}, {...request,key:''}, {...request,key:'x'.repeat(201)}, {...request,idempotencyKey:'x'.repeat(257)}, {...request,flowRef:''}]) assert(!valid('MessageRequest',bad));
  assert(!valid('MessageRequest',{idempotencyKey:'k',message:'m',key:'k'}));
  for (const receipt of [{messageId:'m',delivered:false},{messageId:'m',delivered:true,runId:'r'}]) assert(valid('MessageReceipt',receipt));
  for (const bad of [{messageId:'m',delivered:true},{messageId:'m',delivered:false,runId:'r'},{messageId:'m',delivered:false,payload:'private'}]) assert(!valid('MessageReceipt',bad));
});
