<p align="center">
  <img src="assets/banner.svg" alt="pharos-sponsor-guard banner" width="100%" />
</p>

<p align="center">
  <a href="https://github.com/cecon123/pharos-sponsor-guard/actions/workflows/ci.yml"><img src="https://github.com/cecon123/pharos-sponsor-guard/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
  <img src="https://img.shields.io/badge/Pharos-Atlantic%20v0.19.0-0EA5E9?logo=lighthouse&logoColor=white" alt="Pharos Atlantic v0.19.0" />
  <img src="https://img.shields.io/badge/Tx%20Type-0x53%20Sponsored-10B981" alt="Tx Type 0x53" />
  <img src="https://img.shields.io/badge/TypeScript-5.7%20Strict-3178C6?logo=typescript&logoColor=white" alt="TypeScript" />
  <img src="https://img.shields.io/badge/Track%202-Preflight%20%26%20Auditor-8B5CF6" alt="Track 2" />
</p>

# ⚓ pharos-sponsor-guard

Reusable TypeScript SDK, **Third-Party Sponsor Bytecode Auditor**, **6-Stage Preflight Guard**, and **Fee-Attribution Reconciler** for **Pharos Native Sponsored Transactions (`0x53`)** on **Pharos Atlantic Testnet v0.19.0** — built for **Track 2** of the *Build Gasless on Pharos: Developer Challenge*.

---

## 🛡️ Why This Exists

Standard EVM toolkits (`viem`, `ethers`) do not natively support Pharos's 14-field `0x53` EIP-2718 envelope or its sponsor-protection semantics. Without pre-broadcast guards and sponsor auditing, builders hit 4 silent pitfalls on Atlantic v0.19.0:

1. **Approved target reverts still burn quota & sponsor gas:** `ISponsor.willPay(PaymentContext)` (`0x1e0cf379`) commits *before* the target call. A reverting body (`ReferenceApp.run(0)`) still retains `QuotaReserved` and debits sponsor budget + vault.
2. **Sponsor declines still land on-chain (`status = 0x0`) and charge the sender gas:** Unlike pre-inclusion RPC rejections, policy declines consume sender nonce and deduct gas from the sender's ordinary balance.
3. **Over-padded `gasLimit` over-reserves quota:** Quota sponsors reserve `gasLimit × maxFeePerGas` upfront inside `willPay`, even though actual settlement uses `gasUsed × effectiveGasPrice`.
4. **Third-party sponsors can hide subtle hazards:** Block-environment opcodes (`TIMESTAMP`/`NUMBER`/`BLOCKHASH`), `SELFDESTRUCT`, missing `ctx.sender == msg.sender` checks, or exiting vaults (`withdrawalOf.amount > 0`) can cause random declines or break Pharos parallel execution.

---

## 🧭 Architecture & 5-Outcome Decision Flow

```mermaid
flowchart TD
    A["App / Relayer builds 0x53 intent"] --> B["prepareGuardedSponsoredTx()"]
    B --> C{"6-Stage Preflight Guard"}
    C -->|"Bad fields / gasLimit > cap / unactivated"| D["BLOCK_INVALID_TX (0 gas, 0 nonce)"]
    C -->|"maxFee > maxGasPrice / exit pending / paused"| E["BLOCK_VAULT_UNHEALTHY (prevents RPC code 159/160/161)"]
    C -->|"willPay() == false or checkPayment != Approved"| F["BLOCK_POLICY_REJECT (prevents on-chain sender gas burn)"]
    C -->|"willPay() == true BUT target eth_call reverts"| G["BLOCK_APP_REVERT (prevents sponsor quota burn)"]
    C -->|"ALLOW + tight ceil(estimate * 1.2) gasLimit"| H["Sign canonical 0x53 RLP (stripped r/s) & Broadcast"]
    H --> I{"On-Chain / RPC Settlement"}
    I -->|"Pre-inclusion RPC reject"| J["decodePharosRpcError() -> 0 gas, nonce unchanged"]
    I -->|"status=0x0, no sponsor log"| K["SPONSOR_DECLINED_ONCHAIN / WILLPAY_OOG -> Sender pays gas"]
    I -->|"status=0x0 + QuotaReserved log"| L["SPONSORED_TARGET_REVERT -> Sponsor pays gas & quota burned"]
    I -->|"status=0x1"| M["SPONSORED_SUCCESS -> Sponsor pays gas, Sender delta = value"]
```

---

## 🧩 Key Capabilities

| Module | File | What It Does |
| --- | --- | --- |
| **`0x53` Codec & Signer** | [src/tx0x53.ts](src/tx0x53.ts) | 14-field RLP encoder/decoder with minimal `r`/`s` stripping (prevents 1-in-128 `TX_DECODE_FAILED`), **Atlantic v0.19.0 9-field EOA payer digest** + `eip-draft` 6-field mode (matches official EIP test vector byte-for-byte). |
| **Sponsor Bytecode Auditor** | [src/auditor.ts](src/auditor.ts) | Resolves EIP-1967 proxies, trims Solidity CBOR metadata, disassembles EVM opcodes (skipping `PUSH1..PUSH32` immediates) for `SELFDESTRUCT` & block-env opcodes (`TIMESTAMP`, `NUMBER`, `BLOCKHASH`, `PREVRANDAO`), runs an **active `eth_call` `ctx.sender != msg.sender` spoof probe**, and checks live `SponsorRegistry` vault health. |
| **6-Stage Preflight Guard** | [src/preflight.ts](src/preflight.ts) | Validates payload bounds, sender activation, live `SponsorRegistry` vault caps, `willPay` + `ChallengeSponsor.checkPayment()` decision enum, target body simulation, and tight `+20%` sponsored gas estimation. |
| **Drop-In Guarded SDK** | [src/guard.ts](src/guard.ts) | `prepareGuardedSponsoredTx()` + `sendRawSponsoredTx()` — single-call production wrapper for dApps and relayers. |
| **Fee-Attribution Forensics** | [src/attribution.ts](src/attribution.ts) | Reconciles raw `0x53`/`0x02` transactions across all 6 outcomes (`SPONSORED_SUCCESS`, `SPONSORED_TARGET_REVERT`, `SPONSOR_DECLINED_ONCHAIN`, `SPONSOR_WILLPAY_OOG`, `SELF_PAID_SUCCESS`, `SELF_PAID_REVERT`) and decodes approval logs from **all 3 official sponsors** (`ChallengeSponsor`, `FaucetSponsor`, `TargetedSponsor`). |
| **RPC Error Diagnostics** | [src/errors.ts](src/errors.ts) | Classifies all 6 Pharos pre-inclusion RPC errors (`TX_TYPE_NOT_SUPPORT`, `104`, `159`, `160`, `161`, `TX_DECODE_FAILED`) with actionable remediation. |
| **Vault Water-Level Monitor** | [src/monitor.ts](src/monitor.ts) | Live `SponsorRegistry` reader + exact `W = min(M * G * P, 2^256 - 1)` overflow-safe water-level evaluator. |

---

## 🚀 Quickstart & Verification

```bash
npm ci
npm run typecheck
npm run build
npm test          # 9 test suites including official EIP test vector & 256-tx RLP fuzz
npm run selfcheck # Offline 256-tx canonical RLP & 0x1e0cf379 verification
npm run security:scan
```

### Live Atlantic Testnet Commands (Read-Only, 0 Gas)

```bash
# Audit all 3 official Atlantic sponsors (bytecode opcodes + active spoof probe + SponsorRegistry vault)
npm run audit:testnet

# Inspect live sponsor vaults & proxy implementations
npm run inspect:testnet

# Preflight any 0x53 transaction before broadcast (exit 0 = ALLOW, exit 2 = BLOCK/WARN)
npm run cli -- preflight \
  --sender 0x436D32E67d9C83EE46cb08b14e85d0802D4Fc933 \
  --payer 0xfa219F1493D5ee63cEbC266327E40F0A299D431B \
  --to 0x8C8bd92385A2945b1C9Dc3e6E33b4b24E09c0983 \
  --data 0xa444f5e90000000000000000000000000000000000000000000000000000000000000001 \
  --gas-limit 55000

# Decode any pre-inclusion RPC error
npm run cli -- decode-error "TX_SPONSOR_GASPRICE_TOO_HIGH"

# Reconcile a confirmed Atlantic tx into a Markdown attribution table
npm run cli -- reconcile 0x63e0e71940f0d3e536a262cc591cdb1f5862c871a7c691b80020aa5816cbf215 --markdown
```

---

## 🧪 Independent Boundary Reproduction

1. Copy `.env.example` to `.env` and set `PRIVATE_KEY_A`, `PRIVATE_KEY_B`, `PRIVATE_KEY_C` (never commit `.env` or `.secrets/`):
   ```bash
   cp .env.example .env
   ```
2. Run **safe dry-run** (preflight-only, 0 gas, 0 quota):
   ```bash
   npm run verify:boundaries
   ```
3. Run **live on-chain verification** against `ChallengeSponsor` & `ReferenceApp`:
   ```bash
   npm run verify:boundaries -- --broadcast
   npx tsx scripts/verify-extended.ts --broadcast
   ```

Full confirmed Atlantic Testnet receipts (5 on-chain transactions + 1 live pre-inclusion RPC rejection proof + live bytecode audits of all 3 Atlantic sponsors) are documented in:
- **[SUBMISSION_PROOF.md](SUBMISSION_PROOF.md)**
- **[evidence/boundary_report.json](evidence/boundary_report.json)**
- **[evidence/extended_proof.json](evidence/extended_proof.json)**
- **[evidence/sponsor_audits.json](evidence/sponsor_audits.json)**

---

## 📦 Drop-In SDK Example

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
  console.error('Blocked before broadcast:', prepared.preflight.verdict, prepared.preflight.checks);
} else {
  const res = await sendRawSponsoredTx(client, prepared.rawTransaction);
  console.log(res);
}
```

---

## 🌐 Atlantic Testnet v0.19.0 Contracts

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
