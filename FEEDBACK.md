# Bloxchain builder feedback

Clade uses Bloxchain to review ENS subname creation for a new agent. We implemented request preparation and a separate approval command. The commands check that the account is an official Sepolia BasicFactory clone, the registration selector is allowlisted exclusively to the project's UserRegistry, and the request matches the intended label, owner, resolver, and zero-value policy. Live verification confirmed bytecode at the official Sepolia factory. Since December 6, 2026 this runs live on Sepolia: the governed account, roles, allowlist, a held request and five rejected attempts are in VERIFICATION.md (#8).

The official address catalog and BasicFactory wrapper made it straightforward to pin an official deployment. GuardController exposed the pending request's release time and execution parameters, which let us inspect the exact proposed action before preparing approval.

A complete SDK example that configures requester and approver permissions, pins a single ENS registry target, and follows a request through its terminal status would shorten the setup. It would also help to show together the request ID, release time, and effective status a wallet should display after the approval transaction lands. Clade treats the request ID returned by simulation as a prediction and checks both the completed guard record and current ENS state after execution.

## Live run notes (SDK 2.0.2 / contracts 2.0.0)

From wiring Clade's governed ENS registrations (see VERIFICATION.md, #8). All of it is reproducible with `pnpm governance:setup`.

### What worked well
- Minting from the official catalog (`getOfficialBasicMint`, `basicFactorySendGasLimit`) was simple, and `isClone` gave a cheap provenance check.
- The guard model fit our need exactly. One registered function, one allowlisted target, and separate request and approve roles gave us a real "agent can ask, nobody can skip the delay" policy.
- Errors are excellent once decoded with `ALL_ERROR_ABI`. `TargetNotWhitelisted`, `NoPermission` and `BeforeReleaseTime` made our rejection proof self-explanatory.
- `waitForTransactionAndAssertInner` caught our failed batches. Without it we would have reported success.

### Friction we hit
1. **Gas estimates for config batches are too low.** The account catches a failed inner execution, so `eth_estimateGas` on `guardConfigBatchRequestAndApprove` and `roleConfigBatchRequestAndApprove` returns the gas for a *caught failure*. Three of our first batches mined with status success and inner FAILED, with revert data `0x`. A role batch with two roles needs about 5.3M gas inside the call. We now send the outer transaction with a fixed 15M limit, an 8M inner limit, and one role per batch. Suggestion: make the wrappers default to a gas limit derived from the meta-tx `gasLimit` plus overhead, or warn when `options.gas` is missing.
2. **`TransactionEvent.functionHash` semantics.** On a `executeWithTimeLock` request it is the governed execution selector, not the handler selector. The docs did not say which one it is. One sentence in the docs would help.
3. **Doc conflicts.** One guide signs meta-txs with `signMessage`, which is wrong because of the EIP-191 prefix. Another uses typed data. TxAction bit values are shown inconsistently. The SDK's `TxAction` and `createBitmapFromActions` were the reliable source.
4. **No `hasActionPermission` view on BasicAccount.** We proved permissions by simulating real calls instead. A view on the account would make audits easier.
5. **The 1 day minimum time lock** is right for production, but a hackathon demo cannot show a full request-approve cycle in one day. A documented testnet-only factory with a shorter floor would help builders show completion.

The Builder Feedback Form is submitted separately by the team (not by this script).

[Official Bloxchain SDK and documentation](https://github.com/PracticalParticle/Bloxchain-Protocol)
