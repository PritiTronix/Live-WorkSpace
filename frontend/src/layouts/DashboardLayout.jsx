import React, { useState, useEffect, useRef } from 'react';
import { Outlet, Link, useLocation, useNavigate } from 'react-router-dom';
import Sidebar from '../components/navigation/Sidebar';
import GlobalTopBar from '../components/navigation/GlobalTopBar';
import GlobalPlusMenu from '../components/navigation/GlobalPlusMenu';
import GlobalSearchOverlay from '../components/navigation/GlobalSearchOverlay';
import {authService, notificationService, organizationService, dashboardService, connectDashboardWebSocket, connectNotificationsWebSocket, safeCloseWebSocket } from '../services/api';
import CreateTaskModal from '../modules/tasks/components/CreateTaskModal';
import { taskService } from '../modules/tasks/services/taskService';
import CreateTicketModal from '../modules/tickets/components/CreateTicketModal';
import CreateProjectModal from '../modules/projects/CreateProjectModal';
import InviteMemberModal from '../modules/members/components/InviteMemberModal';
import CreateEditTeamModal from '../modules/members/components/CreateEditTeamModal';
import FileUploadModal from '../modules/files/components/FileUploadModal';
import CreateDiscussionModal from '../modules/discussions/components/CreateDiscussionModal';
import KeyboardShortcutsModal from '../components/modals/KeyboardShortcutsModal';
import ErrorBoundary from '../components/common/ErrorBoundary';
import { isSidebarItemActive } from '../utils/navigation';
import { lockScroll, unlockScroll } from '../utils/scrollLock';
import { useTheme } from '../context/ThemeContext';
import { useToast } from '../context/ToastContext';
import { MandatoryActionProvider } from '../context/MandatoryActionContext';
import { resolveSidebarCollapsed } from '../utils/themeResolution';

/**
 * DashboardLayout
 * Application workspace shell:
 * - Collapsible Sidebar (w-72 or w-20) on desktop
 * - Mobile: hidden sidebar replaced by slide-in drawer + bottom nav bar
 * - Global Top Bar with live unread notification count
 * - Global Plus Action Menu
 * - Global Spotlight Search (Ctrl+K / Cmd+K)
 */
export const DashboardLayout = () => {
  const location = useLocation();
  const navigate = useNavigate();
  const { appearance } = useTheme();
  const toast = useToast();
  const preferredSidebarMode = appearance?.sidebar_mode || 'expanded';

  // Detect active project context from URL when inside a project workspace
  const projectPathMatch = location.pathname.match(/\/workspace\/projects\/([^/]+)/);
  const currentProjectId = projectPathMatch ? projectPathMatch[1] : undefined;
  const [isSidebarCollapsed, setIsSidebarCollapsed] = useState(() => {
    const vw = typeof window !== 'undefined' ? window.innerWidth : 1280;
    return resolveSidebarCollapsed(preferredSidebarMode, vw);
  });
  const [isMobileSidebarOpen, setIsMobileSidebarOpen] = useState(false);
  const [isSearchOpen, setIsSearchOpen] = useState(false);
  const [isPlusMenuOpen, setIsPlusMenuOpen] = useState(false);
  const [isCreateTaskModalOpen, setIsCreateTaskModalOpen] = useState(false);
  const [isCreateTicketModalOpen, setIsCreateTicketModalOpen] = useState(false);
  const [isCreateProjectModalOpen, setIsCreateProjectModalOpen] = useState(false);
  const [isInviteMemberModalOpen, setIsInviteMemberModalOpen] = useState(false);
  const [isCreateTeamModalOpen, setIsCreateTeamModalOpen] = useState(false);
  const [isFileUploadModalOpen, setIsFileUploadModalOpen] = useState(false);
  const [isCreateDiscussionModalOpen, setIsCreateDiscussionModalOpen] = useState(false);
  const [isShortcutsOpen, setIsShortcutsOpen] = useState(false);
  const [unreadCount, setUnreadCount] = useState(0);
  const [inboxCount, setInboxCount] = useState(0);
  const [slaBreachCount, setSlaBreachCount] = useState(0);
  const [priorityIssuesCount, setPriorityIssuesCount] = useState(0);
  const [openTicketsCount, setOpenTicketsCount] = useState(0);
  const [workspaceName, setWorkspaceName] = useState(() => {
    const syncUser = authService.getCurrentUserSync();
    return syncUser?.organization?.name || syncUser?.organization_summary?.name || syncUser?.memberships?.[0]?.name || syncUser?.memberships?.[0]?.organization_name || '';
  });
  const [currentProjectName, setCurrentProjectName] = useState(null);
  const lastToastedTaskIdRef = useRef(null);
  const badgeRefreshTimerRef = useRef(null);
  const badgeRequestSeqRef = useRef(0);
  const badgeAbortRef = useRef(null);
  const badgeLastFetchedAtRef = useRef(0);

  // Sync global persisted sidebar display preference
  useEffect(() => {
    const vw = typeof window !== 'undefined' ? window.innerWidth : 1280;
    setIsSidebarCollapsed(resolveSidebarCollapsed(preferredSidebarMode, vw));
  }, [preferredSidebarMode]);

  // Responsive Breakpoint Handler: automatically adapt sidebar on tablet vs desktop
  useEffect(() => {
    let lastWidth = window.innerWidth;
    const handleResize = () => {
      const currentWidth = window.innerWidth;
      // Crossing from desktop into tablet -> collapse sidebar
      if (currentWidth >= 768 && currentWidth < 1180 && lastWidth >= 1180) {
        setIsSidebarCollapsed(true);
      }
      // Crossing from tablet into desktop -> restore persisted sidebar preference
      else if (currentWidth >= 1180 && lastWidth < 1180) {
        setIsSidebarCollapsed(preferredSidebarMode === 'collapsed');
      }
      // Close mobile drawer if resized to tablet/desktop
      if (currentWidth >= 768) {
        setIsMobileSidebarOpen(false);
      }
      lastWidth = currentWidth;
    };

    window.addEventListener('resize', handleResize);
    return () => window.removeEventListener('resize', handleResize);
  }, [preferredSidebarMode]);

  // Fetch workspace and live badges without overwriting valid values on transient errors
  const refreshBadges = async ({ notifOnly = false } = {}) => {
    if (badgeAbortRef.current) {
      badgeAbortRef.current.abort();
    }
    const controller = new AbortController();
    badgeAbortRef.current = controller;
    badgeRequestSeqRef.current += 1;
    badgeLastFetchedAtRef.current = Date.now();
    const reqSeq = badgeRequestSeqRef.current;

    const currentPath = window.location?.pathname || location.pathname || '';
    const isDashboardActive =
      currentPath === '/workspace/dashboard' ||
      currentPath === '/workspace' ||
      currentPath === '/workspace/';

    try {
      const fetchDashboardBadges = !notifOnly && !isDashboardActive;
      const [uRes, metricsRes, priorityTktsRes] = await Promise.allSettled([
        notificationService.getUnreadCount(),
        fetchDashboardBadges ? dashboardService.getMetrics({}, { signal: controller.signal }) : Promise.resolve(null),
        fetchDashboardBadges ? dashboardService.getPriorityTickets({}, { signal: controller.signal }) : Promise.resolve(null),
      ]);

      if (controller.signal.aborted || reqSeq !== badgeRequestSeqRef.current) {
        return;
      }

      let notifBreachCount = null;
      if (uRes.status === 'fulfilled') {
        const payload = uRes.value?.data || uRes.value;
        const totalUnread = typeof payload === 'object' && payload !== null
          ? (payload.unread_count ?? 0)
          : (Number(payload) || 0);
        const totalInbox = typeof payload === 'object' && payload !== null && typeof payload.inbox_count === 'number'
          ? payload.inbox_count
          : 0;
        notifBreachCount = typeof payload === 'object' && payload !== null
          ? (payload.sla_breach_count ?? null)
          : null;
        setUnreadCount(totalUnread);
        setInboxCount(totalInbox);
      }

      if (metricsRes.status === 'fulfilled' && metricsRes.value && typeof metricsRes.value === 'object') {
        const m = metricsRes.value;
        if (typeof m.sla_breached === 'number' && Number.isFinite(m.sla_breached)) {
          setSlaBreachCount(m.sla_breached);
        } else if (typeof notifBreachCount === 'number') {
          setSlaBreachCount(notifBreachCount);
        }
        if (typeof m.open_tickets === 'number' && Number.isFinite(m.open_tickets)) {
          setOpenTicketsCount(m.open_tickets);
        }
      } else if (fetchDashboardBadges && typeof notifBreachCount === 'number') {
        setSlaBreachCount(notifBreachCount);
      }

      if (priorityTktsRes.status === 'fulfilled' && Array.isArray(priorityTktsRes.value)) {
        setPriorityIssuesCount(priorityTktsRes.value.length || 0);
      }
    } catch (err) {
      if (err?.name !== 'CanceledError' && err?.code !== 'ERR_CANCELED') {
        console.warn('Failed to refresh badges:', err);
      }
    }
  };

  const scheduleRefreshBadges = (options = {}) => {
    if (badgeRefreshTimerRef.current) {
      clearTimeout(badgeRefreshTimerRef.current);
    }
    badgeRefreshTimerRef.current = setTimeout(() => {
      badgeRefreshTimerRef.current = null;
      refreshBadges(options);
    }, 200);
  };

  useEffect(() => {
    authService.getCurrentUser().then((u) => {
      const orgName = u?.organization?.name || u?.organization_summary?.name || u?.memberships?.[0]?.name || u?.memberships?.[0]?.organization_name;
      if (orgName) setWorkspaceName(orgName);
    });

    let activeOrgId = authService.getCurrentUserSync()?.organization_id || null;
    let ws = null;
    let notifWs = null;

    const handleDashboardWsEvent = (event) => {
      const evName = (event?.event || event?.type || '').toLowerCase();
      if (
        evName === 'metrics_update' ||
        evName === 'priority_tickets_update' ||
        evName === 'notification_new' ||
        evName === 'task_created' ||
        evName === 'task_updated' ||
        evName === 'task_status_changed' ||
        evName === 'task_deleted' ||
        evName === 'ticket_created' ||
        evName === 'ticket_updated' ||
        evName === 'ticket_deleted' ||
        evName === 'ticket_status_changed' ||
        evName === 'ticket_severity_changed' ||
        evName === 'project_created' ||
        evName === 'project_updated' ||
        evName === 'project_deleted'
      ) {
        scheduleRefreshBadges();
      }
    };

    const handleNotifWsEvent = (event) => {
      if (event?.event === 'new_notification') {
        scheduleRefreshBadges();
      } else if (
        event?.event === 'notification_read' ||
        event?.event === 'all_notifications_read'
      ) {
        scheduleRefreshBadges({ notifOnly: true });
      }
    };

    const handleDashboardBadgesSynced = (e) => {
      const detail = e?.detail;
      if (!detail) return;
      if (typeof detail.sla_breached === 'number' && Number.isFinite(detail.sla_breached)) {
        setSlaBreachCount(detail.sla_breached);
      }
      if (typeof detail.open_tickets === 'number' && Number.isFinite(detail.open_tickets)) {
        setOpenTicketsCount(detail.open_tickets);
      }
      if (typeof detail.priorityCount === 'number' && Number.isFinite(detail.priorityCount)) {
        setPriorityIssuesCount(detail.priorityCount);
      }
    };

    const startSockets = () => {
      if (ws) safeCloseWebSocket(ws);
      if (notifWs) safeCloseWebSocket(notifWs);
      ws = connectDashboardWebSocket(handleDashboardWsEvent);
      notifWs = connectNotificationsWebSocket(handleNotifWsEvent);
    };

    const handleWorkspaceSettingsUpdated = (e) => {
      if (e.detail?.name) {
        setWorkspaceName(e.detail.name);
      }
    };
    const handleAuthUserUpdated = (e) => {
      const u = e.detail;
      const orgName = u?.organization?.name || u?.organization_summary?.name || u?.memberships?.[0]?.name || u?.memberships?.[0]?.organization_name;
      if (orgName) setWorkspaceName(orgName);
      const nextOrgId = u?.organization_id || null;
      if (nextOrgId && nextOrgId !== activeOrgId) {
        activeOrgId = nextOrgId;
        startSockets();
        scheduleRefreshBadges();
      }
    };
    window.addEventListener('workspace-settings-updated', handleWorkspaceSettingsUpdated);
    window.addEventListener('auth-user-updated', handleAuthUserUpdated);

    startSockets();

    const handleNotifOnlyUpdate = () => {
      scheduleRefreshBadges({ notifOnly: true });
    };
    const handleNotifUpdate = () => {
      scheduleRefreshBadges();
    };
    const handleTaskCreatedToast = (e) => {
      scheduleRefreshBadges();
      const created = e?.detail;
      if (!created) return;
      if (created.id && lastToastedTaskIdRef.current === created.id) return;
      if (created.id) lastToastedTaskIdRef.current = created.id;

      const label = created.task_number ? `${created.task_number}: ${created.title}` : (created.title || 'Task');
      toast.success(`Created task ${label}`, {
        dedupeKey: created.id ? `task-created-${created.id}` : undefined,
        action: created.id
          ? {
              label: 'View Tasks',
              onClick: () => navigate('/workspace/tasks'),
            }
          : undefined,
      });
    };
    window.addEventListener('notifications-updated', handleNotifOnlyUpdate);
    window.addEventListener('dashboard-badges-synced', handleDashboardBadgesSynced);
    window.addEventListener('task-created', handleTaskCreatedToast);
    window.addEventListener('task-updated', handleNotifUpdate);
    window.addEventListener('task-deleted', handleNotifUpdate);
    window.addEventListener('ticket-created', handleNotifUpdate);
    window.addEventListener('ticket-updated', handleNotifUpdate);
    window.addEventListener('ticket-deleted', handleNotifUpdate);

    const handleWorkspaceRevoked = () => {
      if (badgeRefreshTimerRef.current) clearTimeout(badgeRefreshTimerRef.current);
      if (badgeAbortRef.current) badgeAbortRef.current.abort();
      setUnreadCount(0);
      setInboxCount(0);
      setSlaBreachCount(0);
      setPriorityIssuesCount(0);
      setOpenTicketsCount(0);
      setWorkspaceName('');
      if (ws) safeCloseWebSocket(ws);
      if (notifWs) safeCloseWebSocket(notifWs);
    };
    window.addEventListener('workspace-access-revoked', handleWorkspaceRevoked);
    window.addEventListener('auth-session-expired', handleWorkspaceRevoked);

    return () => {
      window.removeEventListener('workspace-settings-updated', handleWorkspaceSettingsUpdated);
      window.removeEventListener('auth-user-updated', handleAuthUserUpdated);
      window.removeEventListener('notifications-updated', handleNotifOnlyUpdate);
      window.removeEventListener('dashboard-badges-synced', handleDashboardBadgesSynced);
      window.removeEventListener('task-created', handleTaskCreatedToast);
      window.removeEventListener('task-updated', handleNotifUpdate);
      window.removeEventListener('task-deleted', handleNotifUpdate);
      window.removeEventListener('ticket-created', handleNotifUpdate);
      window.removeEventListener('ticket-updated', handleNotifUpdate);
      window.removeEventListener('ticket-deleted', handleNotifUpdate);
      window.removeEventListener('workspace-access-revoked', handleWorkspaceRevoked);
      window.removeEventListener('auth-session-expired', handleWorkspaceRevoked);
      if (badgeRefreshTimerRef.current) clearTimeout(badgeRefreshTimerRef.current);
      if (badgeAbortRef.current) badgeAbortRef.current.abort();
      if (ws) safeCloseWebSocket(ws);
      if (notifWs) safeCloseWebSocket(notifWs);
    };
  }, []);

  useEffect(() => {
    if (Date.now() - badgeLastFetchedAtRef.current >= 15000) {
      scheduleRefreshBadges();
    }
  }, [location.pathname]);

  // Dynamic breadcrumbs based on active route and verified tenant data
  const getBreadcrumbs = () => {
    const path = location.pathname;
    if (path === '/workspace/dashboard' || path === '/workspace' || path === '/workspace/') {
      return [workspaceName, 'Dashboard'];
    }
    if (path.startsWith('/workspace/inbox')) {
      return [workspaceName, 'Inbox'];
    }
    if (path.startsWith('/workspace/notifications')) {
      return [workspaceName, 'Notifications'];
    }
    if (path.startsWith('/workspace/projects/')) {
      return currentProjectName ? [workspaceName, 'Projects', currentProjectName] : [workspaceName, 'Projects', 'Project Detail'];
    }
    if (path === '/workspace/projects') {
      return [workspaceName, 'Projects'];
    }
    if (path === '/workspace/tasks/my-tasks' || path === '/workspace/tasks/my') {
      return [workspaceName, 'Tasks', 'My Tasks'];
    }
    if (path === '/workspace/tasks/all') {
      return [workspaceName, 'Tasks', 'All Tasks'];
    }
    if (path.startsWith('/workspace/tasks')) {
      return [workspaceName, 'Tasks'];
    }
    if (path === '/workspace/tickets/critical') {
      return [workspaceName, 'Tickets', 'Priority Issues'];
    }
    if (path === '/workspace/tickets/priority') {
      return [workspaceName, 'Tickets', 'Priority View'];
    }
    if (path === '/workspace/tickets/board') {
      return [workspaceName, 'Tickets', 'Board View'];
    }
    if (path.startsWith('/workspace/tickets/')) {
      return [workspaceName, 'Tickets', 'Ticket Detail'];
    }
    if (path === '/workspace/tickets') {
      return [workspaceName, 'Tickets'];
    }
    if (path.startsWith('/workspace/members')) {
      return [workspaceName, 'Team Members'];
    }
    if (path.startsWith('/workspace/discussions/')) {
      return [workspaceName, 'Discussions', 'Discussion Thread'];
    }
    if (path.startsWith('/workspace/discussions')) {
      return [workspaceName, 'Discussions'];
    }
    if (path.startsWith('/workspace/files')) {
      return [workspaceName, 'Files'];
    }
    if (path.startsWith('/workspace/sla')) {
      return [workspaceName, 'SLA Overview'];
    }
    if (path.startsWith('/workspace/audit-logs')) {
      return [workspaceName, 'Activity Logs'];
    }
    if (path.startsWith('/workspace/analytics')) {
      return [workspaceName, 'Reports'];
    }
    if (path === '/workspace/settings/workspace') {
      return [workspaceName, 'Settings', 'Workspace Settings'];
    }
    if (path === '/workspace/settings/roles') {
      return [workspaceName, 'Settings', 'Roles & Permissions'];
    }
    if (path === '/workspace/settings/members') {
      return [workspaceName, 'Settings', 'Member Management'];
    }
    if (path === '/workspace/settings/sla') {
      return [workspaceName, 'Settings', 'SLA Config'];
    }
    if (path === '/workspace/settings/notifications') {
      return [workspaceName, 'Settings', 'Notifications'];
    }
    if (path === '/workspace/settings/appearance') {
      return [workspaceName, 'Settings', 'Appearance'];
    }
    if (path.startsWith('/workspace/settings')) {
      return [workspaceName, 'Settings'];
    }
    return [workspaceName];
  };

  // Synchronize browser tab document.title with verified page context
  useEffect(() => {
    const crumbs = getBreadcrumbs();
    if (crumbs && crumbs.length > 1) {
      document.title = `${crumbs.slice(1).join(' / ')} — ${workspaceName || 'Live Workspace'}`;
    } else if (workspaceName) {
      document.title = `${workspaceName} — Live Workspace`;
    }
  }, [location.pathname, workspaceName, currentProjectName]);

  // Global keyboard shortcuts (Ctrl+K or Cmd+K for Search, ? for Shortcuts)
  useEffect(() => {
    const handleGlobalKeyDown = (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setIsSearchOpen((prev) => !prev);
      } else if (e.key === '?' && !['INPUT', 'TEXTAREA'].includes(e.target?.tagName)) {
        e.preventDefault();
        setIsShortcutsOpen((prev) => !prev);
      }
    };
    window.addEventListener('keydown', handleGlobalKeyDown);
    return () => window.removeEventListener('keydown', handleGlobalKeyDown);
  }, []);

  // Close mobile sidebar on route change
  useEffect(() => {
    setIsMobileSidebarOpen(false);
  }, [location.pathname]);

  // Lock body scroll and listen for Escape key when mobile sidebar drawer is open
  useEffect(() => {
    if (!isMobileSidebarOpen) return;
    lockScroll();
    const handleKeyDown = (e) => {
      if (e.key === 'Escape') {
        setIsMobileSidebarOpen(false);
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      unlockScroll();
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [isMobileSidebarOpen]);

  const handleActionSelect = (actionType) => {
    setIsPlusMenuOpen(false);
    if (actionType === 'CREATE_PROJECT') {
      setIsCreateProjectModalOpen(true);
    } else if (actionType === 'CREATE_TASK') {
      setIsCreateTaskModalOpen(true);
    } else if (actionType === 'CREATE_TICKET') {
      setIsCreateTicketModalOpen(true);
    } else if (actionType === 'INVITE_MEMBER') {
      setIsInviteMemberModalOpen(true);
    } else if (actionType === 'CREATE_TEAM') {
      setIsCreateTeamModalOpen(true);
    } else if (actionType === 'UPLOAD_DOC') {
      setIsFileUploadModalOpen(true);
    } else if (actionType === 'POST_ANNOUNCEMENT') {
      setIsCreateDiscussionModalOpen(true);
    } else if (actionType === 'OPEN_SHORTCUTS') {
      setIsShortcutsOpen(true);
    }
  };

  const handleSearchResultSelect = (result) => {
    setIsSearchOpen(false);
    if (result && result.route) {
      navigate(result.route);
    }
  };

  return (
    <MandatoryActionProvider>
      <div className="min-h-screen bg-canvas-default text-text-primary flex">
      {/* ── 1. Desktop Sidebar ── */}
      <div className="hidden md:block">
        <Sidebar
          isCollapsed={isSidebarCollapsed}
          onToggleCollapse={() => setIsSidebarCollapsed((prev) => !prev)}
          onOpenCreate={() => setIsPlusMenuOpen(true)}
          onOpenShortcuts={() => setIsShortcutsOpen(true)}
          unreadNotifications={unreadCount}
          inboxCount={inboxCount}
          priorityIssuesCount={priorityIssuesCount}
        />
      </div>

      {/* ── 2. Mobile Drawer Sidebar (Prompt 89) ── */}
      <div
        className={`fixed inset-0 z-50 md:hidden transition-opacity duration-300 ${
          isMobileSidebarOpen
            ? 'opacity-100 pointer-events-auto'
            : 'opacity-0 pointer-events-none'
        }`}
      >
        <div
          className="absolute inset-0 bg-inverse-surface/40 backdrop-blur-sm"
          onClick={() => setIsMobileSidebarOpen(false)}
        />
        <div
          className={`absolute top-0 left-0 bottom-0 w-72 max-w-[85vw] bg-surface-sidebar shadow-2xl transition-transform duration-300 ease-out flex flex-col ${
            isMobileSidebarOpen ? 'translate-x-0' : '-translate-x-full'
          }`}
        >
          <div className="flex items-center justify-between p-4 border-b border-border-subtle">
            <span className="font-headline-sm text-headline-sm text-text-primary">Navigation</span>
            <button
              onClick={() => setIsMobileSidebarOpen(false)}
              className="w-11 h-11 min-w-[44px] min-h-[44px] rounded-lg hover:bg-canvas-lavender flex items-center justify-center text-text-secondary cursor-pointer"
              aria-label="Close navigation"
            >
              <span className="material-symbols-outlined text-[20px]">close</span>
            </button>
          </div>
          <div className="flex-1 overflow-y-auto">
            <Sidebar
              isCollapsed={false}
              onToggleCollapse={() => {}}
              onOpenCreate={() => {
                setIsMobileSidebarOpen(false);
                setIsPlusMenuOpen(true);
              }}
              onOpenShortcuts={() => {
                setIsMobileSidebarOpen(false);
                setIsShortcutsOpen(true);
              }}
              unreadNotifications={unreadCount}
              inboxCount={inboxCount}
              priorityIssuesCount={priorityIssuesCount}
              isMobile={true}
              onNavigate={() => setIsMobileSidebarOpen(false)}
            />
          </div>
        </div>
      </div>

      {/* ── Main Workspace Viewport ── */}
      <div
        className={`flex-1 flex flex-col min-w-0 transition-all duration-200 ${
          isSidebarCollapsed ? 'md:pl-20' : 'md:pl-72'
        }`}
      >
        {/* Mobile Top Bar (hamburger + logo) */}
        <div className="md:hidden fixed top-0 left-0 right-0 h-14 bg-surface-card border-b border-border-subtle flex items-center px-3 sm:px-4 gap-2 sm:gap-3 z-40 shadow-sm">
          <button
            onClick={() => setIsMobileSidebarOpen(true)}
            type="button"
            className="w-11 h-11 min-w-[44px] min-h-[44px] rounded-lg hover:bg-canvas-lavender flex items-center justify-center text-text-secondary cursor-pointer"
            aria-label="Open menu"
          >
            <span className="material-symbols-outlined text-[22px]">menu</span>
          </button>
          <div className="flex items-center gap-2 flex-1 min-w-0">
            <div className="w-7 h-7 rounded-lg bg-primary-container flex items-center justify-center text-on-primary font-bold text-sm shrink-0">
              {workspaceName ? (workspaceName.trim().split(/\s+/).length >= 2 ? (workspaceName.trim().split(/\s+/)[0][0] + workspaceName.trim().split(/\s+/)[1][0]).toUpperCase() : workspaceName.slice(0, 2).toUpperCase()) : ''}
            </div>
            <span className="font-headline-sm text-headline-sm text-text-primary truncate">{workspaceName}</span>
          </div>
          <button
            onClick={() => setIsSearchOpen(true)}
            type="button"
            className="w-11 h-11 min-w-[44px] min-h-[44px] rounded-lg hover:bg-canvas-lavender flex items-center justify-center text-text-secondary cursor-pointer"
            aria-label="Search"
          >
            <span className="material-symbols-outlined text-[20px]">search</span>
          </button>
          <div className="relative">
            <button
              onClick={() => setIsPlusMenuOpen((prev) => !prev)}
              type="button"
              className="w-11 h-11 min-w-[44px] min-h-[44px] rounded-lg bg-btn-primary text-on-primary flex items-center justify-center shadow-sm cursor-pointer"
              aria-label="Create"
            >
              <span className="material-symbols-outlined text-[20px]">add</span>
            </button>
          </div>
        </div>

        {/* Desktop Global Top Bar */}
        <div className="hidden md:block">
          <GlobalTopBar
            isCollapsed={isSidebarCollapsed}
            onOpenSearch={() => setIsSearchOpen(true)}
            onTogglePlusMenu={() => setIsPlusMenuOpen((prev) => !prev)}
            isPlusMenuOpen={isPlusMenuOpen}
            activeBreadcrumbs={getBreadcrumbs()}
            unreadNotifications={unreadCount}
            slaBreachCount={slaBreachCount}
          />
        </div>

        {/* Content Viewport */}
        <main className="flex-1 pt-16 md:pt-20 px-3 sm:px-4 md:px-6 lg:px-8 py-4 sm:py-6 min-h-screen overflow-y-auto pb-24 md:pb-8 w-full max-w-full">
          <div className="w-full max-w-[1720px] mx-auto min-w-0">
            <ErrorBoundary key={location.pathname}>
              <Outlet />
            </ErrorBoundary>
          </div>
        </main>

        {/* ── Mobile Bottom Navigation Bar ── */}
        <nav className="fixed bottom-0 left-0 right-0 h-16 bg-surface-card/95 backdrop-blur-md border-t border-border-subtle flex items-center justify-around px-2 z-40 md:hidden shadow-[0_-2px_12px_rgba(20,21,41,0.08)] pb-[env(safe-area-inset-bottom)]">
          <MobileNavItem to="/workspace/dashboard" icon="home" label="Home" />
          <MobileNavItem to="/workspace/tasks" icon="task_alt" label="Tasks" />
          <MobileNavItem to="/workspace/tickets" icon="confirmation_number" label="Tickets" badge={openTicketsCount > 0 ? openTicketsCount : null} />
          <MobileNavItem to="/workspace/notifications" icon="notifications" label="Alerts" badge={unreadCount > 0 ? unreadCount : null} />
          <MobileNavItem to="/workspace/settings" icon="settings" label="Settings" />
        </nav>
      </div>

      {/* ── Global Modals & Overlays ── */}
      <GlobalPlusMenu
        isOpen={isPlusMenuOpen}
        onClose={() => setIsPlusMenuOpen(false)}
        onActionSelect={handleActionSelect}
      />

      <GlobalSearchOverlay
        isOpen={isSearchOpen}
        onClose={() => setIsSearchOpen(false)}
        onSelectResult={handleSearchResultSelect}
      />

      <CreateTaskModal
        isOpen={isCreateTaskModalOpen}
        onClose={() => setIsCreateTaskModalOpen(false)}
        defaultProjectId={currentProjectId || ''}
        onCreateTask={async (payload) => {
          const created = await taskService.create(payload);
          window.dispatchEvent(new CustomEvent('task-created', { detail: created }));
          return created;
        }}
      />

      <CreateTicketModal
        isOpen={isCreateTicketModalOpen}
        onClose={() => setIsCreateTicketModalOpen(false)}
        defaultProjectId={currentProjectId}
        onTicketCreated={() => {
          setIsCreateTicketModalOpen(false);
          window.dispatchEvent(new CustomEvent('ticket-created'));
          toast.success('Ticket created successfully.');
        }}
      />

      <CreateProjectModal
        isOpen={isCreateProjectModalOpen}
        onClose={() => setIsCreateProjectModalOpen(false)}
        onProjectCreated={() => {
          setIsCreateProjectModalOpen(false);
          window.dispatchEvent(new CustomEvent('project-created'));
          toast.success('Project created successfully.');
        }}
      />

      <InviteMemberModal
        isOpen={isInviteMemberModalOpen}
        onClose={() => setIsInviteMemberModalOpen(false)}
        onMemberInvited={() => {
          setIsInviteMemberModalOpen(false);
          toast.success('Workspace invitation sent.');
        }}
      />

      <CreateEditTeamModal
        isOpen={isCreateTeamModalOpen}
        onClose={() => setIsCreateTeamModalOpen(false)}
        onSaved={(created) => {
          setIsCreateTeamModalOpen(false);
          window.dispatchEvent(new CustomEvent('team-updated', { detail: created }));
          toast.success(`Squad "${created.name}" created successfully.`);
        }}
      />

      <FileUploadModal
        isOpen={isFileUploadModalOpen}
        onClose={() => setIsFileUploadModalOpen(false)}
        onFileUploaded={() => {
          setIsFileUploadModalOpen(false);
          toast.success('File uploaded to workspace.');
        }}
      />

      <CreateDiscussionModal
        isOpen={isCreateDiscussionModalOpen}
        onClose={() => setIsCreateDiscussionModalOpen(false)}
        onDiscussionCreated={() => {
          setIsCreateDiscussionModalOpen(false);
          toast.success('Discussion thread published.');
        }}
      />

      <KeyboardShortcutsModal
        isOpen={isShortcutsOpen}
        onClose={() => setIsShortcutsOpen(false)}
      />
      </div>
    </MandatoryActionProvider>
  );
};

/** Reusable bottom nav tab */
function MobileNavItem({ to, icon, label, badge }) {
  const location = useLocation();
  const isActive = isSidebarItemActive(location.pathname, to);

  return (
    <Link
      to={to}
      className={`relative flex flex-col items-center justify-center gap-0.5 px-3 py-1.5 rounded-xl transition-colors min-w-[56px] min-h-[44px] ${
        isActive ? 'text-primary' : 'text-text-muted'
      }`}
    >
      <span className={`material-symbols-outlined text-[22px] ${isActive ? 'text-primary' : 'text-text-secondary'}`}>
        {icon}
      </span>
      <span className={`font-label-sm text-[10px] leading-none ${isActive ? 'text-primary font-semibold' : 'text-text-muted'}`}>
        {label}
      </span>
      {badge > 0 && (
        <span className="absolute top-1 right-2 w-4 h-4 rounded-full bg-severity-blocker text-on-primary text-[9px] font-bold flex items-center justify-center">
          {badge > 9 ? '9+' : badge}
        </span>
      )}
    </Link>
  );
}

export default DashboardLayout;
