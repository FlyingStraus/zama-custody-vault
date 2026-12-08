// Wiring: viem clients + Zama SDK. MetaMask stands in for Velmora's MPC signer: the SDK only needs a
// wallet client that can send transactions and sign EIP-712 messages, so an MPC provider's signer
// adapter drops in here (see README, "Swapping MetaMask for your MPC signer").
import { ZamaSDK, indexedDBStorage } from "@zama-fhe/sdk";
import { sepolia as zamaSepolia } from "@zama-fhe/sdk/chains";
import { createConfig } from "@zama-fhe/sdk/viem";
import { web } from "@zama-fhe/sdk/web";
import { createVaultClient } from "@zama-fhe/sdk/vaults";
import { createPublicClient, createWalletClient, custom, fallback, http, type Address, type EIP1193Provider } from "viem";
import { sepolia } from "viem/chains";
import { RPC_URL } from "./config";

declare global { interface Window { ethereum?: EIP1193Provider } }

// Several public Sepolia RPCs, tried in order: one rate-limiting us no longer breaks the page.
export const publicClient = createPublicClient({
  chain: sepolia,
  transport: fallback([http(RPC_URL, { retryCount: 2 }), http("https://sepolia.drpc.org", { retryCount: 2 }), http("https://1rpc.io/sepolia", { retryCount: 2 })]),
});

export async function connectWallet(): Promise<Address> {
  if (!window.ethereum) throw new Error("No browser wallet found. Install MetaMask, or use Demo mode.");
  const [account] = (await window.ethereum.request({ method: "eth_requestAccounts" })) as Address[];
  const chainId = await window.ethereum.request({ method: "eth_chainId" });
  if (parseInt(chainId as string, 16) !== sepolia.id) {
    await window.ethereum.request({ method: "wallet_switchEthereumChain", params: [{ chainId: "0xaa36a7" }] });
  }
  return account;
}

export function makeZama(account: Address) {
  const walletClient = createWalletClient({ account, chain: sepolia, transport: custom(window.ethereum!) });
  const chain = { ...zamaSepolia, network: RPC_URL };
  const sdk = new ZamaSDK(
    createConfig({
      chains: [chain],
      relayers: { [chain.id]: web() },
      publicClient,
      walletClient,
      storage: indexedDBStorage, // keeps the decrypt keypair and permit across reloads
    }),
  );
  return { sdk, walletClient, vaults: createVaultClient(sdk) };
}
export type Zama = ReturnType<typeof makeZama>;
