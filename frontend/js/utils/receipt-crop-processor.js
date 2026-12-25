// One worker is owned by one crop dialog. Terminating it releases the
// full-size source bitmap and cancels pending work even during JPEG encoding.
export function createCropProcessor() {
  if (typeof Worker !== 'function' || typeof OffscreenCanvas !== 'function' ||
      typeof OffscreenCanvas.prototype.convertToBlob !== 'function' ||
      typeof OffscreenCanvas.prototype.transferToImageBitmap !== 'function') return null;

  let worker;
  try {
    worker = new Worker(new URL('./receipt-crop-worker.js', import.meta.url), { type: 'module' });
  } catch {
    return null;
  }
  let pending = null, closed = false;
  function reject(error) {
    const current = pending;
    pending = null;
    current?.reject(error);
  }
  worker.onmessage = ({ data }) => {
    const current = pending;
    if (!current || closed) {
      data.preview?.close();
      return;
    }
    pending = null;
    if (data.type === current.expected) current.resolve(data.preview ?? data.blob);
    else {
      data.preview?.close();
      current.reject(new Error(data.message || 'Could not prepare receipt pixels.'));
    }
  };
  worker.onerror = () => {
    reject(new Error('Background image processing unavailable.'));
    close();
  };
  worker.onmessageerror = worker.onerror;

  function request(message, expected) {
    if (closed || pending) return Promise.reject(new Error('Image processing unavailable.'));
    return new Promise((resolve, reject) => {
      pending = { resolve, reject, expected };
      try { worker.postMessage(message); }
      catch (error) { pending = null; close(); reject(error); }
    });
  }
  function close() {
    if (closed) return;
    closed = true;
    worker.terminate();
    reject(new Error('Image processing canceled.'));
  }
  return {
    isAvailable: () => !closed,
    load: file => request({ type: 'load', file }, 'preview'),
    crop: bounds => request({ type: 'crop', bounds }, 'crop'),
    close,
  };
}
