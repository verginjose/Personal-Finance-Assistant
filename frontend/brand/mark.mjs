// Canonical Varavu monogram. A weighted sapphire-blue serif V
// balances two strokes at the base of a single ledger.
export const brand = Object.freeze({
  viewport: 512,
  tile: '#102653',
  lightBlue: '#BBDEFF',
  deepBlue: '#6AA8F8',
  ink: '#102653',
  radius: 112,
  left: 'M91 121 H216 V134 H196 Q183 134 187 148 L259 333 L239 385 H224 L129 151 Q122 134 106 134 H91 Z',
  right: 'M239 385 L337 145 Q341 134 329 134 H306 V121 H421 V134 H402 Q385 134 378 151 L273 385 Z',
  // The foreground is optically sized to the Android adaptive icon safe
  // circle (66 of 108 dp), rather than to its full bleed background.
  adaptiveScale: 0.70,
});

export function markSvg() {
  const { viewport, tile, radius, left, right, lightBlue, deepBlue } = brand;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${viewport}" height="${viewport}" viewBox="0 0 ${viewport} ${viewport}" role="img" aria-label="Varavu">
  <rect width="${viewport}" height="${viewport}" rx="${radius}" fill="${tile}"/>
  <path d="${left}" fill="${lightBlue}"/>
  <path d="${right}" fill="${deepBlue}"/>
</svg>
`;
}

export function maskableSvg() {
  const { viewport, tile, left, right, lightBlue, deepBlue } = brand;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${viewport}" height="${viewport}" viewBox="0 0 ${viewport} ${viewport}" role="img" aria-label="Varavu">
  <rect width="${viewport}" height="${viewport}" fill="${tile}"/>
  <g transform="translate(256 256) scale(0.9) translate(-256 -256)">
    <path d="${left}" fill="${lightBlue}"/>
    <path d="${right}" fill="${deepBlue}"/>
  </g>
</svg>
`;
}
