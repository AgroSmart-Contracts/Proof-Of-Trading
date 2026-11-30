// Network selection for the registry scripts. Import this before anything from @pot/core.
//
//   --network testnet|mainnet   (default testnet)
//   --mainnet-approved          required for any mainnet write; scripts refuse without it
//
// Keys for each network live in .env.registry.<network> (gitignored), never in the repo.
// Public facts (contract ID, admin, recorder, tx hashes) go to deployments/registry.<network>.json.
import { existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { config } from "dotenv";
import { Keypair } from "@stellar/stellar-sdk";

export type Network = "testnet" | "mainnet";

const argv = process.argv.slice(2);
const n = argv.includes("--network") ? argv[argv.indexOf("--network") + 1] : "testnet";
if (n !== "testnet" && n !== "mainnet") {
  console.error(`✗ --network must be testnet or mainnet, got ${n}`);
  process.exit(2);
}
export const NETWORK: Network = n;
export const IS_MAINNET = NETWORK === "mainnet";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
export const KEYS_FILE = path.join(ROOT, `.env.registry.${NETWORK}`);
export const DEPLOYMENT_FILE = path.join(ROOT, "deployments", `registry.${NETWORK}.json`);
export const WASM = path.join(ROOT, "contracts/target/wasm32v1-none/release/registry.wasm");

config({ path: KEYS_FILE, override: true, quiet: true } as never);

// SDF runs no public mainnet RPC, so mainnet needs a provider URL in .env.registry.mainnet.
const NETS = {
  testnet: {
    rpc: process.env.REGISTRY_RPC_URL || "https://soroban-testnet.stellar.org",
    horizon: "https://horizon-testnet.stellar.org",
    passphrase: "Test SDF Network ; September 2015",
  },
  mainnet: {
    rpc: process.env.REGISTRY_RPC_URL || "",
    horizon: "https://horizon.stellar.org",
    passphrase: "Public Global Stellar Network ; September 2015",
  },
} as const;
export const NET = NETS[NETWORK];
if (!NET.rpc) {
  console.error(`✗ set REGISTRY_RPC_URL in ${path.basename(KEYS_FILE)} (a mainnet Soroban RPC provider)`);
  process.exit(2);
}
// @pot/core reads these at call time.
process.env.STELLAR_RPC_URL = NET.rpc;
process.env.STELLAR_NETWORK_PASSPHRASE = NET.passphrase;

export const flag = (name: string) => argv.includes(`--${name}`);
export const opt = (name: string) => (argv.includes(`--${name}`) ? argv[argv.indexOf(`--${name}`) + 1] : undefined);

/** Stop unless this is testnet or the operator passed --mainnet-approved. */
export function guardWrite(what: string) {
  if (IS_MAINNET && !flag("mainnet-approved")) {
    console.error(`✗ refusing mainnet write (${what}) without --mainnet-approved`);
    process.exit(3);
  }
}

const explorerBase = `https://stellar.expert/explorer/${IS_MAINNET ? "public" : "testnet"}`;
export const explorer = {
  tx: (h: string) => `${explorerBase}/tx/${h}`,
  contract: (id: string) => `${explorerBase}/contract/${id}`,
  account: (g: string) => `${explorerBase}/account/${g}`,
};

export function secret(name: string): Keypair {
  const v = process.env[name];
  if (!v) {
    console.error(`✗ missing ${name} in ${path.basename(KEYS_FILE)}`);
    process.exit(2);
  }
  return Keypair.fromSecret(v);
}

export type TxLog = { label: string; hash: string; at: string };
export type Deployment = {
  network: Network;
  contractId?: string;
  wasmHash?: string;
  deployer?: string;
  admin?: string;
  recorder?: string;
  adminSigners?: string[];
  adminThreshold?: number;
  homeDomain?: string;
  adminMasterKeyDisabled?: boolean;
  txs: TxLog[];
};

export function loadDeployment(): Deployment {
  if (!existsSync(DEPLOYMENT_FILE)) return { network: NETWORK, txs: [] };
  return JSON.parse(readFileSync(DEPLOYMENT_FILE, "utf8"));
}

export function saveDeployment(d: Deployment) {
  mkdirSync(path.dirname(DEPLOYMENT_FILE), { recursive: true });
  writeFileSync(DEPLOYMENT_FILE, JSON.stringify(d, null, 2) + "\n");
}

export function logTx(d: Deployment, label: string, hash: string) {
  d.txs.push({ label, hash, at: new Date().toISOString() });
  saveDeployment(d);
  console.log(`  ✓ ${label}: ${explorer.tx(hash)}`);
}
