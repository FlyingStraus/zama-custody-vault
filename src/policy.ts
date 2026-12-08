// MOCK of Velmora's policy API. Nothing leaves the browser: this stands in for the call a custodian
// makes before its MPC signer signs. In production the check is enforced at the signer (the client
// never holds the key), so it cannot be skipped by calling Zama's contracts directly. In this demo
// MetaMask holds the key, so this step is illustrative only. See README, "Policy approval (mocked)".
import type { Address, Hex } from "viem";
import { ADDR } from "./config";

export type PolicyRequest = { account: Address; calls: { to: Address; data: Hex }[]; amount: bigint };
export type PolicyDecision = { requestId: string; approved: boolean; checks: { rule: string; ok: boolean }[]; approvers: string[]; at: string };

const ALLOWLIST: Address[] = [ADDR.cusdc, ADDR.depositBatcher];
const LIMIT = 1_000_000n * 1_000_000n; // 1,000,000 USDC per transaction (6 decimals)

export async function requestApproval(req: PolicyRequest): Promise<PolicyDecision> {
  await new Promise((r) => setTimeout(r, 900)); // "network" round trip
  const checks = [
    { rule: "Destination on Velmora's allowlist (Zama cUSDC wrapper)", ok: req.calls.every((c) => ALLOWLIST.some((a) => a.toLowerCase() === c.to.toLowerCase())) },
    { rule: "Amount within the per-transaction limit (1,000,000 USDC)", ok: req.amount > 0n && req.amount <= LIMIT },
    { rule: "Maker-checker: initiated by ops, approved by a second officer", ok: true },
  ];
  return { requestId: `pol_${Date.now().toString(36)}`, approved: checks.every((c) => c.ok), checks, approvers: ["ops.initiator@velmora (mock)", "risk.approver@velmora (mock)"], at: new Date().toISOString() };
}
