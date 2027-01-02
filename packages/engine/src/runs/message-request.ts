import { createHash } from 'node:crypto';
import { approvalText } from '../graph/approval-form.js';

// Count JSON arrays and objects, including the root container. This leaves ample
// stack headroom for PostgreSQL jsonb and graph-state JSON serialization.
export const MAX_MESSAGE_PAYLOAD_DEPTH = 64;
export const MAX_MESSAGE_PAYLOAD_BYTES = 256 * 1024;
export const MESSAGE_NAME = /^[a-z0-9._-]{1,100}$/;
export interface MessageRequest {
  idempotencyKey: string;
  message: string;
  key: string;
  flowRef?: string;
  payload: unknown;
}
export interface CheckedMessage {
  request: MessageRequest;
  bodyHash: string;
  payloadBytes: number;
  payloadJson: string;
}
const object = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
export function messageKey(value: unknown): value is string {
  return typeof value === 'string' && value.length >= 1 && value.length <= 200 && approvalText(value);
}

/** Validate before touching PostgreSQL. Errors never contain any request data. */
export function checkMessageRequest(raw: unknown): CheckedMessage | undefined {
  if (!object(raw) || Object.keys(raw).some(k => !['idempotencyKey','message','key','flowRef','payload'].includes(k)) ||
      typeof raw.idempotencyKey !== 'string' || !raw.idempotencyKey || raw.idempotencyKey.length > 256 || !approvalText(raw.idempotencyKey) ||
      typeof raw.message !== 'string' || !MESSAGE_NAME.test(raw.message) || !messageKey(raw.key) ||
      (Object.hasOwn(raw,'flowRef') && (typeof raw.flowRef !== 'string' || !raw.flowRef || raw.flowRef.length > 256 || !approvalText(raw.flowRef))) || !Object.hasOwn(raw,'payload')) return undefined;
  try {
    // Iterative encoding rejects excessive nesting before SQL or recursive serialization.
    // Stop at the byte limit before constructing an oversized canonical body.
    const active = new Set<object>();
    type Part = {value:unknown; depth:number} | {text:string} | {leave:object};
    const pending: Part[] = [{value:raw.payload,depth:0}], parts: string[] = [];
    let payloadBytes = 0;
    const append = (text: string) => {
      payloadBytes += Buffer.byteLength(text);
      if (payloadBytes > MAX_MESSAGE_PAYLOAD_BYTES) throw Error('invalid_message');
      parts.push(text);
    };
    while (pending.length) {
      const part = pending.pop()!;
      if ('text' in part) { append(part.text); continue; }
      if ('leave' in part) { active.delete(part.leave); continue; }
      const value = part.value;
      if (value === null || typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))) { append(JSON.stringify(value)); continue; }
      if (typeof value === 'string') {
        if (!approvalText(value)) throw Error('invalid_message');
        append(JSON.stringify(value)); continue;
      }
      if (typeof value !== 'object' || active.has(value)) throw Error('invalid_message');
      if (!Array.isArray(value) && Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null) throw Error('invalid_message');
      const depth = part.depth + 1;
      if (depth > MAX_MESSAGE_PAYLOAD_DEPTH) throw Error('invalid_message');
      active.add(value);
      pending.push({leave:value},{text:Array.isArray(value) ? ']' : '}'});
      if (Array.isArray(value)) {
        for (let i=value.length-1;i>=0;i--) {
          pending.push({value:value[i],depth});
          if (i>0) pending.push({text:','});
        }
        append('[');
      } else {
        const keys = Object.keys(value).sort();
        for (let i=keys.length-1;i>=0;i--) {
          const key = keys[i]!;
          if (!approvalText(key)) throw Error('invalid_message');
          pending.push({value:(value as Record<string,unknown>)[key],depth},{text:JSON.stringify(key)+':'});
          if (i>0) pending.push({text:','});
        }
        append('{');
      }
    }
    const payload = parts.join('');
    // An explicit optional flowRef is part of the body identity. Object member
    // order is irrelevant; array order and JSON types remain significant.
    const body = JSON.stringify([raw.message,raw.key,raw.flowRef ?? null]) + payload;
    return {request:{...raw} as unknown as MessageRequest,payloadBytes,payloadJson:payload,bodyHash:'sha256:' + createHash('sha256').update(body).digest('hex')};
  } catch { return undefined; }
}
