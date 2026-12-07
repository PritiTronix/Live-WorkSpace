import React, { useState, useEffect, useCallback, useRef } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import slaService from '../../../services/slaService';
import {
  authService,
  connectNotificationsWebSocket,
  safeCloseWebSocket,
  getApiErrorMessage,
} from '../../../services/api';
import { SlaTimerPill } from '../components/SlaTimerPill';
import { SlaAlertBanner, SlaAlertDetailModal } from '../components/SlaAlertComponents';
import { useSlaClock } from '../hooks/useSlaClock';
import { useSlaAlerts } from '../hooks/useSlaAlerts';
import { formatDurationSeconds, formatTimestampInTz } from '../utils/slaHelpers';
import { SEVERITY_CONFIG, STATUS_CONFIG } from '../../tickets/constants/ticketConstants';
import ErrorState from '../../design-system/components/ErrorState';

const DATE_RANGE_OPTIONS = [
  { value: '7d', label: 'Last 7 Days' },
  { value: '30d', label: 'Last 30 Days' },
  { value: '90d', label: 'Last 90 Days' },
  { value: 'all', label: 'All Time' },
];

const SLA_STATE_FILTER_OPTIONS = [
  { value: 'all', label: 'All SLA States' },
  { value: 'active_risks', label: 'Breached & Approaching' },
  { value: 'breached', label: 'Breached Only' },
  { value: 'approaching_breach', label: 'Approaching Breach' },
  { value: 'within_sla', label: 'Within SLA' },
  { value: 'paused', label: 'Paused (On Hold)' },
  { value: 'completed', label: 'Completed' },
  { value: 'untracked', label: 'No SLA Policy / Untracked' },
];

const DONUT_COLORS = {
  within_sla: '#28C078',
  approaching_breach: '#F8A040',
  breached: '#F55354',
  paused: '#9C9CA9',
  resolution_completed: '#6040F0',
  untracked: '#C9C4D8',
};

export const SlaOverviewPage = () => {
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();

  const [dateRange, setDateRange] = useState(searchParams.get('date_range') || '30d');
  const [projectId, setProjectId] = useState(searchParams.get('project_id') || 'all');
  const [severity, setSeverity] = useState(searchParams.get('severity') || 'all');
  const [assigneeId, setAssigneeId] = useState(searchParams.get('assignee_id') || 'all');
  const [slaState, setSlaState] = useState(searchParams.get('sla_state') || 'all');
  const [search, setSearch] = useState(searchParams.get('search') || '');
  const [page, setPage] = useState(Number(searchParams.get('page')) || 1);
  const pageSize = 15;

  const [overview, setOverview] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [isRetrying, setIsRetrying] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [fetchedAtMs, setFetchedAtMs] = useState(null);

  const [dismissedAlertIds, setDismissedAlertIds] = useState(() => new Set());
  const [inspectedAlert, setInspectedAlert] = useState(null);

  const currentUser = authService.getCurrentUserSync();
  const userRole = (currentUser?.role || '').toLowerCase();
  const canConfigureSla = userRole === 'owner' || userRole === 'admin';

  const { alerts, refreshAlerts } = useSlaAlerts({
    projectId: projectId !== 'all' ? projectId : null,
    autoConnect: false,
  });

  const hasActiveTimers = Boolean(
    overview?.tickets?.some(
      (t) =>
        !['resolved', 'closed'].includes((t.status || '').toLowerCase()) &&
        !t.sla_summary?.is_paused &&
        t.sla_summary?.resolution_deadline
    )
  );
  const nowMs = useSlaClock(hasActiveTimers, 1000);

  const wsRef = useRef(null);
  const refreshTimerRef = useRef(null);

  const syncUrlParams = useCallback(
    (overrides = {}) => {
      const next = {
        date_range: dateRange,
        project_id: projectId,
        severity,
        assignee_id: assigneeId,
        sla_state: slaState,
        search,
        page: String(page),
        ...overrides,
      };
      const clean = {};
      if (next.date_range && next.date_range !== '30d') clean.date_range = next.date_range;
      if (next.project_id && next.project_id !== 'all') clean.project_id = next.project_id;
      if (next.severity && next.severity !== 'all') clean.severity = next.severity;
      if (next.assignee_id && next.assignee_id !== 'all') clean.assignee_id = next.assignee_id;
      if (next.sla_state && next.sla_state !== 'all') clean.sla_state = next.sla_state;
      if (next.search && next.search.trim()) clean.search = next.search.trim();
      if (next.page && Number(next.page) > 1) clean.page = String(next.page);
      setSearchParams(clean, { replace: true });
    },
    [dateRange, projectId, severity, assigneeId, slaState, search, page, setSearchParams]
  );

  const fetchOverview = useCallback(
    async ({ silent = false, retry = false } = {}) => {
      if (retry) {
        setIsRetrying(true);
      } else if (!silent) {
        setLoading(true);
      }
      setError(null);
      try {
        const params = {
          date_range: dateRange,
          page,
          page_size: pageSize,
        };
        if (projectId !== 'all') params.project_id = projectId;
        if (severity !== 'all') params.severity = severity;
        if (assigneeId !== 'all') params.assignee_id = assigneeId;
        if (slaState !== 'all') params.sla_state = slaState;
        if (search.trim()) params.search = search.trim();

        const data = await slaService.getOverview(params);
        setOverview(data);
        setFetchedAtMs(Date.now());
      } catch (err) {
        setError(getApiErrorMessage(err, 'Failed to load SLA overview metrics.'));
      } finally {
        setLoading(false);
        setIsRetrying(false);
      }
    },
    [dateRange, projectId, severity, assigneeId, slaState, search, page]
  );

  useEffect(() => {
    fetchOverview();
  }, [fetchOverview]);

  useEffect(() => {
    const user = authService.getCurrentUserSync();
    if (!user?.organization_id) return undefined;

    wsRef.current = connectNotificationsWebSocket((payload) => {
      const ev = (payload?.event || payload?.type || '').toLowerCase();
      if (
        ['ticket_created', 'ticket_updated', 'ticket_deleted', 'sla_config_updated'].includes(ev) ||
        (ev === 'new_notification' &&
          ['sla_warning', 'sla_breach', 'ticket_ack_overdue'].includes(
            (payload?.notification?.type || '').toLowerCase()
          ))
      ) {
        if (refreshTimerRef.current) clearTimeout(refreshTimerRef.current);
        refreshTimerRef.current = setTimeout(() => {
          fetchOverview({ silent: true });
          refreshAlerts({ silent: true });
        }, 350);
      }
    });

    return () => {
      if (refreshTimerRef.current) clearTimeout(refreshTimerRef.current);
      if (wsRef.current) {
        safeCloseWebSocket(wsRef.current);
        wsRef.current = null;
      }
    };
  }, [fetchOverview, refreshAlerts]);

  const handleResetFilters = () => {
    setDateRange('30d');
    setProjectId('all');
    setSeverity('all');
    setAssigneeId('all');
    setSlaState('all');
    setSearch('');
    setPage(1);
    setSearchParams({}, { replace: true });
  };

  const handleExportCsv = async () => {
    try {
      setExporting(true);
      const params = { date_range: dateRange };
      if (projectId !== 'all') params.project_id = projectId;
      if (severity !== 'all') params.severity = severity;
      if (assigneeId !== 'all') params.assignee_id = assigneeId;
      if (slaState !== 'all') params.sla_state = slaState;
      if (search.trim()) params.search = search.trim();
      await slaService.exportOverviewCsv(params);
    } catch (err) {
      setError(getApiErrorMessage(err, 'Failed to export SLA CSV.'));
    } finally {
      setExporting(false);
    }
  };

  const visibleAlerts = alerts.filter((a) => !dismissedAlertIds.has(a.id)).slice(0, 2);
  const kpis = overview?.kpis;
  const policy = overview?.policy;
  const stateBreakdown = overview?.state_breakdown || [];
  const severityBreakdown = overview?.severity_breakdown || [];
  const projectBreakdown = overview?.project_breakdown || [];
  const trends = overview?.trends || [];
  const tickets = overview?.tickets || [];
  const totalTickets = overview?.total_tickets ?? 0;
  const totalPages = overview?.total_pages ?? 1;

  // Donut circumference math (r = 38 -> C = 238.76)
  const radius = 38;
  const circumference = 2 * Math.PI * radius;
  const totalInScope = kpis?.total_tickets_in_scope || 0;
  let cumulativeOffset = 0;
  const donutSegments = stateBreakdown
    .filter((item) => item.count > 0 && totalInScope > 0)
    .map((item) => {
      const len = (item.count / totalInScope) * circumference;
      const seg = {
        ...item,
        dashArray: `${len.toFixed(2)} ${circumference.toFixed(2)}`,
        dashOffset: -cumulativeOffset,
        color: DONUT_COLORS[item.key] || '#9C9CA9',
      };
      cumulativeOffset += len;
      return seg;
    });

  const maxTrendTracked = Math.max(1, ...trends.map((t) => t.total_tracked || 0));

  return (
    <div className="flex flex-col w-full space-y-space-lg pb-space-2xl">
      {/* Top Command & Context Header (Prompt 50) */}
      <section className="flex flex-col lg:flex-row lg:items-center justify-between gap-space-md">
        <div className="space-y-1">
          <div className="flex items-center gap-space-xs flex-wrap">
            <span className="font-label-sm text-label-sm uppercase tracking-wider text-btn-primary bg-surface-container px-2.5 py-0.5 rounded-full font-semibold">
              SLA Telemetry
            </span>
            <span className="inline-block w-1.5 h-1.5 rounded-full bg-status-resolved" />
            <span className="font-body-sm text-body-sm text-text-muted">
              {overview?.synced_at
                ? `Synced ${formatTimestampInTz(overview.synced_at, policy?.timezone || 'UTC', {
                    includeZone: true,
                  })}`
                : 'Syncing...'}
            </span>
          </div>
          <h1 className="font-headline-xl text-headline-xl text-text-primary tracking-tight">
            SLA Overview
          </h1>
          <p className="font-body-md text-body-md text-text-secondary max-w-2xl">
            Real-time service level agreement compliance, first-response and resolution tracking, and active breach monitoring.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-space-sm">
          {policy && (
            <div className="flex items-center gap-space-xs px-3 py-2 bg-surface-container rounded-lg shadow-sm text-on-surface">
              <span className="material-symbols-outlined text-[18px] text-btn-primary">schedule</span>
              <div className="flex flex-col">
                <span className="font-label-sm text-label-sm text-text-muted leading-tight">
                  Schedule &amp; Zone
                </span>
                <span className="font-label-md text-label-md text-text-primary leading-tight">
                  {policy.working_schedule} • {policy.timezone}
                </span>
              </div>
            </div>
          )}

          {canConfigureSla && (
            <Link
              to="/workspace/settings/sla"
              className="h-10 px-3.5 bg-surface-card hover:bg-canvas-lavender text-text-primary border border-border-subtle rounded-lg font-label-md text-label-md flex items-center gap-1.5 shadow-xs transition-colors"
            >
              <span className="material-symbols-outlined text-[18px] text-btn-primary">tune</span>
              <span>Configure SLA</span>
            </Link>
          )}

          <button
            type="button"
            onClick={() => {
              fetchOverview({ retry: true });
              refreshAlerts({ silent: true });
            }}
            disabled={isRetrying}
            className="h-10 px-3.5 bg-surface-card hover:bg-canvas-lavender text-text-primary border border-border-subtle rounded-lg font-label-md text-label-md flex items-center gap-1.5 shadow-xs transition-colors cursor-pointer disabled:opacity-50"
          >
            <span className={`material-symbols-outlined text-[18px] text-btn-primary ${isRetrying ? 'animate-spin' : ''}`}>
              sync
            </span>
            <span>Refresh</span>
          </button>

          <button
            type="button"
            onClick={handleExportCsv}
            disabled={exporting || loading}
            className="h-10 px-4 bg-btn-primary hover:bg-primary-hover text-on-primary rounded-lg font-label-md text-label-md flex items-center gap-1.5 shadow-sm transition-colors cursor-pointer disabled:opacity-50"
          >
            <span className="material-symbols-outlined text-[18px]">ios_share</span>
            <span>{exporting ? 'Exporting...' : 'Export CSV'}</span>
          </button>
        </div>
      </section>

      {/* Active SLA Warning & Breach Alert Banners (Prompt 51) */}
      {visibleAlerts.length > 0 && (
        <section className="space-y-space-sm" aria-label="Active SLA Alerts">
          {visibleAlerts.map((al) => (
            <SlaAlertBanner
              key={al.id}
              alert={al}
              onInspect={(item) => setInspectedAlert(item)}
              onDismiss={(id) => setDismissedAlertIds((prev) => new Set([...prev, id]))}
            />
          ))}
        </section>
      )}

      {/* Unconfigured Organization SLA Policy Notice */}
      {policy && !policy.configured && (
        <div className="bg-surface-card border border-border-subtle rounded-xl p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3 shadow-xs">
          <div className="flex items-start sm:items-center gap-3">
            <div className="w-9 h-9 rounded-lg bg-surface-container text-btn-primary flex items-center justify-center shrink-0">
              <span className="material-symbols-outlined text-[20px]">info</span>
            </div>
            <div>
              <p className="font-label-md text-label-md text-text-primary font-semibold">
                Organization SLA Policy Not Customized
              </p>
              <p className="font-body-sm text-body-sm text-text-secondary">
                Tickets without deadlines are tracked as untracked and excluded from compliance denominators.
                {policy.warning_threshold_is_default
                  ? ` Warning threshold uses system default (${policy.warning_threshold_pct}% remaining).`
                  : ''}
              </p>
            </div>
          </div>
          {canConfigureSla && (
            <Link
              to="/workspace/settings/sla"
              className="px-3.5 py-2 rounded-lg bg-btn-primary hover:bg-primary-hover text-on-primary font-label-sm text-label-sm font-semibold whitespace-nowrap self-start sm:self-auto"
            >
              Configure SLA Policy
            </Link>
          )}
        </div>
      )}

      {/* Filter & Segmentation Bar */}
      <section className="p-space-sm bg-surface-card rounded-xl shadow-sm border border-border-subtle/50 flex flex-wrap items-center justify-between gap-space-sm">
        <div className="flex flex-wrap items-center gap-space-xs">
          <select
            aria-label="Filter by date range"
            value={dateRange}
            onChange={(e) => {
              const val = e.target.value;
              setDateRange(val);
              setPage(1);
              syncUrlParams({ date_range: val, page: '1' });
            }}
            className="h-9 px-3 bg-canvas-lavender rounded-lg text-text-primary font-label-md text-label-md border border-border-subtle/60 focus:outline-none focus:ring-1 focus:ring-btn-primary"
          >
            {DATE_RANGE_OPTIONS.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {opt.label}
              </option>
            ))}
          </select>

          <select
            aria-label="Filter by project"
            value={projectId}
            onChange={(e) => {
              const val = e.target.value;
              setProjectId(val);
              setPage(1);
              syncUrlParams({ project_id: val, page: '1' });
            }}
            className="h-9 px-3 bg-surface-container rounded-lg text-text-primary font-label-md text-label-md border border-border-subtle/60 focus:outline-none focus:ring-1 focus:ring-btn-primary"
          >
            <option value="all">All Authorized Projects</option>
            {(overview?.filter_projects || []).map((p) => (
              <option key={p.id} value={p.id}>
                {p.key} — {p.name}
              </option>
            ))}
          </select>

          <select
            aria-label="Filter by severity"
            value={severity}
            onChange={(e) => {
              const val = e.target.value;
              setSeverity(val);
              setPage(1);
              syncUrlParams({ severity: val, page: '1' });
            }}
            className="h-9 px-3 bg-surface-container rounded-lg text-text-primary font-label-md text-label-md border border-border-subtle/60 focus:outline-none focus:ring-1 focus:ring-btn-primary"
          >
            <option value="all">All Severities</option>
            <option value="blocker">Blocker (P0)</option>
            <option value="critical">Critical (P1)</option>
            <option value="major">Major (P2)</option>
            <option value="minor">Minor (P3)</option>
          </select>

          <select
            aria-label="Filter by assignee"
            value={assigneeId}
            onChange={(e) => {
              const val = e.target.value;
              setAssigneeId(val);
              setPage(1);
              syncUrlParams({ assignee_id: val, page: '1' });
            }}
            className="h-9 px-3 bg-surface-container rounded-lg text-text-primary font-label-md text-label-md border border-border-subtle/60 focus:outline-none focus:ring-1 focus:ring-btn-primary"
          >
            <option value="all">All Assignees</option>
            <option value="unassigned">Unassigned</option>
            {(overview?.filter_assignees || []).map((u) => (
              <option key={u.id} value={u.id}>
                {u.full_name}
              </option>
            ))}
          </select>

          <select
            aria-label="Filter by SLA state"
            value={slaState}
            onChange={(e) => {
              const val = e.target.value;
              setSlaState(val);
              setPage(1);
              syncUrlParams({ sla_state: val, page: '1' });
            }}
            className="h-9 px-3 bg-surface-container rounded-lg text-text-primary font-label-md text-label-md border border-border-subtle/60 focus:outline-none focus:ring-1 focus:ring-btn-primary"
          >
            {SLA_STATE_FILTER_OPTIONS.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {opt.label}
              </option>
            ))}
          </select>

          <div className="flex items-center bg-canvas-lavender rounded-lg px-2.5 h-9 border border-border-subtle/60">
            <span className="material-symbols-outlined text-[16px] text-text-muted mr-1.5">search</span>
            <input
              type="text"
              value={search}
              onChange={(e) => {
                const val = e.target.value;
                setSearch(val);
                setPage(1);
                syncUrlParams({ search: val, page: '1' });
              }}
              placeholder="Search TKT or title..."
              className="bg-transparent text-body-sm text-text-primary placeholder:text-text-muted focus:outline-none w-40"
            />
          </div>
        </div>

        <div className="flex items-center gap-3 pl-space-xs">
          <span className="font-body-sm text-body-sm text-text-muted">
            {kpis
              ? `${kpis.total_sla_tracked} SLA-tracked of ${kpis.total_tickets_in_scope} tickets${
                  kpis.untracked_tickets > 0 ? ` (${kpis.untracked_tickets} untracked)` : ''
                }`
              : 'Loading...'}
          </span>
          {(dateRange !== '30d' ||
            projectId !== 'all' ||
            severity !== 'all' ||
            assigneeId !== 'all' ||
            slaState !== 'all' ||
            search.trim() !== '') && (
            <button
              type="button"
              onClick={handleResetFilters}
              className="font-label-sm text-label-sm text-btn-primary hover:text-primary-hover underline underline-offset-2 cursor-pointer"
            >
              Reset
            </button>
          )}
        </div>
      </section>

      {loading ? (
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 xl:grid-cols-6 gap-space-md">
          {Array.from({ length: 6 }).map((_, idx) => (
            <div key={idx} className="p-4 bg-surface-card rounded-xl shadow-sm animate-pulse space-y-3 h-32">
              <div className="h-3 w-24 bg-surface-container rounded" />
              <div className="h-7 w-16 bg-surface-container rounded" />
              <div className="h-2.5 w-full bg-surface-container rounded" />
            </div>
          ))}
        </div>
      ) : error ? (
        <div className="bg-surface-card rounded-xl p-6 border border-border-subtle/50">
          <ErrorState
            variant="500"
            title="Unable to Load SLA Overview"
            description={error}
            onRetry={() => fetchOverview({ retry: true })}
            isRetrying={isRetrying}
          />
        </div>
      ) : (
        <>
          {/* 6 Key Performance Metric Cards (Prompt 50) */}
          <section className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 xl:grid-cols-6 gap-space-md">
            {/* 1. Overall SLA Compliance */}
            <div className="p-4 bg-surface-card rounded-xl shadow-sm flex flex-col justify-between">
              <div className="flex items-center justify-between">
                <span className="font-label-md text-label-md text-text-secondary">SLA Compliance</span>
                <span className="material-symbols-outlined text-btn-primary text-[18px]">verified</span>
              </div>
              <div className="mt-3">
                <div className="font-headline-lg text-headline-lg text-text-primary tracking-tight">
                  {kpis?.compliance_pct !== null && kpis?.compliance_pct !== undefined
                    ? `${kpis.compliance_pct}%`
                    : '—'}
                </div>
                <p className="font-body-sm text-body-sm text-text-muted mt-0.5">
                  {kpis?.compliance_denominator > 0
                    ? `Across ${kpis.compliance_denominator} tracked ticket${kpis.compliance_denominator === 1 ? '' : 's'}`
                    : 'No SLA-tracked tickets'}
                </p>
              </div>
              <div className="mt-3 bg-surface-container h-1.5 rounded-full overflow-hidden">
                <div
                  className="bg-status-resolved h-full rounded-full transition-all"
                  style={{ width: `${kpis?.compliance_pct ?? 0}%` }}
                />
              </div>
            </div>

            {/* 2. Response SLA Performance */}
            <div className="p-4 bg-surface-card rounded-xl shadow-sm flex flex-col justify-between">
              <div className="flex items-center justify-between">
                <span className="font-label-md text-label-md text-text-secondary">Response SLA</span>
                <span className="material-symbols-outlined text-btn-primary text-[18px]">bolt</span>
              </div>
              <div className="mt-3">
                <div className="font-headline-lg text-headline-lg text-text-primary tracking-tight">
                  {kpis?.response_sla_pct !== null && kpis?.response_sla_pct !== undefined
                    ? `${kpis.response_sla_pct}%`
                    : '—'}
                </div>
                <p className="font-body-sm text-body-sm text-text-muted mt-0.5">
                  {kpis?.response_sla_denominator > 0
                    ? `${kpis.response_met_count}/${kpis.response_sla_denominator} met`
                    : 'No response targets'}
                </p>
              </div>
              <p className="mt-3 font-mono text-[11px] text-text-secondary">
                Avg First Resp: {kpis?.avg_first_response_formatted || '—'}
              </p>
            </div>

            {/* 3. Resolution SLA Performance */}
            <div className="p-4 bg-surface-card rounded-xl shadow-sm flex flex-col justify-between">
              <div className="flex items-center justify-between">
                <span className="font-label-md text-label-md text-text-secondary">Resolution SLA</span>
                <span className="material-symbols-outlined text-status-resolved text-[18px]">timer</span>
              </div>
              <div className="mt-3">
                <div className="font-headline-lg text-headline-lg text-text-primary tracking-tight">
                  {kpis?.resolution_sla_pct !== null && kpis?.resolution_sla_pct !== undefined
                    ? `${kpis.resolution_sla_pct}%`
                    : '—'}
                </div>
                <p className="font-body-sm text-body-sm text-text-muted mt-0.5">
                  {kpis?.resolution_sla_denominator > 0
                    ? `${kpis.resolution_met_count}/${kpis.resolution_sla_denominator} met`
                    : 'No resolution deadlines'}
                </p>
              </div>
              <p className="mt-3 font-mono text-[11px] text-text-secondary">
                Avg Resolution: {kpis?.avg_resolution_formatted || '—'}
              </p>
            </div>

            {/* 4. Within SLA */}
            <button
              type="button"
              onClick={() => {
                const next = slaState === 'within_sla' ? 'all' : 'within_sla';
                setSlaState(next);
                setPage(1);
                syncUrlParams({ sla_state: next, page: '1' });
              }}
              className={`p-4 bg-surface-card rounded-xl shadow-sm flex flex-col justify-between text-left hover:shadow-md transition-all cursor-pointer border ${
                slaState === 'within_sla' ? 'border-status-resolved' : 'border-transparent'
              }`}
            >
              <div className="flex items-center justify-between">
                <span className="font-label-md text-label-md text-text-secondary">Within SLA</span>
                <span className="material-symbols-outlined text-status-resolved text-[18px]">check_circle</span>
              </div>
              <div className="mt-3">
                <div className="font-headline-lg text-headline-lg text-status-resolved tracking-tight">
                  {kpis?.within_sla_count ?? 0}
                </div>
                <p className="font-body-sm text-body-sm text-text-muted mt-0.5">
                  Active healthy tickets
                </p>
              </div>
              <p className="mt-3 font-body-sm text-body-sm text-text-secondary">
                {kpis?.paused_count ?? 0} paused on hold
              </p>
            </button>

            {/* 5. Approaching Breach */}
            <button
              type="button"
              onClick={() => {
                const next = slaState === 'approaching_breach' ? 'all' : 'approaching_breach';
                setSlaState(next);
                setPage(1);
                syncUrlParams({ sla_state: next, page: '1' });
              }}
              className={`p-4 bg-surface-card rounded-xl shadow-sm flex flex-col justify-between text-left hover:shadow-md transition-all cursor-pointer border ${
                slaState === 'approaching_breach' ? 'border-status-on-hold' : 'border-transparent'
              }`}
            >
              <div className="flex items-center justify-between">
                <span className="font-label-md text-label-md text-text-secondary">Approaching</span>
                {kpis?.approaching_breach_count > 0 && (
                  <span className="w-2 h-2 rounded-full bg-status-on-hold animate-ping" />
                )}
              </div>
              <div className="mt-3">
                <div className="font-headline-lg text-headline-lg text-status-on-hold tracking-tight">
                  {kpis?.approaching_breach_count ?? 0}
                </div>
                <p className="font-body-sm text-body-sm text-text-muted mt-0.5">
                  ≤{policy?.warning_threshold_pct ?? 25}% window left
                </p>
              </div>
              <p className="mt-3 font-body-sm text-body-sm text-tertiary-container font-medium">
                {kpis?.at_risk_urgent_count ?? 0} urgent (&lt;15m)
              </p>
            </button>

            {/* 6. Breached / Overdue */}
            <button
              type="button"
              onClick={() => {
                const next = slaState === 'breached' ? 'all' : 'breached';
                setSlaState(next);
                setPage(1);
                syncUrlParams({ sla_state: next, page: '1' });
              }}
              className={`p-4 bg-surface-card rounded-xl shadow-sm flex flex-col justify-between text-left hover:shadow-md transition-all cursor-pointer border ${
                slaState === 'breached' ? 'border-severity-blocker' : 'border-transparent'
              }`}
            >
              <div className="flex items-center justify-between">
                <span className="font-label-md text-label-md text-text-secondary">Breached / Overdue</span>
                <span className="material-symbols-outlined text-severity-blocker text-[18px]">warning</span>
              </div>
              <div className="mt-3">
                <div className="font-headline-lg text-headline-lg text-severity-blocker tracking-tight">
                  {kpis?.breached_count ?? 0}
                </div>
                <p className="font-body-sm text-body-sm text-text-muted mt-0.5">
                  Active overdue tickets
                </p>
              </div>
              <p className="mt-3 font-body-sm text-body-sm text-text-secondary">
                {kpis?.completed_within_sla_count ?? 0} completed in SLA
              </p>
            </button>
          </section>

          {/* Visual Telemetry & Breakdowns Grid */}
          <section className="grid grid-cols-1 lg:grid-cols-12 gap-space-md">
            {/* 1. SLA Trend Over Time (6 cols) */}
            <div className="lg:col-span-6 p-space-md bg-surface-card rounded-xl shadow-sm flex flex-col justify-between">
              <div className="flex flex-wrap items-center justify-between gap-2 mb-space-sm">
                <div>
                  <h2 className="font-headline-sm text-headline-sm text-text-primary">
                    SLA Compliance &amp; Breach Trend
                  </h2>
                  <p className="font-body-sm text-body-sm text-text-muted">
                    Daily tracked volume vs breached incidents ({trends.length}-day window)
                  </p>
                </div>
                <div className="flex items-center gap-3 font-label-sm text-label-sm">
                  <span className="flex items-center gap-1 text-text-secondary">
                    <span className="w-2.5 h-2.5 rounded-sm bg-btn-primary" /> Tracked
                  </span>
                  <span className="flex items-center gap-1 text-text-secondary">
                    <span className="w-2.5 h-2.5 rounded-sm bg-severity-blocker" /> Breached
                  </span>
                </div>
              </div>

              {trends.every((pt) => pt.total_tracked === 0) ? (
                <div className="h-48 flex flex-col items-center justify-center text-center bg-canvas-lavender/40 rounded-xl p-4">
                  <span className="material-symbols-outlined text-3xl text-text-muted mb-1">bar_chart</span>
                  <p className="font-body-sm text-body-sm text-text-secondary">
                    No SLA-tracked tickets created in this date window.
                  </p>
                </div>
              ) : (
                <div className="space-y-2 mt-2">
                  <div className="h-44 flex items-end gap-1.5 pt-4 px-1 bg-canvas-lavender/30 rounded-xl">
                    {trends.map((pt) => {
                      const totalH = pt.total_tracked > 0 ? Math.max(12, Math.round((pt.total_tracked / maxTrendTracked) * 100)) : 4;
                      const breachH =
                        pt.breached_count > 0 && pt.total_tracked > 0
                          ? Math.max(8, Math.round((pt.breached_count / pt.total_tracked) * totalH))
                          : 0;
                      return (
                        <div
                          key={pt.date}
                          className="flex-1 flex flex-col items-center justify-end h-full group"
                          title={`${pt.label}: ${pt.total_tracked} tracked, ${pt.breached_count} breached${
                            pt.resolution_sla_pct != null ? ` (${pt.resolution_sla_pct}% SLA)` : ''
                          }`}
                        >
                          <div className="w-full max-w-[24px] flex flex-col justify-end items-center h-full">
                            <div
                              className="w-full rounded-t bg-btn-primary/80 group-hover:bg-btn-primary transition-all relative overflow-hidden"
                              style={{ height: `${totalH}%` }}
                            >
                              {breachH > 0 && (
                                <div
                                  className="absolute bottom-0 left-0 right-0 bg-severity-blocker"
                                  style={{ height: `${Math.min(100, Math.round((breachH / totalH) * 100))}%` }}
                                />
                              )}
                            </div>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                  <div className="flex justify-between font-label-sm text-label-sm text-text-muted px-1">
                    <span>{trends[0]?.label || ''}</span>
                    <span>{trends[Math.floor(trends.length / 2)]?.label || ''}</span>
                    <span>{trends[trends.length - 1]?.label || ''}</span>
                  </div>
                </div>
              )}
            </div>

            {/* 2. Tickets by SLA State Donut (3 cols) */}
            <div className="lg:col-span-3 p-space-md bg-surface-card rounded-xl shadow-sm flex flex-col justify-between">
              <div>
                <h2 className="font-headline-sm text-headline-sm text-text-primary">Tickets by SLA State</h2>
                <p className="font-body-sm text-body-sm text-text-muted">
                  Distribution across {totalInScope} ticket{totalInScope === 1 ? '' : 's'}
                </p>
              </div>

              <div className="flex items-center justify-center relative my-3">
                <svg className="w-36 h-36 transform -rotate-90" viewBox="0 0 100 100">
                  <circle cx="50" cy="50" fill="none" r={radius} stroke="#eeecff" strokeWidth="12" />
                  {donutSegments.map((seg) => (
                    <circle
                      key={seg.key}
                      cx="50"
                      cy="50"
                      fill="none"
                      r={radius}
                      stroke={seg.color}
                      strokeDasharray={seg.dashArray}
                      strokeDashoffset={seg.dashOffset}
                      strokeWidth="12"
                    />
                  ))}
                </svg>
                <div className="absolute inset-0 flex flex-col items-center justify-center text-center">
                  <span className="font-headline-md text-headline-md text-text-primary leading-none">
                    {totalInScope}
                  </span>
                  <span className="font-label-sm text-label-sm text-text-muted mt-0.5">Tickets</span>
                </div>
              </div>

              <div className="space-y-1.5 font-label-sm text-label-sm">
                {stateBreakdown.map((item) => (
                  <div key={item.key} className="flex items-center justify-between">
                    <span className="flex items-center gap-1.5 text-text-secondary truncate">
                      <span
                        className="w-2 h-2 rounded-full shrink-0"
                        style={{ backgroundColor: DONUT_COLORS[item.key] || '#9C9CA9' }}
                      />
                      <span className="truncate">{item.label}</span>
                    </span>
                    <span className="font-label-md text-label-md text-text-primary font-semibold">
                      {item.count}
                    </span>
                  </div>
                ))}
              </div>
            </div>

            {/* 3. Severity Breakdown (3 cols) */}
            <div className="lg:col-span-3 p-space-md bg-surface-card rounded-xl shadow-sm flex flex-col justify-between">
              <div>
                <h2 className="font-headline-sm text-headline-sm text-text-primary">Severity Breakdown</h2>
                <p className="font-body-sm text-body-sm text-text-muted">
                  Response vs Resolution SLA
                </p>
              </div>

              <div className="space-y-3.5 my-3">
                {severityBreakdown.map((sev) => {
                  const cfg = SEVERITY_CONFIG[sev.severity] || SEVERITY_CONFIG.minor;
                  const pct = sev.compliance_pct ?? 0;
                  return (
                    <div key={sev.severity} className="space-y-1">
                      <div className="flex items-center justify-between gap-2">
                        <span className={`font-label-md text-label-md font-bold ${cfg.textBadge}`}>
                          {sev.label}
                        </span>
                        <span className="font-mono text-[11px] text-text-muted">
                          {sev.total_tracked > 0
                            ? `${sev.compliance_pct ?? '—'}% (${sev.total_tracked})`
                            : '0 tracked'}
                        </span>
                      </div>
                      <div className="w-full bg-surface-container h-2 rounded-full overflow-hidden flex">
                        {sev.total_tracked > 0 && (
                          <>
                            <div className="bg-status-resolved h-full" style={{ width: `${pct}%` }} />
                            <div className="bg-severity-blocker h-full" style={{ width: `${Math.max(0, 100 - pct)}%` }} />
                          </>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>

              <p className="font-body-sm text-body-sm text-text-muted bg-canvas-lavender p-2.5 rounded-lg">
                Compliance excludes tickets without configured deadlines.
              </p>
            </div>
          </section>

          {/* Project Breakdown Strip */}
          {projectBreakdown.length > 0 && (
            <section className="bg-surface-card rounded-xl p-space-md shadow-sm space-y-3">
              <div className="flex items-center justify-between">
                <div>
                  <h2 className="font-headline-sm text-headline-sm text-text-primary">
                    Project SLA Breakdown
                  </h2>
                  <p className="font-body-sm text-body-sm text-text-muted">
                    Authorized projects with SLA-tracked tickets (click a project to filter)
                  </p>
                </div>
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
                {projectBreakdown.map((proj) => {
                  const isSelected = projectId === proj.project_id;
                  return (
                    <button
                      key={proj.project_id}
                      type="button"
                      onClick={() => {
                        const next = isSelected ? 'all' : proj.project_id;
                        setProjectId(next);
                        setPage(1);
                        syncUrlParams({ project_id: next, page: '1' });
                      }}
                      className={`p-3.5 rounded-xl text-left border transition-all cursor-pointer ${
                        isSelected
                          ? 'bg-surface-container border-btn-primary shadow-sm'
                          : 'bg-canvas-main hover:bg-canvas-lavender border-border-subtle/60'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="px-2 py-0.5 rounded bg-primary-fixed text-primary font-mono text-xs font-bold">
                          {proj.project_key}
                        </span>
                        <span className="font-mono text-label-md font-bold text-text-primary">
                          {proj.compliance_pct != null ? `${proj.compliance_pct}%` : '—'}
                        </span>
                      </div>
                      <p className="font-label-md text-label-md text-text-primary font-semibold truncate mt-2">
                        {proj.project_name}
                      </p>
                      <div className="flex items-center gap-3 mt-1.5 font-body-sm text-[11px] text-text-secondary">
                        <span>{proj.total_tracked} tracked</span>
                        {proj.breached > 0 && (
                          <span className="text-severity-blocker font-semibold">{proj.breached} breached</span>
                        )}
                        {proj.approaching_breach > 0 && (
                          <span className="text-status-on-hold font-semibold">{proj.approaching_breach} risk</span>
                        )}
                      </div>
                    </button>
                  );
                })}
              </div>
            </section>
          )}

          {/* Live SLA Tickets Table */}
          <section className="bg-surface-card rounded-xl shadow-sm overflow-hidden border border-border-subtle/50">
            <div className="p-space-md flex flex-col md:flex-row md:items-center justify-between gap-space-sm border-b border-border-subtle/60">
              <div>
                <h2 className="font-headline-md text-headline-md text-text-primary">
                  SLA-Tracked Incidents &amp; Timers
                </h2>
                <p className="font-body-sm text-body-sm text-text-muted">
                  Ordered by SLA urgency (breached, approaching breach, paused, healthy, completed)
                </p>
              </div>
              <span className="font-body-sm text-body-sm text-text-muted">
                {totalTickets} matching ticket{totalTickets === 1 ? '' : 's'}
              </span>
            </div>

            {tickets.length === 0 ? (
              <div className="p-12 text-center flex flex-col items-center justify-center">
                <span className="material-symbols-outlined text-4xl text-text-muted mb-2">timer_off</span>
                <h3 className="font-headline-sm text-headline-sm text-text-primary">
                  No Tickets Match Active Filters
                </h3>
                <p className="font-body-sm text-body-sm text-text-secondary mt-1 max-w-md">
                  Adjust your project, date window, severity, or SLA state filter to inspect tracked tickets.
                </p>
              </div>
            ) : (
              <>
                <div className="overflow-x-auto">
                  <table className="w-full min-w-[900px] text-left">
                    <thead>
                      <tr className="bg-surface-container-high/50 text-text-secondary font-label-sm text-label-sm uppercase tracking-wider">
                        <th className="py-3 px-4">Ticket</th>
                        <th className="py-3 px-4">Issue &amp; Project</th>
                        <th className="py-3 px-4">Severity</th>
                        <th className="py-3 px-4">Status</th>
                        <th className="py-3 px-4">Assignee</th>
                        <th className="py-3 px-4">First Response</th>
                        <th className="py-3 px-4">Resolution Timer</th>
                        <th className="py-3 px-4">Deadline</th>
                        <th className="py-3 px-4 text-right">Action</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-border-subtle/50 font-body-sm text-body-sm text-text-primary">
                      {tickets.map((row) => {
                        const sevCfg = SEVERITY_CONFIG[row.severity] || SEVERITY_CONFIG.minor;
                        const stCfg = STATUS_CONFIG[row.status] || STATUS_CONFIG.open;
                        const s = row.sla_summary;
                        const respElapsed = formatDurationSeconds(s?.response_elapsed_seconds, { showSeconds: false });

                        return (
                          <tr
                            key={row.id}
                            onClick={() => navigate(`/workspace/tickets/${row.id}`)}
                            className={`hover:bg-canvas-lavender/60 transition-colors cursor-pointer ${
                              s?.is_breached ? 'bg-error-container/10' : ''
                            }`}
                          >
                            <td className="py-3.5 px-4 font-mono font-bold text-btn-primary whitespace-nowrap">
                              {row.ticket_number}
                            </td>
                            <td className="py-3.5 px-4 max-w-xs">
                              <div className="font-label-md text-label-md text-text-primary truncate font-semibold">
                                {row.title}
                              </div>
                              <div className="font-body-sm text-body-sm text-text-muted truncate">
                                {row.project_key ? `${row.project_key} • ` : ''}
                                {row.project_name || 'Project'}
                                {row.project_sla_tier ? ` (${row.project_sla_tier})` : ''}
                              </div>
                            </td>
                            <td className="py-3.5 px-4 whitespace-nowrap">
                              <span className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-md font-label-sm text-label-sm font-semibold ${sevCfg.bgBadge} ${sevCfg.textBadge}`}>
                                {sevCfg.label}
                              </span>
                            </td>
                            <td className="py-3.5 px-4 whitespace-nowrap">
                              <span className={`inline-flex items-center px-2.5 py-0.5 rounded-full font-label-sm text-label-sm font-semibold ${stCfg.badge}`}>
                                {stCfg.label}
                              </span>
                            </td>
                            <td className="py-3.5 px-4 whitespace-nowrap">
                              <span className="text-text-secondary">
                                {row.assignee?.full_name || 'Unassigned'}
                              </span>
                            </td>
                            <td className="py-3.5 px-4 whitespace-nowrap font-mono text-xs">
                              {s?.response_completed ? (
                                <span className={s.response_met === false ? 'text-severity-blocker font-semibold' : 'text-status-resolved font-semibold'}>
                                  {s.response_met === false ? 'Late' : 'Met'} {respElapsed ? `(${respElapsed})` : ''}
                                </span>
                              ) : s?.response_status === 'breached' ? (
                                <span className="text-severity-blocker font-semibold">Breached</span>
                              ) : s?.response_status === 'sla_not_configured' ? (
                                <span className="text-text-muted">—</span>
                              ) : (
                                <span className="text-text-secondary">Pending</span>
                              )}
                            </td>
                            <td className="py-3.5 px-4 whitespace-nowrap">
                              <SlaTimerPill ticket={row} nowMs={nowMs} fetchedAtMs={fetchedAtMs} />
                            </td>
                            <td className="py-3.5 px-4 whitespace-nowrap font-mono text-xs text-text-secondary">
                              {row.deadline
                                ? formatTimestampInTz(row.deadline, s?.timezone || policy?.timezone || 'UTC', {
                                    includeDate: true,
                                    includeZone: true,
                                  })
                                : 'Not set'}
                            </td>
                            <td className="py-3.5 px-4 text-right whitespace-nowrap">
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  navigate(`/workspace/tickets/${row.id}`);
                                }}
                                className="px-3 py-1 rounded-lg bg-surface-container hover:bg-surface-container-high text-btn-primary font-label-sm text-label-sm font-semibold transition-colors cursor-pointer"
                              >
                                View Ticket
                              </button>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>

                {/* Pagination */}
                {totalPages > 1 && (
                  <div className="p-4 border-t border-border-subtle/50 flex items-center justify-between">
                    <span className="font-body-sm text-body-sm text-text-muted">
                      Page {overview?.page || page} of {totalPages}
                    </span>
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        disabled={page <= 1}
                        onClick={() => {
                          const next = Math.max(1, page - 1);
                          setPage(next);
                          syncUrlParams({ page: String(next) });
                        }}
                        className="px-3 py-1.5 rounded-lg border border-border-subtle bg-surface-card hover:bg-canvas-lavender text-text-primary font-label-sm text-label-sm disabled:opacity-40 cursor-pointer"
                      >
                        Previous
                      </button>
                      <button
                        type="button"
                        disabled={page >= totalPages}
                        onClick={() => {
                          const next = Math.min(totalPages, page + 1);
                          setPage(next);
                          syncUrlParams({ page: String(next) });
                        }}
                        className="px-3 py-1.5 rounded-lg border border-border-subtle bg-surface-card hover:bg-canvas-lavender text-text-primary font-label-sm text-label-sm disabled:opacity-40 cursor-pointer"
                      >
                        Next
                      </button>
                    </div>
                  </div>
                )}
              </>
            )}
          </section>
        </>
      )}

      <SlaAlertDetailModal
        alert={inspectedAlert}
        isOpen={Boolean(inspectedAlert)}
        onClose={() => setInspectedAlert(null)}
      />
    </div>
  );
};

export default SlaOverviewPage;
