// Compiles all contracts in contracts/ with solc-js and writes
// artifacts/<Contract>.json = { abi, bytecode }.
const fs = require("fs");
const path = require("path");
const solc = require("solc");

const root = path.join(__dirname, "..");
const contractsDir = path.join(root, "contracts");
const artifactsDir = path.join(root, "artifacts");
fs.mkdirSync(artifactsDir, { recursive: true });

const files = fs.readdirSync(contractsDir).filter((f) => f.endsWith(".sol"));
const sources = {};
for (const f of files) {
  sources[f] = { content: fs.readFileSync(path.join(contractsDir, f), "utf8") };
}

const input = {
  language: "Solidity",
  sources,
  settings: {
    evmVersion: "paris",
    optimizer: { enabled: true, runs: 200 },
    outputSelection: { "*": { "*": ["abi", "evm.bytecode.object"] } },
  },
};

const output = JSON.parse(solc.compile(JSON.stringify(input)));

let hasError = false;
for (const e of output.errors || []) {
  const tag = e.severity === "error" ? "ERROR" : "warn";
  console.log(`[${tag}] ${e.formattedMessage.trim()}`);
  if (e.severity === "error") hasError = true;
}
if (hasError) {
  console.error("Compilation FAILED");
  process.exit(1);
}

for (const [file, contracts] of Object.entries(output.contracts)) {
  for (const [name, c] of Object.entries(contracts)) {
    if (!c.evm.bytecode.object) continue; // skip interfaces
    fs.writeFileSync(
      path.join(artifactsDir, `${name}.json`),
      JSON.stringify({ contractName: name, sourceFile: file, abi: c.abi, bytecode: "0x" + c.evm.bytecode.object }, null, 2)
    );
    console.log(`OK ${name} (from ${file}) bytecode ${(c.evm.bytecode.object.length / 2)} bytes`);
  }
}
console.log("Compilation clean. solc", solc.version());
