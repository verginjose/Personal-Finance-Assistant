import test from 'node:test';
import assert from 'node:assert/strict';
import { nextVersion, updateGradle } from './release-version.mjs';

test('first release uses the checked-in version', () => {
  assert.deepEqual(nextVersion('1.1.18', 20), { version: '1.1.18', versionCode: 20 });
});
test('the next release increments both values even when the source baseline is stale', () => {
  assert.deepEqual(nextVersion('1.1.18', 20, '1.1.20', 22), { version: '1.1.21', versionCode: 23 });
});
test('an intentional major or minor bump is preserved, with a monotonic versionCode', () => {
  assert.deepEqual(nextVersion('2.0.0', 20, '1.1.20', 22), { version: '2.0.0', versionCode: 23 });
});
test('a higher checked-in code is preserved', () => {
  assert.deepEqual(nextVersion('1.1.18', 40, '1.1.18', 20), { version: '1.1.19', versionCode: 40 });
});
test('invalid and exhausted versions fail closed', () => {
  assert.throws(() => nextVersion('1.1.x', 20));
  assert.throws(() => nextVersion('1.1.18', 20, '1.1.18', 2100000000));
  assert.throws(() => nextVersion('1.1.18', 20, '1.1.18', ''));
});
test('only the version fields in Gradle change', () => {
  const source = "android {\n    defaultConfig {\n        versionCode 20\n        versionName '1.1.18'\n    }\n}\n";
  assert.equal(updateGradle(source, '1.1.18', 20).source,
    source.replace('versionCode 20', 'versionCode 21').replace("'1.1.18'", "'1.1.19'"));
});
