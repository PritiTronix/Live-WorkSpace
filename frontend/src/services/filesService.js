import { apiClient } from './api';
import { resolveApiUrl } from '../utils/apiUrl';

export const filesService = {
  listFiles: async (params = {}) => {
    const response = await apiClient.get('/files', { params });
    return response.data;
  },

  getStats: async (params = {}) => {
    const response = await apiClient.get('/files/stats', { params });
    return response.data;
  },

  uploadFile: async (formData, onUploadProgress = null) => {
    const response = await apiClient.post('/files/upload', formData, {
      headers: {
        'Content-Type': 'multipart/form-data',
      },
      onUploadProgress: onUploadProgress
        ? (evt) => {
            if (evt.total) {
              const pct = Math.min(100, Math.round((evt.loaded * 100) / evt.total));
              onUploadProgress(pct, evt);
            }
          }
        : undefined,
    });
    return response.data;
  },

  registerExternalLink: async (projectId, payload) => {
    const response = await apiClient.post('/files', payload, {
      params: { project_id: projectId },
    });
    return response.data;
  },

  updateFile: async (fileId, payload) => {
    const response = await apiClient.patch(`/files/${fileId}`, payload);
    return response.data;
  },

  fetchPreviewBlob: async (fileId) => {
    const response = await apiClient.get(`/files/${fileId}/preview`, {
      responseType: 'blob',
    });
    return response.data;
  },

  fetchPreviewText: async (fileId) => {
    const response = await apiClient.get(`/files/${fileId}/preview`, {
      responseType: 'text',
      transformResponse: [(data) => data],
    });
    return response.data;
  },

  deleteFile: async (fileId) => {
    const response = await apiClient.delete(`/files/${fileId}`);
    return response.data;
  },

  getDownloadUrl: (fileId) => {
    return resolveApiUrl(`/api/v1/files/${fileId}/download`);
  },

  downloadFile: async (fileId, fileName = 'download') => {
    const response = await apiClient.get(`/files/${fileId}/download`, {
      responseType: 'blob',
    });
    const blob = new Blob([response.data]);
    const url = window.URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.setAttribute('download', fileName);
    document.body.appendChild(link);
    link.click();
    link.parentNode?.removeChild(link);
    window.URL.revokeObjectURL(url);
    return true;
  },
};

