// Vector rendition of the user-selected Varavu logo. The ring is open at
// the top right and encloses a white rising trend arrow, as in the reference.
// Colors were taken directly from the provided artwork.
export const brand = Object.freeze({
  viewport: 512,
  tile: '#0A1633',
  blue: '#2F6BFF',
  paper: '#FFFFFF',
  caption: '#8FB4FF',
  radius: 112,
  ring: 'M292.3 98.5 A162 162 0 1 0 415.8 228.2',
  arrow: 'M182.7 305.2 L235 252.3 L273.7 287.5 L358 200.2 M298.6 200.2 H358 V259.7',
  ringWidth: 38.72,
  arrowWidth: 31.68,
  // The 181px radius stays within the adaptive icon 66/108 dp safe circle.
  adaptiveScale: 0.83,
});

export function markStrokes() {
  const { ring, arrow, blue, paper, ringWidth, arrowWidth } = brand;
  return [
    { data: ring, color: blue, width: ringWidth },
    { data: arrow, color: paper, width: arrowWidth },
  ];
}

export function svgMarkStrokes(indent = '  ') {
  return markStrokes().map(({ data, color, width }) =>
    `${indent}<path d="${data}" fill="none" stroke="${color}" stroke-width="${width}" stroke-linecap="round" stroke-linejoin="round"/>`
  ).join('\n');
}

function iconSvg(maskable) {
  const { viewport, tile, radius } = brand;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${viewport}" height="${viewport}" viewBox="0 0 ${viewport} ${viewport}" role="img" aria-label="Varavu">
  <rect width="${viewport}" height="${viewport}"${maskable ? '' : ` rx="${radius}"`} fill="${tile}"/>
${svgMarkStrokes()}
</svg>
`;
}

export const markSvg = () => iconSvg(false);
export const maskableSvg = () => iconSvg(true);
