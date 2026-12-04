import { afterEach, beforeEach, vi } from 'vitest';

global.Chart = vi.fn().mockImplementation(() => ({
  destroy: vi.fn(),
  update: vi.fn(),
}));
Chart.defaults = { color: '', borderColor: '', font: { family: '' } };

beforeEach(() => {
  if (typeof document === 'undefined') return;
  localStorage.clear();
  document.body.innerHTML = '';
  document.head.innerHTML = '';
  global.fetch = vi.fn();
  global.confirm = vi.fn(() => true);
});

afterEach(async () => {
  if (typeof document === 'undefined') return;
  const { closeOverlays } = await import('../js/utils/overlays.js');
  closeOverlays();
});
