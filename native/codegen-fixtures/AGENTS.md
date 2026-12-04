# Codegen Fixtures

- Do not change what an existing `spec.json` already contains to make a generator pass. The spec is the intended input, so the fix belongs in the generator. Nothing checks this. The exceptions are `18-hybrid-arm` and `23-cognito-nested-unions`, which `check-live-auth-fixtures.mjs --write` rewrites from the live `Auth` block's spec.
- Adding methods or schemas to an existing `spec.json` to cover more cases is allowed.
- Adding a fixture directory with a new spec is allowed.
