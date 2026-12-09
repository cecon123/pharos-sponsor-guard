import assert from 'node:assert/strict';
import test from 'node:test';
import { encodeAbiParameters, keccak256, toBytes, type Hex } from 'viem';
import { analyzeSponsorBytecode } from '../src/auditor.js';
import { decodePharosRpcError } from '../src/errors.js';
import {
  decodeSponsorLogs,
  TOPIC_FAUCET_SPONSORED,
  TOPIC_TARGETED_SPONSORED,
} from '../src/attribution.js';
import { ATLANTIC_CONTRACTS } from '../src/constants.js';

test('bytecode analyzer skips PUSH immediates (no false positives) and detects willPay + hazards', () => {
  // PUSH4 0x1e0cf379 (willPay selector) | PUSH4 0x4243ff40 (immediate bytes matching TIMESTAMP/NUMBER/SELFDESTRUCT/BLOCKHASH — MUST BE IGNORED!) | STOP
  const cleanCode = '0x631e0cf379634243ff4000' as Hex;
  const clean = analyzeSponsorBytecode(cleanCode);
  assert.equal(clean.hasWillPaySelector, true);
  assert.equal(clean.hasSelfDestruct, false);
  assert.deepEqual(clean.nonDeterministicOpcodesFound, []);
  assert.equal(clean.isLikelyStateful, false);

  // PUSH4 0x1e0cf379 | TIMESTAMP (0x42) | NUMBER (0x43) | SSTORE (0x55) | SELFDESTRUCT (0xff)
  const riskyCode = '0x631e0cf379424355ff' as Hex;
  const risky = analyzeSponsorBytecode(riskyCode);
  assert.equal(risky.hasWillPaySelector, true);
  assert.equal(risky.hasSelfDestruct, true);
  assert.deepEqual(risky.nonDeterministicOpcodesFound, ['TIMESTAMP', 'NUMBER']);
  assert.equal(risky.opcodeCounts.SSTORE, 1);
  assert.equal(risky.isLikelyStateful, true);
});

test('decodePharosRpcError classifies all 6 Atlantic v0.19.0 pre-inclusion RPC errors', () => {
  assert.equal(
    decodePharosRpcError({ details: 'TX_SPONSOR_GASPRICE_TOO_HIGH' }).code,
    'TX_SPONSOR_GASPRICE_TOO_HIGH',
  );
  assert.equal(
    decodePharosRpcError('RPC error code: 159 TX_SPONSOR_BELOW_WATER_LEVEL').code,
    'TX_SPONSOR_BELOW_WATER_LEVEL',
  );
  assert.equal(
    decodePharosRpcError(new Error('TX_SPONSOR_WITHDRAW_PENDING')).code,
    'TX_SPONSOR_WITHDRAW_PENDING',
  );
  assert.equal(
    decodePharosRpcError({ error: { code: 104, message: 'TX_GAS_PAYER_AUTH_NULL' } }).code,
    'TX_GAS_PAYER_AUTH_NULL',
  );
  assert.equal(decodePharosRpcError('TX_DECODE_FAILED: leading zero').code, 'TX_DECODE_FAILED');
  assert.equal(decodePharosRpcError('TX_TYPE_NOT_SUPPORT').code, 'TX_TYPE_NOT_SUPPORT');

  const decoded = decodePharosRpcError('TX_SPONSOR_GASPRICE_TOO_HIGH');
  assert.equal(decoded.isSponsorPolicyDecision, false);
  assert.equal(decoded.consumesNonce, false);
  assert.equal(decoded.chargesGas, false);
});

test('decodeSponsorLogs decodes ChallengeSponsor, FaucetSponsor, and TargetedSponsor events', () => {
  const senderTopic = '0x000000000000000000000000436d32e67d9c83ee46cb08b14e85d0802d4fc933' as Hex;
  const quotaTopic = keccak256(toBytes('QuotaReserved(address,uint64,uint256,uint256)'));

  const logs = [
    {
      address: ATLANTIC_CONTRACTS.challengeSponsor,
      topics: [
        quotaTopic,
        senderTopic,
        '0x0000000000000000000000000000000000000000000000000000000000000001' as Hex,
      ],
      data: encodeAbiParameters([{ type: 'uint256' }, { type: 'uint256' }], [493830000000000n, 9506170000000000n]),
    },
    {
      address: ATLANTIC_CONTRACTS.faucetSponsor,
      topics: [
        TOPIC_FAUCET_SPONSORED,
        senderTopic,
        '0x0000000000000000000000000000000000000000000000000000000000000007' as Hex,
      ],
      data: encodeAbiParameters(
        [{ type: 'uint256' }, { type: 'uint256' }, { type: 'uint256' }],
        [1n, 500000000000000n, 9500000000000000n],
      ),
    },
    {
      address: ATLANTIC_CONTRACTS.targetedSponsor,
      topics: [
        TOPIC_TARGETED_SPONSORED,
        senderTopic,
        '0x0000000000000000000000008c8bd92385a2945b1c9dc3e6e33b4b24e09c0983' as Hex,
      ],
      data: encodeAbiParameters([{ type: 'uint256' }, { type: 'uint256' }], [1n, 100000n]),
    },
  ];

  const decoded = decodeSponsorLogs(logs);
  assert.equal(decoded.length, 3);
  assert.equal(decoded[0].kind, 'CHALLENGE_QUOTA_RESERVED');
  assert.equal(decoded[1].kind, 'FAUCET_SPONSOR_LOG');
  assert.equal(decoded[2].kind, 'TARGETED_SPONSOR_LOG');
});
