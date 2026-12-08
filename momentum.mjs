// 收息雷達：強積金規則回測（每月排名、持有第 1 名）
// 把強積金雷達的輪動規則套用到收息雷達的 ETF 及股票，看「第 1 名」是否同樣跑贏。
// 用法：
//   node momentum.mjs              讀 data/cache/（GitHub Actions 由「收息 ETF 雷達」的緩存取回）
//   node momentum.mjs --mock       用模擬數據跑一次全流程（數字沒有意義）
//   node momentum.mjs --selftest   用已知答案檢查計算
//   --spread=0.2                   假設買賣差價 0.2%（每次買或賣各計一半）
// 輸出：debug/momentum_report.md（完整報告）、momentum_summary.md（運行頁面摘要）
// 只讀數據，不改動 data/report.json、data/state.json 或網站。只是資料整理，不是投資建議。

import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { buyCostPct } from './screen.mjs';

const DAY = 86400;
const YEAR = 365.25 * DAY;
const ROOT = new URL('./', import.meta.url);
const argv = process.argv.slice(2);
const flag = (n) => argv.includes('--' + n);
const opt = (n, d) => (argv.find((a) => a.startsWith(`--${n}=`)) ?? `--${n}=${d}`).split('=')[1];

// 強積金只排股票基金；這裏同樣剔除債券、貨幣、商品、加密貨幣類（按英文／中文名稱關鍵字）
export const NON_EQUITY = /bond|treasury|t-?bill|\bmuni(cipal)?\b|money market|floating rate|mortgage|aggregate|\bcredit\b|\bloans?\b|preferred|high yield|fixed income|ultra short|\btips\b|inflation|bitcoin|\bether(eum)?\b|crypto|\bgold\b|\bsilver\b|\boil\b|commodit|futures|債|貨幣|現金|黃金|白銀|比特幣|以太|期貨|原油|商品/i;

// 港股 ETF 美元櫃台（9000–9999）與港元櫃台是同一隻基金，剔除以免重複
export const isUsdCounterSym = (m) => m.market === 'HK' && (m.kind ?? 'etf') === 'etf' && /^9\d{3}\.HK$/.test(m.symbol);

// ---------- 數據準備 ----------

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

// 稅後總回報指數（派息扣預扣稅後即時再投資）。只用最後一段連續日線（更早的月線不用）
export function prepare(meta, raw, divFx = {}) {
  let p = (raw?.prices ?? []).filter(([, c]) => c > 0);
  let s = 0;
  for (let i = 1; i < p.length; i++) if (p[i][0] - p[i - 1][0] > 10 * DAY) s = i;
  const cl = cleanTicks(p.slice(s));
  const br = cutBreaks(cl);
  p = br.p;
  if (p.length < 60) return null;
  const issues = [];
  if (cl.removed) issues.push(`刪除 ${cl.removed} 日錯價`);
  if (br.cutAt) issues.push(`${new Date(br.cutAt * 1000).toISOString().slice(0, 10)} 前的數據不用（價格斷層）`);
  const fx = divFx[meta.symbol] ?? 1;
  const keep = 1 - (meta.wht ?? 0);
  const divs = (raw.divs ?? []).filter(([t]) => t > p[0][0]).sort((a, b) => a[0] - b[0]);
  const n = p.length;
  const t = new Float64Array(n), v = new Float64Array(n), c = new Float64Array(n);
  t[0] = p[0][0]; v[0] = 1; c[0] = p[0][1];
  let j = 0, badDiv = 0;
  const kept = [];
  for (let i = 1; i < n; i++) {
    let d = 0;
    while (j < divs.length && divs[j][0] <= p[i][0]) {
      const amt = divs[j][1] * fx;
      if (amt > 0.3 * p[i - 1][1]) badDiv++; // 單次派息超過股價 30%，當作數據錯誤
      else { d += amt * keep; kept.push([divs[j][0], amt]); }
      j++;
    }
    t[i] = p[i][0]; c[i] = p[i][1];
    v[i] = v[i - 1] * (p[i][1] + d) / p[i - 1][1];
  }
  if (badDiv) issues.push(`略過 ${badDiv} 次異常派息`);
  return { ...meta, t, v, c, divs: kept, first: t[0], last: t[n - 1], badDiv, issues };
}

// 某日（或之前最近一個交易日）的指數；超過 7 日沒有價格（未上市、停牌或已停止）回傳 null
export function lastIdx(a, T) {
  if (T < a.first || T > a.last + 7 * DAY) return -1;
  let lo = 0, hi = a.t.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (a.t[mid] <= T) lo = mid;
    else hi = mid - 1;
  }
  return T - a.t[lo] > 7 * DAY ? -1 : lo;
}
export const at = (a, T) => { const i = lastIdx(a, T); return i < 0 ? null : a.v[i]; };
export const px = (a, T) => { const i = lastIdx(a, T); return i < 0 ? null : a.c[i]; };

// ---------- 回測 ----------

const monthEnd = (y, m) => Date.UTC(y, m + 1, 0) / 1000; // 該月最後一日（UTC 午夜，與緩存的日期鍵相同）

export function monthEnds(assets) {
  const lo = Math.min(...assets.map((a) => a.first));
  const hi = Math.max(...assets.map((a) => a.last));
  const d = new Date(lo * 1000);
  const out = [];
  for (let y = d.getUTCFullYear(), m = d.getUTCMonth(); ; m++) {
    const e = monthEnd(y + Math.floor(m / 12), m % 12);
    if (e > hi) break;
    out.push(e);
  }
  return { ends: out, lastT: hi };
}

// 單邊交易成本（佔交易金額）：富途收費（etfs.json）＋一半買賣差價
export function costRate(a, T, settings, spread) {
  const p = px(a, T);
  const fee = p ? buyCostPct(a.market, p, settings, a.kind) : 0.002;
  return fee + spread / 2;
}

// 一個規則在一組標的上的每月結果
// rule：{ L 回看月數, w 持有比例（第 1、2…名）, delay 轉換延誤日數, cost 是否計成本, abs 第 1 名升幅負數時改持現金 }
export function runRule(assets, ends, k0, k1, rule, settings, spread) {
  const rows = [];
  let prev = new Map();
  for (let k = k0; k <= k1; k++) {
    const sig = ends[k], ex = ends[k] + rule.delay * DAY, nx = ends[k + 1] + rule.delay * DAY;
    const elig = [];
    for (const a of assets) {
      const v0 = at(a, ends[k - rule.L]), v1 = at(a, sig), e0 = at(a, ex), e1 = at(a, nx);
      if (v0 == null || v1 == null || e0 == null || e1 == null) continue;
      elig.push({ a, score: v1 / v0 - 1, ret: e1 / e0 - 1 });
    }
    if (!elig.length) continue;
    elig.sort((x, y) => y.score - x.score);
    const w = new Map();
    rule.w.forEach((wt, i) => {
      const e = elig[i];
      if (!e) return;
      if (rule.abs && e.score < 0) return; // 留作現金（回報當 0）
      w.set(e.a.symbol, (w.get(e.a.symbol) ?? 0) + wt);
    });
    let ret = 0;
    for (const e of elig) if (w.has(e.a.symbol)) ret += w.get(e.a.symbol) * e.ret;
    let cost = 0;
    if (rule.cost) {
      const syms = new Set([...w.keys(), ...prev.keys()]);
      for (const s of syms) {
        const dw = Math.abs((w.get(s) ?? 0) - (prev.get(s) ?? 0));
        if (dw > 1e-9) cost += dw * costRate(assets.find((x) => x.symbol === s), ex, settings, spread);
      }
    }
    const ew = elig.reduce((x, e) => x + e.ret, 0) / elig.length;
    const top = elig[0].a.symbol;
    rows.push({ t: ex, tEnd: nx, ret: (1 - cost) * (1 + ret) - 1, gross: ret, cost, ew, n: elig.length, top: w.size ? [...w.keys()][0] : '現金', changed: [...w.keys()].sort().join() !== [...prev.keys()].sort().join(), elig });
    prev = w;
  }
  return rows;
}

export function stats(rets, t0, t1) {
  if (!rets.length) return null;
  const years = (t1 - t0) / YEAR;
  let v = 1, peak = 1, mdd = 0;
  for (const r of rets) {
    v *= 1 + r;
    peak = Math.max(peak, v);
    mdd = Math.min(mdd, v / peak - 1);
  }
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const sd = Math.sqrt(rets.reduce((a, b) => a + (b - mean) ** 2, 0) / rets.length);
  return { cagr: years > 0 ? Math.pow(v, 1 / years) - 1 : null, total: v - 1, mdd, vol: sd * Math.sqrt(12), years };
}

function summarise(rows) {
  if (!rows.length) return null;
  const t0 = rows[0].t;
  const t1 = rows[rows.length - 1].tEnd;
  const s = stats(rows.map((r) => r.ret), t0, t1);
  const ew = stats(rows.map((r) => r.ew), t0, t1);
  const ex = rows.map((r) => r.ret - r.ew);
  const m = ex.reduce((a, b) => a + b, 0) / ex.length;
  const sd = Math.sqrt(ex.reduce((a, b) => a + (b - m) ** 2, 0) / Math.max(1, ex.length - 1));
  const tail = (n) => (rows.length >= n ? stats(rows.slice(-n).map((r) => r.ret), rows[rows.length - n].t, t1)?.cagr : null);
  return {
    ...s, ew, months: rows.length,
    beat: rows.filter((r) => r.ret > r.ew).length / rows.length,
    tstat: sd > 0 ? m / (sd / Math.sqrt(ex.length)) : null,
    switches: rows.filter((r) => r.changed).length / s.years,
    costYr: rows.reduce((a, r) => a + r.cost, 0) / s.years,
    y3: tail(36), y5: tail(60),
    nMin: Math.min(...rows.map((r) => r.n)), nMax: Math.max(...rows.map((r) => r.n)),
    from: new Date(t0 * 1000).toISOString().slice(0, 10), to: new Date(t1 * 1000).toISOString().slice(0, 10),
  };
}

// 買入持有對照（SPY、2800.HK）
function holdStats(a, t0, t1, ends) {
  if (!a) return null;
  const pts = ends.filter((e) => e >= t0 && e <= t1).map((e) => at(a, e));
  if (pts.some((x) => x == null) || pts.length < 2) return null;
  const rets = pts.slice(1).map((x, i) => x / pts[i] - 1);
  return stats(rets, t0, t1);
}

// ---------- 規則及分組 ----------

const BASE = { L: 6, w: [1], delay: 0, cost: true, abs: false };
export const RULES = [
  ['基本：6 個月升幅、第 1 名 100%', BASE],
  ['A 回看 3 個月', { ...BASE, L: 3 }],
  ['A 回看 9 個月', { ...BASE, L: 9 }],
  ['A 回看 12 個月', { ...BASE, L: 12 }],
  ['B 頭 2 名 70/30', { ...BASE, w: [0.7, 0.3] }],
  ['B 頭 2 名 60/40', { ...BASE, w: [0.6, 0.4] }],
  ['B 頭 2 名 50/50', { ...BASE, w: [0.5, 0.5] }],
  ['B 頭 5 名平均', { ...BASE, w: Array(5).fill(0.2) }],
  ['B 頭 10 名平均', { ...BASE, w: Array(10).fill(0.1) }],
  ['C 遲 7 日轉換', { ...BASE, delay: 7 }],
  ['C 遲 14 日轉換', { ...BASE, delay: 14 }],
  ['D 不計成本', { ...BASE, cost: false }],
  ['E 第 1 名升幅負數就持現金', { ...BASE, abs: true }],
];

const POOLS = [
  { id: 'HK-ETF', name: '港股 ETF', f: (a) => a.market === 'HK' && a.kind === 'etf' },
  { id: 'US-ETF', name: '美股 ETF', f: (a) => a.market === 'US' && a.kind === 'etf' },
  { id: 'HK-STOCK', name: '港股股票', f: (a) => a.market === 'HK' && a.kind === 'stock' },
  { id: 'US-STOCK', name: '美股股票', f: (a) => a.market === 'US' && a.kind === 'stock' },
  { id: 'ALL', name: '全部（港美 ETF＋股票）', f: () => true },
  { id: 'PINNED', name: '固定名單（etfs.json 股票類）', f: (a) => a.group !== 'universe', minPool: 5 },
];

// 每組：共同起點（以最長回看期 12 個月及最少標的數決定）、共同終點（以最長延誤 14 日決定），所有規則同一段時間比較
export function analysePool(assets, settings, spread, minPool = 8) {
  const { ends, lastT } = monthEnds(assets);
  const maxL = Math.max(...RULES.map(([, r]) => r.L));
  const maxD = Math.max(...RULES.map(([, r]) => r.delay));
  let k0 = -1;
  for (let k = maxL; k < ends.length - 1; k++) {
    const n = assets.filter((a) => at(a, ends[k - maxL]) != null && at(a, ends[k]) != null).length;
    if (n >= minPool) { k0 = k; break; }
  }
  let k1 = ends.length - 2;
  while (k1 >= 0 && ends[k1 + 1] + maxD * DAY > lastT) k1--;
  if (k0 < 0 || k1 - k0 < 11) return null;
  const out = RULES.map(([name, rule]) => {
    const rows = runRule(assets, ends, k0, k1, rule, settings, spread);
    return { name, rule, rows, s: summarise(rows) };
  });
  // 排名分層：基本規則（6 個月、不計成本）下，第 1 名／頭 10%／中間／尾 10% 下個月的平均回報
  const base = runRule(assets, ends, k0, k1, { ...BASE, cost: false }, settings, spread);
  const layer = { r1: [], top: [], mid: [], bot: [], all: [] };
  for (const row of base) {
    const e = row.elig, n = e.length, q = Math.max(1, Math.round(n * 0.1));
    const avg = (xs) => xs.reduce((a, x) => a + x.ret, 0) / xs.length;
    layer.r1.push(e[0].ret);
    layer.top.push(avg(e.slice(0, q)));
    layer.bot.push(avg(e.slice(n - q)));
    layer.mid.push(avg(e.slice(Math.floor(n * 0.45), Math.max(Math.floor(n * 0.45) + 1, Math.ceil(n * 0.55)))));
    layer.all.push(row.ew);
  }
  const freq = {};
  for (const r of out[0].rows) freq[r.top] = (freq[r.top] ?? 0) + 1;
  const t0 = ends[k0], t1 = ends[k1 + 1];
  return { out, layer, freq, t0, t1, ends };
}

// ---------- 報告 ----------

const pct = (x, d = 1) => (x == null || !Number.isFinite(x) ? '—' : (x * 100).toFixed(d) + '%');
const spct = (x, d = 1) => (x == null || !Number.isFinite(x) ? '—' : (x >= 0 ? '+' : '') + (x * 100).toFixed(d) + '%');
const mean = (xs) => xs.reduce((a, b) => a + b, 0) / xs.length;

function poolReport(pool, res, bySym, names) {
  const L = [`## ${pool.name}`, ''];
  if (!res) return [...L, '數據不足（有 12 個月以上歷史的標的太少），未能回測。', ''];
  const b = res.out[0].s;
  const diff = b.cagr - b.ew.cagr;
  L.push(`期間 ${b.from} 至 ${b.to}（${b.years.toFixed(1)} 年、${b.months} 個月）；每月可揀 ${b.nMin}–${b.nMax} 隻。`, '');
  L.push(`**結論（基本規則，已扣成本）**：第 1 名每年 ${spct(b.cagr)}，同組平均 ${spct(b.ew.cagr)}，相差 ${spct(diff)}；${pct(b.beat, 0)} 的月份跑贏；t 值 ${b.tstat?.toFixed(2) ?? '—'}${b.tstat != null && Math.abs(b.tstat) < 2 ? '（少於 2，差距可能只是運氣）' : '（2 以上，差距較可信）'}。`, '');
  L.push('| 規則 | 每年回報 | 同組平均 | 最大跌幅 | 每年波幅 | 跑贏月份 | t 值 | 每年轉換 | 成本／年 | 近 3 年每年 | 近 5 年每年 |', '|---|---|---|---|---|---|---|---|---|---|---|');
  for (const { name, s } of res.out) {
    if (!s) { L.push(`| ${name} | — | | | | | | | | | |`); continue; }
    L.push(`| ${name} | ${spct(s.cagr)} | ${spct(s.ew.cagr)} | ${pct(s.mdd)} | ${pct(s.vol)} | ${pct(s.beat, 0)} | ${s.tstat?.toFixed(2) ?? '—'} | ${s.switches.toFixed(1)} 次 | ${pct(s.costYr, 2)} | ${spct(s.y3)} | ${spct(s.y5)} |`);
  }
  for (const sym of ['SPY', '2800.HK']) {
    const h = holdStats(bySym.get(sym), res.t0, res.t1, res.ends);
    if (h) L.push(`| 對照：一直持有 ${sym} | ${spct(h.cagr)} | | ${pct(h.mdd)} | ${pct(h.vol)} | | | 0 | 0 | | |`);
  }
  const ly = res.layer;
  L.push('', '**排名有沒有用**（6 個月升幅排名，下個月的平均回報，未計成本）', '', '| 第 1 名 | 頭 10% | 中間 10% | 尾 10% | 全組平均 |', '|---|---|---|---|---|');
  L.push(`| ${spct(mean(ly.r1), 2)} | ${spct(mean(ly.top), 2)} | ${spct(mean(ly.mid), 2)} | ${spct(mean(ly.bot), 2)} | ${spct(mean(ly.all), 2)} |`);
  L.push('', '頭 10% 明顯高過尾 10%，排名才有預測力；如果第 1 名高但頭 10% 不高，多數只是個別標的碰巧。', '');
  const big = [];
  for (const { name, rows } of res.out) for (const r of rows) for (const e of r.elig ?? []) if (e.ret > 1 && r.top === e.a.symbol) big.push(`${e.a.symbol.replace('.HK', '')} ${new Date(r.tEnd * 1000).toISOString().slice(0, 7)}（${name.split('：')[0]}，${spct(e.ret, 0)}）`);
  if (big.length) L.push('**⚠️ 持有期間單月升超過 100%（請核對是否數據錯誤）**：' + [...new Set(big)].slice(0, 10).join('、'), '');
  const top = Object.entries(res.freq).sort((a, b) => b[1] - a[1]).slice(0, 8);
  L.push('**基本規則最常持有**：' + top.map(([s, n]) => `${s.replace('.HK', '')} ${names.get(s) ?? ''}（${n} 個月）`).join('、'), '');
  return L;
}

function buildReport(results, meta) {
  const L = ['# 強積金規則回測：收息雷達的 ETF 及股票', '', `運行：${meta.generated.slice(0, 16).replace('T', ' ')} UTC　數據：${meta.mode}`, ''];
  if (meta.mode !== '真實數據（收息 ETF 雷達緩存）') L.push('**⚠️ 這是模擬數據，數字沒有意義，只用來測試程式。**', '');
  L.push(`- 讀到 ${meta.loaded} 隻（股票類 ${meta.equity} 隻）；沒有緩存 ${meta.missing} 隻；剔除債券／貨幣／商品／槓桿 ${meta.excluded} 隻；數據太短 ${meta.short} 隻`);
  L.push(`- 規則：每月最後一日按過去 N 個月稅後總回報（派息扣稅再投資）排名，買入第 1 名，持有一個月`);
  L.push(`- 成本：富途收費（etfs.json，每次 ${meta.amt.toLocaleString()} 港元）＋買賣差價 ${pct(meta.spread, 2)}；港股股票買賣各計印花稅；美股派息扣 30% 稅`);
  L.push('- 「同組平均」＝同一個月所有可揀標的平均持有，用來代表「隨便揀」的結果', '');
  L.push('**⚠️ 結果會偏好看，原因：**', '');
  L.push('- 名單是今日的倖存者：已淘汰、已除牌、已合併的標的不在數據內；美股 ETF 及個股按今日規模及息率選入');
  L.push('- 只有近 10 年日線，未包括 2008 年金融海嘯');
  L.push('- 未計港元美元匯率（聯繫匯率下影響很小）', '');
  if (meta.issues.length) L.push(`**數據疑似錯誤（已處理）${meta.issues.length} 隻**：` + meta.issues.slice(0, 30).map(([s, x]) => `${s.replace('.HK', '')}（${x.join('、')}）`).join('、') + (meta.issues.length > 30 ? ' 等' : ''), '');
  for (const { pool, res } of results) L.push(...poolReport(pool, res, meta.bySym, meta.names));
  L.push('## 怎樣看', '', '- **t 值**：第 1 名每月比同組平均多賺的部分，除以其波動。少於 2 代表差距可能只是運氣。', '- **每年轉換**：基本規則下每年換馬次數。每次換馬都要付買賣成本（強積金轉換免費，這裏不是）。', '- **同組平均**每組每條規則略有不同，因為回看期愈長，可揀的標的愈少。', '', '只是資料整理，不是投資建議。過去表現不代表將來。', '');
  return L.join('\n');
}

// ---------- 載入 ----------

export function loadReal(cfg) {
  const metas = cfg.etfs.map((e) => ({ kind: 'etf', ...e }));
  const seen = new Set(metas.map((e) => e.symbol));
  const up = new URL('./universe.json', ROOT);
  if (existsSync(up)) {
    const hk = cfg.settings.hkWht ?? {};
    for (const u of JSON.parse(readFileSync(up, 'utf8')).etfs ?? []) {
      if (!u.selected || seen.has(u.symbol)) continue;
      const kind = u.kind ?? 'etf';
      const hshare = u.market === 'HK' && kind === 'stock' && !!(u.hshare || hk[u.symbol]);
      metas.push({ symbol: u.symbol, market: u.market, kind, name: u.name, group: 'universe', leveraged: !!u.leveraged, wht: u.market === 'US' ? 0.3 : hshare ? cfg.settings.hShareWht : 0 });
    }
  }
  const raws = new Map();
  for (const m of metas) {
    try {
      const c = JSON.parse(readFileSync(new URL(`./data/cache/${m.symbol.replace(/[^A-Za-z0-9.\-]/g, '_')}.json`, ROOT), 'utf8'));
      if (c.prices?.length) raws.set(m.symbol, c);
    } catch {}
  }
  return { metas, raws };
}

export function loadMock() {
  let seed = 12345;
  const rnd = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32);
  const end = Math.floor(Date.UTC(2026, 11, 4) / 1000 / DAY) * DAY;
  const metas = [], raws = new Map();
  const add = (symbol, market, kind, group = 'universe') => {
    const years = group !== 'universe' ? 10 : 1 + rnd() * 9.5;
    const drift = (rnd() - 0.4) * 0.0008, vol = 0.006 + rnd() * 0.02, yld = rnd() * 0.08;
    const prices = [], divs = [];
    let c = 10 + rnd() * 90, lm = -1;
    for (let t = end - Math.floor(years * 365.25) * DAY; t <= end; t += DAY) {
      const d = new Date(t * 1000);
      if (d.getUTCDay() === 0 || d.getUTCDay() === 6) continue;
      c *= 1 + drift + (rnd() - 0.5) * 2 * vol;
      prices.push([t, c]);
      if (d.getUTCMonth() !== lm) { lm = d.getUTCMonth(); divs.push([t, (c * yld) / 12]); }
    }
    metas.push({ symbol, market, kind, name: symbol, group, wht: market === 'US' ? 0.3 : 0 });
    raws.set(symbol, { prices, divs });
  };
  add('SPY', 'US', 'etf', 'benchmark'); add('2800.HK', 'HK', 'etf', 'benchmark');
  for (const s of ['QQQ', 'DIA', 'EFA', 'SPHD', 'DGRW', 'DIVO', 'PEY']) add(s, 'US', 'etf', 'candidate');
  for (const s of ['3110.HK', '3070.HK']) add(s, 'HK', 'etf', 'candidate');
  for (const s of ['SHY', 'IEF']) add(s, 'US', 'etf', 'bond');
  for (let i = 0; i < 40; i++) add(`H${i}.HK`, 'HK', 'etf', i < 6 ? 'candidate' : 'universe');
  for (let i = 0; i < 60; i++) add(`UE${i}`, 'US', 'etf', i < 6 ? 'candidate' : 'universe');
  for (let i = 0; i < 30; i++) add(`${1000 + i}.HK`, 'HK', 'stock');
  for (let i = 0; i < 30; i++) add(`US${i}`, 'US', 'stock');
  metas.push({ symbol: 'TLT', market: 'US', kind: 'etf', name: 'iShares 20+ Year Treasury Bond', group: 'bond', wht: 0.3 });
  return { metas, raws };
}

// ---------- 自測 ----------

function selftest(settings) {
  const checks = [];
  const near = (a, b, tol = 1e-6) => a != null && Math.abs(a - b) <= tol;
  // 每月最後一個工作日一個價；用每日價（平日）建造
  const build = (symbol, monthly, div = 0, wht = 0, market = 'US') => {
    const prices = [], divs = [];
    let c = 100;
    for (let m = 0; m < monthly.length; m++) {
      const y = 2020 + Math.floor(m / 12), mo = m % 12;
      const days = new Date(Date.UTC(y, mo + 1, 0)).getUTCDate();
      const startC = c, endC = c * (1 + monthly[m]);
      for (let d = 1; d <= days; d++) {
        const t = Date.UTC(y, mo, d) / 1000;
        const wd = new Date(t * 1000).getUTCDay();
        if (wd === 0 || wd === 6) continue;
        prices.push([t, startC + (endC - startC) * (d / days)]);
      }
      c = endC;
      if (div) divs.push([Date.UTC(y, mo, 15) / 1000, div]);
    }
    return prepare({ symbol, market, kind: 'etf', group: 'universe', wht }, { prices, divs });
  };
  const N = 36;
  // A：頭 18 個月每月 +3%，之後每月 −1%；B：每月 +1%；C：每月 0%
  const A = build('A', Array.from({ length: N }, (_, i) => (i < 18 ? 0.03 : -0.01)));
  const B = build('B', Array(N).fill(0.01));
  const C = build('C', Array(N).fill(0));
  const { ends } = monthEnds([A, B, C]);
  checks.push(['月底日期', ends.length >= 35 && new Date(ends[1] * 1000).toISOString().slice(0, 10) === '2020-02-29']);
  const rule = { L: 6, w: [1], delay: 0, cost: false, abs: false };
  const rows = runRule([A, B, C], ends, 6, 30, rule, settings, 0);
  const first = rows[0], later = rows.find((r) => new Date(r.t * 1000).toISOString().slice(0, 7) === '2022-06');
  checks.push(['升得最多的排第 1', first.top === 'A' && first.n === 3]);
  checks.push(['走勢轉弱後換馬', later && later.top === 'B']);
  checks.push(['持有回報（A 下個月 +3%）', near(first.ret, 0.03, 0.002)]);
  checks.push(['同組平均＝三隻平均', near(first.ew, (0.03 + 0.01 + 0) / 3, 0.002)]);
  // 成本：第一次買入及每次換馬都扣
  const rc = runRule([A, B, C], ends, 6, 30, { ...rule, cost: true }, settings, 0.002);
  const fee0 = buyCostPct('US', A.c[lastIdx(A, ends[6])], settings, 'etf') + 0.001;
  checks.push(['第一次買入扣一邊成本', near(rc[0].cost, fee0, 1e-9)]);
  const sw = rc.find((r) => r.changed && r !== rc[0]);
  checks.push(['換馬扣兩邊成本', sw && sw.cost > 1.9 * fee0 && sw.cost < 2.1 * fee0 + 0.0005]);
  // 頭 2 名 70/30
  const r2 = runRule([A, B, C], ends, 6, 6, { ...rule, w: [0.7, 0.3] }, settings, 0);
  checks.push(['頭 2 名 70/30', near(r2[0].ret, 0.7 * 0.03 + 0.3 * 0.01, 0.002)]);
  // 負數持現金
  const D = build('D', Array(N).fill(-0.02));
  const r3 = runRule([D], monthEnds([D]).ends, 6, 8, { ...rule, abs: true }, settings, 0);
  checks.push(['全部下跌時持現金', r3.every((r) => r.top === '現金' && r.ret === 0)]);
  // 派息再投資（扣 30% 稅）：價不變、每月派 1 → 每月 +0.7%
  const E = build('E', Array(N).fill(0), 1, 0.3);
  checks.push(['稅後派息再投資', near(at(E, ends[13]) / at(E, ends[1]), 1.007 ** 12, 0.002)]);
  // 延誤：遲 7 日買入
  const r4 = runRule([A, B, C], ends, 6, 6, { ...rule, delay: 7 }, settings, 0);
  checks.push(['遲 7 日轉換', r4[0].top === 'A' && r4[0].t === ends[6] + 7 * DAY]);
  // 壞價清除
  const cl = cleanTicks([[1, 10], [2, 10.1], [3, 30], [4, 10.2], [5, 10.3]]);
  checks.push(['壞價清除', cl.length === 4 && !cl.some(([, c]) => c === 30)]);
  const cl2 = cleanTicks([[1, 10], [2, 10.1], [3, 100], [4, 101], [5, 99], [6, 10.2], [7, 10.3]]);
  checks.push(['連續幾日錯價清除', cl2.length === 4 && cl2.removed === 3]);
  const cl3 = cleanTicks([[1, 10], [2, 7], [3, 6.8], [4, 6.5], [5, 6.6]]);
  checks.push(['真正大跌不刪', cl3.length === 5]);
  const bk = cutBreaks([[1, 10], [2, 10.1], [3, 101], [4, 102]]);
  checks.push(['價格斷層：只用之後', bk.p.length === 2 && bk.cutAt === 3]);
  // CAGR 及最大跌幅
  const s = stats([0.1, -0.5, 0.2], 0, 3 * YEAR);
  checks.push(['每年回報', near(s.cagr, Math.pow(1.1 * 0.5 * 1.2, 1 / 3) - 1)], ['最大跌幅', near(s.mdd, -0.5)]);
  // 非股票類剔除
  checks.push(['剔除債券、TIPS 及黃金', NON_EQUITY.test('PIMCO 15+ Year U.S. TIPS Index Exchange-Traded Fund') && NON_EQUITY.test('iShares 20+ Year Treasury Bond') && NON_EQUITY.test('SPDR Gold Trust') && !NON_EQUITY.test('Goldman Sachs S&P 500 Premium Income') && !NON_EQUITY.test('Pacer US Cash Cows 100')]);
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
    const msg = '# 強積金規則回測：未能運行\n\n找不到 data/cache/ 的歷史數據。請先運行一次「收息 ETF 雷達」（它會建立緩存），再運行這個回測。\n';
    writeFileSync(new URL('./momentum_summary.md', ROOT), msg);
    console.log(msg);
    process.exit(2);
  }
  let excluded = 0, short = 0;
  const assets = [];
  for (const m of metas) {
    const raw = raws.get(m.symbol);
    if (!raw) continue;
    if (isUsdCounterSym(m)) { excluded++; continue; }
    if (m.leveraged || m.group === 'bond' || m.group === 'cash' || NON_EQUITY.test(m.name ?? '')) { excluded++; continue; }
    const a = prepare(m, raw, settings.divFx);
    if (!a) { short++; continue; }
    assets.push(a);
  }
  const bySym = new Map();
  for (const m of metas) {
    const raw = raws.get(m.symbol);
    if (raw && (m.symbol === 'SPY' || m.symbol === '2800.HK')) bySym.set(m.symbol, prepare(m, raw, settings.divFx));
  }
  const names = new Map(metas.map((m) => [m.symbol, m.name]));
  const results = POOLS.map((pool) => {
    const list = assets.filter(pool.f);
    const res = list.length ? analysePool(list, settings, spread, pool.minPool ?? 8) : null;
    console.log(`${pool.name}：${list.length} 隻 ${res ? '→ ' + spct(res.out[0].s.cagr) + '／平均 ' + spct(res.out[0].s.ew.cagr) : '→ 數據不足'}`);
    return { pool, res };
  });
  const meta = {
    generated: new Date().toISOString(), mode: mock ? '模擬數據' : '真實數據（收息 ETF 雷達緩存）',
    loaded: raws.size, equity: assets.length, missing: metas.length - raws.size, excluded, short,
    spread, amt: settings.tradeAmountHKD, bySym, names, issues: assets.filter((a) => a.issues.length).map((a) => [a.symbol, a.issues]),
  };
  const report = buildReport(results, meta);
  mkdirSync(new URL('./debug/', ROOT), { recursive: true });
  writeFileSync(new URL('./debug/momentum_report.md', ROOT), report);
  writeFileSync(new URL('./momentum_summary.md', ROOT), report);
  console.log('已寫入 debug/momentum_report.md');
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
