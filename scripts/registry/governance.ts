// Registry governance. Every command is a dry run unless --submit is given.
//
//   admin-multisig   admin account (which also deployed the contract), in one transaction:
//                    send XLM above a 5 XLM float to the recorder, set home_domain (default
//                    trumarket.tech), add the 3 signers (weight 1), thresholds = 2, master weight 0.
//                    After this the admin's own secret can never sign again.
//                    REGISTRY_ADMIN_SIGNERS=G...,G...,G...  in .env.registry.<network>
//   rotate-recorder  set_recorder(new) on the contract, authorized by 2 admin signers
//                    REGISTRY_SIGNER_FILES=/path/a.env,/path/b.env  (files holding SECRET_KEY=S...)
//                    --to G...  the new recorder; omit to generate one and save it as the recorder
//   check-1-of-3     simulate set_recorder with only one signer; must be refused
//   upgrade          build the registry, upload its wasm (recorder pays) and call upgrade(hash),
//                    authorized by 2 admin signers (REGISTRY_SIGNER_FILES); checks version() after.
//                    Storage and the contract ID stay; every record is kept.
//
// Usage: tsx scripts/registry/governance.ts <command> --network testnet|mainnet [--submit] [--mainnet-approved]
import { IS_MAINNET, KEYS_FILE, NET, ROOT, WASM, flag, guardWrite, loadDeployment, logTx, opt, saveDeployment, secret } from "./network.js";
import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import {
  Address,
  Asset,
  BASE_FEE,
  Keypair,
  Operation,
  StrKey,
  TransactionBuilder,
  hash,
  rpc,
  xdr,
} from "@stellar/stellar-sdk";
import { server, submitClassic, submitSoroban, view } from "@pot/core";

const cmd = process.argv[2];
const submit = flag("submit");
const d = loadDeployment();
const HOME_DOMAIN = opt("home-domain") ?? "app.trumarket.tech";
const THRESHOLD = 2;

async function accountState(g: string) {
  const res = await fetch(`${NET.horizon}/accounts/${g}`);
  if (!res.ok) throw new Error(`account ${g} not found on ${NET.horizon}`);
  return (await res.json()) as {
    thresholds: { low_threshold: number; med_threshold: number; high_threshold: number };
    signers: { key: string; weight: number }[];
    home_domain?: string;
    subentry_count: number;
    balances: { asset_type: string; balance: string }[];
  };
}

function signerList(): string[] {
  const s = (process.env.REGISTRY_ADMIN_SIGNERS ?? "").split(",").map((x) => x.trim()).filter(Boolean);
  const problems: string[] = [];
  if (s.length !== 3) problems.push(`REGISTRY_ADMIN_SIGNERS needs exactly 3 keys, has ${s.length}`);
  for (const k of s) if (!StrKey.isValidEd25519PublicKey(k)) problems.push(`not a public key: ${k}`);
  if (new Set(s).size !== s.length) problems.push("duplicate signers");
  if (problems.length) {
    problems.forEach((p) => console.error(`✗ ${p}`));
    process.exit(1);
  }
  return s;
}

function signerKeys(): Keypair[] {
  const files = (process.env.REGISTRY_SIGNER_FILES ?? "").split(",").map((x) => x.trim()).filter(Boolean);
  return files.map((f) => {
    const m = readFileSync(f, "utf8").match(/^SECRET_KEY=(S[A-Z2-7]{55})$/m);
    if (!m) throw new Error(`no SECRET_KEY in ${f}`);
    return Keypair.fromSecret(m[1]);
  });
}

/** Sign a Soroban auth entry for a classic multisig account: one signature per key, sorted by public key. */
function signForAccount(entry: xdr.SorobanAuthorizationEntry, keys: Keypair[], validUntil: number) {
  const creds = entry.credentials().address();
  creds.signatureExpirationLedger(validUntil);
  const preimage = xdr.HashIdPreimage.envelopeTypeSorobanAuthorization(
    new xdr.HashIdPreimageSorobanAuthorization({
      networkId: hash(Buffer.from(NET.passphrase)),
      nonce: creds.nonce(),
      signatureExpirationLedger: validUntil,
      invocation: entry.rootInvocation(),
    }),
  );
  const payload = hash(preimage.toXDR());
  const sigs = [...keys]
    .sort((a, b) => Buffer.compare(a.rawPublicKey(), b.rawPublicKey()))
    .map((k) =>
      xdr.ScVal.scvMap([
        new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("public_key"), val: xdr.ScVal.scvBytes(k.rawPublicKey()) }),
        new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("signature"), val: xdr.ScVal.scvBytes(k.sign(payload)) }),
      ]),
    );
  creds.signature(xdr.ScVal.scvVec(sigs));
  return entry;
}

/** Invoke an admin function with the admin's auth signed by `keys`. Fee paid by `payer`. */
async function adminInvoke(payer: Keypair, fn: string, args: xdr.ScVal[], keys: Keypair[], send: boolean) {
  const op = () => Operation.invokeContractFunction({ contract: d.contractId!, function: fn, args });
  const build = async (o: xdr.Operation) =>
    new TransactionBuilder(await server().getAccount(payer.publicKey()), { fee: BASE_FEE, networkPassphrase: NET.passphrase })
      .addOperation(o)
      .setTimeout(60)
      .build();
  const first = await server().simulateTransaction(await build(op()));
  if (rpc.Api.isSimulationError(first)) throw new Error(first.error);
  const validUntil = (await server().getLatestLedger()).sequence + 100;
  const signed = first.result!.auth.map((e) => signForAccount(e, keys, validUntil));
  const withAuth = op();
  withAuth.body().invokeHostFunctionOp().auth(signed);
  const tx = await build(withAuth);
  const sim = await server().simulateTransaction(tx);
  if (rpc.Api.isSimulationError(sim)) return { ok: false as const, error: sim.error };
  if (!send) return { ok: true as const };
  const prepared = rpc.assembleTransaction(tx, sim).build();
  prepared.sign(payer);
  const sent = await server().sendTransaction(prepared);
  if (sent.status === "ERROR") throw new Error(`send failed: ${sent.errorResult?.toXDR("base64")}`);
  for (let i = 0; i < 60; i++) {
    const r = await server().getTransaction(sent.hash);
    if (r.status === rpc.Api.GetTransactionStatus.SUCCESS) return { ok: true as const, hash: sent.hash };
    if (r.status === rpc.Api.GetTransactionStatus.FAILED) throw new Error(`tx ${sent.hash} failed`);
    await new Promise((res) => setTimeout(res, 1000));
  }
  throw new Error(`tx ${sent.hash} not confirmed`);
}

if (!d.contractId) {
  console.error("✗ no contract in deployments file; run deploy.ts first");
  process.exit(1);
}

switch (cmd) {
  case "admin-multisig": {
    const admin = secret("REGISTRY_ADMIN_SECRET");
    const signers = signerList();
    if (signers.includes(admin.publicKey())) throw new Error("admin's own key can't be a signer");
    const st = await accountState(admin.publicKey());
    const master = st.signers.find((s) => s.key === admin.publicKey());
    if (master?.weight === 0) {
      console.log(`admin ${admin.publicKey()} is already a multisig (master weight 0, home_domain=${st.home_domain ?? "none"}); signers:`);
      st.signers.filter((s) => s.weight > 0).forEach((s) => console.log(`  ${s.key} weight ${s.weight}`));
      break;
    }
    // Keep the minimum balance after adding the signers (1 XLM + 0.5 per subentry) plus a 2.5 XLM
    // float for future signer changes; send the rest to the recorder, which pays per-deal fees.
    const native = st.balances.find((b) => b.asset_type === "native")!;
    const stroops = BigInt(Math.round(Number(native.balance) * 1e7));
    const keep = BigInt((2 + st.subentry_count + signers.length) * 5_000_000) + 25_000_000n;
    const sweep = stroops - keep;
    const fmt = (v: bigint) => `${v / 10_000_000n}.${(v % 10_000_000n).toString().padStart(7, "0")}`;
    console.log(`admin ${admin.publicKey()}`);
    if (sweep > 0n) console.log(`  send ${fmt(sweep)} XLM to the recorder ${d.recorder} (keeps ${fmt(keep)})`);
    console.log(`  home_domain -> ${HOME_DOMAIN}`);
    console.log(`  add signers (weight 1): ${signers.join(", ")}`);
    console.log(`  thresholds low/med/high = ${THRESHOLD} (2-of-3)\n  master weight -> 0 (the admin's own secret can never sign again)`);
    if (!submit) {
      console.log("dry run; pass --submit to apply");
      break;
    }
    guardWrite("admin multisig");
    const pay = sweep > 0n ? [Operation.payment({ destination: d.recorder!, asset: Asset.native(), amount: fmt(sweep) })] : [];
    const tx = await submitClassic(admin, [
      ...pay,
      Operation.setOptions({ homeDomain: HOME_DOMAIN }),
      ...signers.map((k) => Operation.setOptions({ signer: { ed25519PublicKey: k, weight: 1 } })),
      Operation.setOptions({ lowThreshold: THRESHOLD, medThreshold: THRESHOLD, highThreshold: THRESHOLD, masterWeight: 0 }),
    ]);
    Object.assign(d, { adminSigners: signers, adminThreshold: THRESHOLD, homeDomain: HOME_DOMAIN, adminMasterKeyDisabled: true });
    logTx(d, `admin -> 2-of-3 multisig, home_domain=${HOME_DOMAIN}, master key disabled`, tx.hash);
    break;
  }
  case "rotate-recorder":
  case "check-1-of-3": {
    const payer = secret("REGISTRY_RECORDER_SECRET");
    const keys = signerKeys();
    let to = opt("to");
    let fresh: Keypair | undefined;
    if (!to) {
      fresh = Keypair.random();
      to = fresh.publicKey();
    }
    const args = [new Address(to).toScVal()];
    if (cmd === "check-1-of-3") {
      const r = await adminInvoke(payer, "set_recorder", args, keys.slice(0, 1), false);
      console.log(r.ok ? "✗ ONE signer was enough: multisig is NOT enforced" : "✓ one signer is refused (as intended)");
      if (r.ok) process.exit(1);
      break;
    }
    if (keys.length < 2) throw new Error("REGISTRY_SIGNER_FILES must list at least 2 signer files");
    console.log(`set_recorder(${to}) signed by ${keys.length} admin signers: ${keys.map((k) => k.publicKey()).join(", ")}`);
    if (!submit) {
      const r = await adminInvoke(payer, "set_recorder", args, keys, false);
      console.log(r.ok ? "simulation ok; pass --submit to send" : `simulation refused: ${r.error}`);
      break;
    }
    guardWrite("rotate recorder");
    if (fresh && IS_MAINNET) throw new Error("on mainnet pass --to with a recorder key you generated and funded");
    if (fresh) {
      // testnet: fund the new recorder so it can pay fees, and make it the recorder in the keys file
      await fetch(`https://friendbot.stellar.org/?addr=${to}`);
    }
    const r = await adminInvoke(payer, "set_recorder", args, keys, true);
    if (!r.ok) throw new Error(r.error);
    if (fresh) {
      const text = readFileSync(KEYS_FILE, "utf8").replace(/^REGISTRY_RECORDER_SECRET=.*$/m, `REGISTRY_RECORDER_SECRET=${fresh.secret()}`);
      writeFileSync(KEYS_FILE, text, { mode: 0o600 });
      appendFileSync(KEYS_FILE, `# previous recorder ${payer.publicKey()} rotated out ${new Date().toISOString()}\n`);
    }
    d.recorder = to;
    saveDeployment(d);
    logTx(d, `rotate recorder -> ${to}`, r.hash!);
    console.log(`  contract recorder now: ${await view(d.contractId!, "recorder")}`);
    break;
  }
  case "upgrade": {
    const payer = secret("REGISTRY_RECORDER_SECRET");
    const keys = signerKeys();
    if (keys.length < 2) throw new Error("REGISTRY_SIGNER_FILES must list at least 2 signer files");
    execFileSync("stellar", ["contract", "build", "--package", "registry"], { cwd: `${ROOT}/contracts`, stdio: "inherit" });
    const wasm = readFileSync(WASM);
    const wasmHash = hash(wasm);
    const before = await view(d.contractId!, "version");
    console.log(`upgrade ${d.contractId} (v${before}) to wasm ${wasmHash.toString("hex")}, signed by ${keys.length} admin signers`);
    if (!submit) {
      console.log("dry run; pass --submit to upload the wasm and upgrade");
      break;
    }
    guardWrite("upgrade registry");
    const upload = await submitSoroban(payer, Operation.uploadContractWasm({ wasm }));
    logTx(d, `upload registry wasm ${wasmHash.toString("hex").slice(0, 12)}`, upload.hash);
    const r = await adminInvoke(payer, "upgrade", [xdr.ScVal.scvBytes(wasmHash)], keys, true);
    if (!r.ok) throw new Error(r.error);
    const after = await view(d.contractId!, "version");
    const live = hash(await server().getContractWasmByContractId(d.contractId!));
    if (!live.equals(wasmHash)) throw new Error(`contract runs ${live.toString("hex")}, expected ${wasmHash.toString("hex")}`);
    d.wasmHash = wasmHash.toString("hex");
    logTx(d, `upgrade registry v${before} -> v${after} (wasm ${d.wasmHash.slice(0, 12)})`, r.hash!);
    break;
  }
  default:
    console.error("usage: governance.ts <admin-multisig|rotate-recorder|check-1-of-3|upgrade> --network testnet|mainnet [--submit]");
    process.exit(2);
}
