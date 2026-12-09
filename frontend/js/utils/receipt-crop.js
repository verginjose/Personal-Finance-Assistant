import { showOverlay } from './overlays.js';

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

// Conservative bright-paper detection on a tiny grayscale thumbnail. It is a
// suggestion, not an OCR result. Low contrast, white backgrounds and tiny
// candidates intentionally fall back to the full image.
export function suggestReceiptCrop(data, width, height) {
  if (width < 16 || height < 16 || data.length !== width * height * 4) return null;
  const gray = new Uint8Array(width * height);
  const border = [];
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const i = y * width + x, p = i * 4;
    const value = Math.round(.299 * data[p] + .587 * data[p+1] + .114 * data[p+2]);
    gray[i] = value;
    if (x < 2 || x >= width - 2 || y < 2 || y >= height - 2) border.push(value);
  }
  border.sort((a, b) => a - b);
  const background = border[Math.floor(border.length * .75)];
  const threshold = Math.max(145, background + 32);
  if (threshold > 235) return null;
  const rows = new Uint32Array(height), cols = new Uint32Array(width);
  let bright = 0;
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    if (gray[y * width + x] >= threshold) { rows[y]++; cols[x]++; bright++; }
  }
  if (bright < width * height * .10 || bright > width * height * .88) return null;
  const span = (counts, minimum) => {
    let first = -1, last = -1;
    for (let i = 0; i < counts.length; i++) {
      if (counts[i] >= minimum) { if (first < 0) first = i; last = i; }
    }
    return [first, last];
  };
  const [x0, x1] = span(cols, height * .12);
  const [y0, y1] = span(rows, width * .12);
  if (x0 < 0 || y0 < 0 || x1-x0 < width*.20 || y1-y0 < height*.20) return null;
  const area = (x1-x0+1)*(y1-y0+1);
  if (bright / area < .55 || area > width * height * .90) return null;
  const padX = Math.max(2, Math.ceil(width * .025)), padY = Math.max(2, Math.ceil(height * .025));
  return {
    left: Math.max(0, x0-padX)/width, top: Math.max(0, y0-padY)/height,
    right: Math.min(width, x1+1+padX)/width, bottom: Math.min(height, y1+1+padY)/height,
  };
}

function detect(image) {
  const scale = Math.min(1, 256 / Math.max(image.naturalWidth, image.naturalHeight));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
  canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return null;
  ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
  return suggestReceiptCrop(ctx.getImageData(0, 0, canvas.width, canvas.height).data, canvas.width, canvas.height);
}

export async function encodeCrop(image, bounds, file) {
  const x = Math.floor(bounds.left * image.naturalWidth), y = Math.floor(bounds.top * image.naturalHeight);
  const width = Math.max(1, Math.ceil(bounds.right * image.naturalWidth) - x);
  const height = Math.max(1, Math.ceil(bounds.bottom * image.naturalHeight) - y);
  const scale = Math.min(1, 4096 / Math.max(width, height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(width * scale));
  canvas.height = Math.max(1, Math.round(height * scale));
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Image editing is unavailable.');
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(image, x, y, width, height, 0, 0, canvas.width, canvas.height);
  const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/jpeg', .93));
  if (!blob || blob.size > 10 * 1024 * 1024) throw new Error('Could not create a crop under 10 MB. Choose a smaller area or use the original.');
  return new File([blob], file.name.replace(/\.[^.]+$/, '') + '-cropped.jpg', { type: 'image/jpeg' });
}

// Local-only preview, editable corners and accessible edge sliders. No pixels
// leave the device until the caller uploads the chosen original or crop.
export function cropReceipt(file, { signal } = {}) {
  if (signal?.aborted) return Promise.resolve(null);
  if (!(file.type.startsWith('image/') || /\.(?:jpe?g|png|webp|bmp|gif|heic|heif)$/i.test(file.name))) return Promise.resolve(file);
  return new Promise(resolve => {
    let url;
    try { url = URL.createObjectURL(file); } catch { resolve(file); return; }
    const root = document.createElement('div');
    root.className = 'modal-overlay receipt-crop-overlay';
    root.innerHTML = '<section class="modal receipt-crop-modal" role="dialog" aria-modal="true" aria-labelledby="receipt-crop-title">' +
      '<div class="modal-header"><h2 id="receipt-crop-title">Crop receipt</h2><button type="button" class="btn btn-icon btn-ghost" data-crop-cancel aria-label="Close cropper">×</button></div>' +
      '<div class="modal-body"><p class="meta" data-crop-status role="status">Loading photo…</p>' +
      '<div class="receipt-crop-stage"><img alt="Receipt to crop"><div class="receipt-crop-box" hidden>' +
      ['top-left','top-right','bottom-left','bottom-right'].map(c => '<button type="button" tabindex="-1" class="receipt-crop-handle" data-corner="'+c+'" aria-label="'+c+' crop handle"></button>').join('') +
      '</div></div><div class="receipt-crop-controls" hidden>' +
      ['left','top','right','bottom'].map(edge => '<label>'+edge[0].toUpperCase()+edge.slice(1)+'<input type="range" min="0" max="100" step="1" data-edge="'+edge+'" aria-label="'+edge+' crop edge"></label>').join('') +
      '</div><div class="receipt-crop-actions"><button type="button" class="btn btn-secondary" data-auto disabled>Auto detect</button><button type="button" class="btn btn-secondary" data-reset disabled>Reset</button>' +
      '<button type="button" class="btn btn-secondary" data-original>Use original</button><button type="button" class="btn btn-primary" data-apply disabled>Crop &amp; scan</button></div></div></section>';
    document.body.append(root);
    const image = root.querySelector('img'), box = root.querySelector('.receipt-crop-box');
    const controls = root.querySelector('.receipt-crop-controls'), status = root.querySelector('[data-crop-status]');
    const apply = root.querySelector('[data-apply]'), auto = root.querySelector('[data-auto]'), reset = root.querySelector('[data-reset]');
    const original = root.querySelector('[data-original]');
    let bounds = { ...FULL }, suggestion = null, chosen = null, closed = false, busy = false;
    let drag = null;
    const draw = () => {
      box.style.left = bounds.left*100+'%'; box.style.top = bounds.top*100+'%';
      box.style.width = (bounds.right-bounds.left)*100+'%'; box.style.height = (bounds.bottom-bounds.top)*100+'%';
      for (const input of controls.querySelectorAll('[data-edge]')) input.value = Math.round(bounds[input.dataset.edge]*100);
    };
    const layer = showOverlay({ root, dialog: root.querySelector('.modal'), canDismiss: () => !busy,
      onClose: () => {
        closed = true;
        signal?.removeEventListener('abort', abort);
        image.onload = image.onerror = null;
        URL.revokeObjectURL(url);
        root.remove();
        resolve(chosen);
      } });
    function abort() { layer.close({ restoreFocus: false }); }
    signal?.addEventListener('abort', abort, { once: true });
    root.querySelector('[data-crop-cancel]').onclick = () => layer.dismiss();
    original.onclick = () => { if (!busy) { chosen = file; layer.close(); } };
    auto.onclick = () => {
      bounds = suggestion ? { ...suggestion } : { ...FULL };
      status.textContent = suggestion ? 'Suggested crop. Check that every line is inside the frame.' : 'No reliable edges found. Adjust manually or use the original.';
      draw();
    };
    reset.onclick = () => { bounds = { ...FULL }; draw(); status.textContent = 'Full image selected. Drag corners or adjust the edge sliders.'; };
    image.onload = () => {
      if (closed) return;
      try { suggestion = detect(image); } catch { suggestion = null; }
      box.hidden = controls.hidden = false;
      apply.disabled = auto.disabled = reset.disabled = false;
      auto.click();
    };
    image.onerror = () => { status.textContent = 'This image cannot be previewed. Use the original or close and choose another file.'; };
    for (const input of controls.querySelectorAll('[data-edge]')) input.oninput = () => {
      if (busy) return;
      bounds = moveCropEdge(bounds, input.dataset.edge, Number(input.value)/100); draw();
    };
    box.addEventListener('pointerdown', event => {
      const handle = event.target.closest('[data-corner]');
      if (!handle || busy) return;
      event.preventDefault();
      drag = { corner: handle.dataset.corner, pointer: event.pointerId };
      handle.setPointerCapture?.(event.pointerId);
    });
    box.addEventListener('pointermove', event => {
      if (!drag || drag.pointer !== event.pointerId) return;
      const rect = image.getBoundingClientRect();
      if (!rect.width || !rect.height) return;
      const [vertical, horizontal] = drag.corner.split('-');
      bounds = moveCropEdge(bounds, horizontal, (event.clientX-rect.left)/rect.width);
      bounds = moveCropEdge(bounds, vertical, (event.clientY-rect.top)/rect.height); draw();
    });
    for (const event of ['pointerup','pointercancel','lostpointercapture']) box.addEventListener(event, () => { drag = null; });
    apply.onclick = async () => {
      if (busy) return;
      if (Object.keys(FULL).every(edge => bounds[edge] === FULL[edge])) { chosen = file; layer.close(); return; }
      busy = true; apply.disabled = original.disabled = auto.disabled = reset.disabled = true;
      try {
        const cropped = await encodeCrop(image, bounds, file);
        if (!closed) { chosen = cropped; layer.close(); }
      } catch (error) {
        if (!closed) status.textContent = error.message || 'Could not crop this image.';
      } finally {
        busy = false; apply.disabled = original.disabled = auto.disabled = reset.disabled = false;
      }
    };
    image.src = url;
  });
}
