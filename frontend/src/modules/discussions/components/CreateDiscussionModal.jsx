import React, { useState, useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import { discussionsService } from '../../../services/discussionsService';
import { projectsService, getApiErrorMessage } from '../../../services/api';
import { lockScroll, unlockScroll } from '../../../utils/scrollLock';
import DiscussionAttachmentPicker from './DiscussionAttachmentPicker';
import DiscussionAttachmentList from './DiscussionAttachmentList';

const TYPE_OPTIONS = [
  {
    key: 'announcement',
    label: 'Announcement',
    icon: 'campaign',
    iconClass: 'text-severity-critical',
    hint: 'Broadcast high-priority notices and updates to authorized members.',
  },
  {
    key: 'general',
    label: 'General',
    icon: 'forum',
    iconClass: 'text-primary',
    hint: 'General ideation, team updates, and asynchronous feedback.',
  },
  {
    key: 'question',
    label: 'Question',
    icon: 'help',
    iconClass: 'text-status-open',
    hint: 'Pose technical questions and crowdsource solutions from the team.',
  },
  {
    key: 'rfc',
    label: 'RFC',
    icon: 'architecture',
    iconClass: 'text-btn-primary',
    hint: 'Share technical proposals, system designs, and architectural reviews.',
  },
];

export const CreateDiscussionModal = ({
  isOpen,
  onClose,
  onDiscussionCreated,
  discussionToEdit = null,
}) => {
  const triggerRef = useRef(null);
  const modalRef = useRef(null);
  const isEditing = Boolean(discussionToEdit?.id);

  const [discussionType, setDiscussionType] = useState('general');
  const [projects, setProjects] = useState([]);
  const [selectedProjectId, setSelectedProjectId] = useState('');
  const [title, setTitle] = useState('');
  const [content, setContent] = useState('');
  const [isPinned, setIsPinned] = useState(false);
  const [sendNotification, setSendNotification] = useState(true);
  const [existingAttachments, setExistingAttachments] = useState([]);
  const [attachmentIds, setAttachmentIds] = useState([]);
  const [pickerKey, setPickerKey] = useState(0);
  const [isUploadingAttachments, setIsUploadingAttachments] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [error, setError] = useState(null);

  // Initialize form state when modal opens or edit target changes
  useEffect(() => {
    if (!isOpen) return;
    setError(null);
    if (discussionToEdit) {
      const cat = String(discussionToEdit.category || 'general').toLowerCase();
      setDiscussionType(cat === 'discussion' ? 'general' : cat);
      setSelectedProjectId(discussionToEdit.project_id || '');
      setTitle(discussionToEdit.title || '');
      setContent(discussionToEdit.content || '');
      setIsPinned(Boolean(discussionToEdit.is_pinned));
      setExistingAttachments(Array.isArray(discussionToEdit.attachments) ? discussionToEdit.attachments : []);
      setAttachmentIds([]);
      setPickerKey((k) => k + 1);
    } else {
      setDiscussionType('general');
      setTitle('');
      setContent('');
      setIsPinned(false);
      setSendNotification(true);
      setExistingAttachments([]);
      setAttachmentIds([]);
      setPickerKey((k) => k + 1);
    }
  }, [isOpen, discussionToEdit]);

  // Load real accessible projects for target audience / project selection
  useEffect(() => {
    if (!isOpen || isEditing) return undefined;
    let mounted = true;
    projectsService
      .getProjects()
      .then((list) => {
        if (!mounted) return;
        const valid = Array.isArray(list) ? list : [];
        setProjects(valid);
        if (valid.length > 0) {
          const defaultProj =
            valid.find((p) => (p.visibility || 'organization').toLowerCase() !== 'restricted') ||
            valid[0];
          setSelectedProjectId(defaultProj.id);
        } else {
          setSelectedProjectId('');
        }
      })
      .catch(() => {
        if (mounted) setProjects([]);
      });
    return () => {
      mounted = false;
    };
  }, [isOpen, isEditing]);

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

  const handleSubmit = async (e) => {
    e.preventDefault();
    if (!title.trim()) {
      setError('Please provide a discussion title.');
      return;
    }
    if (!content.trim()) {
      setError('Please provide discussion message content.');
      return;
    }

    try {
      setIsSubmitting(true);
      setError(null);

      let result;
      if (isEditing) {
        result = await discussionsService.updateDiscussion(discussionToEdit.id, {
          title: title.trim(),
          content: content.trim(),
          category: discussionType,
          is_pinned: isPinned,
        });
        window.dispatchEvent(new CustomEvent('discussion-updated', { detail: result }));
      } else {
        const payload = {
          title: title.trim(),
          content: content.trim(),
          category: discussionType,
          is_pinned: isPinned,
          send_notification: sendNotification,
          attachment_ids: attachmentIds.length > 0 ? attachmentIds : undefined,
        };
        result = await discussionsService.createDiscussion(payload, selectedProjectId || null);
        window.dispatchEvent(new CustomEvent('discussion-created', { detail: result }));
      }

      if (onDiscussionCreated) {
        onDiscussionCreated(result);
      }
      onClose?.();
    } catch (err) {
      setError(getApiErrorMessage(err, isEditing ? 'Failed to update discussion' : 'Failed to create discussion'));
    } finally {
      setIsSubmitting(false);
    }
  };

  const activeTypeMeta = TYPE_OPTIONS.find((t) => t.key === discussionType) || TYPE_OPTIONS[1];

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
                  ? 'Update discussion title, category, message, or pin status'
                  : 'Broadcast announcements, architecture RFCs, or questions to your workspace'}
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
          {/* Segmented Type Selector */}
          <div className="flex flex-col gap-1.5">
            <label className="font-label-sm text-label-sm text-text-secondary uppercase tracking-wider">
              Discussion Category
            </label>
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-1.5 p-1 bg-canvas-lavender rounded-xl">
              {TYPE_OPTIONS.map((opt) => (
                <button
                  key={opt.key}
                  type="button"
                  onClick={() => setDiscussionType(opt.key)}
                  className={`flex items-center justify-center gap-1.5 py-2 px-2.5 rounded-lg font-label-md text-label-md transition-all ${
                    discussionType === opt.key
                      ? 'bg-surface-card text-btn-primary shadow-sm font-semibold'
                      : 'text-text-secondary hover:text-text-primary'
                  }`}
                >
                  <span className={`material-symbols-outlined text-[18px] ${opt.iconClass}`}>
                    {opt.icon}
                  </span>
                  <span className="truncate">{opt.label}</span>
                </button>
              ))}
            </div>
            <p className="font-body-sm text-body-sm text-text-muted text-[11px] px-1">
              {activeTypeMeta.hint}
            </p>
          </div>

          {/* Real Target Project & Visibility Scope Selector */}
          {!isEditing && (
            <div className="flex flex-col gap-1.5">
              <label className="font-label-sm text-label-sm text-text-secondary uppercase tracking-wider">
                Target Project &amp; Audience Visibility
              </label>
              <div className="relative">
                {projects.length > 0 ? (
                  <>
                    <select
                      value={selectedProjectId}
                      onChange={(e) => setSelectedProjectId(e.target.value)}
                      className="w-full h-10 px-3.5 bg-canvas-main border border-border-subtle rounded-lg text-text-primary font-label-md text-label-md appearance-none focus:outline-none focus:ring-2 focus:ring-btn-primary/20"
                    >
                      {projects.map((proj) => (
                        <option key={proj.id} value={proj.id}>
                          {(proj.visibility || '').toLowerCase() === 'restricted'
                            ? `${proj.name} — Project Members Only`
                            : `${proj.name} — Entire Workspace`}
                        </option>
                      ))}
                    </select>
                    <span className="material-symbols-outlined absolute right-3 top-2.5 text-text-muted pointer-events-none text-[18px]">
                      expand_more
                    </span>
                  </>
                ) : (
                  <div className="px-3.5 py-2.5 rounded-lg bg-canvas-main border border-border-subtle text-text-muted text-xs">
                    No accessible projects found in this organization. Create a project first to post discussions.
                  </div>
                )}
              </div>
            </div>
          )}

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
              placeholder="e.g. RFC: Implementing WebSocket Health Heartbeats"
              maxLength={120}
              className="w-full h-11 px-3.5 bg-surface-card border border-border-subtle rounded-lg font-label-lg text-label-lg text-text-primary focus:outline-none focus:ring-2 focus:ring-btn-primary/20 placeholder:text-text-muted shadow-sm transition-all"
            />
          </div>

          {/* Message Editor Container */}
          <div className="flex flex-col gap-1">
            <label className="font-label-sm text-label-sm text-text-secondary uppercase tracking-wider">
              Message &amp; Details <span className="text-severity-blocker">*</span>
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
                <button
                  type="button"
                  onClick={() => setContent((prev) => prev + ' #topic')}
                  className="p-1.5 rounded hover:bg-surface-card text-text-secondary hover:text-text-primary transition-colors"
                  title="Add Hashtag Topic"
                >
                  <span className="material-symbols-outlined text-[18px]">tag</span>
                </button>
              </div>
              <textarea
                value={content}
                onChange={(e) => setContent(e.target.value)}
                rows={5}
                placeholder="Share context, details, questions, and optional #hashtags for topic filtering..."
                className="w-full p-3.5 bg-surface-card font-body-md text-body-md text-text-primary placeholder:text-text-muted focus:outline-none resize-none"
              />
            </div>
          </div>

          {/* Existing attachments (in edit mode) */}
          {isEditing && existingAttachments.length > 0 && (
            <div className="space-y-1">
              <span className="font-label-sm text-label-sm text-text-secondary uppercase tracking-wider block">
                Existing Attachments
              </span>
              <DiscussionAttachmentList
                attachments={existingAttachments}
                discussionId={discussionToEdit.id}
                canDelete={true}
                onAttachmentDeleted={(deletedId) =>
                  setExistingAttachments((prev) => prev.filter((a) => a.id !== deletedId))
                }
              />
            </div>
          )}

          {/* Attachments Section */}
          <div className="space-y-1">
            <span className="font-label-sm text-label-sm text-text-secondary uppercase tracking-wider block mb-1">
              {isEditing ? 'Add Attachments' : 'Attached Files'}
            </span>
            <DiscussionAttachmentPicker
              key={pickerKey}
              discussionId={isEditing ? discussionToEdit.id : 'new'}
              onAttachmentIdsChange={setAttachmentIds}
              onUploadingChange={setIsUploadingAttachments}
              maxFiles={5}
            />
          </div>

          {/* Options */}
          <div className="p-3.5 bg-canvas-lavender/40 rounded-xl space-y-2.5 border border-border-subtle">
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
                  Pin this discussion to Pinned Notices
                </span>
              </div>
            </label>
            {!isEditing && (
              <label className="flex items-center gap-3 cursor-pointer select-none">
                <input
                  type="checkbox"
                  checked={sendNotification}
                  onChange={(e) => setSendNotification(e.target.checked)}
                  className="w-4 h-4 rounded text-btn-primary focus:ring-btn-primary"
                />
                <div className="flex items-center gap-1.5">
                  <span className="material-symbols-outlined text-[18px] text-text-secondary">
                    notifications_active
                  </span>
                  <span className="font-label-md text-label-md text-text-primary">
                    Send in-app notification to authorized members
                  </span>
                </div>
              </label>
            )}
          </div>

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
              disabled={isSubmitting || isUploadingAttachments || (!isEditing && projects.length === 0)}
              className="px-5 py-2 rounded-lg bg-btn-primary hover:bg-primary-hover text-on-primary font-label-md text-label-md shadow-md flex items-center gap-1.5 transition-all disabled:opacity-50 cursor-pointer disabled:cursor-not-allowed"
            >
              <span className="material-symbols-outlined text-[18px]">
                {isSubmitting ? 'progress_activity' : 'send'}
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
