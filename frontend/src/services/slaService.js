import { apiClient } from './api';

export const slaService = {
  getMetrics: async (config = {}) => {
    const res = await apiClient.get('/sla/metrics', config);
    return res.data;
  },

  getOverview: async (params = {}, config = {}) => {
    const res = await apiClient.get('/sla/overview', { params, ...config });
    return res.data;
  },

  exportOverviewCsv: async (params = {}) => {
    const res = await apiClient.get('/sla/overview/export', {
      params,
      responseType: 'blob',
    });
    const blob = new Blob([res.data], { type: 'text/csv;charset=utf-8;' });
    const url = window.URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    const stamp = new Date().toISOString().slice(0, 10);
    link.setAttribute('download', `sla-overview-${stamp}.csv`);
    document.body.appendChild(link);
    link.click();
    link.remove();
    window.URL.revokeObjectURL(url);
    return true;
  },

  getAlerts: async (params = {}, config = {}) => {
    const res = await apiClient.get('/sla/alerts', { params, ...config });
    return res.data;
  },

  evaluateAlerts: async () => {
    const res = await apiClient.post('/sla/evaluate-alerts');
    return res.data;
  },

  getPolicies: async () => {
    const res = await apiClient.get('/sla/policies');
    return res.data;
  },
};

export default slaService;
