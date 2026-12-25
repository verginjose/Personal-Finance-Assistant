// Shared pixel operations, kept free of DOM imports so they can run in a
// dedicated worker. The original resolution is preserved up to the same
// output limits used for receipt OCR.
const MAX_CROP_PIXELS = 8_000_000;
const MAX_CROP_EDGE = 4096;
const MAX_PREVIEW_EDGE = 1200;

export function cropOutputSize(width, height) {
  const scale = Math.min(1, MAX_CROP_EDGE / Math.max(width, height), Math.sqrt(MAX_CROP_PIXELS / (width * height)));
  return { width: Math.max(1, Math.floor(width * scale)), height: Math.max(1, Math.floor(height * scale)) };
}

export function previewOutputSize(width, height) {
  const scale = Math.min(1, MAX_PREVIEW_EDGE / Math.max(width, height));
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
}

export function drawPreview(canvas, bitmap) {
  const size = previewOutputSize(bitmap.width, bitmap.height);
  canvas.width = size.width;
  canvas.height = size.height;
  const context = canvas.getContext('2d', { alpha: false });
  if (!context) throw new Error('Image preview unavailable');
  context.fillStyle = '#fff';
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
}

export async function encodeCropBlob(image, bounds, createCanvas) {
  const sourceWidth = image.naturalWidth ?? image.width;
  const sourceHeight = image.naturalHeight ?? image.height;
  const x = Math.floor(bounds.left * sourceWidth), y = Math.floor(bounds.top * sourceHeight);
  const width = Math.max(1, Math.ceil(bounds.right * sourceWidth) - x);
  const height = Math.max(1, Math.ceil(bounds.bottom * sourceHeight) - y);
  const output = cropOutputSize(width, height);
  const canvas = createCanvas(output.width, output.height);
  try {
    const ctx = canvas.getContext('2d', { alpha: false });
    if (!ctx) throw new Error('Image editing is unavailable.');
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(image, x, y, width, height, 0, 0, canvas.width, canvas.height);
    const blob = typeof canvas.convertToBlob === 'function'
      ? await canvas.convertToBlob({ type: 'image/jpeg', quality: .93 })
      : await new Promise(resolve => canvas.toBlob(resolve, 'image/jpeg', .93));
    if (!blob || blob.size > 10 * 1024 * 1024) throw new Error('Could not create a crop under 10 MB. Choose a smaller area or use the original.');
    return blob;
  } finally {
    // Free the potentially multi-megabyte backing store even on draw errors.
    canvas.width = canvas.height = 1;
  }
}

export function croppedFile(blob, file) {
  return new File([blob], file.name.replace(/\.[^.]+$/, '') + '-cropped.jpg', { type: 'image/jpeg' });
}
