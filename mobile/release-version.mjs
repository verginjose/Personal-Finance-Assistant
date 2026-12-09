import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';

const MAX_CODE = 2100000000;
function parts(name) {
  if (!/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(name)) {
    throw new Error('Expected a numeric major.minor.patch version');
  }
  const result = name.split('.').map(Number);
  if (!result.every(Number.isSafeInteger)) throw new Error('Version component too large');
  return result;
}

function code(value) {
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < 1 || n > MAX_CODE) throw new Error('Invalid Android versionCode');
  return n;
}

export function nextVersion(baseName, baseCode, previousName = '', previousCode = '') {
  const base = parts(baseName);
  const baseline = code(baseCode);
  if (!previousName && !previousCode) return { version: baseName, versionCode: baseline };
  const previous = parts(previousName);
  const publishedCode = code(previousCode);
  const difference = base.findIndex((n, i) => n !== previous[i]);
  const ahead = difference !== -1 && base[difference] > previous[difference];
  const next = ahead ? base : [previous[0], previous[1], previous[2] + 1];
  const version = next.join('.');
  parts(version);
  return { version, versionCode: code(Math.max(baseline, publishedCode + 1)) };
}

export function updateGradle(source, previousName, previousCode) {
  const names = [...source.matchAll(/^\s*versionName '([^']+)'\s*$/gm)];
  const codes = [...source.matchAll(/^\s*versionCode (\d+)\s*$/gm)];
  if (names.length !== 1 || codes.length !== 1) throw new Error('Expected exactly one versionName and versionCode');
  const result = nextVersion(names[0][1], codes[0][1], previousName, previousCode);
  return {
    ...result,
    source: source.replace(/(versionName ')[^']+(')/, (_, prefix, suffix) => prefix + result.version + suffix)
      .replace(/(versionCode )\d+/, (_, prefix) => prefix + result.versionCode),
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [, , path, previousName = '', previousCode = ''] = process.argv;
  if (!path) throw new Error('Provide the tracked Gradle file path');
  const { source, ...result } = updateGradle(readFileSync(path, 'utf8'), previousName, previousCode);
  writeFileSync(path, source);
  console.log(JSON.stringify(result));
}
