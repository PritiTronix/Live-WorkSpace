import React, { useState, useEffect, useMemo, useCallback } from 'react';
import { useParams, useOutletContext } from 'react-router-dom';
import projectsService from '../../services/projectsService';
import { filesService } from '../../services/filesService';
import { authService, getApiErrorMessage } from '../../services/api';
import { canDeleteProjectFile, canWriteInProject } from '../roles-permissions/constants/roleDefinitions';
import FileUploadModal from '../files/components/FileUploadModal';
import FilePreviewDrawer from '../files/components/FilePreviewDrawer';
import ConfirmationDialog from '../design-system/components/ConfirmationDialog';
import ErrorState from '../design-system/components/ErrorState';
import {
  computeProjectStorageSummary,
  formatBytes,
  formatFileSizeLabel,
  isExternalLinkFile,
  validateSelectedFile,
} from './utils/fileHelpers';

/**
 * Screen 44: Project Files Tab
 * Visual Reference: Stitch Screen 44 (`a8ea0deb64b344d89be8cc51a2d44482`)
 * Route: `/workspace/projects/:id/files`
 */
export const ProjectFilesTab = () => {
  const { id } = useParams();
  const context = useOutletContext();
  const project = context?.project;
  const onProjectUpdated = context?.onProjectUpdated;
  const projectId = project?.id || id;

  const currentUser = authService.getCurrentUserSync();
  const canUploadFiles = canWriteInProject(currentUser, project);

  const [allProjectFiles, setAllProjectFiles] = useState([]);
  const [loading, setLoading] = useState(true);
  const [isRetrying, setIsRetrying] = useState(false);
  const [error, setError] = useState(null);

  // Filters & View
  const [activeType, setActiveType] = useState('all');
  const [sourceFilter, setSourceFilter] = useState('all'); // 'all' | 'upload' | 'external_link'
  const [search, setSearch] = useState('');
  const [sortBy, setSortBy] = useState('recent');
  const [viewMode, setViewMode] = useState('list'); // 'list' | 'grid'

  // Upload / Link Modal & Quick Drop State
  const [uploadModalOpen, setUploadModalOpen] = useState(false);
  const [uploadModalMode, setUploadModalMode] = useState('upload');
  const [isDraggingOver, setIsDraggingOver] = useState(false);
  const [quickUploadState, setQuickUploadState] = useState(null); // { name, size, progress, error }

  // Preview & Delete Confirmation State
  const [selectedFileForPreview, setSelectedFileForPreview] = useState(null);
  const [filePendingDelete, setFilePendingDelete] = useState(null);
  const [isDeleting, setIsDeleting] = useState(false);
  const [actionError, setActionError] = useState(null);

  const fetchFiles = useCallback(async ({ silent = false } = {}) => {
    if (!projectId) return;
    try {
      if (!silent) {
        setLoading(true);
        setError(null);
      }
      const data = await projectsService.getProjectFiles(projectId);
      setAllProjectFiles(Array.isArray(data) ? data : []);
    } catch (err) {
      console.error('Failed to load project files:', err);
      if (!silent) setError(err);
    } finally {
      if (!silent) {
        setLoading(false);
        setIsRetrying(false);
      }
    }
  }, [projectId]);

  useEffect(() => {
    fetchFiles();
  }, [fetchFiles]);

  // Storage summary derived strictly from persisted project files (no invented quota limit)
  const storageSummary = useMemo(
    () => computeProjectStorageSummary(allProjectFiles),
    [allProjectFiles]
  );

  // Filter & sort client-side on the authorized project dataset for instant counts & responsiveness
  const filteredFiles = useMemo(() => {
    const q = search.trim().toLowerCase();
    const list = allProjectFiles.filter((f) => {
      if (activeType !== 'all' && String(f.file_type || 'document').toLowerCase() !== activeType) {
        return false;
      }
      const isExt = isExternalLinkFile(f);
      if (sourceFilter === 'upload' && isExt) return false;
      if (sourceFilter === 'external_link' && !isExt) return false;

      if (q) {
        const hay = [
          f.name,
          f.file_type,
          f.linked_task_number,
          f.uploader?.full_name,
          f.uploader?.email,
          project?.name,
        ]
          .filter(Boolean)
          .join(' ')
          .toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    return [...list].sort((a, b) => {
      if (sortBy === 'alpha') return (a.name || '').localeCompare(b.name || '');
      if (sortBy === 'size') return (b.size_bytes || 0) - (a.size_bytes || 0);
      return new Date(b.created_at || 0) - new Date(a.created_at || 0);
    });
  }, [allProjectFiles, activeType, sourceFilter, search, sortBy, project?.name]);

  const pinnedFiles = useMemo(
    () => filteredFiles.filter((f) => f.is_pinned),
    [filteredFiles]
  );

  const fileTypeFilters = useMemo(
    () => [
      { key: 'all', label: 'All Files', count: storageSummary.totalCount },
      { key: 'document', label: 'Documents', count: storageSummary.byType.document.count },
      { key: 'design', label: 'Design & Specs', count: storageSummary.byType.design.count },
      { key: 'schema', label: 'Schemas', count: storageSummary.byType.schema.count },
      { key: 'media', label: 'Media & Logs', count: storageSummary.byType.media.count },
      { key: 'archive', label: 'Archives', count: storageSummary.byType.archive.count },
    ],
    [storageSummary]
  );

  const handleQuickUploadFiles = async (fileList) => {
    if (!canUploadFiles || !fileList?.length) return;
    const files = Array.from(fileList);
    for (const file of files) {
      const check = validateSelectedFile(file);
      if (!check.valid) {
        setQuickUploadState({ name: file.name, size: formatBytes(file.size), progress: 0, error: check.error });
        return;
      }
      try {
        setQuickUploadState({ name: file.name, size: formatBytes(file.size), progress: 0, error: null });
        const formData = new FormData();
        formData.append('file', file);
        formData.append('project_id', projectId);
        const created = await filesService.uploadFile(formData, (pct) => {
          setQuickUploadState((prev) => (prev ? { ...prev, progress: pct } : prev));
        });
        setAllProjectFiles((prev) => [created, ...prev]);
        onProjectUpdated?.();
      } catch (err) {
        setQuickUploadState({
          name: file.name,
          size: formatBytes(file.size),
          progress: 0,
          error: getApiErrorMessage(err, 'Upload failed'),
        });
        return;
      }
    }
    setTimeout(() => setQuickUploadState(null), 1500);
  };

  const handleTogglePin = async (file) => {
    if (!canUploadFiles) return;
    try {
      setActionError(null);
      const updated = await filesService.updateFile(file.id, { is_pinned: !file.is_pinned });
      setAllProjectFiles((prev) => prev.map((f) => (f.id === file.id ? updated : f)));
      if (selectedFileForPreview?.id === file.id) {
        setSelectedFileForPreview(updated);
      }
    } catch (err) {
      setActionError(getApiErrorMessage(err, 'Failed to update file pin status'));
    }
  };

  const handleConfirmDelete = async () => {
    if (!filePendingDelete) return;
    try {
      setIsDeleting(true);
      setActionError(null);
      await filesService.deleteFile(filePendingDelete.id);
      setAllProjectFiles((prev) => prev.filter((f) => f.id !== filePendingDelete.id));
      if (selectedFileForPreview?.id === filePendingDelete.id) {
        setSelectedFileForPreview(null);
      }
      setFilePendingDelete(null);
      onProjectUpdated?.();
    } catch (err) {
      setActionError(getApiErrorMessage(err, 'Failed to delete project file'));
      setFilePendingDelete(null);
    } finally {
      setIsDeleting(false);
    }
  };

  const handleDownloadOrOpen = async (file) => {
    if (isExternalLinkFile(file)) {
      window.open(file.file_url, '_blank', 'noopener,noreferrer');
      return;
    }
    try {
      setActionError(null);
      await filesService.downloadFile(file.id, file.name);
    } catch (err) {
      setActionError(getApiErrorMessage(err, 'Failed to download file'));
    }
  };

  const getFileIcon = (type, name = '', isExternal = false) => {
    if (isExternal) return { icon: 'link', color: 'text-primary', bg: 'bg-primary-fixed' };
    const ext = String(name || '').split('.').pop()?.toLowerCase();
    if (ext === 'pdf') return { icon: 'picture_as_pdf', color: 'text-severity-blocker', bg: 'bg-red-50' };
    if (['png', 'jpg', 'jpeg', 'webp', 'gif', 'svg'].includes(ext))
      return { icon: 'image', color: 'text-primary', bg: 'bg-purple-50' };
    if (type === 'schema' || ['json', 'yaml', 'yml', 'sql', 'pcap'].includes(ext))
      return { icon: 'code', color: 'text-primary', bg: 'bg-primary-fixed/50' };
    if (type === 'design') return { icon: 'draw', color: 'text-secondary', bg: 'bg-canvas-lavender' };
    if (type === 'media' || ext === 'log')
      return { icon: 'terminal', color: 'text-severity-critical', bg: 'bg-amber-50' };
    if (type === 'archive' || ['zip', 'tar', 'gz', '7z'].includes(ext))
      return { icon: 'folder_zip', color: 'text-amber-700', bg: 'bg-amber-50' };
    return { icon: 'description', color: 'text-text-secondary', bg: 'bg-canvas-lavender' };
  };

  const formatDate = (iso) => {
    if (!iso) return 'N/A';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return 'N/A';
    return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
  };

  const typeBarColors = {
    document: 'bg-status-resolved',
    design: 'bg-btn-primary',
    schema: 'bg-status-open',
    media: 'bg-severity-critical',
    archive: 'bg-amber-500',
  };

  const projectDisplayName = project?.name
    ? `${project.name}${project.key ? ` (${project.key})` : ''}`
    : projectId;

  return (
    <div className="flex flex-col gap-space-lg">
      {/* 1. Storage Utilization & Quick Drop Strip (Stitch Prompt 28) */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-space-md">
        {/* Actual Storage Breakdown Card */}
        <div className="lg:col-span-7 bg-surface-card rounded-xl p-space-lg shadow-sm border border-border-subtle/50 flex flex-col justify-between gap-4">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="flex items-center gap-3">
              <div className="w-11 h-11 rounded-xl bg-primary-fixed text-primary flex items-center justify-center shrink-0">
                <span className="material-symbols-outlined text-[24px]">folder_special</span>
              </div>
              <div>
                <div className="flex items-center gap-2">
                  <span className="font-label-sm text-label-sm text-text-muted uppercase tracking-wider">
                    Project Repository
                  </span>
                  <span className="px-2 py-0.5 rounded-full bg-canvas-lavender text-text-secondary text-[10px] font-semibold">
                    {projectDisplayName}
                  </span>
                </div>
                <h2 className="font-headline-md text-headline-md text-text-primary mt-0.5">
                  {storageSummary.totalCount} {storageSummary.totalCount === 1 ? 'Asset' : 'Assets'} ({storageSummary.totalFormatted} Used)
                </h2>
              </div>
            </div>

            <div className="flex items-center gap-2 text-xs">
              <span className="px-2.5 py-1 rounded-lg bg-status-resolved/10 text-status-resolved font-semibold">
                {storageSummary.uploadedCount} Uploaded
              </span>
              <span className="px-2.5 py-1 rounded-lg bg-primary-fixed/60 text-primary font-semibold">
                {storageSummary.externalLinkCount} External {storageSummary.externalLinkCount === 1 ? 'Link' : 'Links'}
              </span>
            </div>
          </div>

          {/* Real proportional breakdown of used storage (no invented quota limits) */}
          <div className="space-y-2">
            <div className="flex items-center justify-between text-xs text-text-secondary">
              <span className="font-semibold">Storage Distribution by Category</span>
              <span className="font-mono text-text-primary font-semibold">{storageSummary.totalFormatted}</span>
            </div>
            <div className="w-full bg-surface-container rounded-full h-2 overflow-hidden flex">
              {storageSummary.totalBytes > 0 ? (
                Object.entries(storageSummary.byType).map(([cat, info]) => {
                  const pct = (info.bytes / storageSummary.totalBytes) * 100;
                  if (pct <= 0) return null;
                  return (
                    <div
                      key={cat}
                      className={`${typeBarColors[cat] || 'bg-primary'} h-full`}
                      style={{ width: `${Math.max(2, pct)}%` }}
                      title={`${info.label}: ${formatBytes(info.bytes)}`}
                    />
                  );
                })
              ) : (
                <div className="w-0 h-full" />
              )}
            </div>
            <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] text-text-muted">
              {Object.entries(storageSummary.byType).map(([cat, info]) => (
                <span key={cat} className="inline-flex items-center gap-1.5">
                  <span className={`w-2 h-2 rounded-full ${typeBarColors[cat] || 'bg-primary'}`} />
                  <span>
                    {info.label}: {formatBytes(info.bytes)} ({info.count})
                  </span>
                </span>
              ))}
            </div>
          </div>
        </div>

        {/* Quick Drag & Drop + Active Upload Progress Card */}
        <div className="lg:col-span-5 bg-surface-card rounded-xl p-space-lg shadow-sm border border-border-subtle/50 flex flex-col justify-center">
          {canUploadFiles ? (
            <div className="flex flex-col gap-3">
              <label
                onDragOver={(e) => {
                  e.preventDefault();
                  setIsDraggingOver(true);
                }}
                onDragLeave={() => setIsDraggingOver(false)}
                onDrop={(e) => {
                  e.preventDefault();
                  setIsDraggingOver(false);
                  handleQuickUploadFiles(e.dataTransfer?.files);
                }}
                className={`border-2 border-dashed rounded-xl p-4 text-center cursor-pointer transition-colors ${
                  isDraggingOver
                    ? 'border-btn-primary bg-primary-fixed/20'
                    : 'border-border-subtle hover:border-btn-primary bg-canvas-main/60'
                }`}
              >
                <span className="material-symbols-outlined text-btn-primary text-2xl">cloud_upload</span>
                <p className="text-xs font-semibold text-text-primary mt-1">
                  Drag & drop files here, or <span className="text-btn-primary underline">browse</span>
                </p>
                <p className="text-[11px] text-text-muted mt-0.5">
                  Max 50 MB • PDF, PNG, JPG, SVG, JSON, YAML, MD, LOG, CSV, ZIP
                </p>
                <input
                  type="file"
                  multiple
                  className="hidden"
                  onChange={(e) => {
                    handleQuickUploadFiles(e.target.files);
                    e.target.value = '';
                  }}
                />
              </label>

              {quickUploadState && (
                <div className="p-2.5 rounded-lg bg-canvas-lavender border border-border-subtle text-xs space-y-1.5">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-semibold text-text-primary truncate">{quickUploadState.name}</span>
                    <span className="text-[11px] font-mono text-primary">
                      {quickUploadState.error ? 'Error' : `${quickUploadState.progress}%`}
                    </span>
                  </div>
                  {quickUploadState.error ? (
                    <p className="text-[11px] text-severity-blocker">{quickUploadState.error}</p>
                  ) : (
                    <div className="w-full bg-surface-container-highest h-1.5 rounded-full overflow-hidden">
                      <div
                        className="bg-btn-primary h-full rounded-full transition-all duration-150"
                        style={{ width: `${quickUploadState.progress}%` }}
                      />
                    </div>
                  )}
                </div>
              )}
            </div>
          ) : (
            <div className="text-center py-4">
              <span className="material-symbols-outlined text-text-muted text-2xl">lock</span>
              <p className="text-xs font-semibold text-text-primary mt-1">Read-Only File Access</p>
              <p className="text-[11px] text-text-muted mt-0.5">
                You can inspect, preview, and download authorized project files.
              </p>
            </div>
          )}
        </div>
      </div>

      {/* 2. Search, Filter Pills & Controls Toolbar */}
      <div className="flex flex-col gap-3 bg-surface-card rounded-xl p-space-md shadow-sm border border-border-subtle/50">
        <div className="flex flex-col lg:flex-row items-stretch lg:items-center justify-between gap-3">
          {/* Search */}
          <div className="relative flex-1 max-w-md">
            <span className="material-symbols-outlined absolute left-3 top-2.5 text-text-muted text-[18px]">search</span>
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search files, external links, uploader, or task key..."
              className="w-full h-9 pl-9 pr-3 rounded-lg bg-canvas-main border border-border-subtle font-body-sm text-xs text-text-primary focus:outline-none focus:ring-2 focus:ring-primary/20"
            />
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {/* Source Filter */}
            <select
              value={sourceFilter}
              onChange={(e) => setSourceFilter(e.target.value)}
              aria-label="Filter by source"
              className="h-9 px-3 rounded-lg bg-canvas-main border border-border-subtle text-xs font-medium text-text-primary focus:outline-none cursor-pointer"
            >
              <option value="all">All Sources</option>
              <option value="upload">Uploaded Files</option>
              <option value="external_link">External Links</option>
            </select>

            {/* Sort */}
            <select
              value={sortBy}
              onChange={(e) => setSortBy(e.target.value)}
              aria-label="Sort project files"
              className="h-9 px-3 rounded-lg bg-canvas-main border border-border-subtle text-xs font-medium text-text-primary focus:outline-none cursor-pointer"
            >
              <option value="recent">Sort: Recently Uploaded</option>
              <option value="alpha">Sort: Name (A-Z)</option>
              <option value="size">Sort: Size (Largest)</option>
            </select>

            {/* View Toggle */}
            <div className="flex items-center p-1 bg-canvas-main rounded-lg border border-border-subtle text-text-muted">
              <button
                type="button"
                onClick={() => setViewMode('grid')}
                className={`p-1 rounded cursor-pointer ${viewMode === 'grid' ? 'bg-surface-card text-primary shadow-xs' : 'hover:text-text-primary'}`}
                title="Grid View"
              >
                <span className="material-symbols-outlined text-[18px]">grid_view</span>
              </button>
              <button
                type="button"
                onClick={() => setViewMode('list')}
                className={`p-1 rounded cursor-pointer ${viewMode === 'list' ? 'bg-surface-card text-primary shadow-xs' : 'hover:text-text-primary'}`}
                title="Table View"
              >
                <span className="material-symbols-outlined text-[18px]">format_list_bulleted</span>
              </button>
            </div>

            {canUploadFiles && (
              <>
                <button
                  type="button"
                  onClick={() => {
                    setUploadModalMode('link');
                    setUploadModalOpen(true);
                  }}
                  className="h-9 px-3 rounded-lg bg-canvas-main hover:bg-canvas-lavender border border-border-subtle text-text-primary font-label-md text-xs flex items-center gap-1.5 transition-all whitespace-nowrap cursor-pointer"
                >
                  <span className="material-symbols-outlined text-[16px]">add_link</span>
                  <span>Add Link</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setUploadModalMode('upload');
                    setUploadModalOpen(true);
                  }}
                  className="h-9 px-3.5 rounded-lg bg-btn-primary hover:bg-primary-hover text-on-primary font-label-md text-xs flex items-center gap-1.5 shadow-sm transition-all whitespace-nowrap cursor-pointer"
                >
                  <span className="material-symbols-outlined text-[16px]">cloud_upload</span>
                  <span>Upload Files</span>
                </button>
              </>
            )}
          </div>
        </div>

        {/* Category Pills */}
        <div className="flex items-center gap-1.5 overflow-x-auto scrollbar-none pt-1">
          {fileTypeFilters.map((tf) => (
            <button
              key={tf.key}
              type="button"
              onClick={() => setActiveType(tf.key)}
              className={`px-3 py-1.5 rounded-lg font-label-md text-xs transition-all whitespace-nowrap cursor-pointer flex items-center gap-1.5 ${
                activeType === tf.key
                  ? 'bg-btn-primary text-on-primary font-bold shadow-xs'
                  : 'bg-canvas-main hover:bg-canvas-lavender text-text-secondary border border-border-subtle'
              }`}
            >
              <span>{tf.label}</span>
              <span
                className={`px-1.5 py-0.2 rounded-full text-[10px] ${
                  activeType === tf.key ? 'bg-white/20 text-white' : 'bg-surface-container text-text-muted'
                }`}
              >
                {tf.count}
              </span>
            </button>
          ))}
        </div>
      </div>

      {actionError && (
        <div className="px-4 py-2.5 bg-red-50 border border-red-200 text-red-700 text-xs rounded-xl flex items-center justify-between">
          <span>{actionError}</span>
          <button type="button" onClick={() => setActionError(null)} className="text-red-500 hover:text-red-700 cursor-pointer">
            <span className="material-symbols-outlined text-sm">close</span>
          </button>
        </div>
      )}

      {/* 3. Content Body */}
      {error ? (
        <ErrorState
          variant={error?.cause === 'network' ? 'network' : '500'}
          title="Unable to Load Project Files"
          description={getApiErrorMessage(error, 'Failed to fetch project files.')}
          onRetry={() => {
            setIsRetrying(true);
            fetchFiles();
          }}
          isRetrying={isRetrying}
        />
      ) : loading ? (
        <div className="flex items-center justify-center p-12 bg-surface-card rounded-xl border border-border-subtle">
          <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-primary" />
          <span className="ml-3 font-body-md text-text-secondary">Loading project files...</span>
        </div>
      ) : filteredFiles.length === 0 ? (
        <div className="bg-surface-card rounded-xl p-12 text-center border border-border-subtle">
          <span className="material-symbols-outlined text-[48px] text-text-muted mb-2">folder_open</span>
          <h3 className="font-headline-sm text-headline-sm text-text-primary">
            {allProjectFiles.length === 0 ? 'No files in this project yet' : 'No matching project files'}
          </h3>
          <p className="font-body-sm text-text-secondary mt-1 mb-4">
            {allProjectFiles.length === 0
              ? 'Upload technical runbooks, architecture schemas, screenshots, or attach external links.'
              : 'Adjust your search query or filters to view matching files.'}
          </p>
          {allProjectFiles.length === 0 && canUploadFiles && (
            <button
              type="button"
              onClick={() => {
                setUploadModalMode('upload');
                setUploadModalOpen(true);
              }}
              className="px-4 py-2 rounded-lg bg-btn-primary hover:bg-primary-hover text-on-primary text-xs font-bold cursor-pointer"
            >
              Upload First File
            </button>
          )}
        </div>
      ) : (
        <div className="flex flex-col gap-space-lg">
          {/* Pinned Assets */}
          {pinnedFiles.length > 0 && (
            <div className="flex flex-col gap-space-md">
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-2">
                  <span className="material-symbols-outlined text-primary text-[18px]">push_pin</span>
                  <h3 className="font-headline-sm text-headline-sm text-text-primary font-bold">
                    Recent & Pinned Assets
                  </h3>
                </div>
                <span className="font-body-sm text-xs text-text-muted">{pinnedFiles.length} pinned</span>
              </div>

              <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-space-md">
                {pinnedFiles.map((f) => {
                  const isExternal = isExternalLinkFile(f);
                  const { icon, color, bg } = getFileIcon(f.file_type, f.name, isExternal);
                  const isSelected = selectedFileForPreview?.id === f.id;

                  return (
                    <div
                      key={f.id}
                      onClick={() => setSelectedFileForPreview(f)}
                      className={`bg-surface-card p-space-md rounded-xl shadow-sm border transition-all flex flex-col justify-between gap-3 group cursor-pointer ${
                        isSelected
                          ? 'border-btn-primary ring-2 ring-btn-primary/20'
                          : 'border-border-subtle/70 hover:shadow-md'
                      }`}
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div className="flex items-center gap-2.5 min-w-0">
                          <div className={`w-10 h-10 rounded-lg ${bg} flex items-center justify-center shrink-0`}>
                            <span className={`material-symbols-outlined text-[22px] ${color}`}>{icon}</span>
                          </div>
                          <div className="min-w-0">
                            <h4 className="font-headline-sm text-[13px] text-text-primary font-bold truncate group-hover:text-primary">
                              {f.name}
                            </h4>
                            <span className="font-body-sm text-[11px] text-text-muted">
                              {formatFileSizeLabel(f)} • {String(f.file_type || 'document').toUpperCase()}
                            </span>
                          </div>
                        </div>

                        <span
                          className={`px-1.5 py-0.5 rounded text-[9px] font-bold uppercase shrink-0 ${
                            isExternal
                              ? 'bg-primary-fixed text-primary'
                              : 'bg-status-resolved/15 text-status-resolved'
                          }`}
                        >
                          {isExternal ? 'Link' : 'File'}
                        </span>
                      </div>

                      {f.linked_task_number && (
                        <div className="flex items-center gap-1.5 px-2 py-1 rounded bg-canvas-main text-text-secondary font-label-sm text-[11px] w-fit">
                          <span className="material-symbols-outlined text-[13px] text-primary">link</span>
                          <span className="font-mono font-bold">{f.linked_task_number}</span>
                        </div>
                      )}

                      <div
                        className="flex items-center justify-between text-text-muted font-body-sm text-[11px] pt-2 border-t border-border-subtle/40"
                        onClick={(e) => e.stopPropagation()}
                      >
                        <span className="truncate">
                          {f.uploader?.full_name || 'Team member'} • {formatDate(f.created_at)}
                        </span>
                        <div className="flex items-center gap-1 shrink-0">
                          <button
                            type="button"
                            onClick={() => setSelectedFileForPreview(f)}
                            className="p-1 text-text-secondary hover:text-primary cursor-pointer"
                            title="Inspect & Preview"
                          >
                            <span className="material-symbols-outlined text-[15px]">visibility</span>
                          </button>
                          <button
                            type="button"
                            onClick={() => handleDownloadOrOpen(f)}
                            className="p-1 text-primary hover:text-primary-hover cursor-pointer"
                            title={isExternal ? 'Open External Link' : 'Download'}
                          >
                            <span className="material-symbols-outlined text-[15px]">
                              {isExternal ? 'open_in_new' : 'download'}
                            </span>
                          </button>
                          {canDeleteProjectFile(currentUser, f, project) && (
                            <button
                              type="button"
                              onClick={() => setFilePendingDelete(f)}
                              className="p-1 text-text-muted hover:text-error cursor-pointer"
                              title="Delete"
                            >
                              <span className="material-symbols-outlined text-[15px]">delete</span>
                            </button>
                          )}
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {/* All Project Files */}
          <div className="flex flex-col gap-space-md">
            <div className="flex items-center justify-between">
              <h3 className="font-headline-sm text-headline-sm text-text-primary font-bold">
                All Project Files ({filteredFiles.length})
              </h3>
              <span className="text-xs text-text-muted">Click any item to open File Inspector</span>
            </div>

            {viewMode === 'grid' ? (
              <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-space-md">
                {filteredFiles.map((f) => {
                  const isExternal = isExternalLinkFile(f);
                  const { icon, color, bg } = getFileIcon(f.file_type, f.name, isExternal);

                  return (
                    <div
                      key={f.id}
                      onClick={() => setSelectedFileForPreview(f)}
                      className="bg-surface-card p-space-md rounded-xl shadow-sm border border-border-subtle/50 hover:shadow-md transition-all flex flex-col justify-between gap-3 group cursor-pointer"
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div className="flex items-center gap-2.5 min-w-0">
                          <div className={`w-10 h-10 rounded-lg ${bg} flex items-center justify-center shrink-0`}>
                            <span className={`material-symbols-outlined text-[22px] ${color}`}>{icon}</span>
                          </div>
                          <div className="min-w-0">
                            <h4 className="font-headline-sm text-[13px] text-text-primary font-bold truncate group-hover:text-primary">
                              {f.name}
                            </h4>
                            <span className="font-body-sm text-[11px] text-text-muted">
                              {formatFileSizeLabel(f)} • {String(f.file_type || 'document').toUpperCase()}
                            </span>
                          </div>
                        </div>

                        <span
                          className={`px-1.5 py-0.5 rounded text-[9px] font-bold uppercase shrink-0 ${
                            isExternal
                              ? 'bg-primary-fixed text-primary'
                              : 'bg-status-resolved/15 text-status-resolved'
                          }`}
                        >
                          {isExternal ? 'Link' : 'File'}
                        </span>
                      </div>

                      <div className="flex items-center justify-between text-[11px] text-text-muted">
                        <span className="truncate">{projectDisplayName}</span>
                        {f.linked_task_number && (
                          <span className="font-mono font-semibold text-primary">{f.linked_task_number}</span>
                        )}
                      </div>

                      <div
                        className="flex items-center justify-between text-text-muted font-body-sm text-[11px] pt-2 border-t border-border-subtle/40"
                        onClick={(e) => e.stopPropagation()}
                      >
                        <span className="truncate">
                          {f.uploader?.full_name || 'Team member'} • {formatDate(f.created_at)}
                        </span>
                        <div className="flex items-center gap-1 shrink-0">
                          {canUploadFiles && (
                            <button
                              type="button"
                              onClick={() => handleTogglePin(f)}
                              className={`p-1 cursor-pointer ${f.is_pinned ? 'text-primary' : 'text-text-muted hover:text-primary'}`}
                              title={f.is_pinned ? 'Unpin' : 'Pin'}
                            >
                              <span className="material-symbols-outlined text-[15px]">push_pin</span>
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() => handleDownloadOrOpen(f)}
                            className="p-1 text-primary hover:text-primary-hover cursor-pointer"
                            title={isExternal ? 'Open Link' : 'Download'}
                          >
                            <span className="material-symbols-outlined text-[15px]">
                              {isExternal ? 'open_in_new' : 'download'}
                            </span>
                          </button>
                          {canDeleteProjectFile(currentUser, f, project) && (
                            <button
                              type="button"
                              onClick={() => setFilePendingDelete(f)}
                              className="p-1 text-text-muted hover:text-error cursor-pointer"
                              title="Delete"
                            >
                              <span className="material-symbols-outlined text-[15px]">delete</span>
                            </button>
                          )}
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            ) : (
              /* List Table View */
              <div className="bg-surface-card rounded-xl border border-border-subtle/50 overflow-hidden shadow-sm">
                <div className="overflow-x-auto">
                  <table className="w-full text-left font-body-sm text-xs min-w-[780px]">
                    <thead className="bg-canvas-lavender/70 font-label-sm text-label-sm text-text-muted uppercase border-b border-border-subtle">
                      <tr>
                        <th className="py-3 px-4">Name & Type</th>
                        <th className="py-3 px-3">Source</th>
                        <th className="py-3 px-3">Size</th>
                        <th className="py-3 px-3">Project & Deliverable</th>
                        <th className="py-3 px-3">Uploaded By</th>
                        <th className="py-3 px-3">Date</th>
                        <th className="py-3 px-4 text-right">Actions</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-border-subtle/40">
                      {filteredFiles.map((f) => {
                        const isExternal = isExternalLinkFile(f);
                        const { icon, color, bg } = getFileIcon(f.file_type, f.name, isExternal);
                        const fileProjectName = f.project?.name || project?.name || projectId;

                        return (
                          <tr
                            key={f.id}
                            onClick={() => setSelectedFileForPreview(f)}
                            className="hover:bg-canvas-lavender/30 transition-colors cursor-pointer"
                          >
                            <td className="py-3 px-4">
                              <div className="flex items-center gap-2.5">
                                <div className={`w-8 h-8 rounded-lg ${bg} flex items-center justify-center shrink-0`}>
                                  <span className={`material-symbols-outlined text-[18px] ${color}`}>{icon}</span>
                                </div>
                                <div className="min-w-0">
                                  <p className="font-bold text-text-primary truncate max-w-[240px]">{f.name}</p>
                                  <p className="text-[11px] text-text-muted uppercase">{f.file_type || 'document'}</p>
                                </div>
                              </div>
                            </td>
                            <td className="py-3 px-3">
                              <span
                                className={`px-2 py-0.5 rounded-full text-[10px] font-bold uppercase ${
                                  isExternal
                                    ? 'bg-primary-fixed text-primary'
                                    : 'bg-status-resolved/15 text-status-resolved'
                                }`}
                              >
                                {isExternal ? 'External Link' : 'Uploaded'}
                              </span>
                            </td>
                            <td className="py-3 px-3 text-text-secondary whitespace-nowrap">
                              {formatFileSizeLabel(f)}
                            </td>
                            <td className="py-3 px-3">
                              <div className="flex flex-col">
                                <span className="text-text-primary font-medium truncate max-w-[160px]">{fileProjectName}</span>
                                <span className="text-[11px] font-mono text-primary">
                                  {f.linked_task_number || 'Repository'}
                                </span>
                              </div>
                            </td>
                            <td className="py-3 px-3 text-text-secondary whitespace-nowrap">
                              {f.uploader?.full_name || 'Team member'}
                            </td>
                            <td className="py-3 px-3 text-text-muted whitespace-nowrap">
                              {formatDate(f.created_at)}
                            </td>
                            <td className="py-3 px-4 text-right whitespace-nowrap" onClick={(e) => e.stopPropagation()}>
                              <div className="inline-flex items-center gap-1">
                                <button
                                  type="button"
                                  onClick={() => setSelectedFileForPreview(f)}
                                  className="p-1.5 rounded hover:bg-canvas-lavender text-text-secondary hover:text-primary cursor-pointer"
                                  title="Preview / Inspect"
                                >
                                  <span className="material-symbols-outlined text-[16px]">visibility</span>
                                </button>
                                <button
                                  type="button"
                                  onClick={() => handleDownloadOrOpen(f)}
                                  className="p-1.5 rounded hover:bg-canvas-lavender text-text-secondary hover:text-primary cursor-pointer"
                                  title={isExternal ? 'Open External URL' : 'Download File'}
                                >
                                  <span className="material-symbols-outlined text-[16px]">
                                    {isExternal ? 'open_in_new' : 'download'}
                                  </span>
                                </button>
                                {canUploadFiles && (
                                  <button
                                    type="button"
                                    onClick={() => handleTogglePin(f)}
                                    className={`p-1.5 rounded hover:bg-canvas-lavender cursor-pointer ${
                                      f.is_pinned ? 'text-primary' : 'text-text-muted hover:text-primary'
                                    }`}
                                    title={f.is_pinned ? 'Unpin' : 'Pin'}
                                  >
                                    <span className="material-symbols-outlined text-[16px]">push_pin</span>
                                  </button>
                                )}
                                {canDeleteProjectFile(currentUser, f, project) && (
                                  <button
                                    type="button"
                                    onClick={() => setFilePendingDelete(f)}
                                    className="p-1.5 rounded hover:bg-red-50 text-text-muted hover:text-error cursor-pointer"
                                    title="Delete File"
                                  >
                                    <span className="material-symbols-outlined text-[16px]">delete</span>
                                  </button>
                                )}
                              </div>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </div>
            )}
          </div>
        </div>
      )}

      {/* Shared Upload / External Link Modal */}
      <FileUploadModal
        isOpen={uploadModalOpen}
        onClose={() => setUploadModalOpen(false)}
        projects={project ? [project] : []}
        defaultProjectId={projectId}
        lockProject={true}
        initialMode={uploadModalMode}
        onFileUploaded={(created) => {
          setAllProjectFiles((prev) => [created, ...prev]);
          onProjectUpdated?.();
        }}
      />

      {/* Shared File Inspector & Preview Drawer */}
      <FilePreviewDrawer
        file={selectedFileForPreview}
        project={project}
        isOpen={Boolean(selectedFileForPreview)}
        onClose={() => setSelectedFileForPreview(null)}
        onFileDeleted={(deletedId) => {
          setAllProjectFiles((prev) => prev.filter((f) => f.id !== deletedId));
          onProjectUpdated?.();
        }}
      />

      {/* Confirmation Dialog before Deletion */}
      <ConfirmationDialog
        isOpen={Boolean(filePendingDelete)}
        onClose={() => setFilePendingDelete(null)}
        onConfirm={handleConfirmDelete}
        title="Delete Project File"
        description={
          filePendingDelete
            ? `Are you sure you want to permanently delete "${filePendingDelete.name}"? This action is recorded in the audit log and cannot be undone.`
            : ''
        }
        variant="danger"
        confirmText="Delete File"
        isLoading={isDeleting}
      />
    </div>
  );
};

export default ProjectFilesTab;
