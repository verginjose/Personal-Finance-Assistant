import { describe, expect, it, vi } from 'vitest';
import { moveCropEdge, encodeCrop, cropReceipt } from '../js/utils/receipt-crop.js';

describe('receipt cropper', () => {
  it('clamps manual edges and prevents an inverted crop', () => {
    const bounds = { left: .2, top: .1, right: .8, bottom: .9 };
    expect(moveCropEdge(bounds, 'left', 2).left).toBeCloseTo(.75);
    expect(moveCropEdge(bounds, 'right', -1).right).toBeCloseTo(.25);
    expect(moveCropEdge(bounds, 'top', 2).top).toBeCloseTo(.85);
    expect(moveCropEdge(bounds, 'bottom', -1).bottom).toBeCloseTo(.15);
    expect(moveCropEdge(bounds, 'left', NaN)).toEqual(bounds);
    expect(bounds.left).toBe(.2);
  });

  it('encodes only the selected source pixels as a new JPEG file', async () => {
    const drawImage = vi.fn();
    const context = { fillRect: vi.fn(), drawImage };
    const getContext = vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(context);
    const toBlob = vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation(callback =>
      callback(new Blob(['crop'], { type: 'image/jpeg' })));
    try {
      const image = { naturalWidth: 1000, naturalHeight: 2000 };
      const source = new File(['source'], 'receipt.png', { type: 'image/png' });
      const result = await encodeCrop(image, { left: .1, top: .2, right: .9, bottom: .8 }, source);
      expect(drawImage).toHaveBeenCalledWith(image, 100, 400, 800, 1200, 0, 0, 800, 1200);
      expect(result.name).toBe('receipt-cropped.jpg');
      expect(result.type).toBe('image/jpeg');
      expect(source.name).toBe('receipt.png');
    } finally { getContext.mockRestore(); toBlob.mockRestore(); }
  });
});

describe('safe receipt preview', () => {
  it('decodes local pixels without an HTML image URL and releases the bitmap', async () => {
    const bitmap = { width: 100, height: 100, close: vi.fn() };
    const decode = vi.fn().mockResolvedValue(bitmap);
    vi.stubGlobal('createImageBitmap', decode);
    const drawImage = vi.fn();
    const getContext = vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
      fillRect: vi.fn(), drawImage,
    });
    const source = new File(['source'], '<img src=x onerror=alert(1)>.png', { type: 'image/png' });
    try {
      const result = cropReceipt(source);
      await vi.waitFor(() => expect(document.querySelector('[data-apply]').disabled).toBe(false));
      const root = document.querySelector('.receipt-crop-overlay');
      expect(root.querySelector('img, script, [src]')).toBeNull();
      expect(root.querySelector('canvas').hidden).toBe(false);
      expect(root.querySelector('[data-auto], [data-reset], input[type=range]')).toBeNull();
      expect([...root.querySelectorAll('.receipt-crop-actions button')].map(b => b.textContent)).toEqual(['Use original', 'Crop & scan']);
      const box = root.querySelector('.receipt-crop-box');
      expect(box.style.width).toBe('100%');
      expect(box.style.height).toBe('100%');
      const corner = box.querySelector('[data-corner="top-left"]');
      corner.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }));
      expect(box.style.left).toBe('1%');
      corner.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', shiftKey: true, bubbles: true, cancelable: true }));
      expect(box.style.top).toBe('5%');
      expect(decode).toHaveBeenCalledWith(source, { imageOrientation: 'from-image' });
      expect(drawImage).toHaveBeenCalledWith(bitmap, 0, 0, 100, 100);
      root.querySelector('[data-original]').click();
      expect(await result).toBe(source);
      expect(bitmap.close).toHaveBeenCalledTimes(1);
      expect(root.isConnected).toBe(false);
    } finally {
      document.querySelector('[data-crop-cancel]')?.click();
      getContext.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it('releases a late-decoded bitmap when the cropper has been canceled', async () => {
    let finish;
    vi.stubGlobal('createImageBitmap', vi.fn(() => new Promise(resolve => { finish = resolve; })));
    const bitmap = { width: 100, height: 100, close: vi.fn() };
    try {
      const result = cropReceipt(new File(['source'], 'receipt.png', { type: 'image/png' }));
      document.querySelector('[data-crop-cancel]').click();
      expect(await result).toBeNull();
      finish(bitmap);
      await vi.waitFor(() => expect(bitmap.close).toHaveBeenCalledTimes(1));
      expect(document.querySelector('.receipt-crop-overlay')).toBeNull();
    } finally { vi.unstubAllGlobals(); }
  });
});
