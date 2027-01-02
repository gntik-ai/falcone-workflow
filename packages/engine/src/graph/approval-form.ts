/** Approval data is validated without ever interpolating an answer into an error. */
export interface ApprovalField {
  name: string;
  label: string;
  type: 'text' | 'number' | 'boolean' | 'date' | 'choice';
  required?: boolean;
  options?: string[];
  maxLength?: number;
}
export interface InvalidApprovalValues { field: string; detail: 'required' | 'unknown_field' | 'invalid_type' | 'invalid_date' | 'invalid_choice' | 'too_long' | 'invalid_text' | 'too_large' | 'expected_object' | 'no_form' }
const object = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
/** PostgreSQL JSON cannot store NUL or unpaired UTF-16 surrogates. */
export function approvalText(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const c = value.charCodeAt(i);
    if (c === 0 || (c >= 0xdc00 && c <= 0xdfff)) return false;
    if (c >= 0xd800 && c <= 0xdbff) {
      const next = value.charCodeAt(++i);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return false;
    }
  }
  return true;
}
/** Returns a publication path, never definition data. Does not normalize old plans. */
export function invalidApprovalForm(raw: unknown): string | undefined {
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > 20) return 'form';
  const names = new Set<string>();
  for (let i = 0; i < raw.length; i++) {
    const f: unknown = raw[i];
    const path = `form[${i}]`;
    if (!object(f)) return path;
    for (const key of Object.keys(f)) if (!['name','label','type','required','options','maxLength'].includes(key)) return path;
    // Run input names are object keys; do not invent an identifier restriction here.
    if (typeof f.name !== 'string' || !approvalText(f.name) || names.has(f.name)) return `${path}.name`;
    names.add(f.name);
    if (typeof f.label !== 'string' || !f.label.length || !approvalText(f.label)) return `${path}.label`;
    if (!['text','number','boolean','date','choice'].includes(f.type as string)) return `${path}.type`;
    if (f.required !== undefined && typeof f.required !== 'boolean') return `${path}.required`;
    if (f.maxLength !== undefined && (f.type !== 'text' || !Number.isSafeInteger(f.maxLength) || (f.maxLength as number) < 1)) return `${path}.maxLength`;
    if (f.type === 'choice') {
      if (!Array.isArray(f.options) || !f.options.length || f.options.length > 50 || f.options.some(o => typeof o !== 'string' || !approvalText(o)) || new Set(f.options).size !== f.options.length) return `${path}.options`;
    } else if (f.options !== undefined) return `${path}.options`;
  }
  return undefined;
}
export function invalidApprovalValues(form: readonly ApprovalField[] | undefined, values: unknown, approved: boolean): InvalidApprovalValues | undefined {
  if (!form) return values === undefined ? undefined : {field:'values',detail:'no_form'};
  if (values !== undefined && !object(values)) return {field:'values',detail:'expected_object'};
  const data = (values ?? {}) as Record<string,unknown>;
  let encoded: string;
  try { encoded = JSON.stringify(data); } catch { return {field:'values',detail:'expected_object'}; }
  if (Buffer.byteLength(encoded) > 64 * 1024) return {field:'values',detail:'too_large'};
  const byName = new Map(form.map(f => [f.name,f]));
  for (const name of Object.keys(data)) {
    // Unknown keys may themselves contain submitted secrets. Never echo them.
    if (!byName.has(name)) return {field:'values',detail:'unknown_field'};
  }
  for (const f of form) {
    if (!Object.hasOwn(data,f.name)) {
      if (approved && f.required) return {field:f.name,detail:'required'};
      continue;
    }
    const value = data[f.name];
    const invalid = (detail: InvalidApprovalValues['detail']): InvalidApprovalValues => ({field:f.name,detail});
    if (f.type === 'number') { if (typeof value !== 'number' || !Number.isFinite(value)) return invalid('invalid_type'); }
    else if (f.type === 'boolean') { if (typeof value !== 'boolean') return invalid('invalid_type'); }
    else {
      if (typeof value !== 'string') return invalid('invalid_type');
      if (!approvalText(value)) return invalid('invalid_text');
      if (f.type === 'text' && f.maxLength !== undefined && [...value].length > f.maxLength) return invalid('too_long');
      if (f.type === 'choice' && !f.options!.includes(value)) return invalid('invalid_choice');
      if (f.type === 'date' && (!/^\d{4}-\d{2}-\d{2}$/.test(value) || !Number.isFinite(Date.parse(value)) || new Date(value).toISOString().slice(0,10) !== value)) return invalid('invalid_date');
    }
  }
  return undefined;
}
