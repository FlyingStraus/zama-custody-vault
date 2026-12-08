import { useEffect, useMemo, useState, type ReactNode } from "react";
import { decodeEventLog, parseAbi, type Address, type Hex } from "viem";
import { getDelegationExpiryContract, type EncryptedValue } from "@zama-fhe/sdk";
import { sepolia as zamaSepolia } from "@zama-fhe/sdk/chains";
import type { PreparedJoin } from "@zama-fhe/sdk/vaults";
import { ADDR, AUDITOR, CLIENT, HALCYON, PARTNER, VAULT, CHAIN_ID, fmt, short, txUrl, addrUrl, DECIMALS, ADDRESS_BOOK, EXPLORER, type Contact } from "./config";
import { connectWallet, makeZama, publicClient, type Zama } from "./zama";
import { exportLog, loadLog, noteStep, saveLog, txStep, type Kind, type Step } from "./runlog";
import { EXPLAIN, type Explain } from "./explain";

const MOCK_ABI = parseAbi(["function mint(address to, uint256 amount)", "function balanceOf(address) view returns (uint256)"]);
const BATCHER_ABI = parseAbi([
  "event Joined(uint256 indexed batchId, address indexed account, bytes32 amount)",
  "function currentBatchId() view returns (uint256)",
  "function batchCreatedAt(uint256) view returns (uint256)",
  "function batchMinBatchAge(uint256) view returns (uint256)",
]);
const ACCESS_CONTRACTS = [
  { addr: ADDR.cshare, label: "vault position" },
  { addr: ADDR.cusdc, label: "cUSDC balance" },
] as const;
const PRESETS = [{ label: "2 h", days: 2 / 24 }, { label: "7 days", days: 7 }, { label: "30 days", days: 30 }, { label: "90 days", days: 90 }];
type Grant = { contract: Address; label: string; delegate: Address; name: string; expiry: bigint };
const BOOK_KEY = "velmora-book-v1";
const loadBook = (): Contact[] => { try { const x = JSON.parse(localStorage.getItem(BOOK_KEY) || "null"); return Array.isArray(x) ? x : ADDRESS_BOOK; } catch { return ADDRESS_BOOK; } };
const saveBook = (b: Contact[]) => { try { localStorage.setItem(BOOK_KEY, JSON.stringify(b)); } catch {} };
const isAddr = (a: string) => /^0x[0-9a-fA-F]{40}$/.test(a);
const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e)).split("\n")[0].slice(0, 220);
const utc = (d: Date) => d.toISOString().slice(0, 16).replace("T", " ") + " UTC";
const batchUrl = `${EXPLORER}/address/${ADDR.depositBatcher}#events`;

/* The guided flow: one step at a time. `kinds` are the run-log entries that belong to the step. */
type FlowId = "connect" | "mint" | "shield" | "deposit" | "batch" | "decrypt" | "grant" | "auditor" | "revoke";
const FLOW: { id: FlowId; title: string; todo: string; kinds: Kind[] }[] = [
  { id: "connect", title: `Connect ${PARTNER}'s signer`, todo: `Click Connect and choose ${CLIENT}'s account in MetaMask. MetaMask stands in for ${PARTNER}'s MPC signer.`, kinds: [] },
  { id: "mint", title: "Get test USDC", todo: `Testnet only: mint mock USDC to ${CLIENT}. One signature. On mainnet the client already holds USDC at ${PARTNER}.`, kinds: ["mint"] },
  { id: "shield", title: "Shield USDC into cUSDC", todo: "Two signatures: approve, then wrap. The amount is public at this step; from here on balances are encrypted.", kinds: ["approve", "shield"] },
  { id: "deposit", title: "Deposit into the confidential vault", todo: "Prepare the deposit, check the prepared transaction, then sign. The amount is encrypted in your browser before it leaves.", kinds: ["join"] },
  { id: "batch", title: "Wait for the batch to settle", todo: "The batch closes at the cut-off and Zama settles it a few minutes later. Until it closes you can cancel and get the deposit back.", kinds: ["dispatched", "finalized", "quit", "claim"] },
  { id: "decrypt", title: "See the position", todo: `Sign a decrypt request (no transaction, no gas). Only ${CLIENT}'s account can read the value.`, kinds: ["decrypt-own"] },
  { id: "grant", title: "Give the auditor read access", todo: "Choose who, what and for how long. One transaction; it ends by itself on the date.", kinds: ["grant"] },
  { id: "auditor", title: "The auditor reads it", todo: "Switch MetaMask to the auditor account, then click Read. The auditor uses its own key.", kinds: ["auditor-decrypt"] },
  { id: "revoke", title: "Revoke, and check it's gone", todo: `Switch back to ${CLIENT}, click Revoke, then try again as the auditor: it is refused.`, kinds: ["revoke", "auditor-denied"] },
];
const CONNECT_EXPLAIN: Explain = { who: "No transaction.", shows: "Nothing.", decrypt: "Nothing yet.", how: `Any signer that can sign transactions and EIP-712 messages fits here: ${PARTNER}'s MPC signer replaces MetaMask with a two-function adapter.` };
const stepDone = (id: FlowId, log: Step[], connected: boolean) => {
  const has = (k: Kind) => log.some((s) => s.kind === k);
  switch (id) {
    case "connect": return connected;
    case "mint": return has("mint");
    case "shield": return has("shield");
    case "deposit": return has("join");
    case "batch": return has("finalized") || has("claim");
    case "decrypt": return log.some((s) => s.kind === "decrypt-own" && s.to?.toLowerCase() === ADDR.cshare.toLowerCase());
    case "grant": return has("grant");
    case "auditor": return has("auditor-decrypt");
    case "revoke": return has("revoke") && log.some((s, i) => s.kind === "auditor-denied" && log.findIndex((x) => x.kind === "revoke") < i);
  }
};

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
    read(); const r = setInterval(read, 30000); const s = setInterval(() => setNow(Math.floor(Date.now() / 1000)), 1000);
    return () => { clearInterval(r); clearInterval(s); };
  }, []);
  return info ? { id: info.id, left: info.at - now } : undefined;
}
const hms = (s: number) => s <= 0 ? "now, waiting for Zama's operator" : `${Math.floor(s / 3600) ? Math.floor(s / 3600) + "h " : ""}${String(Math.floor((s % 3600) / 60)).padStart(2, "0")}m ${String(s % 60).padStart(2, "0")}s`;

export default function App() {
  const [mode, setMode] = useState<"live" | "demo">(() => (new URLSearchParams(location.search).get("mode") === "live" ? "live" : "demo"));
  const nb = useNextBatch();
  return (
    <div className="app">
      <header>
        <div className="brand"><b>{PARTNER}</b> <span className="mut">· Confidential yield for {CLIENT}</span></div>
        <div className="seg" role="tablist" aria-label="Mode">
          <button role="tab" aria-selected={mode === "demo"} onClick={() => setMode("demo")}>Demo</button>
          <button role="tab" aria-selected={mode === "live"} onClick={() => setMode("live")}>Live</button>
        </div>
      </header>
      <p className="clock">Next deposit batch {nb ? <><a href={batchUrl} target="_blank" rel="noreferrer">#{String(nb.id)}</a> closes in <b className="mono">{hms(nb.left)}</b></> : "…"}</p>
      {mode === "live" ? <Live /> : <Demo />}
      <footer className="mut">Sepolia testnet · vault {VAULT.id} · Zama SDK 3.9.2 · {PARTNER} and {CLIENT} are fictional</footer>
    </div>
  );
}

/* ---------- shared pieces ---------- */
function Holdings({ rows }: { rows: { k: string; v: string; tag: string; enc?: boolean; act?: ReactNode }[] }) {
  return <div className="holdings">{rows.map((r) => <div key={r.k} className="h">
    <span className="mut">{r.k}</span><b className="mono">{r.v}</b><span className={r.enc ? "tag enc" : "tag pub"}>{r.tag}</span>{r.act}</div>)}</div>;
}
function ExplainBox({ ex, step, verified }: { ex: Explain; step?: Step; verified?: Record<string, boolean> }) {
  return <div className="explain">
    <dl>
      <dt>Who sends it</dt><dd>{ex.who}</dd>
      <dt>What the chain shows</dt><dd>{ex.shows}</dd>
      <dt>Who can decrypt, and by what</dt><dd>{ex.decrypt}</dd>
      <dt>How and when</dt><dd>{ex.how}</dd>
    </dl>
  </div>;
}
function Entries({ steps, verified }: { steps: Step[]; verified?: Record<string, boolean> }) {
  if (!steps.length) return null;
  return <ul className="entries">{steps.map((s, i) => <li key={i}>
    <span className="mut mono">{s.time.slice(11, 16)}</span> {s.title}
    {s.tx && <> · <a href={txUrl(s.tx)} target="_blank" rel="noreferrer">tx {short(s.tx)} ↗</a></>}
    {s.batchId && <> · <a href={batchUrl} target="_blank" rel="noreferrer">batch #{s.batchId} ↗</a></>}
    {verified && s.tx && s.tx in verified && <span className={verified[s.tx] ? "ok" : "err"}> {verified[s.tx] ? "verified on-chain ✓" : "not found"}</span>}
  </li>)}</ul>;
}
function FlowList({ log, connected, open, setOpen, render, verified }: {
  log: Step[]; connected: boolean; open: FlowId; setOpen: (f: FlowId) => void; render: (f: FlowId) => ReactNode; verified?: Record<string, boolean>;
}) {
  const current = FLOW.find((f) => !stepDone(f.id, log, connected))?.id;
  return <ol className="flow">{FLOW.map((f, n) => {
    const done = stepDone(f.id, log, connected), isOpen = f.id === open, mine = log.filter((s) => f.kinds.includes(s.kind));
    const last = mine[mine.length - 1];
    const ex = f.id === "connect" ? CONNECT_EXPLAIN : EXPLAIN[last?.kind ?? f.kinds[0]];
    return <li key={f.id} className={`${done ? "done" : ""} ${f.id === current ? "cur" : ""} ${isOpen ? "open" : ""}`}>
      <button className="head" onClick={() => setOpen(f.id)} aria-expanded={isOpen}>
        <span className="n">{done ? "✓" : n + 1}</span><span className="t">{f.title}</span>{f.id === current && !isOpen && <span className="mut">next</span>}
      </button>
      {isOpen && <div className="body">
        <p className="todo">{f.todo}</p>
        {render(f.id)}
        <Entries steps={mine} verified={verified} />
        <ExplainBox ex={ex} />
      </div>}
    </li>;
  })}</ol>;
}

/* ---------- Live mode ---------- */
function Live() {
  const [account, setAccount] = useState<Address>();
  const [z, setZ] = useState<Zama>();
  const [log, setLog] = useState<Step[]>(loadLog);
  const [busy, setBusy] = useState("");
  const [err, setErr] = useState("");
  const [usdc, setUsdc] = useState<bigint>();
  const [clear, setClear] = useState<Record<string, string>>({});
  const [amount, setAmount] = useState("250000");
  const [prepared, setPrepared] = useState<PreparedJoin>();
  const [batch, setBatch] = useState<any>();
  const [grants, setGrants] = useState<Grant[]>([]);
  const [book, setBook] = useState<Contact[]>(loadBook);
  const [to, setTo] = useState<string>(AUDITOR);
  const [custom, setCustom] = useState("");
  const [newName, setNewName] = useState("");
  const [grantContract, setGrantContract] = useState<Address>(ADDR.cshare);
  const [grantDays, setGrantDays] = useState("7");
  const connected = !!account;
  const firstOpen = FLOW.find((f) => !stepDone(f.id, log, false) && f.id !== "connect")?.id ?? "connect";
  const [open, setOpen] = useState<FlowId>("connect");
  const isClient = account?.toLowerCase() === HALCYON.toLowerCase();
  const amt = BigInt(Math.max(0, Math.floor(Number(amount) || 0))) * 10n ** BigInt(DECIMALS);
  const now = Math.floor(Date.now() / 1000);

  const delegates = useMemo(() => {
    const m = new Map<string, Contact>();
    for (const c of book) m.set(c.addr.toLowerCase(), c);
    for (const s of log) if (s.kind === "grant" && s.detail?.startsWith("delegate ")) {
      const a = s.detail.slice(9, 51) as Address; if (!m.has(a.toLowerCase())) m.set(a.toLowerCase(), { name: "Not in address book", addr: a, role: "custom" });
    }
    return [...m.values()];
  }, [book, log]);
  const isDelegate = !!account && !isClient && delegates.some((c) => c.addr.toLowerCase() === account.toLowerCase());
  const target = (to === "__custom" ? custom : to) as Address;
  const inBook = book.some((c) => c.addr.toLowerCase() === target.toLowerCase());
  const active = grants.filter((g) => g.expiry > BigInt(now));

  const push = (s: Step) => setLog((l) => { const n = [...l, s]; saveLog(n); return n; });
  const lastJoin = [...log].reverse().find((s) => s.kind === "join" && s.batchId);
  const batchRef = lastJoin ? { chainId: CHAIN_ID, batcher: ADDR.depositBatcher as Address, batchId: BigInt(lastJoin.batchId!) } : undefined;

  async function run(label: string, f: () => Promise<void>) {
    setBusy(label); setErr("");
    try { await f(); } catch (e) { setErr(`${label}: ${errMsg(e)}`); } finally { setBusy(""); }
  }
  const connect = () => run("Connect", async () => { const a = await connectWallet(); setAccount(a); setZ(makeZama(a)); setOpen(firstOpen); });
  const disconnect = () => run("Disconnect", async () => {
    try { await window.ethereum?.request({ method: "wallet_revokePermissions", params: [{ eth_accounts: {} }] } as any); } catch {}
    try { z?.sdk.dispose(); } catch {}
    setAccount(undefined); setZ(undefined); setClear({}); setPrepared(undefined); setBatch(undefined); setOpen("connect");
  });
  useEffect(() => {
    const eth = window.ethereum; if (!eth) return;
    const h = (accs: unknown) => { const a = (accs as Address[])[0]; setAccount(a); setZ(a ? makeZama(a) : undefined); setClear({}); };
    eth.on?.("accountsChanged", h); return () => eth.removeListener?.("accountsChanged", h);
  }, []);
  async function refresh() {
    setUsdc(await publicClient.readContract({ address: ADDR.usdc, abi: MOCK_ABI, functionName: "balanceOf", args: [HALCYON] }));
    setGrants(await readGrants(delegates));
  }
  useEffect(() => { refresh().catch(() => {}); }, [account, delegates.length, log.length]);

  // Poll the batch the last join landed in; log dispatch and settlement once each.
  useEffect(() => {
    if (!z || !batchRef) return;
    let stop = false;
    const tick = async () => {
      try {
        const b = await z.vaults.readBatch(batchRef, HALCYON);
        if (stop) return; setBatch(b);
        const order = ["pending", "dispatched", "finalized"];
        for (const st of ["dispatched", "finalized"] as const)
          if (order.indexOf(b.state) >= order.indexOf(st) && !loadLog().some((s) => s.kind === st && s.batchId === lastJoin!.batchId))
            push(noteStep(st, `Batch #${lastJoin!.batchId} ${st}`, { batchId: lastJoin!.batchId,
              detail: st === "finalized" && "exchangeRate" in b ? `exchange rate ${b.exchangeRate.rate} / 10^${b.exchangeRate.decimals}` : "observed with readBatch" }));
      } catch {}
    };
    tick(); const id = setInterval(tick, 20000); return () => { stop = true; clearInterval(id); };
  }, [z, lastJoin?.batchId]);

  const sendCall = async (c: { to: Address; data: Hex }) => z!.walletClient.sendTransaction({ to: c.to, data: c.data, value: 0n, account: account!, chain: undefined });
  const mint = () => run("Mint", async () => {
    const tx = await z!.walletClient.writeContract({ address: ADDR.usdc, abi: MOCK_ABI, functionName: "mint", args: [HALCYON, amt], chain: undefined, account: account! });
    push(await txStep("mint", `Mint ${fmt(amt)} mock USDC (testnet only)`, tx));
  });
  const shield = () => run("Shield", async () => {
    const t = z!.sdk.createWrappedToken(ADDR.cusdc);
    const a = await t.approveUnderlying(amt);
    push(await txStep("approve", `Approve the cUSDC wrapper for ${fmt(amt)} USDC`, a.txHash));
    const w = await t.wrap(amt);
    push(await txStep("shield", `Shield ${fmt(amt)} USDC into cUSDC`, w.txHash));
  });
  const prepare = () => run("Prepare", async () => { setPrepared(await z!.vaults.prepareDeposit(VAULT, { account: account!, amount: amt })); });
  const send = () => run("Sign and send", async () => {
    for (const c of prepared!.calls) {
      const tx = await sendCall(c);
      const r = await publicClient.waitForTransactionReceipt({ hash: tx });
      let batchId: string | undefined, handle: string | undefined;
      for (const l of r.logs) {
        if (l.address.toLowerCase() !== ADDR.depositBatcher.toLowerCase()) continue;
        try { const d = decodeEventLog({ abi: BATCHER_ABI, data: l.data, topics: l.topics }); if (d.eventName === "Joined") { batchId = d.args.batchId.toString(); handle = d.args.amount; } } catch {}
      }
      push(await txStep(c.kind === "join" ? "join" : "approve", c.kind === "join" ? `Join deposit batch #${batchId ?? "?"} with an encrypted amount` : "Operator approval for the router", tx, { batchId, handle }));
    }
    setPrepared(undefined); setOpen("batch");
  });
  const cancel = () => run("Cancel", async () => {
    const tx = await sendCall(z!.vaults.prepareQuit(batchRef!));
    push(await txStep("quit", `Cancel: leave batch #${batchRef!.batchId}`, tx, { batchId: batchRef!.batchId.toString() }));
  });
  const claim = () => run("Claim", async () => {
    const tx = await sendCall(z!.vaults.prepareClaim(batchRef!, HALCYON));
    push(await txStep("claim", `Claim vault shares from batch #${batchRef!.batchId}`, tx, { batchId: batchRef!.batchId.toString() }));
  });
  const decryptOwn = (addr: Address, label: string) => run("Decrypt", async () => {
    const t = z!.sdk.createToken(addr);
    const handle = (await t.confidentialBalanceOf(HALCYON)) as EncryptedValue;
    const v = await t.balanceOf(HALCYON);
    setClear((c) => ({ ...c, [addr]: fmt(v) }));
    push(noteStep("decrypt-own", `${CLIENT} decrypts its ${label}: ${fmt(v)}`, { handle, clear: fmt(v), to: addr }));
  });
  const grant = () => run("Grant", async () => {
    if (!isAddr(target)) throw new Error("Enter a valid address (0x + 40 hex characters)");
    const days = Number(grantDays);
    if (!(days * 24 >= 1)) throw new Error("Access must last at least 1 hour (Zama's minimum)");
    if (!inBook && !confirm(`${short(target)} is not in ${PARTNER}'s address book. In production this needs a second approver. Continue?`)) return;
    const exp = new Date(Date.now() + days * 86400000 + 5 * 60000);
    const r = await z!.sdk.delegations.delegateDecryption({ contractAddress: grantContract, delegateAddress: target, expirationDate: exp });
    const label = ACCESS_CONTRACTS.find((c) => c.addr === grantContract)!.label;
    const who = book.find((c) => c.addr.toLowerCase() === target.toLowerCase())?.name ?? short(target);
    push(await txStep("grant", `Grant ${who} read access to the ${label} until ${utc(exp)}`, r.txHash, { to: grantContract, detail: `delegate ${target}` }));
  });
  const revoke = (g: Grant) => run("Revoke", async () => {
    const r = await z!.sdk.delegations.revokeDelegation({ contractAddress: g.contract, delegateAddress: g.delegate });
    push(await txStep("revoke", `Revoke ${g.name}'s access to the ${g.label}`, r.txHash, { to: g.contract, detail: `delegate ${g.delegate}` }));
  });
  const auditorRead = (contract: Address, label: string) => run("Read as auditor", async () => {
    const t = z!.sdk.createToken(contract);
    try {
      const v = await t.decryptBalanceAs({ delegatorAddress: HALCYON });
      push(noteStep("auditor-decrypt", `Auditor ${short(account)} reads ${CLIENT}'s ${label}: ${fmt(v)}`, { clear: fmt(v), to: contract, from: account }));
    } catch (e) {
      push(noteStep("auditor-denied", `Auditor ${short(account)} is refused ${CLIENT}'s ${label}`, { to: contract, from: account, detail: errMsg(e).slice(0, 120) }));
    }
  });
  const addContact = () => {
    if (!isAddr(custom) || !newName.trim()) { setErr("Address book: enter a name and a valid address"); return; }
    const b = [...book.filter((c) => c.addr.toLowerCase() !== custom.toLowerCase()), { name: newName.trim(), addr: custom as Address, role: "pre-approved" }];
    setBook(b); saveBook(b); setTo(custom); setNewName(""); setCustom("");
  };

  const needClient = !isClient && <p className="warn">Switch MetaMask to {CLIENT}'s account ({short(HALCYON)}) for this step.</p>;
  const due = batch?.dispatchableAt ? Number(batch.dispatchableAt) - now : undefined;
  const grantList = <>
    <p className="mut small">Active grants, read from Zama's ACL contract:</p>
    {active.length === 0 ? <p className="mut small">None.</p> : active.map((g) => <div key={g.contract + g.delegate} className="grant">
      <span><b>{g.name}</b> {short(g.delegate)} · {g.label} · until {utc(new Date(Number(g.expiry) * 1000))}</span>
      {isClient && <button onClick={() => revoke(g)} disabled={!!busy}>Revoke</button>}</div>)}
  </>;

  const body = (id: FlowId): ReactNode => {
    switch (id) {
      case "connect": return connected
        ? <div className="act"><span>Connected <a href={addrUrl(account!)} target="_blank" rel="noreferrer">{short(account)}</a> · {isClient ? `${CLIENT}'s account` : isDelegate ? "a delegate (auditor)" : <span className="warn">not one of the demo accounts</span>}</span>
            <button onClick={disconnect} disabled={!!busy}>Disconnect</button></div>
        : <button className="primary" onClick={connect} disabled={!!busy}>Connect MetaMask</button>;
      case "mint": return isClient ? <div className="act">
        <label>Amount <input className="num" inputMode="numeric" value={amount} onChange={(e) => setAmount(e.target.value.replace(/[^0-9]/g, ""))} /> USDC</label>
        <button className="primary" onClick={mint} disabled={!!busy}>Mint {fmt(amt)} USDC</button></div> : needClient;
      case "shield": return isClient ? <div className="act"><button className="primary" onClick={shield} disabled={!!busy}>Shield {fmt(amt)} USDC</button></div> : needClient;
      case "deposit": return !isClient ? needClient : !prepared
        ? <div className="act"><button className="primary" onClick={prepare} disabled={!!busy}>Prepare deposit of {fmt(amt)} USDC</button></div>
        : <div className="prep">
          <b>Prepared, not yet signed</b> <span className="mut small">(this is what {PARTNER}'s policy engine checks)</span>
          {prepared.calls.map((c, i) => <div key={i} className="small">{c.kind} → <a href={addrUrl(c.to)} target="_blank" rel="noreferrer">{short(c.to)}</a>{c.to.toLowerCase() === ADDR.cusdc.toLowerCase() ? " cUSDC.confidentialTransferAndCall → deposit batcher" : ""} · amount <b>encrypted</b></div>)}
          <div className="approved small">Approved by ops@velmora · 2 of 2 <span className="mut">(stand-in for the policy engine)</span></div>
          <button className="primary" onClick={send} disabled={!!busy}>Sign and send</button></div>;
      case "batch": return !batchRef ? <p className="mut">Deposit first.</p> : <div className="act">
        <p>Batch <a href={batchUrl} target="_blank" rel="noreferrer">#{lastJoin!.batchId}</a> · <b>{batch?.state ?? "…"}</b>
          {batch?.state === "pending" && due !== undefined && <> · closes in <span className="mono">{hms(due)}</span></>}
          {batch?.state === "finalized" && "exchangeRate" in batch && <span className="mut"> · exchange rate {String(batch.exchangeRate.rate)} / 10^{batch.exchangeRate.decimals}</span>}</p>
        {isClient && batch?.actions?.includes("quit") && <button onClick={cancel} disabled={!!busy}>Cancel deposit</button>}
        {isClient && batch?.actions?.includes("claim") && <button className="primary" onClick={claim} disabled={!!busy}>Claim shares</button>}
        {batch?.state === "finalized" && !batch?.actions?.includes("claim") && <p className="mut small">Shares already delivered (claim is permissionless; Zama's operator sent it).</p>}
      </div>;
      case "decrypt": return isClient ? <div className="act"><button className="primary" onClick={() => decryptOwn(ADDR.cshare, "vault position")} disabled={!!busy}>Decrypt the vault position</button>
        <button onClick={() => decryptOwn(ADDR.cusdc, "cUSDC balance")} disabled={!!busy}>Decrypt cUSDC</button></div> : needClient;
      case "grant": return <div className="act">
        {isClient ? <div className="grantform">
          <label>Who <select value={to} onChange={(e) => setTo(e.target.value)}>
            {book.map((c) => <option key={c.addr} value={c.addr}>{c.name} · {short(c.addr)}</option>)}
            <option value="__custom">Other address…</option></select></label>
          <label>Can read <select value={grantContract} onChange={(e) => setGrantContract(e.target.value as Address)}>{ACCESS_CONTRACTS.map((c) => <option key={c.addr} value={c.addr}>{CLIENT}'s {c.label}</option>)}</select></label>
          <label>For <input className="num days" inputMode="decimal" value={grantDays} onChange={(e) => setGrantDays(e.target.value.replace(/[^0-9.]/g, ""))} /> days</label>
          <span className="chips">{PRESETS.map((p) => <button key={p.label} className="chip" onClick={() => setGrantDays(String(+p.days.toFixed(4)))}>{p.label}</button>)}</span>
          <button className="primary" onClick={grant} disabled={!!busy}>Grant access</button>
          {to === "__custom" && <details open className="more"><summary>Other address</summary>
            <input className="addr" placeholder="0x…" value={custom} onChange={(e) => setCustom(e.target.value.trim())} />
            <input placeholder="Name for the address book" value={newName} onChange={(e) => setNewName(e.target.value)} />
            <button onClick={addContact} disabled={!isAddr(custom) || !newName.trim()}>Add to address book</button>
            {isAddr(custom) && !inBook && <p className="warn small">Not in the address book: in production this needs a second approver.</p>}
          </details>}
        </div> : needClient}
        {grantList}</div>;
      case "auditor": return <div className="act">
        {isDelegate ? ACCESS_CONTRACTS.map((c) => <button key={c.addr} className={c.addr === ADDR.cshare ? "primary" : ""} onClick={() => auditorRead(c.addr, c.label)} disabled={!!busy}>Read {CLIENT}'s {c.label}</button>)
          : <p className="warn">Switch MetaMask to the auditor's account ({short(AUDITOR)}).</p>}
        {grantList}</div>;
      case "revoke": return <div className="act">{grantList}
        {isDelegate && <button onClick={() => auditorRead(ADDR.cshare, "vault position")} disabled={!!busy}>Try reading again as the auditor</button>}</div>;
    }
  };

  return (
    <main>
      <div className="who">{connected ? <>Signer <a href={addrUrl(account!)} target="_blank" rel="noreferrer">{short(account)}</a> {isClient ? `(${CLIENT})` : isDelegate ? "(auditor)" : ""} <button className="chip" onClick={disconnect} disabled={!!busy}>Disconnect</button></>
        : <button className="chip" onClick={connect} disabled={!!busy}>Connect MetaMask</button>}</div>
      <Holdings rows={[
        { k: "USDC", v: usdc === undefined ? "…" : fmt(usdc), tag: "Public" },
        { k: "cUSDC", v: clear[ADDR.cusdc] ?? "•••••", tag: `Encrypted · only ${CLIENT}`, enc: true },
        { k: "Vault position", v: clear[ADDR.cshare] ?? "•••••", tag: `Encrypted · only ${CLIENT}`, enc: true },
      ]} />
      <FlowList log={log} connected={connected} open={open} setOpen={setOpen} render={body} />
      {busy && <p className="busy">{busy}… confirm in MetaMask if it asks.</p>}
      {err && <p className="err">{err}</p>}
      <details className="details"><summary>Details · run log ({log.length} steps)</summary>
        <Entries steps={log} />
        <div className="act">
          <button onClick={() => exportLog(log)} disabled={!log.length}>Export run.json</button>
          <button onClick={() => { if (confirm("Clear the local run log?")) { setLog([]); saveLog([]); } }}>Clear log</button>
        </div>
      </details>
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

/* ---------- Demo mode: replay the recorded run ---------- */
function Demo() {
  const [steps, setSteps] = useState<Step[]>();
  const [i, setI] = useState(0);
  const [verified, setVerified] = useState<Record<string, boolean>>({});
  const [err, setErr] = useState("");
  useEffect(() => {
    fetch("./run.json").then((r) => r.json()).then((d) => setSteps(d.steps)).catch(() => setErr("No recorded run yet. Make one in Live mode, then Export run."));
  }, []);
  const upto = useMemo(() => steps?.slice(0, i + 1) ?? [], [steps, i]);
  useEffect(() => {
    for (const s of upto) if (s.tx && !(s.tx in verified))
      publicClient.getTransactionReceipt({ hash: s.tx as Hex }).then((r) => setVerified((v) => ({ ...v, [s.tx!]: r.status === "success" }))).catch(() => setVerified((v) => ({ ...v, [s.tx!]: false })));
  }, [upto]);
  if (err) return <main><p className="card">{err}</p></main>;
  if (!steps) return <main><p className="card">Loading the recorded run…</p></main>;
  const cur = steps[i];
  const open = (FLOW.find((f) => f.kinds.includes(cur.kind))?.id ?? "connect") as FlowId;
  const pick = (k: Kind) => [...upto].reverse().find((s) => s.kind === k);
  const pos = [...upto].reverse().find((s) => s.kind === "decrypt-own" && s.to?.toLowerCase() === ADDR.cshare.toLowerCase());
  return (
    <main>
      <div className="replay">
        <p className="mut small">A replay of our real Sepolia run, no wallet needed. Each transaction links to Etherscan and is re-checked on-chain as you go. Decrypted values are shown as recorded, since decrypting needs {CLIENT}'s key.</p>
        <div className="act">
          <button onClick={() => setI(Math.max(0, i - 1))} disabled={i === 0}>← Back</button>
          <span className="mono">Step {i + 1} / {steps.length}</span>
          <button className="primary" onClick={() => setI(Math.min(steps.length - 1, i + 1))} disabled={i === steps.length - 1}>Next →</button>
        </div>
      </div>
      <Holdings rows={[
        { k: "Deposit batch", v: pick("join")?.batchId ? `#${pick("join")!.batchId}` : "—", tag: "Public" },
        { k: "Deposit amount", v: pick("join") ? "•••••" : "—", tag: `Encrypted · only ${CLIENT}`, enc: true },
        { k: "Vault position", v: pos?.clear ?? (pick("finalized") ? "•••••" : "—"), tag: pos ? `Decrypted by ${CLIENT}` : `Encrypted · only ${CLIENT}`, enc: !pos },
      ]} />
      <FlowList log={upto} connected open={open} setOpen={() => {}} render={() => null} verified={verified} />
    </main>
  );
}
