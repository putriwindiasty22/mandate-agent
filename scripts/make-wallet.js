// Creates the project wallet ONCE. Refuses to overwrite an existing wallet.
// Prints ONLY the public address. Never prints the key or mnemonic.
const fs = require("fs");
const path = require("path");
const { ethers } = require("ethers");

const file = path.join(__dirname, "..", ".wallet.json");
if (fs.existsSync(file)) {
  const w = JSON.parse(fs.readFileSync(file, "utf8"));
  console.log("Wallet already exists:", w.address);
  process.exit(0);
}
const wallet = ethers.Wallet.createRandom();
const data = {
  address: wallet.address,
  privateKey: wallet.privateKey,
  mnemonic: wallet.mnemonic ? wallet.mnemonic.phrase : null,
  createdAt: new Date().toISOString(),
};
fs.writeFileSync(file, JSON.stringify(data, null, 2), { mode: 0o600 });
fs.chmodSync(file, 0o600);
console.log("Wallet created. Public address:", wallet.address);
