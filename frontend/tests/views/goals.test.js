import { describe, it, expect, beforeEach, vi } from 'vitest';
import { renderGoals } from '../../js/views/goals.js';
import { Auth } from '../../js/utils/api.js';

function jsonResponse(data, status = 200) {
  return { status, ok: status >= 200 && status < 300, text: async () => JSON.stringify(data) };
}

describe('renderGoals', () => {
  let container;

  beforeEach(() => {
    Auth.save({ token: 't', refreshToken: 'r', userId: 'u1', email: 'a@b.com' });
    document.body.innerHTML = '';
    container = document.createElement('div');
    document.body.appendChild(container);
    global.fetch.mockReset();
  });

  it('reads goals and budgets with consistency=primary and uses h3 for empty states', async () => {
    global.fetch.mockImplementation(async () => jsonResponse([]));
    await renderGoals(container);
    const urls = global.fetch.mock.calls.map(([u]) => new URL(String(u)));
    const goalsCall = urls.find(u => u.pathname.endsWith('/query/goals'));
    const budgetsCall = urls.find(u => u.pathname.endsWith('/query/budgets'));
    expect(goalsCall?.searchParams.get('consistency')).toBe('primary');
    expect(budgetsCall?.searchParams.get('consistency')).toBe('primary');
    expect(container.querySelector('#goals-list h3')?.textContent).toBe('No savings goals');
    expect(container.querySelector('#budgets-list h3')?.textContent).toBe('No budgets set');
  });

  it('does not invent a monthly pace or dated-goal count for undated goals', async () => {
    const goals = [{
      id: 34,
      name: 'Emergency Fund',
      targetAmount: 100000,
      savedAmount: 0,
      progressPercentage: 0,
      currency: 'INR',
      deadline: null,
      completed: false,
      createdAt: '2026-12-22T00:00:00Z',
    }];
    global.fetch.mockImplementation(async url => {
      if (String(url).includes('/query/goals')) return jsonResponse(goals);
      return jsonResponse([]);
    });
    await renderGoals(container);
    const card = container.querySelector('#goal-card-34')?.textContent || '';
    expect(card).not.toContain('reach it by');
    expect(card).not.toContain('a month to reach');
    const side = container.querySelector('#goals-side')?.textContent || '';
    expect(side).not.toContain('dated goal');
    expect(side).not.toContain('Needed each month');
    expect(side).toContain('Add a target date to a goal');
  });

  it('refreshes goals from primary after creating a goal', async () => {
    let created = false;
    global.fetch.mockImplementation(async (url, opts) => {
      const u = new URL(String(url));
      if (u.pathname.endsWith('/command/goals') && opts?.method === 'POST') {
        created = true;
        return jsonResponse({ id: 35, name: 'Vacation', targetAmount: 50000, savedAmount: 0, currency: 'INR', deadline: null }, 201);
      }
      if (u.pathname.endsWith('/query/goals')) {
        return jsonResponse(created ? [{
          id: 35, name: 'Vacation', targetAmount: 50000, savedAmount: 0,
          progressPercentage: 0, currency: 'INR', deadline: null, completed: false,
          createdAt: '2026-12-22T00:00:00Z',
        }] : []);
      }
      return jsonResponse([]);
    });

    await renderGoals(container);
    container.querySelector('#add-goal-btn').click();
    document.querySelector('#g-name').value = 'Vacation';
    document.querySelector('#g-target').value = '50000';
    document.querySelector('#goal-form').requestSubmit();

    await vi.waitFor(() => expect(container.querySelector('#goal-card-35')?.textContent).toContain('Vacation'));
    const goalReads = global.fetch.mock.calls.filter(([u]) => String(u).includes('/query/goals'));
    expect(goalReads.every(([u]) => new URL(String(u)).searchParams.get('consistency') === 'primary')).toBe(true);
  });
});
