import React, { createContext, useContext, useState, useEffect, useCallback, useRef } from 'react';
import { AUTH_SYNC_CHANNEL, authService, organizationService } from '../services/api';

export const AuthContext = createContext(null);

export const useAuth = () => {
  const context = useContext(AuthContext);
  if (!context) {
    throw new Error('useAuth must be used within an AuthProvider');
  }
  return context;
};

export const AuthProvider = ({ children }) => {
  const [authState, setAuthState] = useState({
    isLoading: true,
    isAuthenticated: false,
    user: null,
    hasPendingJoinRequest: false,
    revocationNotice: null,
    error: null,
  });

  const isMountedRef = useRef(true);
  const autoRetryCountRef = useRef(0);
  const autoRetryTimerRef = useRef(null);
  const lastRevocationSyncRef = useRef(0);

  /**
   * Refreshes user session from backend GET /auth/me.
   * Options:
   * - force: clears in-flight promise and cached user to ensure an authoritative fresh check
   * - silent: updates context without flipping isLoading to true
   */
  const refreshUser = useCallback(async (options = {}) => {
    if (!options?.silent && !options?.isAutoRetry) {
      setAuthState((prev) => ({ ...prev, isLoading: true, error: null }));
    }

    try {
      const user = await authService.getMe(options);
      let hasPending = false;

      if (user?.organization_required) {
        try {
          const requests = await organizationService.myJoinRequests();
          if (Array.isArray(requests)) {
            hasPending = requests.some((req) => req.status === 'pending');
          }
        } catch {
          hasPending = false;
        }
      }

      if (isMountedRef.current) {
        autoRetryCountRef.current = 0;
        const revokedReason = user?.access_revoked_reason || null;
        setAuthState((prev) => ({
          isLoading: false,
          isAuthenticated: true,
          user,
          hasPendingJoinRequest: hasPending,
          revocationNotice:
            revokedReason && revokedReason !== 'organization_required'
              ? prev.revocationNotice || {
                  code: revokedReason,
                  message: 'Your access to the selected organization is suspended or inactive.',
                }
              : null,
          error: null,
        }));
      }
      return user;
    } catch (err) {
      const errStatus = err?.response?.status || err?.status;
      const isAuthFailure = errStatus === 401 || errStatus === 403 || errStatus === 422 || err?.cause === '401';
      if (isAuthFailure) {
        authService.setCurrentUserCache(null);
        if (isMountedRef.current) {
          autoRetryCountRef.current = 0;
          setAuthState({
            isLoading: false,
            isAuthenticated: false,
            user: null,
            hasPendingJoinRequest: false,
            revocationNotice: null,
            error: null,
          });
        }
        return null;
      }

      // Timeouts, network errors and 5xx must NOT log the user out
      if (!options?.isAutoRetry && autoRetryCountRef.current === 0) {
        autoRetryCountRef.current = 1;
        if (autoRetryTimerRef.current) {
          clearTimeout(autoRetryTimerRef.current);
        }
        autoRetryTimerRef.current = setTimeout(() => {
          autoRetryTimerRef.current = null;
          if (isMountedRef.current) {
            refreshUser({ ...options, isAutoRetry: true });
          }
        }, 800);
        return null;
      }

      if (isMountedRef.current) {
        setAuthState((prev) => ({
          ...prev,
          isLoading: false,
          error: 'We could not verify your session',
        }));
      }
      return null;
    }
  }, []);

  const logout = useCallback(async () => {
    await authService.logout();
    if (isMountedRef.current) {
      autoRetryCountRef.current = 0;
      setAuthState({
        isLoading: false,
        isAuthenticated: false,
        user: null,
        hasPendingJoinRequest: false,
        revocationNotice: null,
        error: null,
      });
    }
  }, []);

  const switchOrganization = useCallback(async (organizationId) => {
    const data = await authService.switchOrganization(organizationId);
    if (data?.user && isMountedRef.current) {
      setAuthState((prev) => ({
        ...prev,
        isLoading: false,
        isAuthenticated: true,
        user: data.user,
        revocationNotice: null,
        error: null,
      }));
    }
    return data;
  }, []);

  useEffect(() => {
    isMountedRef.current = true;
    refreshUser();

    const handleWorkspaceRevoked = (event) => {
      const detail = event?.detail || {};
      const now = Date.now();
      if (isMountedRef.current) {
        setAuthState((prev) => ({
          ...prev,
          revocationNotice:
            detail?.code && detail.code !== 'organization_required'
              ? {
                  code: detail.code,
                  message:
                    detail.message ||
                    'Your workspace access has been suspended or revoked.',
                }
              : prev.revocationNotice,
          user: prev.user
            ? {
                ...prev.user,
                organization_id: null,
                organization: null,
                organization_required: true,
                access_revoked_reason: detail?.code || prev.user.access_revoked_reason,
                memberships:
                  Array.isArray(detail?.activeOrganizations) && detail.activeOrganizations.length > 0
                    ? detail.activeOrganizations
                    : prev.user.memberships,
              }
            : prev.user,
        }));
      }
      if (now - lastRevocationSyncRef.current >= 2000) {
        lastRevocationSyncRef.current = now;
        refreshUser({ force: true, silent: true });
      }
    };

    const handleUserSync = (event) => {
      const updated = event?.detail;
      if (updated && isMountedRef.current) {
        setAuthState((prev) => ({
          ...prev,
          user: prev.user ? { ...prev.user, ...updated } : updated,
        }));
      }
    };

    let syncChannel = null;
    if (typeof BroadcastChannel !== 'undefined') {
      try {
        syncChannel = new BroadcastChannel(AUTH_SYNC_CHANNEL);
        syncChannel.onmessage = (msg) => {
          if (msg?.data?.type === 'logged_out' && isMountedRef.current) {
            if (autoRetryTimerRef.current) {
              clearTimeout(autoRetryTimerRef.current);
              autoRetryTimerRef.current = null;
            }
            autoRetryCountRef.current = 0;
            authService.setCurrentUserCache(null);
            if (typeof window !== 'undefined') {
              window.dispatchEvent(new CustomEvent('auth-session-expired'));
            }
            setAuthState({
              isLoading: false,
              isAuthenticated: false,
              user: null,
              hasPendingJoinRequest: false,
              revocationNotice: null,
              error: null,
            });
          } else if (msg?.data?.type === 'refreshed' && isMountedRef.current) {
            refreshUser({ force: true, silent: true });
          }
        };
      } catch {}
    }

    const handleSessionExpired = () => {
      if (autoRetryTimerRef.current) {
        clearTimeout(autoRetryTimerRef.current);
        autoRetryTimerRef.current = null;
      }
      if (isMountedRef.current) {
        autoRetryCountRef.current = 0;
        setAuthState({
          isLoading: false,
          isAuthenticated: false,
          user: null,
          hasPendingJoinRequest: false,
          revocationNotice: null,
          error: null,
        });
      }
    };

    window.addEventListener('workspace-access-revoked', handleWorkspaceRevoked);
    window.addEventListener('auth-session-expired', handleSessionExpired);
    window.addEventListener('user-profile-updated', handleUserSync);
    window.addEventListener('auth-user-updated', handleUserSync);
    return () => {
      isMountedRef.current = false;
      if (autoRetryTimerRef.current) {
        clearTimeout(autoRetryTimerRef.current);
        autoRetryTimerRef.current = null;
      }
      syncChannel?.close();
      window.removeEventListener('workspace-access-revoked', handleWorkspaceRevoked);
      window.removeEventListener('auth-session-expired', handleSessionExpired);
      window.removeEventListener('user-profile-updated', handleUserSync);
      window.removeEventListener('auth-user-updated', handleUserSync);
    };
  }, [refreshUser]);

  const value = {
    ...authState,
    refreshUser,
    switchOrganization,
    retry: () => {
      autoRetryCountRef.current = 0;
      return refreshUser({ force: true });
    },
    logout,
  };

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
};

export default AuthContext;
