// Shared helpers for the Mandate agent stack (market bot, trading agent, UI server).
// Loads the project wallet + deployed contracts. NEVER prints the private key.
const fs = require("fs");
const path = require("path");
const { ethers } = require("ethers");

const ROOT = path.join(__dirname, "..");
const RPC = process.env.RPC_URL || "https://testnet.hsk.xyz";
const EXPLORER = "https://testnet-explorer.hsk.xyz";

function artifact(name) {
  return JSON.parse(fs.readFileSync(path.join(ROOT, "artifacts", `${name}.json`), "utf8"));
}

function loadDeployments() {
  return JSON.parse(fs.readFileSync(path.join(ROOT, "deployments.json"), "utf8"));
}

function getProvider() {
  return new ethers.JsonRpcProvider(RPC);
}

function getWallet(provider) {
  const data = JSON.parse(fs.readFileSync(path.join(ROOT, ".wallet.json"), "utf8"));
  return new ethers.Wallet(data.privateKey, provider);
}

function getContracts(signerOrProvider) {
  const dep = loadDeployments();
  const c = dep.contracts;
  return {
    dep,
    addresses: c,
    tHSK: new ethers.Contract(c.tHSK, artifact("MockToken").abi, signerOrProvider),
    tUSD: new ethers.Contract(c.tUSD, artifact("MockToken").abi, signerOrProvider),
    amm: new ethers.Contract(c.amm, artifact("SimpleAMM").abi, signerOrProvider),
    registry: new ethers.Contract(c.registry, artifact("PolicyRegistry").abi, signerOrProvider),
    executor: new ethers.Contract(c.executor, artifact("AgentExecutor").abi, signerOrProvider),
  };
}

// NOTE: PolicyRegistry.getPolicy() is restricted to the registered executor
// contract (onlyExecutor). Everyone else reads the policy through the public
// `policy` state-variable getter, which returns the same struct.
async function readPolicy(registry) {
  const p = await registry.policy();
  return {
    maxTradeBps: Number(p.maxTradeBps ?? p[0]),
    maxPositionBps: Number(p.maxPositionBps ?? p[1]),
    dailyLossLimitBps: Number(p.dailyLossLimitBps ?? p[2]),
    stopLossBps: Number(p.stopLossBps ?? p[3]),
    tradingEnabled: Boolean(p.tradingEnabled ?? p[4]),
  };
}

// Send a transaction, retrying a few times on nonce races (the market bot,
// the agent and the UI server share one wallet during the demo).
async function sendTx(fn, label = "tx", tries = 4) {
  let lastErr;
  for (let i = 0; i < tries; i++) {
    try {
      const tx = await fn();
      return await tx.wait();
    } catch (e) {
      lastErr = e;
      const msg = (e && (e.shortMessage || e.message)) || "";
      if (/nonce|replacement|already known|pending pool/i.test(msg) && i < tries - 1) {
        await new Promise((r) => setTimeout(r, 1500));
        continue;
      }
      throw e;
    }
  }
  throw lastErr;
}

// Extract AgentExecutor events (TradeExecuted / PolicyViolation /
// StopLossTriggered) from a transaction receipt.
function parseExecutorEvents(executor, receipt) {
  const out = [];
  const addr = executor.target.toLowerCase();
  for (const log of receipt.logs) {
    if (!log.address || log.address.toLowerCase() !== addr) continue;
    try {
      const parsed = executor.interface.parseLog({ topics: log.topics, data: log.data });
      if (parsed && ["TradeExecuted", "PolicyViolation", "StopLossTriggered"].includes(parsed.name)) {
        out.push({ name: parsed.name, args: parsed.args });
      }
    } catch (_) {
      /* not an executor event we care about */
    }
  }
  return out;
}

const fmt = (v) => Number(ethers.formatEther(v)); // BigInt wei -> float token units

module.exports = {
  ROOT,
  RPC,
  EXPLORER,
  artifact,
  loadDeployments,
  getProvider,
  getWallet,
  getContracts,
  readPolicy,
  sendTx,
  parseExecutorEvents,
  fmt,
};
