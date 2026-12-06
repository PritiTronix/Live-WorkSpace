import React, { useEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  AlertCircle,
  AlertTriangle,
  Check,
  CheckCircle2,
  ShieldCheck,
  X,
} from 'lucide-react';
import Avatar from '../../../components/common/Avatar';
import { membersService } from '../../../services/membersService';
import { authService, getApiErrorMessage } from '../../../services/api';
import {
  canEditMemberRole,
  getAssignableOrgRoles,
  getOrgRoleMeta,
} from '../../roles-permissions/constants/roleDefinitions';

export const RoleEditorModal = ({
  isOpen,
  onClose,
  member,
  currentUser,
  backendRoleDefs = null,
  backendAssignableRoles = null,
  onRoleUpdated,
}) => {
  const currentMemberRole = String(member?.role || 'member').trim().toLowerCase();
  const callerRole = String(currentUser?.role || '').trim().toLowerCase();

  const assignableRoles = useMemo(
    () => getAssignableOrgRoles(callerRole, backendAssignableRoles),
    [callerRole, backendAssignableRoles]
  );

  const [selectedRole, setSelectedRole] = useState(currentMemberRole);
  const [confirming, setConfirming] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(null);

  useEffect(() => {
    if (isOpen && member) {
      setSelectedRole(String(member.role || 'member').trim().toLowerCase());
      setConfirming(false);
      setError(null);
    }
  }, [isOpen, member]);

  useEffect(() => {
    if (!isOpen) return;
    const handleEsc = (e) => {
      if (e.key === 'Escape' && !saving) {
        onClose?.();
      }
    };
    window.addEventListener('keydown', handleEsc);
    return () => window.removeEventListener('keydown', handleEsc);
  }, [isOpen, saving, onClose]);

  if (!isOpen || !member || typeof document === 'undefined') return null;

  const isAuthorized = canEditMemberRole(currentUser, member);
  const currentRoleMeta = getOrgRoleMeta(currentMemberRole, backendRoleDefs);
  const selectedRoleMeta = getOrgRoleMeta(selectedRole, backendRoleDefs);
  const isChanged = selectedRole !== currentMemberRole;
  const isAssignableSelection = assignableRoles.some((r) => r.id === selectedRole);

  const isPrivilegedChange =
    selectedRole === 'owner' ||
    selectedRole === 'admin' ||
    currentMemberRole === 'owner' ||
    currentMemberRole === 'admin' ||
    currentMemberRole === 'manager' ||
    currentMemberRole === 'lead';

  const handleSave = async (e) => {
    e?.preventDefault();
    if (!isAuthorized || !isChanged || !isAssignableSelection || saving) return;

    if (isPrivilegedChange && !confirming) {
      setConfirming(true);
      return;
    }

    try {
      setSaving(true);
      setError(null);
      const response = await membersService.updateMemberRole(member.id, selectedRole);
      const updatedRole = response?.user?.role || response?.updated_role || selectedRole;

      // Refresh authenticated user context if caller updated their own role
      if (currentUser?.id && currentUser.id === member.id) {
        try {
          await authService.getMe({ force: true });
        } catch {
          // Ignore non-fatal refresh error
        }
      }

      if (typeof window !== 'undefined') {
        window.dispatchEvent(
          new CustomEvent('member-role-updated', {
            detail: {
              userId: member.id,
              previousRole: currentMemberRole,
              role: updatedRole,
              member: { ...member, role: updatedRole },
            },
          })
        );
      }

      if (onRoleUpdated) {
        onRoleUpdated({ ...member, role: updatedRole }, response);
      }
      onClose?.();
    } catch (err) {
      setConfirming(false);
      setError(getApiErrorMessage(err, 'Failed to update member role.'));
    } finally {
      setSaving(false);
    }
  };

  return createPortal(
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Edit Member Role"
      onClick={(e) => {
        if (e.target === e.currentTarget && !saving) onClose?.();
      }}
      className="fixed inset-0 z-[110] flex items-center justify-center p-4 bg-[#141529]/60 backdrop-blur-sm animate-in fade-in duration-150 overflow-y-auto"
    >
      <div className="bg-white dark:bg-[#1a1b32] rounded-2xl max-w-lg w-full shadow-2xl border border-[#E5E5EF] dark:border-[#2e2f41] overflow-hidden flex flex-col my-auto">
        {/* Header */}
        <div className="px-6 py-4 bg-[#F5F4FC] dark:bg-[#242542] border-b border-[#E5E5EF] dark:border-[#2e2f41] flex items-center justify-between">
          <div className="flex items-center gap-2.5">
            <div className="w-9 h-9 rounded-xl bg-[#eeecff] dark:bg-[#2e2f41] flex items-center justify-center text-[#6040F0]">
              <ShieldCheck className="w-5 h-5" />
            </div>
            <div>
              <h3 className="text-base font-bold text-[#141529] dark:text-white">
                Manage Organization Role
              </h3>
              <p className="text-xs text-[#5C5C70] dark:text-[#a0a0b8]">
                Assign a system-supported organization role
              </p>
            </div>
          </div>
          <button
            type="button"
            disabled={saving}
            onClick={onClose}
            className="p-1.5 rounded-lg text-[#9C9CA9] hover:text-[#141529] dark:hover:text-white transition-colors cursor-pointer"
            aria-label="Close role editor"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Body */}
        <form onSubmit={handleSave} className="p-6 space-y-5">
          {/* Selected Member Summary */}
          <div className="p-3.5 rounded-xl bg-[#F9F9FB] dark:bg-[#141529] border border-[#E5E5EF] dark:border-[#2e2f41] flex items-center justify-between gap-3">
            <div className="flex items-center gap-3 min-w-0">
              <Avatar src={member.avatar_url} name={member.full_name} size="md" shape="rounded-xl" />
              <div className="min-w-0">
                <p className="text-sm font-bold text-[#141529] dark:text-white truncate">
                  {member.full_name || 'Team Member'}
                </p>
                <p className="text-xs text-[#9C9CA9] truncate">{member.email}</p>
              </div>
            </div>
            <div className="text-right shrink-0">
              <span className="text-[10px] uppercase tracking-wider font-bold text-[#9C9CA9] block mb-0.5">
                Current Role
              </span>
              <span className={`inline-block px-2.5 py-0.5 rounded-full text-xs font-bold ${currentRoleMeta.badgeClass}`}>
                {currentRoleMeta.label}
              </span>
            </div>
          </div>

          {!isAuthorized && (
            <div className="p-3.5 rounded-xl bg-amber-500/10 border border-amber-500/20 text-xs text-amber-700 dark:text-amber-400 flex items-start gap-2.5">
              <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
              <span>
                You do not have permission to modify this member&apos;s organization role.
              </span>
            </div>
          )}

          {error && (
            <div
              className="p-3.5 rounded-xl bg-[#F55354]/10 border border-[#F55354]/20 text-xs text-[#F55354] flex items-start gap-2.5"
              role="alert"
            >
              <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
              <span>{error}</span>
            </div>
          )}

          {/* Role Selector */}
          <div className="space-y-1.5">
            <label
              htmlFor="role-editor-select"
              className="block text-xs font-bold text-[#141529] dark:text-white"
            >
              Replacement Organization Role
            </label>
            <select
              id="role-editor-select"
              disabled={!isAuthorized || saving}
              value={selectedRole}
              onChange={(e) => {
                setSelectedRole(e.target.value);
                setConfirming(false);
                setError(null);
              }}
              className="w-full h-10 px-3 bg-[#F9F9FB] dark:bg-[#141529] text-[#141529] dark:text-white text-sm font-semibold rounded-lg border border-[#E5E5EF] dark:border-[#2e2f41] focus:outline-none focus:ring-2 focus:ring-[#6040F0] disabled:opacity-60"
            >
              {!isAssignableSelection && (
                <option value={currentMemberRole}>{currentRoleMeta.label} (Current)</option>
              )}
              {assignableRoles.map((roleOpt) => (
                <option key={roleOpt.id} value={roleOpt.id}>
                  {roleOpt.label} ({roleOpt.tier})
                </option>
              ))}
            </select>
          </div>

          {/* Selected Role Responsibilities Preview */}
          <div className="p-4 rounded-xl bg-[#F5F4FC] dark:bg-[#242542] border border-[#E5E5EF] dark:border-[#2e2f41] space-y-2.5">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-bold text-[#141529] dark:text-white">
                {selectedRoleMeta.label} Responsibilities
              </span>
              <span className="px-2 py-0.5 rounded-full bg-white dark:bg-[#1a1b32] text-[#6040F0] text-[10px] font-bold">
                {selectedRoleMeta.tier}
              </span>
            </div>
            <p className="text-xs text-[#5C5C70] dark:text-[#a0a0b8] leading-relaxed">
              {selectedRoleMeta.description}
            </p>
            {selectedRoleMeta.highlights?.length > 0 && (
              <ul className="space-y-1 pt-1">
                {selectedRoleMeta.highlights.map((item, idx) => (
                  <li
                    key={idx}
                    className="flex items-start gap-2 text-xs text-[#141529] dark:text-[#eeecff]"
                  >
                    <Check className="w-3.5 h-3.5 text-[#28C078] shrink-0 mt-0.5" />
                    <span>{item}</span>
                  </li>
                ))}
              </ul>
            )}
          </div>

          {/* Confirmation Step for Sensitive / Governance Changes */}
          {confirming && isChanged && (
            <div className="p-3.5 rounded-xl bg-amber-500/10 border border-amber-500/30 text-xs text-amber-800 dark:text-amber-300 space-y-1">
              <div className="flex items-center gap-2 font-bold">
                <AlertTriangle className="w-4 h-4 shrink-0" />
                <span>Confirm Role Change</span>
              </div>
              <p>
                You are about to change <strong>{member.full_name}</strong> from{' '}
                <strong>{currentRoleMeta.label}</strong> to <strong>{selectedRoleMeta.label}</strong>.
                This takes effect immediately for all future authorization checks and will be recorded in the audit log.
              </p>
            </div>
          )}

          {/* Footer Actions */}
          <div className="flex items-center justify-end gap-2.5 pt-2 border-t border-[#E5E5EF] dark:border-[#2e2f41]">
            <button
              type="button"
              disabled={saving}
              onClick={() => {
                if (confirming) {
                  setConfirming(false);
                } else {
                  onClose?.();
                }
              }}
              className="px-4 py-2 text-xs font-bold text-[#5C5C70] dark:text-[#cabeff] bg-[#F5F4FC] dark:bg-[#242542] hover:bg-[#eeecff] dark:hover:bg-[#2e2f41] rounded-lg transition-colors cursor-pointer disabled:opacity-50"
            >
              {confirming ? 'Back' : 'Cancel'}
            </button>
            <button
              type="submit"
              disabled={!isAuthorized || !isChanged || !isAssignableSelection || saving}
              className="px-4 py-2 bg-[#6040F0] hover:bg-[#5639D8] disabled:opacity-50 text-white text-xs font-bold rounded-lg shadow-xs transition-colors cursor-pointer flex items-center gap-1.5"
            >
              <CheckCircle2 className="w-3.5 h-3.5" />
              <span>
                {saving
                  ? 'Saving...'
                  : confirming
                  ? 'Confirm & Update Role'
                  : isPrivilegedChange && isChanged
                  ? 'Review & Confirm'
                  : 'Save Role Changes'}
              </span>
            </button>
          </div>
        </form>
      </div>
    </div>,
    document.body
  );
};

export default RoleEditorModal;
