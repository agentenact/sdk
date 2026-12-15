# Mandate vectors

`vectors.json` holds `agentenact.mandate/1` conformance vectors, written by
hand, never by the implementation:

- `valid`: a mandate, its canonical bytes as a string, and its id. Each
  canonical string was typed out from the documented key order and hashed with
  `shasum -a 256`; `tests/mandate.test.ts` pins the same ids again. `sig` is
  the principal's signature (EIP-712 for the EVM vector, ed25519 over the id
  for the Stellar one), made with the test-only keys named in `keys`. Those
  keys are public on purpose and never hold funds.
- `invalid`: a valid vector with dotted-path fields replaced (`set`), and the
  `MandateError` code validation must throw.

`MANIFEST.sha256` one level up pins this file (`scripts/gen-vectors.ts`
writes the manifest and never this file).
