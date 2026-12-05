# Bloxchain builder feedback

Clade uses Bloxchain to review ENS subname creation for a new agent. We implemented request preparation and a separate approval command. The commands check that the account is an official Sepolia BasicFactory clone, the registration selector is allowlisted exclusively to the project's UserRegistry, and the request matches the intended label, owner, resolver, and zero-value policy. Live verification confirmed bytecode at the official Sepolia factory. The Clade-specific request and approval were covered by local tests and still need a configured Sepolia deployment.

The official address catalog and BasicFactory wrapper made it straightforward to pin an official deployment. GuardController exposed the pending request's release time and execution parameters, which let us inspect the exact proposed action before preparing approval.

A complete SDK example that configures requester and approver permissions, pins a single ENS registry target, and follows a request through its terminal status would shorten the setup. It would also help to show together the request ID, release time, and effective status a wallet should display after the approval transaction lands. Clade treats the request ID returned by simulation as a prediction and checks both the completed guard record and current ENS state after execution.

[Official Bloxchain SDK and documentation](https://github.com/PracticalParticle/Bloxchain-Protocol)
