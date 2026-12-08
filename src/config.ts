// Everything the app talks to. Sepolia, vault `steakhouse-usdc-high-yield`, from
// docs.zama.org/protocol/confidential-vault/reference/addresses (read 2026-12-08).
import { defineVault } from "@zama-fhe/sdk/vaults";
import type { Address } from "viem";

export const CHAIN_ID = 11155111;
export const RPC_URL: string = import.meta.env.VITE_RPC_URL || "https://ethereum-sepolia-rpc.publicnode.com";
export const EXPLORER = "https://sepolia.etherscan.io";

export const ADDR = {
  usdc: "0x9b5Cd13b8eFbB58Dc25A05CF411D8056058aDFfF",
  cusdc: "0x7c5BF43B851c1dff1a4feE8dB225b87f2C223639",
  depositBatcher: "0x5964855395836727Cf62E32d534B54Ccd855eB03",
  redeemBatcher: "0xd06F2a95A810F25745f9dCC1EBb8755877A81726",
  cshare: "0x9A4Ae4951A756B4742ba3a330911af6c1502eA70",
  vault: "0x8c309e5F28CA7fAdE124ac2436F8d476bd6C6f74",
} as const satisfies Record<string, Address>;

export const VAULT = defineVault({
  id: "steakhouse-usdc-high-yield",
  chainId: CHAIN_ID,
  batchers: { deposit: ADDR.depositBatcher, redeem: ADDR.redeemBatcher },
});

// The story (fictional names). Halcyon is the client account; the auditor gets dated read access.
export const PARTNER = "Velmora Custody";
export const CLIENT = "Halcyon Capital";
export const HALCYON: Address = (import.meta.env.VITE_CLIENT_ADDRESS || "0x0D4eA9A391C15db5Cde9E36274faf119DbbD4215") as Address;
export const AUDITOR: Address = (import.meta.env.VITE_AUDITOR_ADDRESS || "0xaAa2D8f0B4f0030cD63d3fff572227aD14FDb204") as Address;

export const DECIMALS = 6;
export const fmt = (v: bigint, d = DECIMALS) => {
  const s = v.toString().padStart(d + 1, "0");
  const whole = s.slice(0, -d).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  const frac = s.slice(-d).replace(/0+$/, "");
  return frac ? `${whole}.${frac.slice(0, 2)}` : whole;
};
export const short = (a?: string) => (a ? `${a.slice(0, 6)}…${a.slice(-4)}` : "");
export const txUrl = (h: string) => `${EXPLORER}/tx/${h}`;
export const addrUrl = (a: string) => `${EXPLORER}/address/${a}`;

// Address book: parties Velmora has pre-approved to receive read access (fictional names).
// A grant to an address outside the book is allowed but flagged for a second approval.
export type Contact = { name: string; addr: Address; role: string };
export const ADDRESS_BOOK: Contact[] = [
  { name: "Northgate Audit (fictional)", addr: AUDITOR, role: "Year-end auditor" },
];
