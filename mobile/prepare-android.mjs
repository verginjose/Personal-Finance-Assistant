import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { applyLauncherManifest, applyLaunchTheme, writeBrandResources } from './brand-resources.mjs';
const manifest = new URL('./android/app/src/main/AndroidManifest.xml', import.meta.url);
let xml = await readFile(manifest, 'utf8');
if (!/<application\b/.test(xml)) throw new Error('Android application manifest missing');
xml = xml.replace(/<application\b[^>]*>/, tag => {
  tag = tag.replace(/\s+android:(allowBackup|usesCleartextTraffic)="[^"]*"/g, '');
  return tag.replace('<application', '<application android:allowBackup="false" android:usesCleartextTraffic="false"');
});
if (!xml.includes('android.permission.POST_NOTIFICATIONS')) {
  xml = xml.replace('</manifest>', '    <uses-permission android:name="android.permission.POST_NOTIFICATIONS" />\n</manifest>');
}
await writeFile(manifest, applyLauncherManifest(xml));

const java = new URL('./android/app/src/main/java/cloud/verginjose/varavu/', import.meta.url);
await mkdir(java, { recursive: true });
for (const name of ['MainActivity.java', 'VaravuLedgerPlugin.java', 'VaravuNotificationsPlugin.java', 'VaravuAppearancePlugin.java', 'VaravuSessionPlugin.java']) {
  await copyFile(new URL('./native/' + name, import.meta.url), new URL(name, java));
}
const tokens = JSON.parse(await readFile(new URL('../frontend/theme-tokens.json', import.meta.url), 'utf8'));
const resources = new URL('./android/app/src/main/res/', import.meta.url);
await writeBrandResources(resources);
for (const [directory, mode] of [['values', 'light'], ['values-night', 'dark']]) {
  const location = new URL(directory + '/', resources);
  await mkdir(location, { recursive: true });
  await writeFile(new URL('varavu_appearance.xml', location), `<?xml version="1.0" encoding="utf-8"?>
<resources>
    <color name="varavu_chrome_light">${tokens.light.bg}</color>
    <color name="varavu_chrome_dark">${tokens.dark.bg}</color>
    <color name="varavu_window_background">${tokens[mode].bg}</color>
</resources>
`);
}
const styles = new URL('values/styles.xml', resources);
let originalStyles = await readFile(styles, 'utf8');
if (!originalStyles.includes('@color/varavu_window_background')) {
  const pattern = /(<style name="AppTheme.NoActionBar"[^>]*>)/;
  if (!pattern.test(originalStyles)) throw new Error('Missing Android application theme');
  originalStyles = originalStyles.replace(pattern,
    '$1\n        <item name="android:windowBackground">@color/varavu_window_background</item>');
}

await writeFile(styles, applyLaunchTheme(originalStyles));

const appGradle = new URL('./android/app/build.gradle', import.meta.url);
const releaseConfig = 'apply from: "../../native/release.gradle"';
const app = await readFile(appGradle, 'utf8');
if (!app.includes(releaseConfig)) await writeFile(appGradle, app.trimEnd() + '\n\n' + releaseConfig + '\n');

const wrapper = new URL('./android/gradle/wrapper/gradle-wrapper.properties', import.meta.url);
const properties = await readFile(wrapper, 'utf8');
if (!properties.includes('gradle-8.14.3-all.zip')) throw new Error('Unexpected Gradle wrapper version');
const checksum = 'distributionSha256Sum=ed1a8d686605fd7c23bdf62c7fc7add1c5b23b2bbc3721e661934ef4a4911d7c';
await writeFile(wrapper, properties.replace(/^distributionSha256Sum=.*$/m, '').trimEnd() + '\n' + checksum + '\n');
