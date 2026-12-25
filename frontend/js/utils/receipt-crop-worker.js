// Local receipt pixels never cross the network. Keep the large decoded bitmap
// and the output canvas off the UI thread; transfer only a bounded preview.
import { drawPreview, encodeCropBlob } from './receipt-crop-pixels.js';

let bitmap;
self.onmessage = async ({ data }) => {
  try {
    if (data.type === 'load') {
      bitmap?.close();
      bitmap = await createImageBitmap(data.file, { imageOrientation: 'from-image' });
      const canvas = new OffscreenCanvas(1, 1);
      drawPreview(canvas, bitmap);
      const preview = canvas.transferToImageBitmap();
      self.postMessage({ type: 'preview', preview }, [preview]);
      canvas.width = canvas.height = 1;
    } else if (data.type === 'crop' && bitmap) {
      const blob = await encodeCropBlob(bitmap, data.bounds, (width, height) => new OffscreenCanvas(width, height));
      self.postMessage({ type: 'crop', blob });
    }
  } catch (error) {
    if (data.type === 'load') {
      bitmap?.close();
      bitmap = null;
    }
    self.postMessage({ type: 'error', message: error?.message || 'Could not prepare receipt pixels.' });
  }
};
