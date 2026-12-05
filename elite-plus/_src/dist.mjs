#!/usr/bin/env node
// Copies only the public website into _dist/ for Cloudflare Pages (keeps _content, _src, _backend, _docs,
// the CMS and the design-system page off the live domain). Run after build.mjs.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, '_dist');
const site = JSON.parse(fs.readFileSync(path.join(ROOT, '_content/site.json'), 'utf8'));
const keep = ['index.html', 'assets', 'robots.txt', '_headers', '_redirects', ...site.languages,
  ...fs.readdirSync(ROOT).filter((f) => /^sitemap.*\.xml$/.test(f))];
fs.rmSync(OUT, { recursive: true, force: true });
fs.mkdirSync(OUT);
for (const f of keep) {
  const src = path.join(ROOT, f);
  if (!fs.existsSync(src)) throw new Error(`dist: missing ${f} — run build.mjs first`);
  fs.cpSync(src, path.join(OUT, f), { recursive: true });
}
console.log(`dist: ${keep.length} entries → _dist/`);
