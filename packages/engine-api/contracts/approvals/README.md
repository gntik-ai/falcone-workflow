# Proposed approval compatibility boundary (issue #413)

Status: proposal for administrator acceptance, not an amendment to the approved
scope of #85. No runtime decisions, conversion, facade rollout or stored data
changes are implemented. The schemas and examples here are additive contract
artifacts, separate from the published run API.

## Version selection

Select by explicit outcome schema identifier, never by guessing from properties
or using a union. Request apiVersion v1.0 does not identify a native outcome.
Unknown or absent outcome schema identifiers fail selection.

- `falcone.approval.legacy-v1`: source-derived historical JSON outcomes with
  required boolean `approved`, required boolean `timedOut`, optional string
  `actor`. Timeout implies approved=false. Missing actor stays absent.
- `falcone.approval.native-v1`: proposed FR-HUM-02 representation requiring
  `decision`, `actorSubject`, `actorDisplayName`, `decidedAt`, `comment`,
  `decisionRevision`, `source`, plus discriminant `kind`.
  All seven fields remain required, including explicitly recorded null comment.

Native decision is approved/rejected; kind is approved/rejected/timedOut/cancelled.
The proposed cancellation decision is rejected (no approval granted), with no
error type. Human decisions require a subject, display name and UI/API source.
System timeout/cancellation may explicitly record null identity/source only when
trusted evidence establishes no human actor; null never means unknown history.
decidedAt uses canonical UTC seconds; revisions are positive integers.
These representation choices require administrator acceptance with this boundary.

## Evidence and conversion

| Native field | Legacy evidence | Required trusted context |
|---|---|---|
| decision | approved maps to approved/rejected for a non-timeout signal | For timeout, pinned default policy and its evaluated decision |
| actorSubject | optional actor string is not proof of identity | Verified authentication and reviewer authorization bound to this tenant/run/occurrence |
| actorDisplayName | unavailable | Verified actor snapshot at decision time |
| decidedAt | unavailable | Durable decision/timer/cancellation event timestamp |
| comment | unavailable | Recorded comment or evidence that no comment was submitted |
| decisionRevision | unavailable | Authoritative accepted revision |
| source | unavailable | Verified UI/API origin; explicit absence for system events |

The test-only conversion oracle reports `insufficient-evidence` and names missing
fields; it never fills them with clock time, an actor label, empty strings,
revision 1, guessed UI/API, or null. Complete but schema-invalid context reports
`invalid-context`; sufficient context reports `eligible`, not a converted or
persisted outcome. Runtime trust verification is outside this change. A supplied
object is not itself proof of trust.

kind also requires trusted event evidence. A timedOut legacy boolean alone does
not establish a default, error policy, or decision timestamp. Do not convert a
legacy timeout to approval.timeout automatically. Cancellation propagates as a
cancelled run in the pinned interpreter and does not create an approval outcome;
never create a legacy cancelled fixture or interpret cancellation as timeout.
A future converter must check context consistency against the authoritative
event, authentication, run lineage, policy and occurrence before conversion.

## Provenance

The manifest under test/approvals/fixtures/legacy pins Falcone commit
47674add95223e6ccd7f6f0dcd11106469a0a30e, interpreter blob
5e39e80fda0985f5e49ae2f435fd021861d0c244, lines 345–373.
The approval payload interface is at lines 69–74. JSON examples transcribe
the literal output shapes at lines 365 and 370; actor=undefined disappears in
JSON. They are source-derived examples, not claims of captured deployed bytes.
The actor example is synthetic and retains the optional field; no identity
fields are stripped. No pre-existing legacy fixtures were changed. Tests hash
the new pinned files; reviewers must independently check upstream provenance.
Native examples are synthetic proposed fixtures, never historical records.

## Exact proposed replacement for #85's contradictory outcome criterion

Replace only:
> An outcome missing any of the seven FR-HUM-02 fields fails validation. A complete outcome and every legacy v1.0 outcome fixture pass.

With:
> Each literal pinned legacy v1.0 outcome fixture validates against falcone.approval.legacy-v1 only, with its original bytes and manifest provenance unchanged. Complete native outcomes validate against falcone.approval.native-v1 only; removing any of decision, actorSubject, actorDisplayName, decidedAt, comment, decisionRevision or source fails native validation. Cross-schema validation and unknown or missing outcome schema selection fail. Legacy-to-native conversion requires independently verified, tenant/run/occurrence-bound runtime evidence for all unavailable fields and reports insufficient-evidence when any is missing; it never invents historical identity, timestamps, comments, revisions or source. Actor identity derives only from verified authentication, never legacy actor or request fields, and unauthorized reviewers cannot decide. Native rejection requires approval.rejected; native timeout without a declared default requires approval.timeout; native timeout with a declared default records that default decision and no error type; cancellation has neither error type and is distinct from timeout. Legacy timeout and cancellation retain the pinned interpreter semantics without retroactive native error mapping.

All other #85 criteria retain their approved scope. Its adjacent error-variant
criterion applies to native outcomes only under this proposal. Its request
authentication and versioning requirements remain intact.

Administrator must accept this compatibility choice and criterion revision
before #85 is reopened against it; this repository change does not edit the issue
or claim that acceptance occurred. Security-sensitive runtime implementation
still requires a second reviewer and explicit operator approval (Hermes R3).
After acceptance, verify hashes and native missing-field failures, then reopen
#85 with the accepted boundary. Rollback reverts these additive artifacts/tests;
#85 remains blocked pending an accepted alternative. No runtime rollout.
