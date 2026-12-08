# Velmora Custody · confidential yield on Zama

**Hosted app:** https://flyingstraus.github.io/zama-custody-vault/ (Replay tab: our run, no wallet needed) · **Video:** https://www.loom.com/share/16b07acbc10f4c69ad9ef2f416246e1c

A working Sepolia app showing how a crypto custodian would offer its clients yield on stablecoins
through Zama's confidential vaults, and who can read what along the way. Velmora Custody, its
client Halcyon Capital and the watcher Northgate Audit are fictional.

## The partner and what I adapted for them

**Partner: a custodian** (Velmora Custody, an EU custodian holding assets for institutional
clients). Its client Halcyon Capital, a trading fund, keeps idle USDC and wants yield without the
market seeing how much it holds.

What I adapted for a custodian, and why:

| Adaptation | Why a custodian needs it |
|---|---|
| **Watchers**: the account grants read access to a named address, per token (cUSDC, vault shares or both), for a set number of days; the list shows *granted on* and *ends on* read from chain; revoke any time | Funds have administrators (month-end NAV), auditors (year-end) and regulators (on request). Access must be named, dated, revocable and leave a trail. Built on `sdk.delegations.delegateDecryption` / `revokeDelegation` (ACL user-decryption delegation). |
| **Watcher page**: a watcher connects its own wallet, enters the client account, sees which balances it may read and until when, and decrypts with its own key | Shows that read access never means sharing the client's key. Without a grant, the decrypt is refused. |
| **Prepare, approve, then sign**: deposits are built with `vaults.prepareDeposit` (unsigned calls, amount encrypted in the browser), sent to Velmora's policy API (**mocked**), then signed | A custodian never lets a library sign. In production the prepared call goes through Velmora's policy engine and then its MPC signer. Here a mock API and **MetaMask stand in for both**; any signer that signs transactions and EIP-712 messages fits (see "Swapping MetaMask for an MPC signer"). |
| **Batch-aware deposits**: live countdown to the next cut-off; one row per batch, pending → closing → settled ✓; cancel; claim | Operations think in cut-offs. Cancel is all-or-nothing per batch (repeated joins add up into one position, and `quit` returns all of it); the UI says so. Claims are permissionless: the row shows whether Halcyon or Zama's operator delivered the shares. |
| **Shield mark on every encrypted value**, dots until decrypted | One glance tells a product manager what the market can see (USDC, shield amounts, batch totals) and what it can't (positions, deposits). |

## Use case worth highlighting: fix a pending deposit before the cut-off

A custodian's client sends the wrong amount, or changes its mind. Until the batch's cut-off it can
cancel and send again, in the same batch:

1. Deposit 10 cUSDC into batch #2134, then a second deposit into #2134. Deposits into one batch add
   up into **one** encrypted position.
2. Cancel (`quit`): the **whole** position comes back as cUSDC, both deposits (Halcyon decrypts
   200,010 again). Cancel is all-or-nothing per batch.
3. Deposit 11 cUSDC into #2134 again, a fresh position, before the cut-off.
4. #2134 settles; Halcyon claims and holds 50,011 shares (50,000 from #2133 + 11).

Nothing about the corrected amount is visible on-chain: only that Halcyon joined, left and joined
again. The app shows one row per batch, counts only deposits after the last cancel, and asks for
confirmation when a cancel covers several deposits. All of it is in the Replay tab.

## Use case worth highlighting: end a watcher's access early

Every grant has an end date and closes by itself then. But the client does not have to wait: if
an audit finishes early, a relationship ends or something looks wrong, Halcyon revokes the watcher
**before the end date**, in one transaction, and the next decrypt attempt is refused. Revoking is
per token, so access to one balance can be closed while another stays open.

In our run: the watcher had cUSDC and vault shares until 15 Dec; at 12:00 on 8 Dec Halcyon revoked
cUSDC only ([`0xae14f25a…`](https://sepolia.etherscan.io/tx/0xae14f25ab930fcdd923690f8f9ae2e21a46731021a8eda65d853a506e36cc8f3)),
and the watcher could still read the vault shares (50,011) but no longer cUSDC. Earlier, a cUSDC
grant made for 2 hours was revoked after 15 minutes and the watcher was refused at once
([`0x8dd73bb9…`](https://sepolia.etherscan.io/tx/0x8dd73bb9e7f54f453636e1ba85ccf108f6c343e2e605ff8ebeaba7bddd031a23)).

## Policy approval (mocked) and where it is really enforced

Before a deposit is signed, the app sends the prepared, unsigned transaction to **Velmora's policy
API** and shows the decision: destination on the allowlist (Zama's cUSDC wrapper), amount within the
limit, maker-checker. **This API is a mock** (`src/policy.ts`), simulated in the browser and labelled
MOCK on screen.

Can the approval be bypassed by calling Zama's contracts directly?
- **In this demo, yes**: MetaMask holds Halcyon's key, so anyone with that key can call the
  contracts and skip the page.
- **In production, not by the client**: the client never holds the key. The key is split across
  Velmora's MPC signing service, and the policy engine runs before the key shares agree to sign. A
  direct contract call needs a valid signature for that account, and only Velmora's signer can make
  one.
- **Caveat**: Zama's contracts don't know Velmora's rules; they accept any valid signature for the
  account. Enforcement sits at the key, so insiders controlling enough key shares are the residual
  risk, which MPC quorums and the custodian's own controls exist for.
- **To enforce it on-chain as well**, the client account can be a smart account (Safe, or EIP-7702)
  with policy modules (allowlist, co-signers). Not done here; decrypt permits from smart accounts
  (ERC-1271) were not verified in this build.

## What is public, what is encrypted (from our run)

| | Public on-chain | Encrypted |
|---|---|---|
| Shield USDC → cUSDC | the amount | — |
| Deposit into a batch | that Halcyon joined batch #N | the amount (an FHE handle) |
| Batch settlement | the batch total and exchange rate | each participant's share |
| Vault shares (cShare), cUSDC balance | — | the balance; readable by Halcyon and by granted watchers until expiry |

Zama's operator cannot decrypt anyone's amount: FHE permissions on contracts grant computation, not
decryption. Known limits, said in the video: the shield amount is public, and a lone depositor in a
batch is revealed by the batch total.

## Setup and run (for a partner's engineer)

Requirements: Node.js 22+, a browser wallet on Sepolia with a little Sepolia ETH.

```bash
git clone <this repo> && cd zama-custody-vault
npm install
cp .env.example .env      # optional: every variable has a default
npm run dev               # http://localhost:5173
```

Pages: `#account` (the client: balances, Deposit, Watchers), `#watcher` (a watcher's view), `#replay`
(our recorded run, no wallet). The account and watcher addresses default to the ones in our run;
set `VITE_CLIENT_ADDRESS` / `VITE_AUDITOR_ADDRESS` to use your own. The Sepolia relayer needs no
API key. Mock USDC on Sepolia has a public `mint` ("Get test USDC").

`npm run build` writes a static site to `dist/`. The replay reads `public/run.json`.

### Environment variables (`.env.example`)

| Variable | Read by | Default |
|---|---|---|
| `VITE_RPC_URL` | web app | `https://ethereum-sepolia-rpc.publicnode.com` (two more public RPCs are used as fallbacks) |
| `VITE_CLIENT_ADDRESS` | web app | `0x0D4eA9A391C15db5Cde9E36274faf119DbbD4215` |
| `VITE_AUDITOR_ADDRESS` | web app | `0xaAa2D8f0B4f0030cD63d3fff572227aD14FDb204` |
| `PRIVATE_KEY` | `scripts/` only (server-side signer example) | none; never commit a real key |
| `RPC_URL` | `scripts/` only | `https://ethereum-sepolia-rpc.publicnode.com` |
| `AMOUNT_USDC` | `scripts/` only (deposit amount, whole USDC) | `250000` |

### Swapping MetaMask for an MPC signer

The SDK needs a viem `WalletClient` that can send transactions and sign EIP-712 typed data
(`src/zama.ts`). An MPC provider's signer becomes a viem custom account with two functions,
`signTransaction` and `signTypedData`, that call the provider's API after its policy checks. Nothing
else in the app changes. `scripts/` shows the same flow driven by a server-side key, the way a
custodian backend would run it.

## SDK, contracts, transactions

- **SDK:** `@zama-fhe/sdk` **3.9.2** (npm `latest` on 8 Dec 2026), `viem` 2.58, React 18, Vite 6.
  Vault client from `@zama-fhe/sdk/vaults`; browser relayer `web()` from `@zama-fhe/sdk/web`.
- **Network:** Sepolia (chain 11155111). Vault `steakhouse-usdc-high-yield` (Zama's Sepolia staging
  deployment; batches every ~58 minutes).

| Contract | Address |
|---|---|
| USDC (mock) | `0x9b5Cd13b8eFbB58Dc25A05CF411D8056058aDFfF` |
| cUSDC (confidential USDC) | `0x7c5BF43B851c1dff1a4feE8dB225b87f2C223639` |
| Deposit batcher | `0x5964855395836727Cf62E32d534B54Ccd855eB03` |
| Redeem batcher | `0xd06F2a95A810F25745f9dCC1EBb8755877A81726` |
| cShare (confidential vault shares) | `0x9A4Ae4951A756B4742ba3a330911af6c1502eA70` |
| ERC-4626 vault | `0x8c309e5F28CA7fAdE124ac2436F8d476bd6C6f74` |
| ACL (Zama) | `0xf0Ffdc93b7E186bC2f8CB3dAA75D86d1930A433D` |

Accounts in the run: Halcyon `0x0D4eA9A391C15db5Cde9E36274faf119DbbD4215`, watcher
`0xaAa2D8f0B4f0030cD63d3fff572227aD14FDb204`.

### Transactions from our run (8 Dec 2026, Sepolia)

| Step | Transaction |
|---|---|
| **Replay flow (batch #2134, used in the hosted replay)** | |
| Mint 10 mock USDC (testnet only) | [`0xf4ffa359…`](https://sepolia.etherscan.io/tx/0xf4ffa359f2655a2dd9bf5976362aadc987a0be5380cd2923455b0886922c897d) |
| Approve the cUSDC wrapper | [`0xd4a1e63e…`](https://sepolia.etherscan.io/tx/0xd4a1e63e48edab8dce42170331ee1eb9272bbab2bd13ec4d8cfc7cbb0a055a78) |
| Shield 10 USDC → cUSDC (public amount) | [`0xf6e14726…`](https://sepolia.etherscan.io/tx/0xf6e14726ea04c523a180f7ce7debcf7f2b1b5234876c0cacc40a140be033958d) |
| Add watcher: cUSDC, 7 days | [`0x6968c810…`](https://sepolia.etherscan.io/tx/0x6968c810cd15bc3d898123cac6f7480e15e6b5439ec7a59e5a6a1e7e27c21282) |
| Add watcher: vault shares, 7 days | [`0xc8cbe136…`](https://sepolia.etherscan.io/tx/0xc8cbe136ec320c97632122733fd611a0a954d761834e770ce92c6e8bddc95265) |
| Deposit 10 cUSDC into batch #2134 (encrypted) | [`0xb8e2004b…`](https://sepolia.etherscan.io/tx/0xb8e2004bd0a4d50690f59f25af80887a1fdee7922a2c83326406d77fbe92791e) |
| Second deposit into #2134 | [`0x6087ab8d…`](https://sepolia.etherscan.io/tx/0x6087ab8d994fdce96084a35c24f2aa18569eb3cf4b8429a010c0d499aa3e1687) |
| Cancel (quit) #2134: both deposits returned | [`0xea0acea7…`](https://sepolia.etherscan.io/tx/0xea0acea74d496bfc503cbcda4f2a647800f5c792002dcf26f552f05ff223b8f7) |
| New deposit of 11 cUSDC into #2134 | [`0x96d87aaa…`](https://sepolia.etherscan.io/tx/0x96d87aaa013d64bbb56a4da4adba81df880596974d2f78a48a4956f01a6482a6) |
| Batch #2134 closed (Zama's operator) | [`0x9ceab2f5…`](https://sepolia.etherscan.io/tx/0x9ceab2f506ea6550ea7888f0c87d027eef07c26036c01d36426e0924af23f8c6) |
| Batch #2134 settled, share price 1.000000 (Zama's operator) | [`0xe5aa2cdd…`](https://sepolia.etherscan.io/tx/0xe5aa2cdd2dd07b22c38933c2e8caef454c64e2b113c0f264f27131e01dfa6970) |
| Claim shares, batch #2134 | [`0xd5a5e0ac…`](https://sepolia.etherscan.io/tx/0xd5a5e0ac8138075ac6281ad3c4f553966d5c9310324ea03d711a26bbd9f3cef2) |
| Revoke watcher: cUSDC only (vault shares stay readable) | [`0xae14f25a…`](https://sepolia.etherscan.io/tx/0xae14f25ab930fcdd923690f8f9ae2e21a46731021a8eda65d853a506e36cc8f3) |
| **First run (batch #2133)** | |
| Mint 250,000 mock USDC | [`0x0a515e11…`](https://sepolia.etherscan.io/tx/0x0a515e114aaf3ffda3be7619ae4b144a1ea6d8d28a02602ed3ce3856965a7f5f) |
| Shield 250,000 USDC → cUSDC | [`0x26389e5c…`](https://sepolia.etherscan.io/tx/0x26389e5c6dac8a292ca175b31c287bec57336f19cba5ba4dcbabe6156b840f60) |
| Deposit 50,000 cUSDC into batch #2133 | [`0xb6bd8b97…`](https://sepolia.etherscan.io/tx/0xb6bd8b97f6086f456dda9218b3fa15c77421eca948a8b88c560078d4292ec580) |
| Batch #2133 closed (Zama's operator) | [`0xe383191a…`](https://sepolia.etherscan.io/tx/0xe383191a454b31c98fa7f3af3ab2f91f52e0dcb33db59ecaf97353980a8bc090) |
| Batch #2133 settled (Zama's operator) | [`0x3f575589…`](https://sepolia.etherscan.io/tx/0x3f575589495d8595492ae2e4c82f98b01760b86eb15d0b65956718353a91eb9f) |
| Claim shares, batch #2133 | [`0x6a46f6aa…`](https://sepolia.etherscan.io/tx/0x6a46f6aacdab8864d4848133042a148714b6817d7bdbd1c95331011341250b32) |
| Grant watcher: cUSDC, 2 hours | [`0x21e6eaae…`](https://sepolia.etherscan.io/tx/0x21e6eaae8449c7aa504279ed00ef8a4f83c3e1a3a1b991b50e8e075451235579) |
| Revoke watcher: cUSDC (watcher then refused) | [`0x8dd73bb9…`](https://sepolia.etherscan.io/tx/0x8dd73bb9e7f54f453636e1ba85ccf108f6c343e2e605ff8ebeaba7bddd031a23) |

Decryptions are not transactions (a signed EIP-712 request, no gas); they are in `public/run.json`
with their handles and times. The unedited export is `run/raw-run-2026-12-08.json`.

Note: Halcyon's MetaMask account is an EIP-7702 smart account, so its transactions are sent to
MetaMask's DelegationManager (`0xdb9b…`), which calls Zama's contracts. The sender is still Halcyon.

## Repository layout

```
src/config.ts     addresses, vault definition, names
src/zama.ts       viem clients (with fallback RPCs) + Zama SDK + vault client
src/App.tsx       pages: account (balances, Deposit, Watchers), watcher, replay
src/policy.ts     MOCK of Velmora's policy API (approval before signing)
src/runlog.ts     activity log and export
public/run.json   the recorded run the replay uses
scripts/          the same deposit flow from a server-side key (custodian backend example)
APPROACH.md       product feedback and how AI was used
```

Live data: deposits and grant dates come from Blockscout's public Sepolia API, with public RPCs as
the fallback; who has access right now is read directly from Zama's ACL contract.
