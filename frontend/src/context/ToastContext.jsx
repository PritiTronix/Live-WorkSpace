import React, {
  createContext,
  useContext,
  useState,
  useCallback,
  useRef,
  useEffect,
  useMemo,
} from 'react';
import { ToastContainer } from '../modules/design-system/components/Toast';
import {
  enqueueToastItem,
  dismissToastItem,
  formatToastApiError,
} from '../utils/toastQueue';

export const ToastContext = createContext(null);

export const useToast = () => {
  const ctx = useContext(ToastContext);
  if (!ctx) {
    throw new Error('useToast must be used within a ToastProvider');
  }
  return ctx;
};

export const ToastProvider = ({ children }) => {
  const [toasts, setToasts] = useState([]);
  const timersRef = useRef(new Map());
  const remainingRef = useRef(new Map());
  const startedAtRef = useRef(new Map());

  const clearTimer = useCallback((id) => {
    const timer = timersRef.current.get(id);
    if (timer) {
      clearTimeout(timer);
      timersRef.current.delete(id);
    }
  }, []);

  const dismiss = useCallback(
    (id) => {
      clearTimer(id);
      remainingRef.current.delete(id);
      startedAtRef.current.delete(id);
      setToasts((prev) => dismissToastItem(prev, id));
    },
    [clearTimer]
  );

  const dismissAll = useCallback(() => {
    timersRef.current.forEach((timer) => clearTimeout(timer));
    timersRef.current.clear();
    remainingRef.current.clear();
    startedAtRef.current.clear();
    setToasts([]);
  }, []);

  const scheduleTimer = useCallback(
    (id, duration) => {
      clearTimer(id);
      if (!duration || duration <= 0) return;
      remainingRef.current.set(id, duration);
      startedAtRef.current.set(id, Date.now());
      const handle = setTimeout(() => {
        dismiss(id);
      }, duration);
      timersRef.current.set(id, handle);
    },
    [clearTimer, dismiss]
  );

  const pauseToast = useCallback(
    (id) => {
      const startedAt = startedAtRef.current.get(id);
      const remaining = remainingRef.current.get(id);
      if (startedAt && typeof remaining === 'number') {
        const elapsed = Date.now() - startedAt;
        remainingRef.current.set(id, Math.max(400, remaining - elapsed));
      }
      clearTimer(id);
    },
    [clearTimer]
  );

  const resumeToast = useCallback(
    (id) => {
      const remaining = remainingRef.current.get(id);
      if (typeof remaining === 'number' && remaining > 0) {
        scheduleTimer(id, remaining);
      }
    },
    [scheduleTimer]
  );

  const showToast = useCallback(
    (options) => {
      const payload = typeof options === 'string' ? { message: options } : options || {};
      let createdId = null;
      let resolvedDuration = null;

      setToasts((prev) => {
        const result = enqueueToastItem(prev, payload, Date.now());
        createdId = result.id;
        const target = result.list.find((t) => t.id === createdId);
        resolvedDuration = target?.duration ?? null;
        return result.list;
      });

      if (createdId && resolvedDuration && resolvedDuration > 0) {
        scheduleTimer(createdId, resolvedDuration);
      }
      return createdId;
    },
    [scheduleTimer]
  );

  const api = useMemo(
    () => ({
      showToast,
      dismiss,
      dismissAll,
      success: (message, options = {}) =>
        showToast({ ...options, variant: 'success', message }),
      error: (message, options = {}) =>
        showToast({ ...options, variant: 'error', message }),
      apiError: (err, fallback, options = {}) =>
        showToast({
          ...options,
          variant: 'error',
          message: formatToastApiError(err, fallback),
        }),
      warning: (message, options = {}) =>
        showToast({ ...options, variant: 'warning', message }),
      info: (message, options = {}) =>
        showToast({ ...options, variant: 'info', message }),
    }),
    [showToast, dismiss, dismissAll]
  );

  useEffect(() => {
    return () => {
      timersRef.current.forEach((timer) => clearTimeout(timer));
      timersRef.current.clear();
    };
  }, []);

  return (
    <ToastContext.Provider value={api}>
      {children}
      <ToastContainer
        toasts={toasts}
        onDismiss={dismiss}
        onPause={pauseToast}
        onResume={resumeToast}
      />
    </ToastContext.Provider>
  );
};

export default ToastContext;
