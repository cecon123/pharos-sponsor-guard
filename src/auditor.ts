import {
  getAddress,
  hexToBytes,
  type Address,
  type Hex,
  type PublicClient,
} from 'viem';
import {
  ATLANTIC_CONTRACTS,
  INTERFACE_IDS,
  PHAROS_ATLANTIC_CHAIN_ID,
} from './constants.js';
import { inspectSponsor, type SponsorVaultSnapshot } from './monitor.js';
import { encodeWillPayCalldata } from './preflight.js';

export interface BytecodeAnalysis {
  codeBytes: number;
  executableBytes: number;
  hasWillPaySelector: boolean;
  opcodeCounts: {
    BLOCKHASH: number;
    COINBASE: number;
    TIMESTAMP: number;
    NUMBER: number;
    PREVRANDAO: number;
    SSTORE: number;
    CALL: number;
    CALLCODE: number;
    DELEGATECALL: number;
    STATICCALL: number;
    SELFDESTRUCT: number;
  };
  nonDeterministicOpcodesFound: string[];
  hasSelfDestruct: boolean;
  isLikelyStateful: boolean;
}

export type AuditRiskLevel = 'SAFE' | 'CAUTION' | 'UNSAFE';

export interface AuditFinding {
  id: string;
  severity: 'PASS' | 'INFO' | 'WARN' | 'CRITICAL';
  title: string;
  detail: string;
}

export interface SponsorAuditReport {
  address: Address;
  implementationAddress: Address | null;
  verdict: AuditRiskLevel;
  bytecode: BytecodeAnalysis;
  senderSpoofProbePassed: boolean;
  vault: SponsorVaultSnapshot | null;
  findings: AuditFinding[];
}

const CANONICAL_TRUE = '0x' + '00'.repeat(31) + '01';
const WILL_PAY_SELECTOR_BYTES = [0x1e, 0x0c, 0xf3, 0x79];

/**
 * Strips trailing Solidity CBOR metadata (last 2 bytes = big-endian length of metadata)
 * when valid, avoiding false-positive opcodes inside IPFS/solc metadata bytes.
 */
function trimSolidityMetadata(bytes: Uint8Array): Uint8Array {
  if (bytes.length < 4) return bytes;
  const metaLen = (bytes[bytes.length - 2] << 8) | bytes[bytes.length - 1];
  // Solidity CBOR metadata starts with 0xa1..0xa3 (CBOR map of 1..3 items)
  if (metaLen > 10 && metaLen < 256 && metaLen + 2 < bytes.length) {
    const start = bytes.length - 2 - metaLen;
    if (bytes[start] === 0xa1 || bytes[start] === 0xa2 || bytes[start] === 0xa3) {
      return bytes.subarray(0, start);
    }
  }
  return bytes;
}

/**
 * Disassembles EVM runtime bytecode (properly skipping PUSH1..PUSH32 immediate operands)
 * to inspect sponsor contracts for Pharos policy hazards:
 * - Missing `willPay` selector (`0x1e0cf379`)
 * - `SELFDESTRUCT` (`0xff`, forbidden during authorization)
 * - Non-deterministic block-env opcodes (`BLOCKHASH`, `COINBASE`, `TIMESTAMP`, `NUMBER`, `PREVRANDAO`)
 * - Stateful `SSTORE` (must shard by sender to avoid Pharos parallel-execution serialization)
 */
export function analyzeSponsorBytecode(bytecodeHex: Hex): BytecodeAnalysis {
  const fullBytes = hexToBytes(bytecodeHex);
  const code = trimSolidityMetadata(fullBytes);

  const opcodeCounts = {
    BLOCKHASH: 0,
    COINBASE: 0,
    TIMESTAMP: 0,
    NUMBER: 0,
    PREVRANDAO: 0,
    SSTORE: 0,
    CALL: 0,
    CALLCODE: 0,
    DELEGATECALL: 0,
    STATICCALL: 0,
    SELFDESTRUCT: 0,
  };

  let hasWillPaySelector = false;

  for (let pc = 0; pc < code.length; pc++) {
    const op = code[pc];
    // PUSH1 (0x60) .. PUSH32 (0x7f)
    if (op >= 0x60 && op <= 0x7f) {
      const pushLen = op - 0x5f;
      if (
        pushLen === 4 &&
        pc + 4 < code.length &&
        code[pc + 1] === WILL_PAY_SELECTOR_BYTES[0] &&
        code[pc + 2] === WILL_PAY_SELECTOR_BYTES[1] &&
        code[pc + 3] === WILL_PAY_SELECTOR_BYTES[2] &&
        code[pc + 4] === WILL_PAY_SELECTOR_BYTES[3]
      ) {
        hasWillPaySelector = true;
      }
      pc += pushLen;
      continue;
    }

    switch (op) {
      case 0x40:
        opcodeCounts.BLOCKHASH++;
        break;
      case 0x41:
        opcodeCounts.COINBASE++;
        break;
      case 0x42:
        opcodeCounts.TIMESTAMP++;
        break;
      case 0x43:
        opcodeCounts.NUMBER++;
        break;
      case 0x44:
        opcodeCounts.PREVRANDAO++;
        break;
      case 0x55:
        opcodeCounts.SSTORE++;
        break;
      case 0xf1:
        opcodeCounts.CALL++;
        break;
      case 0xf2:
        opcodeCounts.CALLCODE++;
        break;
      case 0xf4:
        opcodeCounts.DELEGATECALL++;
        break;
      case 0xfa:
        opcodeCounts.STATICCALL++;
        break;
      case 0xff:
        opcodeCounts.SELFDESTRUCT++;
        break;
    }
  }

  const nonDeterministicOpcodesFound = (
    ['BLOCKHASH', 'COINBASE', 'TIMESTAMP', 'NUMBER', 'PREVRANDAO'] as const
  ).filter((k) => opcodeCounts[k] > 0);

  return {
    codeBytes: fullBytes.length,
    executableBytes: code.length,
    hasWillPaySelector,
    opcodeCounts,
    nonDeterministicOpcodesFound,
    hasSelfDestruct: opcodeCounts.SELFDESTRUCT > 0,
    isLikelyStateful: opcodeCounts.SSTORE > 0,
  };
}

export interface AuditSponsorOptions {
  /** Optional known authorized sender address to use as `ctx.sender` during spoof probe. */
  spoofTargetSender?: Address;
  /** Optional allowed target contract to make the spoof probe realistic. */
  probeTarget?: Address;
  /** Optional allowed calldata to make the spoof probe realistic. */
  probeData?: Hex;
  registryAddress?: Address;
}

/**
 * Audits a live sponsor contract on Pharos Atlantic Testnet against the official
 * third-party sponsor safety checklist (bytecode opcodes, active ctx.sender != msg.sender
 * spoof test, and SponsorRegistry vault readiness).
 */
export async function auditSponsorContract(
  client: PublicClient,
  address: Address,
  options: AuditSponsorOptions = {},
): Promise<SponsorAuditReport> {
  const checksummed = getAddress(address);
  const registryAddress = options.registryAddress ?? ATLANTIC_CONTRACTS.sponsorRegistry;
  const findings: AuditFinding[] = [];

  const inspection = await inspectSponsor(client, checksummed, registryAddress);
  if (!inspection.hasCode) {
    throw new Error(`Address ${checksummed} has no deployed contract bytecode (it is an EOA).`);
  }

  const logicAddress = inspection.eip1967Implementation ?? checksummed;
  const logicCode = (await client.getCode({ address: logicAddress })) ?? '0x';
  const bytecode = analyzeSponsorBytecode(logicCode);

  if (inspection.eip1967Implementation) {
    findings.push({
      id: 'proxy_resolved',
      severity: 'INFO',
      title: 'EIP-1967 Upgradeable Proxy Detected',
      detail: `Audited implementation bytecode at ${inspection.eip1967Implementation} (${bytecode.codeBytes} bytes). Verify upgrade admin trust before relying on this sponsor.`,
    });
  }

  if (bytecode.hasWillPaySelector) {
    findings.push({
      id: 'willpay_selector',
      severity: 'PASS',
      title: 'Implements ISponsor.willPay(PaymentContext)',
      detail: `Selector ${INTERFACE_IDS.sponsor} found in bytecode dispatcher.`,
    });
  } else {
    findings.push({
      id: 'willpay_selector',
      severity: 'CRITICAL',
      title: 'Missing willPay(PaymentContext) selector',
      detail: `Selector ${INTERFACE_IDS.sponsor} was not found in runtime bytecode.`,
    });
  }

  if (bytecode.hasSelfDestruct) {
    findings.push({
      id: 'selfdestruct',
      severity: 'CRITICAL',
      title: 'SELFDESTRUCT opcode detected',
      detail: 'Pharos rejects any authorization frame that executes SELFDESTRUCT.',
    });
  } else {
    findings.push({
      id: 'selfdestruct',
      severity: 'PASS',
      title: 'No SELFDESTRUCT opcode',
      detail: 'Runtime bytecode contains 0 SELFDESTRUCT instructions.',
    });
  }

  if (bytecode.nonDeterministicOpcodesFound.length > 0) {
    findings.push({
      id: 'nondeterministic_opcodes',
      severity: 'WARN',
      title: 'Block-environment opcodes present in contract bytecode',
      detail: `Found ${bytecode.nonDeterministicOpcodesFound.join(', ')}. Ensure willPay() itself does not read block.timestamp/number/blockhash (period-based faucets may use TIMESTAMP in allowance helpers, which carries node-disagreement risk).`,
    });
  } else {
    findings.push({
      id: 'nondeterministic_opcodes',
      severity: 'PASS',
      title: 'Deterministic bytecode (no block-env opcodes)',
      detail: 'No TIMESTAMP, NUMBER, BLOCKHASH, COINBASE, or PREVRANDAO opcodes detected.',
    });
  }

  if (bytecode.isLikelyStateful) {
    findings.push({
      id: 'parallelism_check',
      severity: 'INFO',
      title: `Stateful contract (${bytecode.opcodeCounts.SSTORE} SSTORE ops)`,
      detail: 'Verify willPay() writes ONLY to per-sender mapping slots (never global counters) to avoid serializing Pharos parallel execution.',
    });
  } else {
    findings.push({
      id: 'parallelism_check',
      severity: 'PASS',
      title: 'Stateless / view-only bytecode (0 SSTORE ops)',
      detail: 'Cannot serialize Pharos parallel execution or mutate unexpected state.',
    });
  }

  // Active behavioral spoof probe: call willPay from caller B while claiming ctx.sender = A
  const spoofedSender = options.spoofTargetSender ?? ('0x000000000000000000000000000000000000cAfE' as Address);
  const actualCaller = '0x000000000000000000000000000000000000bEeF' as Address;
  const chainId = BigInt(await client.getChainId().catch(() => Number(PHAROS_ATLANTIC_CHAIN_ID)));
  const spoofCalldata = encodeWillPayCalldata(spoofedSender, {
    chainId,
    nonce: 1n,
    maxPriorityFeePerGas: 0n,
    maxFeePerGas: 10_000_000_000n,
    gasLimit: 100_000n,
    to: options.probeTarget ?? ATLANTIC_CONTRACTS.referenceApp,
    value: 0n,
    data: options.probeData ?? ('0xa444f5e90000000000000000000000000000000000000000000000000000000000000001' as Hex),
    accessList: [],
    payer: checksummed,
    payerData: '0x',
  });

  let senderSpoofProbePassed = true;
  try {
    const raw = (await client.request({
      method: 'eth_call',
      params: [{ from: actualCaller, to: checksummed, data: spoofCalldata, value: '0x0' }, 'latest'],
    })) as Hex;
    if (raw.toLowerCase() === CANONICAL_TRUE) {
      senderSpoofProbePassed = false;
      findings.push({
        id: 'sender_spoof_probe',
        severity: 'CRITICAL',
        title: 'Vulnerable to ctx.sender != msg.sender spoofing!',
        detail: `willPay returned canonical true when called from ${actualCaller} with ctx.sender=${spoofedSender}.`,
      });
    } else {
      findings.push({
        id: 'sender_spoof_probe',
        severity: 'PASS',
        title: 'Enforces ctx.sender == msg.sender',
        detail: `Active eth_call spoof probe (from=${actualCaller}, ctx.sender=${spoofedSender}) was cleanly declined (${raw}).`,
      });
    }
  } catch (err) {
    findings.push({
      id: 'sender_spoof_probe',
      severity: 'PASS',
      title: 'Enforces ctx.sender == msg.sender (reverted on spoof)',
      detail: `Active eth_call spoof probe reverted cleanly: ${err instanceof Error ? err.message.slice(0, 140) : String(err)}`,
    });
  }

  // SponsorRegistry Vault health
  const v = inspection.vault;
  if (!v) {
    findings.push({
      id: 'vault_status',
      severity: 'WARN',
      title: 'SponsorRegistry vault unreadable',
      detail: `Could not read vault state at ${registryAddress}.`,
    });
  } else if (v.registryPaused) {
    findings.push({
      id: 'vault_status',
      severity: 'CRITICAL',
      title: 'SponsorRegistry is paused',
      detail: 'All sponsored transactions are currently halted.',
    });
  } else if (v.withdrawPendingWei > 0n) {
    findings.push({
      id: 'vault_status',
      severity: 'CRITICAL',
      title: 'Sponsor vault has a pending withdrawal',
      detail: `withdrawPending=${v.withdrawPendingWei} wei (readyBlock=${v.withdrawReadyBlock}). Node rejects all txs with TX_SPONSOR_WITHDRAW_PENDING.`,
    });
  } else if (v.lockedBalanceWei === 0n || v.maxGasPriceWei === 0n) {
    findings.push({
      id: 'vault_status',
      severity: 'CRITICAL',
      title: 'Sponsor vault unfunded or uncapped',
      detail: `lockedBalance=${v.lockedBalanceWei} wei, maxGasPrice=${v.maxGasPriceWei} wei.`,
    });
  } else {
    // Atlantic heuristic from SKILL.md: ~200 PROS per 10 gwei cap
    const approxWaterLevelWei = (v.maxGasPriceWei * 20_000_000_000n);
    if (v.lockedBalanceWei < approxWaterLevelWei) {
      findings.push({
        id: 'vault_status',
        severity: 'WARN',
        title: 'Sponsor vault may be near/below Atlantic water level',
        detail: `locked=${v.lockedBalanceWei} wei vs ~${approxWaterLevelWei} wei heuristic at maxGasPrice=${v.maxGasPriceWei} wei.`,
      });
    } else {
      findings.push({
        id: 'vault_status',
        severity: 'PASS',
        title: 'SponsorRegistry vault funded & active',
        detail: `locked=${v.lockedBalanceWei} wei, maxGasPrice=${v.maxGasPriceWei} wei, pendingExit=0.`,
      });
    }
  }

  const hasCritical = findings.some((f) => f.severity === 'CRITICAL');
  const hasWarn = findings.some((f) => f.severity === 'WARN');
  const verdict: AuditRiskLevel = hasCritical ? 'UNSAFE' : hasWarn ? 'CAUTION' : 'SAFE';

  return {
    address: checksummed,
    implementationAddress: inspection.eip1967Implementation,
    verdict,
    bytecode,
    senderSpoofProbePassed,
    vault: inspection.vault,
    findings,
  };
}
