"""
Analytics Report Export Builders (CSV, XLSX, PDF).

Features:
- Generates CSV, Excel (.xlsx via openpyxl), and PDF (.pdf via ReportLab) from real
  authorized workspace data.
- Neutralizes spreadsheet formula injection (=, +, -, @, tab, CR) on both CSV and XLSX.
- Escapes XML/HTML markup safely before passing user text into ReportLab Paragraphs.
- Renders honest empty-data notices instead of synthetic placeholder rows.
"""
from __future__ import annotations

import csv
import html
import io
import re
from datetime import datetime, timezone
from typing import Any, Dict, List, Optional, Sequence, Tuple

from openpyxl import Workbook
from openpyxl.styles import Alignment, Font, PatternFill
from openpyxl.utils import get_column_letter
from reportlab.lib import colors
from reportlab.lib.pagesizes import letter, landscape
from reportlab.lib.styles import ParagraphStyle, getSampleStyleSheet
from reportlab.platypus import Paragraph, SimpleDocTemplate, Spacer, Table, TableStyle

_FORMULA_PREFIXES = ("=", "+", "-", "@", "\t", "\r")
_XML_CONTROL_RE = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f]")


def _strip_xml_controls(value: Any) -> str:
    if value is None:
        return ""
    return _XML_CONTROL_RE.sub("", str(value))


def sanitize_spreadsheet_cell(value: Any) -> str:
    """
    Neutralize spreadsheet formula-injection payloads in CSV/XLSX text cells,
    including leading-whitespace-padded payloads, and strip illegal XML control chars.
    """
    if value is None:
        return ""
    text = _strip_xml_controls(value)
    stripped = text.lstrip()
    if text.startswith(_FORMULA_PREFIXES) or (stripped and stripped.startswith(_FORMULA_PREFIXES)):
        return "'" + text
    return text


def _safe_pdf_text(value: Any) -> str:
    return html.escape(_strip_xml_controls(value))


def format_report_type_label(report_type: str) -> str:
    labels = {
        "full": "Complete Analytics & Incident Report",
        "tickets": "Ticket & Incident Register",
        "sla_rca": "SLA & Root Cause Audit",
        "workload": "Team Workload & Distribution",
    }
    return labels.get((report_type or "full").lower(), "Complete Analytics & Incident Report")


def _ticket_columns_and_rows(
    tickets: Sequence[Any],
    *,
    rca_by_ticket: Dict[str, Any],
    report_type: str,
    include_sla_audit: bool,
    include_rca_breakdown: bool,
    include_workload_charts: bool,
) -> Tuple[List[str], List[List[Any]]]:
    rt = (report_type or "full").lower()
    show_sla = include_sla_audit or rt == "sla_rca"
    show_rca = include_rca_breakdown or rt == "sla_rca"
    show_rel = include_workload_charts or rt in ("full", "tickets")

    headers = ["Ticket Number", "Title"]
    if show_rel:
        headers.extend(["Project", "Assignee"])
    headers.extend(["Severity", "Status"])
    if show_sla:
        headers.extend(["Created At (UTC)", "First Response At (UTC)", "Deadline (UTC)"])
    if show_rca:
        headers.extend(["RCA Status", "RCA Trigger", "RCA Mitigation"])

    rows: List[List[Any]] = []
    for t in tickets:
        row: List[Any] = [
            t.ticket_number or "",
            t.title or "",
        ]
        if show_rel:
            row.extend([
                t.project.name if getattr(t, "project", None) else "",
                (t.assignee.display_name or t.assignee.full_name) if getattr(t, "assignee", None) else "Unassigned",
            ])
        row.extend([
            (t.severity or "").upper(),
            (t.status or "").upper(),
        ])
        if show_sla:
            row.extend([
                t.created_at.isoformat() if getattr(t, "created_at", None) else "",
                t.first_response_at.isoformat() if getattr(t, "first_response_at", None) else "",
                t.deadline.isoformat() if getattr(t, "deadline", None) else "",
            ])
        if show_rca:
            rca_rec = rca_by_ticket.get(t.id)
            row.extend([
                (rca_rec.status or "").replace("_", " ").title() if rca_rec else "None",
                getattr(t, "rca_trigger", None) or (rca_rec.root_cause if rca_rec else "") or "",
                getattr(t, "rca_mitigation", None) or (rca_rec.immediate_mitigation if rca_rec else "") or "",
            ])
        rows.append(row)
    return headers, rows


def build_analytics_csv(
    *,
    organization_name: str,
    generated_by: str,
    generated_at: datetime,
    report_type: str,
    window_label: str,
    filters_label: str,
    kpis: Dict[str, Any],
    workload_rows: Sequence[Dict[str, Any]],
    tickets: Sequence[Any],
    rca_by_ticket: Dict[str, Any],
    include_sla_audit: bool,
    include_rca_breakdown: bool,
    include_workload_charts: bool,
) -> bytes:
    buf = io.StringIO()
    writer = csv.writer(buf)

    writer.writerow([sanitize_spreadsheet_cell(f"# Link-WorkSpace — {format_report_type_label(report_type)}")])
    writer.writerow(["# Organization", sanitize_spreadsheet_cell(organization_name)])
    writer.writerow(["# Exported At (UTC)", generated_at.astimezone(timezone.utc).isoformat()])
    writer.writerow(["# Generated By", sanitize_spreadsheet_cell(generated_by)])
    writer.writerow(["# Time Horizon", sanitize_spreadsheet_cell(window_label)])
    writer.writerow(["# Filters", sanitize_spreadsheet_cell(filters_label)])
    writer.writerow(["# Format", "csv"])
    writer.writerow([])

    rt = (report_type or "full").lower()
    if rt == "workload":
        writer.writerow(["Member", "Role", "Department", "Resolved Tickets", "Active Tickets"])
        if not workload_rows:
            writer.writerow(["No active organization workload records found for selected filters."])
        else:
            for emp in workload_rows:
                writer.writerow([
                    sanitize_spreadsheet_cell(emp.get("name")),
                    sanitize_spreadsheet_cell(emp.get("role")),
                    sanitize_spreadsheet_cell(emp.get("squad")),
                    emp.get("resolved_count", 0),
                    emp.get("active_tickets", 0),
                ])
    else:
        if rt == "full":
            writer.writerow(["KPI Summary", "Value"])
            writer.writerow(["Total Tickets", kpis.get("total_tickets", 0)])
            writer.writerow(["Resolved Tickets", kpis.get("resolved_tickets", 0)])
            writer.writerow(["Completion Rate (%)", kpis.get("completion_rate", 0.0)])
            writer.writerow(["Open Backlog", kpis.get("open_backlog", 0)])
            writer.writerow(["High Priority Backlog (P0/P1)", kpis.get("high_priority_backlog", 0)])
            writer.writerow([])

        headers, rows = _ticket_columns_and_rows(
            tickets,
            rca_by_ticket=rca_by_ticket,
            report_type=rt,
            include_sla_audit=include_sla_audit,
            include_rca_breakdown=include_rca_breakdown,
            include_workload_charts=include_workload_charts,
        )
        writer.writerow(headers)
        if not rows:
            writer.writerow(["No matching records found for selected filters and permissions."])
        else:
            for row in rows:
                writer.writerow([sanitize_spreadsheet_cell(v) for v in row])

    return buf.getvalue().encode("utf-8-sig")


def _write_xlsx_string_safe(cell, val: Any) -> None:
    if isinstance(val, (int, float)) and not isinstance(val, bool):
        cell.value = val
        return
    sanitized = sanitize_spreadsheet_cell(val)
    cell.value = sanitized
    cell.data_type = "s"


def _autosize_sheet(ws) -> None:
    for col_idx, col_cells in enumerate(ws.columns, start=1):
        max_len = 12
        for c in col_cells:
            v = "" if c.value is None else str(c.value)
            if len(v) > max_len:
                max_len = len(v)
        ws.column_dimensions[get_column_letter(col_idx)].width = min(max_len + 4, 48)


def build_analytics_xlsx(
    *,
    organization_name: str,
    generated_by: str,
    generated_at: datetime,
    report_type: str,
    window_label: str,
    filters_label: str,
    kpis: Dict[str, Any],
    severity_dist: Sequence[Dict[str, Any]],
    status_dist: Sequence[Dict[str, Any]],
    workload_rows: Sequence[Dict[str, Any]],
    tickets: Sequence[Any],
    rca_by_ticket: Dict[str, Any],
    include_sla_audit: bool,
    include_rca_breakdown: bool,
    include_workload_charts: bool,
) -> bytes:
    wb = Workbook()
    title_font = Font(name="Calibri", size=14, bold=True, color="141529")
    section_font = Font(name="Calibri", size=11, bold=True, color="4F28CF")
    header_font = Font(name="Calibri", size=10, bold=True, color="FFFFFF")
    header_fill = PatternFill(start_color="4F28CF", end_color="4F28CF", fill_type="solid")
    meta_fill = PatternFill(start_color="F5F4FC", end_color="F5F4FC", fill_type="solid")
    bold_font = Font(name="Calibri", size=10, bold=True, color="141529")
    body_font = Font(name="Calibri", size=10, color="191A2B")

    rt = (report_type or "full").lower()
    summary_ws = wb.active
    summary_ws.title = "Executive Summary"

    _write_xlsx_string_safe(summary_ws.cell(row=1, column=1), f"Link-WorkSpace — {format_report_type_label(rt)}")
    summary_ws.cell(row=1, column=1).font = title_font

    meta_pairs = [
        ("Organization", organization_name),
        ("Generated At (UTC)", generated_at.astimezone(timezone.utc).strftime("%Y-%m-%d %H:%M:%S UTC")),
        ("Generated By", generated_by),
        ("Time Window", window_label),
        ("Active Filters", filters_label),
    ]
    row_cursor = 3
    for label, val in meta_pairs:
        c1 = summary_ws.cell(row=row_cursor, column=1)
        c2 = summary_ws.cell(row=row_cursor, column=2)
        _write_xlsx_string_safe(c1, label)
        _write_xlsx_string_safe(c2, val)
        c1.font = bold_font
        c2.font = body_font
        c1.fill = meta_fill
        c2.fill = meta_fill
        row_cursor += 1

    row_cursor += 1
    _write_xlsx_string_safe(summary_ws.cell(row=row_cursor, column=1), "Key Operational Metrics")
    summary_ws.cell(row=row_cursor, column=1).font = section_font
    row_cursor += 1

    for col_i, heading in enumerate(["Metric", "Value"], start=1):
        hc = summary_ws.cell(row=row_cursor, column=col_i)
        _write_xlsx_string_safe(hc, heading)
        hc.font = header_font
        hc.fill = header_fill
    row_cursor += 1

    kpi_rows = [
        ("Total Tickets", kpis.get("total_tickets", 0)),
        ("Resolved Tickets", kpis.get("resolved_tickets", 0)),
        ("Completion Rate (%)", kpis.get("completion_rate", 0.0)),
        ("Open Backlog", kpis.get("open_backlog", 0)),
        ("High Priority Backlog (P0/P1)", kpis.get("high_priority_backlog", 0)),
        ("Average First Response", kpis.get("avg_response_time") or "N/A"),
    ]
    for k_label, k_val in kpi_rows:
        c1 = summary_ws.cell(row=row_cursor, column=1)
        c2 = summary_ws.cell(row=row_cursor, column=2)
        _write_xlsx_string_safe(c1, k_label)
        _write_xlsx_string_safe(c2, k_val)
        c1.font = body_font
        c2.font = bold_font
        row_cursor += 1

    if rt != "tickets":
        row_cursor += 1
        _write_xlsx_string_safe(summary_ws.cell(row=row_cursor, column=1), "Severity & Status Breakdown")
        summary_ws.cell(row=row_cursor, column=1).font = section_font
        row_cursor += 1
        for col_i, heading in enumerate(["Category", "Label", "Count", "Share (%)"], start=1):
            hc = summary_ws.cell(row=row_cursor, column=col_i)
            _write_xlsx_string_safe(hc, heading)
            hc.font = header_font
            hc.fill = header_fill
        row_cursor += 1
        for item in severity_dist:
            for col_i, val in enumerate(["Severity", item["label"], item["count"], item["percentage"]], start=1):
                c = summary_ws.cell(row=row_cursor, column=col_i)
                _write_xlsx_string_safe(c, val)
                c.font = body_font
            row_cursor += 1
        for item in status_dist:
            for col_i, val in enumerate(["Status", item["label"], item["count"], item["percentage"]], start=1):
                c = summary_ws.cell(row=row_cursor, column=col_i)
                _write_xlsx_string_safe(c, val)
                c.font = body_font
            row_cursor += 1

    _autosize_sheet(summary_ws)

    # Ticket / Incident Register sheet
    if rt != "workload":
        reg_ws = wb.create_sheet(title="Ticket Register")
        _write_xlsx_string_safe(reg_ws.cell(row=1, column=1), f"{format_report_type_label(rt)} — {organization_name}")
        reg_ws.cell(row=1, column=1).font = title_font
        _write_xlsx_string_safe(
            reg_ws.cell(row=2, column=1),
            f"Generated {generated_at.astimezone(timezone.utc).strftime('%Y-%m-%d %H:%M:%S UTC')} | Window: {window_label} | Filters: {filters_label}",
        )
        reg_ws.cell(row=2, column=1).font = body_font

        headers, rows = _ticket_columns_and_rows(
            tickets,
            rca_by_ticket=rca_by_ticket,
            report_type=rt,
            include_sla_audit=include_sla_audit,
            include_rca_breakdown=include_rca_breakdown,
            include_workload_charts=include_workload_charts,
        )
        header_row_idx = 4
        for col_i, h in enumerate(headers, start=1):
            hc = reg_ws.cell(row=header_row_idx, column=col_i)
            _write_xlsx_string_safe(hc, h)
            hc.font = header_font
            hc.fill = header_fill
            hc.alignment = Alignment(vertical="center")
        reg_ws.freeze_panes = "A5"

        if not rows:
            c_empty = reg_ws.cell(row=5, column=1)
            _write_xlsx_string_safe(c_empty, "No matching records found for selected filters and permissions.")
            c_empty.font = body_font
        else:
            for r_offset, row_vals in enumerate(rows, start=5):
                for col_i, val in enumerate(row_vals, start=1):
                    c = reg_ws.cell(row=r_offset, column=col_i)
                    _write_xlsx_string_safe(c, val)
                    c.font = body_font
                    c.alignment = Alignment(wrap_text=True, vertical="top")
        _autosize_sheet(reg_ws)

    # Team Workload sheet
    if include_workload_charts or rt == "workload":
        wl_ws = wb.create_sheet(title="Team Workload")
        _write_xlsx_string_safe(wl_ws.cell(row=1, column=1), f"Authorized Team Workload — {organization_name}")
        wl_ws.cell(row=1, column=1).font = title_font
        for col_i, h in enumerate(["Member", "Role", "Department", "Resolved Tickets", "Active Tickets"], start=1):
            hc = wl_ws.cell(row=3, column=col_i)
            _write_xlsx_string_safe(hc, h)
            hc.font = header_font
            hc.fill = header_fill
        wl_ws.freeze_panes = "A4"
        if not workload_rows:
            c_empty = wl_ws.cell(row=4, column=1)
            _write_xlsx_string_safe(c_empty, "No active workload records found.")
            c_empty.font = body_font
        else:
            for r_offset, emp in enumerate(workload_rows, start=4):
                vals = [
                    emp.get("name") or "",
                    emp.get("role") or "",
                    emp.get("squad") or "General",
                    emp.get("resolved_count", 0),
                    emp.get("active_tickets", 0),
                ]
                for col_i, val in enumerate(vals, start=1):
                    c = wl_ws.cell(row=r_offset, column=col_i)
                    _write_xlsx_string_safe(c, val)
                    c.font = body_font
        _autosize_sheet(wl_ws)

    out = io.BytesIO()
    wb.save(out)
    out.seek(0)
    return out.getvalue()


def build_analytics_pdf(
    *,
    organization_name: str,
    generated_by: str,
    generated_at: datetime,
    report_type: str,
    window_label: str,
    filters_label: str,
    kpis: Dict[str, Any],
    workload_rows: Sequence[Dict[str, Any]],
    tickets: Sequence[Any],
    rca_by_ticket: Dict[str, Any],
    include_sla_audit: bool,
    include_rca_breakdown: bool,
    include_workload_charts: bool,
) -> bytes:
    buf = io.BytesIO()
    page_size = landscape(letter)
    doc = SimpleDocTemplate(
        buf,
        pagesize=page_size,
        leftMargin=36,
        rightMargin=36,
        topMargin=36,
        bottomMargin=36,
    )
    styles = getSampleStyleSheet()
    title_style = ParagraphStyle(
        "ExportTitle",
        parent=styles["Normal"],
        fontName="Helvetica-Bold",
        fontSize=17,
        leading=21,
        textColor=colors.HexColor("#141529"),
    )
    section_style = ParagraphStyle(
        "ExportSection",
        parent=styles["Normal"],
        fontName="Helvetica-Bold",
        fontSize=11,
        leading=14,
        textColor=colors.HexColor("#4F28CF"),
        spaceBefore=10,
        spaceAfter=6,
    )
    meta_label = ParagraphStyle("MetaLabel", parent=styles["Normal"], fontName="Helvetica-Bold", fontSize=8.5, textColor=colors.HexColor("#5C5C70"))
    meta_val = ParagraphStyle("MetaVal", parent=styles["Normal"], fontName="Helvetica", fontSize=8.5, textColor=colors.HexColor("#141529"))
    cell_head = ParagraphStyle("CellHead", parent=styles["Normal"], fontName="Helvetica-Bold", fontSize=8, leading=10, textColor=colors.white)
    cell_body = ParagraphStyle("CellBody", parent=styles["Normal"], fontName="Helvetica", fontSize=7.8, leading=10, textColor=colors.HexColor("#191A2B"))

    rt = (report_type or "full").lower()
    story: List[Any] = [
        Paragraph(_safe_pdf_text(f"Link-WorkSpace — {format_report_type_label(rt)}"), title_style),
        Spacer(1, 8),
    ]

    formatted_time = generated_at.astimezone(timezone.utc).strftime("%Y-%m-%d %H:%M:%S UTC")
    meta_table = Table(
        [
            [
                Paragraph("Organization:", meta_label),
                Paragraph(_safe_pdf_text(organization_name), meta_val),
                Paragraph("Generated At:", meta_label),
                Paragraph(_safe_pdf_text(formatted_time), meta_val),
            ],
            [
                Paragraph("Generated By:", meta_label),
                Paragraph(_safe_pdf_text(generated_by), meta_val),
                Paragraph("Window & Filters:", meta_label),
                Paragraph(_safe_pdf_text(f"{window_label} | {filters_label}"), meta_val),
            ],
        ],
        colWidths=[85, 275, 95, 265],
    )
    meta_table.setStyle(
        TableStyle(
            [
                ("BACKGROUND", (0, 0), (-1, -1), colors.HexColor("#F5F4FC")),
                ("PADDING", (0, 0), (-1, -1), 6),
                ("LINEBELOW", (0, 0), (-1, -1), 0.5, colors.HexColor("#E5E5EF")),
                ("VALIGN", (0, 0), (-1, -1), "TOP"),
            ]
        )
    )
    story.append(meta_table)
    story.append(Spacer(1, 10))

    if rt != "tickets":
        story.append(Paragraph("Key Operational Metrics", section_style))
        kpi_table = Table(
            [
                [
                    Paragraph("Total Tickets", cell_head),
                    Paragraph("Resolved", cell_head),
                    Paragraph("Completion Rate", cell_head),
                    Paragraph("Open Backlog", cell_head),
                    Paragraph("P0/P1 Backlog", cell_head),
                    Paragraph("Avg First Response", cell_head),
                ],
                [
                    Paragraph(str(kpis.get("total_tickets", 0)), cell_body),
                    Paragraph(str(kpis.get("resolved_tickets", 0)), cell_body),
                    Paragraph(f"{kpis.get('completion_rate', 0.0)}%", cell_body),
                    Paragraph(str(kpis.get("open_backlog", 0)), cell_body),
                    Paragraph(str(kpis.get("high_priority_backlog", 0)), cell_body),
                    Paragraph(html.escape(str(kpis.get("avg_response_time") or "N/A")), cell_body),
                ],
            ],
            colWidths=[115, 115, 120, 115, 120, 135],
        )
        kpi_table.setStyle(
            TableStyle(
                [
                    ("BACKGROUND", (0, 0), (-1, 0), colors.HexColor("#4F28CF")),
                    ("GRID", (0, 0), (-1, -1), 0.5, colors.HexColor("#E5E5EF")),
                    ("PADDING", (0, 0), (-1, -1), 6),
                ]
            )
        )
        story.append(kpi_table)
        story.append(Spacer(1, 10))

    if rt != "workload":
        story.append(Paragraph("Authorized Ticket & Audit Register", section_style))
        headers, rows = _ticket_columns_and_rows(
            tickets,
            rca_by_ticket=rca_by_ticket,
            report_type=rt,
            include_sla_audit=include_sla_audit,
            include_rca_breakdown=include_rca_breakdown,
            include_workload_charts=include_workload_charts,
        )
        if not rows:
            empty_tbl = Table(
                [[Paragraph("No matching records found for selected filters and permissions.", cell_body)]],
                colWidths=[720],
            )
            empty_tbl.setStyle(
                TableStyle(
                    [
                        ("BACKGROUND", (0, 0), (-1, -1), colors.HexColor("#FAFAFA")),
                        ("BOX", (0, 0), (-1, -1), 0.75, colors.HexColor("#E5E5EF")),
                        ("PADDING", (0, 0), (-1, -1), 12),
                    ]
                )
            )
            story.append(empty_tbl)
        else:
            usable_width = 720.0
            col_w = usable_width / max(len(headers), 1)
            tbl_rows = [[Paragraph(_safe_pdf_text(h), cell_head) for h in headers]]
            for r in rows[:250]:
                tbl_rows.append(
                    [Paragraph(_safe_pdf_text(str(val or "")[:220]), cell_body) for val in r]
                )
            reg_tbl = Table(tbl_rows, colWidths=[col_w] * len(headers), repeatRows=1)
            reg_tbl.setStyle(
                TableStyle(
                    [
                        ("BACKGROUND", (0, 0), (-1, 0), colors.HexColor("#4F28CF")),
                        ("GRID", (0, 0), (-1, -1), 0.4, colors.HexColor("#E5E5EF")),
                        ("ROWBACKGROUNDS", (0, 1), (-1, -1), [colors.white, colors.HexColor("#F9F9FB")]),
                        ("PADDING", (0, 0), (-1, -1), 4),
                        ("VALIGN", (0, 0), (-1, -1), "TOP"),
                    ]
                )
            )
            story.append(reg_tbl)
            if len(rows) > 250:
                story.append(Spacer(1, 6))
                story.append(Paragraph(f"Showing first 250 of {len(rows)} matching records.", cell_body))

    if include_workload_charts or rt == "workload":
        story.append(Spacer(1, 10))
        story.append(Paragraph("Authorized Team Workload", section_style))
        if not workload_rows:
            story.append(Paragraph("No active workload records found.", cell_body))
        else:
            wl_data = [
                [
                    Paragraph("Member", cell_head),
                    Paragraph("Role", cell_head),
                    Paragraph("Department", cell_head),
                    Paragraph("Resolved", cell_head),
                    Paragraph("Active", cell_head),
                ]
            ]
            for emp in workload_rows[:50]:
                wl_data.append(
                    [
                        Paragraph(_safe_pdf_text(emp.get("name") or ""), cell_body),
                        Paragraph(_safe_pdf_text(emp.get("role") or ""), cell_body),
                        Paragraph(_safe_pdf_text(emp.get("squad") or "General"), cell_body),
                        Paragraph(str(emp.get("resolved_count", 0)), cell_body),
                        Paragraph(str(emp.get("active_tickets", 0)), cell_body),
                    ]
                )
            wl_tbl = Table(wl_data, colWidths=[200, 150, 170, 100, 100], repeatRows=1)
            wl_tbl.setStyle(
                TableStyle(
                    [
                        ("BACKGROUND", (0, 0), (-1, 0), colors.HexColor("#4F28CF")),
                        ("GRID", (0, 0), (-1, -1), 0.4, colors.HexColor("#E5E5EF")),
                        ("ROWBACKGROUNDS", (0, 1), (-1, -1), [colors.white, colors.HexColor("#F9F9FB")]),
                        ("PADDING", (0, 0), (-1, -1), 5),
                    ]
                )
            )
            story.append(wl_tbl)

    doc.build(story)
    pdf_bytes = buf.getvalue()
    buf.close()
    return pdf_bytes
