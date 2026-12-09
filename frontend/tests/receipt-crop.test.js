import { describe, expect, it, vi } from 'vitest';
import { moveCropEdge, suggestReceiptCrop, encodeCrop } from '../js/utils/receipt-crop.js';

function photo(width, height, brightness) {
  const pixels = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const i = (y * width + x) * 4;
    pixels[i] = pixels[i+1] = pixels[i+2] = brightness(x,y);
    pixels[i+3] = 255;
  }
  return pixels;
}

describe('receipt cropper', () => {
  it('suggests a padded receipt rectangle on a contrasting background', () => {
    const bounds = suggestReceiptCrop(photo(100, 100, (x,y) =>
      x >= 25 && x < 75 && y >= 10 && y < 90 ? 230 : 50), 100, 100);
    expect(bounds.left).toBeLessThan(.25);
    expect(bounds.right).toBeGreaterThan(.75);
    expect(bounds.top).toBeLessThan(.10);
    expect(bounds.bottom).toBeGreaterThan(.90);
    expect(bounds.left).toBeGreaterThan(.1);
  });

  it('abstains on uniform bright and dark photos and malformed data', () => {
    for (const value of [20, 245]) expect(suggestReceiptCrop(photo(100, 100, () => value), 100, 100)).toBeNull();
    expect(suggestReceiptCrop(new Uint8ClampedArray(4), 100, 100)).toBeNull();
  });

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
