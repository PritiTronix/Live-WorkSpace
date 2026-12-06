import React, { useState, useEffect, useCallback, useRef, useContext } from 'react';
import { useParams, Link, useNavigate } from 'react-router-dom';
import { AuthContext } from '../../../context/AuthContext';
import {
  authService,
  connectDashboardWebSocket,
  safeCloseWebSocket,
  getApiErrorMessage,
} from '../../../services/api';
import { discussionsService } from '../../../services/discussionsService';
import Avatar from '../../../components/common/Avatar';
import DiscussionAttachmentPicker from '../components/DiscussionAttachmentPicker';
import DiscussionAttachmentList from '../components/DiscussionAttachmentList';
import CreateDiscussionModal from '../components/CreateDiscussionModal';
import ConfirmationDialog from '../../design-system/components/ConfirmationDialog';
import {
  getCategoryLabel,
  resolveActiveOrganizationName,
  getAudienceLabel,
  getReactionInfo,
  formatDiscussionTimestamp,
  getDiscussionPermissions,
} from '../utils/discussionHelpers';
import {
  canWriteInProject,
  getEffectiveOrgRole,
} from '../../roles-permissions/constants/roleDefinitions';

const THREAD_EMOJIS = ['👍', '🚀', '❤️', '👀', '🙌'];

export const DiscussionThreadPage = () => {
  const { id } = useParams();
  const navigate = useNavigate();
  const authContext = useContext(AuthContext);

  const [currentUser, setCurrentUser] = useState(
    () => authContext?.user || authService.getCurrentUserSync()
  );
  const [discussion, setDiscussion] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [actionError, setActionError] = useState(null);

  const [replyText, setReplyText] = useState('');
  const [replyAttachmentIds, setReplyAttachmentIds] = useState([]);
  const [isUploadingReplyAttachments, setIsUploadingReplyAttachments] = useState(false);
  const [attachmentPickerKey, setAttachmentPickerKey] = useState(0);
  const [isPostingReply, setIsPostingReply] = useState(false);
  const [replyError, setReplyError] = useState(null);

  const [editingCommentId, setEditingCommentId] = useState(null);
  const [editingCommentText, setEditingCommentText] = useState('');
  const [isSavingComment, setIsSavingComment] = useState(false);
  const [deletingCommentId, setDeletingCommentId] = useState(null);

  const [isEditModalOpen, setIsEditModalOpen] = useState(false);
  const [isDeleteModalOpen, setIsDeleteModalOpen] = useState(false);
  const [isDeletingThread, setIsDeletingThread] = useState(false);

  const abortControllerRef = useRef(null);
  const requestSeqRef = useRef(0);
  const currentUserRef = useRef(currentUser);
  currentUserRef.current = currentUser;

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
    return () => {
      mounted = false;
    };
  }, []);

  const loadThread = useCallback(
    async ({ background = false } = {}) => {
      if (abortControllerRef.current) {
        abortControllerRef.current.abort();
      }
      const controller = new AbortController();
      abortControllerRef.current = controller;
      requestSeqRef.current += 1;
      const reqId = requestSeqRef.current;

      try {
        if (!background) {
          setLoading(true);
          setError(null);
        }
        const data = await discussionsService.getDiscussion(id, {
          signal: controller.signal,
        });
        if (controller.signal.aborted || reqId !== requestSeqRef.current) return;
        setDiscussion(data);
        setError(null);
      } catch (err) {
        if (
          err?.name === 'CanceledError' ||
          err?.code === 'ERR_CANCELED' ||
          controller.signal.aborted
        ) {
          return;
        }
        if (!background || !discussion) {
          setError(getApiErrorMessage(err, 'Failed to load discussion thread'));
        }
      } finally {
        if (reqId === requestSeqRef.current && !controller.signal.aborted) {
          setLoading(false);
        }
      }
    },
    [id]
  );

  useEffect(() => {
    setDiscussion(null);
    loadThread({ background: false });
    return () => {
      if (abortControllerRef.current) {
        abortControllerRef.current.abort();
      }
    };
  }, [id, loadThread]);

  // Real-time WebSocket updates for this thread
  useEffect(() => {
    const orgId = currentUser?.organization_id;
    if (!orgId) return undefined;

    const ws = connectDashboardWebSocket((event) => {
      if (!event) return;
      const eventOrg =
        event?.workspace_id ||
        event?.organization_id ||
        event?.data?.organization_id;
      if (eventOrg && eventOrg !== currentUserRef.current?.organization_id) {
        return;
      }
      const evName = String(event.event || event.type || '').toLowerCase();
      const targetDiscId = event?.data?.discussion_id || event?.discussion_id;
      if (targetDiscId && targetDiscId !== id) return;

      if (evName === 'discussion_deleted') {
        navigate('/workspace/discussions');
        return;
      }
      if (
        evName === 'discussion_updated' ||
        evName === 'discussion_comment_added' ||
        evName === 'discussion_comment_updated' ||
        evName === 'discussion_comment_deleted' ||
        evName === 'discussion_reaction_updated'
      ) {
        loadThread({ background: true });
      }
    });

    return () => {
      if (ws) safeCloseWebSocket(ws);
    };
  }, [id, currentUser?.organization_id, loadThread, navigate]);

  const handleToggleReaction = async (emoji) => {
    try {
      setActionError(null);
      const res = await discussionsService.toggleReaction(id, emoji);
      setDiscussion((prev) =>
        prev
          ? {
              ...prev,
              reactions: JSON.stringify(res.reactions || {}),
              reaction_summary: res.reaction_summary || prev.reaction_summary,
            }
          : prev
      );
    } catch (err) {
      setActionError(getApiErrorMessage(err, 'Failed to update reaction'));
    }
  };

  const handleTogglePin = async () => {
    if (!discussion) return;
    try {
      setActionError(null);
      const updated = await discussionsService.updateDiscussion(discussion.id, {
        is_pinned: !discussion.is_pinned,
      });
      setDiscussion(updated);
    } catch (err) {
      setActionError(getApiErrorMessage(err, 'Failed to update pin status'));
    }
  };

  const handleDeleteThread = async () => {
    if (!discussion) return;
    try {
      setIsDeletingThread(true);
      await discussionsService.deleteDiscussion(discussion.id);
      navigate('/workspace/discussions');
    } catch (err) {
      setActionError(getApiErrorMessage(err, 'Failed to delete discussion'));
      setIsDeleteModalOpen(false);
    } finally {
      setIsDeletingThread(false);
    }
  };

  const handlePostReply = async (e) => {
    e.preventDefault();
    const hasText = Boolean(replyText.trim());
    const hasAttachments = Boolean(replyAttachmentIds && replyAttachmentIds.length > 0);
    if (!hasText && !hasAttachments) return;

    try {
      setIsPostingReply(true);
      setReplyError(null);
      const newComment = await discussionsService.addComment(id, {
        content: replyText.trim() || undefined,
        attachment_ids: hasAttachments ? replyAttachmentIds : undefined,
      });
      setDiscussion((prev) =>
        prev
          ? {
              ...prev,
              comments: [...(prev.comments || []), newComment],
              comments_count: (prev.comments || []).length + 1,
            }
          : prev
      );
      setReplyText('');
      setReplyAttachmentIds([]);
      setAttachmentPickerKey((k) => k + 1);
    } catch (err) {
      setReplyError(getApiErrorMessage(err, 'Failed to post reply'));
    } finally {
      setIsPostingReply(false);
    }
  };

  const handleSaveCommentEdit = async (commentId) => {
    if (!editingCommentText.trim()) return;
    try {
      setIsSavingComment(true);
      setActionError(null);
      const updated = await discussionsService.updateComment(id, commentId, {
        content: editingCommentText.trim(),
      });
      setDiscussion((prev) =>
        prev
          ? {
              ...prev,
              comments: (prev.comments || []).map((c) =>
                c.id === commentId ? updated : c
              ),
            }
          : prev
      );
      setEditingCommentId(null);
      setEditingCommentText('');
    } catch (err) {
      setActionError(getApiErrorMessage(err, 'Failed to update reply'));
    } finally {
      setIsSavingComment(false);
    }
  };

  const handleDeleteComment = async (commentId) => {
    try {
      setDeletingCommentId(commentId);
      setActionError(null);
      await discussionsService.deleteComment(id, commentId);
      setDiscussion((prev) => {
        if (!prev) return prev;
        const nextComments = (prev.comments || []).filter((c) => c.id !== commentId);
        return {
          ...prev,
          comments: nextComments,
          comments_count: nextComments.length,
        };
      });
    } catch (err) {
      setActionError(getApiErrorMessage(err, 'Failed to delete reply'));
    } finally {
      setDeletingCommentId(null);
    }
  };

  if (loading) {
    return (
      <div className="flex items-center justify-center min-h-[400px]">
        <div className="flex items-center gap-3 text-text-secondary font-label-md">
          <span className="w-5 h-5 border-2 border-btn-primary border-t-transparent rounded-full animate-spin" />
          <span>Loading discussion thread...</span>
        </div>
      </div>
    );
  }

  if (error || !discussion) {
    return (
      <div className="p-8 bg-surface-card rounded-2xl shadow-sm border border-border-subtle text-center">
        <span className="material-symbols-outlined text-[48px] text-severity-blocker">error</span>
        <h2 className="font-headline-md text-headline-md text-text-primary mt-2">Thread Unavailable</h2>
        <p className="font-body-md text-body-md text-text-secondary mt-1">
          {error || 'Unable to retrieve this discussion'}
        </p>
        <div className="mt-4 flex items-center justify-center gap-3">
          <button
            type="button"
            onClick={() => loadThread({ background: false })}
            className="px-4 py-2 border border-border-subtle rounded-lg font-label-md text-text-primary hover:bg-canvas-lavender"
          >
            Retry
          </button>
          <button
            type="button"
            onClick={() => navigate('/workspace/discussions')}
            className="px-4 py-2 bg-btn-primary text-on-primary rounded-lg font-label-md"
          >
            Return to Discussions
          </button>
        </div>
      </div>
    );
  }

  const orgName = resolveActiveOrganizationName(currentUser);
  const author = discussion.author;
  const authorName = author?.display_name || author?.full_name || 'Unknown User';
  const authorDesignation = author?.title || author?.role || '';
  const comments = discussion.comments || [];
  const perms = getDiscussionPermissions(discussion, currentUser);
  const currentUserRole = getEffectiveOrgRole(currentUser, discussion?.project?.organization_id);
  const isOrgAdmin = currentUserRole === 'owner' || currentUserRole === 'admin';
  const canParticipate = canWriteInProject(currentUser, discussion?.project || null);
  const audienceLabel = getAudienceLabel(discussion);

  return (
    <div className="w-full flex flex-col gap-space-lg">
      {/* Top Banner / Breadcrumb */}
      <div className="flex flex-col md:flex-row md:items-end justify-between gap-space-md">
        <div>
          <div className="flex items-center gap-2 mb-1">
            <span className="px-2 py-0.5 rounded-full bg-primary-fixed text-primary font-label-sm text-label-sm tracking-wide uppercase">
              Team Discussions
            </span>
            {orgName && (
              <>
                <span className="w-1.5 h-1.5 rounded-full bg-text-muted" />
                <span className="font-label-sm text-label-sm text-text-secondary">{orgName}</span>
              </>
            )}
          </div>
          <h1 className="font-headline-xl text-headline-xl text-text-primary tracking-tight">
            {discussion.title}
          </h1>
        </div>
        <Link
          to="/workspace/discussions"
          className="px-4 py-2 bg-surface-card hover:bg-canvas-lavender text-text-primary border border-border-subtle rounded-lg font-label-md text-label-md flex items-center gap-1.5 shadow-sm transition-all self-start md:self-auto"
        >
          <span className="material-symbols-outlined text-[18px]">arrow_back</span>
          <span>Back to Feed</span>
        </Link>
      </div>

      {actionError && (
        <div className="px-4 py-2.5 bg-red-50 border border-red-200 text-red-700 text-sm rounded-xl flex items-center justify-between gap-3">
          <span>{actionError}</span>
          <button type="button" onClick={() => setActionError(null)} className="text-red-500 hover:text-red-700">
            <span className="material-symbols-outlined text-base">close</span>
          </button>
        </div>
      )}

      {/* Main Discussion Thread Container */}
      <article className="bg-surface-card rounded-2xl shadow-sm border border-border-subtle p-space-lg flex flex-col gap-space-md">
        {/* Breadcrumbs & Metadata Bar */}
        <div className="flex flex-wrap items-center justify-between gap-space-sm border-b border-border-subtle pb-space-sm">
          <div className="flex items-center gap-1.5 font-body-sm text-body-sm text-text-muted">
            <Link to="/workspace/discussions" className="hover:text-primary transition-colors">
              Discussions
            </Link>
            <span className="material-symbols-outlined text-[14px]">chevron_right</span>
            <span>{getCategoryLabel(discussion.category)}</span>
            {discussion.project_name && (
              <>
                <span className="material-symbols-outlined text-[14px]">chevron_right</span>
                <span>{discussion.project_name}</span>
              </>
            )}
          </div>
          <div className="flex items-center gap-2 flex-wrap">
            {discussion.is_pinned && (
              <span className="px-2.5 py-1 rounded-full bg-severity-critical/15 text-severity-critical font-label-sm text-label-sm flex items-center gap-1 font-semibold">
                <span className="material-symbols-outlined text-[14px]">push_pin</span>
                <span>
                  {discussion.category === 'announcement' ? 'Pinned Announcement' : 'Pinned'}
                </span>
              </span>
            )}
            {discussion.is_resolved && (
              <span className="px-2.5 py-1 rounded-full bg-status-resolved/15 text-status-resolved font-label-sm text-label-sm font-semibold">
                Resolved
              </span>
            )}
            {perms.canPin && (
              <button
                type="button"
                onClick={handleTogglePin}
                className="px-2.5 py-1 rounded-lg border border-border-subtle hover:bg-canvas-lavender text-text-secondary font-label-sm text-label-sm flex items-center gap-1"
              >
                <span className="material-symbols-outlined text-[15px]">push_pin</span>
                <span>{discussion.is_pinned ? 'Unpin' : 'Pin'}</span>
              </button>
            )}
            {perms.canEdit && (
              <button
                type="button"
                onClick={() => setIsEditModalOpen(true)}
                className="px-2.5 py-1 rounded-lg border border-border-subtle hover:bg-canvas-lavender text-text-secondary font-label-sm text-label-sm flex items-center gap-1"
              >
                <span className="material-symbols-outlined text-[15px]">edit</span>
                <span>Edit</span>
              </button>
            )}
            {perms.canDelete && (
              <button
                type="button"
                onClick={() => setIsDeleteModalOpen(true)}
                className="px-2.5 py-1 rounded-lg border border-red-200 text-severity-blocker hover:bg-red-50 font-label-sm text-label-sm flex items-center gap-1"
              >
                <span className="material-symbols-outlined text-[15px]">delete</span>
                <span>Delete</span>
              </button>
            )}
          </div>
        </div>

        {/* Original Post Hero Section */}
        <div className="flex flex-col gap-space-md">
          {/* Post Author Header */}
          <div className="flex items-start justify-between gap-space-md flex-wrap">
            <div className="flex items-center gap-3">
              <Avatar
                src={author?.avatar_url}
                name={authorName}
                size="xl"
                shape="rounded-xl"
                ring="ring-2 ring-primary-fixed shadow-sm"
              />
              <div className="flex flex-col">
                <div className="flex items-center gap-1.5 flex-wrap">
                  <span className="font-headline-sm text-headline-sm text-text-primary">
                    {authorName}
                  </span>
                  {authorDesignation && (
                    <span className="px-2 py-0.5 rounded bg-surface-container text-primary font-label-sm text-label-sm font-medium capitalize">
                      {authorDesignation}
                    </span>
                  )}
                </div>
                <div className="flex items-center gap-2 mt-0.5 text-text-muted font-body-sm text-body-sm flex-wrap">
                  <span>
                    Posted {formatDiscussionTimestamp(discussion.created_at)}
                  </span>
                  {discussion.updated_at &&
                    discussion.created_at &&
                    new Date(discussion.updated_at).getTime() -
                      new Date(discussion.created_at).getTime() >
                      60000 && (
                      <>
                        <span>•</span>
                        <span>Updated {formatDiscussionTimestamp(discussion.updated_at)}</span>
                      </>
                    )}
                </div>
              </div>
            </div>
            <div className="flex items-center gap-1.5 px-3 py-1 rounded-lg bg-canvas-lavender text-text-secondary font-label-sm text-label-sm">
              <span className="material-symbols-outlined text-[16px] text-primary">
                {(discussion.project_visibility || '').toLowerCase() === 'restricted'
                  ? 'lock'
                  : 'public'}
              </span>
              <span>{audienceLabel}</span>
            </div>
          </div>

          {/* Thread Body Text */}
          <div className="text-text-secondary font-body-md text-body-md space-y-3 leading-relaxed whitespace-pre-wrap">
            {discussion.content}
          </div>

          {Array.isArray(discussion.tags) && discussion.tags.length > 0 && (
            <div className="flex flex-wrap gap-1.5">
              {discussion.tags.map((tag) => (
                <span
                  key={tag}
                  className="px-2.5 py-0.5 rounded-full bg-canvas-main text-btn-primary font-label-sm text-label-sm"
                >
                  #{tag}
                </span>
              ))}
            </div>
          )}

          {/* Real Discussion Attachments */}
          {discussion.attachments && discussion.attachments.length > 0 && (
            <div className="pt-2">
              <h4 className="font-label-sm text-label-sm text-text-secondary uppercase tracking-wider mb-1">
                Attachments ({discussion.attachments.length})
              </h4>
              <DiscussionAttachmentList
                attachments={discussion.attachments}
                discussionId={discussion.id}
                canDelete={perms.canEdit}
                onAttachmentDeleted={(deletedId) =>
                  setDiscussion((prev) =>
                    prev
                      ? {
                          ...prev,
                          attachments: (prev.attachments || []).filter(
                            (a) => a.id !== deletedId
                          ),
                        }
                      : prev
                  )
                }
              />
            </div>
          )}

          {/* Reactions Bar */}
          <div className="flex items-center justify-between pt-2 border-t border-border-subtle">
            <div className="flex items-center gap-1.5 flex-wrap">
              {THREAD_EMOJIS.map((emoji) => {
                const info = getReactionInfo(discussion, emoji, currentUser?.id);
                const reactorNames = info.users
                  .map((u) => u.full_name)
                  .filter(Boolean)
                  .join(', ');
                return (
                  <button
                    key={emoji}
                    type="button"
                    onClick={() => handleToggleReaction(emoji)}
                    title={reactorNames ? `Reacted by: ${reactorNames}` : `React with ${emoji}`}
                    className={`px-2.5 py-1 rounded-full font-label-sm text-label-sm flex items-center gap-1 transition-colors border ${
                      info.userReacted
                        ? 'bg-surface-container border-btn-primary/40 text-primary'
                        : 'bg-canvas-main border-transparent text-text-primary hover:bg-surface-container'
                    }`}
                  >
                    <span>{emoji}</span>
                    <span className="font-semibold text-text-secondary">{info.count}</span>
                  </button>
                );
              })}
            </div>
          </div>
        </div>

        <div className="h-px bg-border-subtle my-2" />

        {/* Replies Section Header */}
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2">
            <h3 className="font-headline-sm text-headline-sm text-text-primary">
              Discussion Replies
            </h3>
            <span className="px-2 py-0.5 rounded-full bg-surface-container text-primary font-label-sm text-label-sm font-semibold">
              {comments.length}
            </span>
          </div>
        </div>

        {/* Replies List */}
        <div className="space-y-space-md">
          {comments.map((comment) => {
            const commentAuthor = comment.author;
            const commentAuthorName =
              commentAuthor?.display_name || commentAuthor?.full_name || 'Unknown User';
            const commentAuthorRole = commentAuthor?.title || commentAuthor?.role || '';
            const isCommentAuthor = Boolean(
              canParticipate && currentUser?.id && comment.author_id === currentUser.id
            );
            const canDeleteComment = Boolean(canParticipate && (isCommentAuthor || isOrgAdmin));

            return (
              <div
                key={comment.id}
                className="p-4 rounded-xl bg-canvas-main hover:bg-canvas-lavender/40 border border-border-subtle transition-colors flex gap-3.5"
              >
                <Avatar
                  src={commentAuthor?.avatar_url}
                  name={commentAuthorName}
                  size="md"
                  shape="rounded-lg"
                  className="shrink-0"
                />
                <div className="flex flex-col flex-1 min-w-0">
                  <div className="flex items-baseline justify-between gap-2">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="font-label-md text-label-md text-text-primary font-bold">
                        {commentAuthorName}
                      </span>
                      {commentAuthorRole && (
                        <span className="px-2 py-0.5 rounded bg-surface-container text-primary font-label-sm text-label-sm capitalize">
                          {commentAuthorRole}
                        </span>
                      )}
                      <span className="text-text-muted text-label-sm">•</span>
                      <span className="font-body-sm text-body-sm text-text-muted">
                        {formatDiscussionTimestamp(comment.created_at)}
                      </span>
                    </div>
                    {(isCommentAuthor || canDeleteComment) && (
                      <div className="flex items-center gap-1 shrink-0">
                        {isCommentAuthor && (
                          <button
                            type="button"
                            onClick={() => {
                              setEditingCommentId(comment.id);
                              setEditingCommentText(comment.content || '');
                            }}
                            className="p-1 text-text-muted hover:text-btn-primary rounded"
                            title="Edit reply"
                          >
                            <span className="material-symbols-outlined text-[16px]">edit</span>
                          </button>
                        )}
                        {canDeleteComment && (
                          <button
                            type="button"
                            disabled={deletingCommentId === comment.id}
                            onClick={() => handleDeleteComment(comment.id)}
                            className="p-1 text-text-muted hover:text-severity-blocker rounded disabled:opacity-50"
                            title="Delete reply"
                          >
                            <span className="material-symbols-outlined text-[16px]">delete</span>
                          </button>
                        )}
                      </div>
                    )}
                  </div>

                  {editingCommentId === comment.id ? (
                    <div className="mt-2 space-y-2">
                      <textarea
                        value={editingCommentText}
                        onChange={(e) => setEditingCommentText(e.target.value)}
                        rows={2}
                        className="w-full p-2.5 bg-surface-card border border-border-subtle rounded-lg text-sm text-text-primary focus:outline-none"
                      />
                      <div className="flex items-center gap-2 justify-end">
                        <button
                          type="button"
                          onClick={() => {
                            setEditingCommentId(null);
                            setEditingCommentText('');
                          }}
                          className="px-3 py-1 rounded-lg text-xs border border-border-subtle text-text-secondary hover:bg-surface-card"
                        >
                          Cancel
                        </button>
                        <button
                          type="button"
                          disabled={isSavingComment || !editingCommentText.trim()}
                          onClick={() => handleSaveCommentEdit(comment.id)}
                          className="px-3 py-1 rounded-lg text-xs bg-btn-primary text-on-primary font-semibold disabled:opacity-50"
                        >
                          {isSavingComment ? 'Saving...' : 'Save'}
                        </button>
                      </div>
                    </div>
                  ) : (
                    comment.content && (
                      <p className="font-body-md text-body-md text-text-secondary mt-1 whitespace-pre-wrap">
                        {comment.content}
                      </p>
                    )
                  )}

                  {comment.attachments && comment.attachments.length > 0 && (
                    <DiscussionAttachmentList
                      attachments={comment.attachments}
                      discussionId={discussion.id}
                    />
                  )}
                </div>
              </div>
            );
          })}

          {comments.length === 0 && (
            <div className="py-8 text-center text-text-muted font-body-md">
              <span className="material-symbols-outlined text-[32px] text-text-muted mb-1 block">
                forum
              </span>
              No replies yet. Start the conversation below!
            </div>
          )}
        </div>

        {/* Reply Composer */}
        {canParticipate ? (
          <form
            onSubmit={handlePostReply}
            className="mt-4 pt-4 border-t border-border-subtle flex flex-col gap-3"
          >
            <label className="font-label-sm text-label-sm text-text-secondary uppercase tracking-wider">
              Add Your Reply
            </label>
            <textarea
              value={replyText}
              onChange={(e) => setReplyText(e.target.value)}
              rows={3}
              placeholder="Write a reply..."
              className="w-full p-3.5 bg-canvas-main border border-border-subtle rounded-xl font-body-md text-body-md text-text-primary placeholder:text-text-muted focus:outline-none focus:bg-surface-card resize-none"
            />

            <DiscussionAttachmentPicker
              key={attachmentPickerKey}
              discussionId={discussion.id}
              onAttachmentIdsChange={setReplyAttachmentIds}
              onUploadingChange={setIsUploadingReplyAttachments}
              maxFiles={5}
            />

            {replyError && (
              <div className="p-2.5 bg-red-50 border border-red-200 text-red-700 text-xs rounded-lg flex items-center justify-between">
                <span>{replyError}</span>
                <button
                  type="button"
                  onClick={() => setReplyError(null)}
                  className="text-red-500 hover:text-red-700"
                >
                  <span className="material-symbols-outlined text-sm">close</span>
                </button>
              </div>
            )}
            <div className="flex items-center justify-end pt-1">
              <button
                type="submit"
                disabled={
                  isPostingReply ||
                  isUploadingReplyAttachments ||
                  (!replyText.trim() && replyAttachmentIds.length === 0)
                }
                className="px-5 py-2 bg-btn-primary hover:bg-primary-hover text-on-primary rounded-lg font-label-md text-label-md flex items-center gap-1.5 transition-all shadow-sm disabled:opacity-50 cursor-pointer disabled:cursor-not-allowed"
              >
                <span className="material-symbols-outlined text-[18px]">
                  {isPostingReply ? 'progress_activity' : 'send'}
                </span>
                <span>
                  {isPostingReply
                    ? 'Posting...'
                    : isUploadingReplyAttachments
                    ? 'Uploading files...'
                    : 'Post Reply'}
                </span>
              </button>
            </div>
          </form>
        ) : (
          <div className="mt-4 pt-4 border-t border-border-subtle text-xs text-text-muted">
            Read-only Viewer access: you can view this discussion and download attachments.
          </div>
        )}
      </article>

      {/* Edit Modal */}
      <CreateDiscussionModal
        isOpen={isEditModalOpen}
        onClose={() => setIsEditModalOpen(false)}
        discussionToEdit={discussion}
        onDiscussionCreated={(updated) => setDiscussion(updated)}
      />

      {/* Delete Confirmation */}
      <ConfirmationDialog
        isOpen={isDeleteModalOpen}
        onClose={() => !isDeletingThread && setIsDeleteModalOpen(false)}
        onConfirm={handleDeleteThread}
        title="Delete Discussion?"
        description={`Are you sure you want to permanently delete "${discussion.title}" and all its replies and attachments?`}
        confirmText="Delete Discussion"
        variant="danger"
        isLoading={isDeletingThread}
      />
    </div>
  );
};

export default DiscussionThreadPage;
