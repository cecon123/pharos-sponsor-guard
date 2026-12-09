import assert from 'node:assert/strict';
import test from 'node:test';
import { getAddress } from 'viem';
import { ATLANTIC_SPONSORS, INTERFACE_IDS, MAX_UINT256 } from '../src/constants.js';
import { evaluateVaultWaterLevel } from '../src/monitor.js';
import { encodeWillPayCalldata } from '../src/preflight.js';

test('willPay(PaymentContext) calldata selector equals ISponsor ERC-165 interface ID 0x1e0cf379', () => {
  const calldata = encodeWillPayCalldata(
    getAddress('0x19e7e376e7c213b7e7e7e46cc70a5dd086daff2a'),
    {
      chainId: 688689n,
      nonce: 0n,
      maxPriorityFeePerGas: 1_000_000_000n,
      maxFeePerGas: 2_000_000_000n,
      gasLimit: 100_000n,
      to: ATLANTIC_SPONSORS.targetedSponsor,
      value: 0n,
      data: '0x',
      accessList: [],
      payer: ATLANTIC_SPONSORS.targetedSponsor,
      payerData: '0x',
    },
  );
  assert.equal(calldata.slice(0, 10), INTERFACE_IDS.sponsor);
});

test('evaluateVaultWaterLevel handles healthy, low-headroom, below-water-level, pending withdraw, and uint256 cap', () => {
  const healthy = evaluateVaultWaterLevel({
    maxTxPerBlock: 100n,
    maxGasPerTx: 1_000_000n,
    maxGasPrice: 2_000_000_000n,
    lockBalance: 500_000_000_000_000_000n, // 0.5 PHRS vs W=0.2 PHRS
  });
  assert.equal(healthy.status, 'HEALTHY');
  assert.equal(healthy.eligibleForSponsorship, true);
  assert.equal(healthy.waterLevelWei, 200_000_000_000_000_000n);

  const pending = evaluateVaultWaterLevel({
    maxTxPerBlock: 100n,
    maxGasPerTx: 1_000_000n,
    maxGasPrice: 2_000_000_000n,
    lockBalance: 500_000_000_000_000_000n,
    withdrawPendingAmount: 1n,
  });
  assert.equal(pending.status, 'WITHDRAW_PENDING');
  assert.equal(pending.eligibleForSponsorship, false);

  const below = evaluateVaultWaterLevel({
    maxTxPerBlock: 100n,
    maxGasPerTx: 1_000_000n,
    maxGasPrice: 2_000_000_000n,
    lockBalance: 100_000_000_000_000_000n,
  });
  assert.equal(below.status, 'BELOW_WATER_LEVEL');
  assert.equal(below.eligibleForSponsorship, false);

  // Overflow saturation: min(M * G * P, 2^256 - 1)
  const saturated = evaluateVaultWaterLevel({
    maxTxPerBlock: 1n << 100n,
    maxGasPerTx: 1n << 100n,
    maxGasPrice: 1n << 100n,
    lockBalance: MAX_UINT256,
  });
  assert.equal(saturated.waterLevelWei, MAX_UINT256);
  assert.equal(saturated.eligibleForSponsorship, true);
});
