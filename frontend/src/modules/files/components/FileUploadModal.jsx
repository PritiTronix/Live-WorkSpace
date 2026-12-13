import React, { useState, useEffect, useRef } from 'react';

const EMPTY_PROJECTS = Object.freeze([]);
import { createPortal } from 'react-dom';
import { filesService } from '../../../services/filesService';
import { projectsService } from '../../../services/projectsService';
import { lockScroll, unlockScroll } from '../../../utils/scrollLock';
import { getApiErrorMessage } from '../../../services/api';
import {
  formatBytes,
  validateExternalLinkUrl,
  validateSelectedFile,
} from '../../projects/utils/fileHelpers';

export const FileUploadModal = ({
  isOpen,
  onClose,
  onFileUploaded,
  projects = EMPTY_PROJECTS,
  defaultProjectId = '',
  lockProject = false,
  initialMode = 'upload', // 'upload' | 'link'
}) => {
  const triggerRef = useRef(null);
  const modalRef = useRef(null);
  const wasOpenRef = useRef(false);
  const loadedProjectsForOpenRef = useRef(false);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  const [mode, setMode] = useState(initialMode);
  const [queue, setQueue] = useState([]);
  const [selectedProject, setSelectedProject] = useState(defaultProjectId || '');
  const [relatedTicket, setRelatedTicket] = useState('');
  const [fileTypeOverride, setFileTypeOverride] = useState('auto');
  const [isPinned, setIsPinned] = useState(false);
  const [isDraggingOver, setIsDraggingOver] = useState(false);

  // External link fields
  const [linkTitle, setLinkTitle] = useState('');
  const [linkUrl, setLinkUrl] = useState('');
  const [linkType, setLinkType] = useState('document');

  const [isUploading, setIsUploading] = useState(false);
  const [error, setError] = useState(null);
  const [loadedProjects, setLoadedProjects] = useState([]);

  const hasProvidedProjects = Array.isArray(projects) && projects.length > 0;

  useEffect(() => {
    if (!isOpen) {
      if (!wasOpenRef.current) {
        return undefined;
      }
      wasOpenRef.current = false;
      loadedProjectsForOpenRef.current = false;
      setQueue([]);
      setRelatedTicket('');
      setFileTypeOverride('auto');
      setIsPinned(false);
      setIsDraggingOver(false);
      setLinkTitle('');
      setLinkUrl('');
      setLinkType('document');
      setError(null);
      return undefined;
    }

    let cancelled = false;
    if (!wasOpenRef.current) {
      wasOpenRef.current = true;
      setMode(initialMode || 'upload');
      setSelectedProject(defaultProjectId || '');
      setError(null);
    }

    if (!hasProvidedProjects && !loadedProjectsForOpenRef.current) {
      loadedProjectsForOpenRef.current = true;
      projectsService
        .getProjects()
        .then((data) => {
          if (cancelled) return;
          const list = Array.isArray(data) ? data : data?.items || [];
          setLoadedProjects(list);
        })
        .catch(() => {
          if (!cancelled) {
            setLoadedProjects([]);
          }
        });
    }

    return () => {
      cancelled = true;
    };
  }, [isOpen, hasProvidedProjects, defaultProjectId, initialMode]);

  const effectiveProjects = hasProvidedProjects ? projects : loadedProjects;
  const activeProjectId = lockProject ? defaultProjectId : selectedProject;

  useEffect(() => {
    if (isOpen) {
      triggerRef.current = document.activeElement;
      lockScroll();
      const timer = setTimeout(() => {
        modalRef.current?.querySelector('button, input, select, textarea')?.focus();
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

  useEffect(() => {
    if (!isOpen) return;
    const handleKeyDown = (e) => {
      if (e.key === 'Escape' && !isUploading) {
        e.preventDefault();
        onCloseRef.current?.();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isOpen, isUploading]);

  if (!isOpen || typeof document === 'undefined') return null;

  const enqueueFiles = (fileList) => {
    const files = Array.from(fileList || []);
    if (!files.length) return;

    const validated = [];
    const errors = [];
    for (const f of files) {
      const check = validateSelectedFile(f);
      if (!check.valid) {
        errors.push(check.error);
        continue;
      }
      validated.push({
        id: `${f.name}-${f.size}-${Date.now()}-${Math.random()}`,
        file: f,
        name: f.name,
        size: formatBytes(f.size),
        rawSize: f.size,
        progress: 0,
        status: 'queued', // queued | uploading | done | error
      });
    }

    if (errors.length > 0) {
      setError(errors[0]);
    } else {
      setError(null);
    }

    if (validated.length > 0) {
      setQueue((prev) => [...prev, ...validated]);
    }
  };

  const handleFileSelection = (e) => {
    enqueueFiles(e.target.files);
    e.target.value = '';
  };

  const handleDrop = (e) => {
    e.preventDefault();
    setIsDraggingOver(false);
    enqueueFiles(e.dataTransfer?.files);
  };

  const removeQueueItem = (idx) => {
    if (isUploading) return;
    setQueue((prev) => prev.filter((_, i) => i !== idx));
  };

  const handleUploadAll = async () => {
    if (!activeProjectId) {
      setError('Please select a project before uploading.');
      return;
    }

    if (mode === 'link') {
      if (!linkTitle.trim()) {
        setError('Please enter a name/title for the external link.');
        return;
      }
      const urlCheck = validateExternalLinkUrl(linkUrl);
      if (!urlCheck.valid) {
        setError(urlCheck.error);
        return;
      }

      try {
        setIsUploading(true);
        setError(null);
        const created = await filesService.registerExternalLink(activeProjectId, {
          name: linkTitle.trim(),
          file_type: linkType,
          size_bytes: 0,
          file_url: urlCheck.url,
          is_pinned: isPinned,
          linked_task_number: relatedTicket.trim() || null,
        });
        onFileUploaded?.(created);
        onClose();
      } catch (err) {
        setError(getApiErrorMessage(err, 'Failed to register external link'));
      } finally {
        setIsUploading(false);
      }
      return;
    }

    if (queue.length === 0) {
      setError('Please select at least one file to upload.');
      return;
    }

    try {
      setIsUploading(true);
      setError(null);

      for (let idx = 0; idx < queue.length; idx++) {
        const item = queue[idx];
        setQueue((prev) =>
          prev.map((q, i) => (i === idx ? { ...q, status: 'uploading', progress: 0 } : q))
        );

        const formData = new FormData();
        formData.append('file', item.file);
        formData.append('project_id', activeProjectId);
        if (relatedTicket.trim()) formData.append('linked_task_number', relatedTicket.trim());
        if (fileTypeOverride !== 'auto') formData.append('file_type', fileTypeOverride);
        formData.append('is_pinned', isPinned ? 'true' : 'false');

        const uploaded = await filesService.uploadFile(formData, (pct) => {
          setQueue((prev) =>
            prev.map((q, i) => (i === idx ? { ...q, progress: pct } : q))
          );
        });

        setQueue((prev) =>
          prev.map((q, i) => (i === idx ? { ...q, status: 'done', progress: 100 } : q))
        );
        onFileUploaded?.(uploaded);
      }

      setQueue([]);
      onClose();
    } catch (err) {
      setError(getApiErrorMessage(err, 'File upload failed'));
    } finally {
      setIsUploading(false);
    }
  };

  const modalContent = (
    <div
      role="dialog"
      aria-modal="true"
      onClick={(e) => {
        if (e.target === e.currentTarget && !isUploading) onClose?.();
      }}
      className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-4 bg-slate-900/40 backdrop-blur-xs"
    >
      <div
        ref={modalRef}
        className="relative bg-surface-card w-full max-w-[540px] rounded-2xl shadow-2xl border border-border-subtle overflow-hidden animate-in fade-in zoom-in-95 duration-200 my-auto max-h-[90vh] flex flex-col"
      >
        {/* Header */}
        <div className="flex items-center justify-between px-4 sm:px-6 py-3.5 sm:py-4 border-b border-border-subtle bg-canvas-lavender/40 flex-shrink-0">
          <div className="flex items-center gap-2.5">
            <div className="w-8 h-8 rounded-lg bg-primary-fixed flex items-center justify-center text-primary">
              <span className="material-symbols-outlined text-xl">
                {mode === 'link' ? 'add_link' : 'cloud_upload'}
              </span>
            </div>
            <div>
              <h3 className="text-text-primary text-base font-bold font-headline-sm">
                {mode === 'link' ? 'Add External Link' : 'Upload Project Files'}
              </h3>
              <p className="text-text-secondary text-xs">
                {mode === 'link'
                  ? 'Attach a reference URL (Figma, Docs, RFC) to this project'
                  : 'Upload validated files with real-time progress tracking'}
              </p>
            </div>
          </div>
          <button
            onClick={() => !isUploading && onClose?.()}
            className="text-text-secondary hover:text-text-primary p-1 rounded-md hover:bg-surface-container transition cursor-pointer"
            type="button"
          >
            <span className="material-symbols-outlined text-xl">close</span>
          </button>
        </div>

        {/* Mode Switcher */}
        <div className="px-6 pt-4">
          <div className="grid grid-cols-2 p-1 rounded-lg bg-canvas-main border border-border-subtle">
            <button
              type="button"
              disabled={isUploading}
              onClick={() => {
                setMode('upload');
                setError(null);
              }}
              className={`py-1.5 rounded-md text-xs font-semibold flex items-center justify-center gap-1.5 transition-all cursor-pointer ${
                mode === 'upload'
                  ? 'bg-surface-card text-primary shadow-xs'
                  : 'text-text-secondary hover:text-text-primary'
              }`}
            >
              <span className="material-symbols-outlined text-sm">upload_file</span>
              <span>Upload File</span>
            </button>
            <button
              type="button"
              disabled={isUploading}
              onClick={() => {
                setMode('link');
                setError(null);
              }}
              className={`py-1.5 rounded-md text-xs font-semibold flex items-center justify-center gap-1.5 transition-all cursor-pointer ${
                mode === 'link'
                  ? 'bg-surface-card text-primary shadow-xs'
                  : 'text-text-secondary hover:text-text-primary'
              }`}
            >
              <span className="material-symbols-outlined text-sm">link</span>
              <span>External Link</span>
            </button>
          </div>
        </div>

        {/* Body */}
        <div className="p-6 space-y-5 flex-1 min-h-0 overflow-y-auto overscroll-contain">
          {error && (
            <div className="p-3 bg-red-50 border border-error/30 rounded-lg flex items-start gap-2.5 text-xs text-error">
              <span className="material-symbols-outlined text-error text-base shrink-0 mt-0.5">error</span>
              <span>{error}</span>
            </div>
          )}

          {mode === 'upload' ? (
            <>
              <label
                onDragOver={(e) => {
                  e.preventDefault();
                  setIsDraggingOver(true);
                }}
                onDragLeave={() => setIsDraggingOver(false)}
                onDrop={handleDrop}
                className={`border-2 border-dashed transition-colors rounded-xl p-6 flex flex-col items-center justify-center text-center cursor-pointer group block ${
                  isDraggingOver
                    ? 'border-btn-primary bg-primary-fixed/20'
                    : 'border-primary-light hover:border-btn-primary bg-surface-container-low/60'
                }`}
              >
                <div className="w-12 h-12 rounded-full bg-surface-card shadow-xs flex items-center justify-center text-btn-primary group-hover:scale-110 transition-transform mb-3 mx-auto">
                  <span className="material-symbols-outlined text-2xl">drive_folder_upload</span>
                </div>
                <p className="text-sm font-semibold text-text-primary">
                  Drag & drop files here, or <span className="text-btn-primary hover:underline">browse from computer</span>
                </p>
                <p className="text-[11px] text-text-secondary mt-1 max-w-sm mx-auto">
                  PDF, PNG, JPG, SVG, MD, JSON, YAML, LOG, CSV, XLSX, DOCX, PCAP, ZIP (max 50 MB)
                </p>
                <input type="file" multiple className="hidden" onChange={handleFileSelection} disabled={isUploading} />
              </label>

              {/* Upload Queue */}
              <div className="space-y-2.5">
                <div className="flex items-center justify-between">
                  <label className="text-xs font-semibold text-text-secondary uppercase tracking-wider">
                    Upload Queue ({queue.length} {queue.length === 1 ? 'file' : 'files'})
                  </label>
                  {queue.length > 0 && (
                    <span className="text-[11px] font-medium text-btn-primary">
                      {formatBytes(queue.reduce((acc, f) => acc + f.rawSize, 0))} total
                    </span>
                  )}
                </div>

                {queue.map((item, idx) => (
                  <div key={item.id} className="p-3 bg-canvas-lavender rounded-lg border border-border-subtle flex flex-col gap-2">
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-2.5 min-w-0">
                        <span className="material-symbols-outlined text-primary text-lg shrink-0">description</span>
                        <div className="min-w-0">
                          <p className="text-xs font-semibold text-text-primary truncate">{item.name}</p>
                          <p className="text-[10px] text-text-secondary">
                            {item.size} •{' '}
                            {item.status === 'uploading'
                              ? `Uploading ${item.progress}%`
                              : item.status === 'done'
                              ? 'Uploaded'
                              : 'Ready'}
                          </p>
                        </div>
                      </div>
                      <div className="flex items-center gap-1.5 shrink-0">
                        {item.status === 'done' && (
                          <span className="material-symbols-outlined text-status-resolved text-base">check_circle</span>
                        )}
                        {!isUploading && (
                          <button
                            type="button"
                            onClick={() => removeQueueItem(idx)}
                            className="text-text-muted hover:text-severity-blocker transition cursor-pointer"
                          >
                            <span className="material-symbols-outlined text-sm">close</span>
                          </button>
                        )}
                      </div>
                    </div>
                    <div className="w-full bg-surface-container-highest h-1.5 rounded-full overflow-hidden">
                      <div
                        className={`h-full rounded-full transition-all duration-150 ${
                          item.status === 'done' ? 'bg-status-resolved' : 'bg-btn-primary'
                        }`}
                        style={{ width: `${item.status === 'queued' ? 0 : item.progress}%` }}
                      />
                    </div>
                  </div>
                ))}

                {queue.length === 0 && (
                  <p className="text-xs text-text-muted text-center py-2">No files selected in queue.</p>
                )}
              </div>
            </>
          ) : (
            /* External Link Form */
            <div className="space-y-3">
              <div>
                <label className="block text-xs font-medium text-text-primary mb-1">Link Name *</label>
                <input
                  type="text"
                  value={linkTitle}
                  onChange={(e) => setLinkTitle(e.target.value)}
                  placeholder="e.g. Figma Design Tokens v2"
                  className="w-full bg-canvas-lavender border border-border-subtle text-xs rounded-lg py-2 px-3 text-text-primary placeholder:text-text-muted focus:ring-1 focus:ring-primary focus:outline-none"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-text-primary mb-1">External URL (https://) *</label>
                <input
                  type="url"
                  value={linkUrl}
                  onChange={(e) => setLinkUrl(e.target.value)}
                  placeholder="https://www.figma.com/file/..."
                  className="w-full bg-canvas-lavender border border-border-subtle text-xs rounded-lg py-2 px-3 text-text-primary placeholder:text-text-muted focus:ring-1 focus:ring-primary focus:outline-none"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-text-primary mb-1">Asset Category</label>
                <select
                  value={linkType}
                  onChange={(e) => setLinkType(e.target.value)}
                  className="w-full bg-canvas-lavender border border-border-subtle text-xs rounded-lg py-2 px-3 text-text-primary focus:ring-1 focus:ring-primary focus:outline-none"
                >
                  <option value="document">Document / Spec</option>
                  <option value="design">Design / Figma</option>
                  <option value="schema">Architecture / Schema</option>
                  <option value="media">Media / Recording</option>
                </select>
              </div>
            </div>
          )}

          {/* Metadata Association */}
          <div className="space-y-3 pt-2 border-t border-border-subtle">
            <label className="text-xs font-semibold text-text-secondary uppercase tracking-wider block">
              Metadata Association
            </label>

            {!lockProject && (
              effectiveProjects.length === 0 ? (
                <div className="p-3 bg-amber-50 border border-amber-200 rounded-lg flex items-start gap-2 text-xs text-amber-800">
                  <span className="material-symbols-outlined text-base shrink-0 mt-0.5">info</span>
                  <span>No project available in your organization yet. Please create a project first.</span>
                </div>
              ) : (
                <div>
                  <label className="block text-xs font-medium text-text-primary mb-1">Project Association</label>
                  <select
                    value={selectedProject}
                    onChange={(e) => {
                      setSelectedProject(e.target.value);
                      if (e.target.value) setError(null);
                    }}
                    className="w-full bg-canvas-lavender border border-border-subtle text-xs rounded-lg py-2 px-3 focus:ring-1 focus:ring-primary focus:outline-none"
                  >
                    <option value="">Select a project...</option>
                    {effectiveProjects.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name}
                      </option>
                    ))}
                  </select>
                </div>
              )
            )}

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              {mode === 'upload' && (
                <div>
                  <label className="block text-xs font-medium text-text-primary mb-1">Category</label>
                  <select
                    value={fileTypeOverride}
                    onChange={(e) => setFileTypeOverride(e.target.value)}
                    className="w-full bg-canvas-lavender border border-border-subtle text-xs rounded-lg py-2 px-3 text-text-primary focus:ring-1 focus:ring-primary focus:outline-none"
                  >
                    <option value="auto">Auto-detect from extension</option>
                    <option value="document">Document</option>
                    <option value="design">Design & Specs</option>
                    <option value="schema">Architecture & Schemas</option>
                    <option value="media">Media & Logs</option>
                    <option value="archive">Archive</option>
                  </select>
                </div>
              )}

              <div className={mode === 'link' ? 'sm:col-span-2' : ''}>
                <label className="block text-xs font-medium text-text-primary mb-1">
                  Linked Task / Ticket Key (Optional)
                </label>
                <input
                  type="text"
                  value={relatedTicket}
                  onChange={(e) => setRelatedTicket(e.target.value)}
                  placeholder="e.g. TASK-204 or TKT-101"
                  className="w-full bg-canvas-lavender border border-border-subtle text-xs rounded-lg py-2 px-3 text-text-primary placeholder:text-text-muted focus:ring-1 focus:ring-primary focus:outline-none"
                />
              </div>
            </div>

            <label className="flex items-center gap-2 text-xs text-text-primary cursor-pointer pt-1">
              <input
                type="checkbox"
                checked={isPinned}
                onChange={(e) => setIsPinned(e.target.checked)}
                className="w-4 h-4 rounded text-primary"
              />
              <span>Pin to Recent & Pinned Assets</span>
            </label>
          </div>
        </div>

        {/* Footer */}
        <div className="px-6 py-4 border-t border-border-subtle bg-canvas-lavender/60 flex items-center justify-end gap-3 flex-shrink-0">
          <button
            type="button"
            disabled={isUploading}
            onClick={onClose}
            className="px-4 py-2 text-xs font-semibold text-text-secondary hover:text-text-primary rounded-lg transition hover:bg-surface-container cursor-pointer disabled:opacity-50"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={handleUploadAll}
            disabled={
              isUploading ||
              !activeProjectId ||
              (mode === 'upload' ? queue.length === 0 : !linkTitle.trim() || !linkUrl.trim())
            }
            className="px-5 py-2.5 text-xs font-bold bg-btn-primary hover:bg-primary-hover text-on-primary rounded-lg transition shadow-sm flex items-center gap-1.5 disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer"
          >
            <span className="material-symbols-outlined text-sm">
              {mode === 'link' ? 'add_link' : 'file_upload'}
            </span>
            <span>
              {isUploading
                ? 'Saving...'
                : mode === 'link'
                ? 'Save External Link'
                : queue.length <= 1
                ? 'Upload File'
                : `Upload ${queue.length} Files`}
            </span>
          </button>
        </div>
      </div>
    </div>
  );

  return createPortal(modalContent, document.body);
};

export default FileUploadModal;
