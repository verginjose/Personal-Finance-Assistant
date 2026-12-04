// Each layer keeps its trigger and makes only its own dialog operable.
const layers = [];
const inerted = new Set();
const focusable = 'button, a[href], input, select, textarea, [tabindex], [contenteditable="true"]';

export function hasOpenOverlay() {
  return layers.length > 0;
}

function updateBackground() {
  for (const element of inerted) element.removeAttribute('inert');
  inerted.clear();
  const top = layers.at(-1);
  if (top) {
    const allowed = [top.root, top.backdrop].filter(Boolean);
    const visit = parent => {
      for (const child of parent.children) {
        if (allowed.includes(child)) continue;
        if (allowed.some(element => child.contains(element))) visit(child);
        else if (!child.hasAttribute('inert') && !child.matches('.toast-container, script')) {
          child.setAttribute('inert', '');
          inerted.add(child);
        }
      }
    };
    visit(document.body);
  }
  document.documentElement.classList.toggle('overlay-open', !!top);
  window.dispatchEvent(new Event('overlay-change'));
}

function controls(dialog) {
  return [...dialog.querySelectorAll(focusable)].filter(el =>
    el.tabIndex >= 0 && !el.matches(':disabled, input[type=hidden]') &&
    !el.closest('[hidden], [inert]') &&
    getComputedStyle(el).visibility !== 'hidden' &&
    (el.getClientRects().length || !document.documentElement.getClientRects().length));
}

function focusElement(element) {
  element?.focus({ preventScroll: true });
}

window.addEventListener('varavu-back', event => {
  const top = layers.at(-1);
  if (!top) return;
  event.preventDefault();
  top.dismiss();
});

document.addEventListener('keydown', event => {
  const top = layers.at(-1);
  if (!top || event.defaultPrevented || event.isComposing) return;
  if (event.key === 'Escape') {
    event.preventDefault();
    top.dismiss();
    return;
  }
  if (event.key !== 'Tab') return;
  const list = controls(top.dialog);
  const focused = list.indexOf(document.activeElement);
  if (!list.length || focused < 0 || (event.shiftKey ? focused === 0 : focused === list.length - 1)) {
    event.preventDefault();
    focusElement((event.shiftKey ? list.at(-1) : list[0]) || top.dialog);
  }
});

export function showOverlay({
  root, dialog = root, backdrop, trigger = document.activeElement,
  initialFocus, onClose, canDismiss = () => true,
}) {
  const layer = { root, dialog, backdrop, close, dismiss };
  dialog.tabIndex = -1;

  function close({ restoreFocus = true } = {}) {
    const index = layers.indexOf(layer);
    if (index < 0) return;
    const wasTop = index === layers.length - 1;
    layers.splice(index, 1);
    onClose?.();
    updateBackground();
    if (!wasTop || !restoreFocus) return;
    const fallback = layers.at(-1)?.dialog || document.querySelector('#view-root h1, #app h1');
    if (!trigger?.isConnected && fallback) fallback.tabIndex = -1;
    focusElement(trigger?.isConnected && !trigger.closest('[inert], [hidden]') ? trigger : fallback);
  }

  function dismiss() {
    if (layers.at(-1) === layer && canDismiss()) close();
  }

  layers.push(layer);
  updateBackground();
  focusElement(initialFocus?.() || controls(dialog)[0] || dialog);
  return layer;
}

export function closeOverlays() {
  while (layers.length) layers.at(-1).close({ restoreFocus: false });
}

export function destroyOverlayPickers(root) {
  root.querySelectorAll('input').forEach(input => input._flatpickr?.destroy());
  root.querySelectorAll('select').forEach(select => select.tomselect?.destroy());
}
