import React, { useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import {
  CheckCircle2,
  AlertCircle,
  AlertTriangle,
  Info,
  X,
} from 'lucide-react';

const VARIANT_CONFIG = {
  success: {
    icon: CheckCircle2,
    border: 'border-l-4 border-l-[#28C078] border-border-subtle',
    iconBg: 'bg-[#28C078]/15 text-[#28C078]',
    role: 'status',
    ariaLive: 'polite',
  },
  error: {
    icon: AlertCircle,
    border: 'border-l-4 border-l-[#F55354] border-border-subtle',
    iconBg: 'bg-[#F55354]/15 text-[#F55354]',
    role: 'alert',
    ariaLive: 'assertive',
  },
  warning: {
    icon: AlertTriangle,
    border: 'border-l-4 border-l-[#F8A040] border-border-subtle',
    iconBg: 'bg-[#F8A040]/15 text-[#F8A040]',
    role: 'alert',
    ariaLive: 'assertive',
  },
  info: {
    icon: Info,
    border: 'border-l-4 border-l-[#3888F8] border-border-subtle',
    iconBg: 'bg-[#3888F8]/15 text-[#3888F8]',
    role: 'status',
    ariaLive: 'polite',
  },
};

export const Toast = ({
  toast,
  onDismiss,
  onPause,
  onResume,
}) => {
  const config = VARIANT_CONFIG[toast?.variant] || VARIANT_CONFIG.info;
  const Icon = config.icon;
  const actionRef = useRef(null);

  return (
    <div
      role={config.role}
      aria-live={config.ariaLive}
      aria-atomic="true"
      onMouseEnter={() => onPause?.(toast.id)}
      onMouseLeave={() => onResume?.(toast.id)}
      onFocus={() => onPause?.(toast.id)}
      onBlur={() => onResume?.(toast.id)}
      className={`pointer-events-auto w-full bg-surface-card text-text-primary border ${config.border} rounded-xl shadow-xl p-3.5 flex items-start gap-3 transition-all duration-200 animate-in fade-in slide-in-from-bottom-3`}
    >
      <div
        className={`w-8 h-8 rounded-lg flex items-center justify-center shrink-0 mt-0.5 ${config.iconBg}`}
        aria-hidden="true"
      >
        <Icon className="w-4 h-4" />
      </div>

      <div className="flex-1 min-w-0">
        {toast.title && (
          <p className="font-headline text-sm font-bold text-text-primary leading-snug">
            {toast.title}
          </p>
        )}
        {toast.message && (
          <p className="font-body text-xs sm:text-sm text-text-secondary leading-relaxed break-words">
            {toast.message}
          </p>
        )}
        {toast.action?.label && typeof toast.action?.onClick === 'function' && (
          <div className="mt-2">
            <button
              ref={actionRef}
              type="button"
              onClick={() => {
                toast.action.onClick();
                if (toast.action.dismissOnClick !== false) {
                  onDismiss?.(toast.id);
                }
              }}
              className="text-xs font-bold text-primary hover:underline focus:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 rounded px-1 py-0.5 cursor-pointer"
            >
              {toast.action.label}
            </button>
          </div>
        )}
      </div>

      <button
        type="button"
        onClick={() => onDismiss?.(toast.id)}
        aria-label="Dismiss notification"
        className="w-8 h-8 min-w-[32px] min-h-[32px] rounded-lg flex items-center justify-center text-text-muted hover:text-text-primary hover:bg-canvas-lavender transition-colors shrink-0 cursor-pointer focus:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
      >
        <X className="w-4 h-4" />
      </button>
    </div>
  );
};

export const ToastContainer = ({
  toasts = [],
  onDismiss,
  onPause,
  onResume,
}) => {
  useEffect(() => {
    if (!toasts.length) return undefined;
    const handleKeyDown = (e) => {
      if (e.key === 'Escape') {
        const activeDialog = document.querySelector('[role="dialog"][aria-modal="true"]');
        if (!activeDialog && toasts.length > 0) {
          const latest = toasts[toasts.length - 1];
          onDismiss?.(latest.id);
        }
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [toasts, onDismiss]);

  if (typeof document === 'undefined' || !toasts.length) return null;

  return createPortal(
    <div
      role="region"
      aria-label="Toast notifications"
      aria-live="polite"
      className="fixed bottom-20 md:bottom-6 right-3 sm:right-6 left-3 sm:left-auto z-[120] flex flex-col gap-2.5 sm:w-full sm:max-w-md pointer-events-none"
    >
      {toasts.map((toast) => (
        <Toast
          key={toast.id}
          toast={toast}
          onDismiss={onDismiss}
          onPause={onPause}
          onResume={onResume}
        />
      ))}
    </div>,
    document.body
  );
};

export default ToastContainer;
