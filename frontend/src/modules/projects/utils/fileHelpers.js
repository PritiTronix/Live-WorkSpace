/**
 * Pure Project Files Validation, Source Detection & Storage Calculation Helpers (Prompt 28)
 */

export const MAX_PROJECT_FILE_BYTES = 50 * 1024 * 1024; // 50 MB

export const ALLOWED_UPLOAD_EXTENSIONS = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg',
  '.pdf', '.doc', '.docx', '.txt', '.md', '.log',
  '.xls', '.xlsx', '.csv',
  '.json', '.yaml', '.yml', '.pcap', '.sql',
  '.zip', '.tar', '.gz', '.7z',
]);

export const BLOCKED_EXECUTABLE_EXTENSIONS = new Set([
  '.exe', '.dmg', '.bat', '.sh', '.cmd', '.msi', '.app',
  '.html', '.htm', '.js', '.mjs', '.php', '.py', '.rb',
]);

const SAFE_IMAGE_EXTS = new Set(['png', 'jpg', 'jpeg', 'webp', 'gif']);
const SAFE_TEXT_EXTS = new Set(['txt', 'md', 'json', 'yaml', 'yml', 'csv', 'sql', 'log']);

export function isExternalLinkFile(file) {
  if (!file) return false;
  if (typeof file.is_external_link === 'boolean') {
    return file.is_external_link;
  }
  const url = String(file.file_url || '').trim().toLowerCase();
  if (!url) return false;
  const isInternal =
    url.includes('/api/v1/files/') ||
    url.startsWith('/uploads/') ||
    url.includes('/uploads/');
  return (url.startsWith('http://') || url.startsWith('https://')) && !isInternal;
}

export function formatBytes(bytes) {
  const num = Number(bytes || 0);
  if (!Number.isFinite(num) || num <= 0) return '0 B';
  const k = 1024;
  const sizes = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.min(sizes.length - 1, Math.floor(Math.log(num) / Math.log(k)));
  if (i === 0) return `${Math.round(num)} B`;
  return `${parseFloat((num / Math.pow(k, i)).toFixed(1))} ${sizes[i]}`;
}

export function formatFileSizeLabel(file) {
  const isExternal = isExternalLinkFile(file);
  const bytes = Number(file?.size_bytes || 0);
  if (isExternal && bytes <= 0) {
    return 'External Link';
  }
  return formatBytes(bytes);
}

/**
 * Calculate actual storage usage from persisted files without inventing quota limits.
 */
export function computeProjectStorageSummary(files = []) {
  const list = Array.isArray(files) ? files : [];
  let totalBytes = 0;
  let uploadedBytes = 0;
  let uploadedCount = 0;
  let externalLinkCount = 0;

  const byType = {
    document: { count: 0, bytes: 0, label: 'Documents' },
    design: { count: 0, bytes: 0, label: 'Design & Specs' },
    schema: { count: 0, bytes: 0, label: 'Schemas' },
    media: { count: 0, bytes: 0, label: 'Media & Logs' },
    archive: { count: 0, bytes: 0, label: 'Archives' },
  };

  for (const f of list) {
    const size = Math.max(0, Number(f?.size_bytes || 0));
    const isExternal = isExternalLinkFile(f);
    totalBytes += size;
    if (isExternal) {
      externalLinkCount += 1;
    } else {
      uploadedCount += 1;
      uploadedBytes += size;
    }

    const cat = String(f?.file_type || 'document').toLowerCase();
    const bucket = byType[cat] || byType.document;
    bucket.count += 1;
    bucket.bytes += size;
  }

  return {
    totalCount: list.length,
    totalBytes,
    totalFormatted: formatBytes(totalBytes),
    uploadedCount,
    uploadedBytes,
    uploadedFormatted: formatBytes(uploadedBytes),
    externalLinkCount,
    byType,
  };
}

export function validateSelectedFile(file) {
  if (!file || !file.name) {
    return { valid: false, error: 'No file selected.' };
  }
  const name = String(file.name).trim();
  const dotIdx = name.lastIndexOf('.');
  const ext = dotIdx >= 0 ? name.slice(dotIdx).toLowerCase() : '';

  if (BLOCKED_EXECUTABLE_EXTENSIONS.has(ext)) {
    return {
      valid: false,
      error: `Security policy blocks "${name}" (${ext} files are not permitted).`,
    };
  }
  if (!ext || !ALLOWED_UPLOAD_EXTENSIONS.has(ext)) {
    return {
      valid: false,
      error: `File extension "${ext || 'none'}" is not supported for "${name}".`,
    };
  }
  if (Number(file.size || 0) > MAX_PROJECT_FILE_BYTES) {
    return {
      valid: false,
      error: `File "${name}" exceeds the 50 MB maximum upload size.`,
    };
  }
  return { valid: true, error: null };
}

export function validateExternalLinkUrl(rawUrl) {
  const candidate = String(rawUrl || '').trim();
  if (!candidate) {
    return { valid: false, error: 'External URL is required.' };
  }
  let parsed;
  try {
    parsed = new URL(candidate);
  } catch {
    return { valid: false, error: 'Please enter a valid http:// or https:// URL.' };
  }
  const protocol = parsed.protocol.toLowerCase();
  if ((protocol !== 'http:' && protocol !== 'https:') || !parsed.hostname) {
    return { valid: false, error: 'External URLs must use http:// or https:// with a valid host.' };
  }
  const lowerPath = (parsed.pathname || '').toLowerCase();
  if (lowerPath.includes('/api/v1/files/') || lowerPath.startsWith('/uploads/') || lowerPath.includes('..')) {
    return { valid: false, error: 'Internal upload or download paths cannot be registered as external links.' };
  }
  return { valid: true, url: candidate, error: null };
}

export function getSafePreviewKind(file) {
  if (!file) return 'unsupported';
  if (isExternalLinkFile(file)) return 'external';
  const name = String(file.name || '').toLowerCase();
  const ext = name.includes('.') ? name.split('.').pop() : '';
  if (SAFE_IMAGE_EXTS.has(ext)) return 'image';
  if (ext === 'pdf') return 'pdf';
  if (SAFE_TEXT_EXTS.has(ext)) return 'text';
  return 'unsupported';
}
