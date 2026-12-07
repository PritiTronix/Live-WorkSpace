import React, { useCallback, useContext, useEffect, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import {
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Edit3,
  Eye,
  FilePlus2,
  Send,
} from 'lucide-react';
import { AuthContext } from '../../../context/AuthContext';
import { authService } from '../../../services/api';
import { projectsService } from '../../../services/projectsService';
import { createTicketsWebSocket } from '../../../services/ticketsService';
import ErrorState from '../../design-system/components/ErrorState';
import EmptyState from '../../design-system/components/EmptyState';
import { SkeletonCard } from '../../design-system/components/Skeleton';
import { useToast } from '../../../context/ToastContext';
import { resolveCollectionViewState, COLLECTION_STATES } from '../../../utils/emptyStateResolver';
import RcaFormModal from '../components/RcaFormModal';
import { rcaService } from '../services/rcaService';
import {
  canUserApproveRca,
  canUserAuthorRca,
  canUserEditRca,
  canUserSubmitRca,
  getRcaSeverityMeta,
  getRcaStatusMeta,
} from '../utils/rcaPermissions';

const STATUS_TABS = [
  { id: 'all', label: 'All' },
  { id: 'draft', label: 'Draft' },
  { id: 'under_review', label: 'Under Review' },
  { id: 'approved', label: 'Approved' },
  { id: 'closed', label: 'Closed' },
];

const SEVERITY_OPTIONS = [
  { id: 'all', label: 'All Severities' },
  { id: 'blocker', label: 'Blocker' },
  { id: 'critical', label: 'Critical' },
  { id: 'major', label: 'Major' },
  { id: 'minor', label: 'Minor' },
];

function formatShortDate(value) {
  if (!value) return null;
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return null;
  return d.toLocaleDateString([], { month: 'short', day: 'numeric', year: 'numeric' });
}

export const RcaManagementPage = () => {
  const navigate = useNavigate();
  const authContext = useContext(AuthContext);
  const toast = useToast();
  const [currentUser, setCurrentUser] = useState(
    () => authContext?.user || authService.getCurrentUserSync()
  );

  const [rcas, setRcas] = useState([]);
  const [projects, setProjects] = useState([]);
  const [summary, setSummary] = useState({
    total: 0,
    draft: 0,
    under_review: 0,
    approved: 0,
    closed: 0,
  });
  const [pagination, setPagination] = useState({
    total: 0,
    page: 1,
    page_size: 10,
    total_pages: 1,
  });

  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(null);
  const [actionError, setActionError] = useState(null);
  const [actionBusyId, setActionBusyId] = useState(null);

  const [searchQuery, setSearchQuery] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState('all');
  const [severityFilter, setSeverityFilter] = useState('all');
  const [projectFilter, setProjectFilter] = useState('all');
  const [page, setPage] = useState(1);

  const [isFormOpen, setIsFormOpen] = useState(false);
  const [editingRca, setEditingRca] = useState(null);

  useEffect(() => {
    const t = setTimeout(() => {
      setDebouncedSearch(searchQuery.trim());
      setPage(1);
    }, 250);
    return () => clearTimeout(t);
  }, [searchQuery]);

  useEffect(() => {
    let active = true;
    authService
      .getCurrentUser()
      .then((user) => {
        if (active && user) setCurrentUser(user);
      })
      .catch(() => {});

    projectsService
      .getProjects()
      .then((list) => {
        if (active && Array.isArray(list)) setProjects(list);
      })
      .catch(() => {});

    return () => {
      active = false;
    };
  }, []);

  const loadRcas = useCallback(async () => {
    try {
      setLoading(true);
      setLoadError(null);
      const data = await rcaService.listPaged({
        search: debouncedSearch || undefined,
        status: statusFilter !== 'all' ? statusFilter : undefined,
        severity: severityFilter !== 'all' ? severityFilter : undefined,
        project_id: projectFilter !== 'all' ? projectFilter : undefined,
        page,
        page_size: 10,
      });
      setRcas(Array.isArray(data?.items) ? data.items : []);
      if (data?.summary) {
        setSummary(data.summary);
      }
      setPagination({
        total: data?.total ?? 0,
        page: data?.page ?? page,
        page_size: data?.page_size ?? 10,
        total_pages: data?.total_pages ?? 1,
      });
    } catch (err) {
      setLoadError(
        err?.response?.data?.detail ||
          'Failed to load authorized RCA records. Please try again.'
      );
    } finally {
      setLoading(false);
    }
  }, [debouncedSearch, statusFilter, severityFilter, projectFilter, page]);

  useEffect(() => {
    loadRcas();
  }, [loadRcas]);

  useEffect(() => {
    const orgId = currentUser?.organization_id || '';
    if (!orgId || typeof createTicketsWebSocket !== 'function') return undefined;
    const cleanup = createTicketsWebSocket(orgId, (event) => {
      const evType = (event?.event || event?.type || '').toLowerCase();
      if (evType === 'rca_updated') {
        loadRcas();
      }
    });
    return () => {
      if (typeof cleanup === 'function') cleanup();
    };
  }, [currentUser?.organization_id, loadRcas]);

  const handleQuickAction = async (rca, actionFn) => {
    if (actionBusyId) return;
    setActionBusyId(rca.id);
    setActionError(null);
    try {
      await actionFn(rca.id, { expected_version: rca.current_version ?? 0 });
      await loadRcas();
      toast.success('RCA record updated.');
    } catch (err) {
      const detail = err?.response?.data?.detail;
      const msg =
        (typeof detail === 'object' && detail?.message) ||
        (typeof detail === 'string' && detail) ||
        'Unable to complete RCA action.';
      setActionError(msg);
      toast.error(msg);
    } finally {
      setActionBusyId(null);
    }
  };

  const canCreateAnyRca = canUserAuthorRca(currentUser, null);
  const hasActiveFilters =
    Boolean(debouncedSearch) ||
    statusFilter !== 'all' ||
    severityFilter !== 'all' ||
    projectFilter !== 'all';

  return (
    <div className="flex flex-col gap-space-lg p-space-lg max-w-7xl mx-auto">
      {/* Header */}
      <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-space-md">
        <div>
          <div className="flex items-center gap-space-sm">
            <span className="material-symbols-outlined text-[28px] text-primary">
              assessment
            </span>
            <h1 className="font-headline-lg text-headline-lg text-text-primary">
              Root Cause Analysis (RCA)
            </h1>
          </div>
          <p className="font-body-md text-body-md text-text-secondary mt-1">
            Standardized incident post-mortems, 5-Whys analysis, and preventive mitigation tracking
          </p>
        </div>

        {canCreateAnyRca && (
          <button
            type="button"
            onClick={() => {
              setEditingRca(null);
              setIsFormOpen(true);
            }}
            className="flex items-center gap-2 px-4 py-2.5 rounded-xl bg-btn-primary text-on-primary font-label-md text-label-md font-semibold hover:bg-primary-hover shadow-sm transition-all"
          >
            <FilePlus2 className="w-4 h-4" />
            <span>Draft Post-Mortem</span>
          </button>
        )}
      </div>

      {/* Real Authorized Summary Strip */}
      <div className="grid grid-cols-2 sm:grid-cols-5 gap-3">
        {[
          { key: 'total', label: 'Total RCAs', count: summary.total, filter: 'all' },
          { key: 'draft', label: 'Drafts', count: summary.draft, filter: 'draft' },
          {
            key: 'under_review',
            label: 'Under Review',
            count: summary.under_review,
            filter: 'under_review',
          },
          { key: 'approved', label: 'Approved', count: summary.approved, filter: 'approved' },
          { key: 'closed', label: 'Closed', count: summary.closed, filter: 'closed' },
        ].map((item) => {
          const isActive = statusFilter === item.filter;
          return (
            <button
              key={item.key}
              type="button"
              onClick={() => {
                setStatusFilter(item.filter);
                setPage(1);
              }}
              className={`text-left p-3.5 rounded-xl border transition-all ${
                isActive
                  ? 'bg-surface-container border-primary/40 shadow-sm'
                  : 'bg-surface-card border-border-subtle hover:bg-canvas-lavender/60'
              }`}
            >
              <span className="font-label-sm text-label-sm text-text-muted uppercase tracking-wider block">
                {item.label}
              </span>
              <span className="font-headline-md text-headline-md text-text-primary mt-1 block">
                {item.count}
              </span>
            </button>
          );
        })}
      </div>

      {/* Filters Toolbar */}
      <div className="flex flex-col lg:flex-row items-stretch lg:items-center justify-between gap-3 bg-surface-card p-4 rounded-xl border border-border-subtle shadow-sm">
        <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-3 flex-1">
          <div className="relative flex-1 max-w-md">
            <span className="material-symbols-outlined absolute left-3 top-2.5 text-text-muted text-[18px]">
              search
            </span>
            <input
              type="text"
              placeholder="Search by RCA title, root cause, ticket, or project..."
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              className="w-full h-10 pl-9 pr-4 rounded-lg bg-canvas-main border border-border-subtle text-text-primary placeholder:text-text-muted font-body-sm text-body-sm focus:outline-none focus:border-primary"
            />
          </div>

          <select
            aria-label="Filter by severity"
            value={severityFilter}
            onChange={(e) => {
              setSeverityFilter(e.target.value);
              setPage(1);
            }}
            className="h-10 px-3 rounded-lg bg-canvas-main border border-border-subtle text-text-primary font-body-sm text-body-sm focus:outline-none focus:border-primary"
          >
            {SEVERITY_OPTIONS.map((opt) => (
              <option key={opt.id} value={opt.id}>
                {opt.label}
              </option>
            ))}
          </select>

          <select
            aria-label="Filter by project"
            value={projectFilter}
            onChange={(e) => {
              setProjectFilter(e.target.value);
              setPage(1);
            }}
            className="h-10 px-3 rounded-lg bg-canvas-main border border-border-subtle text-text-primary font-body-sm text-body-sm focus:outline-none focus:border-primary max-w-xs"
          >
            <option value="all">All Accessible Projects</option>
            {projects.map((p) => (
              <option key={p.id} value={p.id}>
                {p.key ? `${p.key} — ` : ''}
                {p.name}
              </option>
            ))}
          </select>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {STATUS_TABS.map((tab) => (
            <button
              key={tab.id}
              type="button"
              onClick={() => {
                setStatusFilter(tab.id);
                setPage(1);
              }}
              className={`px-3 py-1.5 rounded-lg font-label-sm text-label-sm font-semibold transition-all ${
                statusFilter === tab.id
                  ? 'bg-btn-primary text-on-primary'
                  : 'bg-canvas-main text-text-secondary hover:text-text-primary'
              }`}
            >
              {tab.label}
            </button>
          ))}
        </div>
      </div>

      {actionError && (
        <div
          role="alert"
          className="p-3 bg-error-container border border-severity-blocker/30 text-on-error-container text-sm rounded-xl flex items-center justify-between"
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

      {/* Content */}
      {loading ? (
        <div className="space-y-4">
          <SkeletonCard />
          <SkeletonCard />
        </div>
      ) : loadError ? (
        <ErrorState
          variant="500"
          title="Unable to Load RCAs"
          description={loadError}
          onRetry={loadRcas}
        />
      ) : rcas.length === 0 ? (
        (() => {
          const rcaViewState = resolveCollectionViewState({
            loading,
            error: loadError,
            items: rcas,
            searchQuery: debouncedSearch,
            hasActiveFilters: statusFilter !== 'all' || severityFilter !== 'all' || projectFilter !== 'all',
          });
          const isSearch = rcaViewState === COLLECTION_STATES.EMPTY_SEARCH;
          const isFiltered = rcaViewState === COLLECTION_STATES.EMPTY_FILTERED;
          return (
            <EmptyState
              variant={isSearch ? 'search' : isFiltered ? 'filtered' : 'default'}
              icon="verified"
              title={
                isSearch || isFiltered ? 'No Matching RCA Records' : 'No RCA records yet'
              }
              description={
                isSearch || isFiltered
                  ? 'No authorized RCA records match your current search or filter criteria.'
                  : 'No formal Root Cause Analysis documents have been created for your accessible projects yet.'
              }
              canPerformAction={canCreateAnyRca && !isSearch && !isFiltered}
              action={{
                label: 'Create New RCA',
                onClick: () => {
                  setEditingRca(null);
                  setIsFormOpen(true);
                },
              }}
              secondaryAction={
                isSearch || isFiltered
                  ? {
                      label: 'Clear Filters',
                      onClick: () => {
                        setSearchQuery('');
                        setDebouncedSearch('');
                        setStatusFilter('all');
                        setSeverityFilter('all');
                        setProjectFilter('all');
                        setPage(1);
                      },
                    }
                  : null
              }
            />
          );
        })()
      ) : (
        <div className="space-y-4">
          {rcas.map((rca) => {
            const statusMeta = getRcaStatusMeta(rca.status);
            const severityMeta = getRcaSeverityMeta(rca.severity);
            const canEdit = canUserEditRca(currentUser, rca);
            const canSubmit = canUserSubmitRca(currentUser, rca);
            const canApprove = canUserApproveRca(currentUser, rca);
            const isBusy = actionBusyId === rca.id;

            return (
              <div
                key={rca.id}
                className="bg-surface-card p-space-lg rounded-2xl border border-border-subtle shadow-sm flex flex-col gap-4 hover:border-primary/30 transition-colors"
              >
                {/* Card Header */}
                <div className="flex flex-col md:flex-row md:items-start justify-between gap-3">
                  <div className="space-y-1.5 min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <Link
                        to={`/workspace/tickets/${rca.ticket_id}`}
                        className="px-2.5 py-0.5 rounded-md bg-canvas-lavender text-primary font-mono text-xs font-bold hover:underline"
                      >
                        {rca.ticket_number || rca.ticket_id}
                      </Link>
                      {rca.project_name && (
                        <span className="px-2 py-0.5 rounded-md bg-surface-container-low text-text-secondary text-xs font-medium">
                          {rca.project_key ? `${rca.project_key} · ` : ''}
                          {rca.project_name}
                        </span>
                      )}
                      <span
                        className={`px-2 py-0.5 rounded-md font-label-sm text-label-sm font-semibold uppercase ${severityMeta.badgeClass}`}
                      >
                        {severityMeta.label}
                      </span>
                      <span
                        className={`inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full font-label-sm text-label-sm font-semibold ${statusMeta.badgeClass}`}
                      >
                        <span className={`w-1.5 h-1.5 rounded-full ${statusMeta.dotClass}`} />
                        <span>{statusMeta.label}</span>
                      </span>
                      {Number(rca.current_version || 0) > 0 && (
                        <span className="px-2 py-0.5 rounded-md bg-surface-container text-primary font-mono text-xs font-bold">
                          v{rca.current_version}
                        </span>
                      )}
                    </div>

                    <Link
                      to={`/workspace/rca/${rca.id}`}
                      className="font-headline-sm text-headline-sm text-text-primary hover:text-primary transition-colors block truncate"
                    >
                      {rca.title}
                    </Link>

                    <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-text-muted">
                      <span>Author: {rca.author_name || rca.author_id}</span>
                      <span>
                        Updated: {formatShortDate(rca.updated_at || rca.created_at) || '—'}
                      </span>
                      <span>
                        {rca.approved_by_name
                          ? `Approved by ${rca.approved_by_name}${
                              rca.approved_at ? ` on ${formatShortDate(rca.approved_at)}` : ''
                            }`
                          : 'Pending review sign-off'}
                      </span>
                    </div>
                  </div>

                  {/* Card Actions */}
                  <div className="flex flex-wrap items-center gap-2 shrink-0">
                    <button
                      type="button"
                      onClick={() => navigate(`/workspace/rca/${rca.id}`)}
                      className="h-9 px-3 rounded-lg border border-border-subtle bg-surface-card hover:bg-canvas-lavender text-text-primary font-label-sm text-label-sm font-semibold flex items-center gap-1.5"
                    >
                      <Eye className="w-3.5 h-3.5" />
                      <span>View RCA</span>
                    </button>
                    {canEdit && (
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => {
                          setEditingRca(rca);
                          setIsFormOpen(true);
                        }}
                        className="h-9 px-3 rounded-lg border border-border-subtle bg-surface-card hover:bg-canvas-lavender text-text-primary font-label-sm text-label-sm font-semibold flex items-center gap-1.5 disabled:opacity-50"
                      >
                        <Edit3 className="w-3.5 h-3.5" />
                        <span>Edit</span>
                      </button>
                    )}
                    {canSubmit && (
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => handleQuickAction(rca, rcaService.submit)}
                        className="h-9 px-3 rounded-lg bg-btn-primary hover:bg-primary-hover text-on-primary font-label-sm text-label-sm font-semibold flex items-center gap-1.5 disabled:opacity-50"
                      >
                        <Send className="w-3.5 h-3.5" />
                        <span>Submit</span>
                      </button>
                    )}
                    {canApprove && (
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => handleQuickAction(rca, rcaService.approve)}
                        className="h-9 px-3 rounded-lg bg-status-resolved hover:opacity-90 text-white font-label-sm text-label-sm font-semibold flex items-center gap-1.5 disabled:opacity-50"
                      >
                        <CheckCircle2 className="w-3.5 h-3.5" />
                        <span>Approve</span>
                      </button>
                    )}
                  </div>
                </div>

                {/* Body Preview */}
                <div className="grid grid-cols-1 md:grid-cols-2 gap-4 pt-2 border-t border-border-subtle/70">
                  <div className="space-y-1">
                    <h4 className="font-label-sm text-label-sm text-text-muted uppercase tracking-wider">
                      Root Cause
                    </h4>
                    <p className="font-body-sm text-body-sm text-text-secondary line-clamp-2 whitespace-pre-wrap">
                      {rca.root_cause}
                    </p>
                  </div>

                  <div className="space-y-1">
                    <h4 className="font-label-sm text-label-sm text-text-muted uppercase tracking-wider">
                      Preventive Actions ({rca.preventative_actions?.length || 0})
                    </h4>
                    {Array.isArray(rca.preventative_actions) &&
                    rca.preventative_actions.length > 0 ? (
                      <ul className="space-y-0.5 text-body-sm text-text-secondary">
                        {rca.preventative_actions.slice(0, 2).map((act, i) => (
                          <li key={i} className="truncate">
                            • {act}
                          </li>
                        ))}
                        {rca.preventative_actions.length > 2 && (
                          <li className="text-xs text-primary font-medium">
                            +{rca.preventative_actions.length - 2} more action(s)
                          </li>
                        )}
                      </ul>
                    ) : (
                      <p className="font-body-sm text-body-sm text-text-muted italic">
                        No preventive actions recorded yet.
                      </p>
                    )}
                  </div>
                </div>
              </div>
            );
          })}

          {/* Pagination */}
          {pagination.total_pages > 1 && (
            <div className="flex items-center justify-between pt-2">
              <span className="text-xs text-text-muted">
                Showing page {pagination.page} of {pagination.total_pages} ({pagination.total}{' '}
                authorized RCAs)
              </span>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={pagination.page <= 1}
                  onClick={() => setPage((p) => Math.max(1, p - 1))}
                  className="h-9 px-3 rounded-lg border border-border-subtle bg-surface-card hover:bg-canvas-lavender text-text-primary text-xs font-semibold flex items-center gap-1 disabled:opacity-40"
                >
                  <ChevronLeft className="w-4 h-4" />
                  <span>Previous</span>
                </button>
                <button
                  type="button"
                  disabled={pagination.page >= pagination.total_pages}
                  onClick={() => setPage((p) => p + 1)}
                  className="h-9 px-3 rounded-lg border border-border-subtle bg-surface-card hover:bg-canvas-lavender text-text-primary text-xs font-semibold flex items-center gap-1 disabled:opacity-40"
                >
                  <span>Next</span>
                  <ChevronRight className="w-4 h-4" />
                </button>
              </div>
            </div>
          )}
        </div>
      )}

      {/* Create / Edit RCA Modal */}
      <RcaFormModal
        isOpen={isFormOpen}
        onClose={() => {
          setIsFormOpen(false);
          setEditingRca(null);
        }}
        existingRca={editingRca}
        onSuccess={() => {
          loadRcas();
        }}
      />
    </div>
  );
};

export default RcaManagementPage;
