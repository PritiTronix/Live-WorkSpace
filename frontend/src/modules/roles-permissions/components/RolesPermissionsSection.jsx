import React, { useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  Check,
  ChevronDown,
  ChevronUp,
  Columns,
  Filter,
  FolderGit2,
  Info,
  Lock,
  RefreshCw,
  Search,
  Shield,
  ShieldCheck,
  Users,
  X,
} from 'lucide-react';
import {
  filterPermissionCategories,
  getPermissionStatusMeta,
} from '../utils/rbacHelpers';
import { getOrgRoleMeta } from '../constants/roleDefinitions';

const PermissionStatusPill = ({ status }) => {
  const meta = getPermissionStatusMeta(status);
  return (
    <span
      className={`inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[11px] font-semibold whitespace-nowrap ${meta.badgeClass}`}
    >
      {status === 'allowed' && <Check className="w-3 h-3" />}
      {status === 'not_allowed' && <X className="w-3 h-3" />}
      {(status === 'conditional' || status === 'restricted') && <Info className="w-3 h-3" />}
      <span>{meta.label}</span>
    </span>
  );
};

export const RolesPermissionsSection = ({
  isActive,
  rbacData,
  loading,
  loadError,
  onRetryLoad,
}) => {
  const [selectedRoleId, setSelectedRoleId] = useState('all');
  const [selectedCategoryId, setSelectedCategoryId] = useState('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [expandedCapabilityIds, setExpandedCapabilityIds] = useState({});
  const [collapsedCategories, setCollapsedCategories] = useState({});
  const matrixRef = useRef(null);

  const orgRoles = rbacData?.organization_roles || [];
  const projectRoles = rbacData?.project_roles || [];
  const categories = rbacData?.permission_categories || [];

  const visibleRoleColumns = useMemo(() => {
    if (selectedRoleId === 'all') return orgRoles;
    return orgRoles.filter((r) => r.id === selectedRoleId);
  }, [orgRoles, selectedRoleId]);

  const filteredCategories = useMemo(
    () =>
      filterPermissionCategories(categories, {
        categoryId: selectedCategoryId,
        searchQuery,
        selectedRoleId,
      }),
    [categories, selectedCategoryId, searchQuery, selectedRoleId]
  );

  const toggleCapabilityDetails = (capId) => {
    setExpandedCapabilityIds((prev) => ({
      ...prev,
      [capId]: !prev[capId],
    }));
  };

  const toggleCategoryCollapse = (catId) => {
    setCollapsedCategories((prev) => ({
      ...prev,
      [catId]: !prev[catId],
    }));
  };

  const setAllCategoriesCollapsed = (collapsed) => {
    if (!collapsed) {
      setCollapsedCategories({});
      return;
    }
    const next = {};
    filteredCategories.forEach((cat) => {
      next[cat.id] = true;
    });
    setCollapsedCategories(next);
  };

  const handleRoleCardClick = (roleId) => {
    setSelectedRoleId((prev) => (prev === roleId ? 'all' : roleId));
    if (matrixRef.current && typeof matrixRef.current.scrollIntoView === 'function') {
      matrixRef.current.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  };

  return (
    <section
      className={`bg-white dark:bg-[#1a1b32] rounded-2xl p-6 lg:p-8 border border-[#E5E5EF] dark:border-[#2e2f41] shadow-xs flex flex-col space-y-6 ${
        !isActive ? 'hidden' : ''
      }`}
      id="roles-section"
      aria-labelledby="roles-permissions-heading"
    >
      {/* Header & Read-Only Governance Pill */}
      <div className="flex flex-col md:flex-row md:items-start justify-between gap-4">
        <div className="max-w-3xl">
          <h2
            id="roles-permissions-heading"
            className="text-xl font-bold text-[#141529] dark:text-white tracking-tight"
          >
            Roles &amp; Permissions
          </h2>
          <p className="text-sm text-[#5C5C70] dark:text-[#a0a0b8] mt-1">
            Overview of workspace roles, project-level access roles, and conditional governance policies
            {rbacData?.organization_name ? ` for ${rbacData.organization_name}` : ''}.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2 self-start">
          {rbacData?.caller_role && (
            <span className="px-3 py-1.5 rounded-lg bg-[#F5F4FC] dark:bg-[#242542] text-xs font-semibold text-[#5C5C70] dark:text-[#cabeff]">
              Your Role:{' '}
              <strong className="text-[#6040F0] dark:text-white">
                {getOrgRoleMeta(rbacData.caller_role, orgRoles).label}
              </strong>
            </span>
          )}
          <div className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-[#eeecff] dark:bg-[#2e2f41] text-[#6040F0] dark:text-[#cabeff] text-xs font-bold">
            <Lock className="w-3.5 h-3.5" />
            <span>Managed Access Policy</span>
          </div>
        </div>
      </div>

      {/* Loading State */}
      {loading ? (
        <div className="space-y-6 animate-pulse" data-testid="rbac-loading-state">
          <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
            {[1, 2, 3].map((idx) => (
              <div
                key={idx}
                className="bg-[#F9F9FB] dark:bg-[#141529] rounded-xl p-5 border border-[#E5E5EF] dark:border-[#2e2f41] space-y-3"
              >
                <div className="h-4 w-20 rounded bg-[#E5E5EF] dark:bg-[#2e2f41]" />
                <div className="h-5 w-36 rounded bg-[#E5E5EF] dark:bg-[#2e2f41]" />
                <div className="h-12 w-full rounded bg-[#E5E5EF] dark:bg-[#2e2f41]" />
              </div>
            ))}
          </div>
          <div className="h-64 w-full rounded-xl bg-[#F9F9FB] dark:bg-[#141529] border border-[#E5E5EF] dark:border-[#2e2f41]" />
        </div>
      ) : loadError ? (
        /* Error State */
        <div
          className="bg-[#ffdad6]/30 dark:bg-[#93000a]/20 border border-[#F55354]/40 rounded-2xl p-8 flex flex-col items-center text-center max-w-2xl mx-auto my-4 space-y-4"
          role="alert"
        >
          <div className="w-14 h-14 rounded-2xl bg-[#F55354]/10 flex items-center justify-center text-[#F55354]">
            <AlertCircle className="w-7 h-7" />
          </div>
          <div className="space-y-1.5">
            <h3 className="text-lg font-bold text-[#141529] dark:text-white">
              Unable to Load Roles &amp; Permissions
            </h3>
            <p className="text-sm text-[#5C5C70] dark:text-[#a0a0b8] max-w-md">{loadError}</p>
          </div>
          <button
            type="button"
            onClick={onRetryLoad}
            className="px-5 py-2 bg-[#6040F0] hover:bg-[#5639D8] text-white rounded-xl text-sm font-bold shadow-xs transition-all flex items-center gap-2 cursor-pointer"
          >
            <RefreshCw className="w-4 h-4" />
            <span>Retry</span>
          </button>
        </div>
      ) : !rbacData || orgRoles.length === 0 ? (
        /* Empty State */
        <div className="bg-[#F9F9FB] dark:bg-[#141529] rounded-2xl p-10 border border-[#E5E5EF] dark:border-[#2e2f41] flex flex-col items-center text-center max-w-2xl mx-auto my-4 space-y-4">
          <div className="w-14 h-14 rounded-2xl bg-[#eeecff] dark:bg-[#2e2f41] flex items-center justify-center text-[#6040F0]">
            <ShieldCheck className="w-7 h-7" />
          </div>
          <div className="space-y-1.5">
            <h3 className="text-lg font-bold text-[#141529] dark:text-white">
              No Role Metadata Available
            </h3>
            <p className="text-sm text-[#5C5C70] dark:text-[#a0a0b8] max-w-md">
              Authorization definitions could not be loaded for this organization.
            </p>
          </div>
          <button
            type="button"
            onClick={onRetryLoad}
            className="px-5 py-2 bg-[#6040F0] hover:bg-[#5639D8] text-white rounded-xl text-sm font-bold shadow-xs transition-all flex items-center gap-2 cursor-pointer"
          >
            <RefreshCw className="w-4 h-4" />
            <span>Reload</span>
          </button>
        </div>
      ) : (
        <div className="space-y-6">
          {/* Organization-Level Roles Overview Cards */}
          <div className="space-y-3">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <Shield className="w-4 h-4 text-[#6040F0]" />
                <h3 className="text-base font-bold text-[#141529] dark:text-white">
                  Organization-Level Roles ({orgRoles.length})
                </h3>
              </div>
              <span className="text-xs text-[#9C9CA9]">
                Total active members in organization: <strong className="text-[#141529] dark:text-white">{rbacData.total_active_members ?? 0}</strong> • Click a card to filter matrix
              </span>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
              {orgRoles.map((role) => {
                const isSelected = selectedRoleId === role.id;
                return (
                  <button
                    key={role.id}
                    type="button"
                    onClick={() => handleRoleCardClick(role.id)}
                    aria-pressed={isSelected}
                    className={`text-left bg-[#F9F9FB] dark:bg-[#141529] rounded-xl p-4 border transition-all flex flex-col justify-between space-y-3 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#6040F0] ${
                      isSelected
                        ? 'border-[#6040F0] ring-2 ring-[#6040F0]/20 bg-[#eeecff]/30 dark:bg-[#242542]'
                        : 'border-[#E5E5EF] dark:border-[#2e2f41] hover:border-[#6040F0]/50'
                    }`}
                  >
                    <div className="space-y-2 w-full">
                      <div className="flex items-center justify-between gap-2">
                        <span
                          className={`px-2.5 py-0.5 rounded-full text-[11px] font-bold uppercase tracking-wider ${
                            role.hierarchy_rank >= 80
                              ? 'bg-[#6040F0] text-white'
                              : role.hierarchy_rank >= 60
                              ? 'bg-[#eeecff] dark:bg-[#2e2f41] text-[#6040F0] dark:text-[#cabeff]'
                              : 'bg-white dark:bg-[#1a1b32] text-[#5C5C70] dark:text-[#a0a0b8] border border-[#E5E5EF] dark:border-[#2e2f41]'
                          }`}
                        >
                          {role.tier}
                        </span>
                        {isSelected && (
                          <span className="text-[11px] font-semibold text-[#6040F0] dark:text-[#cabeff]">
                            Filtered
                          </span>
                        )}
                      </div>

                      <h4 className="text-base font-bold text-[#141529] dark:text-white">
                        {role.label}
                      </h4>
                      <p className="text-xs text-[#5C5C70] dark:text-[#a0a0b8] leading-relaxed">
                        {role.description}
                      </p>
                    </div>

                    <div className="pt-2 border-t border-[#E5E5EF] dark:border-[#2e2f41] w-full flex items-center justify-between text-xs">
                      <span className="flex items-center gap-1.5 text-[#141529] dark:text-[#eeecff] font-semibold">
                        <Users className="w-3.5 h-3.5 text-[#28C078]" />
                        <span>
                          {role.member_count} Assigned {role.member_count === 1 ? 'Member' : 'Members'}
                        </span>
                      </span>
                      <span className="text-[11px] text-[#9C9CA9]">
                        {isSelected ? 'Click to show all' : 'Filter matrix'}
                      </span>
                    </div>
                  </button>
                );
              })}
            </div>
          </div>

          {/* Project-Level Roles Summary */}
          <div className="bg-[#F9F9FB] dark:bg-[#141529] rounded-xl p-5 border border-[#E5E5EF] dark:border-[#2e2f41] space-y-3">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <FolderGit2 className="w-4 h-4 text-[#6040F0]" />
                <h3 className="text-sm font-bold text-[#141529] dark:text-white">
                  Project-Level Roles ({projectRoles.length})
                </h3>
              </div>
              <span className="text-xs text-[#9C9CA9]">
                Applies specifically within assigned projects
              </span>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
              {projectRoles.map((pr) => (
                <div
                  key={pr.id}
                  className="bg-white dark:bg-[#1a1b32] rounded-xl p-3.5 border border-[#E5E5EF] dark:border-[#2e2f41] flex flex-col justify-between space-y-2"
                >
                  <div className="space-y-1">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-bold text-[#141529] dark:text-white">
                        {pr.label}
                      </span>
                    </div>
                    <p className="text-[11px] text-[#5C5C70] dark:text-[#a0a0b8] leading-relaxed">
                      {pr.description}
                    </p>
                  </div>
                  <div className="flex items-center justify-between pt-1.5 border-t border-[#E5E5EF]/70 dark:border-[#2e2f41] text-[11px]">
                    <span className="font-semibold text-[#5C5C70] dark:text-[#cabeff]">
                      {pr.assignment_count} Project {pr.assignment_count === 1 ? 'Seat' : 'Seats'}
                    </span>
                    {pr.ticket_verify_close && (
                      <span className="px-1.5 py-0.5 rounded bg-[#28C078]/10 text-[#28C078] font-semibold">
                        Verify/Close
                      </span>
                    )}
                  </div>
                </div>
              ))}
            </div>
          </div>

          {/* Ticket Governance & Conditional Rules Summary */}
          {rbacData?.governance_rules?.creator_governance_summary && (
            <div className="p-4 rounded-xl bg-[#eeecff]/50 dark:bg-[#242542] border border-[#6040F0]/20 flex items-start gap-3">
              <ShieldCheck className="w-5 h-5 text-[#6040F0] shrink-0 mt-0.5" />
              <div className="space-y-1">
                <span className="text-xs font-bold text-[#141529] dark:text-white block">
                  Ticket Governance &amp; Restricted Project Boundaries
                </span>
                <p className="text-xs text-[#5C5C70] dark:text-[#a0a0b8] leading-relaxed">
                  {rbacData.governance_rules.creator_governance_summary}
                </p>
              </div>
            </div>
          )}

          {/* Operational Capability Matrix */}
          <div
            ref={matrixRef}
            className="bg-[#F9F9FB] dark:bg-[#141529] rounded-xl border border-[#E5E5EF] dark:border-[#2e2f41] flex flex-col scroll-mt-4"
          >
            {/* Sticky Matrix Toolbar: Filters + Compare All Roles + Expand/Collapse + Search + Legend */}
            <div className="sticky top-0 z-20 p-4 bg-white dark:bg-[#1a1b32] border-b border-[#E5E5EF] dark:border-[#2e2f41] rounded-t-xl space-y-3 shadow-2xs">
              <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
                <div className="flex flex-wrap items-center gap-2">
                  <div className="flex items-center gap-1.5 bg-[#F5F4FC] dark:bg-[#242542] px-3 py-1.5 rounded-lg border border-[#E5E5EF] dark:border-[#2e2f41]">
                    <Filter className="w-3.5 h-3.5 text-[#6040F0]" />
                    <select
                      aria-label="Filter by permission category"
                      value={selectedCategoryId}
                      onChange={(e) => setSelectedCategoryId(e.target.value)}
                      className="bg-transparent text-xs font-semibold text-[#141529] dark:text-white focus:outline-none cursor-pointer"
                    >
                      <option value="all">All Categories ({categories.length})</option>
                      {categories.map((cat) => (
                        <option key={cat.id} value={cat.id}>
                          {cat.label}
                        </option>
                      ))}
                    </select>
                  </div>

                  <div className="flex items-center gap-1.5 bg-[#F5F4FC] dark:bg-[#242542] px-3 py-1.5 rounded-lg border border-[#E5E5EF] dark:border-[#2e2f41]">
                    <Users className="w-3.5 h-3.5 text-[#6040F0]" />
                    <select
                      aria-label="Filter by role"
                      value={selectedRoleId}
                      onChange={(e) => setSelectedRoleId(e.target.value)}
                      className="bg-transparent text-xs font-semibold text-[#141529] dark:text-white focus:outline-none cursor-pointer"
                    >
                      <option value="all">All Roles ({orgRoles.length})</option>
                      {orgRoles.map((r) => (
                        <option key={r.id} value={r.id}>
                          {r.label}
                        </option>
                      ))}
                    </select>
                  </div>

                  <button
                    type="button"
                    onClick={() => setSelectedRoleId('all')}
                    className={`px-3 py-1.5 rounded-lg text-xs font-semibold flex items-center gap-1.5 border transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#6040F0] ${
                      selectedRoleId === 'all'
                        ? 'bg-[#6040F0] text-white border-[#6040F0]'
                        : 'bg-[#F5F4FC] dark:bg-[#242542] text-[#5C5C70] dark:text-[#cabeff] border-[#E5E5EF] dark:border-[#2e2f41] hover:border-[#6040F0]/50'
                    }`}
                  >
                    <Columns className="w-3.5 h-3.5" />
                    <span>Compare All Roles</span>
                  </button>

                  {filteredCategories.length > 0 && (
                    <button
                      type="button"
                      onClick={() => {
                        const anyCollapsed = filteredCategories.some((c) => Boolean(collapsedCategories[c.id]));
                        setAllCategoriesCollapsed(!anyCollapsed);
                      }}
                      className="px-2.5 py-1.5 rounded-lg text-xs font-semibold bg-[#F5F4FC] dark:bg-[#242542] text-[#5C5C70] dark:text-[#cabeff] border border-[#E5E5EF] dark:border-[#2e2f41] hover:border-[#6040F0]/50 transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#6040F0]"
                    >
                      {filteredCategories.some((c) => Boolean(collapsedCategories[c.id]))
                        ? 'Expand All Categories'
                        : 'Collapse All Categories'}
                    </button>
                  )}

                  {(selectedCategoryId !== 'all' || selectedRoleId !== 'all' || searchQuery) && (
                    <button
                      type="button"
                      onClick={() => {
                        setSelectedCategoryId('all');
                        setSelectedRoleId('all');
                        setSearchQuery('');
                      }}
                      className="px-2.5 py-1.5 rounded-lg text-xs font-semibold text-[#6040F0] hover:bg-[#eeecff] dark:hover:bg-[#2e2f41] transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#6040F0]"
                    >
                      Reset Filters
                    </button>
                  )}
                </div>

                <div className="relative flex items-center w-full lg:w-72">
                  <Search className="w-4 h-4 text-[#9C9CA9] absolute left-3 pointer-events-none" />
                  <input
                    type="text"
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    placeholder="Filter capabilities or conditions..."
                    aria-label="Search capabilities"
                    className="w-full h-9 pl-9 pr-3 rounded-lg bg-[#F9F9FB] dark:bg-[#141529] border border-[#E5E5EF] dark:border-[#2e2f41] text-xs text-[#141529] dark:text-white focus:outline-none focus:ring-2 focus:ring-[#6040F0]"
                  />
                </div>
              </div>

              {/* Legend */}
              <div className="flex flex-wrap items-center justify-between gap-2 pt-1 text-[11px] text-[#5C5C70] dark:text-[#a0a0b8]">
                <div className="flex flex-wrap items-center gap-3">
                  <span className="font-semibold text-[#9C9CA9] uppercase tracking-wider">Legend:</span>
                  <PermissionStatusPill status="allowed" />
                  <PermissionStatusPill status="restricted" />
                  <PermissionStatusPill status="conditional" />
                  <PermissionStatusPill status="not_allowed" />
                </div>
                <span className="text-[#9C9CA9]">
                  Click any category to collapse or expand; click &quot;Rules&quot; on conditional rows for details
                </span>
              </div>
            </div>

            {/* Matrix Table */}
            {filteredCategories.length === 0 ? (
              <div className="p-8 text-center text-sm text-[#9C9CA9]">
                No capabilities match the current filter criteria.
              </div>
            ) : (
              <div className="max-h-[640px] overflow-auto">
                <table className="w-full text-left border-collapse">
                  <thead className="sticky top-0 z-10 shadow-2xs">
                    <tr className="bg-[#F5F4FC] dark:bg-[#242542] text-[#5C5C70] dark:text-[#cabeff] text-[11px] uppercase tracking-wider font-bold border-b border-[#E5E5EF] dark:border-[#2e2f41]">
                      <th className="sticky left-0 z-20 bg-[#F5F4FC] dark:bg-[#242542] py-3 px-4 min-w-[260px]">
                        Operational Area / Capability
                      </th>
                      {visibleRoleColumns.map((role) => (
                        <th key={role.id} className="py-3 px-3 text-center min-w-[110px]">
                          {role.label}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#E5E5EF] dark:divide-[#2e2f41] text-xs">
                    {filteredCategories.map((cat) => {
                      const isCatCollapsed = Boolean(collapsedCategories[cat.id]);
                      return (
                      <React.Fragment key={cat.id}>
                        <tr className="bg-[#eeecff]/45 dark:bg-[#242542]/80">
                          <td
                            colSpan={1 + visibleRoleColumns.length}
                            className="py-0 px-0"
                          >
                            <button
                              type="button"
                              onClick={() => toggleCategoryCollapse(cat.id)}
                              aria-expanded={!isCatCollapsed}
                              className="w-full py-2 px-4 text-xs font-bold text-[#6040F0] dark:text-[#cabeff] flex items-center justify-between gap-2 hover:bg-[#eeecff]/80 dark:hover:bg-[#2e2f41] transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[#6040F0]"
                            >
                              <span>
                                {cat.label} ({cat.capabilities.length})
                              </span>
                              {isCatCollapsed ? (
                                <ChevronDown className="w-4 h-4 shrink-0" />
                              ) : (
                                <ChevronUp className="w-4 h-4 shrink-0" />
                              )}
                            </button>
                          </td>
                        </tr>
                        {!isCatCollapsed && cat.capabilities.map((cap) => {
                          const conditions = visibleRoleColumns
                            .map((r) => ({
                              roleLabel: r.label,
                              entry: cap.roles?.[r.id],
                            }))
                            .filter((item) => item.entry?.condition);
                          const hasConditions = conditions.length > 0;
                          const isExpanded = Boolean(expandedCapabilityIds[cap.id]);

                          return (
                            <React.Fragment key={cap.id}>
                              <tr className="bg-white dark:bg-[#1a1b32] hover:bg-[#F5F4FC]/60 dark:hover:bg-[#242542]/40 transition-colors">
                                <td className="py-3 px-4 align-top">
                                  <div className="flex items-start justify-between gap-2">
                                    <div>
                                      <span className="font-semibold text-[#141529] dark:text-white block">
                                        {cap.name}
                                      </span>
                                      <span className="text-[11px] text-[#9C9CA9] block mt-0.5">
                                        {cap.enforcement}
                                      </span>
                                    </div>
                                    {hasConditions && (
                                      <button
                                        type="button"
                                        onClick={() => toggleCapabilityDetails(cap.id)}
                                        className="px-2 py-1 rounded-md bg-[#F5F4FC] dark:bg-[#242542] text-[#6040F0] dark:text-[#cabeff] text-[11px] font-semibold flex items-center gap-1 shrink-0 cursor-pointer"
                                        aria-expanded={isExpanded}
                                      >
                                        <span>Rules</span>
                                        {isExpanded ? (
                                          <ChevronUp className="w-3 h-3" />
                                        ) : (
                                          <ChevronDown className="w-3 h-3" />
                                        )}
                                      </button>
                                    )}
                                  </div>
                                </td>
                                {visibleRoleColumns.map((role) => {
                                  const cell = cap.roles?.[role.id] || {
                                    status: 'not_allowed',
                                    summary: 'Not allowed',
                                  };
                                  return (
                                    <td
                                      key={role.id}
                                      className="py-3 px-3 text-center align-middle"
                                      title={cell.condition || cell.summary}
                                    >
                                      <PermissionStatusPill status={cell.status} />
                                    </td>
                                  );
                                })}
                              </tr>
                              {isExpanded && hasConditions && (
                                <tr className="bg-[#F9F9FB] dark:bg-[#141529]">
                                  <td
                                    colSpan={1 + visibleRoleColumns.length}
                                    className="px-4 py-3 border-t border-dashed border-[#E5E5EF] dark:border-[#2e2f41]"
                                  >
                                    <div className="space-y-1.5">
                                      <span className="text-[11px] font-bold uppercase tracking-wider text-[#6040F0] block">
                                        Permission Conditions
                                      </span>
                                      <ul className="space-y-1 text-xs text-[#5C5C70] dark:text-[#a0a0b8]">
                                        {conditions.map((c, idx) => (
                                          <li key={idx} className="flex items-start gap-2">
                                            <span className="font-semibold text-[#141529] dark:text-white shrink-0">
                                              {c.roleLabel}:
                                            </span>
                                            <span>{c.entry.condition}</span>
                                          </li>
                                        ))}
                                      </ul>
                                    </div>
                                  </td>
                                </tr>
                              )}
                              </React.Fragment>
                            );
                          })}
                      </React.Fragment>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}

            {/* Matrix Footer */}
            <div className="px-4 py-3 bg-white dark:bg-[#1a1b32] border-t border-[#E5E5EF] dark:border-[#2e2f41] flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs text-[#5C5C70] dark:text-[#a0a0b8]">
              <span className="flex items-center gap-2">
                <Lock className="w-3.5 h-3.5 text-[#6040F0]" />
                <span>
                  Permissions are securely enforced by the system across your organization and authorized projects.
                </span>
              </span>
            </div>
          </div>
        </div>
      )}
    </section>
  );
};

export default RolesPermissionsSection;
