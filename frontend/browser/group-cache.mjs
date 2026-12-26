import assert from 'node:assert/strict';
import { createWebGroups } from '../js/utils/offline/web-groups.js';

let state;
const groups = createWebGroups({
  store: async (_, domain, apply) => {
    if (!apply) return state;
    state = apply(state).state;
  },
});
const path = '/query/groups/5/expenses';
const page = (number, totalPages = 2) => ({
  path, key: path + '?page=' + number, params: { page: number },
  value: { content: [{ id: number + 1 }], totalPages },
});
await groups.acceptDownload('owner', [page(0), page(1)], 1);
assert.equal(Object.keys(state.pages).length, 2);
await groups.acceptDownload('owner', [page(0, 1)], 2);
assert.deepEqual(Object.keys(state.pages), [page(0).key]);
for (const records of [
  [{ path: '/query/groups/5', denied: true }, page(1)],
  [page(0), { path: '/query/groups/5', denied: true }],
  [{ path: '/query/groups', value: [] }, page(0)],
]) {
  await groups.acceptDownload('owner', records, 3);
  assert.deepEqual(state.pages, {});
  await assert.rejects(groups.read('owner', 5, page(0).key, {}, async () => {
    throw Object.assign(new Error('Offline'), { transient: true });
  }, async () => page(0).value, true), { code: 'OFFLINE_CACHE_MISS' });
}
console.log('Group cache regression tests passed');
