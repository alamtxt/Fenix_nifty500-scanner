import fs from "node:fs/promises";
import path from "node:path";

const SYMBOLS_PATH = path.resolve("nifty500.json");
const OUTPUT_PATH = path.resolve("data/scan.json");
const BATCH_SIZE = 25;

function calcEMA(values, period) {
  if (values.length < period) return [];
  const k = 2 / (period + 1);
  const ema = [];
  let sum = 0;
  for (let i = 0; i < period; i++) sum += values[i];
  let prev = sum / period;
  ema.push(prev);
  for (let i = period; i < values.length; i++) {
    prev = values[i] * k + prev * (1 - k);
    ema.push(prev);
  }
  return ema;
}

function calcRSI(closes, period = 14) {
  if (closes.length <= period) return null;
  let gains = 0;
  let losses = 0;
  for (let i = 1; i <= period; i++) {
    const diff = closes[i] - closes[i - 1];
    if (diff >= 0) gains += diff;
    else losses += Math.abs(diff);
  }
  let avgGain = gains / period;
  let avgLoss = losses / period;
  for (let i = period + 1; i < closes.length; i++) {
    const diff = closes[i] - closes[i - 1];
    const gain = diff > 0 ? diff : 0;
    const loss = diff < 0 ? Math.abs(diff) : 0;
    avgGain = (avgGain * (period - 1) + gain) / period;
    avgLoss = (avgLoss * (period - 1) + loss) / period;
  }
  if (avgLoss === 0) return 100;
  const rs = avgGain / avgLoss;
  return Number((100 - 100 / (1 + rs)).toFixed(2));
}

function calcMACD(closes) {
  const ema12 = calcEMA(closes, 12);
  const ema26 = calcEMA(closes, 26);
  if (!ema12.length || !ema26.length) return { macd: null, signal: null, trend: "NEUTRAL" };
  const offset = ema12.length - ema26.length;
  const macdLine = ema26.map((val, idx) => ema12[idx + offset] - val);
  const signalLine = calcEMA(macdLine, 9);
  const lastMacd = macdLine.at(-1);
  const lastSignal = signalLine.at(-1) ?? 0;
  return {
    macd: Number(lastMacd.toFixed(2)),
    signal: Number(lastSignal.toFixed(2)),
    trend: lastMacd >= lastSignal ? "BULLISH" : "BEARISH"
  };
}

async function fetchYahooChart(symbol) {
  const ticker = symbol.endsWith(".NS") ? symbol : `${symbol}.NS`;
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(ticker)}?range=3mo&interval=1d`;
  const res = await fetch(url, {
    headers: { "User-Agent": "Mozilla/5.0 FenixScanner/1.0" }
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${ticker}`);
  const json = await res.json();
  const result = json?.chart?.result?.[0];
  const quote = result?.indicators?.quote?.[0];
  const closes = (quote?.close || []).filter((v) => typeof v === "number" && !Number.isNaN(v));
  const highs = (quote?.high || []).filter((v) => typeof v === "number" && !Number.isNaN(v));
  const volumes = (quote?.volume || []).filter((v) => typeof v === "number" && !Number.isNaN(v));

  if (closes.length < 30) throw new Error(`Insufficient data for ${ticker}`);

  const lastPrice = closes.at(-1);
  const prevClose = closes.at(-2);
  const changePct = prevClose ? Number((((lastPrice - prevClose) / prevClose) * 100).toFixed(2)) : 0;

  const rsi = calcRSI(closes, 14);
  const macd = calcMACD(closes);
  const ema20 = calcEMA(closes, 20).at(-1);
  const ema50 = calcEMA(closes, 50).at(-1);

  const avgVol20 =
    volumes.length >= 21
      ? volumes.slice(-21, -1).reduce((a, b) => a + b, 0) / 20
      : volumes.at(-1) || 1;
  const lastVol = volumes.at(-1) || 0;
  const volRatio = avgVol20 > 0 ? Number((lastVol / avgVol20).toFixed(2)) : 1;

  const high20 = highs.length >= 21 ? Math.max(...highs.slice(-21, -1)) : Math.max(...highs);
  const nearBreakout = lastPrice >= high20 * 0.99;

  let score = 50;
  if (changePct > 0) score += Math.min(15, changePct * 3);
  else score -= Math.min(15, Math.abs(changePct) * 3);
  if (macd.trend === "BULLISH") score += 12;
  else score -= 10;
  if (ema20 && ema50) score += ema20 >= ema50 ? 10 : -8;
  if (volRatio >= 1.5) score += 10;
  if (nearBreakout) score += 8;
  if (rsi !== null && rsi > 75) score -= 5;
  if (rsi !== null && rsi < 28) score += 5;

  score = Math.max(0, Math.min(100, Math.round(score)));

  let signal = "WATCH";
  if (score >= 72) signal = "STRONG_BUY";
  else if (score >= 60) signal = "BUY";
  else if (score <= 32) signal = "STRONG_SELL";
  else if (score <= 42) signal = "SELL";

  return {
    symbol: ticker.replace(".NS", ""),
    ticker,
    ltp: Number(lastPrice.toFixed(2)),
    changePct,
    rsi,
    macd: macd.macd,
    macdTrend: macd.trend,
    aboveEma20: ema20 ? lastPrice >= ema20 : false,
    aboveEma50: ema50 ? lastPrice >= ema50 : false,
    volRatio,
    nearBreakout,
    score,
    signal
  };
}

async function main() {
  const rawSymbols = JSON.parse(await fs.readFile(SYMBOLS_PATH, "utf8"));
  const items = Array.isArray(rawSymbols)
    ? rawSymbols.map((s) => (typeof s === "string" ? { symbol: s, sector: "Nifty 500" } : s))
    : [];

  const results = [];
  const errors = [];

  for (let i = 0; i < items.length; i += BATCH_SIZE) {
    const batch = items.slice(i, i + BATCH_SIZE);
    const settled = await Promise.allSettled(
      batch.map(async (entry) => {
        const data = await fetchYahooChart(entry.symbol);
        return { ...data, sector: entry.sector || "Nifty 500" };
      })
    );
    for (let j = 0; j < settled.length; j++) {
      if (settled[j].status === "fulfilled") {
        results.push(settled[j].value);
      } else {
        errors.push({
          symbol: batch[j].symbol,
          error: settled[j].reason?.message || "Unknown error"
        });
      }
    }
  }

  results.sort((a, b) => b.score - a.score);

  const payload = {
    meta: {
      app: "FENIX PRO ULTIMATE",
      version: "v51",
      developer: "Ashfak Arya",
      universe: "NIFTY 500",
      generatedAtIst: new Date().toLocaleString("en-IN", { timeZone: "Asia/Kolkata" }),
      totalScanned: results.length,
      failedCount: errors.length
    },
    topBullish: results.slice(0, 25),
    breakoutCandidates: results.filter((r) => r.nearBreakout && r.volRatio >= 1.3).slice(0, 25),
    topBearish: [...results].reverse().slice(0, 25),
    stocks: results,
    errors: errors.slice(0, 50)
  };

  await fs.mkdir(path.dirname(OUTPUT_PATH), { recursive: true });
  await fs.writeFile(OUTPUT_PATH, JSON.stringify(payload, null, 2), "utf8");
  console.log(`Scanned ${results.length}/${items.length} stocks successfully.`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
