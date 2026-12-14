# Shipment registry: security

Threat model, controls and the checks run before the mainnet deploy.
Roles and key custody: [registry-governance.md](registry-governance.md).

## What's on chain

Per shipment: a 32-byte SHA-256 of the shipment record, the outcome, an
optional exporter score (0-100) and two timestamps, keyed by `TM-<deal id>`;
and (v2) a document chain: a count and a hash chain over the SHA-256 of every
anchored file, with one event per file in the ledger history. Anchored files
can't be removed or reordered: the app checks its list reproduces the chain
head before every write.
No documents, names, prices or personal data. The record behind the hash
includes 32 random bytes, so the hash can't be guessed from known deal facts.

## Threats and controls

| Threat | Impact | Control |
|---|---|---|
| Recorder key leaks | Attacker can record fake shipments under unused IDs, set outcomes still `Pending`, change scores, append junk to document chains | Can't touch existing hashes or final outcomes (contract rules, tested). Admin rotates the recorder with 2 signatures (`rotate-recorder`, tested on testnet). The key holds a small balance, which caps what it can spend. App and chain are reconciled: the app never overwrites a different hash and reports it. |
| One admin signer key leaks | None on its own | 2-of-3 threshold; tested that 1 signature is refused. Replace that signer with the other two. |
| Two admin signer keys leak | Attacker can change the recorder or upgrade the contract | Keys in separate locations; `Upgraded`, `RecorderSet` and `AdminSet` events are public and watched (below). |
| Deployer key reused | n/a | The deploying key is the admin account's own key, disabled (weight 0) when the multisig is set up. |
| Fake record passed off as TruMarket's | Confusion | Only the recorder can write; the contract ID is published in stellar.toml, the verify page and DEPLOYMENTS.md. |
| Records archived (TTL runs out) | Records unreadable until restored | Daily keep-alive renews anything under 60 days; missing entries are reported. |
| Recorder runs out of XLM | Writes and renewals stop | Keep-alive reports the balance and fails the scheduled job under 20 XLM. |
| Runaway writes (bug or abuse) | XLM spent | The app writes at most 5 deals per sweep (3 per HTTP call), only for Finished/Repaid deals, at most once per change; the contract refuses duplicates. |

## Checks before the mainnet deploy (2026-11-30)

- **Tests:** 16 contract tests, including a seeded property test (40 seeds x
  60 random steps checked against a model) covering roles, write-once,
  outcome rules, score bounds, ID length, TTL and events. `cargo test -p registry`.
- **Clippy:** `cargo clippy -p registry --all-targets -- -D warnings` clean.
- **Same code on both networks:** the mainnet WASM hash equals the testnet
  hash (`972c0f75…`), which was built from this source and exercised end to end.
- **cargo audit:** 3 advisories (`crypto-bigint`, `curve25519-dalek` x2) and
  11 warnings, none in the deployed WASM:
  - `crypto-bigint` and `curve25519-dalek` come only through
    `soroban-env-host`, the native test and simulation host. They're absent
    from the `wasm32v1-none` dependency tree of `registry`.
  - `heapless 0.8.0` (9 "unsound" warnings) reaches the WASM through
    `stellar-strkey`, which uses only `heapless::String`. None of the
    advisories concern `String`.
  - `chrono` and `paste` (unmaintained): build or host only.
  - Re-run when soroban-sdk ships updated dependencies.
- **Secret scan (gitleaks, full history):** 12 hits in this repo, all public
  contract IDs in `apps/dashboard/public/public-store.json` (false positives).
  No keys in the repo: per-network keys live in `.env.registry.<network>`,
  which is gitignored.

## Monitoring

- Scheduled job (trumarket `.github/workflows/stellar-registry.yaml`) fails
  visibly on a low recorder balance or entries missing on chain.
- Watch the contract's `RecorderSet`, `AdminSet` and `Upgraded` events and the
  admin account's signer changes on stellar.expert; any of them happening
  without a matching entry in DEPLOYMENTS.md is an incident.
- The app logs every write with its transaction hash and keeps the hash on the
  deal (`stellarRegistry`).

## Reporting a problem

Email the TruMarket team (see `ORG_URL` in stellar.toml) or open a private
security advisory on the GitHub repository.
