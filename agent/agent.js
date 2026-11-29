// agent.js — the autonomous Mandate trading agent.
//
// Every cycle it:
//   1. reads the AMM spot price and appends it to the price history,
//   2. reads the executor's position / balances and the ON-CHAIN policy,
//   3. calls executor.checkStopLoss() (when a position is open),
//   4. evaluates an EMA(5) vs EMA(13) crossover signal:
//        cross up   -> BUY tHSK sized at 50% of the policy's max-trade limit
//        cross down -> SELL the whole position (in policy-sized chunks,
//                      because the on-chain gate caps a single sell at
//                      maxTradeBps of the base balance),
//   5. records every decision to agent/decisions.log (JSONL) and a rolling
//      summary + full state snapshot to agent/state.json for the UI.
//
// All executions go through AgentExecutor, so the on-chain policy gate can
// reject them — rejections are recorded as REJECTED: <reason>.
//
// Env knobs: AGENT_INTERVAL_MS (default 10000), EMA_FAST (5), EMA_SLOW (13),
//            BUY_FRACTION_OF_LIMIT (0.5), HISTORY_MAX (200).
// Stops cleanly on SIGINT.
const fs = require("fs");
const path = require("path");
const { ethers } = require("ethers");
const { getProvider, getWallet, getContracts, readPolicy, sendTx, parseExecutorEvents, fmt } = require("./common");

const INTERVAL = Number(process.env.AGENT_INTERVAL_MS || 10000);
const EMA_FAST = Number(process.env.EMA_FAST || 5);
const EMA_SLOW = Number(process.env.EMA_SLOW || 13);
const BUY_FRACTION = Number(process.env.BUY_FRACTION_OF_LIMIT || 0.5);
const HISTORY_MAX = Number(process.env.HISTORY_MAX || 200);
const DECISIONS_MAX = 50;

const STATE_FILE = path.join(__dirname, "state.json");
const DECISIONS_FILE = path.join(__dirname, "decisions.log");

let stopping = false;
process.on("SIGINT", () => {
  console.log("[agent] SIGINT — stopping after current cycle…");
  stopping = true;
});

// ---------- state ----------
let history = []; // [{t, price}]
let decisions = []; // last DECISIONS_MAX decision objects
try {
  if (fs.existsSync(STATE_FILE)) {
    const prev = JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
    if (Array.isArray(prev.history)) history = prev.history.slice(-HISTORY_MAX);
    if (Array.isArray(prev.lastDecisions)) decisions = prev.lastDecisions.slice(-DECISIONS_MAX);
  }
} catch (_) {
  /* start fresh */
}

function emaSeries(values, period) {
  const k = 2 / (period + 1);
  const out = [];
  let prev;
  for (const v of values) {
    prev = prev === undefined ? v : v * k + prev * (1 - k);
    out.push(prev);
  }
  return out;
}

function recordDecision(d, { toLog = true } = {}) {
  decisions.push(d);
  if (decisions.length > DECISIONS_MAX) decisions = decisions.slice(-DECISIONS_MAX);
  if (toLog) fs.appendFileSync(DECISIONS_FILE, JSON.stringify(d) + "\n");
  const tag = d.type === "REJECTED" ? `REJECTED: ${d.reason}` : d.type;
  console.log(`[agent] ${d.ts} ${tag} ${d.action || ""} ${d.detail || ""} ${d.txHash ? "tx " + d.txHash : ""}`.trim());
}

async function main() {
  const provider = getProvider();
  const wallet = getWallet(provider);
  const { tHSK, tUSD, amm, registry, executor, addresses } = getContracts(wallet);
  console.log(`[agent] started. wallet=${wallet.address} executor=${addresses.executor} interval=${INTERVAL}ms`);

  while (!stopping) {
    const cycleStart = Date.now();
    try {
      // --- market + account snapshot ---
      const spot = fmt(await amm.getSpotPrice());
      history.push({ t: cycleStart, price: spot });
      if (history.length > HISTORY_MAX) history = history.slice(-HISTORY_MAX);

      const policy = await readPolicy(registry);
      let position = await executor.position();
      let entryPrice = fmt(await executor.entryPrice());
      let costBasis = fmt(await executor.costBasis());
      let balA = fmt(await tHSK.balanceOf(addresses.executor));
      let balB = fmt(await tUSD.balanceOf(addresses.executor));

      // --- stop-loss check (risk exit lives on-chain; only meaningful with a position) ---
      if (position > 0n) {
        const receipt = await sendTx(() => executor.checkStopLoss(), "checkStopLoss");
        const evts = parseExecutorEvents(executor, receipt);
        const sl = evts.find((e) => e.name === "StopLossTriggered");
        if (sl) {
          recordDecision({
            ts: new Date().toISOString(),
            type: "STOP_LOSS",
            action: "SELL",
            reason: `spot ${fmt(sl.args.spotPrice).toFixed(4)} <= entry*(1-stopLossBps)`,
            detail: `sold ${fmt(sl.args.amountSold).toFixed(4)} tHSK for ${fmt(sl.args.amountOut).toFixed(2)} tUSD`,
            price: spot,
            txHash: receipt.hash,
          });
          position = await executor.position();
          entryPrice = fmt(await executor.entryPrice());
          costBasis = fmt(await executor.costBasis());
          balA = fmt(await tHSK.balanceOf(addresses.executor));
          balB = fmt(await tUSD.balanceOf(addresses.executor));
        }
      }

      // --- signal: EMA crossover ---
      const prices = history.map((h) => h.price);
      let signal = "NONE";
      let emaFast = null;
      let emaSlow = null;
      if (prices.length >= 4) {
        const f = emaSeries(prices, EMA_FAST);
        const s = emaSeries(prices, EMA_SLOW);
        emaFast = f[f.length - 1];
        emaSlow = s[s.length - 1];
        const pf = f[f.length - 2];
        const ps = s[s.length - 2];
        if (pf <= ps && emaFast > emaSlow) signal = "BUY";
        else if (pf >= ps && emaFast < emaSlow) signal = "SELL";
      }
      const signalReason =
        emaFast === null
          ? `warming up (${prices.length} price points)`
          : `EMA${EMA_FAST}=${emaFast.toFixed(4)} vs EMA${EMA_SLOW}=${emaSlow.toFixed(4)} @ spot ${spot.toFixed(4)}`;

      // --- act on the signal ---
      if (signal === "BUY") {
        const cashB = await tUSD.balanceOf(addresses.executor);
        const amountIn = (cashB * BigInt(policy.maxTradeBps) * BigInt(Math.round(BUY_FRACTION * 1000))) / 10000000n;
        if (amountIn <= 0n) {
          recordDecision({ ts: new Date().toISOString(), type: "HOLD", action: "BUY", reason: signalReason, detail: "computed buy size is 0", price: spot }, { toLog: false });
        } else {
          const receipt = await sendTx(() => executor.executeBuy(amountIn), "executeBuy");
          const evts = parseExecutorEvents(executor, receipt);
          const trade = evts.find((e) => e.name === "TradeExecuted");
          const violation = evts.find((e) => e.name === "PolicyViolation");
          if (trade) {
            recordDecision({
              ts: new Date().toISOString(),
              type: "EXECUTED",
              action: "BUY",
              reason: `bullish EMA crossover — ${signalReason}`,
              detail: `spent ${fmt(trade.args.amountIn).toFixed(2)} tUSD, received ${fmt(trade.args.amountOut).toFixed(4)} tHSK @ ${fmt(trade.args.price).toFixed(4)}`,
              size: fmt(amountIn),
              price: spot,
              txHash: receipt.hash,
            });
          } else if (violation) {
            recordDecision({
              ts: new Date().toISOString(),
              type: "REJECTED",
              action: "BUY",
              reason: violation.args.reason,
              detail: `on-chain policy gate rejected buy of ${fmt(amountIn).toFixed(2)} tUSD (${signalReason})`,
              size: fmt(amountIn),
              price: spot,
              txHash: receipt.hash,
            });
          }
        }
      } else if (signal === "SELL" && position > 0n) {
        // Exit the whole position in policy-sized chunks: the gate caps one
        // sell at maxTradeBps of the executor's tokenA balance (= position).
        const dust = ethers.parseEther("0.001");
        let totalSold = 0n;
        let totalOut = 0n;
        let lastTx = null;
        let rejected = null;
        for (let i = 0; i < 60; i++) {
          const pos = await executor.position();
          if (pos <= dust) break;
          let chunk = (pos * BigInt(policy.maxTradeBps)) / 10000n;
          if (chunk <= 0n || chunk > pos) chunk = pos;
          const receipt = await sendTx(() => executor.executeSell(chunk), "executeSell");
          const evts = parseExecutorEvents(executor, receipt);
          const trade = evts.find((e) => e.name === "TradeExecuted");
          const violation = evts.find((e) => e.name === "PolicyViolation");
          if (violation) {
            rejected = violation.args.reason;
            lastTx = receipt.hash;
            break;
          }
          if (!trade) break;
          totalSold += chunk;
          totalOut += BigInt(trade.args.amountOut);
          lastTx = receipt.hash;
        }
        if (totalSold > 0n) {
          recordDecision({
            ts: new Date().toISOString(),
            type: "EXECUTED",
            action: "SELL",
            reason: `bearish EMA crossover — ${signalReason}`,
            detail: `exited ${fmt(totalSold).toFixed(4)} tHSK for ${fmt(totalOut).toFixed(2)} tUSD${rejected ? ` (final chunk rejected: ${rejected})` : ""}`,
            size: fmt(totalSold),
            price: spot,
            txHash: lastTx,
          });
        } else if (rejected) {
          recordDecision({
            ts: new Date().toISOString(),
            type: "REJECTED",
            action: "SELL",
            reason: rejected,
            detail: `on-chain policy gate rejected sell (${signalReason})`,
            price: spot,
            txHash: lastTx,
          });
        }
      } else {
        recordDecision(
          {
            ts: new Date().toISOString(),
            type: "HOLD",
            action: signal === "SELL" ? "SELL" : "NONE",
            reason: signal === "SELL" ? `bearish crossover but no open position — ${signalReason}` : `no crossover — ${signalReason}`,
            price: spot,
          },
          { toLog: false }
        );
      }

      // --- persist state for the UI ---
      position = await executor.position();
      entryPrice = fmt(await executor.entryPrice());
      costBasis = fmt(await executor.costBasis());
      balA = fmt(await tHSK.balanceOf(addresses.executor));
      balB = fmt(await tUSD.balanceOf(addresses.executor));
      const posFloat = fmt(position);
      const positionValue = posFloat * spot;
      const state = {
        updatedAt: new Date().toISOString(),
        lastPrice: spot,
        history,
        position: posFloat,
        entryPrice,
        costBasis,
        balances: { tHSK: balA, tUSD: balB },
        positionValue,
        unrealizedPnl: positionValue - costBasis,
        totalValue: balB + positionValue,
        policy,
        signal: { emaFast, emaSlow, last: signal },
        lastDecisions: decisions,
      };
      fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
    } catch (e) {
      console.error(`[agent] cycle error: ${e.shortMessage || e.message}`);
    }
    const elapsed = Date.now() - cycleStart;
    if (!stopping && elapsed < INTERVAL) await new Promise((r) => setTimeout(r, INTERVAL - elapsed));
  }
  console.log("[agent] stopped.");
}

main().catch((e) => {
  console.error("[agent] fatal:", e);
  process.exit(1);
});
