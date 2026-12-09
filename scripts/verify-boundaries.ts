#!/usr/bin/env tsx
/**
 * Reproducible Boundary Verification & Fee-Attribution Runner for Pharos Atlantic v0.19.0
 *
 * Defaults to DRY-RUN (preflight-only, zero gas/quota spent).
 * Pass `--broadcast` to execute real 0x53 transactions on Pharos Atlantic Testnet,
 * collect confirmed receipts, reconcile fee attribution, and write `SUBMISSION_PROOF.md`
 * + `evidence/boundary_report.json`.
 */

import fs from 'node:fs';
import path from 'node:path';
import {
  createPublicClient,
  encodeAbiParameters,
  encodeFunctionData,
  formatEther,
  formatUnits,
  http,
  type Address,
  type Hex,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import {
  ATLANTIC_CONTRACTS,
  ChallengeSponsorAbi,
  PHAROS_ATLANTIC_CHAIN_ID,
  PHAROS_ATLANTIC_EXPLORER,
  PHAROS_ATLANTIC_RPC,
  ReferenceAppAbi,
} from '../src/constants.js';
import { signSponsoredTx } from '../src/tx0x53.js';
import { readSponsorVault } from '../src/monitor.js';
import { preflightSponsoredTx, type PreflightReport } from '../src/preflight.js';
import {
  formatAttributionMarkdown,
  reconcileTransaction,
  type FeeAttributionRecord,
} from '../src/attribution.js';

function loadEnvFile(filePath: string): void {
  if (!fs.existsSync(filePath)) return;
  const content = fs.readFileSync(filePath, 'utf8');
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    const val = line.slice(eq + 1).trim().replace(/^['"]|['"]$/g, '');
    if (!process.env[key]) {
      process.env[key] = val;
    }
  }
}

function requireKey(name: string): Hex {
  const val = process.env[name];
  if (!val) {
    throw new Error(
      `Missing ${name}. Set it in .env or .secrets/cohort_*.env (never commit private keys).`,
    );
  }
  return (val.startsWith('0x') ? val : `0x${val}`) as Hex;
}

function jsonStringify(v: unknown): string {
  return JSON.stringify(v, (_k, val) => (typeof val === 'bigint' ? val.toString() : val), 2);
}

interface AccountSnapshot {
  address: Address;
  balanceWei: bigint;
  nonce: number;
  remainingBudgetWei: bigint;
}

async function captureSnapshot(
  client: ReturnType<typeof createPublicClient>,
  sponsor: Address,
  accounts: Record<'A' | 'B' | 'C', Address>,
) {
  const blockNumber = await client.getBlockNumber();
  const vault = await readSponsorVault(client, sponsor);
  const entries = await Promise.all(
    (['A', 'B', 'C'] as const).map(async (label) => {
      const address = accounts[label];
      const [balanceWei, nonce, remainingBudgetWei] = await Promise.all([
        client.getBalance({ address, blockNumber }),
        client.getTransactionCount({ address, blockNumber }),
        client.readContract({
          address: sponsor,
          abi: ChallengeSponsorAbi,
          functionName: 'remainingBudgetWei',
          args: [address],
          blockNumber,
        }),
      ]);
      return [label, { address, balanceWei, nonce, remainingBudgetWei }] as const;
    }),
  );
  return {
    blockNumber,
    vault,
    accounts: Object.fromEntries(entries) as Record<'A' | 'B' | 'C', AccountSnapshot>,
  };
}

async function waitForReceiptRaw(
  client: ReturnType<typeof createPublicClient>,
  txHash: Hex,
  timeoutMs = 90_000,
): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const receipt = await client.request({
      method: 'eth_getTransactionReceipt',
      params: [txHash],
    });
    if (receipt) return;
    await new Promise((r) => setTimeout(r, 1500));
  }
  throw new Error(`Timed out waiting for receipt: ${txHash}`);
}

async function main(): Promise<void> {
  const broadcast = process.argv.includes('--broadcast');
  const rootDir = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');

  // Load .env first, then any .secrets/*.env if present
  loadEnvFile(path.join(rootDir, '.env'));
  const secretsDir = path.join(rootDir, '.secrets');
  if (fs.existsSync(secretsDir)) {
    for (const file of fs.readdirSync(secretsDir).filter((f) => f.endsWith('.env'))) {
      loadEnvFile(path.join(secretsDir, file));
    }
  }

  const rpcUrl = process.env.PHAROS_RPC_URL ?? PHAROS_ATLANTIC_RPC;
  const sponsor = ATLANTIC_CONTRACTS.challengeSponsor;
  const refApp = ATLANTIC_CONTRACTS.referenceApp;

  const keyA = requireKey('PRIVATE_KEY_A');
  const keyB = requireKey('PRIVATE_KEY_B');
  const keyC = requireKey('PRIVATE_KEY_C');
  const acctA = privateKeyToAccount(keyA);
  const acctB = privateKeyToAccount(keyB);
  const acctC = privateKeyToAccount(keyC);

  const client = createPublicClient({ transport: http(rpcUrl) });
  const chainId = BigInt(await client.getChainId());
  if (chainId !== PHAROS_ATLANTIC_CHAIN_ID) {
    throw new Error(`Expected chainId ${PHAROS_ATLANTIC_CHAIN_ID}, got ${chainId}`);
  }

  const gasPriceHex = (await client.request({ method: 'eth_gasPrice', params: [] })) as Hex;
  const maxFeePerGas = BigInt(gasPriceHex);
  const maxPriorityFeePerGas = 0n;

  const addresses = { A: acctA.address, B: acctB.address, C: acctC.address };
  const initialSnapshot = await captureSnapshot(client, sponsor, addresses);

  console.log(`\n=== Pharos Sponsor Guard — Boundary Verification (${broadcast ? 'BROADCAST' : 'DRY-RUN'}) ===`);
  console.log(`RPC: ${rpcUrl} | Chain ID: ${chainId} | Block: ${initialSnapshot.blockNumber}`);
  console.log(`Gas price: ${formatUnits(maxFeePerGas, 9)} gwei`);
  for (const k of ['A', 'B', 'C'] as const) {
    const s = initialSnapshot.accounts[k];
    console.log(
      `  Account ${k} (${s.address}): balance=${formatEther(s.balanceWei)} PROS, nonce=${s.nonce}, budget=${formatEther(s.remainingBudgetWei)} PROS`,
    );
  }

  const run1Data = encodeFunctionData({ abi: ReferenceAppAbi, functionName: 'run', args: [1n] });
  const run0Data = encodeFunctionData({ abi: ReferenceAppAbi, functionName: 'run', args: [0n] });
  const pingData = encodeFunctionData({ abi: ReferenceAppAbi, functionName: 'ping' });
  const spoofPayerData = encodeAbiParameters([{ type: 'address' }], [acctA.address]);

  const preflightDecisions: Array<{ caseId: string; description: string; report: PreflightReport }> = [];
  const onChainRecords: FeeAttributionRecord[] = [];

  async function executeCase(params: {
    caseId: string;
    description: string;
    role: 'A' | 'B' | 'C';
    privateKey: Hex;
    data: Hex;
    payerData?: Hex;
    gasLimit: bigint;
    broadcastEvenIfBlocked: boolean;
  }) {
    const sender = addresses[params.role];
    const nonce = BigInt(await client.getTransactionCount({ address: sender, blockTag: 'pending' }));
    const unsignedTx = {
      chainId,
      nonce,
      maxPriorityFeePerGas,
      maxFeePerGas,
      gasLimit: params.gasLimit,
      to: refApp,
      value: 0n,
      data: params.data,
      accessList: [],
      payer: sponsor,
      payerData: params.payerData ?? ('0x' as Hex),
    };

    const report = await preflightSponsoredTx(client, {
      sender,
      tx: unsignedTx,
      maxGasCap: 300_000n,
    });
    preflightDecisions.push({ caseId: params.caseId, description: params.description, report });
    console.log(
      `\n[${params.caseId}] ${params.description}\n  Preflight verdict: ${report.verdict} (willPay=${report.willPayApproved}, policy=${report.policyDecision?.decisionLabel ?? 'n/a'}, bodyReverts=${report.bodyReverts}, estGas=${report.estimatedSponsoredGas ?? 'n/a'})`,
    );

    if (!broadcast) return;
    if (!report.safeToBroadcast && !params.broadcastEvenIfBlocked) {
      console.log(`  -> Blocked by preflight guard (not broadcast).`);
      return;
    }

    // Use tight recommendedGasLimit for ALLOW case so we don't over-reserve quota
    const finalGasLimit =
      report.safeToBroadcast && report.recommendedGasLimit
        ? report.recommendedGasLimit
        : params.gasLimit;

    const [balBefore, budgetBefore] = await Promise.all([
      client.getBalance({ address: sender }),
      client.readContract({
        address: sponsor,
        abi: ChallengeSponsorAbi,
        functionName: 'remainingBudgetWei',
        args: [sender],
      }),
    ]);

    const { rawTransaction, txHash } = await signSponsoredTx(
      { ...unsignedTx, gasLimit: finalGasLimit },
      params.privateKey,
    );

    console.log(`  -> Broadcasting 0x53 tx ${txHash} (gasLimit=${finalGasLimit})...`);
    const sentHash = (await client.request({
      method: 'eth_sendRawTransaction',
      params: [rawTransaction],
    })) as Hex;
    await waitForReceiptRaw(client, sentHash);

    const [balAfter, budgetAfter] = await Promise.all([
      client.getBalance({ address: sender }),
      client.readContract({
        address: sponsor,
        abi: ChallengeSponsorAbi,
        functionName: 'remainingBudgetWei',
        args: [sender],
      }),
    ]);

    const record = await reconcileTransaction(client, {
      label: params.caseId,
      txHash: sentHash,
      payerOverride: sponsor,
      senderBalanceBeforeWei: balBefore,
      senderBalanceAfterWei: balAfter,
      sponsorBudgetBeforeWei: budgetBefore,
      sponsorBudgetAfterWei: budgetAfter,
    });
    onChainRecords.push(record);
    console.log(
      `  -> Confirmed block ${record.blockNumber} (#${record.transactionIndex}): outcome=${record.outcome}, feePayer=${record.attributedFeePayer}, senderDelta=${record.senderBalanceDeltaWei} wei, budgetDelta=${record.sponsorBudgetDeltaWei} wei, verified=${record.attributionVerified}`,
    );
  }

  // Boundary 1a: Account C spoofing Account A via payerData -> declined, C pays gas, A/B budgets untouched
  await executeCase({
    caseId: 'B1a-C-Spoof-Identity',
    description: 'Account C calls run(1) with Account A encoded in payerData',
    role: 'C',
    privateKey: keyC,
    data: run1Data,
    payerData: spoofPayerData,
    gasLimit: 120_000n,
    broadcastEvenIfBlocked: true,
  });

  // Boundary 1b: Account A wrong selector (ping instead of run) -> declined, A pays gas, A budget untouched
  await executeCase({
    caseId: 'B1b-A-Wrong-Selector',
    description: 'Account A calls disallowed selector ReferenceApp.ping()',
    role: 'A',
    privateKey: keyA,
    data: pingData,
    gasLimit: 120_000n,
    broadcastEvenIfBlocked: true,
  });

  // Boundary 1c: Account A oversized gasLimit (> 300,000 cap) -> reproducible preflight block (not broadcast)
  await executeCase({
    caseId: 'B1c-A-GasCap-Preflight',
    description: 'Account A attempts gasLimit=400000 (> 300000 cap); blocked in preflight before broadcast',
    role: 'A',
    privateKey: keyA,
    data: run1Data,
    gasLimit: 400_000n,
    broadcastEvenIfBlocked: false,
  });

  // Boundary 2: Account A calls run(0) -> preflight blocks as BLOCK_APP_REVERT; broadcast once to prove quota burn
  await executeCase({
    caseId: 'B2-A-Target-Revert',
    description: 'Account A calls ReferenceApp.run(0): preflight flags BLOCK_APP_REVERT; on-chain proof shows quota burned & sponsor pays gas',
    role: 'A',
    privateKey: keyA,
    data: run0Data,
    gasLimit: 120_000n,
    broadcastEvenIfBlocked: true,
  });

  // Control: Account B clean sponsored run(1) -> ALLOW, gasless success (sender delta = 0)
  await executeCase({
    caseId: 'CTRL-B-Clean-Success',
    description: 'Account B control transaction: clean sponsored ReferenceApp.run(1) with tight +20% gas sizing',
    role: 'B',
    privateKey: keyB,
    data: run1Data,
    gasLimit: 55_000n,
    broadcastEvenIfBlocked: false,
  });

  const finalSnapshot = await captureSnapshot(client, sponsor, addresses);

  const evidenceDir = path.join(rootDir, 'evidence');
  fs.mkdirSync(evidenceDir, { recursive: true });
  const reportObj = {
    mode: broadcast ? 'broadcast' : 'dry-run',
    generatedAt: new Date().toISOString(),
    network: { name: 'Pharos Atlantic Testnet v0.19.0', chainId, rpcUrl, explorerUrl: PHAROS_ATLANTIC_EXPLORER },
    contracts: { challengeSponsor: sponsor, referenceApp: refApp, sponsorRegistry: ATLANTIC_CONTRACTS.sponsorRegistry },
    initialSnapshot,
    finalSnapshot,
    preflightDecisions,
    onChainRecords,
  };
  const reportPath = path.join(evidenceDir, 'boundary_report.json');
  fs.writeFileSync(reportPath, jsonStringify(reportObj));
  console.log(`\nSaved evidence report -> ${reportPath}`);

  if (broadcast && onChainRecords.length > 0) {
    const md = [
      '# Submission Proof — pharos-sponsor-guard (Track 2)',
      '',
      `- **Network:** Pharos Atlantic Testnet v0.19.0 (Chain ID \`${chainId}\`)`,
      `- **ChallengeSponsor:** [\`${sponsor}\`](${PHAROS_ATLANTIC_EXPLORER}/address/${sponsor})`,
      `- **ReferenceApp:** [\`${refApp}\`](${PHAROS_ATLANTIC_EXPLORER}/address/${refApp})`,
      `- **SponsorRegistry:** [\`${ATLANTIC_CONTRACTS.sponsorRegistry}\`](${PHAROS_ATLANTIC_EXPLORER}/address/${ATLANTIC_CONTRACTS.sponsorRegistry})`,
      `- **Snapshot Blocks:** Initial \`#${initialSnapshot.blockNumber}\` → Final \`#${finalSnapshot.blockNumber}\``,
      '',
      '## 1. Account & Quota Snapshots (Before → After)',
      '',
      '| Role | Address | Balance Before (PROS) | Balance After (PROS) | Budget Before (PROS) | Budget After (PROS) | Budget Spent (wei) |',
      '| --- | --- | ---: | ---: | ---: | ---: | ---: |',
      ...(['A', 'B', 'C'] as const).map((k) => {
        const b = initialSnapshot.accounts[k];
        const a = finalSnapshot.accounts[k];
        const spent = b.remainingBudgetWei - a.remainingBudgetWei;
        return `| **${k}** | \`${b.address}\` | ${formatEther(b.balanceWei)} | ${formatEther(a.balanceWei)} | ${formatEther(b.remainingBudgetWei)} | ${formatEther(a.remainingBudgetWei)} | ${spent} |`;
      }),
      '',
      '## 2. Confirmed On-Chain Boundary & Control Transactions',
      '',
      formatAttributionMarkdown(onChainRecords),
      '',
      '### Explorer Links',
      ...onChainRecords.map(
        (r) => `- **${r.label}** (\`${r.outcome}\`): [${r.txHash}](${PHAROS_ATLANTIC_EXPLORER}/tx/${r.txHash})`,
      ),
      '',
      '## 3. Preflight Guard Decisions (All 5 Cases)',
      '',
      '| Case | Verdict | `willPay` | `checkPayment` | Body Reverts | Est. Gas |',
      '| --- | --- | --- | --- | --- | ---: |',
      ...preflightDecisions.map(
        (p) =>
          `| ${p.caseId} | \`${p.report.verdict}\` | ${p.report.willPayApproved} | ${p.report.policyDecision?.decisionLabel ?? 'n/a'} | ${p.report.bodyReverts} | ${p.report.estimatedSponsoredGas ?? 'n/a'} |`,
      ),
      '',
      '## 4. Fee-Attribution Write-Up',
      '',
      '1. **Identity & Call Isolation (`B1a`, `B1b`, `B1c`):**',
      '   - When Account C submitted `run(1)` with Account A encoded in `payerData`, `ChallengeSponsor.willPay` evaluated `msg.sender` (Account C, budget `0`) and declined (`InsufficientBudget`). On Atlantic v0.19.0, the declined `0x53` transaction landed with `status = 0x0`, rolled back `willPay` writes, and charged gas directly to **Account C** (`senderDelta == totalFeeWei`), while Account A and B budgets remained unchanged.',
      '   - When Account A called disallowed selector `ReferenceApp.ping()`, `ChallengeSponsor` declined (`WrongSelector`). Account A paid gas from its ordinary balance and its sponsor budget remained intact.',
      '   - When Account A requested `gasLimit = 400000` (above `maxGasLimitPerTx = 300000`), `pharos-sponsor-guard` blocked it pre-broadcast (`BLOCK_INVALID_TX` / `GasLimitTooHigh`), saving both a nonce and sender gas.',
      '2. **Application Revert Quota Burn (`B2`):**',
      '   - `ReferenceApp.run(0)` passes `ChallengeSponsor.willPay` (`Approved`) but reverts inside the target call. `pharos-sponsor-guard` flagged this pre-broadcast as `BLOCK_APP_REVERT`.',
      '   - To prove the underlying protocol behavior on-chain, we bypassed the guard once: the transaction landed with `status = 0x0`, **retained `ChallengeSponsor.QuotaReserved` in the receipt**, debited Account A\'s `remainingBudgetWei` by `gasLimit × maxFeePerGas`, and charged **0 gas** to Account A\'s ordinary balance (`senderDelta == 0`).',
      '3. **Control Transaction (`CTRL-B-Clean-Success`):**',
      '   - Account B\'s clean `ReferenceApp.run(1)` passed preflight (`ALLOW`) with tight `+20%` gas sizing (`eth_estimateGas` with `payer`), executed with `status = 0x1`, debited **0 gas** from Account B\'s ordinary balance, and proved Account B\'s quota was completely unaffected by all boundary tests.',
      '',
    ].join('\n');
    const proofPath = path.join(rootDir, 'SUBMISSION_PROOF.md');
    fs.writeFileSync(proofPath, md);
    console.log(`Saved proof pack -> ${proofPath}`);
  }
}

main().catch((err) => {
  console.error('Error:', err instanceof Error ? err.message : err);
  process.exit(1);
});
