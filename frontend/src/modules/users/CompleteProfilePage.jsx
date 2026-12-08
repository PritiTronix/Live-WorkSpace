import React, { useState, useEffect, useMemo } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  User,
  Briefcase,
  Building,
  Upload,
  Trash2,
  Phone,
  Sparkles,
  ArrowRight,
  CheckCircle2,
  AlertCircle,
  Loader2,
  FileText,
} from 'lucide-react';
import { apiClient, getApiErrorMessage } from '../../services/api';
import { settingsService } from '../../services/settingsService';
import { useAuth } from '../../context/AuthContext';
import { useToast } from '../../context/ToastContext';
import Avatar from '../../components/common/Avatar';
import { resolveApiUrl } from '../../utils/apiUrl';
import { calculateProfileCompletion } from '../../utils/profileCompletion';

const VALID_IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp'];
const VALID_IMAGE_EXTS = ['.jpg', '.jpeg', '.png', '.webp'];
const MAX_AVATAR_BYTES = 5 * 1024 * 1024;
const MAX_BIO_LENGTH = 500;

/**
 * CompleteProfilePage — Stitch Screen ID: `b1b381d1d8cb45e79db3dbffe5e7fadf` (Prompt 10)
 * Post-onboarding profile completion using real authenticated user data,
 * secure photo upload/preview/replacement/removal, persistent bio, and live completion calculation.
 */
export const CompleteProfilePage = () => {
  const navigate = useNavigate();
  const { user: authUser, refreshUser } = useAuth();
  const toast = useToast();
  const [loading, setLoading] = useState(false);
  const [fetching, setFetching] = useState(true);
  const [error, setError] = useState(null);
  const [fieldErrors, setFieldErrors] = useState({});
  const [success, setSuccess] = useState(false);

  const [formData, setFormData] = useState({
    full_name: authUser?.full_name || '',
    display_name: authUser?.display_name || '',
    title: authUser?.title || '',
    department: authUser?.department || '',
    phone: authUser?.phone || '',
    avatar_url: authUser?.avatar_url || '',
    bio: authUser?.bio || '',
  });

  const [selectedFile, setSelectedFile] = useState(null);
  const [previewUrl, setPreviewUrl] = useState(authUser?.avatar_url || null);
  const [avatarRemoved, setAvatarRemoved] = useState(false);
  const [uploadProgress, setUploadProgress] = useState(0);

  useEffect(() => {
    let active = true;
    const loadCurrentUser = async () => {
      try {
        setFetching(true);
        const res = await apiClient.get('/users/me');
        if (active && res.data) {
          setFormData({
            full_name: res.data.full_name || '',
            display_name: res.data.display_name || '',
            title: res.data.title || '',
            department: res.data.department || '',
            phone: res.data.phone || '',
            avatar_url: res.data.avatar_url || '',
            bio: res.data.bio || '',
          });
          setPreviewUrl(res.data.avatar_url || null);
          setAvatarRemoved(false);
        }
      } catch (err) {
        if (active) {
          setError(getApiErrorMessage(err, 'Unable to load your profile information.'));
        }
      } finally {
        if (active) setFetching(false);
      }
    };
    loadCurrentUser();
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    return () => {
      if (previewUrl && previewUrl.startsWith('blob:')) {
        URL.revokeObjectURL(previewUrl);
      }
    };
  }, [previewUrl]);

  const completion = useMemo(
    () =>
      calculateProfileCompletion(formData, {
        hasPendingAvatarFile: Boolean(selectedFile),
        avatarRemoved,
      }),
    [formData, selectedFile, avatarRemoved]
  );

  const handleChange = (e) => {
    const { name, value } = e.target;
    setFormData((prev) => ({ ...prev, [name]: value }));
    if (fieldErrors[name]) {
      setFieldErrors((prev) => {
        const next = { ...prev };
        delete next[name];
        return next;
      });
    }
  };

  const handleAvatarSelect = (e) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;

    setFieldErrors((prev) => {
      const next = { ...prev };
      delete next.avatar;
      return next;
    });

    const lowerName = (file.name || '').toLowerCase();
    const isSvg = (file.type || '').toLowerCase().includes('svg') || lowerName.endsWith('.svg');
    const hasValidExt = VALID_IMAGE_EXTS.some((ext) => lowerName.endsWith(ext));

    if (isSvg || !VALID_IMAGE_TYPES.includes(file.type) || !hasValidExt) {
      setFieldErrors((prev) => ({
        ...prev,
        avatar: 'Invalid file type. Only JPG, PNG, and WebP images are permitted (SVG is not supported).',
      }));
      return;
    }

    if (file.size === 0 || file.size > MAX_AVATAR_BYTES) {
      setFieldErrors((prev) => ({
        ...prev,
        avatar:
          file.size === 0
            ? 'Selected image file is empty.'
            : 'Image size exceeds the maximum allowed limit of 5MB.',
      }));
      return;
    }

    if (previewUrl && previewUrl.startsWith('blob:')) {
      URL.revokeObjectURL(previewUrl);
    }

    setSelectedFile(file);
    setAvatarRemoved(false);
    setPreviewUrl(URL.createObjectURL(file));
  };

  const handleRemoveAvatar = () => {
    if (previewUrl && previewUrl.startsWith('blob:')) {
      URL.revokeObjectURL(previewUrl);
    }
    setSelectedFile(null);
    setPreviewUrl(null);
    setAvatarRemoved(true);
    setFormData((prev) => ({ ...prev, avatar_url: '' }));
    setFieldErrors((prev) => {
      const next = { ...prev };
      delete next.avatar;
      return next;
    });
  };

  const validateClient = () => {
    const errors = {};
    if (!formData.full_name.trim()) {
      errors.full_name = 'Please provide your full legal or display name.';
    }
    if (formData.phone && formData.phone.trim()) {
      const e164Regex = /^\+[1-9]\d{1,14}$/;
      if (!e164Regex.test(formData.phone.trim())) {
        errors.phone = 'Phone number must be in valid E.164 format (e.g. +14155552671).';
      }
    }
    if (formData.bio && formData.bio.trim().length > MAX_BIO_LENGTH) {
      errors.bio = `Bio cannot exceed ${MAX_BIO_LENGTH} characters.`;
    }
    return errors;
  };

  const handleSubmit = async (e) => {
    e.preventDefault();
    setError(null);
    const errors = validateClient();
    if (Object.keys(errors).length > 0) {
      setFieldErrors(errors);
      return;
    }

    try {
      setLoading(true);
      setFieldErrors({});
      setUploadProgress(0);

      let finalAvatarUrl = formData.avatar_url;

      if (selectedFile) {
        try {
          const avatarRes = await settingsService.uploadAvatar(selectedFile, (pct) => {
            setUploadProgress(pct);
          });
          if (avatarRes?.avatar_url !== undefined) {
            finalAvatarUrl = avatarRes.avatar_url;
          }
        } catch (avatarErr) {
          const detail = avatarErr?.response?.data?.detail;
          setFieldErrors((prev) => ({
            ...prev,
            avatar:
              typeof detail === 'string'
                ? detail
                : 'Failed to upload profile photo. Only valid JPG, PNG, or WebP files under 5MB are allowed.',
          }));
          setLoading(false);
          return;
        }
      } else if (avatarRemoved) {
        await settingsService.deleteAvatar();
        finalAvatarUrl = null;
      }

      const updated = await settingsService.updateProfile({
        full_name: formData.full_name.trim(),
        display_name: formData.display_name.trim() || null,
        title: formData.title.trim() || null,
        department: formData.department.trim() || null,
        phone: formData.phone.trim() || null,
        bio: formData.bio.trim() || null,
      });

      const mergedUser = {
        ...updated,
        avatar_url: finalAvatarUrl !== undefined ? finalAvatarUrl : updated.avatar_url,
      };

      try {
        localStorage.setItem('user', JSON.stringify(mergedUser));
      } catch {
        // ignore storage errors
      }
      window.dispatchEvent(new CustomEvent('user-profile-updated', { detail: mergedUser }));
      window.dispatchEvent(new CustomEvent('auth-user-updated', { detail: mergedUser }));
      await refreshUser({ force: true, silent: true });

      setSuccess(true);
      toast.success('Profile updated successfully.');
      setTimeout(() => {
        navigate('/workspace/dashboard', { replace: true });
      }, 900);
    } catch (err) {
      if (err?.response?.status === 422 && Array.isArray(err?.response?.data?.detail)) {
        const mapped = {};
        err.response.data.detail.forEach((issue) => {
          const field = issue.loc && issue.loc.length > 0 ? issue.loc[issue.loc.length - 1] : 'general';
          mapped[field] = issue.msg || 'Invalid field value.';
        });
        setFieldErrors(mapped);
        toast.error('Please review the highlighted profile fields.');
      } else {
        const msg = getApiErrorMessage(err, 'Failed to update profile. Please try again.');
        setError(msg);
        toast.error(msg);
      }
    } finally {
      setLoading(false);
    }
  };

  if (fetching) {
    return (
      <div className="w-full max-w-xl mx-auto py-16 flex flex-col items-center justify-center gap-3">
        <Loader2 className="w-8 h-8 text-btn-primary animate-spin" />
        <p className="text-sm font-semibold text-text-secondary">
          Loading profile information...
        </p>
      </div>
    );
  }

  return (
    <div className="w-full max-w-2xl mx-auto py-6 px-3 sm:px-6 font-body">
      <div className="text-center mb-6">
        <div className="flex items-center justify-center gap-2 mb-3">
          <div className="w-10 h-10 rounded-xl bg-gradient-to-br from-[#6040F0] to-[#8C70FF] flex items-center justify-center text-white shadow-md">
            <Sparkles className="w-5 h-5" />
          </div>
          <span className="text-xl font-extrabold tracking-tight text-text-primary">
            Live Workspace
          </span>
        </div>
        <div className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-canvas-lavender border border-border-subtle text-primary text-[11px] font-bold uppercase tracking-wider mb-2.5">
          <span>Identity &amp; Presence</span>
        </div>
        <h1 className="text-2xl font-black text-text-primary">
          Complete Your Workspace Profile
        </h1>
        <p className="mt-1.5 text-sm text-text-secondary">
          Personalize your identity so teammates can recognize and collaborate with you.
        </p>
      </div>

      <div className="bg-surface-card py-7 px-5 sm:px-9 shadow-sm border border-border-subtle rounded-2xl space-y-6">
        {/* Live Calculated Profile Completion Progress */}
        <div className="p-4 rounded-xl bg-canvas-lavender border border-border-subtle space-y-2.5">
          <div className="flex items-center justify-between gap-2">
            <div>
              <span className="text-xs font-bold uppercase tracking-wider text-text-secondary block">
                Profile Completion
              </span>
              <span className="text-xs text-text-muted">
                {completion.completedCount} of {completion.totalCount} profile fields completed
              </span>
            </div>
            <span className="text-lg font-extrabold text-primary tabular-nums">
              {completion.percentage}%
            </span>
          </div>
          <div className="w-full h-2 rounded-full bg-border-subtle overflow-hidden">
            <div
              className="h-2 rounded-full bg-btn-primary transition-all duration-300"
              style={{ width: `${completion.percentage}%` }}
            />
          </div>
          {completion.missingFields.length > 0 && (
            <p className="text-[11px] text-text-secondary">
              Remaining: {completion.missingFields.map((f) => f.label).join(', ')}
            </p>
          )}
        </div>

        {error && (
          <div className="p-4 rounded-xl bg-[#EB3D54]/10 border border-[#EB3D54]/20 flex items-start gap-3 text-sm text-[#EB3D54]">
            <AlertCircle className="w-5 h-5 shrink-0 mt-0.5" />
            <span>{error}</span>
          </div>
        )}

        {success && (
          <div className="p-4 rounded-xl bg-[#28C078]/10 border border-[#28C078]/20 flex items-center gap-3 text-sm text-[#28C078] font-bold">
            <CheckCircle2 className="w-5 h-5 shrink-0" />
            <span>Profile updated successfully! Entering your workspace...</span>
          </div>
        )}

        <form onSubmit={handleSubmit} className="space-y-5">
          {/* Secure Avatar Upload, Preview, Replacement & Removal */}
          <div className="p-4 rounded-xl bg-canvas-main border border-border-subtle flex flex-col gap-3">
            <div className="flex flex-col sm:flex-row items-center justify-between gap-4">
              <div className="flex items-center gap-4">
                <Avatar
                  src={previewUrl && previewUrl.startsWith('blob:') ? previewUrl : resolveApiUrl(previewUrl)}
                  name={formData.full_name || authUser?.email || 'User'}
                  size="xl"
                  ring="ring-4 ring-[#6040F0]/20 border border-border-subtle"
                  className="w-16 h-16 text-xl"
                />
                <div>
                  <p className="text-sm font-bold text-text-primary">Profile Photo</p>
                  <p className="text-xs text-text-muted">JPG, PNG, or WebP • Max 5MB</p>
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <label className="h-9 px-3.5 rounded-lg bg-btn-primary hover:bg-primary-hover text-white text-xs font-bold shadow-xs transition-colors flex items-center gap-1.5 cursor-pointer">
                  <Upload className="w-4 h-4" />
                  <span>{previewUrl ? 'Replace Photo' : 'Upload Photo'}</span>
                  <input
                    type="file"
                    accept=".jpg,.jpeg,.png,.webp,image/jpeg,image/png,image/webp"
                    onChange={handleAvatarSelect}
                    className="hidden"
                  />
                </label>
                {previewUrl && (
                  <button
                    type="button"
                    onClick={handleRemoveAvatar}
                    className="h-9 px-3 rounded-lg bg-surface-card hover:bg-[#ffdad6]/40 text-[#ba1a1a] dark:text-[#ffb4ab] text-xs font-bold border border-border-subtle shadow-xs transition-colors flex items-center gap-1 cursor-pointer"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                    <span>Remove</span>
                  </button>
                )}
              </div>
            </div>

            {loading && selectedFile && uploadProgress > 0 && uploadProgress < 100 && (
              <div className="w-full">
                <div className="flex justify-between text-[11px] text-primary font-semibold mb-1">
                  <span>Uploading photo...</span>
                  <span>{uploadProgress}%</span>
                </div>
                <div className="w-full bg-border-subtle h-1.5 rounded-full overflow-hidden">
                  <div
                    className="bg-btn-primary h-1.5 rounded-full transition-all duration-150"
                    style={{ width: `${uploadProgress}%` }}
                  />
                </div>
              </div>
            )}

            {fieldErrors.avatar && (
              <p className="text-xs font-semibold text-[#ba1a1a] dark:text-[#ffb4ab]">{fieldErrors.avatar}</p>
            )}
          </div>

          {/* Full Name & Display Name */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <label className="block text-xs font-bold uppercase tracking-wider text-text-secondary mb-1.5">
                Full Legal Name <span className="text-[#EB3D54]">*</span>
              </label>
              <div className="relative">
                <User className="w-4 h-4 text-text-muted absolute left-3.5 top-1/2 -translate-y-1/2" />
                <input
                  type="text"
                  name="full_name"
                  required
                  value={formData.full_name}
                  onChange={handleChange}
                  placeholder="e.g. Maya Shah"
                  className="w-full pl-10 pr-4 py-2.5 rounded-xl border border-border-subtle bg-canvas-main text-text-primary text-sm font-semibold focus:outline-none focus:border-btn-primary transition-colors"
                />
              </div>
              {fieldErrors.full_name && (
                <p className="mt-1 text-xs font-semibold text-[#ba1a1a] dark:text-[#ffb4ab]">
                  {fieldErrors.full_name}
                </p>
              )}
            </div>

            <div>
              <label className="block text-xs font-bold uppercase tracking-wider text-text-secondary mb-1.5">
                Display Name
              </label>
              <input
                type="text"
                name="display_name"
                value={formData.display_name}
                onChange={handleChange}
                placeholder="e.g. Maya"
                className="w-full px-3.5 py-2.5 rounded-xl border border-border-subtle bg-canvas-main text-text-primary text-sm font-semibold focus:outline-none focus:border-btn-primary transition-colors"
              />
            </div>
          </div>

          {/* Job Title & Department */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <label className="block text-xs font-bold uppercase tracking-wider text-text-secondary mb-1.5">
                Job Role / Title
              </label>
              <div className="relative">
                <Briefcase className="w-4 h-4 text-text-muted absolute left-3.5 top-1/2 -translate-y-1/2" />
                <input
                  type="text"
                  name="title"
                  value={formData.title}
                  onChange={handleChange}
                  placeholder="e.g. SRE Lead"
                  className="w-full pl-10 pr-4 py-2.5 rounded-xl border border-border-subtle bg-canvas-main text-text-primary text-sm font-semibold focus:outline-none focus:border-btn-primary transition-colors"
                />
              </div>
            </div>

            <div>
              <label className="block text-xs font-bold uppercase tracking-wider text-text-secondary mb-1.5">
                Department / Squad
              </label>
              <div className="relative">
                <Building className="w-4 h-4 text-text-muted absolute left-3.5 top-1/2 -translate-y-1/2" />
                <input
                  type="text"
                  name="department"
                  value={formData.department}
                  onChange={handleChange}
                  placeholder="e.g. Platform & Reliability"
                  className="w-full pl-10 pr-4 py-2.5 rounded-xl border border-border-subtle bg-canvas-main text-text-primary text-sm font-semibold focus:outline-none focus:border-btn-primary transition-colors"
                />
              </div>
            </div>
          </div>

          {/* Direct Phone Number */}
          <div>
            <label className="block text-xs font-bold uppercase tracking-wider text-text-secondary mb-1.5">
              Contact Phone (Optional, E.164)
            </label>
            <div className="relative">
              <Phone className="w-4 h-4 text-text-muted absolute left-3.5 top-1/2 -translate-y-1/2" />
              <input
                type="tel"
                name="phone"
                value={formData.phone}
                onChange={handleChange}
                placeholder="e.g. +14155552671"
                className="w-full pl-10 pr-4 py-2.5 rounded-xl border border-border-subtle bg-canvas-main text-text-primary text-sm font-semibold focus:outline-none focus:border-btn-primary transition-colors"
              />
            </div>
            {fieldErrors.phone && (
              <p className="mt-1 text-xs font-semibold text-[#ba1a1a] dark:text-[#ffb4ab]">
                {fieldErrors.phone}
              </p>
            )}
          </div>

          {/* Bio */}
          <div>
            <div className="flex items-center justify-between mb-1.5">
              <label className="text-xs font-bold uppercase tracking-wider text-text-secondary flex items-center gap-1.5">
                <FileText className="w-3.5 h-3.5 text-text-muted" />
                <span>Bio / Focus Area</span>
              </label>
              <span className="text-[11px] text-text-muted tabular-nums">
                {(formData.bio || '').length}/{MAX_BIO_LENGTH}
              </span>
            </div>
            <textarea
              name="bio"
              rows={3}
              maxLength={MAX_BIO_LENGTH}
              value={formData.bio}
              onChange={handleChange}
              placeholder="Share your role focus, specialties, or working hours..."
              className="w-full px-3.5 py-2.5 rounded-xl border border-border-subtle bg-canvas-main text-text-primary text-sm focus:outline-none focus:border-btn-primary transition-colors resize-none"
            />
            {fieldErrors.bio && (
              <p className="mt-1 text-xs font-semibold text-[#ba1a1a] dark:text-[#ffb4ab]">
                {fieldErrors.bio}
              </p>
            )}
          </div>

          {/* Actions */}
          <div className="pt-2 flex flex-col sm:flex-row items-center gap-3">
            <button
              type="button"
              onClick={() => navigate('/workspace/dashboard', { replace: true })}
              disabled={loading || success}
              className="w-full sm:w-auto px-5 h-11 rounded-xl border border-border-subtle bg-surface-card hover:bg-canvas-lavender text-text-secondary hover:text-text-primary text-sm font-semibold transition-colors cursor-pointer disabled:opacity-60"
            >
              Skip for now
            </button>
            <button
              type="submit"
              disabled={loading || success}
              className="w-full sm:flex-1 h-11 rounded-xl bg-btn-primary hover:bg-primary-hover text-white text-sm font-bold flex items-center justify-center gap-2 shadow-sm transition-all active:scale-95 disabled:opacity-60 cursor-pointer"
            >
              {loading ? (
                <>
                  <Loader2 className="w-4 h-4 animate-spin" />
                  <span>Saving Profile...</span>
                </>
              ) : (
                <>
                  <span>Finish Setup &amp; Enter Workspace</span>
                  <ArrowRight className="w-4 h-4" />
                </>
              )}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};

export default CompleteProfilePage;
