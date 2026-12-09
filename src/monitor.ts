import {
  encodeFunctionData,
  getAddress,
  type Address,
  type Hex,
  type PublicClient,
} from 'viem';
import {
  ATLANTIC_CONTRACTS,
  EIP1967_IMPL_SLOT,
  IERC165Abi,
  INTERFACE_IDS,
  MAX_UINT256,
  SponsorRegistryAbi,
  ZERO_ADDRESS,
} from './constants.js';

export interface Erc165ProbeResult {
  interfaceId: Hex;
  expected: boolean;
  passed: boolean;
  rawReturn: Hex | null;
  error?: string;
}

export interface SponsorVaultSnapshot {
  registryAddress: Address;
  lockedBalanceWei: bigint;
  maxGasPriceWei: bigint;
  withdrawPendingWei: bigint;
  withdrawReadyBlock: bigint;
  registryPaused: boolean;
}

export interface SponsorInspection {
  address: Address;
  hasCode: boolean;
  codeBytes: number;
  eip1967Implementation: Address | null;
  nativeBalanceWei: bigint;
  erc165Compliant: boolean;
  probes: Erc165ProbeResult[];
  vault: SponsorVaultSnapshot | null;
}

export interface WaterLevelInput {
  maxTxPerBlock: bigint;
  maxGasPerTx: bigint;
  maxGasPrice: bigint;
  lockBalance: bigint;
  withdrawPendingAmount?: bigint;
  headroomMultiplier?: bigint;
}

export interface WaterLevelReport {
  waterLevelWei: bigint;
  lockBalanceWei: bigint;
  withdrawPendingWei: bigint;
  surplusWei: bigint;
  eligibleForSponsorship: boolean;
  status: 'HEALTHY' | 'LOW_HEADROOM' | 'BELOW_WATER_LEVEL' | 'WITHDRAW_PENDING' | 'INVALID_CHAIN_CONFIG';
  reason: string;
}

const CANONICAL_TRUE = '0x' + '00'.repeat(31) + '01';
const CANONICAL_FALSE = '0x' + '00'.repeat(32);

async function probeInterface(
  client: PublicClient,
  target: Address,
  interfaceId: Hex,
  expected: boolean,
): Promise<Erc165ProbeResult> {
  const data = encodeFunctionData({
    abi: IERC165Abi,
    functionName: 'supportsInterface',
    args: [interfaceId],
  });
  try {
    // eth_call charges 21,000 intrinsic gas before entering EVM, so pass 100,000 gas
    // to ensure proxy contracts have >= 30,000 execution gas.
    const raw = (await client.request({
      method: 'eth_call',
      params: [{ to: target, data, gas: '0x186a0' }, 'latest'],
    })) as Hex;
    const expectedRaw = expected ? CANONICAL_TRUE : CANONICAL_FALSE;
    const passed = raw.toLowerCase() === expectedRaw;
    return {
      interfaceId,
      expected,
      passed,
      rawReturn: raw,
      error: passed ? undefined : `Expected canonical ${expected} (${expectedRaw}), got ${raw}`,
    };
  } catch (err) {
    return {
      interfaceId,
      expected,
      passed: false,
      rawReturn: null,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Reads live SponsorRegistry vault state for a payer on Pharos Atlantic Testnet.
 */
export async function readSponsorVault(
  client: PublicClient,
  payer: Address,
  registryAddress: Address = ATLANTIC_CONTRACTS.sponsorRegistry,
): Promise<SponsorVaultSnapshot | null> {
  try {
    const checksummedPayer = getAddress(payer);
    const checksummedRegistry = getAddress(registryAddress);
    const [lockedBalanceWei, maxGasPriceWei, withdrawal, registryPaused] = await Promise.all([
      client.readContract({
        address: checksummedRegistry,
        abi: SponsorRegistryAbi,
        functionName: 'lockedBalanceOf',
        args: [checksummedPayer],
      }),
      client.readContract({
        address: checksummedRegistry,
        abi: SponsorRegistryAbi,
        functionName: 'maxGasPriceOf',
        args: [checksummedPayer],
      }),
      client.readContract({
        address: checksummedRegistry,
        abi: SponsorRegistryAbi,
        functionName: 'withdrawalOf',
        args: [checksummedPayer],
      }),
      client
        .readContract({
          address: checksummedRegistry,
          abi: SponsorRegistryAbi,
          functionName: 'paused',
        })
        .catch(() => false),
    ]);
    return {
      registryAddress: checksummedRegistry,
      lockedBalanceWei,
      maxGasPriceWei,
      withdrawPendingWei: withdrawal[0],
      withdrawReadyBlock: withdrawal[1],
      registryPaused,
    };
  } catch {
    return null;
  }
}

/**
 * Inspects a sponsor on Pharos: checks bytecode, EIP-1967 proxy slot,
 * native balance, live SponsorRegistry vault state, and ERC-165 probes.
 */
export async function inspectSponsor(
  client: PublicClient,
  address: Address,
  registryAddress: Address = ATLANTIC_CONTRACTS.sponsorRegistry,
): Promise<SponsorInspection> {
  const checksummed = getAddress(address);
  const [code, balance, implSlot, vault] = await Promise.all([
    client.getCode({ address: checksummed }),
    client.getBalance({ address: checksummed }),
    client.getStorageAt({ address: checksummed, slot: EIP1967_IMPL_SLOT }),
    readSponsorVault(client, checksummed, registryAddress),
  ]);

  const hasCode = Boolean(code && code !== '0x');
  const codeBytes = hasCode && code ? (code.length - 2) / 2 : 0;

  let eip1967Implementation: Address | null = null;
  if (implSlot && implSlot.length === 66) {
    const candidate = `0x${implSlot.slice(26)}` as Address;
    if (getAddress(candidate) !== ZERO_ADDRESS) {
      eip1967Implementation = getAddress(candidate);
    }
  }

  if (!hasCode) {
    return {
      address: checksummed,
      hasCode: false,
      codeBytes: 0,
      eip1967Implementation: null,
      nativeBalanceWei: balance,
      erc165Compliant: false,
      probes: [],
      vault,
    };
  }

  const probes = [
    await probeInterface(client, checksummed, INTERFACE_IDS.erc165, true),
    await probeInterface(client, checksummed, INTERFACE_IDS.invalid, false),
    await probeInterface(client, checksummed, INTERFACE_IDS.sponsor, true),
  ];

  return {
    address: checksummed,
    hasCode,
    codeBytes,
    eip1967Implementation,
    nativeBalanceWei: balance,
    erc165Compliant: probes.every((p) => p.passed),
    probes,
    vault,
  };
}

/**
 * Evaluates SponsorRegistry vault water-level eligibility per Pharos EIP:
 *   W = min(M * G * P, 2^256 - 1)
 *   Eligible iff M > 0, G > 0, withdraw_pending_amount == 0, lock_balance >= W.
 */
export function evaluateVaultWaterLevel(input: WaterLevelInput): WaterLevelReport {
  const pending = input.withdrawPendingAmount ?? 0n;
  const headroom = input.headroomMultiplier ?? 2n;

  if (input.maxTxPerBlock <= 0n || input.maxGasPerTx <= 0n) {
    return {
      waterLevelWei: 0n,
      lockBalanceWei: input.lockBalance,
      withdrawPendingWei: pending,
      surplusWei: 0n,
      eligibleForSponsorship: false,
      status: 'INVALID_CHAIN_CONFIG',
      reason: 'Chain config M (maxTxPerBlock) or G (maxGasPerTx) is zero; sponsorship is disabled.',
    };
  }

  const product = input.maxTxPerBlock * input.maxGasPerTx * input.maxGasPrice;
  const waterLevelWei = product > MAX_UINT256 ? MAX_UINT256 : product;
  const surplusWei = input.lockBalance - waterLevelWei;

  if (pending > 0n) {
    return {
      waterLevelWei,
      lockBalanceWei: input.lockBalance,
      withdrawPendingWei: pending,
      surplusWei,
      eligibleForSponsorship: false,
      status: 'WITHDRAW_PENDING',
      reason: `Vault has withdraw_pending_amount=${pending.toString()} wei (> 0); sponsorship blocked until cleared.`,
    };
  }

  if (input.lockBalance < waterLevelWei) {
    return {
      waterLevelWei,
      lockBalanceWei: input.lockBalance,
      withdrawPendingWei: pending,
      surplusWei,
      eligibleForSponsorship: false,
      status: 'BELOW_WATER_LEVEL',
      reason: `lock_balance (${input.lockBalance}) is below required water level W (${waterLevelWei}); shortfall=${(waterLevelWei - input.lockBalance).toString()} wei.`,
    };
  }

  if (input.lockBalance < waterLevelWei * headroom) {
    return {
      waterLevelWei,
      lockBalanceWei: input.lockBalance,
      withdrawPendingWei: pending,
      surplusWei,
      eligibleForSponsorship: true,
      status: 'LOW_HEADROOM',
      reason: `Eligible, but lock_balance is less than ${headroom}x water level W. Top up soon (takes effect next block).`,
    };
  }

  return {
    waterLevelWei,
    lockBalanceWei: input.lockBalance,
    withdrawPendingWei: pending,
    surplusWei,
    eligibleForSponsorship: true,
    status: 'HEALTHY',
    reason: `Vault healthy with ${surplusWei.toString()} wei above water level W.`,
  };
}
