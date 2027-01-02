import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { findHistory } from './update-history.mjs';

const root=fileURLToPath(new URL('../../../',import.meta.url));
test('absent historical object is the sole history-skip condition',()=>{
  assert.equal(findHistory([root],'0000000000000000000000000000000000000000'),undefined);
});
test('candidate order and missing optional sources do not hide checkout history',()=>{
  assert.equal(findHistory([undefined,'/path/that/does/not/exist',root],'HEAD'),root);
});
test('a missing git executable fails instead of reporting missing history',()=>{
  const saved=process.env.PATH;
  try { process.env.PATH=''; assert.throws(()=>findHistory([root],'HEAD'),e=>e.code==='ENOENT'); }
  finally { if(saved===undefined) delete process.env.PATH; else process.env.PATH=saved; }
});
