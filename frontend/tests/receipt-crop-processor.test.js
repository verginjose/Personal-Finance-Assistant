import { afterEach, describe, expect, it, vi } from 'vitest';
import { createCropProcessor } from '../js/utils/receipt-crop-processor.js';

describe('background receipt processor', () => {
  let worker;
  function install() {
    class FakeWorker {
      constructor(url, options) {
        worker = this;
        this.url = url;
        this.options = options;
        this.postMessage = vi.fn();
        this.terminate = vi.fn();
      }
    }
    class FakeCanvas {
      convertToBlob() {}
      transferToImageBitmap() {}
    }
    vi.stubGlobal('Worker', FakeWorker);
    vi.stubGlobal('OffscreenCanvas', FakeCanvas);
  }
  afterEach(() => vi.unstubAllGlobals());

  it('uses a same-origin module worker and sends only local data', async () => {
    install();
    const processor = createCropProcessor();
    expect(worker.url.pathname).toMatch(/\/receipt-crop-worker\.js$/);
    expect(worker.options).toEqual({type:'module'});
    const file = new File(['photo'], 'receipt.jpg', {type:'image/jpeg'});
    const loaded = processor.load(file);
    expect(worker.postMessage).toHaveBeenCalledWith({type:'load',file});
    const preview = {width:600,height:1200,close:vi.fn()};
    worker.onmessage({data:{type:'preview',preview}});
    expect(await loaded).toBe(preview);
    const bounds = {left:.1,top:.2,right:1,bottom:1};
    const crop = processor.crop(bounds);
    expect(worker.postMessage).toHaveBeenLastCalledWith({type:'crop',bounds});
    const blob = new Blob(['cropped'], {type:'image/jpeg'});
    worker.onmessage({data:{type:'crop',blob}});
    expect(await crop).toBe(blob);
    processor.close();
    expect(worker.terminate).toHaveBeenCalledTimes(1);
  });

  it('terminates outstanding work on cancel and closes a late preview', async () => {
    install();
    const processor = createCropProcessor();
    const load = processor.load(new File(['photo'], 'receipt.jpg'));
    processor.close();
    await expect(load).rejects.toThrow('canceled');
    const preview = {close:vi.fn()};
    worker.onmessage({data:{type:'preview',preview}});
    expect(preview.close).toHaveBeenCalledOnce();
    expect(processor.isAvailable()).toBe(false);
    expect(worker.terminate).toHaveBeenCalledOnce();
  });

  it('exposes a worker crash so the cropper can fall back', async () => {
    install();
    const processor = createCropProcessor();
    const crop = processor.crop({left:0,top:0,right:1,bottom:1});
    worker.onerror();
    await expect(crop).rejects.toThrow('unavailable');
    expect(processor.isAvailable()).toBe(false);
    expect(worker.terminate).toHaveBeenCalledOnce();
  });

  it('keeps normal crop errors retryable', async () => {
    install();
    const processor = createCropProcessor();
    const crop = processor.crop({left:0,top:0,right:1,bottom:1});
    worker.onmessage({data:{type:'error',message:'Crop too large'}});
    await expect(crop).rejects.toThrow('Crop too large');
    expect(processor.isAvailable()).toBe(true);
    processor.close();
  });

  it('returns no processor when the worker canvas is unsupported', () => {
    install();
    vi.stubGlobal('OffscreenCanvas', class {});
    expect(createCropProcessor()).toBeNull();
  });
});
