/**
 * Pure toast queue, deduplication, and API error sanitization helpers (Prompt 84).
 */
export const TOAST_VARIANTS = ['success', 'error', 'warning', 'info'];

export const DEFAULT_TOAST_DURATIONS = {
  success: 4000,
  info: 4000,
  warning: 5500,
  error: 6500,
};

export const MAX_VISIBLE_TOASTS = 4;

export const normalizeToastVariant = (variant) => {
  const v = typeof variant === 'string' ? variant.toLowerCase().trim() : 'info';
  return TOAST_VARIANTS.includes(v) ? v : 'info';
};

export const buildToastDedupeKey = ({ id, dedupeKey, variant, title, message }) => {
  if (dedupeKey) return String(dedupeKey);
  if (id) return String(id);
  const v = normalizeToastVariant(variant);
  const t = String(title || '').trim();
  const m = String(message || '').trim();
  return `${v}::${t}::${m}`;
};

/**
 * Extracts a safe, user-readable error message from an Axios/API error without exposing stack traces or secrets.
 */
export const formatToastApiError = (error, fallback = 'Something went wrong. Please try again.') => {
  if (!error) return fallback;
  if (typeof error === 'string') {
    const clean = error.trim();
    return clean && clean.length <= 240 ? clean : fallback;
  }

  const detail = error?.response?.data?.detail ?? error?.data?.detail;
  let candidate = null;

  if (typeof detail === 'string' && detail.trim()) {
    candidate = detail.trim();
  } else if (Array.isArray(detail) && detail.length > 0) {
    candidate = detail
      .map((item) => item?.msg)
      .filter(Boolean)
      .slice(0, 2)
      .join(' ');
  } else if (detail && typeof detail === 'object' && typeof detail.message === 'string') {
    candidate = detail.message.trim();
  } else if (typeof error?.response?.data?.error?.message === 'string') {
    candidate = error.response.data.error.message.trim();
  } else if (typeof error?.message === 'string' && error.message.trim()) {
    candidate = error.message.trim();
  }

  if (!candidate) return fallback;

  // Strip potentially sensitive technical signatures (tracebacks, SQL, HTML dumps)
  const lower = candidate.toLowerCase();
  if (
    lower.includes('traceback') ||
    lower.includes('sqlalchemy') ||
    lower.includes('psycopg') ||
    lower.includes('<html') ||
    lower.includes('<!doctype')
  ) {
    return fallback;
  }

  return candidate.length > 220 ? `${candidate.slice(0, 217)}...` : candidate;
};

/**
 * Pure reducer-style helper for adding a toast with duplicate prevention and max stack limit.
 */
export const enqueueToastItem = (currentList, incoming, now = Date.now()) => {
  const list = Array.isArray(currentList) ? currentList : [];
  const variant = normalizeToastVariant(incoming?.variant);
  const message = String(incoming?.message || '').trim();
  const title = incoming?.title ? String(incoming.title).trim() : '';
  if (!message && !title) return { list, id: null, deduplicated: false };

  const dedupeKey = buildToastDedupeKey({
    id: incoming?.id,
    dedupeKey: incoming?.dedupeKey,
    variant,
    title,
    message,
  });

  const existing = list.find((item) => item.dedupeKey === dedupeKey);
  if (existing) {
    const updated = list.map((item) =>
      item.dedupeKey === dedupeKey
        ? {
            ...item,
            title: title || item.title,
            message: message || item.message,
            action: incoming?.action ?? item.action,
            duration:
              incoming?.duration !== undefined ? incoming.duration : item.duration,
            updatedAt: now,
          }
        : item
    );
    return { list: updated, id: existing.id, deduplicated: true };
  }

  const id =
    incoming?.id ||
    `toast_${now}_${Math.random().toString(36).slice(2, 8)}`;
  const duration =
    incoming?.duration !== undefined
      ? incoming.duration
      : DEFAULT_TOAST_DURATIONS[variant];

  const nextToast = {
    id,
    dedupeKey,
    variant,
    title,
    message,
    duration,
    action: incoming?.action || null,
    createdAt: now,
    updatedAt: now,
  };

  const nextList = [...list, nextToast];
  const bounded =
    nextList.length > MAX_VISIBLE_TOASTS
      ? nextList.slice(nextList.length - MAX_VISIBLE_TOASTS)
      : nextList;

  return { list: bounded, id, deduplicated: false };
};

export const dismissToastItem = (currentList, id) => {
  if (!Array.isArray(currentList)) return [];
  return currentList.filter((item) => item.id !== id);
};
