// 收息 ETF 雷達：篩選程式（第一步）
// 用法：
//   node screen.mjs            用 Yahoo 真實數據（在 GitHub Actions 運行）
//   node screen.mjs --mock     用模擬數據（只測試程式能否跑通）
//   node screen.mjs --selftest 用已知答案的數據檢查計算是否正確
// 輸出：report.md、data/report.json
// 只是資料整理，不是投資建議。

import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';

const DAY = 86400;
const YEAR = 365.25 * DAY;
const args = new Set(process.argv.slice(2));

// ---------- 抓數據 ----------

async function fetchJson(url, tries = 4) {
  let lastErr;
  for (let i = 0; i < tries; i++) {
    const host = i % 2 === 0 ? 'query1' : 'query2';
    try {
      const res = await fetch(url.replace('HOST', host), {
        headers: { 'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/126 Safari/537.36' },
      });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      return await res.json();
    } catch (e) {
      lastErr = e;
      await new Promise((r) => setTimeout(r, 1500 * (i + 1)));
    }
  }
  throw lastErr;
}

// 分段抓取（每段 5 年），合併後去重
async function fetchYahoo(symbol, nowSec) {
  const prices = new Map();
  const divs = new Map();
  let currency = null;
  const start = Math.floor(Date.UTC(2000, 0, 1) / 1000);
  const step = Math.floor(5 * YEAR);
  for (let p1 = start; p1 < nowSec; p1 += step) {
    const p2 = Math.min(p1 + step, nowSec);
    const url = `https://HOST.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?period1=${p1}&period2=${p2}&interval=1d&events=div`;
    let j;
    try {
      j = await fetchJson(url);
    } catch (e) {
      // 上市前的時段會報錯，可以略過；最近一段報錯才算失敗
      if (p2 >= nowSec) throw e;
      continue;
    }
    const r = j?.chart?.result?.[0];
    if (!r) continue;
    currency = r.meta?.currency ?? currency;
    const ts = r.timestamp ?? [];
    const close = r.indicators?.quote?.[0]?.close ?? [];
    for (let i = 0; i < ts.length; i++) {
      if (close[i] != null && close[i] > 0) prices.set(ts[i], close[i]);
    }
    for (const d of Object.values(r.events?.dividends ?? {})) {
      if (d.amount > 0) divs.set(d.date, d.amount);
    }
    await new Promise((r2) => setTimeout(r2, 400));
  }
  return {
    currency,
    prices: [...prices].map(([t, c]) => ({ t, c })).sort((a, b) => a.t - b.t),
    divs: [...divs].map(([t, amt]) => ({ t, amt })).sort((a, b) => a.t - b.t),
  };
}

// 模擬數據：只為測試程式流程，數字沒有意義
function mockData(symbol, nowSec) {
  let seed = [...symbol].reduce((s, ch) => s * 31 + ch.charCodeAt(0), 7) >>> 0;
  const rnd = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32);
  const years = 1 + Math.floor(rnd() * 9);
  const drift = (rnd() - 0.45) * 0.0006;
  const yld = 0.03 + rnd() * 0.1;
  const monthly = rnd() > 0.2;
  const prices = [];
  const divs = [];
  let c = 20 + rnd() * 80;
  let lastMonth = -1;
  for (let t = nowSec - Math.floor(years * YEAR); t <= nowSec; t += DAY) {
    const d = new Date(t * 1000);
    if (d.getUTCDay() === 0 || d.getUTCDay() === 6) continue;
    c *= 1 + drift + (rnd() - 0.5) * 0.02;
    prices.push({ t, c });
    const m = d.getUTCMonth();
    if (m !== lastMonth) {
      lastMonth = m;
      if (monthly) divs.push({ t, amt: (c * yld) / 12 * (0.8 + rnd() * 0.4) });
      else if (m % 3 === 0) divs.push({ t, amt: (c * yld) / 4 });
    }
  }
  return { currency: symbol.endsWith('.HK') ? 'HKD' : 'USD', prices, divs };
}

// ---------- 計算 ----------

function priceAt(prices, t) {
  // 該日或之後第一個收市價；歷史不夠長則回傳 null
  if (!prices.length || prices[0].t > t + 10 * DAY) return null;
  for (const p of prices) if (p.t >= t) return p;
  return null;
}

function annualise(change, years) {
  if (change == null || years <= 0) return null;
  return Math.pow(1 + change, 1 / years) - 1;
}

function periodStats(prices, divs, fromT, wht) {
  const p0 = priceAt(prices, fromT);
  if (!p0) return null;
  const last = prices[prices.length - 1];
  const years = (last.t - p0.t) / YEAR;
  const divSum = divs.filter((d) => d.t > p0.t && d.t <= last.t).reduce((s, d) => s + d.amt, 0);
  const priceChange = last.c / p0.c - 1;
  return {
    years,
    priceChange,
    priceChangePerYear: annualise(priceChange, years),
    totalReturn: (last.c - p0.c + divSum) / p0.c, // 派息不再投資
    totalReturnNet: (last.c - p0.c + divSum * (1 - wht)) / p0.c, // 扣預扣稅後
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

function buyCostPct(etf, lastPrice, settings) {
  const f = settings.fees[etf.market];
  const amtHKD = settings.tradeAmountHKD;
  if (etf.market === 'US') {
    const amtUSD = amtHKD / settings.usdHkd;
    const shares = Math.max(1, Math.floor(amtUSD / lastPrice));
    const fee = Math.max(f.commissionMin, f.commissionPerShare * shares) + Math.max(f.platformMin, f.platformPerShare * shares);
    return fee / (shares * lastPrice);
  }
  const fee = Math.max(f.commissionMin, f.commissionRate * amtHKD) + f.platformPerOrder + f.leviesRate * amtHKD;
  return fee / amtHKD;
}

export function analyse(etf, data, settings) {
  const { prices, divs } = data;
  const out = { symbol: etf.symbol, market: etf.market, name: etf.name, type: etf.type, group: etf.group, note: etf.note ?? null, currency: data.currency };
  if (prices.length < 20) return { ...out, verdict: '數據不足', reasons: ['抓不到足夠價格數據'] };

  const first = prices[0];
  const last = prices[prices.length - 1];
  const wht = etf.wht ?? 0;
  out.asOf = new Date(last.t * 1000).toISOString().slice(0, 10);
  out.firstDate = new Date(first.t * 1000).toISOString().slice(0, 10);
  out.years = (last.t - first.t) / YEAR;
  out.lastPrice = last.c;

  // 息率
  const ttm = divs.filter((d) => d.t > last.t - YEAR);
  const prev = divs.filter((d) => d.t > last.t - 2 * YEAR && d.t <= last.t - YEAR);
  out.paymentsIn12m = ttm.length;
  out.ttmDividend = ttm.reduce((s, d) => s + d.amt, 0);
  out.yield = out.ttmDividend / last.c;
  out.netYield = out.yield * (1 - wht);
  out.buyCostPct = buyCostPct(etf, last.c, settings);
  out.netYieldFirstYear = out.netYield - out.buyCostPct;

  // 派息穩定度
  const prevSum = prev.reduce((s, d) => s + d.amt, 0);
  out.ttmDividendChange = out.years >= 2 && prevSum > 0 ? out.ttmDividend / prevSum - 1 : null;
  if (ttm.length >= 2) {
    const mean = out.ttmDividend / ttm.length;
    const sd = Math.sqrt(ttm.reduce((s, d) => s + (d.amt - mean) ** 2, 0) / ttm.length);
    out.dividendVariation = sd / mean; // 變異系數，愈低愈穩定
  } else out.dividendVariation = null;
  const recent = divs.filter((d) => d.t > last.t - 3 * YEAR);
  let worst = 0;
  for (let i = 1; i < recent.length; i++) worst = Math.min(worst, recent[i].amt / recent[i - 1].amt - 1);
  out.worstSingleCut = recent.length >= 2 ? worst : null;

  // 股價（本金）及總回報
  out.sinceInception = periodStats(prices, divs, first.t, wht);
  for (const n of [1, 3, 5]) out['y' + n] = periodStats(prices, divs, last.t - n * YEAR, wht);
  out.maxDrawdown = maxDrawdown(prices);
  out.aum = etf.aum ?? null;

  if (etf.group === 'benchmark') return { ...out, verdict: '基準', reasons: [] };

  // 現金類（貨幣市場 ETF）：多數不派息，收益反映在股價，所以用「近 1 年股價升幅＋派息」當息率
  if (etf.group === 'cash') {
    if (!out.y1) return { ...out, yield: null, netYield: null, verdict: '現金類', reasons: ['上市不足 1 年，未能計年收益'] };
    out.yield = out.y1.totalReturn;
    out.netYield = out.y1.totalReturnNet;
    out.netYieldFirstYear = out.netYield - out.buyCostPct;
    return { ...out, verdict: '現金類', reasons: [] };
  }

  // 判定
  const th = settings.thresholds;
  const reasons = [];
  const warnings = [];
  if (divs.length === 0) return { ...out, verdict: '數據不足', reasons: ['抓不到派息紀錄，不作結論'] };
  if (out.yield > 0.4) return { ...out, verdict: '數據不足', reasons: ['息率超過 40%，數據可疑（可能貨幣或單位錯），不作結論'] };

  const monthsListed = out.years * 12;
  const needPayments = Math.min(th.minPaymentsIn12m, Math.max(1, Math.floor(monthsListed) - 1));
  if (out.paymentsIn12m < needPayments) reasons.push(`非每月派息（12 個月內派 ${out.paymentsIn12m} 次）`);
  if (out.sinceInception.priceChangePerYear < th.maxPriceDeclinePerYear)
    reasons.push(`上市至今股價每年跌 ${pct(-out.sinceInception.priceChangePerYear)}`);
  if (out.y3 && out.y3.priceChangePerYear < th.maxPriceDeclinePerYear)
    reasons.push(`近 3 年股價每年跌 ${pct(-out.y3.priceChangePerYear)}`);
  if (out.netYield < th.minNetYield) reasons.push(`稅後息率 ${pct(out.netYield)} 低於 ${pct(th.minNetYield)}`);
  if (out.ttmDividendChange != null && out.ttmDividendChange < th.maxTtmDividendCut)
    reasons.push(`派息按年減少 ${pct(-out.ttmDividendChange)}`);
  const minAum = etf.market === 'US' ? th.minAumUSD : th.minAumHKD;
  if (out.aum == null) warnings.push('規模未核實');
  else if (out.aum < minAum) reasons.push('規模不足');
  else warnings.push('規模來自網上文章');

  out.warnings = warnings;
  // 歷史太短時，股價及派息變化的證據不足：除非不是每月派息，否則列為「紀錄不足」並保留留意事項
  const notMonthly = out.paymentsIn12m < needPayments;
  if (out.years < th.minYears && !notMonthly)
    return { ...out, verdict: '紀錄不足', reasons: [`上市只有 ${out.years.toFixed(1)} 年`, ...reasons] };
  if (reasons.length) return { ...out, verdict: '不合格', reasons };
  return { ...out, verdict: '合格', reasons: [] };
}

// ---------- 報告 ----------

function pct(x, d = 1) {
  return x == null || Number.isNaN(x) ? '—' : (x * 100).toFixed(d) + '%';
}
function spct(x) {
  return x == null ? '—' : (x >= 0 ? '+' : '') + (x * 100).toFixed(1) + '%';
}

function buildReport(results, settings, mode) {
  const by = Object.fromEntries(results.map((r) => [r.symbol, r]));
  const L = [];
  L.push('# 收息 ETF 篩選報告');
  L.push('');
  L.push(`產生時間：${new Date().toISOString().slice(0, 16).replace('T', ' ')} UTC　數據：${mode}`);
  if (mode !== 'Yahoo 真實數據') L.push('\n**⚠️ 這是模擬數據，數字沒有意義，只用來測試程式。**');
  L.push('');
  L.push('只是資料整理，不是投資建議。派息及息率沒有保證，過去表現不代表將來。');
  L.push('');

  const order = { 合格: 0, 紀錄不足: 1, 現金類: 2, 不合格: 3, 數據不足: 4 };
  const dep = settings.deposit?.rate ?? null;
  const list = results.filter((r) => r.group !== 'benchmark');
  const sorted = [...list].sort((a, b) => order[a.verdict] - order[b.verdict] || (b.netYield ?? 0) - (a.netYield ?? 0));

  L.push('## 1. 結論');
  L.push('');
  if (dep != null) {
    L.push(`**定存參考利率：${pct(dep, 2)}**（${settings.deposit.asOf} 手動填；${settings.deposit.note}）`);
    L.push('');
  }
  for (const v of ['合格', '紀錄不足', '現金類', '不合格', '數據不足']) {
    const g = sorted.filter((r) => r.verdict === v);
    L.push(`**${v}（${g.length}）**`);
    L.push('');
    if (!g.length) L.push('- 沒有');
    for (const r of g) {
      const tag = r.group === 'bond' ? '〔債券〕' : r.group === 'control' ? '〔對照〕' : '';
      const why = r.reasons.length ? '：' + r.reasons.join('；') : '';
      let y = r.netYield != null ? `　稅後${v === '現金類' ? '年收益' : '息率'} ${pct(r.netYield)}` : '';
      if (r.netYield != null && dep != null) y += `（比定存 ${spct(r.netYield - dep)}）`;
      L.push(`- ${r.symbol} ${r.name}${tag}${y}${why}`);
    }
    if (v === '現金類' && g.length) L.push('\n現金類不作合格判定，只作對照。年收益＝近 1 年股價升幅加派息。');
    L.push('');
  }

  L.push('## 2. 收入');
  L.push('');
  L.push('| 代號 | 判定 | 稅前息率 | 稅後息率 | 比定存 | 買入成本 | 12 個月派息次數 | 派息按年變化 | 派息波動 | 單次最大減幅 |');
  L.push('|---|---|---|---|---|---|---|---|---|---|');
  for (const r of sorted) {
    if (r.lastPrice == null) continue;
    L.push(`| ${r.symbol} | ${r.verdict} | ${pct(r.yield)} | ${pct(r.netYield)} | ${r.netYield != null && dep != null ? spct(r.netYield - dep) : '—'} | ${pct(r.buyCostPct, 2)} | ${r.paymentsIn12m} | ${spct(r.ttmDividendChange)} | ${pct(r.dividendVariation, 0)} | ${spct(r.worstSingleCut)} |`);
  }
  L.push('');
  L.push(`買入成本按每次買入 HK$${settings.tradeAmountHKD.toLocaleString('en-US')}、富途收費估算（收費未經官方核實）。派息波動愈低愈穩定。`);
  L.push('');

  L.push('## 3. 本金（只計股價，不計派息）');
  L.push('');
  L.push('| 代號 | 上市年期 | 上市至今每年 | 近 1 年 | 近 3 年 | 近 5 年 | 最大跌幅 |');
  L.push('|---|---|---|---|---|---|---|');
  for (const r of [...sorted, ...results.filter((x) => x.group === 'benchmark')]) {
    if (r.lastPrice == null) continue;
    L.push(`| ${r.symbol} | ${r.years.toFixed(1)} | ${spct(r.sinceInception.priceChangePerYear)} | ${spct(r.y1?.priceChange)} | ${spct(r.y3?.priceChange)} | ${spct(r.y5?.priceChange)} | ${pct(r.maxDrawdown)} |`);
  }
  L.push('');

  L.push('## 4. 稅後總回報（股價＋稅後派息，派息不再投資）對比基準');
  L.push('');
  L.push('| 代號 | 基準 | 近 3 年 | 基準近 3 年 | 近 1 年 | 基準近 1 年 |');
  L.push('|---|---|---|---|---|---|');
  const cfg = Object.fromEntries(settings._etfs.map((e) => [e.symbol, e]));
  for (const r of sorted) {
    if (r.lastPrice == null) continue;
    const b = by[cfg[r.symbol].benchmark];
    L.push(`| ${r.symbol} | ${b?.symbol ?? '—'} | ${spct(r.y3?.totalReturnNet)} | ${spct(b?.y3?.totalReturnNet)} | ${spct(r.y1?.totalReturnNet)} | ${spct(b?.y1?.totalReturnNet)} |`);
  }
  L.push('');

  const th = settings.thresholds;
  L.push('## 5. 合格門檻');
  L.push('');
  L.push(`- 12 個月內派息至少 ${th.minPaymentsIn12m} 次`);
  L.push(`- 上市至少 ${th.minYears} 年，否則列為「紀錄不足」`);
  L.push(`- 上市至今及近 3 年，股價每年跌幅不超過 ${pct(-th.maxPriceDeclinePerYear)}`);
  L.push(`- 稅後息率不低於 ${pct(th.minNetYield)}（美股扣 30% 預扣稅，港股不扣）`);
  L.push(`- 12 個月派息總額按年減幅不超過 ${pct(-th.maxTtmDividendCut, 0)}`);
  L.push('- 規模：美股 10 億美元、港股 5 億港元以上（規模數字來自網上文章，未填的不作判定）');
  L.push('');
  L.push('## 6. 數據日期');
  L.push('');
  for (const r of results) L.push(`- ${r.symbol}：${r.firstDate ?? '—'} 至 ${r.asOf ?? '—'}${r.currency ? '（' + r.currency + '）' : ''}${r.warnings?.length ? '　' + r.warnings.join('、') : ''}${r.note ? '　' + r.note : ''}`);
  L.push('');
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
      prices.push({ t, c: priceFn(m / 12) });
      if (m > 0) divs.push({ t: t - DAY, amt: divFn(m / 12) });
    }
    return { currency: 'USD', prices, divs };
  };
  const near = (a, b, tol = 0.002) => Math.abs(a - b) <= tol;
  const base = { symbol: 'T', market: 'US', name: 't', type: 't', group: 'candidate', wht: 0.3, aum: 2e9 };
  const checks = [];

  // 1) 股價不變 100，每月派 0.5 → 息率 6%，稅後 4.2%，合格
  let r = analyse(base, mk(5, () => 100, () => 0.5), settings);
  checks.push(['息率 6%', near(r.yield, 0.06)], ['稅後 4.2%', near(r.netYield, 0.042)], ['派息 12 次', r.paymentsIn12m === 12], ['合格', r.verdict === '合格']);
  checks.push(['3 年總回報 18%', near(r.y3.totalReturn, 0.18, 0.006)], ['3 年稅後總回報 12.6%', near(r.y3.totalReturnNet, 0.126, 0.005)]);
  // 2) 股價每年跌 5% → 不合格
  r = analyse(base, mk(5, (y) => 100 * 0.95 ** y, () => 0.8), settings);
  checks.push(['每年跌 5%', near(r.sinceInception.priceChangePerYear, -0.05)], ['蝕本金不合格', r.verdict === '不合格']);
  // 3) 上市 2 年 → 紀錄不足
  r = analyse(base, mk(2, () => 100, () => 0.5), settings);
  checks.push(['紀錄不足', r.verdict === '紀錄不足']);
  // 4) 每季派息 → 不合格
  const q = mk(5, () => 100, () => 1.5);
  q.divs = q.divs.filter((_, i) => i % 3 === 0);
  r = analyse(base, q, settings);
  checks.push(['每季派不合格', r.verdict === '不合格' && r.paymentsIn12m === 4]);
  // 5) 最大跌幅：100 → 60 → 120
  r = analyse(base, mk(4, (y) => (y < 1 ? 100 : y < 2 ? 60 : 120), () => 0.5), settings);
  checks.push(['最大跌幅 -40%', near(r.maxDrawdown, -0.4)]);
  // 6) 派息減半 → 不合格
  r = analyse(base, mk(5, () => 100, (y) => (y > 4.01 ? 0.3 : 0.6)), settings);
  checks.push(['派息大減不合格', r.verdict === '不合格' && near(r.ttmDividendChange, -0.5, 0.05)]);
  // 7) 港股不扣稅
  r = analyse({ ...base, market: 'HK', wht: 0 }, mk(5, () => 100, () => 0.5), settings);
  checks.push(['港股稅後 = 稅前', near(r.netYield, r.yield, 1e-9)]);
  // 8) 沒有派息紀錄 → 不作結論
  const nd = mk(5, () => 100, () => 0.5);
  nd.divs = [];
  r = analyse(base, nd, settings);
  checks.push(['無派息數據不作結論', r.verdict === '數據不足']);

  // 9) 現金類：不派息，股價每年升 3.5% → 年收益 3.5%
  const cd = mk(4, (y) => 100 * 1.035 ** y, () => 0.5);
  cd.divs = [];
  r = analyse({ ...base, market: 'HK', wht: 0, group: 'cash' }, cd, settings);
  checks.push(['現金類年收益 3.5%', r.verdict === '現金類' && near(r.netYield, 0.035, 0.001)]);

  let ok = true;
  for (const [name, pass] of checks) {
    console.log((pass ? '✓ ' : '✗ ') + name);
    if (!pass) ok = false;
  }
  console.log(ok ? '\n自測全部通過' : '\n自測有錯');
  process.exit(ok ? 0 : 1);
}

// ---------- 主程式 ----------

async function main() {
  const cfg = JSON.parse(readFileSync(new URL('./etfs.json', import.meta.url), 'utf8'));
  const settings = { ...cfg.settings, _etfs: cfg.etfs };
  if (args.has('--selftest')) return selftest(settings);

  const mock = args.has('--mock');
  const nowSec = Math.floor(Date.now() / 1000);
  const results = [];
  for (const etf of cfg.etfs) {
    let data;
    try {
      data = mock ? mockData(etf.symbol, nowSec) : await fetchYahoo(etf.symbol, nowSec);
    } catch (e) {
      console.log(`${etf.symbol}: 抓取失敗 ${e.message}`);
      data = { currency: null, prices: [], divs: [] };
    }
    const r = analyse(etf, data, settings);
    console.log(`${etf.symbol}: ${r.verdict}　價格 ${data.prices.length} 日　派息 ${data.divs.length} 次`);
    results.push(r);
  }
  const mode = mock ? '模擬數據' : 'Yahoo 真實數據';
  mkdirSync(new URL('./data/', import.meta.url), { recursive: true });
  writeFileSync(new URL('./data/report.json', import.meta.url), JSON.stringify({ generated: new Date().toISOString(), mode, thresholds: settings.thresholds, results }, null, 2));
  writeFileSync(new URL('./report.md', import.meta.url), buildReport(results, settings, mode));
  console.log('\n已寫入 report.md 及 data/report.json');
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
