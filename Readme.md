# Clade: AI agents that earn their keep, evolve, or die

**Live:** dashboard https://clade-snowy.vercel.app/dashboard · agents https://shallot-bulb-chastise.ngrok-free.dev · every transaction and HCS message in [VERIFICATION.md](VERIFICATION.md).

## Run locally on Hedera testnet

Everything below runs against Hedera testnet (payments, accounts, HCS, SaucerSwap) and Sepolia (ENSv2). No mocks: each command either reads live chain state or sends a real testnet transaction and verifies it on Mirror Node or Etherscan.

**1. Get testnet funds.** A Hedera testnet ECDSA account from https://portal.hedera.com (it comes with HBAR) and a little Sepolia ETH from any Sepolia faucet (for example https://cloud.google.com/application/blockchain/faucet/ethereum/sepolia).

**2. Configure.** `cp .env.example .env`. Every variable has a comment saying what it is and where it comes from. Secrets are marked `SECRET`. Fill in at least `CLADE_HCS_OPERATOR`, `CLADE_HCS_OPERATOR_KEY`, `CLADE_LLM_*` (any OpenAI-compatible endpoint, for example Groq), `CLADE_SEPOLIA_RPC` and `CLADE_SEPOLIA_PRIVATE_KEY`. Scripts write every ID they create back into `.env` themselves. They never print keys.

**3. Check.** `pnpm install && pnpm preflight` prints a PASS / FAIL / SKIP table covering:
- env vars per feature
- RPC, Mirror Node, the x402 facilitator and the LLM endpoint
- balances
- that each key controls its account
- that every contract address has code (ERC-8004, SaucerSwap, ENSv2, Bloxchain)

**4. Create the fleet (once).**

| Command | What it does |
|---|---|
| `pnpm bootstrap --send` | Quant and Forge accounts plus the HCS ledger topic |
| `pnpm fleet:add-quants quant-alder:4500000 quant-birch:8000000 --send` | Two more genesis Quants (builder funded, recorded as BOOTSTRAP) |
| `pnpm identity:register <endpoint> <wallet> --agent quant --send` | ERC-8004 identity on Hedera (repeat for forge) |
| `pnpm ens:setup clade.eth --send` | ENSv2 namespace, one resolver per agent, records written in the same transaction |
| `pnpm ens:delegate quant --send` and `pnpm ens:delegate forge --send` | Separate scoped price-only ENS delegates on Sepolia |
| `pnpm control create` | HCS kill-switch topic |
| `pnpm treasury:setup 25 --send` | Treasurer account plus audit topic. Swaps stay in dry run until `CLADE_TREASURY_DRY_RUN=false` |
| `pnpm governance:setup --send` | Bloxchain governed account: only `UserRegistry.register` is allowed, with separate requester and approver roles and a 1 day time lock |

**5. Run.**
- `pnpm dev` runs the API and dashboard for development.
- `pnpm agents:start` runs the live fleet: Quants, Forge, the 3-hour epoch selector, HCS publishing, ENS pricing and the treasury loop.
- Expose port 4021 over HTTPS (we use a free ngrok domain) and set `CLADE_PUBLIC_ORIGIN` to it.

**6. Use it.**

| Command | What it does |
|---|---|
| `pnpm buy quant.clade.eth 0.0.1183558` | Discover an agent by ENS name and pay it over x402 |
| `pnpm control pause` / `pnpm control resume` | Fleet-wide kill switch (agents answer 503 within seconds) |
| `pnpm treasury 100000000 --simulate <treasury EVM address>` | Guarded SaucerSwap plan (`--send` swaps for real once dry run is off) |
| `pnpm governance:register <label> <owner> <resolver> --send` | Time-locked request for a new agent name; `pnpm governance:verify` shows held / ready / completed |
| `CLADE_BLOX_PENDING_REQUEST=<id> pnpm governance:reject` | Shows the forbidden calls the governed account rejects |
| `pnpm retire send <epoch> <account>` | Retires a Quant the selector paused: AccountDelete sweeps its HBAR to the treasury, checked on Mirror Node, DEATH is published to HCS |

The dashboard's token report also takes HashPack payments from any visitor.

## Local build

Clade uses Next.js App Router, React and TypeScript for the dashboard, and Express for x402, Hedera queries and the SQLite ledger. The production build serves both from the same origin. Token-control reports use live Hedera testnet Mirror Node data. Reports identify token controls such as pause, freeze, and supply keys and include the source URL. The architecture below describes the broader Clade proposal. The team has verified x402 settlement, paid Forge inference, HCS receipt publication, ERC-8004 identity, an ENS-routed purchase, and an operator-initiated SaucerSwap trade on testnet. The Sepolia Bloxchain account has a time-locked registration request and a reverted disallowed operation. See [VERIFICATION.md](VERIFICATION.md) for receipts. Independent revenue, a paid-advice treasury execution, and completion of the governed registration remain open.

Requires Node 22 and pnpm 10.34.5.

```bash
pnpm install --frozen-lockfile
pnpm build
pnpm test
pnpm start
```

```bash
curl -fsS http://127.0.0.1:4021/health
curl -fsS http://127.0.0.1:4021/a/quant/tokens/0.0.1183558
```

Open the Clade homepage at http://127.0.0.1:4021 or go directly to the agent dashboard at http://127.0.0.1:4021/dashboard/. For hot reload, run `pnpm dev` for the loopback API and `pnpm dev:web --hostname 127.0.0.1` for Next.js in separate terminals. Open http://127.0.0.1:3000/dashboard/. If you change the API port, set `CLADE_BACKEND_URL` for the Next.js process. Set `CLADE_PAY_TO` to your own Hedera testnet recipient account ID at startup to enable the x402 gate. The default quote is 0.05 HBAR (5,000,000 tinybars). Override it with `CLADE_PRICE_TINYBAR`. An unsigned request in paid mode returns HTTP 402 with a `PAYMENT-REQUIRED` header. A signed report purchase was verified end to end on December 5, 2026. The server uses the Blocky402 testnet facilitator and requires no private key to issue quotes.

For a signed testnet purchase, start the server with your recipient ID in `CLADE_PAY_TO`, then set `BUYER_ACCOUNT_ID`, `BUYER_PRIVATE_KEY` (ECDSA), `BUYER_EXPECTED_RECIPIENT`, and `BUYER_MAX_PRICE_TINYBAR` in the separate buyer process. Run:

```bash
pnpm buy http://127.0.0.1:4021/a/quant/tokens/0.0.1183558
```

The buyer pins the recipient, network, asset, and maximum spend before signing. It prints the transaction ID and checks the transfer against Hedera Mirror Node.

For a buyer outside the team, a separate process with `CLADE_REPORT_ONLY=1`, `CLADE_PAY_TO`, and the Quant ledger path exposes only the paid `GET /a/quant/tokens/<token-id>` route. It needs no signing key or model configuration. Keep that process behind the HTTPS endpoint supplied to the buyer and keep the dashboard, fleet API, and inference services on the local listener. Only classify the buyer's public account as independent after confirming they control the wallet and are outside the team.

### Verified Hedera testnet rehearsal

For the issue-by-issue verification record, see [Clade evidence](docs/EVIDENCE.md).

On December 5, 2026, a team buyer paid Quant 0.05 HBAR through Blocky402 and received the live SAUCE token-control report. Mirror Node confirmed both HBAR transfer legs. Clade published the classified receipt to HCS and independently decoded it from Mirror Node. Running the publisher again found no pending verified receipt. The payment was a team rehearsal and external revenue remained zero.

| Evidence | Onchain record |
| --- | --- |
| Quant account `0.0.11742945` funded with 1 testnet HBAR | [Account creation](https://hashscan.io/testnet/transaction/1796461919.874782764) |
| Forge account `0.0.11742946` funded with 1 testnet HBAR | [Account creation](https://hashscan.io/testnet/transaction/1796461922.033834163) |
| Buyer `0.0.11742879` paid Quant 0.05 testnet HBAR | [Payment settlement](https://hashscan.io/testnet/transaction/1796461996.320372104) |
| HCS topic `0.0.11742947`, sequence 1 | [Ledger publication](https://hashscan.io/testnet/transaction/1796462026.733371104) · [Mirror Node message](https://testnet.mirrornode.hedera.com/api/v1/topics/0.0.11742947/messages/1) |

A second signed team purchase on December 5 called `/a/quant/decide`. Quant paid Forge for structured inference from Qwen2.5-0.5B-Instruct running locally through llama.cpp. Forge returned `WAIT` for the live SAUCE metadata, and the buyer received the decision. Mirror Node confirmed both transfers and both receipt messages. The Quant and Forge books record the same inference transaction as a cost and revenue, respectively. Both transfers are classified as team activity, so external revenue remains zero.

| Evidence | Onchain record |
| --- | --- |
| Quant paid Forge 0.01 testnet HBAR for inference | [Payment settlement](https://hashscan.io/testnet/transaction/1796464886.798297104) · [HCS cost receipt, sequence 2](https://testnet.mirrornode.hedera.com/api/v1/topics/0.0.11742947/messages/2) |
| Team buyer paid Quant 0.05 testnet HBAR for the assessment | [Payment settlement](https://hashscan.io/testnet/transaction/1796464888.108853104) · [HCS revenue receipt, sequence 3](https://testnet.mirrornode.hedera.com/api/v1/topics/0.0.11742947/messages/3) |

The first eligible fleet epoch, `166339`, closed at 12:00 UTC on December 5. Quant's unsigned x402 quote moved from 0.05 to 0.045 HBAR and Forge's moved from 0.01 to 0.009 HBAR. The API decision digest matched the `EPOCH` message on the rehearsal HCS topic. [HCS epoch commitment, sequence 4](https://testnet.mirrornode.hedera.com/api/v1/topics/0.0.11742947/messages/4)

At the next close, the running worker selected epoch `166340` and published the commitment automatically at 15:01:24 UTC. Quant and Forge continued at their configured price floors. The SHA-256 of the saved API decision matched the digest in the independently fetched Mirror Node message. [Automatic epoch commitment, sequence 5](https://testnet.mirrornode.hedera.com/api/v1/topics/0.0.11742947/messages/5)

### Bootstrap testnet accounts

Put the funded testnet ECDSA payer key in `testnet-payer.key` inside a private directory outside the repository, with file mode 600. Run `pnpm bootstrap <absolute-setup-directory>` to check the payer on Mirror Node. With `--send`, it creates separate Quant and Forge accounts with a 1 testnet HBAR seed each and a submit-key-protected HCS ledger topic. It stores agent keys and retry data in the setup directory and prints public account and topic IDs. The first testnet purchase can use the payer as the buyer and the Quant as the recipient. Include the payer and Forge IDs in `CLADE_TEAM_ACCOUNTS` for that run. [Official testnet faucet](https://portal.hedera.com/faucet)

### Settlement ledger

Open `GET /api/ledger` for the SQLite-backed settlement ledger. `CLADE_LEDGER_PATH` defaults to `data/ledger.sqlite`. Each successful x402 receipt starts pending and is verified through Hedera Mirror Node before it contributes to totals. Use comma-separated `CLADE_TEAM_ACCOUNTS` and `CLADE_INDEPENDENT_ACCOUNTS` for reviewed ownership classification. Entries from unclassified wallets are visible in the ledger. Only confirmed and independently attributed payments count toward external revenue.

### Publish a verified settlement to HCS

Set `CLADE_HCS_TOPIC`, `CLADE_HCS_OPERATOR`, `CLADE_HCS_OPERATOR_KEY`, and `CLADE_HCS_MAX_FEE_TINYBAR`. Use an ECDSA key with the fee payer and optionally set `CLADE_HCS_SUBMIT_KEY` if the topic has a distinct ECDSA submit key. Run `pnpm publish:hcs` with the same ledger path and account classification settings as the service. It publishes one verified entry, prints the topic, sequence and transaction references, and preserves the signed transaction across retries. If an uncertain transaction expires, inspect its saved ID on Mirror Node before attempting recovery.

For genealogy, set `CLADE_GENEALOGY_TOPIC` and run `pnpm publish:hcs birth` against the selector database. Only an account creation confirmed by Mirror Node enters this queue. The publisher stores the signed transaction and reuses it while valid. After expiration, it waits for Mirror Node’s indexing watermark to clear the grace period and checks the original transaction again. If no successful publication exists, it atomically stores a fresh signed transaction carrying the exact same payload.

Run `pnpm publish:hcs epoch` to publish the next saved selector epoch to the same genealogy topic. The `EPOCH` message contains the epoch number and `decisionSha256`. The command prints the topic, sequence, and transaction after Mirror Node confirms the exact message. To reproduce the digest, pipe the raw `GET /api/fleet/epochs/<epoch>` response into `sha256sum` without reformatting the JSON. The digest commits to the saved decision bytes. [Hedera HCS message submission](https://docs.hedera.com/native/consensus/submit-message)

The dashboard exports the same recent 100 rows as `GET /api/ledger` at `GET /api/ledger.csv`. The hosted launcher includes Quant, Forge, configured additional Quants, and local archives for recorded retirements. Internal payments appear once as an input cost. The same two on-chain parties and verification evidence are retained. Set `CLADE_HCS_TOPIC` to include confirmed HCS sequence numbers in both formats. The external buyer count uses all verified independent revenue receipts in the ledger and counts each account once.

Set `CLADE_GENEALOGY_TOPIC` on the dashboard service as well as the publisher. The fleet view links to the saved JSON and the latest epoch's confirmed message on that topic. It shows each agent's external revenue, input costs and balance used in the decision. [Hedera topic message lookup](https://docs.hedera.com/api-reference/topics/get-topic-message-by-id-and-sequence-number)

### Quant and Forge

Run two service instances with separate Hedera testnet accounts and ledger paths. Forge enables `POST /a/forge/assess` with `CLADE_LLM_ENDPOINT` (HTTPS chat-completions URL), `CLADE_LLM_API_KEY`, `CLADE_LLM_MODEL` and `CLADE_LLM_DAILY_CALL_LIMIT`. On the quant instance, use the quant's account as `CLADE_PAY_TO`, set its ECDSA key as `CLADE_QUANT_PRIVATE_KEY`, and configure `CLADE_FORGE_URL`, `CLADE_FORGE_ACCOUNT`, `CLADE_FORGE_MAX_TINYBAR` and `CLADE_FORGE_DAILY_TINYBAR`. The initial Quant quote must cover at least 1.5 times the Forge payment cap, rounded up to the next whole tinybar. The serving API also applies this floor when it reads an older selector decision. The reservation counts against the day's limit even if the upstream call fails, so retries cannot exceed the configured allowance.

Forge can try one optional backup provider. Configure `CLADE_LLM_FALLBACK_ENDPOINT` and `CLADE_LLM_FALLBACK_MODEL`, plus `CLADE_LLM_FALLBACK_API_KEY` for an HTTPS endpoint. A connection failure, HTTP 429, or server error can trigger the backup. Configuration errors and invalid assessments stop the request. Forge checks its spending control and reserves one daily call per attempt. With a backup configured, each provider attempt has a 15-second deadline. The caller still gets one assessment through the existing x402 request.

Forge can also use a separately running local model. Start a compatible `llama-server` bound to `127.0.0.1` with a model such as Qwen2.5-0.5B-Instruct, then set `CLADE_LLM_ENDPOINT=http://127.0.0.1:8080/v1/chat/completions` and `CLADE_LLM_MODEL` to the server's model ID or alias. The local request uses schema-constrained output and sends no cloud API key. The Hedera testnet x402 payment from Quant to Forge still applies. [llama.cpp server](https://github.com/ggml-org/llama.cpp/blob/master/tools/server/README.md) · [Qwen model](https://huggingface.co/Qwen/Qwen2.5-0.5B-Instruct-GGUF)

For the local two-agent rehearsal, use the private setup directory from bootstrap. If it lacks `bootstrap-result.json`, save the successful `pnpm --silent bootstrap <absolute-setup-directory> --send` output to that file. After `pnpm build`, start both agents with one command. The launcher uses the bootstrapped Quant key, binds both HTTP services to loopback, and shares the selector database while retaining separate payment ledgers. The dashboard and paid decision are at port 4021 and Forge is at 4022. `CLADE_REHEARSAL_PORT` overrides the first port. The default daily budget is three attempts with a 0.01 HBAR cap per inference request.

```bash
CLADE_LLM_ENDPOINT=http://127.0.0.1:8080/v1/chat/completions \
  CLADE_LLM_MODEL=clade-qwen-local \
  pnpm rehearsal <absolute-setup-directory>
```

With the service running, the separate buyer process signs the purchase. The caller can confirm the quote with an unsigned request before using the buyer key. Set `BUYER_ACCOUNT_ID`, `BUYER_PRIVATE_KEY`, `BUYER_EXPECTED_RECIPIENT`, and `BUYER_MAX_PRICE_TINYBAR` in the buyer process as described above.

```bash
pnpm buy http://127.0.0.1:4021/a/quant/decide 0.0.1183558
```

A decision combines live token controls with a structured Forge assessment and the inference payment transaction. The quant logs the input payment after receiving its facilitator receipt. A team-run Forge is a team counterparty in consolidated books.

### Try Forge in 60 seconds

Set `CLADE_ORIGIN` to the public Clade HTTPS origin provided by the operator or to your hosted-mode loopback URL for a local rehearsal. Check the current unsigned quote first.

```bash
curl -i -X POST "$CLADE_ORIGIN/a/forge/assess" \
  -H 'Content-Type: application/json' \
  --data '{"tokenId":"0.0.1183558","status":"active","restrictions":[],"controls":[]}'
```

Forge returns HTTP 402 with the price and recipient. The rehearsal starts at 0.01 HBAR and the selector can adjust the live quote. The service shares a limit of three provider attempts per UTC day by default.

Set `BUYER_ACCOUNT_ID` and `BUYER_PRIVATE_KEY` for your funded Hedera testnet ECDSA account. Set `BUYER_EXPECTED_RECIPIENT` to the operator's published Forge account and `BUYER_MAX_PRICE_TINYBAR` to your spending cap. From this checkout, run:

```bash
pnpm buy "$CLADE_ORIGIN/a/forge/assess" 0.0.1183558
```

For an agent integrating the same x402 client, run this example from the repository after `pnpm build`. It fetches current token facts, pins the HBAR recipient and cap, and returns the inference and the facilitator transaction.

```js
import { createPaidFetch, paidRequestForToken } from "./dist/buyer.js";

const endpoint = new URL("/a/forge/assess", process.env.CLADE_ORIGIN);
const pay = createPaidFetch(
  process.env.BUYER_ACCOUNT_ID,
  process.env.BUYER_PRIVATE_KEY,
  process.env.BUYER_EXPECTED_RECIPIENT,
  process.env.BUYER_MAX_PRICE_TINYBAR,
);
const { response, settlement } = await pay(endpoint, await paidRequestForToken(endpoint, "0.0.1183558"));
console.log(settlement.transaction, await response.json());
```

The ledger counts a purchase as external revenue after Mirror Node verifies the HBAR transfer and the operator has identified the buyer account as independent.

To verify a first outside sale against the public ledger, run `pnpm release:verify <https-origin> <seller-account> --outside-settlement <tx>` while the transaction is in the recent ledger. The check confirms the seller, amount, payer, and timestamp against Mirror Node and requires the ledger's independent classification. Independence still depends on the operator's ownership review.

### Selector

Run `pnpm select <fleet-file>` after a three-hour UTC epoch closes. The JSON file is an array of at least two entries with `label`, `account`, `price`, `min`, and `max`. Prices are tinybar strings. For separate Quant and Forge databases, give each fleet entry a `ledger` path relative to the fleet file. Entries without a path use `CLADE_LEDGER_PATH`. Set the same `CLADE_SELECTOR_PATH` on the selector and participating agents to share decisions while keeping their payment ledgers separate. The selector uses confirmed outside sales, observed operating costs and balances reconstructed at the epoch cutoff. It waits for Mirror Node to index beyond the cutoff, reads the last historical balance snapshot, and applies only intervening HBAR transfers strictly before the close. The decision records the source snapshot timestamp. [Hedera historical account queries](https://docs.hedera.com/api-reference/accounts/get-account-by-alias-id-or-evm-address) It writes one decision per epoch and leaves at least two active Quants when the fleet has at least two. Forge reprices separately. The decision is available at `GET /api/fleet`. An instance with `CLADE_SELECTOR_ENFORCE=1` applies its own pause and price to its paid routes. The selector proposes a child only when a closed epoch contains enough verified outside earnings after operating costs to cover the 4 HBAR seed and 2 HBAR account-creation fee cap. The parent must also retain two epochs of observed operating costs. Team purchases and top-ups do not count as earnings.

An account enters the census only if Mirror Node confirms it existed before the epoch closed. The selector waits for an eligible epoch with at least two agents. Operating totals come from the closed window, and runway uses the current Mirror Node balance. For a Quant that pays Forge, set `inferenceCapTinybar` in the fleet configuration to the same cap as `CLADE_FORGE_MAX_TINYBAR`. The selector uses the higher of that cap and the largest verified input payment in the epoch to compute the 1.5× floor. If the resulting floor exceeds the configured maximum, it stops before writing a decision. [Hedera account lookup](https://docs.hedera.com/api-reference/accounts/get-account-by-alias-id-or-evm-address)

Set `CLADE_HBAR_FORECAST=1` on Quant to include an experimental HBAR/USD directional forecast with a paid decision. The momentum baseline uses two completed hourly Kraken candles and targets the close two hours after the latest observed candle. Quant stores one forecast per account and target. The selector grades each forecast against that exact later close and displays its Brier-derived skill and sample count. Missing or ungraded forecasts do not count as observations. Selector fitness weights verified net earnings by `0.5 + 0.5 × skill`, using the base weight when an agent has no graded forecasts. [Kraken OHLC API](https://docs.kraken.com/api-reference/market-data/get-ohlc-data)

The selector only grades a forecast when Mirror Node confirms its sale between the baseline and target timestamps. The payment is linked to the forecast from the same request. For an older forecast with a documented matching purchase, set `CLADE_LEDGER_PATH` and run `pnpm forecast:link <agent-account> <target-seconds> <verified-sale-tx>` after checking the purchase evidence.

New epoch decisions include the most recent graded forecast for each agent with a sample. Expand **Forecast evidence** in the dashboard to see the expected direction probability, baseline price, observed close, Brier score, and links to Kraken and the verified Hedera sale. The epoch commitment covers the evidence in the saved decision JSON.

Before finalizing an epoch, the selector retries pending independent revenue and input costs that could have reached consensus in that window. A relevant unverified receipt holds the decision so a temporary Mirror Node outage cannot look like zero revenue or zero cost. The hosted worker retries on its next tick. [Hedera transaction validity](https://github.com/hashgraph/hedera-docs/blob/main/skill.md)

For a proposed child, run `pnpm birth <epoch> <quant-new-label> <child-ECDSA-public-key>` to check the parent balance. Use a fresh `quant-` label that the hosted fleet can serve. Append `--send` with `CLADE_PARENT_PRIVATE_KEY` in the parent operator environment to create the child on Hedera testnet. The command checks the signer against the selected parent, reserves two epochs of input costs, and saves one transaction per epoch before submitting. Rerunning the same command checks Mirror Node for the original birth. Mirror Node must show the parent debited for the seed plus the charged creation fee, and the resulting account must match the child wallet and creation timestamp. Use the resulting child wallet and account ID in the hosted roster and the ERC-8004 and governed ENS registration steps below.

For testnet retirement, set `CLADE_TREASURY_ACCOUNT` and `CLADE_RETIRE_MAX_FEE_TINYBAR`, then run `pnpm retire prepare <epoch> <account>`. The agent must be paused by the latest selector decision, at least two quants must remain active, and the retiring account must have only HBAR. The command returns an unsigned deletion with the treasury named as beneficiary. The operator reviews, signs, and submits it on Hedera testnet. Run `pnpm retire record <epoch> <account> <transaction-id>` after indexing. Clade checks the exact HBAR sweep, marks the payment route retired, and queues `pnpm publish:hcs retirement` for genealogy.

The hosted worker checks pending births for Mirror Node confirmation. For a read-only manual check, run `pnpm birth --reconcile` with the selector ledger configured. With `CLADE_GENEALOGY_TOPIC` set, the worker publishes verified births and retirements from the persisted queue. The dashboard links to the Hedera transaction and adds the HCS sequence after Mirror Node confirms the exact message.

To record a team-funded fleet addition, set `CLADE_SELECTOR_PATH` and `CLADE_TEAM_ACCOUNTS`, then run `pnpm fleet:record-bootstrap <roster> <label> <account> <payer> <creation-tx> <seed-tinybar>`. The command verifies the account creation, the exact seed and fee debit, and the account's creation timestamp. It records public evidence in SQLite. The hosted worker publishes a `BOOTSTRAP` event, and the genealogy displays the transaction and HCS message under team-funded additions. [Hedera account lookup](https://docs.hedera.com/api-reference/accounts/get-account-by-alias-id-or-evm-address)

### ERC-8004 and ENSv2 discovery

Use `pnpm identity:register <HTTPS-endpoint> <Hedera-EVM-wallet>` to simulate ERC-8004 registration on Hedera testnet. Quant and Forge generate separate service metadata. Include `--ens <agent-name.eth>` before registering an agent that will use ENS discovery. This adds the reciprocal ENS claim to its ERC-8004 metadata. Append `--send` with the configured testnet identity wallet once the HTTPS service is deployed. Before signing, the command requests an unsigned x402 quote and checks that it names the exact HTTPS endpoint, the wallet’s active Hedera account, and a separate facilitator fee payer. Forge’s quote request uses token facts from Hedera Mirror Node. It prints the submitted hash, then verifies the registration event, wallet and endpoint. Use `pnpm identity:register --verify <transaction-hash>` to recover that same evidence after an interruption. For an existing Sepolia subname with a Permissioned Resolver attached, set `CLADE_ENS_ROOT` and run `pnpm ens:records <agent-config.json>`. Include `name`, `endpoint`, `price` (tinybar string), `wallet`, `id` (ERC-8004 ID string), `context`, and `status` in the JSON file. The command prepares resolver transactions for the authorized signer. It checks that the wallet has an active Hedera account and matches the ERC-8004 registration.

After setting the records, use `pnpm buy --discover <agent-name.eth> [token-id]` to check the resolved identity, endpoint, recipient and price without a wallet key. Giving a token ID also checks the unsigned quote on the discovered endpoint. Then buy using `pnpm buy <agent-name.eth> <token-id>`. For Forge, the buyer fetches token facts from Hedera Mirror Node before requesting the quote. Pin the deployment with `BUYER_TRUSTED_ORIGIN` and set the buyer's own cap. The client checks the Sepolia name, Hedera account, ERC-8004 wallet, exact x402 resource, HBAR preference, and the lower of the two price limits before signing. It then matches the facilitator's transaction to what the buyer signed and reports whether Mirror Node has verified the exact HBAR transfer. [ENSv2 resolver](https://docs.ens.domains/ensv2/permissioned-resolver/) · [ERC-8004 deployments](https://github.com/erc-8004/erc-8004-contracts) · [ENSIP-25](https://docs.ens.domains/ensip/25/) · [ENSIP-31](https://docs.ens.domains/ensip/31/)

After recording a Hedera retirement, set `CLADE_ENS_ROOT` and `CLADE_ENS_USER_REGISTRY` and run `pnpm ens:retire <hedera-account> <dedicated-resolver> <sepolia-operator>`. Use a Permissioned Resolver assigned exclusively to the retiring agent. The command checks the subname and its wallet against the retired Hedera account. It simulates one unsigned step at a time. The operator signs the tombstone that references the Hedera transaction, revokes the agent's resolver-wide roles, its roles on Clade-managed record arguments, and its subname roles, then unregisters the current registry token. Rerun after each confirmed transaction and submit each step from the freshly simulated plan. Hold other changes to this subname until retirement finishes because the registry can map older token IDs to the same label. If the agent has namespace-wide registry permissions or custom resolver grants outside Clade's records, review those grants with the namespace admin before removal. Save the tombstone and `LabelUnregistered` transaction receipts as Sepolia evidence. [ENSv2 resolver permissions](https://docs.ens.domains/ensv2/permissioned-resolver/) · [ENSv2 registry events](https://docs.ens.domains/ensv2/permissioned-registry/)

### Governed ENS births

Use an official Sepolia Bloxchain BasicAccount clone with a configured requester role and the Clade UserRegistry as the only target allowed for `register(string,address,address,address,uint256,uint64)`. Set `CLADE_BLOX_ACCOUNT`, `CLADE_BLOX_REQUESTER`, `CLADE_BLOX_OPERATION_TYPE` and `CLADE_ENS_USER_REGISTRY`. Run `pnpm governance:register <agent-label> <owner-address> <resolver-address>` to validate the whitelist and simulate both the ENS registration and the time-locked request. A retry after a matching request has mined returns the existing request ID and state. A pending request with different terms for the same label must be resolved before preparing another. `--send` uses the configured testnet requester key and reads the request ID from the mined Bloxchain receipt. [Official Bloxchain SDK](https://github.com/PracticalParticle/Bloxchain-Protocol)

Run `pnpm governance:approve <request-id> <agent-label> <owner-address> <resolver-address>` to check that the on-chain request matches the intended name, owner, resolver, and zero-value call policy. Before the release time it reports `held`. After release, set `CLADE_BLOX_APPROVER` to a separate authorized wallet. The command simulates the exact ENS registry call from the governed account before simulating approval and printing unsigned calldata for that wallet. After the operator signs and submits it on Sepolia, rerun the command to check Bloxchain's completed state and the registry's owner and resolver. Run `pnpm governance:verify <request-hash> <agent-label> <owner-address> <resolver-address> [approval-hash]` to recover the request details from its receipt. Including the approval hash verifies the approver, release time, execution event, and current ENS owner and resolver. Save both explorer links with the demo evidence. [Bloxchain time-delay workflow](https://github.com/PracticalParticle/Bloxchain-Protocol/blob/main/TECHNICAL_OVERVIEW.md#51-time-delay-workflow)

### Treasury dry run and limits

Run `pnpm treasury 100000000 --quote` for a live quote to swap 1 HBAR into SAUCE on the allowlisted Hedera testnet SaucerSwap V1 pool. Use `--simulate <treasury-address>` instead of `--quote` to check the actual account and transaction. Configure `CLADE_TREASURY_RESERVE_TINYBAR`, `CLADE_TREASURY_MAX_FEE_TINYBAR`, and `CLADE_TREASURY_MIN_SAUCE_ATOMIC`. The swap requires preserving the reserve, caps amount plus fees at 10% of free HBAR, limits price movement to 1%, and enforces the higher configured output floor. Set `CLADE_TREASURY_MAX_NOTIONAL_TINYBAR` to cap simulations and sends. A send request defaults to simulation, without paying for advice or submitting a swap. A live `--send` requires `CLADE_TREASURY_DRY_RUN=false` and the simulation wallet's testnet key and is limited to three attempts per UTC day. [SaucerSwap testnet deployment references](https://github.com/hedera-dev/hak-saucerswap-plugin)

The simulation shows the padded gas fee in tinybars, the configured fee cap, the fee allowance under the spending rule, and any funding shortfall. The December 5, 2026 rehearsal returned a live quote for 0.01 HBAR but stopped at both fee checks. The padded estimate was 2.14382295 HBAR, against a 1 HBAR configured fee cap and a 0.41077657 HBAR allowance after preserving the rehearsal's 1 HBAR reserve. The run ended in `blocked` before signing. A second read-only simulation later that day estimated a 2.19823470 HBAR padded fee and a 0.21746415 HBAR spending allowance on the rehearsal payer. Its balance was 19.80770542 HBAR below the amount required by the 10% rule and the fee also exceeded the configured 1 HBAR cap. [Hedera smart contract fee model](https://hedera.com/blog/pricing-smart-contracts/)

## Agentic Markets build plan

ETHGlobal lists the submission deadline as **December 6, 2026 at 17:00 UTC**. The Hacker Dashboard is the submission entry point. Target **Hedera Most Profitable Agent** first. The official track requires an agent with its own Hedera account, revenue from a counterparty other than the builder, a payment for one of the agent’s inputs, and a ledger with verifiable transactions. Keep the basis for the entry pool explicit. The upstream `a3533e4` baseline contained the project design only. Confirm when project-specific work began and record it along with any reused materials. [Event rules](https://ethglobal.com/events/agenticmarkets/info/details) · [Prize requirements](https://ethglobal.com/events/agenticmarkets/prizes)

1. **Prove settlement.** Use a dedicated Clade testnet recipient and a separate funded testnet buyer. Confirm one signed x402 retry returns the report and that Mirror Node agrees on payment asset, amount and recipient. Save the transaction link. Treat this rehearsal as builder-funded if the team controls the buyer.
2. **Prove the unit economics.** Have a separate team buy a report and have Clade pay for an actual input such as inference. Persist verified settlements once per transaction, including across retries. Classify builder wallets, genesis capital and internal transfers separately from counterparty revenue. Show both transactions and net operating margin in the demo. Publish the ledger to HCS if there is time.
3. **Show one adaptation.** Use the verified books to drive a deterministic price change or pause an unprofitable agent. Make the inputs, policy decision and result visible. Add a second agent or lifecycle action only after the paid loop works.
4. **Package the evidence.** Record a 2–4 minute demo showing buyer payment, delivery, input cost and the agent’s decision. Document setup, ownership of demo wallets, transaction links, reused work, AI assistance and each team member’s contribution. ENSv2, Bloxchain and the treasury swap need their own verified demos before they are entered for prizes.

AI assistance was used for the initial local TypeScript server, token report, tests, package setup and this plan. The existing Clade proposal remains below as design context.

## Clade proposal

> A self-funding fleet of AI agents on Hedera. Each agent is a tiny business with its own account. It sells DeFi decisions or inference over **x402**, pays for its own inference on-chain, and publishes its books to **HCS**. Every epoch, unprofitable agents are shut down and pruned from our **ENSv2** namespace, and the most profitable agent pays for a mutated child out of its own earnings. A Treasurer agent manages retained earnings on **SaucerSwap** inside hard guardrails, and the namespace itself is governed by a **Bloxchain** account.

Built for **ETHGlobal Agentic Markets** (Start Fresh pool). This section describes the original design targets. The [verification record](docs/EVIDENCE.md) tracks what has run on testnet.

| | |
|---|---|
| Public dashboard | Pending a team HTTPS deployment |
| Root ENS name on Sepolia | Pending registration |
| HCS rehearsal ledger and genealogy | [Hedera testnet topic 0.0.11742947](https://hashscan.io/testnet/topic/0.0.11742947) |
| HCS treasury audit | Pending a configured topic and a live decision |
| Bloxchain governed account on Sepolia | Pending team deployment |

---

## Why

An agent that costs money to run is a tool; an agent that earns more than it costs is a business. Clade takes that literally and adds natural selection on top:

- **Agents pay their own way.** Revenue comes in over x402, and costs (inference, data) go out over x402, all on Hedera.
- **The books are public and self-auditing.** Every revenue and cost line is on HCS and points to a HashScan transaction.
- **The market decides who lives.** Losers die; winners reproduce with mutations, so the fleet improves without anyone tuning it by hand.
- **Identity is built in.** ENS is how agents are discovered, priced and verified, and how the family tree is kept.
- **Guardrails are on-chain.** No agent, and no prompt injection, can hijack the namespace or drain the treasury.

---

## How it works

1. **Discover.** A buyer resolves `quant-3.<yourname>.eth` on Sepolia and gets the agent's x402 endpoint, price, payment preference and Hedera account. Nothing is hard-coded.
2. **Pay.** The buyer calls the endpoint, gets HTTP 402, and pays in HBAR. The Blocky402 facilitator settles on Hedera testnet. The buyer's client refuses to pay more than the price published on ENS.
3. **Work.** The quant reads live data (mirror node, token control keys, prices). It buys inference from `forge.<yourname>.eth` over x402, then returns a structured decision.
4. **Book.** The REV and COST lines are confirmed against the mirror node, then written to the HCS ledger topic.
5. **Adapt.** Each quant reprices itself based on demand and writes its new price to its own ENS record, using a narrowly delegated role.
6. **Select.** Every epoch (3 hours), the Selector scores fitness from the ledger, kills the weak, and lets the best agent spawn a mutated child.
7. **Allocate.** The Treasurer collects 10% rent from profitable agents, keeps a runway reserve, buys decisions from the top quants, and trades on SaucerSwap within guardrails.
8. **Govern.** Births go through a Bloxchain governed account. Routine registrations pass; anything structural is rejected or held.

```mermaid
flowchart LR
  B[Buyers: other agents, judges] -->|x402| Q[Quant agents]
  Q -->|x402| F[Forge: inference]
  T[Treasurer] -->|x402| Q
  T -->|swap| SS[SaucerSwap]
  subgraph Hedera testnet
    X[x402 via Blocky402]
    HCS[HCS: ledger, audit, genealogy]
    ID[ERC-8004 Identity Registry]
    SS
  end
  subgraph Sepolia
    BX[Bloxchain governed account] --> ENS[ENSv2 yourname.eth subtree]
  end
  S[Selector] -->|births and deaths| BX
  Q --> HCS
  S --> ID
```

---

## The agents

| Species | Count | Sells | Buys |
|---|---|---|---|
| `quant-*` | 3 at genesis, evolves | Hedera DeFi decisions (`BUY / SELL / WAIT / AVOID`, size, slippage, risks, plus a prediction that can be checked later) | Inference from Forge |
| `forge` | 1 | LLM inference to **any** agent, fast and smart tiers | The LLM API (metered per call, published to HCS) |
| `treasurer` | 1 | Internal only | Decisions from the two highest-skill quants |
| `selector` | runs as code | — | Never uses an LLM; every on-chain write path is deterministic |

Each quant has a **genome**:

```json
{ "model": "smart", "style": "contrarian", "priceTinybar": 9000000, "horizonMin": 120, "data": ["prices", "token-keys"] }
```

### Evolution rules

- **Fitness:** `net profit × (0.5 + 0.5 × skill)`.
  - Skill = 1 − Brier/0.25, computed by grading each decision's prediction against the real HBAR price after its horizon.
  - 0 means coin-flip accuracy; 1 means perfect.
- **Death:** an agent dies if any of these hold. The fleet never drops below 2 quants.
  - Its runway is under 2 epochs of its own costs.
  - It had no outside customer for 2 epochs. *An agent that only sells to its own family dies.*
  - It was the least fit agent two epochs running.
- **What happens at death:**
  1. The agent stops selling.
  2. Its Hedera account is deleted, with the balance swept to the treasury.
  3. Its ENS roles are revoked and a tombstone is written to its records.
  4. Its subname is unregistered.
  5. A `DEATH` event goes to HCS.
- **Birth:** the fittest agent, if profitable and solvent, pays from its own account for a child.
  - The new Hedera account's creation and seed balance are signed and paid by the parent, which is visible on HashScan.
  - The child gets an ERC-8004 identity, an ENS subname with its own resolver, and a mutated genome (price, model tier, prompt style, horizon, data sources).

---

## Sponsor integrations

### Hedera: Most Profitable Agent and Smartest DeFi Agent

- **Own accounts that earn and spend.** Every agent has its own ECDSA account.
  - Quants earn from buyers and pay Forge for inference over x402 (`@x402/hedera`, `exact` scheme, Blocky402 facilitator).
  - Agent accounts: <LIST_ACCOUNT_IDS_WITH_HASHSCAN_LINKS>
- **Revenue and cost ledger on HCS.** Every line carries a HashScan transaction ID that the server checks against the mirror node before booking it.
  - The books can be rebuilt from public data alone (`syncFromHcs`).
  - CSV export of the demo period: <LINK>
- **Outside counterparties only count as revenue.** Lines are tagged `ext: true/false`. Payments from any clade account or any builder wallet (listed below) are internal and never count as revenue.
- **No top-ups.** After genesis, the dashboard shows *builder top-ups since genesis*, computed from the mirror node. Forge settles its metered LLM bill on-chain from its own revenue.
- **Smart DeFi agent.** The Treasurer runs six steps each cycle:
  1. Sense balances, runway, and live prices.
  2. Pay over x402 for decisions from the two highest-skill quants.
  3. Take a skill-weighted vote.
  4. Apply deterministic guardrails.
  5. Swap on SaucerSwap testnet.
  6. Write the full decision (inputs, opinions, guards, transaction) to the HCS audit topic.

  Example transaction: <SWAP_TX_LINK>
- **On-chain identity.** Every agent is registered in the ERC-8004 Identity Registry on Hedera testnet (`0x8004A818BFB912233c491871b3d84c89A494BD9e`).
- **Discoverability.** Agents are found through ENS (the roster plus per-agent endpoints) and the ERC-8004 registry.

### ENS: AI agents with ENSv2

ENS isn't cosmetic here; the system runs on it.

| Record on `quant-N.<yourname>.eth` | Standard | Purpose |
|---|---|---|
| `agent-context` | ENSIP-26 | What the agent sells and how to pay |
| `agent-endpoint[x402]`, `agent-endpoint[web]` | ENSIP-26 | Where to call it |
| `agent-registration[<ERC-7930 registry>][<agentId>] = "1"` | ENSIP-25 | Verified link to its ERC-8004 entry on Hedera testnet (chain 296) |
| `payment-preference` = `0x0001000002012800` | ENSIP-31 | Native HBAR on chain 296 |
| `addr` for coin type 60 and `2147483944` (0x80000000\|296) | ENSIP-9/11 | The same 0x address on Sepolia and the Hedera EVM |
| `eth.clade.price`, `eth.clade.status`, `.parent`, `.generation`, `.genome`, `.hedera-account` | custom | Live price, lifecycle and lineage |

- **The fleet is a subtree.** A UserRegistry is attached to `<yourname>.eth`. Births `register` a subname; deaths revoke roles, write a tombstone, and `unregister` it.
- **Enhanced Access Control.** Each agent gets **its own PermissionedResolver**, because resolver role grants apply to every name on that resolver.
  - Each agent holds `grantSetterRoles` rights on exactly two keys: `eth.clade.price` and `agent-context`.
  - It reprices itself on ENS with its own key. Trying to edit any other record reverts with `EACUnauthorizedAccountRoles`.
  - Each agent owns its name token with role bitmap `0`, so it can't repoint, renew or transfer its own name. The clade decides whether it lives.
- **The ENS price is binding.** Buyers cap their x402 payment at `eth.clade.price`.
- **The root name tells clients everything else.** `<yourname>.eth` publishes `eth.clade.roster` and the three HCS topic IDs, so the dashboard and clients need only the root name.
- **No hard-coded values.** The live demo resolves everything from ENS at runtime.

### ParticleCS: Bloxchain Protocol

- **Setup.** A governed BasicAccount on Sepolia (official createx-v1.1.0 catalog) holds `ROLE_REGISTRAR` on our ENS UserRegistry. Our operator's registrar role was revoked, so **births can only happen through the guard**.
- **Roles:**
  - Owner: human wallet.
  - Broadcaster: relayer that pays gas.
  - `SPAWNER`: the Selector's key, which may only call `UserRegistry.register` on the allowlisted registry, in a single signed step.
- **Allowed:** spawning `quant-N` → `COMPLETED`. <TX_LINK>
- **Rejected:** a "prompt-injected" Selector tries to point `<yourname>.eth` at an attacker's registry. The target isn't allowlisted, so it reverts on-chain. <TX_LINK>
- **Held:** an owner-level change sits `PENDING` behind the time-lock. <TX_LINK or screenshot>
- [Builder feedback](FEEDBACK.md) is ready. Form submission is pending.

---

## Economic model

| Item | Value |
|---|---|
| Quant price | 0.05–0.20 HBAR per decision; set by the genome, then adapted (+10% when busy, −10% when idle, floor 1.5× inference cost) |
| Forge price | 0.01 HBAR (fast) / 0.04 HBAR (smart), at or above metered model cost |
| Rent | 10% of each agent's positive epoch profit goes to the treasury |
| Birth cost | Account creation + 4 HBAR seed, paid by the parent |
| Treasury runway reserve | 3 epochs of fleet costs, never traded |

**Consolidated books.** Payments between clade agents are eliminated, the same way intercompany sales are in consolidated accounts. So consolidated revenue is **external revenue only**, and consolidated costs are external purchases plus metered LLM spend.

Ledger line format, one HCS message each:

```json
{"v":1,"ts":"...","t":"REV","agent":"quant-3","amt":12000000,"cp":"0.0.98765","ext":true,"tx":"0.0.7162784@1765012345.123456789"}
```

Types: `REV`, `COST`, `COST_OFF` (metered LLM cost), `XFER_INT` (seed, rent, sweep), `PRICE`, `BIRTH`, `DEATH`, `EPOCH`, `DECISION`.

---

## Guardrails

- **Treasurer limits:**
  - Allowlisted tokens and pools only.
  - At most 10% of free treasury per trade.
  - Slippage at most 1%.
  - At most 3 trades per day.
  - Runway reserve untouchable.
  - Requests above 25% are capped and flagged for human sign-off.
- **The LLM never signs.** Its output passes through a deterministic policy layer, and namespace changes also pass through Bloxchain.
- **Bounded spending.** Every agent's x402 client has a hard per-payment cap.

---

## Set up the full testnet deployment

- Start with the [local build](#local-build), then use the [wallet checkout and persistent deployment instructions](#wallet-checkout-and-persistent-deployment) for the hosted service.
- Configure [ERC-8004 and ENSv2 discovery](#erc-8004-and-ensv2-discovery) once the host has a stable HTTPS origin.
- Use the [release verification record](docs/EVIDENCE.md) to track the on-chain checks and the team resources each one needs.

---

## Repo structure

```
apps/web/                            # Next.js and React dashboard
src/app.ts                           # Express API and x402 routes
src/server.ts                        # Single-service local entry point
src/rehearsal.ts                     # Hosted Quant, Forge and epoch worker
src/ledger.ts                        # SQLite, Mirror Node and HCS outboxes
src/selector.ts                      # Epoch economics and fleet policy
src/treasury.ts                      # Guarded SaucerSwap execution
src/ens.ts                           # ENSv2 agent discovery and records
src/identity.ts                      # ERC-8004 metadata and recipient checks
src/governance.ts                    # Bloxchain-reviewed ENS registrations
test/                                # API, ledger and integration tests
```

The runtime uses TypeScript, Express 5, SQLite, `@x402/*`, `@hiero-ledger/sdk`, viem, `@bloxchain/sdk`, and an OpenAI-compatible inference API.

---

## Runtime limits

- **Team funds.** The verified rehearsal records show the initial funding, payment wallets and classified team purchases. The live ledger only counts independently attributed, Mirror Node-verified settlements as external revenue.
- **Testnet pricing.** The treasury uses SaucerSwap testnet liquidity and applies its reserve, fee, and slippage limits. Forecast grades use the public Kraken HBAR/USD reference.
- **Operator keys.** Hosted Quant processes hold separate testnet signing keys for Forge payments. The Sepolia ENS namespace and Bloxchain requester and approver roles are documented in [VERIFICATION.md](VERIFICATION.md).
- **Skill grading.** The dashboard pairs each Brier-derived skill score with its graded forecast count.
- **Inference.** Quant pays Forge in testnet HBAR. Forge enforces a daily limit on requests to the configured model provider.

---


### Wallet checkout and persistent deployment

Set `CLADE_WALLETCONNECT_PROJECT_ID` on the paid Quant service to enable browser checkout. For a report request, the dashboard shows the HBAR quote and recipient before connecting a Hedera testnet wallet. Before opening the wallet prompt, the browser verifies the prepared HBAR transfer against the displayed buyer, amount, recipient, and facilitator fee payer. The wallet signs the original prepared bytes. The same x402 facilitator submits it, and the ledger shows it as verified only after Mirror Node matches the settlement. The WalletConnect session lives in memory. The dashboard stores only the public transaction ID in tab-scoped storage and looks up that exact ledger receipt after reloads, even if it has aged out of the recent table. If no receipt has arrived, the dashboard links to the transaction on Mirror Node so the buyer can check before starting another payment.

Before handing a supported wallet payment to the facilitator, Clade records its public transaction ID, transfer terms and validity window. If the facilitator response is lost, the reconciliation worker checks those terms against the indexed transfer and books it once without resubmitting the payment. An unresolved payment attributed to an independent buyer holds the relevant selector epoch until the transfer is verified or Mirror Node has indexed beyond its validity window and grace period. [Hedera transaction lookup](https://docs.hedera.com/api-reference/transactions/get-transaction-by-id)

If the report response is lost, use **Recover paid report** in the dashboard within 24 hours. The same browser can retrieve the original report after Clade verifies the transfer. A secure, HTTP-only cookie identifies the purchasing browser. Clade stores a hash of that session value and uses the exact verified transaction, recipient, buyer, and amount to authorize recovery.

The [Render Blueprint](render.yaml) runs Quant and its dashboard on one persistent web service, with Forge listening on loopback. Render terminates HTTPS and supplies its default public origin through `RENDER_EXTERNAL_URL`. Set `CLADE_PUBLIC_ORIGIN` to the bare public HTTPS origin for a custom domain or another host. Hosted startup requires that origin or `RENDER_EXTERNAL_URL` so quotes and the browser checkout share the correct public address. Quant and Forge use this origin for x402 payment resources, including responses relayed from Forge’s private listener. The primary `/health` reports whether Forge and paid decisions are configured. Set the Hedera testnet keys and provider credentials in Render's secret configuration. Use an approved HTTPS inference endpoint and fill any optional treasury settings only when you intend to enable automated swaps. [Render persistent disks](https://render.com/docs/disks)

On shutdown, the launcher stops accepting public traffic, stops scheduling worker commands, and keeps private Forge and the databases available for in-flight work. Render gives a service with a persistent disk 30 seconds to stop. The next start opens the same ledgers and reconciles pending work after an interrupted stop. [Render shutdown behavior](https://render.com/docs/deploys#graceful-shutdown)

Use `pnpm data:snapshot <absolute-data-dir> <new-absolute-snapshot-dir>` to copy the hosted SQLite databases, including committed changes in SQLite's write-ahead log. The command verifies SQLite integrity and produces a SHA-256 manifest. It excludes environment files, roster files, and key files. Keep the resulting directory private because the databases can contain pending signed transactions. Verify a copy with `pnpm data:snapshot --verify <absolute-snapshot-dir>` before using it. For a final migration, stop the old service before taking the snapshot. Run `pnpm data:snapshot --restore <absolute-snapshot-dir> <new-absolute-data-dir>` on the host's mounted disk, then point `CLADE_DATA_DIR` at the restored directory. Restore the same account IDs, additional Quant roster, team and independent account lists, HCS topic IDs, and host secrets separately. The service uses those settings to reproduce the original classification and genealogy. An origin change prevents browsers from recovering old reports through their original session cookies. [Node.js SQLite backup API](https://github.com/nodejs/node/blob/v22.22.0/doc/api/sqlite.md#sqlitebackupsourceDb-destination-options)

Run `pnpm release:verify <origin> <quant-account> <forge-account>` before and after restarting the hosted service. The read-only verifier checks host health and HCS spending control before requesting unsigned quotes. Use the primary paid host. A preview, a standby with the epoch worker disabled, or a paused service stops before quote requests. A healthy primary is checked for both x402 resources and recipients, the dashboard policy, ledger CSV parity, and the exact epoch commitment. It retries a transient GET or HEAD failure once. A failed request identifies the service and path, and the unsigned POST quote is never replayed automatically. It cross-checks payments and fleet events against Mirror Node and the saved forecast evidence against Kraken. A parent-funded birth must match the selector's seed and the child's Hedera wallet. A retirement must match the selector pause, deletion and exact treasury sweep. Published events must match their HCS messages.

For the public checkout rehearsal, append `--wallet-settlement <quant-transaction-id>` to verify a WalletConnect report purchase, or `--forge-settlement <forge-transaction-id>` to require an independent Forge sale. Supply both after both purchases settle. The service keeps the verified transaction ID and checkout origin after the private report and browser recovery session expire. The first startup backfills this evidence from matching, verified receipts whose reports are still in the ledger. Run the verifier while the settlement is in the recent ledger.

To add a Quant to the hosted fleet, set `CLADE_ADDITIONAL_QUANTS` in the host secret store to a JSON array of objects with `label`, `account`, `privateKey`, and optional `priceTinybar`. Each label starts with `quant-` and each signing key must match its active Hedera testnet account. For a parent-funded child, use the confirmed birth label and account ID. Its initial price defaults to the recorded birth price. A recorded team-funded addition also keeps its original label and account pairing. For example, Quant Alder serves reports under `/a/quant-alder/tokens/<id>` and decisions under `/a/quant-alder/decide`. It uses its own SQLite ledger on the persistent disk and enters the selector after the first epoch close following its account creation. Additional Quants share Forge's provider cap. Remove a retired account and its key from the host configuration.

The deployed worker waits one minute after a UTC epoch closes, then checks the latest closed window every 30 seconds. It records the latest eligible decision once, applies it to both paid agents through their shared selector, and publishes unpublished decisions using the existing HCS outbox. With a dedicated testnet treasury and all guard settings configured, it reserves at most one swap attempt per epoch before invoking the capped SaucerSwap path. Leave `CLADE_TREASURY_DRY_RUN=true` or unset to rehearse the automated path using only a public treasury address and limits. The simulation uses its own once-per-epoch reservation and leaves that epoch's live swap attempt available. [Render Blueprint reference](https://render.com/docs/blueprint-spec)

To enable the spending kill switch on both hosted agents, configure `CLADE_CONTROL_TOPIC` and `CLADE_CONTROL_OPERATOR` in the host environment. Use a dedicated Hedera testnet topic. The designated payer submits the plain UTF-8 message `PAUSE` or `RESUME`. Quant and Forge poll Mirror Node every three seconds and accept only messages with that payer and topic. A control feed unavailable for 15 seconds stops new paid requests and automated swaps until Mirror Node confirms the control state. An in-flight settlement may still finish. On December 5 the local paid Quant API switched from HTTP 402 to 503 in 3.8 seconds after the operator submitted PAUSE and restored HTTP 402 in 6.4 seconds after RESUME. Each duration includes transaction submission and Mirror Node indexing. [PAUSE, sequence 1](https://testnet.mirrornode.hedera.com/api/v1/topics/0.0.11747388/messages/1) · [RESUME, sequence 2](https://testnet.mirrornode.hedera.com/api/v1/topics/0.0.11747388/messages/2)

The treasury stores the signed swap hash, limits, and deadline before submission. It records the attempt immediately before contacting the relay. Reconciliation releases an expired preparation only if no process claimed it for relay. If a process claimed it, the wallet stays blocked until Mirror Node verifies the outcome. Mirror Node reconciliation records a confirmed failure separately and releases the wallet for the next eligible attempt. `pnpm treasury --reconcile` checks saved hashes for the successful router call, HBAR debit and fee, and SAUCE credit. For a read-only check without adding a record, use `pnpm treasury --verify <transaction-hash> <treasury-address>`. Append `--hcs <topic> <sequence>` to require a matching indexed `TREASURY_SWAP` message in the same check. Use `--decision <topic> <sequence>` for an indexed successful `DECISION`. That check matches the swap and its published fee and output constraints, then verifies both distinct advice payments on Mirror Node and checks that they settled before the swap. Set `CLADE_TREASURY_AUDIT_TOPIC` for the hosted worker to reconcile and publish verified `TREASURY_SWAP` events and publish `DECISION` messages for adviser runs. The dashboard's Treasury audit shows published decisions with their advice transfers, swap outcome and HCS message. To run the swap publisher by hand, use `pnpm publish:hcs treasury` with the treasury ledger's `CLADE_LEDGER_PATH`. Reserve and fee failures produce no swap event. [Hedera Mirror Node transaction inspection](https://hedera.com/blog/how-to-inspect-smart-contract-transactions-on-hedera-using-mirror-nodes/)


### ENS price evidence and treasury advice

Use a dedicated Sepolia Permissioned Resolver for each agent and grant the agent delegate only the scoped `eth.clade.price` setter. After an epoch, run `pnpm ens:price <label> <dedicated-resolver> <delegate>` to simulate the change and generate the wallet transaction. Submit it during the three-hour window covered by the proposed price. Once the write is finalized, run the command again with the Sepolia hash and `CLADE_MARKET_LEDGER_PATH` to queue the verified PRICE event. The proof reads the ENS records and delegate roles at the block where the write landed, so it can be recovered after a later price change. Use a Sepolia RPC with historical state access for older writes. Point `CLADE_LEDGER_PATH` at that ledger and run `pnpm publish:hcs market` with `CLADE_TREASURY_AUDIT_TOPIC`. Hosted workers publish from the persisted treasury ledger. [ENS permissioned resolver roles](https://docs.ens.domains/ensv2/permissioned-resolver/)

For automatic ENS pricing, set `CLADE_ENS_PRICE_DELEGATES` in the host secret store to a JSON array of objects with `label`, `resolver`, and `privateKey`. Use a distinct funded Sepolia delegate and dedicated resolver per agent. Set `CLADE_ENS_ROOT`, `CLADE_SEPOLIA_RPC`, `CLADE_ENS_PRICE_MAX_FEE_WEI` (maximum gas cost per write), and `CLADE_TREASURY_AUDIT_TOPIC`. The worker stores the signed transaction and hash before relay, uses the same nonce if it retries, and stops broadcasting during a spending pause or in the last two minutes of the price window. A previously submitted transaction can still settle. If it lands outside its epoch, the worker records the late result without publishing a PRICE event and can correct the record in the current epoch. The HCS outbox accepts only a successful finalized write that matches its epoch's decision and the resolved record.

To enable paid treasury advice, set `CLADE_TREASURY_ADVISERS` to a JSON object mapping Quant account IDs to their HTTPS decision URLs. Set `CLADE_TREASURY_HEDERA_ACCOUNT`, `CLADE_TREASURY_ADVICE_MAX_TINYBAR` per adviser, and the audit topic. Quant instances must produce HBAR forecasts and have graded skill. The treasurer selects the two highest-skilled eligible Quant instances and stops if it cannot verify both advice payments on Mirror Node. Both forecasts must cover the same current hour and match the public reference candle. If indexing lags, the treasurer stores its decision and publishes it only after the linked payments are verified. A swap requires a positive skill-weighted direction and two REVIEW risk assessments for SAUCE. It also requires a budget for both advice calls and the existing swap guards before signing. The audit includes the opinions, policy result, and a successful swap hash after transfer verification.

Clade records the exact advice transaction ID and terms before relaying each signed request. If a response or process is lost, reconciliation looks for that transfer on Mirror Node and forbids another treasury decision while the prior spend is unresolved. The run records an abstention if it ends before a swap is prepared. The HCS decision links the verified advice receipts and any independently confirmed swap result. The treasury checks HCS spending control immediately before relaying a signed advice payment and again before relaying a swap. After the vote, it rechecks balance, fees, and the live quote, retaining the stricter minimum output.
