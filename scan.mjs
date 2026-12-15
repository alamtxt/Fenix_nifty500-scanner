
import fs from "node:fs/promises";
import path from "node:path";

const ROOT = process.cwd();
const SYMBOLS_PATH = path.join(ROOT, "nifty500.json");
const OUTPUT_PATH = path.join(ROOT, "data", "scan.json");
const STATE_PATH = path.join(ROOT, "data", "telegram_state.json");

const OFFICIAL_CSV =
  "https://www.niftyindices.com/IndexConstituent/ind_nifty500list.csv";

const USER_AGENT = "Mozilla/5.0 FENIX-Nifty500-Scanner/2.0";
const BATCH_SIZE = 10;
const REQUEST_DELAY_MS = 250;
const MAX_TELEGRAM_ALERTS = 5;
const ALERT_COOLDOWN_HOURS = 6;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function normalizeSymbol(value) {
  return String(value || "")
    .trim()
    .toUpperCase()
    .replace(/\.NS$/i, "")
    .replace(/[^A-Z0-9&-]/g, "");
}

function parseCSVLine(line) {
  const result = [];
  let value = "";
  let quoted = false;

  for (let i = 0; i < line.length; i++) {
    const char = line[i];

    if (char === '"') {
      if (quoted && line[i + 1] === '"') {
        value += '"';
        i++;
      } else {
        quoted = !quoted;
      }
    } else if (char === "," && !quoted) {
      result.push(value.trim());
      value = "";
    } else {
      value += char;
    }
  }

  result.push(value.trim());
  return result;
}

function parseOfficialCSV(csv) {
  const lines = csv.replace(/^\uFEFF/, "").split(/\r?\n/).filter(Boolean);

  if (lines.length < 400) {
    throw new Error("Official constituent CSV has too few rows");
  }

  const headers = parseCSVLine(lines[0]).map((x) =>
    x.toLowerCase().trim()
  );

  const symbolIndex = headers.findIndex((x) =>
    ["symbol", "security symbol", "tradingsymbol"].includes(x)
  );

  const companyIndex = headers.findIndex((x) =>
    ["company name", "company"].includes(x)
  );

  const sectorIndex = headers.findIndex((x) =>
    ["industry", "sector"].includes(x)
  );

  if (symbolIndex < 0) {
    throw new Error("Symbol column missing in official CSV");
  }

  const map = new Map();

  for (const line of lines.slice(1)) {
    const columns = parseCSVLine(line);
    const symbol = normalizeSymbol(columns[symbolIndex]);

    if (!symbol) continue;

    map.set(symbol, {
      symbol,
      name: companyIndex >= 0 ? columns[companyIndex] : "",
      sector: sectorIndex >= 0 ? columns[sectorIndex] : "Unknown"
    });
  }

  const stocks = [...map.values()].sort((a, b) =>
    a.symbol.localeCompare(b.symbol)
  );

  if (stocks.length < 450 || stocks.length > 550) {
    throw new Error(
      `Official NIFTY 500 validation failed: found ${stocks.length}`
    );
  }

  return stocks;
}

async function loadUniverse() {
  try {
    const response = await fetch(OFFICIAL_CSV, {
      headers: {
        "User-Agent": USER_AGENT,
        Accept: "text/csv,text/plain,*/*",
        Referer: "https://www.niftyindices.com/"
      },
      signal: AbortSignal.timeout(20000)
    });

    if (!response.ok) {
      throw new Error(`Official CSV HTTP ${response.status}`);
    }

    const csv = await response.text();
    const stocks = parseOfficialCSV(csv);

    return {
      stocks,
      source: "OFFICIAL_NIFTY_INDICES_CSV",
      verified: true
    };
  } catch (error) {
    console.error("Official list download failed:", error.message);

    const raw = JSON.parse(
      await fs.readFile(SYMBOLS_PATH, "utf8")
    );

    const list = Array.isArray(raw)
      ? raw
      : Array.isArray(raw.stocks)
        ? raw.stocks
        : [];

    const map = new Map();

    for (const item of list) {
      const entry =
        typeof item === "string"
          ? { symbol: item }
          : item;

      const symbol = normalizeSymbol(entry?.symbol);

      if (symbol) {
        map.set(symbol, {
          symbol,
          name: entry.name || "",
          sector: entry.sector || "Unknown"
        });
      }
    }

    const stocks = [...map.values()];

    if (!stocks.length) {
      throw new Error("No valid stock universe available");
    }

    return {
      stocks,
      source: "LIMITED_JSON_FALLBACK",
      verified: false
    };
  }
}

function calcEMA(values, period) {
  if (values.length < period) return [];

  const multiplier = 2 / (period + 1);
  let sum = 0;

  for (let i = 0; i < period; i++) {
    sum += values[i];
  }

  let previous = sum / period;
  const output = [previous];

  for (let i = period; i < values.length; i++) {
    previous =
      values[i] * multiplier +
      previous * (1 - multiplier);

    output.push(previous);
  }

  return output;
}

function calcRSI(closes, period = 14) {
  if (closes.length <= period) return null;

  let gains = 0;
  let losses = 0;

  for (let i = 1; i <= period; i++) {
    const change = closes[i] - closes[i - 1];

    if (change > 0) gains += change;
    if (change < 0) losses += Math.abs(change);
  }

  let avgGain = gains / period;
  let avgLoss = losses / period;

  for (let i = period + 1; i < closes.length; i++) {
    const change = closes[i] - closes[i - 1];

    const gain = Math.max(change, 0);
    const loss = Math.max(-change, 0);

    avgGain = (avgGain * (period - 1) + gain) / period;
    avgLoss = (avgLoss * (period - 1) + loss) / period;
  }

  if (avgGain === 0 && avgLoss === 0) return 50;
  if (avgLoss === 0) return 100;
  if (avgGain === 0) return 0;

  const rs = avgGain / avgLoss;

  return Number((100 - 100 / (1 + rs)).toFixed(2));
}

function calcMACD(closes) {
  const ema12 = calcEMA(closes, 12);
  const ema26 = calcEMA(closes, 26);

  if (!ema12.length || !ema26.length) {
    return {
      macd: null,
      signal: null,
      trend: "INSUFFICIENT_DATA"
    };
  }

  const offset = ema12.length - ema26.length;

  const line = ema26.map(
    (value, index) => ema12[index + offset] - value
  );

  const signalLine = calcEMA(line, 9);

  if (!signalLine.length) {
    return {
      macd: null,
      signal: null,
      trend: "INSUFFICIENT_DATA"
    };
  }

  const macdValue = line.at(-1);
  const signalValue = signalLine.at(-1);

  return {
    macd: Number(macdValue.toFixed(4)),
    signal: Number(signalValue.toFixed(4)),
    trend:
      macdValue > signalValue
        ? "BULLISH"
        : macdValue < signalValue
          ? "BEARISH"
          : "NEUTRAL"
  };
}

async function fetchYahooChart(symbol) {
  const ticker = `${symbol}.NS`;

  const url =
    `https://query1.finance.yahoo.com/v8/finance/chart/` +
    `${encodeURIComponent(ticker)}?range=3mo&interval=1d`;

  const response = await fetch(url, {
    headers: { "User-Agent": USER_AGENT },
    signal: AbortSignal.timeout(15000)
  });

  if (!response.ok) {
    throw new Error(`Yahoo HTTP ${response.status}`);
  }

  const json = await response.json();
  const result = json?.chart?.result?.[0];

  if (!result) {
    throw new Error(
      json?.chart?.error?.description || "Yahoo returned no chart data"
    );
  }

  const quote = result.indicators?.quote?.[0];
  const timestamps = result.timestamp || [];

  if (!quote) throw new Error("Quote data missing");

  // Keep OHLCV aligned by original candle index.
  const candles = timestamps.map((timestamp, index) => ({
    timestamp,
    close: quote.close?.[index],
    high: quote.high?.[index],
    volume: quote.volume?.[index]
  })).filter((candle) =>
    Number.isFinite(candle.close) &&
    Number.isFinite(candle.high) &&
    Number.isFinite(candle.volume) &&
    candle.close > 0
  );

  if (candles.length < 60) {
    throw new Error(`Insufficient daily candles: ${candles.length}`);
  }

  const closes = candles.map((x) => x.close);
  const highs = candles.map((x) => x.high);
  const volumes = candles.map((x) => x.volume);

  const last = candles.at(-1);
  const previous = candles.at(-2);

  const price = last.close;
  const changePct = previous.close
    ? ((price - previous.close) / previous.close) * 100
    : 0;

  const rsi = calcRSI(closes);
  const macd = calcMACD(closes);
  const ema20 = calcEMA(closes, 20).at(-1);
  const ema50 = calcEMA(closes, 50).at(-1);

  const previousVolumes = volumes.slice(-21, -1);
  const averageVolume = previousVolumes.length
    ? previousVolumes.reduce((a, b) => a + b, 0) /
      previousVolumes.length
    : 0;

  const volumeRatio = averageVolume > 0
    ? last.volume / averageVolume
    : null;

  const previousHighs = highs.slice(-21, -1);
  const high20 = previousHighs.length
    ? Math.max(...previousHighs)
    : null;

  const nearBreakout =
    high20 !== null && price >= high20 * 0.99;

  let score = 50;

  if (changePct > 0) score += Math.min(15, changePct * 3);
  if (changePct < 0) score -= Math.min(15, Math.abs(changePct) * 3);

  if (macd.trend === "BULLISH") score += 12;
  if (macd.trend === "BEARISH") score -= 10;

  if (ema20 && ema50) {
    score += ema20 >= ema50 ? 10 : -8;
  }

  if (volumeRatio !== null && volumeRatio >= 1.5) score += 10;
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
    symbol,
    ticker,
    ltp: Number(price.toFixed(2)),
    changePct: Number(changePct.toFixed(2)),
    rsi,
    macd: macd.macd,
    macdSignal: macd.signal,
    macdTrend: macd.trend,
    ema20: Number(ema20.toFixed(2)),
    ema50: Number(ema50.toFixed(2)),
    aboveEma20: price >= ema20,
    aboveEma50: price >= ema50,
    volumeRatio:
      volumeRatio === null ? null : Number(volumeRatio.toFixed(2)),
    nearBreakout,
    score,
    signal,
    candleTime: new Date(last.timestamp * 1000).toISOString(),
    dataSource: "YAHOO_FINANCE",
    timeframe: "1D"
  };
}

async function readState() {
  try {
    return JSON.parse(await fs.readFile(STATE_PATH, "utf8"));
  } catch {
    return {};
  }
}

async function saveJSON(file, data) {
  await fs.mkdir(path.dirname(file), { recursive: true });

  const temporary = `${file}.tmp`;

  await fs.writeFile(
    temporary,
    JSON.stringify(data, null, 2),
    "utf8"
  );

  await fs.rename(temporary, file);
}

function isAlertEligible(stock) {
  return (
    stock.signal === "STRONG_BUY" ||
    stock.signal === "STRONG_SELL"
  );
}

async function sendTelegram(message) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const chatId = process.env.TELEGRAM_CHAT_ID;

  if (!token || !chatId) {
    return {
      sent: false,
      reason: "TELEGRAM_SECRETS_MISSING"
    };
  }

  const response = await fetch(
    `https://api.telegram.org/bot${token}/sendMessage`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: chatId,
        text: message,
        parse_mode: "HTML",
        disable_web_page_preview: true
      }),
      signal: AbortSignal.timeout(15000)
    }
  );

  const result = await response.json();

  if (!response.ok || result.ok !== true) {
    throw new Error(
      result.description || `Telegram HTTP ${response.status}`
    );
  }

  return { sent: true };
}

function telegramMessage(stock) {
  const direction =
    stock.signal.includes("BUY") ? "BULLISH" : "BEARISH";

  return [
    "<b>FENIX NIFTY 500 — PAPER RESEARCH</b>",
    "",
    `<b>Stock:</b> ${stock.symbol}`,
    `<b>Direction:</b> ${direction}`,
    `<b>Research label:</b> ${stock.signal}`,
    `<b>Reference price:</b> ₹${stock.ltp}`,
    `<b>Daily change:</b> ${stock.changePct}%`,
    `<b>RSI:</b> ${stock.rsi}`,
    `<b>MACD:</b> ${stock.macdTrend}`,
    `<b>Volume ratio:</b> ${stock.volumeRatio ?? "N/A"}`,
    `<b>Research score:</b> ${stock.score}/100`,
    `<b>Timeframe:</b> ${stock.timeframe}`,
    `<b>Candle time:</b> ${stock.candleTime}`,
    "",
    "<i>Score is not a probability. No profit is guaranteed.",
    "Educational paper research only. Not an order instruction.</i>"
  ].join("\n");
}

async function main() {
  const startedAt = new Date();
  const universe = await loadUniverse();

  const results = [];
  const errors = [];

  console.log(
    `Universe loaded: ${universe.stocks.length} | ${universe.source}`
  );

  for (
    let start = 0;
    start < universe.stocks.length;
    start += BATCH_SIZE
  ) {
    const batch = universe.stocks.slice(
      start,
      start + BATCH_SIZE
    );

    const settled = await Promise.allSettled(
      batch.map(async (stock) => {
        const data = await fetchYahooChart(stock.symbol);

        return {
          ...data,
          name: stock.name,
          sector: stock.sector
        };
      })
    );

    settled.forEach((item, index) => {
      const stock = batch[index];

      if (item.status === "fulfilled") {
        results.push(item.value);
      } else {
        errors.push({
          symbol: stock.symbol,
          error: item.reason?.message || "Unknown error"
        });
      }
    });

    console.log(
      `Progress: ${Math.min(start + BATCH_SIZE, universe.stocks.length)}/${universe.stocks.length}`
    );

    await sleep(REQUEST_DELAY_MS);
  }

  results.sort((a, b) => b.score - a.score);

  const bullish = results.filter((x) =>
    ["BUY", "STRONG_BUY"].includes(x.signal)
  );

  const bearish = results
    .filter((x) => ["SELL", "STRONG_SELL"].includes(x.signal))
    .sort((a, b) => a.score - b.score);

  const breakouts = results.filter(
    (x) => x.nearBreakout && x.volumeRatio !== null &&
      x.volumeRatio >= 1.3
  );

  const payload = {
    meta: {
      app: "FENIX NIFTY 500 SCANNER",
      version: "2.0",
      universe: "NIFTY 500",
      universeSource: universe.source,
      universeVerified: universe.verified,
      universeCount: universe.stocks.length,
      generatedAtUTC: startedAt.toISOString(),
      generatedAtIST: startedAt.toLocaleString("en-IN", {
        timeZone: "Asia/Kolkata"
      }),
      timeframe: "1D",
      dataProvider: "Yahoo Finance chart API",
      totalScanned: results.length,
      failedCount: errors.length,
      dataCoveragePct: universe.stocks.length
        ? Number(
            (results.length / universe.stocks.length * 100).toFixed(2)
          )
        : 0,
      note: "Research scores are not probabilities or guarantees."
    },
    summary: {
      bullishCount: bullish.length,
      bearishCount: bearish.length,
      watchCount: results.filter((x) => x.signal === "WATCH").length
    },
    topBullish: bullish.slice(0, 25),
    topBearish: bearish.slice(0, 25),
    breakoutCandidates: breakouts.slice(0, 25),
    stocks: results,
    errors
  };

  await saveJSON(OUTPUT_PATH, payload);

  const state = await readState();
  const now = Date.now();
  const cooldownMs = ALERT_COOLDOWN_HOURS * 60 * 60 * 1000;

  const telegramStatus = {
    configured: Boolean(
      process.env.TELEGRAM_BOT_TOKEN &&
      process.env.TELEGRAM_CHAT_ID
    ),
    attempted: 0,
    sent: 0,
    failed: 0,
    skippedDuplicate: 0,
    skippedUnverifiedUniverse: 0,
    errors: []
  };

  // Never send NIFTY 500-labelled alerts from an unverified fallback list.
  if (!universe.verified) {
    telegramStatus.skippedUnverifiedUniverse = 1;
  } else {
    const candidates = results
      .filter(isAlertEligible)
      .slice(0, MAX_TELEGRAM_ALERTS);

    for (const stock of candidates) {
      const key = `${stock.symbol}:${stock.signal}`;
      const lastSent = Number(state[key] || 0);

      if (now - lastSent < cooldownMs) {
        telegramStatus.skippedDuplicate++;
        continue;
      }

      telegramStatus.attempted++;

      try {
        const result = await sendTelegram(telegramMessage(stock));

        if (result.sent) {
          telegramStatus.sent++;
          state[key] = now;
        } else {
          telegramStatus.errors.push({
            symbol: stock.symbol,
            reason: result.reason
          });
        }
      } catch (error) {
        telegramStatus.failed++;
        telegramStatus.errors.push({
          symbol: stock.symbol,
          reason: error.message
        });
      }

      await sleep(300);
    }
  }

  await saveJSON(STATE_PATH, state);

  payload.telegram = telegramStatus;
  payload.meta.completedAtUTC = new Date().toISOString();

  await saveJSON(OUTPUT_PATH, payload);

  console.log("==================================");
  console.log(`Universe: ${universe.stocks.length}`);
  console.log(`Verified: ${universe.verified}`);
  console.log(`Scanned: ${results.length}`);
  console.log(`Failed: ${errors.length}`);
  console.log(`Telegram sent: ${telegramStatus.sent}`);
  console.log(`Telegram failed: ${telegramStatus.failed}`);
  console.log("==================================");

  if (universe.verified && results.length === 0) {
    throw new Error("Official universe loaded but zero stocks scanned");
  }
}

main().catch((error) => {
  console.error("FENIX SCANNER FAILED:", error);
  process.exit(1);
});
