import React, { useState, useEffect, useRef, useMemo, useContext } from 'react';
import { Modal } from '../../../components/common/Modal';
import { AuthContext } from '../../../context/AuthContext';
import { authService } from '../../../services/api';
import { ticketsService } from '../../../services/ticketsService';
import {
  formatTargetMinutes,
  formatTimestampInTz,
  getEffectiveSlaSnapshot,
} from '../../sla';
import { canUserChangeTicketSeverity } from '../utils/ticketPermissions';
import {
  extractApiErrorMessage,
  resolveSeveritySlaTargets,
} from '../utils/ticketModalHelpers';

const SEVERITY_TIERS = [
  {
    key: 'blocker',
    pLevel: 'P0 BLOCKER',
    shortLabel: 'P0 Blocker',
    title: 'Customer-Impacting Outage',
    description: 'Customer-impacting outage requiring immediate incident response.',
    badgeClass: 'bg-severity-blocker text-on-error',
    borderClass: 'border-severity-blocker',
    bgSelected: 'bg-severity-blocker/10',
    activeColor: 'text-severity-blocker',
    ribbonClass: 'bg-severity-blocker',
  },
  {
    key: 'critical',
    pLevel: 'P1 CRITICAL',
    shortLabel: 'P1 Critical',
    title: 'Core Service Impairment',
    description: 'Severe degradation or core feature impairment without full outage.',
    badgeClass: 'bg-severity-critical/15 text-severity-critical',
    borderClass: 'border-severity-critical',
    bgSelected: 'bg-severity-critical/10',
    activeColor: 'text-severity-critical',
    ribbonClass: 'bg-severity-critical',
  },
  {
    key: 'major',
    pLevel: 'P2 MAJOR',
    shortLabel: 'P2 Major',
    title: 'Defect / Impairment',
    description: 'Non-critical functional defect with operational workaround available.',
    badgeClass: 'bg-severity-major/20 text-text-primary',
    borderClass: 'border-severity-major',
    bgSelected: 'bg-severity-major/15',
    activeColor: 'text-text-primary',
    ribbonClass: 'bg-severity-major',
  },
  {
    key: 'minor',
    pLevel: 'P3 MINOR',
    shortLabel: 'P3 Minor',
    title: 'Cosmetic / Low Priority',
    description: 'Low-impact or cosmetic issue with no operational disruption.',
    badgeClass: 'bg-surface-container-high text-text-secondary',
    borderClass: 'border-border-subtle',
    bgSelected: 'bg-surface-container/40',
    activeColor: 'text-text-secondary',
    ribbonClass: 'bg-outline-variant',
  },
];

/**
 * Screen 67A: Update Ticket Severity Modal (Prompt 44)
 * Displays current vs proposed severity, real SLA policy targets (never fabricated),
 * preserves existing SLA deadlines/snapshots/cycle rules, and enforces mandatory change reason.
 */
export const SeverityChangeModal = ({ isOpen, onClose, ticket, onUpdated, onError }) => {
  const authContext = useContext(AuthContext);
  const currentUser = authContext?.user || authService.getCurrentUserSync();

  const [selectedSeverity, setSelectedSeverity] = useState('major');
  const [reason, setReason] = useState('');
  const [operationalNotes, setOperationalNotes] = useState('');
  const [slaConfig, setSlaConfig] = useState(null);
  const [slaPolicies, setSlaPolicies] = useState([]);
  const [loadingSla, setLoadingSla] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState(null);

  const submittingRef = useRef(false);

  const currentSeverity = String(ticket?.severity || 'major').toLowerCase();

  useEffect(() => {
    if (!isOpen || !ticket) return;

    let cancelled = false;
    submittingRef.current = false;
    setSelectedSeverity(String(ticket.severity || 'major').toLowerCase());
    setReason('');
    setOperationalNotes('');
    setError(null);
    setSubmitting(false);
    setLoadingSla(true);

    Promise.allSettled([ticketsService.getSlaConfig(), ticketsService.getSlaPolicies()])
      .then(([cfgRes, polRes]) => {
        if (cancelled) return;
        if (cfgRes.status === 'fulfilled') {
          setSlaConfig(cfgRes.value);
        } else {
          setSlaConfig(null);
        }
        if (polRes.status === 'fulfilled' && Array.isArray(polRes.value)) {
          setSlaPolicies(polRes.value);
        } else {
          setSlaPolicies([]);
        }
      })
      .finally(() => {
        if (!cancelled) setLoadingSla(false);
      });

    return () => {
      cancelled = true;
    };
  }, [isOpen, ticket?.id]);

  const canChangeSeverity = useMemo(
    () => canUserChangeTicketSeverity(currentUser, ticket),
    [currentUser, ticket]
  );

  const currentTargets = useMemo(
    () => resolveSeveritySlaTargets(currentSeverity, { ticket, slaConfig, slaPolicies }),
    [currentSeverity, ticket, slaConfig, slaPolicies]
  );

  const proposedTargets = useMemo(
    () => resolveSeveritySlaTargets(selectedSeverity, { ticket, slaConfig, slaPolicies }),
    [selectedSeverity, ticket, slaConfig, slaPolicies]
  );

  const slaSnapshot = useMemo(() => getEffectiveSlaSnapshot(ticket), [ticket]);

  if (!isOpen || !ticket) return null;

  const isSameSeverity = selectedSeverity === currentSeverity;
  const currentTierMeta = SEVERITY_TIERS.find((t) => t.key === currentSeverity) || SEVERITY_TIERS[2];
  const selectedTierMeta = SEVERITY_TIERS.find((t) => t.key === selectedSeverity) || SEVERITY_TIERS[2];
  const isFormValid = Boolean(canChangeSeverity && !isSameSeverity && reason.trim() && !submitting);

  const handleSubmit = async (e) => {
    if (e) e.preventDefault();
    if (submittingRef.current || submitting) return;

    if (!canChangeSeverity) {
      setError('You do not have permission to change severity on this ticket.');
      return;
    }
    if (isSameSeverity) {
      setError('Select a different severity level than the current classification.');
      return;
    }
    if (!reason.trim()) {
      setError('Reason for Severity Change is mandatory.');
      return;
    }

    submittingRef.current = true;
    setSubmitting(true);
    setError(null);

    try {
      const payload = {
        severity: selectedSeverity,
        reason: reason.trim(),
        operational_notes: operationalNotes.trim() || undefined,
      };
      const updated = await ticketsService.changeSeverity(ticket.id, payload);
      onUpdated?.(updated);
      onClose?.();
    } catch (err) {
      const msg = extractApiErrorMessage(err, 'Failed to update severity.');
      setError(msg);
      onError?.(msg);
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
    }
  };

  return (
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      title="Update Ticket Severity"
      subtitle="Changing severity updates incident classification while preserving existing SLA deadlines and snapshots."
      icon="crisis_alert"
      size="lg"
      hasUnsavedChanges={Boolean(!isSameSeverity || reason.trim() || operationalNotes.trim())}
      footer={
        <div className="flex items-center justify-end gap-space-sm w-full">
          <button
            type="button"
            onClick={onClose}
            disabled={submitting}
            className="h-10 px-space-md bg-surface-card hover:bg-canvas-main text-text-primary font-label-md text-label-md rounded-lg border border-border-subtle shadow-sm transition-colors disabled:opacity-50"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={handleSubmit}
            disabled={!isFormValid}
            className="h-10 px-space-lg bg-severity-blocker hover:opacity-90 active:opacity-100 text-on-error font-label-md text-label-md rounded-lg flex items-center gap-space-xs shadow-md transition-all disabled:opacity-50 disabled:cursor-not-allowed"
          >
            <span className="material-symbols-outlined text-lg">
              {submitting ? 'sync' : 'bolt'}
            </span>
            <span>{submitting ? 'Updating...' : 'Update Severity'}</span>
          </button>
        </div>
      }
    >
      <div className="space-y-space-md">
        {/* Severity Accent Ribbon */}
        <div className={`h-1.5 w-full rounded-full ${selectedTierMeta.ribbonClass}`} />

        {/* Context Strip */}
        <div className="p-space-sm bg-canvas-lavender rounded-lg flex items-center justify-between gap-space-sm">
          <div className="flex items-center gap-space-xs min-w-0">
            <span className="font-mono font-bold text-label-sm text-label-sm text-primary shrink-0">
              {ticket.ticket_number}
            </span>
            <span className="text-text-muted">•</span>
            <span className="font-body-sm text-body-sm text-text-primary truncate">{ticket.title}</span>
          </div>
          <div className="flex items-center gap-space-xs shrink-0">
            <span className="font-label-sm text-label-sm text-text-muted">Current:</span>
            <span className={`px-2 py-0.5 rounded-full font-label-sm text-label-sm font-bold ${currentTierMeta.badgeClass}`}>
              {currentTierMeta.shortLabel}
            </span>
          </div>
        </div>

        {!canChangeSeverity && (
          <div
            role="alert"
            className="p-3 rounded-lg bg-error-container text-on-error-container font-body-sm text-body-sm flex items-center gap-2"
          >
            <span className="material-symbols-outlined text-base">lock</span>
            <span>
              {String(ticket.status || '').toLowerCase() === 'closed'
                ? 'Closed tickets cannot change severity. Reopen the ticket first.'
                : 'Your role does not have permission to change severity on this ticket.'}
            </span>
          </div>
        )}

        {error && (
          <div
            role="alert"
            aria-live="polite"
            className="p-3 rounded-lg bg-error-container text-on-error-container font-body-sm text-body-sm flex items-center gap-2"
          >
            <span className="material-symbols-outlined text-base shrink-0">error</span>
            <span>{error}</span>
          </div>
        )}

        <form onSubmit={handleSubmit} className="space-y-space-md">
          {/* Severity Option Cards */}
          <fieldset className="space-y-space-sm">
            <legend className="font-label-md text-label-md text-text-primary">
              Select Target Severity Level <span className="text-severity-blocker">*</span>
            </legend>
            {SEVERITY_TIERS.map((tier) => {
              const isSelected = selectedSeverity === tier.key;
              const isCurrent = currentSeverity === tier.key;
              const tierTargets = resolveSeveritySlaTargets(tier.key, {
                ticket,
                slaConfig,
                slaPolicies,
              });
              const resTargetLabel = tierTargets.configured && tierTargets.resolutionMinutes
                ? `${formatTargetMinutes(tierTargets.resolutionMinutes)} Resolution Target`
                : loadingSla
                ? 'Loading SLA...'
                : 'SLA Not Configured';

              return (
                <label
                  key={tier.key}
                  className={`flex items-start gap-space-md p-space-md rounded-xl cursor-pointer transition-all border ${
                    isSelected
                      ? `${tier.bgSelected} ${tier.borderClass} shadow-sm`
                      : 'bg-canvas-main hover:bg-canvas-lavender border-transparent'
                  }`}
                >
                  <input
                    type="radio"
                    name="severity_level"
                    value={tier.key}
                    checked={isSelected}
                    disabled={!canChangeSeverity}
                    onChange={() => {
                      setSelectedSeverity(tier.key);
                      setError(null);
                    }}
                    className="mt-1 w-4 h-4 text-primary focus:ring-0 cursor-pointer"
                  />
                  <div className="flex-1 space-y-1">
                    <div className="flex items-center justify-between gap-2 flex-wrap">
                      <div className="flex items-center gap-space-xs">
                        <span className={`px-2 py-0.5 rounded font-label-sm text-label-sm font-bold ${tier.badgeClass}`}>
                          {tier.pLevel}
                        </span>
                        <span className="font-label-md text-label-md font-bold text-text-primary">
                          {isCurrent ? `${tier.title} (Current)` : tier.title}
                        </span>
                      </div>
                      <span className={`font-mono text-label-sm text-label-sm font-semibold ${tier.activeColor}`}>
                        {resTargetLabel}
                      </span>
                    </div>
                    <p className="font-body-sm text-body-sm text-text-secondary leading-snug">
                      {tier.description}
                    </p>
                  </div>
                </label>
              );
            })}
          </fieldset>

          {/* Actual SLA Impact & Preservation Summary */}
          <div className="rounded-xl bg-surface-container-low p-space-md space-y-space-sm border border-border-subtle">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-space-xs">
                <span className="material-symbols-outlined text-primary text-lg">history_toggle_off</span>
                <span className="font-label-md text-label-md text-text-primary font-bold">
                  SLA Policy &amp; Preservation Impact
                </span>
              </div>
              <span className="px-2 py-0.5 rounded-full font-label-sm text-label-sm font-bold bg-primary/10 text-primary">
                CYCLE v{ticket.sla_cycle_version || 1} PRESERVED
              </span>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-space-sm pt-space-xs">
              <div className="bg-surface-card p-space-sm rounded-lg space-y-1">
                <span className="font-label-sm text-label-sm text-text-muted">First Response Policy Target</span>
                <div className="flex items-center gap-space-xs font-mono text-label-md font-semibold text-text-primary">
                  <span>
                    {currentTargets.configured && currentTargets.responseMinutes
                      ? formatTargetMinutes(currentTargets.responseMinutes)
                      : 'N/A'}
                  </span>
                  <span className="material-symbols-outlined text-xs text-text-muted">arrow_forward</span>
                  <span className={selectedTierMeta.activeColor}>
                    {proposedTargets.configured && proposedTargets.responseMinutes
                      ? formatTargetMinutes(proposedTargets.responseMinutes)
                      : 'Not Configured'}
                  </span>
                </div>
              </div>

              <div className="bg-surface-card p-space-sm rounded-lg space-y-1">
                <span className="font-label-sm text-label-sm text-text-muted">Resolution Policy Target</span>
                <div className="flex items-center gap-space-xs font-mono text-label-md font-semibold text-text-primary">
                  <span>
                    {currentTargets.configured && currentTargets.resolutionMinutes
                      ? formatTargetMinutes(currentTargets.resolutionMinutes)
                      : 'N/A'}
                  </span>
                  <span className="material-symbols-outlined text-xs text-text-muted">arrow_forward</span>
                  <span className={selectedTierMeta.activeColor}>
                    {proposedTargets.configured && proposedTargets.resolutionMinutes
                      ? formatTargetMinutes(proposedTargets.resolutionMinutes)
                      : 'Not Configured'}
                  </span>
                </div>
              </div>
            </div>

            <div className="bg-surface-card p-space-sm rounded-lg flex flex-wrap items-center justify-between gap-2 text-body-sm">
              <span className="text-text-secondary">
                Persisted Resolution Deadline:{' '}
                <strong className="font-mono text-text-primary">
                  {slaSnapshot.resolutionDeadline
                    ? formatTimestampInTz(slaSnapshot.resolutionDeadline, slaSnapshot.timezone, {
                        includeDate: true,
                        includeZone: true,
                      })
                    : 'Not set'}
                </strong>
              </span>
              <span className="font-label-sm text-label-sm text-text-muted">
                Preserved (no unintended reset)
              </span>
            </div>
          </div>

          {/* Mandatory Reason */}
          <div className="space-y-1">
            <label htmlFor="severity-change-reason" className="block font-label-md text-label-md text-text-primary">
              Reason for Severity Change <span className="text-severity-blocker">*</span>
            </label>
            <input
              id="severity-change-reason"
              type="text"
              disabled={!canChangeSeverity}
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              placeholder="e.g. Discovered customer payment timeouts across production regions..."
              className="w-full h-10 px-space-md bg-canvas-lavender rounded-lg border border-border-subtle font-body-md text-body-md text-text-primary focus:outline-none focus:bg-surface-card focus:border-primary shadow-sm"
              required
            />
          </div>

          {/* Operational Notes */}
          <div className="space-y-1">
            <div className="flex items-center justify-between">
              <label htmlFor="severity-change-notes" className="block font-label-md text-label-md text-text-primary">
                Operational Notes &amp; Scope of Impact
              </label>
              <span className="font-label-sm text-label-sm text-text-muted">Optional audit context</span>
            </div>
            <textarea
              id="severity-change-notes"
              rows={3}
              disabled={!canChangeSeverity}
              value={operationalNotes}
              onChange={(e) => setOperationalNotes(e.target.value)}
              placeholder="Details regarding affected tenants, services, or cascading errors..."
              className="w-full p-space-sm bg-canvas-lavender rounded-lg border border-border-subtle font-body-md text-body-md text-text-primary focus:outline-none focus:bg-surface-card focus:border-primary shadow-sm resize-none"
            />
          </div>

          {/* Audit Notice */}
          <div className="flex items-start gap-space-xs p-space-sm rounded-lg bg-surface-container-low text-text-secondary">
            <span className="material-symbols-outlined text-sm text-primary shrink-0 mt-0.5">lock_clock</span>
            <p className="font-body-sm text-body-sm leading-tight">
              Audit notice: Severity transitions update incident classification, preserve existing SLA snapshots and deadlines, and write an immutable audit log entry.
            </p>
          </div>
        </form>
      </div>
    </Modal>
  );
};

export default SeverityChangeModal;
