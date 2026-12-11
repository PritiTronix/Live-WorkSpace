import React, { useState, useEffect, useCallback } from 'react';
import { Users, Plus, Edit3, UserPlus, Crown, Search } from 'lucide-react';
import { teamsService } from '../../../services/teamsService';
import CreateEditTeamModal from './CreateEditTeamModal';
import ManageTeamMembersModal from './ManageTeamMembersModal';
import Avatar from '../../../components/common/Avatar';
import { EmptyState, ErrorState } from '../../design-system';

export const SquadsTabSection = ({ isAdminOrOwner, onNotify }) => {
  const [teams, setTeams] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [searchQuery, setSearchQuery] = useState('');

  const [createOpen, setCreateOpen] = useState(false);
  const [editingTeam, setEditingTeam] = useState(null);
  const [managingTeam, setManagingTeam] = useState(null);

  const fetchTeams = useCallback(async () => {
    try {
      setLoading(true);
      setError(null);
      const data = await teamsService.listTeams();
      setTeams(Array.isArray(data) ? data : []);
    } catch (err) {
      console.error('Failed to load teams/squads:', err);
      setError('Unable to load organization squads. Please try again.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    fetchTeams();
    const handleTeamUpdated = () => fetchTeams();
    const handleOrgOrUserUpdated = () => {
      setCreateOpen(false);
      setEditingTeam(null);
      setManagingTeam(null);
      fetchTeams();
    };
    window.addEventListener('team-updated', handleTeamUpdated);
    window.addEventListener('auth-user-updated', handleOrgOrUserUpdated);
    return () => {
      window.removeEventListener('team-updated', handleTeamUpdated);
      window.removeEventListener('auth-user-updated', handleOrgOrUserUpdated);
    };
  }, [fetchTeams]);

  const filteredTeams = teams.filter((t) => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return true;
    return (
      (t.name || '').toLowerCase().includes(q) ||
      (t.description || '').toLowerCase().includes(q) ||
      (t.lead?.full_name || '').toLowerCase().includes(q)
    );
  });

  if (loading) {
    return (
      <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
        {[1, 2, 3].map((i) => (
          <div key={i} className="h-44 rounded-2xl bg-white dark:bg-[#1a1b32] border border-[#E5E5EF] dark:border-[#2e2f41] animate-pulse p-5" />
        ))}
      </div>
    );
  }

  if (error) {
    return (
      <ErrorState
        title="Unable to load teams"
        description={error}
        onRetry={fetchTeams}
      />
    );
  }

  return (
    <div className="space-y-5">
      {/* Toolbar */}
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
        <div className="relative flex-1 max-w-sm">
          <Search className="w-4 h-4 text-[#9C9CA9] absolute left-3 top-1/2 -translate-y-1/2" />
          <input
            type="text"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="Search squads by name or lead..."
            className="w-full h-10 pl-9 pr-3 rounded-xl bg-white dark:bg-[#1a1b32] border border-[#E5E5EF] dark:border-[#2e2f41] text-sm text-[#141529] dark:text-white focus:outline-none focus:ring-2 focus:ring-[#6040F0]/30"
          />
        </div>
        {isAdminOrOwner && (
          <button
            type="button"
            onClick={() => {
              setEditingTeam(null);
              setCreateOpen(true);
            }}
            className="h-10 px-4 bg-[#6040F0] hover:bg-[#5639D8] text-white rounded-lg text-sm font-bold flex items-center gap-2 shadow-sm transition-all cursor-pointer"
          >
            <Plus className="w-4 h-4" />
            <span>Create Team / Squad</span>
          </button>
        )}
      </div>

      {filteredTeams.length === 0 ? (
        <EmptyState
          icon="groups"
          title={teams.length === 0 ? 'No squads configured yet' : 'No matching squads'}
          description={
            teams.length === 0
              ? 'Group active workspace members into functional squads with a designated team lead.'
              : 'Try adjusting your squad search query.'
          }
          actionLabel={teams.length === 0 && isAdminOrOwner ? 'Create Team / Squad' : undefined}
          onAction={
            teams.length === 0 && isAdminOrOwner
              ? () => {
                  setEditingTeam(null);
                  setCreateOpen(true);
                }
              : undefined
          }
        />
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
          {filteredTeams.map((team) => (
            <div
              key={team.id}
              className="rounded-2xl bg-white dark:bg-[#1a1b32] border border-[#E5E5EF] dark:border-[#2e2f41] p-5 shadow-xs hover:border-[#6040F0]/40 transition-all flex flex-col justify-between gap-4"
            >
              <div className="space-y-3">
                <div className="flex items-start justify-between gap-3">
                  <div className="flex items-center gap-2.5 min-w-0">
                    <div className="w-9 h-9 rounded-xl bg-[#eeecff] dark:bg-[#2e2f41] text-[#6040F0] flex items-center justify-center shrink-0">
                      <Users className="w-4 h-4" />
                    </div>
                    <div className="min-w-0">
                      <h3 className="font-bold text-base text-[#141529] dark:text-white truncate">
                        {team.name}
                      </h3>
                      <span className="text-xs text-[#9C9CA9]">
                        {team.member_count} {team.member_count === 1 ? 'member' : 'members'}
                      </span>
                    </div>
                  </div>
                  {isAdminOrOwner && (
                    <div className="flex items-center gap-1 shrink-0">
                      <button
                        type="button"
                        onClick={() => {
                          setEditingTeam(team);
                          setCreateOpen(true);
                        }}
                        title="Edit squad"
                        className="p-1.5 rounded-lg text-[#5C5C70] hover:text-[#6040F0] hover:bg-[#F5F4FC] dark:hover:bg-[#242542] cursor-pointer"
                      >
                        <Edit3 className="w-4 h-4" />
                      </button>
                      <button
                        type="button"
                        onClick={() => setManagingTeam(team)}
                        title="Manage squad members"
                        className="p-1.5 rounded-lg text-[#5C5C70] hover:text-[#6040F0] hover:bg-[#F5F4FC] dark:hover:bg-[#242542] cursor-pointer"
                      >
                        <UserPlus className="w-4 h-4" />
                      </button>
                    </div>
                  )}
                </div>

                <p className="text-xs text-[#5C5C70] dark:text-[#a0a0b8] line-clamp-2 min-h-[2rem]">
                  {team.description || 'No squad description added.'}
                </p>

                <div className="pt-2 border-t border-[#E5E5EF] dark:border-[#2e2f41] flex items-center justify-between gap-2">
                  <span className="text-[11px] font-semibold text-[#9C9CA9] uppercase tracking-wider flex items-center gap-1">
                    <Crown className="w-3.5 h-3.5 text-[#6040F0]" /> Lead
                  </span>
                  {team.lead ? (
                    <div className="flex items-center gap-1.5 min-w-0">
                      <Avatar
                        src={team.lead.avatar_url}
                        name={team.lead.display_name || team.lead.full_name}
                        size="xs"
                      />
                      <span className="text-xs font-semibold text-[#141529] dark:text-white truncate">
                        {team.lead.display_name || team.lead.full_name}
                      </span>
                    </div>
                  ) : (
                    <span className="text-xs text-[#9C9CA9]">Unassigned</span>
                  )}
                </div>
              </div>

              {/* Members preview */}
              <div className="flex flex-wrap gap-1.5">
                {(team.members || []).slice(0, 4).map((m) => (
                  <span
                    key={m.id}
                    className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-[#F5F4FC] dark:bg-[#242542] text-[11px] font-medium text-[#5C5C70] dark:text-[#cabeff]"
                  >
                    {m.user?.display_name || m.user?.full_name}
                  </span>
                ))}
                {(team.members || []).length > 4 && (
                  <span className="inline-flex items-center px-2 py-0.5 rounded-full bg-[#eeecff] dark:bg-[#2e2f41] text-[11px] font-bold text-[#6040F0]">
                    +{team.members.length - 4} more
                  </span>
                )}
              </div>
            </div>
          ))}
        </div>
      )}

      <CreateEditTeamModal
        isOpen={createOpen}
        onClose={() => {
          setCreateOpen(false);
          setEditingTeam(null);
        }}
        team={editingTeam}
        onSaved={(saved, isEdit) => {
          fetchTeams();
          onNotify?.(isEdit ? `Squad "${saved.name}" updated.` : `Squad "${saved.name}" created.`);
        }}
      />

      <ManageTeamMembersModal
        isOpen={Boolean(managingTeam)}
        onClose={() => setManagingTeam(null)}
        team={managingTeam}
        onUpdated={(updated, msg) => {
          setManagingTeam(updated);
          fetchTeams();
          onNotify?.(msg);
        }}
      />
    </div>
  );
};

export default SquadsTabSection;
