import React, { useState, useEffect, useCallback } from 'react';
import { useParams, Link, useNavigate, useLocation } from 'react-router-dom';
import { discussionsService } from '../../../services/discussionsService';
import { useAuth } from '../../../context/AuthContext';
import Avatar from '../../../components/common/Avatar';
import DiscussionAttachmentPicker from '../components/DiscussionAttachmentPicker';
import DiscussionAttachmentList from '../components/DiscussionAttachmentList';
import CreateDiscussionModal from '../components/CreateDiscussionModal';
import RelativeDate from '../components/RelativeDate';
import {
  DISCUSSION_REACTIONS,
  formatCategoryLabel,
  getUserOrganizationName,
  isOrgAdminOrOwner,
  canModifyDiscussion,
  canModifyComment,
  getDiscussionReactionCounts,
  getUserReactions,
} from '../constants';

export const DiscussionThreadPage = () => {
  const { id } = useParams();
  const navigate = useNavigate();
  const location = useLocation();
  const { user } = useAuth();
  const orgName = getUserOrganizationName(user);
  const canPin = isOrgAdminOrOwner(user);

  const [discussion, setDiscussion] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);

  const [comments, setComments] = useState([]);
  const [commentsLoading, setCommentsLoading] = useState(true);
  const [commentsError, setCommentsError] = useState(null);

  const [replyText, setReplyText] = useState('');
  const [replyAttachmentIds, setReplyAttachmentIds] = useState([]);
  const [isUploadingReplyAttachments, setIsUploadingReplyAttachments] = useState(false);
  const [attachmentPickerKey, setAttachmentPickerKey] = useState(0);
  const [isPostingReply, setIsPostingReply] = useState(false);
  const [replyError, setReplyError] = useState(null);

  const [reactionCounts, setReactionCounts] = useState({});
  const [userReactions, setUserReactions] = useState([]);
  const [reactionError, setReactionError] = useState(null);

  const [isEditModalOpen, setIsEditModalOpen] = useState(false);
  const [isTogglingPin, setIsTogglingPin] = useState(false);
  const [isDeletingThread, setIsDeletingThread] = useState(false);
  const [actionError, setActionError] = useState(null);

  const [editingCommentId, setEditingCommentId] = useState(null);
  const [editingCommentText, setEditingCommentText] = useState('');
  const [isSavingComment, setIsSavingComment] = useState(false);

  const loadComments = useCallback(async () => {
    try {
      setCommentsLoading(true);
      setCommentsError(null);
      const data = await discussionsService.listComments(id);
      setComments(Array.isArray(data) ? data : []);
    } catch (err) {
      const detail = err?.response?.data?.detail;
      setCommentsError(detail?.message || (typeof detail === 'string' ? detail : null) || 'Failed to load replies.');
    } finally {
      setCommentsLoading(false);
    }
  }, [id]);

  const loadThread = useCallback(async () => {
    try {
      setLoading(true);
      setError(null);
      const data = await discussionsService.getDiscussion(id);
      setDiscussion(data);
      setReactionCounts(getDiscussionReactionCounts(data));
      setUserReactions(getUserReactions(data));
    } catch (err) {
      const detail = err?.response?.data?.detail;
      setError(detail?.message || (typeof detail === 'string' ? detail : null) || 'Failed to load discussion thread');
    } finally {
      setLoading(false);
    }
  }, [id]);

  useEffect(() => {
    loadThread();
    loadComments();
  }, [loadThread, loadComments]);

  useEffect(() => {
    if (loading || commentsLoading || !location.hash) return;
    const targetId = location.hash.slice(1);
    const el = document.getElementById(targetId);
    if (el && typeof el.scrollIntoView === 'function') {
      el.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
  }, [loading, commentsLoading, location.hash]);

  const handleToggleReaction = async (emoji) => {
    try {
      setReactionError(null);
      const res = await discussionsService.toggleReaction(id, emoji);
      if (res?.reaction_counts) {
        setReactionCounts(res.reaction_counts);
      }
      if (Array.isArray(res?.user_reactions)) {
        setUserReactions(res.user_reactions);
      }
    } catch (err) {
      const detail = err?.response?.data?.detail;
      setReactionError(detail?.message || (typeof detail === 'string' ? detail : null) || 'Failed to update reaction');
    }
  };

  const handleTogglePin = async () => {
    if (!discussion || !canPin) return;
    try {
      setIsTogglingPin(true);
      setActionError(null);
      const updated = await discussionsService.togglePin(discussion.id, !discussion.is_pinned);
      setDiscussion(updated);
    } catch (err) {
      const detail = err?.response?.data?.detail;
      setActionError(detail?.message || (typeof detail === 'string' ? detail : null) || 'Failed to update pin status');
    } finally {
      setIsTogglingPin(false);
    }
  };

  const handleDeleteThread = async () => {
    if (!discussion) return;
    if (!window.confirm(`Delete "${discussion.title}"? This action cannot be undone.`)) return;
    try {
      setIsDeletingThread(true);
      setActionError(null);
      await discussionsService.deleteDiscussion(discussion.id);
      navigate('/workspace/discussions');
    } catch (err) {
      const detail = err?.response?.data?.detail;
      setActionError(detail?.message || (typeof detail === 'string' ? detail : null) || 'Failed to delete discussion');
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
      setComments((prev) => [...prev, newComment]);
      setReplyText('');
      setReplyAttachmentIds([]);
      setAttachmentPickerKey((k) => k + 1);
    } catch (err) {
      const detail = err?.response?.data?.detail;
      setReplyError(detail?.message || (typeof detail === 'string' ? detail : null) || 'Failed to post reply');
    } finally {
      setIsPostingReply(false);
    }
  };

  const handleSaveCommentEdit = async (commentId) => {
    if (!editingCommentText.trim()) return;
    try {
      setIsSavingComment(true);
      setReplyError(null);
      const updated = await discussionsService.updateComment(id, commentId, {
        content: editingCommentText.trim(),
      });
      setComments((prev) => prev.map((c) => (c.id === commentId ? updated : c)));
      setEditingCommentId(null);
      setEditingCommentText('');
    } catch (err) {
      const detail = err?.response?.data?.detail;
      setReplyError(detail?.message || (typeof detail === 'string' ? detail : null) || 'Failed to update reply');
    } finally {
      setIsSavingComment(false);
    }
  };

  const handleDeleteComment = async (commentId) => {
    if (!window.confirm('Delete this reply?')) return;
    try {
      setReplyError(null);
      await discussionsService.deleteComment(id, commentId);
      setComments((prev) => prev.filter((c) => c.id !== commentId));
    } catch (err) {
      const detail = err?.response?.data?.detail;
      setReplyError(detail?.message || (typeof detail === 'string' ? detail : null) || 'Failed to delete reply');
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
        <h2 className="font-headline-md text-headline-md text-text-primary mt-2">Thread Not Found</h2>
        <p className="font-body-md text-body-md text-text-secondary mt-1">{error || 'Unable to retrieve this discussion'}</p>
        <button
          onClick={() => navigate('/workspace/discussions')}
          className="mt-4 px-4 py-2 bg-btn-primary text-on-primary rounded-lg font-label-md"
        >
          Return to Discussions
        </button>
      </div>
    );
  }

  const author = discussion.author;
  const authorName = author?.full_name || author?.display_name || 'Unknown User';
  const canEditOrDelete = canModifyDiscussion(discussion, user);

  return (
    <div className="w-full flex flex-col gap-space-lg">
      {/* Top Banner / Back Link */}
      <div className="flex flex-col md:flex-row md:items-end justify-between gap-space-md">
        <div>
          <div className="flex items-center gap-2 mb-1">
            <span className="px-2 py-0.5 rounded-full bg-primary-fixed text-primary font-label-sm text-label-sm tracking-wide uppercase">
              Discussion Thread
            </span>
            {orgName && (
              <>
                <span className="w-1.5 h-1.5 rounded-full bg-text-muted" />
                <span className="font-label-sm text-label-sm text-text-secondary">{orgName}</span>
              </>
            )}
          </div>
          <h1 className="font-headline-xl text-headline-xl text-text-primary tracking-tight">
            Team Discussions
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
        <div className="px-4 py-2.5 bg-red-50 border border-red-200 text-red-700 text-sm rounded-xl flex items-center justify-between">
          <span>{actionError}</span>
          <button type="button" onClick={() => setActionError(null)} className="text-red-500 hover:text-red-700">
            <span className="material-symbols-outlined text-base">close</span>
          </button>
        </div>
      )}

      {/* Main Discussion Thread Container */}
      <article id="discussion-thread-top" className="bg-surface-card rounded-2xl shadow-sm border border-border-subtle p-space-lg flex flex-col gap-space-md">
        {/* Breadcrumbs & Metadata Bar */}
        <div className="flex flex-wrap items-center justify-between gap-space-sm border-b border-border-subtle pb-space-sm">
          <div className="flex items-center gap-1.5 font-body-sm text-body-sm text-text-muted">
            <Link to="/workspace/discussions" className="hover:text-primary transition-colors">
              Discussions
            </Link>
            <span className="material-symbols-outlined text-[14px]">chevron_right</span>
            <span>{formatCategoryLabel(discussion.category)}</span>
            <span className="material-symbols-outlined text-[14px]">chevron_right</span>
            <span className="text-text-secondary truncate max-w-[240px]">{discussion.title}</span>
          </div>
          <div className="flex items-center gap-2">
            {discussion.is_pinned && (
              <span className="px-2.5 py-1 rounded-full bg-severity-critical/15 text-severity-critical font-label-sm text-label-sm flex items-center gap-1 font-semibold">
                <span className="material-symbols-outlined text-[14px]">push_pin</span>
                <span>Pinned</span>
              </span>
            )}
            {canPin && (
              <button
                type="button"
                onClick={handleTogglePin}
                disabled={isTogglingPin}
                className="px-2.5 py-1 rounded-lg border border-border-subtle hover:bg-canvas-lavender text-text-secondary font-label-sm text-label-sm flex items-center gap-1 transition-colors disabled:opacity-50"
              >
                <span className="material-symbols-outlined text-[15px]">
                  {discussion.is_pinned ? 'keep_off' : 'push_pin'}
                </span>
                <span>{discussion.is_pinned ? 'Unpin' : 'Pin'}</span>
              </button>
            )}
            {canEditOrDelete && (
              <>
                <button
                  type="button"
                  onClick={() => setIsEditModalOpen(true)}
                  className="px-2.5 py-1 rounded-lg border border-border-subtle hover:bg-canvas-lavender text-text-secondary font-label-sm text-label-sm flex items-center gap-1 transition-colors"
                >
                  <span className="material-symbols-outlined text-[15px]">edit</span>
                  <span>Edit</span>
                </button>
                <button
                  type="button"
                  onClick={handleDeleteThread}
                  disabled={isDeletingThread}
                  className="px-2.5 py-1 rounded-lg border border-red-200 hover:bg-red-50 text-severity-blocker font-label-sm text-label-sm flex items-center gap-1 transition-colors disabled:opacity-50"
                >
                  <span className="material-symbols-outlined text-[15px]">delete</span>
                  <span>{isDeletingThread ? 'Deleting...' : 'Delete'}</span>
                </button>
              </>
            )}
          </div>
        </div>

        {/* Original Post Hero Section */}
        <div className="flex flex-col gap-space-md">
          {/* Post Author Header */}
          <div className="flex items-start justify-between gap-space-md">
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
                  <span className="font-headline-sm text-headline-sm text-text-primary">{authorName}</span>
                  {author?.title && (
                    <span className="px-2 py-0.5 rounded bg-surface-container text-primary font-label-sm text-label-sm font-medium">
                      {author.title}
                    </span>
                  )}
                </div>
                <div className="flex items-center gap-2 mt-0.5 text-text-muted font-body-sm text-body-sm">
                  <RelativeDate date={discussion.created_at} prefix="Posted " />
                </div>
              </div>
            </div>
            {discussion.visibility && (
              <div className="hidden sm:flex items-center gap-1.5 px-3 py-1 rounded-lg bg-canvas-lavender text-text-secondary font-label-sm text-label-sm">
                <span className="material-symbols-outlined text-[16px] text-primary">public</span>
                <span>{discussion.visibility}</span>
              </div>
            )}
          </div>

          {/* Thread Title */}
          <h2 className="font-headline-lg text-headline-lg text-text-primary leading-tight">
            {discussion.title}
          </h2>

          {/* Thread Body Text */}
          <div className="text-text-secondary font-body-md text-body-md space-y-3 leading-relaxed whitespace-pre-wrap">
            {discussion.content}
          </div>

          {/* Real Discussion Topic Attachments */}
          {discussion.attachments && discussion.attachments.length > 0 && (
            <div className="pt-2">
              <h4 className="font-label-sm text-label-sm text-text-secondary uppercase tracking-wider mb-1">
                Attachments ({discussion.attachments.length})
              </h4>
              <DiscussionAttachmentList
                attachments={discussion.attachments}
                discussionId={discussion.id}
              />
            </div>
          )}

          {/* Reactions Bar (same set & persisted per user as list view) */}
          <div className="flex flex-col gap-2 pt-2 border-t border-border-subtle">
            <div className="flex items-center gap-1.5 flex-wrap">
              {DISCUSSION_REACTIONS.map((emoji) => {
                const isReacted = userReactions.includes(emoji);
                const count = reactionCounts[emoji] || 0;
                return (
                  <button
                    key={emoji}
                    type="button"
                    onClick={() => handleToggleReaction(emoji)}
                    aria-pressed={isReacted}
                    className={`px-2.5 py-1 rounded-full font-label-sm text-label-sm flex items-center gap-1 transition-colors ${
                      isReacted
                        ? 'bg-surface-container text-primary ring-1 ring-primary/40 font-semibold'
                        : 'bg-canvas-main hover:bg-surface-container text-text-primary'
                    }`}
                  >
                    <span>{emoji}</span>
                    <span className={isReacted ? 'font-semibold text-primary' : 'font-semibold text-text-secondary'}>
                      {count}
                    </span>
                  </button>
                );
              })}
            </div>
            {reactionError && (
              <p className="text-xs text-red-600">{reactionError}</p>
            )}
          </div>
        </div>

        <div className="h-px bg-border-subtle my-2" />

        {/* Replies Section Header */}
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2">
            <h3 className="font-headline-sm text-headline-sm text-text-primary">Discussion Replies</h3>
            <span className="px-2 py-0.5 rounded-full bg-surface-container text-primary font-label-sm text-label-sm font-semibold">
              {comments.length}
            </span>
          </div>
          <div className="flex items-center gap-2">
            <span className="font-body-sm text-body-sm text-text-muted hidden sm:inline">Sort:</span>
            <span className="px-3 py-1.5 bg-canvas-lavender rounded-lg font-label-md text-label-md text-text-primary">
              Chronological • Oldest First
            </span>
          </div>
        </div>

        {/* Replies List (Loading, Error, Empty, Loaded States) */}
        <div className="space-y-space-md">
          {commentsLoading ? (
            <div className="py-8 flex items-center justify-center gap-2 text-text-muted font-body-md">
              <span className="w-4 h-4 border-2 border-btn-primary border-t-transparent rounded-full animate-spin" />
              <span>Loading replies...</span>
            </div>
          ) : commentsError ? (
            <div className="p-6 rounded-xl bg-red-50/70 border border-red-200 text-center">
              <p className="font-body-md text-red-700">{commentsError}</p>
              <button
                type="button"
                onClick={loadComments}
                className="mt-3 px-4 py-1.5 bg-btn-primary hover:bg-primary-hover text-on-primary rounded-lg font-label-sm text-label-sm"
              >
                Retry
              </button>
            </div>
          ) : comments.length === 0 ? (
            <div className="py-8 text-center text-text-muted font-body-md">
              <span className="material-symbols-outlined text-[32px] text-text-muted mb-1 block">forum</span>
              No replies yet. Start the conversation below.
            </div>
          ) : (
            comments.map((comment) => {
              const commentAuthor = comment.author;
              const commentAuthorName =
                commentAuthor?.full_name || commentAuthor?.display_name || 'Unknown User';
              const canManageComment = canModifyComment(comment, user);
              const isEditingThis = editingCommentId === comment.id;

              return (
                <div
                  key={comment.id}
                  id={`comment-${comment.id}`}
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
                        {commentAuthor?.title && (
                          <span className="px-2 py-0.2 rounded bg-surface-container text-primary font-label-sm text-label-sm">
                            {commentAuthor.title}
                          </span>
                        )}
                        <span className="text-text-muted text-label-sm">•</span>
                        <RelativeDate
                          date={comment.created_at}
                          className="font-body-sm text-body-sm text-text-muted"
                        />
                      </div>
                      {canManageComment && !isEditingThis && (
                        <div className="flex items-center gap-1 shrink-0">
                          <button
                            type="button"
                            onClick={() => {
                              setEditingCommentId(comment.id);
                              setEditingCommentText(comment.content || '');
                            }}
                            title="Edit reply"
                            className="p-1 rounded text-text-muted hover:text-btn-primary hover:bg-surface-card transition-colors"
                          >
                            <span className="material-symbols-outlined text-[16px]">edit</span>
                          </button>
                          <button
                            type="button"
                            onClick={() => handleDeleteComment(comment.id)}
                            title="Delete reply"
                            className="p-1 rounded text-text-muted hover:text-severity-blocker hover:bg-red-50 transition-colors"
                          >
                            <span className="material-symbols-outlined text-[16px]">delete</span>
                          </button>
                        </div>
                      )}
                    </div>

                    {isEditingThis ? (
                      <div className="mt-2 flex flex-col gap-2">
                        <textarea
                          value={editingCommentText}
                          onChange={(e) => setEditingCommentText(e.target.value)}
                          rows={2}
                          className="w-full p-2.5 bg-surface-card border border-border-subtle rounded-lg font-body-md text-body-md text-text-primary focus:outline-none resize-none"
                        />
                        <div className="flex items-center gap-2 justify-end">
                          <button
                            type="button"
                            onClick={() => {
                              setEditingCommentId(null);
                              setEditingCommentText('');
                            }}
                            className="px-3 py-1 rounded-lg text-text-secondary hover:bg-surface-card font-label-sm text-label-sm"
                          >
                            Cancel
                          </button>
                          <button
                            type="button"
                            disabled={isSavingComment || !editingCommentText.trim()}
                            onClick={() => handleSaveCommentEdit(comment.id)}
                            className="px-3 py-1 rounded-lg bg-btn-primary text-on-primary font-label-sm text-label-sm disabled:opacity-50"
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
            })
          )}
        </div>

        {/* Reply Composer */}
        <form onSubmit={handlePostReply} className="mt-4 pt-4 border-t border-border-subtle flex flex-col gap-3">
          <label className="font-label-sm text-label-sm text-text-secondary uppercase tracking-wider">
            Add Your Reply
          </label>
          <textarea
            value={replyText}
            onChange={(e) => setReplyText(e.target.value)}
            rows={3}
            placeholder="Share insights, feedback, or follow-up questions..."
            className="w-full p-3.5 bg-canvas-main border border-border-subtle rounded-xl font-body-md text-body-md text-text-primary placeholder:text-text-muted focus:outline-none focus:bg-surface-card resize-none"
          />

          {/* Reusable Attachment Component for Replies */}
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
              <button type="button" onClick={() => setReplyError(null)} className="text-red-500 hover:text-red-700">
                <span className="material-symbols-outlined text-sm">close</span>
              </button>
            </div>
          )}
          <div className="flex items-center justify-between pt-1">
            <span className="font-body-sm text-body-sm text-text-muted">
              Click Post Reply to send to thread
            </span>
            <button
              type="submit"
              disabled={isPostingReply || isUploadingReplyAttachments || (!replyText.trim() && replyAttachmentIds.length === 0)}
              className="px-5 py-2 bg-btn-primary hover:bg-primary-hover text-on-primary rounded-lg font-label-md text-label-md flex items-center gap-1.5 transition-all shadow-sm disabled:opacity-50 cursor-pointer disabled:cursor-not-allowed"
            >
              <span className="material-symbols-outlined text-[18px]">
                {isPostingReply ? 'progress_activity' : 'send'}
              </span>
              <span>{isPostingReply ? 'Posting...' : isUploadingReplyAttachments ? 'Uploading files...' : 'Post Reply'}</span>
            </button>
          </div>
        </form>
      </article>

      <CreateDiscussionModal
        isOpen={isEditModalOpen}
        onClose={() => setIsEditModalOpen(false)}
        initialDiscussion={discussion}
        onDiscussionUpdated={(updated) => setDiscussion(updated)}
      />
    </div>
  );
};

export default DiscussionThreadPage;
