import React, { useState, useEffect } from 'react';
import { X, UserPlus, UserMinus, AlertCircle, Crown } from 'lucide-react';
import { membersService } from '../../../services/membersService';
import { teamsService } from '../../../services/teamsService';

export const ManageTeamMembersModal = ({ isOpen, onClose, team, onUpdated }) => {
  const [orgMembers, setOrgMembers] = useState([]);
  const [selectedAddIds, setSelectedAddIds] = useState([]);
  const [loadingRoster, setLoadingRoster] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);

  useEffect(() => {
    if (!isOpen || !team) return;
    setError(null);
    setSelectedAddIds([]);
    let cancelled = false;
    setLoadingRoster(true);
    membersService
      .listMembers()
      .then((res) => {
        if (cancelled) return;
        const rows = Array.isArray(res) ? res : (res?.data || []);
        setOrgMembers(rows.filter((u) => u && u.is_active !== false && u.account_state !== 'inactive'));
      })
      .catch(() => {
        if (!cancelled) setError('Unable to load active organization members.');
      })
      .finally(() => {
        if (!cancelled) setLoadingRoster(false);
      });
    return () => {
      cancelled = true;
    };
  }, [isOpen, team]);

  if (!isOpen || !team) return null;

  const currentMembers = team.members || [];
  const existingUserIds = new Set(currentMembers.map((m) => m.user_id));
  const availableToAdd = orgMembers.filter((u) => !existingUserIds.has(u.id));

  const toggleAddUser = (uid) => {
    setSelectedAddIds((prev) =>
      prev.includes(uid) ? prev.filter((id) => id !== uid) : [...prev, uid]
    );
  };

  const handleAddSelected = async () => {
    if (!selectedAddIds.length || busy) return;
    setBusy(true);
    setError(null);
    try {
      const updated = await teamsService.addTeamMembers(team.id, selectedAddIds);
      setSelectedAddIds([]);
      setBusy(false);
      onUpdated?.(updated, 'Members added to squad.');
    } catch (err) {
      const msg =
        err?.response?.data?.error?.message ||
        err?.response?.data?.detail?.message ||
        err?.response?.data?.detail ||
        'Failed to add selected members.';
      setError(typeof msg === 'string' ? msg : 'Failed to add selected members.');
      setBusy(false);
    }
  };

  const handleRemoveMember = async (userId) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const updated = await teamsService.removeTeamMember(team.id, userId);
      setBusy(false);
      onUpdated?.(updated, 'Member removed from squad.');
    } catch (err) {
      const msg =
        err?.response?.data?.error?.message ||
        err?.response?.data?.detail?.message ||
        err?.response?.data?.detail ||
        'Failed to remove member from squad.';
      setError(typeof msg === 'string' ? msg : 'Failed to remove member from squad.');
      setBusy(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-inverse-surface/40 backdrop-blur-sm animate-fade-in">
      <div className="w-full max-w-lg bg-surface-card rounded-2xl border border-border-subtle shadow-2xl overflow-hidden">
        <div className="px-6 py-4 border-b border-border-subtle flex items-center justify-between">
          <div>
            <h2 className="font-headline-sm text-headline-sm font-bold text-text-primary">
              Manage Members — {team.name}
            </h2>
            <p className="font-body-sm text-body-sm text-text-secondary">
              Add or remove active organization members in this squad
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={busy}
            className="p-2 rounded-lg text-text-muted hover:text-text-primary hover:bg-canvas-lavender"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-6 space-y-5 max-h-[75vh] overflow-y-auto">
          {error && (
            <div className="p-3 rounded-xl bg-status-danger/10 border border-status-danger/20 text-status-danger text-body-sm flex items-center gap-2">
              <AlertCircle className="w-4 h-4 shrink-0" />
              <span>{error}</span>
            </div>
          )}

          {/* Current Squad Members */}
          <div>
            <h3 className="font-label-md text-label-md font-semibold text-text-primary mb-2">
              Current Members ({currentMembers.length})
            </h3>
            <div className="rounded-xl border border-border-subtle bg-canvas-default divide-y divide-border-subtle max-h-48 overflow-y-auto">
              {currentMembers.length === 0 ? (
                <p className="p-3 text-body-sm text-text-muted">No members in this squad yet.</p>
              ) : (
                currentMembers.map((m) => {
                  const isLead = team.lead_id === m.user_id;
                  return (
                    <div key={m.id} className="flex items-center justify-between px-3 py-2.5 text-body-sm">
                      <div className="min-w-0">
                        <div className="flex items-center gap-1.5">
                          <span className="font-medium text-text-primary truncate">
                            {m.user?.display_name || m.user?.full_name || m.user_id}
                          </span>
                          {isLead && (
                            <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-primary/10 text-primary text-[10px] font-bold">
                              <Crown className="w-3 h-3" /> Lead
                            </span>
                          )}
                        </div>
                        <span className="text-[11px] text-text-muted">{m.user?.email}</span>
                      </div>
                      <button
                        type="button"
                        disabled={busy || isLead}
                        onClick={() => handleRemoveMember(m.user_id)}
                        title={isLead ? 'Reassign squad lead before removing' : 'Remove from squad'}
                        className="px-2.5 py-1 rounded-lg text-xs font-semibold text-status-danger hover:bg-status-danger/10 disabled:opacity-40 flex items-center gap-1 cursor-pointer"
                      >
                        <UserMinus className="w-3.5 h-3.5" />
                        <span>Remove</span>
                      </button>
                    </div>
                  );
                })
              )}
            </div>
          </div>

          {/* Add Organization Members */}
          <div>
            <div className="flex items-center justify-between mb-2">
              <h3 className="font-label-md text-label-md font-semibold text-text-primary">
                Add Active Organization Members
              </h3>
              {loadingRoster && <span className="text-[11px] text-text-muted">Loading...</span>}
            </div>
            <div className="rounded-xl border border-border-subtle bg-canvas-default divide-y divide-border-subtle max-h-44 overflow-y-auto">
              {availableToAdd.length === 0 ? (
                <p className="p-3 text-body-sm text-text-muted">
                  All active organization members are already in this squad.
                </p>
              ) : (
                availableToAdd.map((u) => (
                  <label
                    key={u.id}
                    className="flex items-center justify-between px-3 py-2 hover:bg-canvas-lavender/50 cursor-pointer text-body-sm"
                  >
                    <div className="flex items-center gap-2.5 min-w-0">
                      <input
                        type="checkbox"
                        checked={selectedAddIds.includes(u.id)}
                        onChange={() => toggleAddUser(u.id)}
                        className="w-4 h-4 rounded border-border-medium text-primary focus:ring-primary"
                      />
                      <div className="min-w-0">
                        <span className="block font-medium text-text-primary truncate">
                          {u.display_name || u.full_name}
                        </span>
                        <span className="block text-[11px] text-text-muted truncate">{u.email}</span>
                      </div>
                    </div>
                    <span className="text-[11px] text-text-secondary capitalize">{u.role || 'member'}</span>
                  </label>
                ))
              )}
            </div>
          </div>

          <div className="pt-2 flex items-center justify-between border-t border-border-subtle">
            <button
              type="button"
              onClick={onClose}
              disabled={busy}
              className="px-4 py-2 rounded-lg border border-border-subtle text-text-secondary hover:bg-canvas-lavender font-label-md text-label-md"
            >
              Done
            </button>
            <button
              type="button"
              disabled={busy || selectedAddIds.length === 0}
              onClick={handleAddSelected}
              className="px-4 py-2 rounded-lg bg-btn-primary hover:bg-primary-hover text-on-primary font-label-md text-label-md flex items-center gap-1.5 disabled:opacity-40 cursor-pointer"
            >
              <UserPlus className="w-4 h-4" />
              <span>Add Selected ({selectedAddIds.length})</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};

export default ManageTeamMembersModal;
