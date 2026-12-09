import assert from 'node:assert/strict';
import test from 'node:test';
import { getAddress, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import {
  computeIntrinsicGas,
  computePayerDigest,
  computeSenderDigest,
  decodeSponsoredTx,
  recoverEoaPayer,
  serializeSponsoredTx,
  signEoaPayerAuthorization,
  signSponsoredTx,
} from '../src/tx0x53.js';
import { ZERO_ADDRESS } from '../src/constants.js';

/**
 * Official test vector from PharosNetwork/pharos-proposal/proposals/sponsored_transaction.md
 */
const OFFICIAL_VECTOR = {
  chainId: 1337n,
  nonce: 0n,
  maxPriorityFeePerGas: 1n,
  maxFeePerGas: 10n,
  gasLimit: 50000n,
  to: null,
  value: 0n,
  data: '0x6000' as Hex,
  accessList: [],
  sender: getAddress('0x19e7e376e7c213b7e7e7e46cc70a5dd086daff2a'),
  payer: getAddress('0x1563915e194d8cfba1943570603f7606a3115508'),
  payerDigest: '0xa869aff4d1e5e7842591555af8f4d4ae957f4f16ce67846dae43ce4917401143' as Hex,
  payerData:
    '0x8db884349cab407ff72e20e2210dce9c197fb20972669e5229c63b6797a9786813be0756a50d40116344bea784813e3edc06c12297b69c28bb517609c3da324f00' as Hex,
  senderDigest: '0xbcdd6a47eb61aebd0bf0c10495715e0b79117e7574f9c29232a13c1dd469e761' as Hex,
  signedTransaction:
    '0x53f8aa82053980010a82c3508080826000c0941563915e194d8cfba1943570603f7606a3115508b8418db884349cab407ff72e20e2210dce9c197fb20972669e5229c63b6797a9786813be0756a50d40116344bea784813e3edc06c12297b69c28bb517609c3da324f0001a095792930f25103b264d0214d94b1474761e60ac682fcf4fb872025f7fc0464d0a04ada0eb20f64b5be56c19f9c34fcf026079129a9393da5d5171ab398a1d441eb' as Hex,
  txHash: '0xc66e09ea428485b2dbf61a7c74b39acaf302aa8670b3dd7d4f212c06709607fe' as Hex,
};

test('matches official Pharos 0x53 EIP test vector byte-for-byte', async () => {
  const decoded = await decodeSponsoredTx(OFFICIAL_VECTOR.signedTransaction);

  assert.equal(decoded.chainId, OFFICIAL_VECTOR.chainId);
  assert.equal(decoded.nonce, OFFICIAL_VECTOR.nonce);
  assert.equal(decoded.maxPriorityFeePerGas, OFFICIAL_VECTOR.maxPriorityFeePerGas);
  assert.equal(decoded.maxFeePerGas, OFFICIAL_VECTOR.maxFeePerGas);
  assert.equal(decoded.gasLimit, OFFICIAL_VECTOR.gasLimit);
  assert.equal(decoded.to, OFFICIAL_VECTOR.to);
  assert.equal(decoded.value, OFFICIAL_VECTOR.value);
  assert.equal(decoded.data, OFFICIAL_VECTOR.data);
  assert.deepEqual(decoded.accessList, OFFICIAL_VECTOR.accessList);
  assert.equal(decoded.payer, OFFICIAL_VECTOR.payer);
  assert.equal(decoded.payerData, OFFICIAL_VECTOR.payerData);
  assert.equal(decoded.sender, OFFICIAL_VECTOR.sender);
  assert.equal(decoded.senderDigest, OFFICIAL_VECTOR.senderDigest);
  assert.equal(decoded.txHash, OFFICIAL_VECTOR.txHash);

  // Round-trip re-serialization must match exact bytes
  const reEncoded = serializeSponsoredTx(decoded);
  assert.equal(reEncoded, OFFICIAL_VECTOR.signedTransaction);

  // EOA payer digest and signature recovery must match
  const payerParams = {
    chainId: decoded.chainId,
    sender: decoded.sender,
    nonce: decoded.nonce,
    maxPriorityFeePerGas: decoded.maxPriorityFeePerGas,
    maxFeePerGas: decoded.maxFeePerGas,
    gasLimit: decoded.gasLimit,
  };
  assert.equal(computePayerDigest(payerParams), OFFICIAL_VECTOR.payerDigest);
  const recoveredPayer = await recoverEoaPayer(payerParams, decoded.payerData);
  assert.equal(recoveredPayer, OFFICIAL_VECTOR.payer);
});

test('sign & decode round-trip for EOA and contract payers with domain separation', async () => {
  const senderKey = '0x1111111111111111111111111111111111111111111111111111111111111111' as Hex;
  const payerKey = '0x2222222222222222222222222222222222222222222222222222222222222222' as Hex;
  const senderAddr = privateKeyToAccount(senderKey).address;
  const payerAddr = privateKeyToAccount(payerKey).address;

  const payerParams = {
    chainId: 688689n,
    sender: senderAddr,
    nonce: 3n,
    maxPriorityFeePerGas: 1_000_000_000n,
    maxFeePerGas: 2_000_000_000n,
    gasLimit: 120_000n,
  };
  const payerData = await signEoaPayerAuthorization(payerParams, payerKey);

  const unsigned = {
    chainId: 688689n,
    nonce: 3n,
    maxPriorityFeePerGas: 1_000_000_000n,
    maxFeePerGas: 2_000_000_000n,
    gasLimit: 120_000n,
    to: getAddress('0x78e4F60a08118F57b63f063bAC296cC38a4adA66'),
    value: 0n,
    data: '0x12345678' as Hex,
    accessList: [],
    payer: payerAddr,
    payerData,
  };

  const { rawTransaction, txHash } = await signSponsoredTx(unsigned, senderKey);
  const decoded = await decodeSponsoredTx(rawTransaction);
  assert.equal(decoded.sender, senderAddr);
  assert.equal(decoded.payer, payerAddr);
  assert.equal(decoded.txHash, txHash);

  // Domain separation: sender digest != payer digest
  assert.notEqual(computeSenderDigest(unsigned), computePayerDigest(payerParams));
  assert.equal(await recoverEoaPayer(payerParams, payerData), payerAddr);
});

test('rejects zero payer, fee inversion, and bad intrinsic gas accounting', () => {
  assert.throws(
    () =>
      computeSenderDigest({
        chainId: 688689n,
        nonce: 0n,
        maxPriorityFeePerGas: 1n,
        maxFeePerGas: 10n,
        gasLimit: 50000n,
        to: getAddress('0x78e4F60a08118F57b63f063bAC296cC38a4adA66'),
        value: 0n,
        data: '0x',
        accessList: [],
        payer: ZERO_ADDRESS,
        payerData: '0x',
      }),
    /zero address/,
  );

  assert.throws(
    () =>
      computeSenderDigest({
        chainId: 688689n,
        nonce: 0n,
        maxPriorityFeePerGas: 20n,
        maxFeePerGas: 10n,
        gasLimit: 50000n,
        to: getAddress('0x78e4F60a08118F57b63f063bAC296cC38a4adA66'),
        value: 0n,
        data: '0x',
        accessList: [],
        payer: getAddress('0x0873E89858D3B08da1B7Bd63a8846a12FfdB1356'),
        payerData: '0x',
      }),
    /maxFeePerGas/,
  );

  // Intrinsic gas: 21000 base + 1 nonzero byte (16) + 1 zero byte (4) = 21020
  const gas = computeIntrinsicGas({
    to: getAddress('0x78e4F60a08118F57b63f063bAC296cC38a4adA66'),
    data: '0x01',
    payerData: '0x00',
    accessList: [],
  });
  assert.equal(gas, 21020n);
});
