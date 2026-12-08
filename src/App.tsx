import { useCallback, useEffect, useMemo, useState } from "react";
import { decodeEventLog, pad, parseAbi, toEventSelector, type Address, type Hex } from "viem";
import { ACL_TOPICS, decodeDelegatedForUserDecryption, decodeRevokedDelegationForUserDecryption, type EncryptedValue } from "@zama-fhe/sdk";
import { sepolia as zamaSepolia } from "@zama-fhe/sdk/chains";
import { ADDR, CHAIN_ID, CLIENT, EXPLORER, HALCYON, PARTNER, VAULT, ADDRESS_BOOK, DECIMALS, addrUrl, fmt, short, txUrl, type Contact } from "./config";
import { connectWallet, makeZama, publicClient, type Zama } from "./zama";
import { exportLog, loadLog, noteStep, saveLog, txStep, type Step } from "./runlog";
import { requestApproval, type PolicyDecision } from "./policy";

/* ---------- chain constants ---------- */
const ACL = zamaSepolia.aclContractAddress as Address;
const ZERO = "0x0000000000000000000000000000000000000000000000000000000000000000";
const ERC20 = parseAbi(["function mint(address to, uint256 amount)", "function balanceOf(address) view returns (uint256)"]);
const BATCHER = parseAbi([
  "event Joined(uint256 indexed batchId, address indexed account, bytes32 amount)",
  "event Quit(uint256 indexed batchId, address indexed account, bytes32 amount)",
  "event Claimed(uint256 indexed batchId, address indexed account, bytes32 amount)",
  "function currentBatchId() view returns (uint256)",
  "function batchCreatedAt(uint256) view returns (uint256)",
  "function batchMinBatchAge(uint256) view returns (uint256)",
  "function batchState(uint256) view returns (uint8)",
  "function batchDispatchedAt(uint256) view returns (uint256)",
]);
const EV = { Joined: BATCHER[0], Quit: BATCHER[1], Claimed: BATCHER[2] };
const STATES = ["pending", "closed", "settled", "canceled"] as const;
const SHIELDED = [
  { addr: ADDR.cusdc, sym: "cUSDC", label: "cUSDC balance" },
  { addr: ADDR.cshare, sym: "cShare", label: "vault shares" },
] as const;
const batchUrl = `${EXPLORER}/address/${ADDR.depositBatcher}#events`;
const when = (sec: number | bigint) => new Date(Number(sec) * 1000).toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e)).split("\n")[0].slice(0, 200);
const isAddr = (a: string) => /^0x[0-9a-fA-F]{40}$/.test(a);
const units = (v: string) => BigInt(Math.max(0, Math.floor(Number(v) || 0))) * 10n ** BigInt(DECIMALS);
const same = (a?: string, b?: string) => !!a && !!b && a.toLowerCase() === b.toLowerCase();

/** Logs over the last ~maxBlocks, in 5,000-block pages (the public RPC's limit). */
async function scanLogs(q: { address: Address; event?: any; args?: any; topics?: any[] }, maxBlocks = 30000n) {
  const head = await publicClient.getBlockNumber();
  const out: any[] = [];
  for (let to = head; to > head - maxBlocks && to > 0n; to -= 5000n) {
    const from = to > 4999n ? to - 4999n : 0n;
    let page: any[] = [];
    for (let attempt = 0; ; attempt++) {
      try {
        page = q.event
          ? await publicClient.getLogs({ address: q.address, event: q.event, args: q.args, fromBlock: from, toBlock: to })
          : ((await publicClient.request({ method: "eth_getLogs", params: [{ address: q.address, topics: q.topics, fromBlock: `0x${from.toString(16)}`, toBlock: `0x${to.toString(16)}` }] } as any)) as any[]);
        break;
      } catch (e) { if (attempt >= 2) throw e; await new Promise((r) => setTimeout(r, 600 * (attempt + 1))); }
    }
    out.unshift(...page);
  }
  return out;
}
/** Event history from Blockscout's public Sepolia API (an indexer: full history, one request, no key). */
const BLOCKSCOUT = "https://eth-sepolia.blockscout.com/api";
type BsLog = { address: Hex; topics: Hex[]; data: Hex; blockNumber: bigint; transactionHash: Hex; time: number };
async function bsLogs(address: Address, topic0: Hex, filters: { topic1?: Hex; topic2?: Hex } = {}): Promise<BsLog[]> {
  const q = new URLSearchParams({ module: "logs", action: "getLogs", fromBlock: "0", toBlock: "latest", address, topic0 });
  if (filters.topic1) { q.set("topic1", filters.topic1); q.set("topic0_1_opr", "and"); }
  if (filters.topic2) { q.set("topic2", filters.topic2); q.set("topic0_2_opr", "and"); }
  const r = await fetch(`${BLOCKSCOUT}?${q}`);
  const j = await r.json();
  if (j.message !== "OK" && !(Array.isArray(j.result) && j.result.length === 0)) throw new Error(`Blockscout: ${j.message}`);
  return (j.result as any[]).map((l) => ({ address: l.address, topics: (l.topics as (Hex | null)[]).filter(Boolean) as Hex[], data: l.data,
    blockNumber: BigInt(l.blockNumber), transactionHash: l.transactionHash, time: Number(BigInt(l.timeStamp)) }));
}
const topicOf = (ev: any) => toEventSelector(ev);
const blockTime = async (bn: bigint | string) => Number((await publicClient.getBlock({ blockNumber: BigInt(bn) })).timestamp);

/* ---------- shared UI ---------- */
function Shield({ size = 14 }: { size?: number }) {
  return <svg className="shield" width={size} height={size} viewBox="0 0 24 24" aria-label="shielded" role="img">
    <path d="M12 2 4 5v6c0 5 3.4 9.4 8 11 4.6-1.6 8-6 8-11V5l-8-3Z" fill="currentColor" /><path d="m8.5 12 2.5 2.5 4.5-5" stroke="var(--bg)" strokeWidth="2" fill="none" strokeLinecap="round" strokeLinejoin="round" /></svg>;
}
function useNextBatch() {
  const [info, setInfo] = useState<{ id: bigint; at: number; age: number }>();
  const [now, setNow] = useState(() => Math.floor(Date.now() / 1000));
  useEffect(() => {
    const read = async () => {
      try {
        const id = await publicClient.readContract({ address: ADDR.depositBatcher, abi: BATCHER, functionName: "currentBatchId" });
        const [c, a] = await Promise.all([
          publicClient.readContract({ address: ADDR.depositBatcher, abi: BATCHER, functionName: "batchCreatedAt", args: [id] }),
          publicClient.readContract({ address: ADDR.depositBatcher, abi: BATCHER, functionName: "batchMinBatchAge", args: [id] }),
        ]);
        setInfo({ id, at: Number(c + a), age: Number(a) });
      } catch {}
    };
    read(); const r = setInterval(read, 10000); const s = setInterval(() => setNow(Math.floor(Date.now() / 1000)), 1000);
    return () => { clearInterval(r); clearInterval(s); };
  }, []);
  if (!info) return undefined;
  // Past the cut-off the batch waits a minute or two for Zama's operator; show the next one right away
  // (its cut-off is about one batch age later) so the timer never stalls.
  if (info.at - now <= 0) return { id: info.id + 1n, left: info.at + info.age - now, estimate: true, closing: info.id };
  return { id: info.id, left: info.at - now, estimate: false, closing: undefined as bigint | undefined };
}
const clock = (s: number) => s <= 0 ? "closing now" : `${Math.floor(s / 3600) ? Math.floor(s / 3600) + "h " : ""}${String(Math.floor((s % 3600) / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;

function useWallet() {
  const [account, setAccount] = useState<Address>();
  const [z, setZ] = useState<Zama>();
  const connect = useCallback(async () => { const a = await connectWallet(); setAccount(a); setZ(makeZama(a)); }, []);
  const disconnect = useCallback(async () => {
    try { await window.ethereum?.request({ method: "wallet_revokePermissions", params: [{ eth_accounts: {} }] } as any); } catch {}
    try { z?.sdk.dispose(); } catch {}
    setAccount(undefined); setZ(undefined);
  }, [z]);
  useEffect(() => {
    const eth = window.ethereum; if (!eth) return;
    const h = (accs: unknown) => { const a = (accs as Address[])[0]; setAccount(a); setZ(a ? makeZama(a) : undefined); };
    eth.on?.("accountsChanged", h); return () => eth.removeListener?.("accountsChanged", h);
  }, []);
  return { account, z, connect, disconnect };
}

/* ---------- app shell ---------- */
type Page = "account" | "watcher" | "replay";
const pageFromHash = (): Page => { const h = location.hash.slice(1); return h === "watcher" || h === "replay" ? h : "account"; };
export default function App() {
  const [page, setPage] = useState<Page>(pageFromHash);
  useEffect(() => { const h = () => setPage(pageFromHash()); addEventListener("hashchange", h); return () => removeEventListener("hashchange", h); }, []);
  const go = (p: Page) => { location.hash = p; setPage(p); };
  const w = useWallet();
  const [log, setLog] = useState<Step[]>(loadLog);
  const push = useCallback((s: Step) => setLog((l) => { if (s.tx && l.some((x) => x.tx === s.tx && x.kind === s.kind)) return l; const n = [...l, s]; saveLog(n); return n; }), []);
  const [showLog, setShowLog] = useState(false);
  const [err, setErr] = useState("");
  const nb = useNextBatch();
  return (
    <div className="app">
      <header className="top">
        <div className="brand"><b>{PARTNER}</b><span className="mut"> · confidential yield</span></div>
        <nav className="pages">
          <button aria-pressed={page === "account"} onClick={() => go("account")}>{CLIENT}</button>
          <button aria-pressed={page === "watcher"} onClick={() => go("watcher")}>Watcher</button>
          <button aria-pressed={page === "replay"} onClick={() => go("replay")}>Replay</button>
        </nav>
        <div className="acct">
          {w.account ? <><a className="mono" href={addrUrl(w.account)} target="_blank" rel="noreferrer">{short(w.account)}</a><button className="ghost" onClick={() => w.disconnect()}>Disconnect</button></>
            : page !== "replay" && <button className="pri" onClick={() => w.connect().catch((e) => setErr(errMsg(e)))}>Connect wallet</button>}
        </div>
      </header>
      <div className="next"><span className="pulse" /> Next deposit batch {nb ? <><a href={batchUrl} target="_blank" rel="noreferrer">#{String(nb.id)}</a> closes in <b className="mono">{nb.estimate ? "≈ " : ""}{clock(nb.left)}</b>{nb.closing !== undefined && <span className="mut"> · #{String(nb.closing)} is closing now</span>}</> : "…"}</div>
      {err && <p className="err" onClick={() => setErr("")} title="Click to dismiss">{err}</p>}
      {page === "account" && <AccountPage w={w} push={push} setErr={setErr} />}
      {page === "watcher" && <WatcherPage w={w} push={push} setErr={setErr} />}
      {page === "replay" && <Replay />}
      <div className="logbar"><button className="ghost" onClick={() => setShowLog(!showLog)}>{showLog ? "Hide" : "Show"} activity log ({log.length})</button></div>
      {showLog && <section className="card">
        <ol className="log">{log.map((s, i) => <li key={i}><span className="mono mut">{s.time.slice(11, 16)}</span> {s.title}{s.tx && <> · <a href={txUrl(s.tx)} target="_blank" rel="noreferrer">{short(s.tx)}</a></>}</li>)}</ol>
        <div className="row"><button onClick={() => exportLog(log)} disabled={!log.length}>Export run.json</button>
          <button className="ghost" onClick={() => { if (confirm("Clear the activity log in this browser?")) { setLog([]); saveLog([]); } }}>Clear</button></div>
      </section>}
      <footer className="mut">Sepolia testnet · vault {VAULT.id} · Zama SDK 3.9.2 · {PARTNER}, {CLIENT} and the watchers are fictional</footer>
    </div>
  );
}
type W = ReturnType<typeof useWallet>;
type PageProps = { w: W; push: (s: Step) => void; setErr: (s: string) => void };
type Run = (label: string, f: () => Promise<void>) => Promise<void>;

/* ---------- balances ---------- */
function Balances({ owner, decrypt }: { owner: Address; decrypt: (addr: Address) => Promise<string> }) {
  const [usdc, setUsdc] = useState<bigint>();
  const [shown, setShown] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState("");
  useEffect(() => { setShown({}); const t = () => publicClient.readContract({ address: ADDR.usdc, abi: ERC20, functionName: "balanceOf", args: [owner] }).then(setUsdc).catch(() => {}); t(); const i = setInterval(t, 15000); return () => clearInterval(i); }, [owner]);
  return <div className="balances">
    <div className="bal"><span className="sym">USDC</span><b className="mono">{usdc === undefined ? "…" : fmt(usdc)}</b><span className="mut small">public</span></div>
    {SHIELDED.map((s) => <div key={s.addr} className="bal">
      <span className="sym"><Shield /> {s.sym}</span>
      <b className="mono">{shown[s.addr] ?? <span className="dots">••••••</span>}</b>
      {shown[s.addr] !== undefined ? <span className="mut small">decrypted for you · <button className="link" onClick={() => setShown((x) => { const n = { ...x }; delete n[s.addr]; return n; })}>hide</button></span>
        : <button className="small-btn" disabled={!!busy} onClick={async () => { setBusy(s.addr); try { const v = await decrypt(s.addr); setShown((x) => ({ ...x, [s.addr]: v })); } catch {} finally { setBusy(""); } }}>{busy === s.addr ? "Decrypting…" : "Decrypt"}</button>}
    </div>)}
  </div>;
}

/* ---------- Halcyon's page ---------- */
function AccountPage({ w, push, setErr }: PageProps) {
  const { account, z } = w;
  const [tab, setTab] = useState<"deposit" | "watchers">("deposit");
  const [busy, setBusy] = useState("");
  const run: Run = async (label, f) => { setBusy(label); setErr(""); try { await f(); } catch (e) { setErr(`${label}: ${errMsg(e)}`); } finally { setBusy(""); } };
  const decryptOwn = async (addr: Address) => {
    try {
      const t = z!.sdk.createToken(addr);
      const h = (await t.confidentialBalanceOf(HALCYON)) as EncryptedValue;
      if (h === ZERO) return "0";
      const v = fmt(await t.balanceOf(HALCYON));
      push(noteStep("decrypt-own", `${CLIENT} decrypts its ${addr === ADDR.cshare ? "vault shares" : "cUSDC"}: ${v}`, { handle: h, clear: v, to: addr }));
      return v;
    } catch (e) { setErr(`Decrypt: ${errMsg(e)}`); throw e; }
  };
  if (!account) return <div className="card center"><p>Connect {CLIENT}'s wallet to deposit and manage watchers.</p><p className="mut small">MetaMask stands in for {PARTNER}'s MPC signer.</p><button className="pri" onClick={() => w.connect().catch((e) => setErr(errMsg(e)))}>Connect wallet</button></div>;
  if (!same(account, HALCYON)) return <div className="card center"><p>This wallet isn't {CLIENT}'s account ({short(HALCYON)}).</p><p className="mut small">Watchers use the Watcher page.</p></div>;
  return <>
    <Balances owner={HALCYON} decrypt={decryptOwn} />
    <div className="tabs"><button aria-pressed={tab === "deposit"} onClick={() => setTab("deposit")}>Deposit</button><button aria-pressed={tab === "watchers"} onClick={() => setTab("watchers")}>Watchers</button></div>
    {tab === "deposit" ? <DepositTab z={z!} account={account} push={push} run={run} busy={busy} /> : <WatchersTab z={z!} push={push} run={run} busy={busy} />}
  </>;
}

/** One row per batch: every join into the same batch adds to one encrypted position, and cancel (quit) returns all of it. */
type Tx = { batchId: bigint; joins: { tx: Hex; at: number }[]; earlier?: { count: number; quitTx: Hex; at: number }; state: string; quitTx?: Hex; claimTx?: Hex; claimedBy?: string; dispatchedAt?: number };
function DepositTab({ z, account, push, run, busy }: { z: Zama; account: Address; push: (s: Step) => void; run: Run; busy: string }) {
  const [from, setFrom] = useState<"USDC" | "cUSDC">("USDC");
  const [amount, setAmount] = useState("250000");
  const [policy, setPolicy] = useState<{ phase: "asking" | "done"; d?: PolicyDecision }>();
  const [txs, setTxs] = useState<Tx[]>();
  const nb = useNextBatch();
  const amt = units(amount);

  const refreshTxs = useCallback(async () => {
    const viaBs = async (ev: any) => (await bsLogs(ADDR.depositBatcher, topicOf(ev), { topic2: pad(HALCYON) })).map((l) =>
      ({ ...l, args: decodeEventLog({ abi: BATCHER, data: l.data, topics: l.topics as any }).args }));
    const get = async (ev: any) => { try { return await viaBs(ev); } catch { return await scanLogs({ address: ADDR.depositBatcher, event: ev, args: { account: HALCYON } }, 10000n); } };
    const joins = await get(EV.Joined), quits = await get(EV.Quit), claims = await get(EV.Claimed);
    const list: Tx[] = [];
    const ids = [...new Set(joins.map((j: any) => j.args.batchId as bigint))].sort((a, b) => (a > b ? -1 : 1)).slice(0, 6);
    for (const id of ids) {
      const mine = joins.filter((j: any) => j.args.batchId === id);
      const lastJoin = mine[mine.length - 1];
      const [st, d] = await Promise.all([
        publicClient.readContract({ address: ADDR.depositBatcher, abi: BATCHER, functionName: "batchState", args: [id] }),
        publicClient.readContract({ address: ADDR.depositBatcher, abi: BATCHER, functionName: "batchDispatchedAt", args: [id] }),
      ]);
      const qs = quits.filter((x: any) => x.args.batchId === id), q = qs[qs.length - 1];
      const quitAfterLastJoin = q && BigInt(q.blockNumber) >= BigInt(lastJoin.blockNumber);
      const c = claims.find((x: any) => x.args.batchId === id);
      let claimedBy: string | undefined;
      if (c) { const tx = await publicClient.getTransaction({ hash: c.transactionHash }); claimedBy = same(tx.from, HALCYON) ? "you" : "Zama's operator"; }
      // A cancel (quit) empties the position; only deposits after the last cancel are still in the batch.
      const active = q && !quitAfterLastJoin ? mine.filter((j: any) => BigInt(j.blockNumber) > BigInt(q.blockNumber)) : mine;
      const cancelledBefore = q && !quitAfterLastJoin ? mine.length - active.length : 0;
      const js = [];
      for (const j of active) js.push({ tx: j.transactionHash as Hex, at: j.time ?? await blockTime(j.blockNumber) });
      list.push({ batchId: id, joins: js, earlier: cancelledBefore ? { count: cancelledBefore, quitTx: q.transactionHash, at: q.time ?? await blockTime(q.blockNumber) } : undefined, state: quitAfterLastJoin ? "canceled" : STATES[st], quitTx: quitAfterLastJoin ? q.transactionHash : undefined, claimTx: c?.transactionHash, claimedBy, dispatchedAt: Number(d) || undefined });
    }
    setTxs(list);
  }, []);
  useEffect(() => { refreshTxs().catch(() => setTxs((x) => x ?? [])); const i = setInterval(() => refreshTxs().catch(() => {}), 10000); return () => clearInterval(i); }, [refreshTxs]);

  const send = async (c: { to: Address; data: Hex }) => z.walletClient.sendTransaction({ to: c.to, data: c.data, value: 0n, account, chain: undefined });
  const mint = () => run("Get test USDC", async () => {
    const tx = await z.walletClient.writeContract({ address: ADDR.usdc, abi: ERC20, functionName: "mint", args: [HALCYON, amt], chain: undefined, account });
    push(await txStep("mint", `Mint ${fmt(amt)} mock USDC (testnet only)`, tx));
  });
  const shield = () => run("Shield", async () => {
    const t = z.sdk.createWrappedToken(ADDR.cusdc);
    const a = await t.approveUnderlying(amt); push(await txStep("approve", `Approve the cUSDC wrapper for ${fmt(amt)} USDC`, a.txHash));
    const r = await t.wrap(amt); push(await txStep("shield", `Shield ${fmt(amt)} USDC into cUSDC`, r.txHash));
  });
  // One click: the SDK prepares the unsigned call (encrypting the amount in the browser), the wallet signs it.
  // In production, a custodian's policy engine would approve the prepared call before its MPC signer signs.
  const deposit = () => run("Deposit", async () => {
    setPolicy(undefined);
    const prepared = await z.vaults.prepareDeposit(VAULT, { account, amount: amt });
    // MOCK policy API: the prepared, unsigned call goes to Velmora for approval before signing.
    setPolicy({ phase: "asking" });
    const d = await requestApproval({ account, calls: prepared.calls.map((c) => ({ to: c.to, data: c.data })), amount: amt });
    setPolicy({ phase: "done", d });
    push(noteStep("approve", `MOCK policy API: ${d.approved ? "approved" : "rejected"} (${d.requestId})`, { detail: d.checks.map((c) => `${c.ok ? "✓" : "✗"} ${c.rule}`).join("; ") }));
    if (!d.approved) throw new Error("Velmora's policy rejected this transaction (mock)");
    for (const c of prepared.calls) {
      const tx = await send(c);
      try {
        const r = await publicClient.waitForTransactionReceipt({ hash: tx, timeout: 180000 });
        let batchId: string | undefined, handle: string | undefined;
        for (const l of r.logs) { if (!same(l.address, ADDR.depositBatcher)) continue; try { const d = decodeEventLog({ abi: BATCHER, data: l.data, topics: l.topics }); if (d.eventName === "Joined") { batchId = String(d.args.batchId); handle = d.args.amount; } } catch {} }
        push(await txStep(c.kind === "join" ? "join" : "approve", c.kind === "join" ? `Deposit into batch #${batchId} (amount encrypted)` : "Operator approval", tx, { batchId, handle }));
      } catch {
        push(noteStep(c.kind === "join" ? "join" : "approve", `Deposit sent, confirmation not read yet (RPC busy): ${short(tx)}`, { tx }));
      }
    }
    await refreshTxs().catch(() => {});
  });
  const cancel = (t: Tx) => run("Cancel", async () => {
    const tx = await send(z.vaults.prepareQuit({ chainId: CHAIN_ID, batcher: ADDR.depositBatcher, batchId: t.batchId }));
    push(await txStep("quit", `Cancel deposit in batch #${t.batchId}`, tx, { batchId: String(t.batchId) })); await refreshTxs();
  });
  const claim = (t: Tx) => run("Claim", async () => {
    const tx = await send(z.vaults.prepareClaim({ chainId: CHAIN_ID, batcher: ADDR.depositBatcher, batchId: t.batchId }, HALCYON));
    push(await txStep("claim", `Claim vault shares from batch #${t.batchId}`, tx, { batchId: String(t.batchId) })); await refreshTxs();
  });

  return <>
    <section className="card swap">
      <div className="swaprow">
        <label className="amount"><span className="mut small">Amount</span>
          <input inputMode="numeric" value={amount} onChange={(e) => { setAmount(e.target.value.replace(/[^0-9]/g, "")) }} /></label>
        <div className="tokens">
          <button aria-pressed={from === "USDC"} onClick={() => { setFrom("USDC") }}>USDC</button>
          <button aria-pressed={from === "cUSDC"} onClick={() => { setFrom("cUSDC") }}><Shield size={12} /> cUSDC</button>
        </div>
      </div>
      {from === "USDC" ? <>
        <p className="hint">USDC → <Shield size={12} /> cUSDC. Instant, any time. The shielded amount is public.</p>
        <div className="row"><button className="pri big" onClick={shield} disabled={!!busy}>{busy === "Shield" ? "Confirm in your wallet…" : `Shield ${fmt(amt)} USDC`}</button>
          <button className="ghost" onClick={mint} disabled={!!busy}>Get test USDC</button></div>
      </> : <>
        <p className="hint"><Shield size={12} /> cUSDC → vault. Joins batch {nb ? <b>#{String(nb.id)}</b> : "…"}, closing in <b className="mono">{nb ? clock(nb.left) : "…"}</b>. The amount is encrypted in your browser.</p>
        <button className="pri big" onClick={deposit} disabled={!!busy}>{busy !== "Deposit" ? `Deposit ${fmt(amt)} cUSDC` : !policy ? "Encrypting the amount…" : policy.phase === "asking" ? "Asking Velmora's policy API…" : "Approved · confirm in your wallet…"}</button>
        {policy && <div className="policy">
          <div className="small"><span className="mockbadge">MOCK</span> Velmora policy API {policy.phase === "asking" ? "· checking the prepared transaction…" : <>· {policy.d!.approved ? <b className="ok">approved</b> : <b className="no">rejected</b>} <span className="mono mut">{policy.d!.requestId}</span></>}</div>
          {policy.d && <ul>{policy.d.checks.map((c) => <li key={c.rule} className="small">{c.ok ? "✓" : "✗"} {c.rule}</li>)}<li className="small mut">Approvers: {policy.d.approvers.join(", ")}</li></ul>}
          <div className="small mut">Simulated in the browser. In production this check is enforced at Velmora's MPC signer, so it can't be skipped.</div>
        </div>}
      </>}
    </section>
    <section className="card">
      <h3>Your deposits</h3>
      {!txs ? <p className="mut small">Reading the batcher…</p> : txs.length === 0 ? <p className="mut small">No deposits yet.</p> : txs.map((t) => <div key={String(t.batchId)} className={`tx ${t.state}`}>
        <div className="txmain">
          <span className={`status ${t.state}`}>{t.state === "settled" ? <span className="ching">✓</span> : t.state === "canceled" ? "×" : <span className="pulse wait" />}</span>
          <div><b>Batch <a href={batchUrl} target="_blank" rel="noreferrer">#{String(t.batchId)}</a></b> <span className="mut small">· <Shield size={11} /> amount encrypted</span>
            <div className="mut small">{t.joins.length > 1 ? `${t.joins.length} deposits: ` : "Deposited "}{t.joins.map((j, k) => <span key={j.tx}>{k ? ", " : ""}{when(j.at)} <a href={txUrl(j.tx)} target="_blank" rel="noreferrer">↗</a></span>)}
              {t.state === "pending" && nb && nb.id === t.batchId && <> · closes in <span className="mono">{clock(nb.left)}</span></>}
              {t.state === "closed" && <> · batch closed{t.dispatchedAt ? ` ${when(t.dispatchedAt)}` : ""}, settling…</>}
              {t.state === "settled" && (t.claimTx ? <> · shares received ({t.claimedBy === "you" ? "you claimed" : "delivered by Zama's operator"}) <a href={txUrl(t.claimTx)} target="_blank" rel="noreferrer">↗</a></> : <> · settled, shares on the way</>)}
              {t.state === "canceled" && t.quitTx && <> · cancelled <a href={txUrl(t.quitTx)} target="_blank" rel="noreferrer">↗</a></>}</div>
            {t.earlier && <div className="mut small">Earlier in this batch: {t.earlier.count} deposit{t.earlier.count > 1 ? "s" : ""} cancelled {when(t.earlier.at)} <a href={txUrl(t.earlier.quitTx)} target="_blank" rel="noreferrer">↗</a> (already returned)</div>}</div>
        </div>
        <div className="txact">
          {t.state === "pending" && <button onClick={() => { if (t.joins.length < 2 || confirm(`Cancel returns everything you deposited in batch #${t.batchId} (${t.joins.length} deposits), not just one. Continue?`)) cancel(t); }} disabled={!!busy} title="Returns your whole position in this batch">{t.joins.length > 1 ? `Cancel all ${t.joins.length}` : "Cancel"}</button>}
          {t.state === "closed" && <button disabled title="Available once the batch settles">Claim shares</button>}
          {t.state === "settled" && !t.claimTx && <button className="pri" onClick={() => claim(t)} disabled={!!busy}>{busy === "Claim" ? "Confirm in your wallet…" : "Claim shares"}</button>}
          {t.state === "settled" && t.claimTx && <span className="claimed">✓ Claimed</span>}
        </div>
      </div>)}
    </section>
  </>;
}

/* Grants. Who has access and until when: a direct ACL read per (delegate, contract), always reliable.
   When it was granted: the latest grant event, best effort (log search can fail on the public RPC). */
type GrantRow = { delegate: Address; contract: Address; grantedAt?: number; expiry: bigint; tx?: Hex };
const EXPIRY_ABI = parseAbi(["function getUserDecryptionDelegationExpirationDate(address,address,address) view returns (uint64)"]);
const expiryOf = (delegator: Address, delegate: Address, contract: Address) =>
  publicClient.readContract({ address: ACL, abi: EXPIRY_ABI, functionName: "getUserDecryptionDelegationExpirationDate", args: [delegator, delegate, contract] });
async function grantEvents(delegator: Address): Promise<{ l: any; e: ReturnType<typeof decodeDelegatedForUserDecryption> }[]> {
  try {
    const logs = await bsLogs(ACL, ACL_TOPICS[0] as Hex, { topic1: pad(delegator) });
    const g = logs.map((l) => ({ l, e: decodeDelegatedForUserDecryption(l) })).filter((x) => x.e);
    if (g.length || logs.length === 0) return g;
  } catch {}
  try {
    const logs = await scanLogs({ address: ACL, topics: [[...ACL_TOPICS], pad(delegator)] }, 15000n);
    return logs.map((l) => ({ l, e: decodeDelegatedForUserDecryption(l) })).filter((x) => x.e);
  } catch { return []; }
}
async function readGrants(delegator: Address, candidates: Address[]): Promise<GrantRow[]> {
  const ev = await grantEvents(delegator);
  const people = new Map<string, Address>();
  for (const c of candidates) people.set(c.toLowerCase(), c);
  for (const x of ev) people.set(x.e!.delegate.toLowerCase(), x.e!.delegate);
  const now = BigInt(Math.floor(Date.now() / 1000));
  const rows: GrantRow[] = [];
  for (const d of people.values()) for (const s of SHIELDED) {
    const exp = await expiryOf(delegator, d, s.addr);
    if (exp <= now) continue;
    const last = [...ev].reverse().find((x) => same(x.e!.delegate, d) && same(x.e!.contractAddress, s.addr));
    rows.push({ delegate: d, contract: s.addr, expiry: exp, tx: last?.l.transactionHash, grantedAt: last ? (last.l.time ?? await blockTime(BigInt(last.l.blockNumber))) : undefined });
  }
  return rows;
}
const what = (c: string) => same(c, ADDR.cshare) ? "vault shares" : "cUSDC";

const BOOK_KEY = "velmora-book-v1";
const loadBook = (): Contact[] => { try { const x = JSON.parse(localStorage.getItem(BOOK_KEY) || "null"); return Array.isArray(x) ? x : ADDRESS_BOOK; } catch { return ADDRESS_BOOK; } };
function WatchersTab({ z, push, run, busy }: { z: Zama; push: (s: Step) => void; run: Run; busy: string }) {
  const [book, setBook] = useState<Contact[]>(loadBook);
  const [to, setTo] = useState<string>(book[0]?.addr ?? "__new");
  const [custom, setCustom] = useState(""); const [name, setName] = useState("");
  const [scope, setScope] = useState<string>("both");
  const [days, setDays] = useState("7");
  const [rows, setRows] = useState<GrantRow[]>();
  const target = (to === "__new" ? custom : to) as Address;
  const nameOf = (a: string) => book.find((b) => same(b.addr, a))?.name ?? short(a);
  const load = useCallback(() => readGrants(HALCYON, book.map((b) => b.addr)).then(setRows).catch(() => setRows(undefined)), [book]);
  useEffect(() => { load(); }, [load]);
  const add = () => run("Add watcher", async () => {
    if (!isAddr(target)) throw new Error("Enter a valid wallet address");
    const d = Number(days); if (!(d * 24 >= 1)) throw new Error("At least 1 hour (Zama's minimum)");
    if (to === "__new") { if (!name.trim()) throw new Error("Give the watcher a name"); const b = [...book, { name: name.trim(), addr: target, role: "watcher" }]; setBook(b); try { localStorage.setItem(BOOK_KEY, JSON.stringify(b)); } catch {} }
    const exp = new Date(Date.now() + d * 86400000 + 5 * 60000);
    const who = to === "__new" ? name.trim() : nameOf(target);
    for (const c of scope === "both" ? SHIELDED.map((s) => s.addr) : [scope as Address]) {
      const r = await z.sdk.delegations.delegateDecryption({ contractAddress: c, delegateAddress: target, expirationDate: exp });
      push(await txStep("grant", `Add watcher ${who} on ${what(c)} until ${exp.toISOString().slice(0, 16).replace("T", " ")} UTC`, r.txHash, { to: c, detail: `delegate ${target}` }));
    }
    await load();
  });
  const revoke = (g: GrantRow) => run("Revoke", async () => {
    const r = await z.sdk.delegations.revokeDelegation({ contractAddress: g.contract, delegateAddress: g.delegate });
    push(await txStep("revoke", `Revoke ${nameOf(g.delegate)} on ${what(g.contract)}`, r.txHash, { to: g.contract, detail: `delegate ${g.delegate}` }));
    await load();
  });
  return <>
    <section className="card">
      <h3>Add a watcher</h3>
      <div className="form">
        <label>Who<select value={to} onChange={(e) => setTo(e.target.value)}>{book.map((b) => <option key={b.addr} value={b.addr}>{b.name} · {short(b.addr)}</option>)}<option value="__new">New address…</option></select></label>
        {to === "__new" && <><label>Wallet<input className="mono" placeholder="0x…" value={custom} onChange={(e) => setCustom(e.target.value.trim())} /></label><label>Name<input value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Fund administrator" /></label></>}
        <label>Can read<select value={scope} onChange={(e) => setScope(e.target.value)}><option value="both">cUSDC and vault shares</option><option value={ADDR.cusdc}>cUSDC only</option><option value={ADDR.cshare}>Vault shares only</option></select></label>
        <label>For<span className="days"><input inputMode="decimal" value={days} onChange={(e) => setDays(e.target.value.replace(/[^0-9.]/g, ""))} /> days</span></label>
      </div>
      <div className="row">{["1", "7", "30", "90"].map((d) => <button key={d} className="ghost" aria-pressed={days === d} onClick={() => setDays(d)}>{d}d</button>)}
        <button className="pri" onClick={add} disabled={!!busy}>{busy === "Add watcher" ? "Confirm in your wallet…" : "Add watcher"}</button></div>
    </section>
    <section className="card">
      <h3>Active watchers</h3>
      {!rows ? <p className="mut small">Reading Zama's access contract…</p> : rows.length === 0 ? <p className="mut small">None. Only {CLIENT} can read its balances.</p> :
        rows.map((g) => <div key={g.delegate + g.contract} className="tx">
          <div><b>{nameOf(g.delegate)}</b> <span className="mono mut small">{short(g.delegate)}</span> <span className="small">· reads <Shield size={11} /> {what(g.contract)}</span>
            <div className="mut small">Granted {g.grantedAt ? when(g.grantedAt) : "—"} {g.tx && <a href={txUrl(g.tx)} target="_blank" rel="noreferrer">↗</a>} · ends {when(g.expiry)}</div></div>
          <div className="txact"><button onClick={() => revoke(g)} disabled={!!busy}>{busy === "Revoke" ? "…" : "Revoke"}</button></div>
        </div>)}
    </section>
  </>;
}

/* ---------- Watcher page ---------- */
function WatcherPage({ w, push, setErr }: PageProps) {
  const { account, z } = w;
  const [target, setTarget] = useState<string>(HALCYON);
  const [access, setAccess] = useState<Record<string, { active: boolean; expiry: bigint; grantedAt?: number }>>();
  const [shown, setShown] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState("");
  useEffect(() => {
    setShown({}); setAccess(undefined);
    if (!account || !isAddr(target)) return;
    let stop = false;
    (async () => {
      const now = BigInt(Math.floor(Date.now() / 1000));
      const a: Record<string, { active: boolean; expiry: bigint; grantedAt?: number }> = {};
      for (const s of SHIELDED) { const exp = await expiryOf(target as Address, account, s.addr); a[s.addr] = { active: exp > now, expiry: exp }; }
      if (stop) return; setAccess({ ...a });
      const ev = await grantEvents(target as Address);
      for (const s of SHIELDED) {
        const last = [...ev].reverse().find((x) => same(x.e!.delegate, account) && same(x.e!.contractAddress, s.addr));
        if (last && a[s.addr].active) a[s.addr].grantedAt = last.l.time ?? await blockTime(BigInt(last.l.blockNumber));
      }
      if (!stop) setAccess({ ...a });
    })().catch(() => {});
    return () => { stop = true; };
  }, [account, target]);
  const read = async (addr: Address, label: string) => {
    setBusy(addr); setErr("");
    try {
      const t = z!.sdk.createToken(addr);
      const h = (await t.confidentialBalanceOf(target as Address)) as EncryptedValue;
      const v = h === ZERO ? "0" : fmt(await t.decryptBalanceAs({ delegatorAddress: target as Address }));
      setShown((x) => ({ ...x, [addr]: v }));
      push(noteStep("auditor-decrypt", `Watcher ${short(account)} decrypts ${short(target)}'s ${label}: ${v}`, { clear: v, to: addr, from: account }));
    } catch (e) {
      push(noteStep("auditor-denied", `Watcher ${short(account)} refused ${short(target)}'s ${label}`, { to: addr, from: account, detail: errMsg(e) }));
      setErr(`Can't decrypt: ${errMsg(e)}`);
    } finally { setBusy(""); }
  };
  if (!account) return <div className="card center"><p>Watchers connect their own wallet, then enter the account they were given access to.</p><button className="pri" onClick={() => w.connect().catch((e) => setErr(errMsg(e)))}>Connect wallet</button></div>;
  return <>
    <section className="card">
      <label className="watchinput"><span className="mut small">Account to view</span>
        <input className="mono" value={target} onChange={(e) => setTarget(e.target.value.trim())} placeholder="0x…" /></label>
      {same(target, HALCYON) && <p className="mut small" style={{ margin: "6px 0 0" }}>{CLIENT}</p>}
    </section>
    <div className="balances two">
      {SHIELDED.map((s) => { const a = access?.[s.addr]; return <div key={s.addr} className="bal">
        <span className="sym"><Shield /> {s.sym}</span>
        <b className="mono">{shown[s.addr] ?? <span className="dots">••••••</span>}</b>
        {!a ? <span className="mut small">checking access…</span> : a.active ? <>
          <span className="small ok">Access since {a.grantedAt ? when(a.grantedAt) : "—"} · ends {when(a.expiry)}</span>
          {shown[s.addr] === undefined && <button className="small-btn" onClick={() => read(s.addr, s.label)} disabled={!!busy}>{busy === s.addr ? "Decrypting…" : "Decrypt"}</button>}
        </> : <><span className="small no">No access</span><button className="small-btn ghost" onClick={() => read(s.addr, s.label)} disabled={!!busy}>Try to decrypt</button></>}
      </div>; })}
    </div>
  </>;
}

/* ---------- Replay (no wallet): our recorded Sepolia run ---------- */
function Replay() {
  const [steps, setSteps] = useState<Step[]>();
  const [i, setI] = useState(0);
  const [ok, setOk] = useState<Record<string, boolean>>({});
  useEffect(() => { fetch("./run.json").then((r) => r.json()).then((d) => setSteps(d.steps)).catch(() => setSteps([])); }, []);
  useEffect(() => { const s = steps?.[i]; if (s?.tx && !(s.tx in ok)) publicClient.getTransactionReceipt({ hash: s.tx as Hex }).then((r) => setOk((x) => ({ ...x, [s.tx!]: r.status === "success" }))).catch(() => setOk((x) => ({ ...x, [s.tx!]: false }))); }, [steps, i]);
  const upto = useMemo(() => steps?.slice(0, i + 1) ?? [], [steps, i]);
  if (!steps) return <div className="card center"><p>Loading the recorded run…</p></div>;
  if (!steps.length) return <div className="card center"><p>No recorded run yet.</p></div>;
  const s = steps[i];
  return <>
    <section className="card">
      <p className="mut small">Our real Sepolia run, step by step, no wallet needed. Each transaction links to Etherscan and is checked on-chain as you go.</p>
      <div className="row"><button onClick={() => setI(Math.max(0, i - 1))} disabled={i === 0}>← Back</button><span className="mono">{i + 1} / {steps.length}</span><button className="pri" onClick={() => setI(Math.min(steps.length - 1, i + 1))} disabled={i === steps.length - 1}>Next →</button></div>
      <h3 style={{ marginTop: 14 }}>{s.title}</h3>
      <p className="small">{s.time.replace("T", " ").slice(0, 16)} UTC{s.tx && <> · <a href={txUrl(s.tx)} target="_blank" rel="noreferrer">{short(s.tx)} ↗</a> {s.tx in ok && <span className={ok[s.tx] ? "ok" : "no"}>{ok[s.tx] ? "verified on-chain ✓" : "not found"}</span>}</>}</p>
    </section>
    <section className="card"><ol className="log">{upto.map((x, k) => <li key={k} className={k === i ? "on" : ""} onClick={() => setI(k)}><span className="mono mut">{x.time.slice(11, 16)}</span> {x.title}</li>)}</ol></section>
  </>;
}
