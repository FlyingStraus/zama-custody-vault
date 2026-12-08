# Approach

_Draft by Claude for Alzhan's edits: rewrite in your own words before sending._

## Product feedback: an empty balance reads as 0, with no permission check

**What happened.** To test watcher access I granted a watcher read access to Halcyon's vault
shares, revoked it, and had the watcher read again. It still got `0`, for the revoked token and
for cUSDC, which it was never granted. For a moment that looked like broken access control.

**Why.** Halcyon had no confidential balance yet, so `confidentialBalanceOf` returned the all-zero
handle, and the SDK treats a zero handle as `0` without asking the KMS, so no ACL check runs.
`token.decryptBalanceAs({ delegatorAddress })` therefore "succeeds" after a revoke. I found the
check in the package code, not in the docs. The React docs mention a `NoCiphertextError` for a
never-shielded account, but the core `decryptBalanceAs` path returned `0` for me.

**What I'd change.** Make delegated reads of an empty handle say so: a distinct result or the same
`NoCiphertextError`, so "you may read it and it is 0" can't be confused with "there is nothing to
read". At least document it next to `decryptBalanceAs`. In the app I now check the delegation with
the ACL first, then the handle.

Smaller things that also cost time:
- The public Sepolia RPC rejects `eth_getLogs` over ~5,000 blocks and rate-limits bursts, so batch
  and grant history needed an indexer (Blockscout) with RPC as fallback.
- `quit` is all-or-nothing per batch; that is in the Batcher reference, but a UI that lists
  deposits one per transaction invites the wrong expectation.

## How I used AI

I worked with Claude (Claude Code) throughout:
- reading Zama's docs and the SDK package (types and compiled code) to find what to show a
  custodian: prepare-then-sign, delegated decryption, permissionless claim, per-batch cancel;
- writing the React app and the chain-reading code, and checking it against Sepolia from the
  terminal;
- drafting this file, the README and the video script, which I then edited.

**One thing it got wrong.** It first told me a watcher grant could only cover one contract at a
time, with no "whole wallet" option. Reading the SDK further, it found `WILDCARD_CONTRACT`, a single
delegation covering every confidential contract, and corrected itself. A second one: its first
watcher check showed "No access" whenever its event search failed on the public RPC, while the
decrypt (which Zama checks itself) worked. Access is now read directly from the ACL contract.

## Where the time went

_Fill in honestly._ About _N_ focused hours, plus batch waits (~1 hour each on Sepolia):
- reading the vault docs and the SDK, and choosing the custodian angle: _h_
- the deposit, batch and claim flow: _h_
- watchers (grant, list, revoke, watcher page): _h_
- UI iterations (several layouts tried before this one): _h_
- RPC reliability (log limits, fallbacks, Blockscout): _h_
- README, this file, the video: _h_
