// Visit stats: IP and approximate location (seen by the server), how far the page was scrolled,
// active time on the page, and whether sound was turned on.
// Visitors from countries that need consent (UAE) see a banner first; nothing is stored until they accept.
(() => {
  const vid = (crypto.randomUUID && crypto.randomUUID()) || Date.now().toString(36) + Math.random().toString(36).slice(2)
  let logged = false, dirty = false, maxScroll = 0, soundOn = false, secs = 0, lastActive = Date.now()
  // Pages that scroll sideways (the universe journey) report their own progress through bzTrack.progress().
  let custom = false, reach = null // reach: farthest point { x, km, ch, name }
  window.bzTrack = {
    progress(pct, x, km, ch, name) {
      custom = true
      if (pct > maxScroll) { maxScroll = pct; dirty = true }
      if (!reach || x > reach.x) { reach = { x, km, ch, name: String(name || '').slice(0, 80) }; dirty = true }
      lastActive = Date.now()
    },
  }

  // active time: counts only while the tab is visible and the visitor did something in the last minute
  for (const ev of ['scroll', 'pointermove', 'pointerdown', 'keydown', 'touchstart', 'wheel'])
    addEventListener(ev, () => { lastActive = Date.now() }, { passive: true })
  setInterval(() => {
    if (document.visibilityState === 'visible' && Date.now() - lastActive < 60000) { secs++; dirty = true }
  }, 1000)

  const pct = () => {
    const h = document.documentElement.scrollHeight - innerHeight
    return h > 0 ? Math.min(100, Math.round((scrollY / h) * 100)) : 100
  }
  addEventListener('scroll', () => {
    if (custom) return
    const p = pct()
    if (p > maxScroll) { maxScroll = p; dirty = true }
  }, { passive: true })

  const watchSound = () => {
    const b = document.getElementById('snd')
    if (!b) return
    new MutationObserver(() => {
      if (!soundOn && b.classList.contains('on')) { soundOn = true; dirty = true }
    }).observe(b, { attributes: true, attributeFilter: ['class'] })
  }
  if (document.readyState === 'loading') addEventListener('DOMContentLoaded', watchSound)
  else watchSound()

  const flush = () => {
    if (!logged || !dirty) return
    dirty = false
    navigator.sendBeacon('/api/update', JSON.stringify({ vid, scroll: maxScroll, sound: soundOn, secs, ...(reach ? { rx: reach.x, rkm: reach.km, rch: reach.ch, reach: reach.name } : {}) }))
  }
  addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') flush() })
  addEventListener('pagehide', flush)
  setInterval(flush, 15000)

  const post = (url, data) => fetch(url, { method: 'POST', body: JSON.stringify(data), keepalive: true }).then(r => r.json())
  const visit = { vid, path: location.pathname, ref: document.referrer }
  const started = r => { logged = !!r.logged; dirty = true; flush() }

  post('/api/hit', visit).then(r => { if (r.ask) banner(); else started(r) }).catch(() => {})

  function banner() {
    const css = document.createElement('style')
    css.textContent = `
      .consent{position:fixed;z-index:50;left:50%;bottom:20px;transform:translateX(-50%);width:min(560px,calc(100% - 24px));
        background:rgba(8,10,24,.94);border:1px solid rgba(255,255,255,.16);border-radius:16px;padding:16px 18px;
        font:12px/1.6 "JetBrains Mono",ui-monospace,monospace;color:#c9d0ea;backdrop-filter:blur(8px);box-shadow:0 12px 40px rgba(0,0,0,.5)}
      .consent div{display:flex;gap:10px;margin-top:12px;justify-content:flex-end}
      .consent button{font:inherit;letter-spacing:.08em;text-transform:uppercase;padding:9px 16px;border-radius:999px;cursor:pointer;
        border:1px solid rgba(255,255,255,.2);background:rgba(255,255,255,.06);color:#f1f4ff}
      .consent button.yes{background:#2fe6a7;border-color:#2fe6a7;color:#04050c;font-weight:700}`
    document.head.appendChild(css)
    const box = document.createElement('div')
    box.className = 'consent'
    box.setAttribute('role', 'dialog')
    const uz = (document.documentElement.lang || '').startsWith('uz')
    box.setAttribute('aria-label', uz ? 'Tashriflar statistikasiga rozilik' : 'Visitor stats consent')
    box.innerHTML = uz
      ? `Tashrif buyuruvchilarni sanash uchun bu sayt <b>IP manzilingiz</b>, taxminiy joylashuvingiz (shahar), qancha vaqt boʻlganingiz va qanchalik uzoq sayohat qilganingizni saqlashi mumkin.
      90 kun saqlanadi, hech qachon sotilmaydi va hech kimga berilmaydi.
      <div><button class="no">Yoʻq, rahmat</button><button class="yes">Roziman</button></div>`
      : `To count visitors, this site can save your <b>IP address</b>, your approximate location (city), how long you stay, how far you scroll and whether you turn sound on.
      Kept 90 days, never sold or shared.
      <div><button class="no">No thanks</button><button class="yes">OK</button></div>`
    document.body.appendChild(box)
    box.querySelector('.yes').onclick = () => { box.remove(); post('/api/consent', { ...visit, yes: true }).then(started).catch(() => {}) }
    box.querySelector('.no').onclick = () => { box.remove(); post('/api/consent', { yes: false }).catch(() => {}) }
  }
})()
