import React, { useState, useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import { discussionsService } from '../../../services/discussionsService';
import { useAuth } from '../../../context/AuthContext';
import { lockScroll, unlockScroll } from '../../../utils/scrollLock';
import DiscussionAttachmentPicker from './DiscussionAttachmentPicker';
import { DISCUSSION_CATEGORIES, isOrgAdminOrOwner } from '../constants';

export const CreateDiscussionModal = ({
  isOpen,
  onClose,
  onDiscussionCreated,
  initialDiscussion = null,
  onDiscussionUpdated,
}) => {
  const { user } = useAuth();
  const canPin = isOrgAdminOrOwner(user);
  const isEditing = Boolean(initialDiscussion?.id);

  const triggerRef = useRef(null);
  const modalRef = useRef(null);
  const [category, setCategory] = useState('general');
  const [title, setTitle] = useState('');
  const [content, setContent] = useState('');
  const [isPinned, setIsPinned] = useState(false);
  const [attachmentIds, setAttachmentIds] = useState([]);
  const [isUploadingAttachments, setIsUploadingAttachments] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [error, setError] = useState(null);

  useEffect(() => {
    if (isOpen) {
      setTitle(initialDiscussion?.title || '');
      setContent(initialDiscussion?.content || '');
      const initialCat = (initialDiscussion?.category || 'general').toLowerCase();
      setCategory(
        DISCUSSION_CATEGORIES.some((c) => c.value === initialCat) ? initialCat : 'general'
      );
      setIsPinned(Boolean(initialDiscussion?.is_pinned));
      setAttachmentIds([]);
      setError(null);
    }
  }, [isOpen, initialDiscussion]);

  // Focus management & body scroll lock
  useEffect(() => {
    if (isOpen) {
      triggerRef.current = document.activeElement;
      lockScroll();

      const timer = setTimeout(() => {
        modalRef.current?.querySelector('input, textarea, select')?.focus();
      }, 50);

      return () => {
        clearTimeout(timer);
        unlockScroll();
        if (triggerRef.current && typeof triggerRef.current.focus === 'function') {
          triggerRef.current.focus();
        }
      };
    }
  }, [isOpen]);

  // Esc key listener
  useEffect(() => {
    if (!isOpen) return;
    const handleKeyDown = (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose?.();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isOpen, onClose]);

  if (!isOpen || typeof document === 'undefined') return null;

  const selectedCategoryMeta =
    DISCUSSION_CATEGORIES.find((c) => c.value === category) || DISCUSSION_CATEGORIES[0];

  const handleSubmit = async (e) => {
    e.preventDefault();
    if (!title.trim()) {
      setError('Please provide a discussion title.');
      return;
    }
    if (!content.trim()) {
      setError('Please provide specification or message content.');
      return;
    }

    try {
      setIsSubmitting(true);
      setError(null);

      if (isEditing) {
        const updatePayload = {
          title: title.trim(),
          content: content.trim(),
          category,
          ...(canPin ? { is_pinned: isPinned } : {}),
        };
        const updated = await discussionsService.updateDiscussion(initialDiscussion.id, updatePayload);
        onDiscussionUpdated?.(updated);
      } else {
        const createPayload = {
          title: title.trim(),
          content: content.trim(),
          category,
          is_pinned: canPin ? isPinned : false,
          attachment_ids: attachmentIds.length > 0 ? attachmentIds : undefined,
        };
        const created = await discussionsService.createDiscussion(createPayload);
        onDiscussionCreated?.(created);
      }
      onClose?.();
    } catch (err) {
      const detail = err?.response?.data?.detail;
      setError(detail?.message || (typeof detail === 'string' ? detail : null) || 'Failed to save discussion');
    } finally {
      setIsSubmitting(false);
    }
  };

  const modalContent = (
    <div
      role="dialog"
      aria-modal="true"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose?.();
      }}
      className="fixed inset-0 z-50 flex items-center justify-center p-2 sm:p-4 bg-slate-900/40 backdrop-blur-xs overflow-y-auto"
    >
      <div
        ref={modalRef}
        className="relative bg-surface-card w-full max-w-2xl rounded-2xl shadow-2xl border border-border-subtle overflow-hidden my-auto max-h-[92vh] overflow-y-auto animate-in fade-in zoom-in-95 duration-200"
      >
        {/* Modal Top Accent Banner */}
        <div className="h-1.5 bg-gradient-to-r from-btn-primary via-primary-light to-secondary-container" />

        {/* Header */}
        <div className="p-4 sm:p-space-lg flex items-start justify-between pb-space-md border-b border-border-subtle">
          <div className="flex items-center gap-space-sm">
            <div className="w-10 h-10 rounded-xl bg-surface-container flex items-center justify-center text-primary">
              <span className="material-symbols-outlined text-[22px]">forum</span>
            </div>
            <div>
              <h2 className="font-headline-md text-headline-md text-text-primary">
                {isEditing ? 'Edit Discussion' : 'Create Discussion'}
              </h2>
              <p className="font-body-sm text-body-sm text-text-secondary mt-0.5">
                {isEditing
                  ? 'Update discussion details, category, or content'
                  : 'Share updates, architectural RFCs, or questions with your organization'}
              </p>
            </div>
          </div>
          <button
            onClick={onClose}
            className="w-8 h-8 rounded-lg text-text-muted hover:text-text-primary hover:bg-canvas-lavender flex items-center justify-center transition-colors"
            title="Close dialog"
            type="button"
          >
            <span className="material-symbols-outlined text-[20px]">close</span>
          </button>
        </div>

        {error && (
          <div className="mx-space-lg mt-space-md p-3 rounded-lg bg-error-container text-on-error-container text-body-sm flex items-center gap-2">
            <span className="material-symbols-outlined text-[18px]">error</span>
            <span>{error}</span>
          </div>
        )}

        <form onSubmit={handleSubmit} className="px-space-lg space-y-space-md py-space-md">
          {/* Segmented Category Selector */}
          <div className="flex flex-col gap-1.5">
            <label className="font-label-sm text-label-sm text-text-secondary uppercase tracking-wider">
              Category
            </label>
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-1.5 p-1 bg-canvas-lavender rounded-xl">
              {DISCUSSION_CATEGORIES.map((cat) => (
                <button
                  key={cat.value}
                  type="button"
                  onClick={() => setCategory(cat.value)}
                  className={`flex items-center justify-center gap-1.5 py-2 px-2.5 rounded-lg font-label-md text-label-md transition-all ${
                    category === cat.value
                      ? 'bg-surface-card text-btn-primary shadow-sm font-semibold'
                      : 'text-text-secondary hover:text-text-primary'
                  }`}
                >
                  <span className="material-symbols-outlined text-[18px]">{cat.icon}</span>
                  <span className="truncate">{cat.label}</span>
                </button>
              ))}
            </div>
            <p className="font-body-sm text-body-sm text-text-muted text-[11px] px-1">
              {selectedCategoryMeta.description}
            </p>
          </div>

          {/* Title Field */}
          <div className="flex flex-col gap-1.5">
            <div className="flex justify-between items-center">
              <label className="font-label-sm text-label-sm text-text-secondary uppercase tracking-wider">
                Discussion Title <span className="text-severity-blocker">*</span>
              </label>
              <span className="font-body-sm text-body-sm text-text-muted">{title.length} / 120</span>
            </div>
            <input
              type="text"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="e.g. RFC: Service Architecture Notes #infrastructure"
              maxLength={120}
              className="w-full h-11 px-3.5 bg-surface-card border border-border-subtle rounded-lg font-label-lg text-label-lg text-text-primary focus:outline-none focus:ring-2 focus:ring-btn-primary/20 placeholder:text-text-muted shadow-sm transition-all"
            />
          </div>

          {/* Editor Container */}
          <div className="flex flex-col gap-1">
            <label className="font-label-sm text-label-sm text-text-secondary uppercase tracking-wider">
              Message <span className="text-severity-blocker">*</span>
            </label>
            <div className="rounded-xl overflow-hidden border border-border-subtle bg-surface-card shadow-sm">
              {/* Formatting Toolbar */}
              <div className="flex items-center flex-wrap gap-0.5 p-1.5 bg-canvas-lavender/60 border-b border-border-subtle">
                <button
                  type="button"
                  onClick={() => setContent((prev) => prev + '**bold text**')}
                  className="p-1.5 rounded hover:bg-surface-card text-text-secondary hover:text-text-primary transition-colors"
                  title="Bold"
                >
                  <span className="material-symbols-outlined text-[18px]">format_bold</span>
                </button>
                <button
                  type="button"
                  onClick={() => setContent((prev) => prev + '*italic text*')}
                  className="p-1.5 rounded hover:bg-surface-card text-text-secondary hover:text-text-primary transition-colors"
                  title="Italic"
                >
                  <span className="material-symbols-outlined text-[18px]">format_italic</span>
                </button>
                <button
                  type="button"
                  onClick={() => setContent((prev) => prev + '`inline code`')}
                  className="p-1.5 rounded hover:bg-surface-card text-text-secondary hover:text-text-primary transition-colors"
                  title="Inline Code"
                >
                  <span className="material-symbols-outlined text-[18px]">code</span>
                </button>
                <span className="w-px h-4 bg-border-subtle mx-1" />
                <button
                  type="button"
                  onClick={() => setContent((prev) => prev + '\n- List item')}
                  className="p-1.5 rounded hover:bg-surface-card text-text-secondary hover:text-text-primary transition-colors"
                  title="Bullet List"
                >
                  <span className="material-symbols-outlined text-[18px]">format_list_bulleted</span>
                </button>
                <button
                  type="button"
                  onClick={() => setContent((prev) => prev + '\n```\n// code block\n```\n')}
                  className="p-1.5 rounded hover:bg-surface-card text-text-secondary hover:text-text-primary transition-colors"
                  title="Code Block"
                >
                  <span className="material-symbols-outlined text-[18px]">integration_instructions</span>
                </button>
              </div>
              <textarea
                value={content}
                onChange={(e) => setContent(e.target.value)}
                rows={5}
                placeholder="Write your update, proposal, or question. Use #tags to categorize topics."
                className="w-full p-3.5 bg-surface-card font-body-md text-body-md text-text-primary placeholder:text-text-muted focus:outline-none resize-none"
              />
            </div>
          </div>

          {/* Attachments Section (creation only) */}
          {!isEditing && (
            <div className="space-y-1">
              <span className="font-label-sm text-label-sm text-text-secondary uppercase tracking-wider block mb-1">
                Attachments
              </span>
              <DiscussionAttachmentPicker
                discussionId="new"
                onAttachmentIdsChange={setAttachmentIds}
                onUploadingChange={setIsUploadingAttachments}
                maxFiles={5}
              />
            </div>
          )}

          {/* Admin Pin Option (owner/admin only) */}
          {canPin && (
            <div className="p-3.5 bg-canvas-lavender/40 rounded-xl border border-border-subtle">
              <label className="flex items-center gap-3 cursor-pointer select-none">
                <input
                  type="checkbox"
                  checked={isPinned}
                  onChange={(e) => setIsPinned(e.target.checked)}
                  className="w-4 h-4 rounded text-btn-primary focus:ring-btn-primary"
                />
                <div className="flex items-center gap-1.5">
                  <span className="material-symbols-outlined text-[18px] text-severity-critical">push_pin</span>
                  <span className="font-label-md text-label-md text-text-primary">
                    Pin this discussion to the top of the feed
                  </span>
                </div>
              </label>
            </div>
          )}

          {/* Footer Actions */}
          <div className="pt-space-sm flex items-center justify-end gap-space-sm border-t border-border-subtle">
            <button
              type="button"
              onClick={onClose}
              className="px-4 py-2 rounded-lg font-label-md text-label-md text-text-secondary hover:text-text-primary hover:bg-canvas-lavender transition-all"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={isSubmitting || isUploadingAttachments}
              className="px-5 py-2 rounded-lg bg-btn-primary hover:bg-primary-hover text-on-primary font-label-md text-label-md shadow-md flex items-center gap-1.5 transition-all disabled:opacity-50 cursor-pointer disabled:cursor-not-allowed"
            >
              <span className="material-symbols-outlined text-[18px]">
                {isSubmitting ? 'progress_activity' : isEditing ? 'save' : 'send'}
              </span>
              <span>
                {isSubmitting
                  ? isEditing
                    ? 'Saving...'
                    : 'Publishing...'
                  : isUploadingAttachments
                  ? 'Uploading files...'
                  : isEditing
                  ? 'Save Changes'
                  : 'Publish Discussion'}
              </span>
            </button>
          </div>
        </form>
      </div>
    </div>
  );

  return createPortal(modalContent, document.body);
};

export default CreateDiscussionModal;
