const SLA_POLICY_ID_BY_SEVERITY = {
  blocker: 'sla_p0',
  critical: 'sla_p1',
  major: 'sla_p2',
  minor: 'sla_p3',
};

const CONTRIBUTOR_PROJECT_ROLES = new Set([
  'owner',
  'lead',
  'admin',
  'manager',
  'project_manager',
  'maintainer',
  'developer',
  'member',
  'qa',
  'contributor',
]);

/**
 * Safely extract a human-readable error message from Axios/FastAPI errors.
 */
export function extractApiErrorMessage(err, fallback = 'An unexpected error occurred.') {
  const data = err?.response?.data;
  if (data?.error?.message) return String(data.error.message);
  if (data?.detail?.message) return String(data.detail.message);
  if (typeof data?.detail === 'string' && data.detail.trim()) return data.detail;
  if (Array.isArray(data?.detail) && data.detail.length > 0) {
    const first = data.detail[0];
    if (first?.msg) return String(first.msg);
  }
  if (err?.message) return String(err.message);
  return fallback;
}

/**
 * Format a UTC ISO string into local YYYY-MM-DDTHH:mm for <input type="datetime-local">.
 */
export function toLocalDatetimeInputValue(isoString) {
  if (!isoString) return '';
  const dt = new Date(isoString);
  if (Number.isNaN(dt.getTime())) return '';
  const pad = (n) => String(n).padStart(2, '0');
  const year = dt.getFullYear();
  const month = pad(dt.getMonth() + 1);
  const day = pad(dt.getDate());
  const hours = pad(dt.getHours());
  const minutes = pad(dt.getMinutes());
  return `${year}-${month}-${day}T${hours}:${minutes}`;
}

/**
 * Convert a <input type="datetime-local"> value into a UTC ISO string.
 */
export function localDatetimeInputToIso(localValue) {
  if (!localValue || !String(localValue).trim()) return null;
  const dt = new Date(localValue);
  if (Number.isNaN(dt.getTime())) return null;
  return dt.toISOString();
}

/**
 * Format bytes cleanly for attachment previews.
 */
export function formatAttachmentBytes(bytes, decimals = 1) {
  if (!bytes || bytes === 0) return '0 B';
  const k = 1024;
  const dm = decimals < 0 ? 0 : decimals;
  const sizes = ['B', 'KB', 'MB', 'GB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return `${parseFloat((bytes / Math.pow(k, i)).toFixed(dm))} ${sizes[i]}`;
}

/**
 * Normalize, deduplicate, and filter eligible active project/org members.
 */
export function filterEligibleTicketMembers(
  rawList = [],
  { projectLeadId = null, excludeViewers = true } = {}
) {
  const uniqueMap = new Map();
  for (const member of rawList) {
    if (!member?.id) continue;
    if (
      member.is_active === false ||
      String(member.status || '').toLowerCase() === 'suspended' ||
      String(member.account_state || '').toLowerCase() === 'inactive'
    ) {
      continue;
    }

    if (excludeViewers) {
      const orgRole = String(member.role || '').trim().toLowerCase();
      const projRole = member.project_role ? String(member.project_role).trim().toLowerCase() : '';
      const isLead = Boolean(projectLeadId && member.id === projectLeadId);
      if (!isLead && orgRole !== 'owner') {
        if (projRole === 'viewer') continue;
        if (orgRole === 'viewer' && !CONTRIBUTOR_PROJECT_ROLES.has(projRole)) continue;
      }
    }

    if (!uniqueMap.has(member.id)) {
      uniqueMap.set(member.id, member);
    }
  }

  return Array.from(uniqueMap.values());
}

function targetEntryToMinutes(entry, valueKey, unitKey, minutesKey) {
  if (!entry || typeof entry !== 'object') return null;
  if (entry[valueKey] != null) {
    const val = Number(entry[valueKey]);
    const unit = String(entry[unitKey] || 'minutes').toLowerCase();
    if (!Number.isNaN(val) && val > 0) {
      if (unit === 'hours') return val * 60;
      if (unit === 'days') return val * 1440;
      return val;
    }
  }
  if (entry[minutesKey] != null) {
    const mins = Number(entry[minutesKey]);
    if (!Number.isNaN(mins) && mins > 0) return mins;
  }
  return null;
}

/**
 * Resolve real SLA targets (first response + resolution minutes) for a given severity
 * using the ticket's frozen SLA snapshot first, then org SLA config, then SLA policies.
 * Never fabricates targets when SLA is unconfigured.
 */
export function resolveSeveritySlaTargets(
  severity,
  { ticket = null, slaConfig = null, slaPolicies = [] } = {}
) {
  const sev = String(severity || '').trim().toLowerCase();
  if (!sev) {
    return { configured: false, responseMinutes: null, resolutionMinutes: null, source: null };
  }

  let snapshot = null;
  if (ticket?.sla_policy_snapshot) {
    try {
      snapshot =
        typeof ticket.sla_policy_snapshot === 'string'
          ? JSON.parse(ticket.sla_policy_snapshot)
          : ticket.sla_policy_snapshot;
    } catch {
      snapshot = null;
    }
  }

  const sources = [
    snapshot && snapshot.configured !== false ? { cfg: snapshot, source: snapshot.policy_source || 'snapshot' } : null,
    slaConfig && slaConfig.configured !== false ? { cfg: slaConfig, source: 'workspace' } : null,
  ].filter(Boolean);

  for (const item of sources) {
    const targets = item.cfg?.targets;
    if (targets && typeof targets === 'object' && targets[sev]) {
      const responseMinutes = targetEntryToMinutes(
        targets[sev],
        'response_value',
        'response_unit',
        'response_minutes'
      );
      const resolutionMinutes = targetEntryToMinutes(
        targets[sev],
        'resolution_value',
        'resolution_unit',
        'resolution_minutes'
      );
      if (responseMinutes !== null || resolutionMinutes !== null) {
        return {
          configured: true,
          responseMinutes,
          resolutionMinutes,
          source: item.source,
        };
      }
    }
  }

  const policyList = Array.isArray(slaPolicies) ? slaPolicies : [];
  if (slaConfig?.configured !== false && policyList.length > 0) {
    const policyId = SLA_POLICY_ID_BY_SEVERITY[sev];
    const match = policyList.find((p) => p?.id === policyId);
    if (match) {
      return {
        configured: true,
        responseMinutes: match.response_time_minutes ?? null,
        resolutionMinutes: match.resolution_time_minutes ?? null,
        source: 'policy',
      };
    }
  }

  if (
    ticket?.sla_summary &&
    String(ticket?.severity || '').toLowerCase() === sev &&
    (ticket.sla_summary.response_target_minutes != null ||
      ticket.sla_summary.resolution_target_minutes != null)
  ) {
    return {
      configured: true,
      responseMinutes: ticket.sla_summary.response_target_minutes ?? null,
      resolutionMinutes: ticket.sla_summary.resolution_target_minutes ?? null,
      source: 'ticket_summary',
    };
  }

  return { configured: false, responseMinutes: null, resolutionMinutes: null, source: null };
}
