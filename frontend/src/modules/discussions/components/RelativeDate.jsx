import React from 'react';

export function formatRelativeTime(isoString) {
  if (!isoString) return 'recently';
  const date = new Date(isoString);
  const ts = date.getTime();
  if (Number.isNaN(ts)) return 'recently';

  const diffMs = Date.now() - ts;
  if (diffMs < 0) return 'just now';
  const mins = Math.floor(diffMs / 60_000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  const days = Math.floor(hrs / 24);
  if (days < 30) return `${days}d ago`;
  const months = Math.floor(days / 30);
  if (months < 12) return `${months}mo ago`;
  const years = Math.floor(days / 365);
  return `${years}y ago`;
}

export function formatAbsoluteDate(isoString) {
  if (!isoString) return '';
  const date = new Date(isoString);
  if (Number.isNaN(date.getTime())) return '';
  try {
    return new Intl.DateTimeFormat(undefined, {
      dateStyle: 'medium',
      timeStyle: 'short',
    }).format(date);
  } catch {
    return date.toISOString();
  }
}

export const RelativeDate = ({ date, prefix = '', className = '' }) => {
  if (!date) return null;
  const relative = formatRelativeTime(date);
  const absolute = formatAbsoluteDate(date);
  return (
    <time
      dateTime={typeof date === 'string' ? date : new Date(date).toISOString()}
      title={absolute}
      className={className}
    >
      {prefix}{relative}
    </time>
  );
};

export default RelativeDate;
