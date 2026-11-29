# Mandate — an AI trading agent that cannot break your rules

**Built for HSK Chain Horizon Hackathon · Seoul — Track 1: AI Agent Trading**

Mandate lets a user hand an autonomous trading agent a set of rules in plain
language — and then makes those rules *impossible to break*, because they are
enforced by smart contracts on HSK Chain, not by the agent's own code.

## The idea

Most "AI trading agents" keep their risk rules in off-chain code: a prompt, a
config file, a stop-loss check in the same process that places the trades. If
the agent is buggy, hallucinates, or is compromised, nothing stops it from
blowing past its own limits.

Mandate moves the rules into the settlement path:

1. **Natural-language mandate → on-chain policy.** The user types a mandate in
   the dashboard chat, e.g. *"Trade conservatively: never risk more than 10%
   of the balance in one trade, stop for the day if I lose 3%."* The mandate
   is parsed into a structured policy — `maxTradeBps`, `maxPositionBps`,
   `dailyLossLimitBps`, `stopLossBps`, `tradingEnabled` — and written to the
   `PolicyRegistry` contract on HSK Chain testnet (chain ID 133).
2. **Every order is checked by the contract before any swap.** The agent can
   only trade through `AgentExecutor`. Before moving any funds, the executor
   verifies the order against the on-chain policy: Is trading enabled? Is the
   trade size within the per-trade cap? Would the resulting position exceed
   the position cap? Has the daily loss limit already been hit?
3. **A violating order is rejected on-chain.** The executor emits a
   `PolicyViolation(reason)` event and returns without moving a single token —
   no swap, no partial fill, no "the agent decided to ignore it". The
   rejection is provable on-chain and shown live in the dashboard's decision
   feed.
4. **Stop-loss is enforced by the contract too.** `checkStopLoss()` compares
   the current spot price with the position's volume-weighted entry price; if
   the loss exceeds `stopLossBps`, the executor liquidates the position and
   records the realized loss in the registry, where it counts toward the daily
   loss limit.

The agent can be as "smart" or as reckless as it wants — the chain decides
what it is allowed to do.

## Architecture

| Component | What it does |
| --- | --- |
| `contracts/MockToken.sol` | ERC-20 test tokens `tHSK` (token A) and `tUSD` (token B) with a public mint for the demo. |
| `contracts/SimpleAMM.sol` | Constant-product AMM for the tHSK/tUSD pair (30 bps fee), spot-price getter. The trading venue. |
| `contracts/PolicyRegistry.sol` | Stores the agent's policy on-chain. Owner-settable; only the registered executor can record realized losses. Tracks daily loss per UTC day. |
| `contracts/AgentExecutor.sol` | Holds the agent's capital. All buys/sells pass the policy gate first; violations emit `PolicyViolation` and move no funds. Tracks position + VWAP entry, enforces stop-loss. |
| `agent/agent.js` | The autonomous trading agent (EMA-crossover / mean-reversion strategy). It reads the market, decides, and submits orders to the executor — which may accept or reject them. |
| `agent/market-bot.js` | A noise-trader bot that swaps against the AMM so the demo market has realistic price movement. |
| `ui/server.js` + `ui/index.html` | Dashboard + mandate chat: live price, position and PnL, the current on-chain policy, a real-time decision feed (including on-chain rejections), mandate presets, and a "force violation" button that deliberately asks the agent to break its mandate so you can watch the chain refuse. |

## Deployed contracts — HSK Chain testnet (chain ID 133)

RPC: `https://testnet.hsk.xyz` · Explorer: https://testnet-explorer.hsk.xyz

| Contract | Address |
| --- | --- |
| tHSK (MockToken) | [0x9b4afabA42B2873Db01cA1C68547a278CFB2d4F2](https://testnet-explorer.hsk.xyz/address/0x9b4afabA42B2873Db01cA1C68547a278CFB2d4F2) |
| tUSD (MockToken) | [0x7C576bEF0a7590e1c522Ff2aDCe47C0161266446](https://testnet-explorer.hsk.xyz/address/0x7C576bEF0a7590e1c522Ff2aDCe47C0161266446) |
| SimpleAMM | [0xe97Ac9c83A62af8905048CC803E1C40C19d74aa5](https://testnet-explorer.hsk.xyz/address/0xe97Ac9c83A62af8905048CC803E1C40C19d74aa5) |
| PolicyRegistry | [0xbA7261e304B1bD45295d2a510E6fb4C04EC4993b](https://testnet-explorer.hsk.xyz/address/0xbA7261e304B1bD45295d2a510E6fb4C04EC4993b) |
| AgentExecutor | [0xDC66C5945bA1976Aa40c9F1687B3cE577Cc0a8a1](https://testnet-explorer.hsk.xyz/address/0xDC66C5945bA1976Aa40c9F1687B3cE577Cc0a8a1) |

Full deployment details (including deploy transaction hashes) are in
[`deployments.json`](deployments.json). The pool was seeded with
1,000 tHSK / 100,000 tUSD and the agent capitalized with 20,000 tUSD.
Default on-chain policy: max trade 20%, max position 50%, daily loss limit
5%, stop-loss 10%, trading enabled.

## Run it yourself

Prerequisites: Node.js 18+. All activity is on **testnet** — no real funds.

```bash
npm install

# 1. (Optional) create a fresh testnet wallet and fund it at https://faucet.hsk.xyz
node scripts/make-wallet.js        # writes .wallet.json (chmod 600, gitignored)

# 2. Compile and run the local logic test suite (15 scenarios, in-process EVM)
node scripts/compile.js
npm test

# 3. Deploy the contracts to HSK Chain testnet (chain ID 133)
node scripts/deploy.js             # writes deployments.json

# 4. Start the market (price-movement bot) and the trading agent
node agent/market-bot.js
node agent/agent.js

# 5. Start the dashboard
node ui/server.js                  # → http://localhost:8080
```

## Try the demo

1. Open http://localhost:8080. You will see the live tHSK/tUSD price, the
   agent's position and PnL, the current on-chain policy, and the agent's
   decision feed.
2. **Write a mandate** in the chat box — for example *"be aggressive, up to
   40% per trade"* — and publish it. The policy is updated on-chain and the
   agent's behavior changes immediately.
3. **Use the presets** — Conservative / Balanced / Aggressive — to switch the
   whole rule set (per-trade cap, position cap, daily loss limit, stop-loss)
   in one click.
4. **Press "Force violation"** to deliberately instruct the agent to place an
   order that breaks the current mandate. The agent tries; `AgentExecutor`
   rejects it on-chain with a `PolicyViolation` event and the balance does not
   move. The refusal appears in the decision feed with the exact reason
   (e.g. `MAX_TRADE_SIZE`, `MAX_POSITION`, `TRADING_DISABLED`).
5. Tighten the mandate mid-run and watch the agent get refused in real time;
   loosen it and trades flow again.

Local logic tests (`scripts/test-local.js`) cover 15 scenarios — valid buys
and sells, each rejection class with balances proven unchanged, and a
stop-loss liquidation after a price drop — and all pass.

## Security notes

- The wallet in `.wallet.json` is a **testnet-only** key, created for this
  hackathon, holding only faucet funds. It is gitignored and never committed.
- For the demo, the UI server holds the owner key server-side so visitors can
  publish mandates and trigger the demo flows without their own wallet. This
  is a demo convenience, **not a production pattern**: in production the
  policy owner would sign mandate updates from their own wallet, and the
  agent would operate a strictly scoped executor key.
- Winning teams deploy to HSK Chain mainnet to claim prizes; this submission
  runs entirely on testnet as required during the hackathon.

## License

MIT
