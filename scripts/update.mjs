// Mike's Dashboard data robot. Runs on GitHub Actions every 30 minutes and writes data/data.json.
// Every source is optional: if one fails, the last good value is kept and the failure is logged.
import { readFile, writeFile } from 'node:fs/promises';

const OUT = new URL('../data/data.json', import.meta.url);
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15';
const log = (...a) => console.log(...a);

async function get(url, type = 'text', ms = 20000) {
  const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), ms);
  try {
    const r = await fetch(url, { headers: { 'User-Agent': UA, 'Accept': '*/*', 'Accept-Language': 'en-GB,en;q=0.9,de;q=0.8' }, signal: ctl.signal });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    return type === 'json' ? await r.json() : await r.text();
  } finally { clearTimeout(t); }
}
async function attempt(name, fns) {
  for (const [label, fn] of fns) {
    try { const v = await fn(); if (v != null && !(Array.isArray(v) && !v.length)) { log(`✓ ${name}: ${label}`); return v; } log(`· ${name}: ${label} gave nothing`); }
    catch (e) { log(`✗ ${name}: ${label} — ${e.message}`); }
  }
  return null;
}

/* ---------- RSS ---------- */
const ent = s => s.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
  .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n)).replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
  .replace(/&quot;/g, '"').replace(/&apos;|&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&');
const strip = s => ent(ent(s || '')).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
function rss(xml) {
  const items = [];
  for (const m of xml.matchAll(/<(item|entry)\b[\s\S]*?<\/\1>/g)) {
    const x = m[0], tag = n => { const r = x.match(new RegExp(`<${n}\\b[^>]*>([\\s\\S]*?)</${n}>`)); return r ? r[1] : ''; };
    let link = strip(tag('link')); if (!link) { const h = x.match(/<link[^>]*href="([^"]+)"/); link = h ? h[1] : ''; }
    const when = strip(tag('pubDate') || tag('published') || tag('updated') || tag('dc:date'));
    const t = Date.parse(when);
    items.push({ title: strip(tag('title')), summary: strip(tag('description') || tag('summary')).slice(0, 300), link: link.trim(), time: isNaN(t) ? null : new Date(t).toISOString() });
  }
  return items.filter(i => i.title);
}
const httpsOnly = l => /^https?:\/\//.test(l) ? l.replace(/^http:/, 'https:') : '';

/* ---------- translation (Google's free endpoint) ---------- */
async function tr(text) {
  if (!text) return text;
  const u = 'https://translate.googleapis.com/translate_a/single?client=gtx&sl=de&tl=en&dt=t&q=' + encodeURIComponent(text);
  try { const j = await get(u, 'json', 10000); return j[0].map(s => s[0]).join('').trim() || text; }
  catch (e) { log('  translate failed: ' + e.message); return null; }
}

/* ---------- news ---------- */
async function bbc() {
  const items = rss(await get('https://feeds.bbci.co.uk/news/rss.xml'));
  return items.slice(0, 12).map(i => ({ title: i.title, summary: i.summary, link: httpsOnly(i.link), time: i.time }));
}
async function twenty() {
  const items = await attempt('20 Minuten Basel', [
    ['20min partner feed', async () => rss(await get('https://partner-feeds.20min.ch/rss/20minuten/basel'))],
    ['Google News (site:20min.ch Basel)', async () => rss(await get('https://news.google.com/rss/search?q=Basel+site:20min.ch+when:3d&hl=de&gl=CH&ceid=CH:de'))
      .map(i => ({ ...i, title: i.title.replace(/\s+-\s+20 Minuten$/i, ''), summary: '' }))]
  ]);
  if (!items) return null;
  const out = [];
  for (const i of items.slice(0, 10)) {
    const title = await tr(i.title), summary = i.summary ? await tr(i.summary) : '';
    out.push({ title: title || i.title, titleDe: i.title, translated: !!title, summary: summary || '', link: httpsOnly(i.link), time: i.time });
  }
  return out;
}

/* ---------- water ---------- */
async function existenz(locs) {
  const j = await get(`https://api.existenz.ch/apiv1/hydro/latest?locations=${locs}&parameters=flow,temperature,height&app=mikes-dashboard&version=1`, 'json');
  const out = {};
  for (const p of j.payload || []) { (out[p.loc] ||= {})[p.par] = p.val; out[p.loc].time = new Date(p.timestamp * 1000).toISOString(); }
  return Object.keys(out).length ? out : null;
}
async function rhein() {
  return attempt('Rhein Basel', [
    ['existenz.ch 2289', async () => { const o = await existenz('2289'); const s = o && o['2289']; return s && s.flow != null ? { flow: s.flow, temp: s.temperature ?? null, time: s.time } : null; }],
    ['hydrodaten page 2289', async () => {
      const h = await get('https://www.hydrodaten.admin.ch/en/seen-und-fluesse/stations/2289');
      const q = h.match(/([\d'’.,]+)\s*m(?:³|3|&sup3;)\/s/); const t = h.match(/([\d.,]+)\s*°C/);
      return q ? { flow: parseFloat(q[1].replace(/['’,]/g, '')), temp: t ? parseFloat(t[1].replace(',', '.')) : null, time: new Date().toISOString() } : null; }]
  ]);
}
const fmtAlp = d => d.toISOString().replace(/[-:T]/g, '').slice(0, 12);
async function thunersee() {
  return attempt('Thunersee', [
    ['Alplakes model at Einigen', async () => {
      const now = new Date(), from = new Date(now - 6 * 36e5), to = new Date(+now + 36e5);
      const j = await get(`https://alplakes-api.eawag.ch/simulations/point/delft3d-flow/thun/${fmtAlp(from)}/${fmtAlp(to)}/1/46.7200/7.6550`, 'json');
      const v = j.variables || j; const tv = v.temperature || v.Temperature || v.t;
      const data = tv && (tv.data || tv); const times = j.time || j.Time;
      if (!Array.isArray(data) || !data.length) return null;
      let i = data.length - 1; while (i > 0 && data[i] == null) i--;
      return { temp: +(+data[i]).toFixed(1), source: 'Thunersee surface at Einigen (Eawag Alplakes model)', time: times && times[i] ? new Date(times[i]).toISOString() : now.toISOString() };
    }],
    ['Aareguru Thun', async () => { const j = await get('https://aareguru.existenz.ch/v2018/current?city=thun&app=mikes-dashboard&version=1', 'json');
      const a = j.aare; return a && a.temperature != null ? { temp: a.temperature, source: 'Aare at Thun, where it leaves the lake (FOEN)', time: a.timestamp ? new Date(a.timestamp * 1000).toISOString() : new Date().toISOString() } : null; }],
    ['existenz.ch 2030', async () => { const o = await existenz('2030'); const s = o && o['2030'];
      return s && s.temperature != null ? { temp: s.temperature, source: 'Aare at Thun, where it leaves the lake (FOEN)', time: s.time } : null; }]
  ]);
}

/* ---------- rugby union internationals ---------- */
const ymd = d => d.toISOString().slice(0, 10).replace(/-/g, '');
async function rugby() {
  const now = Date.now(), range = `${ymd(new Date(now - 21 * 864e5))}-${ymd(new Date(now + 21 * 864e5))}`;
  // ESPN league ids: Six Nations / test matches, Rugby Championship, World Cup, Autumn and summer internationals
  const leagues = [['180659', 'Six Nations'], ['244293', 'Rugby Championship'], ['164205', 'Rugby World Cup'], ['289234', 'International test'], ['289262', 'Nations Championship']];
  const seen = new Set(), matches = [];
  for (const [id, name] of leagues) {
    try {
      const j = await get(`https://site.api.espn.com/apis/site/v2/sports/rugby/${id}/scoreboard?dates=${range}&limit=100`, 'json');
      const comp = (j.leagues && j.leagues[0] && j.leagues[0].name) || name;
      for (const ev of j.events || []) {
        if (seen.has(ev.id)) continue; seen.add(ev.id);
        const c = ev.competitions && ev.competitions[0]; if (!c) continue;
        const team = t => ({ name: (t.team && (t.team.displayName || t.team.name)) || '?', score: t.score != null && t.score !== '' ? String(t.score) : null, home: t.homeAway === 'home' });
        const ts = (c.competitors || []).map(team).sort((a, b) => b.home - a.home);
        if (ts.length !== 2) continue;
        const st = (ev.status || c.status || {}).type || {};
        matches.push({ comp, date: ev.date, state: st.state || 'pre', status: st.shortDetail || st.detail || '', home: ts[0], away: ts[1] });
      }
      log(`✓ rugby ESPN ${id}: ${(j.events || []).length} events`);
    } catch (e) { log(`✗ rugby ESPN ${id} — ${e.message}`); }
  }
  matches.sort((a, b) => Date.parse(a.date) - Date.parse(b.date));
  const headlines = await attempt('rugby headlines', [
    ['BBC rugby union', async () => rss(await get('https://feeds.bbci.co.uk/sport/rugby-union/rss.xml')).slice(0, 8).map(i => ({ title: i.title, link: httpsOnly(i.link), time: i.time }))]
  ]);
  return { matches, headlines: headlines || [] };
}

/* ---------- cricket: England and Middlesex ---------- */
const CRICKET_RE = /\b(England|Middlesex)\b/i;
async function cricket() {
  const live = await attempt('cricket live', [
    ['ESPNcricinfo live scores', async () => rss(await get('https://www.espncricinfo.com/rss/livescores.xml')).filter(i => CRICKET_RE.test(i.title))
      .map(i => ({ title: i.title, link: httpsOnly(i.link) }))],
    ['cricinfo static live scores', async () => rss(await get('https://static.cricinfo.com/rss/livescores.xml')).filter(i => CRICKET_RE.test(i.title))
      .map(i => ({ title: i.title, link: httpsOnly(i.link) }))]
  ]);
  const headlines = await attempt('cricket headlines', [
    ['BBC cricket', async () => rss(await get('https://feeds.bbci.co.uk/sport/cricket/rss.xml')).filter(i => CRICKET_RE.test(i.title + ' ' + i.summary)).slice(0, 8)
      .map(i => ({ title: i.title, link: httpsOnly(i.link), time: i.time }))]
  ]);
  return { live: live || [], headlines: headlines || [] };
}

/* ---------- run ---------- */
let prev = {};
try { prev = JSON.parse(await readFile(OUT, 'utf8')); } catch {}
const keep = (v, old) => (v == null ? (old ?? null) : v);
const [b, t, rh, th, ru, cr] = await Promise.all([
  attempt('BBC news', [['BBC top stories', bbc]]), twenty(), rhein(), thunersee(), rugby(), cricket()
]);
const data = {
  updated: new Date().toISOString(),
  water: { rhein: keep(rh, prev.water?.rhein), thunersee: keep(th, prev.water?.thunersee) },
  news: { bbc: keep(b, prev.news?.bbc), twenty: keep(t, prev.news?.twenty) },
  rugby: ru.matches.length || ru.headlines.length ? ru : (prev.rugby || ru),
  cricket: { live: cr.live, headlines: cr.headlines.length ? cr.headlines : (prev.cricket?.headlines || []) },
  fresh: { bbc: !!b, twenty: !!t, rhein: !!rh, thunersee: !!th, rugby: !!ru.matches.length, cricket: !!(cr.live.length || cr.headlines.length) }
};
await writeFile(OUT, JSON.stringify(data, null, 1) + '\n');
log('wrote data.json', JSON.stringify(data.fresh));
