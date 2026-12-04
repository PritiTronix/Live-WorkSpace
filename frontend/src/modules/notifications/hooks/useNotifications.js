/**
 * useNotifications — shared hook for notification data + WebSocket
 * Used by NotificationDropdown (top bar) and NotificationCenterPage (full page).
 */
import { useState, useEffect, useCallback, useRef } from 'react';
import { notificationService, connectNotificationsWebSocket, safeCloseWebSocket, authService } from '../../../services/api';
import { NOTIFICATION_TYPES } from '../components/NotificationItem';

export const useNotifications = ({ autoConnect = true, inboxOnly = false } = {}) => {
  const [notifications, setNotifications] = useState([]);
  const [unreadCount, setUnreadCount] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [liveToast, setLiveToast] = useState(null);
  const wsRef = useRef(null);
  const toastTimerRef = useRef(null);
  const currentUserId = authService.getCurrentUserSync()?.id;

  const dismissToast = useCallback(() => {
    if (toastTimerRef.current) {
      clearTimeout(toastTimerRef.current);
      toastTimerRef.current = null;
    }
    setLiveToast(null);
  }, []);

  const fetchNotifications = useCallback(async (params = {}) => {
    setLoading(true);
    setError(null);
    try {
      const mergedParams = { ...(inboxOnly ? { inbox_only: true } : {}), ...params };
      const data = await notificationService.list(mergedParams);
      setNotifications(data.items || []);
      setUnreadCount(data.unread_count ?? 0);
    } catch (err) {
      setError(err);
    } finally {
      setLoading(false);
    }
  }, [inboxOnly]);

  const markRead = useCallback(async (id) => {
    await notificationService.markRead(id);
    let wasUnread = false;
    setNotifications((prev) =>
      prev.map((n) => {
        if (n.id === id) {
          if (!n.is_read) wasUnread = true;
          return { ...n, is_read: true };
        }
        return n;
      })
    );
    if (wasUnread) {
      setUnreadCount((prev) => Math.max(0, prev - 1));
    }
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('notifications-updated'));
    }
  }, []);

  const markAllRead = useCallback(async () => {
    await notificationService.markAllRead();
    setNotifications((prev) => prev.map((n) => ({ ...n, is_read: true })));
    setUnreadCount(0);
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('notifications-updated'));
    }
  }, []);

  // WebSocket handler — strictly scoped to current active user
  const handleWsMessage = useCallback((data) => {
    if (!data?.event) return;

    // Filter events targeted to specific users
    if (data.user_id && currentUserId && data.user_id !== currentUserId) return;
    if (data.recipient_id && currentUserId && data.recipient_id !== currentUserId) return;

    switch (data.event) {
      case 'init':
        setUnreadCount(data.unread_count ?? 0);
        break;
      case 'new_notification':
        if (data.notification) {
          // If inbox-only view, only add actionable types
          if (
            inboxOnly &&
            ![
              'ticket_assigned',
              'mention',
              'comment',
              NOTIFICATION_TYPES.DISCUSSION_MENTION,
              NOTIFICATION_TYPES.DISCUSSION_REPLY,
            ].includes(data.notification.type)
          ) {
            break;
          }
          let added = false;
          setNotifications((prev) => {
            if (prev.some((n) => n.id === data.notification.id)) {
              return prev;
            }
            added = true;
            return [data.notification, ...prev];
          });
          setUnreadCount((prev) => (added ? prev + 1 : prev));
          setLiveToast(data.notification);
          if (toastTimerRef.current) {
            clearTimeout(toastTimerRef.current);
          }
          toastTimerRef.current = setTimeout(() => {
            setLiveToast(null);
            toastTimerRef.current = null;
          }, 5000);
          if (typeof window !== 'undefined') {
            window.dispatchEvent(new CustomEvent('notifications-updated'));
          }
        }
        break;
      case 'notification_read':
        setNotifications((prev) =>
          prev.map((n) =>
            n.id === data.notification_id ? { ...n, is_read: true } : n
          )
        );
        if (typeof data.unread_count === 'number') {
          setUnreadCount(data.unread_count);
        } else {
          setUnreadCount((prev) => Math.max(0, prev - 1));
        }
        if (typeof window !== 'undefined') {
          window.dispatchEvent(new CustomEvent('notifications-updated'));
        }
        break;
      case 'all_notifications_read':
        setNotifications((prev) => prev.map((n) => ({ ...n, is_read: true })));
        setUnreadCount(0);
        if (typeof window !== 'undefined') {
          window.dispatchEvent(new CustomEvent('notifications-updated'));
        }
        break;
      default:
        break;
    }
  }, [currentUserId, inboxOnly]);

  useEffect(() => {
    fetchNotifications();
  }, [fetchNotifications]);

  useEffect(() => {
    if (!autoConnect) return;
    wsRef.current = connectNotificationsWebSocket(handleWsMessage);
    return () => {
      if (toastTimerRef.current) {
        clearTimeout(toastTimerRef.current);
        toastTimerRef.current = null;
      }
      if (wsRef.current) {
        safeCloseWebSocket(wsRef.current);
        wsRef.current = null;
      }
    };
  }, [autoConnect, handleWsMessage]);

  return {
    notifications,
    unreadCount,
    loading,
    error,
    liveToast,
    dismissToast,
    fetchNotifications,
    markRead,
    markAllRead,
  };
};

export default useNotifications;
