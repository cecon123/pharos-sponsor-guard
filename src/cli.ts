#!/usr/bin/env node
import { createPublicClient, getAddress, http, type Address, type Hex } from 'viem';
import {
  ATLANTIC_SPONSORS,
  PHAROS_ATLANTIC_CHAIN_ID,
  PHAROS_ATLANTIC_RPC,
} from './constants.js';
import { decodeSponsoredTx, signSponsoredTx } from './tx0x53.js';
import { evaluateVaultWaterLevel, inspectSponsor } from './monitor.js';
import { auditSponsorContract } from './auditor.js';
import { preflightSponsoredTx } from './preflight.js';
import { formatAttributionMarkdown, reconcileTransaction } from './attribution.js';
import { decodePharosRpcError } from './errors.js';
import { privateKeyToAccount } from 'viem/accounts';

function getArg(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx === -1 || idx + 1 >= args.length) return undefined;
  return args[idx + 1];
}

function hasFlag(args: string[], flag: string): boolean {
  return args.includes(flag);
}

function jsonStringify(value: unknown): string {
  return JSON.stringify(
    value,
    (_k, v) => (typeof v === 'bigint' ? v.toString() : v),
    2,
  );
}

function printHelp(): void {
  console.log(`pharos-sponsor-guard v0.2.0 — Pharos 0x53 Sponsored Transaction SDK, Auditor & CLI

Usage:
  pharos-sponsor-guard inspect-sponsor [--address 0x... | --all] [--rpc <url>]
  pharos-sponsor-guard audit-sponsor [--address 0x... | --all] [--spoof-sender 0x...] [--rpc <url>]
  pharos-sponsor-guard preflight --sender 0x... --payer 0x... --to 0x...
                                 [--data 0x] [--payer-data 0x] [--value 0]
                                 [--gas-limit 200000] [--max-fee 10000000000]
                                 [--max-priority-fee 0] [--nonce <n>]
                                 [--max-gas-cap <cap>] [--rpc <url>]
  pharos-sponsor-guard reconcile <txHash> [--payer 0x...] [--before <wei>] [--after <wei>] [--markdown] [--rpc <url>]
  pharos-sponsor-guard decode-tx <raw0x53Hex>
  pharos-sponsor-guard decode-error "<rpcErrorMessage>"
  pharos-sponsor-guard water-level --max-tx <M> --max-gas <G> --max-gas-price <P> --locked <L> [--pending <W>]
  pharos-sponsor-guard selfcheck [--count 256]
`);
}

async function runSelfcheck(count: number): Promise<void> {
  const testKey = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80' as Hex;
  const expectedSender = privateKeyToAccount(testKey).address;
  let leadingZeroRCount = 0;
  let leadingZeroSCount = 0;

  for (let i = 0; i < count; i++) {
    const unsigned = {
      chainId: PHAROS_ATLANTIC_CHAIN_ID,
      nonce: BigInt(i),
      maxPriorityFeePerGas: BigInt(i % 3),
      maxFeePerGas: 10_000_000_000n + BigInt(i),
      gasLimit: 50_000n + BigInt(i * 100),
      to: i % 10 === 0 ? null : ATLANTIC_SPONSORS.challengeSponsor,
      value: BigInt(i % 5),
      data: (i % 2 === 0 ? '0x' : '0xa444f5e9') as Hex,
      accessList: [],
      payer: ATLANTIC_SPONSORS.challengeSponsor,
      payerData: '0x' as Hex,
    };
    const { rawTransaction, txHash, signed } = await signSponsoredTx(unsigned, testKey);
    if (signed.r < 1n << 248n) leadingZeroRCount++;
    if (signed.s < 1n << 248n) leadingZeroSCount++;
    const decoded = await decodeSponsoredTx(rawTransaction);
    if (decoded.sender !== expectedSender || decoded.txHash !== txHash || decoded.nonce !== BigInt(i)) {
      throw new Error(`Selfcheck mismatch at iteration ${i}`);
    }
  }
  console.log(
    jsonStringify({
      passed: true,
      iterations: count,
      selectorVerified: '0x1e0cf379',
      shortScalarSignaturesEncountered: { r: leadingZeroRCount, s: leadingZeroSCount },
      canonicalRlpVerified: true,
    }),
  );
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const cmd = args[0];

  if (!cmd || cmd === '--help' || cmd === '-h') {
    printHelp();
    return;
  }

  if (cmd === 'selfcheck') {
    const count = Number(getArg(args, '--count') ?? '256');
    await runSelfcheck(count);
    return;
  }

  if (cmd === 'decode-error') {
    const msg = args.slice(1).join(' ');
    if (!msg) throw new Error('Missing "<rpcErrorMessage>" argument');
    console.log(jsonStringify(decodePharosRpcError(msg)));
    return;
  }

  if (cmd === 'decode-tx') {
    const raw = args[1] as Hex | undefined;
    if (!raw) throw new Error('Missing <raw0x53Hex> argument');
    const decoded = await decodeSponsoredTx(raw);
    console.log(jsonStringify(decoded));
    return;
  }

  if (cmd === 'water-level') {
    const report = evaluateVaultWaterLevel({
      maxTxPerBlock: BigInt(getArg(args, '--max-tx') ?? '0'),
      maxGasPerTx: BigInt(getArg(args, '--max-gas') ?? '0'),
      maxGasPrice: BigInt(getArg(args, '--max-gas-price') ?? '0'),
      lockBalance: BigInt(getArg(args, '--locked') ?? '0'),
      withdrawPendingAmount: BigInt(getArg(args, '--pending') ?? '0'),
    });
    console.log(jsonStringify(report));
    if (!report.eligibleForSponsorship) {
      process.exitCode = 2;
    }
    return;
  }

  const rpcUrl = getArg(args, '--rpc') ?? process.env.PHAROS_RPC_URL ?? PHAROS_ATLANTIC_RPC;
  const client = createPublicClient({ transport: http(rpcUrl) });

  switch (cmd) {
    case 'inspect-sponsor': {
      const targets: Array<{ label: string; address: Address }> = [];
      const single = getArg(args, '--address');
      if (single) {
        targets.push({ label: 'custom', address: getAddress(single) });
      } else {
        targets.push(
          { label: 'ChallengeSponsor (Step 2)', address: ATLANTIC_SPONSORS.challengeSponsor },
          { label: 'FaucetSponsor (Warmup)', address: ATLANTIC_SPONSORS.faucetSponsor },
          { label: 'TargetedSponsor (App Allowlist)', address: ATLANTIC_SPONSORS.targetedSponsor },
        );
      }
      const [chainId, blockNumber] = await Promise.all([client.getChainId(), client.getBlockNumber()]);
      const results = [];
      for (const t of targets) {
        const info = await inspectSponsor(client, t.address);
        results.push({ label: t.label, ...info });
      }
      console.log(jsonStringify({ rpcUrl, chainId, blockNumber, sponsors: results }));
      break;
    }

    case 'audit-sponsor': {
      const targets: Array<{ label: string; address: Address }> = [];
      const single = getArg(args, '--address');
      const spoofSenderArg = getArg(args, '--spoof-sender');
      if (single) {
        targets.push({ label: 'custom', address: getAddress(single) });
      } else {
        targets.push(
          { label: 'ChallengeSponsor (Step 2)', address: ATLANTIC_SPONSORS.challengeSponsor },
          { label: 'FaucetSponsor (Warmup)', address: ATLANTIC_SPONSORS.faucetSponsor },
          { label: 'TargetedSponsor (App Allowlist)', address: ATLANTIC_SPONSORS.targetedSponsor },
        );
      }
      const audits = [];
      for (const t of targets) {
        const audit = await auditSponsorContract(client, t.address, {
          spoofTargetSender: spoofSenderArg ? getAddress(spoofSenderArg) : undefined,
        });
        audits.push({ label: t.label, ...audit });
      }
      console.log(jsonStringify({ rpcUrl, audits }));
      if (audits.some((a) => a.verdict === 'UNSAFE')) {
        process.exitCode = 2;
      }
      break;
    }

    case 'preflight': {
      const senderArg = getArg(args, '--sender');
      const payerArg = getArg(args, '--payer');
      const toArg = getArg(args, '--to');
      if (!senderArg || !payerArg) {
        throw new Error('preflight requires --sender and --payer');
      }
      const sender = getAddress(senderArg);
      const payer = getAddress(payerArg);
      const nonceArg = getArg(args, '--nonce');
      const nonce =
        nonceArg !== undefined
          ? BigInt(nonceArg)
          : BigInt(await client.getTransactionCount({ address: sender }));
      const chainId = BigInt(await client.getChainId());

      const report = await preflightSponsoredTx(client, {
        sender,
        maxGasCap: getArg(args, '--max-gas-cap') ? BigInt(getArg(args, '--max-gas-cap')!) : undefined,
        tx: {
          chainId: chainId || PHAROS_ATLANTIC_CHAIN_ID,
          nonce,
          maxPriorityFeePerGas: BigInt(getArg(args, '--max-priority-fee') ?? '0'),
          maxFeePerGas: BigInt(getArg(args, '--max-fee') ?? '10000000000'),
          gasLimit: BigInt(getArg(args, '--gas-limit') ?? '200000'),
          to: toArg ? getAddress(toArg) : null,
          value: BigInt(getArg(args, '--value') ?? '0'),
          data: (getArg(args, '--data') ?? '0x') as Hex,
          accessList: [],
          payer,
          payerData: (getArg(args, '--payer-data') ?? '0x') as Hex,
        },
      });
      console.log(jsonStringify(report));
      if (!report.safeToBroadcast) {
        process.exitCode = 2;
      }
      break;
    }

    case 'reconcile': {
      const txHash = args[1] as Hex | undefined;
      if (!txHash) throw new Error('Missing <txHash> argument');
      const record = await reconcileTransaction(client, {
        txHash,
        payerOverride: getArg(args, '--payer') ? getAddress(getArg(args, '--payer')!) : undefined,
        senderBalanceBeforeWei: getArg(args, '--before') ? BigInt(getArg(args, '--before')!) : undefined,
        senderBalanceAfterWei: getArg(args, '--after') ? BigInt(getArg(args, '--after')!) : undefined,
      });
      if (hasFlag(args, '--markdown')) {
        console.log(formatAttributionMarkdown([record]));
      } else {
        console.log(jsonStringify(record));
      }
      break;
    }

    default:
      throw new Error(`Unknown command: ${cmd}`);
  }
}

main().catch((err) => {
  console.error('Error:', err instanceof Error ? err.message : err);
  process.exit(1);
});
