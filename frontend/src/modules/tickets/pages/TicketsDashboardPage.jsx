import React, { useState, useEffect, useCallback, useContext, useRef } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { AuthContext } from '../../../context/AuthContext';
import { useTickets } from '../hooks/useTickets';
import TicketViewSwitcher from '../components/TicketViewSwitcher';
import CreateTicketModal from '../components/CreateTicketModal';
import TicketActionModals from '../components/TicketActionModals';
import TicketQuickActions from '../components/TicketQuickActions';
import { STATUS_CONFIG, SEVERITY_CONFIG } from '../constants/ticketConstants';
import ErrorState from '../../design-system/components/ErrorState';
import EmptyState from '../../design-system/components/EmptyState';
import { useToast } from '../../../context/ToastContext';
import { resolveCollectionViewState, COLLECTION_STATES } from '../../../utils/emptyStateResolver';
import Avatar from '../../../components/common/Avatar';
import { taskService } from '../../tasks/services/taskService';
import ticketsService from '../../../services/ticketsService';
import { authService, getApiErrorMessage } from '../../../services/api';
import {
  SlaTimerPill,
  SlaAlertBanner,
  SlaAlertDetailModal,
  useSlaAlerts,
  useSlaClock,
} from '../../sla';

/**
 * Screen 61: Ticket Management Dashboard (Prompts 36 & 37)
 * Visual Reference: Stitch Screen 61 (`5af6a129297e4745acd1d0e8cd506e70`)
 * Route: `/workspace/tickets`
 */
export const TicketsDashboardPage = () => {
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();

  // Read URL query parameters
  const urlAssignee = (searchParams.get('assignee') || 'all').toLowerCase();
  const urlSla = searchParams.get('sla') || 'all';
  const urlStatus = searchParams.get('status') || 'all';
  const urlSeverity = searchParams.get('severity') || 'all';
  const urlTaskId = searchParams.get('task_id') || 'all';
  const urlAck = (searchParams.get('ack') || 'all').toLowerCase();
  const urlSearch = searchParams.get('search') || '';

  const [assigneeFilter, setAssigneeFilter] = useState(urlAssignee);
  const [myAssignedTickets, setMyAssignedTickets] = useState([]);
  const [myAssignedLoading, setMyAssignedLoading] = useState(urlAssignee === 'me');
  const [myAssignedError, setMyAssignedError] = useState(null);
  const isMyTicketsFilter = assigneeFilter === 'me';
  const myTicketEventCallbackRef = useRef(null);

  const {
    tickets,
    stats,
    loading,
    error,
    isRetrying,
    isWsConnected,
    search,
    setSearch,
    severityFilter,
    setSeverityFilter,
    statusFilter,
    setStatusFilter,
    slaFilter,
    setSlaFilter,
    taskFilter,
    setTaskFilter,
    ackFilter,
    setAckFilter,
    hasResolvedTickets,
    refetch,
  } = useTickets({
    initialSearch: urlSearch,
    initialSeverity: urlSeverity,
    initialStatus: urlStatus,
    initialSla: urlSla,
    initialTaskId: urlTaskId,
    initialAck: urlAck,
    skipListFetch: isMyTicketsFilter,
    onTicketEvent: () => {
      if (typeof myTicketEventCallbackRef.current === 'function') {
        myTicketEventCallbackRef.current();
      }
    },
  });

  // Modal & Workspace Tasks for filter
  const authContext = useContext(AuthContext);
  const currentUser = authContext?.user || authService.getCurrentUserSync();
  const [showCreateModal, setShowCreateModal] = useState(false);
  const [activeModal, setActiveModal] = useState(null);
  const [modalTicket, setModalTicket] = useState(null);
  const [tasks, setTasks] = useState([]);
  const [inspectAlert, setInspectAlert] = useState(null);
  const [dismissedAlertIds, setDismissedAlertIds] = useState(() => new Set());
  const { alerts: slaAlerts, fetchedAtMs: alertsFetchedAtMs } = useSlaAlerts();
  const slaNowMs = useSlaClock(true, 1000);
  const activeSlaBannerAlert = slaAlerts.find((a) => !dismissedAlertIds.has(a.id)) || null;

  useEffect(() => {
    taskService.list({ page_size: 100 })
      .then((res) => setTasks(res?.items || []))
      .catch((err) => console.warn('Failed to load tasks for ticket filter:', err));
  }, []);

  const totalCount = stats?.total ?? 0;
  const hasTotal = totalCount > 0;
  const slaBreachedCount = stats?.sla_breached ?? 0;

  // Sync state to URL search parameters
  const updateUrlParams = useCallback((updates) => {
    setSearchParams((prev) => {
      const next = new URLSearchParams(prev);
      Object.entries(updates).forEach(([key, val]) => {
        if (!val || val === 'all' || val === '') {
          next.delete(key);
        } else {
          next.set(key, val);
        }
      });
      return next;
    }, { replace: true });
  }, [setSearchParams]);

  // Sync state when URL search params change externally (browser back/forward)
  useEffect(() => {
    const asg = (searchParams.get('assignee') || 'all').toLowerCase();
    if (asg !== assigneeFilter) setAssigneeFilter(asg);
    const s = searchParams.get('sla') || 'all';
    if (s !== slaFilter) setSlaFilter(s);
    const st = searchParams.get('status') || 'all';
    if (st !== statusFilter) setStatusFilter(st);
    const sev = searchParams.get('severity') || 'all';
    if (sev !== severityFilter) setSeverityFilter(sev);
    const tk = searchParams.get('task_id') || 'all';
    if (tk !== taskFilter) setTaskFilter(tk);
    const ak = (searchParams.get('ack') || 'all').toLowerCase();
    if (ak !== ackFilter) setAckFilter(ak);
    const q = searchParams.get('search') || '';
    if (q !== search) setSearch(q);
  }, [searchParams]);

  const fetchMyAssignedTickets = useCallback(async () => {
    if (!isMyTicketsFilter) return;
    setMyAssignedLoading(true);
    setMyAssignedError(null);
    try {
      const params = {
        assignee: 'me',
        status: statusFilter !== 'all' ? statusFilter.toLowerCase() : 'active',
      };
      if (search.trim()) params.search = search.trim();
      if (severityFilter !== 'all') params.severity = severityFilter.toLowerCase();
      if (slaFilter !== 'all') params.sla = slaFilter.toLowerCase();
      if (taskFilter && taskFilter !== 'all') params.task_id = taskFilter;
      if (ackFilter && ackFilter !== 'all') params.ack = ackFilter.toLowerCase();

      const data = await ticketsService.getTickets(params);
      const items = Array.isArray(data) ? data : (data?.items || []);
      setMyAssignedTickets(items);
    } catch (err) {
      console.error('Failed to load assigned tickets:', err);
      setMyAssignedError(getApiErrorMessage(err, 'Failed to load tickets.'));
      setMyAssignedTickets([]);
    } finally {
      setMyAssignedLoading(false);
    }
  }, [isMyTicketsFilter, search, severityFilter, statusFilter, slaFilter, taskFilter, ackFilter]);

  myTicketEventCallbackRef.current = () => {
    if (isMyTicketsFilter) {
      fetchMyAssignedTickets();
    }
  };

  useEffect(() => {
    if (isMyTicketsFilter) {
      fetchMyAssignedTickets();
    }
  }, [isMyTicketsFilter, fetchMyAssignedTickets]);

  const displayedTickets = isMyTicketsFilter ? myAssignedTickets : tickets;
  const displayedLoading = isMyTicketsFilter ? myAssignedLoading : loading;
  const displayedError = isMyTicketsFilter ? myAssignedError : error;

  // Card filter actions
  const handleSlaCardClick = () => {
    const nextVal = slaFilter === 'breached' ? 'all' : 'breached';
    setSlaFilter(nextVal);
    updateUrlParams({ sla: nextVal });
  };

  const handleStatusCardClick = (targetStatus) => {
    const isCurrentlyActive =
      statusFilter === targetStatus ||
      (['wip', 'in_progress'].includes(targetStatus) && ['wip', 'in_progress'].includes(statusFilter));
    const nextVal = isCurrentlyActive ? 'all' : targetStatus;
    setStatusFilter(nextVal);
    updateUrlParams({ status: nextVal });
  };

  const handleClearAllFilters = useCallback(() => {
    setAssigneeFilter('all');
    setAckFilter('all');
    setSlaFilter('all');
    setStatusFilter('all');
    setSeverityFilter('all');
    setTaskFilter('all');
    setSearch('');
    updateUrlParams({
      assignee: 'all',
      ack: 'all',
      sla: 'all',
      status: 'all',
      severity: 'all',
      task_id: 'all',
      search: '',
    });
  }, [setAckFilter, setSlaFilter, setStatusFilter, setSeverityFilter, setTaskFilter, setSearch, updateUrlParams]);

  const handleSearchChange = (val) => {
    setSearch(val);
    updateUrlParams({ search: val });
  };

  const handleSeverityChange = (val) => {
    setSeverityFilter(val);
    updateUrlParams({ severity: val });
  };

  const handleStatusChange = (val) => {
    setStatusFilter(val);
    updateUrlParams({ status: val });
  };

  const handleTaskChange = (val) => {
    setTaskFilter(val);
    updateUrlParams({ task_id: val });
  };

  const handleAckChange = (val) => {
    setAckFilter(val);
    updateUrlParams({ ack: val });
  };

  return (
    <div className="p-space-lg max-w-7xl mx-auto w-full space-y-space-lg">
      {/* View Switcher Header & Toolbar */}
      <TicketViewSwitcher
        search={search}
        onSearchChange={handleSearchChange}
        severityFilter={severityFilter}
        onSeverityChange={handleSeverityChange}
        statusFilter={statusFilter}
        onStatusChange={handleStatusChange}
        taskFilter={taskFilter}
        onTaskChange={handleTaskChange}
        ackFilter={ackFilter}
        onAckChange={handleAckChange}
        tasks={tasks}
        onOpenCreateModal={() => setShowCreateModal(true)}
        isWsConnected={isWsConnected}
        hasResolvedTickets={hasResolvedTickets}
      />

      {/* Summary KPI Stat Cards Row (Screen 61) */}
      <div className={`grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 ${(stats?.resolved ?? 0) > 0 || hasResolvedTickets ? 'xl:grid-cols-7' : 'xl:grid-cols-6'} gap-space-sm`} role="region" aria-label="Ticket Summary Cards">
        {/* Total */}
        <button
          type="button"
          onClick={() => handleStatusCardClick('all')}
          aria-label="Show all tickets"
          className={`text-left w-full p-space-md rounded-xl shadow-sm flex flex-col justify-between transition-all cursor-pointer focus:outline-none focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:ring-primary ${
            statusFilter === 'all' && slaFilter !== 'breached'
              ? 'bg-surface-card ring-2 ring-primary border-primary shadow-md'
              : 'bg-surface-card hover:bg-canvas-lavender/30 border border-border-subtle/50'
          }`}
        >
          <div className="flex items-center justify-between text-text-secondary">
            <span className="font-label-md text-label-md">Total Tickets</span>
            <span className="material-symbols-outlined text-text-muted text-lg">confirmation_number</span>
          </div>
          <div className="mt-3 flex items-baseline justify-between">
            <span className="font-headline-lg text-headline-lg text-text-primary font-bold">
              {totalCount}
            </span>
          </div>
          <div className="w-full bg-canvas-lavender h-1 rounded-full mt-3 overflow-hidden">
            <div
              className="bg-primary h-full transition-all duration-300"
              style={{ width: hasTotal ? '100%' : '0%' }}
            />
          </div>
        </button>

        {/* Open */}
        <button
          type="button"
          onClick={() => handleStatusCardClick('open')}
          aria-label={`Show ${stats?.open ?? 0} open tickets`}
          className={`text-left w-full p-space-md rounded-xl shadow-sm flex flex-col justify-between transition-all cursor-pointer focus:outline-none focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:ring-status-open ${
            statusFilter === 'open'
              ? 'bg-surface-card ring-2 ring-status-open border-status-open shadow-md'
              : 'bg-surface-card hover:bg-canvas-lavender/30 border border-border-subtle/50'
          }`}
        >
          <div className="flex items-center justify-between text-text-secondary">
            <span className="font-label-md text-label-md">Open</span>
            <span className="material-symbols-outlined text-status-open text-lg">radio_button_unchecked</span>
          </div>
          <div className="mt-3 flex items-baseline justify-between">
            <span className="font-headline-lg text-headline-lg text-text-primary font-bold">
              {stats?.open ?? 0}
            </span>
            {hasTotal && (
              <span className="font-label-sm text-label-sm text-status-open">
                {Math.round(((stats?.open ?? 0) / totalCount) * 100)}%
              </span>
            )}
          </div>
          <div className="w-full bg-canvas-lavender h-1 rounded-full mt-3 overflow-hidden">
            <div
              className="bg-status-open h-full transition-all duration-300"
              style={{ width: `${hasTotal ? Math.round(((stats?.open ?? 0) / totalCount) * 100) : 0}%` }}
            />
          </div>
        </button>

        {/* In Progress */}
        <button
          type="button"
          onClick={() => handleStatusCardClick('wip')}
          aria-label={`Show ${stats?.wip ?? 0} in progress tickets`}
          className={`text-left w-full p-space-md rounded-xl shadow-sm flex flex-col justify-between transition-all cursor-pointer focus:outline-none focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:ring-status-wip ${
            statusFilter === 'wip' || statusFilter === 'in_progress'
              ? 'bg-surface-card ring-2 ring-status-wip border-status-wip shadow-md'
              : 'bg-surface-card hover:bg-canvas-lavender/30 border border-border-subtle/50'
          }`}
        >
          <div className="flex items-center justify-between text-text-secondary">
            <span className="font-label-md text-label-md">In Progress</span>
            <span className="material-symbols-outlined text-status-wip text-lg">timelapse</span>
          </div>
          <div className="mt-3 flex items-baseline justify-between">
            <span className="font-headline-lg text-headline-lg text-text-primary font-bold">
              {stats?.wip ?? 0}
            </span>
            {hasTotal && (
              <span className="font-label-sm text-label-sm text-status-wip">
                {Math.round(((stats?.wip ?? 0) / totalCount) * 100)}%
              </span>
            )}
          </div>
          <div className="w-full bg-canvas-lavender h-1 rounded-full mt-3 overflow-hidden">
            <div
              className="bg-status-wip h-full transition-all duration-300"
              style={{ width: `${hasTotal ? Math.round(((stats?.wip ?? 0) / totalCount) * 100) : 0}%` }}
            />
          </div>
        </button>

        {/* Passed */}
        <button
          type="button"
          onClick={() => handleStatusCardClick('passed')}
          aria-label={`Show ${stats?.passed ?? 0} passed tickets`}
          className={`text-left w-full p-space-md rounded-xl shadow-sm flex flex-col justify-between transition-all cursor-pointer focus:outline-none focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:ring-purple-500 ${
            statusFilter === 'passed'
              ? 'bg-surface-card ring-2 ring-purple-500 border-purple-500 shadow-md'
              : 'bg-surface-card hover:bg-canvas-lavender/30 border border-border-subtle/50'
          }`}
        >
          <div className="flex items-center justify-between text-text-secondary">
            <span className="font-label-md text-label-md">Passed</span>
            <span className="material-symbols-outlined text-purple-600 dark:text-purple-400 text-lg">forward</span>
          </div>
          <div className="mt-3 flex items-baseline justify-between">
            <span className="font-headline-lg text-headline-lg text-text-primary font-bold">
              {stats?.passed ?? 0}
            </span>
            {hasTotal && (
              <span className="font-label-sm text-label-sm text-purple-600 dark:text-purple-400">
                {Math.round(((stats?.passed ?? 0) / totalCount) * 100)}%
              </span>
            )}
          </div>
          <div className="w-full bg-canvas-lavender h-1 rounded-full mt-3 overflow-hidden">
            <div
              className="bg-purple-500 h-full transition-all duration-300"
              style={{ width: `${hasTotal ? Math.round(((stats?.passed ?? 0) / totalCount) * 100) : 0}%` }}
            />
          </div>
        </button>

        {/* On Hold */}
        <button
          type="button"
          onClick={() => handleStatusCardClick('on_hold')}
          aria-label={`Show ${stats?.on_hold ?? 0} on hold tickets`}
          className={`text-left w-full p-space-md rounded-xl shadow-sm flex flex-col justify-between transition-all cursor-pointer focus:outline-none focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:ring-status-on-hold ${
            statusFilter === 'on_hold'
              ? 'bg-surface-card ring-2 ring-status-on-hold border-status-on-hold shadow-md'
              : 'bg-surface-card hover:bg-canvas-lavender/30 border border-border-subtle/50'
          }`}
        >
          <div className="flex items-center justify-between text-text-secondary">
            <span className="font-label-md text-label-md">On Hold</span>
            <span className="material-symbols-outlined text-status-on-hold text-lg">pause_circle</span>
          </div>
          <div className="mt-3 flex items-baseline justify-between">
            <span className="font-headline-lg text-headline-lg text-text-primary font-bold">
              {stats?.on_hold ?? 0}
            </span>
            {hasTotal && (
              <span className="font-label-sm text-label-sm text-status-on-hold">
                {Math.round(((stats?.on_hold ?? 0) / totalCount) * 100)}%
              </span>
            )}
          </div>
          <div className="w-full bg-canvas-lavender h-1 rounded-full mt-3 overflow-hidden">
            <div
              className="bg-status-on-hold h-full transition-all duration-300"
              style={{ width: `${hasTotal ? Math.round(((stats?.on_hold ?? 0) / totalCount) * 100) : 0}%` }}
            />
          </div>
        </button>

        {/* Resolved (Legacy) - Shown only when legacy resolved tickets exist */}
        {((stats?.resolved ?? 0) > 0 || hasResolvedTickets) && (
          <button
            type="button"
            onClick={() => handleStatusCardClick('resolved')}
            aria-label={`Show ${stats?.resolved ?? 0} resolved tickets`}
            className={`text-left w-full p-space-md rounded-xl shadow-sm flex flex-col justify-between transition-all cursor-pointer focus:outline-none focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:ring-status-resolved ${
              statusFilter === 'resolved'
                ? 'bg-surface-card ring-2 ring-status-resolved border-status-resolved shadow-md'
                : 'bg-surface-card hover:bg-canvas-lavender/30 border border-border-subtle/50'
            }`}
          >
            <div className="flex items-center justify-between text-text-secondary">
              <span className="font-label-md text-label-md">Legacy: Resolved</span>
              <span className="material-symbols-outlined text-status-resolved text-lg">task_alt</span>
            </div>
            <div className="mt-3 flex items-baseline justify-between">
              <span className="font-headline-lg text-headline-lg text-text-primary font-bold">
                {stats?.resolved ?? 0}
              </span>
              {hasTotal && (
                <span className="font-label-sm text-label-sm text-status-resolved">
                  {Math.round(((stats?.resolved ?? 0) / totalCount) * 100)}%
                </span>
              )}
            </div>
            <div className="w-full bg-canvas-lavender h-1 rounded-full mt-3 overflow-hidden">
              <div
                className="bg-status-resolved h-full transition-all duration-300"
                style={{ width: `${hasTotal ? Math.round(((stats?.resolved ?? 0) / totalCount) * 100) : 0}%` }}
              />
            </div>
          </button>
        )}

        {/* SLA Breached Attention Card (Button) */}
        <button
          type="button"
          onClick={handleSlaCardClick}
          aria-label={slaBreachedCount === 1 ? 'Show 1 ticket with breached SLA' : `Show ${slaBreachedCount} tickets with breached SLA`}
          className={`text-left w-full p-space-md rounded-xl shadow-sm flex flex-col justify-between transition-all cursor-pointer focus:outline-none focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:ring-severity-blocker ${
            slaBreachedCount > 0
              ? slaFilter === 'breached'
                ? 'bg-error-container/60 ring-2 ring-severity-blocker border-severity-blocker shadow-md'
                : 'bg-error-container/40 hover:bg-error-container/60 border border-severity-blocker/30'
              : slaFilter === 'breached'
                ? 'bg-surface-card ring-2 ring-severity-blocker border-severity-blocker shadow-md'
                : 'bg-surface-card hover:bg-canvas-lavender/30 border border-border-subtle/50'
          }`}
        >
          <div className="flex items-center justify-between">
            <span
              className={`font-label-md text-label-md font-bold flex items-center gap-1 ${
                slaBreachedCount > 0 ? 'text-severity-blocker' : 'text-text-secondary'
              }`}
            >
              <span className="material-symbols-outlined text-sm">
                {slaBreachedCount > 0 ? 'warning' : 'verified'}
              </span>
              SLA Breached
            </span>
            {slaBreachedCount > 0 && (
              <span className="px-1.5 py-0.5 rounded text-on-error bg-severity-blocker font-label-sm text-xs font-semibold animate-pulse">
                ATTN
              </span>
            )}
          </div>
          <div className="mt-3 flex items-baseline justify-between">
            <span
              className={`font-headline-lg text-headline-lg font-bold ${
                slaBreachedCount > 0 ? 'text-severity-blocker' : 'text-text-primary'
              }`}
            >
              {slaBreachedCount}
            </span>
            {slaBreachedCount > 0 && (
              <span className="font-label-sm text-label-sm font-semibold text-severity-blocker">Action Req</span>
            )}
          </div>
          <div className="w-full bg-canvas-lavender h-1 rounded-full mt-3 overflow-hidden">
            <div
              className="bg-severity-blocker h-full transition-all duration-300"
              style={{
                width: `${hasTotal && slaBreachedCount > 0 ? Math.min(100, Math.round((slaBreachedCount / totalCount) * 100)) : 0}%`,
              }}
            />
          </div>
        </button>
      </div>

      {(stats?.awaiting_reassignment ?? 0) > 0 && ackFilter !== 'awaiting_reassignment' && (
        <div
          data-testid="awaiting-reassignment-callout"
          className="flex items-center justify-between gap-3 px-4 py-2.5 rounded-xl bg-severity-blocker/10 border border-severity-blocker/25"
        >
          <div className="flex items-center gap-2 text-xs sm:text-sm text-text-primary">
            <span className="material-symbols-outlined text-base text-severity-blocker">assignment_return</span>
            <span>
              <strong className="font-semibold">{stats.awaiting_reassignment}</strong>{' '}
              {stats.awaiting_reassignment === 1 ? 'ticket was' : 'tickets were'} declined and {stats.awaiting_reassignment === 1 ? 'is' : 'are'} awaiting reassignment.
            </span>
          </div>
          <button
            type="button"
            onClick={() => handleAckChange('awaiting_reassignment')}
            className="px-3 py-1 rounded-lg bg-surface-card hover:bg-canvas-lavender border border-border-subtle text-xs font-semibold text-primary shrink-0 cursor-pointer"
          >
            View Queue
          </button>
        </div>
      )}

      {/* Active Filter Chips Bar */}
      {(isMyTicketsFilter || ackFilter !== 'all' || slaFilter === 'breached' || statusFilter !== 'all' || severityFilter !== 'all' || taskFilter !== 'all' || search.trim() !== '') && (
        <div className="flex flex-wrap items-center gap-2 pt-1" role="region" aria-label="Active Filters">
          <span className="font-label-sm text-label-sm text-text-muted">Active Filters:</span>

          {isMyTicketsFilter && (
            <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-semibold bg-primary/10 text-primary border border-primary/30 shadow-xs">
              <span className="material-symbols-outlined text-sm">person</span>
              <span>Assigned to me</span>
              <button
                type="button"
                onClick={() => {
                  setAssigneeFilter('all');
                  updateUrlParams({ assignee: 'all' });
                }}
                className="hover:bg-primary/20 rounded-full p-0.5 ml-0.5 transition-colors flex items-center justify-center cursor-pointer"
                aria-label="Remove Assigned to me filter"
              >
                <span className="material-symbols-outlined text-xs">close</span>
              </button>
            </span>
          )}

          {ackFilter !== 'all' && (
            <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-semibold bg-amber-500/15 text-amber-700 dark:text-amber-300 border border-amber-500/30 shadow-xs">
              <span className="material-symbols-outlined text-sm">hourglass_top</span>
              <span>
                {ackFilter === 'pending'
                  ? 'Awaiting acknowledgment'
                  : ackFilter === 'awaiting_reassignment'
                  ? 'Awaiting Reassignment'
                  : `Acknowledgment: ${ackFilter}`}
              </span>
              <button
                type="button"
                onClick={() => {
                  setAckFilter('all');
                  updateUrlParams({ ack: 'all' });
                }}
                className="hover:bg-amber-500/20 rounded-full p-0.5 ml-0.5 transition-colors flex items-center justify-center cursor-pointer"
                aria-label="Remove Awaiting acknowledgment filter"
              >
                <span className="material-symbols-outlined text-xs">close</span>
              </button>
            </span>
          )}

          {slaFilter === 'breached' && (
            <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-semibold bg-severity-blocker/15 text-severity-blocker border border-severity-blocker/30 shadow-xs">
              <span className="material-symbols-outlined text-sm">alarm_off</span>
              <span>Breached SLA</span>
              <button
                type="button"
                onClick={() => {
                  setSlaFilter('all');
                  updateUrlParams({ sla: 'all' });
                }}
                className="hover:bg-severity-blocker/20 rounded-full p-0.5 ml-0.5 transition-colors flex items-center justify-center"
                aria-label="Remove Breached SLA filter"
              >
                <span className="material-symbols-outlined text-xs">close</span>
              </button>
            </span>
          )}

          {statusFilter !== 'all' && (
            <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-semibold bg-canvas-lavender text-text-primary border border-border-subtle">
              <span>Status: {STATUS_CONFIG[statusFilter]?.label || statusFilter}</span>
              <button
                type="button"
                onClick={() => {
                  setStatusFilter('all');
                  updateUrlParams({ status: 'all' });
                }}
                className="hover:bg-canvas-main rounded-full p-0.5 ml-0.5 transition-colors flex items-center justify-center"
                aria-label="Remove status filter"
              >
                <span className="material-symbols-outlined text-xs">close</span>
              </button>
            </span>
          )}

          {severityFilter !== 'all' && (
            <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-semibold bg-canvas-lavender text-text-primary border border-border-subtle">
              <span>Severity: {SEVERITY_CONFIG[severityFilter]?.label || severityFilter}</span>
              <button
                type="button"
                onClick={() => {
                  setSeverityFilter('all');
                  updateUrlParams({ severity: 'all' });
                }}
                className="hover:bg-canvas-main rounded-full p-0.5 ml-0.5 transition-colors flex items-center justify-center"
                aria-label="Remove severity filter"
              >
                <span className="material-symbols-outlined text-xs">close</span>
              </button>
            </span>
          )}

          {taskFilter !== 'all' && (
            <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-semibold bg-canvas-lavender text-text-primary border border-border-subtle">
              <span className="material-symbols-outlined text-xs text-primary">assignment</span>
              <span>
                Task: {tasks.find((t) => t.id === taskFilter)?.task_number || tasks.find((t) => t.id === taskFilter)?.title || taskFilter}
              </span>
              <button
                type="button"
                onClick={() => {
                  setTaskFilter('all');
                  updateUrlParams({ task_id: 'all' });
                }}
                className="hover:bg-canvas-main rounded-full p-0.5 ml-0.5 transition-colors flex items-center justify-center"
                aria-label="Remove task filter"
              >
                <span className="material-symbols-outlined text-xs">close</span>
              </button>
            </span>
          )}

          {search.trim() !== '' && (
            <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-semibold bg-canvas-lavender text-text-primary border border-border-subtle">
              <span>Search: "{search}"</span>
              <button
                type="button"
                onClick={() => {
                  setSearch('');
                  updateUrlParams({ search: '' });
                }}
                className="hover:bg-canvas-main rounded-full p-0.5 ml-0.5 transition-colors flex items-center justify-center"
                aria-label="Remove search filter"
              >
                <span className="material-symbols-outlined text-xs">close</span>
              </button>
            </span>
          )}

          <button
            type="button"
            onClick={handleClearAllFilters}
            className="text-xs text-text-muted hover:text-text-primary underline ml-1 cursor-pointer"
          >
            Clear all
          </button>
        </div>
      )}

      {/* Active SLA Warning / Breach Alert Banner */}
      {activeSlaBannerAlert && (
        <SlaAlertBanner
          alert={activeSlaBannerAlert}
          onInspect={(a) => setInspectAlert(a)}
          onDismiss={(id) => setDismissedAlertIds((prev) => new Set([...prev, id]))}
        />
      )}

      {/* Main Ticket Table View (Screen 61) */}
      <div className="bg-surface-card rounded-xl shadow-sm border border-border-subtle/50 overflow-hidden flex flex-col">
        {displayedLoading ? (
          <div className="flex items-center justify-center p-12">
            <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-primary" />
            <span className="ml-3 font-body-md text-text-secondary">Loading ticket records...</span>
          </div>
        ) : displayedError ? (
          <div className="p-6">
            <ErrorState
              variant={displayedError === 'Cannot reach the server' ? 'network' : displayedError === 'The filter is not valid' ? 'empty-search' : '500'}
              title={displayedError === 'Cannot reach the server' ? 'Connection Error' : displayedError === 'The filter is not valid' ? 'Invalid Filter' : 'Unable to Load Tickets'}
              description={displayedError}
              onRetry={() => (isMyTicketsFilter ? fetchMyAssignedTickets() : refetch(true))}
              isRetrying={isRetrying}
            />
          </div>
        ) : displayedTickets.length === 0 ? (
          (() => {
            const ticketViewState = resolveCollectionViewState({
              loading: displayedLoading,
              error: displayedError,
              items: displayedTickets,
              searchQuery: search,
              hasActiveFilters:
                statusFilter !== 'all' ||
                severityFilter !== 'all' ||
                slaFilter !== 'all' ||
                ackFilter !== 'all' ||
                assigneeFilter !== 'all' ||
                taskFilter !== 'all',
            });
            const isSearch = ticketViewState === COLLECTION_STATES.EMPTY_SEARCH;
            const isFiltered = ticketViewState === COLLECTION_STATES.EMPTY_FILTERED;
            const userRole = (currentUser?.role || '').toLowerCase();
            const canCreateTicket = userRole !== 'viewer';
            return (
              <div className="p-4">
                <EmptyState
                  variant={isSearch ? 'search' : isFiltered ? 'filtered' : 'default'}
                  icon="confirmation_number"
                  title={
                    isSearch
                      ? 'No Tickets Match Your Search'
                      : isFiltered
                      ? 'No Tickets Match Active Filters'
                      : 'No Tickets Created Yet'
                  }
                  description={
                    isSearch || isFiltered
                      ? 'Adjust your search query or clear active status, severity, and SLA filters.'
                      : 'Create a ticket to begin triage, SLA tracking, and incident resolution.'
                  }
                  canPerformAction={canCreateTicket}
                  action={{
                    label: 'New Ticket',
                    onClick: () => setShowCreateModal(true),
                  }}
                  secondaryAction={
                    isSearch || isFiltered
                      ? {
                          label: 'Clear Filters',
                          onClick: handleClearAllFilters,
                        }
                      : null
                  }
                  className="border-0 shadow-none"
                />
              </div>
            );
          })()
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[700px] text-left font-body-sm text-body-sm">
              <thead className="bg-canvas-lavender/70 font-label-sm text-label-sm text-text-muted uppercase tracking-wider border-b border-border-subtle select-none">
                <tr>
                  <th className="py-3 px-4">Ticket</th>
                  <th className="py-3 px-4">Title</th>
                  <th className="py-3 px-4">Project</th>
                  <th className="py-3 px-4">Severity</th>
                  <th className="py-3 px-4">Status</th>
                  <th className="py-3 px-4">SLA Timer</th>
                  <th className="py-3 px-4">Assignee</th>
                  <th className="py-3 px-4 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border-subtle/40">
                {displayedTickets.map((t) => {
                  const sevKey = (t.severity || '').toLowerCase();
                  const stKey = (t.status || '').toLowerCase();
                  const sevConfig = SEVERITY_CONFIG[sevKey] || SEVERITY_CONFIG.minor;
                  const stConfig = STATUS_CONFIG[stKey] || STATUS_CONFIG.open;

                  return (
                    <tr
                      key={t.id}
                      onClick={() => navigate(`/workspace/tickets/${t.id}`)}
                      className={`hover:bg-canvas-lavender/30 transition-colors cursor-pointer group ${
                        t.is_breached ? 'bg-error-container/10' : ''
                      }`}
                    >
                      {/* Ticket Number & Breach Overrun Badge */}
                      <td className="py-3 px-4 font-mono font-bold text-text-primary text-xs whitespace-nowrap">
                        <div className="flex items-center gap-2">
                          <span>{t.ticket_number}</span>
                          {t.is_breached && (
                            <span
                              className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-bold font-mono bg-error/15 text-severity-blocker border border-severity-blocker/30 shrink-0"
                              title={`SLA breached at ${t.breached_at ? new Date(t.breached_at).toLocaleString() : ''}`}
                            >
                              <span className="material-symbols-outlined text-[13px]">alarm_off</span>
                              <span>+{t.overrun_duration || 'Breached'}</span>
                            </span>
                          )}
                        </div>
                      </td>

                      {/* Title & Task Chip */}
                      <td className="py-3 px-4 font-semibold text-text-primary group-hover:text-primary transition-colors max-w-md">
                        <div className="flex items-center gap-2 flex-wrap">
                          <span className="truncate">{t.title}</span>
                          {t.task && (
                            <span
                              onClick={(e) => {
                                e.stopPropagation();
                                navigate(`/workspace/tasks?task_id=${t.task.id}`);
                              }}
                              className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-mono font-medium bg-canvas-lavender hover:bg-primary-fixed text-text-secondary hover:text-primary border border-border-subtle hover:border-primary transition-colors shrink-0"
                              title={`Linked task: ${t.task.key} - ${t.task.title}`}
                            >
                              <span className="material-symbols-outlined text-[12px]">assignment</span>
                              <span>{t.task.key}</span>
                            </span>
                          )}
                        </div>
                      </td>

                      {/* Project Badge */}
                      <td className="py-3 px-4">
                        <span className="px-2 py-0.5 rounded bg-primary-fixed text-primary font-mono text-xs font-bold">
                          {t.project?.key || 'PLTFRM'}
                        </span>
                      </td>

                      {/* Severity Badge */}
                      <td className="py-3 px-4">
                        <span className={`inline-flex items-center gap-1 px-2.5 py-0.5 rounded-md font-label-sm text-label-sm font-semibold ${sevConfig.bgBadge} ${sevConfig.textBadge}`}>
                          <span className="material-symbols-outlined text-sm">{sevConfig.icon}</span>
                          <span>{sevConfig.label}</span>
                        </span>
                      </td>

                      {/* Status Badge */}
                      <td className="py-3 px-4">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className={`inline-flex items-center px-2.5 py-0.5 rounded-full font-label-sm text-label-sm font-semibold ${stConfig.badge}`}>
                            {stKey === 'passed'
                              ? (t.assignee?.full_name ? `Passed to ${t.assignee.full_name}` : 'Passed')
                              : stKey === 'resolved'
                              ? 'Legacy: resolved'
                              : stConfig.label}
                          </span>
                          {(t.ack_status || '').toLowerCase() === 'pending' && (
                            <span
                              className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full font-label-sm text-label-sm font-semibold ${
                                t.is_overdue
                                  ? 'bg-severity-blocker/15 text-severity-blocker border border-severity-blocker/30'
                                  : 'bg-amber-500/15 text-amber-700 dark:text-amber-300 border border-amber-500/30'
                              }`}
                              title={t.assigned_at ? `Awaiting acknowledgment since ${new Date(t.assigned_at).toLocaleString()}` : 'Awaiting acknowledgment'}
                            >
                              <span className="material-symbols-outlined text-[13px]">{t.is_overdue ? 'schedule' : 'hourglass_top'}</span>
                              <span>Awaiting acknowledgment</span>
                              {t.is_overdue && <span className="uppercase text-[10px]">· Overdue</span>}
                            </span>
                          )}
                          {(t.awaiting_reassignment || ((t.ack_status || '').toLowerCase() === 'declined' && !t.assignee_id)) && (
                            <span
                              data-testid="awaiting-reassignment-badge"
                              className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full font-label-sm text-label-sm font-semibold bg-severity-blocker/15 text-severity-blocker border border-severity-blocker/30"
                              title={t.decline_reason ? `Declined: ${t.decline_reason}` : 'Assignment declined — awaiting reassignment'}
                            >
                              <span className="material-symbols-outlined text-[13px]">assignment_return</span>
                              <span>Awaiting Reassignment</span>
                            </span>
                          )}
                        </div>
                      </td>

                      {/* SLA Timer Matrix Pill */}
                      <td className="py-3 px-4 whitespace-nowrap">
                        <SlaTimerPill
                          ticket={t}
                          nowMs={slaNowMs}
                          fetchedAtMs={alertsFetchedAtMs}
                        />
                      </td>

                      {/* Assignee Avatar */}
                      <td className="py-3 px-4">
                        <div className="flex items-center gap-2">
                          <Avatar
                            src={t.assignee?.avatar_url}
                            name={t.assignee?.full_name || 'Unassigned'}
                            size="xs"
                            ring="ring-1 ring-border-subtle"
                          />
                          <span className="text-text-secondary truncate text-xs">
                            {t.assignee?.full_name || 'Unassigned'}
                          </span>
                        </div>
                      </td>

                      {/* Actions */}
                      <td className="py-3 px-4 text-right" onClick={(e) => e.stopPropagation()}>
                        <TicketQuickActions
                          currentUser={currentUser}
                          ticket={t}
                          onOpenModal={(type, targetTicket) => {
                            setActiveModal(type);
                            setModalTicket(targetTicket);
                          }}
                          onNavigateDetails={(targetTicket) => navigate(`/workspace/tickets/${targetTicket.id}`)}
                        />
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Screen 64 Create Ticket Modal */}
      {showCreateModal && (
        <CreateTicketModal
          isOpen={showCreateModal}
          onClose={() => setShowCreateModal(false)}
          onTicketCreated={() => {
            refetch();
            if (isMyTicketsFilter) fetchMyAssignedTickets();
          }}
        />
      )}

      {/* Shared Ticket Workflow Modals (Prompts 42-45) */}
      <TicketActionModals
        activeModal={activeModal}
        modalTicket={modalTicket}
        onClose={() => {
          setActiveModal(null);
          setModalTicket(null);
        }}
        onUpdated={() => {
          refetch();
          if (isMyTicketsFilter) fetchMyAssignedTickets();
        }}
      />

      {/* SLA Alert Inspection Modal */}
      <SlaAlertDetailModal
        alert={inspectAlert}
        isOpen={Boolean(inspectAlert)}
        onClose={() => setInspectAlert(null)}
      />
    </div>
  );
};

export default TicketsDashboardPage;
