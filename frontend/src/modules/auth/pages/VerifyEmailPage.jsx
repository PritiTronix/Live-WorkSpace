import React, { useState, useEffect, useCallback, useRef } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import {
  MailCheck,
  Key,
  CheckCircle2,
  AlertCircle,
  ArrowRight,
  ArrowLeft,
  Send,
  Mail,
} from 'lucide-react';
import { authService, getApiErrorMessage } from '../../../services/api';
import { useAuth } from '../../../context/AuthContext';
import { normalizeEmail, validateEmail } from '../../../utils/emailValidation';

/**
 * Screen 7: Live Workspace - Email Verification (Prompt 03)
 * Route: /auth/verify-email
 */
export const VerifyEmailPage = () => {
  const [searchParams] = useSearchParams();
  const queryToken = searchParams.get('token') || '';
  const { isAuthenticated, user, refreshUser } = useAuth();

  const [token, setToken] = useState(queryToken);
  const [isLoading, setIsLoading] = useState(false);
  const [verificationResult, setVerificationResult] = useState(null);
  const [errorMessage, setErrorMessage] = useState('');

  const [resendEmail, setResendEmail] = useState('');
  const [resending, setResending] = useState(false);
  const [resendFeedback, setResendFeedback] = useState(null);
  const autoVerifiedTokenRef = useRef(null);
  const inFlightVerifyTokenRef = useRef(null);

  const handleVerify = useCallback(
    async (tokenToVerify) => {
      const t = (tokenToVerify ?? token).trim();
      if (!t) {
        setErrorMessage('Please provide an email verification token.');
        return;
      }
      if (inFlightVerifyTokenRef.current === t) {
        return;
      }

      inFlightVerifyTokenRef.current = t;
      setIsLoading(true);
      setErrorMessage('');
      try {
        const response = await authService.verifyEmail(t);
        setVerificationResult({
          verified: true,
          alreadyVerified: false,
          email: response?.email,
          message: response?.message || 'Email address verified.',
        });
        if (isAuthenticated) {
          refreshUser({ force: true }).catch(() => {});
        }
      } catch (err) {
        const detail = err.response?.data?.detail;
        if (typeof detail === 'object' && detail?.already_verified) {
          setVerificationResult({
            verified: true,
            alreadyVerified: true,
            message: detail.message || 'Your email address is already verified.',
          });
          if (isAuthenticated) {
            refreshUser({ force: true }).catch(() => {});
          }
        } else {
          setErrorMessage(
            getApiErrorMessage(err, 'Verification failed. The link or token is invalid or has expired.')
          );
        }
      } finally {
        if (inFlightVerifyTokenRef.current === t) {
          inFlightVerifyTokenRef.current = null;
        }
        setIsLoading(false);
      }
    },
    [token, isAuthenticated, refreshUser]
  );

  const handleVerifyRef = useRef(handleVerify);
  handleVerifyRef.current = handleVerify;

  useEffect(() => {
    const trimmedQueryToken = queryToken.trim();
    if (trimmedQueryToken && autoVerifiedTokenRef.current !== trimmedQueryToken) {
      autoVerifiedTokenRef.current = trimmedQueryToken;
      handleVerifyRef.current(trimmedQueryToken);
    }
  }, [queryToken]);

  const handleResend = async (e) => {
    if (e) e.preventDefault();
    setResendFeedback(null);

    if (isAuthenticated) {
      setResending(true);
      try {
        const res = await authService.resendVerification();
        if (res?.verified) {
          setVerificationResult({
            verified: true,
            alreadyVerified: true,
            email: res.email,
            message: res.message || 'Email address is already verified.',
          });
          refreshUser({ force: true }).catch(() => {});
        } else {
          setResendFeedback({
            type: 'success',
            message: res?.message || 'Verification email sent. Please check your inbox.',
          });
        }
      } catch (err) {
        setResendFeedback({
          type: 'error',
          message: getApiErrorMessage(err, 'Failed to resend verification email.'),
        });
      } finally {
        setResending(false);
      }
      return;
    }

    const emailCheck = validateEmail(resendEmail, {
      requiredMessage: 'Enter your registered email address to resend verification.',
      invalidMessage: 'Please enter a valid email address.',
    });
    if (!emailCheck.valid) {
      setResendFeedback({ type: 'error', message: emailCheck.error });
      return;
    }

    setResending(true);
    try {
      const res = await authService.requestVerification(normalizeEmail(resendEmail));
      setResendFeedback({
        type: 'success',
        message: res?.message || 'If an unverified account exists for this email, a verification link has been sent.',
      });
    } catch (err) {
      setResendFeedback({
        type: 'error',
        message: getApiErrorMessage(err, 'Unable to send verification email right now.'),
      });
    } finally {
      setResending(false);
    }
  };

  const nextPath = isAuthenticated
    ? user?.organization_required
      ? '/onboarding'
      : '/workspace/dashboard'
    : '/auth/login';
  const nextLabel = isAuthenticated
    ? user?.organization_required
      ? 'Continue Onboarding'
      : 'Go to Workspace'
    : 'Proceed to Sign In';

  return (
    <div className="w-full">
      {/* Brand Header */}
      <div className="text-center mb-6">
        <div className="w-12 h-12 rounded-xl bg-canvas-lavender text-btn-primary mx-auto mb-3 flex items-center justify-center shadow-sm">
          <MailCheck className="w-6 h-6" />
        </div>
        <h1 className="font-headline text-headline-lg text-text-primary tracking-tight">
          Verify your email address
        </h1>
        <p className="font-body text-body-md text-text-secondary mt-1">
          Confirm your identity to activate access to Live Workspace
        </p>
      </div>

      {/* Success / Already Verified State */}
      {verificationResult ? (
        <div className="space-y-5 animate-in fade-in duration-200">
          <div className="p-4 rounded-xl bg-emerald-50 border border-emerald-200 text-emerald-800 flex items-start gap-3">
            <CheckCircle2 className="w-5 h-5 text-emerald-600 flex-shrink-0 mt-0.5" />
            <div className="font-body-sm text-body-sm">
              <span className="font-semibold block">
                {verificationResult.alreadyVerified ? 'Email Already Verified' : 'Email Address Verified'}
              </span>
              <span>{verificationResult.message}</span>
            </div>
          </div>

          <Link
            to={nextPath}
            className="w-full py-2.5 px-4 rounded-lg bg-btn-primary hover:bg-primary-hover text-white font-label-lg text-label-lg transition-all shadow-sm flex items-center justify-center gap-2"
          >
            <span>{nextLabel}</span>
            <ArrowRight className="w-4 h-4" />
          </Link>
        </div>
      ) : (
        <div className="space-y-4">
          {errorMessage && (
            <div className="p-3.5 rounded-xl bg-error-container/40 border border-error/20 flex items-start gap-3 text-error">
              <AlertCircle className="w-5 h-5 flex-shrink-0 mt-0.5" />
              <span className="font-body-sm text-body-sm leading-tight">{errorMessage}</span>
            </div>
          )}

          <div>
            <label className="block font-label-md text-label-md text-text-primary mb-1">
              Verification Security Token
            </label>
            <div className="relative">
              <Key className="w-4 h-4 text-text-muted absolute left-3.5 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={token}
                onChange={(e) => setToken(e.target.value)}
                placeholder="Paste verification token from your email"
                className="w-full pl-10 pr-4 py-2 rounded-lg border border-border-subtle bg-white text-text-primary placeholder:text-text-muted font-mono text-xs focus:outline-none focus:ring-2 focus:ring-primary/30 focus:border-btn-primary transition-all"
              />
            </div>
          </div>

          <button
            type="button"
            disabled={isLoading || !token.trim()}
            onClick={() => handleVerify(token)}
            className="w-full py-2.5 px-4 rounded-lg bg-btn-primary hover:bg-primary-hover text-white font-label-lg text-label-lg transition-all shadow-sm focus:outline-none focus:ring-2 focus:ring-primary/30 disabled:opacity-60 flex items-center justify-center gap-2 cursor-pointer"
          >
            {isLoading && (
              <span className="w-4 h-4 border-2 border-white border-t-transparent rounded-full animate-spin" />
            )}
            <span>{isLoading ? 'Verifying Email...' : 'Verify Email'}</span>
          </button>

          {/* Resend Verification Section */}
          <div className="pt-4 border-t border-border-subtle/60 space-y-2.5">
            <p className="text-xs font-medium text-text-secondary">
              Need a new verification link?
            </p>
            {isAuthenticated ? (
              <button
                type="button"
                disabled={resending}
                onClick={handleResend}
                className="w-full py-2 px-3.5 rounded-lg border border-border-subtle bg-canvas-main hover:bg-canvas-lavender text-text-primary text-xs font-semibold transition-colors flex items-center justify-center gap-2 disabled:opacity-60 cursor-pointer"
              >
                <Send className={`w-3.5 h-3.5 text-btn-primary ${resending ? 'animate-pulse' : ''}`} />
                <span>{resending ? 'Sending Verification Email...' : `Resend Verification Email (${user?.email})`}</span>
              </button>
            ) : (
              <form onSubmit={handleResend} className="flex flex-col sm:flex-row gap-2">
                <div className="relative flex-1">
                  <Mail className="w-3.5 h-3.5 text-text-muted absolute left-3 top-1/2 -translate-y-1/2" />
                  <input
                    type="email"
                    value={resendEmail}
                    onChange={(e) => setResendEmail(e.target.value)}
                    placeholder="Enter your email"
                    className="w-full pl-8 pr-3 py-2 rounded-lg border border-border-subtle bg-white text-text-primary placeholder:text-text-muted text-xs focus:outline-none focus:ring-2 focus:ring-primary/30"
                  />
                </div>
                <button
                  type="submit"
                  disabled={resending}
                  className="px-3.5 py-2 rounded-lg border border-border-subtle bg-canvas-main hover:bg-canvas-lavender text-text-primary text-xs font-semibold transition-colors flex items-center justify-center gap-1.5 disabled:opacity-60 cursor-pointer shrink-0"
                >
                  <Send className={`w-3.5 h-3.5 text-btn-primary ${resending ? 'animate-pulse' : ''}`} />
                  <span>{resending ? 'Sending...' : 'Resend Link'}</span>
                </button>
              </form>
            )}

            {resendFeedback && (
              <p
                className={`text-xs font-medium ${
                  resendFeedback.type === 'success' ? 'text-emerald-700' : 'text-error'
                }`}
              >
                {resendFeedback.message}
              </p>
            )}
          </div>

          <div className="pt-2 text-center border-t border-border-subtle/60">
            <Link
              to="/auth/login"
              className="inline-flex items-center gap-1.5 font-label-md text-label-md text-text-secondary hover:text-text-primary transition-colors"
            >
              <ArrowLeft className="w-4 h-4" />
              <span>Back to sign in</span>
            </Link>
          </div>
        </div>
      )}
    </div>
  );
};

export default VerifyEmailPage;
