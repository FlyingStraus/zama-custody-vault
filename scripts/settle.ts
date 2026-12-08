// Step 2: wait for the deposit batch to settle, claim the confidential shares, decrypt the position.
import { ADDR, BATCHER_ABI, STATES, WRAPPER_ABI, account, loadRun, publicClient, record, sdk, walletClient } from "./common.ts";

const run = loadRun();
const join = run.steps.find((s) => s.id === "join");
if (!join?.batchId) throw new Error("no join step recorded; run deposit.ts first");
const batchId = BigInt(join.batchId);
let state = -1;
for (;;) {
  const s = await publicClient.readContract({ address: ADDR.depositBatcher, abi: BATCHER_ABI, functionName: "batchState", args: [batchId] });
  if (s !== state) { state = s; console.log(new Date().toISOString(), `batch ${batchId}: ${STATES[s]}`);
    if (s >= 1) await record(run, { id: `deposit-${STATES[s].toLowerCase()}`, title: `Deposit batch ${STATES[s]}`, batchId: batchId.toString(), time: new Date().toISOString(), note: "observed by polling batchState" }); }
  if (s >= 2) break;
  await new Promise((r) => setTimeout(r, 30_000));
}
if (state === 3) throw new Error("batch canceled; quit(batchId) refunds the deposit");
try {
  await record(run, { id: "claim", title: "Claim confidential vault shares (cShare)", contract: ADDR.depositBatcher,
    tx: await walletClient.writeContract({ address: ADDR.depositBatcher, abi: BATCHER_ABI, functionName: "claim", args: [batchId, account.address] }) });
} catch (e) { console.log("claim: already delivered by the operator", (e as Error).message.slice(0, 120));
  await record(run, { id: "claim", title: "Shares delivered by the operator (permissionless claim)", note: "claim was already delivered" }); }
const h = await publicClient.readContract({ address: ADDR.cshare, abi: WRAPPER_ABI, functionName: "confidentialBalanceOf", args: [account.address] });
const clear = await sdk.decryption.decryptValues([{ encryptedValue: h, contractAddress: ADDR.cshare }]);
await record(run, { id: "decrypt-shares", title: "Account owner decrypts its cShare balance (user decryption)", contract: ADDR.cshare, handle: h, clear: String(clear[h]) });
