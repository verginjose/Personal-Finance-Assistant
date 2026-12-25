import assert from 'node:assert/strict';
import { test } from 'node:test';
import { brand, palette } from '../frontend/brand/mark.mjs';
import { applyLauncherManifest, applyLaunchTheme, brandResources } from './brand-resources.mjs';

test('every launcher API level has the same Tamil letter and money-flow symbol, with a themed icon on Android 13+', () => {
  const files = brandResources();
  for (const name of ['varavu_launcher', 'varavu_launcher_round']) {
    for (const data of [brand.incoming, brand.outgoing, brand.letter]) assert(files[`mipmap-anydpi/${name}.xml`].includes(data));
    assert(files[`mipmap-anydpi-v26/${name}.xml`].includes('@drawable/varavu_launcher_foreground'));
    assert(!files[`mipmap-anydpi-v26/${name}.xml`].includes('<monochrome'));
    assert(files[`mipmap-anydpi-v33/${name}.xml`].includes('@drawable/varavu_launcher_monochrome'));
  }
  // Every point of the traced shape must fit the Android 66/108dp safe circle.
  for (const path of [brand.incoming, brand.outgoing, brand.letter]) {
    for (const point of path.matchAll(/[ML]([\d.]+)\s+([\d.]+)/g)) {
      assert(Math.hypot(+point[1] - 256, +point[2] - 256) * brand.adaptiveScale <= 512 * 33 / 108);
    }
  }
  assert(files['values/varavu_brand.xml'].includes(brand.tile));
  assert(files['drawable/varavu_launcher_foreground.xml'].includes(palette.dark.incoming));
  assert(files['drawable/varavu_launcher_foreground.xml'].includes(brand.incoming));
  assert(files['drawable/varavu_launcher_foreground.xml'].includes(palette.dark.ink));
  assert(files['drawable/varavu_launcher_foreground.xml'].includes(palette.dark.outgoing));
  assert(files['drawable/varavu_launcher_foreground.xml'].includes('android:fillType="evenOdd"'));
  assert(!files['drawable/varavu_launcher_monochrome.xml'].includes(palette.dark.incoming));
  assert(files['drawable/varavu_launcher_monochrome.xml'].includes(brand.letter));
  assert(files['drawable/varavu_splash.xml'].includes('@drawable/varavu_launcher_foreground'));
});

test('fresh and existing Android projects select the branded launcher without duplicate attributes', () => {
  const initial = '<manifest><application android:icon="@mipmap/ic_launcher" android:roundIcon="@mipmap/ic_launcher_round" android:label="@string/app_name"></application></manifest>';
  const updated = applyLauncherManifest(initial);
  assert.match(updated, /android:icon="@mipmap\/varavu_launcher"/);
  assert.match(updated, /android:roundIcon="@mipmap\/varavu_launcher_round"/);
  assert.match(updated, /android:label="@string\/app_name"/);
  assert.equal(applyLauncherManifest(updated), updated);
});

test('Android launch theme replaces the stock splash and is repeatable', () => {
  const initial = '<resources>\n  <style name="AppTheme.NoActionBarLaunch" parent="Theme.SplashScreen">\n    <item name="android:background">@drawable/splash</item>\n  </style>\n</resources>';
  const updated = applyLaunchTheme(initial);
  assert.match(updated, /@drawable\/varavu_splash/);
  assert.match(updated, /@drawable\/varavu_launcher_foreground/);
  assert.match(updated, /@color\/varavu_launcher_background/);
  assert(!updated.includes('@drawable/splash'));
  assert.equal(applyLaunchTheme(updated), updated);
});
