# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project adheres
to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

<!-- Left empty: the release workflow writes each release below from the commit subjects. -->

---

## [0.11.0] - 2026-12-31

### Added

- write cells of aliases with their own serializer (#141)

### Fixed

- do not write structs with their own serializer from their fields (#143)

---

## [0.10.0] - 2026-12-29

### Added

- test contracts as they are once set up (#139)

### Fixed

- send the storage's default seqno and subwallet id (#137)
- cast the deployer for an any_address owner (#135)

---

## [0.9.0] - 2026-12-28

### Added

- write cells, unions and enums around a signed request (#131)
- deploy storages with arrays, tuples, unions and odd bits (#125)
- make the deployer the owner in the placeholder storage (#123)

### Fixed

- tell a request from a union without opcodes next to it (#129)
- leave storage fields with a default at their default (#127)

### Changed

- show the steps for a new project (#133)

---

## [0.8.0] - 2026-12-24

### Added

- test that a wrong signature is rejected (#120)

---

## [0.7.1] - 2026-12-24

### Fixed

- look for a deploy's types in the storage file's imports first (#118)
- show a replay header of the wrapper in inspect (#116)
- write the replay tests when the ABI has no error for them (#114)

---

## [0.7.0] - 2026-12-24

### Added

- write null, an empty map and no address around a request (#112)
- write the replay tests for a header in the wrapper (#110)
- find requests in a nested struct or a cell of the wrapper (#108)

### Fixed

- assert the exit code of the sent message in every test (#106)

---

## [0.6.0] - 2026-12-23

### Added

- deploy any_address and cells of an enum, string, cell or nullable (#104)
- find the signer's key in nested structs, cells and bits256 fields (#103)

### Fixed

- write the fields a wrapper has ahead of the request (#102)
- keep signature-gated tests signed and compiling without a known key (#98)

---

## [0.5.0] - 2026-12-22

### Added

- deploy a cell of a generic struct over bytesN (#94)

### Fixed

- reject arguments after the ABI file (#92)
- find annotated declarations and skip commented-out ones (#91)
- sign requests only when the internal body is signed (#89)
- skip the truncated body of a message that reads no data (#90)
- find a signer's key named publicKey (#88)

### Changed

- list every storage that gets no working deploy (#96)

---

## [0.4.0] - 2026-12-18

### Breaking

- assert the cell underflow in truncated-body tests (#75)

### Added

- write alias and nullable type arguments of a generic struct in a cell (#81)

### Fixed

- leave a cell of an alias with its own serializer unbuilt (#77)

### Changed

- cut the duration off an e2e result line whatever its unit (#79)

---

## [0.3.2] - 2026-12-18

### Fixed

- report a missing wrapper file as missing (#73)
- print an opcode with the digits of its own length (#71)
- name a generic struct or alias with its type arguments (#69)
- resolve an instantiation of a generic alias to its own target (#65)

### Changed

- run the e2e projects under acton 1.2.1 as well (#67)

---

## [0.3.1] - 2026-12-10

### Fixed

- write a generic struct in a cell with its type arguments (#62)
- build bits and bytes placeholders without naming their type (#58)

### Changed

- explain why the config tests abort with exit code 7 (#60)

---

## [0.3.0] - 2026-12-08

### Added

- synthesize cell, bits and string storage fields and import the types they name (#52)

### Fixed

- skip truncation tests that cannot fail and name every abi type kind (#50)
- deploy through the wrapper acton actually generates (#48)
- quote names from the abi and reject ones no identifier can hold (#44)
- survive type cycles, bad numbers and repeated messages in the abi (#42)

### Changed

- show a real example, the corpus results and what a failing test means (#54)

---

## [0.2.0] - 2026-12-01

### Added

- synthesize the deploy for nested struct, enum and aliased storage fields (#36)

### Changed

- describe the e2e projects and docs-only ci runs (#40)
- skip test and e2e for docs-only changes and cancel superseded pr runs (#38)

---

## [0.1.2] - 2026-11-30

### Fixed

- honour opcode prefix lengths other than 32 bits (#29)
- report bad input as one-line errors instead of stack traces (#27)
- print the package version for --version (#25)

---

## [0.1.1] - 2026-11-25

### Changed

- blend the demo gif into the github background (#22)
- add demo gif and social preview image (#20)
- add npm link and badges (#18)

---

## [0.1.0] - 2026-11-25

### Added

- add replay-header and cross-channel test families (#12)
- sign crafted requests for signature-gated contracts (#10)
- generate unknown-opcode and truncated-body adversarial tests (#8)
- resolve the acton abi into a normalized contract model

### Changed

- make the // TODO note concrete (#14)
- drop flaky macos runner and add a job timeout (#7)

---
