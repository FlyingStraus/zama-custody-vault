# Approach

_Draft, to be finalised before submission._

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

I built the app with Claude Code: I steered, Claude wrote the code. The website is vibe-coded.
What I did myself: I read the vault and SDK docs, chose the custodian angle, and thought through
the cases a custodian's client would actually hit, then tested each one on Sepolia. For example:
deposit, cancel mid-batch, and deposit again into the same batch before the cut-off (a wrong
amount or a client changing its mind); dated read access for an auditor, revoked per token.
Claude also helped me read the SDK package code to check what the docs didn't say, and drafted the
README and this file, which I edited.

**One thing it got wrong.** It first told me a watcher grant could only cover one contract at a
time, with no "whole wallet" option. Reading the SDK further, it found `WILDCARD_CONTRACT`, a single
delegation covering every confidential contract, and corrected itself. A second one: its first
watcher check showed "No access" whenever its event search failed on the public RPC, while the
decrypt (which Zama checks itself) worked. Access is now read directly from the ACL contract.

## Where the time went

About 5 focused hours (plus a 30-minute lunch break, not counted), and the batch waits, about an
hour each on Sepolia, which ran while I worked:
- reading the vault docs and the SDK, choosing the custodian angle: ~1 h
- thinking through client cases and testing them on Sepolia (cancel and resubmit, watchers): ~1 h 15 min
- shield, deposit, batch tracking, cancel and claim: ~25 min
- UI iterations (several layouts before this one): ~1 h 30 min
- RPC reliability (log-range limits, fallbacks, Blockscout): ~15 min
- README, this file and the video: ~30 min
