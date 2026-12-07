import React, { createContext, useContext, useState, useEffect, useCallback, useRef } from 'react';
import { useAuth } from './AuthContext';
import { settingsService } from '../services/settingsService';
import {
  DEFAULT_APPEARANCE_PREFERENCES,
  normalizeAppearancePreferences,
  resolveThemeMode,
} from '../utils/themeResolution';

export const ThemeContext = createContext(null);

const STORAGE_PREFIX = 'lw_appearance_';

const readUserCachedAppearance = (userId) => {
  if (typeof window === 'undefined' || !userId) return null;
  try {
    const raw = localStorage.getItem(`${STORAGE_PREFIX}${userId}`);
    if (!raw) return null;
    return normalizeAppearancePreferences(JSON.parse(raw));
  } catch {
    return null;
  }
};

const writeUserCachedAppearance = (userId, prefs) => {
  if (typeof window === 'undefined' || !userId) return;
  try {
    localStorage.setItem(`${STORAGE_PREFIX}${userId}`, JSON.stringify(normalizeAppearancePreferences(prefs)));
  } catch {
    // ignore quota errors
  }
};

const getSystemPrefersDark = () => {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return false;
  }
  return window.matchMedia('(prefers-color-scheme: dark)').matches;
};

export const applyAppearanceToDocument = (appearance, systemPrefersDark) => {
  if (typeof document === 'undefined') return 'light';
  const normalized = normalizeAppearancePreferences(appearance);
  const resolved = resolveThemeMode(normalized.theme, systemPrefersDark);
  const root = document.documentElement;

  root.classList.toggle('dark', resolved === 'dark');
  root.classList.toggle('high-contrast', Boolean(normalized.high_contrast));
  root.classList.toggle('compact-tables', Boolean(normalized.compact_tables));
  root.dataset.theme = resolved;
  root.dataset.themePreference = normalized.theme;
  root.dataset.sidebarMode = normalized.sidebar_mode;
  root.dataset.density = normalized.density;
  root.style.colorScheme = resolved;
  return resolved;
};

export const useTheme = () => {
  const ctx = useContext(ThemeContext);
  if (!ctx) {
    throw new Error('useTheme must be used within a ThemeProvider');
  }
  return ctx;
};

export const ThemeProvider = ({ children }) => {
  const { user, isAuthenticated } = useAuth();
  const userId = user?.id || null;

  const [systemPrefersDark, setSystemPrefersDark] = useState(getSystemPrefersDark);
  const [savedAppearance, setSavedAppearance] = useState(() => {
    if (user?.appearance_preferences) {
      return normalizeAppearancePreferences(user.appearance_preferences);
    }
    return readUserCachedAppearance(userId) || { ...DEFAULT_APPEARANCE_PREFERENCES };
  });
  const [previewDraft, setPreviewDraft] = useState(null);
  const [appearanceSource, setAppearanceSource] = useState(user?.appearance_preferences ? 'personal' : 'default');
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const lastFetchedUserIdRef = useRef(null);

  // Watch OS prefers-color-scheme changes
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const media = window.matchMedia('(prefers-color-scheme: dark)');
    setSystemPrefersDark(media.matches);

    const handleChange = (e) => {
      setSystemPrefersDark(Boolean(e.matches));
    };

    if (typeof media.addEventListener === 'function') {
      media.addEventListener('change', handleChange);
      return () => media.removeEventListener('change', handleChange);
    }
    media.addListener(handleChange);
    return () => media.removeListener(handleChange);
  }, []);

  // Load persisted appearance for current authenticated user only
  useEffect(() => {
    setPreviewDraft(null);
    if (!isAuthenticated || !userId) {
      lastFetchedUserIdRef.current = null;
      setSavedAppearance({ ...DEFAULT_APPEARANCE_PREFERENCES });
      setAppearanceSource('default');
      return;
    }

    if (user?.appearance_preferences) {
      const normalized = normalizeAppearancePreferences(user.appearance_preferences);
      setSavedAppearance(normalized);
      setAppearanceSource('personal');
      writeUserCachedAppearance(userId, normalized);
    } else {
      const cached = readUserCachedAppearance(userId);
      if (cached) {
        setSavedAppearance(cached);
      }
    }

    if (lastFetchedUserIdRef.current === userId) {
      return;
    }
    lastFetchedUserIdRef.current = userId;

    let cancelled = false;
    setLoading(true);
    settingsService
      .getPersonalAppearance()
      .then((data) => {
        if (cancelled || !data) return;
        const normalized = normalizeAppearancePreferences(data);
        setSavedAppearance(normalized);
        setAppearanceSource(data.source || 'personal');
        if (data.source === 'personal') {
          writeUserCachedAppearance(userId, normalized);
        }
      })
      .catch(() => {
        // Keep existing cached / default state on transient failure
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [isAuthenticated, userId, user?.appearance_preferences]);

  const effectiveAppearance = previewDraft || savedAppearance;
  const resolvedTheme = applyAppearanceToDocument(effectiveAppearance, systemPrefersDark);

  useEffect(() => {
    applyAppearanceToDocument(effectiveAppearance, systemPrefersDark);
  }, [effectiveAppearance, systemPrefersDark]);

  const previewAppearance = useCallback((nextDraft) => {
    setPreviewDraft(normalizeAppearancePreferences(nextDraft));
  }, []);

  const resetPreview = useCallback(() => {
    setPreviewDraft(null);
  }, []);

  const savePersonalAppearance = useCallback(
    async (nextPrefs) => {
      const normalized = normalizeAppearancePreferences(nextPrefs);
      setSaving(true);
      try {
        const res = await settingsService.updatePersonalAppearance(normalized);
        const persisted = normalizeAppearancePreferences(res || normalized);
        setSavedAppearance(persisted);
        setPreviewDraft(null);
        setAppearanceSource('personal');
        if (userId) {
          writeUserCachedAppearance(userId, persisted);
        }
        try {
          const rawUser = localStorage.getItem('user');
          if (rawUser) {
            const parsedUser = JSON.parse(rawUser);
            if (parsedUser && parsedUser.id === userId) {
              parsedUser.appearance_preferences = persisted;
              localStorage.setItem('user', JSON.stringify(parsedUser));
              window.dispatchEvent(new CustomEvent('auth-user-updated', { detail: parsedUser }));
            }
          }
        } catch {
          // ignore localStorage errors
        }
        return persisted;
      } finally {
        setSaving(false);
      }
    },
    [userId]
  );

  const value = {
    appearance: effectiveAppearance,
    savedAppearance,
    appearanceSource,
    resolvedTheme,
    systemPrefersDark,
    loading,
    saving,
    previewAppearance,
    resetPreview,
    savePersonalAppearance,
  };

  return <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>;
};

export default ThemeContext;
