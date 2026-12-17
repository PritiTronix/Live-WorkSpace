import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useAuth } from './AuthContext';
import { useToast } from './ToastContext';
import ticketsService, { createTicketsWebSocket } from '../services/ticketsService';
import { safeCloseWebSocket } from '../services/api';
import MandatoryTicketAckModal from '../components/modals/MandatoryTicketAckModal';
import LogoutModal from '../modules/auth/components/LogoutModal';
import {
  MANDATORY_ACK_CHANNEL_NAME,
  MANDATORY_ACK_CONNECTED_REVALIDATE_MS,
  MANDATORY_ACK_POLL_INTERVAL_MS,
  extractAckErrorMessage,
  getPendingQueueSignature,
  isMandatoryAckEventRelevant,
  reconcilePendingAcksFromServer,
  resolveAckSubmissionFailure,
  validateDeclineReason,
} from '../utils/mandatoryAckQueue';

const MandatoryActionContext = createContext(null);

export const useMandatoryActions = () => {
  const ctx = useContext(MandatoryActionContext);
  if (!ctx) {
    throw new Error('useMandatoryActions must be used within a MandatoryActionProvider');
  }
  return ctx;
};

export const MandatoryActionProvider = ({ children }) => {
  const { isAuthenticated, user } = useAuth();
  const toast = useToast();

  const userId = user?.id || null;
  const orgId = user?.organization_id || user?.organization?.id || null;
  const isWorkspaceReady = Boolean(
    isAuthenticated && userId && orgId && !user?.organization_required
  );
  const sessionKey = isWorkspaceReady ? `${userId}:${orgId}` : '';

  const [queue, setQueue] = useState([]);
  const [loadStatus, setLoadStatus] = useState('idle'); // 'idle' | 'loading' | 'ready' | 'error'
  const [loadError, setLoadError] = useState(null);
  const [serverClockOffsetMs, setServerClockOffsetMs] = useState(0);
  const [isRevalidating, setIsRevalidating] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [submittingAction, setSubmittingAction] = useState(null); // 'accept' | 'decline' | null
  const [submitError, setSubmitError] = useState(null);
  const [wsConnected, setWsConnected] = useState(false);
  const [isLogoutModalOpen, setIsLogoutModalOpen] = useState(false);
  const [logoutTriggerRef, setLogoutTriggerRef] = useState(null);

  const activeSessionKeyRef = useRef(sessionKey);
  activeSessionKeyRef.current = sessionKey;

  const queueRef = useRef(queue);
  queueRef.current = queue;

  const loadStatusRef = useRef(loadStatus);
  loadStatusRef.current = loadStatus;

  const queueSignatureRef = useRef('');
  const clockOffsetRef = useRef(0);
  const inFlightFetchRef = useRef(null);
  const pendingFollowUpRef = useRef(false);
  const lastFetchCompletedAtRef = useRef(0);
  const abortControllerRef = useRef(null);
  const submittingRef = useRef(false);
  const debounceTimerRef = useRef(null);
  const lastFocusSyncRef = useRef(0);
  const broadcastChannelRef = useRef(null);
  const hasWsConnectedOnceRef = useRef(false);

  const activeItem = queue.length > 0 ? queue[0] : null;

  const applyQueueIfChanged = useCallback((nextQueue) => {
    const nextSig = getPendingQueueSignature(nextQueue);
    if (nextSig !== queueSignatureRef.current) {
      queueSignatureRef.current = nextSig;
      setQueue(nextQueue);
    }
  }, []);

  const postCrossTabRevalidate = useCallback(
    (ticketId = null) => {
      if (!broadcastChannelRef.current || !userId || !orgId) return;
      try {
        broadcastChannelRef.current.postMessage({
          type: 'revalidate_pending_acks',
          userId,
          organizationId: orgId,
          ticketId,
        });
      } catch {
        // Ignore BroadcastChannel serialization/closed errors
      }
    },
    [userId, orgId]
  );

  const fetchPendingAcknowledgments = useCallback(
    async ({ silent = true, force = false } = {}) => {
      if (!isWorkspaceReady || !sessionKey) {
        queueSignatureRef.current = '';
        setQueue([]);
        setLoadStatus('idle');
        setLoadError(null);
        setSubmitError(null);
        return [];
      }

      // Coalesce overlapping requests within the same user/org session
      if (inFlightFetchRef.current && inFlightFetchRef.current.sessionKey === sessionKey) {
        if (force) {
          pendingFollowUpRef.current = true;
        }
        return inFlightFetchRef.current.promise;
      }

      const requestSessionKey = sessionKey;
      const requestOrgId = orgId;
      const controller = new AbortController();
      abortControllerRef.current = controller;

      const showRevalidatingIndicator =
        silent && (queueRef.current.length > 0 || loadStatusRef.current === 'error');

      if (!silent && loadStatusRef.current !== 'ready') {
        setLoadStatus('loading');
        setLoadError(null);
      } else if (showRevalidatingIndicator) {
        setIsRevalidating(true);
      }

      const runPromise = (async () => {
        try {
          const data = await ticketsService.getPendingAcknowledgments({
            signal: controller.signal,
          });

          if (controller.signal.aborted || activeSessionKeyRef.current !== requestSessionKey) {
            return null;
          }

          if (data?.server_time) {
            const srvMs = Date.parse(data.server_time);
            if (Number.isFinite(srvMs)) {
              const nextOffset = srvMs - Date.now();
              if (Math.abs(nextOffset - clockOffsetRef.current) > 2000) {
                clockOffsetRef.current = nextOffset;
                setServerClockOffsetMs(nextOffset);
              }
            }
          }

          const reconciled = reconcilePendingAcksFromServer({
            serverItems: data?.items || [],
            currentOrgId: requestOrgId,
          });
          applyQueueIfChanged(reconciled);
          setLoadStatus('ready');
          setLoadError(null);
          if (reconciled.length === 0) {
            setSubmitError(null);
          }
          lastFetchCompletedAtRef.current = Date.now();
          return reconciled;
        } catch (err) {
          if (
            err?.name === 'CanceledError' ||
            err?.code === 'ERR_CANCELED' ||
            activeSessionKeyRef.current !== requestSessionKey
          ) {
            return null;
          }

          if (err?.response?.status === 401 || err?.response?.status === 403) {
            // Session / membership invalidation is handled by api/AuthContext
            queueSignatureRef.current = '';
            setQueue([]);
            setLoadStatus('idle');
            setLoadError(null);
            setSubmitError(null);
            return [];
          }

          // Never clear existing pending alerts or treat unknown initial status as empty!
          const msg = extractAckErrorMessage(
            err,
            'Unable to verify pending ticket assignments. Check your connection and retry.'
          );
          if (loadStatusRef.current !== 'ready' && queueRef.current.length === 0) {
            setLoadStatus('error');
            setLoadError(msg);
          }
          return null;
        } finally {
          if (inFlightFetchRef.current?.promise === runPromise) {
            inFlightFetchRef.current = null;
          }
          if (activeSessionKeyRef.current === requestSessionKey) {
            setIsRevalidating(false);
          }
          if (
            pendingFollowUpRef.current &&
            activeSessionKeyRef.current === requestSessionKey
          ) {
            pendingFollowUpRef.current = false;
            Promise.resolve().then(() => {
              if (activeSessionKeyRef.current === requestSessionKey) {
                fetchPendingAcknowledgments({ silent: true, force: false });
              }
            });
          }
        }
      })();

      inFlightFetchRef.current = { sessionKey: requestSessionKey, promise: runPromise };
      return runPromise;
    },
    [isWorkspaceReady, sessionKey, orgId, applyQueueIfChanged]
  );

  const scheduleRevalidate = useCallback(
    (delayMs = 150) => {
      if (!isWorkspaceReady) return;
      if (debounceTimerRef.current) {
        clearTimeout(debounceTimerRef.current);
      }
      debounceTimerRef.current = setTimeout(() => {
        debounceTimerRef.current = null;
        fetchPendingAcknowledgments({ silent: true, force: true });
      }, delayMs);
    },
    [isWorkspaceReady, fetchPendingAcknowledgments]
  );

  // Reset queue immediately on auth/org transition, fetch fresh authoritative list,
  // and subscribe to targeted WebSocket updates (with reconnect revalidation).
  useEffect(() => {
    queueSignatureRef.current = '';
    setQueue([]);
    setLoadStatus(isWorkspaceReady ? 'loading' : 'idle');
    setLoadError(null);
    setSubmitError(null);
    setWsConnected(false);
    hasWsConnectedOnceRef.current = false;
    pendingFollowUpRef.current = false;
    lastFetchCompletedAtRef.current = 0;

    if (!isWorkspaceReady) {
      setIsLogoutModalOpen(false);
    }

    if (debounceTimerRef.current) {
      clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = null;
    }
    if (abortControllerRef.current) {
      abortControllerRef.current.abort();
      abortControllerRef.current = null;
    }
    inFlightFetchRef.current = null;

    if (!isWorkspaceReady) {
      return undefined;
    }

    fetchPendingAcknowledgments({ silent: false, force: true });

    const wsCleanup = createTicketsWebSocket(
      orgId,
      (payload) => {
        if (
          isMandatoryAckEventRelevant({
            eventPayload: payload,
            currentUserId: userId,
            currentOrgId: orgId,
          })
        ) {
          scheduleRevalidate(100);
        }
      },
      (connected) => {
        const isConnected = Boolean(connected);
        setWsConnected(isConnected);
        if (isConnected) {
          // Skip redundant force refetch on initial WS connect while mount fetch is already in flight or fresh
          const isReconnect = hasWsConnectedOnceRef.current;
          hasWsConnectedOnceRef.current = true;
          if (isReconnect) {
            fetchPendingAcknowledgments({ silent: true, force: true });
          } else if (!inFlightFetchRef.current && Date.now() - lastFetchCompletedAtRef.current > 5000) {
            fetchPendingAcknowledgments({ silent: true, force: false });
          }
        }
      }
    );

    return () => {
      if (debounceTimerRef.current) {
        clearTimeout(debounceTimerRef.current);
        debounceTimerRef.current = null;
      }
      if (abortControllerRef.current) {
        abortControllerRef.current.abort();
        abortControllerRef.current = null;
      }
      inFlightFetchRef.current = null;
      pendingFollowUpRef.current = false;
      safeCloseWebSocket(wsCleanup);
    };
  }, [isWorkspaceReady, userId, orgId, fetchPendingAcknowledgments, scheduleRevalidate]);

  // Cross-tab synchronization via BroadcastChannel (never using localStorage as truth)
  useEffect(() => {
    if (!isWorkspaceReady || typeof BroadcastChannel === 'undefined') {
      broadcastChannelRef.current = null;
      return undefined;
    }

    const channel = new BroadcastChannel(MANDATORY_ACK_CHANNEL_NAME);
    broadcastChannelRef.current = channel;

    channel.onmessage = (event) => {
      const msg = event?.data;
      if (
        isMandatoryAckEventRelevant({
          eventPayload: msg,
          currentUserId: userId,
          currentOrgId: orgId,
        })
      ) {
        fetchPendingAcknowledgments({ silent: true, force: true });
      }
    };

    return () => {
      broadcastChannelRef.current = null;
      try {
        channel.close();
      } catch {
        // Ignore close error
      }
    };
  }, [isWorkspaceReady, userId, orgId, fetchPendingAcknowledgments]);

  // Bounded periodic revalidation:
  // - 15s fallback polling when WebSocket is unavailable
  // - 60s lightweight safety-net revalidation when WebSocket is connected (covers missed events & multi-worker sync)
  useEffect(() => {
    if (!isWorkspaceReady) return undefined;

    const intervalMs = wsConnected
      ? MANDATORY_ACK_CONNECTED_REVALIDATE_MS
      : MANDATORY_ACK_POLL_INTERVAL_MS;

    const timer = setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
        return;
      }
      if (submittingRef.current || inFlightFetchRef.current) {
        return;
      }
      if (Date.now() - lastFetchCompletedAtRef.current < 5000) {
        return;
      }
      fetchPendingAcknowledgments({ silent: true, force: false });
    }, intervalMs);

    return () => clearInterval(timer);
  }, [isWorkspaceReady, wsConnected, fetchPendingAcknowledgments]);

  // Window & document revalidation triggers (local actions, focus/visibility, revocation)
  useEffect(() => {
    if (typeof window === 'undefined') return undefined;

    const handleLocalRevalidate = () => {
      scheduleRevalidate(80);
    };

    const handleFocusOrVisibility = () => {
      if (!isWorkspaceReady) return;
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      const now = Date.now();
      if (now - lastFocusSyncRef.current < 3000) return;
      lastFocusSyncRef.current = now;
      fetchPendingAcknowledgments({ silent: true, force: false });
    };

    const handleRevoked = () => {
      if (abortControllerRef.current) {
        abortControllerRef.current.abort();
      }
      inFlightFetchRef.current = null;
      pendingFollowUpRef.current = false;
      queueSignatureRef.current = '';
      setQueue([]);
      setLoadStatus('idle');
      setLoadError(null);
      setSubmitError(null);
      setIsLogoutModalOpen(false);
    };

    window.addEventListener('mandatory-ack-revalidate', handleLocalRevalidate);
    window.addEventListener('ticket-updated', handleLocalRevalidate);
    window.addEventListener('ticket-deleted', handleLocalRevalidate);
    window.addEventListener('workspace-access-revoked', handleRevoked);
    window.addEventListener('focus', handleFocusOrVisibility);
    document.addEventListener('visibilitychange', handleFocusOrVisibility);

    return () => {
      window.removeEventListener('mandatory-ack-revalidate', handleLocalRevalidate);
      window.removeEventListener('ticket-updated', handleLocalRevalidate);
      window.removeEventListener('ticket-deleted', handleLocalRevalidate);
      window.removeEventListener('workspace-access-revoked', handleRevoked);
      window.removeEventListener('focus', handleFocusOrVisibility);
      document.removeEventListener('visibilitychange', handleFocusOrVisibility);
    };
  }, [isWorkspaceReady, scheduleRevalidate, fetchPendingAcknowledgments]);

  const acknowledgeActiveItem = useCallback(async () => {
    if (!activeItem || submittingRef.current || isSubmitting) return;

    submittingRef.current = true;
    setIsSubmitting(true);
    setSubmittingAction('accept');
    setSubmitError(null);

    const requestSessionKey = sessionKey;
    const requestOrgId = orgId;
    const targetTicketId = activeItem.ticket_id || activeItem.id;
    const targetTicketNumber = activeItem.ticket_number;
    const targetAssignmentKey = activeItem.assignment_key || null;

    try {
      const updatedTicket = await ticketsService.acceptTicket(targetTicketId, {
        version: activeItem.version,
        assignment_key: activeItem.assignment_key,
      });

      if (activeSessionKeyRef.current !== requestSessionKey) {
        return;
      }

      // Reconcile against authoritative server queue after confirmed acknowledgment
      const fresh = await fetchPendingAcknowledgments({ silent: true, force: true });
      if (activeSessionKeyRef.current !== requestSessionKey) {
        return;
      }
      if (fresh === null) {
        const filtered = queueRef.current.filter(
          (item) => (item.ticket_id || item.id) !== targetTicketId
        );
        applyQueueIfChanged(filtered);
      }

      postCrossTabRevalidate(targetTicketId);
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('ticket-updated', { detail: updatedTicket }));
        window.dispatchEvent(new CustomEvent('notifications-updated'));
      }
      toast.success(`Acknowledged ticket ${targetTicketNumber || ''}`.trim());
    } catch (err) {
      if (activeSessionKeyRef.current !== requestSessionKey) {
        return;
      }

      // Always revalidate with backend before deciding whether the item is stale or retryable
      let freshItems = null;
      try {
        const res = await ticketsService.getPendingAcknowledgments();
        if (activeSessionKeyRef.current !== requestSessionKey) {
          return;
        }
        freshItems = Array.isArray(res?.items) ? res.items : [];
      } catch {
        freshItems = null;
      }

      const resolution = resolveAckSubmissionFailure({
        error: err,
        serverItems: freshItems,
        submittedTicketId: targetTicketId,
        submittedAssignmentKey: targetAssignmentKey,
        currentOrgId: requestOrgId,
      });

      if (freshItems !== null) {
        applyQueueIfChanged(resolution.queue);
        setLoadStatus('ready');
        setLoadError(null);
      }

      if (resolution.resolvedAsInvalidated) {
        setSubmitError(null);
        postCrossTabRevalidate(targetTicketId);
        if (typeof window !== 'undefined') {
          window.dispatchEvent(new CustomEvent('notifications-updated'));
        }
        toast.info(
          `Ticket ${targetTicketNumber || ''} no longer requires acknowledgment.`.trim()
        );
      } else {
        setSubmitError(resolution.errorMessage);
      }
    } finally {
      submittingRef.current = false;
      setIsSubmitting(false);
      setSubmittingAction(null);
    }
  }, [
    activeItem,
    isSubmitting,
    sessionKey,
    orgId,
    fetchPendingAcknowledgments,
    applyQueueIfChanged,
    postCrossTabRevalidate,
    toast,
  ]);

  const declineActiveItem = useCallback(
    async (rawReason) => {
      if (!activeItem || submittingRef.current || isSubmitting) return;

      const check = validateDeclineReason(rawReason);
      if (!check.valid) {
        setSubmitError(check.error);
        return;
      }

      submittingRef.current = true;
      setIsSubmitting(true);
      setSubmittingAction('decline');
      setSubmitError(null);

      const requestSessionKey = sessionKey;
      const requestOrgId = orgId;
      const targetTicketId = activeItem.ticket_id || activeItem.id;
      const targetTicketNumber = activeItem.ticket_number;
      const targetAssignmentKey = activeItem.assignment_key || null;

      try {
        const updatedTicket = await ticketsService.declineTicket(targetTicketId, {
          reason: check.trimmed,
          version: activeItem.version,
          assignment_key: activeItem.assignment_key,
        });

        if (activeSessionKeyRef.current !== requestSessionKey) {
          return;
        }

        const fresh = await fetchPendingAcknowledgments({ silent: true, force: true });
        if (activeSessionKeyRef.current !== requestSessionKey) {
          return;
        }
        if (fresh === null) {
          const filtered = queueRef.current.filter(
            (item) => (item.ticket_id || item.id) !== targetTicketId
          );
          applyQueueIfChanged(filtered);
        }

        postCrossTabRevalidate(targetTicketId);
        if (typeof window !== 'undefined') {
          window.dispatchEvent(new CustomEvent('ticket-updated', { detail: updatedTicket }));
          window.dispatchEvent(new CustomEvent('notifications-updated'));
        }
        toast.info(`Declined ticket ${targetTicketNumber || ''} — flagged for reassignment`.trim());
      } catch (err) {
        if (activeSessionKeyRef.current !== requestSessionKey) {
          return;
        }

        let freshItems = null;
        try {
          const res = await ticketsService.getPendingAcknowledgments();
          if (activeSessionKeyRef.current !== requestSessionKey) {
            return;
          }
          freshItems = Array.isArray(res?.items) ? res.items : [];
        } catch {
          freshItems = null;
        }

        const resolution = resolveAckSubmissionFailure({
          error: err,
          serverItems: freshItems,
          submittedTicketId: targetTicketId,
          submittedAssignmentKey: targetAssignmentKey,
          currentOrgId: requestOrgId,
        });

        if (freshItems !== null) {
          applyQueueIfChanged(resolution.queue);
          setLoadStatus('ready');
          setLoadError(null);
        }

        if (resolution.resolvedAsInvalidated) {
          setSubmitError(null);
          postCrossTabRevalidate(targetTicketId);
          if (typeof window !== 'undefined') {
            window.dispatchEvent(new CustomEvent('notifications-updated'));
          }
          toast.info(
            `Ticket ${targetTicketNumber || ''} assignment was updated elsewhere.`.trim()
          );
        } else {
          setSubmitError(resolution.errorMessage);
        }
      } finally {
        submittingRef.current = false;
        setIsSubmitting(false);
        setSubmittingAction(null);
      }
    },
    [
      activeItem,
      isSubmitting,
      sessionKey,
      orgId,
      fetchPendingAcknowledgments,
      applyQueueIfChanged,
      postCrossTabRevalidate,
      toast,
    ]
  );

  const handleRequestLogout = useCallback((triggerRef) => {
    setLogoutTriggerRef(triggerRef || null);
    setIsLogoutModalOpen(true);
  }, []);

  const isLoadingInitial = loadStatus === 'loading' && queue.length === 0;

  const contextValue = useMemo(
    () => ({
      pendingActions: queue,
      activePendingAction: activeItem,
      pendingCount: queue.length,
      loadStatus,
      loadError,
      isLoading: isLoadingInitial,
      isRevalidating,
      isSubmitting,
      submittingAction,
      submitError,
      wsConnected,
      refreshPendingActions: () => fetchPendingAcknowledgments({ silent: false, force: true }),
      acknowledgeActiveItem,
      declineActiveItem,
    }),
    [
      queue,
      activeItem,
      loadStatus,
      loadError,
      isLoadingInitial,
      isRevalidating,
      isSubmitting,
      submittingAction,
      submitError,
      wsConnected,
      fetchPendingAcknowledgments,
      acknowledgeActiveItem,
      declineActiveItem,
    ]
  );

  return (
    <MandatoryActionContext.Provider value={contextValue}>
      {children}

      <MandatoryTicketAckModal
        item={activeItem}
        totalPending={queue.length}
        loadStatus={loadStatus}
        loadError={loadError}
        serverClockOffsetMs={serverClockOffsetMs}
        isSubmitting={isSubmitting}
        submittingAction={submittingAction}
        isRevalidating={isRevalidating}
        submitError={submitError}
        isLogoutModalOpen={isLogoutModalOpen}
        onAcknowledge={acknowledgeActiveItem}
        onDecline={declineActiveItem}
        onRevalidate={() => fetchPendingAcknowledgments({ silent: false, force: true })}
        onRequestLogout={handleRequestLogout}
      />

      <LogoutModal
        isOpen={isLogoutModalOpen}
        onClose={() => setIsLogoutModalOpen(false)}
        currentUser={user}
        triggerRef={logoutTriggerRef}
        overlayClassName="z-[130]"
      />
    </MandatoryActionContext.Provider>
  );
};

export default MandatoryActionProvider;
