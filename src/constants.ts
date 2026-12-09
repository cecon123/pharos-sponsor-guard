import { parseAbi, type Address, type Hex } from 'viem';

export const PHAROS_ATLANTIC_CHAIN_ID = 688689n;
export const PHAROS_ATLANTIC_RPC = 'https://atlantic.dplabs-internal.com';
export const PHAROS_ATLANTIC_EXPLORER = 'https://atlantic.pharosscan.xyz';

/** EIP-2718 transaction type byte for Pharos native sponsored transactions. */
export const SPONSORED_TX_TYPE = 0x53;
export const SPONSORED_TX_TYPE_HEX: Hex = '0x53';

/** Domain-separation byte appended after 0x53 for EOA payer digest. */
export const PAYER_AUTHORIZATION_MAGIC_HEX: Hex = '0x00';

/** Official deployed contracts on Pharos Atlantic Testnet v0.19.0. */
export const ATLANTIC_CONTRACTS = {
  sponsorRegistry: '0x6971878d08a820dcd2ac83a879752788ade4f6c5' as Address,
  faucetSponsor: '0x0873E89858D3B08da1B7Bd63a8846a12FfdB1356' as Address,
  targetedSponsor: '0x78e4F60a08118F57b63f063bAC296cC38a4adA66' as Address,
  challengeSponsor: '0xfa219F1493D5ee63cEbC266327E40F0A299D431B' as Address,
  referenceApp: '0x8C8bd92385A2945b1C9Dc3e6E33b4b24E09c0983' as Address,
} as const;

/** Backwards-compatible alias for sponsors. */
export const ATLANTIC_SPONSORS = {
  faucetSponsor: ATLANTIC_CONTRACTS.faucetSponsor,
  targetedSponsor: ATLANTIC_CONTRACTS.targetedSponsor,
  challengeSponsor: ATLANTIC_CONTRACTS.challengeSponsor,
} as const;

/** ERC-165 & ISponsor interface IDs from Pharos sponsored_transaction EIP. */
export const INTERFACE_IDS = {
  erc165: '0x01ffc9a7' as Hex,
  invalid: '0xffffffff' as Hex,
  sponsor: '0x1e0cf379' as Hex,
} as const;

/** ChallengeSponsor checkPayment() decision codes. */
export const CHALLENGE_DECISIONS = [
  'Approved',
  'Paused',
  'WrongChain',
  'SenderMismatch',
  'NotSingleCall',
  'WrongTarget',
  'NonZeroValue',
  'WrongSelector',
  'GasLimitTooHigh',
  'InsufficientBudget',
] as const;

export const MAX_UINT64 = (1n << 64n) - 1n;
export const MAX_UINT256 = (1n << 256n) - 1n;
export const SECP256K1_N =
  0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
export const SECP256K1_HALF_N = SECP256K1_N >> 1n;

export const ZERO_ADDRESS: Address = '0x0000000000000000000000000000000000000000';
export const EIP1967_IMPL_SLOT: Hex =
  '0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc';

export const ISponsorAbi = [
  {
    type: 'function',
    name: 'willPay',
    stateMutability: 'nonpayable',
    inputs: [
      {
        name: 'ctx',
        type: 'tuple',
        components: [
          { name: 'chainId', type: 'uint256' },
          { name: 'sender', type: 'address' },
          { name: 'nonce', type: 'uint64' },
          { name: 'gasLimit', type: 'uint64' },
          { name: 'maxFeePerGas', type: 'uint256' },
          { name: 'effectivePriorityFeePerGas', type: 'uint256' },
          {
            name: 'calls',
            type: 'tuple[]',
            components: [
              { name: 'to', type: 'address' },
              { name: 'value', type: 'uint256' },
              { name: 'data', type: 'bytes' },
            ],
          },
          { name: 'payerData', type: 'bytes' },
        ],
      },
    ],
    outputs: [{ name: 'willing', type: 'bool' }],
  },
] as const;

export const IERC165Abi = [
  {
    type: 'function',
    name: 'supportsInterface',
    stateMutability: 'view',
    inputs: [{ name: 'interfaceId', type: 'bytes4' }],
    outputs: [{ name: '', type: 'bool' }],
  },
] as const;

export const SponsorRegistryAbi = parseAbi([
  'function lockedBalanceOf(address sponsor) view returns (uint256)',
  'function maxGasPriceOf(address sponsor) view returns (uint256)',
  'function withdrawalOf(address sponsor) view returns (uint256 amount, uint256 readyBlock)',
  'function getWithdrawDelayBlocks() view returns (uint256)',
  'function paused() view returns (bool)',
]);

export const ChallengeSponsorAbi = parseAbi([
  'function allowedTarget() view returns (address)',
  'function allowedSelector() view returns (bytes4)',
  'function maxGasLimitPerTx() view returns (uint64)',
  'function paused() view returns (bool)',
  'function remainingBudgetWei(address account) view returns (uint256)',
  'function granted(address account) view returns (bool)',
  'function vaultStatus() view returns (uint256 lockedWei, uint256 maxGasPriceWei, uint256 pendingExitWei, uint256 exitReadyBlock)',
  'function checkPayment((uint256 chainId, address sender, uint64 nonce, uint64 gasLimit, uint256 maxFeePerGas, uint256 effectivePriorityFeePerGas, (address to, uint256 value, bytes data)[] calls, bytes payerData) ctx) view returns (uint8 decision, uint256 reserveWei, uint256 remainingWei)',
  'event QuotaReserved(address indexed sender, uint64 indexed nonce, uint256 reservedWei, uint256 remainingWei)',
]);

export const ReferenceAppAbi = parseAbi([
  'function run(uint256 input) returns (uint256)',
  'function ping() returns (bool)',
]);
