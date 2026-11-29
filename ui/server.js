// server.js — Mandate dashboard + mandate-chat backend.
//
// Plain Node http server (no framework). Reads live chain state with a
// read-only provider; policy updates and the force-violation demo are sent
// from the project (owner) wallet server-side — testnet demo only.
//
//   GET  /                     -> ui/index.html
//   GET  /api/state            -> price, history, position/PnL, on-chain
//                                 policy, recent executor events, agent feed
//   POST /api/policy           -> {maxTradeBps, maxPositionBps,
//                                 dailyLossLimitBps, stopLossBps,
//                                 tradingEnabled} -> PolicyRegistry.setPolicy
//   POST /api/force-violation  -> executeBuy at 3x the current max-trade
//                                 limit; returns the PolicyViolation reason
//
// Port: env PORT or 8080.
const http = require("http");
const fs = require("fs");
const path = require("path");
const { ethers } = require("ethers");
const {
  getProvider,
  getWallet,
  getContracts,
  readPolicy,
  sendTx,
  parseExecutorEvents,
  fmt,
  EXPLORER,
} = require("../agent/common");

const PORT = Number(process.env.PORT || 8080);
const INDEX = path.join(__dirname, "index.html");
const AGENT_STATE = path.join(__dirname, "..", "agent", "state.json");

// Demo resilience: a stray ethers rejection (e.g. the public RPC answering
// "block range too large" to an eth_getLogs poll) must not kill the server.
process.on("unhandledRejection", (e) => {
  console.error("[ui] unhandled rejection (ignored):", (e && (e.shortMessage || e.message)) || e);
});

const provider = getProvider();
const wallet = getWallet(provider);
const read = getContracts(provider); // read-only
const write = getContracts(wallet); // owner-signed txs

function json(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { "content-type": "application/json", "content-length": Buffer.byteLength(body) });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = "";
    req.on("data", (c) => {
      data += c;
      if (data.length > 1e6) reject(new Error("body too large"));
    });
    req.on("end", () => {
      try {
        resolve(data ? JSON.parse(data) : {});
      } catch (e) {
        reject(new Error("invalid JSON body"));
      }
    });
    req.on("error", reject);
  });
}

async function fetchEvents() {
  const names = ["TradeExecuted", "PolicyViolation", "StopLossTriggered"];
  for (const span of [1500, 400, 100]) {
    try {
      const latest = await provider.getBlockNumber();
      const from = Math.max(0, latest - span);
      let logs = [];
      for (const name of names) {
        logs.push(...(await read.executor.queryFilter(read.executor.filters[name](), from, latest)));
      }
      logs.sort((a, b) => a.blockNumber - b.blockNumber || (a.index ?? 0) - (b.index ?? 0));
      return logs.slice(-20).reverse().map((l) => {
        const base = { event: l.eventName, txHash: l.transactionHash, blockNumber: l.blockNumber, explorer: `${EXPLORER}/tx/${l.transactionHash}` };
        if (l.eventName === "TradeExecuted") {
          return { ...base, direction: l.args.direction, amountIn: fmt(l.args.amountIn), amountOut: fmt(l.args.amountOut), price: fmt(l.args.price) };
        }
        if (l.eventName === "PolicyViolation") {
          return { ...base, reason: l.args.reason };
        }
        return { ...base, amountSold: fmt(l.args.amountSold), amountOut: fmt(l.args.amountOut), spotPrice: fmt(l.args.spotPrice) };
      });
    } catch (_) {
      /* shrink the range and retry */
    }
  }
  return [];
}

async function handleState(res) {
  const { amm, registry, executor, tHSK, tUSD, addresses } = read;
  const spot = fmt(await amm.getSpotPrice());
  const policy = await readPolicy(registry);
  const lossToday = fmt(await registry.lossToday());
  const position = fmt(await executor.position());
  const entryPrice = fmt(await executor.entryPrice());
  const costBasis = fmt(await executor.costBasis());
  const balA = fmt(await tHSK.balanceOf(addresses.executor));
  const balB = fmt(await tUSD.balanceOf(addresses.executor));
  const positionValue = position * spot;

  let agentState = null;
  try {
    agentState = JSON.parse(fs.readFileSync(AGENT_STATE, "utf8"));
  } catch (_) {
    /* agent not running yet */
  }

  const events = await fetchEvents();

  json(res, 200, {
    chainId: 133,
    explorer: EXPLORER,
    contracts: addresses,
    spotPrice: spot,
    history: agentState?.history || [],
    position,
    entryPrice,
    costBasis,
    balances: { tHSK: balA, tUSD: balB },
    positionValue,
    unrealizedPnl: positionValue - costBasis,
    totalValue: balB + positionValue,
    policy,
    lossToday,
    events,
    agentDecisions: agentState?.lastDecisions || [],
    agentUpdatedAt: agentState?.updatedAt || null,
    signal: agentState?.signal || null,
    serverTime: new Date().toISOString(),
  });
}

function validBps(v) {
  return Number.isInteger(v) && v >= 0 && v <= 10000;
}

async function handlePolicy(req, res) {
  const body = await readBody(req);
  const { maxTradeBps, maxPositionBps, dailyLossLimitBps, stopLossBps, tradingEnabled } = body;
  if (![maxTradeBps, maxPositionBps, dailyLossLimitBps, stopLossBps].every(validBps) || typeof tradingEnabled !== "boolean") {
    return json(res, 400, { ok: false, error: "expected integer bps fields (0..10000) and boolean tradingEnabled" });
  }
  const receipt = await sendTx(
    () => write.registry.setPolicy(maxTradeBps, maxPositionBps, dailyLossLimitBps, stopLossBps, tradingEnabled),
    "setPolicy"
  );
  const policy = await readPolicy(read.registry);
  json(res, 200, { ok: true, txHash: receipt.hash, explorer: `${EXPLORER}/tx/${receipt.hash}`, policy });
}

async function handleForceViolation(res) {
  const policy = await readPolicy(read.registry);
  const cashB = await read.tUSD.balanceOf(read.addresses.executor);
  // Deliberately 3x the current single-trade limit (in tUSD terms).
  const amountIn = (cashB * BigInt(policy.maxTradeBps) * 3n) / 10000n;
  const receipt = await sendTx(() => write.executor.executeBuy(amountIn), "executeBuy(force-violation)");
  const evts = parseExecutorEvents(write.executor, receipt);
  const violation = evts.find((e) => e.name === "PolicyViolation");
  const trade = evts.find((e) => e.name === "TradeExecuted");
  json(res, 200, {
    ok: true,
    attemptedAmount: fmt(amountIn),
    limitAmount: fmt((cashB * BigInt(policy.maxTradeBps)) / 10000n),
    violated: Boolean(violation),
    reason: violation ? violation.args.reason : null,
    executed: Boolean(trade),
    txHash: receipt.hash,
    explorer: `${EXPLORER}/tx/${receipt.hash}`,
  });
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://${req.headers.host}`);
    if (req.method === "GET" && url.pathname === "/") {
      const html = fs.readFileSync(INDEX, "utf8");
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(html);
    } else if (req.method === "GET" && url.pathname === "/api/state") {
      await handleState(res);
    } else if (req.method === "POST" && url.pathname === "/api/policy") {
      await handlePolicy(req, res);
    } else if (req.method === "POST" && url.pathname === "/api/force-violation") {
      await handleForceViolation(res);
    } else {
      json(res, 404, { ok: false, error: "not found" });
    }
  } catch (e) {
    json(res, 500, { ok: false, error: e.shortMessage || e.message });
  }
});

server.listen(PORT, () => {
  console.log(`[ui] Mandate dashboard on http://localhost:${PORT} (wallet ${wallet.address})`);
});
