export const DISCUSSION_REACTIONS = ['👍', '🚀', '❤️', '👀', '🙌'];

export const DISCUSSION_CATEGORIES = [
  { value: 'general', label: 'General', icon: 'forum', description: 'General workspace updates and team feedback.' },
  { value: 'announcement', label: 'Announcement', icon: 'campaign', description: 'Broadcast high-priority notices to the organization.' },
  { value: 'rfc', label: 'Architecture RFC', icon: 'architecture', description: 'Technical design proposals and engineering RFCs.' },
  { value: 'question', label: 'Question', icon: 'help', description: 'Pose technical questions to teammates.' },
];

const CATEGORY_LABELS = {
  announcement: 'Announcements',
  question: 'Questions & Help',
  rfc: 'Architecture RFCs',
  general: 'General',
  discussion: 'Discussions',
};

const REACTION_ALIASES = {
  thumbs_up: '👍',
  '+1': '👍',
  rocket: '🚀',
  heart: '❤️',
  eyes: '👀',
  raised_hands: '🙌',
};

export function formatCategoryLabel(category) {
  if (!category || typeof category !== 'string') return 'General';
  const key = category.trim().toLowerCase();
  if (CATEGORY_LABELS[key]) return CATEGORY_LABELS[key];
  return key.replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
}

export function getUserOrganizationName(user) {
  if (!user) return '';
  if (user.organization?.name) return user.organization.name;
  if (user.organization_summary?.name) return user.organization_summary.name;
  if (Array.isArray(user.memberships) && user.memberships.length > 0) {
    const active = user.memberships.find((m) => m.id === user.organization_id) || user.memberships[0];
    return active?.name || active?.organization_name || '';
  }
  return user.organization_name || '';
}

export function isOrgAdminOrOwner(user) {
  if (!user) return false;
  if (Array.isArray(user.memberships) && user.memberships.length > 0 && user.organization_id) {
    const active = user.memberships.find((m) => m.id === user.organization_id);
    if (active?.role) {
      return active.role === 'owner' || active.role === 'admin';
    }
  }
  return user.role === 'owner' || user.role === 'admin';
}

export function canModifyDiscussion(discussion, user) {
  if (!discussion || !user) return false;
  return discussion.author_id === user.id || isOrgAdminOrOwner(user);
}

export function canModifyComment(comment, user) {
  if (!comment || !user) return false;
  return comment.author_id === user.id || isOrgAdminOrOwner(user);
}

export function getDiscussionReactionCounts(disc) {
  if (!disc) return {};
  if (disc.reaction_counts && typeof disc.reaction_counts === 'object') {
    return disc.reaction_counts;
  }
  try {
    const parsed = typeof disc.reactions === 'string' ? JSON.parse(disc.reactions || '{}') : (disc.reactions || {});
    const counts = {};
    for (const [rawKey, val] of Object.entries(parsed)) {
      const emoji = REACTION_ALIASES[rawKey] || rawKey;
      if (Array.isArray(val)) {
        counts[emoji] = (counts[emoji] || 0) + new Set(val.filter(Boolean)).size;
      } else if (val && typeof val === 'object') {
        const base = Math.max(0, Number(val.base || 0));
        const users = Array.isArray(val.users) ? new Set(val.users.filter(Boolean)).size : 0;
        counts[emoji] = (counts[emoji] || 0) + base + users;
      } else if (typeof val === 'number' && val > 0) {
        counts[emoji] = (counts[emoji] || 0) + val;
      }
    }
    return counts;
  } catch {
    return {};
  }
}

export function getUserReactions(disc) {
  if (!disc) return [];
  return Array.isArray(disc.user_reactions) ? disc.user_reactions : [];
}
