# tolk-adversary

![Generating adversarial tests from an ABI and running them under acton test](.github/demo.gif)

[![npm](https://img.shields.io/npm/v/tolk-adversary.svg)](https://www.npmjs.com/package/tolk-adversary)
[![npm downloads](https://img.shields.io/npm/dm/tolk-adversary.svg)](https://www.npmjs.com/package/tolk-adversary)
[![CI](https://github.com/StanislavKozachenko/tolk-adversary/actions/workflows/ci.yml/badge.svg)](https://github.com/StanislavKozachenko/tolk-adversary/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

> Generate adversarial (negative) test skeletons for [Tolk](https://docs.ton.org/languages/tolk) / [Acton](https://ton-blockchain.github.io/acton/) smart contracts straight from their ABI.

Point it at a contract's ABI (`acton build --output-abi`) and it emits a
`*.adversarial.test.tolk` file full of the attacks every contract should
survive — unknown opcodes, malformed bodies, replayed/expired/wrong-subwallet
requests and cross-channel messages — each one asserted against the contract's
own error codes and ready to run under `acton test`.

It is a **scaffolder, not a bug finder**: it writes the boilerplate and a
coverage checklist from the ABI. In the two cases it can't resolve from the ABI
alone — a deploy it can't synthesize (array or tuple storage fields) or an exit
code it can't pin down (no recognizable error) — it leaves a `// TODO`.

## Why

While porting the standard TON contracts from FunC to Tolk, the same negative
tests get written by hand for every contract. The ABI already describes every
message, opcode, field, storage slot and error code — enough to generate them.

## Install & use

Requires Node 22+.

```sh
# inspect the resolved model
npx tolk-adversary inspect path/to/Contract.json

# generate the adversarial tests into an Acton project's tests/
npx tolk-adversary generate path/to/Contract.json --project . --out tests/adversarial.test.tolk
```

`generate` reads the project's Acton-generated wrapper (`wrappers/<Contract>.gen.tolk`)
to learn the storage struct and its import, so run it from (or point `--project`
at) the Acton project the ABI came from.

From a checkout: `npm ci && npm run build`, then `node dist/cli.js …`.

## What it generates

| Family | What it sends | Applies to |
| --- | --- | --- |
| Unknown opcode | an opcode no message uses | every contract |
| Truncated body | opcode only, fields missing | every message with fields |
| Wrong seqno | a signed request with a stale seqno | replay-protected contracts |
| Expired | a signed request with `validUntil` in the past | replay-protected contracts |
| Wrong subwallet id | a signed request with a mismatched subwallet id | replay-protected contracts |
| Cross-channel | an external-only opcode on the internal entry | contracts with both channels |

Each test deploys the contract through a best-effort `deployTarget()` synthesized
from the storage schema (placeholder values; a generated keypair's public key for
signature contracts). Nested structs are filled in field by field, enums with
their first member, `Cell<T>` with a cell of `T`'s placeholder, `bitsN` with
zero bits, and aliases with a placeholder of the type behind them. Types the
deploy has to name (an enum, the struct inside a `Cell<…>`) are imported from
the project file that declares them. When a storage field can't be synthesized,
`deployTarget()` degrades to a `// TODO` stub that fails its tests until it is
filled in.

**Signature-aware.** When the incoming body is a `bits512` signature plus the
request (with a public key in storage), each crafted request is signed with the
deploy keypair so the tests reach the branch under test instead of the signature
gate.

Verified end-to-end (generated tests compile and pass under `acton test`) on the
standard Jetton, the counter template, and the Telegram wallet (`WalletTg`).

## Limitations

- A scaffolder, not a bug finder: assertions that need contract semantics are
  emitted as `// TODO`.
- Full double-spend replay isn't generated — it needs a request that succeeds
  once, which is contract-specific.
- Sends use the internal entry (`sendAny`); external-channel delivery is future
  work. Cross-channel coverage already exercises the channel separation.
- Storage with array, tuple or `lisp_list` fields, or a `bitsN` that is not a
  whole number of hex digits, falls back to a `// TODO` deploy.
- The files declaring the types a deploy names are searched for under
  `--project` (not in `tests/`, `wrappers/`, `build/` or hidden directories). A
  type that is not found is left without an import, and the compiler says which
  file to add.

## Development

`npm run lint`, `npm run typecheck`, `npm test`, `npm run build`. CI also runs an
e2e job that generates tests for the vendored Acton projects under `e2e/` and
runs them under `acton test`: `e2e/counter` (32-bit opcodes, an owner address in
storage) and `e2e/dial` (8-bit opcodes, one storage field of each synthesized kind).
Changes that touch only docs skip the test and e2e jobs. See
[CONTRIBUTING.md](CONTRIBUTING.md) and [AGENTS.md](AGENTS.md).

## License

MIT
