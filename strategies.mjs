// 收息雷達：收息策略回測（目標每年 8–10%，本金穩定）
// 強積金式「揀第 1 名」在 ETF／股票上無效（見 debug/momentum_report.md），所以改試幾類預先定好的方法：
//   1. 雷達篩選：每年按「高息穩定」條件（只用當時已知的數據）揀稅後息率最高的幾隻，持有一年
//   2. 趨勢過濾：低於 10 個月平均線就轉短期美債（SHY）
//   3. 固定組合：股債比例、收息 ETF 均分，每年再平衡
//   4. 雙重動量、寬基指數動量（強積金方法只用分散的大市指數）
// 所有方法在同一段時間比較，並分前半段、後半段，避免只是碰巧。規則在看結果之前已定好，不要按結果再調。
// 用法：node strategies.mjs [--mock] [--selftest] [--spread=0.2]
// 輸出：debug/strategies_report.md、strategies_summary.md。只讀數據。只是資料整理，不是投資建議。

import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { prepare, at, px, lastIdx, costRate, monthEnds, stats, isUsdCounterSym, loadReal, loadMock } from './momentum.mjs';

const DAY = 86400;
const YEAR = 365.25 * DAY;
const ROOT = new URL('./', import.meta.url);
const argv = process.argv.slice(2);
const flag = (n) => argv.includes('--' + n);
const opt = (n, d) => (argv.find((a) => a.startsWith(`--${n}=`)) ?? `--${n}=${d}`).split('=')[1];
const ymd = (t) => new Date(t * 1000).toISOString().slice(0, 10);
const NOT_INCOME = /bitcoin|\bether(eum)?\b|crypto|\bgold\b|\bsilver\b|\boil\b|commodit|futures|黃金|白銀|比特幣|以太|期貨|原油/i;

// ---------- 當時可知的「高息穩定」篩選（與 screen.mjs 同一套門檻；規模無歷史數據，不篩） ----------

function volAt(a, T) {
  const j = lastIdx(a, T);
  if (j < 0) return null;
  const rets = [];
  for (let i = j; i > 0 && a.t[i] > T - 3 * YEAR; i--) {
    if (a.t[i] - a.t[i - 1] > 6 * DAY) continue;
    rets.push(Math.log(a.c[i] / a.c[i - 1]));
  }
  if (rets.length < 120) return null;
  const m = rets.reduce((x, y) => x + y, 0) / rets.length;
  return Math.sqrt(rets.reduce((x, y) => x + (y - m) ** 2, 0) / rets.length) * Math.sqrt(252);
}

export function screenAt(a, T, th) {
  const p = px(a, T);
  if (p == null) return null;
  const years = (T - a.first) / YEAR;
  let ttm = 0, n = 0, prev = 0;
  for (const [t, amt] of a.divs) {
    if (t > T - YEAR && t <= T) { ttm += amt; n++; }
    else if (t > T - 2 * YEAR && t <= T - YEAR) prev += amt;
  }
  const net = (ttm / p) * (1 - (a.wht ?? 0));
  const pxYr = years > 0 ? Math.pow(p / a.c[0], 1 / years) - 1 : null;
  const p3 = px(a, T - 3 * YEAR);
  const px3 = p3 ? Math.pow(p / p3, 1 / 3) - 1 : null;
  const cut = years >= 2 && prev > 0 ? ttm / prev - 1 : null;
  const ok = years >= th.minYears && net >= th.minNetYield && net <= 0.4 && pxYr != null && pxYr >= th.maxPriceDeclinePerYear
    && (px3 == null || px3 >= th.maxPriceDeclinePerYear) && (cut == null || cut >= th.maxTtmDividendCut);
  return { ok, net, n, years, pxYr, px3, cut };
}

// ---------- 模擬組合 ----------

// decide(k, T) 回傳目標比例 Map（代號→比例，總和可少於 1，餘數為現金，回報當 0）或 null（不換，讓持倉自然變動）
export function simulate(by, ends, k0, k1, decide, settings, spread) {
  let hold = new Map(), cash = 1;
  const rows = [];
  for (let k = k0; k <= k1; k++) {
    const T = ends[k], T1 = ends[k + 1];
    let V = cash;
    for (const v of hold.values()) V += v;
    let cost = 0;
    const tgt = decide(k, T);
    if (tgt) {
      const want = new Map();
      for (const [s, w] of tgt) if (w > 0 && by.get(s) && at(by.get(s), T) != null) want.set(s, (want.get(s) ?? 0) + w);
      for (const s of new Set([...want.keys(), ...hold.keys()])) {
        const d = Math.abs((want.get(s) ?? 0) * V - (hold.get(s) ?? 0));
        if (d > 1e-12) cost += d * costRate(by.get(s), T, settings, spread);
      }
      const V2 = V - cost;
      hold = new Map([...want].map(([s, w]) => [s, w * V2]));
      cash = V2 - [...hold.values()].reduce((x, y) => x + y, 0);
    }
    let inc = 0;
    for (const [s, val] of [...hold]) {
      const a = by.get(s), v0 = at(a, T), v1 = at(a, T1);
      if (v0 == null || v1 == null) { cash += val; hold.delete(s); continue; } // 數據中斷：當作賣出持現金
      const p0 = px(a, T);
      let d = 0;
      for (const [t, amt] of a.divs) if (t > T && t <= T1) d += amt * (1 - (a.wht ?? 0));
      inc += (val * d) / p0;
      hold.set(s, (val * v1) / v0);
    }
    let Vn = cash;
    for (const v of hold.values()) Vn += v;
    rows.push({ t: T, tEnd: T1, ret: Vn / V - 1, inc: inc / V, cost: cost / V, held: [...hold.keys()] });
  }
  return rows;
}

function metrics(rows) {
  if (!rows.length) return null;
  const t0 = rows[0].t, t1 = rows[rows.length - 1].tEnd;
  const s = stats(rows.map((r) => r.ret), t0, t1);
  const half = Math.floor(rows.length / 2);
  const part = (rs) => stats(rs.map((r) => r.ret), rs[0].t, rs[rs.length - 1].tEnd)?.cagr;
  const years = {};
  for (const r of rows) {
    const y = new Date((r.tEnd - DAY) * 1000).getUTCFullYear();
    (years[y] ??= []).push(r.ret);
  }
  const full = Object.fromEntries(Object.entries(years).filter(([, rs]) => rs.length === 12).map(([y, rs]) => [y, rs.reduce((v, r) => v * (1 + r), 1) - 1]));
  const yv = Object.values(full);
  return {
    ...s, h1: part(rows.slice(0, half)), h2: part(rows.slice(half)), byYear: full,
    worstYear: yv.length ? Math.min(...yv) : null, posYears: yv.filter((x) => x >= 0).length, nYears: yv.length,
    incYr: rows.reduce((x, r) => x + r.inc, 0) / s.years, costYr: rows.reduce((x, r) => x + r.cost, 0) / s.years,
    from: ymd(t0), to: ymd(t1),
  };
}

// ---------- 策略（看結果前已定好） ----------

const isDec = (T) => new Date(T * 1000).getUTCMonth() === 11;
const W = (pairs) => new Map(pairs);
const eq = (syms) => W(syms.map((s) => [s, 1 / syms.length]));

export function buildStrategies(ctx) {
  const { by, ends, assets, th } = ctx;
  const has = (s) => by.has(s);
  const tr = (s, k, n) => { const a = by.get(s); const v1 = a && at(a, ends[k]), v0 = a && at(a, ends[k - n]); return v1 != null && v0 != null ? v1 / v0 - 1 : null; };
  const aboveSma = (s, k) => {
    const a = by.get(s); let sum = 0;
    for (let i = 0; i < 10; i++) { const v = at(a, ends[k - i]); if (v == null) return null; sum += v; }
    return at(a, ends[k]) > sum / 10;
  };
  const SAFE = 'SHY';
  // 只在信號改變時才交易（減少成本）
  const onChange = (fn) => { let last = null; return (k, T) => { const m = fn(k, T); if (!m) return null; const key = [...m].map(([s, w]) => s + ':' + w.toFixed(4)).sort().join(); if (key === last) return null; last = key; return m; }; };
  const once = (m) => (k) => (k === ctx.k0Now ? m : null);
  const yearly = (fn) => (k, T) => (k === ctx.k0Now || isDec(T) ? fn(k, T) : null);

  // 雷達篩選
  const pick = (T, { n = 10, market = null, monthly = false, kind = null, pinned = false, by: order = 'yield' } = {}) => {
    const c = [];
    for (const a of assets) {
      if (market && a.market !== market) continue;
      if (kind && (a.kind ?? 'etf') !== kind) continue;
      if (pinned && a.group === 'universe') continue;
      const s = screenAt(a, T, th);
      if (!s?.ok || (monthly && s.n < 11)) continue;
      c.push({ sym: a.symbol, s, vol: order === 'vol' ? volAt(a, T) : null });
    }
    if (order === 'vol') c.sort((x, y) => (x.vol ?? 9) - (y.vol ?? 9));
    else c.sort((x, y) => y.s.net - x.s.net);
    return c.slice(0, n).map((x) => x.sym);
  };
  const radar = (o) => yearly((k, T) => { const s = pick(T, o); return s.length ? eq(s) : null; });
  // 每隻低於 10 個月線就把它那份轉去 SHY
  const withTrend = (getSet) => {
    let set = [];
    return onChange((k, T) => {
      const s2 = getSet(k, T);
      if (s2) set = s2;
      if (!set.length) return null;
      const m = new Map();
      for (const s of set) { const up = aboveSma(s, k); const to = up === false ? SAFE : s; m.set(to, (m.get(to) ?? 0) + 1 / set.length); }
      return m;
    });
  };
  const trend1 = (s) => onChange((k) => W([[aboveSma(s, k) === false ? SAFE : s, 1]]));
  const INCOME = ['SPHD', 'DGRW', 'DIVO', 'PEY', '3110.HK', '3070.HK'].filter(has);
  const BROAD = ['SPY', 'QQQ', 'DIA', '2800.HK', 'EFA', 'VEA', 'EEM', 'VWO', 'EWJ', 'VGK'].filter(has);
  const INTL = ['SPY', 'EFA', 'VEA', '2800.HK'].filter(has);

  return [
    { id: 'spy', g: '對照', name: '一直持有 SPY', need: ['SPY'], long: true, d: once(W([['SPY', 1]])) },
    { g: '對照', name: '一直持有 2800（盈富）', need: ['2800.HK'], long: true, d: once(W([['2800.HK', 1]])) },
    { id: 'shy', g: '對照', name: '一直持有 SHY（短期美債）', need: ['SHY'], long: true, d: once(W([['SHY', 1]])) },
    { g: '1 雷達篩選', name: '高息穩定，息率最高 10 隻，每年換', d: radar({ n: 10 }) },
    { g: '1 雷達篩選', name: '同上，5 隻', d: radar({ n: 5 }) },
    { g: '1 雷達篩選', name: '同上，20 隻', d: radar({ n: 20 }) },
    { g: '1 雷達篩選', name: '同上，只限港股 10 隻', d: radar({ n: 10, market: 'HK' }) },
    { g: '1 雷達篩選', name: '同上，只限美股 10 隻', d: radar({ n: 10, market: 'US' }) },
    { g: '1 雷達篩選', name: '同上，只揀月派 10 隻', d: radar({ n: 10, monthly: true }) },
    { g: '1 雷達篩選', name: '高息穩定中波幅最低 10 隻', d: radar({ n: 10, by: 'vol' }) },
    { g: '1 雷達篩選', name: '同上，只揀 ETF 10 隻（偏差較細）', d: radar({ n: 10, kind: 'etf' }) },
    { g: '1 雷達篩選', name: '同上，只揀固定名單 10 隻', d: radar({ n: 10, pinned: true }) },
    { g: '1 雷達篩選', name: '息率最高 10 隻＋每隻趨勢過濾', need: [SAFE], d: withTrend((k, T) => (k === ctx.k0Now || isDec(T) ? pick(T, { n: 10 }) : null)) },
    { g: '2 趨勢過濾', name: 'SPY，低於 10 個月線轉 SHY', need: ['SPY', SAFE], long: true, d: trend1('SPY') },
    { g: '2 趨勢過濾', name: '2800，低於 10 個月線轉 SHY', need: ['2800.HK', SAFE], long: true, d: trend1('2800.HK') },
    { g: '2 趨勢過濾', name: '收息 ETF 均分＋每隻趨勢過濾', need: [SAFE], long: true, d: withTrend((k) => (k === ctx.k0Now ? INCOME : null)), note: INCOME.join('、') },
    { id: 'mix6040', g: '3 固定組合', name: 'SPY 60%＋IEF 40%，每年再平衡', need: ['SPY', 'IEF'], long: true, d: yearly(() => W([['SPY', 0.6], ['IEF', 0.4]])) },
    { id: 'mix5050', g: '3 固定組合', name: 'SPY 50%＋SHY 50%，每年再平衡', need: ['SPY', SAFE], long: true, d: yearly(() => W([['SPY', 0.5], [SAFE, 0.5]])) },
    { g: '3 固定組合', name: '收息 ETF 均分，每年再平衡', long: true, d: yearly(() => eq(INCOME)), note: INCOME.join('、') },
    { id: 'inc7030', g: '3 固定組合', name: '收息 ETF 70%＋SHY 30%', need: [SAFE], long: true, d: yearly(() => W([...INCOME.map((s) => [s, 0.7 / INCOME.length]), [SAFE, 0.3]])) },
    { g: '4 動量（只用大市指數）', name: '雙重動量：12 個月最強大市，跑輸 SHY 就轉 IEF', need: ['IEF', SAFE], long: true, d: onChange((k) => {
      const best = INTL.map((s) => [s, tr(s, k, 12)]).filter(([, r]) => r != null).sort((x, y) => y[1] - x[1])[0];
      const safe = tr(SAFE, k, 12);
      return W([[best && safe != null && best[1] > safe ? best[0] : 'IEF', 1]]);
    }), note: INTL.join('、') },
    { g: '4 動量（只用大市指數）', name: '強積金式：6 個月最強大市指數，跑輸 SHY 就轉 SHY', need: [SAFE], long: true, d: onChange((k) => {
      const best = BROAD.map((s) => [s, tr(s, k, 6)]).filter(([, r]) => r != null).sort((x, y) => y[1] - x[1])[0];
      const safe = tr(SAFE, k, 6);
      return W([[best && safe != null && best[1] > safe ? best[0] : SAFE, 1]]);
    }), note: BROAD.join('、') },
  ];
}

// ---------- 報告 ----------

const pct = (x, d = 1) => (x == null || !Number.isFinite(x) ? '—' : (x * 100).toFixed(d) + '%');
const spct = (x, d = 1) => (x == null || !Number.isFinite(x) ? '—' : (x >= 0 ? '+' : '') + (x * 100).toFixed(d) + '%');
export const hits = (m) => !!m && m.cagr >= 0.08 && m.h1 >= 0.05 && m.h2 >= 0.05 && m.mdd >= -0.25;

function report(res, meta) {
  const L = ['# 收息策略回測：哪些方法每年有 8–10%', '', `運行：${meta.generated.slice(0, 16).replace('T', ' ')} UTC　數據：${meta.mode}`, ''];
  if (meta.mock) L.push('**⚠️ 這是模擬數據，數字沒有意義，只用來測試程式。**', '');
  const c = res.find((r) => r.m)?.m;
  L.push(`- 共同期間：${c?.from ?? '—'} 至 ${c?.to ?? '—'}（「雷達篩選」要 3 年紀錄，所以由 2019 年底開始；包括 2020 年疫市及 2022 年加息跌市）`);
  L.push('- 「較長期間」：不用 3 年紀錄的方法，由 2017 年底開始再計一次');
  L.push(`- 成本：富途收費＋買賣差價 ${pct(meta.spread, 2)}；美股派息扣 30% 稅；港股股票計印花稅；現金回報當 0`);
  L.push('- **穩定達標**＝每年 8% 以上，而且前、後半段各自 5% 以上，最大跌幅不超過 25%', '');
  L.push('**⚠️ 結果偏好看**：名單是今日的倖存者（已淘汰、除牌的不在內）；規模沒有歷史數據，未能按當時規模篩選；只有近 10 年數據。', '');
  const ok = res.filter((r) => hits(r.m));
  L.push(`**結論**：${ok.length ? `穩定達標 ${ok.length} 個：${ok.map((r) => r.name).join('；')}` : '沒有一個方法穩定達標'}。`, '');
  L.push('| 方法 | 每年回報 | 最大跌幅 | 波幅 | 最差一年 | 正回報年數 | 前半段 | 後半段 | 稅後息收／年 | 成本／年 | 較長期間每年 | 穩定達標 |', '|---|---|---|---|---|---|---|---|---|---|---|---|');
  let g = null;
  for (const r of res) {
    if (r.g !== g) { g = r.g; L.push(`| **${g}** | | | | | | | | | | | |`); }
    const m = r.m;
    if (!m) { L.push(`| ${r.name} | 數據不足${r.missing ? '（缺 ' + r.missing + '）' : ''} | | | | | | | | | | |`); continue; }
    L.push(`| ${r.name} | ${spct(m.cagr)} | ${pct(m.mdd)} | ${pct(m.vol)} | ${spct(m.worstYear)} | ${m.posYears}/${m.nYears} | ${spct(m.h1)} | ${spct(m.h2)} | ${pct(m.incYr)} | ${pct(m.costYr, 2)} | ${spct(r.ml?.cagr)} | ${hits(m) ? '✓' : ''} |`);
  }
  const ys = [...new Set(res.flatMap((r) => Object.keys(r.m?.byYear ?? {})))].sort();
  L.push('', '## 每年回報', '', '| 方法 | ' + ys.join(' | ') + ' |', '|---|' + ys.map(() => '---').join('|') + '|');
  for (const r of res) if (r.m) L.push(`| ${r.name} | ${ys.map((y) => spct(r.m.byYear[y], 0)).join(' | ')} |`);
  for (const [title, list] of [['息率最高 10 隻', meta.picks], ['只揀 ETF 10 隻', meta.picksEtf]]) {
    L.push('', `## 雷達篩選每年揀了甚麼（${title}）`, '');
    for (const [y, s] of list) L.push(`- ${y}：${s.map((x) => x.replace('.HK', '') + ' ' + (meta.names.get(x) ?? '')).join('、') || '沒有合格'}`);
  }
  if (meta.issues.length) L.push('', `## 數據疑似錯誤（已處理）`, '', meta.issues.slice(0, 40).map(([s, x]) => `${s.replace('.HK', '')}（${x.join('、')}）`).join('、'));
  const notes = res.filter((r) => r.note);
  if (notes.length) L.push('', '## 組合成分', '', ...notes.map((r) => `- ${r.name}：${r.note}`));
  L.push('', '## 怎樣看', '', '- **前半段／後半段**：把期間平分兩段各自計。兩段都好才較可信，只有一段好多數是碰巧。', '- **稅後息收／年**：每年實際收到的稅後派息，佔組合價值的百分比（不包括股價升跌）。', '- **最差一年**：完整曆年中最差的一年。', '- 方法在看結果之前已定好。不要按結果再挑選或微調，否則會變成「事後揀贏家」。', '', '只是資料整理，不是投資建議。過去表現不代表將來。', '');
  return L.join('\n');
}

// ---------- 自測 ----------

function selftest(settings) {
  const checks = [];
  const near = (a, b, tol = 1e-6) => a != null && Math.abs(a - b) <= tol;
  const build = (symbol, monthly, div = 0, wht = 0, market = 'US') => {
    const prices = [], divs = [];
    let c = 100;
    for (let m = 0; m < monthly.length; m++) {
      const y = 2016 + Math.floor(m / 12), mo = m % 12;
      const days = new Date(Date.UTC(y, mo + 1, 0)).getUTCDate();
      const s0 = c, e0 = c * (1 + monthly[m]);
      for (let d = 1; d <= days; d++) {
        const t = Date.UTC(y, mo, d) / 1000, wd = new Date(t * 1000).getUTCDay();
        if (wd === 0 || wd === 6) continue;
        prices.push([t, s0 + (e0 - s0) * (d / days)]);
      }
      c = e0;
      if (div) divs.push([Date.UTC(y, mo, 15) / 1000, div * c / 100]);
    }
    return prepare({ symbol, market, kind: 'etf', group: 'universe', wht }, { prices, divs });
  };
  const N = 72;
  const A = build('A', Array(N).fill(0.01));
  const S = build('SHY', Array(N).fill(0.002), 0, 0.3);
  const { ends } = monthEnds([A, S]);
  const by = new Map([['A', A], ['SHY', S]]);
  // 每月 +1%，一直持有，不計成本 → 每年 12.68%
  let rows = simulate(by, ends, 1, 60, (k) => (k === 1 ? new Map([['A', 1]]) : null), settings, 0);
  let m = metrics(rows);
  checks.push(['持有每月 +1% → 每年 12.7%', near(m.cagr, 1.01 ** 12 - 1, 0.002)], ['完整年份', m.nYears >= 4 && m.posYears === m.nYears]);
  // 成本只在換馬時扣
  rows = simulate(by, ends, 1, 30, (k) => (k === 1 ? new Map([['A', 1]]) : k === 10 ? new Map([['SHY', 1]]) : null), settings, 0.002);
  const fee = (sym, k) => costRate(by.get(sym), ends[k], settings, 0.002);
  checks.push(['第一次買入成本', near(rows[0].cost, fee('A', 1), 1e-9)], ['換馬成本兩邊', near(rows[9].cost, fee('A', 10) + fee('SHY', 10) * (1 - 0), 2e-4) && rows[5].cost === 0]);
  // 股息收入：每月派 0.5%（稅 30%）→ 息收每年約 4.2%
  const D = build('D', Array(N).fill(0), 0.5, 0.3);
  rows = simulate(new Map([['D', D]]), monthEnds([D]).ends, 1, 40, (k) => (k === 1 ? new Map([['D', 1]]) : null), settings, 0);
  checks.push(['稅後息收', near(metrics(rows).incYr, 0.042, 0.002)]);
  // 篩選：派 0.5%／月、價不變 → 合格；每年跌 5% → 不合格
  const th = { minYears: 3, minNetYield: 0.03, maxPriceDeclinePerYear: -0.015, maxTtmDividendCut: -0.3 };
  const E = build('E', Array(N).fill(0.95 ** (1 / 12) - 1), 0.8, 0);
  const T = monthEnds([D]).ends[48];
  checks.push(['篩選合格（息率 6%）', screenAt(build('H', Array(N).fill(0), 0.5, 0), T, th)?.ok === true], ['篩選：賺息蝕價不合格', screenAt(E, T, th)?.ok === false]);
  checks.push(['篩選：未滿 3 年不合格', screenAt(build('Y', Array(N).fill(0), 0.5, 0), monthEnds([D]).ends[30], th)?.ok === false]);
  // 數據中斷 → 當作持現金
  const X = build('X', Array(20).fill(0.01));
  rows = simulate(new Map([['X', X]]), monthEnds([A]).ends, 1, 30, (k) => (k === 1 ? new Map([['X', 1]]) : null), settings, 0);
  checks.push(['數據中斷轉現金', rows[25].ret === 0 && rows[25].held.length === 0]);
  // 達標定義
  checks.push(['達標定義', hits({ cagr: 0.09, h1: 0.06, h2: 0.08, mdd: -0.2 }) && !hits({ cagr: 0.12, h1: 0.2, h2: 0.02, mdd: -0.2 }) && !hits({ cagr: 0.1, h1: 0.1, h2: 0.1, mdd: -0.3 })]);
  let ok = true;
  for (const [n, p] of checks) { console.log((p ? '✓ ' : '✗ ') + n); if (!p) ok = false; }
  console.log(ok ? `\n自測 ${checks.length} 項全部通過` : '\n自測有錯');
  process.exit(ok ? 0 : 1);
}

// ---------- 主程式 ----------

function main() {
  const cfg = JSON.parse(readFileSync(new URL('./etfs.json', ROOT), 'utf8'));
  const settings = cfg.settings;
  if (flag('selftest')) return selftest(settings);
  const mock = flag('mock');
  const spread = Number(opt('spread', '0.2')) / 100;
  const { metas, raws } = mock ? loadMock() : loadReal(cfg);
  if (!raws.size) {
    const msg = '# 收息策略回測：未能運行\n\n找不到 data/cache/ 的歷史數據。請先運行一次「收息 ETF 雷達」，再運行這個回測。\n';
    writeFileSync(new URL('./strategies_summary.md', ROOT), msg);
    console.log(msg);
    process.exit(2);
  }
  const by = new Map();
  const assets = []; // 雷達篩選的範圍：與雷達一樣，但剔除槓桿、現金類、美元櫃台、商品及加密貨幣
  for (const m of metas) {
    const raw = raws.get(m.symbol);
    if (!raw || isUsdCounterSym(m)) continue;
    const a = prepare(m, raw, settings.divFx);
    if (!a) continue;
    by.set(m.symbol, a);
    if (!m.leveraged && m.group !== 'cash' && m.group !== 'benchmark' && !NOT_INCOME.test(m.name ?? '')) assets.push(a);
  }
  const { ends, lastT } = monthEnds([...by.values()]);
  let k1 = ends.length - 2;
  while (k1 >= 0 && ends[k1 + 1] > lastT) k1--;
  const kOf = (iso) => ends.findIndex((e) => ymd(e) === iso);
  const kCommon = kOf('2019-12-31'), kLong = kOf('2017-12-31');
  const ctx = { by, ends, assets, th: settings.thresholds, k0Now: kCommon };
  const names = new Map(metas.map((m) => [m.symbol, m.name]));
  const run = (k0, ix) => {
    ctx.k0Now = k0;
    const st = buildStrategies(ctx)[ix];
    return metrics(simulate(by, ends, k0, k1, st.d, settings, spread));
  };
  const list = buildStrategies(ctx);
  const res = list.map((st, ix) => {
    const missing = (st.need ?? []).filter((s) => !by.has(s));
    if (missing.length || kCommon < 0) return { ...st, m: null, missing: missing.join('、') };
    const m = run(kCommon, ix);
    const ml = st.long && kLong >= 12 ? run(kLong, ix) : null;
    console.log(`${st.name}：${spct(m?.cagr)}，最大跌幅 ${pct(m?.mdd)}${hits(m) ? '　✓ 穩定達標' : ''}`);
    return { ...st, m, ml };
  });
  // 記錄雷達篩選每年揀了甚麼
  ctx.k0Now = kCommon;
  const picks = [], picksEtf = [];
  for (let k = kCommon; k <= k1; k++) {
    if (k !== kCommon && !isDec(ends[k])) continue;
    const s = [];
    for (const a of assets) { const r = screenAt(a, ends[k], ctx.th); if (r?.ok) s.push([a.symbol, r.net, (a.kind ?? 'etf') === 'etf']); }
    s.sort((x, y) => y[1] - x[1]);
    const y = String(+ymd(ends[k]).slice(0, 4) + 1);
    picks.push([y, s.slice(0, 10).map((x) => x[0])]);
    picksEtf.push([y, s.filter((x) => x[2]).slice(0, 10).map((x) => x[0])]);
  }
  const text = report(res, { generated: new Date().toISOString(), mode: mock ? '模擬數據' : '真實數據（收息 ETF 雷達緩存）', mock, spread, picks, picksEtf, names, issues: [...by.values()].filter((a) => a.issues?.length).map((a) => [a.symbol, a.issues]) });
  mkdirSync(new URL('./debug/', ROOT), { recursive: true });
  writeFileSync(new URL('./debug/strategies_report.md', ROOT), text);
  writeFileSync(new URL('./strategies_summary.md', ROOT), text);
  // 網站「參考組合」用：只放股債組合及對照（雷達篩選未達標，不放）
  if (!mock) {
    const SHOW = { mix5050: 'SPY 50%＋SHY 50%', mix6040: 'SPY 60%＋IEF 40%', inc7030: '收息 ETF 70%＋SHY 30%', spy: '全部 SPY', shy: '全部 SHY（短期美債）' };
    const r5 = (x) => (x == null || !Number.isFinite(x) ? null : Math.round(x * 1e4) / 1e4);
    const items = Object.entries(SHOW).map(([id, label]) => {
      const r = res.find((x) => x.id === id);
      if (!r?.m) return null;
      return { id, label, note: r.note ?? null, cagr: r5(r.m.cagr), worstYear: r5(r.m.worstYear), mdd: r5(r.m.mdd), income: r5(r.m.incYr), h1: r5(r.m.h1), h2: r5(r.m.h2), longCagr: r5(r.ml?.cagr) };
    }).filter(Boolean);
    const m0 = res.find((x) => x.m)?.m;
    mkdirSync(new URL('./data/', ROOT), { recursive: true });
    writeFileSync(new URL('./data/strategies.json', ROOT), JSON.stringify({ generated: new Date().toISOString(), from: m0?.from, to: m0?.to, deposit: settings.deposit.rate, items }));
  }
  console.log('已寫入 debug/strategies_report.md');
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
