import React, { useState, useEffect, useCallback } from 'react';
import { useNavigate } from 'react-router-dom';
import { discussionsService } from '../../../services/discussionsService';
import { useAuth } from '../../../context/AuthContext';
import Avatar from '../../../components/common/Avatar';
import CreateDiscussionModal from '../components/CreateDiscussionModal';
import DiscussionAttachmentList from '../components/DiscussionAttachmentList';
import RelativeDate from '../components/RelativeDate';
import {
  DISCUSSION_REACTIONS,
  formatCategoryLabel,
  getUserOrganizationName,
  isOrgAdminOrOwner,
  canModifyDiscussion,
  getDiscussionReactionCounts,
  getUserReactions,
} from '../constants';

export const TeamDiscussionsPage = () => {
  const navigate = useNavigate();
  const { user } = useAuth();
  const orgName = getUserOrganizationName(user);
  const canPin = isOrgAdminOrOwner(user);

  const [discussions, setDiscussions] = useState([]);
  const [meta, setMeta] = useState({
    total_count: 0,
    categories: [],
    topics: [],
    trending_topics: [],
    pinned_discussions: [],
    unread_count: null,
  });
  const [loading, setLoading] = useState(true);
  const [feedError, setFeedError] = useState(null);
  const [activeCategory, setActiveCategory] = useState('all');
  const [activeTopic, setActiveTopic] = useState('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [isModalOpen, setIsModalOpen] = useState(false);
  const [editingDiscussion, setEditingDiscussion] = useState(null);
  const [quickPostContent, setQuickPostContent] = useState('');
  const [isQuickPosting, setIsQuickPosting] = useState(false);
  const [quickPostError, setQuickPostError] = useState(null);
  const [actionError, setActionError] = useState(null);
  const [togglingPinId, setTogglingPinId] = useState(null);
  const [deletingId, setDeletingId] = useState(null);

  const loadMeta = useCallback(async () => {
    try {
      const data = await discussionsService.getMeta();
      setMeta({
        total_count: data?.total_count ?? 0,
        categories: Array.isArray(data?.categories) ? data.categories : [],
        topics: Array.isArray(data?.topics) ? data.topics : [],
        trending_topics: Array.isArray(data?.trending_topics) ? data.trending_topics : [],
        pinned_discussions: Array.isArray(data?.pinned_discussions) ? data.pinned_discussions : [],
        unread_count: data?.unread_count ?? null,
      });
    } catch (err) {
      console.error('Failed to load discussion metadata:', err);
    }
  }, []);

  const loadDiscussions = useCallback(async () => {
    try {
      setLoading(true);
      setFeedError(null);
      const params = {};
      if (activeCategory !== 'all') {
        params.category = activeCategory;
      }
      if (activeTopic !== 'all') {
        params.topic = activeTopic;
      }
      if (searchQuery.trim()) {
        params.search = searchQuery.trim();
      }
      const data = await discussionsService.listDiscussions(params);
      setDiscussions(Array.isArray(data) ? data : []);
    } catch (err) {
      const detail = err?.response?.data?.detail;
      setFeedError(detail?.message || (typeof detail === 'string' ? detail : null) || 'Failed to load discussions.');
    } finally {
      setLoading(false);
    }
  }, [activeCategory, activeTopic, searchQuery]);

  useEffect(() => {
    loadMeta();
  }, [loadMeta]);

  useEffect(() => {
    loadDiscussions();
  }, [loadDiscussions]);

  const handleQuickPublish = async () => {
    if (!quickPostContent.trim()) return;
    try {
      setIsQuickPosting(true);
      setQuickPostError(null);
      const trimmed = quickPostContent.trim();
      const newDisc = await discussionsService.createDiscussion({
        title: trimmed.slice(0, 60) + (trimmed.length > 60 ? '...' : ''),
        content: trimmed,
        category: 'general',
      });
      setDiscussions((prev) => [newDisc, ...prev]);
      setQuickPostContent('');
      loadMeta();
    } catch (err) {
      const detail = err?.response?.data?.detail;
      setQuickPostError(detail?.message || (typeof detail === 'string' ? detail : null) || 'Failed to publish post');
    } finally {
      setIsQuickPosting(false);
    }
  };

  const handleDiscussionCreated = (newDisc) => {
    setDiscussions((prev) => [newDisc, ...prev]);
    loadMeta();
  };

  const handleDiscussionUpdated = (updatedDisc) => {
    setDiscussions((prev) => prev.map((d) => (d.id === updatedDisc.id ? updatedDisc : d)));
    loadMeta();
  };

  const handleReaction = async (e, discId, emoji) => {
    e.stopPropagation();
    try {
      setActionError(null);
      const res = await discussionsService.toggleReaction(discId, emoji);
      setDiscussions((prev) =>
        prev.map((d) => {
          if (d.id === discId) {
            return {
              ...d,
              reactions: JSON.stringify(res.reactions || {}),
              reaction_counts: res.reaction_counts || {},
              user_reactions: res.user_reactions || [],
            };
          }
          return d;
        })
      );
    } catch (err) {
      const detail = err?.response?.data?.detail;
      setActionError(detail?.message || (typeof detail === 'string' ? detail : null) || 'Failed to update reaction');
    }
  };

  const handleTogglePin = async (e, disc) => {
    e.stopPropagation();
    if (!canPin) return;
    try {
      setTogglingPinId(disc.id);
      setActionError(null);
      const updated = await discussionsService.togglePin(disc.id, !disc.is_pinned);
      setDiscussions((prev) => {
        const next = prev.map((d) => (d.id === updated.id ? updated : d));
        return next.sort((a, b) => Number(Boolean(b.is_pinned)) - Number(Boolean(a.is_pinned)));
      });
      loadMeta();
    } catch (err) {
      const detail = err?.response?.data?.detail;
      setActionError(detail?.message || (typeof detail === 'string' ? detail : null) || 'Failed to update pin status');
    } finally {
      setTogglingPinId(null);
    }
  };

  const handleDeleteDiscussion = async (e, disc) => {
    e.stopPropagation();
    if (!window.confirm(`Delete "${disc.title}"? This action cannot be undone.`)) return;
    try {
      setDeletingId(disc.id);
      setActionError(null);
      await discussionsService.deleteDiscussion(disc.id);
      setDiscussions((prev) => prev.filter((d) => d.id !== disc.id));
      loadMeta();
    } catch (err) {
      const detail = err?.response?.data?.detail;
      setActionError(detail?.message || (typeof detail === 'string' ? detail : null) || 'Failed to delete discussion');
    } finally {
      setDeletingId(null);
    }
  };

  const hasPinnedNotices = meta.pinned_discussions.length > 0;
  const hasTrendingTopics = meta.trending_topics.length > 0;
  const hasSidebarWidgets = hasPinnedNotices || hasTrendingTopics;

  const composerUserName = user?.full_name || user?.display_name || user?.email || 'User';

  return (
    <div className="w-full flex flex-col">
      {/* Header & Context Banner */}
      <div className="mb-space-lg flex flex-col md:flex-row md:items-end justify-between gap-space-md">
        <div>
          <div className="flex items-center gap-space-xs mb-1">
            <span className="font-label-sm text-label-sm uppercase tracking-wider text-btn-primary bg-surface-container px-2 py-0.5 rounded-full font-semibold">
              Company Wide Feed
            </span>
            {orgName && (
              <>
                <span className="text-text-muted text-label-sm">•</span>
                <span className="font-label-sm text-label-sm text-text-muted">{orgName}</span>
              </>
            )}
          </div>
          <h1 className="font-headline-xl text-headline-xl text-text-primary tracking-tight">Team Discussions</h1>
          <p className="font-body-md text-body-md text-text-secondary mt-1 max-w-3xl">
            Company-wide announcements, engineering inquiries, and cross-team collaboration feeds.
          </p>
        </div>

        {/* Right Quick Action */}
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
      </div>

      {/* Search, Feed Nav Tabs & Topic Chips Header Stack */}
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
              placeholder="Search discussions, announcements, topics..."
              className="w-full h-10 pl-10 pr-space-md bg-canvas-main rounded-lg font-body-md text-body-md text-text-primary placeholder:text-text-muted focus:outline-none focus:bg-surface-card border border-transparent focus:border-border-subtle transition-all"
            />
          </div>

          {/* Feed Navigation Tabs (computed from real backend categories) */}
          <div className="flex items-center gap-1 overflow-x-auto pb-1 lg:pb-0">
            <button
              onClick={() => setActiveCategory('all')}
              type="button"
              className={`flex items-center gap-2 px-3.5 py-2 rounded-lg font-label-md text-label-md shrink-0 transition-colors ${
                activeCategory === 'all'
                  ? 'bg-surface-container text-btn-primary font-semibold'
                  : 'text-text-secondary hover:bg-surface-container-low'
              }`}
            >
              <span>All Discussions</span>
              <span className="px-1.5 py-0.5 rounded-full text-label-sm font-label-sm bg-btn-primary text-on-primary">
                {meta.total_count}
              </span>
              {typeof meta.unread_count === 'number' && meta.unread_count > 0 && (
                <span className="px-1.5 py-0.5 rounded-full text-label-sm font-label-sm bg-severity-critical text-white">
                  {meta.unread_count} New
                </span>
              )}
            </button>
            {meta.categories.map((cat) => (
              <button
                key={cat.key}
                onClick={() => setActiveCategory(cat.key)}
                type="button"
                className={`flex items-center gap-2 px-3.5 py-2 rounded-lg font-label-md text-label-md shrink-0 transition-colors ${
                  activeCategory === cat.key
                    ? 'bg-surface-container text-btn-primary font-semibold'
                    : 'text-text-secondary hover:bg-surface-container-low'
                }`}
              >
                <span>{cat.label}</span>
                <span className="px-1.5 py-0.5 rounded-full text-label-sm font-label-sm bg-canvas-lavender text-text-secondary">
                  {cat.count}
                </span>
              </button>
            ))}
          </div>
        </div>

        {/* Topic Filter Chips (hidden when no real topics exist) */}
        {meta.topics.length > 0 && (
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
            {meta.topics.map((topic) => (
              <button
                key={topic.tag}
                type="button"
                onClick={() => setActiveTopic(topic.tag)}
                className={`px-3 py-1 rounded-full font-label-sm text-label-sm transition-transform active:scale-95 ${
                  activeTopic === topic.tag
                    ? 'bg-btn-primary text-on-primary font-semibold'
                    : 'bg-canvas-main hover:bg-surface-container text-text-secondary hover:text-text-primary'
                }`}
              >
                #{topic.tag} ({topic.count})
              </button>
            ))}
          </div>
        )}
      </div>

      {actionError && (
        <div className="mb-space-md px-4 py-2.5 bg-red-50 border border-red-200 text-red-700 text-sm rounded-xl flex items-center justify-between">
          <span>{actionError}</span>
          <button type="button" onClick={() => setActionError(null)} className="text-red-500 hover:text-red-700">
            <span className="material-symbols-outlined text-base">close</span>
          </button>
        </div>
      )}

      {/* Main Feed Grid with Optional Right-hand Context Panel */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-space-lg">
        {/* Left Column: Quick Composer & Feed Stream */}
        <div className={`${hasSidebarWidgets ? 'lg:col-span-8' : 'lg:col-span-12'} flex flex-col gap-space-md`}>
          {/* Inline Quick Post Composer */}
          <div className="bg-surface-card rounded-xl shadow-sm border border-border-subtle p-space-md">
            <div className="flex items-start gap-space-sm">
              <Avatar
                src={user?.avatar_url}
                name={composerUserName}
                size="lg"
                shape="rounded-full"
                className="shrink-0 mt-0.5"
              />
              <div className="flex-1 flex flex-col gap-space-sm">
                <textarea
                  value={quickPostContent}
                  onChange={(e) => setQuickPostContent(e.target.value)}
                  placeholder="Share an update, announcement, or ask a question across the workspace..."
                  rows={2}
                  className="w-full bg-canvas-main rounded-lg p-space-sm font-body-md text-body-md text-text-primary placeholder:text-text-muted focus:outline-none focus:bg-surface-card resize-none border border-transparent focus:border-border-subtle"
                />
                {quickPostError && (
                  <div className="px-3 py-1.5 bg-red-50 border border-red-200 text-red-700 text-xs rounded-lg flex items-center justify-between">
                    <span>{quickPostError}</span>
                    <button type="button" onClick={() => setQuickPostError(null)} className="text-red-500 hover:text-red-700">
                      <span className="material-symbols-outlined text-sm">close</span>
                    </button>
                  </div>
                )}
                <div className="flex flex-wrap items-center justify-between gap-space-xs pt-1">
                  <div className="flex items-center gap-1">
                    <button
                      type="button"
                      onClick={() => {
                        setEditingDiscussion(null);
                        setIsModalOpen(true);
                      }}
                      className="p-2 text-text-muted hover:text-btn-primary hover:bg-surface-container rounded-lg transition-colors"
                      title="Attach File"
                    >
                      <span className="material-symbols-outlined text-[18px]">attach_file</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => setQuickPostContent((prev) => prev + '`code`')}
                      className="p-2 text-text-muted hover:text-btn-primary hover:bg-surface-container rounded-lg transition-colors"
                      title="Code Block"
                    >
                      <span className="material-symbols-outlined text-[18px]">code</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => setQuickPostContent((prev) => prev + '**bold**')}
                      className="p-2 text-text-muted hover:text-btn-primary hover:bg-surface-container rounded-lg transition-colors"
                      title="Bold"
                    >
                      <span className="material-symbols-outlined text-[18px]">format_bold</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => setQuickPostContent((prev) => prev + ' #topic')}
                      className="p-2 text-text-muted hover:text-btn-primary hover:bg-surface-container rounded-lg transition-colors"
                      title="Add Tag"
                    >
                      <span className="material-symbols-outlined text-[18px]">tag</span>
                    </button>
                  </div>
                  <div className="flex items-center gap-space-sm">
                    <button
                      type="button"
                      onClick={handleQuickPublish}
                      disabled={isQuickPosting || !quickPostContent.trim()}
                      className="h-9 px-space-md bg-btn-primary hover:bg-primary-hover text-on-primary rounded-lg font-label-md text-label-md font-semibold transition-all disabled:opacity-50"
                    >
                      {isQuickPosting ? 'Publishing...' : 'Publish'}
                    </button>
                  </div>
                </div>
              </div>
            </div>
          </div>

          {/* Feed Stream */}
          {loading ? (
            <div className="p-8 text-center text-text-muted flex items-center justify-center gap-2">
              <span className="w-4 h-4 border-2 border-btn-primary border-t-transparent rounded-full animate-spin" />
              <span>Loading discussions...</span>
            </div>
          ) : feedError ? (
            <div className="p-8 bg-surface-card rounded-xl border border-red-200 text-center">
              <span className="material-symbols-outlined text-[36px] text-severity-blocker mb-2 block">error</span>
              <p className="font-headline-sm text-text-primary">Failed to load discussions</p>
              <p className="font-body-md text-body-md text-text-secondary mt-1">{feedError}</p>
              <button
                type="button"
                onClick={loadDiscussions}
                className="mt-4 px-4 py-2 bg-btn-primary hover:bg-primary-hover text-on-primary rounded-lg font-label-md text-label-md"
              >
                Retry
              </button>
            </div>
          ) : discussions.length === 0 ? (
            <div className="p-12 bg-surface-card rounded-xl border border-border-subtle text-center text-text-muted">
              <span className="material-symbols-outlined text-[40px] text-text-muted mb-2 block">forum</span>
              <p className="font-headline-sm text-text-primary">No discussions found</p>
              <p className="font-body-md text-body-md text-text-secondary mt-1">
                Be the first to share an update, RFC, or question with the workspace.
              </p>
            </div>
          ) : (
            discussions.map((disc) => {
              const author = disc.author;
              const authorName = author?.full_name || author?.display_name || 'Unknown User';
              const commentsCount = typeof disc.comment_count === 'number'
                ? disc.comment_count
                : (disc.comments || []).length;
              const reactionCounts = getDiscussionReactionCounts(disc);
              const userReactions = getUserReactions(disc);
              const canEditOrDelete = canModifyDiscussion(disc, user);

              return (
                <article
                  key={disc.id}
                  onClick={() => navigate(`/workspace/discussions/${disc.id}`)}
                  className="bg-surface-card rounded-xl shadow-sm border border-border-subtle p-space-lg flex flex-col gap-space-md hover:shadow-md transition-shadow relative overflow-hidden cursor-pointer group"
                >
                  {/* Pinned top accent strip */}
                  {disc.is_pinned && <div className="absolute top-0 left-0 right-0 h-1 bg-btn-primary" />}

                  <div className="flex items-start justify-between gap-space-sm">
                    <div className="flex items-center gap-space-sm">
                      <Avatar
                        src={author?.avatar_url}
                        name={authorName}
                        size="lg"
                        shape="rounded-full"
                        className="shrink-0"
                      />
                      <div>
                        <div className="flex items-center gap-space-xs flex-wrap">
                          <span className="font-label-lg text-label-lg text-text-primary font-semibold">
                            {authorName}
                          </span>
                          {author?.title && (
                            <span className="px-2 py-0.5 rounded-full bg-surface-container text-btn-primary font-label-sm text-label-sm font-medium">
                              {author.title}
                            </span>
                          )}
                          <span className="text-text-muted text-label-sm">•</span>
                          <RelativeDate
                            date={disc.created_at}
                            className="font-body-sm text-body-sm text-text-muted"
                          />
                        </div>
                        <div className="flex items-center gap-2 text-text-muted font-label-sm text-label-sm mt-0.5 flex-wrap">
                          <span className="px-2 py-0.5 rounded bg-canvas-main text-text-secondary">
                            {formatCategoryLabel(disc.category)}
                          </span>
                          {disc.visibility && (
                            <span className="flex items-center gap-1">
                              <span className="material-symbols-outlined text-[14px]">groups</span>
                              <span>Audience: {disc.visibility}</span>
                            </span>
                          )}
                        </div>
                      </div>
                    </div>

                    <div className="flex items-center gap-1.5 shrink-0" onClick={(e) => e.stopPropagation()}>
                      {disc.is_pinned && (
                        <div className="flex items-center gap-1 px-2.5 py-1 rounded-full bg-surface-container-low text-status-wip font-label-sm text-label-sm font-semibold">
                          <span className="material-symbols-outlined text-[15px]">keep</span>
                          <span>PINNED</span>
                        </div>
                      )}
                      {canPin && (
                        <button
                          type="button"
                          onClick={(e) => handleTogglePin(e, disc)}
                          disabled={togglingPinId === disc.id}
                          title={disc.is_pinned ? 'Unpin discussion' : 'Pin discussion'}
                          className="p-1.5 rounded-lg text-text-muted hover:text-btn-primary hover:bg-canvas-lavender transition-colors disabled:opacity-50"
                        >
                          <span className="material-symbols-outlined text-[18px]">
                            {disc.is_pinned ? 'keep_off' : 'push_pin'}
                          </span>
                        </button>
                      )}
                      {canEditOrDelete && (
                        <>
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              setEditingDiscussion(disc);
                              setIsModalOpen(true);
                            }}
                            title="Edit discussion"
                            className="p-1.5 rounded-lg text-text-muted hover:text-btn-primary hover:bg-canvas-lavender transition-colors"
                          >
                            <span className="material-symbols-outlined text-[18px]">edit</span>
                          </button>
                          <button
                            type="button"
                            onClick={(e) => handleDeleteDiscussion(e, disc)}
                            disabled={deletingId === disc.id}
                            title="Delete discussion"
                            className="p-1.5 rounded-lg text-text-muted hover:text-severity-blocker hover:bg-red-50 transition-colors disabled:opacity-50"
                          >
                            <span className="material-symbols-outlined text-[18px]">delete</span>
                          </button>
                        </>
                      )}
                    </div>
                  </div>

                  <div>
                    <h2 className="font-headline-md text-headline-md text-text-primary tracking-tight mb-2 group-hover:text-btn-primary transition-colors">
                      {disc.title}
                    </h2>
                    <p className="font-body-md text-body-md text-text-secondary leading-relaxed line-clamp-3">
                      {disc.content}
                    </p>
                  </div>

                  {/* Real Attachments */}
                  {disc.attachments && disc.attachments.length > 0 && (
                    <div onClick={(e) => e.stopPropagation()}>
                      <DiscussionAttachmentList
                        attachments={disc.attachments}
                        discussionId={disc.id}
                      />
                    </div>
                  )}

                  {/* Interaction Bar */}
                  <div className="flex items-center justify-between pt-space-xs mt-1 border-t border-border-subtle flex-wrap gap-2">
                    <div className="flex items-center gap-space-xs flex-wrap">
                      {DISCUSSION_REACTIONS.map((emoji) => {
                        const isReacted = userReactions.includes(emoji);
                        const count = reactionCounts[emoji] || 0;
                        return (
                          <button
                            key={emoji}
                            type="button"
                            onClick={(e) => handleReaction(e, disc.id, emoji)}
                            aria-pressed={isReacted}
                            className={`flex items-center gap-1.5 px-3 py-1.5 rounded-full font-label-sm text-label-sm transition-colors ${
                              isReacted
                                ? 'bg-surface-container text-btn-primary ring-1 ring-btn-primary/40 font-semibold'
                                : 'bg-canvas-main hover:bg-surface-container text-text-primary'
                            }`}
                          >
                            <span>{emoji}</span>
                            <span className={isReacted ? 'font-semibold text-btn-primary' : 'font-semibold text-text-secondary'}>
                              {count}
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
                        <span>{commentsCount} {commentsCount === 1 ? 'Reply' : 'Replies'}</span>
                      </button>
                    </div>
                  </div>
                </article>
              );
            })
          )}
        </div>

        {/* Right-Hand Context Sidebar Widgets Column (only shown when real data exists) */}
        {hasSidebarWidgets && (
          <div className="lg:col-span-4 flex flex-col gap-space-md">
            {/* Widget 1: Pinned Notices (only real pinned discussions) */}
            {hasPinnedNotices && (
              <div className="bg-surface-card rounded-xl shadow-sm border border-border-subtle p-space-lg">
                <div className="flex items-center justify-between mb-space-sm">
                  <div className="flex items-center gap-2">
                    <span className="material-symbols-outlined text-status-wip text-[20px]">push_pin</span>
                    <h3 className="font-headline-sm text-headline-sm text-text-primary">Pinned Notices</h3>
                  </div>
                  <span className="font-label-sm text-label-sm text-text-muted font-semibold">
                    {meta.pinned_discussions.length} Active
                  </span>
                </div>
                <div className="flex flex-col gap-space-sm divide-y divide-border-subtle">
                  {meta.pinned_discussions.map((pinned) => (
                    <button
                      key={pinned.id}
                      type="button"
                      onClick={() => navigate(`/workspace/discussions/${pinned.id}`)}
                      className="pt-2 flex flex-col text-left cursor-pointer hover:text-btn-primary transition-colors"
                    >
                      <span className="font-label-md text-label-md text-text-primary font-semibold">
                        {pinned.title}
                      </span>
                      <span className="font-body-sm text-body-sm text-text-muted mt-0.5">
                        <RelativeDate date={pinned.updated_at || pinned.created_at} prefix="Updated " />
                        {' • '}
                        {formatCategoryLabel(pinned.category)}
                      </span>
                    </button>
                  ))}
                </div>
              </div>
            )}

            {/* Widget 2: Trending Topics (real tags from discussions + replies in past 7 days) */}
            {hasTrendingTopics && (
              <div className="bg-surface-card rounded-xl shadow-sm border border-border-subtle p-space-lg">
                <div className="flex items-center justify-between mb-space-sm">
                  <div className="flex items-center gap-2">
                    <span className="material-symbols-outlined text-btn-primary text-[20px]">trending_up</span>
                    <h3 className="font-headline-sm text-headline-sm text-text-primary">Trending Topics</h3>
                  </div>
                  <span className="font-label-sm text-label-sm text-text-muted font-semibold">Past 7 days</span>
                </div>
                <div className="space-y-space-sm">
                  {meta.trending_topics.map((topic) => (
                    <button
                      key={topic.tag}
                      type="button"
                      onClick={() => setActiveTopic(activeTopic === topic.tag ? 'all' : topic.tag)}
                      className={`w-full p-space-sm rounded-lg transition-colors cursor-pointer flex items-center justify-between border text-left ${
                        activeTopic === topic.tag
                          ? 'bg-surface-container border-btn-primary/40'
                          : 'bg-canvas-main hover:bg-surface-container border-border-subtle'
                      }`}
                    >
                      <div className="flex flex-col">
                        <span className="font-label-md text-label-md text-text-primary font-semibold">
                          #{topic.tag}
                        </span>
                        <span className="font-body-sm text-body-sm text-text-muted">
                          {topic.contributions_count} {topic.contributions_count === 1 ? 'contribution' : 'contributions'} across{' '}
                          {topic.threads_count} {topic.threads_count === 1 ? 'thread' : 'threads'}
                        </span>
                      </div>
                      <span className="material-symbols-outlined text-text-muted text-[18px]">chevron_right</span>
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}
      </div>

      {/* Create / Edit Discussion Modal */}
      <CreateDiscussionModal
        isOpen={isModalOpen}
        onClose={() => {
          setIsModalOpen(false);
          setEditingDiscussion(null);
        }}
        initialDiscussion={editingDiscussion}
        onDiscussionCreated={handleDiscussionCreated}
        onDiscussionUpdated={handleDiscussionUpdated}
      />
    </div>
  );
};

export default TeamDiscussionsPage;
