import React, { useState, useEffect, useCallback, useRef, useContext } from 'react';
import { useNavigate } from 'react-router-dom';
import { AuthContext } from '../../../context/AuthContext';
import {
  authService,
  projectsService,
  connectDashboardWebSocket,
  safeCloseWebSocket,
  getApiErrorMessage,
} from '../../../services/api';
import { discussionsService } from '../../../services/discussionsService';
import Avatar from '../../../components/common/Avatar';
import CreateDiscussionModal from '../components/CreateDiscussionModal';
import DiscussionAttachmentList from '../components/DiscussionAttachmentList';
import DiscussionAttachmentPicker from '../components/DiscussionAttachmentPicker';
import ConfirmationDialog from '../../design-system/components/ConfirmationDialog';
import EmptyState from '../../design-system/components/EmptyState';
import ErrorState from '../../design-system/components/ErrorState';
import { useToast } from '../../../context/ToastContext';
import { resolveCollectionViewState, COLLECTION_STATES } from '../../../utils/emptyStateResolver';
import {
  DISCUSSION_CATEGORIES,
  getCategoryLabel,
  resolveActiveOrganizationName,
  resolveActiveOrganizationIndustry,
  getAudienceLabel,
  getReactionInfo,
  formatDiscussionTimestamp,
  isValidDiscussionSummary,
  getDiscussionPermissions,
} from '../utils/discussionHelpers';
import {
  canWriteInProject,
  getEffectiveOrgRole,
} from '../../roles-permissions/constants/roleDefinitions';

const REACTION_EMOJIS = ['👍', '🚀', '❤️'];

const isRequestCanceled = (err) =>
  err?.name === 'CanceledError' || err?.code === 'ERR_CANCELED' || err?.name === 'AbortError';

export const TeamDiscussionsPage = () => {
  const navigate = useNavigate();
  const authContext = useContext(AuthContext);

  const [currentUser, setCurrentUser] = useState(
    () => authContext?.user || authService.getCurrentUserSync()
  );
  const [projects, setProjects] = useState([]);

  const [discussions, setDiscussions] = useState([]);
  const [summary, setSummary] = useState(null);
  const [isInitialLoading, setIsInitialLoading] = useState(true);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [feedError, setFeedError] = useState(null);
  const [actionError, setActionError] = useState(null);

  const [activeCategory, setActiveCategory] = useState('all');
  const [activeTopic, setActiveTopic] = useState('all');
  const [searchQuery, setSearchQuery] = useState('');

  // Modal state (Create / Edit / Delete)
  const [isModalOpen, setIsModalOpen] = useState(false);
  const [editingDiscussion, setEditingDiscussion] = useState(null);
  const [deleteTarget, setDeleteTarget] = useState(null);
  const [isDeleting, setIsDeleting] = useState(false);

  // Quick composer state (empty by default)
  const [quickPostContent, setQuickPostContent] = useState('');
  const [quickPostCategory, setQuickPostCategory] = useState('general');
  const [quickProjectId, setQuickProjectId] = useState('');
  const [showQuickAttachments, setShowQuickAttachments] = useState(false);
  const [quickAttachmentIds, setQuickAttachmentIds] = useState([]);
  const [isQuickUploadingAttachments, setIsQuickUploadingAttachments] = useState(false);
  const [quickPickerKey, setQuickPickerKey] = useState(0);
  const [isQuickPosting, setIsQuickPosting] = useState(false);
  const [quickPostError, setQuickPostError] = useState(null);
  const quickTextareaRef = useRef(null);

  // Concurrency, abort, and scope isolation refs
  const abortControllerRef = useRef(null);
  const requestSeqRef = useRef(0);
  const loadedScopeRef = useRef(null);
  const discussionsRef = useRef([]);
  const summaryRef = useRef(null);
  const currentUserRef = useRef(currentUser);
  const syncTimerRef = useRef(null);
  const loadDataRef = useRef(null);
  const prevWsStatusRef = useRef('offline');
  const hasConnectedWsOnceRef = useRef(false);

  discussionsRef.current = discussions;
  summaryRef.current = summary;
  currentUserRef.current = currentUser;

  // Keep currentUser synchronized with AuthContext and profile update events
  useEffect(() => {
    if (authContext?.user) {
      setCurrentUser(authContext.user);
    }
  }, [authContext?.user]);

  useEffect(() => {
    let mounted = true;
    authService.getCurrentUser().then((userData) => {
      if (mounted && userData) {
        setCurrentUser(userData);
      }
    });

    const handleUserUpdated = (e) => {
      if (e?.detail) {
        setCurrentUser((prev) => ({ ...(prev || {}), ...e.detail }));
      }
    };
    window.addEventListener('auth-user-updated', handleUserUpdated);
    window.addEventListener('user-profile-updated', handleUserUpdated);
    return () => {
      mounted = false;
      window.removeEventListener('auth-user-updated', handleUserUpdated);
      window.removeEventListener('user-profile-updated', handleUserUpdated);
    };
  }, []);

  const currentUserId = currentUser?.id || '';
  const currentOrgId = currentUser?.organization_id || '';
  const orgName = resolveActiveOrganizationName(currentUser);
  const orgIndustry = resolveActiveOrganizationIndustry(currentUser);

  const scopeKey = `${currentUserId}:${currentOrgId}:${activeCategory}:${activeTopic}:${searchQuery.trim()}`;
  const activeScopeRef = useRef(scopeKey);
  activeScopeRef.current = scopeKey;

  // Reset state whenever authenticated user or active organization changes
  useEffect(() => {
    loadedScopeRef.current = null;
    setDiscussions([]);
    setSummary(null);
    setFeedError(null);
    setActionError(null);
    setProjects([]);
    setQuickProjectId('');
    setActiveCategory('all');
    setActiveTopic('all');
    setSearchQuery('');

    if (!currentUserId || !currentOrgId) return;

    let mounted = true;
    projectsService
      .getProjects()
      .then((list) => {
        if (!mounted) return;
        const validList = Array.isArray(list) ? list : [];
        setProjects(validList);
        if (validList.length > 0) {
          const defaultOrgProj =
            validList.find((p) => (p.visibility || 'organization').toLowerCase() !== 'restricted') ||
            validList[0];
          setQuickProjectId(defaultOrgProj.id);
        }
      })
      .catch(() => {
        if (mounted) setProjects([]);
      });

    return () => {
      mounted = false;
    };
  }, [currentUserId, currentOrgId]);

  const loadDiscussionsAndSummary = useCallback(
    async ({ background = false } = {}) => {
      if (!currentUserId || !currentOrgId) {
        setIsInitialLoading(false);
        return;
      }

      const requestScope = activeScopeRef.current;
      if (abortControllerRef.current) {
        abortControllerRef.current.abort();
      }
      const controller = new AbortController();
      abortControllerRef.current = controller;

      requestSeqRef.current += 1;
      const requestId = requestSeqRef.current;

      const hasValidSameScopeData =
        background &&
        loadedScopeRef.current === requestScope &&
        summaryRef.current !== null;

      if (hasValidSameScopeData) {
        setIsRefreshing(true);
      } else {
        setIsInitialLoading(true);
        setFeedError(null);
      }

      const listParams = {};
      if (activeCategory !== 'all') listParams.category = activeCategory;
      if (activeTopic !== 'all') listParams.topic = activeTopic;
      if (searchQuery.trim()) listParams.search = searchQuery.trim();

      const summaryParams = {};
      if (activeTopic !== 'all') summaryParams.topic = activeTopic;
      if (searchQuery.trim()) summaryParams.search = searchQuery.trim();

      const reqConfig = { signal: controller.signal };

      try {
        const [listRes, summaryRes] = await Promise.allSettled([
          discussionsService.listDiscussions(listParams, reqConfig),
          discussionsService.getSummary(summaryParams, reqConfig),
        ]);

        if (
          controller.signal.aborted ||
          requestId !== requestSeqRef.current ||
          requestScope !== activeScopeRef.current
        ) {
          return;
        }

        let listOk = false;
        let summaryOk = false;

        if (listRes.status === 'fulfilled' && Array.isArray(listRes.value)) {
          setDiscussions(listRes.value);
          listOk = true;
        } else {
          const reason =
            listRes.status === 'rejected'
              ? listRes.reason
              : new Error('Invalid discussions response');
          if (!isRequestCanceled(reason)) {
            if (loadedScopeRef.current !== requestScope) {
              setDiscussions([]);
            }
            setFeedError(getApiErrorMessage(reason, 'Unable to load discussions.'));
          }
        }

        if (summaryRes.status === 'fulfilled' && isValidDiscussionSummary(summaryRes.value)) {
          setSummary(summaryRes.value);
          summaryOk = true;
        } else {
          const reason =
            summaryRes.status === 'rejected'
              ? summaryRes.reason
              : new Error('Invalid summary response');
          if (!isRequestCanceled(reason) && loadedScopeRef.current !== requestScope) {
            setSummary(null);
          }
        }

        if (listOk && summaryOk) {
          loadedScopeRef.current = requestScope;
          setFeedError(null);
        }
      } finally {
        if (requestId === requestSeqRef.current && !controller.signal.aborted) {
          setIsInitialLoading(false);
          setIsRefreshing(false);
        }
      }
    },
    [currentUserId, currentOrgId, activeCategory, activeTopic, searchQuery]
  );

  loadDataRef.current = loadDiscussionsAndSummary;

  const scheduleRefresh = useCallback(() => {
    if (syncTimerRef.current) {
      clearTimeout(syncTimerRef.current);
    }
    syncTimerRef.current = setTimeout(() => {
      syncTimerRef.current = null;
      loadDataRef.current?.({ background: true });
    }, 150);
  }, []);

  useEffect(() => {
    if (loadedScopeRef.current !== scopeKey) {
      setFeedError(null);
    }
    loadDiscussionsAndSummary({ background: false });

    return () => {
      if (abortControllerRef.current) {
        abortControllerRef.current.abort();
        abortControllerRef.current = null;
      }
    };
  }, [scopeKey, loadDiscussionsAndSummary]);

  // Real-time WebSocket & local mutation synchronization
  useEffect(() => {
    if (!currentUserId || !currentOrgId) return undefined;

    const isEventInActiveOrg = (evt) => {
      const eventOrg =
        evt?.workspace_id ||
        evt?.organization_id ||
        evt?.data?.organization_id;
      const activeOrg = currentUserRef.current?.organization_id;
      if (eventOrg && activeOrg && eventOrg !== activeOrg) {
        return false;
      }
      return true;
    };

    const ws = connectDashboardWebSocket(
      (event) => {
        if (!event || !isEventInActiveOrg(event)) return;
        const evName = String(event.event || event.type || '').toLowerCase();
        if (
          evName === 'discussion_created' ||
          evName === 'discussion_updated' ||
          evName === 'discussion_deleted' ||
          evName === 'discussion_comment_added' ||
          evName === 'discussion_comment_updated' ||
          evName === 'discussion_comment_deleted' ||
          evName === 'discussion_reaction_updated'
        ) {
          scheduleRefresh();
        }
      },
      () => {},
      (status) => {
        const prevStatus = prevWsStatusRef.current;
        prevWsStatusRef.current = status;
        if (
          status === 'connected' &&
          hasConnectedWsOnceRef.current &&
          (prevStatus === 'reconnecting' || prevStatus === 'offline')
        ) {
          scheduleRefresh();
        }
        if (status === 'connected') {
          hasConnectedWsOnceRef.current = true;
        }
      }
    );

    const handleLocalDiscussionSync = () => scheduleRefresh();
    window.addEventListener('discussion-created', handleLocalDiscussionSync);
    window.addEventListener('discussion-updated', handleLocalDiscussionSync);
    window.addEventListener('discussion-deleted', handleLocalDiscussionSync);

    return () => {
      window.removeEventListener('discussion-created', handleLocalDiscussionSync);
      window.removeEventListener('discussion-updated', handleLocalDiscussionSync);
      window.removeEventListener('discussion-deleted', handleLocalDiscussionSync);
      if (syncTimerRef.current) {
        clearTimeout(syncTimerRef.current);
        syncTimerRef.current = null;
      }
      if (ws) safeCloseWebSocket(ws);
    };
  }, [currentUserId, currentOrgId, scheduleRefresh]);

  const insertFormatting = (snippet, wrapStart = null, wrapEnd = null) => {
    const textarea = quickTextareaRef.current;
    if (!textarea) {
      setQuickPostContent((prev) => prev + snippet);
      return;
    }
    const start = textarea.selectionStart ?? quickPostContent.length;
    const end = textarea.selectionEnd ?? quickPostContent.length;
    const selected = quickPostContent.slice(start, end);
    const replacement =
      wrapStart && wrapEnd && selected
        ? `${wrapStart}${selected}${wrapEnd}`
        : snippet;
    const nextValue =
      quickPostContent.slice(0, start) + replacement + quickPostContent.slice(end);
    setQuickPostContent(nextValue);

    requestAnimationFrame(() => {
      textarea.focus();
      const cursor = start + replacement.length;
      textarea.setSelectionRange(cursor, cursor);
    });
  };

  const handleQuickPublish = async () => {
    const clean = quickPostContent.trim();
    if (!clean || isQuickUploadingAttachments) return;
    try {
      setIsQuickPosting(true);
      setQuickPostError(null);
      const firstLine = clean.split('\n')[0].trim();
      const title =
        firstLine.length > 80 ? `${firstLine.slice(0, 77)}...` : firstLine;

      await discussionsService.createDiscussion(
        {
          title,
          content: clean,
          category: quickPostCategory,
          attachment_ids:
            quickAttachmentIds.length > 0 ? quickAttachmentIds : undefined,
        },
        quickProjectId || null
      );

      setQuickPostContent('');
      setQuickAttachmentIds([]);
      setShowQuickAttachments(false);
      setQuickPickerKey((k) => k + 1);
      await loadDiscussionsAndSummary({ background: true });
    } catch (err) {
      setQuickPostError(getApiErrorMessage(err, 'Failed to publish post'));
    } finally {
      setIsQuickPosting(false);
    }
  };

  const handleModalSaved = async () => {
    setEditingDiscussion(null);
    setIsModalOpen(false);
    await loadDiscussionsAndSummary({ background: true });
  };

  const handleReaction = async (e, discId, emoji) => {
    e.stopPropagation();
    try {
      setActionError(null);
      const res = await discussionsService.toggleReaction(discId, emoji);
      setDiscussions((prev) =>
        prev.map((d) =>
          d.id === discId
            ? {
                ...d,
                reactions: JSON.stringify(res.reactions || {}),
                reaction_summary: res.reaction_summary || d.reaction_summary,
              }
            : d
        )
      );
    } catch (err) {
      setActionError(getApiErrorMessage(err, 'Failed to update reaction'));
    }
  };

  const handleTogglePin = async (e, disc) => {
    e.stopPropagation();
    try {
      setActionError(null);
      await discussionsService.updateDiscussion(disc.id, {
        is_pinned: !disc.is_pinned,
      });
      await loadDiscussionsAndSummary({ background: true });
    } catch (err) {
      setActionError(getApiErrorMessage(err, 'Failed to update pin status'));
    }
  };

  const handleConfirmDelete = async () => {
    if (!deleteTarget) return;
    try {
      setIsDeleting(true);
      setActionError(null);
      await discussionsService.deleteDiscussion(deleteTarget.id);
      setDeleteTarget(null);
      await loadDiscussionsAndSummary({ background: true });
    } catch (err) {
      setActionError(getApiErrorMessage(err, 'Failed to delete discussion'));
    } finally {
      setIsDeleting(false);
    }
  };

  const writableProjects = projects.filter((p) => canWriteInProject(currentUser, p));
  const canCreateDiscussion =
    getEffectiveOrgRole(currentUser) !== 'viewer' || writableProjects.length > 0;
  const selectedQuickProject = projects.find((p) => p.id === quickProjectId);
  const quickAudienceText =
    selectedQuickProject &&
    (selectedQuickProject.visibility || '').toLowerCase() === 'restricted'
      ? `Project Members (${selectedQuickProject.name})`
      : 'Entire Workspace';

  const dynamicTopics = summary?.topics || [];
  const pinnedNotices = summary?.pinned_notices || [];
  const trendingTopics = summary?.trending_topics || [];

  const getCategoryCount = (key) => {
    if (!summary?.counts) return null;
    const val = summary.counts[key];
    return typeof val === 'number' && Number.isFinite(val) ? val : null;
  };

  return (
    <div className="w-full flex flex-col">
      {/* Header & Context Banner */}
      <div className="mb-space-lg flex flex-col md:flex-row md:items-end justify-between gap-space-md">
        <div>
          <div className="flex items-center gap-space-xs mb-1 flex-wrap">
            <span className="font-label-sm text-label-sm uppercase tracking-wider text-btn-primary bg-surface-container px-2 py-0.5 rounded-full font-semibold">
              Company Wide Feed
            </span>
            {orgName && (
              <>
                <span className="text-text-muted text-label-sm">•</span>
                <span className="font-label-sm text-label-sm text-text-muted">
                  {orgName}
                  {orgIndustry ? ` · ${orgIndustry}` : ''}
                </span>
              </>
            )}
            {isRefreshing && (
              <span className="inline-flex items-center gap-1 text-xs text-text-muted ml-2">
                <span className="w-3 h-3 border-2 border-btn-primary border-t-transparent rounded-full animate-spin" />
                <span>Syncing…</span>
              </span>
            )}
          </div>
          <h1 className="font-headline-xl text-headline-xl text-text-primary tracking-tight">
            Team Discussions
          </h1>
          <p className="font-body-md text-body-md text-text-secondary mt-1 max-w-3xl">
            Company-wide announcements, engineering inquiries, and cross-team collaboration feeds.
            Discussions are preserved separately from incident audit logs and ticket-specific commentary.
          </p>
        </div>

        {/* Right Quick Action */}
        {canCreateDiscussion && (
          <div className="flex items-center gap-space-sm shrink-0">
            <button
              onClick={() => {
                setEditingDiscussion(null);
                setIsModalOpen(true);
              }}
              className="h-10 px-space-md bg-btn-primary hover:bg-primary-hover text-on-primary rounded-lg font-label-md text-label-md flex items-center gap-space-xs shadow-sm transition-all duration-150 active:scale-[0.98]"
              type="button"
            >
              <span className="material-symbols-outlined text-[18px]">add_circle</span>
              <span>New Discussion</span>
            </button>
          </div>
        )}
      </div>

      {/* Search, Feed Nav Tabs & Dynamic Topic Chips */}
      <div className="bg-surface-card rounded-xl shadow-sm border border-border-subtle p-space-md mb-space-lg flex flex-col gap-space-md">
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-space-md">
          {/* Search Input Container */}
          <div className="relative flex-1">
            <span className="material-symbols-outlined absolute left-3 top-2.5 text-[20px] text-text-muted">
              search
            </span>
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search discussions, announcements, #topics..."
              className="w-full h-10 pl-10 pr-space-md bg-canvas-main rounded-lg font-body-md text-body-md text-text-primary placeholder:text-text-muted focus:outline-none focus:bg-surface-card border border-transparent focus:border-border-subtle transition-all"
            />
          </div>

          {/* Feed Navigation Tabs */}
          <div className="flex items-center gap-1 overflow-x-auto pb-1 lg:pb-0">
            {DISCUSSION_CATEGORIES.map((cat) => {
              const count = getCategoryCount(cat.key);
              const isActive = activeCategory === cat.key;
              return (
                <button
                  key={cat.key}
                  onClick={() => setActiveCategory(cat.key)}
                  type="button"
                  className={`flex items-center gap-2 px-3.5 py-2 rounded-lg font-label-md text-label-md shrink-0 transition-colors ${
                    isActive
                      ? 'bg-surface-container text-btn-primary font-semibold'
                      : 'text-text-secondary hover:bg-surface-container-low'
                  }`}
                >
                  <span>{cat.label}</span>
                  {count !== null && (
                    <span
                      className={`px-1.5 py-0.5 rounded-full text-label-sm font-label-sm ${
                        isActive
                          ? 'bg-btn-primary text-on-primary'
                          : 'bg-canvas-lavender text-text-secondary'
                      }`}
                    >
                      {count}
                    </span>
                  )}
                </button>
              );
            })}
          </div>
        </div>

        {/* Dynamic Topic Filter Chips (persisted #hashtags only) */}
        <div className="flex items-center gap-space-xs flex-wrap pt-2 border-t border-border-subtle">
          <span className="font-label-sm text-label-sm text-text-muted uppercase mr-1">Topics:</span>
          <button
            type="button"
            onClick={() => setActiveTopic('all')}
            className={`px-3 py-1 rounded-full font-label-sm text-label-sm transition-transform active:scale-95 ${
              activeTopic === 'all'
                ? 'bg-btn-primary text-on-primary font-semibold'
                : 'bg-canvas-main hover:bg-surface-container text-text-secondary hover:text-text-primary'
            }`}
          >
            All Topics
          </button>
          {dynamicTopics.map((item) => (
            <button
              key={item.tag}
              type="button"
              onClick={() => setActiveTopic(item.tag)}
              className={`px-3 py-1 rounded-full font-label-sm text-label-sm transition-transform active:scale-95 ${
                activeTopic === item.tag
                  ? 'bg-btn-primary text-on-primary font-semibold'
                  : 'bg-canvas-main hover:bg-surface-container text-text-secondary hover:text-text-primary'
              }`}
            >
              #{item.tag} ({item.count})
            </button>
          ))}
          {summary && dynamicTopics.length === 0 && (
            <span className="font-body-sm text-body-sm text-text-muted ml-1">
              No #hashtags in discussions yet
            </span>
          )}
        </div>
      </div>

      {actionError && (
        <div className="mb-space-md px-4 py-2.5 bg-red-50 border border-red-200 text-red-700 text-sm rounded-xl flex items-center justify-between gap-3">
          <span>{actionError}</span>
          <button
            type="button"
            onClick={() => setActionError(null)}
            className="text-red-500 hover:text-red-700"
          >
            <span className="material-symbols-outlined text-base">close</span>
          </button>
        </div>
      )}

      {/* Main Feed Grid with Right-hand Context Panel */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-space-lg">
        {/* Left Column: Quick Composer & Feed Stream */}
        <div className="lg:col-span-8 flex flex-col gap-space-md">
          {/* Inline Quick Post Composer */}
          {canCreateDiscussion && (
          <div className="bg-surface-card rounded-xl shadow-sm border border-border-subtle p-space-md">
            <div className="flex items-start gap-space-sm">
              <Avatar
                src={currentUser?.avatar_url}
                name={
                  currentUser?.full_name ||
                  currentUser?.display_name ||
                  currentUser?.email ||
                  'User'
                }
                size="lg"
                className="shrink-0 mt-0.5"
              />
              <div className="flex-1 flex flex-col gap-space-sm min-w-0">
                <textarea
                  ref={quickTextareaRef}
                  value={quickPostContent}
                  onChange={(e) => setQuickPostContent(e.target.value)}
                  placeholder="Share an update, announcement, or ask a question across the workspace..."
                  rows={2}
                  className="w-full bg-canvas-main rounded-lg p-space-sm font-body-md text-body-md text-text-primary placeholder:text-text-muted focus:outline-none focus:bg-surface-card resize-none border border-transparent focus:border-border-subtle"
                />
                {showQuickAttachments && (
                  <DiscussionAttachmentPicker
                    key={quickPickerKey}
                    discussionId="new"
                    onAttachmentIdsChange={setQuickAttachmentIds}
                    onUploadingChange={setIsQuickUploadingAttachments}
                    maxFiles={5}
                  />
                )}
                {quickPostError && (
                  <div className="px-3 py-1.5 bg-red-50 border border-red-200 text-red-700 text-xs rounded-lg flex items-center justify-between">
                    <span>{quickPostError}</span>
                    <button
                      type="button"
                      onClick={() => setQuickPostError(null)}
                      className="text-red-500 hover:text-red-700"
                    >
                      <span className="material-symbols-outlined text-sm">close</span>
                    </button>
                  </div>
                )}
                <div className="flex flex-wrap items-center justify-between gap-space-xs pt-1">
                  <div className="flex items-center gap-1">
                    <button
                      type="button"
                      onClick={() => setShowQuickAttachments((prev) => !prev)}
                      className={`p-2 rounded-lg transition-colors ${
                        showQuickAttachments || quickAttachmentIds.length > 0
                          ? 'text-btn-primary bg-surface-container'
                          : 'text-text-muted hover:text-btn-primary hover:bg-surface-container'
                      }`}
                      title="Attach File"
                      aria-label="Attach File"
                    >
                      <span className="material-symbols-outlined text-[18px]">attach_file</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => insertFormatting('`code`', '`', '`')}
                      className="p-2 text-text-muted hover:text-btn-primary hover:bg-surface-container rounded-lg transition-colors"
                      title="Inline Code"
                      aria-label="Insert code"
                    >
                      <span className="material-symbols-outlined text-[18px]">code</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => insertFormatting('**bold**', '**', '**')}
                      className="p-2 text-text-muted hover:text-btn-primary hover:bg-surface-container rounded-lg transition-colors"
                      title="Bold text"
                      aria-label="Insert bold text"
                    >
                      <span className="material-symbols-outlined text-[18px]">format_bold</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => insertFormatting(' #topic')}
                      className="p-2 text-text-muted hover:text-btn-primary hover:bg-surface-container rounded-lg transition-colors"
                      title="Add #hashtag topic"
                      aria-label="Insert hashtag topic"
                    >
                      <span className="material-symbols-outlined text-[18px]">tag</span>
                    </button>
                  </div>
                  <div className="flex flex-wrap items-center gap-space-sm">
                    <select
                      aria-label="Discussion category"
                      value={quickPostCategory}
                      onChange={(e) => setQuickPostCategory(e.target.value)}
                      className="h-8 px-2.5 rounded-lg bg-canvas-main border border-border-subtle text-text-secondary font-label-sm text-label-sm focus:outline-none"
                    >
                      <option value="general">General</option>
                      <option value="announcement">Announcement</option>
                      <option value="question">Question & Help</option>
                      <option value="rfc">Architecture RFC</option>
                    </select>
                    {projects.length > 0 && (
                      <select
                        aria-label="Target project and visibility"
                        value={quickProjectId}
                        onChange={(e) => setQuickProjectId(e.target.value)}
                        className="h-8 px-2.5 rounded-lg bg-canvas-lavender border border-border-subtle text-text-secondary font-label-sm text-label-sm focus:outline-none max-w-[210px] truncate"
                        title={quickAudienceText}
                      >
                        {projects.map((proj) => (
                          <option key={proj.id} value={proj.id}>
                            {(proj.visibility || '').toLowerCase() === 'restricted'
                              ? `Project Members (${proj.name})`
                              : `Entire Workspace (${proj.name})`}
                          </option>
                        ))}
                      </select>
                    )}
                    <button
                      type="button"
                      onClick={handleQuickPublish}
                      disabled={
                        isQuickPosting ||
                        isQuickUploadingAttachments ||
                        !quickPostContent.trim()
                      }
                      className="h-9 px-space-md bg-btn-primary hover:bg-primary-hover text-on-primary rounded-lg font-label-md text-label-md font-semibold transition-all disabled:opacity-50"
                    >
                      {isQuickPosting
                        ? 'Publishing...'
                        : isQuickUploadingAttachments
                        ? 'Uploading...'
                        : 'Publish'}
                    </button>
                  </div>
                </div>
              </div>
            </div>
          </div>
          )}

          {/* Inline refresh error banner when preserving previously validated data */}
          {feedError && discussions.length > 0 && (
            <div className="px-4 py-2.5 bg-red-50 border border-red-200 text-red-700 text-sm rounded-xl flex items-center justify-between gap-3">
              <span>{feedError}</span>
              <button
                type="button"
                onClick={() => loadDiscussionsAndSummary({ background: true })}
                className="px-3 py-1 rounded-lg bg-white border border-red-200 text-red-700 font-semibold text-xs hover:bg-red-100"
              >
                Retry
              </button>
            </div>
          )}

          {/* Feed Stream */}
          {isInitialLoading ? (
            <div className="p-8 text-center text-text-muted flex items-center justify-center gap-2 bg-surface-card rounded-xl border border-border-subtle">
              <span className="w-4 h-4 border-2 border-btn-primary border-t-transparent rounded-full animate-spin" />
              <span>Loading discussions...</span>
            </div>
          ) : feedError && discussions.length === 0 ? (
            <ErrorState
              variant="500"
              title="Failed to load discussions"
              description={feedError}
              onRetry={() => loadDiscussionsAndSummary({ background: false })}
            />
          ) : discussions.length === 0 ? (
            (() => {
              const discViewState = resolveCollectionViewState({
                loading: isInitialLoading,
                error: feedError,
                items: discussions,
                searchQuery,
                hasActiveFilters: activeCategory !== 'all' || activeTopic !== 'all',
              });
              const isSearch = discViewState === COLLECTION_STATES.EMPTY_SEARCH;
              const isFiltered = discViewState === COLLECTION_STATES.EMPTY_FILTERED;
              return (
                <EmptyState
                  variant={isSearch ? 'search' : isFiltered ? 'filtered' : 'default'}
                  icon="forum"
                  title={
                    isSearch || isFiltered ? 'No Matching Discussions' : 'No discussions yet'
                  }
                  description={
                    isSearch || isFiltered
                      ? 'No accessible discussions match your current search or filter criteria.'
                      : 'Be the first to share an update, RFC, or question with the workspace!'
                  }
                  canPerformAction={!isSearch && !isFiltered && (userRole !== 'viewer' || projectList.some((p) => canWriteInProject(currentUser, p)))}
                  action={{
                    label: 'Start Discussion',
                    onClick: () => setIsCreateModalOpen(true),
                  }}
                  secondaryAction={
                    isSearch || isFiltered
                      ? {
                          label: 'Clear Filters',
                          onClick: () => {
                            setSearchQuery('');
                            setActiveCategory('all');
                            setActiveTopic('all');
                          },
                        }
                      : null
                  }
                />
              );
            })()
          ) : (
            discussions.map((disc) => {
              const author = disc.author;
              const authorName =
                author?.display_name || author?.full_name || 'Unknown User';
              const authorDesignation = author?.title || author?.role || '';
              const commentsCount =
                typeof disc.comments_count === 'number'
                  ? disc.comments_count
                  : (disc.comments || []).length;
              const audienceLabel = getAudienceLabel(disc);
              const perms = getDiscussionPermissions(disc, currentUser);

              return (
                <article
                  key={disc.id}
                  onClick={() => navigate(`/workspace/discussions/${disc.id}`)}
                  className="bg-surface-card rounded-xl shadow-sm border border-border-subtle p-space-lg flex flex-col gap-space-md hover:shadow-md transition-shadow relative overflow-hidden cursor-pointer group"
                >
                  {/* Pinned top accent strip */}
                  {disc.is_pinned && (
                    <div className="absolute top-0 left-0 right-0 h-1 bg-btn-primary" />
                  )}

                  <div className="flex items-start justify-between gap-space-sm">
                    <div className="flex items-center gap-space-sm min-w-0">
                      <Avatar
                        src={author?.avatar_url}
                        name={authorName}
                        size="lg"
                        className="shrink-0"
                      />
                      <div className="min-w-0">
                        <div className="flex items-center gap-space-xs flex-wrap">
                          <span className="font-label-lg text-label-lg text-text-primary font-semibold">
                            {authorName}
                          </span>
                          {authorDesignation && (
                            <span className="px-2 py-0.5 rounded-full bg-surface-container text-btn-primary font-label-sm text-label-sm font-medium capitalize">
                              {authorDesignation}
                            </span>
                          )}
                          <span className="text-text-muted text-label-sm">•</span>
                          <span className="font-body-sm text-body-sm text-text-muted">
                            {formatDiscussionTimestamp(disc.created_at)}
                          </span>
                          <span className="px-2 py-0.5 rounded-full bg-canvas-main text-text-secondary font-label-sm text-label-sm">
                            {getCategoryLabel(disc.category)}
                          </span>
                        </div>
                        <div className="flex items-center gap-1 text-text-muted font-label-sm text-label-sm mt-0.5 flex-wrap">
                          <span className="material-symbols-outlined text-[14px]">
                            {(disc.project_visibility || '').toLowerCase() === 'restricted'
                              ? 'lock'
                              : 'groups'}
                          </span>
                          <span>Audience: {audienceLabel}</span>
                        </div>
                      </div>
                    </div>

                    <div
                      className="flex items-center gap-1.5 shrink-0"
                      onClick={(e) => e.stopPropagation()}
                    >
                      {disc.is_pinned && (
                        <div className="flex items-center gap-1 px-3 py-1 rounded-full bg-surface-container-low text-status-wip font-label-sm text-label-sm font-semibold">
                          <span className="material-symbols-outlined text-[16px]">keep</span>
                          <span>
                            {disc.category === 'announcement'
                              ? 'PINNED ANNOUNCEMENT'
                              : 'PINNED'}
                          </span>
                        </div>
                      )}
                      {perms.canPin && (
                        <button
                          type="button"
                          onClick={(e) => handleTogglePin(e, disc)}
                          title={disc.is_pinned ? 'Unpin discussion' : 'Pin discussion'}
                          aria-label={disc.is_pinned ? 'Unpin discussion' : 'Pin discussion'}
                          className="p-1.5 rounded-lg text-text-muted hover:text-btn-primary hover:bg-canvas-lavender transition-colors"
                        >
                          <span className="material-symbols-outlined text-[18px]">
                            push_pin
                          </span>
                        </button>
                      )}
                      {perms.canEdit && (
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            setEditingDiscussion(disc);
                            setIsModalOpen(true);
                          }}
                          title="Edit discussion"
                          aria-label="Edit discussion"
                          className="p-1.5 rounded-lg text-text-muted hover:text-btn-primary hover:bg-canvas-lavender transition-colors"
                        >
                          <span className="material-symbols-outlined text-[18px]">edit</span>
                        </button>
                      )}
                      {perms.canDelete && (
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            setDeleteTarget(disc);
                          }}
                          title="Delete discussion"
                          aria-label="Delete discussion"
                          className="p-1.5 rounded-lg text-text-muted hover:text-severity-blocker hover:bg-red-50 transition-colors"
                        >
                          <span className="material-symbols-outlined text-[18px]">delete</span>
                        </button>
                      )}
                    </div>
                  </div>

                  <div>
                    <h2 className="font-headline-md text-headline-md text-text-primary tracking-tight mb-2 group-hover:text-btn-primary transition-colors">
                      {disc.title}
                    </h2>
                    <p className="font-body-md text-body-md text-text-secondary leading-relaxed line-clamp-3 whitespace-pre-line">
                      {disc.content}
                    </p>
                    {Array.isArray(disc.tags) && disc.tags.length > 0 && (
                      <div
                        className="flex flex-wrap gap-1.5 mt-2"
                        onClick={(e) => e.stopPropagation()}
                      >
                        {disc.tags.map((tag) => (
                          <button
                            key={tag}
                            type="button"
                            onClick={() => setActiveTopic(tag)}
                            className="px-2 py-0.5 rounded-full bg-canvas-main hover:bg-surface-container text-btn-primary font-label-sm text-label-sm"
                          >
                            #{tag}
                          </button>
                        ))}
                      </div>
                    )}
                  </div>

                  {/* Real Discussion Attachments (hidden when none exist) */}
                  {disc.attachments && disc.attachments.length > 0 && (
                    <div onClick={(e) => e.stopPropagation()}>
                      <DiscussionAttachmentList
                        attachments={disc.attachments}
                        discussionId={disc.id}
                      />
                    </div>
                  )}

                  {/* Interaction Bar */}
                  <div className="flex items-center justify-between pt-space-xs mt-1 border-t border-border-subtle">
                    <div className="flex items-center gap-space-sm flex-wrap">
                      {REACTION_EMOJIS.map((emoji) => {
                        const info = getReactionInfo(disc, emoji, currentUserId);
                        const reactorNames = info.users
                          .map((u) => u.full_name)
                          .filter(Boolean)
                          .join(', ');
                        return (
                          <button
                            key={emoji}
                            type="button"
                            onClick={(e) => handleReaction(e, disc.id, emoji)}
                            title={reactorNames ? `Reacted by: ${reactorNames}` : `React with ${emoji}`}
                            className={`flex items-center gap-1.5 px-3 py-1.5 rounded-full font-label-sm text-label-sm transition-colors border ${
                              info.userReacted
                                ? 'bg-surface-container border-btn-primary/40 text-btn-primary'
                                : 'bg-canvas-main border-transparent hover:bg-surface-container text-text-primary'
                            }`}
                          >
                            <span>{emoji}</span>
                            <span className="font-semibold text-text-secondary">
                              {info.count}
                            </span>
                          </button>
                        );
                      })}
                    </div>

                    <div className="flex items-center gap-space-md">
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          navigate(`/workspace/discussions/${disc.id}`);
                        }}
                        className="flex items-center gap-1 px-3 py-1.5 rounded-lg bg-surface-container text-btn-primary hover:bg-surface-container-high font-label-md text-label-md transition-colors cursor-pointer"
                      >
                        <span className="material-symbols-outlined text-[16px]">forum</span>
                        <span>
                          {commentsCount} {commentsCount === 1 ? 'Reply' : 'Replies'}
                        </span>
                      </button>
                    </div>
                  </div>
                </article>
              );
            })
          )}
        </div>

        {/* Right-Hand Context Sidebar Widgets Column */}
        <div className="lg:col-span-4 flex flex-col gap-space-md">
          {/* Widget 1: Pinned Notices (persisted pinned discussions only) */}
          <div className="bg-surface-card rounded-xl shadow-sm border border-border-subtle p-space-lg">
            <div className="flex items-center justify-between mb-space-sm">
              <div className="flex items-center gap-2">
                <span className="material-symbols-outlined text-status-wip text-[20px]">push_pin</span>
                <h3 className="font-headline-sm text-headline-sm text-text-primary">
                  Pinned Notices
                </h3>
              </div>
              {summary && (
                <span className="font-label-sm text-label-sm text-text-muted font-semibold">
                  {pinnedNotices.length} Active
                </span>
              )}
            </div>
            {!summary ? (
              <p className="font-body-sm text-body-sm text-text-muted py-2">
                {isInitialLoading ? 'Loading pinned notices...' : 'Pinned notices unavailable.'}
              </p>
            ) : pinnedNotices.length === 0 ? (
              <p className="font-body-sm text-body-sm text-text-muted py-2">
                No pinned notices yet.
              </p>
            ) : (
              <div className="flex flex-col gap-space-sm divide-y divide-border-subtle">
                {pinnedNotices.map((notice) => (
                  <button
                    key={notice.id}
                    type="button"
                    onClick={() => navigate(`/workspace/discussions/${notice.id}`)}
                    className="pt-2 text-left flex flex-col cursor-pointer hover:text-btn-primary transition-colors"
                  >
                    <span className="font-label-md text-label-md text-text-primary font-semibold hover:text-btn-primary">
                      {notice.title}
                    </span>
                    <span className="font-body-sm text-body-sm text-text-muted mt-0.5">
                      {formatDiscussionTimestamp(notice.updated_at || notice.created_at)} •{' '}
                      {getCategoryLabel(notice.category)}
                    </span>
                  </button>
                ))}
              </div>
            )}
          </div>

          {/* Widget 2: Trending Topics (real past-7-days #hashtag activity) */}
          <div className="bg-surface-card rounded-xl shadow-sm border border-border-subtle p-space-lg">
            <div className="flex items-center justify-between mb-space-sm">
              <div className="flex items-center gap-2">
                <span className="material-symbols-outlined text-btn-primary text-[20px]">
                  trending_up
                </span>
                <h3 className="font-headline-sm text-headline-sm text-text-primary">
                  Trending Topics
                </h3>
              </div>
              <span className="font-label-sm text-label-sm text-text-muted font-semibold">
                Past 7 days
              </span>
            </div>
            {!summary ? (
              <p className="font-body-sm text-body-sm text-text-muted py-2">
                {isInitialLoading ? 'Loading topics...' : 'Trending topics unavailable.'}
              </p>
            ) : trendingTopics.length === 0 ? (
              <p className="font-body-sm text-body-sm text-text-muted py-2">
                No #tagged discussions in the past 7 days.
              </p>
            ) : (
              <div className="space-y-space-sm">
                {trendingTopics.map((topic) => (
                  <button
                    key={topic.tag}
                    type="button"
                    onClick={() => setActiveTopic(topic.tag)}
                    className="w-full text-left p-space-sm rounded-lg bg-canvas-main hover:bg-surface-container transition-colors cursor-pointer flex items-center justify-between border border-border-subtle"
                  >
                    <div className="flex flex-col">
                      <span className="font-label-md text-label-md text-text-primary font-semibold">
                        #{topic.tag}
                      </span>
                      <span className="font-body-sm text-body-sm text-text-muted">
                        {topic.count} {topic.count === 1 ? 'discussion' : 'discussions'} in past 7 days
                      </span>
                    </div>
                    <span className="material-symbols-outlined text-text-muted text-[18px]">
                      chevron_right
                    </span>
                  </button>
                ))}
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Create / Edit Discussion Modal */}
      <CreateDiscussionModal
        isOpen={isModalOpen}
        onClose={() => {
          setIsModalOpen(false);
          setEditingDiscussion(null);
        }}
        discussionToEdit={editingDiscussion}
        onDiscussionCreated={handleModalSaved}
      />

      {/* Delete Confirmation Dialog */}
      <ConfirmationDialog
        isOpen={Boolean(deleteTarget)}
        onClose={() => !isDeleting && setDeleteTarget(null)}
        onConfirm={handleConfirmDelete}
        title="Delete Discussion?"
        description={
          deleteTarget
            ? `Are you sure you want to permanently delete "${deleteTarget.title}" and its replies/attachments?`
            : ''
        }
        confirmText="Delete Discussion"
        variant="danger"
        isLoading={isDeleting}
      />
    </div>
  );
};

export default TeamDiscussionsPage;
