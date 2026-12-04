import { readFile, writeFile } from 'node:fs/promises';
const manifest = new URL('./android/app/src/main/AndroidManifest.xml', import.meta.url);
let xml = await readFile(manifest, 'utf8');
if (!/<application\b/.test(xml)) throw new Error('Android application manifest missing');
xml = xml.replace(/<application\b[^>]*>/, tag => {
  tag = tag.replace(/\s+android:(allowBackup|usesCleartextTraffic)="[^"]*"/g, '');
  return tag.replace('<application', '<application android:allowBackup="false" android:usesCleartextTraffic="false"');
});
await writeFile(manifest, xml);
