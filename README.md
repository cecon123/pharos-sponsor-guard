# pharos-sponsor-guard

Reusable TypeScript SDK & CLI for **Pharos Native Sponsored Transactions (`0x53`)** on **Pharos Atlantic Testnet v0.19.0** — built for **Track 2 (Preflight Guard, Diagnostics, Pool Monitor & Fee-Attribution Reconciler)** of the *Build Gasless on Pharos: Developer Challenge*.

## What It Solves

Standard EVM toolkits (`viem`, `ethers`) do not natively support Pharos's 14-field `0x53` EIP-2718 sponsored transaction envelope or its sponsor-protection rules. On Atlantic v0.19.0:

1. **Sponsor declines still land on-chain (`status = 0x0`) and charge the sender gas.** `preflightSponsoredTx` checks sender activation, `SponsorRegistry` vault health (`lockedBalanceOf`, `maxGasPriceOf`, `withdrawalOf`), `ISponsor.willPay(PaymentContext)` (`0x1e0cf379`), and `ChallengeSponsor.checkPayment()` decision codes *before* broadcast.
2. **Approved target reverts still burn sponsor quota and charge the sponsor vault.** Even when `willPay` approves, a reverting target call (`ReferenceApp.run(0)`) keeps `willPay`'s `QuotaReserved` log and deducts quota. `pharos-sponsor-guard` simulates the target body separately and blocks with `BLOCK_APP_REVERT`.
3. **Over-padded `gasLimit` silently over-reserves quota.** `preflightSponsoredTx` estimates gas with `payer` + `payerData`, computes a tight `+20%` `recommendedGasLimit`, and warns (`WARN_GAS_SIZING`) when `gasLimit > 2× recommended`.
4. **Receipts alone don't show who paid gas.** `reconcileTransaction` inspects raw `0x53` JSON-RPC transactions, receipts, surviving `QuotaReserved` events, block `baseFeePerGas`, sender balance deltas, and `ChallengeSponsor.remainingBudgetWei` to prove exact fee attribution across `SPONSORED_SUCCESS`, `SPONSORED_TARGET_REVERT`, and `SPONSOR_DECLINED_ONCHAIN`.

## Quickstart & Independent Reproduction

```bash
npm install
npm run typecheck
npm run build
npm test
```

Unit tests verify the `0x53` codec **byte-for-byte against the official Pharos EIP test vector** (`0xc66e09ea428485b2dbf61a7c74b39acaf302aa8670b3dd7d4f212c06709607fe`), domain separation between `sender_digest` and EOA `payer_digest`, canonical `willPay` selector (`0x1e0cf379`), and `SponsorRegistry` water-level math (`W = min(M * G * P, 2^256 - 1)`).

### Reproduce Boundary Verification & Control Transaction

1. Copy `.env.example` to `.env` and fill `PRIVATE_KEY_A`, `PRIVATE_KEY_B`, `PRIVATE_KEY_C` (never commit `.env` or `.secrets/`):
   ```bash
   cp .env.example .env
   ```
2. Run **dry-run preflight** (zero gas, zero quota spent):
   ```bash
   npm run verify:boundaries
   ```
3. Run **live on-chain verification** (executes Boundary 1a/1b/1c, Boundary 2, Account B control tx, and regenerates `evidence/boundary_report.json` + `SUBMISSION_PROOF.md`):
   ```bash
   npm run verify:boundaries -- --broadcast
   ```

See [SUBMISSION_PROOF.md](./SUBMISSION_PROOF.md) and [evidence/boundary_report.json](./evidence/boundary_report.json) for confirmed Atlantic Testnet receipts, snapshots, and fee-attribution write-up.

## CLI Reference

```bash
# Inspect live Atlantic Testnet sponsors + SponsorRegistry vaults
npm run inspect:testnet

# Preflight any 0x53 sponsored transaction before broadcast (exit 0 = ALLOW, exit 2 = BLOCK/WARN)
npm run cli -- preflight \
  --sender 0x... \
  --payer 0xfa219F1493D5ee63cEbC266327E40F0A299D431B \
  --to 0x8C8bd92385A2945b1C9Dc3e6E33b4b24E09c0983 \
  --data 0xa444f5e90000000000000000000000000000000000000000000000000000000000000001 \
  --gas-limit 55000

# Decode & verify any serialized 0x53 raw transaction
npm run cli -- decode-tx 0x53f8aa...

# Reconcile confirmed tx fee attribution (JSON or Markdown)
npm run cli -- reconcile <txHash> --before <senderWeiBefore> --after <senderWeiAfter> --markdown

# Evaluate SponsorRegistry water-level eligibility W = min(M * G * P, 2^256 - 1)
npm run cli -- water-level --max-tx 100 --max-gas 1000000 --max-gas-price 20000000000 --locked 410000000000000000000
```

## Library API

```ts
import {
  signSponsoredTx,
  decodeSponsoredTx,
  preflightSponsoredTx,
  inspectSponsor,
  readSponsorVault,
  evaluateVaultWaterLevel,
  reconcileTransaction,
  formatAttributionMarkdown,
} from 'pharos-sponsor-guard';
```

## Atlantic Testnet v0.19.0 Contracts

| Contract | Address |
| --- | --- |
| Network / Chain ID | Pharos Atlantic Testnet / `688689` (`0xa8231`) |
| Public RPC | `https://atlantic.dplabs-internal.com` |
| Explorer | `https://atlantic.pharosscan.xyz` |
| `SponsorRegistry` | `0x6971878d08a820dcd2ac83a879752788ade4f6c5` |
| `ChallengeSponsor` | `0xfa219F1493D5ee63cEbC266327E40F0A299D431B` |
| `ReferenceApp` | `0x8C8bd92385A2945b1C9Dc3e6E33b4b24E09c0983` |
| `FaucetSponsor` | `0x0873E89858D3B08da1B7Bd63a8846a12FfdB1356` |
| `TargetedSponsor` | `0x78e4F60a08118F57b63f063bAC296cC38a4adA66` |
