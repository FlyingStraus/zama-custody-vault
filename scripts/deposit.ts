// Step 1 of the recorded run: the custodian deposits a client's idle USDC into the confidential vault.
// mint (testnet faucet) → approve → wrap (shield, public) → join deposit batch (encrypted amount).
import { decodeEventLog, erc20Abi } from "viem";
import { account, ADDR, BATCHER_ABI, MOCK_ABI, WRAPPER_ABI, loadRun, record, saveRun, sdk, walletClient, publicClient } from "./common.ts";

const AMOUNT = BigInt(process.env.AMOUNT_USDC || "250000") * 1_000_000n; // 6 decimals
const run = loadRun();
run.amount = AMOUNT.toString();
saveRun(run);

const bal = await publicClient.getBalance({ address: account.address });
if (bal === 0n) throw new Error(`signer ${account.address} has no Sepolia ETH yet`);

await record(run, { id: "mint", title: "Testnet only: mint mock USDC to the client account", contract: ADDR.usdc,
  tx: await walletClient.writeContract({ address: ADDR.usdc, abi: MOCK_ABI, functionName: "mint", args: [account.address, AMOUNT] }) });

await record(run, { id: "approve", title: "Approve the cUSDC wrapper to take the USDC", contract: ADDR.usdc,
  tx: await walletClient.writeContract({ address: ADDR.usdc, abi: erc20Abi, functionName: "approve", args: [ADDR.cusdc, AMOUNT] }) });

await record(run, { id: "wrap", title: "Shield: wrap USDC into confidential cUSDC (amount public here)", contract: ADDR.cusdc,
  tx: await walletClient.writeContract({ address: ADDR.cusdc, abi: WRAPPER_ABI, functionName: "wrap", args: [account.address, AMOUNT] }) });

const enc = await sdk.encrypt({ values: [{ type: "euint64", value: AMOUNT }], contractAddress: ADDR.cusdc, userAddress: account.address });
const joinTx = await walletClient.writeContract({ address: ADDR.cusdc, abi: WRAPPER_ABI, functionName: "confidentialTransferAndCall",
  args: [ADDR.depositBatcher, enc.encryptedValues[0]!, enc.inputProof, "0x"] });
const receipt = await publicClient.waitForTransactionReceipt({ hash: joinTx });
let batchId = 0n, handle = "";
for (const log of receipt.logs) {
  if (log.address.toLowerCase() !== ADDR.depositBatcher.toLowerCase()) continue;
  try { const d = decodeEventLog({ abi: BATCHER_ABI, data: log.data, topics: log.topics });
    if (d.eventName === "Joined") { batchId = d.args.batchId; handle = d.args.amount; } } catch {}
}
await record(run, { id: "join", title: "Join the deposit batch with an encrypted amount", contract: ADDR.cusdc, tx: joinTx,
  batchId: batchId.toString(), handle, note: `deposit batch ${batchId}` });
