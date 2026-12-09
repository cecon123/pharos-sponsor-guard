import {
  encodeFunctionData,
  getAddress,
  toHex,
  type Address,
  type Hex,
  type PublicClient,
} from 'viem';
import {
  ATLANTIC_CONTRACTS,
  CHALLENGE_DECISIONS,
  ChallengeSponsorAbi,
  ISponsorAbi,
  ZERO_ADDRESS,
} from './constants.js';
import { inspectSponsor, type SponsorVaultSnapshot } from './monitor.js';
import {
  assertValidUnsignedTx,
  computeIntrinsicGas,
  recoverEoaPayer,
  type SponsoredTxUnsigned,
} from './tx0x53.js';

export type PreflightVerdict =
  | 'ALLOW'
  | 'BLOCK_INVALID_TX'
  | 'BLOCK_VAULT_UNHEALTHY'
  | 'BLOCK_POLICY_REJECT'
  | 'BLOCK_APP_REVERT'
  | 'WARN_GAS_SIZING';

export interface PreflightCheck {
  name: string;
  status: 'PASS' | 'WARN' | 'FAIL';
  detail: string;
}

export interface PolicyDecisionDetail {
  decisionCode: number;
  decisionLabel: string;
  reserveWei: bigint;
  remainingWei: bigint;
}

export interface PreflightReport {
  verdict: PreflightVerdict;
  safeToBroadcast: boolean;
  sender: Address;
  payer: Address;
  payerKind: 'EOA' | 'CONTRACT';
  intrinsicGas: bigint;
  estimatedSponsoredGas: bigint | null;
  recommendedGasLimit: bigint | null;
  baseFeePerGas: bigint | null;
  vault: SponsorVaultSnapshot | null;
  willPayApproved: boolean | null;
  policyDecision: PolicyDecisionDetail | null;
  bodyReverts: boolean | null;
  checks: PreflightCheck[];
}

export interface PreflightOptions {
  sender: Address;
  tx: SponsoredTxUnsigned;
  /** Optional policy cap to block oversized gas limits. */
  maxGasCap?: bigint;
  /** Optional minimum locked balance watermark for SponsorRegistry vault. */
  minVaultWatermarkWei?: bigint;
  /** SponsorRegistry address (defaults to Atlantic v0.19.0 registry). */
  registryAddress?: Address;
  /** Gas buffer in basis points (default 12000 = +20%). */
  gasBufferBps?: bigint;
}

const CANONICAL_TRUE = '0x' + '00'.repeat(31) + '01';
const CANONICAL_FALSE = '0x' + '00'.repeat(32);

export function buildPaymentContext(sender: Address, tx: SponsoredTxUnsigned) {
  return {
    chainId: tx.chainId,
    sender: getAddress(sender),
    nonce: tx.nonce,
    gasLimit: tx.gasLimit,
    maxFeePerGas: tx.maxFeePerGas,
    effectivePriorityFeePerGas: tx.maxPriorityFeePerGas,
    calls: [
      {
        to: tx.to ? getAddress(tx.to) : ZERO_ADDRESS,
        value: tx.value,
        data: tx.data,
      },
    ],
    payerData: tx.payerData,
  } as const;
}

export function encodeWillPayCalldata(sender: Address, tx: SponsoredTxUnsigned): Hex {
  return encodeFunctionData({
    abi: ISponsorAbi,
    functionName: 'willPay',
    args: [buildPaymentContext(sender, tx)],
  });
}

/**
 * Full 6-stage pre-broadcast safety guard for Pharos Atlantic v0.19.0 0x53 transactions:
 * 1. Static 14-field bounds, intrinsic gas (with payerData), and baseFee checks
 * 2. Sender activation check (v0.19.0 requires existing account) & value balance check
 * 3. Live SponsorRegistry vault check (lockedBalance, maxGasPrice cap, pending withdrawal, paused)
 * 4. Payer policy check: EOA signature OR Contract willPay(PaymentContext) + checkPayment() introspection
 * 5. Target body simulation (catches app-level reverts BEFORE burning sponsor quota!)
 * 6. Sponsored eth_estimateGas with payer + payerData for tight +20% gas sizing
 */
export async function preflightSponsoredTx(
  client: PublicClient,
  options: PreflightOptions,
): Promise<PreflightReport> {
  const checks: PreflightCheck[] = [];
  const sender = getAddress(options.sender);
  const { tx } = options;
  const registryAddress = options.registryAddress ?? ATLANTIC_CONTRACTS.sponsorRegistry;
  const gasBufferBps = options.gasBufferBps ?? 12_000n;
  const intrinsicGas = computeIntrinsicGas(tx);

  // 1. Static payload validation
  try {
    assertValidUnsignedTx(tx);
    checks.push({
      name: 'static_payload',
      status: 'PASS',
      detail: 'All 14-field bounds, non-zero payer, and fee ordering constraints are valid.',
    });
  } catch (err) {
    checks.push({
      name: 'static_payload',
      status: 'FAIL',
      detail: err instanceof Error ? err.message : String(err),
    });
    return {
      verdict: 'BLOCK_INVALID_TX',
      safeToBroadcast: false,
      sender,
      payer: tx.payer,
      payerKind: 'CONTRACT',
      intrinsicGas,
      estimatedSponsoredGas: null,
      recommendedGasLimit: null,
      baseFeePerGas: null,
      vault: null,
      willPayApproved: null,
      policyDecision: null,
      bodyReverts: null,
      checks,
    };
  }

  if (tx.gasLimit < intrinsicGas) {
    checks.push({
      name: 'intrinsic_gas',
      status: 'FAIL',
      detail: `gasLimit (${tx.gasLimit}) < intrinsicGas (${intrinsicGas}, includes payerData bytes).`,
    });
  } else if (options.maxGasCap && tx.gasLimit > options.maxGasCap) {
    checks.push({
      name: 'gas_cap',
      status: 'FAIL',
      detail: `gasLimit (${tx.gasLimit}) exceeds configured maxGasCap (${options.maxGasCap}).`,
    });
  } else {
    checks.push({
      name: 'intrinsic_gas',
      status: 'PASS',
      detail: `gasLimit (${tx.gasLimit}) covers intrinsicGas (${intrinsicGas}).`,
    });
  }

  // Fetch live chain state in parallel
  const [block, senderBalance, onChainNonce, sponsorInfo] = await Promise.all([
    client.getBlock({ blockTag: 'latest' }),
    client.getBalance({ address: sender }),
    client.getTransactionCount({ address: sender }),
    inspectSponsor(client, tx.payer, registryAddress),
  ]);

  const baseFeePerGas = block.baseFeePerGas ?? null;
  if (baseFeePerGas !== null && tx.maxFeePerGas < baseFeePerGas) {
    checks.push({
      name: 'base_fee',
      status: 'FAIL',
      detail: `maxFeePerGas (${tx.maxFeePerGas}) < latest baseFeePerGas (${baseFeePerGas}).`,
    });
  } else {
    checks.push({
      name: 'base_fee',
      status: 'PASS',
      detail:
        baseFeePerGas !== null
          ? `maxFeePerGas (${tx.maxFeePerGas}) >= baseFeePerGas (${baseFeePerGas}).`
          : 'Block baseFeePerGas unavailable; skipped comparison.',
    });
  }

  // 2. Sender activation & value balance
  if (onChainNonce === 0 && senderBalance === 0n) {
    checks.push({
      name: 'sender_activation',
      status: 'FAIL',
      detail: 'Sender has nonce=0 and balance=0; on Atlantic v0.19.0 the account must be activated first.',
    });
  } else {
    checks.push({
      name: 'sender_activation',
      status: 'PASS',
      detail: `Sender activated (nonce=${onChainNonce}, balance=${senderBalance} wei).`,
    });
  }

  if (BigInt(onChainNonce) !== tx.nonce) {
    checks.push({
      name: 'sender_nonce',
      status: 'WARN',
      detail: `tx.nonce (${tx.nonce}) differs from latest on-chain nonce (${onChainNonce}).`,
    });
  } else {
    checks.push({
      name: 'sender_nonce',
      status: 'PASS',
      detail: `tx.nonce (${tx.nonce}) matches on-chain nonce.`,
    });
  }

  if (senderBalance < tx.value) {
    checks.push({
      name: 'sender_value_balance',
      status: 'FAIL',
      detail: `Sender ordinary balance (${senderBalance} wei) < tx.value (${tx.value} wei). Payer covers gas only, not value.`,
    });
  } else {
    checks.push({
      name: 'sender_value_balance',
      status: 'PASS',
      detail: `Sender ordinary balance (${senderBalance} wei) covers tx.value (${tx.value} wei).`,
    });
  }

  // 3. Live SponsorRegistry Vault Check
  let vaultHealthy = true;
  if (sponsorInfo.vault) {
    const v = sponsorInfo.vault;
    if (v.registryPaused) {
      vaultHealthy = false;
      checks.push({
        name: 'sponsor_vault',
        status: 'FAIL',
        detail: 'SponsorRegistry is paused.',
      });
    } else if (v.withdrawPendingWei > 0n) {
      vaultHealthy = false;
      checks.push({
        name: 'sponsor_vault',
        status: 'FAIL',
        detail: `Payer is exiting SponsorRegistry (withdrawPending=${v.withdrawPendingWei} wei, readyBlock=${v.withdrawReadyBlock}) -> would fail with TX_SPONSOR_WITHDRAW_PENDING (161).`,
      });
    } else if (v.maxGasPriceWei > 0n && tx.maxFeePerGas > v.maxGasPriceWei) {
      vaultHealthy = false;
      checks.push({
        name: 'sponsor_vault',
        status: 'FAIL',
        detail: `tx.maxFeePerGas (${tx.maxFeePerGas}) > payer maxGasPrice (${v.maxGasPriceWei}) -> would fail with TX_SPONSOR_GASPRICE_TOO_HIGH (160).`,
      });
    } else if (options.minVaultWatermarkWei && v.lockedBalanceWei < options.minVaultWatermarkWei) {
      vaultHealthy = false;
      checks.push({
        name: 'sponsor_vault',
        status: 'FAIL',
        detail: `Payer lockedBalance (${v.lockedBalanceWei} wei) < configured watermark (${options.minVaultWatermarkWei} wei).`,
      });
    } else {
      checks.push({
        name: 'sponsor_vault',
        status: 'PASS',
        detail: `SponsorRegistry vault active: locked=${v.lockedBalanceWei} wei, maxGasPrice=${v.maxGasPriceWei} wei, pendingExit=0.`,
      });
    }
  }

  // 4. Payer policy / signature verification
  const payerKind = sponsorInfo.hasCode ? 'CONTRACT' : 'EOA';
  let willPayApproved: boolean | null = null;
  let policyDecision: PolicyDecisionDetail | null = null;

  if (payerKind === 'EOA') {
    try {
      const recovered = await recoverEoaPayer(
        {
          chainId: tx.chainId,
          sender,
          nonce: tx.nonce,
          maxPriorityFeePerGas: tx.maxPriorityFeePerGas,
          maxFeePerGas: tx.maxFeePerGas,
          gasLimit: tx.gasLimit,
          to: tx.to,
          value: tx.value,
          data: tx.data,
        },
        tx.payerData,
        'v0.19',
      );
      if (recovered === getAddress(tx.payer)) {
        willPayApproved = true;
        checks.push({
          name: 'eoa_payer_sig',
          status: 'PASS',
          detail: `65-byte EOA payer_data signature validly recovers to payer ${recovered}.`,
        });
      } else {
        willPayApproved = false;
        checks.push({
          name: 'eoa_payer_sig',
          status: 'FAIL',
          detail: `EOA payer_data recovered to ${recovered}, expected ${getAddress(tx.payer)}.`,
        });
      }
    } catch (err) {
      willPayApproved = false;
      checks.push({
        name: 'eoa_payer_sig',
        status: 'FAIL',
        detail: err instanceof Error ? err.message : String(err),
      });
    }
  } else {
    const ctx = buildPaymentContext(sender, tx);

    // Optional ChallengeSponsor.checkPayment() introspection for exact decline reason
    try {
      const [code, reserveWei, remainingWei] = await client.readContract({
        address: getAddress(tx.payer),
        abi: ChallengeSponsorAbi,
        functionName: 'checkPayment',
        args: [ctx],
      });
      const label = CHALLENGE_DECISIONS[code] ?? `Unknown(${code})`;
      policyDecision = {
        decisionCode: code,
        decisionLabel: label,
        reserveWei,
        remainingWei,
      };
    } catch {
      // Not a ChallengeSponsor-compatible contract; rely on standard willPay()
    }

    const willPayData = encodeWillPayCalldata(sender, tx);
    try {
      const rawReturn = (await client.request({
        method: 'eth_call',
        params: [
          {
            from: sender,
            to: getAddress(tx.payer),
            data: willPayData,
            value: '0x0',
          },
          'latest',
        ],
      })) as Hex;

      if (rawReturn.toLowerCase() === CANONICAL_TRUE) {
        willPayApproved = true;
        checks.push({
          name: 'will_pay_simulation',
          status: 'PASS',
          detail: policyDecision
            ? `willPay returned canonical true (decision=${policyDecision.decisionLabel}, reserveWei=${policyDecision.reserveWei}, remainingWei=${policyDecision.remainingWei}).`
            : 'willPay(PaymentContext) returned canonical ABI true (0x...01).',
        });
      } else if (rawReturn.toLowerCase() === CANONICAL_FALSE) {
        willPayApproved = false;
        checks.push({
          name: 'will_pay_simulation',
          status: 'FAIL',
          detail: policyDecision
            ? `willPay declined (${policyDecision.decisionLabel}; reserveWei=${policyDecision.reserveWei}, remainingWei=${policyDecision.remainingWei}). On Atlantic v0.19.0, broadcasting anyway lands status=0x0 and charges the SENDER gas.`
            : 'willPay(PaymentContext) returned false — broadcasting anyway lands status=0x0 and charges the SENDER gas.',
        });
      } else {
        willPayApproved = false;
        checks.push({
          name: 'will_pay_simulation',
          status: 'FAIL',
          detail: `willPay(PaymentContext) returned non-canonical value: ${rawReturn}`,
        });
      }
    } catch (err) {
      willPayApproved = false;
      checks.push({
        name: 'will_pay_simulation',
        status: 'FAIL',
        detail: `willPay(PaymentContext) reverted: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }

  // 5. Target body simulation & 6. Sponsored gas sizing
  let bodyReverts: boolean | null = null;
  let estimatedSponsoredGas: bigint | null = null;
  let recommendedGasLimit: bigint | null = null;

  if (tx.to !== null) {
    try {
      await client.request({
        method: 'eth_call',
        params: [
          {
            from: sender,
            to: getAddress(tx.to),
            data: tx.data,
            value: toHex(tx.value),
          },
          'latest',
        ],
      });
      bodyReverts = false;
      checks.push({
        name: 'body_simulation',
        status: 'PASS',
        detail: 'Target call succeeded in preflight simulation (no application-level revert).',
      });

      // Estimate with payer + payerData (passing tx.gasLimit cap so gas-capped sponsors don't decline)
      try {
        const estHex = (await client.request({
          method: 'eth_estimateGas',
          params: [
            {
              from: sender,
              to: getAddress(tx.to),
              data: tx.data,
              value: toHex(tx.value),
              gas: toHex(tx.gasLimit),
              payer: getAddress(tx.payer),
              payerData: tx.payerData,
            } as unknown as Record<string, Hex>,
          ],
        })) as Hex;
        estimatedSponsoredGas = BigInt(estHex);
        recommendedGasLimit = (estimatedSponsoredGas * gasBufferBps + 9999n) / 10_000n;

        if (tx.gasLimit < estimatedSponsoredGas) {
          checks.push({
            name: 'gas_sizing',
            status: 'WARN',
            detail: `gasLimit (${tx.gasLimit}) < sponsored estimate (${estimatedSponsoredGas}); recommended=${recommendedGasLimit}.`,
          });
        } else if (tx.gasLimit > recommendedGasLimit * 2n) {
          checks.push({
            name: 'gas_sizing',
            status: 'WARN',
            detail: `gasLimit (${tx.gasLimit}) is >2x recommended (${recommendedGasLimit}, estimate=${estimatedSponsoredGas}). Over-padding burns extra upfront quota (gasLimit * maxFeePerGas).`,
          });
        } else {
          checks.push({
            name: 'gas_sizing',
            status: 'PASS',
            detail: `gasLimit (${tx.gasLimit}) is well-sized (sponsored estimate=${estimatedSponsoredGas}, recommended=${recommendedGasLimit}).`,
          });
        }
      } catch {
        // Non-fatal if estimateGas rejects (e.g. when willPay declined)
      }
    } catch (err) {
      bodyReverts = true;
      checks.push({
        name: 'body_simulation',
        status: 'FAIL',
        detail: `Application-level revert detected BEFORE broadcast (${err instanceof Error ? err.message : String(err)}). Sending this 0x53 tx after willPay approval would STILL burn sponsor quota and charge the sponsor vault.`,
      });
    }
  }

  // Final verdict
  const hasStaticFail = checks.some(
    (c) =>
      c.status === 'FAIL' &&
      [
        'static_payload',
        'intrinsic_gas',
        'gas_cap',
        'base_fee',
        'sender_activation',
        'sender_value_balance',
      ].includes(c.name),
  );
  const hasGasWarn = checks.some((c) => c.name === 'gas_sizing' && c.status === 'WARN');

  let verdict: PreflightVerdict = 'ALLOW';
  if (hasStaticFail) {
    verdict = 'BLOCK_INVALID_TX';
  } else if (!vaultHealthy) {
    verdict = 'BLOCK_VAULT_UNHEALTHY';
  } else if (willPayApproved === false) {
    verdict = 'BLOCK_POLICY_REJECT';
  } else if (bodyReverts === true) {
    verdict = 'BLOCK_APP_REVERT';
  } else if (hasGasWarn) {
    verdict = 'WARN_GAS_SIZING';
  }

  return {
    verdict,
    safeToBroadcast: verdict === 'ALLOW',
    sender,
    payer: getAddress(tx.payer),
    payerKind,
    intrinsicGas,
    estimatedSponsoredGas,
    recommendedGasLimit,
    baseFeePerGas,
    vault: sponsorInfo.vault,
    willPayApproved,
    policyDecision,
    bodyReverts,
    checks,
  };
}
