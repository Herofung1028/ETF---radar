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

export function parseNasdaq(txt) {
  const lines = txt.split(/\r?\n/).filter((l) => l.includes('|'));
  const head = lines.shift().split('|').map((h) => h.trim());
  const col = (n) => head.indexOf(n);
  const iSym = col('Symbol') >= 0 ? col('Symbol') : col('ACT Symbol');
  const out = [];
  for (const l of lines) {
    const f = l.split('|');
    if (f[col('ETF')] !== 'Y' || f[col('Test Issue')] !== 'N') continue;
    const symbol = (f[iSym] ?? '').trim();
    if (!/^[A-Z]{1,5}$/.test(symbol)) continue;
    const name = (f[col('Security Name')] ?? '').trim();
    out.push({ symbol, market: 'US', name, leveraged: LEVERAGED.test(name) });
  }
  return out;
}

// ---------- 港股：港交所證券名單（xlsx） ----------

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
  const out = [];
  for (const r of rows.slice(hi + 1)) {
    const cat = `${r[iCat] ?? ''} ${r[iSub] ?? ''}`;
    if (!/exchange traded/i.test(cat)) continue;
    const code = parseInt(r[iCode], 10);
    if (!Number.isFinite(code)) continue;
    if (iCur >= 0 && r[iCur] && !/HKD/i.test(r[iCur])) continue; // 只取港元櫃台
    if (code >= 80000) continue; // 人民幣（8xxxx）及美元（9xxxx）櫃台
    const name = (r[iName] ?? '').toString().trim();
    out.push({ symbol: String(code).padStart(4, '0') + '.HK', market: 'HK', name, leveraged: /leveraged|inverse/i.test(cat) || LEVERAGED.test(name) });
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
          meta.set(q.symbol, { aum: q.netAssets ?? q.totalAssets ?? null, yieldHint: y, currency: q.currency ?? null, name: q.longName ?? q.shortName ?? null });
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
  }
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
  const up = new URL('./universe.json', ROOT);
  const old = existsSync(up) ? JSON.parse(readFileSync(up, 'utf8')) : { etfs: [] };
  const oldBy = new Map(old.etfs.map((e) => [e.symbol, e]));
  const sources = {};

  let us;
  try {
    const a = parseNasdaq(await getText('https://www.nasdaqtrader.com/dynamic/SymDir/nasdaqlisted.txt'));
    const b = parseNasdaq(await getText('https://www.nasdaqtrader.com/dynamic/SymDir/otherlisted.txt'));
    us = [...new Map([...a, ...b].map((e) => [e.symbol, e])).values()];
    if (us.length < 500) throw new Error(`只得 ${us.length} 隻，數目不合理`);
    sources.us = { ok: true, count: us.length };
  } catch (e) {
    us = old.etfs.filter((x) => x.market === 'US');
    sources.us = { ok: false, count: us.length, error: e.message };
  }

  let hk;
  try {
    const r = await fetch('https://www.hkex.com.hk/eng/services/trading/securities/securitieslists/ListOfSecurities.xlsx', { headers: { 'User-Agent': UA } });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    hk = parseHkex(xlsxRows(Buffer.from(await r.arrayBuffer())));
    if (hk.length < 50) throw new Error(`只得 ${hk.length} 隻，數目不合理`);
    sources.hk = { ok: true, count: hk.length };
  } catch (e) {
    hk = old.etfs.filter((x) => x.market === 'HK');
    sources.hk = { ok: false, count: hk.length, error: e.message };
  }

  const all = [...us, ...hk];
  let meta = null;
  try {
    meta = await fetchMeta(all.map((e) => e.symbol));
    sources.meta = { ok: true, count: meta.size };
  } catch (e) {
    sources.meta = { ok: false, error: e.message };
  }

  const etfs = all.map((e) => {
    const m = meta?.get(e.symbol);
    const prev = oldBy.get(e.symbol);
    const aum = m ? m.aum : prev?.aum ?? null;
    const yieldHint = m ? m.yieldHint : prev?.yieldHint ?? null;
    let selected;
    if (!meta) selected = prev?.selected ?? e.market === 'HK'; // 抓不到規模：沿用上次的選擇
    else if (e.market === 'HK') selected = !e.leveraged;
    else selected = !e.leveraged && aum != null && aum >= d.selectMinAumUSD && (yieldHint == null || yieldHint >= d.selectMinYield);
    return { symbol: e.symbol, market: e.market, name: e.market === 'US' && m?.name ? m.name : e.name, aum, currency: m?.currency ?? prev?.currency ?? null, yieldHint, leveraged: !!e.leveraged, selected: !!selected };
  });

  writeFileSync(up, JSON.stringify({ generated: new Date().toISOString(), sources, etfs }));
  const sel = etfs.filter((e) => e.selected);
  console.log('來源：', JSON.stringify(sources));
  console.log(`全市場 ${etfs.length} 隻（美股 ${us.length}、港股 ${hk.length}）；選入每日分析 ${sel.length} 隻（美股 ${sel.filter((e) => e.market === 'US').length}、港股 ${sel.filter((e) => e.market === 'HK').length}）`);
}

function selftest() {
  const checks = [];
  const a = parseNasdaq('Symbol|Security Name|Market Category|Test Issue|Financial Status|Round Lot Size|ETF|NextShares\nJEPQ|JPMorgan Nasdaq Equity Premium Income ETF|G|N|N|100|Y|N\nAAPL|Apple Inc.|Q|N|N|100|N|N\nTQQQ|ProShares UltraPro QQQ|G|N|N|100|Y|N\nZZZT|Test ETF|G|Y|N|100|Y|N\nFile Creation Time: 1204202621:30|||||||');
  checks.push(['NASDAQ 名單', a.length === 2 && a[0].symbol === 'JEPQ' && a[1].leveraged === true]);
  const b = parseNasdaq('ACT Symbol|Security Name|Exchange|CQS Symbol|ETF|Round Lot Size|Test Issue|NASDAQ Symbol\nJEPI|JPMorgan Equity Premium Income ETF|P|JEPI|Y|100|N|JEPI\nBRK.A|Berkshire|N|BRK.A|N|1|N|BRK-A\nSPY|SPDR S&P 500|P|SPY|Y|100|N|SPY');
  checks.push(['其他交易所名單', b.length === 2 && b[1].symbol === 'SPY']);
  const xp = process.argv.find((x) => x.endsWith('.xlsx'));
  if (xp) {
    const hk = parseHkex(xlsxRows(readFileSync(xp)));
    checks.push(['港交所 xlsx', hk.length === 3 && hk[0].symbol === '2800.HK' && hk[1].symbol === '3466.HK' && hk[2].leveraged === true && hk[1].name.includes('&')]);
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
