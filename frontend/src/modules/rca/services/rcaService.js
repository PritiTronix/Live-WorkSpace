import { apiClient } from '../../../services/api';

export const rcaService = {
  list: async (params = {}) => {
    const res = await apiClient.get('/rca', { params });
    return res.data || [];
  },
  listPaged: async (params = {}) => {
    const res = await apiClient.get('/rca/paged', { params });
    return res.data;
  },
  getEligibleTickets: async (params = {}) => {
    const res = await apiClient.get('/rca/eligible-tickets', { params });
    return res.data || [];
  },
  get: async (rcaId) => {
    const res = await apiClient.get(`/rca/${rcaId}`);
    return res.data;
  },
  listVersions: async (rcaId, params = {}) => {
    const res = await apiClient.get(`/rca/${rcaId}/versions`, { params });
    return res.data;
  },
  getVersion: async (rcaId, versionNumber) => {
    const res = await apiClient.get(`/rca/${rcaId}/versions/${versionNumber}`);
    return res.data;
  },
  create: async (data) => {
    const res = await apiClient.post('/rca', data);
    return res.data;
  },
  update: async (rcaId, data) => {
    const res = await apiClient.patch(`/rca/${rcaId}`, data);
    return res.data;
  },
  submit: async (rcaId, data = {}) => {
    const res = await apiClient.post(`/rca/${rcaId}/submit`, data);
    return res.data;
  },
  returnToDraft: async (rcaId, data = {}) => {
    const res = await apiClient.post(`/rca/${rcaId}/return-to-draft`, data);
    return res.data;
  },
  approve: async (rcaId, data = {}) => {
    const res = await apiClient.post(`/rca/${rcaId}/approve`, data);
    return res.data;
  },
  close: async (rcaId, data = {}) => {
    const res = await apiClient.post(`/rca/${rcaId}/close`, data);
    return res.data;
  },
  getTicketRca: async (ticketId) => {
    const res = await apiClient.get(`/rca/ticket/${ticketId}`);
    return res.data;
  },
  updateTicketRca: async (ticketId, data) => {
    const res = await apiClient.post(`/rca/ticket/${ticketId}`, data);
    return res.data;
  },
};

export default rcaService;
