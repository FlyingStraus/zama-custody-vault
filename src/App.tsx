import { useEffect, useMemo, useState } from "react";
import { decodeEventLog, parseAbi, type Address, type Hex } from "viem";
import { getDelegationExpiryContract, type EncryptedValue } from "@zama-fhe/sdk";
import { sepolia as zamaSepolia } from "@zama-fhe/sdk/chains";
import type { PreparedJoin } from "@zama-fhe/sdk/vaults";
import { ADDR, AUDITOR, CLIENT, HALCYON, PARTNER, VAULT, CHAIN_ID, fmt, short, txUrl, addrUrl, DECIMALS, ADDRESS_BOOK, EXPLORER, type Contact } from "./config";
const batchUrl = `${EXPLORER}/address/${ADDR.depositBatcher}#events`;
const HIDDEN = "•••••";
const ZERO = "0x0000000000000000000000000000000000000000000000000000000000000000";
import { connectWallet, makeZama, publicClient, type Zama } from "./zama";
import { exportLog, loadLog, noteStep, saveLog, txStep, type Step } from "./runlog";
import { EXPLAIN } from "./explain";

const MOCK_ABI = parseAbi(["function mint(address to, uint256 amount)", "function balanceOf(address) view returns (uint256)"]);
const BATCHER_ABI = parseAbi([
  "event Joined(uint256 indexed batchId, address indexed account, bytes32 amount)",
  "function currentBatchId() view returns (uint256)",
  "function batchCreatedAt(uint256) view returns (uint256)",
  "function batchMinBatchAge(uint256) view returns (uint256)",
  "function batchState(uint256) view returns (uint8)",
  "function batchDispatchedAt(uint256) view returns (uint256)",
]);
const ACCESS_CONTRACTS = [
  { addr: ADDR.cshare, label: "Vault position (cShare)" },
  { addr: ADDR.cusdc, label: "Confidential USDC (cUSDC)" },
] as const;
const PRESETS = [{ label: "2 h", days: 2 / 24 }, { label: "7 days", days: 7 }, { label: "30 days", days: 30 }, { label: "90 days", days: 90 }];
type Grant = { contract: Address; label: string; delegate: Address; name: string; expiry: bigint };
const BOOK_KEY = "velmora-book-v1";
const loadBook = (): Contact[] => { try { const x = JSON.parse(localStorage.getItem(BOOK_KEY) || "null"); return Array.isArray(x) ? x : ADDRESS_BOOK; } catch { return ADDRESS_BOOK; } };
const saveBook = (b: Contact[]) => { try { localStorage.setItem(BOOK_KEY, JSON.stringify(b)); } catch {} };
const isAddr = (a: string) => /^0x[0-9a-fA-F]{40}$/.test(a);

/** Countdown to the next deposit batch cut-off, read straight from the batcher (no wallet needed). */
function useNextBatch() {
  const [info, setInfo] = useState<{ id: bigint; at: number }>();
  const [now, setNow] = useState(() => Math.floor(Date.now() / 1000));
  useEffect(() => {
    const read = async () => {
      try {
        const id = await publicClient.readContract({ address: ADDR.depositBatcher, abi: BATCHER_ABI, functionName: "currentBatchId" });
        const [c, a] = await Promise.all([
          publicClient.readContract({ address: ADDR.depositBatcher, abi: BATCHER_ABI, functionName: "batchCreatedAt", args: [id] }),
          publicClient.readContract({ address: ADDR.depositBatcher, abi: BATCHER_ABI, functionName: "batchMinBatchAge", args: [id] }),
        ]);
        setInfo({ id, at: Number(c + a) });
      } catch {}
    };
    read(); const r = setInterval(read, 60000); const s = setInterval(() => setNow(Math.floor(Date.now() / 1000)), 1000);
    return () => { clearInterval(r); clearInterval(s); };
  }, []);
  return info ? { id: info.id, left: info.at - now } : undefined;
}
const mmss = (s: number) => s <= 0 ? "now (waiting for the operator)" : `${Math.floor(s / 3600) ? Math.floor(s / 3600) + "h " : ""}${String(Math.floor((s % 3600) / 60)).padStart(2, "0")}m ${String(s % 60).padStart(2, "0")}s`;

function NextBatchNote() {
  const nb = useNextBatch();
  return <div className="mut">{nb ? <>Sent now, this joins batch <b>#{String(nb.id)}</b>, which closes in <b className="mono">{mmss(nb.left)}</b>. Until then it can be cancelled.</> : "Reading the batch schedule…"}</div>;
}
function BatchClock() {
  const nb = useNextBatch();
  return <div className="clock" title="Read from the deposit batcher: batchCreatedAt + batchMinBatchAge">
    {nb ? <>Next deposit batch <a href={batchUrl} target="_blank" rel="noreferrer"><b>#{String(nb.id)}</b></a> closes in <b className="mono">{mmss(nb.left)}</b></> : "Reading the batch schedule…"}</div>;
}
const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e)).split("\n")[0].slice(0, 220);

export default function App() {
  const [mode, setMode] = useState<"live" | "demo">(() => (new URLSearchParams(location.search).get("mode") === "live" ? "live" : "demo"));
  return (
    <div className="app">
      <header>
        <div><b>{PARTNER}</b><span className="mut"> · Confidential yield · client <b>{CLIENT}</b></span></div>
        <div className="seg" role="tablist" aria-label="Mode">
          <button role="tab" aria-selected={mode === "demo"} onClick={() => setMode("demo")}>Demo (replay)</button>
          <button role="tab" aria-selected={mode === "live"} onClick={() => setMode("live")}>Live (MetaMask)</button>
        </div>
      </header>
      <BatchClock />
      {mode === "live" ? <Live /> : <Demo />}
      <footer className="mut">Sepolia testnet · vault {VAULT.id} · Zama SDK 3.9.2 · fictional partner and client</footer>
    </div>
  );
}

/* ---------------- Live mode ---------------- */
function Live() {
  const [account, setAccount] = useState<Address>();
  const [z, setZ] = useState<Zama>();
  const [log, setLog] = useState<Step[]>(loadLog);
  const [busy, setBusy] = useState("");
  const [err, setErr] = useState("");
  const [usdc, setUsdc] = useState<bigint>();
  const [clear, setClear] = useState<Record<string, string>>({});
  const [readBy, setReadBy] = useState<Record<string, string>>({});
  const [amount, setAmount] = useState("250000");
  const [prepared, setPrepared] = useState<PreparedJoin>();
  const [batch, setBatch] = useState<any>();
  const [grants, setGrants] = useState<Grant[]>([]);
  const [grantContract, setGrantContract] = useState<Address>(ADDR.cshare);
  const [grantDays, setGrantDays] = useState("7");
  const [book, setBook] = useState<Contact[]>(loadBook);
  const [to, setTo] = useState<string>(AUDITOR);
  const [custom, setCustom] = useState("");
  const [newName, setNewName] = useState("");
  const [sel, setSel] = useState<number>(-1);
  const delegates = useMemo(() => {
    const m = new Map<string, Contact>();
    for (const c of book) m.set(c.addr.toLowerCase(), c);
    for (const s of log) if (s.kind === "grant" && s.detail?.startsWith("delegate ")) {
      const a = s.detail.slice(9, 51) as Address; if (!m.has(a.toLowerCase())) m.set(a.toLowerCase(), { name: "Not in address book", addr: a, role: "custom" });
    }
    return [...m.values()];
  }, [book, log]);
  const target = (to === "__custom" ? custom : to) as Address;
  const inBook = book.some((c) => c.addr.toLowerCase() === target.toLowerCase());
  const isAuditor = !!account && delegates.some((c) => c.addr.toLowerCase() === account.toLowerCase()) && account.toLowerCase() !== HALCYON.toLowerCase();
  const isClient = account?.toLowerCase() === HALCYON.toLowerCase();
  const amt = BigInt(Math.max(0, Math.floor(Number(amount) || 0))) * 10n ** BigInt(DECIMALS);

  const push = (s: Step) => setLog((l) => { const n = [...l, s]; saveLog(n); setSel(n.length - 1); return n; });
  // The latest batch Halcyon joined: from the chain (Joined events), so it is right even if the log missed it.
  const [chainJoin, setChainJoin] = useState<{ batchId: string; tx: Hex }>();
  const logJoin = [...log].reverse().find((s) => s.kind === "join" && s.batchId);
  const latestId = [chainJoin?.batchId, logJoin?.batchId].filter(Boolean).map((x) => BigInt(x!)).sort((a, b) => (a > b ? -1 : 1))[0];
  const lastJoin = latestId !== undefined ? { batchId: latestId.toString() } : undefined;
  const batchRef = lastJoin ? { chainId: CHAIN_ID, batcher: ADDR.depositBatcher as Address, batchId: BigInt(lastJoin.batchId) } : undefined;

  async function run(label: string, f: () => Promise<void>) {
    setBusy(label); setErr("");
    try { await f(); } catch (e) { setErr(`${label}: ${errMsg(e)}`); } finally { setBusy(""); }
  }
  async function connect() {
    await run("Connect", async () => { const a = await connectWallet(); setAccount(a); setZ(makeZama(a)); });
  }
  const disconnect = () => run("Disconnect", async () => {
    try { await window.ethereum?.request({ method: "wallet_revokePermissions", params: [{ eth_accounts: {} }] } as any); } catch {}
    try { z?.sdk.dispose(); } catch {}
    setAccount(undefined); setZ(undefined); setClear({}); setPrepared(undefined); setBatch(undefined);
  });
  useEffect(() => {
    const eth = window.ethereum; if (!eth) return;
    const h = (accs: unknown) => { const a = (accs as Address[])[0]; setAccount(a); setZ(a ? makeZama(a) : undefined); setClear({}); setReadBy({}); };
    eth.on?.("accountsChanged", h); return () => eth.removeListener?.("accountsChanged", h);
  }, []);

  async function refresh() {
    setUsdc(await publicClient.readContract({ address: ADDR.usdc, abi: MOCK_ABI, functionName: "balanceOf", args: [HALCYON] }));
    setGrants(await readGrants(delegates));
  }
  useEffect(() => { refresh().catch(() => {}); }, [account, delegates.length]);

  // Batch tracker: read Halcyon's joins and the batch state straight from the batcher every 15 s.
  useEffect(() => {
    let stop = false;
    const tick = async () => {
      try {
        const head = await publicClient.getBlockNumber();
        const joins = await publicClient.getLogs({ address: ADDR.depositBatcher, event: BATCHER_ABI[0], args: { account: HALCYON }, fromBlock: head > 5000n ? head - 5000n : 0n, toBlock: head });
        const last = joins[joins.length - 1];
        if (last && !stop) {
          const id = last.args.batchId!.toString();
          setChainJoin({ batchId: id, tx: last.transactionHash });
          if (!loadLog().some((s) => s.kind === "join" && s.batchId === id))
            push(await txStep("join", `Join deposit batch #${id} with an encrypted amount`, last.transactionHash, { batchId: id, handle: last.args.amount }));
        }
        const id = last ? last.args.batchId! : latestId;
        if (id === undefined) return;
        const [st, created, minAge, dispatchedAt] = await Promise.all([
          publicClient.readContract({ address: ADDR.depositBatcher, abi: BATCHER_ABI, functionName: "batchState", args: [id] }),
          publicClient.readContract({ address: ADDR.depositBatcher, abi: BATCHER_ABI, functionName: "batchCreatedAt", args: [id] }),
          publicClient.readContract({ address: ADDR.depositBatcher, abi: BATCHER_ABI, functionName: "batchMinBatchAge", args: [id] }),
          publicClient.readContract({ address: ADDR.depositBatcher, abi: BATCHER_ABI, functionName: "batchDispatchedAt", args: [id] }),
        ]);
        const state = (["pending", "dispatched", "finalized", "canceled"] as const)[st];
        let b: any = { state, dispatchableAt: created + minAge, dispatchedAt, batchId: id };
        if (z) { try { const r = await z.vaults.readBatch({ chainId: CHAIN_ID, batcher: ADDR.depositBatcher, batchId: id }, HALCYON); b = { ...r, ...b, actions: r.actions, exchangeRate: (r as any).exchangeRate }; } catch {} }
        if (stop) return; setBatch(b);
        const order = ["pending", "dispatched", "finalized"];
        for (const s of ["dispatched", "finalized"] as const)
          if (order.indexOf(state) >= order.indexOf(s) && !loadLog().some((x) => x.kind === s && x.batchId === id.toString()))
            push(noteStep(s, `Batch #${id} ${s}`, { batchId: id.toString(),
              detail: s === "dispatched" && dispatchedAt ? `dispatched at ${new Date(Number(dispatchedAt) * 1000).toISOString()}` : b.exchangeRate ? `exchange rate ${b.exchangeRate.rate} / 10^${b.exchangeRate.decimals}` : "read from batchState" }));
      } catch {}
    };
    tick(); const iv = setInterval(tick, 15000); return () => { stop = true; clearInterval(iv); };
  }, [z]);

  const mint = () => run("Mint", async () => {
    const tx = await z!.walletClient.writeContract({ address: ADDR.usdc, abi: MOCK_ABI, functionName: "mint", args: [HALCYON, amt], chain: undefined, account: account! });
    push(await txStep("mint", `Mint ${fmt(amt)} mock USDC (testnet only)`, tx)); await refresh();
  });
  const shield = () => run("Shield", async () => {
    const t = z!.sdk.createWrappedToken(ADDR.cusdc);
    const a = await t.approveUnderlying(amt);
    push(await txStep("approve", `Approve the cUSDC wrapper for ${fmt(amt)} USDC`, a.txHash));
    const w = await t.wrap(amt);
    push(await txStep("shield", `Shield ${fmt(amt)} USDC into cUSDC`, w.txHash)); await refresh();
  });
  const prepare = () => run("Prepare", async () => { setPrepared(await z!.vaults.prepareDeposit(VAULT, { account: account!, amount: amt })); });
  const send = () => run("Sign and send", async () => {
    for (const c of prepared!.calls) {
      const tx = await z!.walletClient.sendTransaction({ to: c.to, data: c.data, value: 0n, account: account!, chain: undefined });
      const r = await publicClient.waitForTransactionReceipt({ hash: tx });
      let batchId: string | undefined, handle: string | undefined;
      for (const l of r.logs) {
        if (l.address.toLowerCase() !== ADDR.depositBatcher.toLowerCase()) continue;
        try { const d = decodeEventLog({ abi: BATCHER_ABI, data: l.data, topics: l.topics }); batchId = d.args.batchId.toString(); handle = d.args.amount; } catch {}
      }
      push(await txStep(c.kind === "join" ? "join" : "approve", c.kind === "join" ? `Join deposit batch ${batchId ?? ""} with an encrypted amount` : "Operator approval for the router", tx, { batchId, handle }));
    }
    setPrepared(undefined);
  });
  const cancel = () => run("Cancel", async () => {
    const c = z!.vaults.prepareQuit(batchRef!);
    const tx = await z!.walletClient.sendTransaction({ to: c.to, data: c.data, value: 0n, account: account!, chain: undefined });
    push(await txStep("quit", `Cancel: leave batch ${batchRef!.batchId}`, tx, { batchId: batchRef!.batchId.toString() }));
  });
  const claim = () => run("Claim", async () => {
    const c = z!.vaults.prepareClaim(batchRef!, HALCYON);
    const tx = await z!.walletClient.sendTransaction({ to: c.to, data: c.data, value: 0n, account: account!, chain: undefined });
    push(await txStep("claim", `Claim vault shares from batch ${batchRef!.batchId}`, tx, { batchId: batchRef!.batchId.toString() }));
  });
  const decryptOwn = (addr: Address, label: string) => run("Decrypt", async () => {
    const t = z!.sdk.createToken(addr);
    const handle = (await t.confidentialBalanceOf(HALCYON)) as EncryptedValue;
    if (handle === ZERO) { setClear((c) => ({ ...c, [addr]: "0" })); setReadBy((r) => ({ ...r, [addr]: "client" })); return; } // no encrypted value yet: it is simply 0
    const v = await t.balanceOf(HALCYON);
    setClear((c) => ({ ...c, [addr]: fmt(v) })); setReadBy((r) => ({ ...r, [addr]: "client" }));
    push(noteStep("decrypt-own", `${CLIENT} decrypts its ${label}: ${fmt(v)}`, { handle, clear: fmt(v), to: addr }));
  });
  const grant = () => run("Grant", async () => {
    if (!isAddr(target)) throw new Error("Enter a valid address (0x + 40 hex characters)");
    const days = Number(grantDays);
    if (!(days * 24 >= 1)) throw new Error("Access must last at least 1 hour (Zama's minimum)");
    if (!inBook && !confirm(`${short(target)} is not in Velmora's address book. In production this needs a second approver. Continue?`)) return;
    const exp = new Date(Date.now() + days * 86400000 + 5 * 60000);
    const r = await z!.sdk.delegations.delegateDecryption({ contractAddress: grantContract, delegateAddress: target, expirationDate: exp });
    const label = ACCESS_CONTRACTS.find((c) => c.addr === grantContract)!.label;
    const who = book.find((c) => c.addr.toLowerCase() === target.toLowerCase())?.name ?? short(target);
    push(await txStep("grant", `Grant ${who} read access to ${label} for ${days >= 1 ? days + " days" : Math.round(days * 24) + " h"} (until ${exp.toISOString().slice(0, 16).replace("T", " ")} UTC)`, r.txHash, { to: grantContract, detail: `delegate ${target}` }));
    await refresh();
  });
  const revoke = (g: Grant) => run("Revoke", async () => {
    const r = await z!.sdk.delegations.revokeDelegation({ contractAddress: g.contract, delegateAddress: g.delegate });
    push(await txStep("revoke", `Revoke ${g.name}'s access to ${g.label}`, r.txHash, { to: g.contract, detail: `delegate ${g.delegate}` }));
    await refresh();
  });
  const addContact = () => {
    if (!isAddr(custom) || !newName.trim()) { setErr("Address book: enter a name and a valid address"); return; }
    const b = [...book.filter((c) => c.addr.toLowerCase() !== custom.toLowerCase()), { name: newName.trim(), addr: custom as Address, role: "pre-approved" }];
    setBook(b); saveBook(b); setTo(custom); setNewName("");
  };
  const auditorRead = (contract: Address, label: string) => run("Auditor decrypt", async () => {
    const t = z!.sdk.createToken(contract);
    const st = await z!.sdk.delegations.getStatus({ contractAddress: contract, delegatorAddress: HALCYON, delegateAddress: account! });
    if (!st.isActive) {
      push(noteStep("auditor-denied", `No permission: ${short(account)} has no active grant from ${CLIENT} for the ${label}`, { to: contract, from: account, detail: st.expiryTimestamp ? `grant ended ${new Date(Number(st.expiryTimestamp) * 1000).toISOString()}` : "never granted, or revoked" }));
      return;
    }
    const handle = (await t.confidentialBalanceOf(HALCYON)) as EncryptedValue;
    if (handle === ZERO) { setClear((c) => ({ ...c, [contract]: "0" })); setReadBy((r) => ({ ...r, [contract]: "auditor" })); push(noteStep("auditor-decrypt", `Auditor ${short(account)} reads ${CLIENT}'s ${label}: 0`, { clear: "0", to: contract, from: account })); return; }
    try {
      const v = await t.decryptBalanceAs({ delegatorAddress: HALCYON });
      setClear((c) => ({ ...c, [contract]: fmt(v) })); setReadBy((r) => ({ ...r, [contract]: "auditor" }));
      push(noteStep("auditor-decrypt", `Auditor decrypts ${CLIENT}'s ${label}: ${fmt(v)}`, { clear: fmt(v), to: contract, from: AUDITOR }));
    } catch (e) {
      push(noteStep("auditor-denied", `Auditor is refused ${CLIENT}'s ${label}: ${errMsg(e).slice(0, 90)}`, { to: contract, from: AUDITOR }));
    }
  });

  const claimed = !!lastJoin && log.some((s) => s.kind === "claim" && s.batchId === lastJoin.batchId);
  const now = Math.floor(Date.now() / 1000);
  const due = batch?.dispatchableAt ? Number(batch.dispatchableAt) - now : undefined;
  const shown = sel >= 0 ? log[sel] : log[log.length - 1];

  return (
    <main className="grid">
      <section className="col">
        <div className="card">
          <h2>Signer</h2>
          {!account ? <button className="primary" onClick={connect} disabled={!!busy}>Connect MetaMask</button> : (
            <p>Connected <a href={addrUrl(account)} target="_blank">{short(account)}</a> <button className="chip" onClick={disconnect} disabled={!!busy}>Disconnect</button> ·{" "}
              {isClient ? `${CLIENT}'s account` : isAuditor ? "the auditor" : <span className="warn">not a demo account</span>}
              <br /><span className="mut">MetaMask stands in for {PARTNER}'s MPC signer. Any signer that signs transactions and EIP-712 messages fits.</span></p>
          )}
        </div>

        <div className="card">
          <h2>Holdings · {CLIENT} <a className="mut" href={addrUrl(HALCYON)} target="_blank">{short(HALCYON)}</a></h2>
          <Row k="USDC" v={usdc === undefined ? "…" : fmt(usdc)} tag="Public" />
          <Row k="cUSDC" v={clear[ADDR.cusdc] ?? HIDDEN} tag={readBy[ADDR.cusdc] === "auditor" ? "Read by the auditor (granted)" : `Encrypted · only ${CLIENT}`}
            act={isClient && <button onClick={() => decryptOwn(ADDR.cusdc, "cUSDC balance")} disabled={!!busy}>Decrypt</button>} />
          <Row k="Vault position (cShare)" v={clear[ADDR.cshare] ?? HIDDEN} tag={readBy[ADDR.cshare] === "auditor" ? "Read by the auditor (granted)" : `Encrypted · only ${CLIENT}`}
            act={isClient && <button onClick={() => decryptOwn(ADDR.cshare, "vault position")} disabled={!!busy}>Decrypt</button>} />
        </div>

        {isClient && <div className="card">
          <h2>Allocate to confidential yield</h2>
          <label className="amt">Amount <input inputMode="numeric" value={amount} onChange={(e) => setAmount(e.target.value.replace(/[^0-9]/g, ""))} /> USDC</label>
          <ol className="steps">
            <li><button onClick={mint} disabled={!!busy}>1 · Mint mock USDC</button> <span className="mut">testnet only</span></li>
            <li><button onClick={shield} disabled={!!busy}>2 · Shield into cUSDC</button> <span className="mut">approve + wrap · amount public</span></li>
            <li><button onClick={prepare} disabled={!!busy}>3 · Prepare the deposit</button> <span className="mut">unsigned calls from the SDK</span></li>
          </ol>
          {prepared && <div className="prep">
            <b>Prepared transactions</b> <span className="mut">(what {PARTNER}'s policy must allow)</span>
            {prepared.calls.map((c, i) => <div key={i} className="call"><code>{c.kind}</code> → <a href={addrUrl(c.to)} target="_blank">{short(c.to)}</a> {c.to.toLowerCase() === ADDR.cusdc.toLowerCase() ? "cUSDC.confidentialTransferAndCall" : ""} · amount <b>encrypted</b> · {c.data.length / 2 - 1} bytes</div>)}
            <NextBatchNote />
            <div className="approved">Approved by ops@velmora · 2 of 2 <span className="mut">(stand-in for the policy engine)</span></div>
            <button className="primary" onClick={send} disabled={!!busy}>4 · Sign and send</button>
          </div>}
        </div>}

        {batchRef && <div className="card">
          <h2>Batch <a href={batchUrl} target="_blank" rel="noreferrer">#{lastJoin!.batchId}</a> <span className="mut">deposit batcher {short(ADDR.depositBatcher)}</span></h2>
          <p>State: <b>{batch?.state ?? "reading…"}</b>{batch?.state === "pending" && due !== undefined && <> · cut-off {due > 0 ? `in ${Math.ceil(due / 60)} min` : "reached, waiting for the operator"}</>}</p>
          {batch?.state === "finalized" && <p className="mut">Settled: the batch total is in the vault. Claim to receive {CLIENT}'s vault shares (anyone may send the claim; on Sepolia Zama's operator sometimes does it for you).</p>}
          <div className="row-btns">
            {isClient && (batch?.actions ? batch.actions.includes("quit") : batch?.state === "pending") && <button onClick={cancel} disabled={!!busy}>Cancel (quit)</button>}
            {isClient && !claimed && (batch?.actions ? batch.actions.includes("claim") : batch?.state === "finalized") && <button onClick={claim} disabled={!!busy}>Claim shares</button>}
            {claimed && <span className="mut">Shares claimed into {CLIENT}'s account (cShare). Decrypt the vault position above to see how many.</span>}
            {!claimed && batch?.state === "finalized" && batch?.actions && !batch.actions.includes("claim") && <span className="mut">Shares delivered (claim is permissionless; Zama's operator sent it).</span>}
            {batch?.state === "dispatched" && <span className="mut">Closed{batch.dispatchedAt ? ` at ${new Date(Number(batch.dispatchedAt) * 1000).toISOString().slice(11, 16)} UTC` : ""}; waiting for Zama to decrypt the total and settle (usually a few minutes).</span>}
          </div>
        </div>}

        <div className="card">
          <h2>Read access <span className="mut">who may decrypt {CLIENT}'s values, and until when</span></h2>
          {isClient && <div className="grantform">
            <label>To <select value={to} onChange={(e) => setTo(e.target.value)}>
              {book.map((c) => <option key={c.addr} value={c.addr}>{c.name} · {short(c.addr)}</option>)}
              <option value="__custom">Other address…</option></select></label>
            {to === "__custom" && <>
              <input className="addr" placeholder="0x…" value={custom} onChange={(e) => setCustom(e.target.value.trim())} />
              <input placeholder="Name (to add to the book)" value={newName} onChange={(e) => setNewName(e.target.value)} />
              <button onClick={addContact} disabled={!isAddr(custom) || !newName.trim()}>Add to address book</button>
              {isAddr(custom) && !inBook && <span className="warn">Not in the address book: needs a second approver in production</span>}
            </>}
            <label>Read <select value={grantContract} onChange={(e) => setGrantContract(e.target.value as Address)}>{ACCESS_CONTRACTS.map((c) => <option key={c.addr} value={c.addr}>{c.label}</option>)}</select></label>
            <label>For <input className="days" inputMode="decimal" value={grantDays} onChange={(e) => setGrantDays(e.target.value.replace(/[^0-9.]/g, ""))} /> days</label>
            <span className="chips">{PRESETS.map((p) => <button key={p.label} className="chip" onClick={() => setGrantDays(String(+p.days.toFixed(4)))}>{p.label}</button>)}</span>
            <button className="primary" onClick={grant} disabled={!!busy}>Grant access</button>
          </div>}
          <p className="mut">Active grants, read from Zama's ACL contract on every load:</p>
          {grants.filter((g) => g.expiry > BigInt(now)).length === 0 ? <p className="mut">None.</p> :
            grants.filter((g) => g.expiry > BigInt(now)).map((g) => <div key={g.contract + g.delegate} className="grant">
              <span><b>{g.name}</b> {short(g.delegate)} · {g.label} · until {new Date(Number(g.expiry) * 1000).toISOString().slice(0, 16).replace("T", " ")} UTC</span>
              {isClient && <button onClick={() => revoke(g)} disabled={!!busy}>Revoke</button>}
            </div>)}
          {isAuditor && <div className="row-btns">{ACCESS_CONTRACTS.map((c) => <button key={c.addr} onClick={() => auditorRead(c.addr, c.label)} disabled={!!busy}>As {short(account)}: read {CLIENT}'s {c.label}</button>)}</div>}
        </div>
        {busy && <p className="busy">{busy}… confirm in MetaMask if asked.</p>}
        {err && <p className="err">{err}</p>}
      </section>
      <Side log={log} shown={shown} onSel={setSel} sel={sel} extra={<>
        <button onClick={() => exportLog(log)} disabled={!log.length}>Export run.json</button>
        <button onClick={() => { if (confirm("Clear the local run log?")) { setLog([]); saveLog([]); } }}>Clear log</button></>} />
    </main>
  );
}

async function readGrants(people: Contact[]): Promise<Grant[]> {
  const out: Grant[] = [];
  for (const p of people) for (const c of ACCESS_CONTRACTS) {
    const call = getDelegationExpiryContract(zamaSepolia.aclContractAddress as Address, HALCYON, p.addr, c.addr);
    const expiry = (await publicClient.readContract(call as any)) as bigint;
    if (expiry > 0n) out.push({ contract: c.addr, label: c.label, delegate: p.addr, name: p.name, expiry });
  }
  return out;
}

function Row({ k, v, tag, act }: { k: string; v: string; tag: string; act?: React.ReactNode }) {
  return <div className="hrow"><span>{k}</span><span className="val">{v}</span><span className={tag === "Public" ? "tag pub" : "tag enc"}>{tag}</span><span>{act}</span></div>;
}

/* ---------------- Side panel: explainer + log (both modes) ---------------- */
function Side({ log, shown, sel, onSel, extra, verified }: { log: Step[]; shown?: Step; sel: number; onSel: (i: number) => void; extra?: React.ReactNode; verified?: Record<string, boolean> }) {
  const ex = shown ? EXPLAIN[shown.kind] : undefined;
  return (
    <aside className="col">
      <div className="card explain">
        <h2>{shown ? shown.title : "What happens at each step"}</h2>
        {ex ? <dl>
          <dt>Who sent it</dt><dd>{ex.who}</dd>
          <dt>What the chain shows</dt><dd>{ex.shows}</dd>
          <dt>Who can decrypt, by what</dt><dd>{ex.decrypt}</dd>
          <dt>How and when</dt><dd>{ex.how}</dd>
        </dl> : <p className="mut">Each step will show who sent it, what is public, who can decrypt and how.</p>}
        {shown?.tx && <p><a href={txUrl(shown.tx)} target="_blank">View transaction on Etherscan ↗</a>{verified && shown.tx in verified && <span className={verified[shown.tx] ? "ok" : "err"}> {verified[shown.tx] ? "verified on-chain ✓" : "not found"}</span>}</p>}
        {shown?.handle && <p className="mut">Handle on-chain: <code>{short(shown.handle)}</code></p>}
      </div>
      <div className="card">
        <h2>Run log <span className="mut">{log.length} steps</span></h2>
        <ol className="log">{log.map((s, i) => <li key={i} className={i === (sel < 0 ? log.length - 1 : sel) ? "on" : ""} onClick={() => onSel(i)}>
          <span className="mut">{s.time.slice(11, 16)}</span> {s.title}{s.tx && <> · <a href={txUrl(s.tx)} target="_blank" onClick={(e) => e.stopPropagation()}>{short(s.tx)}</a></>}{s.batchId && <> · <a href={batchUrl} target="_blank" rel="noreferrer" onClick={(e) => e.stopPropagation()}>batch #{s.batchId}</a></>}</li>)}</ol>
        <div className="row-btns">{extra}</div>
      </div>
    </aside>
  );
}

/* ---------------- Demo mode: replay the recorded run ---------------- */
function Demo() {
  const [steps, setSteps] = useState<Step[]>();
  const [i, setI] = useState(0);
  const [verified, setVerified] = useState<Record<string, boolean>>({});
  const [err, setErr] = useState("");
  useEffect(() => {
    fetch("./run.json").then((r) => r.json()).then((d) => setSteps(d.steps)).catch(() => setErr("No recorded run yet (public/run.json). Make one in Live mode, then Export run."));
  }, []);
  useEffect(() => {
    const s = steps?.[i]; if (!s?.tx || s.tx in verified) return;
    publicClient.getTransactionReceipt({ hash: s.tx as Hex }).then((r) => setVerified((v) => ({ ...v, [s.tx!]: r.status === "success" }))).catch(() => setVerified((v) => ({ ...v, [s.tx!]: false })));
  }, [steps, i]);
  const upto = useMemo(() => steps?.slice(0, i + 1) ?? [], [steps, i]);
  if (err) return <main className="grid"><section className="col"><div className="card"><p>{err}</p></div></section></main>;
  if (!steps) return <main className="grid"><section className="col"><div className="card"><p>Loading the recorded run…</p></div></section></main>;
  const pick = (k: Step["kind"]) => [...upto].reverse().find((s) => s.kind === k);
  const pos = pick("decrypt-own");
  return (
    <main className="grid">
      <section className="col">
        <div className="card">
          <h2>Replay of our Sepolia run</h2>
          <p className="mut">No wallet needed. Every step below happened on Sepolia; each transaction links to Etherscan and is re-checked on-chain as you step through. Decrypted values are shown as recorded, since decrypting needs {CLIENT}'s key.</p>
          <div className="row-btns">
            <button onClick={() => setI(Math.max(0, i - 1))} disabled={i === 0}>← Back</button>
            <span>Step {i + 1} of {steps.length}</span>
            <button className="primary" onClick={() => setI(Math.min(steps.length - 1, i + 1))} disabled={i === steps.length - 1}>Next →</button>
          </div>
        </div>
        <div className="card">
          <h2>Holdings · {CLIENT} <a className="mut" href={addrUrl(HALCYON)} target="_blank">{short(HALCYON)}</a></h2>
          <Row k="Shielded so far (cUSDC)" v={pick("shield") ? "yes" : "—"} tag="Public" />
          <Row k="Deposit batch" v={pick("join")?.batchId ?? "—"} tag="Public" />
          <Row k="Deposit amount" v={pick("join") ? HIDDEN : "—"} tag={`Encrypted · only ${CLIENT}`} />
          <Row k="Batch state" v={pick("finalized") ? "finalized" : pick("dispatched") ? "dispatched" : pick("join") ? "pending" : "—"} tag="Public" />
          <Row k="Vault position" v={pos?.clear ?? (pick("claim") || pick("finalized") ? HIDDEN : "—")} tag={pos ? `Decrypted by ${CLIENT} at ${pos.time.slice(11, 16)}` : `Encrypted · only ${CLIENT}`} />
          <Row k="Auditor access" v={pick("revoke") && upto.lastIndexOf(pick("revoke")!) > upto.lastIndexOf(pick("grant")!) ? "revoked" : pick("grant") ? "granted" : "—"} tag="Public (ACL)" />
        </div>
      </section>
      <Side log={upto} shown={steps[i]} sel={i} onSel={setI} verified={verified} />
    </main>
  );
}
