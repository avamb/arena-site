// Verify sign-in analytics on the rendered header, independently of trackLabel and localized nav data.
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const href = 'https://events.arenasoldout.com';
const attr = (tag, name) => tag.match(new RegExp(`\\s${name}=(?:"([^"]*)"|'([^']*)')`))?.slice(1).find((value) => value !== undefined);
const hasClass = (tag, name) => attr(tag, 'class')?.split(/\s+/).includes(name);

function* pages(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) yield* pages(path);
    else if (entry.isFile() && path.endsWith('.html')) yield path;
  }
}

// Keep each check inside its own div, even if the rendered section contains nested divs.
function* sections(header, matches) {
  const tags = /<div\b[^>]*>|<\/div>/g;
  let depth = 0;
  let start;
  for (const { 0: tag, index } of header.matchAll(tags)) {
    if (tag === '</div>') {
      if (depth > 0 && --depth === 0) yield header.slice(start, index);
    } else if (depth > 0) {
      depth++;
    } else if (matches(tag)) {
      depth = 1;
      start = index + tag.length;
    }
  }
}

if (!existsSync('dist')) {
  console.error('signin: dist/ is missing; run npm run build first');
  process.exit(1);
}

let headers = 0;
let failed = 0;
for (const file of pages('dist')) {
  for (const [, tag, body] of readFileSync(file, 'utf8').matchAll(/(<header\b[^>]*>)([\s\S]*?)<\/header>/g)) {
    if (!hasClass(tag, 'header')) continue;
    headers++;
    for (const [section, label, matches] of [
      ['.nav-right', 'signin.header', (tag) => hasClass(tag, 'nav-right')],
      ['#site-menu', 'signin.menu', (tag) => attr(tag, 'id') === 'site-menu'],
    ]) {
      const links = [...sections(body, matches)].flatMap((html) => [...html.matchAll(/<a\b[^>]*>/g)].map(([link]) => link));
      const signin = links.filter((link) => attr(link, 'href') === href || attr(link, 'data-track')?.startsWith('signin.') || hasClass(link, 'signin'));
      if (signin.length === 1 && attr(signin[0], 'href') === href && attr(signin[0], 'data-track') === label) continue;
      failed++;
      const found = signin.map((link) => `href=${attr(link, 'href') ?? '(missing)'}, data-track=${attr(link, 'data-track') ?? '(missing)'}`).join('; ');
      console.error(`signin: ${file} ${section}: expected one link with href=${href}, data-track=${label}; found ${signin.length}${found ? ` (${found})` : ''}`);
    }
  }
}
if (headers === 0) {
  console.error('signin: no site headers (<header class="header">) found in dist/');
  process.exit(1);
}
if (failed) {
  console.error(`signin: ${failed} problem(s) across ${headers} site headers`);
  process.exit(1);
}
console.log(`signin: both sign-in links verified in ${headers} site headers`);
