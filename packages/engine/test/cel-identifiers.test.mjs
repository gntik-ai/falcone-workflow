import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { evaluate, parse } from '../dist/graph/cel.js';
import { evaluation } from '../dist/graph/expressions.js';

const fixture = JSON.parse(readFileSync(new URL('../../contract-fixtures/fixtures/cel-identifiers/v1.json', import.meta.url), 'utf8'));
const require = createRequire(import.meta.url);
const base = new URL('./', pathToFileURL(require.resolve('cel-js')));
const upstream = await import(new URL('lib.js', base).href);
const { CELLexer, reservedIdentifiers } = await import(new URL('tokens.js', base).href);

for (const name of fixture.acceptedNames) {
  test(`CEL identifier ${name} in steps, inputs and fields`, () => {
    const context = { nodes: { [name]: { output: { text: 7 } } }, input: { [name]: 7 }, record: { [name]: 7 } };
    for (const reference of [`nodes.${name}.output.text`, `input.${name}`, `record.${name}`]) {
      for (const [source, expected] of [[reference, 7], [`[${reference}, 2]`, [7, 2]], [`${reference} == 7`, true], [`${reference} > 2 ? ${reference} : 0`, 7]]) {
        assert.equal(parse(source).isSuccess, true, source);
        assert.deepEqual(evaluation().value('${' + source + '}', context), expected, source);
      }
    }
  });
}

test('exact reserved identifiers remain refused in every name position', () => {
  assert.deepEqual(new Set(fixture.refusedNames), new Set([...reservedIdentifiers, 'true', 'false', 'null', 'in']));
  for (const name of fixture.refusedNames) {
    for (const reference of [`nodes.${name}.output.text`, `input.${name}`, `record.${name}`]) {
      for (const source of [reference, `[${reference}]`, `${reference} == 7`, `true ? ${reference} : 0`]) {
        assert.equal(parse(source).isSuccess, false, source);
        assert.throws(() => evaluate(source, {}), /INVALID_EXPRESSION/);
      }
    }
  }
});

test('membership spacing, literals and macros retain their meaning', () => {
  for (const { source, value } of fixture.acceptedExpressions) {
    assert.deepEqual(evaluate(source, { x: 2, input: { x: 2 } }), value, source);
  }
});

test('fixture malformed expressions are refused without dropping source text', () => {
  for (const source of fixture.refusedExpressions) {
    assert.equal(parse(source).isSuccess, false, source);
    assert.throws(() => evaluate(source, { input: { as1: 7, true1: 7, node1: 7 } }), /INVALID_EXPRESSION/, source);
  }
});

test('seeded differential comparison with the upstream reader', () => {
  let seed = 485;
  const random = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed >>> 8; };
  const operators = ['+', '-', '*', '==', '!=', '<', '>', '<=', '>='];
  for (let i = 0; i < 500; i++) {
    const a = random() % 100, b = random() % 100;
    const term = `(input.x ${operators[random() % operators.length]} ${b})`;
    const forms = [
      term, `true ? ${term} : ${a}`, `[${term}, ${a}]`,
      `${a} in[${a},${b}]`, `${a} in [ ${a}, ${b} ]`,
      'null == null', `false ? ${a} : ${b}`,
      `"value${a}" == "value${b}"`,
      `(input.x == ${a}) && false`, `false || (input.x == ${b})`,
      `{"value": ${a}, "other": ${b}}.value`, `[${a}, ${b}][1]`,
      `{"value": ${a}}["value"]`, 'has(input.x)',
      `size([${a}, ${b}])`,
    ];
    const source = forms[random() % forms.length];
    const context = { input: { x: a } };
    assert.equal(parse(source).isSuccess, upstream.parse(source).isSuccess, source);
    assert.equal(parse(source).isSuccess, true, source);
    assert.deepEqual(evaluate(source, context), upstream.evaluate(source, context), source);
  }
});

test('other cel-js users retain the original lexer and parser behavior', () => {
  const source = 'nodes.ask.output.text';
  const before = CELLexer.tokenize(source);
  assert.equal(upstream.parse(source).isSuccess, false);
  assert.equal(parse(source).isSuccess, true);
  assert.equal(evaluate(source, { nodes: { ask: { output: { text: 'ok' } } } }), 'ok');
  assert.deepEqual(CELLexer.tokenize(source), before);
  assert.equal(upstream.parse(source).isSuccess, false);
  assert.equal(upstream.evaluate('2 in[1,2]', {}), true);
});
