# beckzodiy.com

My aim, explained in 3D: **make sending money home to Uzbekistan cheap and instant, using legal stablecoins.**

A scroll story built with plain HTML + [three.js](https://threejs.org): a dotted globe, migrant money arcs, the old bank route, a data packet travelling Dubai → undersea fiber → Europe → Tashkent → Andijan, and a trip inside a fiber optic cable.

```bash
npm install
npm run build    # bundles src/main.js → public/app.js
npm run dev      # local preview
node scripts/globe-data.mjs   # regenerate src/geo.js (slow, ~8 min)
```

Every push to `main` deploys via `.github/workflows/deploy.yml`.

## Admin panel

`/admin` shows visitor stats: views, unique IPs, views per day, countries, how far people scroll, active time on the page, how many turn sound on, every visitor with approximate location and a 0–100 like score, referrers and the latest visits. `/admin?ip=…` is one visitor's profile: location and internet provider, like score breakdown, visits, devices. Location is Cloudflare's own IP lookup (`request.cf`), so no outside service. `public/track.js` reports scroll depth, active time and sound.

Like score = average % scrolled (40) + came back on different days, 5+ = full (25) + average active time, 3+ min = full (25) + sound turned on (10).

Visitors from the UAE (Cloudflare country `AE`) see a consent banner and are only logged after pressing OK; change `CONSENT_COUNTRIES` in `worker/index.js` to add countries or `['*']` to ask everyone. Visits are logged by `worker/index.js` into a SQLite Durable Object and kept for 90 days. Opening `/admin` marks your browser so your own visits aren't counted.

Login is HTTP Basic auth (any username). Set the password once:

```bash
npx wrangler secret put ADMIN_PASSWORD
```

or in Cloudflare: Workers & Pages → beckzodiy-publisher → Settings → Variables and Secrets → Add → Secret `ADMIN_PASSWORD`.
For local dev put `ADMIN_PASSWORD=...` in `.dev.vars` (add `DEV_COUNTRY=AE` to test the consent banner, and `DEV_CF={"country":"UZ","city":"Andijan"}` to fake a location).


## Pages
- `/` — **Uzoq qanchalik uzoq?** A sideways journey from Earth to the edge of the observable universe at true scale, in Uzbek (`public/index.html`, plain HTML). It reports the farthest point each visit reaches to the visit stats.
- `/maqsad` — the 3D story of my aim: cheap, instant money transfers home to Uzbekistan (`public/maqsad/index.html` + `src/` bundled to `public/app.js`).
- `/admin` — visitor stats, including how far visitors got on the universe journey.
