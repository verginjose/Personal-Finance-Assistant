import { describe, it, expect } from 'vitest';
import { mkdtempSync, cpSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { brand, palette, markSvg, maskableSvg, lockupSvg, wordmarkSvg } from '../brand/mark.mjs';

describe('Varavu brand assets', () => {
  it('keeps the source marque, PNG app icon, and maskable PWA icon consistent', () => {
    expect(readFileSync(resolve('assets/varavu-mark.svg'), 'utf8')).toBe(markSvg());
    expect(readFileSync(resolve('assets/varavu-maskable.svg'), 'utf8')).toBe(maskableSvg());
    expect(readFileSync(resolve('assets/varavu-mark-light.svg'), 'utf8')).toBe(markSvg('light'));
    for (const theme of ['dark', 'light']) {
      const lockup = readFileSync(resolve(theme === 'dark' ? 'assets/varavu-logo.svg' : 'assets/varavu-logo-light.svg'), 'utf8');
      expect(lockup).toBe(lockupSvg(theme));
      for (const path of [brand.incoming, brand.outgoing, brand.letter]) expect(lockup).toContain(path);
      expect(lockup).toContain(palette[theme].incoming);
      expect(lockup).toContain(palette[theme].outgoing);
      expect(readFileSync(resolve('assets/varavu-wordmark-' + theme + '.svg'), 'utf8')).toBe(wordmarkSvg(theme));
    }
    // The approved image is the reference itself, not a re-generated mockup.
    const original = readFileSync(resolve('assets/varavu-logo.png'));
    expect(createHash('sha256').update(original).digest('hex'))
      .toBe('23994b5cf08c6121233844700aecf277d384e9cfb34f713f1be5e78f22f0956b');
    expect([original.readUInt32BE(16), original.readUInt32BE(20)]).toEqual([1520, 1080]);
    for (const icon of ['varavu-mark.png', 'varavu-mark-light.png', 'varavu-maskable.png']) {
      const png = readFileSync(resolve('assets', icon));
      expect(png.subarray(1, 4).toString()).toBe('PNG');
      expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([512, 512]);
    }
    for (const file of ['js/views/auth.js', 'js/app.js']) {
      const source = readFileSync(resolve(file), 'utf8');
      for (const asset of ['varavu-mark.png', 'varavu-mark-light.png', 'varavu-wordmark-dark.svg', 'varavu-wordmark-light.svg']) {
        expect(source).toContain('src="/assets/' + asset + '"');
      }
    }
  });

  it('versions both PWA launcher icons together with the favicon and shell', () => {
    const dir = mkdtempSync(join(tmpdir(), 'varavu-brand-assets-'));
    try {
      for (const file of ['index.html', 'service-worker.js', 'manifest.webmanifest', 'js', 'css', 'assets']) {
        cpSync(resolve(file), join(dir, file), { recursive: true });
      }
      execFileSync('sh', [resolve('build-assets.sh'), dir]);
      const html = readFileSync(join(dir, 'index.html'), 'utf8');
      const prefix = html.match(/\/static\/[a-f0-9]{20}/)[0];
      expect(html).toContain(prefix + '/assets/varavu-mark.png');
      const manifest = JSON.parse(readFileSync(join(dir, 'manifest.webmanifest'), 'utf8'));
      expect(manifest.icons).toEqual([
        { src: prefix + '/assets/varavu-mark.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
        { src: prefix + '/assets/varavu-maskable.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
      ]);
      const worker = readFileSync(join(dir, 'service-worker.js'), 'utf8');
      for (const icon of manifest.icons) expect(worker).toContain(icon.src);
      for (const asset of ['varavu-mark-light.png','varavu-wordmark-dark.svg','varavu-wordmark-light.svg']) expect(worker).toContain(prefix + '/assets/' + asset);
    } finally { rmSync(dir, { recursive: true }); }
  });
});
