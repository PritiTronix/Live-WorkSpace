/**
 * Shared RCA Lifecycle Permission, Validation, and Payload Helpers.
 * Strictly aligned with backend `backend/app/routes/rca.py` and `project_auth.py`.
 */
import {
  getEffectiveOrgRole,
  isEffectiveProjectViewer,
  isProjectAccessibleToUser,
  normalizeOrgRole,
} from '../../roles-permissions/constants/roleDefinitions.js';

export const RCA_APPROVER_ORG_ROLES = new Set([
  'owner',
  'admin',
  'manager',
  'lead',
]);

export const RCA_APPROVER_PROJECT_ROLES = new Set([
  'owner',
  'lead',
  'admin',
  'manager',
  'project_manager',
]);

export const MIN_RETURN_FEEDBACK_LENGTH = 5;

export const RCA_SEVERITIES = [
  { id: 'blocker', label: 'Blocker' },
  { id: 'critical', label: 'Critical' },
  { id: 'major', label: 'Major' },
  { id: 'minor', label: 'Minor' },
];

export const RCA_STATUS_META = {
  draft: {
    label: 'Draft',
    badgeClass: 'bg-status-on-hold/15 text-status-on-hold',
    dotClass: 'bg-status-on-hold',
  },
  under_review: {
    label: 'Under Review',
    badgeClass: 'bg-status-wip/15 text-status-wip',
    dotClass: 'bg-status-wip',
  },
  changes_requested: {
    label: 'Changes Requested',
    badgeClass: 'bg-amber-100 text-amber-800',
    dotClass: 'bg-amber-500',
  },
  approved: {
    label: 'Approved',
    badgeClass: 'bg-status-resolved/15 text-status-resolved',
    dotClass: 'bg-status-resolved',
  },
  closed: {
    label: 'Closed',
    badgeClass: 'bg-status-closed/15 text-text-secondary',
    dotClass: 'bg-status-closed',
  },
};

export const RCA_SEVERITY_META = {
  blocker: {
    label: 'Blocker',
    badgeClass: 'bg-severity-blocker/15 text-severity-blocker',
  },
  critical: {
    label: 'Critical',
    badgeClass: 'bg-severity-critical/15 text-severity-critical',
  },
  high: {
    label: 'High',
    badgeClass: 'bg-severity-critical/15 text-severity-critical',
  },
  major: {
    label: 'Major',
    badgeClass: 'bg-severity-major/20 text-amber-700',
  },
  medium: {
    label: 'Medium',
    badgeClass: 'bg-severity-major/20 text-amber-700',
  },
  minor: {
    label: 'Minor',
    badgeClass: 'bg-canvas-lavender text-text-secondary',
  },
  low: {
    label: 'Low',
    badgeClass: 'bg-canvas-lavender text-text-secondary',
  },
};

export function formatRcaStatusLabel(status) {
  const clean = String(status || 'draft').trim().toLowerCase();
  if (RCA_STATUS_META[clean]) return RCA_STATUS_META[clean].label;
  return clean.replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
}

export function getRcaStatusMeta(status) {
  const clean = String(status || 'draft').trim().toLowerCase();
  return (
    RCA_STATUS_META[clean] || {
      label: formatRcaStatusLabel(clean),
      badgeClass: 'bg-canvas-lavender text-text-secondary',
      dotClass: 'bg-text-muted',
    }
  );
}

export function getRcaSeverityMeta(severity) {
  const clean = String(severity || 'critical').trim().toLowerCase();
  return (
    RCA_SEVERITY_META[clean] || {
      label: clean.toUpperCase(),
      badgeClass: 'bg-canvas-lavender text-text-secondary',
    }
  );
}

function hasRcaLeadershipScope(currentUser, project = null) {
  if (!currentUser) return false;
  if (project && !isProjectAccessibleToUser(currentUser, project)) {
    return false;
  }
  if (isEffectiveProjectViewer(currentUser, project)) {
    return false;
  }
  const orgRole = normalizeOrgRole(
    getEffectiveOrgRole(currentUser, project?.organization_id || project?.organization?.id)
  );
  if (orgRole === 'owner') return true;

  const userId = currentUser.id || currentUser.sub;
  if (project && userId && project.lead_id && project.lead_id === userId) {
    return true;
  }
  if (project && userId && Array.isArray(project.members)) {
    const pm = project.members.find((m) => (m?.user_id || m?.id) === userId);
    const pmRole = String(pm?.role || '').trim().toLowerCase();
    if (pmRole === 'viewer') return false;
    if (RCA_APPROVER_PROJECT_ROLES.has(pmRole)) return true;
  }
  return RCA_APPROVER_ORG_ROLES.has(orgRole);
}

export function canUserAuthorRca(currentUser, project = null) {
  if (!currentUser) return false;
  if (project && !isProjectAccessibleToUser(currentUser, project)) return false;
  return !isEffectiveProjectViewer(currentUser, project);
}

export function canUserApproveRca(currentUser, rca = null, project = null) {
  if (!currentUser) return false;
  if (rca && typeof rca.can_approve === 'boolean') {
    return rca.can_approve;
  }
  const status = String(rca?.status || 'draft').trim().toLowerCase();
  if (rca && status !== 'under_review') {
    return false;
  }
  return hasRcaLeadershipScope(currentUser, project || rca?.project || null);
}

export function canUserEditRca(currentUser, rca = null, project = null) {
  if (!currentUser || !rca) return false;
  if (typeof rca.can_edit === 'boolean') {
    return rca.can_edit;
  }
  const status = String(rca.status || 'draft').trim().toLowerCase();
  if (status !== 'draft') return false;
  const resolvedProject = project || rca.project || null;
  if (!canUserAuthorRca(currentUser, resolvedProject)) return false;
  const userId = currentUser.id || currentUser.sub;
  const isAuthor = Boolean(userId && rca.author_id === userId);
  return isAuthor || hasRcaLeadershipScope(currentUser, resolvedProject);
}

export function canUserSubmitRca(currentUser, rca = null, project = null) {
  if (!currentUser || !rca) return false;
  if (typeof rca.can_submit === 'boolean') {
    return rca.can_submit;
  }
  return canUserEditRca(currentUser, rca, project);
}

export function canUserReturnRcaToDraft(currentUser, rca = null, project = null) {
  if (!currentUser || !rca) return false;
  if (typeof rca.can_return_to_draft === 'boolean') {
    return rca.can_return_to_draft;
  }
  const status = String(rca.status || 'draft').trim().toLowerCase();
  if (status !== 'under_review') return false;
  return hasRcaLeadershipScope(currentUser, project || rca.project || null);
}

export function canUserCloseRca(currentUser, rca = null, project = null) {
  if (!currentUser || !rca) return false;
  if (typeof rca.can_close === 'boolean') {
    return rca.can_close;
  }
  const status = String(rca.status || 'draft').trim().toLowerCase();
  if (status !== 'approved') return false;
  return hasRcaLeadershipScope(currentUser, project || rca.project || null);
}

export function normalizeStringArray(items) {
  if (!Array.isArray(items)) return [];
  return items.map((item) => String(item ?? '').trim()).filter(Boolean);
}

export function validateReturnFeedback(reason) {
  const clean = String(reason || '').trim();
  if (clean.length < MIN_RETURN_FEEDBACK_LENGTH) {
    return {
      isValid: false,
      error: `Please provide meaningful reviewer feedback (at least ${MIN_RETURN_FEEDBACK_LENGTH} characters).`,
    };
  }
  return { isValid: true, error: null };
}

export function validateRcaForm(
  formState,
  { isEdit = false, requireCompleteForSubmit = false } = {}
) {
  const errors = {};
  if (!isEdit && !String(formState?.ticket_id || '').trim()) {
    errors.ticket_id = 'Please select an authorized ticket to link this RCA.';
  }
  const title = String(formState?.title || '').trim();
  if (title.length < 3) {
    errors.title = 'RCA title must be at least 3 characters.';
  } else if (title.length > 255) {
    errors.title = 'RCA title must be 255 characters or fewer.';
  }

  const rootCause = String(formState?.root_cause || '').trim();
  if (rootCause.length < 3) {
    errors.root_cause = 'Root cause must be at least 3 characters.';
  }

  const mitigation = String(formState?.immediate_mitigation || '').trim();
  if (mitigation.length < 3) {
    errors.immediate_mitigation = 'Immediate mitigation must be at least 3 characters.';
  }

  const fiveWhys = normalizeStringArray(formState?.five_whys);
  const preventativeActions = normalizeStringArray(formState?.preventative_actions);

  if (requireCompleteForSubmit) {
    if (fiveWhys.length === 0) {
      errors.five_whys = 'Add at least one Five Whys entry before submitting for review.';
    }
    if (preventativeActions.length === 0) {
      errors.preventative_actions = 'Add at least one preventive action before submitting for review.';
    }
  }

  return {
    isValid: Object.keys(errors).length === 0,
    errors,
  };
}

export function buildRcaCreatePayload(formState, { submitForReview = false } = {}) {
  const payload = {
    ticket_id: String(formState?.ticket_id || '').trim(),
    title: String(formState?.title || '').trim(),
    severity: String(formState?.severity || 'critical').trim().toLowerCase(),
    root_cause: String(formState?.root_cause || '').trim(),
    immediate_mitigation: String(formState?.immediate_mitigation || '').trim(),
    five_whys: normalizeStringArray(formState?.five_whys),
    preventative_actions: normalizeStringArray(formState?.preventative_actions),
    impact_summary: String(formState?.impact_summary || '').trim() || null,
    timeline: String(formState?.timeline || '').trim() || null,
    submit_for_review: Boolean(submitForReview),
  };
  if (formState?.incident_date) {
    payload.incident_date = new Date(formState.incident_date).toISOString();
  }
  return payload;
}

export function buildRcaUpdatePayload(formState) {
  const payload = {
    title: String(formState?.title || '').trim(),
    severity: String(formState?.severity || 'critical').trim().toLowerCase(),
    root_cause: String(formState?.root_cause || '').trim(),
    immediate_mitigation: String(formState?.immediate_mitigation || '').trim(),
    five_whys: normalizeStringArray(formState?.five_whys),
    preventative_actions: normalizeStringArray(formState?.preventative_actions),
    impact_summary: String(formState?.impact_summary || '').trim() || null,
    timeline: String(formState?.timeline || '').trim() || null,
  };
  if (formState?.incident_date) {
    payload.incident_date = new Date(formState.incident_date).toISOString();
  }
  return payload;
}
