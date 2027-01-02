import assert from 'node:assert/strict';
import test from 'node:test';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

test('injected failure cleans real database, roles, children and archive', {timeout:120_000},async(t)=>{
  const result=await promisify(execFile)(process.execPath,[fileURLToPath(new URL('update.mjs',import.meta.url))],{
    env:{...process.env,FW_UPDATE_FAIL_AT:'old'},timeout:110_000,maxBuffer:1024*1024,
  }).then(result=>{
    if(result.stdout.trim()==='skipped: history missing') { t.skip('skipped: history missing'); return undefined; }
    throw Error('injected failure must exit nonzero');
  },error=>error);
  if(!result) return;
  assert.equal(result.code,1);
  assert.match(result.stderr,/Injected cleanup test failure at old/);
  assert.match(result.stdout,/"stage":"cleanup","databases":0,"roles":0,"children":0,"archiveRemoved":true/);
  assert.doesNotMatch(result.stdout,/skipped:/);
});
