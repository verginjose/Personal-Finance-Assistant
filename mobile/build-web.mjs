import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';

const root = path.dirname(fileURLToPath(import.meta.url));
const source = path.join(root, '../frontend');
const output = path.join(root, 'www');
execFileSync(process.execPath, [path.join(source, 'generate-theme.mjs'), '--check']);
await rm(output, { recursive: true, force: true });
await mkdir(output, { recursive: true });
for (const name of ['index.html', 'js', 'css', 'assets']) {
  await cp(path.join(source, name), path.join(output, name), { recursive: true });
}
// Local assets, not a remotely loaded WebView. Restrict network requests
// to the actual API origin.
const index = path.join(output, 'index.html');
let html = await readFile(index, 'utf8');
html = html.replace(/^[ \t]*<link rel="manifest"[^>]*>\n/m, '');
// Bundle the existing pinned script bytes and check their SRI digests. The
// native bridge must not be exposed to arbitrary executable CDN resources.
const vendor = path.join(output, 'vendor');
await mkdir(vendor, { recursive: true });
for (const match of [...html.matchAll(/<script\b[^>]*src="(https:\/\/[^"]+)"[^>]*integrity="sha384-([^"]+)"[^>]*><\/script>/g)]) {
  const [tag, url, digest] = match;
  const response = await fetch(url, { redirect: 'error' });
  if (!response.ok) throw new Error('Cannot download pinned script: ' + url);
  const bytes = Buffer.from(await response.arrayBuffer());
  if (createHash('sha384').update(bytes).digest('base64') !== digest) throw new Error('SRI mismatch: ' + url);
  const filename = createHash('sha256').update(bytes).digest('hex') + '.js';
  await writeFile(path.join(vendor, filename), bytes);
  html = html.replace(tag, tag.replace(url, '/vendor/' + filename));
}
if (/<script\b[^>]*src="https?:\/\//i.test(html)) throw new Error('Unbundled remote script');
const csp = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com https://cdn.jsdelivr.net https://cdnjs.cloudflare.com; font-src 'self' https://fonts.gstatic.com data:; img-src 'self' data: blob: https:; connect-src 'self' https://verginjose.cloud; object-src 'none'; base-uri 'self'; form-action 'self'";
if (!html.includes('<head>')) throw new Error('Missing HTML head');
await writeFile(index, html.replace('<head>', '<head>\n  <meta http-equiv="Content-Security-Policy" content="' + csp + '">'));
console.log('Packaged shared Varavu web assets.');
