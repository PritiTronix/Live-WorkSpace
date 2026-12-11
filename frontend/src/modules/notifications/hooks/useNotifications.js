/**
 * useNotifications — shared hook for notification data + WebSocket
 * Used by NotificationDropdown (top bar) and NotificationCenterPage (full page).
 */
import { useState, useEffect, useCallback, useRef } from 'react';
import { notificationService, connectNotificationsWebSocket, safeCloseWebSocket, authService } from '../../../services/api';

export const useNotifications = ({ autoConnect = true, inboxOnly = false } = {}) => {
  const [notifications, setNotifications] = useState([]);
  const [unreadCount, setUnreadCount] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const wsRef = useRef(null);
  const currentUserId = authService.getCurrentUserSync()?.id;
  const [activeOrgId, setActiveOrgId] = useState(
    () => authService.getCurrentUserSync()?.organization_id || null
  );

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
    setNotifications((prev) =>
      prev.map((n) => (n.id === id ? { ...n, is_read: true } : n))
    );
    setUnreadCount((prev) => Math.max(0, prev - 1));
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
          if (inboxOnly && !['ticket_assigned', 'task_assigned', 'mention', 'comment', 'discussion_reply', 'discussion_mention'].includes(data.notification.type)) {
            break;
          }
          setNotifications((prev) => [data.notification, ...prev]);
          setUnreadCount((prev) => prev + 1);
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
    if (typeof window === 'undefined') return undefined;
    const handleAuthUserUpdated = (e) => {
      const nextOrgId = e.detail?.organization_id || null;
      if (nextOrgId && nextOrgId !== activeOrgId) {
        setActiveOrgId(nextOrgId);
      }
    };
    window.addEventListener('auth-user-updated', handleAuthUserUpdated);
    return () => window.removeEventListener('auth-user-updated', handleAuthUserUpdated);
  }, [activeOrgId]);

  useEffect(() => {
    fetchNotifications();
  }, [fetchNotifications, activeOrgId]);

  useEffect(() => {
    if (!autoConnect) return;
    if (wsRef.current) {
      safeCloseWebSocket(wsRef.current);
      wsRef.current = null;
    }
    wsRef.current = connectNotificationsWebSocket(handleWsMessage);
    return () => {
      if (wsRef.current) {
        safeCloseWebSocket(wsRef.current);
        wsRef.current = null;
      }
    };
  }, [autoConnect, handleWsMessage, activeOrgId]);

  return {
    notifications,
    unreadCount,
    loading,
    error,
    fetchNotifications,
    markRead,
    markAllRead,
  };
};

export default useNotifications;
