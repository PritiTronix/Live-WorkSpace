export const PERMISSION_STATUS_META = {
  allowed: {
    label: 'Allowed',
    badgeClass: 'bg-[#28C078]/15 text-[#28C078]',
  },
  restricted: {
    label: 'Restricted',
    badgeClass: 'bg-[#F8A040]/15 text-[#B86A00] dark:text-[#F8A040]',
  },
  conditional: {
    label: 'Conditional',
    badgeClass: 'bg-[#eeecff] dark:bg-[#2e2f41] text-[#6040F0] dark:text-[#cabeff]',
  },
  not_allowed: {
    label: 'Not Allowed',
    badgeClass: 'bg-[#F55354]/10 text-[#F55354]',
  },
};

export function getPermissionStatusMeta(status) {
  return PERMISSION_STATUS_META[status] || PERMISSION_STATUS_META.not_allowed;
}

/**
 * Filter organization permission categories and capabilities by category, search query, and status.
 */
export function filterPermissionCategories(
  categories = [],
  { categoryId = 'all', searchQuery = '', selectedRoleId = 'all' } = {}
) {
  const cleanQuery = (searchQuery || '').trim().toLowerCase();

  return (Array.isArray(categories) ? categories : [])
    .filter((cat) => categoryId === 'all' || cat.id === categoryId)
    .map((cat) => {
      const capabilities = (cat.capabilities || []).filter((cap) => {
        if (!cleanQuery) return true;
        const nameMatch = (cap.name || '').toLowerCase().includes(cleanQuery);
        const enfMatch = (cap.enforcement || '').toLowerCase().includes(cleanQuery);
        const catMatch = (cat.label || '').toLowerCase().includes(cleanQuery);
        const roleEntries =
          selectedRoleId !== 'all'
            ? [cap.roles?.[selectedRoleId]].filter(Boolean)
            : Object.values(cap.roles || {});
        const conditionMatch = roleEntries.some(
          (entry) =>
            (entry?.condition || '').toLowerCase().includes(cleanQuery) ||
            (entry?.summary || '').toLowerCase().includes(cleanQuery)
        );
        return nameMatch || enfMatch || catMatch || conditionMatch;
      });
      return {
        ...cat,
        capabilities,
      };
    })
    .filter((cat) => cat.capabilities.length > 0);
}

/**
 * Format role identifier safely for display.
 */
export function formatRoleBadgeLabel(roleId) {
  if (!roleId) return '';
  return String(roleId)
    .trim()
    .split('_')
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1).toLowerCase())
    .join(' ');
}
