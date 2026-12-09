import React from 'react';

/**
 * Non-blocking advisory prompt for common email domain typing mistakes.
 * Never modifies user input automatically; requires explicit acceptance.
 */
export const EmailTypoSuggestion = ({ suggestion, onAccept, className = '' }) => {
  if (!suggestion?.suggestedEmail) return null;

  return (
    <div
      role="status"
      aria-live="polite"
      className={`mt-1.5 flex items-center justify-between gap-2 rounded-lg border border-amber-200 bg-amber-50/90 dark:border-amber-700/50 dark:bg-amber-950/30 px-2.5 py-1.5 text-xs text-amber-900 dark:text-amber-200 ${className}`}
    >
      <span className="truncate">
        Did you mean{' '}
        <strong className="font-semibold text-amber-950 dark:text-amber-100">
          {suggestion.suggestedEmail}
        </strong>
        ?
      </span>
      <button
        type="button"
        onClick={() => onAccept?.(suggestion.suggestedEmail)}
        className="flex-shrink-0 font-semibold text-btn-primary hover:underline cursor-pointer"
      >
        Use suggestion
      </button>
    </div>
  );
};

export default EmailTypoSuggestion;
