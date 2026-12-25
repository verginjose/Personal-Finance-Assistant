import { describe, it, expect } from 'vitest';
import { mkdtempSync, cpSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { brand, markSvg, maskableSvg } from '../brand/mark.mjs';

describe('Varavu brand assets', () => {
  it('keeps the source marque, PNG app icon, and maskable PWA icon consistent', () => {
    expect(readFileSync(resolve('assets/varavu-mark.svg'), 'utf8')).toBe(markSvg());
    expect(readFileSync(resolve('assets/varavu-maskable.svg'), 'utf8')).toBe(maskableSvg());
    const lockup = readFileSync(resolve('assets/varavu-logo.svg'), 'utf8');
    expect(lockup).toContain(brand.ring);
    expect(lockup).toContain(brand.arrow);
    // The approved image is the reference itself, not a re-generated mockup.
    const original = readFileSync(resolve('assets/varavu-logo.png'));
    expect(createHash('sha256').update(original).digest('hex'))
      .toBe('650a341973cd937fa6b52217bbd15840f499e9147a4eae6c1e9571f8485a697d');
    expect([original.readUInt32BE(16), original.readUInt32BE(20)]).toEqual([1760, 1120]);
    for (const icon of ['varavu-mark.png', 'varavu-maskable.png']) {
      const png = readFileSync(resolve('assets', icon));
      expect(png.subarray(1, 4).toString()).toBe('PNG');
      expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([512, 512]);
    }
    expect(readFileSync(resolve('js/views/auth.js'), 'utf8')).toContain('src="/assets/varavu-mark.png"');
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
    } finally { rmSync(dir, { recursive: true }); }
  });
});
