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
requests, wrong signatures and cross-channel messages — each one asserted against the contract's
own error codes and ready to run under `acton test`.

```console
$ npx tolk-adversary inspect build/abi/Order.json
contract Order (abi schema 1.0)

messages (3):
  [internal] 0x9c73fba2/32 InitOrderRequest
      - queryId: uint64
      - threshold: uint8
      ...
  [internal] 0xa762230f/32 ApproveRequest
      - queryId: uint64
      - signerIndex: uint8
  [internal] 0x00000000/32 TextComment
      - comment: remaining

storage (OrderStorageHeader):
  - multisigAddress: address
  - orderSeqno: uint256
  - remaining: remaining

storage once set up (OrderStorageInitialized):
  - multisigAddress: address
  - orderSeqno: uint256
  - remaining: OrderStorageRemaining
...

$ npx tolk-adversary generate build/abi/Order.json --project . --out tests/Order.adversarial.test.tolk
wrote tests/Order.adversarial.test.tolk
```

```tolk
fun deployTarget(): (Order, address) {
    val deployer = testing.treasury("deployer");
    // The storage of the contract once it is set up. To test it before that, deploy `created` instead.
    val created = Order.fromStorage(OrderStorageHeader { multisigAddress: address.fromWorkchainAndHash(0, 0), orderSeqno: 0, remaining: createEmptySlice() });
    val stateInit = ContractState { code: created.stateInit!.code, data: OrderStorageInitialized { multisigAddress: address.fromWorkchainAndHash(0, 0), orderSeqno: 0, remaining: { threshold: 0, sentForExecution: false, signers: [], approvalsMask: 0, approvalsNum: 0, expirationDate: 0, order: [] } }.toCell() };
    val target = Order { address: AutoDeployAddress { stateInit }.calculateAddress(), stateInit };
    target.deploy(deployer.address, { value: 1000000000 });
    return (target, deployer.address);
}

get fun `test adversarial: rejects an unknown opcode`() {
    val (target, from) = deployTarget();
    val body = beginCell().storeUint(0xffffffff, 32).endCell();
    val res = target.sendAny(from, body, { value: 100000000 });
    expect(res).toHaveTx({ from, to: target.address, success: false, exitCode: 0xffff });
}

get fun `test adversarial: rejects a truncated InitOrderRequest body`() {
    // opcode only; the 6 field(s) after it are missing
    val (target, from) = deployTarget();
    val body = beginCell().storeUint(0x9c73fba2, 32).endCell();
    val res = target.sendAny(from, body, { value: 100000000 });
    // Exit code 9 is the cell underflow of reading a missing field. Any other code: the contract
    // rejected the message before reading its fields (a sender or state check, for example). Make
    // deployTarget() and the sender pass that check, or assert the code the contract answers with.
    expect(res).toHaveTx({ from, to: target.address, success: false, exitCode: 9 });
}
```

(The multisig `Order` contract from
[acton-contracts](https://github.com/ton-blockchain/acton-contracts); its ABI is
in `fixtures/`.)

It is a **scaffolder, not a bug finder**: it writes the boilerplate and a
coverage checklist from the ABI. In the cases it can't resolve from the ABI
alone — a deploy it can't synthesize (a cell with a serializer of its own, for
example) or a body it can't build around the request — it leaves a `// TODO`.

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

All of it in a project from `acton new --template counter`:

```sh
acton build --output-abi build/abi
acton wrapper Counter
npx tolk-adversary generate build/abi/Counter.json --out tests/adversarial.test.tolk
acton fmt tests/adversarial.test.tolk
acton test tests/adversarial.test.tolk
```

The file is not laid out the way `acton fmt` does it, and the CI workflow of a new
Acton project runs `acton fmt --check`: format the file before you commit it.

`generate` reads the project's Acton-generated wrapper (`wrappers/<Contract>.gen.tolk`)
to learn the storage struct and its import, so run it from (or point `--project`
at) the Acton project the ABI came from, after `acton wrapper <Contract>` (or
`acton wrapper --all`) has written the wrapper. The wrapper is looked up by the ABI's
file name — `acton build` names the ABI and `acton wrapper` names the wrapper
after the contract ID in `Acton.toml` — and then by the contract's own name.
The generated file expects to sit one directory below the project root, next
to `wrappers/` (as `tests/` does); for another layout pass the imports with
`--wrapper-module` and `--storage-module`.

From a checkout: `npm ci && npm run build`, then `node dist/cli.js …`.

## What it generates

| Family | What it sends | Applies to |
| --- | --- | --- |
| Unknown opcode | an opcode no message uses | every contract, unless its internal body has no opcode |
| Truncated body | opcode only, fields missing; must fail with a cell underflow (exit code 9) | every message with fields |
| Wrong seqno | a signed request with a stale seqno | replay-protected contracts |
| Expired | a signed request with `validUntil` in the past | replay-protected contracts |
| Wrong subwallet id | a signed request with a mismatched subwallet id | replay-protected contracts |
| Wrong signature | a request signed with another key | each entry (internal, external) that takes signed requests |
| Cross-channel | an external-only opcode on the internal entry | contracts with both channels |

Each test deploys the contract through a best-effort `deployTarget()` synthesized
from the storage schema (placeholder values; a generated keypair's public key for
signature contracts). Nested structs are filled in field by field, enums with
their first member, arrays and maps with empty ones, tuples item by item, a union
with `null` or its first variant, `Cell<T>` with a cell of `T`'s placeholder, `bitsN` and
`bytesN` with zero bits (through a one-line generic helper written into the
file, since the ABI does not tell the two apart; Tolk 1.5 has no built-in
`bytesN`, and one declared there as `type bytes8 = bits64` is an alias like any
other), and aliases (generic ones included) with a placeholder of the type
behind them. An address named `owner` or
`admin` (`ownerAddress`, `admin_address`) is that of the deployer, which the tests
send from, so that messages only the owner may send get as far as their fields.
Other fields with a default value in their struct are left at that value, and
when that is a seqno or a subwallet id, the signed requests carry it.
A contract that declares a `storageAtDeployment` next to its `storage` (an NFT item, which
its collection sets up first) is deployed as it is after that, with the `storage`:
before it, such a contract refuses or ignores all messages alike. When only the storage at
deployment can be synthesized, that one is used.
Types the deploy has to name (an enum, the struct
inside a `Cell<…>` or a union and, when that struct is generic, its type arguments) are
imported from the project file that declares them; a type argument that is an
alias is written as the type it stands for, a nullable one as `T?`, and a struct
over `bitsN` / `bytesN`, whose arguments can't be told apart, is read from zero
bits instead of being named. When a storage field can't be
synthesized, `deployTarget()` degrades to a `// TODO` stub that fails its tests
until it is filled in.

Every test asserts an exit code, on the very transaction it sent, so that a
message refused for another reason does not count. For an opcode the contract
does not know that is the contract's own "invalid message" error (`0xFFFF`, or a
name like `InvalidMessage` or `UNKNOWN_OP`); when the ABI has none, it is 63,
which Tolk throws for an opcode of no message, with a comment that says so.

The seqno, expiry, subwallet and signature tests take the code from an error
named after what is wrong (`InvalidSeqno`, `Expired`, `InvalidSignature`,
`ERR_WRONG_SIG`). The ABI only lists errors the contract
throws, so when there is none the check may be missing altogether: the test is
generated all the same, asserts a placeholder `0xDEAD` and fails, with a
`// TODO`, until you put in the code the contract answers with.

**Signature-aware.** When the internal body is a `bits512` signature plus the
request, each crafted request is signed with the
deploy keypair so the tests reach the branch under test instead of the signature
gate. The key is stored in the `uint256` or `bits256` field named like a public
key, also when that is in a nested struct or a `Cell<…>` of one, or in the only
`uint256` field. When it is not clear which field that is, `deployTarget()` is a
`// TODO` stub: store `kp.publicKey` there.

What the signature covers is not in the ABI. The tests sign all that
follows it, or the hash of the cell when that is a single `Cell<…>`; a contract
that checks something else fails them at its signature check, and a comment next
to each signature says where to change it.

**Wrong signatures.** One more request is signed with a second keypair and is
otherwise as it should be (the replay header included, for contracts that look at
it before the signature), so that only the signature check can refuse it. When a
field of every message can't be written (a `cell`, for example), the request is
cut off after its header or opcode, and a comment says so: a contract that checks
the signature first does not notice, one that reads the fields first answers with
exit code 9 and the test fails. A contract that takes signed requests on the
external entry gets a test there too. If it takes them on both, the internal test
also passes when the message is ignored, as wallets do: nothing fails, nothing is
sent and the state stays the same, while the same request with the right
signature is not ignored.

**Requests inside a wrapper.** When the messages are a field of a wrapper struct,
also when it is in a nested struct or a `Cell<…>` (`payload: Payload { request:
Cell<Request> }`), the fields ahead of that one are written too: numbers, `coins`, `bool` and bits
as zeros, a nullable as `null`, a map, an array or a string as an empty one, an
`address` as the zero address, an enum as its first member, a union as `null` or its
first variant, a `Cell<T>` with a placeholder of `T` in it, a `validUntil` in the
future. The signature may be in a nested struct, as the only `bits512` there. What
stands after the signature is signed along with the request. Around a request in
a cell of its own, the fields after it are written as well, since the contract
reads them before the request. With anything else there (a plain `cell`, whose
content the ABI does not tell, or an alias with its own serializer), or the
signature after the request, the tests build their bodies through a `wrapRequest()` that is a `// TODO` stub and fails them
until it is filled in. A replay header among these fields gets the seqno, expiry
and subwallet tests too, sent with a message that has no fields of its own; when
there is none, a `// TODO` says so. The same goes for a header in the messages
when each of them has more fields after it.

## Results on real contracts

CI generates the tests for every contract of
[ton-blockchain/acton-contracts](https://github.com/ton-blockchain/acton-contracts)
and runs them under `acton test`. All 16 files compile. As generated, 45 of the
73 tests pass:

| Contract | Passing | Why the rest fail |
| --- | --- | --- |
| Counter | 2/2 | |
| Elector | 8/9 | accepts an unknown opcode as a plain transfer |
| JettonMinter, NotcoinMinter | 7/9, 7/9 | `DropMinterAdmin` succeeds without its `queryId`, which the handler never reads; a truncated `ClaimMinterAdmin` stops at the sender check (exit 7: the placeholder next admin is `null`, and the check compares the sender with `nextAdminAddress!`) |
| JettonWallet, NotcoinWallet | 4/4, 4/4 | |
| NftCollection | 5/5 | |
| Multisig | 2/4 | accepts an unknown opcode as a plain transfer; a truncated `ExecuteInternalRequest` stops at the sender check (exit 101) |
| NftItem | 3/3 | |
| Order | 2/3 | a truncated `InitOrderRequest` stops at the sender check (exit 104) |
| DnsItem | 0/7 | every message, the unknown opcode included, stops at the sender check that runs first (exit 405): it is tested as it is before its collection sets it up, since the storage after that has a cell with its own serializer |
| DnsCollection | 1/2 | `FillUp` succeeds without its `queryId`, which the handler never reads |
| HighloadWalletV3, WalletV5, RootDns | 0/2, 0/4, 0/1 | ignore every message they cannot authenticate or do not know, by design |
| Config | 0/5 | the deploy itself aborts with exit code 7: `ConfigDict`, a `map<int32, cell>` with its own serializer, stores the dictionary root as a reference, and the placeholder `[]` (an empty map) has none |

Most of the failures are truncated-body tests. Such a test asserts exit code 9,
the cell underflow of reading a field that is not there, and of the 56 generated
for this corpus 36 pass. Another 10 are rejected, but earlier and for another
reason: the contract checks who sent the message before it reads the fields, and
takes it from someone other than the owner or admin (a collection, a signer, the
next admin). The remaining 10 fail either way: the message is accepted, or the
deploy does not go through.

So a generated test that fails is something to read, not necessarily something
to fix: the contract takes input it could refuse, it refuses it for a reason the
ABI does not show, or, as with Config, a placeholder is not a value the storage
can be built from. For a truncated body rejected by a sender check there are two
ways on: put the sender into the storage field that is checked (or send from the
address that is there), so that the message gets as far as its fields, or assert the
code the contract answers with if that check is what the test should pin down.
`acton test` prints the exit code of the failing transaction, and
`acton test --backtrace full` where it was thrown: for Config the exit comes
from `ConfigDict.packToBuilder`, called by `deployTarget()`, before anything is
sent. Delete or adjust the tests that do not apply, and replace the placeholders
the contract cannot start from. (For Config that is not the end of it: with one
entry put into `config` by hand the deploy goes through, and the five tests then
fail because the contract does not fail on their messages.)

No contract in this corpus exercises the signature and replay-header families;
those were verified on the Telegram wallet (`WalletTg`) and run in CI on
`e2e/signed`, `e2e/boxed`, `e2e/enveloped` and `e2e/wallet`.

## Limitations

- The generated test file is overwritten on every run: keep hand-written cases
  in another file.
- A scaffolder, not a bug finder: assertions that need contract semantics are
  emitted as `// TODO`.
- Full double-spend replay isn't generated — it needs a request that succeeds
  once, which is contract-specific.
- Only the wrong-signature test is sent to the external entry; the others use the
  internal one (`sendAny`). Cross-channel coverage already exercises the channel
  separation.
- A `Cell<…>` of an alias that has its own `packToBuilder` / `unpackFromSlice`,
  or of a map, array, tuple or union with one in it, falls back to a `// TODO`
  deploy: a cell built from the alias's target type would compile, but with
  another layout than the contract's.
- So does a `Cell<…>` whose type has to be written out and has `bitsN` / `bytesN`
  in it: a map, array, tuple or union of these, or a generic struct with
  one as a type argument, unless all that struct holds is integers, `coins`,
  `bool`, bits and structs of these.
- The ABI does not say which fields are `private`. A deploy that has to set one
  (it has no default value) does not compile (``field `Storage.p` is private``): build that storage with
  a method of the struct instead.
- The files declaring the types a deploy names are searched for under
  `--project` (not in `tests/`, `wrappers/`, `build/` or hidden directories), the
  storage file and what it imports first. A type that is not found is left
  without an import, and the compiler says which file to add.

## Development

`npm run lint`, `npm run typecheck`, `npm test`, `npm run build`. CI also runs an
e2e job that generates tests for the vendored Acton projects under `e2e/` and
runs them under `acton test`, with acton 1.2.0 (Tolk 1.4) and 1.2.1 (Tolk 1.5):
`e2e/counter` (32-bit opcodes, an owner address in storage), `e2e/dial`
(8-bit opcodes, one storage field of each synthesized kind), `e2e/signed`
(signed requests with a replay header), `e2e/boxed` (the same with the
request in a cell of its own), `e2e/enveloped` (the replay header in the
wrapper, next to nullable, map, address, enum, union and cell fields) and `e2e/wallet` (signed
requests on both entries). CI also drops checks from the
contract in turn (each one of `e2e/enveloped`, the signature checks of `e2e/signed` and
`e2e/wallet`) and expects exactly the test for it to fail; turning the counter's
owner check around has to fail its two truncated bodies. Each project's
`expected.txt` lists which generated tests pass. The corpus job runs under acton
1.2.0, which is what acton-contracts is written for.
Changes that touch only docs skip the test and e2e jobs. See
[CONTRIBUTING.md](CONTRIBUTING.md) and [AGENTS.md](AGENTS.md).

## License

MIT
