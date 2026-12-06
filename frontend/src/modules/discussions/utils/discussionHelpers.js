/**
 * Shared pure helpers for Team Discussions, Thread Detail, and Project Discussions.
 * Ensures zero raw user IDs, zero fake fallbacks, and consistent formatting.
 */

export const DISCUSSION_CATEGORIES = [
  { key: 'all', label: 'All Discussions' },
  { key: 'announcement', label: 'Announcements' },
  { key: 'question', label: 'Questions & Help' },
  { key: 'rfc', label: 'Architecture RFCs' },
  { key: 'general', label: 'General' },
];

export const CATEGORY_LABELS = {
  announcement: 'Announcement',
  question: 'Question & Help',
  rfc: 'Architecture RFC',
  general: 'General',
};

export function getCategoryLabel(category) {
  const key = String(category || 'general').toLowerCase();
  return CATEGORY_LABELS[key] || category || 'General';
}

/**
 * Resolve active organization name from authenticated user payload without hardcoded fallbacks.
 */
export function resolveActiveOrganizationName(user) {
  if (!user || typeof user !== 'object') return '';
  const activeOrgId = user.organization_id;
  const memberships = Array.isArray(user.memberships) ? user.memberships : [];
  const activeMembership = activeOrgId
    ? memberships.find((m) => m && (m.id === activeOrgId || m.organization_id === activeOrgId))
    : memberships[0];

  return (
    user.organization?.name ||
    user.organization_summary?.name ||
    activeMembership?.name ||
    activeMembership?.organization_name ||
    ''
  );
}

/**
 * Resolve active organization subtitle (e.g. persisted industry) only when actually present.
 */
export function resolveActiveOrganizationIndustry(user) {
  if (!user || typeof user !== 'object') return '';
  const org = user.organization || user.organization_summary;
  if (!org) return '';
  if (org.industry === 'Other' && org.industry_other) {
    return org.industry_other;
  }
  return org.industry || '';
}

/**
 * Resolve audience label from persisted project visibility and name.
 */
export function getAudienceLabel(discussion) {
  if (!discussion) return 'Entire Workspace';
  if ((discussion.project_visibility || '').toLowerCase() === 'restricted') {
    return discussion.project_name
      ? `Project Members (${discussion.project_name})`
      : 'Project Members';
  }
  return 'Entire Workspace';
}

/**
 * Safely parse reactions from `reaction_summary` or raw `reactions` JSON/object.
 * Always returns numeric `count` (never raw user ID arrays) and `userReacted` boolean.
 */
export function getReactionInfo(discussion, emoji, currentUserId = '') {
  if (!discussion || !emoji) {
    return { count: 0, userReacted: false, users: [] };
  }

  const summary = discussion.reaction_summary;
  if (summary && typeof summary === 'object' && summary[emoji]) {
    const entry = summary[emoji];
    return {
      count: typeof entry.count === 'number' && Number.isFinite(entry.count) ? entry.count : 0,
      userReacted: Boolean(entry.user_reacted),
      users: Array.isArray(entry.users) ? entry.users : [],
    };
  }

  let raw = discussion.reactions;
  if (typeof raw === 'string') {
    try {
      raw = JSON.parse(raw || '{}');
    } catch {
      raw = {};
    }
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { count: 0, userReacted: false, users: [] };
  }

  const val = raw[emoji];
  if (Array.isArray(val)) {
    const uniqueIds = Array.from(new Set(val.filter((id) => typeof id === 'string' && id.length > 0)));
    return {
      count: uniqueIds.length,
      userReacted: Boolean(currentUserId && uniqueIds.includes(currentUserId)),
      users: [],
    };
  }
  if (typeof val === 'number' && Number.isFinite(val) && val > 0) {
    return { count: val, userReacted: false, users: [] };
  }
  return { count: 0, userReacted: false, users: [] };
}

/**
 * Format timestamp concisely without inventing fake dates.
 */
export function formatDiscussionTimestamp(isoString) {
  if (!isoString) return '';
  const date = new Date(isoString);
  if (Number.isNaN(date.getTime())) return '';
  const diffMs = Date.now() - date.getTime();
  const mins = Math.floor(diffMs / 60_000);
  if (mins >= 0 && mins < 1) return 'just now';
  if (mins >= 1 && mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs >= 1 && hrs < 24) return `${hrs}h ago`;
  const days = Math.floor(hrs / 24);
  if (days >= 1 && days < 7) return `${days}d ago`;
  return date.toLocaleDateString();
}

/**
 * Validate summary payload returned by GET /discussions/summary.
 */
export function isValidDiscussionSummary(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return false;
  if (typeof data.total !== 'number' || !Number.isFinite(data.total)) return false;
  if (!data.counts || typeof data.counts !== 'object' || Array.isArray(data.counts)) return false;
  if (!Array.isArray(data.pinned_notices)) return false;
  if (!Array.isArray(data.topics)) return false;
  if (!Array.isArray(data.trending_topics)) return false;
  return true;
}

import {
  normalizeOrgRole,
  isEffectiveProjectViewer,
  isProjectAccessibleToUser,
} from '../../roles-permissions/constants/roleDefinitions.js';

/**
 * Check if current user has permission to edit/delete/pin a discussion.
 */
export function getDiscussionPermissions(discussion, currentUser) {
  if (!discussion || !currentUser) {
    return { canEdit: false, canDelete: false, canPin: false };
  }
  const project = discussion.project || null;
  if (project && !isProjectAccessibleToUser(currentUser, project)) {
    return { canEdit: false, canDelete: false, canPin: false };
  }
  if (isEffectiveProjectViewer(currentUser, project)) {
    return { canEdit: false, canDelete: false, canPin: false };
  }
  const role = normalizeOrgRole(currentUser.role);
  const isAuthor = Boolean(currentUser.id && discussion.author_id === currentUser.id);
  const isAdmin = role === 'owner' || role === 'admin';
  const isPinRole =
    isAdmin ||
    role === 'manager' ||
    role === 'lead' ||
    Boolean(currentUser.id && project?.lead_id === currentUser.id);

  return {
    canEdit: isAuthor || isAdmin,
    canDelete: isAuthor || isAdmin,
    canPin: isAuthor || isPinRole,
  };
}
