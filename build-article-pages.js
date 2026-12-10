#!/usr/bin/env node
/*
 * Mythologer: build one real HTML page per article (v7.1)
 *
 * Run from the repository root (next to articles.json):   node build-article-pages.js
 * It writes   a/<article id>/index.html   for every article, plus   sitemap.xml
 * (and a/<id>/preview.png when the optional "sharp" package is installed; otherwise a picture from the
 * article itself, or the site icon, is used for link previews).
 * GitHub Pages serves these as they are. Commit the generated files together with articles.json.
 * Run it again whenever an article is added or changed.
 */
const fs = require('fs'), path = require('path');
const SITE = (process.env.SITE_URL || 'https://saukile2.github.io/Mythologer/').replace(/\/?$/, '/');
const ROOT = process.cwd();
const data = JSON.parse(fs.readFileSync(path.join(ROOT, 'articles.json'), 'utf8'));
const articles = (data.articles || []).filter(a => a && /^[A-Za-z0-9_-]{1,60}$/.test(String(a.id)) && a.title && Array.isArray(a.body));
let sharp = null; try { sharp = require('sharp'); } catch (e) { /* optional */ }

const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
// Article text can carry {{font=..|text}} markers, **bold**, *italic* and [link](https://...). Same rules as the app and Lite.
const rich = s => esc(s)
  .replace(/\{\{(?:font|size)=[a-z]+(?:;(?:font|size)=[a-z]+)?\|((?:(?!\}\}).)*?)\}\}/gs, '$1')
  .replace(/\[([^\]]+)\]\((https:\/\/[^\s)]+)\)/g, '<a href="$2" rel="nofollow noopener">$1</a>')
  .replace(/\*\*(.+?)\*\*/gs, '<b>$1</b>').replace(/\*(.+?)\*/gs, '<i>$1</i>').replace(/\r?\n/g, '<br>');
const plain = s => String(s || '').replace(/\{\{(?:font|size)=[a-z]+(?:;(?:font|size)=[a-z]+)?\|((?:(?!\}\}).)*?)\}\}/gs, '$1').replace(/\[([^\]]+)\]\([^)]*\)/g, '$1').replace(/[*_`#>]/g, '').replace(/\s+/g, ' ').trim();
const clip = (s, n) => s.length > n ? s.slice(0, n - 1).replace(/\s+\S*$/, '') + '…' : s;

function blocks(a) {
  return a.body.map(b => {
    if (!Array.isArray(b)) return '';
    const [t, x, cap] = b;
    if (t === 'h') return `<h2>${rich(x)}</h2>`;
    if (t === 'quote') return `<blockquote>${rich(x)}</blockquote>`;
    if (t === 'ul' || t === 'ol') return `<${t}>${String(x).split(/\r?\n/).map(l => l.replace(/^([-*]|\d+\.)\s+/, '')).filter(Boolean).map(l => `<li>${rich(l)}</li>`).join('')}</${t}>`;
    if (t === 'img') return /^https:\/\//.test(x) ? `<figure><img src="${esc(x)}" alt="${esc(cap || a.title)}" loading="lazy">${cap ? `<figcaption>${esc(cap)}</figcaption>` : ''}</figure>` : '';
    if (t === 'yt') return `<p><a href="https://www.youtube.com/watch?v=${esc(x)}" rel="nofollow noopener">Watch the video on YouTube</a></p>`;
    return `<p>${rich(x)}</p>`;
  }).join('\n');
}
const firstImage = a => { const b = a.body.find(b => Array.isArray(b) && b[0] === 'img' && /^https:\/\//.test(b[1])); return b ? b[1] : ''; };
const wrapLines = (t, n) => { const out = []; let line = ''; for (const w of String(t).split(/\s+/)) { if ((line + ' ' + w).trim().length > n && line) { out.push(line); line = w; } else line = (line + ' ' + w).trim(); } if (line) out.push(line); return out.slice(0, 4); };

async function previewPng(a, dir) {
  if (!sharp) return false;
  const hue = Number(a.hue) || 30, lines = wrapLines(a.title, 26);
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="630"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="hsl(${hue},45%,22%)"/><stop offset="1" stop-color="hsl(${(hue + 50) % 360},50%,7%)"/></linearGradient></defs><rect width="1200" height="630" fill="url(#g)"/>
  <text x="80" y="120" font-family="Georgia,serif" font-size="30" letter-spacing="8" fill="#d9a84e">MYTHOLOGER</text>
  ${lines.map((l, i) => `<text x="80" y="${260 + i * 82}" font-family="Georgia,serif" font-size="68" font-weight="bold" fill="#fffaf0">${esc(l)}</text>`).join('')}
  <text x="80" y="570" font-family="Georgia,serif" font-size="30" fill="#d9c9a8">${esc(a.tag || a.section || 'Ancient stories, tested against the evidence')}</text></svg>`;
  await sharp(Buffer.from(svg)).png().toFile(path.join(dir, 'preview.png'));
  return true;
}

(async () => {
  const urls = [SITE, SITE + '#archive'];
  for (const a of articles) {
    const id = String(a.id), dir = path.join(ROOT, 'a', id); fs.mkdirSync(dir, { recursive: true });
    const url = `${SITE}a/${id}/`, app = `${SITE}#a/${id}`;
    const text = a.body.filter(b => Array.isArray(b) && (b[0] === 'p' || b[0] === undefined || b[0] === 'text')).map(b => plain(b[1])).find(t => t.length > 40) || plain((a.body.find(b => Array.isArray(b) && b[1]) || [])[1]);
    const desc = clip(text || 'Investigations into myths, folklore and ancient mysteries.', 155);
    const image = (await previewPng(a, dir)) ? `${url}preview.png` : (firstImage(a) || `${SITE}icon-512.png`);
    const ld = { '@context': 'https://schema.org', '@type': 'Article', headline: a.title, description: desc, image, mainEntityOfPage: url, publisher: { '@type': 'Organization', name: 'Mythologer' } };
    const page = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(a.title)} · Mythologer</title>
<meta name="description" content="${esc(desc)}">
<link rel="canonical" href="${esc(url)}">
<meta property="og:site_name" content="Mythologer"><meta property="og:type" content="article">
<meta property="og:title" content="${esc(a.title)}"><meta property="og:description" content="${esc(desc)}">
<meta property="og:url" content="${esc(url)}"><meta property="og:image" content="${esc(image)}">
<meta name="twitter:card" content="summary_large_image"><meta name="twitter:title" content="${esc(a.title)}"><meta name="twitter:description" content="${esc(desc)}"><meta name="twitter:image" content="${esc(image)}">
<meta name="theme-color" content="#0b0a0d">
<link rel="icon" type="image/png" href="${SITE}favicon.png">
<script type="application/ld+json">${JSON.stringify(ld).replace(/</g, '\\u003c')}</script>
<style>body{margin:0;background:#0b0a0d;color:#ece8ee;font:19px/1.7 Georgia,'EB Garamond',serif}main{max-width:42rem;margin:0 auto;padding:28px 18px 60px}a{color:#d9a84e}h1{font-size:2.1rem;line-height:1.2;margin:.2em 0 .1em}h2{font-size:1.4rem;margin:1.6em 0 .3em}.eyebrow{letter-spacing:.18em;text-transform:uppercase;font:600 .8rem/1 system-ui,sans-serif;color:#d9a84e}blockquote{margin:1em 0;padding-left:1em;border-left:3px solid #d9a84e;color:#cfc7d6}img{max-width:100%;height:auto;border-radius:8px}figcaption{font-size:.85rem;color:#a8a1b0}.open{display:inline-block;margin:14px 0;padding:10px 18px;border:1px solid #d9a84e;border-radius:999px;text-decoration:none;font:600 .95rem system-ui,sans-serif}footer{margin-top:3em;font:.85rem system-ui,sans-serif;color:#a8a1b0}</style>
</head>
<body>
<main>
<p class="eyebrow"><a href="${SITE}" style="text-decoration:none">Mythologer</a> · ${esc(a.section || a.tag || 'Article')}</p>
<h1>${esc(a.title)}</h1>
${a.source ? `<p style="color:#a8a1b0;margin:0">${esc(a.source)}</p>` : ''}
<a class="open" href="${esc(app)}">Open in Mythologer: discuss, bookmark, change the text size</a>
<article>
${blocks(a)}
</article>
<a class="open" href="${esc(app)}">Join the discussion on Mythologer</a>
<footer><a href="${SITE}">Mythologer</a> · We separate documented history from speculation · <a href="${SITE}#archive">All articles</a></footer>
</main>
</body>
</html>
`;
    fs.writeFileSync(path.join(dir, 'index.html'), page);
    urls.push(url);
  }
  const map = `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls.filter(u => !u.includes('#')).map(u => `  <url><loc>${esc(u)}</loc></url>`).join('\n')}\n</urlset>\n`;
  fs.writeFileSync(path.join(ROOT, 'sitemap.xml'), map);
  console.log(`Wrote ${articles.length} article pages and sitemap.xml${sharp ? ' (with preview pictures)' : ' (install "sharp" for generated preview pictures)'}.`);
})().catch(e => { console.error(e); process.exit(1); });
