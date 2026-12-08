# Fixtures

Contract ABIs as written by `acton build --output-abi`, used by the tests and
handy as examples for `tolk-adversary inspect`.

`DnsItem.json`, `Elector.json`, `HighloadWalletV3.json`, `Multisig.json`,
`Order.json` and `WalletV5.json` are built from
[ton-blockchain/acton-contracts](https://github.com/ton-blockchain/acton-contracts)
(MIT) at commit `d721c31` with acton 1.2.0 — the same commit the CI corpus job
checks out, so they can be regenerated from its `corpus-report` artifact.
