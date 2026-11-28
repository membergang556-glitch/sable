const BASE = (import.meta as any).env?.VITE_API_URL ?? "/api";

export const CHECK_LABELS = [
  "Wallet age",
  "Open token approvals",
  "Dead token accounts",
  "Recent activity",
  "SOL at rest",
] as const;

export type RowStatus = "green" | "amber" | "red";
export type ScoreRow = { label: string; status: RowStatus };
export type ScoreResult = { score: number; band: string; rows: ScoreRow[] };

type RawMetrics = {
  ageDays: number;      // -1 means no transaction history
  sigs7d: number;
  tokenAccounts: number;
  deadAccounts: number;
  approvals: number;
  sol: number;
};

function computeScore(raw: RawMetrics): ScoreResult {
  const hasHistory = raw.ageDays >= 0;
  const ageDays = hasHistory ? raw.ageDays : Infinity;
  const { sigs7d: recentSigs, deadAccounts: deadCount, approvals: delegateCount, sol } = raw;

  let score = 100;

  if (hasHistory) score -= 4;

  if (hasHistory) {
    if (ageDays < 30) score -= 12;
    else if (ageDays < 180) score -= 8;
    else if (ageDays < 365) score -= 5;
    else if (ageDays > 730) score -= 3;
  }

  score -= Math.min(delegateCount * 6, 24);
  score -= Math.min(deadCount, 20);
  score -= Math.min(Math.floor(recentSigs / 4), 12);

  if (sol > 5) score -= 12;
  else if (sol > 1) score -= 8;
  else if (sol > 0.1) score -= 4;

  score = Math.max(8, Math.min(96, score));

  const rows: ScoreRow[] = [
    {
      label: "Wallet age",
      status: !hasHistory ? "green"
        : ageDays < 180 ? "red"
        : ageDays < 365 ? "amber"
        : ageDays > 730 ? "amber"
        : "green",
    },
    {
      label: "Open token approvals",
      status: delegateCount === 0 ? "green" : delegateCount <= 1 ? "amber" : "red",
    },
    {
      label: "Dead token accounts",
      status: deadCount === 0 ? "green" : deadCount <= 5 ? "amber" : "red",
    },
    {
      label: "Recent activity",
      status: recentSigs < 4 ? "green" : recentSigs < 16 ? "amber" : "red",
    },
    {
      label: "SOL at rest",
      status: sol <= 0.1 ? "green" : sol <= 1 ? "amber" : "red",
    },
  ];

  const band = score <= 39 ? "Exposed" : score <= 69 ? "Tired" : "Clean";
  return { score, band, rows };
}

export async function scoreWallet(owner: string): Promise<ScoreResult> {
  const ac = new AbortController();
  const tid = setTimeout(() => ac.abort(), 10000);
  try {
    const r = await fetch(BASE + "/score", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ address: owner }),
      signal: ac.signal,
    });
    if (!r.ok) {
      const body = await r.text().catch(() => "");
      throw new Error(body || `HTTP ${r.status}`);
    }
    const raw: RawMetrics = await r.json();
    return computeScore(raw);
  } finally {
    clearTimeout(tid);
  }
}
