// Canonical Varavu mark. The two ribbons meet at the base of the V: money
// flowing in and out of the same ledger. Keep the mark readable at 16px.
export const brand = Object.freeze({
  viewport: 512,
  tile: '#2B4CC9',
  paper: '#FFFFFF',
  mint: '#C0F0D8',
  ink: '#1D2B32',
  radius: 120,
  left: 'M112 138 Q108 128 122 128 H174 Q184 128 189 140 L256 306 V384 H230 Q218 384 213 372 Z',
  right: 'M256 306 L323 140 Q328 128 338 128 H390 Q404 128 400 138 L299 372 Q294 384 282 384 H256 Z',
  // The foreground is optically sized to the Android adaptive icon safe
  // circle (66 of 108 dp), rather than to its full bleed background.
  adaptiveScale: 0.76,
});

export function markSvg() {
  const { viewport, tile, radius, left, right, paper, mint } = brand;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${viewport}" height="${viewport}" viewBox="0 0 ${viewport} ${viewport}" role="img" aria-label="Varavu">
  <rect width="${viewport}" height="${viewport}" rx="${radius}" fill="${tile}"/>
  <path d="${left}" fill="${paper}"/>
  <path d="${right}" fill="${mint}"/>
</svg>
`;
}

export function maskableSvg() {
  return markSvg().replace(` rx="${brand.radius}"`, '');
}
