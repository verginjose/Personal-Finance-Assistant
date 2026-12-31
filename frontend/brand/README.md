# Varavu identity

The [web app](../README.md) and [Android app](../../mobile/README.md) share this identity. Publish web changes with the Worker and rebuild the APK for native icon changes.

The reference pairs the Tamil letter **வ** with two circular
arrows for money in (green) and money out (coral). The original dual-theme
reference is preserved byte-for-byte at `assets/varavu-logo.png`.

- Dark: midnight navy `#14213D`, green `#3FB68B`, coral `#D9826B`, cream
  `#F6F1E7`. Light: cream, forest green `#16775A`, burnt coral `#B4533C`,
  and midnight navy. These colors and the outlines were traced from the
  reference rather than generated from a font.
- `mark.mjs` defines the shared filled vector geometry, including the
  Tamil letter's counters. Dark/light SVG and raster marks, maskable icon,
  outlined wordmarks and full lockups are derived from it.
- Android launcher and splash use the dark icon. Legacy, adaptive, and
  Android 13+ monochrome variants use the symbol alone; the adaptive
  foreground is scaled inside the safe circle.
- The header and login follow Varavu's selected light/dark theme. PWA,
  favicon and Android launcher use the dark mark consistently. Both
  variants and outlined wordmarks are versioned and cached with the shell.

The actual launcher mask and monochrome tint depend on Android's launcher.
Install the signed update in place to see the new native icon.
