/**
 * NotificationDropdown (Prompt 16)
 * Popover panel anchored to the bell icon in GlobalTopBar.
 * Shows up to 5 recent notifications with mark-read actions and a link to the full center.
 * Rendered through a React portal into document.body to avoid header clipping.
 * Clicking a notification opens the NotificationDetailModal or navigates to destination.
 */
import React, { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Link, useNavigate } from 'react-router-dom';
import Avatar from '../../../components/common/Avatar';
import NotificationItem, {
  DISCUSSION_NOTIFICATION_TYPES,
  NOTIFICATION_TYPES,
  TYPE_META,
  resolveTargetRoute,
} from './NotificationItem';
import NotificationDetailModal from './NotificationDetailModal';
import useNotifications from '../hooks/useNotifications';

export const NotificationDropdown = ({ isOpen, onClose, triggerRef: triggerRefProp }) => {
  const navigate = useNavigate();
  const {
    notifications,
    unreadCount,
    loading,
    error,
    liveToast,
    dismissToast,
    fetchNotifications,
    markRead,
    markAllRead,
  } = useNotifications();
  const dropdownRef = useRef(null);
  const triggerRef = useRef(null);
  const [positionStyle, setPositionStyle] = useState({ top: 68, right: 24 });
  const [selectedNotification, setSelectedNotification] = useState(null);

  useEffect(() => {
    if (!isOpen) {
      setSelectedNotification(null);
      return;
    }

    triggerRef.current = triggerRefProp?.current || document.activeElement;

    // Calculate position anchored to bell icon
    const trigger = triggerRefProp?.current || document.getElementById('notif-bell-btn') || triggerRef.current;
    if (trigger && typeof trigger.getBoundingClientRect === 'function') {
      const rect = trigger.getBoundingClientRect();
      setPositionStyle({
        top: Math.round(rect.bottom + 8),
        right: Math.max(16, Math.round(window.innerWidth - rect.right)),
      });
    }

    const timer = setTimeout(() => {
      const focusable = dropdownRef.current?.querySelector('button, [href], [tabindex]:not([tabindex="-1"])');
      if (focusable) {
        focusable.focus();
      } else {
        dropdownRef.current?.focus?.();
      }
    }, 50);

    return () => {
      clearTimeout(timer);
      const targetTrigger = triggerRefProp?.current || triggerRef.current || document.getElementById('notif-bell-btn');
      if (targetTrigger && document.body.contains(targetTrigger) && typeof targetTrigger.focus === 'function') {
        targetTrigger.focus();
      }
    };
  }, [isOpen, triggerRefProp]);

  // Esc key listener
  useEffect(() => {
    if (!isOpen) return;
    const handleKeyDown = (e) => {
      if (e.key === 'Escape' && !selectedNotification) {
        e.preventDefault();
        onClose?.();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isOpen, onClose, selectedNotification]);

  const toastMeta = liveToast ? (TYPE_META[liveToast.type] ?? TYPE_META.system) : null;
  const isToastAnnouncement = liveToast?.type === NOTIFICATION_TYPES.ANNOUNCEMENT_POSTED;
  const toastTargetRoute = liveToast ? resolveTargetRoute(liveToast) : null;

  const handleToastClick = () => {
    if (!liveToast) return;
    if (!liveToast.is_read) {
      markRead(liveToast.id);
    }
    dismissToast();
    if (toastTargetRoute) {
      navigate(toastTargetRoute);
    } else {
      navigate('/workspace/notifications');
    }
  };

  const toastPortal =
    liveToast && typeof document !== 'undefined'
      ? createPortal(
          <div
            role="status"
            aria-live="polite"
            onClick={handleToastClick}
            className={`fixed bottom-5 right-5 z-[60] w-80 max-w-[calc(100vw-2rem)] rounded-2xl shadow-2xl border p-3.5 cursor-pointer transition-all animate-in fade-in slide-in-from-bottom-4 ${
              isToastAnnouncement
                ? 'bg-amber-50 dark:bg-[#231d14] border-amber-400/70'
                : 'bg-surface-card border-border-subtle'
            }`}
          >
            <div className="flex items-start gap-3">
              {liveToast.actor ? (
                <Avatar
                  src={liveToast.actor.avatar_url}
                  name={liveToast.actor.name || 'User'}
                  size="md"
                  shape="rounded-full"
                />
              ) : (
                <div className={`w-8 h-8 rounded-full flex items-center justify-center shrink-0 ${toastMeta.bg}`}>
                  <span className={`material-symbols-outlined text-[16px] ${toastMeta.color}`}>{toastMeta.icon}</span>
                </div>
              )}
              <div className="flex-1 min-w-0">
                <div className="flex items-center justify-between gap-2">
                  <span className={`text-[10px] font-bold uppercase tracking-wider px-1.5 py-0.5 rounded ${toastMeta.bg} ${toastMeta.color}`}>
                    {toastMeta.label}
                  </span>
                  <button
                    type="button"
                    aria-label="Dismiss notification"
                    onClick={(e) => {
                      e.stopPropagation();
                      dismissToast();
                    }}
                    className="text-text-muted hover:text-text-primary p-0.5 rounded"
                  >
                    <span className="material-symbols-outlined text-[15px]">close</span>
                  </button>
                </div>
                <p className="font-label-md text-xs font-bold text-text-primary truncate mt-1">
                  {liveToast.title}
                </p>
                <p className="font-body-sm text-xs text-text-secondary line-clamp-2 mt-0.5">
                  {liveToast.body}
                </p>
              </div>
            </div>
          </div>,
          document.body
        )
      : null;

  if (!isOpen || typeof document === 'undefined') return toastPortal;

  const preview = notifications.slice(0, 5);
  const hasNotifications = preview.length > 0;

  const handleSelectNotification = (notif) => {
    if (!notif.is_read) {
      markRead(notif.id);
    }
    const targetRoute = resolveTargetRoute(notif);
    if (DISCUSSION_NOTIFICATION_TYPES.includes(notif.type) && targetRoute) {
      onClose?.();
      navigate(targetRoute);
      return;
    }
    setSelectedNotification(notif);
  };

  const handleCloseModal = () => {
    setSelectedNotification(null);
    onClose?.();
  };

  const dropdownContent = (
    <>
      {/* If a notification detail is selected, render the modal and hide the popover */}
      {selectedNotification ? (
        <NotificationDetailModal
          isOpen={Boolean(selectedNotification)}
          onClose={handleCloseModal}
          notification={selectedNotification}
          onMarkRead={markRead}
        />
      ) : (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Notifications"
          className="fixed inset-0 z-50 pointer-events-none"
        >
          {/* Full-screen Backdrop */}
          <div
            className="fixed inset-0 z-40 bg-transparent pointer-events-auto"
            onClick={onClose}
            aria-hidden="true"
          />

          {/* Panel */}
          <div
            ref={dropdownRef}
            tabIndex={-1}
            style={{ top: `${positionStyle.top}px`, right: `${positionStyle.right}px` }}
            className="fixed w-96 max-w-[calc(100vw-2rem)] bg-surface-card rounded-2xl shadow-2xl border border-border-subtle z-50 overflow-hidden outline-none animate-in fade-in zoom-in-95 duration-150 pointer-events-auto"
          >
            {/* Header */}
            <div className="flex items-center justify-between px-4 py-3 border-b border-border-subtle">
              <div className="flex items-center gap-2">
                <span className="font-headline-sm text-headline-sm text-text-primary">Notifications</span>
                {unreadCount > 0 && (
                  <span className="px-1.5 py-0.5 rounded-full bg-primary text-on-primary font-label-sm text-[10px] font-bold leading-none">
                    {unreadCount}
                  </span>
                )}
              </div>
              <div className="flex items-center gap-1">
                {unreadCount > 0 && (
                  <button
                    onClick={markAllRead}
                    type="button"
                    className="font-label-sm text-label-sm text-primary hover:underline px-2 py-1 rounded transition-colors"
                  >
                    Mark all read
                  </button>
                )}
                <button
                  onClick={onClose}
                  type="button"
                  className="w-7 h-7 rounded-lg hover:bg-canvas-lavender text-text-muted hover:text-text-primary flex items-center justify-center transition-colors"
                  aria-label="Close notifications"
                >
                  <span className="material-symbols-outlined text-[18px]">close</span>
                </button>
              </div>
            </div>

            {/* Body */}
            <div className="max-h-[420px] overflow-y-auto divide-y divide-border-subtle/50">
              {loading && (
                <div className="flex flex-col items-center justify-center py-10 gap-2 text-text-muted">
                  <span className="material-symbols-outlined text-[32px] animate-spin">refresh</span>
                  <span className="font-body-sm text-body-sm">Loading…</span>
                </div>
              )}

              {error && !loading && (
                <div className="flex flex-col items-center justify-center py-10 gap-3 text-center px-4">
                  <span className="material-symbols-outlined text-[36px] text-severity-blocker">error_outline</span>
                  <p className="font-label-md text-label-md text-text-primary">Failed to load notifications</p>
                  <button
                    onClick={() => fetchNotifications()}
                    type="button"
                    className="flex items-center gap-1 px-3 py-1.5 rounded-lg bg-primary text-on-primary font-label-sm text-label-sm hover:bg-primary/90 transition-colors"
                  >
                    <span className="material-symbols-outlined text-[16px]">refresh</span>
                    <span>Retry</span>
                  </button>
                </div>
              )}

              {!loading && !error && !hasNotifications && (
                <div className="flex flex-col items-center justify-center py-12 gap-3 text-text-muted">
                  <span className="material-symbols-outlined text-[40px]">notifications_none</span>
                  <p className="font-label-md text-label-md">You're all caught up!</p>
                  <p className="font-body-sm text-body-sm text-center px-6">
                    No new notifications at this time.
                  </p>
                </div>
              )}

              {!loading && !error && preview.map((notif) => (
                <NotificationItem
                  key={notif.id}
                  notification={notif}
                  onMarkRead={(id) => { markRead(id); }}
                  onSelect={handleSelectNotification}
                  onClose={onClose}
                  compact
                />
              ))}
            </div>

            {/* Footer */}
            {hasNotifications && (
              <div className="border-t border-border-subtle px-4 py-3">
                <Link
                  to="/workspace/notifications"
                  onClick={onClose}
                  className="flex items-center justify-center gap-1.5 w-full py-2 rounded-lg font-label-md text-label-md text-primary hover:bg-canvas-lavender transition-colors"
                >
                  <span>View all notifications</span>
                  <span className="material-symbols-outlined text-[16px]">arrow_forward</span>
                </Link>
              </div>
            )}
          </div>
        </div>
      )}
    </>
  );

  return (
    <>
      {toastPortal}
      {createPortal(dropdownContent, document.body)}
    </>
  );
};

export default NotificationDropdown;
