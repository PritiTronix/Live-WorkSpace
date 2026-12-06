"""
Canonical Read-Only RBAC Metadata Service.
Derives system role definitions, project role definitions, permission matrix entries,
and known role identifier notes directly from the backend's existing authorization code.
Does NOT broaden permissions or invent synthetic business data.
"""
from __future__ import annotations

from typing import Any, Dict, List

from backend.app.dependencies import ROLE_HIERARCHY
from backend.app.enums import MembershipRole
from backend.app.routes.tickets import VERIFY_CLOSE_ORG_ROLES, VERIFY_CLOSE_PROJECT_ROLES


CANONICAL_ORG_ROLE_IDS: List[str] = [
    "owner",
    "admin",
    "manager",
    "lead",
    "member",
    "viewer",
]

ORGANIZATION_ROLE_DEFINITIONS: List[Dict[str, Any]] = [
    {
        "id": "owner",
        "label": "Organization Owner",
        "tier": "Tier 1",
        "hierarchy_rank": ROLE_HIERARCHY["owner"],
        "is_canonical_enum": MembershipRole.owner.value == "owner",
        "is_assignable_via_role_api": True,
        "description": (
            "Full organization authority across workspace settings, billing/plan governance, "
            "SLA configuration, member administration, role promotion to Owner, project lifecycle, "
            "RCA sign-off, and unrestricted ticket governance within the organization."
        ),
        "aliases": [],
    },
    {
        "id": "admin",
        "label": "Administrator",
        "tier": "Tier 1",
        "hierarchy_rank": ROLE_HIERARCHY["admin"],
        "is_canonical_enum": MembershipRole.admin.value == "admin",
        "is_assignable_via_role_api": True,
        "description": (
            "Manages workspace settings, SLA policies, notifications, member invitations, join requests, "
            "non-owner role assignments, project administration, and RCA sign-off. Cannot promote users to Owner "
            "or bypass Owner/Creator ticket governance rules unless designated on the project."
        ),
        "aliases": [],
    },
    {
        "id": "manager",
        "label": "Manager",
        "tier": "Tier 2",
        "hierarchy_rank": ROLE_HIERARCHY["manager"],
        "is_canonical_enum": False,
        "is_assignable_via_role_api": True,
        "description": (
            "Creates and archives projects, delegates tasks, pins discussions, approves RCAs via rank-60 hierarchy, "
            "verifies and closes eligible tickets, and governs (reopen/reassign) tickets they created."
        ),
        "aliases": ["project_manager"],
    },
    {
        "id": "lead",
        "label": "Team Lead",
        "tier": "Tier 2",
        "hierarchy_rank": ROLE_HIERARCHY["lead"],
        "is_canonical_enum": False,
        "is_assignable_via_role_api": True,
        "description": (
            "Creates and archives projects, delegates tasks, pins discussions, approves formal RCAs, "
            "verifies and closes eligible tickets, and governs (reopen/reassign) tickets they created."
        ),
        "aliases": [],
    },
    {
        "id": "member",
        "label": "Member",
        "tier": "Tier 3",
        "hierarchy_rank": ROLE_HIERARCHY["member"],
        "is_canonical_enum": MembershipRole.member.value == "member",
        "is_assignable_via_role_api": True,
        "description": (
            "Standard workspace contributor. Participates in non-restricted projects (and assigned restricted projects), "
            "creates tickets/tasks/discussions/RCA drafts, and executes assigned workflow transitions."
        ),
        "aliases": ["employee", "developer"],
    },
    {
        "id": "viewer",
        "label": "Viewer",
        "tier": "Tier 4",
        "hierarchy_rank": ROLE_HIERARCHY["viewer"],
        "is_canonical_enum": False,
        "is_assignable_via_role_api": True,
        "description": (
            "Lowest hierarchy rank (20) in ROLE_HIERARCHY. Excluded from elevated role checks and ticket governance; "
            "standard authenticated read/contributor endpoints still require explicit per-endpoint enforcement."
        ),
        "aliases": [],
    },
]

PROJECT_ROLE_DEFINITIONS: List[Dict[str, Any]] = [
    {
        "id": "owner",
        "label": "Project Owner",
        "scope": "Project Membership",
        "description": "Assigned automatically to the project lead; grants restricted project access and ticket verify/close eligibility.",
        "ticket_verify_close": "owner" in VERIFY_CLOSE_PROJECT_ROLES,
    },
    {
        "id": "lead",
        "label": "Project Lead",
        "scope": "Project Membership / Project.lead_id",
        "description": "Can edit project settings, manage project members, pin discussions, access restricted projects, and verify/close or govern created tickets.",
        "ticket_verify_close": "lead" in VERIFY_CLOSE_PROJECT_ROLES,
    },
    {
        "id": "admin",
        "label": "Project Admin",
        "scope": "Project Membership",
        "description": "Grants membership access inside restricted projects; metadata label for project administration.",
        "ticket_verify_close": "admin" in VERIFY_CLOSE_PROJECT_ROLES,
    },
    {
        "id": "maintainer",
        "label": "Maintainer",
        "scope": "Project Membership",
        "description": "Grants membership access inside restricted projects; backend does not currently enforce distinct write rules vs developer.",
        "ticket_verify_close": "maintainer" in VERIFY_CLOSE_PROJECT_ROLES,
    },
    {
        "id": "developer",
        "label": "Developer",
        "scope": "Project Membership",
        "description": "Default project member role; grants access to assigned restricted projects.",
        "ticket_verify_close": "developer" in VERIFY_CLOSE_PROJECT_ROLES,
    },
    {
        "id": "qa",
        "label": "QA Reviewer",
        "scope": "Project Membership",
        "description": "Grants membership access inside restricted projects; metadata label for test/review scope.",
        "ticket_verify_close": "qa" in VERIFY_CLOSE_PROJECT_ROLES,
    },
    {
        "id": "viewer",
        "label": "Project Viewer",
        "scope": "Project Membership",
        "description": "Grants visibility into assigned restricted projects; backend does not enforce read-only lock within project endpoints.",
        "ticket_verify_close": "viewer" in VERIFY_CLOSE_PROJECT_ROLES,
    },
]


def _cell(status: str, summary: str, condition: str | None = None) -> Dict[str, Any]:
    return {
        "status": status,  # allowed | restricted | conditional | not_allowed
        "summary": summary,
        "condition": condition,
    }


PERMISSION_CATEGORIES: List[Dict[str, Any]] = [
    {
        "id": "workspace_settings",
        "label": "Workspace Settings",
        "capabilities": [
            {
                "id": "ws_view",
                "name": "View workspace, SLA, notification & appearance settings",
                "enforcement": "Authenticated active org membership",
                "roles": {
                    "owner": _cell("allowed", "Allowed"),
                    "admin": _cell("allowed", "Allowed"),
                    "manager": _cell("allowed", "Allowed"),
                    "lead": _cell("allowed", "Allowed"),
                    "member": _cell("allowed", "Allowed"),
                    "viewer": _cell("allowed", "Allowed"),
                },
            },
            {
                "id": "ws_manage",
                "name": "Edit workspace identity, branding, logo & chronology",
                "enforcement": "require_roles(['owner', 'admin'])",
                "roles": {
                    "owner": _cell("allowed", "Allowed"),
                    "admin": _cell("allowed", "Allowed"),
                    "manager": _cell("not_allowed", "Not allowed"),
                    "lead": _cell("not_allowed", "Not allowed"),
                    "member": _cell("not_allowed", "Not allowed"),
                    "viewer": _cell("not_allowed", "Not allowed"),
                },
            },
            {
                "id": "ws_notifications_manage",
                "name": "Configure organization notification routing rules",
                "enforcement": "require_roles(['owner', 'admin'])",
                "roles": {
                    "owner": _cell("allowed", "Allowed"),
                    "admin": _cell("allowed", "Allowed"),
                    "manager": _cell("not_allowed", "Not allowed"),
                    "lead": _cell("not_allowed", "Not allowed"),
                    "member": _cell("not_allowed", "Not allowed"),
                    "viewer": _cell("not_allowed", "Not allowed"),
                },
            },
        ],
    },
    {
        "id": "member_management",
        "label": "Member Management",
        "capabilities": [
            {
                "id": "members_view",
                "name": "View team directory & workload metrics",
                "enforcement": "Authenticated active org membership",
                "roles": {
                    "owner": _cell("allowed", "Allowed"),
                    "admin": _cell("allowed", "Allowed"),
                    "manager": _cell("allowed", "Allowed"),
                    "lead": _cell("allowed", "Allowed"),
                    "member": _cell("allowed", "Allowed"),
                    "viewer": _cell("allowed", "Allowed"),
                },
            },
            {
                "id": "members_invite_join",
                "name": "Invite members, manage join codes & approve/reject join requests",
                "enforcement": "require_roles(['owner', 'admin']) / active org owner-admin check",
                "roles": {
                    "owner": _cell("allowed", "Allowed"),
                    "admin": _cell("allowed", "Allowed"),
                    "manager": _cell("not_allowed", "Not allowed"),
                    "lead": _cell("not_allowed", "Not allowed"),
                    "member": _cell("not_allowed", "Not allowed"),
                    "viewer": _cell("not_allowed", "Not allowed"),
                },
            },
            {
                "id": "members_role_assign",
                "name": "Change member roles",
                "enforcement": "PATCH /users/{id}/role (owner/admin with anti-escalation)",
                "roles": {
                    "owner": _cell("allowed", "Allowed", "Cannot demote the last active Organization Owner."),
                    "admin": _cell("restricted", "Restricted", "Can assign non-owner roles to other members; cannot assign Owner, self-escalate, or demote the last Owner."),
                    "manager": _cell("not_allowed", "Not allowed"),
                    "lead": _cell("not_allowed", "Not allowed"),
                    "member": _cell("not_allowed", "Not allowed"),
                    "viewer": _cell("not_allowed", "Not allowed"),
                },
            },
        ],
    },
    {
        "id": "projects",
        "label": "Projects",
        "capabilities": [
            {
                "id": "projects_view",
                "name": "View projects & project workspaces",
                "enforcement": "Organization isolation + Project.visibility check",
                "roles": {
                    "owner": _cell("allowed", "Allowed"),
                    "admin": _cell("allowed", "Allowed"),
                    "manager": _cell("conditional", "Conditional", "Organization-visible projects allowed; restricted projects require Project Lead or ProjectMember assignment."),
                    "lead": _cell("conditional", "Conditional", "Organization-visible projects allowed; restricted projects require Project Lead or ProjectMember assignment."),
                    "member": _cell("conditional", "Conditional", "Organization-visible projects allowed; restricted projects require Project Lead or ProjectMember assignment."),
                    "viewer": _cell("conditional", "Conditional", "Organization-visible projects allowed; restricted projects require Project Lead or ProjectMember assignment."),
                },
            },
            {
                "id": "projects_create_archive",
                "name": "Create, archive & unarchive projects",
                "enforcement": "require_roles(['owner', 'admin', 'manager', 'lead'])",
                "roles": {
                    "owner": _cell("allowed", "Allowed"),
                    "admin": _cell("allowed", "Allowed"),
                    "manager": _cell("allowed", "Allowed"),
                    "lead": _cell("allowed", "Allowed"),
                    "member": _cell("not_allowed", "Not allowed"),
                    "viewer": _cell("not_allowed", "Not allowed"),
                },
            },
            {
                "id": "projects_settings_members",
                "name": "Edit project settings & manage project members",
                "enforcement": "Org Owner/Admin or Project Lead (project.lead_id)",
                "roles": {
                    "owner": _cell("allowed", "Allowed"),
                    "admin": _cell("allowed", "Allowed"),
                    "manager": _cell("conditional", "Conditional", "Allowed only when assigned as the project's Lead (project.lead_id)."),
                    "lead": _cell("conditional", "Conditional", "Allowed only when assigned as the project's Lead (project.lead_id)."),
                    "member": _cell("conditional", "Conditional", "Allowed only when assigned as the project's Lead (project.lead_id)."),
                    "viewer": _cell("conditional", "Conditional", "Allowed only when assigned as the project's Lead (project.lead_id)."),
                },
            },
            {
                "id": "projects_delete",
                "name": "Permanently delete projects",
                "enforcement": "require_roles(['owner', 'admin'])",
                "roles": {
                    "owner": _cell("allowed", "Allowed"),
                    "admin": _cell("allowed", "Allowed"),
                    "manager": _cell("not_allowed", "Not allowed"),
                    "lead": _cell("not_allowed", "Not allowed"),
                    "member": _cell("not_allowed", "Not allowed"),
                    "viewer": _cell("not_allowed", "Not allowed"),
                },
            },
        ],
    },
    {
        "id": "tasks",
        "label": "Tasks",
        "capabilities": [
            {
                "id": "tasks_create",
                "name": "Create tasks & add comments",
                "enforcement": "Active org membership + restricted project membership check",
                "roles": {
                    "owner": _cell("allowed", "Allowed"),
                    "admin": _cell("allowed", "Allowed"),
                    "manager": _cell("conditional", "Conditional", "Restricted projects require Project Lead or ProjectMember membership."),
                    "lead": _cell("conditional", "Conditional", "Restricted projects require Project Lead or ProjectMember membership."),
                    "member": _cell("conditional", "Conditional", "Restricted projects require Project Lead or ProjectMember membership."),
                    "viewer": _cell("conditional", "Conditional", "Restricted projects require Project Lead or ProjectMember membership."),
                },
            },
            {
                "id": "tasks_delegate_assigner",
                "name": "Assign tasks on behalf of another assigner",
                "enforcement": "role in ('owner', 'admin', 'manager', 'lead')",
                "roles": {
                    "owner": _cell("allowed", "Allowed"),
                    "admin": _cell("allowed", "Allowed"),
                    "manager": _cell("allowed", "Allowed"),
                    "lead": _cell("allowed", "Allowed"),
                    "member": _cell("not_allowed", "Not allowed"),
                    "viewer": _cell("not_allowed", "Not allowed"),
                },
            },
            {
                "id": "tasks_edit_delete",
                "name": "Edit task details, change status, or delete tasks",
                "enforcement": "Org Owner/Admin, creator (reporter_id), or assignee (status only)",
                "roles": {
                    "owner": _cell("allowed", "Allowed"),
                    "admin": _cell("allowed", "Allowed"),
                    "manager": _cell("conditional", "Conditional", "Allowed for tasks they created; assignees can update task status."),
                    "lead": _cell("conditional", "Conditional", "Allowed for tasks they created; assignees can update task status."),
                    "member": _cell("conditional", "Conditional", "Allowed for tasks they created; assignees can update task status."),
                    "viewer": _cell("conditional", "Conditional", "Allowed for tasks they created; assignees can update task status."),
                },
            },
        ],
    },
    {
        "id": "tickets",
        "label": "Tickets",
        "capabilities": [
            {
                "id": "tickets_create_comment",
                "name": "View, create & comment on tickets",
                "enforcement": "Active org membership + restricted project membership check",
                "roles": {
                    "owner": _cell("allowed", "Allowed"),
                    "admin": _cell("allowed", "Allowed"),
                    "manager": _cell("conditional", "Conditional", "Restricted projects require Project Lead or ProjectMember membership."),
                    "lead": _cell("conditional", "Conditional", "Restricted projects require Project Lead or ProjectMember membership."),
                    "member": _cell("conditional", "Conditional", "Restricted projects require Project Lead or ProjectMember membership."),
                    "viewer": _cell("conditional", "Conditional", "Restricted projects require Project Lead or ProjectMember membership."),
                },
            },
            {
                "id": "tickets_sla_override",
                "name": "Set manual SLA deadline override on ticket creation",
                "enforcement": "role in ('owner', 'admin')",
                "roles": {
                    "owner": _cell("allowed", "Allowed"),
                    "admin": _cell("allowed", "Allowed"),
                    "manager": _cell("not_allowed", "Not allowed"),
                    "lead": _cell("not_allowed", "Not allowed"),
                    "member": _cell("not_allowed", "Not allowed"),
                    "viewer": _cell("not_allowed", "Not allowed"),
                },
            },
            {
                "id": "tickets_verify_close",
                "name": "Verify & Close / Close tickets",
                "enforcement": "check_verify_close_permission + ticket workflow state",
                "roles": {
                    "owner": _cell("conditional", "Conditional", "Allowed across organization tickets when workflow state permits closing (passed, in_progress/wip as assignee, or resolved)."),
                    "admin": _cell("conditional", "Conditional", "Requires Project Lead or Project Manager/Lead role on the ticket's project, non-restricted/member scope, and eligible workflow state."),
                    "manager": _cell("conditional", "Conditional", "Allowed for manager/project_manager within non-restricted or member project scope when workflow state is passed (to reviewer), in_progress/wip (assignee), or resolved."),
                    "lead": _cell("conditional", "Conditional", "Allowed for lead/project lead within non-restricted or member project scope when workflow state is passed (to reviewer), in_progress/wip (assignee), or resolved."),
                    "member": _cell("conditional", "Conditional", "Denied by default; allowed only if explicitly assigned as Project Lead or Project Manager/Lead on that project."),
                    "viewer": _cell("conditional", "Conditional", "Denied by default; allowed only if explicitly assigned as Project Lead or Project Manager/Lead on that project."),
                },
            },
            {
                "id": "tickets_creator_governance",
                "name": "Ticket Governance: Reopen & Direct Reassign",
                "enforcement": "check_ticket_creator_governance_permission",
                "roles": {
                    "owner": _cell("allowed", "Allowed", "Authorized across all tickets in the organization (subject to closed/resolved workflow state for reopen)."),
                    "admin": _cell("conditional", "Conditional", "Denied by default; allowed only if also Project Lead/Manager on the project AND the ticket creator (reporter_id)."),
                    "manager": _cell("conditional", "Conditional", "Allowed ONLY for tickets created by this manager (reporter_id == user.id) within authorized project scope; non-creator managers are denied."),
                    "lead": _cell("conditional", "Conditional", "Allowed ONLY for tickets created by this lead (reporter_id == user.id) within authorized project scope; non-creator leads are denied."),
                    "member": _cell("not_allowed", "Not allowed", "Ordinary members cannot reopen or directly reassign tickets (requires project-lead/manager + creator or Owner)."),
                    "viewer": _cell("not_allowed", "Not allowed"),
                },
            },
            {
                "id": "tickets_assignee_workflow",
                "name": "Accept, decline, pass (handoff), hold, or resume assigned ticket",
                "enforcement": "Current assignee check + org isolation",
                "roles": {
                    "owner": _cell("conditional", "Conditional", "Allowed when assigned as current ticket assignee."),
                    "admin": _cell("conditional", "Conditional", "Allowed when assigned as current ticket assignee."),
                    "manager": _cell("conditional", "Conditional", "Allowed when assigned as current ticket assignee."),
                    "lead": _cell("conditional", "Conditional", "Allowed when assigned as current ticket assignee."),
                    "member": _cell("conditional", "Conditional", "Allowed when assigned as current ticket assignee."),
                    "viewer": _cell("conditional", "Conditional", "Allowed when assigned as current ticket assignee."),
                },
            },
            {
                "id": "tickets_delete",
                "name": "Delete ticket",
                "enforcement": "DELETE /tickets/{id} (active org membership; unchanged)",
                "roles": {
                    "owner": _cell("allowed", "Allowed"),
                    "admin": _cell("allowed", "Allowed"),
                    "manager": _cell("allowed", "Allowed", "Current backend enforces organization isolation via get_current_active_user."),
                    "lead": _cell("allowed", "Allowed", "Current backend enforces organization isolation via get_current_active_user."),
                    "member": _cell("allowed", "Allowed", "Current backend enforces organization isolation via get_current_active_user."),
                    "viewer": _cell("allowed", "Allowed", "Current backend enforces organization isolation via get_current_active_user."),
                },
            },
        ],
    },
    {
        "id": "discussions",
        "label": "Discussions",
        "capabilities": [
            {
                "id": "discussions_participate",
                "name": "View, create & reply to discussions",
                "enforcement": "Org isolation + restricted project membership check",
                "roles": {
                    "owner": _cell("allowed", "Allowed"),
                    "admin": _cell("allowed", "Allowed"),
                    "manager": _cell("conditional", "Conditional", "Restricted projects require Project Lead or ProjectMember membership."),
                    "lead": _cell("conditional", "Conditional", "Restricted projects require Project Lead or ProjectMember membership."),
                    "member": _cell("conditional", "Conditional", "Restricted projects require Project Lead or ProjectMember membership."),
                    "viewer": _cell("conditional", "Conditional", "Restricted projects require Project Lead or ProjectMember membership."),
                },
            },
            {
                "id": "discussions_pin",
                "name": "Pin or unpin discussion threads",
                "enforcement": "Org Owner/Admin/Manager/Lead or Project Lead",
                "roles": {
                    "owner": _cell("allowed", "Allowed"),
                    "admin": _cell("allowed", "Allowed"),
                    "manager": _cell("allowed", "Allowed"),
                    "lead": _cell("allowed", "Allowed"),
                    "member": _cell("conditional", "Conditional", "Allowed only if assigned as Project Lead (project.lead_id)."),
                    "viewer": _cell("conditional", "Conditional", "Allowed only if assigned as Project Lead (project.lead_id)."),
                },
            },
            {
                "id": "discussions_moderate",
                "name": "Edit or delete threads, replies & attachments",
                "enforcement": "Author/uploader or Org Owner/Admin",
                "roles": {
                    "owner": _cell("allowed", "Allowed"),
                    "admin": _cell("allowed", "Allowed"),
                    "manager": _cell("conditional", "Conditional", "Allowed for threads, replies, or attachments authored/uploaded by the user."),
                    "lead": _cell("conditional", "Conditional", "Allowed for threads, replies, or attachments authored/uploaded by the user."),
                    "member": _cell("conditional", "Conditional", "Allowed for threads, replies, or attachments authored/uploaded by the user."),
                    "viewer": _cell("conditional", "Conditional", "Allowed for threads, replies, or attachments authored/uploaded by the user."),
                },
            },
        ],
    },
    {
        "id": "files",
        "label": "Files",
        "capabilities": [
            {
                "id": "files_read_upload",
                "name": "List, upload & download central workspace/project files",
                "enforcement": "Active org membership + project org scoping",
                "roles": {
                    "owner": _cell("allowed", "Allowed"),
                    "admin": _cell("allowed", "Allowed"),
                    "manager": _cell("allowed", "Allowed"),
                    "lead": _cell("allowed", "Allowed"),
                    "member": _cell("allowed", "Allowed"),
                    "viewer": _cell("allowed", "Allowed"),
                },
            },
            {
                "id": "files_delete",
                "name": "Delete project files",
                "enforcement": "DELETE /files/{id} (active org membership + project org scoping)",
                "roles": {
                    "owner": _cell("allowed", "Allowed"),
                    "admin": _cell("allowed", "Allowed"),
                    "manager": _cell("allowed", "Allowed", "Current backend enforces organization isolation via get_current_active_user."),
                    "lead": _cell("allowed", "Allowed", "Current backend enforces organization isolation via get_current_active_user."),
                    "member": _cell("allowed", "Allowed", "Current backend enforces organization isolation via get_current_active_user."),
                    "viewer": _cell("allowed", "Allowed", "Current backend enforces organization isolation via get_current_active_user."),
                },
            },
        ],
    },
    {
        "id": "sla",
        "label": "SLA",
        "capabilities": [
            {
                "id": "sla_view",
                "name": "View SLA metrics, overview & active policies",
                "enforcement": "Authenticated active org membership",
                "roles": {
                    "owner": _cell("allowed", "Allowed"),
                    "admin": _cell("allowed", "Allowed"),
                    "manager": _cell("allowed", "Allowed"),
                    "lead": _cell("allowed", "Allowed"),
                    "member": _cell("allowed", "Allowed"),
                    "viewer": _cell("allowed", "Allowed"),
                },
            },
            {
                "id": "sla_manage",
                "name": "Create, edit, or delete SLA policies & thresholds",
                "enforcement": "require_roles(['owner', 'admin'])",
                "roles": {
                    "owner": _cell("allowed", "Allowed"),
                    "admin": _cell("allowed", "Allowed"),
                    "manager": _cell("not_allowed", "Not allowed"),
                    "lead": _cell("not_allowed", "Not allowed"),
                    "member": _cell("not_allowed", "Not allowed"),
                    "viewer": _cell("not_allowed", "Not allowed"),
                },
            },
        ],
    },
    {
        "id": "rca",
        "label": "RCA",
        "capabilities": [
            {
                "id": "rca_author",
                "name": "View, create & update RCA drafts",
                "enforcement": "Authenticated active org membership",
                "roles": {
                    "owner": _cell("allowed", "Allowed"),
                    "admin": _cell("allowed", "Allowed"),
                    "manager": _cell("allowed", "Allowed"),
                    "lead": _cell("allowed", "Allowed"),
                    "member": _cell("allowed", "Allowed"),
                    "viewer": _cell("allowed", "Allowed"),
                },
            },
            {
                "id": "rca_approve",
                "name": "Sign off & approve formal RCA records",
                "enforcement": "require_roles(['owner', 'admin', 'lead']) (rank >= 60)",
                "roles": {
                    "owner": _cell("allowed", "Allowed"),
                    "admin": _cell("allowed", "Allowed"),
                    "manager": _cell("allowed", "Allowed", "Permitted via ROLE_HIERARCHY rank 60 matching minimum rank of 'lead'."),
                    "lead": _cell("allowed", "Allowed"),
                    "member": _cell("not_allowed", "Not allowed"),
                    "viewer": _cell("not_allowed", "Not allowed"),
                },
            },
        ],
    },
    {
        "id": "reports_analytics",
        "label": "Reports & Analytics",
        "capabilities": [
            {
                "id": "analytics_view_export",
                "name": "View reports dashboard & export analytics data",
                "enforcement": "Active org membership + org scoping",
                "roles": {
                    "owner": _cell("allowed", "Allowed"),
                    "admin": _cell("allowed", "Allowed"),
                    "manager": _cell("allowed", "Allowed"),
                    "lead": _cell("allowed", "Allowed"),
                    "member": _cell("allowed", "Allowed"),
                    "viewer": _cell("allowed", "Allowed"),
                },
            },
        ],
    },
    {
        "id": "audit_logs",
        "label": "Audit Logs",
        "capabilities": [
            {
                "id": "audit_view_export",
                "name": "View & export organization activity/audit logs",
                "enforcement": "Active org membership + org scoping",
                "roles": {
                    "owner": _cell("allowed", "Allowed"),
                    "admin": _cell("allowed", "Allowed"),
                    "manager": _cell("allowed", "Allowed"),
                    "lead": _cell("allowed", "Allowed"),
                    "member": _cell("allowed", "Allowed"),
                    "viewer": _cell("allowed", "Allowed"),
                },
            },
        ],
    },
]

ROLE_IDENTIFIER_NOTES: List[Dict[str, str]] = [
    {
        "identifier": "project_manager",
        "status": "Inconsistent across backend modules",
        "detail": (
            "Supported in ticket verify/close governance (VERIFY_CLOSE_ORG_ROLES) and InviteMemberModal, "
            "but omitted from dependencies.ROLE_HIERARCHY and PATCH /users/{id}/role valid_roles."
        ),
    },
    {
        "identifier": "employee / developer",
        "status": "Legacy/alias organization roles",
        "detail": (
            "Accepted in PATCH /users/{id}/role valid_roles ('employee' also has rank 40 in ROLE_HIERARCHY), "
            "while MembershipRole enum only lists owner, admin, member. Grouped under Member in matrix counts."
        ),
    },
    {
        "identifier": "manager / lead",
        "status": "Supported in hierarchy & ticket governance, omitted from MembershipRole enum",
        "detail": (
            "Enforced at rank 60 in dependencies.ROLE_HIERARCHY, users.py valid_roles, and tickets.py governance, "
            "though backend/app/enums.py MembershipRole only enumerates owner, admin, member."
        ),
    },
]


def normalize_org_role_for_counts(role: str | None) -> str:
    """
    Map persisted organization role identifiers to their canonical matrix role bucket
    while preserving unrecognized identifiers separately rather than dropping them.
    """
    clean = (role or "member").strip().lower()
    if clean in ("project_manager",):
        return "manager"
    if clean in ("employee", "developer"):
        return "member"
    if clean in CANONICAL_ORG_ROLE_IDS:
        return clean
    return "member"


def build_rbac_metadata_payload(
    *,
    organization_id: str,
    organization_name: str,
    caller_role: str,
    raw_role_counts: Dict[str, int],
    project_role_counts: Dict[str, int],
) -> Dict[str, Any]:
    """
    Combine static canonical system permission definitions with real organization-scoped counts.
    """
    canonical_counts: Dict[str, int] = {r: 0 for r in CANONICAL_ORG_ROLE_IDS}
    for raw_role, count in raw_role_counts.items():
        bucket = normalize_org_role_for_counts(raw_role)
        canonical_counts[bucket] = canonical_counts.get(bucket, 0) + int(count)

    org_roles_payload = [
        {
            **role_def,
            "member_count": canonical_counts.get(role_def["id"], 0),
        }
        for role_def in ORGANIZATION_ROLE_DEFINITIONS
    ]

    project_roles_payload = [
        {
            **p_def,
            "assignment_count": int(project_role_counts.get(p_def["id"], 0)),
        }
        for p_def in PROJECT_ROLE_DEFINITIONS
    ]

    total_active_members = sum(int(c) for c in raw_role_counts.values())

    return {
        "organization_id": organization_id,
        "organization_name": organization_name,
        "caller_role": caller_role,
        "total_active_members": total_active_members,
        "raw_role_counts": raw_role_counts,
        "organization_roles": org_roles_payload,
        "project_roles": project_roles_payload,
        "permission_categories": PERMISSION_CATEGORIES,
        "role_identifier_notes": ROLE_IDENTIFIER_NOTES,
        "read_only": True,
        "governance_rules": {
            "verify_close_org_roles": sorted(VERIFY_CLOSE_ORG_ROLES),
            "verify_close_project_roles": sorted(VERIFY_CLOSE_PROJECT_ROLES),
            "creator_governance_summary": (
                "Organization Owners may reopen or reassign any ticket in the organization. "
                "Managers ('manager', 'project_manager') and Team Leads ('lead' or project lead) "
                "may verify/close eligible tickets and may reopen/reassign only tickets they created, "
                "within non-restricted or assigned restricted project scope."
            ),
        },
    }
