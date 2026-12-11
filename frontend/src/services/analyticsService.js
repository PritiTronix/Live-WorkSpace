import { apiClient } from './api';

const FORMAT_MIME_MAP = {
  csv: 'text/csv;charset=utf-8;',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pdf: 'application/pdf',
};

function _extractFilename(headers, fallbackName) {
  const disp = headers?.['content-disposition'] || headers?.['Content-Disposition'] || '';
  const match = disp.match(/filename\*?=(?:UTF-8'')?["']?([^"';]+)["']?/i);
  if (match && match[1]) {
    return match[1].trim();
  }
  return fallbackName;
}

export const analyticsService = {
  getDashboard: async (params = {}) => {
    const res = await apiClient.get('/analytics/dashboard', { params });
    return res.data;
  },

  getSummary: async () => {
    const res = await apiClient.get('/analytics/summary');
    return res.data;
  },

  exportReport: async (payload = {}) => {
    const fmt = (payload.format || 'csv').toLowerCase();
    try {
      const response = await apiClient.post('/analytics/export', payload, {
        responseType: 'blob',
      });
      const mimeType = FORMAT_MIME_MAP[fmt] || response.headers?.['content-type'] || 'application/octet-stream';
      const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
      const fallbackName = `analytics-report-${timestamp}.${fmt}`;
      const filename = _extractFilename(response.headers, fallbackName);

      const blob = new Blob([response.data], { type: mimeType });
      const url = window.URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.setAttribute('download', filename);
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      window.URL.revokeObjectURL(url);
      return { ok: true, filename, format: fmt };
    } catch (err) {
      if (err?.response?.data instanceof Blob) {
        try {
          const text = await err.response.data.text();
          const parsed = JSON.parse(text);
          err.parsedDetail = parsed?.error?.message || parsed?.detail || text;
        } catch {
          // keep original error if response body is not JSON
        }
      }
      throw err;
    }
  },
};
