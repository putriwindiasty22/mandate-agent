// Deploys the Mandate contract stack to HSK Chain testnet (chain ID 133).
// Refuses to run (cleanly) when the project wallet has no testnet HSK for gas.
// Writes addresses + tx hashes to deployments.json.
const fs = require("fs");
const path = require("path");
const { ethers } = require("ethers");

const RPC = "https://testnet.hsk.xyz";
const root = path.join(__dirname, "..");

function artifact(name) {
  return JSON.parse(fs.readFileSync(path.join(root, "artifacts", `${name}.json`), "utf8"));
}

async function deploy(wallet, name, args) {
  const a = artifact(name);
  const factory = new ethers.ContractFactory(a.abi, a.bytecode, wallet);
  const contract = await factory.deploy(...args);
  const receipt = await contract.deploymentTransaction().wait();
  const address = await contract.getAddress();
  console.log(`${name} deployed: ${address} (tx ${receipt.hash})`);
  return { contract, address, tx: receipt.hash };
}

async function main() {
  const walletData = JSON.parse(fs.readFileSync(path.join(root, ".wallet.json"), "utf8"));
  const provider = new ethers.JsonRpcProvider(RPC);
  const wallet = new ethers.Wallet(walletData.privateKey, provider);

  const network = await provider.getNetwork();
  console.log("Network chainId:", network.chainId.toString());
  if (network.chainId !== 133n) throw new Error("Wrong chain — expected 133 (HSK testnet)");

  const balance = await provider.getBalance(wallet.address);
  console.log("Deployer:", wallet.address);
  console.log("Balance:", ethers.formatEther(balance), "HSK");
  if (balance === 0n) {
    console.log("NOT FUNDED — skipping deploy. Fund this address from the faucet first:");
    console.log(wallet.address);
    console.log("Faucet: https://faucet.hsk.xyz (requires reCAPTCHA in a browser)");
    return;
  }

  const E = ethers.parseEther;
  const out = { chainId: 133, deployer: wallet.address, contracts: {}, transactions: {} };

  // 1. Tokens: tokenA = tHSK (base), tokenB = tUSD (quote)
  const tHSK = await deploy(wallet, "MockToken", ["Mandate Test HSK", "tHSK"]);
  const tUSD = await deploy(wallet, "MockToken", ["Mandate Test USD", "tUSD"]);
  out.contracts.tHSK = tHSK.address; out.transactions.tHSK = tHSK.tx;
  out.contracts.tUSD = tUSD.address; out.transactions.tUSD = tUSD.tx;

  // 2. AMM, Registry, Executor
  const amm = await deploy(wallet, "SimpleAMM", [tHSK.address, tUSD.address]);
  const registry = await deploy(wallet, "PolicyRegistry", []);
  const executor = await deploy(wallet, "AgentExecutor", [tHSK.address, tUSD.address]);
  out.contracts.amm = amm.address; out.transactions.amm = amm.tx;
  out.contracts.registry = registry.address; out.transactions.registry = registry.tx;
  out.contracts.executor = executor.address; out.transactions.executor = executor.tx;

  // 3. Wiring: register executor, point executor at registry + AMM
  await (await registry.contract.registerExecutor(executor.address)).wait();
  await (await executor.contract.setRegistry(registry.address)).wait();
  await (await executor.contract.setAMM(amm.address)).wait();
  console.log("Wiring done: executor registered in registry; registry + AMM set on executor.");

  // 4. Default demo policy: 20% max trade, 50% max position, 5% daily loss, 10% stop-loss, enabled
  await (await registry.contract.setPolicy(2000, 5000, 500, 1000, true)).wait();
  console.log("Default policy set: maxTrade 20%, maxPosition 50%, dailyLoss 5%, stopLoss 10%, enabled.");

  // 5. Mint demo balances to deployer
  await (await tUSD.contract.mint(wallet.address, E("1000000"))).wait();
  await (await tHSK.contract.mint(wallet.address, E("10000"))).wait();
  console.log("Minted 1,000,000 tUSD + 10,000 tHSK to deployer.");

  // 6. Seed AMM liquidity: 1,000 tHSK / 100,000 tUSD (spot = 100 tUSD per tHSK)
  await (await tHSK.contract.approve(amm.address, E("1000"))).wait();
  await (await tUSD.contract.approve(amm.address, E("100000"))).wait();
  await (await amm.contract.addLiquidity(E("1000"), E("100000"))).wait();
  console.log("Liquidity seeded: 1,000 tHSK / 100,000 tUSD. Spot:", ethers.formatEther(await amm.contract.getSpotPrice()), "tUSD/tHSK");

  // 7. Fund the agent executor with trading capital
  await (await tUSD.contract.transfer(executor.address, E("20000"))).wait();
  console.log("Agent capital: 20,000 tUSD transferred to executor. Executor tUSD balance:",
    ethers.formatEther(await tUSD.contract.balanceOf(executor.address)));

  fs.writeFileSync(path.join(root, "deployments.json"), JSON.stringify(out, null, 2));
  console.log("Saved deployments.json");
}

main().catch((e) => {
  console.error("DEPLOY FAILED:", e.message);
  process.exit(1);
});
