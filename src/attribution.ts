import {
  decodeAbiParameters,
  decodeEventLog,
  getAddress,
  type Address,
  type Hex,
  type PublicClient,
} from 'viem';
import { ChallengeSponsorAbi, SPONSORED_TX_TYPE_HEX } from './constants.js';

export const TOPIC_FAUCET_SPONSORED: Hex =
  '0x7aeb3a6fc5527c1e9210b99d13a68b8456610b8d2d24aa64cf8ae060a911f372';
export const TOPIC_TARGETED_SPONSORED: Hex =
  '0xb0cea34ae7776e233b4853d167b84e1b3c2cf280c406f3686b704fe85a9cf47b';

interface RawRpcTx {
  hash: Hex;
  type?: Hex;
  from: Address;
  to: Address | null;
  nonce: Hex;
  value: Hex;
  gas: Hex;
  gasPrice?: Hex;
  maxFeePerGas?: Hex;
  maxPriorityFeePerGas?: Hex;
  payer?: Address;
  payerData?: Hex;
  blockNumber?: Hex;
  transactionIndex?: Hex;
}

interface RawRpcReceipt {
  transactionHash: Hex;
  type?: Hex;
  status: Hex;
  blockNumber: Hex;
  transactionIndex: Hex;
  from: Address;
  to: Address | null;
  gasUsed: Hex;
  effectiveGasPrice: Hex;
  logs: Array<{ address: Address; topics: Hex[]; data: Hex }>;
}

interface RawRpcBlock {
  number: Hex;
  baseFeePerGas?: Hex;
}

export type DecodedSponsorLog =
  | {
      kind: 'CHALLENGE_QUOTA_RESERVED';
      payer: Address;
      sender: Address;
      nonce: bigint;
      reservedWei: bigint;
      remainingWei: bigint;
    }
  | {
      kind: 'FAUCET_SPONSOR_LOG';
      payer: Address;
      sender: Address | null;
      period: bigint | null;
      txCount: bigint;
      upfrontReservedWei: bigint;
      remainingAllowanceWei: bigint;
    }
  | {
      kind: 'TARGETED_SPONSOR_LOG';
      payer: Address;
      sender: Address | null;
      target: Address | null;
      mode: bigint | null;
      gasLimitLogged: bigint | null;
    };

export type AttributionOutcome =
  | 'SPONSORED_SUCCESS'
  | 'SPONSORED_TARGET_REVERT'
  | 'SPONSOR_DECLINED_ONCHAIN'
  | 'SPONSOR_WILLPAY_OOG'
  | 'SELF_PAID_SUCCESS'
  | 'SELF_PAID_REVERT';

export interface FeeAttributionRecord {
  label?: string;
  txHash: Hex;
  txType: Hex;
  isSponsored: boolean;
  blockNumber: bigint;
  transactionIndex: number;
  status: 'success' | 'reverted';
  outcome: AttributionOutcome;
  sender: Address;
  payer: Address | null;
  to: Address | null;
  valueWei: bigint;
  gasLimit: bigint;
  gasUsed: bigint;
  effectiveGasPriceWei: bigint;
  baseFeePerGasWei: bigint | null;
  totalFeeWei: bigint;
  priorityTipWei: bigint | null;
  baseFeeBurnedWei: bigint | null;
  attributedFeePayer: 'sponsor_vault' | 'sender_balance';
  sponsorLogs: DecodedSponsorLog[];
  quotaReservedEvent: {
    reservedWei: bigint;
    remainingWei: bigint;
  } | null;
  senderBalanceDeltaWei: bigint | null;
  expectedSenderDeltaWei: bigint;
  sponsorBudgetBeforeWei: bigint | null;
  sponsorBudgetAfterWei: bigint | null;
  sponsorBudgetDeltaWei: bigint | null;
  attributionVerified: boolean | null;
  notes: string;
}

export interface ReconcileInput {
  label?: string;
  txHash: Hex;
  payerOverride?: Address;
  senderBalanceBeforeWei?: bigint;
  senderBalanceAfterWei?: bigint;
  sponsorBudgetBeforeWei?: bigint;
  sponsorBudgetAfterWei?: bigint;
}

/**
 * Decodes policy approval logs emitted inside `willPay()` for all 3 official
 * Pharos Atlantic sponsors: ChallengeSponsor, FaucetSponsor, and TargetedSponsor.
 */
export function decodeSponsorLogs(
  logs: Array<{ address: Address; topics: Hex[]; data: Hex }>,
): DecodedSponsorLog[] {
  const out: DecodedSponsorLog[] = [];
  for (const log of logs) {
    const topic0 = log.topics[0]?.toLowerCase();
    if (!topic0) continue;

    // 1. ChallengeSponsor.QuotaReserved
    try {
      const decoded = decodeEventLog({
        abi: ChallengeSponsorAbi,
        data: log.data,
        topics: log.topics as [Hex, ...Hex[]],
      });
      if (decoded.eventName === 'QuotaReserved') {
        out.push({
          kind: 'CHALLENGE_QUOTA_RESERVED',
          payer: getAddress(log.address),
          sender: getAddress(decoded.args.sender),
          nonce: decoded.args.nonce,
          reservedWei: decoded.args.reservedWei,
          remainingWei: decoded.args.remainingWei,
        });
        continue;
      }
    } catch {
      // Fall through to raw topic matching
    }

    // 2. FaucetSponsor approval event
    if (topic0 === TOPIC_FAUCET_SPONSORED) {
      try {
        const sender = log.topics[1] ? getAddress(`0x${log.topics[1].slice(-40)}`) : null;
        const period = log.topics[2] ? BigInt(log.topics[2]) : null;
        const [txCount, upfrontReservedWei, remainingAllowanceWei] = decodeAbiParameters(
          [{ type: 'uint256' }, { type: 'uint256' }, { type: 'uint256' }],
          log.data,
        );
        out.push({
          kind: 'FAUCET_SPONSOR_LOG',
          payer: getAddress(log.address),
          sender,
          period,
          txCount,
          upfrontReservedWei,
          remainingAllowanceWei,
        });
      } catch {
        // Ignore malformed log
      }
      continue;
    }

    // 3. TargetedSponsor approval event
    if (topic0 === TOPIC_TARGETED_SPONSORED) {
      try {
        const sender = log.topics[1] ? getAddress(`0x${log.topics[1].slice(-40)}`) : null;
        const target = log.topics[2] ? getAddress(`0x${log.topics[2].slice(-40)}`) : null;
        let mode: bigint | null = null;
        let gasLimitLogged: bigint | null = null;
        if (log.data.length >= 130) {
          const [w0, w1] = decodeAbiParameters([{ type: 'uint256' }, { type: 'uint256' }], log.data);
          mode = w0;
          gasLimitLogged = w1;
        }
        out.push({
          kind: 'TARGETED_SPONSOR_LOG',
          payer: getAddress(log.address),
          sender,
          target,
          mode,
          gasLimitLogged,
        });
      } catch {
        // Ignore malformed log
      }
    }
  }
  return out;
}

/**
 * Fetches raw tx, receipt, and block header directly over JSON-RPC (avoiding viem's
 * EIP-2718 parser rejecting custom 0x53 envelopes) and reconciles exact fee attribution
 * under Pharos Atlantic v0.19.0 rules:
 *   - 0x53 status=0x1 -> SPONSORED_SUCCESS (sponsor pays gas, sender pays value only)
 *   - 0x53 status=0x0 + sponsor approval log / 0 sender gas -> SPONSORED_TARGET_REVERT (sponsor pays gas + quota burned)
 *   - 0x53 status=0x0 + gasUsed == gasLimit + no approval log -> SPONSOR_WILLPAY_OOG (willPay ran out of gas; sender pays)
 *   - 0x53 status=0x0 + no approval log -> SPONSOR_DECLINED_ONCHAIN (policy declined; sender pays gas, quota untouched)
 *   - 0x00/0x02 tx -> SELF_PAID_SUCCESS / SELF_PAID_REVERT (sender pays gas)
 */
export async function reconcileTransaction(
  client: PublicClient,
  input: ReconcileInput,
): Promise<FeeAttributionRecord> {
  const [rawTx, rawReceipt] = (await Promise.all([
    client.request({ method: 'eth_getTransactionByHash', params: [input.txHash] }),
    client.request({ method: 'eth_getTransactionReceipt', params: [input.txHash] }),
  ])) as [RawRpcTx | null, RawRpcReceipt | null];

  if (!rawTx) {
    throw new Error(`Transaction not found on RPC: ${input.txHash}`);
  }
  if (!rawReceipt) {
    throw new Error(`Transaction receipt not yet confirmed: ${input.txHash}`);
  }

  const rawBlock = (await client.request({
    method: 'eth_getBlockByNumber',
    params: [rawReceipt.blockNumber, false],
  })) as RawRpcBlock | null;

  const txType = (rawTx.type ?? rawReceipt.type ?? '0x0').toLowerCase() as Hex;
  const isSponsored = txType === SPONSORED_TX_TYPE_HEX;
  const status = BigInt(rawReceipt.status) === 1n ? 'success' : 'reverted';
  const sender = getAddress(rawTx.from);
  const to = rawTx.to ? getAddress(rawTx.to) : null;
  const payer = rawTx.payer
    ? getAddress(rawTx.payer)
    : input.payerOverride
      ? getAddress(input.payerOverride)
      : null;

  const valueWei = BigInt(rawTx.value);
  const gasLimit = BigInt(rawTx.gas);
  const gasUsed = BigInt(rawReceipt.gasUsed);
  const effectiveGasPriceWei = BigInt(rawReceipt.effectiveGasPrice);
  const totalFeeWei = gasUsed * effectiveGasPriceWei;

  const baseFeePerGasWei = rawBlock?.baseFeePerGas ? BigInt(rawBlock.baseFeePerGas) : null;
  let priorityTipWei: bigint | null = null;
  let baseFeeBurnedWei: bigint | null = null;
  if (baseFeePerGasWei !== null) {
    const priorityPerGas =
      effectiveGasPriceWei > baseFeePerGasWei ? effectiveGasPriceWei - baseFeePerGasWei : 0n;
    priorityTipWei = gasUsed * priorityPerGas;
    baseFeeBurnedWei = totalFeeWei - priorityTipWei;
  }

  const sponsorLogs = decodeSponsorLogs(rawReceipt.logs);
  const challengeLog = sponsorLogs.find((l) => l.kind === 'CHALLENGE_QUOTA_RESERVED');
  const quotaReservedEvent = challengeLog
    ? { reservedWei: challengeLog.reservedWei, remainingWei: challengeLog.remainingWei }
    : null;
  const hasSponsorLog =
    sponsorLogs.length > 0 ||
    (payer !== null && rawReceipt.logs.some((l) => getAddress(l.address) === payer));

  const senderBalanceDeltaWei =
    input.senderBalanceBeforeWei !== undefined && input.senderBalanceAfterWei !== undefined
      ? input.senderBalanceBeforeWei - input.senderBalanceAfterWei
      : null;

  const sponsorBudgetDeltaWei =
    input.sponsorBudgetBeforeWei !== undefined && input.sponsorBudgetAfterWei !== undefined
      ? input.sponsorBudgetBeforeWei - input.sponsorBudgetAfterWei
      : null;

  let outcome: AttributionOutcome;
  if (!isSponsored) {
    outcome = status === 'success' ? 'SELF_PAID_SUCCESS' : 'SELF_PAID_REVERT';
  } else if (status === 'success') {
    outcome = 'SPONSORED_SUCCESS';
  } else {
    const sponsorApproved =
      hasSponsorLog ||
      (sponsorBudgetDeltaWei !== null && sponsorBudgetDeltaWei > 0n) ||
      (senderBalanceDeltaWei !== null && senderBalanceDeltaWei === 0n && totalFeeWei > 0n);
    if (sponsorApproved) {
      outcome = 'SPONSORED_TARGET_REVERT';
    } else if (gasUsed === gasLimit) {
      outcome = 'SPONSOR_WILLPAY_OOG';
    } else {
      outcome = 'SPONSOR_DECLINED_ONCHAIN';
    }
  }

  const attributedFeePayer =
    outcome === 'SPONSORED_SUCCESS' || outcome === 'SPONSORED_TARGET_REVERT'
      ? 'sponsor_vault'
      : 'sender_balance';

  const expectedSenderDeltaWei =
    outcome === 'SPONSORED_SUCCESS'
      ? valueWei
      : outcome === 'SPONSORED_TARGET_REVERT'
        ? 0n
        : outcome === 'SELF_PAID_SUCCESS'
          ? valueWei + totalFeeWei
          : totalFeeWei;

  const attributionVerified =
    senderBalanceDeltaWei !== null ? senderBalanceDeltaWei === expectedSenderDeltaWei : null;

  const notesByOutcome: Record<AttributionOutcome, string> = {
    SPONSORED_SUCCESS:
      'Sponsored 0x53 succeeded: gas settled from SponsorRegistry vault; sender paid 0 gas.',
    SPONSORED_TARGET_REVERT:
      'Sponsored 0x53 approved by willPay then target reverted: willPay logs & quota reservation persisted; sponsor vault paid gas, sender paid 0 gas.',
    SPONSOR_DECLINED_ONCHAIN:
      'Sponsor willPay declined on Atlantic v0.19.0: tx included with status=0x0, willPay frame rolled back (quota untouched), and sender paid gas.',
    SPONSOR_WILLPAY_OOG:
      'willPay ran out of gas (gasUsed == gasLimit): treated as a decline on-chain; sender paid gas and quota was rolled back.',
    SELF_PAID_SUCCESS:
      'Self-paid transaction succeeded: gas deducted directly from sender ordinary balance.',
    SELF_PAID_REVERT:
      'Self-paid transaction reverted: gas deducted directly from sender ordinary balance.',
  };

  return {
    label: input.label,
    txHash: input.txHash,
    txType,
    isSponsored,
    blockNumber: BigInt(rawReceipt.blockNumber),
    transactionIndex: Number(BigInt(rawReceipt.transactionIndex)),
    status,
    outcome,
    sender,
    payer,
    to,
    valueWei,
    gasLimit,
    gasUsed,
    effectiveGasPriceWei,
    baseFeePerGasWei,
    totalFeeWei,
    priorityTipWei,
    baseFeeBurnedWei,
    attributedFeePayer,
    sponsorLogs,
    quotaReservedEvent,
    senderBalanceDeltaWei,
    expectedSenderDeltaWei,
    sponsorBudgetBeforeWei: input.sponsorBudgetBeforeWei ?? null,
    sponsorBudgetAfterWei: input.sponsorBudgetAfterWei ?? null,
    sponsorBudgetDeltaWei,
    attributionVerified,
    notes: notesByOutcome[outcome],
  };
}

export function formatAttributionMarkdown(records: FeeAttributionRecord[]): string {
  const header = [
    '| Case | Tx Hash | Type | Block / Idx | Outcome | Fee Payer | Gas Used | Total Fee (wei) | Sender Delta (wei) | Sponsor Budget Delta (wei) | Verified |',
    '| --- | --- | --- | --- | --- | --- | ---: | ---: | ---: | ---: | --- |',
  ];
  const rows = records.map((r) => {
    const label = r.label ?? r.txType;
    const shortHash = `${r.txHash.slice(0, 10)}...${r.txHash.slice(-6)}`;
    const sDelta = r.senderBalanceDeltaWei !== null ? r.senderBalanceDeltaWei.toString() : 'n/a';
    const bDelta = r.sponsorBudgetDeltaWei !== null ? r.sponsorBudgetDeltaWei.toString() : 'n/a';
    const verified =
      r.attributionVerified === null ? 'n/a' : r.attributionVerified ? 'PASS' : 'MISMATCH';
    return `| ${label} | \`${shortHash}\` | \`${r.txType}\` | ${r.blockNumber} / #${r.transactionIndex} | \`${r.outcome}\` | ${r.attributedFeePayer} | ${r.gasUsed} | ${r.totalFeeWei} | ${sDelta} | ${bDelta} | ${verified} |`;
  });
  return [...header, ...rows].join('\n');
}
