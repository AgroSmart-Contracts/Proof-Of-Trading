// Testnet-only end-to-end check of a deployed registry: record -> score -> outcome -> verify.
// Uses a throwaway shipment ID (SMOKE-<time>) so it never collides with real records.
//
// Usage: tsx scripts/registry/smoke.ts --network testnet
import { IS_MAINNET, explorer, loadDeployment, logTx, secret } from "./network.js";
import { createHash, randomBytes } from "node:crypto";
import { nativeToScVal, xdr } from "@stellar/stellar-sdk";
import { invoke, view } from "@pot/core";

if (IS_MAINNET) {
  console.error("✗ smoke.ts writes a fake record; it never runs on mainnet");
  process.exit(2);
}
const d = loadDeployment();
if (!d.contractId) throw new Error("deploy first");
const recorder = secret("REGISTRY_RECORDER_SECRET");

const id = `SMOKE-${Date.now()}`;
const h = createHash("sha256").update(randomBytes(32)).digest();
const wrong = createHash("sha256").update(h).digest();
const s = (v: string) => nativeToScVal(v, { type: "string" });
const b = (v: Buffer) => xdr.ScVal.scvBytes(v);
const outcome = (name: string) => xdr.ScVal.scvVec([xdr.ScVal.scvSymbol(name)]);

console.log(`contract ${explorer.contract(d.contractId)}\nshipment ${id}\nhash     ${h.toString("hex")}`);
logTx(d, `smoke record ${id}`, (await invoke(recorder, d.contractId, "record", [s(id), b(h)])).hash);
logTx(d, `smoke set_score ${id}`, (await invoke(recorder, d.contractId, "set_score", [s(id), nativeToScVal(87, { type: "u32" })])).hash);
logTx(d, `smoke set_outcome ${id}`, (await invoke(recorder, d.contractId, "set_outcome", [s(id), outcome("Repaid")])).hash);

const rec = (await view(d.contractId, "get_record", [s(id)])) as Record<string, unknown>;
const ok = await view(d.contractId, "verify", [s(id), b(h)]);
const bad = await view(d.contractId, "verify", [s(id), b(wrong)]);
const dup = await invoke(recorder, d.contractId, "record", [s(id), b(wrong)]).then(() => "accepted", () => "refused");

const checks: [string, boolean][] = [
  ["stored hash matches", Buffer.from(rec.record_hash as Uint8Array).equals(h)],
  ["outcome is Repaid", JSON.stringify(rec.outcome) === JSON.stringify(["Repaid"])],
  ["score is 87", rec.score === 87],
  ["verify(correct hash) = true", ok === true],
  ["verify(wrong hash) = false", bad === false],
  ["second record for same ID refused", dup === "refused"],
];
for (const [name, pass] of checks) console.log(`${pass ? "✓" : "✗"} ${name}`);
if (checks.some(([, p]) => !p)) process.exit(1);
