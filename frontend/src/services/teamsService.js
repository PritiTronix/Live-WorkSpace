import { apiClient } from './api';

export const teamsService = {
  listTeams: async (params = {}) => {
    const response = await apiClient.get('/teams', { params });
    return response.data || [];
  },

  getTeam: async (teamId) => {
    const response = await apiClient.get(`/teams/${teamId}`);
    return response.data;
  },

  createTeam: async (payload) => {
    const response = await apiClient.post('/teams', payload);
    return response.data;
  },

  updateTeam: async (teamId, payload) => {
    const response = await apiClient.patch(`/teams/${teamId}`, payload);
    return response.data;
  },

  addTeamMembers: async (teamId, userIds = []) => {
    const response = await apiClient.post(`/teams/${teamId}/members`, { user_ids: userIds });
    return response.data;
  },

  removeTeamMember: async (teamId, userId) => {
    const response = await apiClient.delete(`/teams/${teamId}/members/${userId}`);
    return response.data;
  },
};

export default teamsService;
