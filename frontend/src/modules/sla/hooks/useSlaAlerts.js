import { useState, useEffect, useCallback, useRef } from 'react';
import slaService from '../../../services/slaService';
import { authService, connectNotificationsWebSocket, safeCloseWebSocket, getApiErrorMessage } from '../../../services/api';

/**
 * Hook for real-time authorized SLA warning and breach alerts.
 * Fetches from GET /api/v1/sla/alerts and refreshes when SLA/ticket
 * WebSocket events arrive (with debouncing to avoid redundant API calls).
 */
export const useSlaAlerts = ({ projectId = null, autoConnect = true } = {}) => {
  const [alerts, setAlerts] = useState([]);
  const [breachCount, setBreachCount] = useState(0);
  const [warningCount, setWarningCount] = useState(0);
  const [activeMonitoredCount, setActiveMonitoredCount] = useState(0);
  const [syncedAt, setSyncedAt] = useState(null);
  const [fetchedAtMs, setFetchedAtMs] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);

  const wsRef = useRef(null);
  const refreshTimerRef = useRef(null);

  const fetchAlerts = useCallback(async ({ silent = false } = {}) => {
    if (!silent) {
      setLoading(true);
    }
    setError(null);
    try {
      const params = {};
      if (projectId && projectId !== 'all') {
        params.project_id = projectId;
      }
      const data = await slaService.getAlerts(params);
      setAlerts(Array.isArray(data?.alerts) ? data.alerts : []);
      setBreachCount(data?.breach_count ?? 0);
      setWarningCount(data?.warning_count ?? 0);
      setActiveMonitoredCount(data?.active_monitored_count ?? 0);
      setSyncedAt(data?.synced_at || null);
      setFetchedAtMs(Date.now());
    } catch (err) {
      setError(getApiErrorMessage(err, 'Failed to load SLA alerts.'));
    } finally {
      setLoading(false);
    }
  }, [projectId]);

  const scheduleRefresh = useCallback(() => {
    if (refreshTimerRef.current) {
      clearTimeout(refreshTimerRef.current);
    }
    refreshTimerRef.current = setTimeout(() => {
      fetchAlerts({ silent: true });
    }, 350);
  }, [fetchAlerts]);

  useEffect(() => {
    fetchAlerts();
  }, [fetchAlerts]);

  useEffect(() => {
    if (!autoConnect) return undefined;
    const user = authService.getCurrentUserSync();
    if (!user?.organization_id) return undefined;

    wsRef.current = connectNotificationsWebSocket((payload) => {
      const ev = (payload?.event || payload?.type || '').toLowerCase();
      if (
        ev === 'ticket_created' ||
        ev === 'ticket_updated' ||
        ev === 'ticket_deleted' ||
        ev === 'sla_config_updated'
      ) {
        scheduleRefresh();
      } else if (
        ev === 'new_notification' &&
        ['sla_warning', 'sla_breach', 'ticket_ack_overdue'].includes((payload?.notification?.type || '').toLowerCase())
      ) {
        scheduleRefresh();
      }
    });

    return () => {
      if (refreshTimerRef.current) {
        clearTimeout(refreshTimerRef.current);
      }
      if (wsRef.current) {
        safeCloseWebSocket(wsRef.current);
        wsRef.current = null;
      }
    };
  }, [autoConnect, scheduleRefresh]);

  return {
    alerts,
    breachCount,
    warningCount,
    activeMonitoredCount,
    syncedAt,
    fetchedAtMs,
    loading,
    error,
    refreshAlerts: fetchAlerts,
  };
};

export default useSlaAlerts;
