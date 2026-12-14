import React, { useState, useEffect, useCallback } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import {
  MailCheck,
  CheckCircle2,
  AlertCircle,
  ArrowRight,
  LogIn,
  UserPlus,
  LogOut,
  Loader2,
  Key,
} from 'lucide-react';
import { useAuth } from '../../../context/AuthContext';
import { useToast } from '../../../context/ToastContext';
import { membersService } from '../../../services/membersService';
import { authService, getApiErrorMessage } from '../../../services/api';

/**
 * Route: /auth/accept-invitation?token=...
 * Allows an invited recipient to accept a single-use organization/project invitation.
 */
export const AcceptInvitationPage = () => {
  const [searchParams] = useSearchParams();
  const navigate = useNavigate();
  const toast = useToast();
  const { isLoading: authLoading, isAuthenticated, user, refreshUser } = useAuth();

  const queryToken = searchParams.get('token') || '';
  const [token, setToken] = useState(queryToken);
  const [submitting, setSubmitting] = useState(false);
  const [acceptedResult, setAcceptedResult] = useState(null);
  const [errorMessage, setErrorMessage] = useState('');
  const [autoAttempted, setAutoAttempted] = useState(false);

  const acceptPath = queryToken
    ? `/auth/accept-invitation?token=${encodeURIComponent(queryToken)}`
    : '/auth/accept-invitation';

  const handleAccept = useCallback(
    async (tokValue) => {
      const cleanToken = (tokValue || token).trim();
      if (!cleanToken) {
        setErrorMessage('Please provide a valid invitation token.');
        return;
      }

      setSubmitting(true);
      setErrorMessage('');
      try {
        const res = await membersService.acceptInvitation(cleanToken);
        const updatedUser = await refreshUser({ force: true });
        setAcceptedResult(res);
        toast.success('Invitation accepted. Workspace membership is now active.');
        setTimeout(() => {
          const dest =
            updatedUser?.onboarding_completed === false
              ? '/onboarding/profile'
              : '/workspace/dashboard';
          navigate(dest, { replace: true });
        }, 1200);
      } catch (err) {
        setErrorMessage(
          getApiErrorMessage(err, 'Unable to accept invitation. It may be invalid, expired, or issued for another email address.')
        );
      } finally {
        setSubmitting(false);
      }
    },
    [token, refreshUser, toast, navigate]
  );

  useEffect(() => {
    if (!authLoading && isAuthenticated && queryToken && !autoAttempted && !acceptedResult) {
      setAutoAttempted(true);
      handleAccept(queryToken);
    }
  }, [authLoading, isAuthenticated, queryToken, autoAttempted, acceptedResult, handleAccept]);

  const handleSwitchAccount = async () => {
    try {
      await authService.logout();
      await refreshUser({ force: true }).catch(() => {});
    } catch {
      // Proceed to login even if session already expired
    }
    navigate(`/auth/login?redirect=${encodeURIComponent(acceptPath)}`, { replace: true });
  };

  return (
    <div className="w-full">
      <div className="text-center mb-6">
        <div className="w-12 h-12 rounded-xl bg-canvas-lavender text-btn-primary mx-auto mb-3 flex items-center justify-center shadow-sm">
          <MailCheck className="w-6 h-6" />
        </div>
        <h1 className="font-headline text-headline-lg text-text-primary tracking-tight">
          Workspace Invitation
        </h1>
        <p className="font-body text-body-md text-text-secondary mt-1">
          Accept your organization invitation to collaborate in Live Workspace
        </p>
      </div>

      {authLoading ? (
        <div className="py-8 flex flex-col items-center justify-center gap-3 text-text-secondary">
          <Loader2 className="w-6 h-6 animate-spin text-btn-primary" />
          <span className="text-sm font-medium">Checking your session...</span>
        </div>
      ) : acceptedResult ? (
        <div className="space-y-5 animate-in fade-in duration-200">
          <div className="p-4 rounded-xl bg-emerald-50 border border-emerald-200 text-emerald-800 flex items-start gap-3">
            <CheckCircle2 className="w-5 h-5 text-emerald-600 flex-shrink-0 mt-0.5" />
            <div className="font-body-sm text-body-sm">
              <span className="font-semibold block">Invitation Accepted</span>
              <span>{acceptedResult.message || 'Your workspace membership is now active.'}</span>
            </div>
          </div>

          <button
            type="button"
            onClick={() => navigate('/workspace/dashboard', { replace: true })}
            className="w-full py-2.5 px-4 rounded-lg bg-btn-primary hover:bg-primary-hover text-white font-label-lg text-label-lg transition-all shadow-sm flex items-center justify-center gap-2 cursor-pointer"
          >
            <span>Enter Workspace</span>
            <ArrowRight className="w-4 h-4" />
          </button>
        </div>
      ) : !isAuthenticated ? (
        <div className="space-y-4">
          <div className="p-4 rounded-xl bg-canvas-lavender/60 border border-btn-primary/20 text-text-primary text-xs sm:text-sm leading-relaxed">
            Sign in with your invited email address—or create a new account using that exact email—to accept this invitation.
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <Link
              to={`/auth/login?redirect=${encodeURIComponent(acceptPath)}`}
              className="py-2.5 px-4 rounded-lg bg-btn-primary hover:bg-primary-hover text-white font-label-lg text-sm transition-all shadow-sm flex items-center justify-center gap-2"
            >
              <LogIn className="w-4 h-4" />
              <span>Sign In</span>
            </Link>
            <Link
              to={`/auth/register?redirect=${encodeURIComponent(acceptPath)}`}
              className="py-2.5 px-4 rounded-lg border border-border-subtle bg-white hover:bg-canvas-lavender text-text-primary font-label-lg text-sm transition-all flex items-center justify-center gap-2"
            >
              <UserPlus className="w-4 h-4" />
              <span>Create Account</span>
            </Link>
          </div>
        </div>
      ) : (
        <div className="space-y-4">
          {errorMessage && (
            <div className="p-3.5 rounded-xl bg-error-container/40 border border-error/20 flex items-start gap-3 text-error">
              <AlertCircle className="w-5 h-5 flex-shrink-0 mt-0.5" />
              <span className="font-body-sm text-body-sm leading-tight">{errorMessage}</span>
            </div>
          )}

          <div className="p-3.5 rounded-xl bg-canvas-main border border-border-subtle text-xs text-text-secondary flex items-center justify-between gap-2">
            <span className="truncate">
              Signed in as <strong className="text-text-primary">{user?.email}</strong>
            </span>
            <button
              type="button"
              onClick={handleSwitchAccount}
              className="inline-flex items-center gap-1 text-btn-primary hover:underline font-semibold shrink-0 cursor-pointer"
            >
              <LogOut className="w-3.5 h-3.5" />
              <span>Switch</span>
            </button>
          </div>

          {!queryToken && (
            <div>
              <label className="block font-label-md text-label-md text-text-primary mb-1">
                Invitation Security Token
              </label>
              <div className="relative">
                <Key className="w-4 h-4 text-text-muted absolute left-3.5 top-1/2 -translate-y-1/2" />
                <input
                  type="text"
                  value={token}
                  onChange={(e) => setToken(e.target.value)}
                  placeholder="Paste invitation token"
                  className="w-full pl-10 pr-4 py-2 rounded-lg border border-border-subtle bg-white text-text-primary placeholder:text-text-muted font-mono text-xs focus:outline-none focus:ring-2 focus:ring-primary/30 focus:border-btn-primary transition-all"
                />
              </div>
            </div>
          )}

          <button
            type="button"
            disabled={submitting || !token.trim()}
            onClick={() => handleAccept(token)}
            className="w-full py-2.5 px-4 rounded-lg bg-btn-primary hover:bg-primary-hover text-white font-label-lg text-label-lg transition-all shadow-sm disabled:opacity-60 flex items-center justify-center gap-2 cursor-pointer"
          >
            {submitting && <Loader2 className="w-4 h-4 animate-spin" />}
            <span>{submitting ? 'Accepting Invitation...' : 'Accept Invitation'}</span>
          </button>
        </div>
      )}
    </div>
  );
};

export default AcceptInvitationPage;
