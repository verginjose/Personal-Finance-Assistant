import { showOverlay } from './overlays.js';
import { croppedFile, drawPreview, encodeCropBlob } from './receipt-crop-pixels.js';
import { createCropProcessor } from './receipt-crop-processor.js';
export { cropOutputSize } from './receipt-crop-pixels.js';

const FULL = { left: 0, top: 0, right: 1, bottom: 1 };
const MIN = .05;
// Normalized bounds, independently clamped so a crop cannot invert or collapse.
export function moveCropEdge(bounds, edge, value) {
  const next = { ...bounds };
  const n = Math.max(0, Math.min(1, Number(value)));
  if (!Number.isFinite(n)) return next;
  if (edge === 'left') next.left = Math.min(n, next.right - MIN);
  if (edge === 'right') next.right = Math.max(n, next.left + MIN);
  if (edge === 'top') next.top = Math.min(n, next.bottom - MIN);
  if (edge === 'bottom') next.bottom = Math.max(n, next.top + MIN);
  return next;
}

export async function encodeCrop(image, bounds, file) {
  const makeCanvas = (width, height) => {
    if (typeof OffscreenCanvas === 'function' && typeof OffscreenCanvas.prototype.convertToBlob === 'function')
      return new OffscreenCanvas(width, height);
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    return canvas;
  };
  return croppedFile(await encodeCropBlob(image, bounds, makeCanvas), file);
}

// Local-only preview and manually adjustable corners. No pixels
// leave the device until the caller uploads the chosen original or crop.
export function cropReceipt(file, { signal } = {}) {
  if (signal?.aborted) return Promise.resolve(null);
  if (!(file.type.startsWith('image/') || /\.(?:jpe?g|png|webp|bmp|gif|heic|heif)$/i.test(file.name))) return Promise.resolve(file);
  return new Promise(resolve => {
    // Construct elements rather than reinterpreting DOM text as markup.
    // The selected file is decoded into pixels, never assigned to an HTML URL.
    const element = (tag, attrs = {}, label = '') => {
      const node = document.createElement(tag);
      for (const [name, value] of Object.entries(attrs)) node.setAttribute(name, value);
      if (label) node.textContent = label;
      return node;
    };
    const button = (label, className = 'btn btn-secondary', attrs = {}) =>
      element('button', { type: 'button', class: className, ...attrs }, label);
    const root = element('div', { class: 'modal-overlay receipt-crop-overlay' });
    const dialog = element('section', { class: 'modal receipt-crop-modal', role: 'dialog',
      'aria-modal': 'true', 'aria-labelledby': 'receipt-crop-title' });
    const header = element('div', { class: 'modal-header' });
    const cancel = button('×', 'btn btn-icon btn-ghost', { 'aria-label': 'Close cropper', 'data-crop-cancel': '' });
    header.append(element('h2', { id: 'receipt-crop-title' }, 'Crop receipt'), cancel);
    const body = element('div', { class: 'modal-body' });
    const status = element('p', { class: 'meta', 'data-crop-status': '', role: 'status' }, 'Loading photo…');
    const stage = element('div', { class: 'receipt-crop-stage' });
    const preview = element('canvas', { role: 'img', 'aria-label': 'Receipt to crop', hidden: '' });
    const box = element('div', { class: 'receipt-crop-box', hidden: '' });
    for (const corner of ['top-left', 'top-right', 'bottom-left', 'bottom-right']) {
      box.append(button('', 'receipt-crop-handle', { 'data-corner': corner, 'aria-label': corner + ' crop handle (arrow keys to adjust)' }));
    }
    const shade = element('div', { class: 'receipt-crop-shade', 'aria-hidden': 'true', hidden: '' });
    stage.append(preview, shade, box);
    const actions = element('div', { class: 'receipt-crop-actions' });
    const original = button('Use original', 'btn btn-secondary', { 'data-original': '' });
    const apply = button('Crop & scan', 'btn btn-primary', { 'data-apply': '', disabled: '' });
    actions.append(original, apply);
    body.append(status, stage, actions);
    dialog.append(header, body);
    root.append(dialog);
    document.body.append(root);
    let bitmap = null, processor = createCropProcessor();
    let bounds = { ...FULL }, chosen = null, closed = false, busy = false;
    let drag = null, frame = null, pendingPoint = null;
    const draw = () => {
      box.style.left = bounds.left*100+'%'; box.style.top = bounds.top*100+'%';
      box.style.width = (bounds.right-bounds.left)*100+'%'; box.style.height = (bounds.bottom-bounds.top)*100+'%';
      stage.style.setProperty('--crop-left', bounds.left*100+'%');
      stage.style.setProperty('--crop-top', bounds.top*100+'%');
      stage.style.setProperty('--crop-right', bounds.right*100+'%');
      stage.style.setProperty('--crop-bottom', bounds.bottom*100+'%');
    };
    const flushDrag = () => {
      if (frame !== null) cancelAnimationFrame(frame);
      frame = null;
      const point = pendingPoint;
      pendingPoint = null;
      if (!drag || !point || closed || busy) return;
      // The preview does not move while a corner is captured. Reuse its
      // rect instead of forcing layout after every style update.
      const rect = drag.rect;
      if (!rect.width || !rect.height) return;
      bounds = moveCropEdge(bounds, drag.horizontal, (point.x-rect.left)/rect.width + drag.offsetX);
      bounds = moveCropEdge(bounds, drag.vertical, (point.y-rect.top)/rect.height + drag.offsetY);
      draw();
    };
    const updateDragRect = () => { if (drag) drag.rect = preview.getBoundingClientRect(); };
    window.addEventListener('resize', updateDragRect);
    window.addEventListener('scroll', updateDragRect, true);
    const layer = showOverlay({ root, dialog, canDismiss: () => !busy || !!processor,
      onClose: () => {
        closed = true;
        if (frame !== null) cancelAnimationFrame(frame);
        frame = pendingPoint = drag = null;
        signal?.removeEventListener('abort', abort);
        window.removeEventListener('resize', updateDragRect);
        window.removeEventListener('scroll', updateDragRect, true);
        processor?.close();
        processor = null;
        bitmap?.close();
        bitmap = null;
        root.remove();
        resolve(chosen);
      } });
    function abort() { layer.close({ restoreFocus: false }); }
    signal?.addEventListener('abort', abort, { once: true });
    cancel.onclick = () => layer.dismiss();
    original.onclick = () => { if (!busy) { chosen = file; layer.close(); } };
    const load = async () => {
      try {
        if (processor) {
          let reduced;
          try {
            reduced = await processor.load(file);
            if (closed) return;
            preview.width = reduced.width;
            preview.height = reduced.height;
            // Transfer the bounded preview directly when supported; avoid
            // another pixel copy onto a main-thread 2D canvas.
            const renderer = preview.getContext('bitmaprenderer');
            if (renderer) renderer.transferFromImageBitmap(reduced);
            else drawPreview(preview, reduced);
          } catch {
            // Older/broken WebViews may expose Worker but not worker-side
            // image decoding. Retain the previous browser implementation.
            processor?.close();
            processor = null;
          } finally {
            reduced?.close();
          }
        }
        if (closed) return;
        if (!processor) {
          const decoded = await createImageBitmap(file, { imageOrientation: 'from-image' });
          if (closed) { decoded.close(); return; }
          bitmap = decoded;
          drawPreview(preview, bitmap);
        }
        preview.hidden = box.hidden = shade.hidden = false;
        apply.disabled = false;
        status.textContent = 'Drag the corners to crop your receipt.';
        draw();
      } catch {
        if (!closed) {
          bitmap?.close();
          bitmap = null;
          status.textContent = 'This image cannot be previewed. Use the original or close and choose another file.';
        }
      }
    };
    box.addEventListener('keydown', event => {
      const corner = event.target.closest('[data-corner]')?.dataset.corner;
      if (!corner || busy) return;
      const [vertical, horizontal] = corner.split('-');
      const step = event.shiftKey ? .05 : .01;
      const delta = { ArrowLeft: [horizontal, -step], ArrowRight: [horizontal, step],
        ArrowUp: [vertical, -step], ArrowDown: [vertical, step] }[event.key];
      if (!Array.isArray(delta)) return;
      event.preventDefault();
      event.stopPropagation();
      bounds = moveCropEdge(bounds, delta[0], bounds[delta[0]] + delta[1]);
      draw();
    });
    box.addEventListener('pointerdown', event => {
      const handle = event.target.closest('[data-corner]');
      if (!handle || busy) return;
      event.preventDefault();
      if (drag) return;
      const rect = preview.getBoundingClientRect();
      if (!rect.width || !rect.height) return;
      const [vertical, horizontal] = handle.dataset.corner.split('-');
      drag = { vertical, horizontal, pointer: event.pointerId, rect,
        offsetX: bounds[horizontal] - (event.clientX-rect.left)/rect.width,
        offsetY: bounds[vertical] - (event.clientY-rect.top)/rect.height };
      handle.setPointerCapture?.(event.pointerId);
    });
    box.addEventListener('pointermove', event => {
      if (!drag || drag.pointer !== event.pointerId || busy) return;
      pendingPoint = { x: event.clientX, y: event.clientY };
      if (frame === null) frame = requestAnimationFrame(flushDrag);
    });
    for (const event of ['pointerup','pointercancel','lostpointercapture']) box.addEventListener(event, e => {
      if (drag?.pointer !== e.pointerId) return;
      if (event === 'pointerup') pendingPoint = { x: e.clientX, y: e.clientY };
      flushDrag();
      drag = null;
    });
    apply.onclick = async () => {
      if (busy || (!bitmap && !processor)) return;
      flushDrag();
      drag = null;
      if (Object.keys(FULL).every(edge => bounds[edge] === FULL[edge])) { chosen = file; layer.close(); return; }
      const cropStarted = performance.now();
      busy = true; apply.disabled = original.disabled = true;
      status.textContent = 'Preparing cropped receipt…';
      try {
        let cropped;
        if (processor) {
          // Start immediately; the worker keeps preview/scroll/input smooth
          // while copying and encoding the original pixels.
          try {
            cropped = croppedFile(await processor.crop(bounds), file);
          } catch (error) {
            if (closed) return;
            // On a worker failure (not a normal crop validation error),
            // decode locally and keep the original selected bounds.
            if (processor.isAvailable()) throw error;
            processor.close();
            processor = null;
            const decoded = await createImageBitmap(file, { imageOrientation: 'from-image' });
            if (closed) { decoded.close(); return; }
            bitmap = decoded;
          }
        }
        if (!cropped) {
          // Let older browsers show the progress state before the large copy.
          await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
          if (closed || !bitmap) return;
          cropped = await encodeCrop(bitmap, bounds, file);
        }
        if (!closed) {
          try { performance.measure('varavu.receipt.crop', { start: cropStarted, end: performance.now() }); } catch { /* optional local measurement */ }
          chosen = cropped; layer.close();
        }
      } catch (error) {
        if (!closed) status.textContent = error.message || 'Could not crop this image.';
      } finally {
        busy = false; apply.disabled = original.disabled = false;
      }
    };
    void load();
  });
}
