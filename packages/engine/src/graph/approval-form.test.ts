import { test } from 'node:test';
import assert from 'node:assert/strict';
import { invalidApprovalForm, invalidApprovalValues, type ApprovalField } from './approval-form.js';
import { validateGraph } from './validate.js';

const form: ApprovalField[] = [
  {name:'text',label:'Text',type:'text',required:true,maxLength:3},
  {name:'number',label:'Number',type:'number'},
  {name:'boolean',label:'Boolean',type:'boolean'},
  {name:'date',label:'Date',type:'date'},
  {name:'choice',label:'Choice',type:'choice',options:['one','two']},
];
test('approval form supports each type without coercion', () => {
  assert.equal(invalidApprovalForm(form),undefined);
  assert.equal(invalidApprovalValues(form,{text:'😀ab',number:0,boolean:false,date:'2024-02-29',choice:'one'},true),undefined);
  for (const [field,value,detail] of [
    ['text',1,'invalid_type'],['text','abcd','too_long'],['number','2','invalid_type'],['number',Infinity,'invalid_type'],
    ['boolean',0,'invalid_type'],['date','2025-02-29','invalid_date'],['date','2024-2-29','invalid_date'],['choice','three','invalid_choice'],
    ['text','x\u0000','invalid_text'],['text','\ud800','invalid_text'],['text','\udc00','invalid_text'],
  ]) assert.deepEqual(invalidApprovalValues(form,{text:'ok',[field as string]:value},true),{field,detail});
});
test('required answers apply only to approval; rejections still validate supplied answers', () => {
  assert.deepEqual(invalidApprovalValues(form,undefined,true),{field:'text',detail:'required'});
  assert.equal(invalidApprovalValues(form,undefined,false),undefined);
  assert.deepEqual(invalidApprovalValues(form,{number:'secret'},false),{field:'number',detail:'invalid_type'});
  assert.deepEqual(invalidApprovalValues(form,{'secret unknown key':'secret'},false),{field:'values',detail:'unknown_field'});
  for (const value of [null,[],true,1,'secret']) assert.deepEqual(invalidApprovalValues(form,value,false),{field:'values',detail:'expected_object'});
  assert.equal(invalidApprovalValues(undefined,undefined,true),undefined);
  assert.deepEqual(invalidApprovalValues(undefined,{},true),{field:'values',detail:'no_form'});
});
test('answer size uses serialized UTF-8 bytes and prototype keys are ordinary own fields', () => {
  const fields: ApprovalField[] = [{name:'__proto__',label:'Value',type:'text'}];
  assert.equal(invalidApprovalValues(fields,JSON.parse('{"__proto__":"ok"}'),true),undefined);
  assert.deepEqual(invalidApprovalValues(form,{text:'é'.repeat(32768)},true),{field:'values',detail:'too_large'});
  const single: ApprovalField[] = [{name:'x',label:'X',type:'text'}];
  assert.equal(invalidApprovalValues(single,{x:'a'.repeat(65528)},true),undefined);
  assert.deepEqual(invalidApprovalValues(single,{x:'a'.repeat(65529)},true),{field:'values',detail:'too_large'});
});
test('publication refuses malformed forms with field paths', () => {
  for (const [value,path] of [
    [[], 'form'],[Array(21).fill(form[0]),'form'],[[form[0],form[0]],'form[1].name'],
    [[{...form[0],required:'yes'}],'form[0].required'],[[{...form[0],maxLength:0}],'form[0].maxLength'],
    [[{...form[1],maxLength:1}],'form[0].maxLength'],[[{...form[4],options:[]}],'form[0].options'],
    [[{...form[4],options:Array(51).fill('a')}],'form[0].options'],[[{...form[4],options:['a','a']}],'form[0].options'],
  ] as const) {
    assert.equal(invalidApprovalForm(value),path);
    assert.throws(()=>validateGraph({nodes:[{id:'approval',type:'approval',form:value}]}),error => (error as {node:string}).node === `approval.${path}`);
  }
});
