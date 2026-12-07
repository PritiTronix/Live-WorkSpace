/**
 * Pure utility for calculating profile completion from real user fields.
 * Never returns hardcoded percentages.
 */
export const PROFILE_COMPLETION_FIELDS = [
  { key: 'full_name', label: 'Full Name' },
  { key: 'display_name', label: 'Display Name' },
  { key: 'title', label: 'Job Title' },
  { key: 'department', label: 'Department' },
  { key: 'phone', label: 'Phone Number' },
  { key: 'bio', label: 'Bio' },
  { key: 'avatar_url', label: 'Profile Photo' },
];

export const calculateProfileCompletion = (profile, options = {}) => {
  const source = profile || {};
  const hasPendingAvatarFile = Boolean(options.hasPendingAvatarFile);
  const avatarRemoved = Boolean(options.avatarRemoved);

  const completedFields = [];
  const missingFields = [];

  for (const field of PROFILE_COMPLETION_FIELDS) {
    let isFilled = false;
    if (field.key === 'avatar_url') {
      isFilled = !avatarRemoved && (hasPendingAvatarFile || Boolean(source.avatar_url && String(source.avatar_url).trim()));
    } else {
      const val = source[field.key];
      isFilled = typeof val === 'string' ? val.trim().length > 0 : Boolean(val);
    }

    if (isFilled) {
      completedFields.push(field);
    } else {
      missingFields.push(field);
    }
  }

  const totalCount = PROFILE_COMPLETION_FIELDS.length;
  const completedCount = completedFields.length;
  const percentage = totalCount > 0 ? Math.round((completedCount / totalCount) * 100) : 0;

  return {
    percentage,
    completedCount,
    totalCount,
    completedFields,
    missingFields,
  };
};
