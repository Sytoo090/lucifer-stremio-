'use strict';
/**
 * Lucifer Donghua - Stremio addon
 * Zero dependencies, Node 18+. One file so it is easy to upload from a phone.
 *
 * Works as:
 *   - a plain Node server       -> `node index.js`   (Render, Railway, VPS, local)
 *   - a Vercel serverless entry -> exports the request handler
 */

const BASE = (process.env.SITE_BASE || 'https://luciferdonghua.org').replace(/\/+$/, '');
const HOST = new URL(BASE).host.replace(/^www\./, '');
const HOST_RE = HOST.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const SITE_PREFIX = `(?:(?:https?:)?\\/\\/(?:www\\.)?${HOST_RE})?`;

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

/* ------------------------------------------------------------------ */
/* HTTP + cache                                                        */
/* ------------------------------------------------------------------ */

async function request(url, { headers = {}, timeout = 15000, retries = 1 } = {}) {
  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt++) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeout);
    try {
      const res = await fetch(url, {
        redirect: 'follow',
        signal: ctrl.signal,
        headers: { 'User-Agent': UA, 'Accept-Language': 'en-US,en;q=0.9', ...headers },
      });
      if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
      return await res.text();
    } catch (err) {
      lastErr = err;
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastErr;
}

// Always call through this object (http.getText) so tests can replace it.
const http = {
  getText: (url, opts = {}) =>
    request(url, {
      ...opts,
      headers: { Accept: 'text/html,application/xhtml+xml,*/*;q=0.8', ...opts.headers },
    }),
  getJson: async (url, opts = {}) =>
    JSON.parse(
      await request(url, {
        ...opts,
        headers: { Accept: 'application/json,*/*', ...opts.headers },
      })
    ),
};

const store = new Map();
async function cached(key, ttlMs, loader) {
  const now = Date.now();
  const hit = store.get(key);
  if (hit && hit.exp > now) return hit.value;
  const value = await loader();
  store.set(key, { value, exp: now + ttlMs });
  if (store.size > 500) {
    for (const [k, v] of store) if (v.exp <= now) store.delete(k);
    if (store.size > 500) store.delete(store.keys().next().value);
  }
  return value;
}
const clearCache = () => store.clear();

/* ------------------------------------------------------------------ */
/* HTML helpers                                                        */
/* ------------------------------------------------------------------ */

const ENTITIES = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ',
  hellip: '\u2026', ndash: '\u2013', mdash: '\u2014',
  rsquo: '\u2019', lsquo: '\u2018', ldquo: '\u201C', rdquo: '\u201D',
};

function decodeEntities(s) {
  return String(s == null ? '' : s)
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(parseInt(d, 10)))
    .replace(/&([a-z]+);/gi, (m, n) => (n.toLowerCase() in ENTITIES ? ENTITIES[n.toLowerCase()] : m));
}

function stripTags(s) {
  return decodeEntities(String(s || '').replace(/<[^>]*>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim();
}

function absUrl(u) {
  if (!u) return '';
  u = decodeEntities(String(u).trim());
  if (u.startsWith('//')) return 'https:' + u;
  if (u.startsWith('/')) return BASE + u;
  return u;
}

function attr(tag, name) {
  const m = String(tag).match(new RegExp(`(?:^|[\\s"'])${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i'));
  return m ? (m[1] !== undefined ? m[1] : m[2]) : '';
}

function pickImg(chunk) {
  const m = String(chunk).match(/<img\b[^>]*>/i);
  if (!m) return '';
  const tag = m[0];
  const srcset = attr(tag, 'srcset').split(',')[0].trim().split(/\s+/)[0];
  const candidates = [attr(tag, 'data-lazy-src'), attr(tag, 'data-src'), attr(tag, 'src'), srcset];
  const good = candidates.find((c) => c && !c.startsWith('data:'));
  return good ? absUrl(good) : '';
}

function metaContent(html, prop) {
  const re = new RegExp(`<meta\\b[^>]*(?:property|name)=["']${prop}["'][^>]*>`, 'i');
  const m = html.match(re);
  return m ? decodeEntities(attr(m[0], 'content')) : '';
}

function cleanTitle(t) {
  return decodeEntities(t)
    .replace(/,?\s*on Lucifer Donghua\.?\s*$/i, '')
    .replace(/\s*[-|\u2013\u2014]\s*Lucifer Donghua.*$/i, '')
    .replace(/\s+/g, ' ')
    .trim();
}

const DATE_RE =
  /(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|June?|July?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\.?\s+\d{1,2},?\s+\d{4}/i;

function parseDate(text) {
  const m = String(text).match(DATE_RE);
  if (!m) return null;
  const t = Date.parse(m[0].replace('.', '') + ' UTC');
  return Number.isNaN(t) ? null : new Date(t).toISOString();
}

const JUNK_EMBED = /(facebook\.com|disqus\.com|google\.[a-z.]+|doubleclick|recaptcha|twitter\.com|youtube\.com|youtu\.be|histats|adsterra|popads)/i;

/* ------------------------------------------------------------------ */
/* Parsers (written against the animestream WordPress theme)           */
/* ------------------------------------------------------------------ */

function slugToName(slug) {
  return slug.split('-').map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(' ');
}

/** Cards that link to /anime/<slug>/ (homepage, listings, search). */
function parseCards(html) {
  const found = new Map();
  const re = new RegExp(
    `<a\\b[^>]*\\bhref\\s*=\\s*["']${SITE_PREFIX}\\/anime\\/([a-z0-9][a-z0-9-]*)\\/?["'][^>]*>`,
    'gi'
  );
  let m;
  while ((m = re.exec(html))) {
    const slug = m[1].toLowerCase();
    const after = html.slice(m.index + m[0].length, m.index + m[0].length + 2500);
    const cut = after.search(/<\/article>|<article\b/i);
    const body = cut >= 0 ? after.slice(0, cut) : after;

    let name = decodeEntities(attr(m[0], 'title'));
    if (!name) {
      const im = body.match(/<img\b[^>]*>/i);
      if (im) name = decodeEntities(attr(im[0], 'alt') || attr(im[0], 'title'));
    }
    if (!name) {
      const h = body.match(/<h[2-6]\b[^>]*>([\s\S]*?)<\/h[2-6]>/i);
      if (h) name = stripTags(h[1]);
    }
    if (!name) name = stripTags(body.split(/<\/a>/i)[0]);
    const poster = pickImg(body);

    const prev = found.get(slug);
    if (prev) {
      if (!prev.name && name) prev.name = name;
      if (!prev.poster && poster) prev.poster = poster;
    } else {
      found.set(slug, { slug, name, poster });
    }
  }
  return [...found.values()].map((c) => ({ ...c, name: c.name || slugToName(c.slug) }));
}

/** Episode links of a series page. */
function parseEpisodes(html, slug) {
  let region = html;
  let strict = true;
  const start = html.search(/class=["'][^"']*\beplister\b/i);
  if (start >= 0) {
    const end = html.indexOf('</ul>', start);
    region = html.slice(start, end > 0 ? end : undefined);
    strict = false;
  }
  const base = slug.replace(/-\d{4}$/, '');
  const re = new RegExp(
    `<a\\b[^>]*\\bhref\\s*=\\s*["']${SITE_PREFIX}\\/([a-z0-9][a-z0-9-]*-episode-(\\d+)[a-z0-9-]*)\\/?["'][^>]*>([\\s\\S]*?)<\\/a>`,
    'gi'
  );
  const byNumber = new Map();
  let m;
  while ((m = re.exec(region))) {
    const epSlug = m[1].toLowerCase();
    const number = parseInt(m[2], 10);
    if (strict && !(epSlug.startsWith(`${base}-episode-`) || epSlug.startsWith(`${slug}-episode-`))) continue;
    if (byNumber.has(number)) continue;
    byNumber.set(number, {
      slug: epSlug,
      number,
      title: `Episode ${number}`,
      released: parseDate(stripTags(m[3])),
    });
  }
  return [...byNumber.values()]
    .sort((a, b) => a.number - b.number)
    .map((e) => ({
      ...e,
      // Stremio needs a date on every video; fall back to a stable fake one.
      released: e.released || new Date(Date.UTC(2000, 0, 1 + e.number)).toISOString(),
    }));
}

/** A series page: title, poster, synopsis, genres, episodes. */
function parseSeries(html, slug) {
  const h1 = html.match(/<h1\b[^>]*>([\s\S]*?)<\/h1>/i);
  let name = h1 ? cleanTitle(stripTags(h1[1])) : '';
  if (!name) name = cleanTitle(metaContent(html, 'og:title'));
  if (!name) name = slugToName(slug);

  let poster = metaContent(html, 'og:image');
  if (!poster) {
    const t = html.match(/class=["'][^"']*thumb[^"']*["'][\s\S]{0,500}?<img\b[^>]*>/i);
    if (t) poster = pickImg(t[0]);
  }
  poster = absUrl(poster);

  let description = '';
  const d = html.match(/<div\b[^>]*itemprop=["']description["'][^>]*>([\s\S]*?)<\/div>/i);
  if (d) description = stripTags(d[1]);
  if (description.length < 20) {
    const e = html.match(/<div\b[^>]*class=["'][^"']*entry-content[^"']*["'][^>]*>([\s\S]*?)<\/div>/i);
    if (e) description = stripTags(e[1]);
  }
  if (description.length < 20) description = metaContent(html, 'og:description') || metaContent(html, 'description');

  const genres = [];
  const g = html.match(/<div\b[^>]*class=["'][^"']*genxed[^"']*["'][^>]*>([\s\S]*?)<\/div>/i);
  if (g) {
    for (const a of g[1].matchAll(/<a\b[^>]*>([\s\S]*?)<\/a>/gi)) {
      const t = stripTags(a[1]);
      if (t && !genres.includes(t)) genres.push(t);
    }
  }

  const y = name.match(/\((\d{4})\)/) || slug.match(/-(\d{4})$/);
  return {
    name,
    poster,
    description,
    genres,
    year: y ? y[1] : '',
    episodes: parseEpisodes(html, slug),
  };
}

/** Embedded players of an episode page (mirror <select> + plain iframes). */
function parseEmbeds(html) {
  const list = [];
  const seen = new Set();
  const push = (url, name) => {
    url = absUrl(url);
    if (!/^https?:\/\//i.test(url) || JUNK_EMBED.test(url) || seen.has(url)) return;
    seen.add(url);
    let label = name;
    if (!label) {
      try { label = new URL(url).hostname.replace(/^www\./, ''); } catch { label = 'player'; }
    }
    list.push({ url, name: label });
  };

  for (const m of html.matchAll(/<option\b([^>]*)>([\s\S]*?)<\/option>/gi)) {
    const val = attr(m[1], 'value').trim();
    const label = stripTags(m[2]);
    if (!val) continue;
    let src = '';
    if (/^(?:https?:)?\/\//i.test(val)) {
      src = val;
    } else if (/^[A-Za-z0-9+/=]{16,}$/.test(val)) {
      let decoded = '';
      try { decoded = Buffer.from(val, 'base64').toString('utf8'); } catch { /* ignore */ }
      const f = decoded.match(/<iframe\b[^>]*?\bsrc\s*=\s*["']([^"']+)["']/i);
      src = f ? f[1] : /^(?:https?:)?\/\//i.test(decoded.trim()) ? decoded.trim() : '';
    }
    if (src) push(src, label);
  }

  for (const m of html.matchAll(/<iframe\b[^>]*>/gi)) {
    const src = attr(m[0], 'data-lazy-src') || attr(m[0], 'data-src') || attr(m[0], 'src');
    if (src && !src.startsWith('about:')) push(src, '');
  }
  return list;
}

/* ------------------------------------------------------------------ */
/* Embed resolvers: turn an embed page into a direct stream if possible */
/* ------------------------------------------------------------------ */

function dailymotionId(url) {
  let m = url.match(/dailymotion\.com\/(?:embed\/)?video\/([a-zA-Z0-9]+)/i);
  if (m) return m[1];
  m = url.match(/dailymotion\.com\/[^?]*\?(?:[^#]*&)?video=([a-zA-Z0-9]+)/i);
  if (m) return m[1];
  m = url.match(/dai\.ly\/([a-zA-Z0-9]+)/i);
  return m ? m[1] : null;
}

async function resolveDailymotion(url, referer) {
  const id = dailymotionId(url);
  if (!id) return [];
  const data = await http.getJson(`https://www.dailymotion.com/player/metadata/video/${id}`, {
    headers: { Referer: referer, Origin: BASE },
  });
  if (!data || data.error || !data.qualities) return [];
  const all = Object.values(data.qualities).flat();
  const hls = all.find((q) => q && q.url && (/mpegurl/i.test(q.type || '') || /\.m3u8/i.test(q.url)));
  return hls ? [{ label: 'Dailymotion (HLS auto)', url: hls.url }] : [];
}

function rumbleId(url) {
  const m = url.match(/rumble\.com\/embed\/([a-z0-9]+)/i);
  return m ? m[1] : null;
}

async function resolveRumble(url, referer) {
  const id = rumbleId(url);
  if (!id) return [];
  const data = await http.getJson(`https://rumble.com/embedJS/u3/?request=video&ver=2&v=${id}`, {
    headers: { Referer: referer },
  });
  const ua = data && data.ua;
  if (!ua) return [];
  const out = [];
  if (ua.hls) {
    const h = ua.hls.auto || Object.values(ua.hls)[0];
    if (h && h.url) out.push({ label: 'Rumble (HLS)', url: h.url });
  }
  if (ua.mp4) {
    const qualities = Object.keys(ua.mp4).map(Number).filter(Boolean).sort((a, b) => b - a);
    for (const q of qualities.slice(0, 3)) {
      const e = ua.mp4[q];
      if (e && e.url) out.push({ label: `Rumble ${q}p`, url: e.url });
    }
  }
  return out;
}

async function resolveEmbed(url, referer) {
  try {
    if (/dailymotion\.com|dai\.ly/i.test(url)) return await resolveDailymotion(url, referer);
    if (/rumble\.com/i.test(url)) return await resolveRumble(url, referer);
  } catch (err) {
    console.error('[resolver]', url, err.message);
  }
  return [];
}

/* ------------------------------------------------------------------ */
/* Addon logic                                                         */
/* ------------------------------------------------------------------ */

const TTL = { list: 10 * 60e3, meta: 30 * 60e3, stream: 3 * 60e3 };

const CATALOGS = [
  { id: 'lucifer-latest', name: 'Lucifer Donghua - Latest', order: 'update' },
  { id: 'lucifer-popular', name: 'Lucifer Donghua - Popular', order: 'popular' },
  { id: 'lucifer-rating', name: 'Lucifer Donghua - Top Rated', order: 'rating' },
];

function manifest() {
  return {
    id: 'org.luciferdonghua.stremio',
    version: '1.0.0',
    name: 'Lucifer Donghua',
    description: 'Donghua (Chinese anime) with English subtitles, from luciferdonghua.org',
    resources: ['catalog', 'meta', 'stream'],
    types: ['series'],
    idPrefixes: ['lucifer:'],
    catalogs: [
      ...CATALOGS.map((c) => ({ type: 'series', id: c.id, name: c.name, extra: [{ name: 'skip' }] })),
      {
        type: 'series',
        id: 'lucifer-search',
        name: 'Lucifer Donghua - Search',
        extra: [{ name: 'search', isRequired: true }],
      },
    ],
    behaviorHints: { configurable: false, configurationRequired: false },
  };
}

const toPreview = (c) => ({
  id: `lucifer:s:${c.slug}`,
  type: 'series',
  name: c.name,
  poster: c.poster || undefined,
  posterShape: 'poster',
});

const pageSizes = new Map();

function fetchListPage(cat, page) {
  return cached(`list:${cat.order}:${page}`, TTL.list, async () =>
    parseCards(
      await http.getText(`${BASE}/anime/?page=${page}&status=&type=&order=${cat.order}`, {
        headers: { Referer: `${BASE}/` },
      })
    )
  );
}

async function getListItems(cat, skip) {
  let size = pageSizes.get(cat.order);
  if (!size) {
    const first = await fetchListPage(cat, 1);
    size = first.length || 20;
    pageSizes.set(cat.order, size);
    if (skip < size) return first;
  }
  return fetchListPage(cat, Math.floor(skip / size) + 1);
}

async function getCatalog(id, extra = {}) {
  const skip = parseInt(extra.skip, 10) || 0;
  if (id === 'lucifer-search') {
    const q = String(extra.search || '').trim();
    if (!q) return [];
    const items = await cached(`search:${q.toLowerCase()}`, TTL.list, async () =>
      parseCards(await http.getText(`${BASE}/?s=${encodeURIComponent(q)}`, { headers: { Referer: `${BASE}/` } }))
    );
    return items.slice(skip, skip + 50).map(toPreview);
  }
  const cat = CATALOGS.find((c) => c.id === id);
  if (!cat) return [];
  return (await getListItems(cat, skip)).map(toPreview);
}

async function getMeta(id) {
  const slug = String(id).replace(/^lucifer:s:/, '');
  if (!/^[a-z0-9-]+$/.test(slug)) return null;
  return cached(`meta:${slug}`, TTL.meta, async () => {
    const html = await http.getText(`${BASE}/anime/${slug}/`, { headers: { Referer: `${BASE}/` } });
    const s = parseSeries(html, slug);
    return {
      id: `lucifer:s:${slug}`,
      type: 'series',
      name: s.name,
      poster: s.poster || undefined,
      background: s.poster || undefined,
      description: s.description || undefined,
      genres: s.genres.length ? s.genres : undefined,
      releaseInfo: s.year || undefined,
      videos: s.episodes.map((e) => ({
        id: `lucifer:e:${e.slug}`,
        title: e.title,
        season: 1,
        episode: e.number,
        released: e.released,
      })),
    };
  });
}

async function getStreams(id) {
  const epSlug = String(id).replace(/^lucifer:e:/, '');
  if (!/^[a-z0-9-]+$/.test(epSlug)) return [];
  return cached(`stream:${epSlug}`, TTL.stream, async () => {
    const pageUrl = `${BASE}/${epSlug}/`;
    const html = await http.getText(pageUrl, { headers: { Referer: `${BASE}/` } });
    const embeds = parseEmbeds(html);
    const resolved = await Promise.all(
      embeds.map(async (e) => ({ e, direct: await resolveEmbed(e.url, pageUrl) }))
    );
    const streams = [];
    for (const { e, direct } of resolved) {
      for (const d of direct) {
        streams.push({ name: 'Lucifer', title: `${d.label} \u00B7 ${e.name}`, url: d.url });
      }
    }
    for (const e of embeds) {
      streams.push({ name: 'Lucifer', title: `\uD83C\uDF10 Open in browser \u00B7 ${e.name}`, externalUrl: e.url });
    }
    if (!embeds.length) {
      streams.push({ name: 'Lucifer', title: '\uD83C\uDF10 Open episode page', externalUrl: pageUrl });
    }
    return streams;
  });
}

/* ------------------------------------------------------------------ */
/* HTTP router                                                         */
/* ------------------------------------------------------------------ */

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': '*',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
};

function sendJson(res, body, cache) {
  res.writeHead(200, {
    ...CORS,
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': cache || 'no-store',
  });
  res.end(JSON.stringify(body));
}

function sendHtml(res, html) {
  res.writeHead(200, { ...CORS, 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(html);
}

const escHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function landing(req, res) {
  const host = req.headers['x-forwarded-host'] || req.headers.host || 'localhost';
  const proto = req.headers['x-forwarded-proto'] || (/^localhost|^127\./.test(host) ? 'http' : 'https');
  const manifestUrl = `${proto}://${host}/manifest.json`;
  const installUrl = `stremio://${host}/manifest.json`;
  sendHtml(
    res,
    `<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Lucifer Donghua - Stremio</title>
<style>
body{font-family:system-ui,sans-serif;background:#111;color:#eee;margin:0;padding:24px;text-align:center}
h1{font-size:1.6rem}
a.btn{display:block;max-width:320px;margin:20px auto;padding:14px;background:#7b5bf5;color:#fff;border-radius:12px;text-decoration:none;font-weight:700}
code{display:block;direction:ltr;word-break:break-all;background:#222;padding:12px;border-radius:8px;margin:12px auto;max-width:520px}
p{color:#bbb}
</style></head><body>
<h1>Lucifer Donghua</h1>
<p>\u0625\u0636\u0627\u0641\u0629 \u0633\u062A\u0631\u064A\u0645\u0648 \u0644\u0645\u0648\u0642\u0639 luciferdonghua.org</p>
<a class="btn" href="${escHtml(installUrl)}">\u062A\u062B\u0628\u064A\u062A \u0641\u064A \u0633\u062A\u0631\u064A\u0645\u0648</a>
<p>\u0623\u0648 \u0627\u0646\u0633\u062E \u0627\u0644\u0631\u0627\u0628\u0637 \u0648\u0627\u0644\u0635\u0642\u0647 \u0641\u064A \u0642\u0633\u0645 Add-ons:</p>
<code>${escHtml(manifestUrl)}</code>
</body></html>`
  );
}

function parseExtra(str) {
  const extra = {};
  if (!str) return extra;
  for (const part of str.split('&')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    const k = part.slice(0, i);
    let v = part.slice(i + 1);
    try { v = decodeURIComponent(v); } catch { /* keep raw */ }
    extra[k] = v;
  }
  return extra;
}

async function handle(req, res) {
  try {
    if (req.method === 'OPTIONS') {
      res.writeHead(204, CORS);
      return res.end();
    }
    const url = new URL(req.url || '/', 'http://localhost');
    const segs = url.pathname.split('/').filter(Boolean);
    if (segs[0] === 'api') segs.shift();
    const dec = (s) => { try { return decodeURIComponent(s); } catch { return s; } };
    const strip = (s) => String(s || '').replace(/\.json$/i, '');
    const [kind, , rawId, rawExtra] = segs;

    if (!kind || kind === 'configure' || kind === 'index.html') return landing(req, res);
    if (kind === 'manifest.json') return sendJson(res, manifest(), 'public, max-age=3600');

    if (kind === 'debug') {
      // Diagnostic page: shows what the site returns to this server.
      const out = {};
      const targets = [
        ['home', `${BASE}/`],
        ['list', `${BASE}/anime/?page=1&status=&type=&order=update`],
      ];
      for (const [label, target] of targets) {
        try {
          const r = await fetch(target, {
            headers: { 'User-Agent': UA, 'Accept-Language': 'en-US,en;q=0.9' },
            redirect: 'follow',
          });
          const text = await r.text();
          const cards = parseCards(text);
          out[label] = {
            url: target,
            status: r.status,
            length: text.length,
            title: (text.match(/<title[^>]*>([^<]*)/i) || [])[1] || null,
            cards: cards.length,
            sample: cards.slice(0, 3),
            head: text.slice(0, 200),
          };
        } catch (e) {
          out[label] = { url: target, error: e.message };
        }
      }
      return sendJson(res, out);
    }

    if (kind === 'catalog' && rawId) {
      const metas = await getCatalog(dec(strip(rawId)), parseExtra(strip(rawExtra))).catch((e) => {
        console.error('[catalog]', e.message);
        return [];
      });
      return sendJson(res, { metas }, 'public, max-age=300');
    }
    if (kind === 'meta' && rawId) {
      const meta = await getMeta(dec(strip(rawId))).catch((e) => {
        console.error('[meta]', e.message);
        return null;
      });
      return sendJson(res, { meta: meta || null }, 'public, max-age=600');
    }
    if (kind === 'stream' && rawId) {
      const streams = await getStreams(dec(strip(rawId))).catch((e) => {
        console.error('[stream]', e.message);
        return [];
      });
      return sendJson(res, { streams }, 'public, max-age=60');
    }

    res.writeHead(404, { ...CORS, 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'not found' }));
  } catch (err) {
    console.error('[handler]', err);
    res.writeHead(500, { ...CORS, 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'internal error' }));
  }
}

module.exports = handle;
Object.assign(module.exports, {
  handle, manifest, getCatalog, getMeta, getStreams,
  parseCards, parseSeries, parseEpisodes, parseEmbeds, resolveEmbed,
  http, clearCache,
});

if (require.main === module) {
  const port = Number(process.env.PORT) || 7000;
  require('http')
    .createServer(handle)
    .listen(port, () => console.log(`Lucifer Donghua addon: http://localhost:${port}/manifest.json`));
}
