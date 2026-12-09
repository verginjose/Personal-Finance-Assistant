import { showOverlay } from './overlays.js';

const FULL = { left: 0, top: 0, right: 1, bottom: 1 };
const MIN = .05;
const MAX_CROP_PIXELS = 8_000_000;
const MAX_CROP_EDGE = 4096;

export function cropOutputSize(width, height) {
  const scale = Math.min(1, MAX_CROP_EDGE / Math.max(width, height), Math.sqrt(MAX_CROP_PIXELS / (width * height)));
  return { width: Math.max(1, Math.floor(width * scale)), height: Math.max(1, Math.floor(height * scale)) };
}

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
  const sourceWidth = image.naturalWidth ?? image.width;
  const sourceHeight = image.naturalHeight ?? image.height;
  const x = Math.floor(bounds.left * sourceWidth), y = Math.floor(bounds.top * sourceHeight);
  const width = Math.max(1, Math.ceil(bounds.right * sourceWidth) - x);
  const height = Math.max(1, Math.ceil(bounds.bottom * sourceHeight) - y);
  const output = cropOutputSize(width, height);
  // Offscreen encoding avoids allocating a DOM-backed drawing surface when
  // supported. Older WebViews keep the normal asynchronous canvas encoder.
  const canvas = typeof OffscreenCanvas === 'function' && typeof OffscreenCanvas.prototype.convertToBlob === 'function'
    ? new OffscreenCanvas(output.width, output.height) : document.createElement('canvas');
  canvas.width = output.width;
  canvas.height = output.height;
  const ctx = canvas.getContext('2d', { alpha: false });
  if (!ctx) throw new Error('Image editing is unavailable.');
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(image, x, y, width, height, 0, 0, canvas.width, canvas.height);
  let blob;
  try {
    blob = typeof canvas.convertToBlob === 'function'
      ? await canvas.convertToBlob({ type: 'image/jpeg', quality: .93 })
      : await new Promise(resolve => canvas.toBlob(resolve, 'image/jpeg', .93));
  } finally {
    // Release the potentially multi-megabyte backing store immediately.
    canvas.width = canvas.height = 1;
  }
  if (!blob || blob.size > 10 * 1024 * 1024) throw new Error('Could not create a crop under 10 MB. Choose a smaller area or use the original.');
  return new File([blob], file.name.replace(/\.[^.]+$/, '') + '-cropped.jpg', { type: 'image/jpeg' });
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
    let bitmap = null;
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
      const rect = preview.getBoundingClientRect();
      if (!rect.width || !rect.height) return;
      bounds = moveCropEdge(bounds, drag.horizontal, (point.x-rect.left)/rect.width + drag.offsetX);
      bounds = moveCropEdge(bounds, drag.vertical, (point.y-rect.top)/rect.height + drag.offsetY);
      draw();
    };
    const layer = showOverlay({ root, dialog, canDismiss: () => !busy,
      onClose: () => {
        closed = true;
        if (frame !== null) cancelAnimationFrame(frame);
        frame = pendingPoint = drag = null;
        signal?.removeEventListener('abort', abort);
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
        const decoded = await createImageBitmap(file, { imageOrientation: 'from-image' });
        if (closed) { decoded.close(); return; }
        bitmap = decoded;
        const scale = Math.min(1, 1200 / Math.max(bitmap.width, bitmap.height));
        preview.width = Math.max(1, Math.round(bitmap.width * scale));
        preview.height = Math.max(1, Math.round(bitmap.height * scale));
        const context = preview.getContext('2d');
        if (!context) throw new Error('Image preview unavailable');
        context.fillStyle = '#fff';
        context.fillRect(0, 0, preview.width, preview.height);
        context.drawImage(bitmap, 0, 0, preview.width, preview.height);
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
      drag = { vertical, horizontal, pointer: event.pointerId,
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
      if (busy || !bitmap) return;
      flushDrag();
      drag = null;
      if (Object.keys(FULL).every(edge => bounds[edge] === FULL[edge])) { chosen = file; layer.close(); return; }
      busy = true; apply.disabled = original.disabled = true;
      status.textContent = 'Preparing cropped receipt…';
      try {
        // Let the browser paint the progress state before the large pixel copy.
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        if (closed || !bitmap) return;
        const cropped = await encodeCrop(bitmap, bounds, file);
        if (!closed) { chosen = cropped; layer.close(); }
      } catch (error) {
        if (!closed) status.textContent = error.message || 'Could not crop this image.';
      } finally {
        busy = false; apply.disabled = original.disabled = false;
      }
    };
    void load();
  });
}
