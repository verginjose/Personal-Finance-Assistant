import assert from 'node:assert/strict';
import { test } from 'node:test';
import { brand } from '../frontend/brand/mark.mjs';
import { applyLauncherManifest, applyLaunchTheme, brandResources } from './brand-resources.mjs';

test('every launcher API level has the same growth-arrow symbol, with a themed icon on Android 13+', () => {
  const files = brandResources();
  for (const name of ['varavu_launcher', 'varavu_launcher_round']) {
    assert(files[`mipmap-anydpi/${name}.xml`].includes(brand.ring));
    assert(files[`mipmap-anydpi/${name}.xml`].includes(brand.arrow));
    assert(files[`mipmap-anydpi-v26/${name}.xml`].includes('@drawable/varavu_launcher_foreground'));
    assert(!files[`mipmap-anydpi-v26/${name}.xml`].includes('<monochrome'));
    assert(files[`mipmap-anydpi-v33/${name}.xml`].includes('@drawable/varavu_launcher_monochrome'));
  }
  assert(files['values/varavu_brand.xml'].includes(brand.tile));
  assert(files['drawable/varavu_launcher_foreground.xml'].includes(brand.blue));
  assert(files['drawable/varavu_launcher_foreground.xml'].includes(brand.ring));
  assert(files['drawable/varavu_launcher_foreground.xml'].includes(brand.paper));
  assert(files['drawable/varavu_launcher_foreground.xml'].includes('android:strokeLineCap="round"'));
  assert(!files['drawable/varavu_launcher_monochrome.xml'].includes(brand.blue));
  assert(files['drawable/varavu_launcher_monochrome.xml'].includes(brand.arrow));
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
