// market-bot.js — "noise trader" that keeps the demo market alive.
//
// Makes small random swaps directly on the SimpleAMM (both directions) from
// the deployer wallet so the spot price moves enough to trigger the trading
// agent's signals. The random walk has trend phases: every N swaps it picks
// a trend direction (up/down) and biases its swaps that way for a while.
//
// Env knobs:
//   MARKET_INTERVAL_MS  delay between swaps (default 8000)
//   MARKET_BUY_MIN/MAX  tUSD size range for buys  (default 300 / 900)
//   MARKET_SELL_MIN/MAX tHSK size range for sells (default 3 / 9)
//   MARKET_MAX_BUY_TUSD cumulative buy budget  (default 60000)
//   MARKET_MAX_SELL_THSK cumulative sell budget (default 600)
//   MARKET_PHASE_MIN/MAX trend phase length in swaps (default 6 / 12)
//
// Logs every swap to console and agent/market.log. Stops cleanly on SIGINT.
const fs = require("fs");
const path = require("path");
const { ethers } = require("ethers");
const { getProvider, getWallet, getContracts, sendTx, fmt } = require("./common");

const INTERVAL = Number(process.env.MARKET_INTERVAL_MS || 8000);
const BUY_MIN = Number(process.env.MARKET_BUY_MIN || 300);
const BUY_MAX = Number(process.env.MARKET_BUY_MAX || 900);
const SELL_MIN = Number(process.env.MARKET_SELL_MIN || 3);
const SELL_MAX = Number(process.env.MARKET_SELL_MAX || 9);
const MAX_BUY_TUSD = Number(process.env.MARKET_MAX_BUY_TUSD || 60000);
const MAX_SELL_THSK = Number(process.env.MARKET_MAX_SELL_THSK || 600);
const PHASE_MIN = Number(process.env.MARKET_PHASE_MIN || 6);
const PHASE_MAX = Number(process.env.MARKET_PHASE_MAX || 12);

const LOG_FILE = path.join(__dirname, "market.log");
let stopping = false;
process.on("SIGINT", () => {
  console.log("[market-bot] SIGINT — stopping after current swap…");
  stopping = true;
});

const rnd = (min, max) => min + Math.random() * (max - min);
const log = (line) => {
  const stamped = `${new Date().toISOString()} ${line}`;
  console.log(stamped);
  fs.appendFileSync(LOG_FILE, stamped + "\n");
};

async function main() {
  const provider = getProvider();
  const wallet = getWallet(provider);
  const { tHSK, tUSD, amm, addresses } = getContracts(wallet);

  // One-time max approvals so swaps don't need an approve tx every time.
  const max = ethers.MaxUint256;
  if ((await tUSD.allowance(wallet.address, addresses.amm)) < ethers.parseEther("1000000")) {
    await sendTx(() => tUSD.approve(addresses.amm, max), "approve tUSD");
  }
  if ((await tHSK.allowance(wallet.address, addresses.amm)) < ethers.parseEther("100000")) {
    await sendTx(() => tHSK.approve(addresses.amm, max), "approve tHSK");
  }

  let spentBuy = 0; // tUSD spent buying tHSK
  let soldA = 0; //    tHSK sold for tUSD
  let swaps = 0;
  let phaseLeft = 0;
  let trend = 1; // +1 = upward bias (buys push price up), -1 = downward bias

  log(`[market-bot] started. wallet=${wallet.address} amm=${addresses.amm} interval=${INTERVAL}ms`);

  while (!stopping) {
    try {
      if (phaseLeft <= 0) {
        phaseLeft = Math.floor(rnd(PHASE_MIN, PHASE_MAX + 1));
        trend = Math.random() < 0.5 ? 1 : -1;
        log(`[market-bot] new trend phase: ${trend > 0 ? "UP" : "DOWN"} for ${phaseLeft} swaps`);
      }

      // Bias: 75% of swaps follow the current trend.
      const followTrend = Math.random() < 0.75;
      const wantBuy = followTrend ? trend > 0 : trend < 0;

      const balB = fmt(await tUSD.balanceOf(wallet.address));
      const balA = fmt(await tHSK.balanceOf(wallet.address));

      let did = false;
      if (wantBuy && spentBuy < MAX_BUY_TUSD && balB > BUY_MIN) {
        const amount = Math.min(rnd(BUY_MIN, BUY_MAX), balB * 0.9, MAX_BUY_TUSD - spentBuy);
        if (amount >= 10) {
          const receipt = await sendTx(() => amm.swapBForA(ethers.parseEther(amount.toFixed(6))), "swapBForA");
          spentBuy += amount;
          swaps++;
          phaseLeft--;
          did = true;
          log(`[market-bot] BUY  ${amount.toFixed(2)} tUSD -> tHSK | spot now ${fmt(await amm.getSpotPrice()).toFixed(4)} tUSD/tHSK | tx ${receipt.hash}`);
        }
      } else if (!wantBuy && soldA < MAX_SELL_THSK && balA > SELL_MIN) {
        const amount = Math.min(rnd(SELL_MIN, SELL_MAX), balA * 0.9, MAX_SELL_THSK - soldA);
        if (amount >= 0.1) {
          const receipt = await sendTx(() => amm.swapAForB(ethers.parseEther(amount.toFixed(6))), "swapAForB");
          soldA += amount;
          swaps++;
          phaseLeft--;
          did = true;
          log(`[market-bot] SELL ${amount.toFixed(4)} tHSK -> tUSD | spot now ${fmt(await amm.getSpotPrice()).toFixed(4)} tUSD/tHSK | tx ${receipt.hash}`);
        }
      }
      if (!did) log(`[market-bot] skipped (budgets: bought ${spentBuy.toFixed(0)}/${MAX_BUY_TUSD} tUSD, sold ${soldA.toFixed(1)}/${MAX_SELL_THSK} tHSK; balances A=${balA.toFixed(2)} B=${balB.toFixed(2)})`);
    } catch (e) {
      log(`[market-bot] error: ${e.shortMessage || e.message}`);
    }
    if (!stopping) await new Promise((r) => setTimeout(r, INTERVAL));
  }
  log(`[market-bot] stopped after ${swaps} swaps (bought ${spentBuy.toFixed(2)} tUSD, sold ${soldA.toFixed(4)} tHSK)`);
}

main().catch((e) => {
  console.error("[market-bot] fatal:", e);
  process.exit(1);
});
