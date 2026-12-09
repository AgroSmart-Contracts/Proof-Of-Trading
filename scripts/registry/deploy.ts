// Builds the registry wasm and deploys one instance with (admin, recorder). The admin account
// pays for the deploy, so run this before governance.ts admin-multisig.
// Idempotent: if deployments/registry.<network>.json already has a live contract, it stops.
//
// Usage: tsx scripts/registry/deploy.ts --network testnet|mainnet [--mainnet-approved] [--new]
import { NETWORK, ROOT, WASM, explorer, flag, guardWrite, loadDeployment, logTx, saveDeployment, secret } from "./network.js";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { Address } from "@stellar/stellar-sdk";
import { contractExists, deployContract, view } from "@pot/core";

const d = loadDeployment();
if (d.contractId && (await contractExists(d.contractId)) && !flag("new")) {
  console.log(`registry already deployed on ${NETWORK}: ${explorer.contract(d.contractId)} (pass --new to deploy another)`);
  process.exit(0);
}

// The admin deploys, while its own key can still sign; governance.ts admin-multisig then disables it.
const deployer = secret("REGISTRY_ADMIN_SECRET");
const admin = deployer.publicKey();
const recorder = secret("REGISTRY_RECORDER_SECRET").publicKey();
if (admin === recorder) {
  console.error("✗ admin and recorder must be different accounts");
  process.exit(1);
}

console.log(`network  ${NETWORK}\nadmin    ${admin} (deploys)\nrecorder ${recorder}`);
guardWrite("deploy registry");

execFileSync("stellar", ["contract", "build", "--package", "registry"], { cwd: `${ROOT}/contracts`, stdio: "inherit" });
const wasm = readFileSync(WASM);

const { contractId, wasmHash, tx } = await deployContract(deployer, wasm, [
  new Address(admin).toScVal(),
  new Address(recorder).toScVal(),
]);
Object.assign(d, { contractId, wasmHash, admin, recorder });
saveDeployment(d);
logTx(d, "deploy registry", tx.hash);

const [a, r, v] = await Promise.all([view(contractId, "admin"), view(contractId, "recorder"), view(contractId, "version")]);
if (a !== admin || r !== recorder) throw new Error(`post-deploy check failed: admin=${a} recorder=${r}`);
console.log(`\ncontract ${contractId} (v${v})\n${explorer.contract(contractId)}`);
