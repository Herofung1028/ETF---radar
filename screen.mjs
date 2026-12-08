// 收息 ETF 雷達：增量抓取及分析引擎（v2）
// 用法：
//   node screen.mjs [--market=HK|US|all]   用 Yahoo 真實數據（在 GitHub Actions 運行）
//   node screen.mjs --mock                 用模擬數據（只測試程式能否跑通）
//   node screen.mjs --selftest             用已知答案的數據檢查計算是否正確
// 輸入：etfs.json（設定＋固定名單）、universe.json（discover.mjs 產生，可沒有）
// 輸出：data/report.json（網站讀取）、summary.md（運行頁面顯示）、data/cache/（歷史數據緩存）
// 只是資料整理，不是投資建議。

import { readFileSync, writeFileSync, mkdirSync, existsSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const DAY = 86400;
const YEAR = 365.25 * DAY;
const ROOT = new URL('./', import.meta.url);
const argv = process.argv.slice(2);
const flag = (n) => argv.includes('--' + n);
const opt = (n, d) => (argv.find((a) => a.startsWith(`--${n}=`)) ?? `--${n}=${d}`).split('=')[1];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// 請求方式照足強積金雷達 update.mjs 的 fetchYahoo（同一個 UA、Accept 標頭、用 range= 而不是 period1/period2），因為它在 GitHub 上一直抓得到
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const HEADERS = { 'User-Agent': UA, Accept: 'application/json' };
const EVENTS = '&events=div%2Csplits';

// ---------- 抓數據（限流、退避） ----------

let consecutive429 = 0;
async function yget(path, tries = 4) {
  let wait = 2000;
  let status = 0;
  for (let i = 0; i < tries; i++) {
    await sleep(300 + Math.random() * 500);
    let res;
    try {
      res = await fetch(`https://query${(i % 2) + 1}.finance.yahoo.com${path}`, { headers: HEADERS, signal: AbortSignal.timeout(30000) });
    } catch (e) {
      status = -1;
      await sleep(wait);
      wait *= 2;
      continue;
    }
    status = res.status;
    if (res.status === 429 || res.status >= 500) {
      consecutive429++;
      await sleep(wait + Math.random() * 1000);
      wait *= 2; // 指數退避
      continue;
    }
    consecutive429 = 0;
    if (!res.ok) throw Object.assign(new Error('HTTP ' + res.status), { status: res.status });
    return res.json();
  }
  throw Object.assign(new Error(status === -1 ? '連線失敗' : 'HTTP ' + status), { status: status === -1 ? -1 : 429 });
}

// 把 Yahoo 回應轉成「按交易所當地日期」為鍵的數據，避免同一日出現兩筆
function parseChart(j) {
  const r = j?.chart?.result?.[0];
  if (!r) return null;
  const off = r.meta?.gmtoffset ?? 0;
  const key = (t) => Math.floor((t + off) / DAY) * DAY;
  const prices = new Map();
  const divs = new Map();
  const ts = r.timestamp ?? [];
  const close = r.indicators?.quote?.[0]?.close ?? [];
  for (let i = 0; i < ts.length; i++) if (close[i] != null && close[i] > 0) prices.set(key(ts[i]), close[i]);
  for (const d of Object.values(r.events?.dividends ?? {})) if (d.amount > 0) divs.set(key(d.date), d.amount);
  return { currency: r.meta?.currency ?? null, granularity: r.meta?.dataGranularity ?? null, prices, divs, splits: Object.keys(r.events?.splits ?? {}).length };
}

async function fetchRange(symbol, range, tries) {
  const j = await yget(`/v8/finance/chart/${encodeURIComponent(symbol)}?range=${range}&interval=1d&includePrePost=false${EVENTS}`, tries);
  const r = parseChart(j);
  if (r && r.granularity && r.granularity !== '1d') throw Object.assign(new Error(`Yahoo 回傳的不是日線（${r.granularity}）`), { status: 0 });
  return r;
}

// 開始前先用 SPY 試幾種請求，確定 Yahoo 肯回應，並決定「完整歷史」用哪個範圍
let FULL_RANGE = 'max'; // 'max'｜'10y+max'（近 10 年日線＋更早的月線）｜'10y'
async function probe() {
  const lines = [];
  const tryOne = async (label, path) => {
    try {
      const j = await yget(path, 2);
      const r = parseChart(j);
      const ok = r && r.prices.size > 0;
      lines.push(`${ok ? '✔' : '✘'} ${label}：${ok ? `${r.prices.size} 日、派息 ${r.divs.size} 次、${r.granularity}` : '沒有數據'}`);
      return ok ? r : null;
    } catch (e) {
      lines.push(`✘ ${label}：${e.message}`);
      return null;
    }
  };
  const base = '/v8/finance/chart/SPY?interval=1d&includePrePost=false';
  const a = await tryOne('基本請求（與強積金雷達相同）', `${base}&range=5d`);
  const b = await tryOne('加上派息紀錄', `${base}&range=1y${EVENTS}`);
  const c = await tryOne('完整歷史 max', `${base}&range=max${EVENTS}`);
  let d = null;
  if (!c || c.granularity !== '1d') d = await tryOne('10 年歷史', `${base}&range=10y${EVENTS}`);
  let fatal = null;
  if (!a) fatal = 'Yahoo 連基本請求都拒絕（GitHub 伺服器被限流）。今次不更新，保留上次結果。';
  else if (!b || b.divs.size === 0) fatal = 'Yahoo 肯給價格，但加上派息紀錄就失敗。沒有派息數據不能計息率，今次不更新。';
  else if (c && c.granularity === '1d' && c.prices.size > 2600) FULL_RANGE = 'max';
  else if (d) FULL_RANGE = c ? '10y+max' : '10y';
  else fatal = 'Yahoo 不肯給長期歷史數據，今次不更新。';
  if (!fatal) lines.push(`→ 完整歷史用 ${FULL_RANGE === '10y+max' ? '近 10 年日線＋更早的月線' : 'range=' + FULL_RANGE}`);
  return { lines, fatal };
}

async function fetchFull(symbol, now) {
  const empty = { currency: null, prices: new Map(), divs: new Map(), splits: 0 };
  if (FULL_RANGE === 'max') return (await fetchRange(symbol, 'max')) ?? empty;
  const daily = await fetchRange(symbol, '10y');
  if (!daily || !daily.prices.size) return daily ?? empty;
  const firstDaily = Math.min(...daily.prices.keys());
  // 日線已到 10 年上限，代表上市超過 10 年：再取月線補回更早的歷史（只影響「上市至今」及最大跌幅）
  if (FULL_RANGE === '10y+max' && now - firstDaily > 9.7 * YEAR) {
    try {
      const m = parseChart(await yget(`/v8/finance/chart/${encodeURIComponent(symbol)}?range=max&interval=1d&includePrePost=false${EVENTS}`));
      if (m) {
        for (const [t, c] of m.prices) if (t + 35 * DAY < firstDaily) daily.prices.set(t, c);
        for (const [t, a] of m.divs) if (t < firstDaily) daily.divs.set(t, a);
      }
    } catch (e) {
      if (e.status === 429) throw e;
    }
  }
  return daily;
}

const toArr = (m) => [...m].sort((a, b) => a[0] - b[0]);

// 增量合併。回傳 null 代表緩存與新數據對不上（例如拆股後歷史價被調整），要整段重抓
export function mergeIncremental(cache, inc) {
  if (inc.splits > 0) return null;
  const old = new Map(cache.prices);
  const lastOld = cache.prices.length ? cache.prices[cache.prices.length - 1][0] : 0;
  for (const [t, c] of inc.prices) {
    if (t >= lastOld) continue; // 最後一日可能是未收市的價，不用來比對
    const o = old.get(t);
    if (o != null && Math.abs(c / o - 1) > 0.005) return null;
  }
  const prices = new Map(cache.prices);
  const divs = new Map(cache.divs);
  for (const [t, c] of inc.prices) prices.set(t, c);
  for (const [t, a] of inc.divs) divs.set(t, a);
  return { currency: inc.currency ?? cache.currency, prices: toArr(prices), divs: toArr(divs) };
}

const cachePath = (s) => new URL(`./data/cache/${s.replace(/[^A-Za-z0-9.\-]/g, '_')}.json`, ROOT);
function readCache(symbol) {
  try {
    const c = JSON.parse(readFileSync(cachePath(symbol), 'utf8'));
    return c.v === 2 && c.prices?.length ? c : null;
  } catch {
    return null;
  }
}

async function updateSymbol(symbol, now) {
  const cache = readCache(symbol);
  let data = null;
  let how = '完整';
  if (cache && cache.range === FULL_RANGE) {
    const last = cache.prices[cache.prices.length - 1][0];
    const gap = (now - last) / DAY + 10; // 多取 10 日重疊，用來核對歷史價有沒有被調整
    const range = gap <= 25 ? '1mo' : gap <= 80 ? '3mo' : gap <= 170 ? '6mo' : gap <= 350 ? '1y' : null;
    if (range) {
      const inc = await fetchRange(symbol, range);
      if (inc) data = mergeIncremental(cache, inc);
    }
    how = data ? '增量' : '重抓';
  }
  if (!data) {
    const full = await fetchFull(symbol, now);
    data = { currency: full.currency, prices: toArr(full.prices), divs: toArr(full.divs) };
  }
  if (data.prices.length) writeFileSync(cachePath(symbol), JSON.stringify({ v: 2, symbol, updated: now, range: FULL_RANGE, ...data }));
  return { ...data, how };
}

async function pool(items, n, fn) {
  let i = 0;
  await Promise.all(
    Array.from({ length: n }, async () => {
      while (i < items.length) {
        const it = items[i++];
        await fn(it);
      }
    })
  );
}

// 模擬數據：只為測試程式流程，數字沒有意義
function mockData(symbol, nowSec) {
  let seed = [...symbol].reduce((s, ch) => s * 31 + ch.charCodeAt(0), 7) >>> 0;
  const rnd = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32);
  const years = 1 + Math.floor(rnd() * 9);
  const drift = (rnd() - 0.45) * 0.0006;
  const yld = 0.03 + rnd() * 0.1;
  const freq = rnd();
  const prices = [];
  const divs = [];
  let c = 20 + rnd() * 80;
  let lastMonth = -1;
  const end = Math.floor(nowSec / DAY) * DAY;
  for (let t = end - Math.floor(years * 365.25) * DAY; t <= end; t += DAY) {
    const d = new Date(t * 1000);
    if (d.getUTCDay() === 0 || d.getUTCDay() === 6) continue;
    c *= 1 + drift + (rnd() - 0.5) * 0.02;
    prices.push([t, c]);
    const m = d.getUTCMonth();
    if (m !== lastMonth) {
      lastMonth = m;
      if (freq > 0.3) divs.push([t, ((c * yld) / 12) * (0.8 + rnd() * 0.4)]);
      else if (m % 3 === 0) divs.push([t, (c * yld) / 4]);
    }
  }
  return { currency: symbol.endsWith('.HK') ? 'HKD' : 'USD', prices, divs, how: '模擬' };
}

// ---------- 數據清理（回測 momentum.mjs 亦用這兩個函數） ----------

// 去掉壞價：價格突然偏離 25% 以上，而 10 個交易日內回到原水平（8% 內），中間幾日都當錯價刪除
export function cleanTicks(p) {
  if (p.length < 3) return Object.assign([...p], { removed: 0 });
  const out = [p[0]];
  let removed = 0;
  for (let i = 1; i < p.length; ) {
    const a = out[out.length - 1][1];
    if (Math.abs(p[i][1] / a - 1) > 0.25) {
      let j = -1;
      for (let k = i + 1; k < Math.min(p.length, i + 11); k++) if (Math.abs(p[k][1] / a - 1) < 0.08) { j = k; break; }
      if (j > 0) { removed += j - i; i = j; continue; }
    }
    out.push(p[i]);
    i++;
  }
  return Object.assign(out, { removed });
}

// 一日升 150% 以上或跌 60% 以上而沒有回復：多數是未調整的合併／拆細，只用之後的數據
export function cutBreaks(p) {
  let cut = 0;
  for (let i = 1; i < p.length; i++) { const r = p[i][1] / p[i - 1][1]; if (r > 2.5 || r < 0.4) cut = i; }
  return { p: cut ? p.slice(cut) : p, cutAt: cut ? p[cut][0] : null };
}

// 只清理最後一段連續日線（更早的月線不動）；回傳清理後的價格及處理紀錄
export function cleanPrices(raw) {
  let s = 0;
  for (let i = 1; i < raw.length; i++) if (raw[i][0] - raw[i - 1][0] > 10 * DAY) s = i;
  const cl = cleanTicks(raw.slice(s));
  const br = cutBreaks(cl);
  const issues = [];
  if (cl.removed) issues.push(`刪除 ${cl.removed} 日錯價`);
  if (br.cutAt) issues.push(`${new Date(br.cutAt * 1000).toISOString().slice(0, 10)} 前價格斷層，之前的數據不用`);
  return { prices: br.cutAt ? br.p : [...raw.slice(0, s), ...br.p], issues };
}

// ---------- 計算 ----------

// 該日或之後第一個收市價的位置；歷史不夠長則回傳 -1
function idxAt(prices, t) {
  if (!prices.length || prices[0].t > t + 10 * DAY) return -1;
  let lo = 0;
  let hi = prices.length - 1;
  if (prices[hi].t < t) return -1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (prices[mid].t >= t) hi = mid;
    else lo = mid + 1;
  }
  return lo;
}

function annualise(change, years) {
  if (change == null || years <= 0 || 1 + change <= 0) return null;
  return Math.pow(1 + change, 1 / years) - 1;
}

function periodStats(prices, divs, fromT, wht) {
  const i0 = idxAt(prices, fromT);
  if (i0 < 0) return null;
  const p0 = prices[i0];
  const last = prices[prices.length - 1];
  const years = (last.t - p0.t) / YEAR;
  if (years <= 0) return null;
  let divSum = 0;
  let shares = 1; // 股息再投資（稅前）
  let sharesNet = 1; // 股息再投資（稅後）
  for (const d of divs) {
    if (d.t <= p0.t || d.t > last.t) continue;
    divSum += d.amt;
    const i = idxAt(prices, d.t);
    const px = i >= 0 ? prices[i].c : last.c;
    shares *= 1 + d.amt / px;
    sharesNet *= 1 + (d.amt * (1 - wht)) / px;
  }
  const priceChange = last.c / p0.c - 1;
  return {
    years,
    priceChange,
    priceChangePerYear: annualise(priceChange, years),
    totalReturn: (last.c - p0.c + divSum) / p0.c, // 派息不再投資
    totalReturnNet: (last.c - p0.c + divSum * (1 - wht)) / p0.c, // 派息不再投資，扣預扣稅
    dripCagr: annualise((shares * last.c) / p0.c - 1, years), // 股息再投資的每年複合回報
    dripCagrNet: annualise((sharesNet * last.c) / p0.c - 1, years),
  };
}

function maxDrawdown(prices) {
  let peak = -Infinity;
  let mdd = 0;
  for (const p of prices) {
    if (p.c > peak) peak = p.c;
    const dd = p.c / peak - 1;
    if (dd < mdd) mdd = dd;
  }
  return mdd;
}

// 短線表現：最新收市價對比 n 個交易日之前；trNet 加回期間的稅後派息
function shortPerf(prices, divs, n, wht) {
  if (prices.length <= n) return null;
  const last = prices[prices.length - 1];
  const base = prices[prices.length - 1 - n];
  if (last.t - base.t > (n * 2 + 6) * DAY) return null; // 中間缺數據太多
  let d = 0;
  for (const x of divs) if (x.t > base.t && x.t <= last.t) d += x.amt;
  return { px: last.c / base.c - 1, trNet: (last.c - base.c + d * (1 - wht)) / base.c };
}

// 每年波幅：近 3 年日線回報的標準差 × √252
function annualVol(prices) {
  const last = prices[prices.length - 1];
  const rets = [];
  for (let i = prices.length - 1; i > 0 && prices[i].t > last.t - 3 * YEAR; i--) {
    if (prices[i].t - prices[i - 1].t > 6 * DAY) continue;
    rets.push(Math.log(prices[i].c / prices[i - 1].c));
  }
  if (rets.length < 60) return null;
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  return Math.sqrt(rets.reduce((a, b) => a + (b - mean) ** 2, 0) / rets.length) * Math.sqrt(252);
}

// 風險 1（低）至 5（高）：最大跌幅及每年波幅各自分級，取較高的一級
export function riskLevel(mdd, vol, cfg) {
  const lv = (x, th) => (x == null ? 0 : 1 + th.filter((t) => x > t).length);
  const r = Math.max(lv(mdd == null ? null : Math.abs(mdd), cfg.mdd), lv(vol, cfg.vol));
  return r || null;
}

// 紅線：回傳觸發的原因（空陣列＝健康）。固定名單、基準、現金類不適用
export function redLines(r, settings) {
  if (r.group !== 'universe' || r.lastPrice == null) return [];
  const th = settings.thresholds;
  const rl = settings.redLines;
  const out = [];
  const eroding = r.sinceInception.priceChangePerYear < th.maxPriceDeclinePerYear || (r.y3 && r.y3.priceChangePerYear < th.maxPriceDeclinePerYear);
  if (eroding) out.push('股價長期下跌（賺息蝕價）');
  if (r.kind === 'stock' && r.y1 && r.y1.priceChange < rl.crash1y && r.y1.totalReturnNet < 0) out.push('近 1 年股價急跌');
  if (r.ttmDividendChange != null && r.ttmDividendChange < th.maxTtmDividendCut) out.push('派息大減');
  if (r.kind === 'etf' && r.market === 'US' && r.aum != null && r.aum < rl.minAumUSD) out.push('規模萎縮');
  return out;
}

// 新陳代謝狀態：個股要連續兩個不同交易日的數據都觸發紅線才淘汰（避免單日數據出錯誤殺）；ETF 連續多日未改善才淘汰
// 回傳 { hidden:Set（未淘汰但不顯示的個股）, evicted:Set（今次或之前已淘汰） }
export function updateState(state, results, settings, today) {
  const rl = settings.redLines;
  const items = (state.items ??= {});
  const hidden = new Set();
  const evicted = new Set();
  const days = (a, b) => (Date.parse(a) - Date.parse(b)) / 86400000;
  for (const r of results) {
    if (r.group !== 'universe') continue;
    const it = items[r.symbol];
    if (it?.evictedAt) {
      evicted.add(r.symbol);
      continue;
    }
    const red = r.red ?? [];
    if (!red.length) {
      if (it) delete items[r.symbol];
      continue;
    }
    const cur = (items[r.symbol] ??= { name: r.name, kind: r.kind, market: r.market, redSince: today, runs: 0, lastAsOf: null });
    cur.reasons = red;
    cur.name = r.name;
    if (cur.lastAsOf !== r.asOf) {
      cur.runs++;
      cur.lastAsOf = r.asOf;
    }
    const out = r.kind === 'stock' ? cur.runs >= rl.stockRuns : days(today, cur.redSince) >= rl.etfGraceDays;
    if (out) {
      cur.evictedAt = today;
      evicted.add(r.symbol);
    } else if (r.kind === 'stock') hidden.add(r.symbol);
  }
  // 清理很久以前的淘汰紀錄（之後可重新納入）
  for (const [sym, it] of Object.entries(items)) if (it.evictedAt && days(today, it.evictedAt) > settings.discover.reentryDays) delete items[sym];
  return { hidden, evicted };
}

export function buyCostPct(market, lastPrice, settings, kind = 'etf') {
  const f = settings.fees[market];
  const amtHKD = settings.tradeAmountHKD;
  if (market === 'US') {
    const shares = Math.max(1, Math.floor(amtHKD / settings.usdHkd / lastPrice));
    const fee = Math.max(f.commissionMin, f.commissionPerShare * shares) + Math.max(f.platformMin, f.platformPerShare * shares);
    return fee / (shares * lastPrice);
  }
  const stamp = kind === 'stock' ? (f.stampDutyStock ?? 0) * amtHKD : 0; // 港股股票要交印花稅，ETF 豁免
  const fee = Math.max(f.commissionMin, f.commissionRate * amtHKD) + f.platformPerOrder + f.leviesRate * amtHKD + stamp;
  return fee / amtHKD;
}

function frequencyTag(n, years) {
  if (n === 0) return '不派息';
  if (n >= 11) return '月派';
  if (years < 1) return '派息次數待定';
  if (n >= 3 && n <= 5) return '季派';
  if (n === 2) return '半年派';
  if (n === 1) return '年派';
  return '不定期派';
}

// etf：{symbol, market, name, group, wht, aum, ...}　raw：{currency, prices:[[t,c]], divs:[[t,amt]]}
export function analyse(etf, raw, settings, nowSec) {
  const th = settings.thresholds;
  const out = { symbol: etf.symbol, market: etf.market, kind: etf.kind ?? 'etf', name: etf.name, type: etf.type ?? null, group: etf.group ?? 'universe', benchmark: etf.benchmark ?? null, note: etf.note ?? null, currency: raw?.currency ?? null, aum: etf.aum ?? null, tags: [] };
  const cleaned = cleanPrices((raw?.prices ?? []).filter(([, c]) => c > 0));
  const prices = cleaned.prices.map(([t, c]) => ({ t, c }));
  if (prices.length < 20) return { ...out, tags: ['數據不足'] };

  // 派息貨幣與報價貨幣不同時，按設定的匯率換算（Yahoo 不提供派息貨幣，只能手動在 etfs.json 的 divFx 指定）
  const fx = settings.divFx?.[etf.symbol] ?? 1;
  const divs = (raw.divs ?? []).filter(([t]) => t > prices[0].t - 400 * DAY).map(([t, amt]) => ({ t, amt: amt * fx }));
  const tags = [];
  const first = prices[0];
  const last = prices[prices.length - 1];
  const wht = etf.wht ?? (etf.market === 'US' ? 0.3 : 0);
  const iso = (t) => new Date(t * 1000).toISOString().slice(0, 10);
  out.asOf = iso(last.t);
  out.firstDate = iso(first.t);
  out.years = (last.t - first.t) / YEAR;
  out.lastPrice = last.c;
  out.wht = wht;

  // 息率
  const ttm = divs.filter((d) => d.t > last.t - YEAR);
  const prev = divs.filter((d) => d.t > last.t - 2 * YEAR && d.t <= last.t - YEAR);
  out.paymentsIn12m = ttm.length;
  out.ttmDividend = ttm.reduce((s, d) => s + d.amt, 0);
  out.yield = out.ttmDividend / last.c;
  out.netYield = out.yield * (1 - wht);
  // 美國國債類：利息部分可能獲券商退回預扣稅（未核實），另外計一個數
  const qii = etf.market === 'US' && (settings.qii?.symbols ?? []).includes(etf.symbol);
  out.netYieldQii = qii ? out.yield * (1 - settings.qii.wht) : null;
  out.buyCostPct = buyCostPct(etf.market, last.c, settings, out.kind);

  // 派息穩定度
  const prevSum = prev.reduce((s, d) => s + d.amt, 0);
  out.ttmDividendChange = out.years >= 2 && prevSum > 0 ? out.ttmDividend / prevSum - 1 : null;
  if (ttm.length >= 2) {
    const mean = out.ttmDividend / ttm.length;
    out.dividendVariation = Math.sqrt(ttm.reduce((s, d) => s + (d.amt - mean) ** 2, 0) / ttm.length) / mean; // 變異系數，愈低愈穩定
  } else out.dividendVariation = null;
  const recent = divs.filter((d) => d.t > last.t - 3 * YEAR);
  let worst = 0;
  for (let i = 1; i < recent.length; i++) worst = Math.min(worst, recent[i].amt / recent[i - 1].amt - 1);
  out.worstSingleCut = recent.length >= 2 ? worst : null;

  // 股價（本金）及總回報
  out.sinceInception = periodStats(prices, divs, first.t, wht);
  for (const n of [1, 3, 5]) out['y' + n] = periodStats(prices, divs, last.t - n * YEAR, wht);
  out.maxDrawdown = maxDrawdown(prices);
  out.d1 = shortPerf(prices, divs, 1, wht);
  out.w1 = shortPerf(prices, divs, 5, wht);
  out.m1 = shortPerf(prices, divs, 21, wht);
  out.vol = annualVol(prices);
  out.risk = riskLevel(out.maxDrawdown, out.vol, settings.risk);

  if (out.group === 'benchmark') tags.push('基準');
  if (out.group === 'cash') {
    // 現金類（貨幣市場 ETF）：多數不派息，收益反映在股價，所以用「近 1 年股價升幅＋派息」當息率
    tags.push('現金類');
    out.yield = out.y1 ? out.y1.totalReturn : null;
    out.netYield = out.y1 ? out.y1.totalReturnNet : null;
  } else tags.push(frequencyTag(out.paymentsIn12m, out.years));

  // 標籤
  const stale = nowSec != null && nowSec - last.t > 10 * DAY;
  if (stale) tags.push('數據過期');
  const suspicious = out.yield != null && out.yield > 0.4;
  if (suspicious) tags.push('數據可疑');
  if (etf.leveraged) tags.push('槓桿/反向');
  const short = out.years < th.minYears;
  if (short) tags.push('紀錄不足');
  const eroding = out.sinceInception.priceChangePerYear < th.maxPriceDeclinePerYear || (out.y3 && out.y3.priceChangePerYear < th.maxPriceDeclinePerYear);
  if (eroding && out.paymentsIn12m > 0) tags.push('賺息蝕價警告');
  const cut = out.ttmDividendChange != null && out.ttmDividendChange < th.maxTtmDividendCut;
  if (cut) tags.push('派息大減警告');
  const minAum = etf.market === 'US' ? th.minAumUSD : th.minAumHKD;
  const small = out.aum != null && out.aum < minAum;
  if (small) tags.push('規模不足');
  if (out.aum == null) tags.push('規模未知');
  if (qii) tags.push('美債退稅（未核實）');
  if (etf.hshare) tags.push('H股扣10%稅');
  if (cleaned.issues.length) { tags.push('數據已修正'); out.dataFix = cleaned.issues.join('；'); }
  if (etf.addedAt && nowSec != null && nowSec - Date.parse(etf.addedAt) / 1000 < settings.redLines.listDays * DAY) tags.push('新納入');
  if (out.group !== 'cash' && out.group !== 'benchmark' && !stale && !suspicious && !short && !eroding && !cut && !small && !etf.leveraged && out.netYield >= th.minNetYield) tags.push('高息穩定');

  out.tags = tags;
  out.red = redLines(out, settings);
  return out;
}

// ---------- 輸出 ----------

const round = (x, d = 5) => (x == null || !Number.isFinite(x) ? null : Math.round(x * 10 ** d) / 10 ** d);
function compact(r) {
  const sp = (x) => (x ? { px: round(x.px), trNet: round(x.trNet) } : null);
  const p = (s) => (s ? { yrs: round(s.years, 2), px: round(s.priceChange), pxYr: round(s.priceChangePerYear), tr: round(s.totalReturn), trNet: round(s.totalReturnNet), drip: round(s.dripCagr), dripNet: round(s.dripCagrNet) } : null);
  return {
    symbol: r.symbol, market: r.market, kind: r.kind, name: r.name, type: r.type, group: r.group, benchmark: r.benchmark, note: r.note, tags: r.tags, risk: r.risk ?? null, vol: round(r.vol), red: r.red?.length ? r.red : undefined,
    currency: r.currency, aum: r.aum, asOf: r.asOf ?? null, firstDate: r.firstDate ?? null, years: round(r.years, 2), lastPrice: round(r.lastPrice, 4), wht: r.wht ?? null,
    payments: r.paymentsIn12m ?? null, yield: round(r.yield), netYield: round(r.netYield), netYieldQii: round(r.netYieldQii),
    divChange: round(r.ttmDividendChange), divVar: round(r.dividendVariation), worstCut: round(r.worstSingleCut), mdd: round(r.maxDrawdown),
    si: p(r.sinceInception), y1: p(r.y1), y3: p(r.y3), y5: p(r.y5),
    d1: sp(r.d1), w1: sp(r.w1), m1: sp(r.m1), fix: r.dataFix ?? undefined,
  };
}

const RISK = [null, '低', '中低', '中', '中高', '高'];
const pct = (x, d = 1) => (x == null || Number.isNaN(x) ? '—' : (x * 100).toFixed(d) + '%');
const spct = (x) => (x == null ? '—' : (x >= 0 ? '+' : '') + (x * 100).toFixed(1) + '%');

function buildSummary(results, meta) {
  const L = ['# 收息 ETF 雷達：更新摘要', '', `更新：${meta.generated.slice(0, 16).replace('T', ' ')} UTC　數據：${meta.mode}　市場：${meta.market}`, ''];
  if (meta.mode !== 'Yahoo 真實數據') L.push('**⚠️ 這是模擬數據，數字沒有意義，只用來測試程式。**', '');
  L.push(`- 分析 ${results.length} 隻；今次抓取：增量 ${meta.fetch.增量 ?? 0}、完整 ${meta.fetch.完整 ?? 0}、重抓 ${meta.fetch.重抓 ?? 0}、沿用緩存 ${meta.fetch.緩存 ?? 0}、失敗 ${meta.fetch.失敗 ?? 0}`);
  if (meta.stoppedEarly) L.push(`- ⚠️ ${meta.stoppedEarly}`);
  if (meta.fullRange === '10y') L.push('- ⚠️ Yahoo 只肯給 10 年歷史：「上市至今」及「最大跌幅」最多只計近 10 年');
  if (meta.fullRange === '10y+max') L.push('- 歷史：近 10 年用日線，更早用月線（只影響「上市至今」及最大跌幅）');
  const ch = meta.changes;
  if (ch) L.push(`- 新納入 ${ch.added.length} 隻${ch.added.length ? '：' + ch.added.map((x) => x.symbol).join('、') : ''}；近期淘汰 ${ch.evicted.length} 隻${ch.evicted.length ? '：' + ch.evicted.map((x) => `${x.symbol}（${x.reasons.join('、')}）`).join('、') : ''}；觸發紅線而暫不顯示的個股 ${ch.hiddenStocks} 隻`);
  const kinds = results.reduce((a, r) => ((a[`${r.market === 'HK' ? '港股' : '美股'}${r.kind === 'stock' ? '股票' : ' ETF'}`] = (a[`${r.market === 'HK' ? '港股' : '美股'}${r.kind === 'stock' ? '股票' : ' ETF'}`] ?? 0) + 1), a), {});
  L.push('- 組成：' + Object.entries(kinds).map(([k, n]) => `${k} ${n}`).join('、'));
  const count = {};
  for (const r of results) for (const t of r.tags) count[t] = (count[t] ?? 0) + 1;
  L.push('- 標籤：' + Object.entries(count).sort((a, b) => b[1] - a[1]).map(([t, n]) => `${t} ${n}`).join('、'), '');
  const top = results.filter((r) => r.tags.includes('高息穩定')).sort((a, b) => b.netYield - a.netYield).slice(0, 25);
  L.push('## 「高息穩定」稅後息率最高 25 隻', '', '| 代號 | 名稱 | 類型 | 風險 | 派息 | 稅後息率 | 比定存 | 近 3 年股價 | 近 3 年稅後總回報 | 最大跌幅 |', '|---|---|---|---|---|---|---|---|---|---|');
  for (const r of top) L.push(`| ${r.symbol} | ${r.name ?? ''} | ${r.kind === 'stock' ? '股票' : 'ETF'} | ${RISK[r.risk] ?? '—'} | ${r.tags.find((t) => t.endsWith('派')) ?? ''} | ${pct(r.netYield)} | ${spct(r.netYield - meta.deposit)} | ${spct(r.y3?.priceChange)} | ${spct(r.y3?.totalReturnNet)} | ${pct(r.maxDrawdown)} |`);
  if (!top.length) L.push('| — | 沒有 | | | | | | | | |');
  const pinned = results.filter((r) => r.group !== 'universe');
  L.push('', '## 固定名單', '', '| 代號 | 風險 | 標籤 | 稅後息率 | 日 | 週 | 月 | 上市年期 | 上市至今股價每年 | 近 3 年稅後總回報 | 數據至 |', '|---|---|---|---|---|---|---|---|---|---|---|');
  for (const r of pinned) L.push(`| ${r.symbol} | ${RISK[r.risk] ?? '—'} | ${r.tags.join('、')} | ${pct(r.netYield)}${r.netYieldQii != null ? `（若退稅 ${pct(r.netYieldQii)}）` : ''} | ${spct(r.d1?.px)} | ${spct(r.w1?.px)} | ${spct(r.m1?.px)} | ${r.years?.toFixed(1) ?? '—'} | ${spct(r.sinceInception?.priceChangePerYear)} | ${spct(r.y3?.totalReturnNet)} | ${r.asOf ?? '—'} |`);
  if (meta.probe?.length) L.push('', '## Yahoo 連線測試', '', ...meta.probe.map((l) => '- ' + l));
  L.push('', '只是資料整理，不是投資建議。派息及息率沒有保證，過去表現不代表將來。', '');
  return L.join('\n');
}

// ---------- 自測 ----------

function selftest(settings) {
  const now = Math.floor(Date.UTC(2026, 11, 1) / 1000);
  const mk = (years, priceFn, divFn) => {
    const prices = [];
    const divs = [];
    const n = Math.round(years * 12);
    for (let m = 0; m <= n; m++) {
      const t = now - (n - m) * Math.floor(YEAR / 12);
      prices.push([t, priceFn(m / 12)]);
      if (m > 0) divs.push([t - DAY, divFn(m / 12)]);
    }
    return { currency: 'USD', prices, divs };
  };
  const near = (a, b, tol = 0.002) => a != null && Math.abs(a - b) <= tol;
  const base = { symbol: 'T', market: 'US', name: 't', group: 'candidate', wht: 0.3, aum: 2e9 };
  const has = (r, t) => r.tags.includes(t);
  const checks = [];

  // 1) 股價不變 100，每月派 0.5 → 息率 6%，稅後 4.2%
  let r = analyse(base, mk(5, () => 100, () => 0.5), settings, now);
  checks.push(['息率 6%', near(r.yield, 0.06)], ['稅後 4.2%', near(r.netYield, 0.042)], ['月派', has(r, '月派')], ['高息穩定', has(r, '高息穩定')]);
  checks.push(['3 年總回報 18%', near(r.y3.totalReturn, 0.18, 0.006)], ['3 年稅後總回報 12.6%', near(r.y3.totalReturnNet, 0.126, 0.005)]);
  // 股價不變、每月 0.5% 再投資 → 每年 (1.005^12 − 1) = 6.17%；稅後 (1.0035^12 − 1) = 4.28%
  checks.push(['再投資每年 6.17%', near(r.y3.dripCagr, 0.0617, 0.001)], ['再投資稅後每年 4.28%', near(r.y3.dripCagrNet, 0.0428, 0.001)]);
  // 2) 股價每年跌 5% → 賺息蝕價警告，不是高息穩定
  r = analyse(base, mk(5, (y) => 100 * 0.95 ** y, () => 0.8), settings, now);
  checks.push(['每年跌 5%', near(r.sinceInception.priceChangePerYear, -0.05)], ['賺息蝕價警告', has(r, '賺息蝕價警告') && !has(r, '高息穩定')]);
  // 3) 上市 2 年 → 紀錄不足
  r = analyse(base, mk(2, () => 100, () => 0.5), settings, now);
  checks.push(['紀錄不足', has(r, '紀錄不足') && !has(r, '高息穩定')]);
  // 4) 每季派息 → 季派，仍可以是高息穩定
  const q = mk(5, () => 100, () => 1.5);
  q.divs = q.divs.filter((_, i) => i % 3 === 0);
  r = analyse(base, q, settings, now);
  checks.push(['季派不被淘汰', has(r, '季派') && r.paymentsIn12m === 4 && has(r, '高息穩定')]);
  // 5) 最大跌幅：100 → 60 → 120
  r = analyse(base, mk(4, (y) => (y < 1 ? 100 : y < 2 ? 60 : 120), () => 0.5), settings, now);
  checks.push(['最大跌幅 -40%', near(r.maxDrawdown, -0.4)]);
  // 6) 派息減半 → 派息大減警告
  r = analyse(base, mk(5, () => 100, (y) => (y > 4.01 ? 0.3 : 0.6)), settings, now);
  checks.push(['派息大減警告', has(r, '派息大減警告') && near(r.ttmDividendChange, -0.5, 0.05)]);
  // 7) 港股不扣稅
  r = analyse({ ...base, market: 'HK', wht: 0 }, mk(5, () => 100, () => 0.5), settings, now);
  checks.push(['港股稅後 = 稅前', near(r.netYield, r.yield, 1e-9)]);
  // 8) 沒有派息紀錄 → 不派息
  const nd = mk(5, () => 100, () => 0.5);
  nd.divs = [];
  r = analyse(base, nd, settings, now);
  checks.push(['不派息', has(r, '不派息') && !has(r, '高息穩定')]);
  // 9) 現金類：不派息，股價每年升 3.5% → 年收益 3.5%
  const cd = mk(4, (y) => 100 * 1.035 ** y, () => 0.5);
  cd.divs = [];
  r = analyse({ ...base, market: 'HK', wht: 0, group: 'cash' }, cd, settings, now);
  checks.push(['現金類年收益 3.5%', has(r, '現金類') && near(r.netYield, 0.035, 0.001)]);
  // 10) 美債退稅：兩個數都要有
  r = analyse({ ...base, symbol: settings.qii.symbols[0] }, mk(5, () => 100, () => 0.4), settings, now);
  checks.push(['美債兩個稅後息率', near(r.netYield, 0.048 * 0.7) && near(r.netYieldQii, 0.048 * (1 - settings.qii.wht)) && has(r, '美債退稅（未核實）')]);
  // 11) 規模不足
  r = analyse({ ...base, aum: 1e8 }, mk(5, () => 100, () => 0.5), settings, now);
  checks.push(['規模不足', has(r, '規模不足') && !has(r, '高息穩定')]);
  // 12) 派息貨幣換算
  r = analyse({ ...base, symbol: 'FX.HK', market: 'HK', wht: 0 }, mk(5, () => 100, () => 0.05), { ...settings, divFx: { 'FX.HK': 7.8 } }, now);
  checks.push(['派息貨幣換算', near(r.yield, 0.05 * 12 * 7.8 / 100)]);
  // 13) 增量合併
  const c0 = { currency: 'USD', prices: [[1 * DAY, 10], [2 * DAY, 11], [3 * DAY, 12]], divs: [[2 * DAY, 0.1]] };
  let m = mergeIncremental(c0, { currency: 'USD', splits: 0, prices: new Map([[2 * DAY, 11], [3 * DAY, 12.5], [4 * DAY, 13]]), divs: new Map([[4 * DAY, 0.2]]) });
  checks.push(['增量合併', m && m.prices.length === 4 && m.prices[2][1] === 12.5 && m.divs.length === 2]);
  m = mergeIncremental(c0, { currency: 'USD', splits: 0, prices: new Map([[2 * DAY, 5.5], [3 * DAY, 6]]), divs: new Map() });
  checks.push(['歷史價被調整 → 重抓', m === null]);
  m = mergeIncremental(c0, { currency: 'USD', splits: 1, prices: new Map([[4 * DAY, 13]]), divs: new Map() });
  checks.push(['有拆股 → 重抓', m === null]);
  // 14) 買入成本
  checks.push(['港股 ETF 買入成本', near(buyCostPct('HK', 10, settings), (15 + 15 + 0.000085 * 50000) / 50000, 1e-6)]);
  checks.push(['港股股票買入成本（含印花稅 0.1%）', near(buyCostPct('HK', 10, settings, 'stock'), (15 + 15 + 0.000085 * 50000) / 50000 + 0.001, 1e-6)]);

  // 15) 短線表現：最後三日 100 → 100 → 102，最後一日除淨 0.5（稅 30%）
  {
    const prices = [];
    for (let i = 0; i < 40; i++) prices.push([now - (40 - i) * DAY, 100]);
    prices.push([now, 102]);
    r = analyse(base, { currency: 'USD', prices, divs: [[now, 0.5]] }, settings, now);
    checks.push(['日表現：股價 +2%', near(r.d1.px, 0.02, 1e-9)], ['日表現：含息 +2.35%', near(r.d1.trNet, 0.0235, 1e-9)], ['週表現', near(r.w1.px, 0.02, 1e-9)], ['月表現', near(r.m1.px, 0.02, 1e-9)]);
  }
  // 16) 風險分級
  const rk = settings.risk;
  checks.push(['風險：低', riskLevel(-0.01, 0.005, rk) === 1], ['風險：中低', riskLevel(-0.1, 0.05, rk) === 2], ['風險：取較高一級', riskLevel(-0.1, 0.3, rk) === 5], ['風險：高', riskLevel(-0.5, 0.1, rk) === 5], ['風險：中高', riskLevel(-0.3, null, rk) === 4]);
  // 17) 紅線及新陳代謝
  {
    const uni = { ...base, group: 'universe', kind: 'stock' };
    const bad = analyse(uni, mk(5, (y) => 100 * 0.9 ** y, () => 0.5), settings, now);
    const good = analyse({ ...uni, symbol: 'G' }, mk(5, () => 100, () => 0.5), settings, now);
    const pin = analyse(base, mk(5, (y) => 100 * 0.9 ** y, () => 0.5), settings, now);
    checks.push(['紅線：蝕價個股', bad.red.length > 0 && good.red.length === 0], ['紅線：固定名單不適用', pin.red.length === 0]);
    const st = { items: {} };
    let u = updateState(st, [bad, good], settings, '2026-12-01');
    checks.push(['個股第一次觸發：隱藏未淘汰', u.hidden.has('T') && !u.evicted.has('T') && !u.hidden.has('G')]);
    u = updateState(st, [bad, good], settings, '2026-12-01');
    checks.push(['同一日數據不重複計', u.hidden.has('T') && !u.evicted.has('T')]);
    u = updateState(st, [{ ...bad, asOf: '2026-12-02' }, good], settings, '2026-12-02');
    checks.push(['個股第二個交易日仍觸發：淘汰', u.evicted.has('T') && st.items.T.evictedAt === '2026-12-02']);
    const etfBad = { ...bad, symbol: 'E', kind: 'etf' };
    const st2 = { items: {} };
    u = updateState(st2, [etfBad], settings, '2026-12-01');
    const early = !u.evicted.has('E') && !u.hidden.has('E');
    u = updateState(st2, [{ ...etfBad, asOf: 'x' }], settings, '2026-12-20');
    const mid = !u.evicted.has('E');
    u = updateState(st2, [{ ...etfBad, asOf: 'y' }], settings, '2026-12-30');
    checks.push(['ETF：28 日未改善才淘汰', early && mid && u.evicted.has('E')]);
    const st3 = { items: {} };
    updateState(st3, [bad], settings, '2026-12-01');
    updateState(st3, [{ ...good, symbol: 'T' }], settings, '2026-12-02');
    checks.push(['改善後清除紅線紀錄', !st3.items.T]);
  }
  // 17b) 價格斷層：中段價格突然 ×10（未調整的合併）→ 只用之後的數據，標「數據已修正」
  {
    const prices = [];
    for (let i = 0; i < 1300; i++) prices.push([now - (1300 - i) * DAY, i < 700 ? 10 : 100]);
    r = analyse(base, { currency: 'USD', prices, divs: [] }, settings, now);
    checks.push(['價格斷層：只用之後', has(r, '數據已修正') && near(r.sinceInception.priceChange, 0, 1e-9) && r.years < 1.7]);
    const p2 = [];
    for (let i = 0; i < 300; i++) p2.push([now - (300 - i) * DAY, i >= 150 && i < 153 ? 30 : 10]);
    r = analyse(base, { currency: 'USD', prices: p2, divs: [] }, settings, now);
    checks.push(['幾日錯價：刪除', has(r, '數據已修正') && near(r.maxDrawdown, 0, 1e-9)]);
  }
  // 18) H 股扣 10%
  r = analyse({ ...base, market: 'HK', kind: 'stock', group: 'universe', hshare: true, wht: settings.hShareWht }, mk(5, () => 100, () => 0.5), settings, now);
  checks.push(['H 股稅後息率', near(r.netYield, 0.06 * 0.9) && has(r, 'H股扣10%稅')]);

  let ok = true;
  for (const [name, pass] of checks) {
    console.log((pass ? '✓ ' : '✗ ') + name);
    if (!pass) ok = false;
  }
  console.log(ok ? `\n自測 ${checks.length} 項全部通過` : '\n自測有錯');
  process.exit(ok ? 0 : 1);
}

// ---------- 主程式 ----------

function loadList(cfg, state) {
  const list = cfg.etfs.map((e) => ({ kind: 'etf', ...e }));
  const seen = new Set(list.map((e) => e.symbol));
  let universe = null;
  const up = new URL('./universe.json', ROOT);
  if (existsSync(up)) {
    universe = JSON.parse(readFileSync(up, 'utf8'));
    const bySym = new Map(universe.etfs.map((u) => [u.symbol, u]));
    for (const e of list) {
      const u = bySym.get(e.symbol);
      if (u?.aum != null) e.aum = u.aum; // 用自動抓到的規模取代手動數字
      if (u?.name && /待查|對照）$/.test(e.name)) e.name = u.name;
    }
    const hk = cfg.settings.hkWht ?? {};
    for (const u of universe.etfs) {
      if (!u.selected || seen.has(u.symbol) || state.items?.[u.symbol]?.evictedAt) continue;
      const kind = u.kind ?? 'etf';
      const hshare = u.market === 'HK' && kind === 'stock' && !!(u.hshare || hk[u.symbol]);
      list.push({ symbol: u.symbol, market: u.market, kind, name: u.name, group: 'universe', benchmark: u.market === 'US' ? 'SPY' : '2800.HK', aum: u.aum ?? null, leveraged: !!u.leveraged, hshare, wht: u.market === 'US' ? 0.3 : hshare ? cfg.settings.hShareWht : 0, addedAt: u.addedAt ?? null });
    }
  }
  return { list, universe };
}

async function main() {
  const cfg = JSON.parse(readFileSync(new URL('./etfs.json', ROOT), 'utf8'));
  const settings = cfg.settings;
  if (flag('selftest')) return selftest(settings);

  const mock = flag('mock');
  const market = opt('market', 'all').toUpperCase();
  const budgetMs = Number(opt('budget-min', '40')) * 60000;
  const started = Date.now();
  const nowSec = Math.floor(started / 1000);
  const statePath = new URL('./data/state.json', ROOT);
  const state = existsSync(statePath) ? JSON.parse(readFileSync(statePath, 'utf8')) : { items: {} };
  const { list, universe } = loadList(cfg, state);
  mkdirSync(new URL('./data/cache/', ROOT), { recursive: true });

  let probeLines = [];
  if (!mock) {
    const pr = await probe();
    probeLines = pr.lines;
    console.log('Yahoo 連線測試：\n' + pr.lines.join('\n'));
    if (pr.fatal) {
      writeFileSync(new URL('./summary.md', ROOT), ['# 收息 ETF 雷達：今次沒有更新', '', '**' + pr.fatal + '**', '', '## Yahoo 連線測試', '', ...pr.lines.map((l) => '- ' + l), ''].join('\n'));
      console.log('\n✘ ' + pr.fatal);
      process.exit(2);
    }
  }
  const data = new Map();
  const fetchStat = {};
  const bump = (k) => (fetchStat[k] = (fetchStat[k] ?? 0) + 1);
  let stoppedEarly = null;
  let done = 0;
  await pool(list, mock ? 1 : 4, async (etf) => {
    if (mock) {
      data.set(etf.symbol, mockData(etf.symbol, nowSec));
      return bump('模擬');
    }
    const cached = readCache(etf.symbol);
    const want = market === 'ALL' || etf.market === market || !cached; // 另一個市場的沿用緩存
    const over = Date.now() - started > budgetMs || consecutive429 >= 25;
    if (over && !stoppedEarly) stoppedEarly = consecutive429 >= 25 ? 'Yahoo 限流，其餘沿用緩存，下次運行會補上' : '超過時間上限，其餘沿用緩存，下次運行會補上';
    if (!want || over) {
      data.set(etf.symbol, cached);
      return bump(cached ? '緩存' : '失敗');
    }
    try {
      const d = await updateSymbol(etf.symbol, nowSec);
      data.set(etf.symbol, d);
      bump(d.how);
    } catch (e) {
      data.set(etf.symbol, cached);
      bump(cached ? '緩存' : '失敗');
      console.log(`${etf.symbol}: 抓取失敗 ${e.message}`);
    }
    if (++done % 50 === 0) console.log(`已處理 ${done}/${list.length}`);
  });

  if (!mock && ![...data.values()].some((d) => d?.prices?.length)) {
    writeFileSync(new URL('./summary.md', ROOT), ['# 收息 ETF 雷達：今次沒有更新', '', '**全部 ETF 都抓不到數據，保留上次結果。**', '', ...probeLines.map((l) => '- ' + l), ''].join('\n'));
    console.log('✘ 全部抓不到數據');
    process.exit(2);
  }
  const analysed = list.map((etf) => analyse(etf, data.get(etf.symbol), settings, nowSec));
  // 新陳代謝：更新紅線狀態，淘汰的移出名單並刪除緩存
  const today = new Date().toISOString().slice(0, 10);
  const { hidden, evicted } = mock ? { hidden: new Set(), evicted: new Set() } : updateState(state, analysed, settings, today);
  for (const sym of evicted) rmSync(cachePath(sym), { force: true });
  if (!mock) writeFileSync(statePath, JSON.stringify(state, null, 1) + '\n');
  const results = analysed.filter((r) => !hidden.has(r.symbol) && !evicted.has(r.symbol));
  const recent = (d) => d && (Date.parse(today) - Date.parse(d)) / 86400000 <= settings.redLines.listDays;
  const changes = {
    added: results.filter((r) => r.tags.includes('新納入')).map((r) => ({ symbol: r.symbol, name: r.name, kind: r.kind })),
    evicted: Object.entries(state.items ?? {}).filter(([, it]) => recent(it.evictedAt)).map(([symbol, it]) => ({ symbol, name: it.name, kind: it.kind, date: it.evictedAt, reasons: it.reasons })),
    hiddenStocks: hidden.size,
  };
  const meta = {
    generated: new Date().toISOString(),
    mode: mock ? '模擬數據' : 'Yahoo 真實數據',
    market,
    fetch: fetchStat,
    stoppedEarly,
    deposit: settings.deposit.rate,
    changes,
    probe: probeLines,
    fullRange: mock ? null : FULL_RANGE,
    universe: universe ? { generated: universe.generated, sources: universe.sources, total: universe.etfs.length } : null,
  };
  const pub = { references: settings.references ?? [], tradeAmountHKD: settings.tradeAmountHKD, usdHkd: settings.usdHkd, thresholds: settings.thresholds, fees: settings.fees, deposit: settings.deposit, qii: settings.qii };
  writeFileSync(new URL('./data/report.json', ROOT), JSON.stringify({ ...meta, settings: pub, results: results.map(compact) }));
  // 模擬倉用：每隻近 3 年的派息紀錄（除淨日、每股金額，已按 divFx 換算）及預扣稅率
  {
    const from = nowSec - 3 * YEAR;
    const divs = {};
    for (const r of results) {
      const raw = data.get(r.symbol);
      if (!raw?.divs) continue;
      const fx = settings.divFx?.[r.symbol] ?? 1;
      const list = raw.divs.filter(([t]) => t >= from).map(([t, a]) => [new Date(t * 1000).toISOString().slice(0, 10), round(a * fx, 6)]);
      if (list.length) divs[r.symbol] = list;
    }
    writeFileSync(new URL('./data/divs.json', ROOT), JSON.stringify({ generated: meta.generated, mode: meta.mode, from: new Date(from * 1000).toISOString().slice(0, 10), divs }));
  }
  writeFileSync(new URL('./summary.md', ROOT), buildSummary(results, meta));
  console.log(`\n分析 ${results.length} 隻`, fetchStat, stoppedEarly ?? '');
  console.log('已寫入 data/report.json 及 summary.md');
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
