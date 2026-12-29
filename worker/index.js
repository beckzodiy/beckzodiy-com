// Worker in front of the static site.
//   POST /api/hit      – the page reports a visit (IP comes from Cloudflare's CF-Connecting-IP header)
//   POST /api/update   – how far the visitor scrolled (and, on the universe journey, the farthest place reached), active seconds, sound on
//   POST /api/consent  – answer to the consent banner (shown only in CONSENT_COUNTRIES)
//   GET  /admin        – password-protected stats (Basic auth, password = ADMIN_PASSWORD secret)
//   GET  /admin?ip=…   – one visitor's profile: location, visits, like score
// Location is Cloudflare's own IP lookup (request.cf), approximate: often the ISP's city, not the person's.
// Everything else is served from ./public as before.
import { DurableObject } from 'cloudflare:workers'

const KEEP_DAYS = 90 // older visits are deleted
const TZ = '+4 hours' // Dubai, for "per day" grouping
const ADMIN_COOKIE = 'bz_admin' // set when you open /admin, so your own visits are not counted
const CONSENT_COOKIE = 'bz_consent' // 'yes' or 'no'
// Visitors from these countries (by Cloudflare's IP lookup) must say OK before anything is stored.
// Add more two-letter codes here, or use ['*'] to ask everyone.
const CONSENT_COUNTRIES = ['AE']

export class Stats extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env)
    this.sql = ctx.storage.sql
    this.sql.exec(`CREATE TABLE IF NOT EXISTS visits (
      id INTEGER PRIMARY KEY, ts INTEGER NOT NULL, ip TEXT NOT NULL, path TEXT, ref TEXT, ua TEXT)`)
    for (const col of ['vid TEXT', 'scroll INTEGER', 'sound INTEGER', 'secs INTEGER', 'country TEXT', 'region TEXT', 'city TEXT', 'isp TEXT', 'reach_x INTEGER', 'reach TEXT', 'reach_km REAL', 'reach_ch INTEGER']) {
      try { this.sql.exec(`ALTER TABLE visits ADD COLUMN ${col}`) } catch {} // already there
    }
    this.sql.exec('CREATE INDEX IF NOT EXISTS visits_ts ON visits(ts)')
    this.sql.exec('CREATE INDEX IF NOT EXISTS visits_ip ON visits(ip)')
    this.sql.exec('CREATE INDEX IF NOT EXISTS visits_vid ON visits(vid)')
  }

  hit({ vid, ip, path, ref, ua, country, region, city, isp }) {
    const now = Date.now()
    this.sql.exec(
      'INSERT INTO visits (ts, vid, ip, path, ref, ua, scroll, sound, secs, country, region, city, isp) VALUES (?, ?, ?, ?, ?, ?, 0, 0, 0, ?, ?, ?, ?)',
      now, vid, ip, path, ref, ua, country, region, city, isp,
    )
    if (Math.random() < 0.02) this.sql.exec('DELETE FROM visits WHERE ts < ?', now - KEEP_DAYS * 864e5)
  }

  update({ vid, scroll, sound, secs, rx, rkm, rch, reach }) {
    this.sql.exec(
      `UPDATE visits SET scroll = MAX(COALESCE(scroll, 0), ?), sound = MAX(COALESCE(sound, 0), ?), secs = MAX(COALESCE(secs, 0), ?)
       WHERE vid = ? AND ts > ?`,
      scroll, sound, secs, vid, Date.now() - 864e5,
    )
    // farthest point on the universe journey: only moves forward (all SET expressions see the old row)
    if (rx != null) this.sql.exec(
      `UPDATE visits SET reach = CASE WHEN ? > COALESCE(reach_x, -1) THEN ? ELSE reach END,
         reach_km = CASE WHEN ? > COALESCE(reach_x, -1) THEN ? ELSE reach_km END,
         reach_ch = CASE WHEN ? > COALESCE(reach_x, -1) THEN ? ELSE reach_ch END,
         reach_x = MAX(COALESCE(reach_x, -1), ?)
       WHERE vid = ? AND ts > ?`,
      rx, reach, rx, rkm, rx, rch, rx, vid, Date.now() - 864e5,
    )
  }

  // per-visitor totals; days = different days (Dubai time) they came back on
  visitorRows(where = '', ...args) {
    const rows = this.sql.exec(`SELECT ip, COUNT(*) AS views, COUNT(DISTINCT date(ts / 1000, 'unixepoch', '${TZ}')) AS days,
        MIN(ts) AS first, MAX(ts) AS last, AVG(scroll) AS avgScroll, MAX(scroll) AS maxScroll, MAX(sound) AS sound, MAX(reach_ch) AS maxCh,
        SUM(sound) AS soundVisits, SUM(secs) AS secs, COUNT(secs) AS timed
      FROM visits ${where} GROUP BY ip ORDER BY last DESC LIMIT 300`, ...args).toArray()
    // location = latest visit that has one
    const loc = new Map(this.sql.exec(`SELECT ip, country, region, city, isp FROM visits
      WHERE id IN (SELECT MAX(id) FROM visits WHERE country IS NOT NULL ${where ? 'AND ' + where.replace(/^WHERE /, '') : ''} GROUP BY ip)`, ...args)
      .toArray().map(r => [r.ip, r]))
    return rows.map(r => ({ ...r, ...(loc.get(r.ip) || {}), avgSecs: r.timed ? r.secs / r.timed : null }))
  }

  overview() {
    const now = Date.now()
    const q = (s, ...a) => this.sql.exec(s, ...a).toArray()
    const one = (s, ...a) => this.sql.exec(s, ...a).one()
    const range = ms => one('SELECT COUNT(*) AS views, COUNT(DISTINCT ip) AS ips FROM visits WHERE ts >= ?', now - ms)
    return {
      all: one('SELECT COUNT(*) AS views, COUNT(DISTINCT ip) AS ips FROM visits'),
      d1: range(864e5),
      d7: range(7 * 864e5),
      d30: range(30 * 864e5),
      // scroll is NULL on visits from before scroll/sound tracking, secs before time tracking
      eng: one(`SELECT COUNT(scroll) AS n, AVG(scroll) AS avg, SUM(scroll >= 90) AS done, SUM(sound) AS snd,
                COUNT(secs) AS tn, AVG(secs) AS secs FROM visits WHERE ts >= ?`, now - 30 * 864e5),
      days: q(`SELECT date(ts / 1000, 'unixepoch', '${TZ}') AS day, COUNT(*) AS views, COUNT(DISTINCT ip) AS ips
               FROM visits WHERE ts >= ? GROUP BY day ORDER BY day`, now - 30 * 864e5),
      countries: q(`SELECT country, COUNT(*) AS views, COUNT(DISTINCT ip) AS ips FROM visits
                    WHERE country IS NOT NULL GROUP BY country ORDER BY ips DESC, views DESC LIMIT 30`),
      visitors: this.visitorRows(),
      refs: q(`SELECT ref, COUNT(*) AS views FROM visits WHERE ref <> '' GROUP BY ref ORDER BY views DESC LIMIT 20`),
      // universe journey: how many visits got at least as far as each chapter (last 30 days)
      journey: q(`SELECT reach_ch AS ch, COUNT(*) AS n FROM visits WHERE ts >= ? AND reach_ch IS NOT NULL GROUP BY reach_ch`, now - 30 * 864e5),
      farthest: q(`SELECT ts, ip, reach, reach_km, reach_ch, country, city FROM visits WHERE reach_x IS NOT NULL ORDER BY reach_ch DESC, reach_km DESC LIMIT 10`),
      recent: q(`SELECT ts, ip, path, ref, ua, scroll, sound, secs, country, region, city, reach, reach_km, reach_ch FROM visits ORDER BY id DESC LIMIT 100`),
    }
  }

  profile(ip) {
    const q = (s, ...a) => this.sql.exec(s, ...a).toArray()
    return {
      v: this.visitorRows('WHERE ip = ?', ip)[0] || null,
      places: q(`SELECT country, region, city, isp, COUNT(*) AS views FROM visits WHERE ip = ? AND country IS NOT NULL
                 GROUP BY country, region, city, isp ORDER BY views DESC`, ip),
      devices: q('SELECT ua, COUNT(*) AS views FROM visits WHERE ip = ? GROUP BY ua ORDER BY views DESC', ip),
      refs: q(`SELECT ref, COUNT(*) AS views FROM visits WHERE ip = ? AND ref <> '' GROUP BY ref ORDER BY views DESC`, ip),
      visits: q(`SELECT ts, path, ref, ua, scroll, sound, secs, country, region, city, reach, reach_km, reach_ch FROM visits WHERE ip = ? ORDER BY id DESC LIMIT 300`, ip),
    }
  }
}

const stub = env => env.STATS.get(env.STATS.idFromName('main'))
const cut = (s, n) => String(s || '').slice(0, n)
const cookie = (req, name) => {
  for (const c of (req.headers.get('Cookie') || '').split(/;\s*/)) if (c.startsWith(name + '=')) return c.slice(name.length + 1)
  return null
}
const json = (data, headers = {}) => new Response(JSON.stringify(data), { headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers } })
const consentCookie = v => `${CONSENT_COOKIE}=${v}; Path=/; Max-Age=31536000; Secure; SameSite=Lax`
async function body(req) {
  try { return JSON.parse(cut(await req.text(), 2000)) || {} } catch { return {} }
}
function visitFrom(req, b, host, env) {
  let cf = req.cf || {}
  if (env.DEV_CF) try { cf = { ...cf, ...JSON.parse(env.DEV_CF) } } catch {} // local testing only
  let ref = cut(b.ref, 300)
  try { if (ref && new URL(ref).hostname.endsWith(host.replace(/^www\./, ''))) ref = '' } catch { ref = '' }
  return {
    vid: cut(b.vid, 64) || crypto.randomUUID(),
    ip: req.headers.get('CF-Connecting-IP') || 'unknown',
    path: cut(b.path, 200) || '/',
    ref,
    ua: cut(req.headers.get('User-Agent'), 300),
    country: cut(cf.country, 8) || null,
    region: cut(cf.region, 80) || null,
    city: cut(cf.city, 80) || null,
    isp: cut(cf.asOrganization, 120) || null,
  }
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url)
    const p = url.pathname

    if (p.startsWith('/api/')) {
      if (req.method !== 'POST') return new Response(null, { status: 405 })
      const admin = cookie(req, ADMIN_COOKIE) === '1'
      const b = await body(req)

      if (p === '/api/hit') {
        if (admin) return json({ logged: false })
        const consent = cookie(req, CONSENT_COOKIE)
        const country = env.DEV_COUNTRY || req.cf?.country || ''
        const needs = CONSENT_COUNTRIES.includes('*') || CONSENT_COUNTRIES.includes(country)
        if (consent === 'no') return json({ logged: false })
        if (needs && consent !== 'yes') return json({ ask: true })
        await stub(env).hit(visitFrom(req, b, url.hostname, env))
        return json({ logged: true })
      }

      if (p === '/api/consent') {
        if (!b.yes) return json({ logged: false }, { 'Set-Cookie': consentCookie('no') })
        if (!admin) await stub(env).hit(visitFrom(req, b, url.hostname, env))
        return json({ logged: !admin }, { 'Set-Cookie': consentCookie('yes') })
      }

      if (p === '/api/update') {
        const vid = cut(b.vid, 64)
        const scroll = Math.max(0, Math.min(100, Math.round(Number(b.scroll) || 0)))
        const secs = Math.max(0, Math.min(4 * 3600, Math.round(Number(b.secs) || 0)))
        const num = v => (Number.isFinite(Number(v)) ? Number(v) : null)
        const rx = num(b.rx) == null ? null : Math.max(0, Math.round(num(b.rx)))
        const rkm = num(b.rkm) == null ? null : Math.max(0, num(b.rkm))
        const rch = num(b.rch) == null ? null : Math.max(0, Math.min(CHAPTERS.length - 1, Math.round(num(b.rch))))
        const reach = rx == null ? null : cut(b.reach, 80)
        if (vid && !admin) await stub(env).update({ vid, scroll, sound: b.sound ? 1 : 0, secs, rx, rkm, rch, reach })
        return new Response(null, { status: 204 })
      }

      return new Response(null, { status: 404 })
    }

    if (p === '/admin' || p.startsWith('/admin/')) {
      if (!env.ADMIN_PASSWORD) return new Response('Admin is off: set the ADMIN_PASSWORD secret in Cloudflare.', { status: 503 })
      if (!(await authorized(req, env.ADMIN_PASSWORD))) {
        return new Response('Login required', { status: 401, headers: { 'WWW-Authenticate': 'Basic realm="beckzodiy admin", charset="UTF-8"' } })
      }
      const ip = cut(url.searchParams.get('ip'), 64) || null
      const html = ip ? profilePage(ip, await stub(env).profile(ip)) : adminPage(await stub(env).overview(), url.searchParams.get('sort'))
      return new Response(html, {
        headers: {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-Robots-Tag': 'noindex',
          'Set-Cookie': `${ADMIN_COOKIE}=1; Path=/; Max-Age=31536000; Secure; HttpOnly; SameSite=Lax`,
        },
      })
    }

    return env.ASSETS.fetch(req)
  },
}

async function authorized(req, password) {
  const h = req.headers.get('Authorization') || ''
  if (!h.startsWith('Basic ')) return false
  let given = ''
  try { given = new TextDecoder().decode(Uint8Array.from(atob(h.slice(6)), c => c.charCodeAt(0))) } catch { return false }
  given = given.slice(given.indexOf(':') + 1) // any username, only the password matters
  const enc = new TextEncoder()
  const [a, b] = await Promise.all([given, password].map(s => crypto.subtle.digest('SHA-256', enc.encode(s))))
  return crypto.subtle.timingSafeEqual(a, b)
}

// ---------- pages ----------
const BASE_CSS = `:root{color-scheme:dark;--bg:#04050c;--card:#0c1020;--line:#1c2340;--txt:#e6e9f5;--mut:#8890b0;--acc:#2fe6a7}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--txt);font:14px/1.5 ui-sans-serif,system-ui,sans-serif;padding:24px;max-width:1100px;margin:auto}
h1{font-size:20px;margin:0 0 18px}h2{font-size:15px;margin:28px 0 10px;color:var(--mut);font-weight:600}
a{color:var(--acc);text-decoration:none}a:hover{text-decoration:underline}`

const PAGE_CSS = `${BASE_CSS}
body{max-width:1200px}
.tiles{display:grid;grid-template-columns:repeat(auto-fit,minmax(160px,1fr));gap:12px}.tiles+.tiles{margin-top:12px}
.tile{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:14px}
.tile small{color:var(--mut);display:block}.tile b{font-size:26px;display:block}.tile span{color:var(--mut);font-size:12px}
.chart{display:flex;align-items:flex-end;gap:3px;height:160px;background:var(--card);border:1px solid var(--line);border-radius:12px;padding:12px 12px 26px}
.bar{flex:1;height:100%;display:flex;flex-direction:column;justify-content:flex-end;position:relative}
.bar i{display:block;background:var(--acc);border-radius:3px 3px 0 0;min-height:2px}
.bar em{position:absolute;bottom:-20px;left:50%;transform:translateX(-50%) rotate(-45deg);font-size:9px;color:var(--mut);font-style:normal;white-space:nowrap}
.wrap{overflow-x:auto;background:var(--card);border:1px solid var(--line);border-radius:12px}
table{width:100%;border-collapse:collapse;font-size:13px}th,td{text-align:left;padding:8px 12px;border-bottom:1px solid var(--line);white-space:nowrap}
th{color:var(--mut);font-weight:600}td.ref{max-width:300px;overflow:hidden;text-overflow:ellipsis}tr:last-child td{border-bottom:0}
.mut{color:var(--mut)}.on{color:var(--acc);font-weight:600}
.sbar{display:inline-block;width:48px;height:6px;border-radius:3px;background:var(--line);margin-right:8px;vertical-align:middle;overflow:hidden}
.sbar i{display:block;height:100%;background:var(--acc)}
.score{display:inline-block;min-width:34px;text-align:center;padding:2px 8px;border-radius:999px;font-weight:700;font-size:12px;color:#04050c}
.empty{color:var(--mut);padding:14px}
.sort a{margin-left:10px}.sort b{margin-left:10px}
.hero{display:grid;grid-template-columns:1fr auto;gap:20px;background:var(--card);border:1px solid var(--line);border-radius:16px;padding:20px;align-items:center}
.hero h1{margin:0 0 6px;font-size:22px}.hero .place{font-size:16px}.hero .isp{color:var(--mut);font-size:13px;margin-top:2px}
.big{text-align:center}.big b{display:block;font-size:56px;line-height:1}.big span{font-weight:700}
.parts{margin-top:14px;display:grid;gap:8px}.part{display:grid;grid-template-columns:130px 1fr 60px;gap:10px;align-items:center;font-size:13px}
.part .track{height:8px;background:var(--line);border-radius:4px;overflow:hidden}.part .track i{display:block;height:100%}
@media (max-width:640px){.hero{grid-template-columns:1fr}.part{grid-template-columns:100px 1fr 50px}}`

const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c])
const when = ts => new Date(ts).toLocaleString('en-GB', { timeZone: 'Asia/Dubai', dateStyle: 'medium', timeStyle: 'short' })
const pctOf = (a, b) => (b ? Math.round((a / b) * 100) : 0) + '%'
const dur = s => s == null ? '—' : s < 60 ? `${Math.round(s)}s` : s < 3600 ? `${Math.floor(s / 60)}m ${Math.round(s % 60)}s` : `${Math.floor(s / 3600)}h ${Math.round((s % 3600) / 60)}m`
const scrollCell = v => v == null ? '<td class="mut">—</td>' : `<td><span class="sbar"><i style="width:${Math.round(v)}%"></i></span>${Math.round(v)}%</td>`
// chapters of the universe journey on the home page (index 6 = reached the very end)
const CHAPTERS = ['Leaving Earth', 'The planets', 'Leaving the Sun', 'Nearby stars', 'The Milky Way', 'Everything', 'Edge of the universe']
const AU = 1.495978707e8, LY = 9.4607e12
function km(v) {
  if (v == null) return ''
  const f = (n, d = 0) => n.toLocaleString('en-US', { maximumFractionDigits: d })
  if (v < 1e6) return f(v) + ' km'
  if (v < 1e9) return f(v / 1e6, 1) + ' million km'
  if (v < 3.5e11) return f(v / AU, 1) + ' AU'
  const ly = v / LY
  return ly < 1e6 ? f(ly, 1) + ' light-years' : ly < 1e9 ? f(ly / 1e6, 1) + ' million light-years' : f(ly / 1e9, 1) + ' billion light-years'
}
const reachCell = r => r.reach_ch == null ? '<td class="mut">—</td>'
  : `<td><b>${esc(r.reach)}</b> <span class="mut">${r.reach_ch < 6 ? esc(km(r.reach_km)) + ' · ' : ''}ch. ${Math.min(r.reach_ch + 1, 6)} ${esc(CHAPTERS[r.reach_ch])}</span></td>`
const pageCell = p => `<td class="mut">${p === '/' ? 'universe' : esc(p)}</td>`
const soundCell = v => v == null ? '<td class="mut">—</td>' : v ? '<td class="on">on</td>' : '<td class="mut">off</td>'
const flag = cc => /^[A-Z]{2}$/.test(cc || '') && cc !== 'XX' ? String.fromCodePoint(...[...cc].map(c => 127397 + c.charCodeAt(0))) : '🏳️'
let regionNames
try { regionNames = new Intl.DisplayNames(['en'], { type: 'region' }) } catch {}
const countryName = cc => { if (!cc) return ''; if (cc === 'T1') return 'Tor network'; try { return regionNames?.of(cc) || cc } catch { return cc } }
const place = r => r && r.country ? `${flag(r.country)} ${esc([r.city, r.region !== r.city ? r.region : null, countryName(r.country)].filter(Boolean).join(', '))}` : '<span class="mut">unknown</span>'
const placeShort = r => r && r.country ? `${flag(r.country)} ${esc(r.city || countryName(r.country))}` : '<span class="mut">—</span>'
function device(ua) {
  ua = ua || ''
  const os = /iPhone|iPad/.test(ua) ? 'iOS' : /Android/.test(ua) ? 'Android' : /Windows/.test(ua) ? 'Windows' : /Mac OS/.test(ua) ? 'macOS' : /Linux/.test(ua) ? 'Linux' : '?'
  const br = /Edg\//.test(ua) ? 'Edge' : /OPR\//.test(ua) ? 'Opera' : /Telegram/i.test(ua) ? 'Telegram' : /Instagram/.test(ua) ? 'Instagram' : /Chrome\//.test(ua) ? 'Chrome' : /Firefox\//.test(ua) ? 'Firefox' : /Safari\//.test(ua) ? 'Safari' : '?'
  return `${br} · ${os}`
}

// How much they like the site, 0–100:
//   read     40  average % of the page scrolled
//   returns  25  came back on different days (5+ days = full)
//   time     25  average active time per visit (3+ min = full)
//   sound    10  turned sound on at least once
const LEVELS = [[75, 'Fan', '#2fe6a7'], [50, 'Interested', '#6cf4ff'], [25, 'Curious', '#ffc65c'], [0, 'Bounced', '#ff6b5e']]
function likeScore(v) {
  const parts = [
    ['Read the page', Math.round(((v.avgScroll ?? 0) / 100) * 40), 40, `${Math.round(v.avgScroll ?? 0)}% scrolled on average`],
    ['Came back', Math.round((Math.min(Math.max(v.days - 1, 0), 4) / 4) * 25), 25, `${v.days} different day${v.days === 1 ? '' : 's'}`],
    ['Time spent', Math.round(Math.min((v.avgSecs ?? 0) / 180, 1) * 25), 25, `${dur(v.avgSecs)} per visit`],
    ['Sound on', v.sound ? 10 : 0, 10, v.sound ? 'turned sound on' : 'never turned sound on'],
  ]
  const total = parts.reduce((a, p) => a + p[1], 0)
  const [, label, color] = LEVELS.find(([min]) => total >= min)
  return { total, label, color, parts }
}
const badge = v => { const s = likeScore(v); return `<span class="score" style="background:${s.color}" title="${s.label}">${s.total}</span>` }

function shell(title, body) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex"><title>${title}</title><style>${PAGE_CSS}</style></head><body>${body}
<p class="mut" style="margin-top:24px;font-size:12px">Location comes from the IP address and is approximate: often the internet provider's city, and wrong for VPN users.
Your own visits are not counted on this browser. UAE visitors are only counted after they press OK on the consent banner. "—" = not measured yet for that visit.</p>
</body></html>`
}

function adminPage(s, sort) {
  const max = Math.max(1, ...s.days.map(d => d.views))
  const tile = (t, big, sub) => `<div class="tile"><small>${t}</small><b>${big}</b><span>${sub}</span></div>`
  const vt = (t, v) => tile(t, v.views, `${v.ips} unique IPs`)
  const e = s.eng
  const visitors = sort === 'score' ? [...s.visitors].sort((a, b) => likeScore(b).total - likeScore(a).total) : s.visitors
  const fans = s.visitors.filter(v => likeScore(v).total >= 75).length
  const bars = s.days.map(d => `<div class="bar" title="${d.day}: ${d.views} views, ${d.ips} IPs"><i style="height:${(d.views / max) * 100}%"></i><em>${d.day.slice(5)}</em></div>`).join('')
  const ctry = s.countries.map(c => `<tr><td>${flag(c.country)} ${esc(countryName(c.country))}</td><td>${c.ips}</td><td>${c.views}</td></tr>`).join('')
  const vRows = visitors.map(v => `<tr><td><a href="/admin?ip=${encodeURIComponent(v.ip)}">${esc(v.ip)}</a></td><td>${placeShort(v)}</td><td>${badge(v)}</td>
    <td>${v.views}</td><td>${v.days}</td>${scrollCell(v.avgScroll)}<td>${dur(v.avgSecs)}</td>${soundCell(v.sound)}<td>${when(v.last)}</td></tr>`).join('')
  const recent = s.recent.map(r => `<tr><td>${when(r.ts)}</td><td><a href="/admin?ip=${encodeURIComponent(r.ip)}">${esc(r.ip)}</a></td><td>${placeShort(r)}</td>
    ${pageCell(r.path)}${scrollCell(r.scroll)}${reachCell(r)}<td>${dur(r.secs)}</td>${soundCell(r.sound)}<td title="${esc(r.ua)}">${esc(device(r.ua))}</td><td class="ref">${esc(r.ref) || '—'}</td></tr>`).join('')
  const refs = s.refs.map(r => `<tr><td class="ref">${esc(r.ref)}</td><td>${r.views}</td></tr>`).join('')
  // funnel: visits that got at least as far as each chapter
  const atLeast = CHAPTERS.map((_, i) => s.journey.filter(j => j.ch >= i).reduce((a, j) => a + j.n, 0))
  const started = atLeast[0] || 0
  const funnel = CHAPTERS.map((name, i) => `<div class="part"><span>${i < 6 ? i + 1 + '. ' : '★ '}${esc(name)}</span>
    <span class="track"><i style="width:${started ? (atLeast[i] / started) * 100 : 0}%;background:var(--acc)"></i></span><span>${atLeast[i]} · ${pctOf(atLeast[i], started)}</span></div>`).join('')
  const far = s.farthest.map(r => `<tr><td>${when(r.ts)}</td><td><a href="/admin?ip=${encodeURIComponent(r.ip)}">${esc(r.ip)}</a></td><td>${placeShort(r)}</td>${reachCell(r)}</tr>`).join('')
  return shell('Admin · beckzodiy.com', `
<h1>beckzodiy.com · visitors</h1>
<div class="tiles">${vt('Last 24 hours', s.d1)}${vt('Last 7 days', s.d7)}${vt('Last 30 days', s.d30)}${vt(`All time (${KEEP_DAYS}-day log)`, s.all)}</div>
<div class="tiles">
${tile('Avg. scrolled (30 days)', e.n ? Math.round(e.avg) + '%' : '—', `of the page, ${e.n} visits`)}
${tile('Scrolled to the end', e.n ? pctOf(e.done, e.n) : '—', `${e.done || 0} visits reached 90%+`)}
${tile('Avg. time on page', e.tn ? dur(e.secs) : '—', `active time, ${e.tn} visits`)}
${tile('Turned sound on', e.n ? pctOf(e.snd, e.n) : '—', `${e.snd || 0} visits`)}
${tile('Fans', fans, 'visitors with like score 75+')}
</div>
<h2>Universe journey: how far visitors got (30 days)</h2>
${started ? `<div class="wrap" style="padding:14px"><div class="parts" style="margin:0">${funnel}</div></div>` : '<div class="wrap empty">No journeys yet.</div>'}
${far ? `<h2>Farthest travellers</h2><div class="wrap"><table><tr><th>Time</th><th>IP</th><th>Location</th><th>Farthest point reached</th></tr>${far}</table></div>` : ''}
<h2>Views per day (Dubai time)</h2>
${s.days.length ? `<div class="chart">${bars}</div>` : '<div class="wrap empty">No visits yet.</div>'}
<h2>Countries</h2>
<div class="wrap">${ctry ? `<table><tr><th>Country</th><th>Visitors (IPs)</th><th>Views</th></tr>${ctry}</table>` : '<div class="empty">No locations yet.</div>'}</div>
<h2>Visitors (${s.visitors.length}${s.visitors.length === 300 ? '+' : ''}) <span class="sort">sort:
${sort === 'score' ? '<a href="/admin">latest</a><b>most liked</b>' : '<b>latest</b><a href="/admin?sort=score">most liked</a>'}</span></h2>
<div class="wrap">${vRows ? `<table><tr><th>IP</th><th>Location</th><th>Like</th><th>Visits</th><th>Days</th><th>Avg. scrolled</th><th>Avg. time</th><th>Sound</th><th>Last seen</th></tr>${vRows}</table>` : '<div class="empty">No visits yet.</div>'}</div>
<p class="mut" style="font-size:12px">Like score (0–100) = how far they read (40) + coming back on different days (25) + time spent (25) + sound on (10). Click an IP for the full profile.</p>
<h2>Where they came from (referrers)</h2>
<div class="wrap">${refs ? `<table><tr><th>Referrer</th><th>Views</th></tr>${refs}</table>` : '<div class="empty">No referrers yet (direct visits only).</div>'}</div>
<h2>Latest visits</h2>
<div class="wrap">${recent ? `<table><tr><th>Time</th><th>IP</th><th>Location</th><th>Page</th><th>Scrolled</th><th>Reached</th><th>Time</th><th>Sound</th><th>Device</th><th>Referrer</th></tr>${recent}</table>` : '<div class="empty">Nothing yet.</div>'}</div>`)
}

function profilePage(ip, s) {
  const back = '<p><a href="/admin">← all visitors</a></p>'
  if (!s.v) return shell(`${esc(ip)} · Admin`, `${back}<h1>${esc(ip)}</h1><div class="wrap empty">No visits from this IP.</div>`)
  const v = s.v, sc = likeScore(v), top = s.places[0]
  const tile = (t, big, sub = '') => `<div class="tile"><small>${t}</small><b>${big}</b><span>${sub}</span></div>`
  const parts = sc.parts.map(([name, got, max, why]) => `<div class="part"><span>${name}</span>
    <span class="track" title="${esc(why)}"><i style="width:${(got / max) * 100}%;background:${sc.color}"></i></span><span>${got} / ${max}</span></div>`).join('')
  const places = s.places.map(p => `<tr><td>${place(p)}</td><td>${esc(p.isp) || '—'}</td><td>${p.views}</td></tr>`).join('')
  const devices = s.devices.map(d => `<tr><td title="${esc(d.ua)}">${esc(device(d.ua))}</td><td class="ref mut">${esc(d.ua)}</td><td>${d.views}</td></tr>`).join('')
  const refs = s.refs.map(r => `<tr><td class="ref">${esc(r.ref)}</td><td>${r.views}</td></tr>`).join('')
  const visits = s.visits.map(r => `<tr><td>${when(r.ts)}</td><td>${placeShort(r)}</td>${pageCell(r.path)}${scrollCell(r.scroll)}${reachCell(r)}<td>${dur(r.secs)}</td>${soundCell(r.sound)}
    <td title="${esc(r.ua)}">${esc(device(r.ua))}</td><td class="ref">${esc(r.ref) || '—'}</td></tr>`).join('')
  return shell(`${esc(ip)} · Admin`, `${back}
<div class="hero"><div>
  <h1>${esc(ip)}</h1>
  <div class="place">${place(top)}</div>
  <div class="isp">${top?.isp ? 'Internet provider: ' + esc(top.isp) : ''}</div>
  <div class="parts">${parts}</div>
</div><div class="big"><b style="color:${sc.color}">${sc.total}</b><span style="color:${sc.color}">${sc.label}</span><div class="mut" style="font-size:12px">like score / 100</div></div></div>
<div class="tiles" style="margin-top:12px">
${tile('Visits', v.views)}${tile('Different days', v.days)}
${tile('Total time', dur(v.timed ? v.secs : null))}${tile('Avg. time / visit', dur(v.avgSecs))}
${tile('Avg. scrolled', v.avgScroll == null ? '—' : Math.round(v.avgScroll) + '%', v.maxScroll == null ? '' : `max ${v.maxScroll}%`)}
${tile('Sound on', v.sound == null ? '—' : `${v.soundVisits || 0} / ${v.views}`, 'visits')}
${tile('Farthest journey', v.maxCh == null ? '—' : `<span style="font-size:15px">${esc(CHAPTERS[v.maxCh])}</span>`, v.maxCh == null ? '' : `chapter ${Math.min(v.maxCh + 1, 6)} of 6`)}
${tile('First seen', `<span style="font-size:15px">${when(v.first)}</span>`)}${tile('Last seen', `<span style="font-size:15px">${when(v.last)}</span>`)}
</div>
<h2>Locations</h2>
<div class="wrap">${places ? `<table><tr><th>Place</th><th>Internet provider</th><th>Visits</th></tr>${places}</table>` : '<div class="empty">No location recorded (visits from before location tracking).</div>'}</div>
<h2>Devices</h2>
<div class="wrap"><table><tr><th>Device</th><th>Browser details</th><th>Visits</th></tr>${devices}</table></div>
${refs ? `<h2>Came from</h2><div class="wrap"><table><tr><th>Referrer</th><th>Visits</th></tr>${refs}</table></div>` : ''}
<h2>Visits</h2>
<div class="wrap"><table><tr><th>Time</th><th>Location</th><th>Page</th><th>Scrolled</th><th>Reached</th><th>Time</th><th>Sound</th><th>Device</th><th>Referrer</th></tr>${visits}</table></div>`)
}
