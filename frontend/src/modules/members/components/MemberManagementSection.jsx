import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  AlertCircle,
  Clock,
  ExternalLink,
  KeyRound,
  Mail,
  RefreshCw,
  Search,
  ShieldCheck,
  UserCheck,
  UserPlus,
  Users,
} from 'lucide-react';
import { membersService } from '../../../services/membersService';
import { getApiErrorMessage } from '../../../services/api';
import Avatar from '../../../components/common/Avatar';
import InviteMemberModal from './InviteMemberModal';
import MemberDetailDrawer from './MemberDetailDrawer';
import RoleEditorModal from './RoleEditorModal';
import JoinRequestsTable from './JoinRequestsTable';
import JoinCodeCard from './JoinCodeCard';
import {
  CANONICAL_ORG_ROLES,
  canEditMemberRole,
  getOrgRoleMeta,
  matchesRoleFilter,
} from '../../roles-permissions/constants/roleDefinitions';
import {
  PRESENCE_CONFIG,
  formatLastActive,
  normalizeDepartmentName,
} from '../../../constants/presence';

export const MemberManagementSection = ({
  isActive,
  currentUser,
  rbacData,
  onMembersOrRolesChanged,
  onNotify,
}) => {
  const navigate = useNavigate();

  const [members, setMembers] = useState([]);
  const [summaryData, setSummaryData] = useState(null);
  const [invitations, setInvitations] = useState([]);
  const [pendingRequestsCount, setPendingRequestsCount] = useState(0);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(null);

  const [subTab, setSubTab] = useState('directory'); // 'directory' | 'onboarding'
  const [searchQuery, setSearchQuery] = useState('');
  const [roleFilter, setRoleFilter] = useState('all');
  const [statusFilter, setStatusFilter] = useState('all');

  const [isInviteModalOpen, setIsInviteModalOpen] = useState(false);
  const [roleEditorMember, setRoleEditorMember] = useState(null);
  const [drawerMemberId, setDrawerMemberId] = useState(null);
  const [drawerMemberData, setDrawerMemberData] = useState(null);
  const [isDrawerOpen, setIsDrawerOpen] = useState(false);
  const [invActionId, setInvActionId] = useState(null);

  const callerRole = String(currentUser?.role || rbacData?.caller_role || '').trim().toLowerCase();
  const isOwnerOrAdmin = callerRole === 'owner' || callerRole === 'admin';
  const orgId = currentUser?.organization_id || rbacData?.organization_id;

  const fetchData = useCallback(async () => {
    try {
      setLoading(true);
      setLoadError(null);

      const requests = [
        membersService.listMembers(),
        membersService.getSummary(),
        membersService.listInvitations(),
      ];

      if (orgId && isOwnerOrAdmin) {
        requests.push(
          membersService
            .listJoinRequests(orgId, 'pending', 1, 100)
            .catch(() => null)
        );
      }

      const [mRes, sRes, invRes, reqRes] = await Promise.all(requests);
      const list = Array.isArray(mRes) ? mRes : mRes?.data || [];
      setMembers(list);
      setSummaryData(sRes || null);
      setInvitations(Array.isArray(invRes) ? invRes : []);
      if (reqRes) {
        setPendingRequestsCount(reqRes?.total ?? reqRes?.items?.length ?? 0);
      } else {
        setPendingRequestsCount(0);
      }
    } catch (err) {
      console.error('Failed to load workspace members:', err);
      setMembers([]);
      setSummaryData(null);
      setInvitations([]);
      setLoadError(getApiErrorMessage(err, 'Failed to load workspace members.'));
    } finally {
      setLoading(false);
    }
  }, [orgId, isOwnerOrAdmin]);

  useEffect(() => {
    fetchData();
  }, [fetchData]);

  useEffect(() => {
    const handleRoleEvent = (e) => {
      const { userId, role } = e.detail || {};
      if (userId && role) {
        setMembers((prev) => prev.map((m) => (m.id === userId ? { ...m, role } : m)));
        setDrawerMemberData((prev) => (prev?.id === userId ? { ...prev, role } : prev));
        membersService.getSummary().then((s) => s && setSummaryData(s)).catch(() => {});
      }
    };
    window.addEventListener('member-role-updated', handleRoleEvent);
    return () => window.removeEventListener('member-role-updated', handleRoleEvent);
  }, []);

  const activeCount =
    summaryData?.active_count ??
    members.filter((m) => m.account_state === 'active' || m.is_active !== false).length;
  const inactiveCount =
    summaryData?.inactive_count ??
    members.filter((m) => m.account_state === 'inactive' || m.is_active === false).length;
  const pendingInviteCount =
    summaryData?.pending_invitations_count ??
    summaryData?.pending_count ??
    invitations.length;

  const filteredMembers = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return members.filter((m) => {
      const matchesSearch =
        !q ||
        (m.full_name || '').toLowerCase().includes(q) ||
        (m.email || '').toLowerCase().includes(q) ||
        (m.title || '').toLowerCase().includes(q) ||
        (m.department || '').toLowerCase().includes(q);

      const matchesRole = matchesRoleFilter(m.role, roleFilter);

      const isActiveAccount = m.account_state === 'active' || m.is_active !== false;
      const matchesStatus =
        statusFilter === 'all' ||
        (statusFilter === 'active' && isActiveAccount) ||
        (statusFilter === 'inactive' && !isActiveAccount);

      return matchesSearch && matchesRole && matchesStatus;
    });
  }, [members, searchQuery, roleFilter, statusFilter]);

  const openMemberDrawer = (member) => {
    setDrawerMemberId(member.id);
    setDrawerMemberData(member);
    setIsDrawerOpen(true);
  };

  const handleMutationRefresh = (toastMsg) => {
    fetchData();
    onMembersOrRolesChanged?.();
    if (toastMsg) {
      onNotify?.(toastMsg);
    }
  };

  const handleResendOrgInvitation = async (invitationId) => {
    setInvActionId(invitationId);
    try {
      const res = await membersService.resendOrgInvitation(invitationId);
      fetchData();
      onNotify?.(res?.message || 'Invitation resent via email.');
    } catch (err) {
      onNotify?.(getApiErrorMessage(err, 'Failed to resend invitation.'), 'error');
    } finally {
      setInvActionId(null);
    }
  };

  const handleRevokeOrgInvitation = async (invitationId) => {
    setInvActionId(invitationId);
    try {
      await membersService.revokeOrgInvitation(invitationId);
      handleMutationRefresh('Invitation revoked.');
    } catch (err) {
      onNotify?.(getApiErrorMessage(err, 'Failed to revoke invitation.'), 'error');
    } finally {
      setInvActionId(null);
    }
  };

  return (
    <section
      className={`bg-white dark:bg-[#1a1b32] rounded-2xl p-6 lg:p-8 border border-[#E5E5EF] dark:border-[#2e2f41] shadow-xs flex flex-col space-y-6 ${
        !isActive ? 'hidden' : ''
      }`}
      id="members-settings-section"
      aria-labelledby="member-management-heading"
    >
      {/* Header */}
      <div className="flex flex-col md:flex-row md:items-start justify-between gap-4">
        <div className="max-w-3xl">
          <h2
            id="member-management-heading"
            className="text-xl font-bold text-[#141529] dark:text-white tracking-tight"
          >
            Member Management
          </h2>
          <p className="text-sm text-[#5C5C70] dark:text-[#a0a0b8] mt-1">
            Review workspace members, manage organization roles, send invitations, and oversee join requests
            {rbacData?.organization_name ? ` for ${rbacData.organization_name}` : ''}.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2.5 self-start">
          <button
            type="button"
            onClick={() => navigate('/workspace/members')}
            className="px-3.5 py-2 rounded-xl border border-[#E5E5EF] dark:border-[#2e2f41] bg-[#F9F9FB] dark:bg-[#141529] hover:bg-[#F5F4FC] dark:hover:bg-[#242542] text-xs font-bold text-[#5C5C70] dark:text-[#cabeff] flex items-center gap-1.5 transition-colors cursor-pointer"
          >
            <ExternalLink className="w-3.5 h-3.5" />
            <span>Open Team Directory</span>
          </button>

          {isOwnerOrAdmin && (
            <button
              type="button"
              onClick={() => setIsInviteModalOpen(true)}
              className="px-4 py-2 bg-[#6040F0] hover:bg-[#5639D8] text-white rounded-xl text-xs font-bold shadow-xs transition-all flex items-center gap-2 cursor-pointer"
            >
              <UserPlus className="w-4 h-4" />
              <span>Invite Member</span>
            </button>
          )}
        </div>
      </div>

      {/* Summary KPI Strip (Authoritative Backend Data Only) */}
      {!loading && !loadError && (
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
          <div className="bg-[#F9F9FB] dark:bg-[#141529] rounded-xl p-4 border border-[#E5E5EF] dark:border-[#2e2f41] flex items-center justify-between">
            <div>
              <span className="text-[11px] font-semibold text-[#9C9CA9] uppercase tracking-wider block">
                Active Members
              </span>
              <span className="text-xl font-extrabold text-[#141529] dark:text-white mt-0.5 block">
                {activeCount}
              </span>
            </div>
            <div className="w-9 h-9 rounded-lg bg-[#28C078]/10 text-[#28C078] flex items-center justify-center">
              <UserCheck className="w-4 h-4" />
            </div>
          </div>

          <div className="bg-[#F9F9FB] dark:bg-[#141529] rounded-xl p-4 border border-[#E5E5EF] dark:border-[#2e2f41] flex items-center justify-between">
            <div>
              <span className="text-[11px] font-semibold text-[#9C9CA9] uppercase tracking-wider block">
                Inactive / Suspended
              </span>
              <span className="text-xl font-extrabold text-[#141529] dark:text-white mt-0.5 block">
                {inactiveCount}
              </span>
            </div>
            <div className="w-9 h-9 rounded-lg bg-[#9C9CA9]/15 text-[#9C9CA9] flex items-center justify-center">
              <Users className="w-4 h-4" />
            </div>
          </div>

          <div className="bg-[#F9F9FB] dark:bg-[#141529] rounded-xl p-4 border border-[#E5E5EF] dark:border-[#2e2f41] flex items-center justify-between">
            <div>
              <span className="text-[11px] font-semibold text-[#9C9CA9] uppercase tracking-wider block">
                Pending Invitations
              </span>
              <span className="text-xl font-extrabold text-[#141529] dark:text-white mt-0.5 block">
                {pendingInviteCount}
              </span>
            </div>
            <div className="w-9 h-9 rounded-lg bg-[#eeecff] dark:bg-[#2e2f41] text-[#6040F0] flex items-center justify-center">
              <Mail className="w-4 h-4" />
            </div>
          </div>

          {isOwnerOrAdmin ? (
            <div className="bg-[#F9F9FB] dark:bg-[#141529] rounded-xl p-4 border border-[#E5E5EF] dark:border-[#2e2f41] flex items-center justify-between">
              <div>
                <span className="text-[11px] font-semibold text-[#9C9CA9] uppercase tracking-wider block">
                  Pending Join Requests
                </span>
                <span className="text-xl font-extrabold text-[#141529] dark:text-white mt-0.5 block">
                  {pendingRequestsCount}
                </span>
              </div>
              <div className="w-9 h-9 rounded-lg bg-[#F8A040]/15 text-[#F8A040] flex items-center justify-center">
                <KeyRound className="w-4 h-4" />
              </div>
            </div>
          ) : (
            <div className="bg-[#F9F9FB] dark:bg-[#141529] rounded-xl p-4 border border-[#E5E5EF] dark:border-[#2e2f41] flex items-center justify-between">
              <div>
                <span className="text-[11px] font-semibold text-[#9C9CA9] uppercase tracking-wider block">
                  Your Role
                </span>
                <span className="text-sm font-bold text-[#6040F0] dark:text-[#cabeff] mt-1 block">
                  {getOrgRoleMeta(callerRole || 'member', rbacData?.organization_roles).label}
                </span>
              </div>
              <div className="w-9 h-9 rounded-lg bg-[#eeecff] dark:bg-[#2e2f41] text-[#6040F0] flex items-center justify-center">
                <ShieldCheck className="w-4 h-4" />
              </div>
            </div>
          )}
        </div>
      )}

      {/* Sub-navigation for Owner/Admin (Directory vs Join Requests & Code) */}
      {isOwnerOrAdmin && !loading && !loadError && (
        <div className="flex items-center gap-2 border-b border-[#E5E5EF] dark:border-[#2e2f41] pb-3">
          <button
            type="button"
            onClick={() => setSubTab('directory')}
            className={`px-3.5 py-1.5 rounded-lg text-xs font-bold transition-colors cursor-pointer flex items-center gap-1.5 ${
              subTab === 'directory'
                ? 'bg-[#eeecff] dark:bg-[#2e2f41] text-[#6040F0] dark:text-white'
                : 'text-[#5C5C70] dark:text-[#a0a0b8] hover:bg-[#F5F4FC] dark:hover:bg-[#242542]'
            }`}
          >
            <Users className="w-3.5 h-3.5" />
            <span>Members &amp; Roles ({members.length})</span>
          </button>
          <button
            type="button"
            onClick={() => setSubTab('onboarding')}
            className={`px-3.5 py-1.5 rounded-lg text-xs font-bold transition-colors cursor-pointer flex items-center gap-1.5 ${
              subTab === 'onboarding'
                ? 'bg-[#eeecff] dark:bg-[#2e2f41] text-[#6040F0] dark:text-white'
                : 'text-[#5C5C70] dark:text-[#a0a0b8] hover:bg-[#F5F4FC] dark:hover:bg-[#242542]'
            }`}
          >
            <KeyRound className="w-3.5 h-3.5" />
            <span>Join Requests &amp; Code</span>
            {pendingRequestsCount > 0 && (
              <span className="px-1.5 py-0.5 rounded-full text-[10px] font-bold bg-[#6040F0] text-white">
                {pendingRequestsCount}
              </span>
            )}
          </button>
        </div>
      )}

      {/* Loading State */}
      {loading ? (
        <div className="space-y-4 animate-pulse" data-testid="members-settings-loading">
          <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
            {[1, 2, 3, 4].map((idx) => (
              <div
                key={idx}
                className="h-20 rounded-xl bg-[#F9F9FB] dark:bg-[#141529] border border-[#E5E5EF] dark:border-[#2e2f41]"
              />
            ))}
          </div>
          <div className="h-64 rounded-xl bg-[#F9F9FB] dark:bg-[#141529] border border-[#E5E5EF] dark:border-[#2e2f41]" />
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
              Unable to Load Workspace Members
            </h3>
            <p className="text-sm text-[#5C5C70] dark:text-[#a0a0b8] max-w-md">{loadError}</p>
          </div>
          <button
            type="button"
            onClick={fetchData}
            className="px-5 py-2 bg-[#6040F0] hover:bg-[#5639D8] text-white rounded-xl text-sm font-bold shadow-xs transition-all flex items-center gap-2 cursor-pointer"
          >
            <RefreshCw className="w-4 h-4" />
            <span>Retry</span>
          </button>
        </div>
      ) : subTab === 'onboarding' && isOwnerOrAdmin ? (
        <div className="space-y-6">
          <JoinCodeCard
            organizationId={orgId}
            onNotify={onNotify}
          />
          <JoinRequestsTable
            organizationId={orgId}
            onNotify={onNotify}
            onDecisionSuccess={() => handleMutationRefresh()}
          />
        </div>
      ) : (
        <div className="space-y-5">
          {/* Filter Toolbar */}
          <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
            <div className="relative flex-1 max-w-md">
              <Search className="w-4 h-4 text-[#9C9CA9] absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Search members by name, email, or department..."
                aria-label="Search workspace members"
                className="w-full h-10 pl-10 pr-4 bg-[#F9F9FB] dark:bg-[#141529] text-sm text-[#141529] dark:text-white rounded-xl border border-[#E5E5EF] dark:border-[#2e2f41] focus:outline-none focus:ring-2 focus:ring-[#6040F0]"
              />
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <select
                value={roleFilter}
                onChange={(e) => setRoleFilter(e.target.value)}
                aria-label="Filter workspace members by role"
                className="h-10 px-3 bg-[#F9F9FB] dark:bg-[#141529] text-[#141529] dark:text-white text-xs font-semibold rounded-xl border border-[#E5E5EF] dark:border-[#2e2f41] focus:outline-none cursor-pointer"
              >
                <option value="all">All Roles</option>
                {CANONICAL_ORG_ROLES.map((r) => (
                  <option key={r.id} value={r.id}>
                    {r.label}
                  </option>
                ))}
              </select>

              <select
                value={statusFilter}
                onChange={(e) => setStatusFilter(e.target.value)}
                aria-label="Filter workspace members by account state"
                className="h-10 px-3 bg-[#F9F9FB] dark:bg-[#141529] text-[#141529] dark:text-white text-xs font-semibold rounded-xl border border-[#E5E5EF] dark:border-[#2e2f41] focus:outline-none cursor-pointer"
              >
                <option value="all">All Account States</option>
                <option value="active">Active</option>
                <option value="inactive">Inactive</option>
              </select>

              {(searchQuery || roleFilter !== 'all' || statusFilter !== 'all') && (
                <button
                  type="button"
                  onClick={() => {
                    setSearchQuery('');
                    setRoleFilter('all');
                    setStatusFilter('all');
                  }}
                  className="px-3 h-10 rounded-xl text-xs font-semibold text-[#6040F0] hover:bg-[#eeecff] dark:hover:bg-[#2e2f41] transition-colors cursor-pointer"
                >
                  Reset
                </button>
              )}
            </div>
          </div>

          {/* Members Table */}
          {filteredMembers.length === 0 ? (
            <div className="bg-[#F9F9FB] dark:bg-[#141529] rounded-xl p-10 border border-[#E5E5EF] dark:border-[#2e2f41] text-center space-y-2">
              <Users className="w-8 h-8 text-[#9C9CA9] mx-auto" />
              <h3 className="text-sm font-bold text-[#141529] dark:text-white">
                No matching members found
              </h3>
              <p className="text-xs text-[#9C9CA9]">
                {members.length === 0
                  ? 'No active members have been added to this workspace yet.'
                  : 'Try adjusting your search or role filters.'}
              </p>
            </div>
          ) : (
            <div className="overflow-x-auto bg-[#F9F9FB] dark:bg-[#141529] rounded-xl border border-[#E5E5EF] dark:border-[#2e2f41]">
              <table className="w-full min-w-[700px] text-left text-xs">
                <thead className="bg-[#F5F4FC] dark:bg-[#242542] text-[#5C5C70] dark:text-[#cabeff] uppercase tracking-wider font-bold border-b border-[#E5E5EF] dark:border-[#2e2f41]">
                  <tr>
                    <th className="px-4 py-3">Member</th>
                    <th className="px-4 py-3">Organization Role</th>
                    <th className="px-4 py-3">Department</th>
                    <th className="px-4 py-3">Status</th>
                    <th className="px-4 py-3">Last Active</th>
                    <th className="px-4 py-3 text-right">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#E5E5EF] dark:divide-[#2e2f41] bg-white dark:bg-[#1a1b32]">
                  {filteredMembers.map((m) => {
                    const roleMeta = getOrgRoleMeta(m.role, rbacData?.organization_roles);
                    const isActiveAccount = m.account_state === 'active' || m.is_active !== false;
                    const presCfg = PRESENCE_CONFIG[m.presence?.toLowerCase()] || PRESENCE_CONFIG.offline;
                    const { label: deptLabel } = normalizeDepartmentName(m.department);
                    const lastActiveText = formatLastActive(m.last_active_at || m.last_active);
                    const isSelf = currentUser?.id && m.id === currentUser.id;
                    const canChangeRole = canEditMemberRole(currentUser, m);

                    return (
                      <tr
                        key={m.id}
                        className="hover:bg-[#F5F4FC]/60 dark:hover:bg-[#242542]/40 transition-colors"
                      >
                        <td className="px-4 py-3">
                          <div className="flex items-center gap-3">
                            <div className="relative">
                              <Avatar
                                src={m.avatar_url}
                                name={m.full_name}
                                size="md"
                                shape="rounded-lg"
                              />
                              <span
                                className={`absolute -bottom-0.5 -right-0.5 w-2.5 h-2.5 rounded-full ring-1 ring-white dark:ring-[#1a1b32] ${presCfg.dotClass}`}
                                title={`Presence: ${presCfg.label}`}
                              />
                            </div>
                            <div className="min-w-0">
                              <div className="flex items-center gap-1.5">
                                <span className="font-bold text-[#141529] dark:text-white truncate">
                                  {m.full_name || 'Team Member'}
                                </span>
                                {isSelf && (
                                  <span className="px-1.5 py-0.5 rounded bg-[#eeecff] dark:bg-[#2e2f41] text-[#6040F0] text-[10px] font-bold">
                                    You
                                  </span>
                                )}
                              </div>
                              <span className="text-[11px] text-[#9C9CA9] block truncate">
                                {m.email}
                              </span>
                            </div>
                          </div>
                        </td>
                        <td className="px-4 py-3">
                          <span
                            className={`inline-flex items-center px-2.5 py-0.5 rounded-full text-[11px] font-bold ${roleMeta.badgeClass}`}
                            title={roleMeta.description}
                          >
                            {roleMeta.label}
                          </span>
                        </td>
                        <td className="px-4 py-3 text-[#5C5C70] dark:text-[#cabeff]">
                          {deptLabel || '—'}
                        </td>
                        <td className="px-4 py-3">
                          <span
                            className={`inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-[11px] font-bold ${
                              isActiveAccount
                                ? 'bg-[#28C078]/15 text-[#28C078]'
                                : 'bg-[#9C9CA9]/15 text-[#9C9CA9]'
                            }`}
                          >
                            <span
                              className={`w-1.5 h-1.5 rounded-full ${
                                isActiveAccount ? 'bg-[#28C078]' : 'bg-[#9C9CA9]'
                              }`}
                            />
                            <span>{isActiveAccount ? 'Active' : 'Inactive'}</span>
                          </span>
                        </td>
                        <td className="px-4 py-3 text-[#9C9CA9]">
                          <span className="inline-flex items-center gap-1">
                            <Clock className="w-3 h-3" />
                            <span>{lastActiveText}</span>
                          </span>
                        </td>
                        <td className="px-4 py-3 text-right">
                          <div className="inline-flex items-center justify-end gap-2">
                            {canChangeRole && (
                              <button
                                type="button"
                                onClick={() => setRoleEditorMember(m)}
                                className="px-2.5 py-1 rounded-lg bg-[#F5F4FC] dark:bg-[#242542] hover:bg-[#eeecff] text-[#5C5C70] dark:text-[#cabeff] hover:text-[#6040F0] text-xs font-semibold transition-colors cursor-pointer"
                              >
                                Change Role
                              </button>
                            )}
                            <button
                              type="button"
                              onClick={() => openMemberDrawer(m)}
                              className="px-3 py-1 rounded-lg bg-[#eeecff] dark:bg-[#2e2f41] hover:bg-[#6040F0] hover:text-white text-[#6040F0] text-xs font-bold transition-all cursor-pointer"
                            >
                              Details
                            </button>
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}

          {/* Pending Invitations List */}
          {invitations.length > 0 && (
            <div className="bg-[#F9F9FB] dark:bg-[#141529] rounded-xl p-4 border border-[#E5E5EF] dark:border-[#2e2f41] space-y-3">
              <div className="flex items-center justify-between">
                <h3 className="text-xs font-bold uppercase tracking-wider text-[#5C5C70] dark:text-[#cabeff]">
                  Pending Invitations ({invitations.length})
                </h3>
              </div>
              <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5">
                {invitations.map((inv) => {
                  const roleMeta = getOrgRoleMeta(inv.role, rbacData?.organization_roles);
                  const isBusy = invActionId === inv.id;
                  return (
                    <div
                      key={inv.id}
                      className="bg-white dark:bg-[#1a1b32] rounded-xl px-3.5 py-2.5 border border-[#E5E5EF] dark:border-[#2e2f41] flex items-center justify-between gap-3 text-xs"
                    >
                      <div className="min-w-0">
                        <span className="font-semibold text-[#141529] dark:text-white block truncate">
                          {inv.email}
                        </span>
                        <span className="text-[11px] text-[#9C9CA9]">
                          Invited {inv.created_at ? new Date(inv.created_at).toLocaleDateString() : 'Pending'}
                        </span>
                      </div>
                      <div className="flex items-center gap-2 shrink-0">
                        <span
                          className={`px-2 py-0.5 rounded-full text-[11px] font-bold ${roleMeta.badgeClass}`}
                        >
                          {roleMeta.label}
                        </span>
                        {isOwnerOrAdmin && (
                          <>
                            <button
                              type="button"
                              disabled={isBusy}
                              onClick={() => handleResendOrgInvitation(inv.id)}
                              className="px-2 py-1 rounded-lg bg-[#eeecff] dark:bg-[#2e2f41] hover:bg-[#6040F0] hover:text-white text-[#6040F0] text-[11px] font-semibold transition-colors disabled:opacity-50 cursor-pointer"
                            >
                              {isBusy ? '...' : 'Resend'}
                            </button>
                            <button
                              type="button"
                              disabled={isBusy}
                              onClick={() => handleRevokeOrgInvitation(inv.id)}
                              className="px-2 py-1 rounded-lg bg-[#ffdad6]/50 hover:bg-[#F55354] hover:text-white text-[#ba1a1a] text-[11px] font-semibold transition-colors disabled:opacity-50 cursor-pointer"
                            >
                              Revoke
                            </button>
                          </>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </div>
      )}

      {/* Invite Member Modal */}
      <InviteMemberModal
        isOpen={isInviteModalOpen}
        onClose={() => setIsInviteModalOpen(false)}
        onMemberInvited={(res) => {
          if (res?.email_accepted === false) {
            handleMutationRefresh(
              res?.message || 'Invitation saved, but email delivery failed. You can resend it from Pending Invitations.'
            );
          } else {
            handleMutationRefresh(res?.message || 'Member invitation successfully sent.');
          }
        }}
      />

      {/* Role Editor Modal */}
      <RoleEditorModal
        isOpen={Boolean(roleEditorMember)}
        onClose={() => setRoleEditorMember(null)}
        member={roleEditorMember}
        currentUser={currentUser}
        backendRoleDefs={rbacData?.organization_roles}
        backendAssignableRoles={rbacData?.assignable_roles}
        onRoleUpdated={() => handleMutationRefresh('Member role successfully updated.')}
      />

      {/* Member Detail Drawer */}
      <MemberDetailDrawer
        isOpen={isDrawerOpen}
        onClose={() => setIsDrawerOpen(false)}
        userId={drawerMemberId}
        memberData={drawerMemberData}
        onMemberUpdated={() => handleMutationRefresh('Member role successfully updated.')}
      />
    </section>
  );
};

export default MemberManagementSection;
