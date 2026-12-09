import {
  getAddress,
  toHex,
  type Address,
  type Hex,
  type PublicClient,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { ATLANTIC_CONTRACTS, ChallengeSponsorAbi } from './constants.js';
import { decodePharosRpcError, type DecodedPharosError } from './errors.js';
import { preflightSponsoredTx, type PreflightReport } from './preflight.js';
import {
  signEoaPayerAuthorization,
  signSponsoredTx,
  type AccessListEntry,
  type SponsoredTxUnsigned,
} from './tx0x53.js';

export interface GuardedTxRequest {
  to: Address | null;
  data?: Hex;
  value?: bigint;
  accessList?: AccessListEntry[];
  payer: Address;
  payerData?: Hex;
  /** Optional EOA payer private key (when payer is an EOA, signs v0.19.0 9-field auth after sizing gas). */
  eoaPayerPrivateKey?: Hex;
  /** Optional explicit gasLimit (if omitted, tightly sized via sponsored eth_estimateGas * buffer). */
  gasLimit?: bigint;
  /** Optional max gas cap (auto-detected from ChallengeSponsor.maxGasLimitPerTx() if available). */
  maxGasCap?: bigint;
  /** Gas buffer in bps (default 12000 = +20%). */
  gasBufferBps?: bigint;
  maxFeePerGas?: bigint;
  maxPriorityFeePerGas?: bigint;
  minVaultWatermarkWei?: bigint;
  registryAddress?: Address;
}

export type GuardedPrepareResult =
  | {
      approved: true;
      tx: SponsoredTxUnsigned;
      rawTransaction: Hex;
      txHash: Hex;
      preflight: PreflightReport;
      upfrontReservedWei: bigint;
    }
  | {
      approved: false;
      reason: string;
      preflight: PreflightReport;
    };

/**
 * Drop-in production SDK entrypoint for Pharos apps & relayers:
 * 1. Fetches pending nonce, chainId, eth_gasPrice, and sponsor maxGasLimitPerTx (if exposed)
 * 2. Estimates sponsored gas tightly (+20% buffer, capped by sponsor limit)
 * 3. Runs the 6-stage preflight guard (vault, willPay/checkPayment, target revert check, sizing)
 * 4. Signs canonical 0x53 envelope ONLY when verdict === 'ALLOW' (blocks quota-burning reverts!)
 */
export async function prepareGuardedSponsoredTx(
  client: PublicClient,
  senderPrivateKey: Hex,
  req: GuardedTxRequest,
): Promise<GuardedPrepareResult> {
  const sender = privateKeyToAccount(senderPrivateKey).address;
  const payer = getAddress(req.payer);
  const to = req.to ? getAddress(req.to) : null;
  const data = req.data ?? ('0x' as Hex);
  const value = req.value ?? 0n;
  const accessList = req.accessList ?? [];
  const gasBufferBps = req.gasBufferBps ?? 12_000n;

  const [chainIdNum, nonceNum, gasPriceWei, sponsorGasCap] = await Promise.all([
    client.getChainId(),
    client.getTransactionCount({ address: sender, blockTag: 'pending' }),
    req.maxFeePerGas !== undefined ? Promise.resolve(req.maxFeePerGas) : client.getGasPrice(),
    req.maxGasCap !== undefined
      ? Promise.resolve(req.maxGasCap)
      : client
          .readContract({
            address: payer,
            abi: ChallengeSponsorAbi,
            functionName: 'maxGasLimitPerTx',
          })
          .catch(() => 300_000n),
  ]);

  const chainId = BigInt(chainIdNum);
  const nonce = BigInt(nonceNum);
  const maxFeePerGas = req.maxFeePerGas ?? gasPriceWei;
  const maxPriorityFeePerGas = req.maxPriorityFeePerGas ?? 0n;

  let gasLimit = req.gasLimit;
  if (gasLimit === undefined && to !== null) {
    try {
      const estHex = (await client.request({
        method: 'eth_estimateGas',
        params: [
          {
            from: sender,
            to,
            data,
            value: toHex(value),
            gas: toHex(sponsorGasCap),
            payer,
            payerData: req.payerData ?? '0x',
          } as unknown as Record<string, Hex>,
        ],
      })) as Hex;
      const estimated = BigInt(estHex);
      gasLimit = (estimated * gasBufferBps + 9999n) / 10_000n;
    } catch {
      gasLimit = sponsorGasCap < 150_000n ? sponsorGasCap : 150_000n;
    }
  }
  const finalGasLimit = gasLimit ?? 150_000n;

  let payerData = req.payerData ?? ('0x' as Hex);
  if (req.eoaPayerPrivateKey && req.payerData === undefined) {
    payerData = await signEoaPayerAuthorization(
      {
        chainId,
        sender,
        nonce,
        maxPriorityFeePerGas,
        maxFeePerGas,
        gasLimit: finalGasLimit,
        to,
        value,
        data,
      },
      req.eoaPayerPrivateKey,
      'v0.19',
    );
  }

  const unsignedTx: SponsoredTxUnsigned = {
    chainId,
    nonce,
    maxPriorityFeePerGas,
    maxFeePerGas,
    gasLimit: finalGasLimit,
    to,
    value,
    data,
    accessList,
    payer,
    payerData,
  };

  const preflight = await preflightSponsoredTx(client, {
    sender,
    tx: unsignedTx,
    maxGasCap: sponsorGasCap,
    minVaultWatermarkWei: req.minVaultWatermarkWei,
    registryAddress: req.registryAddress ?? ATLANTIC_CONTRACTS.sponsorRegistry,
    gasBufferBps,
  });

  if (!preflight.safeToBroadcast) {
    return {
      approved: false,
      reason: `Blocked by pharos-sponsor-guard (${preflight.verdict})`,
      preflight,
    };
  }

  const { rawTransaction, txHash } = await signSponsoredTx(unsignedTx, senderPrivateKey);
  return {
    approved: true,
    tx: unsignedTx,
    rawTransaction,
    txHash,
    preflight,
    upfrontReservedWei: finalGasLimit * maxFeePerGas,
  };
}

/**
 * Broadcasts a signed 0x53 raw transaction with structured pre-inclusion error decoding.
 */
export async function sendRawSponsoredTx(
  client: PublicClient,
  rawTransaction: Hex,
): Promise<
  | { submitted: true; txHash: Hex }
  | { submitted: false; error: DecodedPharosError }
> {
  try {
    const txHash = (await client.request({
      method: 'eth_sendRawTransaction',
      params: [rawTransaction],
    })) as Hex;
    return { submitted: true, txHash };
  } catch (err) {
    return { submitted: false, error: decodePharosRpcError(err) };
  }
}
