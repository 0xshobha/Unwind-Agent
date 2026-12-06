# Clade live testnet plan

Goal: run the whole Clade system for real on Hedera testnet, with Sepolia for ENS and Bloxchain, and close issues #4–#18. Nothing in the live path is mocked. Changes stay uncommitted until the owner reviews them.

## Architecture

```
            Vercel (static dashboard, NEXT_PUBLIC_API_URL)
                         │  HTTPS (CORS: CLADE_WEB_ORIGIN only)
                         ▼
   Cloudflare named tunnel ──► this PC: pnpm agents:start
                                 ├─ Quant (x402 paid reports + decisions)
                                 ├─ Forge (x402 paid inference, OpenAI-compatible LLM)
                                 ├─ Additional quants (Alder, later a born child)
                                 └─ Epoch worker (every 30 s): selector → HCS EPOCH,
                                    births/retirements → HCS genealogy,
                                    ENS price → Sepolia, treasury advice + swap
                         │
        ┌────────────────┼──────────────────────┬──────────────────────────┐
        ▼                ▼                      ▼                          ▼
 Hedera testnet     Hedera Mirror Node     Hashio JSON-RPC (296)      Sepolia
 HBAR transfers,    payment verification,  ERC-8004 registry,         ENSv2 records,
 HCS topics,        balances, topic reads   SaucerSwap V1              Bloxchain BasicAccount
 accounts                                                              (governed subname births)
```

Payments use x402 (exact HBAR scheme) through the Blocky402 testnet facilitator. A payment counts only after Mirror Node confirms the exact transfer.

## Environment variables by feature

All names are the `CLADE_*` names the code already reads. `.env.example` lists them all. In `.env`, secrets stay empty until the owner fills them in.

| Feature | Public values (Claude fills) | Secrets (owner fills) |
|---|---|---|
| Core agents | `CLADE_DATA_DIR`, `CLADE_PUBLIC_ORIGIN`, `CLADE_WEB_ORIGIN`, `CLADE_QUANT_ACCOUNT`, `CLADE_FORGE_ACCOUNT`, `CLADE_HCS_OPERATOR`, `CLADE_TEAM_ACCOUNTS`, `CLADE_INDEPENDENT_ACCOUNTS`, `CLADE_HBAR_FORECAST` | `CLADE_QUANT_PRIVATE_KEY`, `CLADE_HCS_OPERATOR_KEY`, `CLADE_ADDITIONAL_QUANTS` (holds keys) |
| HCS | `CLADE_HCS_TOPIC`, `CLADE_GENEALOGY_TOPIC`, `CLADE_HCS_MAX_FEE_TINYBAR` | `CLADE_HCS_SUBMIT_KEY` (only if the topic has a separate submit key) |
| Kill switch #11 | `CLADE_CONTROL_TOPIC`, `CLADE_CONTROL_OPERATOR` | — (signed with the operator key) |
| Forge LLM #18 | `CLADE_LLM_ENDPOINT`, `CLADE_LLM_MODEL`, `CLADE_LLM_DAILY_CALL_LIMIT` | `CLADE_LLM_API_KEY` |
| ERC-8004 #6 | `CLADE_HEDERA_RPC`, `CLADE_QUANT_AGENT_ID`, `CLADE_FORGE_AGENT_ID` | `CLADE_IDENTITY_PRIVATE_KEY` |
| ENS #7, #12 | `CLADE_ENS_ROOT`, `CLADE_ENS_USER_REGISTRY`, `CLADE_ENS_PRICE_MAX_FEE_WEI` | `CLADE_SEPOLIA_RPC` (URL holds a key), `CLADE_ENS_PRICE_DELEGATES`, Sepolia signer key |
| Bloxchain #8 | `CLADE_BLOX_ACCOUNT`, `CLADE_BLOX_REQUESTER`, `CLADE_BLOX_APPROVER`, `CLADE_BLOX_OPERATION_TYPE` | `CLADE_BLOX_REQUESTER_KEY` |
| Treasury #9, #17 | `CLADE_TREASURY_ADDRESS`, `CLADE_TREASURY_HEDERA_ACCOUNT`, `CLADE_TREASURY_AUDIT_TOPIC`, `CLADE_TREASURY_RESERVE_TINYBAR`, `CLADE_TREASURY_MAX_FEE_TINYBAR`, `CLADE_TREASURY_MIN_SAUCE_ATOMIC`, `CLADE_TREASURY_MAX_NOTIONAL_TINYBAR`, `CLADE_TREASURY_DRY_RUN`, `CLADE_TREASURY_AUTO_AMOUNT_TINYBAR`, `CLADE_TREASURY_ADVISERS`, `CLADE_TREASURY_ADVICE_MAX_TINYBAR` | `CLADE_TREASURY_PRIVATE_KEY` |
| Evolution #10 | `CLADE_TREASURY_ACCOUNT`, `CLADE_RETIRE_MAX_FEE_TINYBAR` | `CLADE_PARENT_PRIVATE_KEY`, retiring agent key |
| Wallet pay #4 | — | `CLADE_WALLETCONNECT_PROJECT_ID` |
| Web (Vercel) | `NEXT_PUBLIC_API_URL` | — |

Fixed on-chain references already pinned in the code, which `pnpm preflight` checks for deployed bytecode:
- ERC-8004 Identity Registry `0x8004A818BFB912233c491871b3d84c89A494BD9e` on chain 296 (HashScan 0.0.7919997)
- SaucerSwap V1 router `0.0.19264` and the HBAR/SAUCE pool in `src/treasury.ts`; SAUCE token `0.0.1183558`
- ENS Universal Resolver `0xeeeeeeeE14D718C2B47D9923Deab1335E144EeEe` on Sepolia
- Bloxchain BasicFactory from `@bloxchain/contracts` official addresses (Sepolia)
- x402 facilitator `https://api.testnet.blocky402.com`

Values still needed from the owner (never guessed): the ENSv2 Sepolia root name, UserRegistry and resolver addresses.

## Order and how each step is verified

| Step | Issue | Live proof |
|---|---|---|
| 0 | Foundation: `.env`, `.env.example`, `pnpm preflight`, `pnpm agents:start`, ESLint, `NEXT_PUBLIC_API_URL` + CORS | `pnpm preflight` table |
| 1 | #6 ERC-8004 registration of Quant and Forge | 2 HashScan transactions + agent IDs |
| 2 | #7 ENS namespace and agent records | Etherscan transactions, records resolve, purchase by ENS name |
| 3 | #8 Bloxchain governed births | Etherscan: COMPLETED spawn, rejected hijack, PENDING time-locked change |
| 4 | #11 HCS kill switch | PAUSE → 503 and RESUME → 402, Mirror Node message links |
| 5 | #9 Guarded SaucerSwap swap | HashScan swap + guard values (owner approves the real send) |
| 6 | #5 Automatic trading loop | HCS EPOCH message published without a manual command |
| 7 | #17 Treasurer buys advice | 2 advice payments + swap + HCS audit messages |
| 8 | #18 Public Forge inference | Paid inference + daily cap; outside sale needs a real outside buyer |
| 9 | #12 Adaptive pricing to ENS | ENS `eth.clade.price` transaction + HCS PRICE message; non-delegate write reverts |
| 10 | #16 Brier skill | Graded forecasts in an HCS EPOCH message |
| 11 | #10 Birth and retirement | Parent-paid birth, account delete + sweep, BIRTH/DEATH HCS messages |
| 12 | #15 Ledger CSV | CSV matches `/api/ledger` on live data |
| 13 | #14 Unique external payers | Counter shows real independent payers (0 until an outside buyer pays) |
| 14 | #13 Genealogy view | Dashboard shows live births, retirements, epochs with links |
| 15 | #4 Wallet payment from the dashboard | Settlement shows Verified with HashScan and Mirror Node links |

After every step: `pnpm typecheck`, `pnpm lint`, `pnpm test`, `pnpm build`, then the live run, with proof recorded in `VERIFICATION.md`.

## Funding needed
- Hedera operator: more than 20 testnet HBAR ([portal.hedera.com](https://portal.hedera.com/faucet))
- Treasury account: about 25 testnet HBAR (the swap fee guard allows the fee only within 10% of free HBAR)
- Sepolia wallet: more than 0.05 ETH
