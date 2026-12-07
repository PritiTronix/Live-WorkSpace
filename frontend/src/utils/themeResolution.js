/**
 * Pure appearance & theme resolution helpers.
 */
export const VALID_THEMES = ['light', 'dark', 'system'];
export const VALID_SIDEBAR_MODES = ['expanded', 'collapsed'];
export const VALID_DENSITIES = ['comfortable', 'compact'];

export const DEFAULT_APPEARANCE_PREFERENCES = {
  theme: 'light',
  sidebar_mode: 'expanded',
  density: 'comfortable',
  high_contrast: false,
  compact_tables: false,
};

export const normalizeAppearancePreferences = (raw) => {
  const src = raw && typeof raw === 'object' ? raw : {};
  const theme = typeof src.theme === 'string' && VALID_THEMES.includes(src.theme.toLowerCase())
    ? src.theme.toLowerCase()
    : DEFAULT_APPEARANCE_PREFERENCES.theme;
  const sidebar_mode = typeof src.sidebar_mode === 'string' && VALID_SIDEBAR_MODES.includes(src.sidebar_mode.toLowerCase())
    ? src.sidebar_mode.toLowerCase()
    : DEFAULT_APPEARANCE_PREFERENCES.sidebar_mode;
  const density = typeof src.density === 'string' && VALID_DENSITIES.includes(src.density.toLowerCase())
    ? src.density.toLowerCase()
    : DEFAULT_APPEARANCE_PREFERENCES.density;

  return {
    theme,
    sidebar_mode,
    density,
    high_contrast: typeof src.high_contrast === 'boolean' ? src.high_contrast : DEFAULT_APPEARANCE_PREFERENCES.high_contrast,
    compact_tables: typeof src.compact_tables === 'boolean' ? src.compact_tables : DEFAULT_APPEARANCE_PREFERENCES.compact_tables,
  };
};

export const resolveThemeMode = (themePref, systemPrefersDark = false) => {
  const normalized = typeof themePref === 'string' ? themePref.toLowerCase() : 'light';
  if (normalized === 'dark') return 'dark';
  if (normalized === 'system') return systemPrefersDark ? 'dark' : 'light';
  return 'light';
};

export const resolveSidebarCollapsed = (sidebarMode, viewportWidth = 1280) => {
  if (sidebarMode === 'collapsed') return true;
  if (typeof viewportWidth === 'number' && viewportWidth >= 768 && viewportWidth < 1180) {
    return true;
  }
  return false;
};
