// Shared wiring for the recorded Sepolia run. The custodian's signing service is modelled by one
// server-side key (PRIVATE_KEY, testnet only), the way a custodian signs for a client account.
import { ZamaSDK, memoryStorage } from "@zama-fhe/sdk";
import { sepolia as zamaSepolia } from "@zama-fhe/sdk/chains";
import { createConfig } from "@zama-fhe/sdk/viem";
import { node } from "@zama-fhe/sdk/node";
import { createPublicClient, createWalletClient, http, parseAbi } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { sepolia } from "viem/chains";
import fs from "node:fs";

for (const line of fs.existsSync(".env") ? fs.readFileSync(".env", "utf8").split("\n") : []) {
  const m = line.match(/^([A-Z_]+)=(.*)$/);
  if (m && !process.env[m[1]]) process.env[m[1]] = m[2];
}

export const RPC_URL = process.env.RPC_URL || "https://ethereum-sepolia-rpc.publicnode.com";
export const account = privateKeyToAccount(process.env.PRIVATE_KEY as `0x${string}`);
export const publicClient = createPublicClient({ chain: sepolia, transport: http(RPC_URL) });
export const walletClient = createWalletClient({ account, chain: sepolia, transport: http(RPC_URL) });
const chain = { ...zamaSepolia, network: RPC_URL };
export const sdk = new ZamaSDK(
  createConfig({ chains: [chain], relayers: { [chain.id]: node() }, publicClient, walletClient, storage: memoryStorage }),
);

// Sepolia, vault steakhouse-usdc-high-yield (docs.zama.org/protocol/confidential-vault/reference/addresses)
export const ADDR = {
  usdc: "0x9b5Cd13b8eFbB58Dc25A05CF411D8056058aDFfF",
  cusdc: "0x7c5BF43B851c1dff1a4feE8dB225b87f2C223639",
  depositBatcher: "0x5964855395836727Cf62E32d534B54Ccd855eB03",
  redeemBatcher: "0xd06F2a95A810F25745f9dCC1EBb8755877A81726",
  cshare: "0x9A4Ae4951A756B4742ba3a330911af6c1502eA70",
  vault: "0x8c309e5F28CA7fAdE124ac2436F8d476bd6C6f74",
} as const;

export const WRAPPER_ABI = parseAbi([
  "function wrap(address to, uint256 amount) returns (bytes32)",
  "function confidentialBalanceOf(address account) view returns (bytes32)",
  "function confidentialTransferAndCall(address to, bytes32 amount, bytes inputProof, bytes data) returns (bytes32)",
]);
export const BATCHER_ABI = parseAbi([
  "function batchState(uint256 batchId) view returns (uint8)",
  "function claim(uint256 batchId, address account) returns (bytes32)",
  "event Joined(uint256 indexed batchId, address indexed account, bytes32 amount)",
]);
export const MOCK_ABI = parseAbi(["function mint(address to, uint256 amount)"]);
export const STATES = ["Pending", "Dispatched", "Finalized", "Canceled"] as const;

// The recorded run: every on-chain step with who sent it, so demo mode replays real data.
export const RUN_FILE = "run/run.json";
export type Step = {
  id: string; title: string; tx?: `0x${string}`; block?: string; time?: string; from?: string;
  contract?: string; batchId?: string; handle?: string; note?: string; clear?: string;
};
export function loadRun(): { network: string; signer: string; amount: string; steps: Step[] } {
  return fs.existsSync(RUN_FILE)
    ? JSON.parse(fs.readFileSync(RUN_FILE, "utf8"))
    : { network: "sepolia", signer: account.address, amount: "", steps: [] };
}
export function saveRun(run: ReturnType<typeof loadRun>) {
  fs.writeFileSync(RUN_FILE, JSON.stringify(run, null, 2));
}
export async function record(run: ReturnType<typeof loadRun>, s: Step) {
  if (s.tx) {
    const r = await publicClient.waitForTransactionReceipt({ hash: s.tx });
    const b = await publicClient.getBlock({ blockNumber: r.blockNumber });
    s.block = r.blockNumber.toString();
    s.time = new Date(Number(b.timestamp) * 1000).toISOString();
    s.from = r.from;
    if (r.status !== "success") throw new Error(`${s.id} reverted: ${s.tx}`);
  }
  run.steps = run.steps.filter((x) => x.id !== s.id).concat(s);
  saveRun(run);
  console.log(`${s.id}: ${s.tx ?? ""} ${s.note ?? ""}`);
  return s;
}
