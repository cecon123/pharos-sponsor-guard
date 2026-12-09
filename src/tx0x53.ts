import {
  concatHex,
  fromRlp,
  getAddress,
  hexToBigInt,
  hexToBytes,
  isAddress,
  isHex,
  keccak256,
  padHex,
  recoverAddress,
  size,
  sliceHex,
  toHex,
  toRlp,
  type Address,
  type Hex,
} from 'viem';
import { sign } from 'viem/accounts';
import {
  MAX_UINT256,
  MAX_UINT64,
  PAYER_AUTHORIZATION_MAGIC_HEX,
  SECP256K1_HALF_N,
  SECP256K1_N,
  SPONSORED_TX_TYPE_HEX,
  ZERO_ADDRESS,
} from './constants.js';

type RlpInput = Hex | readonly RlpInput[];

export interface AccessListEntry {
  address: Address;
  storageKeys: Hex[];
}

export interface SponsoredTxUnsigned {
  chainId: bigint;
  nonce: bigint;
  maxPriorityFeePerGas: bigint;
  maxFeePerGas: bigint;
  gasLimit: bigint;
  /** Target 20-byte address, or null for contract creation. */
  to: Address | null;
  value: bigint;
  data: Hex;
  accessList: AccessListEntry[];
  payer: Address;
  payerData: Hex;
}

export interface SponsoredTxSigned extends SponsoredTxUnsigned {
  yParity: 0 | 1;
  r: bigint;
  s: bigint;
}

export interface DecodedSponsoredTx extends SponsoredTxSigned {
  txHash: Hex;
  senderDigest: Hex;
  sender: Address;
}

/**
 * EOA payer authorization parameters.
 * - Atlantic v0.19.0 (`v0.19`, default) hashes 9 fields including `to`, `value`, `data`.
 * - Draft EIP (`eip-draft`) hashes 6 fields excluding `to`, `value`, `data`.
 */
export type PayerDigestMode = 'v0.19' | 'eip-draft';

export interface PayerAuthParams {
  chainId: bigint;
  sender: Address;
  nonce: bigint;
  maxPriorityFeePerGas: bigint;
  maxFeePerGas: bigint;
  gasLimit: bigint;
  /** Required in Atlantic v0.19.0 mode (null for contract creation). */
  to?: Address | null;
  /** Required in Atlantic v0.19.0 mode (defaults to 0n). */
  value?: bigint;
  /** Required in Atlantic v0.19.0 mode (defaults to '0x'). */
  data?: Hex;
}

/** Canonical minimal RLP scalar encoding for non-negative bigints (0n -> '0x', no leading zeros). */
function encodeRlpUint(value: bigint, max: bigint, label: string): Hex {
  if (value < 0n || value > max) {
    throw new RangeError(`${label} out of bounds: ${value.toString()}`);
  }
  if (value === 0n) return '0x';
  return toHex(value);
}

function decodeRlpUint(raw: Hex, max: bigint, label: string): bigint {
  if (raw === '0x') return 0n;
  if (raw.length > 4 && raw.startsWith('0x00')) {
    throw new Error(`${label} has non-canonical leading zero byte`);
  }
  const value = hexToBigInt(raw);
  if (value > max) {
    throw new RangeError(`${label} exceeds maximum bound: ${value.toString()}`);
  }
  return value;
}

function encodeAccessList(list: AccessListEntry[]): RlpInput[] {
  return list.map((entry) => [
    getAddress(entry.address).toLowerCase() as Hex,
    entry.storageKeys.map((k) => {
      if (!isHex(k) || size(k) !== 32) {
        throw new Error(`Invalid storage key in accessList: ${k}`);
      }
      return k.toLowerCase() as Hex;
    }),
  ]);
}

function decodeAccessList(raw: unknown): AccessListEntry[] {
  if (!Array.isArray(raw)) {
    throw new Error('Invalid accessList: expected RLP list');
  }
  return raw.map((item, idx) => {
    if (!Array.isArray(item) || item.length !== 2) {
      throw new Error(`Invalid accessList entry at index ${idx}`);
    }
    const [addrRaw, keysRaw] = item;
    if (typeof addrRaw !== 'string' || !isAddress(addrRaw) || size(addrRaw as Hex) !== 20) {
      throw new Error(`Invalid accessList address at index ${idx}`);
    }
    if (!Array.isArray(keysRaw)) {
      throw new Error(`Invalid accessList storageKeys at index ${idx}`);
    }
    const storageKeys = keysRaw.map((k) => {
      if (typeof k !== 'string' || !isHex(k) || size(k) !== 32) {
        throw new Error(`Invalid storageKey at accessList[${idx}]`);
      }
      return k as Hex;
    });
    return { address: getAddress(addrRaw), storageKeys };
  });
}

export function assertValidUnsignedTx(tx: SponsoredTxUnsigned): void {
  if (tx.chainId < 0n || tx.chainId > MAX_UINT64) {
    throw new RangeError(`chainId must fit uint64: ${tx.chainId}`);
  }
  if (tx.nonce < 0n || tx.nonce > MAX_UINT64) {
    throw new RangeError(`nonce must fit uint64: ${tx.nonce}`);
  }
  if (tx.maxPriorityFeePerGas < 0n || tx.maxPriorityFeePerGas > MAX_UINT64) {
    throw new RangeError(`maxPriorityFeePerGas must fit uint64: ${tx.maxPriorityFeePerGas}`);
  }
  if (tx.maxFeePerGas < 0n || tx.maxFeePerGas > MAX_UINT64) {
    throw new RangeError(`maxFeePerGas must fit uint64: ${tx.maxFeePerGas}`);
  }
  if (tx.gasLimit < 0n || tx.gasLimit > MAX_UINT64) {
    throw new RangeError(`gasLimit must fit uint64: ${tx.gasLimit}`);
  }
  if (tx.maxFeePerGas < tx.maxPriorityFeePerGas) {
    throw new Error(
      `maxFeePerGas (${tx.maxFeePerGas}) must be >= maxPriorityFeePerGas (${tx.maxPriorityFeePerGas})`,
    );
  }
  if (tx.value < 0n || tx.value > MAX_UINT256) {
    throw new RangeError(`value must fit uint256: ${tx.value}`);
  }
  if (tx.to !== null && (!isAddress(tx.to) || size(tx.to) !== 20)) {
    throw new Error(`Invalid 'to' address: ${tx.to}`);
  }
  if (!isAddress(tx.payer) || size(tx.payer) !== 20) {
    throw new Error(`Invalid 'payer' address: ${tx.payer}`);
  }
  if (getAddress(tx.payer) === ZERO_ADDRESS) {
    throw new Error('payer MUST NOT be the zero address');
  }
  if (!isHex(tx.data)) {
    throw new Error('data must be valid hex');
  }
  if (!isHex(tx.payerData)) {
    throw new Error('payerData must be valid hex');
  }
}

export function assertValidEcdsaSignature(yParity: number, r: bigint, s: bigint, label: string): void {
  if (yParity !== 0 && yParity !== 1) {
    throw new Error(`${label} yParity must be 0 or 1, got ${yParity}`);
  }
  if (r <= 0n || r >= SECP256K1_N) {
    throw new Error(`${label} r out of secp256k1 range`);
  }
  if (s <= 0n || s > SECP256K1_HALF_N) {
    throw new Error(`${label} s violates EIP-2 low-s constraint (0 < s <= n/2)`);
  }
}

/**
 * Computes sender_digest = keccak256(0x53 || rlp([
 *   chain_id, nonce, max_priority_fee_per_gas, max_fee_per_gas, gas_limit,
 *   to, value, data, access_list, payer, payer_data
 * ]))
 */
export function computeSenderDigest(tx: SponsoredTxUnsigned): Hex {
  assertValidUnsignedTx(tx);
  const fields: RlpInput[] = [
    encodeRlpUint(tx.chainId, MAX_UINT64, 'chainId'),
    encodeRlpUint(tx.nonce, MAX_UINT64, 'nonce'),
    encodeRlpUint(tx.maxPriorityFeePerGas, MAX_UINT64, 'maxPriorityFeePerGas'),
    encodeRlpUint(tx.maxFeePerGas, MAX_UINT64, 'maxFeePerGas'),
    encodeRlpUint(tx.gasLimit, MAX_UINT64, 'gasLimit'),
    tx.to ? (getAddress(tx.to).toLowerCase() as Hex) : '0x',
    encodeRlpUint(tx.value, MAX_UINT256, 'value'),
    tx.data,
    encodeAccessList(tx.accessList),
    getAddress(tx.payer).toLowerCase() as Hex,
    tx.payerData,
  ];
  return keccak256(concatHex([SPONSORED_TX_TYPE_HEX, toRlp(fields)]));
}

/**
 * Computes EOA payer_digest:
 * - mode='v0.19' (default, Atlantic Testnet v0.19.0):
 *     keccak256(0x53 || 0x00 || rlp([chain_id, sender, nonce, max_priority, max_fee, gas_limit, to, value, data]))
 * - mode='eip-draft' (Pharos proposal draft vector):
 *     keccak256(0x53 || 0x00 || rlp([chain_id, sender, nonce, max_priority, max_fee, gas_limit]))
 */
export function computePayerDigest(
  params: PayerAuthParams,
  mode: PayerDigestMode = 'v0.19',
): Hex {
  if (!isAddress(params.sender) || size(params.sender) !== 20) {
    throw new Error(`Invalid sender address: ${params.sender}`);
  }
  const fields: Hex[] = [
    encodeRlpUint(params.chainId, MAX_UINT64, 'chainId'),
    getAddress(params.sender).toLowerCase() as Hex,
    encodeRlpUint(params.nonce, MAX_UINT64, 'nonce'),
    encodeRlpUint(params.maxPriorityFeePerGas, MAX_UINT64, 'maxPriorityFeePerGas'),
    encodeRlpUint(params.maxFeePerGas, MAX_UINT64, 'maxFeePerGas'),
    encodeRlpUint(params.gasLimit, MAX_UINT64, 'gasLimit'),
  ];
  if (mode === 'v0.19') {
    const to = params.to ?? null;
    if (to !== null && (!isAddress(to) || size(to) !== 20)) {
      throw new Error(`Invalid 'to' address in EOA payer digest: ${to}`);
    }
    const value = params.value ?? 0n;
    const data = params.data ?? ('0x' as Hex);
    if (!isHex(data)) throw new Error('Invalid data hex in EOA payer digest');
    fields.push(
      to ? (getAddress(to).toLowerCase() as Hex) : '0x',
      encodeRlpUint(value, MAX_UINT256, 'value'),
      data,
    );
  }
  return keccak256(concatHex([SPONSORED_TX_TYPE_HEX, PAYER_AUTHORIZATION_MAGIC_HEX, toRlp(fields)]));
}

/**
 * Signs an EOA payer authorization, returning fixed 65-byte payer_data = r || s || y_parity.
 */
export async function signEoaPayerAuthorization(
  params: PayerAuthParams,
  payerPrivateKey: Hex,
  mode: PayerDigestMode = 'v0.19',
): Promise<Hex> {
  const digest = computePayerDigest(params, mode);
  const sig = await sign({ hash: digest, privateKey: payerPrivateKey });
  const r = hexToBigInt(sig.r);
  const s = hexToBigInt(sig.s);
  const yParity = sig.yParity as 0 | 1;
  assertValidEcdsaSignature(yParity, r, s, 'EOA payer');
  return concatHex([
    padHex(sig.r, { size: 32 }),
    padHex(sig.s, { size: 32 }),
    yParity === 0 ? '0x00' : '0x01',
  ]);
}

/**
 * Recovers the EOA payer address from a 65-byte payer_data (r || s || y_parity).
 */
export async function recoverEoaPayer(
  params: PayerAuthParams,
  payerData: Hex,
  mode: PayerDigestMode = 'v0.19',
): Promise<Address> {
  if (!isHex(payerData) || size(payerData) !== 65) {
    throw new Error(
      `EOA payer_data must be exactly 65 bytes, got ${isHex(payerData) ? size(payerData) : 'invalid'}`,
    );
  }
  const rHex = sliceHex(payerData, 0, 32);
  const sHex = sliceHex(payerData, 32, 64);
  const yByte = hexToBigInt(sliceHex(payerData, 64, 65));
  if (yByte !== 0n && yByte !== 1n) {
    throw new Error(`EOA payer_data y_parity must be 0x00 or 0x01, got ${yByte}`);
  }
  const r = hexToBigInt(rHex);
  const s = hexToBigInt(sHex);
  assertValidEcdsaSignature(Number(yByte), r, s, 'EOA payer');
  const digest = computePayerDigest(params, mode);
  const recovered = await recoverAddress({
    hash: digest,
    signature: { r: rHex, s: sHex, yParity: Number(yByte) },
  });
  return getAddress(recovered);
}

/**
 * Serializes a signed 14-field Pharos 0x53 sponsored transaction envelope.
 * Strips leading zeros from r/s/yParity per canonical RLP scalar rules (preventing TX_DECODE_FAILED).
 */
export function serializeSponsoredTx(tx: SponsoredTxSigned): Hex {
  assertValidUnsignedTx(tx);
  assertValidEcdsaSignature(tx.yParity, tx.r, tx.s, 'sender');
  const fields: RlpInput[] = [
    encodeRlpUint(tx.chainId, MAX_UINT64, 'chainId'),
    encodeRlpUint(tx.nonce, MAX_UINT64, 'nonce'),
    encodeRlpUint(tx.maxPriorityFeePerGas, MAX_UINT64, 'maxPriorityFeePerGas'),
    encodeRlpUint(tx.maxFeePerGas, MAX_UINT64, 'maxFeePerGas'),
    encodeRlpUint(tx.gasLimit, MAX_UINT64, 'gasLimit'),
    tx.to ? (getAddress(tx.to).toLowerCase() as Hex) : '0x',
    encodeRlpUint(tx.value, MAX_UINT256, 'value'),
    tx.data,
    encodeAccessList(tx.accessList),
    getAddress(tx.payer).toLowerCase() as Hex,
    tx.payerData,
    encodeRlpUint(BigInt(tx.yParity), 1n, 'yParity'),
    encodeRlpUint(tx.r, MAX_UINT256, 'r'),
    encodeRlpUint(tx.s, MAX_UINT256, 's'),
  ];
  return concatHex([SPONSORED_TX_TYPE_HEX, toRlp(fields)]);
}

/**
 * Signs a 0x53 sponsored transaction with the sender's private key.
 */
export async function signSponsoredTx(
  tx: SponsoredTxUnsigned,
  senderPrivateKey: Hex,
): Promise<{ rawTransaction: Hex; txHash: Hex; signed: SponsoredTxSigned }> {
  const digest = computeSenderDigest(tx);
  const sig = await sign({ hash: digest, privateKey: senderPrivateKey });
  const signed: SponsoredTxSigned = {
    ...tx,
    yParity: sig.yParity as 0 | 1,
    r: hexToBigInt(sig.r),
    s: hexToBigInt(sig.s),
  };
  const rawTransaction = serializeSponsoredTx(signed);
  return {
    rawTransaction,
    txHash: keccak256(rawTransaction),
    signed,
  };
}

/**
 * Decodes and validates a serialized 0x53 sponsored transaction, recovering sender & txHash.
 */
export async function decodeSponsoredTx(raw: Hex): Promise<DecodedSponsoredTx> {
  if (!isHex(raw) || size(raw) < 2) {
    throw new Error('Invalid raw transaction hex');
  }
  const typeByte = sliceHex(raw, 0, 1);
  if (typeByte.toLowerCase() !== SPONSORED_TX_TYPE_HEX) {
    throw new Error(`Expected tx type 0x53, got ${typeByte}`);
  }
  const decoded = fromRlp(sliceHex(raw, 1), 'hex');
  if (!Array.isArray(decoded) || decoded.length !== 14) {
    throw new Error(
      `0x53 sponsored tx payload must have exactly 14 RLP fields, got ${Array.isArray(decoded) ? decoded.length : typeof decoded}`,
    );
  }

  const [
    chainIdRaw,
    nonceRaw,
    maxPrioRaw,
    maxFeeRaw,
    gasLimitRaw,
    toRaw,
    valueRaw,
    dataRaw,
    accessListRaw,
    payerRaw,
    payerDataRaw,
    yParityRaw,
    rRaw,
    sRaw,
  ] = decoded;

  const expectHex = (val: unknown, label: string): Hex => {
    if (typeof val !== 'string' || !isHex(val)) {
      throw new Error(`Field ${label} must be an RLP byte string`);
    }
    return val;
  };

  const toHexVal = expectHex(toRaw, 'to');
  let to: Address | null = null;
  if (toHexVal !== '0x') {
    if (size(toHexVal) !== 20 || !isAddress(toHexVal)) {
      throw new Error(`Invalid 'to' field length or format: ${toHexVal}`);
    }
    to = getAddress(toHexVal);
  }

  const payerHexVal = expectHex(payerRaw, 'payer');
  if (size(payerHexVal) !== 20 || !isAddress(payerHexVal)) {
    throw new Error(`Invalid 'payer' field: must be 20 bytes, got ${payerHexVal}`);
  }
  const payer = getAddress(payerHexVal);

  const unsigned: SponsoredTxUnsigned = {
    chainId: decodeRlpUint(expectHex(chainIdRaw, 'chainId'), MAX_UINT64, 'chainId'),
    nonce: decodeRlpUint(expectHex(nonceRaw, 'nonce'), MAX_UINT64, 'nonce'),
    maxPriorityFeePerGas: decodeRlpUint(
      expectHex(maxPrioRaw, 'maxPriorityFeePerGas'),
      MAX_UINT64,
      'maxPriorityFeePerGas',
    ),
    maxFeePerGas: decodeRlpUint(expectHex(maxFeeRaw, 'maxFeePerGas'), MAX_UINT64, 'maxFeePerGas'),
    gasLimit: decodeRlpUint(expectHex(gasLimitRaw, 'gasLimit'), MAX_UINT64, 'gasLimit'),
    to,
    value: decodeRlpUint(expectHex(valueRaw, 'value'), MAX_UINT256, 'value'),
    data: expectHex(dataRaw, 'data'),
    accessList: decodeAccessList(accessListRaw),
    payer,
    payerData: expectHex(payerDataRaw, 'payerData'),
  };

  assertValidUnsignedTx(unsigned);

  const yParityBig = decodeRlpUint(expectHex(yParityRaw, 'yParity'), 1n, 'yParity');
  const yParity = Number(yParityBig) as 0 | 1;
  const r = decodeRlpUint(expectHex(rRaw, 'r'), MAX_UINT256, 'r');
  const s = decodeRlpUint(expectHex(sRaw, 's'), MAX_UINT256, 's');
  assertValidEcdsaSignature(yParity, r, s, 'sender');

  const senderDigest = computeSenderDigest(unsigned);
  const sender = getAddress(
    await recoverAddress({
      hash: senderDigest,
      signature: {
        r: padHex(toHex(r), { size: 32 }),
        s: padHex(toHex(s), { size: 32 }),
        yParity,
      },
    }),
  );

  return {
    ...unsigned,
    yParity,
    r,
    s,
    txHash: keccak256(raw),
    senderDigest,
    sender,
  };
}

/**
 * Computes intrinsic gas for a 0x53 sponsored tx (includes payerData at calldata byte rates).
 */
export function computeIntrinsicGas(
  tx: Pick<SponsoredTxUnsigned, 'to' | 'data' | 'payerData' | 'accessList'>,
): bigint {
  let gas = tx.to === null ? 53000n : 21000n;
  for (const hex of [tx.data, tx.payerData]) {
    const bytes = hexToBytes(hex);
    for (const b of bytes) {
      gas += b === 0 ? 4n : 16n;
    }
  }
  for (const entry of tx.accessList) {
    gas += 2400n + BigInt(entry.storageKeys.length) * 1900n;
  }
  return gas;
}
