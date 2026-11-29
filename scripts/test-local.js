// Local smoke test on an in-process Ganache EVM: deploys the whole stack and
// exercises the policy gate — valid buy, oversized buy, disabled trading,
// max-position, and stop-loss after a price crash.
const fs = require("fs");
const path = require("path");
const ganache = require("ganache");
const { ethers } = require("ethers");

const root = path.join(__dirname, "..");
const art = (n) => JSON.parse(fs.readFileSync(path.join(root, "artifacts", `${n}.json`), "utf8"));
const E = ethers.parseEther;
let failures = 0;
function check(name, cond) {
  console.log(`${cond ? "PASS" : "FAIL"}  ${name}`);
  if (!cond) failures++;
}

async function deploy(signer, name, args) {
  const a = art(name);
  const c = await new ethers.ContractFactory(a.abi, a.bytecode, signer).deploy(...args);
  await c.waitForDeployment();
  return c;
}

function findEvent(receipt, contract, eventName) {
  for (const log of receipt.logs) {
    try {
      const parsed = contract.interface.parseLog(log);
      if (parsed && parsed.name === eventName) return parsed;
    } catch {}
  }
  return null;
}

async function main() {
  const provider = new ethers.BrowserProvider(ganache.provider({ logging: { quiet: true } }));
  const owner = await provider.getSigner(0);

  const tHSK = await deploy(owner, "MockToken", ["Mandate Test HSK", "tHSK"]);
  const tUSD = await deploy(owner, "MockToken", ["Mandate Test USD", "tUSD"]);
  const amm = await deploy(owner, "SimpleAMM", [await tHSK.getAddress(), await tUSD.getAddress()]);
  const registry = await deploy(owner, "PolicyRegistry", []);
  const executor = await deploy(owner, "AgentExecutor", [await tHSK.getAddress(), await tUSD.getAddress()]);
  await (await registry.registerExecutor(await executor.getAddress())).wait();
  await (await executor.setRegistry(await registry.getAddress())).wait();
  await (await executor.setAMM(await amm.getAddress())).wait();
  // Policy: maxTrade 20%, maxPosition 50%, dailyLoss 50% (loose for test), stopLoss 10%
  await (await registry.setPolicy(2000, 5000, 5000, 1000, true)).wait();

  await (await tUSD.mint(owner.address, E("1000000"))).wait();
  await (await tHSK.mint(owner.address, E("100000"))).wait();
  await (await tHSK.approve(await amm.getAddress(), E("1000"))).wait();
  await (await tUSD.approve(await amm.getAddress(), E("100000"))).wait();
  await (await amm.addLiquidity(E("1000"), E("100000"))).wait();
  check("spot price = 100 tUSD/tHSK", (await amm.getSpotPrice()) === E("100"));
  await (await tUSD.transfer(await executor.getAddress(), E("20000"))).wait();

  // 1. Valid buy: 1,000 tUSD (5% of cash, within all limits)
  let tx = await executor.executeBuy(E("1000"));
  let rc = await tx.wait();
  check("valid buy returns TradeExecuted", !!findEvent(rc, executor, "TradeExecuted"));
  const posAfterBuy = await executor.position();
  check("position > 0 after buy", posAfterBuy > 0n);
  const entry = await executor.entryPrice();
  // VWAP entry = spent/received; ~101.3 expected (0.3% fee + ~1% price impact on this pool)
  check("entry price near 100 (95-103)", entry > E("95") && entry < E("103"));

  // 2. Oversized buy: 5,000 tUSD > 20% of ~19,000 cash -> MAX_TRADE_SIZE, funds unmoved
  const balBefore = await tUSD.balanceOf(await executor.getAddress());
  tx = await executor.executeBuy(E("5000"));
  rc = await tx.wait();
  const viol = findEvent(rc, executor, "PolicyViolation");
  check("oversized buy emits PolicyViolation", !!viol);
  check("violation reason = MAX_TRADE_SIZE", viol && viol.args[0] === "MAX_TRADE_SIZE");
  check("funds unmoved after violation", (await tUSD.balanceOf(await executor.getAddress())) === balBefore);
  check("position unchanged after violation", (await executor.position()) === posAfterBuy);

  // 3. Trading disabled -> TRADING_DISABLED
  await (await registry.setPolicy(2000, 5000, 5000, 1000, false)).wait();
  tx = await executor.executeBuy(E("100"));
  rc = await tx.wait();
  const viol2 = findEvent(rc, executor, "PolicyViolation");
  check("disabled trading emits TRADING_DISABLED", viol2 && viol2.args[0] === "TRADING_DISABLED");
  await (await registry.setPolicy(10000, 5000, 5000, 1000, true)).wait();

  // 4. Max position: cap is 50% of ~21,000 total (~10,500); position ~1,000 now.
  //    Buying 15,000 more (trade cap now 100%) must hit MAX_POSITION.
  tx = await executor.executeBuy(E("15000"));
  rc = await tx.wait();
  const viol3 = findEvent(rc, executor, "PolicyViolation");
  check("position-breaching buy emits MAX_POSITION", viol3 && viol3.args[0] === "MAX_POSITION");

  // 5. Normal sell of half the position works
  const half = posAfterBuy / 2n;
  tx = await executor.executeSell(half);
  rc = await tx.wait();
  check("valid sell returns TradeExecuted", !!findEvent(rc, executor, "TradeExecuted"));

  // 6. Crash the price >10% below entry by dumping tHSK into the pool, then stop-loss fires
  await (await tHSK.approve(await amm.getAddress(), E("50000"))).wait();
  await (await amm.swapAForB(E("500"))).wait();
  const spot = await amm.getSpotPrice();
  check("price crashed below stop threshold", spot * 10000n < entry * 9000n);
  tx = await executor.checkStopLoss();
  rc = await tx.wait();
  check("stop-loss emits StopLossTriggered", !!findEvent(rc, executor, "StopLossTriggered"));
  check("position = 0 after stop-loss", (await executor.position()) === 0n);
  check("realized loss recorded in registry", (await registry.lossToday()) > 0n);

  console.log(failures === 0 ? "\nALL TESTS PASSED" : `\n${failures} TEST(S) FAILED`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => { console.error("TEST ERROR:", e.message); process.exit(1); });
