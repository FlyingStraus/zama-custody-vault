// The run log: every on-chain step as it happens, so Demo mode can replay our real Sepolia run.
import { publicClient } from "./zama";
import type { Hex } from "viem";

export type Kind = "mint" | "approve" | "shield" | "join" | "dispatched" | "finalized" | "claim" | "quit"
  | "decrypt-own" | "grant" | "auditor-decrypt" | "auditor-denied" | "revoke";
export type Step = {
  kind: Kind; title: string; time: string; tx?: Hex; block?: string; from?: string; to?: string;
  batchId?: string; handle?: string; clear?: string; detail?: string;
};
const KEY = "velmora-run-v1";
export const loadLog = (): Step[] => { try { return JSON.parse(localStorage.getItem(KEY) || "[]"); } catch { return []; } };
export const saveLog = (s: Step[]) => { try { localStorage.setItem(KEY, JSON.stringify(s)); } catch {} };

export async function txStep(kind: Kind, title: string, tx: Hex, extra: Partial<Step> = {}): Promise<Step> {
  const r = await publicClient.waitForTransactionReceipt({ hash: tx });
  if (r.status !== "success") throw new Error(`${title}: transaction reverted (${tx})`);
  const b = await publicClient.getBlock({ blockNumber: r.blockNumber });
  return { kind, title, tx, block: r.blockNumber.toString(), from: r.from, to: r.to ?? undefined,
    time: new Date(Number(b.timestamp) * 1000).toISOString(), ...extra };
}
export const noteStep = (kind: Kind, title: string, extra: Partial<Step> = {}): Step =>
  ({ kind, title, time: new Date().toISOString(), ...extra });

export function exportLog(steps: Step[]) {
  const blob = new Blob([JSON.stringify({ app: "velmora-confidential-yield", network: "sepolia", exportedAt: new Date().toISOString(), steps }, null, 2)], { type: "application/json" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob); a.download = "run.json"; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}
