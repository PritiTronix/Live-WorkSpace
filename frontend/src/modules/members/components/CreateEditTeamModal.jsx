import React, { useState, useEffect } from 'react';
import { X, Users, AlertCircle, Shield } from 'lucide-react';
import { membersService } from '../../../services/membersService';
import { teamsService } from '../../../services/teamsService';

export const CreateEditTeamModal = ({ isOpen, onClose, team = null, onSaved }) => {
  const isEdit = Boolean(team?.id);
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [leadId, setLeadId] = useState('');
  const [selectedMemberIds, setSelectedMemberIds] = useState([]);
  const [activeOrgMembers, setActiveOrgMembers] = useState([]);
  const [loadingMembers, setLoadingMembers] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState(null);

  useEffect(() => {
    if (!isOpen) return;
    setError(null);
    if (team) {
      setName(team.name || '');
      setDescription(team.description || '');
      setLeadId(team.lead_id || '');
      setSelectedMemberIds((team.members || []).map((m) => m.user_id));
    } else {
      setName('');
      setDescription('');
      setLeadId('');
      setSelectedMemberIds([]);
    }

    let cancelled = false;
    setLoadingMembers(true);
    membersService
      .listMembers()
      .then((res) => {
        if (cancelled) return;
        const rows = Array.isArray(res) ? res : (res?.data || []);
        const eligible = rows.filter((u) => u && u.is_active !== false && u.account_state !== 'inactive');
        setActiveOrgMembers(eligible);
      })
      .catch(() => {
        if (!cancelled) setError('Unable to load active organization members.');
      })
      .finally(() => {
        if (!cancelled) setLoadingMembers(false);
      });

    return () => {
      cancelled = true;
    };
  }, [isOpen, team]);

  useEffect(() => {
    if (!isOpen) return;
    const onKey = (e) => {
      if (e.key === 'Escape' && !submitting) onClose?.();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [isOpen, submitting, onClose]);

  if (!isOpen) return null;

  const toggleMember = (uid) => {
    setSelectedMemberIds((prev) =>
      prev.includes(uid) ? prev.filter((id) => id !== uid) : [...prev, uid]
    );
  };

  const handleSubmit = async (e) => {
    e.preventDefault();
    if (submitting) return;
    const cleanName = name.trim();
    if (cleanName.length < 2) {
      setError('Team / Squad name must be at least 2 characters.');
      return;
    }

    setSubmitting(true);
    setError(null);
    try {
      let saved;
      if (isEdit) {
        saved = await teamsService.updateTeam(team.id, {
          name: cleanName,
          description: description.trim() || null,
          lead_id: leadId || null,
        });
      } else {
        saved = await teamsService.createTeam({
          name: cleanName,
          description: description.trim() || null,
          lead_id: leadId || null,
          member_ids: selectedMemberIds,
        });
      }
      setSubmitting(false);
      onSaved?.(saved, isEdit);
      onClose?.();
    } catch (err) {
      const msg =
        err?.response?.data?.error?.message ||
        err?.response?.data?.detail?.message ||
        err?.response?.data?.detail ||
        'Failed to save team details.';
      setError(typeof msg === 'string' ? msg : 'Failed to save team details.');
      setSubmitting(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-inverse-surface/40 backdrop-blur-sm animate-fade-in">
      <div className="w-full max-w-lg bg-surface-card rounded-2xl border border-border-subtle shadow-2xl overflow-hidden">
        <div className="px-6 py-4 border-b border-border-subtle flex items-center justify-between">
          <div className="flex items-center gap-3">
            <div className="w-9 h-9 rounded-xl bg-primary/10 text-primary flex items-center justify-center">
              <Users className="w-5 h-5" />
            </div>
            <div>
              <h2 className="font-headline-sm text-headline-sm font-bold text-text-primary">
                {isEdit ? 'Edit Team / Squad' : 'Create Team / Squad'}
              </h2>
              <p className="font-body-sm text-body-sm text-text-secondary">
                {isEdit
                  ? 'Update squad identity, description, or designated lead'
                  : 'Organize active workspace members into functional squads'}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={submitting}
            className="p-2 rounded-lg text-text-muted hover:text-text-primary hover:bg-canvas-lavender transition-colors"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="p-6 space-y-4 max-h-[75vh] overflow-y-auto">
          {error && (
            <div className="p-3 rounded-xl bg-status-danger/10 border border-status-danger/20 text-status-danger text-body-sm flex items-center gap-2">
              <AlertCircle className="w-4 h-4 shrink-0" />
              <span>{error}</span>
            </div>
          )}

          <div>
            <label htmlFor="team-name-input" className="block font-label-md text-label-md font-semibold text-text-primary mb-1.5">
              Squad Name <span className="text-status-danger">*</span>
            </label>
            <input
              id="team-name-input"
              type="text"
              required
              maxLength={120}
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="e.g. Core Infrastructure & Cloud"
              className="w-full h-10 px-3 rounded-xl bg-canvas-default border border-border-subtle text-body-sm text-text-primary focus:outline-none focus:ring-2 focus:ring-primary/25 focus:border-primary"
            />
          </div>

          <div>
            <label htmlFor="team-desc-input" className="block font-label-md text-label-md font-semibold text-text-primary mb-1.5">
              Description
            </label>
            <textarea
              id="team-desc-input"
              rows={2}
              maxLength={1000}
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="Scope, domain ownership, or operational focus..."
              className="w-full px-3 py-2 rounded-xl bg-canvas-default border border-border-subtle text-body-sm text-text-primary focus:outline-none focus:ring-2 focus:ring-primary/25 focus:border-primary"
            />
          </div>

          <div>
            <label htmlFor="team-lead-select" className="block font-label-md text-label-md font-semibold text-text-primary mb-1.5">
              Designated Team Lead
            </label>
            <select
              id="team-lead-select"
              value={leadId}
              disabled={loadingMembers}
              onChange={(e) => setLeadId(e.target.value)}
              className="w-full h-10 px-3 rounded-xl bg-canvas-default border border-border-subtle text-body-sm text-text-primary focus:outline-none focus:ring-2 focus:ring-primary/25 focus:border-primary"
            >
              <option value="">No lead assigned</option>
              {activeOrgMembers.map((u) => (
                <option key={u.id} value={u.id}>
                  {u.display_name || u.full_name} ({u.role || 'member'})
                </option>
              ))}
            </select>
          </div>

          {!isEdit && (
            <div>
              <div className="flex items-center justify-between mb-1.5">
                <label className="font-label-md text-label-md font-semibold text-text-primary">
                  Initial Members ({selectedMemberIds.length} selected)
                </label>
                {loadingMembers && <span className="text-[11px] text-text-muted">Loading roster...</span>}
              </div>
              <div className="max-h-44 overflow-y-auto rounded-xl border border-border-subtle bg-canvas-default divide-y divide-border-subtle">
                {activeOrgMembers.length === 0 && !loadingMembers ? (
                  <p className="p-3 text-body-sm text-text-muted">No active organization members available.</p>
                ) : (
                  activeOrgMembers.map((u) => {
                    const checked = selectedMemberIds.includes(u.id) || leadId === u.id;
                    const isDesignatedLead = leadId === u.id;
                    return (
                      <label
                        key={u.id}
                        className="flex items-center justify-between px-3 py-2 hover:bg-canvas-lavender/50 cursor-pointer text-body-sm"
                      >
                        <div className="flex items-center gap-2.5 min-w-0">
                          <input
                            type="checkbox"
                            checked={checked}
                            disabled={isDesignatedLead}
                            onChange={() => toggleMember(u.id)}
                            className="w-4 h-4 rounded border-border-medium text-primary focus:ring-primary"
                          />
                          <div className="min-w-0">
                            <span className="block font-medium text-text-primary truncate">
                              {u.display_name || u.full_name}
                            </span>
                            <span className="block text-[11px] text-text-muted truncate">{u.email}</span>
                          </div>
                        </div>
                        <span className="text-[11px] text-text-secondary capitalize ml-2 shrink-0">
                          {isDesignatedLead ? 'Lead' : u.role || 'member'}
                        </span>
                      </label>
                    );
                  })
                )}
              </div>
            </div>
          )}

          <div className="flex items-start gap-2 text-[11px] text-text-muted bg-canvas-lavender/40 p-2.5 rounded-xl border border-border-subtle">
            <Shield className="w-4 h-4 text-primary shrink-0 mt-0.5" />
            <span>
              Squad membership organizes collaboration only and never grants automatic restricted-project access or elevates organization permissions.
            </span>
          </div>

          <div className="pt-2 flex items-center justify-end gap-2.5 border-t border-border-subtle">
            <button
              type="button"
              onClick={onClose}
              disabled={submitting}
              className="px-4 py-2 rounded-lg border border-border-subtle text-text-secondary hover:bg-canvas-lavender font-label-md text-label-md"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={submitting}
              className="px-5 py-2 rounded-lg bg-btn-primary hover:bg-primary-hover text-on-primary font-label-md text-label-md flex items-center gap-2 disabled:opacity-50 cursor-pointer"
            >
              {submitting ? 'Saving...' : isEdit ? 'Save Changes' : 'Create Squad'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};

export default CreateEditTeamModal;
