'use strict';
/*
 * Mythologer Lite: a stripped-down, server-rendered version of the site for feature phones,
 * tiny screens and very slow connections. No JavaScript, no fonts, no images unless asked.
 *
 * It does not touch the database. Every action goes through the same /api routes the main app uses
 * (called over the loopback interface), so all the existing rules, limits and permissions still apply.
 *
 * Mounted from server.js:   require('./lite')(app, { port, verify, secret, frontendUrl })
 * Served at:                /lite
 */
const http = require('http');
const https = require('https');
const crypto = require('crypto');
const zlib = require('zlib');

module.exports = function liteMount(app, opts) {
  const PORT = opts.port;
  const API_HOST = opts.apiHost || '127.0.0.1';
  const verify = opts.verify;                       // token => payload (throws when invalid)
  const SECRET = String(opts.secret || 'lite');
  const FRONT = String(opts.frontendUrl || 'https://saukile2.github.io/Mythologer/').replace(/\/?$/, '/');
  const BASE = '/lite';
  const PER = 10;                                   // list items per page
  const CHARS = 5000;                               // article/chapter text per page

  /* ---------- small helpers ---------- */
  const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
  const fmt = s => esc(s).replace(/\r?\n/g, '<br>');
  const when = s => esc(String(s || '').replace('T', ' ').slice(0, 16));
  const clip = (s, n) => { s = String(s || '').replace(/\s+/g, ' ').trim(); return s.length > n ? s.slice(0, n - 1) + '…' : s; };
  const nameOf = o => (o && (o.display_name || o.username || o.author || o.sender_username)) || 'member';
  const intOr = (v, d) => { const n = parseInt(v, 10); return Number.isFinite(n) && n > 0 ? n : d; };
  const idOk = v => /^[A-Za-z0-9_-]{1,60}$/.test(String(v || ''));
  const numOk = v => /^\d{1,9}$/.test(String(v || ''));
  const safeBack = b => (typeof b === 'string' && /^\/lite[A-Za-z0-9_\/\-.?=&%]*$/.test(b)) ? b : BASE;
  const csrfFor = tok => crypto.createHmac('sha256', SECRET).update('lite-csrf:' + tok).digest('hex').slice(0, 24);

  function parseCookies(h) {
    const out = {};
    String(h || '').split(';').forEach(p => { const i = p.indexOf('='); if (i > 0) out[p.slice(0, i).trim()] = decodeURIComponent(p.slice(i + 1).trim()); });
    return out;
  }
  function readBody(req) {
    return new Promise(resolve => {
      if (req.method !== 'POST') return resolve(new URLSearchParams());
      let size = 0; const chunks = [];
      req.on('data', d => { size += d.length; if (size > 110000) { req.destroy(); resolve(new URLSearchParams()); } else chunks.push(d); });
      req.on('end', () => resolve(new URLSearchParams(Buffer.concat(chunks).toString('utf8'))));
      req.on('error', () => resolve(new URLSearchParams()));
    });
  }

  function send(c, status, html, extra) {
    const buf = Buffer.from(html, 'utf8');
    const headers = Object.assign({
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': (c.me || c.noCache) ? 'no-store' : 'public, max-age=60',
      'Vary': 'Cookie, Accept-Encoding',
      'X-Robots-Tag': 'noindex'
    }, extra || {});
    let body = buf;
    if (buf.length > 700 && /\bgzip\b/.test(c.req.headers['accept-encoding'] || '')) { body = zlib.gzipSync(buf); headers['Content-Encoding'] = 'gzip'; }
    headers['Content-Length'] = body.length;
    c.res.writeHead(status, headers); c.res.end(body);
  }
  function redirect(c, to, cookies) {
    const h = { Location: to, 'Cache-Control': 'no-store' };
    if (cookies && cookies.length) h['Set-Cookie'] = cookies;
    c.res.writeHead(303, h); c.res.end();
  }
  function cookie(c, name, value, maxAge, httpOnly) {
    const secure = c.req.secure || /https/i.test(c.req.headers['x-forwarded-proto'] || '');
    return `${name}=${encodeURIComponent(value)}; Path=${BASE}; Max-Age=${maxAge}; SameSite=Lax${httpOnly ? '; HttpOnly' : ''}${secure ? '; Secure' : ''}`;
  }

  /* ---------- talking to the existing API ---------- */
  function rawApi(c, method, path, body) {
    return new Promise(resolve => {
      const data = body ? JSON.stringify(body) : null;
      const headers = { Accept: 'application/json', 'X-Forwarded-For': c.ip };
      if (c.tok) headers.Authorization = 'Bearer ' + c.tok;
      if (data) { headers['Content-Type'] = 'application/json'; headers['Content-Length'] = Buffer.byteLength(data); }
      const r = http.request({ host: API_HOST, port: PORT, path, method, headers, timeout: 25000 }, resp => {
        const chunks = []; resp.on('data', d => chunks.push(d));
        resp.on('end', () => { let j = null; try { j = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch (e) { /* not json */ } resolve({ status: resp.statusCode, data: j }); });
      });
      r.on('timeout', () => r.destroy(new Error('timeout')));
      r.on('error', () => resolve({ status: 0, data: null }));
      if (data) r.write(data);
      r.end();
    });
  }
  async function A(c, method, path, body) {
    const r = await rawApi(c, method, path, body);
    if (c.tok && (r.status === 401 || (r.status === 403 && r.data && r.data.error === 'Invalid token'))) throw { expired: true };
    r.ok = r.status >= 200 && r.status < 300;
    r.err = r.ok ? '' : (r.data && r.data.error) || (r.status === 0 ? 'The server could not be reached. It may be waking up; please try again in a minute.' : 'Something went wrong. Please try again.');
    return r;
  }

  // The static articles live on GitHub Pages; fetch and remember them for a few minutes.
  let staticCache = { at: 0, list: [] };
  function loadStatic() {
    return new Promise(resolve => {
      if (Date.now() - staticCache.at < 600000 && staticCache.list.length) return resolve(staticCache.list);
      try {
        const lib = FRONT.startsWith('http:') ? http : https;
        const r = lib.get(FRONT + 'articles.json', { timeout: 8000 }, resp => {
          if (resp.statusCode !== 200) { resp.resume(); return resolve(staticCache.list); }
          const chunks = []; resp.on('data', d => chunks.push(d));
          resp.on('end', () => { try { const j = JSON.parse(Buffer.concat(chunks).toString('utf8')); staticCache = { at: Date.now(), list: j.articles || [] }; } catch (e) { /* keep old */ } resolve(staticCache.list); });
        });
        r.on('timeout', () => r.destroy());
        r.on('error', () => resolve(staticCache.list));
      } catch (e) { resolve(staticCache.list); } // never let a fetch problem break the Articles page
    });
  }
  async function allArticles(c) {
    const [stat, dbr] = await Promise.all([loadStatic(), A(c, 'GET', '/api/articles')]);
    const dbs = (dbr.ok && Array.isArray(dbr.data)) ? dbr.data : [];
    const replaced = new Set(dbs.map(a => a.replaces).filter(Boolean));
    return dbs.concat(stat.filter(a => a && !replaced.has(a.id)));
  }

  /* ---------- page furniture ---------- */
  // Patina look: verdigris, brass and bone. Plain colour values and no web fonts, so old and tiny browsers cope.
  const CSS = 'body{font:16px/1.5 sans-serif;margin:0 auto;padding:0 8px 8px;max-width:42em;background:#f3ede0;color:#1e2a27}a{color:#0f6256}a:visited{color:#5b4a7a}' +
    'h1,h2,h3,.logo{font-family:Georgia,serif}h1{font-size:1.35em;margin:.6em 0 .4em}h2{font-size:1.1em;margin:1em 0 .4em;border-bottom:1px solid #b8923f;padding-bottom:2px}h3{font-size:1em;margin:.8em 0 .2em}' +
    '.n{background:#12342f;color:#e9dfc6;margin:0 -8px 8px;padding:8px 8px 4px;border-bottom:3px solid #b8923f;font-size:.9em}.logo{display:block;letter-spacing:.14em;color:#e3c372;margin-bottom:4px}' +
    '.n a,.n a:visited{display:inline-block;color:#e9dfc6;text-decoration:none;white-space:nowrap;padding:3px 8px;margin:0 2px 4px 0;border:1px solid #3c635b;border-radius:4px}.n a.on,.n a.on:visited{background:#e3c372;border-color:#e3c372;color:#12342f;font-weight:bold}' +
    '.i{background:#fffcf4;border:1px solid #d8ccae;border-left:3px solid #b8923f;border-radius:4px;padding:8px 10px;margin:0 0 8px;overflow-wrap:break-word;word-wrap:break-word}.i>a:first-child{font-weight:bold}' +
    '.me{background:#e3efe9;border-left-color:#0f6256}.m{color:#6a6f66;font-size:.85em}.e{color:#9c1c1c;font-weight:bold}.k{color:#0f6256;font-weight:bold}' +
    '.cl{display:inline-block;font-size:.72em;font-weight:bold;text-transform:uppercase;padding:0 6px;border-radius:3px;border:1px solid #6a6f66;color:#1e2a27}.cl-documented{background:#cfe9de;border-color:#0f6256}.cl-disputed{background:#f4e2b8;border-color:#8a6a22}.cl-speculation{background:#e4dbf3;border-color:#6a4a9a}' +
    '.pin{display:inline-block;background:#e3c372;color:#12342f;font-size:.75em;font-weight:bold;padding:0 6px;border-radius:3px;margin-right:4px}.re{margin-left:14px}' +
    'input,textarea,select{width:100%;box-sizing:border-box;font:inherit;padding:8px;margin:2px 0 8px;border:1px solid #b9ab89;border-radius:4px;background:#fffcf4;color:#1e2a27}input[type=hidden]{display:none}' +
    'button{font:inherit;padding:8px 14px;margin:0 4px 4px 0;border:1px solid #12342f;border-radius:4px;background:#12342f;color:#f3ede0}button.alt{background:transparent;color:#1e2a27;border-color:#b9ab89}button.on{background:#e3c372;border-color:#8a6a22;color:#12342f;font-weight:bold}' +
    '.bar{height:6px;background:#e4dac0;border-radius:3px;margin:2px 0 8px}.bar b{display:block;height:6px;background:#0f6256;border-radius:3px}' +
    'blockquote{margin:.6em 0;padding-left:.8em;border-left:3px solid #b8923f}img{max-width:100%;height:auto;border-radius:4px}' +
    '@media(prefers-color-scheme:dark){.cl{color:#12342f}body{background:#0c1b19;color:#e9e2cf}a{color:#7fd0bd}a:visited{color:#c4b0e6}.i{background:#132a26;border-color:#2b4a44;border-left-color:#b8923f}.me{background:#17362f;border-left-color:#7fd0bd}.m{color:#9fb0a8}.e{color:#ff9a8c}.k{color:#7fd0bd}input,textarea,select{background:#10231f;color:#e9e2cf;border-color:#3c635b}button{background:#e3c372;border-color:#e3c372;color:#12342f}button.alt{background:transparent;color:#e9e2cf;border-color:#3c635b}.bar{background:#2b4a44}.bar b{background:#7fd0bd}}';

  async function restrictedPage(c) {
    c.noCache = true;
    const r = await rawApi(c, 'GET', '/api/me/status'), s = r.data || {}, ap = s.appeal || {};
    const head = { mute: 'Your account is muted.', suspend: 'Your account is suspended.', ban: 'Your account is banned.', delete: 'Your account is scheduled for deletion.' }[s.kind] || 'Your account is restricted.';
    const utc = v => String(v || '').slice(0, 16).replace('T', ' ') + ' UTC';
    const lines = ['<b>' + esc(s.sender || 'Mythologer Moderation') + '</b>'];
    if (s.reason) lines.push('Reason: ' + esc(s.reason));
    if (s.kind === 'delete') lines.push('Permanent removal in ' + esc(s.days_left) + ' day(s), on ' + esc(String(s.wipe_at || '').slice(0, 10)) + '.');
    else if (s.kind) lines.push(s.until ? 'Until: ' + esc(utc(s.until)) : 'Duration: indefinite.');
    let appeal = '';
    if (ap.open) appeal = '<p>Your appeal is waiting for review.</p>';
    else if (ap.blocked_reason === 'cooldown') appeal = '<p>You can appeal again after ' + esc(String(ap.cooldown_until || '').slice(0, 10)) + '.</p>';
    else if (ap.can_appeal) appeal = '<p>To appeal, open the full Mythologer site: <a href="' + esc(FRONT + '#account-status') + '">' + esc(FRONT + '#account-status') + '</a></p>';
    const last = (s.appeals || []).find(a => a.status !== 'open');
    const dec = last ? '<p>Last appeal: ' + (last.status === 'approved' ? 'approved' : 'not approved') + (last.decision_message ? '. ' + esc(last.decision_message) : '.') + '</p>' : '';
    return layout(c, 'Account status', '<h1>Account status</h1><p><b>' + esc(head) + '</b></p><p>' + lines.join('<br>') + '</p>' + appeal + dec +
      '<form method="post" action="' + BASE + '/logout">' + csrfField(c) + '<p><button>Log out</button></p></form>');
  }
  async function layout(c, title, inner, o) {
    o = o || {};
    let mc = 0, nc = 0, rq = 0;
    if (c.me && !c.mustChange && !c.restricted) {
      const [a, b] = await Promise.all([rawApi(c, 'GET', '/api/me/messages/unread-count'), rawApi(c, 'GET', '/api/me/notifications/unread-count')]);
      if (a.data) { mc = a.data.count || 0; rq = a.data.requests || 0; }
      if (b.data) nc = b.data.count || 0;
    }
    const badge = n => n ? ' <b>(' + n + ')</b>' : '';
    const nav = c.me
      ? `<a href="${BASE}" accesskey="0">Home</a> <a href="${BASE}/inbox" accesskey="1">1 Msgs${badge(mc + rq)}</a> <a href="${BASE}/community" accesskey="2">2 Talk</a> <a href="${BASE}/lounge" accesskey="3">3 Lounge</a> <a href="${BASE}/articles" accesskey="4">4 Read</a> <a href="${BASE}/books" accesskey="5">5 Books</a> <a href="${BASE}/notifications" accesskey="6">6 Alerts${badge(nc)}</a> <a href="${BASE}/members" accesskey="7">7 Members</a> <a href="${BASE}/desk" accesskey="8">8 Desk</a> <a href="${BASE}/me" accesskey="9">9 Me</a>`
      : `<a href="${BASE}" accesskey="0">Home</a> <a href="${BASE}/community" accesskey="2">2 Talk</a> <a href="${BASE}/articles" accesskey="4">4 Read</a> <a href="${BASE}/books" accesskey="5">5 Books</a> <a href="${BASE}/login" accesskey="9">9 Log in</a>`;
    const secHref = (() => { const p = c.path || '/'; const t = [[/^\/(inbox|chat|requests)/, '/inbox'], [/^\/(community|post|new)/, '/community'], [/^\/lounge/, '/lounge'], [/^\/(articles|a\/)/, '/articles'], [/^\/(books|b\/|c\/)/, '/books'], [/^\/notifications/, '/notifications'], [/^\/(people|members)/, '/members'], [/^\/desk/, '/desk'], [/^\/me(\/|$)/, '/me'], [/^\/(login|register)/, '/login'], [/^\/?$/, '']]; for (const x of t) if (x[0].test(p)) return x[1]; return null; })();
    const navOn = c.mustChange ? '' : secHref === null ? nav : nav.replace(`<a href="${BASE}${secHref}"`, `<a class="on" aria-current="page" href="${BASE}${secHref}"`);
    const back = encodeURIComponent(c.req.originalUrl && c.req.originalUrl.startsWith(BASE) ? c.req.originalUrl : BASE);
    const foot = `<p class="m">Mythologer Lite v7.15${c.mustChange ? '' : ` · <a href="${BASE}/help">Help</a> · <a href="${BASE}/img?on=${c.imgOn ? 0 : 1}&amp;back=${back}">Images: ${c.imgOn ? 'on (turn off)' : 'off (turn on)'}</a> · <a href="${esc(FRONT)}?full=1">Full site</a>`}</p>`;
    const refresh = o.refresh ? `<meta http-equiv="refresh" content="${intOr(o.refresh, 30)}">` : '';
    return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">${refresh}<title>${esc(title)} · Mythologer Lite</title><style>${CSS}</style></head><body><div class="n"><b class="logo">MYTHOLOGER · LITE</b>${navOn}</div><h1>${esc(title)}</h1>${inner}${foot}</body></html>`;
  }
  const csrfField = c => c.me ? `<input type="hidden" name="_c" value="${csrfFor(c.tok)}">` : '';
  function qs(c, over) { // rebuild the query string with changes
    const p = new URLSearchParams(c.q.toString());
    Object.keys(over).forEach(k => { if (over[k] === null || over[k] === '' || over[k] === undefined) p.delete(k); else p.set(k, over[k]); });
    const s = p.toString(); return s ? '?' + s : '';
  }
  function pager(c, path, page, total) {
    const pages = Math.max(1, Math.ceil(total / PER)); if (pages < 2) return '';
    const prev = page > 1 ? `<a href="${BASE}${path}${esc(qs(c, { p: page - 1 }))}">« Prev</a> ` : '';
    const next = page < pages ? ` <a href="${BASE}${path}${esc(qs(c, { p: page + 1 }))}">Next »</a>` : '';
    return `<p>${prev}Page ${page} of ${pages}${next}</p>`;
  }
  const flash = c => c.q.get('ok') ? '<p class="k">Done.</p>' : '';
  const errBox = e => e ? `<p class="e">${esc(e)}</p>` : '';

  // Article / chapter text
  function splitPages(blocks) {
    const pages = [[]]; let n = 0;
    (blocks || []).forEach(b => {
      const len = String(b && b[1] || '').length;
      if (n + len > CHARS && pages[pages.length - 1].length) { pages.push([]); n = 0; }
      pages[pages.length - 1].push(b); n += len;
    });
    return pages;
  }
  // Article and chapter text uses {{font=...|text}} markers for fonts, plus **bold**, *italic* and [link](https://...).
  // Lite is text-only, so fonts and sizes are dropped and the words are kept.
  const unrich = s => String(s || '').replace(/\{\{(?:font|size)=[a-z]+(?:;(?:font|size)=[a-z]+)?\|((?:(?!\}\}).)*?)\}\}/gs, '$1');
  const richText = s => esc(s)
    .replace(/\{\{(?:font|size)=[a-z]+(?:;(?:font|size)=[a-z]+)?\|((?:(?!\}\}).)*?)\}\}/gs, '$1')
    .replace(/\[([^\]]+)\]\((https:\/\/[^\s)]+)\)/g, '<a href="$2" rel="nofollow noopener">$1</a>')
    .replace(/\*\*(.+?)\*\*/gs, '<b>$1</b>').replace(/\*(.+?)\*/gs, '<i>$1</i>')
    .replace(/\r?\n/g, '<br>');
  function renderBlocks(blocks, imgOn) {
    return (blocks || []).map(b => {
      if (!Array.isArray(b)) return '';
      const t = b[0], x = b[1];
      if (t === 'h') return `<h2>${richText(x)}</h2>`;
      if (t === 'quote') return `<blockquote>${richText(x)}</blockquote>`;
      if (t === 'ul' || t === 'ol') {
        const items = String(x).split(/\r?\n/).map(l => l.replace(/^([-*]|\d+\.)\s+/, '')).filter(Boolean).map(l => `<li>${richText(l)}</li>`).join('');
        return `<${t}>${items}</${t}>`;
      }
      if (t === 'img') return imgOn && /^https:\/\//.test(x) ? `<p><img src="${esc(x)}" alt="${esc(b[2] || 'image')}" loading="lazy"></p>` : `<p class="m">[Image${b[2] ? ': ' + esc(b[2]) : ''}]</p>`;
      if (t === 'yt') return `<p class="m">[Video: <a href="https://www.youtube.com/watch?v=${esc(x)}">watch on YouTube</a>]</p>`;
      const cl = /^\s*\[(documented|disputed|speculation)\]\s*/i.exec(String(x || ''));
      if (cl) { const k = cl[1].toLowerCase(); return `<p><span class="cl cl-${k}">${k.charAt(0).toUpperCase() + k.slice(1)}</span> ${richText(String(x).slice(cl[0].length))}</p>`; }
      return `<p>${richText(x)}</p>`;
    }).join('');
  }
  function textPages(c, path, blocks) {
    const pages = splitPages(blocks), p = Math.min(intOr(c.q.get('p'), 1), pages.length);
    const links = pages.length > 1 ? `<p>${p > 1 ? `<a href="${BASE}${path}${esc(qs(c, { p: p - 1 }))}">« Prev</a> ` : ''}Part ${p} of ${pages.length}${p < pages.length ? ` <a href="${BASE}${path}${esc(qs(c, { p: p + 1 }))}">Next »</a>` : ''}</p>` : '';
    return links + renderBlocks(pages[p - 1], c.imgOn) + links;
  }

  /* ---------- routes ---------- */
  const routes = [];
  const get = (re, fn) => routes.push(['GET', re, fn]);
  const post = (re, fn) => routes.push(['POST', re, fn]);
  const needLogin = c => { if (!c.me) { redirect(c, BASE + '/login?next=' + encodeURIComponent(c.req.originalUrl || BASE)); return true; } return false; };
  const notFound = async c => send(c, 404, await layout(c, 'Not found', '<p>That page does not exist.</p>'));

  // ----- home
  get(/^\/?$/, async c => {
    const pr = await A(c, 'GET', '/api/posts');
    const posts = (pr.ok && Array.isArray(pr.data) ? pr.data : []).slice(0, 5);
    const list = posts.map(p => postCard(p)).join('') || '<p class="m">Nothing here yet.</p>';
    const hi = c.me ? `<p>Hello, <b>${esc(c.me.username)}</b>.</p>` : `<p>A text-only version of Mythologer for slow connections and small screens. <a href="${BASE}/login">Log in</a> or <a href="${BASE}/register">sign up</a> to message and post.</p>`;
    send(c, 200, await layout(c, 'Home', hi + '<h2>Latest in Community</h2>' + list + `<p><a href="${BASE}/community">More…</a></p>`));
  });

  // ----- images switch
  get(/^\/img$/, async c => redirect(c, safeBack(c.q.get('back')), [cookie(c, 'lite_i', c.q.get('on') === '1' ? '1' : '0', 31536000, false)]));

  // ----- login / register / logout
  const RESET_WA = 'https://wa.me/265995463709?text=' + encodeURIComponent('Hello, my Mythologer username is ___ and I need my password reset.');
  const loginForm = (c, err, v) => layout(c, 'Log in', `${c.q.get('changed') ? '<p class="k">Password changed. Please log in again; other sessions have been signed out.</p>' : ''}${errBox(err)}<form method="post" action="${BASE}/login"><input type="hidden" name="next" value="${esc(safeBack(v.next || c.q.get('next')))}">
    <label>Username<input name="username" value="${esc(v.username || '')}" maxlength="24" autocomplete="username"></label>
    <label>Password<input name="password" type="password" autocomplete="current-password"></label><button>Log in</button></form>
    <p><a href="${BASE}/register">Create an account</a></p>
    <p class="m">Forgot your password and have no recovery email? Ask admin to reset your password.<br><a href="${RESET_WA}" rel="nofollow noopener">Message admin on WhatsApp: +265 99 546 3709</a></p>`);
  get(/^\/login$/, async c => { if (c.me) return redirect(c, BASE); send(c, 200, await loginForm(c, '', {})); });
  post(/^\/login$/, async c => {
    const username = (c.form.get('username') || '').trim(), password = c.form.get('password') || '';
    const r = await A(c, 'POST', '/api/auth/login', { username, password });
    if (!r.ok || !r.data || !r.data.token) return send(c, 200, await loginForm(c, r.err, { username, next: c.form.get('next') }));
    redirect(c, safeBack(c.form.get('next')), [cookie(c, 'lite_t', r.data.token, 604800, true)]);
  });
  const regForm = (c, err, v) => layout(c, 'Create account', `${errBox(err)}<form method="post" action="${BASE}/register">
    <label>Username (3–24 letters or numbers)<input name="username" value="${esc(v.username || '')}" maxlength="24"></label>
    <label>Password (10+ characters)<input name="password" type="password" autocomplete="new-password"></label>
    <label>Display name (optional)<input name="display_name" value="${esc(v.display_name || '')}" maxlength="60"></label>
    <label>Email for password recovery (optional)<input name="email" type="email" value="${esc(v.email || '')}"></label>
    <button>Sign up</button></form><p><a href="${BASE}/login">I already have an account</a></p>`);
  get(/^\/register$/, async c => send(c, 200, await regForm(c, '', {})));
  post(/^\/register$/, async c => {
    const v = { username: (c.form.get('username') || '').trim(), display_name: (c.form.get('display_name') || '').trim(), email: (c.form.get('email') || '').trim() };
    const r = await A(c, 'POST', '/api/auth/register', { username: v.username, password: c.form.get('password') || '', display_name: v.display_name, email: v.email, bio: '' });
    if (!r.ok || !r.data || !r.data.token) return send(c, 200, await regForm(c, r.err, v));
    redirect(c, BASE + '?ok=1', [cookie(c, 'lite_t', r.data.token, 604800, true)]);
  });
  get(/^\/me$/, async c => {
    if (needLogin(c)) return;
    send(c, 200, await layout(c, 'Me', `<p>Signed in as <b>${esc(c.me.username)}</b>.</p>${flash(c)}<div class="i"><a href="${BASE}/members/${c.me.id}">My profile</a></div><div class="i"><a href="${BASE}/me/edit">Edit my profile</a></div><div class="i"><a href="${BASE}/desk">Writer’s Desk</a> <span class="m">(private notes)</span></div>
      <form method="post" action="${BASE}/logout">${csrfField(c)}<button>Log out</button></form>`));
  });
  const SOCIALS = ['website', 'instagram', 'facebook', 'x', 'tiktok', 'youtube', 'linkedin'];
  const parseSocial = v => { try { const o = typeof v === 'string' ? JSON.parse(v || '{}') : (v || {}); return o && typeof o === 'object' ? o : {}; } catch (e) { return {}; } };
  async function editForm(c, err, v) {
    const f = (name, label, val, max) => `<label>${label}<input name="${name}" maxlength="${max}" value="${esc(val || '')}"></label>`;
    return layout(c, 'Edit profile', `${errBox(err)}<form method="post" action="${BASE}/me/edit">${csrfField(c)}
      ${f('display_name', 'Display name', v.display_name, 60)}<label>About you (400 characters)<textarea name="bio" rows="4" maxlength="400">${esc(v.bio || '')}</textarea></label>
      <h2>Contact (shown on your profile)</h2>${f('contact_email', 'Contact email', v.contact_email, 254)}${f('contact_url', 'Contact web page (https://…)', v.contact_url, 500)}${f('whatsapp_number', 'WhatsApp number with country code', v.whatsapp_number, 24)}
      <h2>Links (https://…)</h2>${SOCIALS.map(k => f('s_' + k, k.charAt(0).toUpperCase() + k.slice(1), v.social && v.social[k], 300)).join('')}
      <button>Save profile</button></form><p><a href="${BASE}/me">Cancel</a></p>`);
  }
  get(/^\/me\/edit$/, async c => {
    if (needLogin(c)) return;
    const r = await A(c, 'GET', '/api/users/' + c.me.id + '/profile');
    if (!r.ok) return send(c, 200, await layout(c, 'Edit profile', errBox(r.err)));
    const u = r.data.user; send(c, 200, await editForm(c, '', Object.assign({}, u, { social: parseSocial(u.social_links) })));
  });
  post(/^\/me\/edit$/, async c => {
    if (needLogin(c)) return;
    const g = k => (c.form.get(k) || '').trim();
    const cur = await A(c, 'GET', '/api/users/' + c.me.id + '/profile');
    if (!cur.ok) return send(c, 200, await layout(c, 'Edit profile', errBox(cur.err)));
    const social = {}; SOCIALS.forEach(k => { if (g('s_' + k)) social[k] = g('s_' + k); });
    const v = { display_name: g('display_name'), bio: g('bio'), contact_email: g('contact_email'), contact_url: g('contact_url'), whatsapp_number: g('whatsapp_number'), social };
    // The API replaces every field it receives, so the current picture is sent back untouched.
    // The private recovery email is never sent, so it cannot be changed from here.
    const r = await A(c, 'PUT', '/api/users/me/profile', { display_name: v.display_name, bio: v.bio, avatar_url: cur.data.user.avatar_url || '', contact_email: v.contact_email, contact_url: v.contact_url, whatsapp_number: v.whatsapp_number, social_links: social });
    if (!r.ok) return send(c, 200, await editForm(c, r.err, v));
    redirect(c, `${BASE}/members/${c.me.id}?ok=1`);
  });
  post(/^\/logout$/, async c => redirect(c, BASE, [cookie(c, 'lite_t', '', 0, true)]));

  // ----- forced password change after an admin reset (the API enforces it; this is the page for it)
  const passwordForm = (c, err) => layout(c, 'Choose a new password', `<p>An administrator reset your password. Choose your own before you carry on.</p>${errBox(err)}<form method="post" action="${BASE}/password">${csrfField(c)}
    <label>Temporary password<input name="current" type="password" autocomplete="current-password" required></label>
    <label>New password (10+ characters)<input name="password" type="password" autocomplete="new-password" required></label>
    <label>Repeat it<input name="password2" type="password" autocomplete="new-password" required></label><button>Change password</button></form>
    <form method="post" action="${BASE}/logout">${csrfField(c)}<p><button>Log out</button></p></form>`);
  get(/^\/password$/, async c => { if (needLogin(c)) return; if (!c.mustChange) return redirect(c, BASE); send(c, 200, await passwordForm(c, '')); });
  post(/^\/password$/, async c => {
    if (needLogin(c)) return;
    const next = c.form.get('password') || '';
    if (next !== (c.form.get('password2') || '')) return send(c, 200, await passwordForm(c, 'The two passwords do not match.'));
    // rawApi, not A(): a wrong temporary password answers 401, which must not count as an expired login.
    const r = await rawApi(c, 'POST', '/api/auth/change-password', { current_password: (c.form.get('current') || '').trim(), new_password: next });
    if (r.status === 403 && r.data && r.data.error === 'Invalid token') throw { expired: true };
    if (r.status < 200 || r.status >= 300) return send(c, 200, await passwordForm(c, (r.data && r.data.error) || 'The password could not be changed. Please try again.'));
    redirect(c, BASE + '/login?changed=1', [cookie(c, 'lite_t', '', 0, true)]);
  });

  // ----- articles
  get(/^\/articles$/, async c => {
    const all = await allArticles(c), page = intOr(c.q.get('p'), 1), items = all.slice((page - 1) * PER, page * PER);
    const list = items.map(a => `<div class="i"><a href="${BASE}/a/${esc(a.id)}">${esc(a.title)}</a><br><span class="m">${esc(a.section || a.tag || '')}</span></div>`).join('') || '<p class="m">No articles yet.</p>';
    send(c, 200, await layout(c, 'Articles', list + pager(c, '/articles', page, all.length)));
  });
  get(/^\/a\/([A-Za-z0-9_-]{1,60})$/, async c => {
    const all = await allArticles(c), id = c.m[1];
    // The full site names articles written in the admin panel "db-12", and an edited built-in article keeps its old id: accept both.
    const a = all.find(x => String(x.id) === id) || (/^db-\d{1,9}$/.test(id) ? all.find(x => String(x.id) === id.slice(3)) : null) || all.find(x => x.replaces && String(x.replaces) === id);
    if (!a) return notFound(c);
    send(c, 200, await layout(c, a.title, `<p class="m">${esc(a.section || '')}${a.source ? ' · ' + esc(a.source) : ''}</p>` + textPages(c, '/a/' + c.m[1], a.body) + `<p><a href="${BASE}/articles">« All articles</a></p>`));
  });

  // ----- books
  get(/^\/books$/, async c => {
    const r = await A(c, 'GET', '/api/books'), all = r.ok && Array.isArray(r.data) ? r.data.filter(b => b.status === 'published' || b.status === undefined) : [];
    const page = intOr(c.q.get('p'), 1), items = all.slice((page - 1) * PER, page * PER);
    const list = items.map(b => `<div class="i"><a href="${BASE}/b/${b.id}">${esc(b.title)}</a><br><span class="m">by ${esc(b.author_name || b.owner)}${b.category_name ? ' · ' + esc(b.category_name) : ''}</span></div>`).join('') || `<p class="m">${esc(r.err || 'No books yet.')}</p>`;
    send(c, 200, await layout(c, 'Books', list + pager(c, '/books', page, all.length)));
  });
  get(/^\/b\/(\d{1,9})$/, async c => {
    const r = await A(c, 'GET', '/api/books/' + c.m[1]);
    if (!r.ok) return send(c, r.status === 404 ? 404 : 200, await layout(c, 'Book', errBox(r.err)));
    const b = r.data, chs = (b.chapters || []).map(x => `<div class="i"><a href="${BASE}/c/${x.id}">${x.chapter_number ? x.chapter_number + '. ' : ''}${esc(x.title)}</a></div>`).join('') || '<p class="m">No chapters yet.</p>';
    send(c, 200, await layout(c, b.title, `<p class="m">by ${esc(b.author_name || b.owner)}</p><p>${fmt(clip(b.description, 600))}</p><h2>Chapters</h2>${chs}<p><a href="${BASE}/books">« All books</a></p>`));
  });
  get(/^\/c\/(\d{1,9})$/, async c => {
    const r = await A(c, 'GET', '/api/chapters/' + c.m[1]);
    if (!r.ok) return send(c, r.status === 404 ? 404 : 200, await layout(c, 'Chapter', errBox(r.err)));
    const d = r.data, nav = `<p>${d.prev ? `<a href="${BASE}/c/${d.prev.id}">« Previous chapter</a> ` : ''}<a href="${BASE}/b/${d.book.id}">Contents</a>${d.next ? ` <a href="${BASE}/c/${d.next.id}">Next chapter »</a>` : ''}</p>`;
    send(c, 200, await layout(c, d.title, `<p class="m">${esc(d.book.title)} · chapter ${esc(d.chapter_number)} of ${esc(d.total)}</p>` + textPages(c, '/c/' + c.m[1], d.body) + nav));
  });

  // ----- community
  // #topic becomes a link, but never inside an existing link
  const tagLinks = html => { let inA = false; return html.split(/(<[^>]*>)/).map(p => { if (p[0] === '<') { if (/^<a[\s>]/i.test(p)) inA = true; else if (/^<\/a>/i.test(p)) inA = false; return p; } return inA ? p : p.replace(/(^|[\s(])#([A-Za-z][A-Za-z0-9_]{1,29})\b/g, (m, pre, t) => `${pre}<a href="${BASE}/community?tag=${t.toLowerCase()}">#${t}</a>`); }).join(''); };
  const feedPoll = p => { const q = p.poll; if (!q) return ''; return '<div class="m"><b>Poll</b></div>' + q.options.map(o => { const pct = q.total ? Math.round(o.votes * 100 / q.total) : 0; return `<div>${esc(o.text)} <span class="m">${pct}% (${o.votes})</span></div><div class="bar"><b style="width:${pct}%"></b></div>`; }).join('') + `<span class="m">${q.total} vote${q.total === 1 ? '' : 's'}${q.closed ? ' · closed' : ''} · <a href="${BASE}/post/${p.id}">${q.closed ? 'Open post' : 'Vote'}</a></span>`; };
  const postCard = p => `<div class="i">${p.pinned ? '<span class="pin">PINNED</span>' : ''}<a href="${BASE}/post/${p.id}">${esc(p.title)}</a><br><span class="m">${esc(p.author)} · ${when(p.created_at)} · ${p.upvote_count || 0} reaction${p.upvote_count === 1 ? '' : 's'} · ${p.comment_count || 0} comment${p.comment_count === 1 ? '' : 's'}${p.poll ? ' · poll' : ''}${p.images && p.images.length ? ' · picture' : ''}</span><br>${esc(clip(unrich(p.content).replace(/\*\*(.+?)\*\*/gs, '$1').replace(/\*(.+?)\*/gs, '$1').replace(/\[([^\]]+)\]\(https:[^\s)]+\)/g, '$1'), 120))}${p.poll ? '<br>' + feedPoll(p) : ''}</div>`;
  get(/^\/community$/, async c => {
    const cat = /^[a-z0-9_-]{1,40}$/.test(c.q.get('cat') || '') ? c.q.get('cat') : '';
    const tag = /^[a-z0-9_]{2,30}$/.test(c.q.get('tag') || '') ? c.q.get('tag') : '';
    const sort = c.q.get('sort') === 'hot' ? 'hot' : 'newest', page = intOr(c.q.get('p'), 1);
    const api = `/api/posts?limit=${PER}&offset=${(page - 1) * PER}&sort=${sort}${cat ? '&category=' + cat : ''}${tag ? '&tag=' + tag : ''}`;
    const [pr, cr] = await Promise.all([A(c, 'GET', api), A(c, 'GET', '/api/categories')]);
    const items = pr.ok && Array.isArray(pr.data) ? pr.data : [];
    const link = (over, label, on) => on ? `<b>${label}</b>` : `<a href="${BASE}/community${esc(qs(c, Object.assign({ p: null }, over)))}">${label}</a>`;
    const tabs = `<p>${link({ sort: null }, 'Latest', sort === 'newest')} · ${link({ sort: 'hot' }, 'Hot', sort === 'hot')}</p>`;
    const cats = [link({ cat: null, tag: null }, 'All', !cat && !tag)].concat((cr.ok && cr.data && cr.data.community || []).map(k => link({ cat: k.slug, tag: null }, esc(k.name), cat === k.slug))).join(' · ');
    const list = items.map(postCard).join('') || `<p class="m">${esc(pr.err || 'No posts here.')}</p>`;
    // pinned posts come on top of a full page, so they do not count towards "is there more?"
    const more = items.filter(p => !p.pinned || tag).length >= PER;
    const nav = page > 1 || more ? `<p>${page > 1 ? `<a href="${BASE}/community${esc(qs(c, { p: page - 1 }))}">« Newer</a> ` : ''}Page ${page}${more ? ` <a href="${BASE}/community${esc(qs(c, { p: page + 1 }))}">Older »</a>` : ''}</p>` : '';
    send(c, 200, await layout(c, tag ? '#' + tag : 'Community', `<p><a href="${BASE}/new">+ New post</a></p>${tabs}<p class="m">${cats}</p>` + list + nav));
  });
  const KINDS = [['like', '👍', 'Like'], ['heart', '❤️', 'Love'], ['fire', '🔥', 'Fire'], ['wow', '😮', 'Wow'], ['scroll', '📜', 'Insightful']];
  const picture = (c, url) => /^https:\/\//.test(url || '') ? (c.imgOn ? `<p><img src="${esc(url)}" alt="picture" loading="lazy"></p>` : `<p class="m">[<a href="${esc(url)}">View picture</a>]</p>`) : '';
  const commentForm = (c, to, draft) => c.me ? `<form method="post" action="${BASE}/post/${c.m[1]}/comment">${csrfField(c)}${to ? `<input type="hidden" name="parent" value="${to.id}">` : ''}<label>${to ? `Reply to ${esc(to.author)} (<a href="${BASE}/post/${c.m[1]}">cancel</a>)` : 'Add a comment'}<textarea name="content" rows="3">${esc(draft || '')}</textarea></label><button>Post ${to ? 'reply' : 'comment'}</button></form>` : `<p><a href="${BASE}/login?next=${encodeURIComponent(BASE + '/post/' + c.m[1])}">Log in</a> to comment.</p>`;
  function pollBox(c, p) {
    const poll = p.poll; if (!poll) return '';
    const open = c.me && !poll.closed;
    const rows = poll.options.map((o, i) => { const pct = poll.total ? Math.round(o.votes * 100 / poll.total) : 0; return `${open ? `<button name="option" value="${i}" class="${poll.my_vote === i ? 'on' : 'alt'}">${esc(o.text)}</button>` : `<div>${esc(o.text)}</div>`} <span class="m">${pct}% (${o.votes})</span><div class="bar"><b style="width:${pct}%"></b></div>`; }).join('');
    const foot = `<span class="m">${poll.total} vote${poll.total === 1 ? '' : 's'}${poll.closed ? ' · closed' : ''}</span>`;
    return `<div class="i"><b>Poll</b><br>${open ? `<form method="post" action="${BASE}/post/${p.id}/vote">${csrfField(c)}${rows}</form>` : rows}${foot}</div>`;
  }
  async function showPost(c, err, draft, parent) {
    const r = await A(c, 'GET', '/api/posts/' + c.m[1]);
    if (!r.ok) return send(c, r.status === 404 ? 404 : 200, await layout(c, 'Post', errBox(r.err)));
    const p = r.data, cp = intOr(c.q.get('cp'), 1), cs = p.comments || [], shown = cs.slice((cp - 1) * 20, cp * 20);
    const byId = new Map(cs.map(x => [x.id, x])), to = byId.get(Number(parent || c.q.get('reply')));
    const cm = shown.map(x => { const up = byId.get(x.parent_id); return `<div class="i${up ? ' re' : ''}${c.me && x.author_id === c.me.id ? ' me' : ''}"><b>${esc(x.author)}</b> <span class="m">${when(x.timestamp)}</span>${up ? `<br><span class="m">↪ ${esc(up.author)}: ${esc(clip(up.content, 60))}</span>` : ''}<br>${fmt(x.content)}${picture(c, x.image_url)}${c.me ? `<br><a href="${BASE}/post/${p.id}?reply=${x.id}#reply">Reply</a>` : ''}</div>`; }).join('') || '<p class="m">No comments yet.</p>';
    const cpn = cs.length > 20 ? `<p>${cp > 1 ? `<a href="${BASE}/post/${p.id}?cp=${cp - 1}">« Newer</a> ` : ''}Comments ${(cp - 1) * 20 + 1}–${Math.min(cp * 20, cs.length)} of ${cs.length}${cp * 20 < cs.length ? ` <a href="${BASE}/post/${p.id}?cp=${cp + 1}">Older »</a>` : ''}</p>` : '';
    const counts = p.reactions || {};
    const react = c.me ? `<form method="post" action="${BASE}/post/${p.id}/react">${csrfField(c)}${KINDS.map(([k, e, label]) => `<button name="kind" value="${k}" title="${label}" class="${p.my_reaction === k ? 'on' : 'alt'}">${e} ${counts[k] || 0}</button>`).join('')}</form>` : `<p class="m">${p.upvotes || 0} reactions</p>`;
    const body = `<p class="m">${p.pinned ? '<span class="pin">PINNED</span>' : ''}${esc(p.author)} · ${when(p.created_at)}${p.category ? ' · ' + esc(p.category) : ''}${p.updated_at ? ' · edited' : ''}</p><p>${tagLinks(richText(p.content))}</p>${(p.images || []).map(u => picture(c, u)).join('')}${pollBox(c, p)}${react}<h2 id="reply">Comments (${cs.length})</h2>${errBox(err)}${commentForm(c, to, draft)}${cm}${cpn}<p><a href="${BASE}/community">« Community</a></p>`;
    send(c, 200, await layout(c, p.title, flash(c) + body));
  }
  get(/^\/post\/(\d{1,9})$/, c => showPost(c));
  post(/^\/post\/(\d{1,9})\/react$/, async c => {
    if (needLogin(c)) return;
    const r = await A(c, 'POST', `/api/posts/${c.m[1]}/react`, { kind: c.form.get('kind') || '' });
    if (!r.ok) return showPost(c, r.err);
    redirect(c, `${BASE}/post/${c.m[1]}`);
  });
  post(/^\/post\/(\d{1,9})\/vote$/, async c => {
    if (needLogin(c)) return;
    const r = await A(c, 'POST', `/api/posts/${c.m[1]}/vote`, { option: Number(c.form.get('option')) });
    if (!r.ok) return showPost(c, r.err);
    redirect(c, `${BASE}/post/${c.m[1]}`);
  });
  post(/^\/post\/(\d{1,9})\/comment$/, async c => {
    if (needLogin(c)) return;
    const content = c.form.get('content') || '', parent = numOk(c.form.get('parent')) ? Number(c.form.get('parent')) : null;
    const r = await A(c, 'POST', `/api/posts/${c.m[1]}/comments`, { content, parent_id: parent });
    if (!r.ok) return showPost(c, r.err, content, parent);
    redirect(c, `${BASE}/post/${c.m[1]}?ok=1`);
  });
  async function newForm(c, err, v) {
    const cr = await A(c, 'GET', '/api/categories'), cats = (cr.ok && cr.data && cr.data.community) || [];
    const opts2 = cats.map(k => `<option value="${esc(k.slug)}"${v.category === k.slug ? ' selected' : ''}>${esc(k.name)}</option>`).join('') || '<option value="general">General</option>';
    return layout(c, 'New post', `${errBox(err)}<form method="post" action="${BASE}/new">${csrfField(c)}<label>Title<input name="title" maxlength="120" value="${esc(v.title || '')}"></label>
      <label>Topic<select name="category">${opts2}</select></label><label>Text<textarea name="content" rows="6">${esc(v.content || '')}</textarea></label><button>Post</button></form>`);
  }
  get(/^\/new$/, async c => { if (needLogin(c)) return; send(c, 200, await newForm(c, '', {})); });
  post(/^\/new$/, async c => {
    if (needLogin(c)) return;
    const v = { title: c.form.get('title') || '', content: c.form.get('content') || '', category: c.form.get('category') || 'general' };
    const r = await A(c, 'POST', '/api/posts', v);
    if (!r.ok) return send(c, 200, await newForm(c, r.err, v));
    redirect(c, `${BASE}/post/${r.data.id}?ok=1`);
  });

  // ----- messages
  get(/^\/inbox$/, async c => {
    if (needLogin(c)) return;
    const [r, q] = await Promise.all([A(c, 'GET', '/api/me/messages'), A(c, 'GET', '/api/me/message-requests')]);
    const reqs = q.ok && q.data && q.data.incoming ? q.data.incoming.length : 0;
    const rows = (r.ok && Array.isArray(r.data) ? r.data : []).slice(0, 40).map(m => `<div class="i"><a href="${BASE}/chat/${m.id}">${esc(m.other_display_name || m.other_username)}</a>${m.unread_count ? ` <b>(${m.unread_count} new)</b>` : ''}<br><span class="m">${when(m.last_message_at)}</span><br>${m.last_sender_id === c.me.id ? 'You: ' : ''}${esc(clip(m.last_message, 80))}</div>`).join('') || `<p class="m">${esc(r.err || 'No conversations yet. Find someone under People.')}</p>`;
    send(c, 200, await layout(c, 'Messages', `<p><a href="${BASE}/members">+ Find members</a> · <a href="${BASE}/requests">Requests${reqs ? ' <b>(' + reqs + ')</b>' : ''}</a> · <a href="${BASE}/inbox">Refresh</a></p>` + rows, { refresh: c.q.get('r') }) );
  });
  async function showChat(c, err, draft) {
    const r = await A(c, 'GET', '/api/me/messages/' + c.m[1]);
    if (!r.ok) return send(c, r.status === 404 ? 404 : 200, await layout(c, 'Chat', errBox(r.err) + `<p><a href="${BASE}/inbox">« Messages</a></p>`));
    const d = r.data, all = d.messages || [], limit = c.q.get('all') ? 500 : 25, shown = all.slice(-limit).reverse();
    const msgs = shown.map(m => `<div class="i${m.sender_id === c.me.id ? ' me' : ''}"><b>${m.sender_id === c.me.id ? 'You' : esc(m.sender_username)}</b> <span class="m">${when(m.created_at)}</span><br>${m.deleted_for_everyone ? '<i>(deleted)</i>' : fmt(m.body)}</div>`).join('') || '<p class="m">No messages yet.</p>';
    const form = d.can_send ? `<form method="post" action="${BASE}/chat/${c.m[1]}">${csrfField(c)}<input type="hidden" name="to" value="${d.other.id}"><textarea name="body" rows="3">${esc(draft || '')}</textarea><button>Send</button></form>` : '<p class="m">You can’t send messages in this conversation.</p>';
    const auto = c.q.get('r') ? `<a href="${BASE}/chat/${c.m[1]}">Stop auto-refresh</a>` : `<a href="${BASE}/chat/${c.m[1]}?r=30">Auto-refresh every 30s</a>`;
    send(c, 200, await layout(c, nameOf(d.other), `<p><a href="${BASE}/inbox">« Messages</a> · <a href="${BASE}/chat/${c.m[1]}${c.q.get('r') ? '?r=' + esc(c.q.get('r')) : ''}">Refresh</a> · ${auto}</p>${flash(c)}${errBox(err)}${form}${msgs}${all.length > shown.length ? `<p><a href="${BASE}/chat/${c.m[1]}?all=1">Show older messages</a></p>` : ''}`, { refresh: c.q.get('r') }));
  }
  get(/^\/chat\/(\d{1,9})$/, c => { if (needLogin(c)) return; return showChat(c); });
  post(/^\/chat\/(\d{1,9})$/, async c => {
    if (needLogin(c)) return;
    const body = c.form.get('body') || '';
    const r = await A(c, 'POST', '/api/me/messages', { recipient_id: Number(c.form.get('to')), body });
    if (!r.ok) return showChat(c, r.err, body);
    redirect(c, `${BASE}/chat/${c.m[1]}?ok=1`);
  });
  get(/^\/requests$/, async c => {
    if (needLogin(c)) return;
    const r = await A(c, 'GET', '/api/me/message-requests'), inc = r.ok && r.data.incoming || [], out = r.ok && r.data.outgoing || [];
    const a = inc.map(x => `<div class="i"><b>${esc(x.display_name || x.username)}</b> <span class="m">${when(x.created_at)}</span><br>${x.note ? fmt(x.note) + '<br>' : ''}<form method="post" action="${BASE}/requests/${x.id}/accept" style="display:inline">${csrfField(c)}<button>Accept</button></form> <form method="post" action="${BASE}/requests/${x.id}/decline" style="display:inline">${csrfField(c)}<button>Decline</button></form></div>`).join('') || '<p class="m">No requests waiting.</p>';
    const b = out.map(x => `<div class="i">${esc(x.display_name || x.username)} <span class="m">${esc(x.status)}</span></div>`).join('');
    send(c, 200, await layout(c, 'Message requests', `<p><a href="${BASE}/inbox">« Messages</a></p>${errBox(r.ok ? '' : r.err)}${flash(c)}<h2>Waiting for you</h2>${a}${b ? '<h2>Sent by you</h2>' + b : ''}`));
  });
  post(/^\/requests\/(\d{1,9})\/(accept|decline)$/, async c => {
    if (needLogin(c)) return;
    const r = await A(c, 'POST', `/api/me/message-requests/${c.m[1]}/${c.m[2]}`);
    if (r.ok && c.m[2] === 'accept' && r.data && r.data.conversation_id) return redirect(c, `${BASE}/chat/${r.data.conversation_id}`);
    redirect(c, `${BASE}/requests` + (r.ok ? '?ok=1' : ''));
  });
  const PEOPLE = '(?:people|members)';
  get(/^\/(?:people|members)$/, async c => {
    if (needLogin(c)) return;
    const q = (c.q.get('q') || '').trim().slice(0, 40), r = await A(c, 'GET', '/api/users/search?q=' + encodeURIComponent(q));
    const rows = (r.ok && Array.isArray(r.data) ? r.data : []).map(u => `<div class="i"><a href="${BASE}/members/${u.id}">${esc(u.display_name || u.username)}</a> <span class="m">@${esc(u.username)}</span><br>${esc(clip(u.bio, 100))}<br><a href="${BASE}/members/${u.id}">Profile / message</a></div>`).join('') || `<p class="m">${esc(r.ok ? 'Nobody found. Try another name.' : r.err)}</p>`;
    const hint = q.length === 1 ? '<p class="m">Type at least 2 letters to search. Showing the newest members.</p>' : (q ? '' : '<p class="m">Newest members shown. Type a name or username to search.</p>');
    send(c, 200, await layout(c, 'Members', `<form method="get" action="${BASE}/members"><input name="q" value="${esc(q)}" placeholder="Search by name or username" maxlength="40"><button>Search</button></form>${hint}` + rows));
  });
  async function showPerson(c, err) {
    const id = c.m[1], [pr, st] = await Promise.all([A(c, 'GET', '/api/users/' + id + '/profile'), c.me ? A(c, 'GET', '/api/me/messaging/status/' + id) : Promise.resolve(null)]);
    if (!pr.ok) return send(c, pr.status === 404 ? 404 : 200, await layout(c, 'Member', errBox(pr.err)));
    const u = pr.data.user, s = st && st.ok ? st.data : null; let act = '';
    if (!c.me) act = `<p><a href="${BASE}/login">Log in</a> to message this member.</p>`;
    else if (Number(u.id) === Number(c.me.id)) act = `<p><a href="${BASE}/me/edit"><b>Edit my profile</b></a> · <a href="${BASE}/desk">Writer’s Desk</a></p>`;
    else if (s) {
      if (s.state === 'self') act = `<p><a href="${BASE}/me/edit"><b>Edit my profile</b></a> · <a href="${BASE}/desk">Writer’s Desk</a></p>`;
      else if (s.state === 'conversation') act = `<p><a href="${BASE}/chat/${s.conversation_id}"><b>Open conversation »</b></a></p>`;
      else if (s.state === 'can_request') act = `${errBox(err)}<form method="post" action="${BASE}/members/${id}/request">${csrfField(c)}<label>Say hello (optional, 200 characters)<textarea name="note" rows="2" maxlength="200"></textarea></label><button>Send message request</button></form>`;
      else if (s.state === 'pending_out') act = '<p class="m">Your message request is waiting for an answer.</p>';
      else if (s.state === 'pending_in') act = `<p><a href="${BASE}/requests">This member sent you a request. Answer it »</a></p>`;
      else if (s.state === 'cooldown') act = '<p class="m">You can’t send another request just yet.</p>';
      else if (s.state === 'blocked_by_me') act = '<p class="m">You have blocked this member.</p>';
      else act = '<p class="m">This member isn’t taking new messages right now.</p>';
    } else if (st) act = errBox(st.err);
    const isHttps = x => /^https:\/\//i.test(x || ''), contact = [];
    if (u.contact_email) contact.push(`Email: <a href="mailto:${esc(u.contact_email)}">${esc(u.contact_email)}</a>`);
    if (isHttps(u.contact_url)) contact.push(`Web: <a href="${esc(u.contact_url)}" rel="nofollow noopener">${esc(clip(u.contact_url, 60))}</a>`);
    if (u.whatsapp_number) contact.push(`WhatsApp: ${esc(u.whatsapp_number)}`);
    const soc = parseSocial(u.social_links), socials = SOCIALS.filter(k => isHttps(soc[k])).map(k => `<a href="${esc(soc[k])}" rel="nofollow noopener">${esc(k)}</a>`);
    const contactBox = contact.length || socials.length ? `<h2>Contact</h2><p>${contact.join('<br>')}${contact.length && socials.length ? '<br>' : ''}${socials.length ? 'Links: ' + socials.join(' · ') : ''}</p>` : '';
    const posts = (pr.data.posts || []).slice(0, 8).map(x => `<div class="i"><a href="${BASE}/post/${x.id}">${esc(x.title)}</a> <span class="m">${when(x.created_at).slice(0, 10)}</span></div>`).join('');
    const books = (pr.data.books || []).slice(0, 8).map(x => `<div class="i"><a href="${BASE}/b/${x.id}">${esc(x.title)}</a></div>`).join('');
    send(c, 200, await layout(c, u.display_name || u.username, `<p class="m">@${esc(u.username)} · joined ${when(u.created_at).slice(0, 10)}</p>${u.bio ? `<p>${fmt(clip(u.bio, 500))}</p>` : '<p class="m">No bio yet.</p>'}${flash(c)}${contactBox}${act}${posts ? '<h2>Posts</h2>' + posts : ''}${books ? '<h2>Books</h2>' + books : ''}<p><a href="${BASE}/members">« Members</a></p>`));
  }
  get(/^\/(?:people|members)\/(\d{1,9})$/, c => showPerson(c));
  post(/^\/(?:people|members)\/(\d{1,9})\/request$/, async c => {
    if (needLogin(c)) return;
    const r = await A(c, 'POST', '/api/me/message-requests', { recipient_id: Number(c.m[1]), note: c.form.get('note') || '' });
    if (!r.ok) return showPerson(c, r.err);
    redirect(c, `${BASE}/members/${c.m[1]}?ok=1`);
  });

  // ----- the Lounge
  const REACTS = ['👍', '❤️', '😂', '🔥', '🤔', '👏', '😮', '📚'];
  const loungeErr = async (c, r) => send(c, 200, await layout(c, 'The Lounge', `<p class="e">${esc(r.err)}</p>${r.data && r.data.code === 'not_member' ? '<p class="m">The Lounge is for approved members. Ask a member for an invite link, then open it on the full site.</p>' : '<p><a href="' + BASE + '/lounge">Try again</a></p>'}`));
  function loungeItem(c, m, link) {
    const who = esc(m.display_name || m.username);
    let head = `<b>${who}</b>`, text = m.deleted ? '<i>(deleted)</i>' : fmt(m.body);
    if (!m.deleted && m.kind === 'emote') { head = '*'; text = `<b>${who}</b> ${fmt(m.body)}`; }
    const rep = m.reply_body ? `<br><span class="m">↪ ${esc(m.reply_username || '')}: ${esc(clip(m.reply_body, 70))}</span>` : '';
    const img = m.image_url && !m.deleted ? (c.imgOn && !m.image_expired && /^https?:\/\//.test(m.image_url) ? `<br><img src="${esc(m.image_url)}" alt="picture" loading="lazy">` : '<br><span class="m">[picture]</span>') : '';
    const rx = (m.reactions || []).length ? `<br><span class="m">${m.reactions.map(x => esc(x.emoji) + ' ' + x.n).join('  ')}</span>` : '';
    const act = link && !m.deleted ? `<br><a href="${BASE}/lounge/m/${m.id}">Reply · React</a>` : '';
    return `<div class="i${m.user_id === c.me.id ? ' me' : ''}">${head} <span class="m">${when(m.created_at)}</span>${rep}<br>${text}${img}${rx}${act}</div>`;
  }
  async function showLounge(c, err, draft) {
    const before = numOk(c.q.get('before')) ? '&before=' + c.q.get('before') : '';
    const r = await A(c, 'GET', '/api/lounge/messages?limit=25' + before);
    if (!r.ok) return loungeErr(c, r);
    const list = r.data.messages || [], msgs = list.slice().reverse().map(m => loungeItem(c, m, true)).join('') || '<p class="m">Quiet in here. Say something.</p>';
    const oldest = list.length ? list[0].id : 0;
    const older = r.data.has_more && oldest ? `<p><a href="${BASE}/lounge?before=${oldest}${c.q.get('r') ? '&amp;r=' + esc(c.q.get('r')) : ''}">Older messages »</a></p>` : '';
    const auto = c.q.get('r') ? `<a href="${BASE}/lounge">Stop auto-refresh</a>` : `<a href="${BASE}/lounge?r=30">Auto-refresh every 30s</a>`;
    const online = `${r.data.active_count != null ? r.data.active_count + ' here now · ' : ''}${r.data.member_count != null ? r.data.member_count + ' members' : ''}`;
    const prompt = r.data.prompt ? `<p class="m">Icebreaker: ${esc(r.data.prompt)}</p>` : '';
    const vibe = r.data.vibe ? ` · your vibe: ${esc(r.data.vibe)}` : '';
    const pins = (r.data.pinned || []).map(p => `<div class="i">📌 <b>${esc(p.display_name || p.username)}</b>: ${esc(clip(p.body || '(picture)', 160))}${c.me.is_admin ? ` <a href="${BASE}/lounge/m/${p.id}">Manage</a>` : ''}</div>`).join('');
    send(c, 200, await layout(c, 'The Lounge', `<p class="m">${online}${vibe}</p><p><a href="${BASE}/lounge${c.q.get('r') ? '?r=' + esc(c.q.get('r')) : ''}">Refresh</a> · ${auto} · <a href="${BASE}/lounge/who">Who’s here</a></p>${prompt}${flash(c)}${errBox(err)}<form method="post" action="${BASE}/lounge">${csrfField(c)}<textarea name="body" rows="2" maxlength="600">${esc(draft || '')}</textarea><button>Send</button></form><p class="m">Commands: /roll d20 · /wave @name · /me text · /shrug · /prompt</p>${pins}${msgs}${older}`, { refresh: c.q.get('r') }));
  }
  get(/^\/lounge$/, c => { if (needLogin(c)) return; return showLounge(c); });
  post(/^\/lounge$/, async c => {
    if (needLogin(c)) return;
    const body = c.form.get('body') || '', r = await A(c, 'POST', '/api/lounge/messages', { body });
    if (!r.ok) return showLounge(c, r.err, body);
    redirect(c, BASE + '/lounge?ok=1');
  });
  async function showLoungeMsg(c, err, draft) {
    const r = await A(c, 'GET', '/api/lounge/messages?limit=120');
    if (!r.ok) return loungeErr(c, r);
    const pinned = (r.data.pinned || []).some(x => String(x.id) === c.m[1]);
    const m = (r.data.messages || []).concat(r.data.pinned || []).find(x => String(x.id) === c.m[1]);
    if (!m) return send(c, 404, await layout(c, 'Message', '<p>That message is gone or too old to show.</p><p><a href="' + BASE + '/lounge">« Lounge</a></p>'));
    const mine = m.user_id === c.me.id, admin = c.me.is_admin;
    const reacts = REACTS.map(e => `<button name="emoji" value="${e}">${e}</button>`).join(' ');
    const del = (mine || admin) ? `<form method="post" action="${BASE}/lounge/m/${m.id}/delete">${csrfField(c)}<button>Delete this message</button></form>` : '';
    send(c, 200, await layout(c, 'Lounge message', `<p><a href="${BASE}/lounge">« Lounge</a></p>${flash(c)}${errBox(err)}${loungeItem(c, m, false)}
      <h2>React</h2><form method="post" action="${BASE}/lounge/m/${m.id}/react">${csrfField(c)}${reacts}</form>
      <h2>Reply</h2><form method="post" action="${BASE}/lounge/m/${m.id}/reply">${csrfField(c)}<textarea name="body" rows="3" maxlength="600">${esc(draft || '')}</textarea><button>Send reply</button></form>${admin ? `<form method="post" action="${BASE}/lounge/m/${m.id}/pin">${csrfField(c)}<input type="hidden" name="on" value="${pinned ? 0 : 1}"><button>${pinned ? 'Unpin' : 'Pin'} this message</button></form>` : ''}${del}`));
  }
  get(/^\/lounge\/m\/(\d{1,9})$/, c => { if (needLogin(c)) return; return showLoungeMsg(c); });
  post(/^\/lounge\/m\/(\d{1,9})\/reply$/, async c => {
    if (needLogin(c)) return;
    const body = c.form.get('body') || '', r = await A(c, 'POST', '/api/lounge/messages', { body, reply_to_id: Number(c.m[1]) });
    if (!r.ok) return showLoungeMsg(c, r.err, body);
    redirect(c, BASE + '/lounge?ok=1');
  });
  post(/^\/lounge\/m\/(\d{1,9})\/react$/, async c => {
    if (needLogin(c)) return;
    const r = await A(c, 'POST', `/api/lounge/messages/${c.m[1]}/react`, { emoji: c.form.get('emoji') || '' });
    if (!r.ok) return showLoungeMsg(c, r.err);
    redirect(c, `${BASE}/lounge/m/${c.m[1]}?ok=1`);
  });
  post(/^\/lounge\/m\/(\d{1,9})\/pin$/, async c => {
    if (needLogin(c)) return;
    const r = await A(c, 'PUT', `/api/lounge/messages/${c.m[1]}/pin`, { pinned: c.form.get('on') === '1' });
    if (!r.ok) return showLoungeMsg(c, r.err);
    redirect(c, BASE + '/lounge?ok=1');
  });
  post(/^\/lounge\/m\/(\d{1,9})\/delete$/, async c => {
    if (needLogin(c)) return;
    const r = await A(c, 'DELETE', `/api/lounge/messages/${c.m[1]}`);
    if (!r.ok) return showLoungeMsg(c, r.err);
    redirect(c, BASE + '/lounge?ok=1');
  });
  async function showWho(c, err) {
    const [r, inv] = await Promise.all([A(c, 'GET', '/api/lounge/members'), A(c, 'GET', '/api/lounge/invite')]);
    if (!r.ok) return loungeErr(c, r);
    const rows = (Array.isArray(r.data) ? r.data : []).map(u => `<div class="i">${u.active ? '<b>● </b>' : '○ '}<a href="${BASE}/members/${u.id}">${esc(u.display_name || u.username)}</a> <span class="m">@${esc(u.username)}${u.is_admin ? ' · admin' : ''}</span>${u.vibe ? '<br>' + esc(u.vibe) : ''}</div>`).join('');
    const link = inv.ok && inv.data && inv.data.token ? `<h2>Invite someone</h2><p class="m">Send this link. They open it on the full site to ask for a seat.</p><p>${esc(FRONT)}#lounge-invite/${esc(inv.data.token)}</p>` : '';
    send(c, 200, await layout(c, 'Who’s in the Lounge', `<p><a href="${BASE}/lounge">« Lounge</a></p>${flash(c)}${errBox(err)}<p class="m">● here now · ○ away</p><form method="post" action="${BASE}/lounge/vibe">${csrfField(c)}<label>Your vibe (short status)<input name="vibe" maxlength="40" placeholder="e.g. Chilling"></label><button>Set vibe</button></form>${rows}${link}`));
  }
  get(/^\/lounge\/who$/, c => { if (needLogin(c)) return; return showWho(c); });
  post(/^\/lounge\/vibe$/, async c => {
    if (needLogin(c)) return;
    const r = await A(c, 'PUT', '/api/lounge/vibe', { vibe: c.form.get('vibe') || '' });
    if (!r.ok) return showWho(c, r.err);
    redirect(c, BASE + '/lounge/who?ok=1');
  });

  // ----- Writer's Desk (private notes)
  const NOTE_RT = '<!--rt-->';
  const noteText = b => { b = String(b || ''); if (!b.startsWith(NOTE_RT)) return b; return b.slice(NOTE_RT.length).replace(/<br\s*\/?>/gi, '\n').replace(/<\/(p|div|li|h2|h3|blockquote)>/gi, '\n').replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&').replace(/\n{3,}/g, '\n\n').trim(); };
  const leftIn = ts => { const t = new Date(String(ts).includes('T') ? ts : String(ts).replace(' ', 'T') + 'Z').getTime() + 86400000 - Date.now(); if (!(t > 0)) return 'any moment'; const h = Math.floor(t / 3600000), m = Math.floor(t % 3600000 / 60000); return h ? h + 'h ' + m + 'm' : (m || 1) + ' min'; };
  async function deskForm(c, id, v, err) {
    return layout(c, id ? 'Edit note' : 'New note', `<p><a href="${BASE}/desk">« Desk</a></p>${errBox(err)}${v.rich ? '<p class="e">This note has formatting (bold, italics, sizes). Saving it here turns it into plain text. Use the full site to keep the formatting.</p>' : ''}<form method="post" action="${BASE}/desk/${id || 'new'}">${csrfField(c)}<label>Title<input name="title" maxlength="120" value="${esc(v.title || '')}"></label><label>Note<textarea name="body" rows="12" maxlength="20000">${esc(noteText(v.body))}</textarea></label>${v.rich ? '<input type="hidden" name="rich" value="1">' : ''}<button>Save note</button></form>${id ? `<p><a href="${BASE}/desk/${id}/delete">Move this note to Trash</a></p>` : ''}`);
  }
  get(/^\/help$/, async c => {
    const S = (t, items) => `<h3>${t}</h3><ul>${items.map(i => `<li>${i}</li>`).join('')}</ul>`;
    send(c, 200, await layout(c, 'Help', `<h2>Help</h2><p class="m">What you can do on Lite, and how. The full site has more; see its Help page.</p>
${S('Getting around', ['The bar at the top has number shortcuts: 1 Messages, 2 Talk (community), 3 Lounge, 4 Read, 5 Books, 6 Alerts, 7 Members, 8 Desk, 9 Me.', 'On a keyboard you can press Alt+number (or your browser\'s access-key combination) to jump there.', 'Turn pictures off in the footer to save data.'])}
${S('Talk (community)', ['Switch between <b>Latest</b> and <b>Hot</b>, and filter by topic or tag.', 'Open a post to react (Like, Love, Fire, Wow, Insightful), vote in a poll, or reply. Replies to a reply nest underneath.', 'Use <b>New</b> to write a post and choose a topic. You can add a picture.', 'Type @name to mention someone and #tag to make a topic link.'])}
${S('Read and Books', ['<b>Read</b> lists the articles. Paragraph tags show how solid a claim is: <b>Documented</b> (backed by sources), <b>Disputed</b> (sources disagree), <b>Speculation</b> (an idea without solid evidence).', '<b>Books</b> are free to read, chapter by chapter.'])}
${S('Messages, Lounge and Desk', ['<b>Messages</b>: a first message to someone is a request they can accept or decline.', '<b>Lounge</b> is for approved members. Ask a member for an invite link and open it on the full site.', '<b>Desk</b> is your private notebook. Deleted notes stay in Trash for 24 hours.'])}
${S('Account', ['<b>Me</b> shows your profile and settings. Forgot your password? Use the reset link on the login page, which needs a verified email.'])}
<p><a href="${esc(FRONT)}#help">Open the full Help Center</a></p>`));
  });
  get(/^\/desk$/, async c => {
    if (needLogin(c)) return;
    const q = (c.q.get('q') || '').trim().slice(0, 60).toLowerCase(), r = await A(c, 'GET', '/api/me/desk');
    let all = r.ok && Array.isArray(r.data) ? r.data : [];
    if (q) all = all.filter(n => (String(n.title || '') + ' ' + noteText(n.body)).toLowerCase().includes(q));
    const page = intOr(c.q.get('p'), 1), items = all.slice((page - 1) * PER, page * PER);
    const list = items.map(n => `<div class="i"><a href="${BASE}/desk/${n.id}">${esc(n.title || '(untitled)')}</a> <span class="m">${when(n.updated_at || n.created_at)}</span><br>${esc(clip(noteText(n.body), 90))}</div>`).join('') || `<p class="m">${esc(r.ok ? (q ? 'No notes match.' : 'No notes yet. Start one.') : r.err)}</p>`;
    send(c, 200, await layout(c, 'Writer’s Desk', `<p class="m">A private notebook. Nothing here is published.</p>${flash(c)}<p><a href="${BASE}/desk/new">+ New note</a> · <a href="${BASE}/desk/trash">Trash</a></p><form method="get" action="${BASE}/desk"><input name="q" value="${esc(q)}" placeholder="Search your notes" maxlength="60"><button>Search</button></form><p class="m">${all.length} note${all.length === 1 ? '' : 's'}</p>` + list + pager(c, '/desk', page, all.length)));
  });
  get(/^\/desk\/new$/, async c => { if (needLogin(c)) return; send(c, 200, await deskForm(c, 0, {}, '')); });
  post(/^\/desk\/new$/, async c => {
    if (needLogin(c)) return;
    const v = { title: c.form.get('title') || '', body: c.form.get('body') || '' };
    const r = await A(c, 'POST', '/api/me/desk', v);
    if (!r.ok) return send(c, 200, await deskForm(c, 0, v, r.err));
    redirect(c, `${BASE}/desk/${r.data.id}?ok=1`);
  });
  get(/^\/desk\/(\d{1,9})$/, async c => {
    if (needLogin(c)) return;
    const r = await A(c, 'GET', '/api/me/desk/' + c.m[1]);
    if (!r.ok) return send(c, r.status === 404 ? 404 : 200, await layout(c, 'Note', errBox(r.err) + `<p><a href="${BASE}/desk">« Desk</a></p>`));
    const nv = Object.assign({}, r.data, { rich: String(r.data.body || '').startsWith(NOTE_RT) }), page = await deskForm(c, c.m[1], nv, '');
    send(c, 200, c.q.get('ok') ? page.replace('<form', '<p class="k">Saved.</p><form') : page);
  });
  post(/^\/desk\/(\d{1,9})$/, async c => {
    if (needLogin(c)) return;
    const v = { title: c.form.get('title') || '', body: c.form.get('body') || '' };
    const r = await A(c, 'PUT', '/api/me/desk/' + c.m[1], v);
    if (!r.ok) return send(c, 200, await deskForm(c, c.m[1], Object.assign({}, v, { rich: c.form.get('rich') === '1' }), r.err));
    redirect(c, `${BASE}/desk/${c.m[1]}?ok=1`);
  });
  get(/^\/desk\/(\d{1,9})\/delete$/, async c => {
    if (needLogin(c)) return;
    send(c, 200, await layout(c, 'Move to Trash?', `<p>The note goes to the Trash. You can restore it for 24 hours, then it is deleted for good.</p><form method="post" action="${BASE}/desk/${c.m[1]}/delete">${csrfField(c)}<button>Yes, move to Trash</button></form><p><a href="${BASE}/desk/${c.m[1]}">No, keep it</a></p>`));
  });
  post(/^\/desk\/(\d{1,9})\/delete$/, async c => {
    if (needLogin(c)) return;
    const r = await A(c, 'DELETE', '/api/me/desk/' + c.m[1]);
    redirect(c, BASE + '/desk' + (r.ok ? '?ok=1' : ''));
  });

  // ----- Desk Trash (notes wait here for 24 hours)
  get(/^\/desk\/trash$/, async c => {
    if (needLogin(c)) return;
    const r = await A(c, 'GET', '/api/me/desk/trash'), all = r.ok && Array.isArray(r.data) ? r.data : [];
    const rows = all.map(n => `<div class="i"><b>${esc(n.title || '(untitled)')}</b><br><span class="m">Deleted ${when(n.deleted_at)} · gone in ${esc(leftIn(n.deleted_at))}</span><br>${esc(clip(noteText(n.body), 80))}<br>
      <form method="post" action="${BASE}/desk/${n.id}/restore" style="display:inline">${csrfField(c)}<button>Restore</button></form> <form method="post" action="${BASE}/desk/${n.id}/forever" style="display:inline">${csrfField(c)}<button>Delete forever</button></form></div>`).join('') || `<p class="m">${esc(r.ok ? 'Trash is empty.' : r.err)}</p>`;
    send(c, 200, await layout(c, 'Trash', `<p><a href="${BASE}/desk">« Desk</a></p><p class="m">Notes in Trash are deleted for good after 24 hours.</p>${flash(c)}${all.length ? `<form method="post" action="${BASE}/desk/trash/empty">${csrfField(c)}<button>Empty Trash</button></form>` : ''}${rows}`));
  });
  post(/^\/desk\/(\d{1,9})\/restore$/, async c => { if (needLogin(c)) return; const r = await A(c, 'POST', '/api/me/desk/' + c.m[1] + '/restore'); redirect(c, r.ok ? `${BASE}/desk/${c.m[1]}?ok=1` : BASE + '/desk/trash'); });
  post(/^\/desk\/(\d{1,9})\/forever$/, async c => { if (needLogin(c)) return; await A(c, 'DELETE', '/api/me/desk/' + c.m[1] + '/forever'); redirect(c, BASE + '/desk/trash?ok=1'); });
  post(/^\/desk\/trash\/empty$/, async c => { if (needLogin(c)) return; await A(c, 'DELETE', '/api/me/desk-trash'); redirect(c, BASE + '/desk/trash?ok=1'); });

  // ----- notifications
  const noteLink = n => {
    if (n.target_type === 'conversation') return `${BASE}/chat/${n.target_id}`;
    if (n.target_type === 'post') return `${BASE}/post/${n.target_id}`;
    if (n.target_type === 'message_request') return `${BASE}/requests`;
    if (n.target_type === 'lounge') return `${BASE}/lounge`;
    return '';
  };
  get(/^\/notifications$/, async c => {
    if (needLogin(c)) return;
    const r = await A(c, 'GET', '/api/me/notifications'), all = r.ok && Array.isArray(r.data) ? r.data : [], page = intOr(c.q.get('p'), 1);
    const rows = all.slice((page - 1) * PER * 2, page * PER * 2).map(n => { const l = noteLink(n); return `<div class="i">${n.is_read ? '' : '<b>• </b>'}${n.type === 'moderation_notice' ? '<b>[Mythologer Moderation]</b> ' : ''}${l ? `<a href="${l}">${esc(n.message)}</a>` : esc(n.message)}<br><span class="m">${when(n.created_at)}</span></div>`; }).join('') || `<p class="m">${esc(r.err || 'Nothing new.')}</p>`;
    const per = PER * 2, pages = Math.ceil(all.length / per);
    const pg = pages > 1 ? `<p>${page > 1 ? `<a href="${BASE}/notifications?p=${page - 1}">« Prev</a> ` : ''}Page ${page} of ${pages}${page < pages ? ` <a href="${BASE}/notifications?p=${page + 1}">Next »</a>` : ''}</p>` : '';
    send(c, 200, await layout(c, 'Alerts', `${flash(c)}<form method="post" action="${BASE}/notifications/read">${csrfField(c)}<button>Mark all as read</button></form>` + rows + pg));
  });
  post(/^\/notifications\/read$/, async c => {
    if (needLogin(c)) return;
    await A(c, 'PUT', '/api/me/notifications/read-all');
    redirect(c, BASE + '/notifications?ok=1');
  });

  /* ---------- dispatcher ---------- */
  async function handle(req, res, next) {
    const url = new URL(req.url, 'http://x'), path = url.pathname.replace(/\/+$/, '') || '/';
    const c = { req, res, path, q: url.searchParams, form: new URLSearchParams(), m: null, ip: req.ip || req.socket.remoteAddress || '0.0.0.0', tok: '', me: null, mustChange: false, imgOn: false, noCache: false };
    const ck = parseCookies(req.headers.cookie);
    c.imgOn = ck.lite_i === '1';
    if (ck.lite_t) { try { const p = verify(ck.lite_t); if (p && p.id) { c.tok = ck.lite_t; c.me = { id: p.id, username: p.username, is_admin: !!p.is_admin }; } } catch (e) { /* expired or invalid: treat as logged out */ } }
    if (req.method !== 'GET' && req.method !== 'POST' && req.method !== 'HEAD') { res.writeHead(405, { Allow: 'GET, POST' }); return res.end(); }
    const method = req.method === 'HEAD' ? 'GET' : req.method;
    let route = null;
    for (const r of routes) { if (r[0] !== method) continue; const m = r[1].exec(path); if (m) { route = r; c.m = m; break; } }
    try {
      if (method === 'POST') {
        const origin = req.headers.origin;
        if (origin && origin !== 'null') { let ok = false; try { ok = new URL(origin).host === req.headers.host; } catch (e) { /* bad origin */ } if (!ok) { res.writeHead(403, { 'Content-Type': 'text/plain' }); return res.end('Blocked: cross-site request.'); } }
        c.form = await readBody(req);
        const open = /^\/(login|register)$/.test(path);
        if (c.me && !open && c.form.get('_c') !== csrfFor(c.tok)) {
          c.noCache = true;
          return send(c, 403, await layout(c, 'Page expired', '<p>That form is out of date. Go back, reload the page and try again.</p>'));
        }
      }
      if (c.me) {
        // Ask the server about this login: it may have been ended by a reset, or require a new password.
        const who = await rawApi(c, 'GET', '/api/auth/me');
        if (who.status === 401 || (who.status === 403 && who.data && who.data.error === 'Invalid token')) {
          if (!/^\/(login|register)$/.test(path)) throw { expired: true };
          c.me = null; c.tok = '';
        } else if (who.data && who.data.restricted) {
          // suspended, banned or pending deletion: a text-only status page and nothing else (the server enforces this too)
          c.restricted = true;
          if (path !== '/logout') return send(c, 200, await restrictedPage(c));
        } else if (who.data && who.data.must_change_password) {
          c.mustChange = true;
          if (path !== '/password' && path !== '/logout') return redirect(c, BASE + '/password');
        }
      }
      if (!route) { if (method === 'GET' || method === 'POST') return await notFound(c); return next(); }
      await route[2](c);
    } catch (e) {
      if (e && e.expired) return redirect(c, BASE + '/login?next=' + encodeURIComponent(safeBack(req.originalUrl)), [cookie(c, 'lite_t', '', 0, true)]);
      console.error('Lite error:', e && e.message ? e.message : e);
      if (!res.headersSent) { c.me = null; send(c, 500, await layout(c, 'Something went wrong', '<p>Please try again in a moment.</p>')); }
    }
  }

  app.use(BASE, (req, res, next) => {
    handle(req, res, next).catch(e => { console.error('Lite request failed:', e.message); if (!res.headersSent) { res.writeHead(400, { 'Content-Type': 'text/plain' }); res.end('Bad request'); } });
  });
};
