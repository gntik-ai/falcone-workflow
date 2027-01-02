import { evaluate, parse } from './cel.js';
import type { Evaluation } from './types.js';
export const RESULT_BYTES = 8 * 1024 * 1024;
/** Scan templates with CEL strings and nested map braces, without interpreting CEL. */
export function parts(source: string): ({ text: string } | { expression: string })[] {
  const result: ({ text: string } | { expression: string })[] = [];
  let literal = '';
  for (let i = 0; i < source.length;) {
    if (source.startsWith('$${', i) || source.startsWith('\\${', i)) { literal += '${'; i += 3; continue; }
    if (!source.startsWith('${', i)) { literal += source[i++]!; continue; }
    if (literal) { result.push({ text: literal }); literal = ''; }
    const begin = i + 2; let depth = 1; let quote = ''; i = begin;
    for (; i < source.length; i++) {
      const ch = source[i]!;
      if (quote) { if (ch === '\\') i++; else if (ch === quote) quote = ''; }
      else if (ch === '"' || ch === "'") quote = ch;
      else if (ch === '{') depth++;
      else if (ch === '}' && --depth === 0) break;
    }
    if (depth !== 0) throw new Error('INVALID_EXPRESSION');
    const expression = source.slice(begin, i++);
    checkExpression(expression); result.push({ expression });
  }
  if (literal || !result.length) result.push({ text: literal });
  return result;
}
export function checkExpression(expression: string): void {
  if (!expression.length || expression.length > 4096 || !parse(expression).isSuccess) throw new Error('INVALID_EXPRESSION');
}
export function checkTemplates(value: unknown): void {
  if (typeof value === 'string') parts(value);
  else if (Array.isArray(value)) value.forEach(checkTemplates);
  else if (value !== null && typeof value === 'object') Object.values(value).forEach(checkTemplates);
}
/** The entire interpreter transition runs in a killable worker. Graph nodes share this counter; each map task input has its own evaluator. */
export function evaluation(cache?: WeakMap<object, unknown>): Evaluation {
  let bytes = 0;
  const measure = (value: unknown) => {
    const json = JSON.stringify(value);
    if (json === undefined || !Number.isFinite(typeof value === 'number' ? value : 0)) throw new Error('INVALID_EXPRESSION');
    const size = Buffer.byteLength(json, 'utf8');
    if (bytes + size > RESULT_BYTES) throw new Error('INVALID_EXPRESSION');
    bytes += size;
    return value;
  };
  const expression = (source: string, context: Record<string, unknown>) => measure(evaluate(source, context, cache));
  // A result that is refused, by the budget or by its step, takes back all it charged, its parts included,
  // so the steps after a caught error can still be evaluated. The parts stay bounded while they are evaluated.
  const charged = (run: () => unknown, accept?: (result: unknown) => void) => {
    const before = bytes;
    try { const result = run(); accept?.(result); return result; }
    catch (error) { bytes = before; throw error; }
  };
  const visit = (value: unknown, context: Record<string, unknown>): unknown => {
    if (typeof value === 'string') {
      const tokens = parts(value);
      if (tokens.length === 1 && 'expression' in tokens[0]!) return expression(tokens[0].expression, context);
      return tokens.map(p => 'text' in p ? p.text : String(expression(p.expression, context))).join('');
    }
    if (Array.isArray(value)) return value.map(v => visit(v, context));
    if (value !== null && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, visit(v, context)]));
    return value;
  };
  return {
    expression: (source, context, accept) => charged(() => expression(source, context), accept),
    value: (value, context, accept) => charged(() => measure(visit(value, context)), accept),
  };
}
