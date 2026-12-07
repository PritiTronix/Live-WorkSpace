import assert from 'node:assert/strict';
import {
  DEFAULT_TOAST_DURATIONS,
  MAX_VISIBLE_TOASTS,
  enqueueToastItem,
  dismissToastItem,
  formatToastApiError,
  normalizeToastVariant,
} from '../../frontend/src/utils/toastQueue.js';
import {
  COLLECTION_STATES,
  resolveCollectionViewState,
  shouldRenderEmptyAction,
} from '../../frontend/src/utils/emptyStateResolver.js';
import { resolveThemeMode } from '../../frontend/src/utils/themeResolution.js';

// 1. Toast lifecycle, variants & stacking
{
  let queue = [];
  const r1 = enqueueToastItem(queue, { variant: 'success', message: 'Saved profile' }, 1000);
  queue = r1.list;
  assert.equal(queue.length, 1);
  assert.equal(queue[0].variant, 'success');
  assert.equal(queue[0].duration, DEFAULT_TOAST_DURATIONS.success);
  assert.equal(r1.deduplicated, false);

  // Stack caps at MAX_VISIBLE_TOASTS (4)
  for (let i = 1; i <= 5; i += 1) {
    queue = enqueueToastItem(queue, { variant: 'info', message: `Notice ${i}` }, 1000 + i).list;
  }
  assert.equal(queue.length, MAX_VISIBLE_TOASTS);
  assert.equal(queue[queue.length - 1].message, 'Notice 5');

  // Dismiss removes target toast cleanly
  const targetId = queue[0].id;
  queue = dismissToastItem(queue, targetId);
  assert.equal(queue.length, MAX_VISIBLE_TOASTS - 1);
  assert.ok(!queue.some((t) => t.id === targetId));

  // Unknown variant normalizes to info
  assert.equal(normalizeToastVariant('unknown'), 'info');
}

// 2. Duplicate prevention (both implicit variant+message and explicit dedupeKey)
{
  let queue = [];
  const first = enqueueToastItem(queue, { variant: 'error', message: 'Network unavailable' }, 1000);
  queue = first.list;
  const dup = enqueueToastItem(queue, { variant: 'error', message: 'Network unavailable' }, 1200);
  queue = dup.list;
  assert.equal(dup.deduplicated, true);
  assert.equal(dup.id, first.id);
  assert.equal(queue.length, 1);

  const keyed1 = enqueueToastItem(
    queue,
    { variant: 'success', message: 'Task 1 created', dedupeKey: 'task-1' },
    1500
  );
  queue = keyed1.list;
  const keyed2 = enqueueToastItem(
    queue,
    { variant: 'success', message: 'Task 1 updated', dedupeKey: 'task-1' },
    1600
  );
  queue = keyed2.list;
  assert.equal(keyed2.deduplicated, true);
  assert.equal(keyed2.id, keyed1.id);
  assert.equal(queue.length, 2);
}

// 3. API error sanitization (never leaks SQL/tracebacks/HTML)
{
  assert.equal(
    formatToastApiError({ response: { data: { detail: 'Validation failed on title.' } } }),
    'Validation failed on title.'
  );
  assert.equal(
    formatToastApiError({
      response: { data: { detail: [{ msg: 'Field required' }, { msg: 'Invalid format' }] } },
    }),
    'Field required Invalid format'
  );
  assert.equal(
    formatToastApiError(
      { response: { data: { detail: 'Traceback (most recent call last): sqlalchemy.exc.OperationalError' } } },
      'Unable to save record.'
    ),
    'Unable to save record.'
  );
  assert.equal(
    formatToastApiError({ message: '<!DOCTYPE html><html>502 Bad Gateway</html>' }, 'Server error.'),
    'Server error.'
  );
}

// 4. Empty-state selection & error/loading/RBAC precedence
{
  // Never show empty state while loading, forbidden, or errored
  assert.equal(
    resolveCollectionViewState({ loading: true, items: [] }),
    COLLECTION_STATES.LOADING
  );
  assert.equal(
    resolveCollectionViewState({ loading: false, isForbidden: true, items: [] }),
    COLLECTION_STATES.FORBIDDEN
  );
  assert.equal(
    resolveCollectionViewState({ loading: false, error: '500 Internal Error', items: [] }),
    COLLECTION_STATES.ERROR
  );

  // Distinguish search vs filtered vs genuinely empty vs ready
  assert.equal(
    resolveCollectionViewState({ items: [], searchQuery: 'kafka', hasActiveFilters: true }),
    COLLECTION_STATES.EMPTY_SEARCH
  );
  assert.equal(
    resolveCollectionViewState({ items: [], searchQuery: '   ', hasActiveFilters: true }),
    COLLECTION_STATES.EMPTY_FILTERED
  );
  assert.equal(
    resolveCollectionViewState({ items: [], searchQuery: '', hasActiveFilters: false }),
    COLLECTION_STATES.EMPTY_DATA
  );
  assert.equal(
    resolveCollectionViewState({ items: [{ id: '1' }] }),
    COLLECTION_STATES.READY
  );
}

// 5. Permission-aware actions
{
  const createAction = { label: 'Create Project', onClick: () => {} };
  assert.equal(shouldRenderEmptyAction({ canPerformAction: false, action: createAction }), false);
  assert.equal(shouldRenderEmptyAction({ canPerformAction: true, action: createAction }), true);
  assert.equal(shouldRenderEmptyAction({ canPerformAction: true, action: null }), false);
}

// 6. Theme compatibility sanity
{
  assert.equal(resolveThemeMode('light', false), 'light');
  assert.equal(resolveThemeMode('dark', false), 'dark');
  assert.equal(resolveThemeMode('system', true), 'dark');
}

console.log('Batch 7 toast & empty-state tests passed.');
