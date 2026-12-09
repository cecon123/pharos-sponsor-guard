<p align="center">
  <img src="assets/icon.svg" alt="pharos-sponsor-guard" width="72" height="72" />
</p>

<h1 align="center">pharos-sponsor-guard</h1>

<p align="center">
  TypeScript SDK, sponsor bytecode auditor, preflight guard, and fee-attribution reconciler for Pharos native <code>0x53</code> sponsored transactions (Atlantic v0.19.0).
</p>

<p align="center">
  <a href="https://github.com/cecon123/pharos-sponsor-guard/actions/workflows/ci.yml"><img src="https://github.com/cecon123/pharos-sponsor-guard/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
  <img src="https://img.shields.io/badge/chain-688689%20Atlantic%20v0.19.0-1f2937?style=flat" alt="Chain 688689" />
  <img src="https://img.shields.io/badge/track-2%20preflight%20%26%20auditor-1f2937?style=flat" alt="Track 2" />
</p>

---

## Why

Standard EVM clients (`viem`, `ethers`) do not handle Pharos's 14-field `0x53` envelope or its sponsorship rules. On Atlantic v0.19.0, four failure modes burn quota or gas silently:

1. **Approved target reverts still spend quota and sponsor gas.** `ISponsor.willPay(PaymentContext)` (`0x1e0cf379`) commits before the target call. A reverting target (`ReferenceApp.run(0)`) keeps `QuotaReserved` in the receipt and debits both quota and sponsor vault.
2. **Policy declines still land on-chain (`status = 0x0`) and charge the sender.** Unlike pre-inclusion RPC rejections, a `willPay` decline uses a sender nonce and deducts gas from the sender's ordinary balance.
3. **Oversized `gasLimit` over-reserves quota.** Quota policies reserve `gasLimit * maxFeePerGas` upfront inside `willPay`, even though actual settlement uses `gasUsed * effectiveGasPrice`.
4. **Third-party sponsors can hide non-determinism or spoof bugs.** Block-env opcodes (`TIMESTAMP`, `NUMBER`, `BLOCKHASH`), `SELFDESTRUCT`, missing `ctx.sender == msg.sender` checks, or exiting vaults (`withdrawalOf.amount > 0`) break sponsorship unpredictably.

## Flow

```mermaid
flowchart TD
    A["Build 0x53 intent"] --> B["prepareGuardedSponsoredTx()"]
    B --> C{"6-Stage Preflight"}
    C -->|"Bad fields / gasLimit > cap / unactivated"| D["BLOCK_INVALID_TX"]
    C -->|"maxFee > maxGasPrice / exiting / paused"| E["BLOCK_VAULT_UNHEALTHY"]
    C -->|"willPay() == false / checkPayment != Approved"| F["BLOCK_POLICY_REJECT"]
    C -->|"willPay() == true, target eth_call reverts"| G["BLOCK_APP_REVERT"]
    C -->|"ALLOW + ceil(estimate * 1.2) gasLimit"| H["Sign canonical 0x53 & Broadcast"]
    H --> I{"Settlement"}
    I -->|"Pre-inclusion RPC reject"| J["decodePharosRpcError() - 0 gas, nonce unchanged"]
    I -->|"status=0x0, no sponsor log"| K["SPONSOR_DECLINED_ONCHAIN / WILLPAY_OOG - sender pays"]
    I -->|"status=0x0 + QuotaReserved"| L["SPONSORED_TARGET_REVERT - sponsor pays & quota burned"]
    I -->|"status=0x1"| M["SPONSORED_SUCCESS - sponsor pays, sender delta = value"]
```

## Modules

| Module | File | Responsibility |
| --- | --- | --- |
| `0x53` Codec & Signer | [src/tx0x53.ts](src/tx0x53.ts) | 14-field RLP encode/decode with canonical minimal `r`/`s` stripping (prevents 1-in-128 `TX_DECODE_FAILED`), Atlantic v0.19.0 9-field EOA payer digest, plus `eip-draft` 6-field mode verified against the official EIP test vector. |
| Sponsor Auditor | [src/auditor.ts](src/auditor.ts) | Follows EIP-1967 proxies, trims Solidity CBOR metadata, walks EVM opcodes (skipping `PUSH1..PUSH32` immediates) for `SELFDESTRUCT` and block-env opcodes, runs an active `eth_call` `ctx.sender != msg.sender` spoof probe, and checks `SponsorRegistry` vault health. |
| Preflight Guard | [src/preflight.ts](src/preflight.ts) | Validates payload bounds, sender activation, live `SponsorRegistry` caps, `willPay` + `ChallengeSponsor.checkPayment()` decision enum, target simulation, and tight `+20%` sponsored gas sizing. |
| Guarded SDK | [src/guard.ts](src/guard.ts) | `prepareGuardedSponsoredTx()` and `sendRawSponsoredTx()` for apps and relayers. |
| Fee Forensics | [src/attribution.ts](src/attribution.ts) | Reconciles `0x53` and `0x02` receipts across all 6 outcomes (`SPONSORED_SUCCESS`, `SPONSORED_TARGET_REVERT`, `SPONSOR_DECLINED_ONCHAIN`, `SPONSOR_WILLPAY_OOG`, `SELF_PAID_SUCCESS`, `SELF_PAID_REVERT`) and decodes approval events for `ChallengeSponsor`, `FaucetSponsor`, and `TargetedSponsor`. |
| RPC Errors | [src/errors.ts](src/errors.ts) | Classifies all 6 Atlantic pre-inclusion RPC errors (`TX_TYPE_NOT_SUPPORT`, `104`, `159`, `160`, `161`, `TX_DECODE_FAILED`) with fixes. |
| Vault Monitor | [src/monitor.ts](src/monitor.ts) | Live `SponsorRegistry` reader and overflow-safe `W = min(M * G * P, 2^256 - 1)` water-level check. |

## Quickstart

```bash
npm ci
npm run typecheck
npm run build
npm test          # 9 test suites (official EIP test vector + 256-tx RLP fuzz + bytecode/error/log tests)
npm run selfcheck # Offline 256-tx canonical RLP & 0x1e0cf379 verification
npm run security:scan
```

### Read-Only Atlantic CLI Commands (0 gas)

```bash
# Audit ChallengeSponsor, FaucetSponsor, and TargetedSponsor live
npm run audit:testnet

# Inspect SponsorRegistry vault state and proxy implementations
npm run inspect:testnet

# Preflight a 0x53 transaction before broadcast (exit 0 = ALLOW, exit 2 = BLOCK/WARN)
npm run cli -- preflight \
  --sender 0x436D32E67d9C83EE46cb08b14e85d0802D4Fc933 \
  --payer 0xfa219F1493D5ee63cEbC266327E40F0A299D431B \
  --to 0x8C8bd92385A2945b1C9Dc3e6E33b4b24E09c0983 \
  --data 0xa444f5e90000000000000000000000000000000000000000000000000000000000000001 \
  --gas-limit 55000

# Decode a pre-inclusion RPC error
npm run cli -- decode-error "TX_SPONSOR_GASPRICE_TOO_HIGH"

# Reconcile any confirmed tx into a Markdown attribution table
npm run cli -- reconcile 0x63e0e71940f0d3e536a262cc591cdb1f5862c871a7c691b80020aa5816cbf215 --markdown
```

## Boundary Reproduction

1. Copy `.env.example` to `.env` and fill `PRIVATE_KEY_A`, `PRIVATE_KEY_B`, `PRIVATE_KEY_C` (never commit `.env` or `.secrets/`):
   ```bash
   cp .env.example .env
   ```
2. Dry-run preflight (0 gas, 0 quota):
   ```bash
   npm run verify:boundaries
   ```
3. Execute on Atlantic Testnet:
   ```bash
   npm run verify:boundaries -- --broadcast
   npx tsx scripts/verify-extended.ts --broadcast
   ```

Confirmed receipts (5 on-chain transactions + 1 live pre-inclusion RPC rejection + bytecode audits of all 3 official sponsors):
- [SUBMISSION_PROOF.md](SUBMISSION_PROOF.md)
- [evidence/boundary_report.json](evidence/boundary_report.json)
- [evidence/extended_proof.json](evidence/extended_proof.json)
- [evidence/sponsor_audits.json](evidence/sponsor_audits.json)

## SDK Usage

```ts
import { createPublicClient, encodeFunctionData, http } from 'viem';
import {
  ATLANTIC_CONTRACTS,
  PHAROS_ATLANTIC_RPC,
  ReferenceAppAbi,
  prepareGuardedSponsoredTx,
  sendRawSponsoredTx,
} from 'pharos-sponsor-guard';

const client = createPublicClient({ transport: http(PHAROS_ATLANTIC_RPC) });

const prepared = await prepareGuardedSponsoredTx(client, SENDER_PRIVATE_KEY, {
  payer: ATLANTIC_CONTRACTS.challengeSponsor,
  to: ATLANTIC_CONTRACTS.referenceApp,
  data: encodeFunctionData({ abi: ReferenceAppAbi, functionName: 'run', args: [1n] }),
});

if (!prepared.approved) {
  console.error('Blocked:', prepared.preflight.verdict, prepared.preflight.checks);
} else {
  const res = await sendRawSponsoredTx(client, prepared.rawTransaction);
  console.log(res);
}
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
