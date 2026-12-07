import React, { useCallback, useContext, useEffect, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import {
  ArrowLeft,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Clock,
  Edit3,
  Eye,
  FileText,
  History,
  Lock,
  RotateCcw,
  Send,
  ShieldCheck,
  User as UserIcon,
} from 'lucide-react';
import { AuthContext } from '../../../context/AuthContext';
import { authService } from '../../../services/api';
import { createTicketsWebSocket } from '../../../services/ticketsService';
import ConfirmationDialog from '../../design-system/components/ConfirmationDialog';
import ErrorState from '../../design-system/components/ErrorState';
import Modal from '../../design-system/components/Modal';
import { SkeletonCard } from '../../design-system/components/Skeleton';
import RcaFormModal from '../components/RcaFormModal';
import { rcaService } from '../services/rcaService';
import {
  MIN_RETURN_FEEDBACK_LENGTH,
  canUserApproveRca,
  canUserCloseRca,
  canUserEditRca,
  canUserReturnRcaToDraft,
  canUserSubmitRca,
  getRcaSeverityMeta,
  getRcaStatusMeta,
  validateReturnFeedback,
} from '../utils/rcaPermissions';

function formatDateTime(value) {
  if (!value) return null;
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return null;
  return d.toLocaleString([], {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function formatAuditAction(action) {
  const map = {
    rca_created: 'Draft Created',
    rca_updated: 'Draft Updated',
    rca_submitted: 'Submitted for Review',
    rca_returned_to_draft: 'Changes Requested (Returned to Draft)',
    rca_approved: 'Approved & Signed Off',
    rca_closed: 'RCA Closed',
  };
  return map[action] || String(action || '').replace(/_/g, ' ');
}

export const RcaDetailPage = () => {
  const { rcaId } = useParams();
  const navigate = useNavigate();
  const authContext = useContext(AuthContext);
  const currentUser = authContext?.user || authService.getCurrentUserSync();

  const [rca, setRca] = useState(null);
  const [loading, setLoading] = useState(true);
  const [errorState, setErrorState] = useState(null);
  const [actionError, setActionError] = useState(null);
  const [actionSuccess, setActionSuccess] = useState(null);

  const [versionsData, setVersionsData] = useState({
    items: [],
    total: 0,
    page: 1,
    page_size: 10,
    total_pages: 1,
    has_history: false,
  });
  const [versionsLoading, setVersionsLoading] = useState(false);
  const [versionsError, setVersionsError] = useState(null);
  const [versionsPage, setVersionsPage] = useState(1);

  const [selectedVersion, setSelectedVersion] = useState(null);
  const [versionModalLoading, setVersionModalLoading] = useState(false);
  const [versionModalError, setVersionModalError] = useState(null);

  const [isEditOpen, setIsEditOpen] = useState(false);
  const [confirmAction, setConfirmAction] = useState(null); // 'submit' | 'approve' | 'close' | null
  const [actionSubmitting, setActionSubmitting] = useState(false);
  const [isReturnModalOpen, setIsReturnModalOpen] = useState(false);
  const [returnReason, setReturnReason] = useState('');
  const [returnError, setReturnError] = useState(null);
  const [returning, setReturning] = useState(false);

  const rcaRef = useRef(null);
  useEffect(() => {
    rcaRef.current = rca;
  }, [rca]);

  const fetchVersions = useCallback(
    async (pageNum = versionsPage) => {
      if (!rcaId) return;
      try {
        setVersionsLoading(true);
        setVersionsError(null);
        const data = await rcaService.listVersions(rcaId, {
          page: pageNum,
          page_size: 10,
        });
        setVersionsData({
          items: Array.isArray(data?.items) ? data.items : [],
          total: data?.total ?? 0,
          page: data?.page ?? pageNum,
          page_size: data?.page_size ?? 10,
          total_pages: data?.total_pages ?? 1,
          has_history: Boolean(data?.has_history),
        });
      } catch (err) {
        setVersionsError(
          err?.response?.data?.detail || 'Failed to load version history.'
        );
      } finally {
        setVersionsLoading(false);
      }
    },
    [rcaId, versionsPage]
  );

  const fetchRca = useCallback(async () => {
    if (!rcaId) return;
    try {
      setLoading(true);
      setErrorState(null);
      const data = await rcaService.get(rcaId);
      setRca(data);
      await fetchVersions(versionsPage);
    } catch (err) {
      const statusCode = err?.response?.status;
      if (statusCode === 404) {
        setErrorState({
          variant: '404',
          message:
            'This RCA record could not be found or belongs to a restricted project you do not have access to.',
        });
      } else {
        setErrorState({
          variant: '500',
          message:
            err?.response?.data?.detail ||
            'Failed to load RCA record from the server.',
        });
      }
    } finally {
      setLoading(false);
    }
  }, [rcaId, fetchVersions, versionsPage]);

  useEffect(() => {
    fetchRca();
  }, [fetchRca]);

  useEffect(() => {
    const orgId = currentUser?.organization_id || '';
    if (!orgId || typeof createTicketsWebSocket !== 'function') return undefined;
    const cleanup = createTicketsWebSocket(orgId, (event) => {
      const evType = (event?.event || event?.type || '').toLowerCase();
      if (evType !== 'rca_updated') return;
      const cur = rcaRef.current;
      const eventRcaId = event?.rca_id || event?.data?.rca_id;
      const eventTicketId = event?.ticket_id || event?.data?.ticket_id;
      if (eventRcaId === rcaId || (cur && eventTicketId === cur.ticket_id)) {
        fetchRca();
      }
    });
    return () => {
      if (typeof cleanup === 'function') cleanup();
    };
  }, [rcaId, currentUser?.organization_id, fetchRca]);

  const handleOpenVersionSnapshot = async (versionNumber) => {
    if (!rcaId) return;
    setVersionModalLoading(true);
    setVersionModalError(null);
    try {
      const snapshot = await rcaService.getVersion(rcaId, versionNumber);
      setSelectedVersion(snapshot);
    } catch (err) {
      setVersionModalError(
        err?.response?.data?.detail || 'Failed to load historical version snapshot.'
      );
    } finally {
      setVersionModalLoading(false);
    }
  };

  const handleLifecycleConfirm = async () => {
    if (!rca || !confirmAction || actionSubmitting) return;
    setActionSubmitting(true);
    setActionError(null);
    setActionSuccess(null);
    const expectedPayload = { expected_version: rca.current_version ?? 0 };
    try {
      let updated;
      if (confirmAction === 'submit') {
        updated = await rcaService.submit(rca.id, expectedPayload);
        setActionSuccess(
          `RCA Version v${updated?.current_version || ''} submitted for leadership review.`
        );
      } else if (confirmAction === 'approve') {
        updated = await rcaService.approve(rca.id, expectedPayload);
        setActionSuccess('RCA approved and signed off.');
      } else if (confirmAction === 'close') {
        updated = await rcaService.close(rca.id, expectedPayload);
        setActionSuccess('RCA closed with approved version preserved.');
      }
      if (updated) {
        setRca(updated);
        await fetchVersions(1);
        setVersionsPage(1);
      }
      setConfirmAction(null);
    } catch (err) {
      const detail = err?.response?.data?.detail;
      setActionError(
        (typeof detail === 'object' && detail?.message) ||
          (typeof detail === 'string' && detail) ||
          'Action failed. Refreshing current state.'
      );
      setConfirmAction(null);
      await fetchRca();
    } finally {
      setActionSubmitting(false);
    }
  };

  const handleReturnSubmit = async (e) => {
    e.preventDefault();
    if (!rca || returning) return;
    const { isValid, error: validationErr } = validateReturnFeedback(returnReason);
    if (!isValid) {
      setReturnError(validationErr);
      return;
    }

    setReturning(true);
    setReturnError(null);
    setActionError(null);
    setActionSuccess(null);
    try {
      const updated = await rcaService.returnToDraft(rca.id, {
        reason: returnReason.trim(),
        expected_version: rca.current_version ?? 0,
      });
      setRca(updated);
      setIsReturnModalOpen(false);
      setReturnReason('');
      setActionSuccess('Changes requested and RCA returned to draft for revisions.');
      await fetchVersions(versionsPage);
    } catch (err) {
      const detail = err?.response?.data?.detail;
      const msg =
        (typeof detail === 'object' && detail?.message) ||
        (typeof detail === 'string' && detail) ||
        'Failed to return RCA to draft.';
      setReturnError(msg);
      if (err?.response?.status === 409) {
        await fetchRca();
      }
    } finally {
      setReturning(false);
    }
  };

  if (loading && !rca) {
    return (
      <div className="max-w-6xl mx-auto p-space-lg space-y-space-md">
        <SkeletonCard />
        <SkeletonCard />
      </div>
    );
  }

  if (errorState && !rca) {
    return (
      <div className="max-w-4xl mx-auto p-space-lg">
        <ErrorState
          variant={errorState.variant}
          title={errorState.variant === '404' ? 'RCA Not Found' : 'Unable to Load RCA'}
          description={errorState.message}
          onRetry={errorState.variant === '404' ? undefined : fetchRca}
          actionText={errorState.variant === '404' ? 'Back to RCA Governance' : 'Retry'}
          onAction={
            errorState.variant === '404' ? () => navigate('/workspace/rca') : undefined
          }
        />
      </div>
    );
  }

  if (!rca) return null;

  const statusMeta = getRcaStatusMeta(rca.status);
  const severityMeta = getRcaSeverityMeta(rca.severity);
  const isImmutable = ['approved', 'closed'].includes((rca.status || '').toLowerCase());
  const currentVersionNum = Number(rca.current_version || 0);

  const canEdit = canUserEditRca(currentUser, rca);
  const canSubmit = canUserSubmitRca(currentUser, rca);
  const canApprove = canUserApproveRca(currentUser, rca);
  const canReturn = canUserReturnRcaToDraft(currentUser, rca);
  const canClose = canUserCloseRca(currentUser, rca);

  const feedbackValidation = validateReturnFeedback(returnReason);

  return (
    <div className="max-w-7xl mx-auto p-space-lg space-y-space-lg pb-space-2xl">
      {/* Breadcrumb & Actions Header */}
      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
        <div className="space-y-1.5">
          <div className="flex items-center gap-2 text-xs text-text-muted">
            <Link
              to="/workspace/rca"
              className="inline-flex items-center gap-1 hover:text-primary font-medium"
            >
              <ArrowLeft className="w-3.5 h-3.5" />
              <span>RCA Governance</span>
            </Link>
            <span>/</span>
            <span className="font-mono text-text-secondary">
              RCA-{String(rca.id).slice(0, 8).toUpperCase()}
            </span>
          </div>

          <div className="flex flex-wrap items-center gap-2.5">
            <h1 className="font-headline-lg text-headline-lg text-text-primary">
              {rca.title}
            </h1>
            <span
              className={`inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full font-label-sm text-label-sm font-semibold ${statusMeta.badgeClass}`}
            >
              <span className={`w-2 h-2 rounded-full ${statusMeta.dotClass}`} />
              <span>{statusMeta.label}</span>
            </span>
            <span
              className={`px-2.5 py-0.5 rounded-md font-label-sm text-label-sm font-semibold uppercase ${severityMeta.badgeClass}`}
            >
              {severityMeta.label}
            </span>
            <span className="px-2.5 py-0.5 rounded-md bg-surface-container text-primary font-mono text-xs font-bold">
              {currentVersionNum > 0
                ? `Current Version: v${currentVersionNum}`
                : 'Draft (Unsubmitted)'}
            </span>
          </div>
        </div>

        {/* Authorized Workflow Action Bar */}
        <div className="flex flex-wrap items-center gap-2 shrink-0">
          {canEdit && (
            <button
              type="button"
              onClick={() => setIsEditOpen(true)}
              className="h-10 px-4 rounded-xl border border-border-subtle bg-surface-card hover:bg-canvas-lavender text-text-primary font-label-md text-label-md font-semibold flex items-center gap-1.5 transition-colors"
            >
              <Edit3 className="w-4 h-4" />
              <span>Edit Draft</span>
            </button>
          )}
          {canSubmit && (
            <button
              type="button"
              onClick={() => setConfirmAction('submit')}
              className="h-10 px-4 rounded-xl bg-btn-primary hover:bg-primary-hover text-on-primary font-label-md text-label-md font-semibold flex items-center gap-1.5 shadow-sm transition-colors"
            >
              <Send className="w-4 h-4" />
              <span>
                {currentVersionNum > 0 ? 'Resubmit for Review' : 'Submit for Review'}
              </span>
            </button>
          )}
          {canReturn && (
            <button
              type="button"
              onClick={() => {
                setReturnError(null);
                setReturnReason('');
                setIsReturnModalOpen(true);
              }}
              className="h-10 px-4 rounded-xl border border-amber-300 bg-amber-50 hover:bg-amber-100 text-amber-800 font-label-md text-label-md font-semibold flex items-center gap-1.5 transition-colors"
            >
              <RotateCcw className="w-4 h-4" />
              <span>Return to Draft</span>
            </button>
          )}
          {canApprove && (
            <button
              type="button"
              onClick={() => setConfirmAction('approve')}
              className="h-10 px-4 rounded-xl bg-status-resolved hover:opacity-90 text-white font-label-md text-label-md font-semibold flex items-center gap-1.5 shadow-sm transition-opacity"
            >
              <CheckCircle2 className="w-4 h-4" />
              <span>Approve RCA</span>
            </button>
          )}
          {canClose && (
            <button
              type="button"
              onClick={() => setConfirmAction('close')}
              className="h-10 px-4 rounded-xl border border-border-subtle bg-surface-card hover:bg-canvas-lavender text-text-primary font-label-md text-label-md font-semibold flex items-center gap-1.5 transition-colors"
            >
              <Lock className="w-4 h-4" />
              <span>Close RCA</span>
            </button>
          )}
        </div>
      </div>

      {/* Feedback Banners */}
      {actionError && (
        <div
          role="alert"
          className="p-3.5 rounded-xl bg-error-container text-on-error-container border border-severity-blocker/30 flex items-center justify-between text-sm"
        >
          <span>{actionError}</span>
          <button
            type="button"
            onClick={() => setActionError(null)}
            className="text-xs underline ml-4"
          >
            Dismiss
          </button>
        </div>
      )}

      {actionSuccess && (
        <div
          role="status"
          className="p-3.5 rounded-xl bg-status-resolved/10 text-status-resolved border border-status-resolved/30 flex items-center justify-between text-sm font-medium"
        >
          <span>{actionSuccess}</span>
          <button
            type="button"
            onClick={() => setActionSuccess(null)}
            className="text-xs underline ml-4"
          >
            Dismiss
          </button>
        </div>
      )}

      {rca.status === 'draft' && rca.review_feedback && (
        <div className="rounded-xl bg-amber-50 border border-amber-200 p-4 space-y-1">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="font-label-sm text-label-sm font-bold uppercase tracking-wider text-amber-900">
              Changes Requested — Working Draft Unlocked
            </span>
            <span className="text-xs text-amber-800">
              {rca.reviewed_by_name || 'Reviewer'}
              {rca.reviewed_at ? ` · ${formatDateTime(rca.reviewed_at)}` : ''}
            </span>
          </div>
          <p className="font-body-sm text-body-sm text-amber-900 whitespace-pre-wrap">
            {rca.review_feedback}
          </p>
        </div>
      )}

      {isImmutable && (
        <div className="rounded-xl bg-surface-container-low p-3.5 border border-border-subtle flex items-center gap-2.5 text-sm text-text-secondary">
          <ShieldCheck className="w-5 h-5 text-status-resolved shrink-0" />
          <span>
            This RCA is <strong>{statusMeta.label}</strong>
            {currentVersionNum > 0 ? ` (Version v${currentVersionNum})` : ''} and locked
            against silent edits to preserve post-mortem governance integrity.
          </span>
        </div>
      )}

      {/* Metadata Summary Strip */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        <div className="bg-surface-card rounded-xl p-4 border border-border-subtle shadow-sm space-y-1">
          <span className="font-label-sm text-label-sm text-text-muted uppercase tracking-wider">
            Related Ticket &amp; Project
          </span>
          <div className="pt-0.5">
            <Link
              to={`/workspace/tickets/${rca.ticket_id}`}
              className="font-mono text-sm font-bold text-primary hover:underline block"
            >
              {rca.ticket_number || rca.ticket_id}
            </Link>
            <p className="text-xs text-text-secondary truncate mt-0.5">
              {rca.ticket_title || 'Ticket title unavailable'}
            </p>
            <p className="text-xs text-text-muted mt-1">
              {rca.project_name
                ? `${rca.project_name}${rca.project_key ? ` (${rca.project_key})` : ''}`
                : 'Project unavailable'}
            </p>
          </div>
        </div>

        <div className="bg-surface-card rounded-xl p-4 border border-border-subtle shadow-sm space-y-1">
          <span className="font-label-sm text-label-sm text-text-muted uppercase tracking-wider">
            Author &amp; Submitter
          </span>
          <div className="flex items-center gap-2 pt-0.5">
            <UserIcon className="w-4 h-4 text-primary shrink-0" />
            <div className="min-w-0">
              <p className="text-sm font-semibold text-text-primary truncate">
                {rca.author_name || rca.author_id}
              </p>
              <p className="text-xs text-text-muted truncate">
                {rca.author_email || 'Author email unavailable'}
              </p>
            </div>
          </div>
          <p className="text-xs text-text-muted pt-1">
            {rca.submitted_at
              ? `Submitted ${formatDateTime(rca.submitted_at)} by ${
                  rca.submitted_by_name || rca.author_name || 'author'
                }`
              : 'Not yet submitted for review'}
          </p>
        </div>

        <div className="bg-surface-card rounded-xl p-4 border border-border-subtle shadow-sm space-y-1">
          <span className="font-label-sm text-label-sm text-text-muted uppercase tracking-wider">
            Reviewer &amp; Sign-Off
          </span>
          {rca.approved_by_id ? (
            <>
              <p className="text-sm font-semibold text-status-resolved truncate pt-0.5">
                {rca.approved_by_name || rca.approved_by_id}
              </p>
              <p className="text-xs text-text-muted truncate">
                {rca.approved_by_email || 'Verified reviewer'}
              </p>
              <p className="text-xs text-text-secondary pt-1">
                Approved: {formatDateTime(rca.approved_at) || 'Timestamp unavailable'}
              </p>
            </>
          ) : rca.reviewed_by_id ? (
            <>
              <p className="text-sm font-semibold text-amber-800 truncate pt-0.5">
                {rca.reviewed_by_name || rca.reviewed_by_id}
              </p>
              <p className="text-xs text-text-secondary pt-1">
                Reviewed: {formatDateTime(rca.reviewed_at) || 'Timestamp unavailable'}
              </p>
            </>
          ) : (
            <p className="text-sm text-text-muted pt-1">
              Pending authorized leadership sign-off.
            </p>
          )}
        </div>

        <div className="bg-surface-card rounded-xl p-4 border border-border-subtle shadow-sm space-y-1">
          <span className="font-label-sm text-label-sm text-text-muted uppercase tracking-wider">
            Timestamps
          </span>
          <div className="space-y-1 pt-0.5 text-xs text-text-secondary">
            <p className="flex items-center gap-1.5">
              <Clock className="w-3.5 h-3.5 text-text-muted shrink-0" />
              <span>
                Incident: {formatDateTime(rca.incident_date) || 'Not specified'}
              </span>
            </p>
            <p className="flex items-center gap-1.5">
              <Clock className="w-3.5 h-3.5 text-text-muted shrink-0" />
              <span>
                Updated: {formatDateTime(rca.updated_at || rca.created_at) || 'Not recorded'}
              </span>
            </p>
          </div>
        </div>
      </div>

      {/* Main Content Grid */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
        {/* Left 8 cols: Current RCA Document */}
        <div className="lg:col-span-8 space-y-5">
          {/* Impact Summary */}
          <div className="bg-surface-card rounded-2xl p-6 border border-border-subtle shadow-sm space-y-2">
            <div className="flex items-center justify-between">
              <h2 className="font-headline-sm text-headline-sm text-text-primary flex items-center gap-2">
                <FileText className="w-4 h-4 text-primary" />
                <span>Impact Summary</span>
              </h2>
              <span className="text-xs text-text-muted font-medium">
                {rca.status === 'draft' && currentVersionNum > 0
                  ? 'Working Draft (Post-Review Edits)'
                  : currentVersionNum > 0
                  ? `Version v${currentVersionNum}`
                  : 'Working Draft'}
              </span>
            </div>
            {rca.impact_summary ? (
              <p className="font-body-md text-body-md text-text-secondary whitespace-pre-wrap leading-relaxed">
                {rca.impact_summary}
              </p>
            ) : (
              <p className="font-body-sm text-body-sm text-text-muted italic">
                No impact summary recorded.
              </p>
            )}
          </div>

          {/* Root Cause & Immediate Mitigation */}
          <div className="grid grid-cols-1 md:grid-cols-2 gap-5">
            <div className="bg-surface-card rounded-2xl p-6 border border-border-subtle shadow-sm space-y-2">
              <h2 className="font-headline-sm text-headline-sm text-text-primary">
                Root Cause
              </h2>
              <p className="font-body-md text-body-md text-text-secondary whitespace-pre-wrap leading-relaxed">
                {rca.root_cause}
              </p>
            </div>

            <div className="bg-surface-card rounded-2xl p-6 border border-border-subtle shadow-sm space-y-2">
              <h2 className="font-headline-sm text-headline-sm text-text-primary">
                Immediate Mitigation
              </h2>
              <p className="font-body-md text-body-md text-text-secondary whitespace-pre-wrap leading-relaxed">
                {rca.immediate_mitigation}
              </p>
            </div>
          </div>

          {/* Structured Five Whys */}
          <div className="bg-surface-card rounded-2xl p-6 border border-border-subtle shadow-sm space-y-3">
            <h2 className="font-headline-sm text-headline-sm text-text-primary">
              Five Whys Analysis
            </h2>
            {Array.isArray(rca.five_whys) && rca.five_whys.length > 0 ? (
              <ol className="space-y-2.5">
                {rca.five_whys.map((step, idx) => (
                  <li
                    key={idx}
                    className="flex items-start gap-3 p-3 rounded-xl bg-surface-container-low border border-border-subtle/70"
                  >
                    <span className="px-2 py-0.5 rounded-md bg-surface-card border border-border-subtle font-mono text-xs font-bold text-primary shrink-0">
                      Why {idx + 1}
                    </span>
                    <span className="font-body-sm text-body-sm text-text-primary leading-relaxed">
                      {step}
                    </span>
                  </li>
                ))}
              </ol>
            ) : (
              <p className="font-body-sm text-body-sm text-text-muted italic">
                No Five Whys analysis recorded yet.
              </p>
            )}
          </div>

          {/* Preventive Actions */}
          <div className="bg-surface-card rounded-2xl p-6 border border-border-subtle shadow-sm space-y-3">
            <h2 className="font-headline-sm text-headline-sm text-text-primary">
              Preventive &amp; Corrective Actions
            </h2>
            {Array.isArray(rca.preventative_actions) &&
            rca.preventative_actions.length > 0 ? (
              <ol className="space-y-2.5">
                {rca.preventative_actions.map((act, idx) => (
                  <li
                    key={idx}
                    className="flex items-start gap-3 p-3 rounded-xl bg-canvas-main border border-border-subtle/70"
                  >
                    <span className="w-6 h-6 rounded-full bg-primary/10 text-primary font-mono text-xs font-bold flex items-center justify-center shrink-0">
                      {idx + 1}
                    </span>
                    <span className="font-body-sm text-body-sm text-text-primary leading-relaxed">
                      {act}
                    </span>
                  </li>
                ))}
              </ol>
            ) : (
              <p className="font-body-sm text-body-sm text-text-muted italic">
                No preventive actions recorded yet.
              </p>
            )}
          </div>

          {/* Incident Timeline */}
          <div className="bg-surface-card rounded-2xl p-6 border border-border-subtle shadow-sm space-y-2">
            <h2 className="font-headline-sm text-headline-sm text-text-primary">
              Incident Timeline
            </h2>
            {rca.timeline ? (
              <p className="font-mono text-xs text-text-secondary whitespace-pre-wrap leading-relaxed bg-canvas-main p-3.5 rounded-xl border border-border-subtle/70">
                {rca.timeline}
              </p>
            ) : (
              <p className="font-body-sm text-body-sm text-text-muted italic">
                No incident timeline recorded.
              </p>
            )}
          </div>
        </div>

        {/* Right 4 cols: Review Feedback, Version History & Audit Trail */}
        <div className="lg:col-span-4 space-y-5">
          {/* Review Feedback */}
          <div className="bg-surface-card rounded-2xl p-5 border border-border-subtle shadow-sm space-y-2.5">
            <h3 className="font-headline-sm text-headline-sm text-text-primary">
              Latest Review Feedback
            </h3>
            {rca.review_feedback ? (
              <div className="p-3 rounded-xl bg-surface-container-low border border-border-subtle space-y-1">
                <p className="text-xs font-semibold text-text-primary">
                  {rca.reviewed_by_name || 'Reviewer'}
                  {rca.reviewed_at ? ` · ${formatDateTime(rca.reviewed_at)}` : ''}
                </p>
                <p className="text-sm text-text-secondary whitespace-pre-wrap">
                  {rca.review_feedback}
                </p>
              </div>
            ) : (
              <p className="font-body-sm text-body-sm text-text-muted">
                No reviewer feedback recorded for the current cycle.
              </p>
            )}
          </div>

          {/* Persistent Version History */}
          <div className="bg-surface-card rounded-2xl p-5 border border-border-subtle shadow-sm space-y-3">
            <div className="flex items-center justify-between">
              <h3 className="font-headline-sm text-headline-sm text-text-primary flex items-center gap-2">
                <History className="w-4 h-4 text-primary" />
                <span>Version History</span>
              </h3>
              <span className="px-2 py-0.5 rounded-md bg-canvas-lavender text-primary font-mono text-xs font-semibold">
                {versionsData.total} {versionsData.total === 1 ? 'Version' : 'Versions'}
              </span>
            </div>

            {versionModalError && (
              <p className="text-xs text-severity-blocker">{versionModalError}</p>
            )}

            {versionsLoading ? (
              <p className="text-xs text-text-muted">Loading version history...</p>
            ) : versionsError ? (
              <div className="p-3 rounded-xl bg-error-container/40 text-on-error-container space-y-2 text-xs">
                <p>{versionsError}</p>
                <button
                  type="button"
                  onClick={() => fetchVersions(versionsPage)}
                  className="underline font-semibold"
                >
                  Retry
                </button>
              </div>
            ) : versionsData.items.length === 0 ? (
              <p className="font-body-sm text-body-sm text-text-muted">
                {rca.status === 'draft' && currentVersionNum === 0 && !rca.submitted_at
                  ? 'No submitted versions yet. Saving draft edits does not create a version; submitting for review creates Version 1.'
                  : 'Historical submitted snapshots are unavailable for this pre-existing RCA record.'}
              </p>
            ) : (
              <div className="space-y-2.5">
                {versionsData.items.map((ver) => {
                  const vMeta = getRcaStatusMeta(ver.review_status);
                  return (
                    <div
                      key={ver.id}
                      className={`p-3 rounded-xl border space-y-1.5 ${
                        ver.is_current
                          ? 'bg-surface-container-low border-primary/30'
                          : 'bg-canvas-main border-border-subtle/70'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex items-center gap-1.5">
                          <span className="font-mono text-xs font-bold text-primary">
                            v{ver.version_number}
                          </span>
                          {ver.is_current && (
                            <span className="px-1.5 py-0.5 rounded bg-primary/15 text-primary text-[10px] font-bold uppercase">
                              Current
                            </span>
                          )}
                        </div>
                        <span
                          className={`px-2 py-0.5 rounded-full text-[11px] font-semibold ${vMeta.badgeClass}`}
                        >
                          {vMeta.label}
                        </span>
                      </div>

                      <p className="text-xs text-text-secondary">
                        Submitted by {ver.submitted_by_name || ver.author_name || ver.submitted_by_id}
                      </p>
                      <p className="text-[11px] text-text-muted">
                        {formatDateTime(ver.submitted_at)}
                      </p>

                      {ver.reviewed_by_name && (
                        <p className="text-[11px] text-text-secondary">
                          Reviewed by {ver.reviewed_by_name}
                          {ver.reviewed_at ? ` · ${formatDateTime(ver.reviewed_at)}` : ''}
                        </p>
                      )}

                      {ver.review_feedback && (
                        <p className="text-xs text-amber-900 bg-amber-50 border border-amber-200/80 p-2 rounded-lg whitespace-pre-wrap">
                          {ver.review_feedback}
                        </p>
                      )}

                      <button
                        type="button"
                        disabled={versionModalLoading}
                        onClick={() => handleOpenVersionSnapshot(ver.version_number)}
                        className="mt-1 inline-flex items-center gap-1 text-xs font-semibold text-primary hover:underline disabled:opacity-50"
                      >
                        <Eye className="w-3.5 h-3.5" />
                        <span>Inspect Snapshot v{ver.version_number}</span>
                      </button>
                    </div>
                  );
                })}

                {versionsData.total_pages > 1 && (
                  <div className="flex items-center justify-between pt-1">
                    <span className="text-[11px] text-text-muted">
                      Page {versionsData.page} / {versionsData.total_pages}
                    </span>
                    <div className="flex items-center gap-1">
                      <button
                        type="button"
                        disabled={versionsData.page <= 1}
                        onClick={() => setVersionsPage((p) => Math.max(1, p - 1))}
                        className="p-1 rounded border border-border-subtle disabled:opacity-40"
                        aria-label="Previous versions page"
                      >
                        <ChevronLeft className="w-3.5 h-3.5" />
                      </button>
                      <button
                        type="button"
                        disabled={versionsData.page >= versionsData.total_pages}
                        onClick={() => setVersionsPage((p) => p + 1)}
                        className="p-1 rounded border border-border-subtle disabled:opacity-40"
                        aria-label="Next versions page"
                      >
                        <ChevronRight className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>

          {/* Real Lifecycle Audit Events */}
          <div className="bg-surface-card rounded-2xl p-5 border border-border-subtle shadow-sm space-y-3">
            <h3 className="font-headline-sm text-headline-sm text-text-primary">
              Audit Activity
            </h3>
            {Array.isArray(rca.audit_events) && rca.audit_events.length > 0 ? (
              <ul className="space-y-2.5">
                {rca.audit_events.map((ev) => (
                  <li
                    key={ev.id}
                    className="p-3 rounded-xl bg-canvas-main border border-border-subtle/70 space-y-1"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-semibold text-text-primary">
                        {formatAuditAction(ev.action)}
                      </span>
                      <span className="text-[11px] text-text-muted">
                        {formatDateTime(ev.created_at)}
                      </span>
                    </div>
                    <p className="text-xs text-text-secondary">
                      Actor: {ev.actor_name || ev.actor_id || 'System'}
                    </p>
                    {ev.reason && (
                      <p className="text-xs text-amber-800 bg-amber-50 p-2 rounded-lg mt-1">
                        {ev.reason}
                      </p>
                    )}
                  </li>
                ))}
              </ul>
            ) : (
              <p className="font-body-sm text-body-sm text-text-muted">
                No audit events recorded for this RCA yet.
              </p>
            )}
          </div>
        </div>
      </div>

      {/* Read-Only Historical Version Snapshot Modal */}
      <Modal
        isOpen={Boolean(selectedVersion)}
        onClose={() => setSelectedVersion(null)}
        title={
          selectedVersion
            ? `Version v${selectedVersion.version_number} — Read-Only Snapshot`
            : 'Version Snapshot'
        }
        subtitle={
          selectedVersion
            ? `Submitted ${formatDateTime(selectedVersion.submitted_at) || ''} by ${
                selectedVersion.submitted_by_name || selectedVersion.author_name || 'Author'
              }`
            : ''
        }
        icon="history"
        size="xl"
      >
        {selectedVersion && (
          <div className="space-y-4">
            <div className="p-3 rounded-xl bg-surface-container-low border border-border-subtle flex flex-wrap items-center justify-between gap-2 text-xs">
              <div className="flex items-center gap-2">
                <Lock className="w-4 h-4 text-primary" />
                <span className="font-semibold text-text-primary">
                  Immutable Historical Snapshot
                </span>
                {selectedVersion.is_current && (
                  <span className="px-2 py-0.5 rounded bg-primary/15 text-primary font-bold uppercase text-[10px]">
                    Current Version
                  </span>
                )}
              </div>
              <span
                className={`px-2.5 py-0.5 rounded-full font-semibold ${
                  getRcaStatusMeta(selectedVersion.review_status).badgeClass
                }`}
              >
                {getRcaStatusMeta(selectedVersion.review_status).label}
              </span>
            </div>

            {selectedVersion.review_feedback && (
              <div className="p-3.5 rounded-xl bg-amber-50 border border-amber-200 space-y-1">
                <p className="text-xs font-bold text-amber-900 uppercase">
                  Reviewer Feedback ({selectedVersion.reviewed_by_name || 'Reviewer'}
                  {selectedVersion.reviewed_at
                    ? ` · ${formatDateTime(selectedVersion.reviewed_at)}`
                    : ''}
                  )
                </p>
                <p className="text-sm text-amber-900 whitespace-pre-wrap">
                  {selectedVersion.review_feedback}
                </p>
              </div>
            )}

            <div className="grid grid-cols-1 md:grid-cols-2 gap-3 text-sm">
              <div className="p-3 rounded-xl bg-canvas-main border border-border-subtle">
                <span className="text-xs text-text-muted uppercase block">Title</span>
                <p className="font-semibold text-text-primary mt-0.5">
                  {selectedVersion.title}
                </p>
              </div>
              <div className="p-3 rounded-xl bg-canvas-main border border-border-subtle">
                <span className="text-xs text-text-muted uppercase block">
                  Severity &amp; Incident Date
                </span>
                <p className="font-semibold text-text-primary mt-0.5 uppercase">
                  {selectedVersion.severity}
                  {selectedVersion.incident_date
                    ? ` · ${formatDateTime(selectedVersion.incident_date)}`
                    : ''}
                </p>
              </div>
            </div>

            <div className="p-3.5 rounded-xl bg-canvas-main border border-border-subtle space-y-1">
              <span className="text-xs text-text-muted uppercase block">Impact Summary</span>
              <p className="text-sm text-text-secondary whitespace-pre-wrap">
                {selectedVersion.impact_summary || 'No impact summary recorded.'}
              </p>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
              <div className="p-3.5 rounded-xl bg-canvas-main border border-border-subtle space-y-1">
                <span className="text-xs text-text-muted uppercase block">Root Cause</span>
                <p className="text-sm text-text-secondary whitespace-pre-wrap">
                  {selectedVersion.root_cause}
                </p>
              </div>
              <div className="p-3.5 rounded-xl bg-canvas-main border border-border-subtle space-y-1">
                <span className="text-xs text-text-muted uppercase block">
                  Immediate Mitigation
                </span>
                <p className="text-sm text-text-secondary whitespace-pre-wrap">
                  {selectedVersion.immediate_mitigation}
                </p>
              </div>
            </div>

            <div className="p-3.5 rounded-xl bg-canvas-main border border-border-subtle space-y-2">
              <span className="text-xs text-text-muted uppercase block">
                Five Whys ({selectedVersion.five_whys?.length || 0})
              </span>
              {selectedVersion.five_whys?.length > 0 ? (
                <ol className="space-y-1.5 text-sm text-text-primary">
                  {selectedVersion.five_whys.map((w, i) => (
                    <li key={i}>
                      <strong className="font-mono text-xs text-primary">Why {i + 1}:</strong>{' '}
                      {w}
                    </li>
                  ))}
                </ol>
              ) : (
                <p className="text-xs text-text-muted italic">None recorded.</p>
              )}
            </div>

            <div className="p-3.5 rounded-xl bg-canvas-main border border-border-subtle space-y-2">
              <span className="text-xs text-text-muted uppercase block">
                Preventive Actions ({selectedVersion.preventative_actions?.length || 0})
              </span>
              {selectedVersion.preventative_actions?.length > 0 ? (
                <ol className="list-decimal list-inside space-y-1 text-sm text-text-primary">
                  {selectedVersion.preventative_actions.map((a, i) => (
                    <li key={i}>{a}</li>
                  ))}
                </ol>
              ) : (
                <p className="text-xs text-text-muted italic">None recorded.</p>
              )}
            </div>

            <div className="p-3.5 rounded-xl bg-canvas-main border border-border-subtle space-y-1">
              <span className="text-xs text-text-muted uppercase block">
                Incident Timeline
              </span>
              <p className="font-mono text-xs text-text-secondary whitespace-pre-wrap">
                {selectedVersion.timeline || 'No incident timeline recorded.'}
              </p>
            </div>
          </div>
        )}
      </Modal>

      {/* Edit Draft Modal */}
      <RcaFormModal
        isOpen={isEditOpen}
        onClose={() => setIsEditOpen(false)}
        existingRca={rca}
        onSuccess={async (updated, action) => {
          setRca(updated);
          setActionSuccess(
            action === 'submitted'
              ? `RCA Version v${updated?.current_version || ''} submitted for review.`
              : 'RCA draft updated.'
          );
          await fetchVersions(1);
          setVersionsPage(1);
        }}
      />

      {/* Lifecycle Confirmation Dialog */}
      <ConfirmationDialog
        isOpen={Boolean(confirmAction)}
        onClose={() => !actionSubmitting && setConfirmAction(null)}
        onConfirm={handleLifecycleConfirm}
        isLoading={actionSubmitting}
        variant={confirmAction === 'approve' ? 'success' : 'info'}
        title={
          confirmAction === 'submit'
            ? currentVersionNum > 0
              ? `Resubmit RCA as Version v${currentVersionNum + 1}?`
              : 'Submit RCA as Version v1?'
            : confirmAction === 'approve'
            ? `Approve & Sign Off RCA${currentVersionNum > 0 ? ` (v${currentVersionNum})` : ''}?`
            : 'Close Approved RCA?'
        }
        description={
          confirmAction === 'submit'
            ? 'Submitting creates an immutable submitted version snapshot and locks direct draft edits while leadership reviews.'
            : confirmAction === 'approve'
            ? 'Approving records your identity and timestamp on this version and locks the RCA against edits.'
            : 'Closing marks this approved RCA as finalized while preserving its approved version.'
        }
        confirmText={
          confirmAction === 'submit'
            ? currentVersionNum > 0
              ? 'Resubmit for Review'
              : 'Submit for Review'
            : confirmAction === 'approve'
            ? 'Approve RCA'
            : 'Close RCA'
        }
      />

      {/* Return to Draft Modal (Mandatory Reviewer Feedback) */}
      <Modal
        isOpen={isReturnModalOpen}
        onClose={() => !returning && setIsReturnModalOpen(false)}
        title="Request Changes & Return to Draft"
        subtitle="Provide mandatory reviewer feedback explaining required revisions before resubmission."
        size="md"
      >
        <form onSubmit={handleReturnSubmit} className="space-y-4">
          {returnError && (
            <div
              role="alert"
              className="p-3 rounded-lg bg-error-container text-on-error-container text-xs border border-severity-blocker/30"
            >
              {returnError}
            </div>
          )}
          <div className="space-y-1.5">
            <label
              htmlFor="rca-return-reason"
              className="font-label-md text-label-md text-text-primary font-semibold block"
            >
              Reviewer Feedback <span className="text-severity-blocker">*</span>
            </label>
            <textarea
              id="rca-return-reason"
              rows={4}
              required
              value={returnReason}
              onChange={(e) => {
                setReturnReason(e.target.value);
                if (returnError) setReturnError(null);
              }}
              placeholder={`Describe required corrections (minimum ${MIN_RETURN_FEEDBACK_LENGTH} characters)...`}
              className="w-full p-3 rounded-lg bg-canvas-main border border-border-subtle text-text-primary font-body-sm text-body-sm focus:outline-none focus:border-primary resize-y"
            />
            <p className="text-xs text-text-muted">
              This feedback is persisted on version v{currentVersionNum || 1} and notifies the author.
            </p>
          </div>
          <div className="flex items-center justify-end gap-2">
            <button
              type="button"
              disabled={returning}
              onClick={() => setIsReturnModalOpen(false)}
              className="h-9 px-4 rounded-lg border border-border-subtle bg-surface-card hover:bg-canvas-lavender text-text-primary font-label-md text-label-md"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={returning || !feedbackValidation.isValid}
              className="h-9 px-4 rounded-lg bg-amber-500 hover:bg-amber-600 text-white font-label-md text-label-md font-semibold disabled:opacity-50"
            >
              {returning ? 'Returning...' : 'Request Changes'}
            </button>
          </div>
        </form>
      </Modal>
    </div>
  );
};

export default RcaDetailPage;
