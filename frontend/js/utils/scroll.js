/**
 * Footer state for an infinite-scroll sentinel.
 *
 * With IntersectionObserver the list loads by itself; older WebViews get a
 * "Load more" button instead so the list can never dead-end after one page.
 */
export function renderScrollFooter(sentinel, { page, totalPages, loadNext, loading = false }) {
  if (!sentinel) return;
  if (totalPages <= 1) { sentinel.replaceChildren(); return; }
  if (loading) { sentinel.textContent = 'Loading more…'; return; }
  if (page >= totalPages - 1) { sentinel.textContent = 'You have reached the end'; return; }
  sentinel.replaceChildren();
  if (typeof IntersectionObserver !== 'function') {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'btn btn-ghost btn-sm scroll-load-more';
    button.textContent = 'Load more';
    button.onclick = loadNext;
    sentinel.append(button);
  }
}
