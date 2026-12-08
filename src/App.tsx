import { useEffect, useMemo, useState } from "react";
import { decodeEventLog, parseAbi, type Address, type Hex } from "viem";
import { getDelegationExpiryContract, type EncryptedValue } from "@zama-fhe/sdk";
import { sepolia as zamaSepolia } from "@zama-fhe/sdk/chains";
import type { PreparedJoin } from "@zama-fhe/sdk/vaults";
import { ADDR, AUDITOR, CLIENT, HALCYON, PARTNER, VAULT, CHAIN_ID, fmt, short, txUrl, addrUrl, DECIMALS } from "./config";
import { connectWallet, makeZama, publicClient, type Zama } from "./zama";
import { exportLog, loadLog, noteStep, saveLog, txStep, type Step } from "./runlog";
import { EXPLAIN } from "./explain";

const MOCK_ABI = parseAbi(["function mint(address to, uint256 amount)", "function balanceOf(address) view returns (uint256)"]);
const BATCHER_ABI = parseAbi(["event Joined(uint256 indexed batchId, address indexed account, bytes32 amount)"]);
const ACCESS_CONTRACTS = [
  { addr: ADDR.cshare, label: "Vault position (cShare)" },
  { addr: ADDR.cusdc, label: "Confidential USDC (cUSDC)" },
] as const;
const PRESETS = [
  { label: "Month-end administrator · 7 days", days: 7 },
  { label: "Year-end audit · 90 days", days: 90 },
  { label: "Quick check · 2 hours", days: 2 / 24 },
];
type Grant = { contract: Address; label: string; expiry: bigint };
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
  const [amount, setAmount] = useState("250000");
  const [prepared, setPrepared] = useState<PreparedJoin>();
  const [batch, setBatch] = useState<any>();
  const [grants, setGrants] = useState<Grant[]>([]);
  const [grantContract, setGrantContract] = useState<Address>(ADDR.cshare);
  const [grantDays, setGrantDays] = useState(7);
  const [sel, setSel] = useState<number>(-1);
  const isAuditor = account?.toLowerCase() === AUDITOR.toLowerCase();
  const isClient = account?.toLowerCase() === HALCYON.toLowerCase();
  const amt = BigInt(Math.max(0, Math.floor(Number(amount) || 0))) * 10n ** BigInt(DECIMALS);

  const push = (s: Step) => setLog((l) => { const n = [...l, s]; saveLog(n); setSel(n.length - 1); return n; });
  const lastJoin = [...log].reverse().find((s) => s.kind === "join" && s.batchId);
  const batchRef = lastJoin ? { chainId: CHAIN_ID, batcher: ADDR.depositBatcher as Address, batchId: BigInt(lastJoin.batchId!) } : undefined;

  async function run(label: string, f: () => Promise<void>) {
    setBusy(label); setErr("");
    try { await f(); } catch (e) { setErr(`${label}: ${errMsg(e)}`); } finally { setBusy(""); }
  }
  async function connect() {
    await run("Connect", async () => { const a = await connectWallet(); setAccount(a); setZ(makeZama(a)); });
  }
  useEffect(() => {
    const eth = window.ethereum; if (!eth) return;
    const h = (accs: unknown) => { const a = (accs as Address[])[0]; setAccount(a); setZ(a ? makeZama(a) : undefined); setClear({}); };
    eth.on?.("accountsChanged", h); return () => eth.removeListener?.("accountsChanged", h);
  }, []);

  async function refresh() {
    setUsdc(await publicClient.readContract({ address: ADDR.usdc, abi: MOCK_ABI, functionName: "balanceOf", args: [HALCYON] }));
    setGrants(await readGrants());
  }
  useEffect(() => { refresh().catch(() => {}); }, [account]);

  // Batch tracker: poll the batch the last join landed in.
  useEffect(() => {
    if (!z || !batchRef) return;
    let stop = false;
    const tick = async () => {
      try {
        const b = await z.vaults.readBatch(batchRef, HALCYON);
        if (stop) return; setBatch(b);
        for (const st of ["dispatched", "finalized"] as const) {
          const order = ["pending", "dispatched", "finalized"];
          if (order.indexOf(b.state) >= order.indexOf(st) && !log.some((s) => s.kind === st && s.batchId === lastJoin!.batchId))
            push(noteStep(st, `Batch ${lastJoin!.batchId} ${st}`, { batchId: lastJoin!.batchId,
              detail: st === "finalized" && "exchangeRate" in b ? `exchange rate ${b.exchangeRate.rate} / 10^${b.exchangeRate.decimals}` : "observed with readBatch" }));
        }
      } catch {}
    };
    tick(); const id = setInterval(tick, 20000); return () => { stop = true; clearInterval(id); };
  }, [z, lastJoin?.batchId, log.length]);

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
    const v = await t.balanceOf(HALCYON);
    setClear((c) => ({ ...c, [addr]: fmt(v) }));
    push(noteStep("decrypt-own", `${CLIENT} decrypts its ${label}: ${fmt(v)}`, { handle, clear: fmt(v), to: addr }));
  });
  const grant = () => run("Grant", async () => {
    const exp = new Date(Date.now() + grantDays * 86400000 + 5 * 60000);
    const r = await z!.sdk.delegations.delegateDecryption({ contractAddress: grantContract, delegateAddress: AUDITOR, expirationDate: exp });
    const label = ACCESS_CONTRACTS.find((c) => c.addr === grantContract)!.label;
    push(await txStep("grant", `Grant the auditor read access to ${label} until ${exp.toISOString().slice(0, 16).replace("T", " ")} UTC`, r.txHash, { to: grantContract, detail: `delegate ${AUDITOR}` }));
    await refresh();
  });
  const revoke = (contract: Address, label: string) => run("Revoke", async () => {
    const r = await z!.sdk.delegations.revokeDelegation({ contractAddress: contract, delegateAddress: AUDITOR });
    push(await txStep("revoke", `Revoke the auditor's access to ${label}`, r.txHash, { to: contract }));
    await refresh();
  });
  const auditorRead = (contract: Address, label: string) => run("Auditor decrypt", async () => {
    const t = z!.sdk.createToken(contract);
    try {
      const v = await t.decryptBalanceAs({ delegatorAddress: HALCYON });
      push(noteStep("auditor-decrypt", `Auditor decrypts ${CLIENT}'s ${label}: ${fmt(v)}`, { clear: fmt(v), to: contract, from: AUDITOR }));
    } catch (e) {
      push(noteStep("auditor-denied", `Auditor is refused ${CLIENT}'s ${label}: ${errMsg(e).slice(0, 90)}`, { to: contract, from: AUDITOR }));
    }
  });

  const now = Math.floor(Date.now() / 1000);
  const due = batch?.dispatchableAt ? Number(batch.dispatchableAt) - now : undefined;
  const shown = sel >= 0 ? log[sel] : log[log.length - 1];

  return (
    <main className="grid">
      <section className="col">
        <div className="card">
          <h2>Signer</h2>
          {!account ? <button className="primary" onClick={connect} disabled={!!busy}>Connect MetaMask</button> : (
            <p>Connected <a href={addrUrl(account)} target="_blank">{short(account)}</a> ·{" "}
              {isClient ? `${CLIENT}'s account` : isAuditor ? "the auditor" : <span className="warn">not a demo account</span>}
              <br /><span className="mut">MetaMask stands in for {PARTNER}'s MPC signer. Any signer that signs transactions and EIP-712 messages fits.</span></p>
          )}
        </div>

        <div className="card">
          <h2>Holdings · {CLIENT} <a className="mut" href={addrUrl(HALCYON)} target="_blank">{short(HALCYON)}</a></h2>
          <Row k="USDC" v={usdc === undefined ? "…" : fmt(usdc)} tag="Public" />
          <Row k="cUSDC" v={clear[ADDR.cusdc] ?? "encrypted"} tag={`Encrypted · only ${CLIENT}`}
            act={isClient && <button onClick={() => decryptOwn(ADDR.cusdc, "cUSDC balance")} disabled={!!busy}>Decrypt</button>} />
          <Row k="Vault position (cShare)" v={clear[ADDR.cshare] ?? "encrypted"} tag={`Encrypted · only ${CLIENT}`}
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
            <div className="approved">Approved by ops@velmora · 2 of 2 <span className="mut">(stand-in for the policy engine)</span></div>
            <button className="primary" onClick={send} disabled={!!busy}>4 · Sign and send</button>
          </div>}
        </div>}

        {batchRef && <div className="card">
          <h2>Batch {lastJoin!.batchId} <span className="mut">deposit batcher {short(ADDR.depositBatcher)}</span></h2>
          <p>State: <b>{batch?.state ?? "…"}</b>{batch?.state === "pending" && due !== undefined && <> · cut-off {due > 0 ? `in ${Math.ceil(due / 60)} min` : "reached, waiting for the operator"}</>}</p>
          {batch?.state === "finalized" && "exchangeRate" in batch && <p className="mut">Exchange rate frozen: {String(batch.exchangeRate.rate)} / 10^{batch.exchangeRate.decimals}</p>}
          <div className="row-btns">
            {isClient && batch?.actions?.includes("quit") && <button onClick={cancel} disabled={!!busy}>Cancel (quit)</button>}
            {isClient && batch?.actions?.includes("claim") && <button onClick={claim} disabled={!!busy}>Claim shares</button>}
          </div>
        </div>}

        <div className="card">
          <h2>Read access</h2>
          {isClient && <div className="grantform">
            <label>To <code>{short(AUDITOR)}</code> (auditor)</label>
            <select value={grantContract} onChange={(e) => setGrantContract(e.target.value as Address)}>{ACCESS_CONTRACTS.map((c) => <option key={c.addr} value={c.addr}>{c.label}</option>)}</select>
            <select value={grantDays} onChange={(e) => setGrantDays(Number(e.target.value))}>{PRESETS.map((p) => <option key={p.label} value={p.days}>{p.label}</option>)}</select>
            <button onClick={grant} disabled={!!busy}>Grant</button>
          </div>}
          <p className="mut">Active grants, read from the ACL contract on every load:</p>
          {grants.filter((g) => g.expiry > BigInt(now)).length === 0 ? <p className="mut">None.</p> :
            grants.filter((g) => g.expiry > BigInt(now)).map((g) => <div key={g.contract} className="grant">
              Auditor {short(AUDITOR)} · {g.label} · until {new Date(Number(g.expiry) * 1000).toISOString().slice(0, 16).replace("T", " ")} UTC
              {isClient && <button onClick={() => revoke(g.contract, g.label)} disabled={!!busy}>Revoke</button>}
            </div>)}
          {isAuditor && <div className="row-btns">{ACCESS_CONTRACTS.map((c) => <button key={c.addr} onClick={() => auditorRead(c.addr, c.label)} disabled={!!busy}>Auditor: read {c.label}</button>)}</div>}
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

async function readGrants(): Promise<Grant[]> {
  const out: Grant[] = [];
  for (const c of ACCESS_CONTRACTS) {
    const call = getDelegationExpiryContract(zamaSepolia.aclContractAddress as Address, HALCYON, AUDITOR, c.addr);
    const expiry = (await publicClient.readContract(call as any)) as bigint;
    if (expiry > 0n) out.push({ contract: c.addr, label: c.label, expiry });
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
          <span className="mut">{s.time.slice(11, 16)}</span> {s.title}{s.tx && <> · <a href={txUrl(s.tx)} target="_blank" onClick={(e) => e.stopPropagation()}>{short(s.tx)}</a></>}</li>)}</ol>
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
          <Row k="Deposit amount" v={pick("join") ? "encrypted" : "—"} tag={`Encrypted · only ${CLIENT}`} />
          <Row k="Batch state" v={pick("finalized") ? "finalized" : pick("dispatched") ? "dispatched" : pick("join") ? "pending" : "—"} tag="Public" />
          <Row k="Vault position" v={pos?.clear ?? (pick("claim") ? "encrypted" : "—")} tag={pos ? `Decrypted by ${CLIENT} at ${pos.time.slice(11, 16)}` : `Encrypted · only ${CLIENT}`} />
          <Row k="Auditor access" v={pick("revoke") && upto.lastIndexOf(pick("revoke")!) > upto.lastIndexOf(pick("grant")!) ? "revoked" : pick("grant") ? "granted" : "—"} tag="Public (ACL)" />
        </div>
      </section>
      <Side log={upto} shown={steps[i]} sel={i} onSel={setI} verified={verified} />
    </main>
  );
}
