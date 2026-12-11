# Callback configuration (ctr-engine-runtime-config)

`parseCallbackConfig` accepts a separate versioned callback section and returns
`{ ok: true, config }` or `{ ok: false, errors }`. Errors contain only field names
and rules. Unknown fields, including inline signing key material, are rejected.
The parser does not read files, resolve Secrets, or modify runtime configuration.

| Key | Meaning |
| --- | --- |
| `version` | Required section version, exactly `1`. |
| `signingKeySecretName` | Required Kubernetes Secret name reference managed by Falcone secret management. |
| `signingKeyMountPath` | Required absolute key file path on a read-only Secret mount. The deployment must enforce read-only access; parsing cannot inspect mount permissions. |
| `currentKeyId` | Required active key identifier, 1–128 ASCII letters, digits, underscores or hyphens. |
| `previousKeyId` | Optional previous verification key identifier with the same syntax; requires a current identifier. |
| `defaultTokenLifetimeSeconds` | Positive safe integer seconds, default `900`; must not exceed the maximum. |
| `maximumTokenLifetimeSeconds` | Positive safe integer seconds, default `3600`. |
| `baseUrl` | Required public absolute HTTPS facade callback route, with no credentials, query, fragment, or singular/plural tenant or workspace path segment (case insensitive, including percent-encoded segments). |

Both numeric defaults are provisional pending M0 measurement, per the design's
provisional-numbers decision. This section does not validate per-token lifetime
requests or provision or rotate Secrets. Key identifiers are metadata, never keys.

`callbackReadiness` is pure and returns `{ ready: true }` for a valid section.
Invalid or absent signing configuration returns `CALLBACK_SIGNING_KEY_MISSING`;
a missing or invalid base URL returns `CALLBACK_BASE_URL_MISSING`. Other section
validation errors fail closed with the signing configuration reason; if both
are invalid, that reason takes precedence. There is no unsigned mode. This is
configuration readiness only; key file availability is outside this check.
Neither function is connected to engine startup yet. Future consumers must keep
callback waits disabled when readiness is false.
