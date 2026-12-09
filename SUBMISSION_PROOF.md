# Submission Proof — pharos-sponsor-guard v0.2.0 (Track 2)

- **Network:** Pharos Atlantic Testnet v0.19.0 (Chain ID `688689`)
- **ChallengeSponsor:** [`0xfa219F1493D5ee63cEbC266327E40F0A299D431B`](https://atlantic.pharosscan.xyz/address/0xfa219F1493D5ee63cEbC266327E40F0A299D431B)
- **ReferenceApp:** [`0x8C8bd92385A2945b1C9Dc3e6E33b4b24E09c0983`](https://atlantic.pharosscan.xyz/address/0x8C8bd92385A2945b1C9Dc3e6E33b4b24E09c0983)
- **SponsorRegistry:** [`0x6971878d08a820dcd2ac83a879752788ade4f6c5`](https://atlantic.pharosscan.xyz/address/0x6971878d08a820dcd2ac83a879752788ade4f6c5)
- **Snapshot Blocks:** Initial `#34260308` → Final `#34261112`

## 1. Account & Quota Snapshots (Before → After)

| Role | Address | Balance Before (PROS) | Balance After (PROS) | Budget Before (PROS) | Budget After (PROS) | Budget Spent (wei) |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| **A** | `0xe2B8CC0CD200092138a538a3CCaca8D5777BEE45` | 0.019979 | 0.019921067 | 0.02 | 0.0188 | 1200000000000000 |
| **B** | `0x436D32E67d9C83EE46cb08b14e85d0802D4Fc933` | 0.019979 | 0.019979 | 0.01 | 0.00950617 | 493830000000000 |
| **C** | `0x149B3f4b5F15DD1423E262b3AF2eE12bD677e788` | 0.019979 | 0.019950032 | 0 | 0 | 0 |

## 2. Confirmed On-Chain Transactions (All Atlantic v0.19.0 Outcome Classes)

| Case | Tx Hash | Type | Block / Idx | Outcome | Fee Payer | Gas Used | Total Fee (wei) | Sender Delta (wei) | Sponsor Budget Delta (wei) | Verified |
| --- | --- | --- | --- | --- | --- | ---: | ---: | ---: | ---: | --- |
| B1a-C-Spoof-Identity | `0xa546f74f...4fb5ee` | `0x53` | 34260320 / #0 | `SPONSOR_DECLINED_ONCHAIN` | sender_balance | 28968 | 28968000000000 | 28968000000000 | 0 | PASS |
| B1b-A-Wrong-Selector | `0x66e8e93b...7b2b5a` | `0x53` | 34260327 / #0 | `SPONSOR_DECLINED_ONCHAIN` | sender_balance | 27983 | 27983000000000 | 27983000000000 | 0 | PASS |
| B2-A-Target-Revert | `0x89910b06...006123` | `0x53` | 34260336 / #0 | `SPONSORED_TARGET_REVERT` | sponsor_vault | 34233 | 34233000000000 | 0 | 1200000000000000 | PASS |
| CTRL-B-Clean-Success | `0x63e0e719...cbf215` | `0x53` | 34260342 / #0 | `SPONSORED_SUCCESS` | sponsor_vault | 34266 | 34266000000000 | 0 | 493830000000000 | PASS |
| B2b-A-Direct-SelfPaid-WillPay | `0x479aa2bc...e73222` | `0x2` | 34261111 / #0 | `SELF_PAID_SUCCESS` | sender_balance | 29950 | 29950000000000 | 29950000000000 | 0 | PASS |

### Pre-Inclusion RPC Rejection Proof (No Receipt, 0 Gas, Nonce Unchanged)
- **Case `B3-A-PreInclusion-GasPriceCap`:** Account A signed a `0x53` transaction with `maxFeePerGas = 25 gwei` (> `ChallengeSponsor` vault cap of `20 gwei`).
  - **Preflight Guard Verdict:** `BLOCK_VAULT_UNHEALTHY` (blocked before broadcast).
  - **Live RPC Proof:** `eth_sendRawTransaction` rejected pre-inclusion with `TX_SPONSOR_GASPRICE_TOO_HIGH` (`nonceUnchanged=true`, `balanceUnchanged=true`, `budgetUnchanged=true`).

### Explorer Links
- **B1a-C-Spoof-Identity** (`0x53` / `SPONSOR_DECLINED_ONCHAIN`): [0xa546f74f7f840e9e5dc54d1c9186495cf60428e978cb2b555eb36273934fb5ee](https://atlantic.pharosscan.xyz/tx/0xa546f74f7f840e9e5dc54d1c9186495cf60428e978cb2b555eb36273934fb5ee)
- **B1b-A-Wrong-Selector** (`0x53` / `SPONSOR_DECLINED_ONCHAIN`): [0x66e8e93b481352c35e26e86b7e8635c2cd9d0cf4931eb15169e27136787b2b5a](https://atlantic.pharosscan.xyz/tx/0x66e8e93b481352c35e26e86b7e8635c2cd9d0cf4931eb15169e27136787b2b5a)
- **B2-A-Target-Revert** (`0x53` / `SPONSORED_TARGET_REVERT`): [0x89910b0699c4863eccabc13fc52750b32bed6474bed1315108cd6c377d006123](https://atlantic.pharosscan.xyz/tx/0x89910b0699c4863eccabc13fc52750b32bed6474bed1315108cd6c377d006123)
- **CTRL-B-Clean-Success** (`0x53` / `SPONSORED_SUCCESS`): [0x63e0e71940f0d3e536a262cc591cdb1f5862c871a7c691b80020aa5816cbf215](https://atlantic.pharosscan.xyz/tx/0x63e0e71940f0d3e536a262cc591cdb1f5862c871a7c691b80020aa5816cbf215)
- **B2b-A-Direct-SelfPaid-WillPay** (`0x2` / `SELF_PAID_SUCCESS`): [0x479aa2bc6efa02ee4e7e1c0e834deb100a9a9fe7bfb780d3ae624d28dbe73222](https://atlantic.pharosscan.xyz/tx/0x479aa2bc6efa02ee4e7e1c0e834deb100a9a9fe7bfb780d3ae624d28dbe73222)

## 3. Live Third-Party Sponsor Bytecode & Behavioral Audits (`npm run audit:testnet`)

| Sponsor | Proxy Impl | Verdict | `willPay` (`0x1e0cf379`) | Non-Deterministic Opcodes | Spoof Probe (`ctx.sender != msg.sender`) | Vault Locked (PROS) |
| --- | --- | --- | --- | --- | --- | ---: |
| **ChallengeSponsor** | Direct | `SAFE` | PASS | None | PASS (Declined) | 409.999657505 |
| **FaucetSponsor** | `0x26851C8d...` | `CAUTION` | PASS | TIMESTAMP | PASS (Declined) | 999.985186109 |
| **TargetedSponsor** | `0x1c3EEFb9...` | `SAFE` | PASS | None | PASS (Declined) | 999.99996395 |

## 4. Fee-Attribution Write-Up

1. **Pre-Inclusion Vault Rejection (`B3`):** Exceeding `SponsorRegistry.maxGasPriceOf(payer)` (25 gwei vs 20 gwei cap) is caught in preflight as `BLOCK_VAULT_UNHEALTHY` and rejected by the RPC before block inclusion (`TX_SPONSOR_GASPRICE_TOO_HIGH`), consuming neither sender nonce nor gas nor quota.
2. **Identity & Call Isolation (`B1a`, `B1b`, `B1c`):**
   - Account C spoofing Account A inside `payerData` was declined by `ChallengeSponsor.willPay` (`InsufficientBudget`, proving `msg.sender` is trusted rather than `payerData`). On Atlantic v0.19.0, the declined `0x53` landed with `status = 0x0`, rolled back `willPay`, charged **Account C** (`28,968,000,000,000` wei), and left A & B budgets untouched.
   - Account A calling disallowed selector `ReferenceApp.ping()` was declined (`WrongSelector`), charging **Account A** (`27,983,000,000,000` wei) with `0` quota spent.
   - Account A requesting `gasLimit = 400000` (> 300k cap) was reproducibly blocked in preflight (`BLOCK_INVALID_TX` / `GasLimitTooHigh`) before broadcast.
3. **Target Revert Burn vs Direct Self-Paid `willPay` (`B2`, `B2b`):**
   - Sponsored `0x53` `ReferenceApp.run(0)` passed `willPay` (`Approved`) then reverted in the target call. `pharos-sponsor-guard` flagged this pre-broadcast as `BLOCK_APP_REVERT`. Bypassing the guard once proved on-chain that `status = 0x0` still retained `QuotaReserved`, debited **Account A's sponsor budget by `1,200,000,000,000,000` wei**, and charged **0 gas** to Account A's ordinary balance.
   - Calling `ChallengeSponsor.willPay` directly via a self-paid `0x02` transaction charged **Account A's ordinary balance** (`senderDelta == totalFeeWei`) and left Account A's sponsor budget **100% untouched** (`budgetDelta == 0`).
4. **Account B Control Transaction (`CTRL-B-Clean-Success`):**
   - Account B's clean `ReferenceApp.run(1)` passed preflight (`ALLOW`) with tight `+20%` gas sizing (`gasLimit = 49,383`), executed with `status = 0x1`, charged **0 gas** to Account B's ordinary balance, and proved Account B's independent quota remained completely unaffected.
