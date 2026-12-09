# Submission Proof — pharos-sponsor-guard (Track 2)

- **Network:** Pharos Atlantic Testnet v0.19.0 (Chain ID `688689`)
- **ChallengeSponsor:** [`0xfa219F1493D5ee63cEbC266327E40F0A299D431B`](https://atlantic.pharosscan.xyz/address/0xfa219F1493D5ee63cEbC266327E40F0A299D431B)
- **ReferenceApp:** [`0x8C8bd92385A2945b1C9Dc3e6E33b4b24E09c0983`](https://atlantic.pharosscan.xyz/address/0x8C8bd92385A2945b1C9Dc3e6E33b4b24E09c0983)
- **SponsorRegistry:** [`0x6971878d08a820dcd2ac83a879752788ade4f6c5`](https://atlantic.pharosscan.xyz/address/0x6971878d08a820dcd2ac83a879752788ade4f6c5)
- **Snapshot Blocks:** Initial `#34260308` → Final `#34260344`

## 1. Account & Quota Snapshots (Before → After)

| Role | Address | Balance Before (PROS) | Balance After (PROS) | Budget Before (PROS) | Budget After (PROS) | Budget Spent (wei) |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| **A** | `0xe2B8CC0CD200092138a538a3CCaca8D5777BEE45` | 0.019979 | 0.019951017 | 0.02 | 0.0188 | 1200000000000000 |
| **B** | `0x436D32E67d9C83EE46cb08b14e85d0802D4Fc933` | 0.019979 | 0.019979 | 0.01 | 0.00950617 | 493830000000000 |
| **C** | `0x149B3f4b5F15DD1423E262b3AF2eE12bD677e788` | 0.019979 | 0.019950032 | 0 | 0 | 0 |

## 2. Confirmed On-Chain Boundary & Control Transactions

| Case | Tx Hash | Block / Idx | Outcome | Fee Payer | Gas Used | Total Fee (wei) | Sender Delta (wei) | Sponsor Budget Delta (wei) | Verified |
| --- | --- | --- | --- | --- | ---: | ---: | ---: | ---: | --- |
| B1a-C-Spoof-Identity | `0xa546f74f...4fb5ee` | 34260320 / #0 | `SPONSOR_DECLINED_ONCHAIN` | sender_balance | 28968 | 28968000000000 | 28968000000000 | 0 | PASS |
| B1b-A-Wrong-Selector | `0x66e8e93b...7b2b5a` | 34260327 / #0 | `SPONSOR_DECLINED_ONCHAIN` | sender_balance | 27983 | 27983000000000 | 27983000000000 | 0 | PASS |
| B2-A-Target-Revert | `0x89910b06...006123` | 34260336 / #0 | `SPONSORED_TARGET_REVERT` | sponsor_vault | 34233 | 34233000000000 | 0 | 1200000000000000 | PASS |
| CTRL-B-Clean-Success | `0x63e0e719...cbf215` | 34260342 / #0 | `SPONSORED_SUCCESS` | sponsor_vault | 34266 | 34266000000000 | 0 | 493830000000000 | PASS |

### Explorer Links
- **B1a-C-Spoof-Identity** (`SPONSOR_DECLINED_ONCHAIN`): [0xa546f74f7f840e9e5dc54d1c9186495cf60428e978cb2b555eb36273934fb5ee](https://atlantic.pharosscan.xyz/tx/0xa546f74f7f840e9e5dc54d1c9186495cf60428e978cb2b555eb36273934fb5ee)
- **B1b-A-Wrong-Selector** (`SPONSOR_DECLINED_ONCHAIN`): [0x66e8e93b481352c35e26e86b7e8635c2cd9d0cf4931eb15169e27136787b2b5a](https://atlantic.pharosscan.xyz/tx/0x66e8e93b481352c35e26e86b7e8635c2cd9d0cf4931eb15169e27136787b2b5a)
- **B2-A-Target-Revert** (`SPONSORED_TARGET_REVERT`): [0x89910b0699c4863eccabc13fc52750b32bed6474bed1315108cd6c377d006123](https://atlantic.pharosscan.xyz/tx/0x89910b0699c4863eccabc13fc52750b32bed6474bed1315108cd6c377d006123)
- **CTRL-B-Clean-Success** (`SPONSORED_SUCCESS`): [0x63e0e71940f0d3e536a262cc591cdb1f5862c871a7c691b80020aa5816cbf215](https://atlantic.pharosscan.xyz/tx/0x63e0e71940f0d3e536a262cc591cdb1f5862c871a7c691b80020aa5816cbf215)

## 3. Preflight Guard Decisions (All 5 Cases)

| Case | Verdict | `willPay` | `checkPayment` | Body Reverts | Est. Gas |
| --- | --- | --- | --- | --- | ---: |
| B1a-C-Spoof-Identity | `BLOCK_POLICY_REJECT` | false | InsufficientBudget | false | n/a |
| B1b-A-Wrong-Selector | `BLOCK_POLICY_REJECT` | false | WrongSelector | false | n/a |
| B1c-A-GasCap-Preflight | `BLOCK_INVALID_TX` | false | GasLimitTooHigh | false | n/a |
| B2-A-Target-Revert | `BLOCK_APP_REVERT` | true | Approved | true | n/a |
| CTRL-B-Clean-Success | `ALLOW` | true | Approved | false | 41152 |

## 4. Fee-Attribution Write-Up

1. **Identity & Call Isolation (`B1a`, `B1b`, `B1c`):**
   - When Account C submitted `run(1)` with Account A encoded in `payerData`, `ChallengeSponsor.willPay` evaluated `msg.sender` (Account C, budget `0`) and declined (`InsufficientBudget`). On Atlantic v0.19.0, the declined `0x53` transaction landed with `status = 0x0`, rolled back `willPay` writes, and charged gas directly to **Account C** (`senderDelta == totalFeeWei`), while Account A and B budgets remained unchanged.
   - When Account A called disallowed selector `ReferenceApp.ping()`, `ChallengeSponsor` declined (`WrongSelector`). Account A paid gas from its ordinary balance and its sponsor budget remained intact.
   - When Account A requested `gasLimit = 400000` (above `maxGasLimitPerTx = 300000`), `pharos-sponsor-guard` blocked it pre-broadcast (`BLOCK_INVALID_TX` / `GasLimitTooHigh`), saving both a nonce and sender gas.
2. **Application Revert Quota Burn (`B2`):**
   - `ReferenceApp.run(0)` passes `ChallengeSponsor.willPay` (`Approved`) but reverts inside the target call. `pharos-sponsor-guard` flagged this pre-broadcast as `BLOCK_APP_REVERT`.
   - To prove the underlying protocol behavior on-chain, we bypassed the guard once: the transaction landed with `status = 0x0`, **retained `ChallengeSponsor.QuotaReserved` in the receipt**, debited Account A's `remainingBudgetWei` by `gasLimit × maxFeePerGas`, and charged **0 gas** to Account A's ordinary balance (`senderDelta == 0`).
3. **Control Transaction (`CTRL-B-Clean-Success`):**
   - Account B's clean `ReferenceApp.run(1)` passed preflight (`ALLOW`) with tight `+20%` gas sizing (`eth_estimateGas` with `payer`), executed with `status = 0x1`, debited **0 gas** from Account B's ordinary balance, and proved Account B's quota was completely unaffected by all boundary tests.
