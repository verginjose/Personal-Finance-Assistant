import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = path.dirname(fileURLToPath(import.meta.url));
const source = path.join(root, '../frontend');
const output = path.join(root, 'www');
await rm(output, { recursive: true, force: true });
await mkdir(output, { recursive: true });
for (const name of ['index.html', 'js', 'css', 'assets']) {
  await cp(path.join(source, name), path.join(output, name), { recursive: true });
}
// Local assets, not a remotely loaded WebView. Keep the existing SRI-protected
// CDN libraries and restrict network requests to the actual API origin.
const index = path.join(output, 'index.html');
const html = await readFile(index, 'utf8');
const csp = "default-src 'self'; script-src 'self' https://cdn.jsdelivr.net https://cdnjs.cloudflare.com; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com https://cdn.jsdelivr.net https://cdnjs.cloudflare.com; font-src 'self' https://fonts.gstatic.com data:; img-src 'self' data: blob: https:; connect-src 'self' https://verginjose.cloud; object-src 'none'; base-uri 'self'; form-action 'self'";
if (!html.includes('<head>')) throw new Error('Missing HTML head');
await writeFile(index, html.replace('<head>', '<head>\n  <meta http-equiv="Content-Security-Policy" content="' + csp + '">'));
console.log('Packaged shared Varavu web assets.');
