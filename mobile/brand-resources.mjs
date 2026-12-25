import { mkdir, writeFile } from 'node:fs/promises';
import { brand, markStrokes } from '../frontend/brand/mark.mjs';

const ns = 'http://schemas.android.com/apk/res/android';
const header = '<?xml version="1.0" encoding="utf-8"?>\n';
const roundedTile = 'M120 0 H392 Q512 0 512 120 V392 Q512 512 392 512 H120 Q0 512 0 392 V120 Q0 0 120 0 Z';
const roundTile = 'M256 0 A256 256 0 1 1 256 512 A256 256 0 1 1 256 0 Z';

const path = (color, data) => `    <path android:fillColor="${color}" android:pathData="${data}" />`;
const symbol = (monochrome = false) => markStrokes().map(({ data, color, width }) =>
  `    <path android:fillColor="#00000000" android:strokeColor="${monochrome ? '#FFFFFF' : color}" android:strokeWidth="${width}" android:strokeLineCap="round" android:strokeLineJoin="round" android:pathData="${data}" />`
).join('\n');
const vector = (dp, content) => header + `<vector xmlns:android="${ns}"
    android:width="${dp}dp" android:height="${dp}dp"
    android:viewportWidth="${brand.viewport}" android:viewportHeight="${brand.viewport}">
${content}
</vector>
`;
const foreground = (monochrome = false) => vector(108, `    <group android:pivotX="256" android:pivotY="256"
        android:scaleX="${brand.adaptiveScale}" android:scaleY="${brand.adaptiveScale}">
${symbol(monochrome).split('\n').map(line => '    ' + line).join('\n')}
    </group>`);
const adaptive = (themed = false) => header + `<adaptive-icon xmlns:android="${ns}">
    <background android:drawable="@color/varavu_launcher_background" />
    <foreground android:drawable="@drawable/varavu_launcher_foreground" />${themed ? '\n    <monochrome android:drawable="@drawable/varavu_launcher_monochrome" />' : ''}
</adaptive-icon>
`;

export function brandResources() {
  const files = {
    'values/varavu_brand.xml': header + `<resources>
    <color name="varavu_launcher_background">${brand.tile}</color>
</resources>
`,
    'drawable/varavu_launcher_foreground.xml': foreground(),
    'drawable/varavu_launcher_monochrome.xml': foreground(true),
    'drawable/varavu_splash.xml': header + `<layer-list xmlns:android="${ns}">
    <item android:drawable="@color/varavu_launcher_background" />
    <item android:width="132dp" android:height="132dp"
        android:gravity="center" android:drawable="@drawable/varavu_launcher_foreground" />
</layer-list>
`,
    // Legacy vector mipmaps for API 24–25, no density-specific stock image.
    'mipmap-anydpi/varavu_launcher.xml': vector(48, path(brand.tile, roundedTile) + '\n' + symbol()),
    'mipmap-anydpi/varavu_launcher_round.xml': vector(48, path(brand.tile, roundTile) + '\n' + symbol()),
  };
  for (const [directory, themed] of [['mipmap-anydpi-v26', false], ['mipmap-anydpi-v33', true]]) {
    for (const name of ['varavu_launcher', 'varavu_launcher_round']) {
      files[`${directory}/${name}.xml`] = adaptive(themed);
    }
  }
  return files;
}

export function applyLauncherManifest(xml) {
  if (!/<application\b/.test(xml)) throw new Error('Android application manifest missing');
  return xml.replace(/<application\b[^>]*>/, tag => {
    const cleaned = tag.replace(/\s+android:(icon|roundIcon)="[^"]*"/g, '');
    return cleaned.replace('<application', '<application android:icon="@mipmap/varavu_launcher" android:roundIcon="@mipmap/varavu_launcher_round"');
  });
}

export function applyLaunchTheme(xml) {
  const pattern = /(<style name="AppTheme\.NoActionBarLaunch"[^>]*>)([\s\S]*?)(<\/style>)/;
  if (!pattern.test(xml)) throw new Error('Missing Android launch theme');
  return xml.replace(pattern, (_tag, open, content, close) => {
    const cleaned = content.replace(/\s*<item name="(?:android:background|windowSplashScreenBackground|windowSplashScreenAnimatedIcon|postSplashScreenTheme)">[^<]*<\/item>/g, '').trimEnd();
    const additions = [
      '<item name="android:background">@drawable/varavu_splash</item>',
      '<item name="windowSplashScreenBackground">@color/varavu_launcher_background</item>',
      '<item name="windowSplashScreenAnimatedIcon">@drawable/varavu_launcher_foreground</item>',
      '<item name="postSplashScreenTheme">@style/AppTheme.NoActionBar</item>',
    ].map(item => '        ' + item).join('\n');
    return `${open}${cleaned}\n${additions}\n    ${close}`;
  });
}

export async function writeBrandResources(resources) {
  for (const [relative, contents] of Object.entries(brandResources())) {
    const file = new URL(relative, resources);
    await mkdir(new URL('.', file), { recursive: true });
    await writeFile(file, contents);
  }
}
