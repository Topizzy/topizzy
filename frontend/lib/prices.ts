// Shared USDC → local-currency pricing used by /api/prices (display) and
// /api/orders (charging), so both apply the same rate and spread.

// Per-currency FX spreads applied on top of the live Coinbase market rate.
// User sees fewer local units per USDC; the difference is Topizzy revenue.
//
// Why different spreads?
//   KES: AT billing rate ≈ market rate. 0.5% covers operating margin. Competitive
//        vs Coinbase (0.5–1.5%), M-PESA GlobalPay (2–3%), Remitly (1.5–4%).
//   UGX: AT bills at 3,603 UGX/$1 vs market ~3,800 — 5.2% gap. 3% AT discount
//        does not cover this. 6% spread bridges the gap and keeps us profitable
//        across normal transaction sizes (< UGX 50,000).
//   ZAR: AT bills at 16.13 ZAR/$1 vs market ~18.5 — 12.8% gap. A viable spread
//        would be ~13%+, which is not competitive. ZAR is suspended (see below).
//
// Default spread for any unlisted currency falls back to KES spread.
// All values are configurable via env vars without a redeploy. Read at call
// time so tests (and env changes) take effect without re-importing.
export function getSpread(currency: string): number {
  const spreads: Record<string, string | undefined> = {
    KES: process.env.PRICE_SPREAD_KES ?? process.env.PRICE_SPREAD ?? '0.005',
    UGX: process.env.PRICE_SPREAD_UGX ?? '0.060',
    ZAR: process.env.PRICE_SPREAD_ZAR ?? '0.005', // effectively suspended via UI cap
  };
  return Number(spreads[currency] ?? process.env.PRICE_SPREAD ?? '0.005');
}

// Fetch the live Coinbase USDC rate for `currency` with the spread applied.
// Returns null (never throws) when Coinbase is unreachable or lacks the rate.
export async function fetchLiveUsdcPrice(currency: string): Promise<number | null> {
  try {
    const response = await fetch('https://api.coinbase.com/v2/exchange-rates?currency=USDC', {
      signal: AbortSignal.timeout(5000),
      headers: { Accept: 'application/json' },
    });
    if (!response.ok) return null;
    const data = await response.json();
    const rate = data.data?.rates?.[currency];
    if (!rate) return null;
    const marketRate = Number.parseFloat(rate);
    return Number.parseFloat((marketRate * (1 - getSpread(currency))).toFixed(2));
  } catch (err) {
    console.warn('Coinbase fetch failed:', err);
    return null;
  }
}
