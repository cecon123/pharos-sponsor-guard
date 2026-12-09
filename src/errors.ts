/**
 * Pharos Atlantic v0.19.0 pre-inclusion RPC error diagnostics & remediation map.
 */

export type PharosRpcErrorCode =
  | 'TX_TYPE_NOT_SUPPORT'
  | 'TX_GAS_PAYER_AUTH_NULL'
  | 'TX_SPONSOR_BELOW_WATER_LEVEL'
  | 'TX_SPONSOR_GASPRICE_TOO_HIGH'
  | 'TX_SPONSOR_WITHDRAW_PENDING'
  | 'TX_DECODE_FAILED'
  | 'UNKNOWN_RPC_ERROR';

export interface DecodedPharosError {
  code: PharosRpcErrorCode;
  numericCode: number | null;
  category: 'PRE_INCLUSION_PROTOCOL_ERROR' | 'ENCODING_ERROR' | 'UNKNOWN';
  isSponsorPolicyDecision: false;
  consumesNonce: false;
  chargesGas: false;
  summary: string;
  remediation: string;
  rawMessage: string;
}

const KNOWN_ERRORS: Array<{
  code: PharosRpcErrorCode;
  numericCode: number | null;
  category: 'PRE_INCLUSION_PROTOCOL_ERROR' | 'ENCODING_ERROR';
  patterns: RegExp[];
  summary: string;
  remediation: string;
}> = [
  {
    code: 'TX_TYPE_NOT_SUPPORT',
    numericCode: null,
    category: 'PRE_INCLUSION_PROTOCOL_ERROR',
    patterns: [/TX_TYPE_NOT_SUPPORT/i, /transaction type not supported/i],
    summary: 'Sponsored transaction type 0x53 is not enabled on this RPC / chain.',
    remediation: 'Verify you are connected to Pharos Atlantic Testnet v0.19.0+ (chainId 688689).',
  },
  {
    code: 'TX_GAS_PAYER_AUTH_NULL',
    numericCode: 104,
    category: 'PRE_INCLUSION_PROTOCOL_ERROR',
    patterns: [/TX_GAS_PAYER_AUTH_NULL/i, /\bcode[:=\s]+104\b/i],
    summary: 'Zero-address payer, or 65-byte EOA payer_data signature failed recovery.',
    remediation:
      'Ensure payer is non-zero. For EOA payers on Atlantic v0.19.0, sign the 9-field digest (including to, value, data) AFTER finalizing gasLimit.',
  },
  {
    code: 'TX_SPONSOR_BELOW_WATER_LEVEL',
    numericCode: 159,
    category: 'PRE_INCLUSION_PROTOCOL_ERROR',
    patterns: [/TX_SPONSOR_BELOW_WATER_LEVEL/i, /below water level/i, /\bcode[:=\s]+159\b/i],
    summary: "Payer's SponsorRegistry locked balance is below required water level W = M * G * P.",
    remediation:
      'Top up via SponsorRegistry.lockFor(payer) or lower maxGasPriceOf(payer). Note top-ups take effect starting next block.',
  },
  {
    code: 'TX_SPONSOR_GASPRICE_TOO_HIGH',
    numericCode: 160,
    category: 'PRE_INCLUSION_PROTOCOL_ERROR',
    patterns: [/TX_SPONSOR_GASPRICE_TOO_HIGH/i, /gasprice.*too high/i, /exceeds.*maxGasPrice/i, /\bcode[:=\s]+160\b/i],
    summary: "Transaction maxFeePerGas exceeds the payer's SponsorRegistry maxGasPriceOf(payer) cap.",
    remediation:
      'Lower tx.maxFeePerGas to <= maxGasPriceOf(payer) (check via `inspect-sponsor`), or raise payer cap + locked balance.',
  },
  {
    code: 'TX_SPONSOR_WITHDRAW_PENDING',
    numericCode: 161,
    category: 'PRE_INCLUSION_PROTOCOL_ERROR',
    patterns: [/TX_SPONSOR_WITHDRAW_PENDING/i, /withdraw.*pending/i, /\bcode[:=\s]+161\b/i],
    summary: 'Payer has an active exit request in SponsorRegistry (withdrawalOf(payer).amount > 0).',
    remediation: 'Sponsorship is halted while an exit is pending; choose another active sponsor or complete/re-lock after exit.',
  },
  {
    code: 'TX_DECODE_FAILED',
    numericCode: null,
    category: 'ENCODING_ERROR',
    patterns: [/TX_DECODE_FAILED/i, /rlp:.*leading zero/i, /invalid rlp/i],
    summary: 'Non-canonical 0x53 RLP encoding (most commonly leading zero bytes in r or s, or wrong field count).',
    remediation:
      'Strip leading zero bytes from envelope yParity/r/s RLP scalars (0 -> 0x) while keeping EOA payer_data fixed at 65 bytes.',
  },
];

export function extractErrorMessage(err: unknown): string {
  if (typeof err === 'string') return err;
  if (err && typeof err === 'object') {
    const e = err as Record<string, unknown>;
    const parts: string[] = [];
    if (typeof e.details === 'string') parts.push(e.details);
    if (typeof e.shortMessage === 'string') parts.push(e.shortMessage);
    if (typeof e.message === 'string') parts.push(e.message);
    if (e.cause && typeof e.cause === 'object') {
      const c = e.cause as Record<string, unknown>;
      if (typeof c.details === 'string') parts.push(c.details);
      if (typeof c.message === 'string') parts.push(c.message);
    }
    if (e.error && typeof e.error === 'object') {
      const inner = e.error as Record<string, unknown>;
      if (typeof inner.message === 'string') parts.push(inner.message);
      if (typeof inner.code === 'number') parts.push(`code=${inner.code}`);
    }
    if (parts.length > 0) return parts.join(' | ');
  }
  return String(err);
}

/**
 * Classifies any Pharos Atlantic RPC pre-inclusion rejection into a structured diagnostic
 * with actionable remediation. Pre-inclusion rejections are NOT sponsor policy decisions,
 * do NOT consume sender nonce, and charge 0 gas.
 */
export function decodePharosRpcError(err: unknown): DecodedPharosError {
  const rawMessage = extractErrorMessage(err);
  for (const entry of KNOWN_ERRORS) {
    if (entry.patterns.some((p) => p.test(rawMessage))) {
      return {
        code: entry.code,
        numericCode: entry.numericCode,
        category: entry.category,
        isSponsorPolicyDecision: false,
        consumesNonce: false,
        chargesGas: false,
        summary: entry.summary,
        remediation: entry.remediation,
        rawMessage,
      };
    }
  }
  return {
    code: 'UNKNOWN_RPC_ERROR',
    numericCode: null,
    category: 'UNKNOWN',
    isSponsorPolicyDecision: false,
    consumesNonce: false,
    chargesGas: false,
    summary: 'Transaction was rejected by the RPC before block inclusion.',
    remediation: 'Inspect rawMessage and run `preflight` to identify invalid fields, nonce mismatch, or vault limits.',
    rawMessage,
  };
}
