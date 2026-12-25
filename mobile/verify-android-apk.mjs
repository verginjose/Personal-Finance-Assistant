import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';

const [, , apk, buildTools] = process.argv;
assert.ok(apk && buildTools, 'Pass an APK and the Android SDK build-tools directory.');
const read = (entry) => execFileSync('unzip', ['-p', apk, entry], { maxBuffer: 64 * 1024 * 1024 });
const aapt = join(buildTools, 'aapt');
const manifest = execFileSync(aapt, ['dump', 'xmltree', apk, 'AndroidManifest.xml'], { encoding: 'utf8' });
const badging = execFileSync(aapt, ['dump', 'badging', apk], { encoding: 'utf8' });
assert.match(badging, /^package: name='cloud.verginjose.varavu'/m);
assert.doesNotMatch(badging, /^application-debuggable/m);
assert.match(manifest, /android:allowBackup.*\(type 0x12\)0x0/);
assert.match(manifest, /android:usesCleartextTraffic.*\(type 0x12\)0x0/);

// Check the built APK, not only the source resources: both launcher variants
// must resolve to the Varavu mipmap family rather than Capacitor's default.
const resources = execFileSync(aapt, ['dump', 'resources', apk], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
for (const name of ['varavu_launcher', 'varavu_launcher_round']) {
  assert.match(resources, new RegExp(`mipmap/${name}(?:[\\s:]|$)`), `Missing branded icon resource: ${name}`);
}


const config = JSON.parse(read('assets/capacitor.config.json'));
assert.equal(config.android.webContentsDebuggingEnabled, false);
assert.equal(config.android.allowMixedContent, false);
assert.equal(config.server.url, undefined);
assert.equal(config.server.cleartext, false);
// Ensure the native session exchange was actually compiled into the APK.
const dexEntries = execFileSync('unzip', ['-Z1', apk], { encoding: 'utf8' }).split('\n').filter(name => /^classes(?:\d+)?\.dex$/.test(name));
assert.ok(dexEntries.some(name => read(name).includes(Buffer.from('Lcloud/verginjose/varavu/VaravuSessionPlugin;'))), 'Missing native session plugin');

for (const abi of ['arm64-v8a', 'armeabi-v7a', 'x86', 'x86_64']) {
  const cipher = read(`lib/${abi}/libsqlcipher.so`);
  assert.ok(cipher.includes(Buffer.from('4.21.0\0')), `Unexpected SQLCipher version for ${abi}`);
  assert.ok(cipher.includes(Buffer.from('3.54.1\0')), `Unexpected SQLite version for ${abi}`);
}
console.log('Verified release manifest, WebView settings, and patched SQLite on all four Android ABIs.');
