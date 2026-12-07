import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Plus, Trash2, AlertCircle, CheckCircle2, Send, Save } from 'lucide-react';
import Modal from '../../design-system/components/Modal';
import { rcaService } from '../services/rcaService';
import {
  RCA_SEVERITIES,
  buildRcaCreatePayload,
  buildRcaUpdatePayload,
  validateRcaForm,
} from '../utils/rcaPermissions';

function toLocalDatetimeInput(isoOrDate) {
  if (!isoOrDate) return '';
  const d = new Date(isoOrDate);
  if (Number.isNaN(d.getTime())) return '';
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function buildInitialState(existingRca, preselectedTicket) {
  if (existingRca) {
    return {
      ticket_id: existingRca.ticket_id || '',
      title: existingRca.title || '',
      severity: (existingRca.severity || 'critical').toLowerCase(),
      incident_date: toLocalDatetimeInput(existingRca.incident_date),
      impact_summary: existingRca.impact_summary || '',
      timeline: existingRca.timeline || '',
      root_cause: existingRca.root_cause || '',
      immediate_mitigation: existingRca.immediate_mitigation || '',
      five_whys:
        Array.isArray(existingRca.five_whys) && existingRca.five_whys.length > 0
          ? [...existingRca.five_whys]
          : [''],
      preventative_actions:
        Array.isArray(existingRca.preventative_actions) && existingRca.preventative_actions.length > 0
          ? [...existingRca.preventative_actions]
          : [''],
    };
  }

  if (preselectedTicket) {
    const prefilledActions = preselectedTicket.rca_action_items
      ? preselectedTicket.rca_action_items
          .split(/[;\n]+/)
          .map((s) => s.trim())
          .filter(Boolean)
      : [];
    return {
      ticket_id: preselectedTicket.id || '',
      title: preselectedTicket.title ? `RCA: ${preselectedTicket.title}` : '',
      severity: (preselectedTicket.severity || 'critical').toLowerCase(),
      incident_date: toLocalDatetimeInput(preselectedTicket.created_at),
      impact_summary: '',
      timeline: '',
      root_cause: preselectedTicket.rca_trigger || '',
      immediate_mitigation: preselectedTicket.rca_mitigation || '',
      five_whys: [''],
      preventative_actions: prefilledActions.length > 0 ? prefilledActions : [''],
    };
  }

  return {
    ticket_id: '',
    title: '',
    severity: 'critical',
    incident_date: '',
    impact_summary: '',
    timeline: '',
    root_cause: '',
    immediate_mitigation: '',
    five_whys: [''],
    preventative_actions: [''],
  };
}

export const RcaFormModal = ({
  isOpen,
  onClose,
  existingRca = null,
  preselectedTicket = null,
  onSuccess,
}) => {
  const isEdit = Boolean(existingRca?.id);

  const [formState, setFormState] = useState(() =>
    buildInitialState(existingRca, preselectedTicket)
  );
  const [initialSnapshot, setInitialSnapshot] = useState('');
  const [eligibleTickets, setEligibleTickets] = useState([]);
  const [ticketsLoading, setTicketsLoading] = useState(false);
  const [ticketsError, setTicketsError] = useState(null);

  const [fieldErrors, setFieldErrors] = useState({});
  const [submitError, setSubmitError] = useState(null);
  const [submittingAction, setSubmittingAction] = useState(null); // 'draft' | 'submit' | null
  const submittingRef = useRef(false);

  useEffect(() => {
    if (!isOpen) return;
    const init = buildInitialState(existingRca, preselectedTicket);
    setFormState(init);
    setInitialSnapshot(JSON.stringify(init));
    setFieldErrors({});
    setSubmitError(null);
    setSubmittingAction(null);
    submittingRef.current = false;
  }, [isOpen, existingRca, preselectedTicket]);

  useEffect(() => {
    if (!isOpen || isEdit) return;
    let active = true;
    const loadTickets = async () => {
      setTicketsLoading(true);
      setTicketsError(null);
      try {
        const list = await rcaService.getEligibleTickets();
        if (!active) return;
        const normalized = Array.isArray(list) ? list : [];
        if (
          preselectedTicket?.id &&
          !normalized.some((t) => t.id === preselectedTicket.id)
        ) {
          normalized.unshift(preselectedTicket);
        }
        setEligibleTickets(normalized);
      } catch (err) {
        if (!active) return;
        setTicketsError(
          err?.response?.data?.detail ||
            'Failed to load authorized tickets eligible for RCA.'
        );
      } finally {
        if (active) setTicketsLoading(false);
      }
    };
    loadTickets();
    return () => {
      active = false;
    };
  }, [isOpen, isEdit, preselectedTicket]);

  const hasUnsavedChanges = useMemo(() => {
    if (!isOpen) return false;
    return JSON.stringify(formState) !== initialSnapshot;
  }, [isOpen, formState, initialSnapshot]);

  const selectedTicketObj = useMemo(() => {
    if (isEdit && existingRca) {
      return {
        id: existingRca.ticket_id,
        ticket_number: existingRca.ticket_number,
        title: existingRca.ticket_title,
        severity: existingRca.ticket_severity,
        project_name: existingRca.project_name,
        project_key: existingRca.project_key,
      };
    }
    if (preselectedTicket && formState.ticket_id === preselectedTicket.id) {
      return preselectedTicket;
    }
    return eligibleTickets.find((t) => t.id === formState.ticket_id) || null;
  }, [isEdit, existingRca, preselectedTicket, eligibleTickets, formState.ticket_id]);

  const handleSelectTicket = (newTicketId) => {
    const picked = eligibleTickets.find((t) => t.id === newTicketId) || null;
    setFormState((prev) => {
      const next = { ...prev, ticket_id: newTicketId };
      if (picked) {
        if (!prev.title.trim()) {
          next.title = `RCA: ${picked.title}`;
        }
        if (picked.severity) {
          next.severity = picked.severity.toLowerCase();
        }
        if (!prev.incident_date && picked.created_at) {
          next.incident_date = toLocalDatetimeInput(picked.created_at);
        }
        if (!prev.root_cause.trim() && picked.rca_trigger) {
          next.root_cause = picked.rca_trigger;
        }
        if (!prev.immediate_mitigation.trim() && picked.rca_mitigation) {
          next.immediate_mitigation = picked.rca_mitigation;
        }
        const prevActions = prev.preventative_actions.filter((a) => a.trim());
        if (prevActions.length === 0 && picked.rca_action_items) {
          const parsed = picked.rca_action_items
            .split(/[;\n]+/)
            .map((s) => s.trim())
            .filter(Boolean);
          if (parsed.length > 0) {
            next.preventative_actions = parsed;
          }
        }
      }
      return next;
    });
    setFieldErrors((prev) => ({ ...prev, ticket_id: undefined }));
  };

  const updateField = (key, value) => {
    setFormState((prev) => ({ ...prev, [key]: value }));
    if (fieldErrors[key]) {
      setFieldErrors((prev) => ({ ...prev, [key]: undefined }));
    }
  };

  const handleArrayChange = (key, idx, value) => {
    setFormState((prev) => {
      const copy = [...(prev[key] || [])];
      copy[idx] = value;
      return { ...prev, [key]: copy };
    });
    if (fieldErrors[key]) {
      setFieldErrors((prev) => ({ ...prev, [key]: undefined }));
    }
  };

  const handleAddArrayRow = (key) => {
    setFormState((prev) => ({
      ...prev,
      [key]: [...(prev[key] || []), ''],
    }));
  };

  const handleRemoveArrayRow = (key, idx) => {
    setFormState((prev) => {
      const copy = [...(prev[key] || [])];
      if (copy.length <= 1) {
        copy[0] = '';
      } else {
        copy.splice(idx, 1);
      }
      return { ...prev, [key]: copy };
    });
  };

  const handleSave = async (submitForReview) => {
    if (submittingRef.current) return;
    const { isValid, errors } = validateRcaForm(formState, {
      isEdit,
      requireCompleteForSubmit: submitForReview,
    });
    if (!isValid) {
      setFieldErrors(errors);
      setSubmitError('Please review the highlighted fields before continuing.');
      return;
    }

    submittingRef.current = true;
    setSubmittingAction(submitForReview ? 'submit' : 'draft');
    setSubmitError(null);

    try {
      let persisted;
      if (isEdit) {
        const updatePayload = buildRcaUpdatePayload(formState);
        persisted = await rcaService.update(existingRca.id, updatePayload);
        if (submitForReview) {
          persisted = await rcaService.submit(existingRca.id, {
            expected_version: persisted?.current_version ?? existingRca.current_version ?? 0,
          });
        }
      } else {
        const createPayload = buildRcaCreatePayload(formState, {
          submitForReview,
        });
        persisted = await rcaService.create(createPayload);
      }
      onSuccess?.(persisted, submitForReview ? 'submitted' : 'saved');
      onClose?.();
    } catch (err) {
      const detail = err?.response?.data?.detail;
      const msg =
        (typeof detail === 'object' && detail?.message) ||
        (typeof detail === 'string' && detail) ||
        err?.message ||
        'Failed to persist RCA record. Please verify inputs and try again.';
      setSubmitError(msg);
    } finally {
      submittingRef.current = false;
      setSubmittingAction(null);
    }
  };

  const isBusy = Boolean(submittingAction);

  const footer = (
    <div className="w-full flex flex-wrap items-center justify-between gap-2">
      <span className="font-body-sm text-body-sm text-text-muted">
        {hasUnsavedChanges ? 'Unsaved changes' : 'All changes synced'}
      </span>
      <div className="flex items-center gap-2">
        <button
          type="button"
          onClick={() => {
            if (hasUnsavedChanges) {
              const ok = window.confirm('You have unsaved changes. Discard them?');
              if (!ok) return;
            }
            onClose?.();
          }}
          disabled={isBusy}
          className="h-10 px-4 rounded-lg border border-border-subtle bg-surface-card hover:bg-canvas-lavender text-text-primary font-label-md text-label-md transition-colors disabled:opacity-50"
        >
          Cancel
        </button>
        <button
          type="button"
          onClick={() => handleSave(false)}
          disabled={isBusy}
          className="h-10 px-4 rounded-lg border border-primary/30 bg-surface-container text-primary hover:bg-surface-container-high font-label-md text-label-md font-semibold flex items-center gap-1.5 transition-colors disabled:opacity-50"
        >
          <Save className="w-4 h-4" />
          <span>{submittingAction === 'draft' ? 'Saving...' : 'Save Draft'}</span>
        </button>
        <button
          type="button"
          onClick={() => handleSave(true)}
          disabled={isBusy}
          className="h-10 px-4 rounded-lg bg-btn-primary hover:bg-primary-hover text-on-primary font-label-md text-label-md font-semibold flex items-center gap-1.5 shadow-sm transition-colors disabled:opacity-50"
        >
          <Send className="w-4 h-4" />
          <span>
            {submittingAction === 'submit' ? 'Submitting...' : 'Submit for Review'}
          </span>
        </button>
      </div>
    </div>
  );

  return (
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      title={isEdit ? 'Edit Draft RCA' : 'Root Cause Analysis (RCA) Form'}
      subtitle={
        isEdit
          ? `Updating draft post-mortem for ${existingRca?.ticket_number || 'ticket'}`
          : 'Structured incident post-mortem with 5-Whys analysis and preventive actions'
      }
      icon="policy"
      size="xl"
      hasUnsavedChanges={hasUnsavedChanges}
      footer={footer}
      closeOnBackdrop={!isBusy}
      closeOnEscape={!isBusy}
    >
      <div className="space-y-5">
        {submitError && (
          <div
            role="alert"
            className="p-3 rounded-xl bg-error-container text-on-error-container font-body-sm text-body-sm flex items-start gap-2 border border-severity-blocker/30"
          >
            <AlertCircle className="w-4 h-4 mt-0.5 shrink-0" />
            <span>{submitError}</span>
          </div>
        )}

        {/* Governance Info Strip */}
        <div className="rounded-xl bg-surface-container-low p-3.5 border border-border-subtle flex items-start gap-3">
          <CheckCircle2 className="w-5 h-5 text-primary shrink-0 mt-0.5" />
          <p className="font-body-sm text-body-sm text-text-secondary">
            Formal RCA Governance records are strictly scoped to authorized project members.
            Draft edits update your working copy without creating a submitted version; submitting for review creates the next immutable version snapshot.
          </p>
        </div>

        {isEdit && existingRca?.review_feedback && (
          <div className="rounded-xl bg-amber-50 border border-amber-200 p-3.5 space-y-1">
            <p className="font-label-sm text-label-sm text-amber-900 font-bold uppercase tracking-wider">
              Changes Requested by {existingRca.reviewed_by_name || 'Reviewer'}
            </p>
            <p className="font-body-sm text-body-sm text-amber-900 whitespace-pre-wrap">
              {existingRca.review_feedback}
            </p>
          </div>
        )}

        {/* Related Ticket & Severity */}
        <div className="grid grid-cols-1 md:grid-cols-12 gap-4">
          <div className="md:col-span-8 space-y-1.5">
            <label
              htmlFor="rca-ticket-select"
              className="font-label-md text-label-md text-text-primary font-semibold block"
            >
              Related Ticket <span className="text-severity-blocker">*</span>
            </label>
            {isEdit || preselectedTicket ? (
              <div className="h-10 px-3 rounded-lg bg-canvas-lavender border border-border-subtle flex items-center justify-between text-body-sm text-text-primary">
                <span className="truncate font-medium">
                  {selectedTicketObj?.ticket_number || formState.ticket_id}
                  {selectedTicketObj?.title ? ` — ${selectedTicketObj.title}` : ''}
                </span>
                {selectedTicketObj?.project_name && (
                  <span className="text-xs text-text-muted shrink-0 ml-2">
                    {selectedTicketObj.project_key || selectedTicketObj.project_name}
                  </span>
                )}
              </div>
            ) : ticketsLoading ? (
              <div className="h-10 px-3 rounded-lg bg-canvas-main border border-border-subtle flex items-center text-body-sm text-text-muted">
                Loading eligible tickets...
              </div>
            ) : (
              <select
                id="rca-ticket-select"
                value={formState.ticket_id}
                onChange={(e) => handleSelectTicket(e.target.value)}
                className="w-full h-10 px-3 rounded-lg bg-canvas-main border border-border-subtle text-text-primary font-body-sm text-body-sm focus:outline-none focus:border-primary"
              >
                <option value="">Select an authorized ticket without an RCA...</option>
                {eligibleTickets.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.ticket_number} — {t.title} ({t.project_key || t.project_name || 'Project'})
                  </option>
                ))}
              </select>
            )}
            {ticketsError && (
              <p className="text-xs text-severity-blocker">{ticketsError}</p>
            )}
            {!isEdit && !ticketsLoading && !ticketsError && eligibleTickets.length === 0 && (
              <p className="text-xs text-text-muted">
                All authorized writable tickets already have an RCA record, or no tickets exist yet.
              </p>
            )}
            {fieldErrors.ticket_id && (
              <p className="text-xs text-severity-blocker">{fieldErrors.ticket_id}</p>
            )}
          </div>

          <div className="md:col-span-4 space-y-1.5">
            <label
              htmlFor="rca-severity-select"
              className="font-label-md text-label-md text-text-primary font-semibold block"
            >
              Incident Severity <span className="text-severity-blocker">*</span>
            </label>
            <select
              id="rca-severity-select"
              value={formState.severity}
              onChange={(e) => updateField('severity', e.target.value)}
              className="w-full h-10 px-3 rounded-lg bg-canvas-main border border-border-subtle text-text-primary font-body-sm text-body-sm focus:outline-none focus:border-primary"
            >
              {RCA_SEVERITIES.map((sev) => (
                <option key={sev.id} value={sev.id}>
                  {sev.label}
                </option>
              ))}
            </select>
          </div>
        </div>

        {/* RCA Title & Incident Date */}
        <div className="grid grid-cols-1 md:grid-cols-12 gap-4">
          <div className="md:col-span-8 space-y-1.5">
            <label
              htmlFor="rca-title-input"
              className="font-label-md text-label-md text-text-primary font-semibold block"
            >
              RCA Title <span className="text-severity-blocker">*</span>
            </label>
            <input
              id="rca-title-input"
              type="text"
              maxLength={255}
              value={formState.title}
              onChange={(e) => updateField('title', e.target.value)}
              placeholder="e.g. RCA: Auth proxy TLS handshake loop during certificate rotation"
              className="w-full h-10 px-3 rounded-lg bg-canvas-main border border-border-subtle text-text-primary font-body-sm text-body-sm focus:outline-none focus:border-primary"
            />
            {fieldErrors.title && (
              <p className="text-xs text-severity-blocker">{fieldErrors.title}</p>
            )}
          </div>

          <div className="md:col-span-4 space-y-1.5">
            <label
              htmlFor="rca-incident-date"
              className="font-label-md text-label-md text-text-primary font-semibold block"
            >
              Incident Timestamp
            </label>
            <input
              id="rca-incident-date"
              type="datetime-local"
              value={formState.incident_date}
              onChange={(e) => updateField('incident_date', e.target.value)}
              className="w-full h-10 px-3 rounded-lg bg-canvas-main border border-border-subtle text-text-primary font-body-sm text-body-sm focus:outline-none focus:border-primary"
            />
          </div>
        </div>

        {/* Impact Summary */}
        <div className="space-y-1.5">
          <label
            htmlFor="rca-impact-summary"
            className="font-label-md text-label-md text-text-primary font-semibold block"
          >
            Impact Summary
          </label>
          <textarea
            id="rca-impact-summary"
            rows={2}
            value={formState.impact_summary}
            onChange={(e) => updateField('impact_summary', e.target.value)}
            placeholder="Describe affected services, customer impact, error rates, and incident duration..."
            className="w-full p-3 rounded-lg bg-canvas-main border border-border-subtle text-text-primary font-body-sm text-body-sm focus:outline-none focus:border-primary resize-y"
          />
        </div>

        {/* Incident Timeline */}
        <div className="space-y-1.5">
          <label
            htmlFor="rca-timeline"
            className="font-label-md text-label-md text-text-primary font-semibold block"
          >
            Incident Timeline
          </label>
          <textarea
            id="rca-timeline"
            rows={3}
            value={formState.timeline}
            onChange={(e) => updateField('timeline', e.target.value)}
            placeholder="e.g. 14:02 UTC Alert fired | 14:08 Traffic shifted | 14:21 Hotfix deployed | 14:28 Latency normalized"
            className="w-full p-3 rounded-lg bg-canvas-main border border-border-subtle text-text-primary font-mono text-xs focus:outline-none focus:border-primary resize-y"
          />
        </div>

        {/* Root Cause & Immediate Mitigation */}
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <div className="space-y-1.5">
            <label
              htmlFor="rca-root-cause"
              className="font-label-md text-label-md text-text-primary font-semibold block"
            >
              Root Cause <span className="text-severity-blocker">*</span>
            </label>
            <textarea
              id="rca-root-cause"
              rows={3}
              value={formState.root_cause}
              onChange={(e) => updateField('root_cause', e.target.value)}
              placeholder="Deterministic underlying failure mechanism..."
              className="w-full p-3 rounded-lg bg-canvas-main border border-border-subtle text-text-primary font-body-sm text-body-sm focus:outline-none focus:border-primary resize-y"
            />
            {fieldErrors.root_cause && (
              <p className="text-xs text-severity-blocker">{fieldErrors.root_cause}</p>
            )}
          </div>

          <div className="space-y-1.5">
            <label
              htmlFor="rca-immediate-mitigation"
              className="font-label-md text-label-md text-text-primary font-semibold block"
            >
              Immediate Mitigation <span className="text-severity-blocker">*</span>
            </label>
            <textarea
              id="rca-immediate-mitigation"
              rows={3}
              value={formState.immediate_mitigation}
              onChange={(e) => updateField('immediate_mitigation', e.target.value)}
              placeholder="Actions taken to restore service stability..."
              className="w-full p-3 rounded-lg bg-canvas-main border border-border-subtle text-text-primary font-body-sm text-body-sm focus:outline-none focus:border-primary resize-y"
            />
            {fieldErrors.immediate_mitigation && (
              <p className="text-xs text-severity-blocker">
                {fieldErrors.immediate_mitigation}
              </p>
            )}
          </div>
        </div>

        {/* Structured Five Whys */}
        <div className="space-y-2 rounded-xl bg-surface-container-low p-4 border border-border-subtle">
          <div className="flex items-center justify-between">
            <div>
              <h4 className="font-label-md text-label-md text-text-primary font-semibold">
                Structured Five Whys Analysis
              </h4>
              <p className="font-body-sm text-body-sm text-text-muted">
                Trace the causal chain step by step (required before submission for review).
              </p>
            </div>
            <button
              type="button"
              onClick={() => handleAddArrayRow('five_whys')}
              className="px-3 py-1.5 rounded-lg bg-surface-card border border-border-subtle hover:bg-canvas-lavender text-primary font-label-sm text-label-sm font-semibold flex items-center gap-1"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>Add Why</span>
            </button>
          </div>

          <div className="space-y-2">
            {(formState.five_whys || []).map((val, idx) => (
              <div key={idx} className="flex items-center gap-2">
                <span className="w-16 shrink-0 font-mono text-xs font-bold text-primary bg-surface-card px-2 py-1.5 rounded-md border border-border-subtle text-center">
                  Why {idx + 1}
                </span>
                <input
                  type="text"
                  value={val}
                  onChange={(e) => handleArrayChange('five_whys', idx, e.target.value)}
                  placeholder={`Causal step #${idx + 1}...`}
                  className="flex-1 h-9 px-3 rounded-lg bg-surface-card border border-border-subtle text-text-primary font-body-sm text-body-sm focus:outline-none focus:border-primary"
                />
                <button
                  type="button"
                  onClick={() => handleRemoveArrayRow('five_whys', idx)}
                  aria-label={`Remove Why ${idx + 1}`}
                  className="w-9 h-9 rounded-lg flex items-center justify-center text-text-muted hover:text-severity-blocker hover:bg-error-container/30 transition-colors"
                >
                  <Trash2 className="w-4 h-4" />
                </button>
              </div>
            ))}
          </div>
          {fieldErrors.five_whys && (
            <p className="text-xs text-severity-blocker">{fieldErrors.five_whys}</p>
          )}
        </div>

        {/* Structured Preventive Actions */}
        <div className="space-y-2 rounded-xl bg-surface-container-low p-4 border border-border-subtle">
          <div className="flex items-center justify-between">
            <div>
              <h4 className="font-label-md text-label-md text-text-primary font-semibold">
                Preventive &amp; Corrective Actions
              </h4>
              <p className="font-body-sm text-body-sm text-text-muted">
                Durable engineering guardrails, runbook updates, and alerts (required before submission).
              </p>
            </div>
            <button
              type="button"
              onClick={() => handleAddArrayRow('preventative_actions')}
              className="px-3 py-1.5 rounded-lg bg-surface-card border border-border-subtle hover:bg-canvas-lavender text-primary font-label-sm text-label-sm font-semibold flex items-center gap-1"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>Add Action</span>
            </button>
          </div>

          <div className="space-y-2">
            {(formState.preventative_actions || []).map((val, idx) => (
              <div key={idx} className="flex items-center gap-2">
                <span className="w-8 h-9 shrink-0 font-mono text-xs font-bold text-text-secondary bg-surface-card rounded-md border border-border-subtle flex items-center justify-center">
                  {idx + 1}
                </span>
                <input
                  type="text"
                  value={val}
                  onChange={(e) =>
                    handleArrayChange('preventative_actions', idx, e.target.value)
                  }
                  placeholder={`Preventive action #${idx + 1}...`}
                  className="flex-1 h-9 px-3 rounded-lg bg-surface-card border border-border-subtle text-text-primary font-body-sm text-body-sm focus:outline-none focus:border-primary"
                />
                <button
                  type="button"
                  onClick={() => handleRemoveArrayRow('preventative_actions', idx)}
                  aria-label={`Remove Preventive Action ${idx + 1}`}
                  className="w-9 h-9 rounded-lg flex items-center justify-center text-text-muted hover:text-severity-blocker hover:bg-error-container/30 transition-colors"
                >
                  <Trash2 className="w-4 h-4" />
                </button>
              </div>
            ))}
          </div>
          {fieldErrors.preventative_actions && (
            <p className="text-xs text-severity-blocker">
              {fieldErrors.preventative_actions}
            </p>
          )}
        </div>
      </div>
    </Modal>
  );
};

export default RcaFormModal;
