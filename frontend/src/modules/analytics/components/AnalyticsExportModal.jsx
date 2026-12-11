import React, { useState } from 'react';
import { analyticsService } from '../../../services/analyticsService';
import { useToast } from '../../../context/ToastContext';

const REPORT_TYPE_OPTIONS = [
  { id: 'full', label: 'Complete Analytics Report', hint: 'Executive KPIs, incident register & workload' },
  { id: 'tickets', label: 'Ticket & Incident Register', hint: 'Filtered ticket details without summary sheets' },
  { id: 'sla_rca', label: 'SLA & Root Cause Audit', hint: 'Response/resolution timestamps & RCA records' },
  { id: 'workload', label: 'Team Workload Breakdown', hint: 'Active member ticket load & completions' },
];

const FORMAT_OPTIONS = [
  { id: 'csv', label: 'CSV Flat File', subtitle: 'Universal tabular data', badge: 'CSV', icon: 'dataset' },
  { id: 'xlsx', label: 'Excel Sheet', subtitle: 'Multi-tab .xlsx workbook', badge: 'XLSX', icon: 'table_view' },
  { id: 'pdf', label: 'PDF Document', subtitle: 'Formatted executive report', badge: 'PDF', icon: 'picture_as_pdf' },
];

export const AnalyticsExportModal = ({ isOpen, onClose, timeHorizon, projectId, severity }) => {
  const [selectedFormat, setSelectedFormat] = useState('csv');
  const [reportType, setReportType] = useState('full');
  const [includeSlaAudit, setIncludeSlaAudit] = useState(true);
  const [includeRcaBreakdown, setIncludeRcaBreakdown] = useState(true);
  const [includeWorkloadCharts, setIncludeWorkloadCharts] = useState(true);
  const [isExporting, setIsExporting] = useState(false);
  const [exportError, setExportError] = useState(null);
  const toast = useToast();

  if (!isOpen) return null;

  const activeFormatMeta = FORMAT_OPTIONS.find((f) => f.id === selectedFormat) || FORMAT_OPTIONS[0];

  const handleExport = async () => {
    setIsExporting(true);
    setExportError(null);
    try {
      const result = await analyticsService.exportReport({
        format: selectedFormat,
        report_type: reportType,
        time_horizon: timeHorizon || '30d',
        project_id: projectId || 'all',
        severity: severity || 'all',
        include_sla_audit: includeSlaAudit,
        include_rca_breakdown: includeRcaBreakdown,
        include_workload_charts: includeWorkloadCharts,
      });
      setIsExporting(false);
      toast.success(`Exported ${activeFormatMeta.badge} report (${result.filename}).`);
      onClose();
    } catch (err) {
      console.error('Failed to export analytics report:', err);
      const message =
        err?.parsedDetail ||
        err?.response?.data?.error?.message ||
        err?.response?.data?.detail ||
        'Failed to generate report export. Please try again.';
      setExportError(typeof message === 'string' ? message : 'Failed to generate report export.');
      setIsExporting(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-inverse-surface/40 backdrop-blur-sm animate-fade-in">
      <div className="w-full max-w-lg bg-surface-card rounded-2xl border border-border-subtle shadow-xl overflow-hidden animate-scale-up">
        {/* Header */}
        <div className="p-6 border-b border-border-subtle flex items-start justify-between">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-xl bg-primary/10 text-primary flex items-center justify-center">
              <span className="material-symbols-outlined text-[22px]">file_download</span>
            </div>
            <div>
              <h2 className="font-headline-sm text-headline-sm font-bold text-text-primary">
                Export Analytics Report
              </h2>
              <p className="font-body-sm text-body-sm text-text-secondary mt-0.5">
                Download authorized organization metrics, tickets, SLA, and RCA records
              </p>
            </div>
          </div>
          <button
            onClick={onClose}
            type="button"
            disabled={isExporting}
            className="w-9 h-9 min-w-[36px] min-h-[36px] rounded-lg hover:bg-canvas-lavender text-text-muted hover:text-text-primary flex items-center justify-center transition-colors disabled:opacity-50"
          >
            <span className="material-symbols-outlined text-[20px]">close</span>
          </button>
        </div>

        {/* Body */}
        <div className="p-6 space-y-5 max-h-[75vh] overflow-y-auto">
          {exportError && (
            <div className="p-3 rounded-xl bg-status-danger/10 border border-status-danger/20 text-status-danger text-body-sm flex items-center gap-2">
              <span className="material-symbols-outlined text-[18px]">error</span>
              <span>{exportError}</span>
            </div>
          )}

          {/* Format Selection Cards */}
          <div>
            <label className="block font-label-md text-label-md font-semibold text-text-primary mb-2.5">
              Export Format
            </label>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5 sm:gap-3">
              {FORMAT_OPTIONS.map((fmt) => {
                const isSelected = selectedFormat === fmt.id;
                return (
                  <button
                    key={fmt.id}
                    type="button"
                    disabled={isExporting}
                    onClick={() => setSelectedFormat(fmt.id)}
                    className={`p-3.5 rounded-xl border text-left flex flex-col justify-between transition-all cursor-pointer ${
                      isSelected
                        ? 'border-primary bg-primary/5 ring-1 ring-primary shadow-sm'
                        : 'border-border-subtle bg-canvas-default hover:border-primary/40 hover:bg-canvas-lavender/40'
                    }`}
                  >
                    <div className="flex items-center justify-between w-full mb-2">
                      <span
                        className={`material-symbols-outlined text-[22px] ${
                          isSelected ? 'text-primary' : 'text-text-secondary'
                        }`}
                      >
                        {fmt.icon}
                      </span>
                      <div
                        className={`w-4 h-4 rounded-full border flex items-center justify-center ${
                          isSelected ? 'border-primary bg-primary' : 'border-border-medium bg-surface-card'
                        }`}
                      >
                        {isSelected && <span className="w-1.5 h-1.5 rounded-full bg-white" />}
                      </div>
                    </div>
                    <div>
                      <span
                        className={`block font-label-md text-label-md font-bold ${
                          isSelected ? 'text-primary' : 'text-text-primary'
                        }`}
                      >
                        {fmt.label}
                      </span>
                      <span className="text-[11px] text-text-muted">{fmt.subtitle}</span>
                    </div>
                  </button>
                );
              })}
            </div>
          </div>

          {/* Report Type Selection */}
          <div>
            <label
              htmlFor="analytics-report-type"
              className="block font-label-md text-label-md font-semibold text-text-primary mb-1.5"
            >
              Report Type
            </label>
            <select
              id="analytics-report-type"
              value={reportType}
              disabled={isExporting}
              onChange={(e) => setReportType(e.target.value)}
              className="w-full h-10 px-3 rounded-xl bg-canvas-default border border-border-subtle font-body-sm text-body-sm text-text-primary focus:outline-none focus:ring-2 focus:ring-primary/25 focus:border-primary"
            >
              {REPORT_TYPE_OPTIONS.map((opt) => (
                <option key={opt.id} value={opt.id}>
                  {opt.label} — {opt.hint}
                </option>
              ))}
            </select>
          </div>

          {/* Scope & Modules Included */}
          <div>
            <label className="block font-label-md text-label-md font-semibold text-text-primary mb-2">
              Included Columns & Metadata
            </label>
            <div className="space-y-2.5 bg-canvas-default p-3.5 rounded-xl border border-border-subtle">
              <label className="flex items-center justify-between cursor-pointer group">
                <div className="flex items-center gap-2.5">
                  <span className="material-symbols-outlined text-[18px] text-text-secondary">verified_user</span>
                  <span className="font-body-sm text-body-sm text-text-primary">Include SLA Deadlines & Response Timestamps</span>
                </div>
                <input
                  type="checkbox"
                  checked={includeSlaAudit}
                  onChange={(e) => setIncludeSlaAudit(e.target.checked)}
                  className="w-4 h-4 rounded border-border-medium text-primary focus:ring-primary"
                />
              </label>

              <label className="flex items-center justify-between cursor-pointer group">
                <div className="flex items-center gap-2.5">
                  <span className="material-symbols-outlined text-[18px] text-text-secondary">query_stats</span>
                  <span className="font-body-sm text-body-sm text-text-primary">Include RCA Mitigation & Trigger Notes</span>
                </div>
                <input
                  type="checkbox"
                  checked={includeRcaBreakdown}
                  onChange={(e) => setIncludeRcaBreakdown(e.target.checked)}
                  className="w-4 h-4 rounded border-border-medium text-primary focus:ring-primary"
                />
              </label>

              <label className="flex items-center justify-between cursor-pointer group">
                <div className="flex items-center gap-2.5">
                  <span className="material-symbols-outlined text-[18px] text-text-secondary">badge</span>
                  <span className="font-body-sm text-body-sm text-text-primary">Include Assignee, Project & Workload Sections</span>
                </div>
                <input
                  type="checkbox"
                  checked={includeWorkloadCharts}
                  onChange={(e) => setIncludeWorkloadCharts(e.target.checked)}
                  className="w-4 h-4 rounded border-border-medium text-primary focus:ring-primary"
                />
              </label>
            </div>
          </div>

          {/* Time Scope Indicator */}
          <div className="p-3 rounded-xl bg-canvas-lavender/60 border border-primary/20 flex items-center justify-between">
            <div className="flex items-center gap-2">
              <span className="material-symbols-outlined text-[18px] text-primary">schedule</span>
              <span className="font-label-sm text-label-sm text-text-secondary">
                Selected Window: <strong className="text-text-primary uppercase">{timeHorizon || '30d'}</strong>
              </span>
            </div>
            <span className="px-2 py-0.5 rounded-md bg-primary/10 text-primary font-label-sm text-label-sm font-bold">
              {activeFormatMeta.badge} Format
            </span>
          </div>

          {/* Notice */}
          <div className="flex items-start gap-2 text-text-muted text-[11px] leading-relaxed">
            <span className="material-symbols-outlined text-[16px] flex-shrink-0 mt-0.5">info</span>
            <span>
              Exported data contains organization-scoped tickets and metrics filtered by your active permissions. Empty filters export an explicit empty-data report.
            </span>
          </div>
        </div>

        {/* Footer */}
        <div className="p-4 bg-canvas-default border-t border-border-subtle flex items-center justify-end gap-3">
          <button
            onClick={onClose}
            type="button"
            disabled={isExporting}
            className="px-4 py-2 rounded-lg border border-border-subtle hover:bg-canvas-lavender text-text-secondary font-label-md text-label-md transition-colors disabled:opacity-50"
          >
            Cancel
          </button>
          <button
            onClick={handleExport}
            disabled={isExporting}
            type="button"
            className="px-5 py-2 rounded-lg bg-btn-primary hover:bg-primary-hover text-on-primary font-label-md text-label-md flex items-center gap-2 shadow-[0_2px_8px_rgba(104,72,232,0.25)] transition-all disabled:opacity-50 cursor-pointer"
          >
            {isExporting ? (
              <>
                <span className="w-4 h-4 border-2 border-white/30 border-t-white rounded-full animate-spin" />
                <span>Generating {activeFormatMeta.badge}...</span>
              </>
            ) : (
              <>
                <span className="material-symbols-outlined text-[18px]">download</span>
                <span>Download {activeFormatMeta.badge}</span>
              </>
            )}
          </button>
        </div>
      </div>
    </div>
  );
};

export default AnalyticsExportModal;
