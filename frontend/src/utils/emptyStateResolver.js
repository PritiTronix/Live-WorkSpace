/**
 * Pure collection state resolver for distinguishing loading, RBAC, API errors,
 * empty search results, empty filtered results, and genuinely empty data (Prompt 85).
 */
export const COLLECTION_STATES = {
  LOADING: 'loading',
  FORBIDDEN: 'forbidden',
  ERROR: 'error',
  EMPTY_SEARCH: 'empty_search',
  EMPTY_FILTERED: 'empty_filtered',
  EMPTY_DATA: 'empty_data',
  READY: 'ready',
};

export const resolveCollectionViewState = ({
  loading = false,
  error = null,
  isForbidden = false,
  items = [],
  searchQuery = '',
  hasActiveFilters = false,
} = {}) => {
  if (loading) return COLLECTION_STATES.LOADING;
  if (isForbidden) return COLLECTION_STATES.FORBIDDEN;
  if (error) return COLLECTION_STATES.ERROR;

  const list = Array.isArray(items) ? items : [];
  if (list.length > 0) return COLLECTION_STATES.READY;

  if (typeof searchQuery === 'string' && searchQuery.trim().length > 0) {
    return COLLECTION_STATES.EMPTY_SEARCH;
  }
  if (hasActiveFilters) {
    return COLLECTION_STATES.EMPTY_FILTERED;
  }
  return COLLECTION_STATES.EMPTY_DATA;
};

export const shouldRenderEmptyAction = ({
  canPerformAction = true,
  action = null,
} = {}) => {
  return Boolean(canPerformAction && action && action.label && typeof action.onClick === 'function');
};
