import React from 'react';
import {
  Inbox,
  SearchX,
  FilterX,
  CheckCircle2,
  Plus,
} from 'lucide-react';
import { shouldRenderEmptyAction } from '../../../utils/emptyStateResolver';

const VARIANT_DEFAULTS = {
  default: {
    icon: Inbox,
    iconBg: 'bg-canvas-lavender text-primary border border-border-subtle',
    title: 'Nothing here yet',
    description: 'Records will appear here once created or assigned.',
  },
  search: {
    icon: SearchX,
    iconBg: 'bg-[#F8A040]/10 text-[#F8A040] border border-[#F8A040]/20',
    title: 'No matching results',
    description: 'Try adjusting your search keywords or clearing active filters.',
  },
  filtered: {
    icon: FilterX,
    iconBg: 'bg-canvas-lavender text-text-secondary border border-border-subtle',
    title: 'No items match current filters',
    description: 'Adjust or reset your selected filters to view matching items.',
  },
  success: {
    icon: CheckCircle2,
    iconBg: 'bg-[#28C078]/10 text-[#28C078] border border-[#28C078]/20',
    title: 'All caught up',
    description: 'There are no open items requiring your attention.',
  },
};

/**
 * Reusable EmptyState Component — Stitch Prompt 85 (`68c12e0b86f0447487fc9cc0c4ae5440`)
 * Supports icon, title, description, permission-gated primary action, and secondary filter reset action.
 */
export const EmptyState = ({
  variant = 'default',
  icon: CustomIcon,
  title,
  description,
  action = null,
  secondaryAction = null,
  canPerformAction = true,
  compact = false,
  className = '',
}) => {
  const preset = VARIANT_DEFAULTS[variant] || VARIANT_DEFAULTS.default;
  const Icon = CustomIcon || preset.icon;
  const showPrimaryAction = shouldRenderEmptyAction({ canPerformAction, action });
  const showSecondaryAction = Boolean(
    secondaryAction && secondaryAction.label && typeof secondaryAction.onClick === 'function'
  );

  const ActionIcon = action?.icon || Plus;

  return (
    <div
      role="region"
      aria-label={title || preset.title}
      className={`flex flex-col items-center justify-center text-center bg-surface-card border border-border-subtle rounded-2xl shadow-xs ${
        compact ? 'p-6 sm:p-7' : 'p-8 sm:p-12'
      } ${className}`}
    >
      <div
        className={`${
          compact ? 'w-11 h-11 mb-3.5' : 'w-14 h-14 mb-4'
        } rounded-full flex items-center justify-center ${preset.iconBg}`}
        aria-hidden="true"
      >
        {typeof Icon === 'string' ? (
          <span className={`material-symbols-outlined ${compact ? 'text-[22px]' : 'text-[26px]'}`}>
            {Icon}
          </span>
        ) : (
          <Icon className={compact ? 'w-5 h-5' : 'w-7 h-7'} />
        )}
      </div>

      <h3
        className={`font-headline font-bold text-text-primary tracking-tight ${
          compact ? 'text-base mb-1' : 'text-lg mb-1.5'
        }`}
      >
        {title || preset.title}
      </h3>

      <p
        className={`font-body text-text-secondary max-w-md leading-relaxed ${
          compact ? 'text-xs' : 'text-sm'
        } ${showPrimaryAction || showSecondaryAction ? 'mb-5' : ''}`}
      >
        {description || preset.description}
      </p>

      {(showPrimaryAction || showSecondaryAction) && (
        <div className="flex flex-wrap items-center justify-center gap-2.5">
          {showSecondaryAction && (
            <button
              type="button"
              onClick={secondaryAction.onClick}
              className="px-4 py-2 min-h-[40px] rounded-xl border border-border-subtle bg-surface-card hover:bg-canvas-lavender text-text-primary text-xs sm:text-sm font-semibold transition-colors cursor-pointer"
            >
              {secondaryAction.label}
            </button>
          )}
          {showPrimaryAction && (
            <button
              type="button"
              disabled={Boolean(action.disabled)}
              onClick={action.onClick}
              className="px-4 py-2 min-h-[40px] rounded-xl bg-btn-primary hover:bg-primary-hover text-white text-xs sm:text-sm font-bold shadow-xs transition-all flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
            >
              {typeof ActionIcon === 'string' ? (
                <span className="material-symbols-outlined text-[18px]">{ActionIcon}</span>
              ) : (
                <ActionIcon className="w-4 h-4" />
              )}
              <span>{action.label}</span>
            </button>
          )}
        </div>
      )}
    </div>
  );
};

export default EmptyState;
