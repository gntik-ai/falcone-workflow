import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkMessageRequest, messageKey, MAX_MESSAGE_PAYLOAD_BYTES, MAX_MESSAGE_PAYLOAD_DEPTH } from './message-request.js';

const request = (payload: unknown = null) => ({idempotencyKey:'request-1',message:'order.ready',key:'order-1',payload});
test('message request identity includes flowRef and JSON content, independent of object order', () => {
  const first = checkMessageRequest(request({b:2,a:1}))!;
  assert.equal(first.bodyHash,checkMessageRequest(request({a:1,b:2}))!.bodyHash);
  for (const fields of [{payload:{a:1,b:'2'}},{flowRef:'orders'},{key:'order-2'},{message:'order.done'},{payload:[1,2]}]) {
    assert.notEqual(first.bodyHash,checkMessageRequest({...request({a:1,b:2}),...fields})!.bodyHash);
  }
  assert.equal(first.bodyHash,checkMessageRequest({...request({a:1,b:2}),idempotencyKey:'another'})!.bodyHash);
});
test('message payload limit counts encoded UTF-8 bytes including JSON quotes', () => {
  const atLimit = 'a'.repeat(MAX_MESSAGE_PAYLOAD_BYTES-2);
  assert.equal(checkMessageRequest(request(atLimit))!.payloadBytes,MAX_MESSAGE_PAYLOAD_BYTES);
  assert.equal(checkMessageRequest(request(atLimit+'a')),undefined);
  assert.equal(checkMessageRequest(request('é'.repeat(MAX_MESSAGE_PAYLOAD_BYTES/2))),undefined);
  assert.equal(checkMessageRequest(request('\n'.repeat(MAX_MESSAGE_PAYLOAD_BYTES/2))),undefined);
});
test('message strings reject PostgreSQL-invalid Unicode everywhere without throwing or echoing data', () => {
  for (const invalid of ['\u0000','\ud800','\udfff']) {
    for (const field of ['idempotencyKey','key','flowRef']) assert.equal(checkMessageRequest({...request(),[field]:invalid}),undefined);
    assert.equal(checkMessageRequest(request({nested:[invalid]})),undefined);
    assert.equal(checkMessageRequest(request({[invalid]:'value'})),undefined);
  }
  assert(checkMessageRequest(request({valid:'😀'})));
  assert(messageKey('😀')); assert(!messageKey('')); assert(!messageKey('x'.repeat(201)));
});
test('message requests reject invalid shapes, names and non-JSON values', () => {
  for (const raw of [null,[],{}, {...request(),extra:true}, {...request(),flowRef:''}, {...request(),flowRef:undefined}, {...request(),message:'Upper'}, {...request(),message:'x'.repeat(101)}, {...request(),idempotencyKey:''}]) assert.equal(checkMessageRequest(raw),undefined);
  for (const value of [undefined,NaN,Infinity,1n,new Date(),new Map(),{nested:undefined},[undefined],Array(1)]) assert.equal(checkMessageRequest({...request(),payload:value}),undefined);
  const cyclic: unknown[] = []; cyclic.push(cyclic);
  assert.equal(checkMessageRequest(request(cyclic)),undefined);
  assert(checkMessageRequest(request(false)));
  assert(checkMessageRequest(request(0)));
});

test('message payload nesting counts containers and refuses depths above 64', () => {
  for (const container of [(v: unknown) => [v], (v: unknown) => ({value:v})]) {
    let deep: unknown = null;
    for (let i=0;i<MAX_MESSAGE_PAYLOAD_DEPTH;i++) deep = container(deep);
    assert(checkMessageRequest(request(deep)));
    assert.equal(checkMessageRequest(request(container(deep))),undefined);
  }
  let deep: unknown = null;
  for (let i=0;i<20000;i++) deep = [deep];
  assert.equal(checkMessageRequest(request(deep)),undefined);
});

test('message flowRef is bounded even when the flow is unknown', () => {
  assert(checkMessageRequest({...request(),flowRef:'x'.repeat(256)}));
  assert.equal(checkMessageRequest({...request(),flowRef:'x'.repeat(257)}),undefined);
});
