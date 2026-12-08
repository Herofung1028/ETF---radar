// 收息 ETF 雷達：全市場 ETF 名單探索（每週一次）
// 用法：node discover.mjs            抓真實名單，寫入 universe.json
//       node discover.mjs --selftest 用假資料檢查解析程式
// 任何一個來源失敗，都會沿用上次 universe.json 的對應部分，不會把名單清空。

import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { inflateRawSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';

const ROOT = new URL('./', import.meta.url);
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const LEVERAGED = /\b(2x|3x|4x|-1x|-2x|-3x|ultra|ultrapro|leveraged|inverse|short|bear|daily (long|short|bull|bear))\b/i;

// ---------- 美股：NASDAQ Trader 名單 ----------

const NOT_COMMON = /\b(warrants?|rights?|units?|preferred|preference|notes?|debentures?|bonds?|depositary shares? each representing .* preferred)\b|%/i;
export function parseNasdaq(txt) {
  const lines = txt.split(/\r?\n/).filter((l) => l.includes('|'));
  const head = lines.shift().split('|').map((h) => h.trim());
  const col = (n) => head.indexOf(n);
  const iSym = col('Symbol') >= 0 ? col('Symbol') : col('ACT Symbol');
  const out = [];
  for (const l of lines) {
    const f = l.split('|');
    if (f[col('Test Issue')] !== 'N') continue;
    const raw = (f[iSym] ?? '').trim();
    if (!/^[A-Z]{1,5}(\.[A-Z])?$/.test(raw)) continue;
    const name = (f[col('Security Name')] ?? '').trim();
    const etf = f[col('ETF')] === 'Y';
    if (!etf && NOT_COMMON.test(name)) continue;
    out.push({ symbol: raw.replace('.', '-'), market: 'US', kind: etf ? 'etf' : 'stock', name, leveraged: etf && LEVERAGED.test(name) });
  }
  return out;
}

// ---------- 港股：港交所證券名單（xlsx） ----------

// 港股 ETF 的美元櫃台用 9000–9999（例如 9826 是 2826 的美元櫃台）。股票不適用（9988 阿里巴巴是港元櫃台）
export const isUsdCounter = (code) => code >= 9000 && code <= 9999;

function unzip(buf) {
  let e = buf.length - 22;
  while (e >= 0 && buf.readUInt32LE(e) !== 0x06054b50) e--;
  if (e < 0) throw new Error('不是 zip 檔');
  const n = buf.readUInt16LE(e + 10);
  let p = buf.readUInt32LE(e + 16);
  const files = {};
  for (let i = 0; i < n; i++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) break;
    const method = buf.readUInt16LE(p + 10);
    const csize = buf.readUInt32LE(p + 20);
    const nlen = buf.readUInt16LE(p + 28);
    const xlen = buf.readUInt16LE(p + 30);
    const clen = buf.readUInt16LE(p + 32);
    const lho = buf.readUInt32LE(p + 42);
    const name = buf.toString('utf8', p + 46, p + 46 + nlen);
    const ds = lho + 30 + buf.readUInt16LE(lho + 26) + buf.readUInt16LE(lho + 28);
    const raw = buf.subarray(ds, ds + csize);
    files[name] = () => (method === 0 ? raw : inflateRawSync(raw)).toString('utf8');
    p += 46 + nlen + xlen + clen;
  }
  return files;
}

const unx = (s) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&#(\d+);/g, (_, d) => String.fromCharCode(+d)).replace(/&amp;/g, '&');
const texts = (xml) => [...xml.matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map((m) => unx(m[1])).join('');

export function xlsxRows(buf) {
  const files = unzip(buf);
  const shared = files['xl/sharedStrings.xml'] ? [...files['xl/sharedStrings.xml']().matchAll(/<si>([\s\S]*?)<\/si>/g)].map((m) => texts(m[1])) : [];
  const sheetName = Object.keys(files).filter((f) => /^xl\/worksheets\/sheet\d+\.xml$/.test(f)).sort()[0];
  const rows = [];
  for (const rm of files[sheetName]().matchAll(/<row[^>]*>([\s\S]*?)<\/row>/g)) {
    const row = [];
    for (const cm of rm[1].matchAll(/<c\s([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
      const ref = /r="([A-Z]+)\d+"/.exec(cm[1])?.[1] ?? 'A';
      let idx = 0;
      for (const ch of ref) idx = idx * 26 + ch.charCodeAt(0) - 64;
      const type = /t="(\w+)"/.exec(cm[1])?.[1];
      const body = cm[2] ?? '';
      const v = /<v>([\s\S]*?)<\/v>/.exec(body)?.[1];
      row[idx - 1] = type === 's' ? shared[+v] ?? '' : type === 'inlineStr' ? texts(body) : unx(v ?? '');
    }
    rows.push(row);
  }
  return rows;
}

export function parseHkex(rows) {
  const hi = rows.findIndex((r) => r.some((c) => /stock code/i.test(c ?? '')));
  if (hi < 0) throw new Error('找不到表頭');
  const head = rows[hi].map((c) => (c ?? '').toString().trim().toLowerCase());
  const col = (re) => head.findIndex((h) => re.test(h));
  const iCode = col(/stock code/);
  const iName = col(/name of securities/);
  const iCat = col(/^category/);
  const iSub = col(/sub-?category/);
  const iCur = col(/trading currency/);
  const iIsin = col(/isin/);
  const out = [];
  for (const r of rows.slice(hi + 1)) {
    const cat = `${r[iCat] ?? ''} | ${r[iSub] ?? ''}`;
    let kind = null;
    if (/exchange traded/i.test(cat)) kind = 'etf';
    else if (/real estate investment trust/i.test(cat)) kind = 'stock';
    else if (/equity/i.test(r[iCat] ?? '') && /main board/i.test(r[iSub] ?? '')) kind = 'stock';
    if (!kind) continue;
    const code = parseInt(r[iCode], 10);
    if (!Number.isFinite(code)) continue;
    if (iCur >= 0 && r[iCur] && !/HKD/i.test(r[iCur])) continue; // 只取港元櫃台
    if (code >= 80000) continue; // 人民幣（8xxxx）及美元（9xxxx）櫃台
    if (kind === 'etf' && isUsdCounter(code)) continue; // ETF 美元櫃台（9000–9999），與港元櫃台是同一隻基金
    const name = (r[iName] ?? '').toString().trim();
    const isin = iIsin >= 0 ? (r[iIsin] ?? '').toString().trim() : '';
    out.push({ symbol: String(code).padStart(4, '0') + '.HK', market: 'HK', kind, name, leveraged: kind === 'etf' && (/leveraged|inverse/i.test(cat) || LEVERAGED.test(name)), hshare: kind === 'stock' && /^CNE/i.test(isin) });
  }
  return out;
}

// ---------- Yahoo：規模及粗略息率 ----------

async function getCrumb() {
  const r = await fetch('https://fc.yahoo.com', { headers: { 'User-Agent': UA }, redirect: 'manual' });
  const cookie = (r.headers.getSetCookie?.() ?? []).map((c) => c.split(';')[0]).join('; ');
  if (!cookie) throw new Error('拿不到 cookie');
  const c = await fetch('https://query2.finance.yahoo.com/v1/test/getcrumb', { headers: { 'User-Agent': UA, Cookie: cookie } });
  const crumb = (await c.text()).trim();
  if (!c.ok || !crumb || crumb.length > 40 || crumb.includes('<') || crumb.includes('{')) throw new Error('拿不到 crumb');
  return { cookie, crumb };
}

async function fetchMeta(symbols) {
  const auth = await getCrumb();
  const meta = new Map();
  let fails = 0;
  for (let i = 0; i < symbols.length; i += 50) {
    const batch = symbols.slice(i, i + 50);
    let wait = 2000;
    for (let t = 0; t < 5; t++) {
      await sleep(400 + Math.random() * 600);
      try {
        const res = await fetch(`https://query2.finance.yahoo.com/v7/finance/quote?symbols=${encodeURIComponent(batch.join(','))}&crumb=${encodeURIComponent(auth.crumb)}`, { headers: { 'User-Agent': UA, Cookie: auth.cookie } });
        if (res.status === 429 || res.status >= 500) throw new Error('retry');
        if (!res.ok) throw Object.assign(new Error('HTTP ' + res.status), { fatal: true });
        for (const q of (await res.json())?.quoteResponse?.result ?? []) {
          const y = q.trailingAnnualDividendYield ?? (q.dividendYield != null ? q.dividendYield / 100 : null) ?? (q.yield != null ? q.yield / 100 : null);
          meta.set(q.symbol, { type: q.quoteType ?? null, aum: q.netAssets ?? q.totalAssets ?? null, mcap: q.marketCap ?? null, yieldHint: y, currency: q.currency ?? null, name: q.longName ?? q.shortName ?? null });
        }
        break;
      } catch (e) {
        if (e.fatal || t === 4) {
          fails++;
          break;
        }
        await sleep(wait);
        wait *= 2;
      }
    }
    if (fails >= 5 && meta.size === 0) throw new Error('Yahoo 報價接口連續失敗');
    if ((i / 50) % 40 === 39) console.log(`  已查詢 ${i + 50}/${symbols.length}`);
  }
  meta.fails = fails;
  return meta;
}

// ---------- 主程式 ----------

async function getText(url) {
  const r = await fetch(url, { headers: { 'User-Agent': UA } });
  if (!r.ok) throw new Error(`HTTP ${r.status} ${url}`);
  return r.text();
}

async function main() {
  const cfg = JSON.parse(readFileSync(new URL('./etfs.json', ROOT), 'utf8'));
  const d = cfg.settings.discover;
  const today = new Date().toISOString().slice(0, 10);
  const up = new URL('./universe.json', ROOT);
  const old = existsSync(up) ? JSON.parse(readFileSync(up, 'utf8')) : { etfs: [] };
  const firstV3 = old.v !== 3; // 第一次用 v3：不把全部標的標成「新納入」
  const oldBy = new Map(old.etfs.map((e) => [e.symbol, e]));
  const sp = new URL('./data/state.json', ROOT);
  const state = existsSync(sp) ? JSON.parse(readFileSync(sp, 'utf8')) : { items: {} };
  const evicted = (sym) => {
    const it = state.items?.[sym];
    return !!(it?.evictedAt && (Date.parse(today) - Date.parse(it.evictedAt)) / 86400000 < d.reentryDays);
  };
  const sources = {};

  let us;
  try {
    const a = parseNasdaq(await getText('https://www.nasdaqtrader.com/dynamic/SymDir/nasdaqlisted.txt'));
    const b = parseNasdaq(await getText('https://www.nasdaqtrader.com/dynamic/SymDir/otherlisted.txt'));
    us = [...new Map([...a, ...b].map((e) => [e.symbol, e])).values()];
    if (us.filter((e) => e.kind === 'etf').length < 500) throw new Error('ETF 數目不合理');
    sources.us = { ok: true, etf: us.filter((e) => e.kind === 'etf').length, stock: us.filter((e) => e.kind === 'stock').length };
  } catch (e) {
    us = old.etfs.filter((x) => x.market === 'US');
    sources.us = { ok: false, count: us.length, error: e.message };
  }

  // 港股：先試港交所名單（有類別及 ISIN）；失敗就直接向 Yahoo 查 0001 至 9999 全部代號
  let hk;
  let hkScan = false;
  const hkErrors = [];
  for (const url of ['https://www.hkex.com.hk/eng/services/trading/securities/securitieslists/ListOfSecurities.xlsx', 'https://www.hkex.com.hk/chi/services/trading/securities/securitieslists/ListOfSecurities_c.xlsx']) {
    try {
      const r = await fetch(url, { headers: { 'User-Agent': UA, Accept: '*/*' }, signal: AbortSignal.timeout(60000) });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const buf = Buffer.from(await r.arrayBuffer());
      const list = parseHkex(xlsxRows(buf));
      if (list.filter((e) => e.kind === 'etf').length < 50) throw new Error(`只認到 ${list.filter((e) => e.kind === 'etf').length} 隻 ETF（檔案 ${buf.length} bytes）`);
      hk = list;
      break;
    } catch (e) {
      hkErrors.push(e.message);
    }
  }
  if (hk) sources.hk = { ok: true, via: '港交所名單', etf: hk.filter((e) => e.kind === 'etf').length, stock: hk.filter((e) => e.kind === 'stock').length };
  else {
    hkScan = true;
    hk = [];
    for (let c = 1; c <= 9999; c++) hk.push({ symbol: String(c).padStart(4, '0') + '.HK', market: 'HK', kind: null, name: '', leveraged: c >= 7200 && c <= 7599, hshare: false });
    sources.hk = { ok: true, via: 'Yahoo 逐個代號查詢', hkexError: hkErrors.join('；') };
  }

  const all = [...us, ...hk];
  let meta = null;
  try {
    meta = await fetchMeta(all.map((e) => e.symbol));
    sources.meta = { ok: true, count: meta.size, failedBatches: meta.fails };
  } catch (e) {
    sources.meta = { ok: false, error: e.message };
  }
  if (hkScan) {
    if (meta) {
      hk = hk.filter((e) => meta.has(e.symbol)).map((e) => {
        const m = meta.get(e.symbol);
        const kind = m.type === 'ETF' ? 'etf' : m.type === 'EQUITY' ? 'stock' : null;
        return { ...e, kind, name: m.name ?? e.symbol, leveraged: kind === 'etf' && (e.leveraged || LEVERAGED.test(m.name ?? '')) };
      }).filter((e) => e.kind && (meta.get(e.symbol).currency ?? 'HKD') === 'HKD' && !(e.kind === 'etf' && isUsdCounter(parseInt(e.symbol, 10)))); // 只取港元櫃台
      sources.hk.etf = hk.filter((e) => e.kind === 'etf').length;
      sources.hk.stock = hk.filter((e) => e.kind === 'stock').length;
    } else {
      hk = old.etfs.filter((x) => x.market === 'HK');
      sources.hk = { ok: false, count: hk.length, error: '港交所名單及 Yahoo 查詢都失敗：' + hkErrors.join('；') };
    }
  }

  const hkWht = cfg.settings.hkWht ?? {};
  const out = [];
  for (const e of [...us, ...hk]) {
    const m = meta?.get(e.symbol);
    const prev = oldBy.get(e.symbol);
    let ok;
    let size = null;
    const y = m?.yieldHint ?? null;
    if (!meta) ok = !!prev?.selected; // 抓不到規模：沿用上次的名單
    else if (!m) ok = false;
    else if (e.kind === 'etf') {
      size = m.aum;
      if (m.type && m.type !== 'ETF') ok = false;
      else if (e.market === 'HK') ok = !e.leveraged;
      else ok = !e.leveraged && size != null && size >= d.selectMinAumUSD && (y == null || y >= d.selectMinYield);
    } else {
      size = m.mcap;
      ok = m.type === 'EQUITY' && size != null && size >= (e.market === 'US' ? d.stockMinCapUSD : d.stockMinCapHKD) && y != null && y >= d.stockMinYield;
    }
    if (!ok || evicted(e.symbol)) continue;
    out.push({
      symbol: e.symbol, market: e.market, kind: e.kind ?? prev?.kind ?? 'etf',
      name: m?.name && (e.market === 'US' || hkScan || /^[A-Z0-9 &\-.']+$/.test(e.name)) ? m.name : e.name || prev?.name || e.symbol,
      aum: meta ? size : prev?.aum ?? null, currency: m?.currency ?? prev?.currency ?? null, yieldHint: meta ? y : prev?.yieldHint ?? null,
      leveraged: !!e.leveraged, hshare: !!(e.hshare || prev?.hshare || hkWht[e.symbol]),
      addedAt: prev ? prev.addedAt ?? null : firstV3 ? null : today, selected: true,
    });
  }

  writeFileSync(up, JSON.stringify({ v: 3, generated: new Date().toISOString(), sources, etfs: out }));
  const n = (mk, k) => out.filter((e) => e.market === mk && e.kind === k).length;
  console.log('來源：', JSON.stringify(sources));
  console.log(`選入每日分析 ${out.length} 隻：美股 ETF ${n('US', 'etf')}、美股股票 ${n('US', 'stock')}、港股 ETF ${n('HK', 'etf')}、港股股票 ${n('HK', 'stock')}（其中 H 股 ${out.filter((e) => e.hshare).length}）`);
  const fresh = out.filter((e) => e.addedAt === today);
  if (fresh.length) console.log('今次新納入：' + fresh.map((e) => e.symbol).join('、'));
}

function selftest() {
  const checks = [];
  const a = parseNasdaq('Symbol|Security Name|Market Category|Test Issue|Financial Status|Round Lot Size|ETF|NextShares\nJEPQ|JPMorgan Nasdaq Equity Premium Income ETF|G|N|N|100|Y|N\nAAPL|Apple Inc. - Common Stock|Q|N|N|100|N|N\nTQQQ|ProShares UltraPro QQQ|G|N|N|100|Y|N\nZZZT|Test ETF|G|Y|N|100|Y|N\nABCDW|Abc Corp - Warrant|G|N|N|100|N|N\nFile Creation Time: 1204202621:30|||||||');
  checks.push(['NASDAQ 名單', a.length === 3 && a[0].symbol === 'JEPQ' && a[0].kind === 'etf' && a[1].kind === 'stock' && a[2].leveraged === true]);
  const b = parseNasdaq('ACT Symbol|Security Name|Exchange|CQS Symbol|ETF|Round Lot Size|Test Issue|NASDAQ Symbol\nJEPI|JPMorgan Equity Premium Income ETF|P|JEPI|Y|100|N|JEPI\nBRK.B|Berkshire Hathaway Inc. Common Stock|N|BRK.B|N|1|N|BRK-B\nBAC$B|Bank of America Preferred|N|BACpB|N|100|N|BAC-B\nSPY|SPDR S&P 500|P|SPY|Y|100|N|SPY');
  checks.push(['其他交易所名單', b.length === 3 && b[1].symbol === 'BRK-B' && b[1].kind === 'stock' && b[2].symbol === 'SPY']);
  const rows = [['Stock Code', 'Name of Securities', 'Category', 'Sub-Category', 'Board Lot', 'ISIN', 'Trading Currency'],
    ['2826', 'GX CHINA CLOUD', 'Exchange Traded Products', 'Exchange Traded Funds', '100', 'HK0000', 'HKD'],
    ['9826', 'GX CHINA CLOUD-U', 'Exchange Traded Products', 'Exchange Traded Funds', '100', 'HK0000', ''],
    ['9988', 'BABA-W', 'Equity', 'Equity Securities (Main Board)', '100', 'KYG0', 'HKD'],
    ['0939', 'CCB', 'Equity', 'Equity Securities (Main Board)', '1000', 'CNE1000002H1', 'HKD']];
  const ph = Object.fromEntries(parseHkex(rows).map((e) => [e.symbol, e]));
  checks.push(['港股：剔除 ETF 美元櫃台、保留 9988', ph['2826.HK']?.kind === 'etf' && !ph['9826.HK'] && ph['9988.HK']?.kind === 'stock' && ph['0939.HK']?.hshare === true]);
  const xp = process.argv.find((x) => x.endsWith('.xlsx'));
  if (xp) {
    const hk = parseHkex(xlsxRows(readFileSync(xp)));
    const by = Object.fromEntries(hk.map((e) => [e.symbol, e]));
    checks.push(['港交所 xlsx：ETF', by['2800.HK']?.kind === 'etf' && by['3466.HK']?.name.includes('&') && by['7200.HK']?.leveraged === true && !by['82800.HK']]);
    checks.push(['港交所 xlsx：股票及 H 股', by['0001.HK']?.kind === 'stock' && by['0001.HK'].hshare === false && by['0939.HK']?.hshare === true && !by['8001.HK']]);
  }
  let ok = true;
  for (const [n, p] of checks) {
    console.log((p ? '✓ ' : '✗ ') + n);
    if (!p) ok = false;
  }
  process.exit(ok ? 0 : 1);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (process.argv.includes('--selftest')) selftest();
  else
    main().catch((e) => {
      console.error(e);
      process.exit(1);
    });
}
