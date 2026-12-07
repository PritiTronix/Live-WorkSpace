import assert from 'node:assert/strict';
import { calculateProfileCompletion } from '../../frontend/src/utils/profileCompletion.js';
import {
  normalizeAppearancePreferences,
  resolveThemeMode,
  resolveSidebarCollapsed,
  DEFAULT_APPEARANCE_PREFERENCES,
} from '../../frontend/src/utils/themeResolution.js';

// 1. Profile completion calculation (real fields, never hardcoded)
{
  const empty = calculateProfileCompletion({});
  assert.equal(empty.completedCount, 0);
  assert.equal(empty.totalCount, 7);
  assert.equal(empty.percentage, 0);

  const partial = calculateProfileCompletion({
    full_name: 'Maya Shah',
    title: 'SRE Lead',
    bio: 'Incident commander',
  });
  assert.equal(partial.completedCount, 3);
  assert.equal(partial.percentage, Math.round((3 / 7) * 100));
  assert.ok(partial.missingFields.some((f) => f.key === 'avatar_url'));

  const withPendingPhoto = calculateProfileCompletion(
    {
      full_name: 'Maya Shah',
      display_name: 'Maya',
      title: 'SRE Lead',
      department: 'Operations',
      phone: '+14155552671',
      bio: 'Incident commander',
      avatar_url: '',
    },
    { hasPendingAvatarFile: true, avatarRemoved: false }
  );
  assert.equal(withPendingPhoto.completedCount, 7);
  assert.equal(withPendingPhoto.percentage, 100);

  const withRemovedPhoto = calculateProfileCompletion(
    {
      full_name: 'Maya Shah',
      display_name: 'Maya',
      title: 'SRE Lead',
      department: 'Operations',
      phone: '+14155552671',
      bio: 'Incident commander',
      avatar_url: '/api/v1/users/u1/avatar?sig=abc',
    },
    { hasPendingAvatarFile: false, avatarRemoved: true }
  );
  assert.equal(withRemovedPhoto.completedCount, 6);
  assert.equal(withRemovedPhoto.percentage, Math.round((6 / 7) * 100));
}

// 2. Theme resolution (Light, Dark, System responding to OS changes)
{
  assert.equal(resolveThemeMode('light', true), 'light');
  assert.equal(resolveThemeMode('light', false), 'light');
  assert.equal(resolveThemeMode('dark', false), 'dark');
  assert.equal(resolveThemeMode('dark', true), 'dark');
  assert.equal(resolveThemeMode('system', false), 'light');
  assert.equal(resolveThemeMode('system', true), 'dark');
}

// 3. Appearance normalization & sidebar display preference resolution
{
  const normalizedDefault = normalizeAppearancePreferences(null);
  assert.deepEqual(normalizedDefault, DEFAULT_APPEARANCE_PREFERENCES);

  const normalizedCustom = normalizeAppearancePreferences({
    theme: 'SYSTEM',
    sidebar_mode: 'COLLAPSED',
    density: 'invalid',
    high_contrast: true,
    compact_tables: true,
  });
  assert.equal(normalizedCustom.theme, 'system');
  assert.equal(normalizedCustom.sidebar_mode, 'collapsed');
  assert.equal(normalizedCustom.density, 'comfortable');
  assert.equal(normalizedCustom.high_contrast, true);
  assert.equal(normalizedCustom.compact_tables, true);

  assert.equal(resolveSidebarCollapsed('collapsed', 1440), true);
  assert.equal(resolveSidebarCollapsed('expanded', 1440), false);
  assert.equal(resolveSidebarCollapsed('expanded', 900), true);
}

console.log('Batch 6 frontend utility tests passed.');
