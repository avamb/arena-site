/**
 * redirects.yaml + headers.yaml → dist/_redirects, dist/_headers (Cloudflare Workers Static Assets)
 * and ops/nginx/redirects.conf, ops/nginx/headers.conf (nginx). With --check it only verifies that
 * every entry of both YAML files is present in all four outputs (parity test, doc 33 §3.7a).
 */
import { readFileSync, writeFileSync, existsSync, mkdirSync, readdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { parse } from 'yaml';
import { allRedirects } from './lib/legacy.mjs';

const check = process.argv.includes('--check');
const indexing = (process.env.SITE_INDEXING ?? 'true') === 'true'; // same default as site.config.ts
const redirects = allRedirects(); // redirects.yaml + legacy_url of every imported post
const headers = parse(readFileSync('headers.yaml', 'utf8')).headers;
if (!indexing) headers[0].values['X-Robots-Tag'] = 'noindex, nofollow';

// Own analytics (spec 50, A2): when ANALYTICS_ENDPOINT is set at build time, its origin must be allowed by the
// CSP connect-src, or the browser blocks the tracker. Empty (default) changes nothing. Same variable as site.config.ts.
const analyticsEndpoint = (process.env.ANALYTICS_ENDPOINT ?? '').trim();
if (analyticsEndpoint) {
  const origin = new URL(analyticsEndpoint).origin;
  const csp = headers[0].values['Content-Security-Policy'];
  const sources = (csp.match(/connect-src ([^;]*)/) ?? [])[1];
  if (sources === undefined) throw new Error('edge: headers.yaml has no connect-src to extend for ANALYTICS_ENDPOINT');
  if (!sources.split(/\s+/).includes(origin)) headers[0].values['Content-Security-Policy'] = csp.replace(/connect-src ([^;]*)/, `connect-src $1 ${origin}`);
}

// CSP without 'unsafe-inline' for scripts: hash every distinct inline executable <script> body in dist/**/*.html
// (exact bytes between the tags; data blocks such as application/ld+json do not execute and need no hash).
const htmlFiles = (dir) => readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? htmlFiles(`${dir}/${e.name}`) : e.name.endsWith('.html') ? [`${dir}/${e.name}`] : []));
const inlineScriptHashes = () => {
  if (!existsSync('dist')) throw new Error('edge: dist/ is missing, run astro build first (script-src hashes come from the built pages)');
  const hashes = new Set();
  for (const f of htmlFiles('dist')) {
    const html = readFileSync(f, 'utf8');
    for (const m of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
      if (/\ssrc\s*=/i.test(m[1])) continue;
      const type = (m[1].match(/\stype\s*=\s*["']?([^"'\s>]+)/i) ?? [])[1];
      if (type && !/^(module|text\/javascript|application\/javascript)$/i.test(type)) continue;
      if (m[2].trim() === '') continue;
      hashes.add(`'sha256-${createHash('sha256').update(m[2]).digest('base64')}'`);
    }
    if (/<[a-z][^>]*\son[a-z]+\s*=/i.test(html.replace(/<script[\s\S]*?<\/script>/gi, ''))) throw new Error(`edge: ${f} has an inline event-handler attribute, which the CSP blocks`);
  }
  if (hashes.size > 40) throw new Error(`edge: ${hashes.size} inline script hashes (limit 40), review the inline scripts instead of growing the header`);
  return [...hashes].sort();
};
for (const h of headers) {
  const csp = h.values['Content-Security-Policy'];
  if (csp?.includes('{{SCRIPT_HASHES}}')) h.values['Content-Security-Policy'] = csp.replace('{{SCRIPT_HASHES}}', inlineScriptHashes().join(' '));
}

const variants = (p) => (p.endsWith('*') ? [p] : p.endsWith('/') && p !== '/' ? [p, p.slice(0, -1)] : p.includes('.') ? [p] : [p, p + '/']);

/* Cloudflare */
// Cloudflare: static rules first, dynamic (splat) rules last; 2,000 static + 100 dynamic allowed.
const isDynamic = (r) => /[*:]/.test(r.from);
// Launch build (SITE_URL = the apex): www. and the development host new. answer with a 301 to the apex,
// path and query kept, so every address has one canonical host. Host rules go first.
const site = process.env.SITE_URL ?? 'https://arenasoldout.com'; // same default as site.config.ts
const apex = new URL(site).hostname === 'arenasoldout.com';
// Workers Static Assets refuses absolute URLs in _redirects, so the host redirects live in forms/worker.ts.
const hostRules = [];
const cfRedirects = hostRules.map((l) => `${l}\n`).join('') + [...redirects.filter((r) => !isDynamic(r)), ...redirects.filter(isDynamic)].flatMap((r) => variants(r.from).map((f) => `${f} ${r.to} ${r.code ?? 301}`)).join('\n') + '\n';
const cfHeaders = headers.map((h) => [h.pattern, ...Object.entries(h.values).map(([k, v]) => (k.startsWith('!') ? `  ${k}` : `  ${k}: ${v}`))].join('\n')).join('\n\n') + '\n';

/* nginx */
const esc = (s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
const ngxRedirect = (r) => {
  const code = r.code ?? 301;
  if (r.from.endsWith('*')) return `location ^~ ${r.from.slice(0, -1)} { return ${code} ${r.to}; }`;
  const bare = r.from.endsWith('/') && r.from !== '/' ? r.from.slice(0, -1) : r.from;
  if (bare.includes('.')) return `location = ${bare} { return ${code} ${r.to}; }`;
  return `location = ${bare} { return ${code} ${r.to}; }\nlocation = ${bare}/ { return ${code} ${r.to}; }`;
};
const ngxRedirects = redirects.map(ngxRedirect).join('\n') + '\n';
const toNginx = (h) => {
  const lines = Object.entries(h.values)
    .filter(([k]) => k.toLowerCase() !== 'content-type' && !k.startsWith('!'))
    .map(([k, v]) => `    add_header ${k} "${String(v).replace(/"/g, '\\"')}" always;`);
  const type = Object.entries(h.values).find(([k]) => k.toLowerCase() === 'content-type');
  if (type) lines.push(`    types { } default_type "${type[1]}";`);
  if (h.pattern === '/*') return `# global (/*)\n${lines.join('\n')}\n`;
  const p = h.pattern;
  if (p.startsWith('/*.')) return `location ~* \\.${esc(p.slice(3))}$ {\n${lines.join('\n')}\n    try_files $uri =404;\n}\n`;
  if (p.endsWith('/*')) return `location ^~ ${p.slice(0, -1)} {\n${lines.join('\n')}\n    try_files $uri =404;\n}\n`;
  return `location = ${p} {\n${lines.join('\n')}\n    try_files $uri =404;\n}\n`;
};
// nginx: add_header in a location replaces the parent's headers, so repeat the global ones inside each location.
// Headers the location sets itself (including "! Name" removals) are not repeated from the global rule.
const globalLines = (h) => Object.entries(headers[0].values)
  .filter(([k]) => !Object.keys(h.values).some((lk) => lk.replace(/^!\s*/, '').toLowerCase() === k.toLowerCase()))
  .map(([k, v]) => `    add_header ${k} "${String(v).replace(/"/g, '\\"')}" always;`);
const ngxHeaders = headers
  .map((h) => (h.pattern === '/*' ? toNginx(h) : toNginx(h).replace('{\n', '{\n' + globalLines(h).join('\n') + '\n')))
  .join('\n');

const outputs = {
  'dist/_redirects': cfRedirects,
  'dist/_headers': cfHeaders,
  'ops/nginx/redirects.conf': ngxRedirects,
  'ops/nginx/headers.conf': ngxHeaders,
};

if (check) {
  let failed = false;
  for (const [file, expected] of Object.entries(outputs)) {
    if (!existsSync(file)) { console.error(`edge: missing ${file} (run the build first)`); failed = true; continue; }
    const actual = readFileSync(file, 'utf8');
    if (actual !== expected) { console.error(`edge: ${file} differs from redirects.yaml/headers.yaml`); failed = true; }
  }
  for (const r of redirects) {
    for (const [file, text] of Object.entries(outputs)) {
      if (file.includes('redirects') && !text.includes(r.to)) { console.error(`edge: ${r.from} → ${r.to} missing in ${file}`); failed = true; }
    }
  }
  for (const h of headers) for (const k of Object.keys(h.values).filter((k) => !k.startsWith('!'))) {
    if (!cfHeaders.includes(k) || (!ngxHeaders.includes(k) && k.toLowerCase() !== 'content-type')) { console.error(`edge: header ${k} missing`); failed = true; }
  }
  if (failed) process.exit(1);
  console.log(`edge: ${redirects.length} redirects and ${headers.length} header groups present in Cloudflare and nginx outputs`);
} else {
  mkdirSync('ops/nginx', { recursive: true });
  for (const [file, text] of Object.entries(outputs)) writeFileSync(file, text);
  console.log(`edge: wrote ${Object.keys(outputs).join(', ')} (indexing=${indexing})`);
}
