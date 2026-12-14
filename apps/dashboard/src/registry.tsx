import { useEffect, useState, type ReactNode } from "react";
import { date, money, short } from "./lib";
import { Badge } from "./ui";

/**
 * Live view of the shipment registry (contracts/registry) that app.trumarket.tech
 * writes to. Reads the TruMarket API's public endpoints through /registry-api
 * (a Vite proxy in dev, a Vercel rewrite in production), so there's no CORS and
 * no key here. Shows only what's public on chain, plus aggregate totals.
 */
type Network = "mainnet" | "testnet";

type Metrics = {
  shipments: number;
  exporters: number;
  valueUsd: number;
  outcomes: Record<string, number>;
  scored: number;
  firstRecordedAt: string | null;
  lastRecordedAt: string | null;
  computedAt: string;
} | null;

type Shipment = {
  shipmentId: string;
  recordHash: string;
  recordedAt: string | null;
  outcome: string;
  score: number | null;
  recordTxUrl: string | null;
  outcomeTxUrl: string | null;
};

type ListResponse = { contractId: string | null; contractUrl: string | null; total: number; items: Shipment[] };

const API = "/registry-api";
const VERIFY = "https://app.trumarket.tech/verify?id=";
const PAGE = 25;

const OUTCOME: Record<string, { label: string; tone: "primary" | "accent" | "danger" | "info" }> = {
  Pending: { label: "Open", tone: "info" },
  Repaid: { label: "Repaid", tone: "primary" },
  InsuredLoss: { label: "Insured loss", tone: "accent" },
  Refunded: { label: "Refunded", tone: "accent" },
};

async function getJson<T>(path: string): Promise<T> {
  const r = await fetch(`${API}${path}`, { headers: { Accept: "application/json" } });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return (await r.json()) as T;
}

export function Registry() {
  const [network, setNetwork] = useState<Network>(() =>
    new URLSearchParams(location.hash.split("?")[1] ?? "").get("network") === "testnet" ? "testnet" : "mainnet",
  );
  const [metrics, setMetrics] = useState<Metrics | undefined>(undefined);
  const [list, setList] = useState<ListResponse | undefined>(undefined);
  const [offset, setOffset] = useState(0);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    setOffset(0);
    setMetrics(undefined);
    history.replaceState(null, "", `#/registry?network=${network}`);
  }, [network]);

  useEffect(() => {
    let live = true;
    setErr(null);
    setList(undefined);
    Promise.all([
      metrics === undefined ? getJson<Record<Network, Metrics>>(`/metrics?network=${network}`) : null,
      getJson<ListResponse>(`/shipments?network=${network}&limit=${PAGE}&offset=${offset}`),
    ])
      .then(([m, l]) => {
        if (!live) return;
        if (m) setMetrics(m[network]);
        setList(l);
      })
      .catch((e) => live && setErr(String(e instanceof Error ? e.message : e)));
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [network, offset]);

  const empty = list && list.total === 0;

  return (
    <div className="stack-lg">
      <div className="stack" style={{ gap: 6 }}>
        <div className="row" style={{ justifyContent: "space-between" }}>
          <h1 style={{ margin: 0 }}>Shipment registry</h1>
          <div className="row" role="tablist" aria-label="Network">
            {(["mainnet", "testnet"] as Network[]).map((n) => (
              <button
                key={n}
                role="tab"
                aria-selected={network === n}
                className={`chip ${network === n ? "green" : ""}`}
                style={{ cursor: "pointer", border: 0 }}
                onClick={() => setNetwork(n)}
              >
                {n === "mainnet" ? "Mainnet" : "Testnet (test data)"}
              </button>
            ))}
          </div>
        </div>
        <p className="muted">
          Every completed shipment on app.trumarket.tech is recorded on Stellar: a SHA-256 fingerprint of the shipment record, its
          outcome when the deal closes and an exporter score. Documents and deal details stay private. Each row below is read from the
          registry contract, and anyone can check a shipment on the verify page.
        </p>
        {list?.contractUrl && (
          <p className="small muted" style={{ margin: 0 }}>
            Contract{" "}
            <a href={list.contractUrl} target="_blank" rel="noreferrer">
              <code>{short(list.contractId ?? "", 8)}</code> ↗
            </a>
          </p>
        )}
      </div>

      {err && (
        <div className="card tight">
          <b>Couldn't reach the registry.</b> <span className="muted small">({err}) The API may be offline; try again shortly.</span>
        </div>
      )}

      {metrics !== undefined && !err && (
        <div className="kpis">
          <Kpi v={metrics?.shipments ?? 0} l="Shipments recorded" />
          <Kpi v={metrics?.exporters ?? 0} l="Exporters" />
          <Kpi v={metrics ? money(metrics.valueUsd, 0) : money(0, 0)} l="Goods value (USD)" />
          <Kpi v={metrics?.outcomes?.Repaid ?? 0} l="Repaid" />
          <Kpi v={metrics?.scored ?? 0} l="With exporter score" />
        </div>
      )}

      <div className="card" style={{ padding: 0 }}>
        <div className="scroll">
          <table>
            <thead>
              <tr>
                <th>Shipment</th>
                <th>Recorded</th>
                <th>Outcome</th>
                <th>Exporter score</th>
                <th>Fingerprint (SHA-256)</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {!list && !err && (
                <tr>
                  <td colSpan={6} className="muted small" style={{ padding: 20 }}>Loading from Stellar…</td>
                </tr>
              )}
              {empty && (
                <tr>
                  <td colSpan={6} className="muted small" style={{ padding: 20 }}>
                    {network === "mainnet"
                      ? "No shipments recorded on mainnet yet. They appear here as soon as the first one is written."
                      : "No shipments recorded on testnet."}
                  </td>
                </tr>
              )}
              {list?.items.map((s) => {
                const o = OUTCOME[s.outcome] ?? { label: s.outcome, tone: "info" as const };
                return (
                  <tr key={s.shipmentId}>
                    <td>
                      <code className="small">{s.shipmentId}</code>
                    </td>
                    <td className="small">{s.recordedAt ? date(s.recordedAt) : "–"}</td>
                    <td>
                      <Badge tone={o.tone}>{o.label}</Badge>
                    </td>
                    <td>{s.score == null ? <span className="small muted">Not scored</span> : <b>{s.score}</b>}</td>
                    <td>
                      <code className="tiny" title={s.recordHash}>{short(s.recordHash, 10)}</code>
                    </td>
                    <td className="small" style={{ whiteSpace: "nowrap" }}>
                      {s.recordTxUrl && (
                        <a href={s.recordTxUrl} target="_blank" rel="noreferrer">Tx ↗</a>
                      )}{" "}
                      <a href={`${VERIFY}${encodeURIComponent(s.shipmentId)}`} target="_blank" rel="noreferrer" style={{ marginLeft: 8 }}>
                        Verify →
                      </a>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>

      {list && list.total > PAGE && (
        <div className="row" style={{ justifyContent: "space-between" }}>
          <span className="small muted">
            {offset + 1}–{Math.min(offset + PAGE, list.total)} of {list.total}
          </span>
          <div className="row">
            <button className="chip" style={{ border: 0, cursor: "pointer" }} disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - PAGE))}>
              ← Newer
            </button>
            <button className="chip" style={{ border: 0, cursor: "pointer" }} disabled={offset + PAGE >= list.total} onClick={() => setOffset(offset + PAGE)}>
              Older →
            </button>
          </div>
        </div>
      )}

      {metrics?.computedAt && (
        <p className="tiny muted" style={{ margin: 0 }}>
          Totals count only shipments whose record exists on chain right now. Updated {date(metrics.computedAt)}.
        </p>
      )}
    </div>
  );
}

function Kpi({ v, l }: { v: ReactNode; l: string }) {
  return (
    <div className="kpi">
      <div className="v">{v}</div>
      <div className="l">{l}</div>
    </div>
  );
}
