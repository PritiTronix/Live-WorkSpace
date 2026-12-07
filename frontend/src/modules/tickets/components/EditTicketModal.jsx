import React, { useState, useEffect, useRef, useMemo, useContext } from 'react';
import { Modal } from '../../../components/common/Modal';
import { AuthContext } from '../../../context/AuthContext';
import { authService } from '../../../services/api';
import { ticketsService } from '../../../services/ticketsService';
import { resolveApiUrl } from '../../../utils/apiUrl';
import RelatedTaskSelect from './RelatedTaskSelect';
import {
  canUserEditTicket,
  canUserGovernTicket,
  getUserRoleInTicketOrg,
} from '../utils/ticketPermissions';
import {
  extractApiErrorMessage,
  fetchEligibleTicketMembers,
  formatAttachmentBytes,
  localDatetimeInputToIso,
  toLocalDatetimeInputValue,
} from '../utils/ticketModalHelpers';

const MAX_TITLE_LEN = 120;
const MAX_UPLOAD_BYTES = 10 * 1024 * 1024; // Matches backend ATTACHMENT_MAX_FILE_SIZE_BYTES (10 MB)

/**
 * Screen 66A: Edit Ticket Modal (Prompt 42)
 * Matches Stitch Screen 42 design while preserving unchanged values, RBAC, and SLA integrity.
 */
export const EditTicketModal = ({ isOpen, onClose, ticket, onUpdated }) => {
  const authContext = useContext(AuthContext);
  const currentUser = authContext?.user || authService.getCurrentUserSync();
  const currentUserId = currentUser?.id || currentUser?.sub;

  const [resolvedTicket, setResolvedTicket] = useState(ticket || null);
  const [initialValues, setInitialValues] = useState(null);
  const [formData, setFormData] = useState({
    title: '',
    description: '',
    task_id: '',
    assignee_id: '',
    deadline: '',
  });
  const [members, setMembers] = useState([]);
  const [loadingOptions, setLoadingOptions] = useState(false);
  const [attachments, setAttachments] = useState([]);
  const [uploading, setUploading] = useState(false);
  const [deletingAttachmentId, setDeletingAttachmentId] = useState(null);
  const [submitting, setSubmitting] = useState(false);
  const [copiedRef, setCopiedRef] = useState(false);
  const [error, setError] = useState(null);

  const submittingRef = useRef(false);
  const descriptionRef = useRef(null);

  const activeTicket = resolvedTicket || ticket;
  const ticketId = ticket?.id;

  useEffect(() => {
    if (!isOpen || !ticket) return;

    let cancelled = false;
    submittingRef.current = false;
    setSubmitting(false);
    setError(null);
    setCopiedRef(false);

    const hydrateForm = (t) => {
      const nextInitial = {
        title: t.title || '',
        description: t.description || '',
        task_id: t.task_id || t.task?.id || '',
        assignee_id: t.assignee_id || '',
        deadline: toLocalDatetimeInputValue(t.deadline),
      };
      setResolvedTicket(t);
      setInitialValues(nextInitial);
      setFormData(nextInitial);
      setAttachments(Array.isArray(t.attachments) ? t.attachments : []);
    };

    hydrateForm(ticket);
    setLoadingOptions(true);

    Promise.allSettled([
      ticketsService.getTicket(ticket.id),
      fetchEligibleTicketMembers(ticket, { excludeViewers: true }),
    ])
      .then(([ticketRes, membersRes]) => {
        if (cancelled) return;
        const freshTicket =
          ticketRes.status === 'fulfilled' && ticketRes.value ? ticketRes.value : ticket;
        hydrateForm(freshTicket);

        if (membersRes.status === 'fulfilled' && Array.isArray(membersRes.value)) {
          const list = [...membersRes.value];
          if (
            freshTicket.assignee &&
            freshTicket.assignee.id &&
            !list.some((m) => m.id === freshTicket.assignee.id)
          ) {
            list.unshift(freshTicket.assignee);
          }
          setMembers(list);
        } else {
          setMembers(freshTicket.assignee ? [freshTicket.assignee] : []);
        }
      })
      .finally(() => {
        if (!cancelled) setLoadingOptions(false);
      });

    return () => {
      cancelled = true;
    };
  }, [isOpen, ticketId]);

  const canEdit = useMemo(
    () => canUserEditTicket(currentUser, activeTicket),
    [currentUser, activeTicket]
  );
  const canGovern = useMemo(
    () => canUserGovernTicket(currentUser, activeTicket),
    [currentUser, activeTicket]
  );
  const currentStatus = String(activeTicket?.status || 'open').toLowerCase();
  const canEditAssignee = canEdit && canGovern && currentStatus === 'open';
  const callerOrgRole = getUserRoleInTicketOrg(currentUser, activeTicket);
  const isOrgAdminOrOwner = callerOrgRole === 'owner' || callerOrgRole === 'admin';

  // Compute exact changed fields so unchanged values (especially deadline & assignee) are never touched
  const changedFields = useMemo(() => {
    if (!initialValues) return {};
    const diff = {};
    if (formData.title.trim() !== initialValues.title.trim()) {
      diff.title = formData.title.trim();
    }
    if ((formData.description || '') !== (initialValues.description || '')) {
      diff.description = formData.description;
    }
    if ((formData.task_id || '') !== (initialValues.task_id || '')) {
      diff.task_id = formData.task_id || null;
    }
    if (canEditAssignee && (formData.assignee_id || '') !== (initialValues.assignee_id || '')) {
      diff.assignee_id = formData.assignee_id || null;
    }
    if ((formData.deadline || '') !== (initialValues.deadline || '')) {
      diff.deadline = formData.deadline ? localDatetimeInputToIso(formData.deadline) : null;
    }
    return diff;
  }, [formData, initialValues, canEditAssignee]);

  const modifiedCount = Object.keys(changedFields).length;
  const hasUnsavedChanges = modifiedCount > 0;

  const insertMarkdown = (prefix, suffix = prefix, placeholder = 'text') => {
    const el = descriptionRef.current;
    const current = formData.description || '';
    if (!el) {
      setFormData((prev) => ({ ...prev, description: `${current}${prefix}${placeholder}${suffix}` }));
      return;
    }
    const start = el.selectionStart ?? current.length;
    const end = el.selectionEnd ?? current.length;
    const selected = current.slice(start, end) || placeholder;
    const updated = `${current.slice(0, start)}${prefix}${selected}${suffix}${current.slice(end)}`;
    setFormData((prev) => ({ ...prev, description: updated }));
    setTimeout(() => {
      el.focus();
      el.setSelectionRange(start + prefix.length, start + prefix.length + selected.length);
    }, 0);
  };

  const handleCopyTicketNumber = async () => {
    if (!activeTicket?.ticket_number || !navigator?.clipboard) return;
    try {
      await navigator.clipboard.writeText(activeTicket.ticket_number);
      setCopiedRef(true);
      setTimeout(() => setCopiedRef(false), 1800);
    } catch {
      // Ignore clipboard denial
    }
  };

  const handleFileUpload = async (e) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file || !activeTicket || uploading) return;
    if (file.size > MAX_UPLOAD_BYTES) {
      setError('File exceeds the 10 MB maximum upload limit.');
      return;
    }
    setUploading(true);
    setError(null);
    try {
      const res = await ticketsService.addAttachment(activeTicket.id, file);
      setAttachments((prev) => [...prev, res]);
    } catch (err) {
      setError(extractApiErrorMessage(err, 'Failed to upload attachment.'));
    } finally {
      setUploading(false);
    }
  };

  const handleDeleteAttachment = async (attId) => {
    if (!activeTicket || deletingAttachmentId) return;
    setDeletingAttachmentId(attId);
    setError(null);
    try {
      await ticketsService.deleteAttachment(activeTicket.id, attId);
      setAttachments((prev) => prev.filter((a) => a.id !== attId));
    } catch (err) {
      setError(extractApiErrorMessage(err, 'Failed to delete attachment.'));
    } finally {
      setDeletingAttachmentId(null);
    }
  };

  const handleSubmit = async (e) => {
    if (e) e.preventDefault();
    if (submittingRef.current || submitting || !activeTicket) return;

    if (!canEdit) {
      setError('You do not have permission to edit this ticket.');
      return;
    }

    const trimmedTitle = formData.title.trim();
    if (!trimmedTitle) {
      setError('Issue Title is required.');
      return;
    }
    if (trimmedTitle.length > MAX_TITLE_LEN) {
      setError(`Issue Title cannot exceed ${MAX_TITLE_LEN} characters.`);
      return;
    }
    if (formData.deadline && !localDatetimeInputToIso(formData.deadline)) {
      setError('Expected Resolution Deadline is invalid.');
      return;
    }
    if (modifiedCount === 0) {
      onClose?.();
      return;
    }

    submittingRef.current = true;
    setSubmitting(true);
    setError(null);

    try {
      const updated = await ticketsService.updateTicket(activeTicket.id, changedFields);
      onUpdated?.(updated);
      onClose?.();
    } catch (err) {
      setError(extractApiErrorMessage(err, 'Failed to save changes.'));
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
    }
  };

  if (!isOpen || !activeTicket) return null;

  const formattedLoggedDate = activeTicket.created_at
    ? new Date(activeTicket.created_at).toLocaleString('en-US', {
        month: 'short',
        day: 'numeric',
        year: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
      })
    : 'Not recorded';

  const reporterName =
    activeTicket.reporter?.full_name ||
    activeTicket.reporter?.display_name ||
    activeTicket.reporter?.email ||
    'System';

  return (
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      title="Edit Ticket"
      subtitle="Update ticket metadata and assignment. Status and severity require dedicated governance workflows."
      icon="edit_note"
      size="xl"
      hasUnsavedChanges={hasUnsavedChanges}
      footer={
        <div className="flex items-center justify-between w-full gap-3">
          <span className="font-body-sm text-body-sm text-text-muted">
            All edits are logged in the ticket audit ledger
          </span>
          <div className="flex items-center gap-space-sm">
            <button
              type="button"
              onClick={onClose}
              disabled={submitting}
              className="h-10 px-space-md bg-surface-card hover:bg-canvas-main text-text-primary font-label-md text-label-md rounded-lg border border-border-subtle shadow-sm transition-colors disabled:opacity-50"
            >
              Cancel
            </button>
            <button
              type="button"
              onClick={handleSubmit}
              disabled={submitting || !canEdit || modifiedCount === 0 || !formData.title.trim()}
              className="h-10 px-space-lg bg-btn-primary hover:bg-primary-hover text-on-primary font-label-md text-label-md rounded-lg shadow-sm transition-colors flex items-center gap-2 disabled:opacity-50 disabled:cursor-not-allowed"
            >
              <span className="material-symbols-outlined text-base">
                {submitting ? 'sync' : 'check'}
              </span>
              <span>{submitting ? 'Saving...' : 'Save Changes'}</span>
            </button>
          </div>
        </div>
      }
    >
      <div className="space-y-space-lg">
        {/* Audit Context Strip */}
        <div className="px-space-md py-space-sm bg-canvas-lavender rounded-lg flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-space-xs text-primary font-label-sm text-label-sm">
            <span className="material-symbols-outlined text-base">
              {loadingOptions ? 'sync' : 'cloud_sync'}
            </span>
            <span>
              {loadingOptions ? 'Loading authorized ticket options...' : 'Live Workspace Synchronization'}
            </span>
          </div>
          {hasUnsavedChanges ? (
            <span className="px-2.5 py-0.5 rounded-full bg-surface-card text-severity-critical font-label-sm text-label-sm shadow-sm flex items-center gap-1.5 font-semibold">
              <span className="w-1.5 h-1.5 rounded-full bg-severity-critical" />
              {modifiedCount} unsaved {modifiedCount === 1 ? 'modification' : 'modifications'}
            </span>
          ) : (
            <span className="px-2.5 py-0.5 rounded-full bg-surface-card text-text-secondary font-label-sm text-label-sm shadow-sm font-mono">
              {activeTicket.ticket_number}
            </span>
          )}
        </div>

        {!canEdit && (
          <div
            role="alert"
            className="p-3 rounded-lg bg-error-container text-on-error-container font-body-sm text-body-sm flex items-center gap-2"
          >
            <span className="material-symbols-outlined text-base">lock</span>
            <span>Read-only access: your role cannot edit tickets in this project.</span>
          </div>
        )}

        {error && (
          <div
            role="alert"
            aria-live="polite"
            className="p-3 rounded-lg bg-error-container text-on-error-container font-body-sm text-body-sm flex items-center gap-2"
          >
            <span className="material-symbols-outlined text-base shrink-0">error</span>
            <span>{error}</span>
          </div>
        )}

        {/* Ticket Metadata Pill Grid */}
        <div className="grid grid-cols-1 md:grid-cols-3 gap-space-sm p-space-sm bg-canvas-lavender rounded-lg">
          <div className="p-space-sm bg-surface-card rounded-lg shadow-sm flex flex-col justify-between">
            <span className="font-label-sm text-label-sm text-text-muted uppercase">Ticket Identifier</span>
            <div className="flex items-center justify-between mt-1">
              <span className="font-label-md text-label-md text-text-primary font-mono font-semibold">
                {activeTicket.ticket_number}
              </span>
              <button
                type="button"
                onClick={handleCopyTicketNumber}
                className="text-text-muted hover:text-primary transition-colors flex items-center gap-1 text-xs"
                title="Copy Ticket Reference"
              >
                <span className="material-symbols-outlined text-sm">
                  {copiedRef ? 'check' : 'content_copy'}
                </span>
              </button>
            </div>
          </div>

          <div className="p-space-sm bg-surface-card rounded-lg shadow-sm flex flex-col justify-between">
            <span className="font-label-sm text-label-sm text-text-muted uppercase">Reported By</span>
            <div className="flex items-center gap-2 mt-1">
              <div className="w-5 h-5 rounded-full bg-secondary-container text-on-secondary-container flex items-center justify-center text-[10px] font-bold shrink-0">
                {reporterName.slice(0, 2).toUpperCase()}
              </div>
              <span className="font-label-md text-label-md text-text-primary truncate">
                {reporterName}
              </span>
              <span className="material-symbols-outlined text-xs text-text-muted ml-auto" title="Reporter is locked">
                lock
              </span>
            </div>
          </div>

          <div className="p-space-sm bg-surface-card rounded-lg shadow-sm flex flex-col justify-between">
            <span className="font-label-sm text-label-sm text-text-muted uppercase">Logged Timestamp</span>
            <div className="flex items-center justify-between mt-1 gap-2">
              <span className="font-body-sm text-body-sm text-text-secondary truncate">
                {formattedLoggedDate}
              </span>
              <span className="material-symbols-outlined text-xs text-text-muted shrink-0">schedule</span>
            </div>
          </div>
        </div>

        {/* Audit Integrity Notice */}
        <div className="p-space-md rounded-lg bg-surface-container flex items-start gap-space-sm">
          <span className="material-symbols-outlined text-primary text-xl mt-0.5 shrink-0">policy</span>
          <div className="space-y-0.5">
            <p className="font-label-sm text-label-sm text-text-primary font-semibold">
              Audit Integrity Requirement
            </p>
            <p className="font-body-sm text-body-sm text-text-secondary leading-relaxed">
              Status and Severity changes must be performed via dedicated audit workflows to preserve SLA contractual logging.
            </p>
          </div>
        </div>

        <form onSubmit={handleSubmit} className="space-y-space-md">
          {/* Issue Title */}
          <div className="space-y-1.5">
            <div className="flex items-center justify-between font-label-md text-label-md text-text-primary">
              <label htmlFor="edit-ticket-title">
                Issue Title <span className="text-severity-blocker">*</span>
              </label>
              <span className="text-text-muted font-body-sm text-body-sm font-mono">
                {formData.title.length}/{MAX_TITLE_LEN}
              </span>
            </div>
            <input
              id="edit-ticket-title"
              type="text"
              maxLength={MAX_TITLE_LEN}
              disabled={!canEdit}
              value={formData.title}
              onChange={(e) => setFormData((prev) => ({ ...prev, title: e.target.value }))}
              className="w-full h-10 px-space-md bg-canvas-lavender hover:bg-surface-card focus:bg-surface-card rounded-lg border border-border-subtle font-body-md text-body-md text-text-primary outline-none focus:ring-2 focus:ring-primary-light transition-all shadow-sm disabled:opacity-60"
              placeholder="Enter clear, actionable summary of the issue..."
              required
            />
          </div>

          {/* Description & Technical Trace */}
          <div className="space-y-1.5">
            <label htmlFor="edit-ticket-description" className="font-label-md text-label-md text-text-primary">
              Description &amp; Technical Trace
            </label>
            <div className="rounded-lg bg-surface-card shadow-sm border border-border-subtle overflow-hidden">
              <div className="px-space-md py-1.5 bg-canvas-lavender flex items-center justify-between border-b border-border-subtle">
                <div className="flex items-center gap-1 text-text-secondary">
                  <button
                    type="button"
                    disabled={!canEdit}
                    onClick={() => insertMarkdown('**', '**', 'bold text')}
                    className="w-7 h-7 rounded hover:bg-surface-card flex items-center justify-center disabled:opacity-40"
                    title="Bold"
                  >
                    <span className="material-symbols-outlined text-sm">format_bold</span>
                  </button>
                  <button
                    type="button"
                    disabled={!canEdit}
                    onClick={() => insertMarkdown('*', '*', 'italic text')}
                    className="w-7 h-7 rounded hover:bg-surface-card flex items-center justify-center disabled:opacity-40"
                    title="Italic"
                  >
                    <span className="material-symbols-outlined text-sm">format_italic</span>
                  </button>
                  <button
                    type="button"
                    disabled={!canEdit}
                    onClick={() => insertMarkdown('`', '`', 'code')}
                    className="w-7 h-7 rounded hover:bg-surface-card flex items-center justify-center disabled:opacity-40"
                    title="Inline code"
                  >
                    <span className="material-symbols-outlined text-sm">code</span>
                  </button>
                  <button
                    type="button"
                    disabled={!canEdit}
                    onClick={() => insertMarkdown('\n- ', '', 'list item')}
                    className="w-7 h-7 rounded hover:bg-surface-card flex items-center justify-center disabled:opacity-40"
                    title="Bullet list"
                  >
                    <span className="material-symbols-outlined text-sm">format_list_bulleted</span>
                  </button>
                  <button
                    type="button"
                    disabled={!canEdit}
                    onClick={() => insertMarkdown('[', '](https://)', 'link text')}
                    className="w-7 h-7 rounded hover:bg-surface-card flex items-center justify-center disabled:opacity-40"
                    title="Link"
                  >
                    <span className="material-symbols-outlined text-sm">link</span>
                  </button>
                </div>
                <span className="font-label-sm text-label-sm text-text-muted">Markdown Supported</span>
              </div>
              <textarea
                ref={descriptionRef}
                id="edit-ticket-description"
                disabled={!canEdit}
                value={formData.description}
                onChange={(e) => setFormData((prev) => ({ ...prev, description: e.target.value }))}
                className="w-full h-28 p-space-md bg-surface-card font-body-md text-body-md text-text-primary outline-none resize-y leading-relaxed disabled:opacity-60"
                placeholder="Detailed reproduction steps, observed logs, and architecture impact..."
              />
            </div>
          </div>

          {/* Target Project (Locked) & Assigned Personnel */}
          <div className="grid grid-cols-1 md:grid-cols-2 gap-space-md">
            <div className="space-y-1.5">
              <div className="flex items-center justify-between">
                <label className="font-label-md text-label-md text-text-primary">Target Project</label>
                <span className="font-label-sm text-label-sm text-text-muted flex items-center gap-1">
                  <span className="material-symbols-outlined text-xs">lock</span> Bound to SLA &amp; RBAC
                </span>
              </div>
              <div className="w-full h-10 px-space-md bg-canvas-lavender/80 rounded-lg border border-border-subtle flex items-center justify-between font-body-md text-body-md text-text-secondary">
                <div className="flex items-center gap-2 truncate">
                  <span className="w-2.5 h-2.5 rounded-full bg-status-wip shrink-0" />
                  <span className="truncate font-medium text-text-primary">
                    {activeTicket.project?.name || activeTicket.project?.title || 'Project'}
                  </span>
                </div>
                {activeTicket.project?.key && (
                  <span className="px-1.5 py-0.5 rounded bg-primary-fixed text-primary font-mono text-xs font-bold shrink-0">
                    {activeTicket.project.key}
                  </span>
                )}
              </div>
            </div>

            <div className="space-y-1.5">
              <div className="flex items-center justify-between">
                <label htmlFor="edit-ticket-assignee" className="font-label-md text-label-md text-text-primary">
                  Assigned Personnel
                </label>
                {!canEditAssignee && (
                  <span className="font-label-sm text-label-sm text-text-muted">
                    {currentStatus !== 'open' ? 'Use Reassign / Pass modal' : 'Governance restricted'}
                  </span>
                )}
              </div>
              <select
                id="edit-ticket-assignee"
                value={formData.assignee_id}
                onChange={(e) => setFormData((prev) => ({ ...prev, assignee_id: e.target.value }))}
                disabled={!canEditAssignee || loadingOptions}
                className="w-full h-10 px-space-md bg-canvas-lavender hover:bg-surface-card rounded-lg border border-border-subtle font-body-md text-body-md text-text-primary shadow-sm outline-none cursor-pointer disabled:opacity-60 disabled:cursor-not-allowed"
              >
                <option value="">Unassigned</option>
                {members.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.full_name || m.display_name || m.email} ({m.title || m.role || 'Member'})
                  </option>
                ))}
              </select>
            </div>
          </div>

          {/* Related Task */}
          <div className="space-y-1.5">
            <label className="font-label-md text-label-md text-text-primary">Related Task</label>
            <RelatedTaskSelect
              projectId={activeTicket.project_id}
              selectedTaskId={formData.task_id}
              disabled={!canEdit}
              onChange={(newId) => setFormData((prev) => ({ ...prev, task_id: newId }))}
            />
          </div>

          {/* Expected Resolution Deadline */}
          <div className="space-y-1.5">
            <div className="flex items-center justify-between">
              <label htmlFor="edit-ticket-deadline" className="font-label-md text-label-md text-text-primary">
                Expected Resolution Deadline
              </label>
              <span className="font-label-sm text-label-sm text-severity-critical flex items-center gap-1">
                <span className="material-symbols-outlined text-sm">warning</span> Recalibrates SLA targets
              </span>
            </div>
            <input
              id="edit-ticket-deadline"
              type="datetime-local"
              disabled={!canEdit}
              value={formData.deadline}
              onChange={(e) => setFormData((prev) => ({ ...prev, deadline: e.target.value }))}
              className="w-full h-10 px-space-md bg-canvas-lavender rounded-lg border border-border-subtle font-body-md text-body-md text-text-primary shadow-sm outline-none focus:ring-2 focus:ring-primary-light disabled:opacity-60"
            />
          </div>

          {/* Attachments & Traces */}
          <div className="space-y-2">
            <label className="font-label-md text-label-md text-text-primary">
              Attachments &amp; Traces ({attachments.length} {attachments.length === 1 ? 'File' : 'Files'})
            </label>

            {attachments.length > 0 && (
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-space-sm">
                {attachments.map((att) => {
                  const canDeleteAtt =
                    canEdit &&
                    (isOrgAdminOrOwner ||
                      (currentUserId && att.uploader_id && att.uploader_id === currentUserId));
                  const attName = att.original_name || att.name || att.filename || 'Attachment';

                  return (
                    <div
                      key={att.id}
                      className="p-space-sm rounded-lg bg-canvas-lavender flex items-center justify-between shadow-sm gap-2"
                    >
                      <div className="flex items-center gap-2 min-w-0">
                        <div className="w-7 h-7 rounded bg-surface-card text-primary flex items-center justify-center shrink-0">
                          <span className="material-symbols-outlined text-sm">attach_file</span>
                        </div>
                        <div className="truncate">
                          <p className="font-label-sm text-label-sm text-text-primary truncate">
                            {attName}
                          </p>
                          <p className="font-body-sm text-body-sm text-text-muted">
                            {formatAttachmentBytes(att.size_bytes)}
                          </p>
                        </div>
                      </div>
                      <div className="flex items-center gap-1 shrink-0">
                        <a
                          href={resolveApiUrl(ticketsService.getAttachmentDownloadUrl(activeTicket.id, att.id))}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="p-1.5 text-text-muted hover:text-primary transition-colors"
                          title="Download Attachment"
                          download={attName}
                        >
                          <span className="material-symbols-outlined text-base">download</span>
                        </a>
                        {canDeleteAtt && (
                          <button
                            type="button"
                            disabled={deletingAttachmentId === att.id}
                            onClick={() => handleDeleteAttachment(att.id)}
                            className="p-1.5 text-text-muted hover:text-severity-blocker transition-colors disabled:opacity-40"
                            title="Remove attachment"
                          >
                            <span className="material-symbols-outlined text-base">
                              {deletingAttachmentId === att.id ? 'sync' : 'delete'}
                            </span>
                          </button>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}

            {canEdit && (
              <label className="h-16 rounded-lg bg-surface-card hover:bg-canvas-lavender transition-colors flex items-center justify-center cursor-pointer shadow-sm border border-dashed border-border-subtle">
                <div className="flex items-center gap-2 text-text-secondary">
                  <span className="material-symbols-outlined text-lg text-primary">cloud_upload</span>
                  <span className="font-label-sm text-label-sm">
                    {uploading ? 'Uploading artifact...' : 'Drop artifacts here or '}
                    {!uploading && <span className="text-primary font-semibold">browse files</span>}{' '}
                    {!uploading && '(Max 10MB)'}
                  </span>
                </div>
                <input type="file" className="hidden" onChange={handleFileUpload} disabled={uploading} />
              </label>
            )}
          </div>
        </form>
      </div>
    </Modal>
  );
};

export default EditTicketModal;
