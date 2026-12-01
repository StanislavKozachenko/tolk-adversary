# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project adheres
to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

<!-- Left empty: the release workflow writes each release below from the commit subjects. -->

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
