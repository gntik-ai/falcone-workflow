import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { Ajv } from "ajv";
import { parse } from "yaml";

const contract = parse(readFileSync(new URL("../../openapi/runs.yaml", import.meta.url), "utf8"));
const ajv = new Ajv({ strict: false });
// RFC 3339 requires a calendar date, seconds and an explicit UTC offset.
ajv.addFormat("date-time", (value: string) => {
  const match = /^(\d{4})-(\d{2})-(\d{2})[Tt](\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:[Zz]|([+-])(\d{2}):(\d{2}))$/.exec(value);
  if (!match) return false;
  const [, year, month, day, hour, minute, second, , offsetHour, offsetMinute] = match;
  const y = Number(year), m = Number(month), d = Number(day);
  const days = [31, y % 4 === 0 && (y % 100 !== 0 || y % 400 === 0) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return m >= 1 && m <= 12 && d >= 1 && d <= days[m - 1]!
    && Number(hour) <= 23 && Number(minute) <= 59 && Number(second) <= 60
    && Number(offsetHour ?? 0) <= 23 && Number(offsetMinute ?? 0) <= 59;
});
ajv.addSchema(contract, "runs");
const validate = (name: string) => ajv.compile({ $ref: `runs#/components/schemas/${name}` });
const start = validate("StartRunRequest");
const error = validate("AttributesLimitExceeded");
const base = { idempotencyKey: "start-1", flowRef: "flow", definitionVersion: "1", compiledPlanHash: `sha256:${"a".repeat(64)}` };

test("start labels and attributes remain optional for existing callers", () => {
  assert.equal(start(base), true);
  for (const field of ["labels", "attributes"]) {
    assert.equal(contract.components.schemas.StartRunRequest.required.includes(field), false);
  }
});
test("start accepts string labels and all four typed attributes", () => {
  assert.equal(start({ ...base, labels: { team: "ops" }, attributes: {
    text: { type: "string", value: "hello" }, count: { type: "number", value: 1.5 },
    enabled: { type: "boolean", value: true }, created: { type: "datetime", value: "2026-12-12T10:30:00+01:00" },
  } }), true);
});
for (const [name, extra] of Object.entries({
  "non-string label": { labels: { team: 12 } },
  "unknown type": { attributes: { x: { type: "integer", value: 1 } } },
  "mismatched boolean value": { attributes: { x: { type: "boolean", value: "true" } } },
  "mismatched string value": { attributes: { x: { type: "string", value: false } } },
  "mismatched number value": { attributes: { x: { type: "number", value: "1" } } },
  "mismatched datetime value": { attributes: { x: { type: "datetime", value: true } } },
  "missing type": { attributes: { x: { value: "hello" } } },
  "missing value": { attributes: { x: { type: "string" } } },
})) test(`start rejects ${name}`, () => assert.equal(start({ ...base, ...extra }), false));
for (const value of ["yesterday", "2026-12-12", "2026-12-12T10:30:00", "2026-02-30T10:30:00Z", "2026-12-12T25:30:00Z"]) {
  test(`start rejects invalid RFC 3339 datetime ${value}`, () => {
    assert.equal(start({ ...base, attributes: { x: { type: "datetime", value } } }), false);
  });
}
const violation = { field: "attributes", kind: "attribute_count", limit: 10, actual: 11 };
const document = (v: object) => ({ code: "attributes_limit_exceeded", violations: [v] });
for (const field of ["labels", "attributes"]) for (const kind of ["attribute_count", "key_length", "value_size"]) {
  test(`limit error accepts ${field} ${kind}`, () => {
    assert.equal(error(document({ ...violation, field, kind, ...(kind === "attribute_count" ? {} : { key: "team" }) })), true);
  });
}
for (const [name, doc] of Object.entries({
  "wrong code": { ...document(violation), code: "other" },
  "missing code": { violations: [violation] },
  "missing violations": { code: "attributes_limit_exceeded" },
  "missing field": document({ kind: "attribute_count", limit: 1, actual: 2 }),
  "empty violations": { code: "attributes_limit_exceeded", violations: [] },
  "unknown kind": document({ ...violation, kind: "other" }),
  "unknown field": document({ ...violation, field: "other" }),
  "missing limit": document({ field: "labels", kind: "attribute_count", actual: 2 }),
  "missing actual": document({ field: "labels", kind: "attribute_count", limit: 1 }),
  "fractional limit": document({ ...violation, limit: 1.5 }),
  "fractional actual": document({ ...violation, actual: 1.5 }),
  "key_length without key": document({ ...violation, kind: "key_length" }),
  "value_size without key": document({ ...violation, kind: "value_size" }),
  "offending value": document({ ...violation, value: "private" }),
})) test(`limit error rejects ${name}`, () => assert.equal(error(doc), false));
test("violation schemas expose only field, kind, key, limit and actual", () => {
  for (const branch of contract.components.schemas.AttributesLimitViolation.oneOf) {
    assert.deepEqual(Object.keys(branch.properties).sort(), ["actual", "field", "key", "kind", "limit"]);
    assert.equal(branch.additionalProperties, false);
  }
});
test("start keeps existing validation status 422 and includes both rejection schemas", () => {
  const operation = Object.values(contract.paths).flatMap((path: any) => Object.values(path))
    .find((op: any) => op.operationId === "startRun") as any;
  const schema = operation.responses["422"].content["application/json"].schema;
  assert.deepEqual(schema.oneOf, [
    { $ref: "#/components/schemas/StartRejection" },
    { $ref: "#/components/schemas/AttributesLimitExceeded" },
  ]);
  const response = ajv.compile({ ...schema, components: contract.components });
  assert.equal(response({ reason: "unknown_plan" }), true);
  assert.equal(response({ reason: "unsupported_version" }), true);
  assert.equal(response(document(violation)), true);
});
