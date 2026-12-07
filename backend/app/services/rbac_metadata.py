"""
Canonical Read-Only RBAC Metadata Service.
Derives system role definitions, project role definitions, assignable role lists,
and permission matrix entries directly from the backend's existing authorization rules,
with customer-friendly descriptions.
"""
from __future__ import annotations

from typing import Any, Dict, List

from backend.app.dependencies import ROLE_HIERARCHY
from backend.app.enums import MembershipRole
from backend.app.routes.tickets import VERIFY_CLOSE_ORG_ROLES, VERIFY_CLOSE_PROJECT_ROLES
from backend.app.services.membership_auth import ORG_ROLE_ALIASES, normalize_org_role


CANONICAL_ORG_ROLE_IDS: List[str] = [
    "owner",
    "admin",
    "manager",
    "lead",
    "member",
    "viewer",
]

LEGACY_ROLE_ALIASES: Dict[str, str] = {
    "employee": "member",
    "developer": "member",
    "project_manager": "manager",
}

_CANONICAL_ENUM_VALUES = {r.value for r in MembershipRole}

ORGANIZATION_ROLE_DEFINITIONS: List[Dict[str, Any]] = [
    {
        "id": "owner",
        "label": "Organization Owner",
        "tier": "Tier 1",
        "hierarchy_rank": ROLE_HIERARCHY["owner"],
        "is_canonical_enum": "owner" in _CANONICAL_ENUM_VALUES,
        "is_assignable_via_role_api": True,
        "description": (
            "Full control over workspace settings, billing and plan administration, SLA policies, "
            "member management, Owner role assignment, projects, RCA approvals, and ticket governance "
            "across the entire organization."
        ),
        "highlights": [
            "Manage workspace identity, branding, and SLA policies",
            "Assign any organization role, including Organization Owner",
            "Verify, close, reopen, and reassign any organization ticket",
        ],
    },
    {
        "id": "admin",
        "label": "Administrator",
        "tier": "Tier 1",
        "hierarchy_rank": ROLE_HIERARCHY["admin"],
        "is_canonical_enum": "admin" in _CANONICAL_ENUM_VALUES,
        "is_assignable_via_role_api": True,
        "description": (
            "Manages workspace settings, SLA policies, notifications, team invitations, join requests, "
            "non-Owner role assignments, and organization audit logs. Within authorized projects (requiring "
            "membership or Lead assignment for restricted projects), manages projects, files, RCAs, and tickets."
        ),
        "highlights": [
            "Configure workspace settings, notifications, and SLA rules",
            "Invite members, review join requests, and assign non-Owner roles",
            "Manage open projects, formal RCAs, and organization audit logs (restricted projects require assignment)",
        ],
    },
    {
        "id": "manager",
        "label": "Manager",
        "tier": "Tier 2",
        "hierarchy_rank": ROLE_HIERARCHY["manager"],
        "is_canonical_enum": "manager" in _CANONICAL_ENUM_VALUES,
        "is_assignable_via_role_api": True,
        "description": (
            "Creates and archives projects, delegates tasks, pins discussions, approves formal RCAs, "
            "verifies and closes eligible tickets, and manages tickets they originally created."
        ),
        "highlights": [
            "Create and archive workspace projects",
            "Verify and close eligible tickets within authorized projects",
            "Reopen and reassign tickets they originally created",
        ],
    },
    {
        "id": "lead",
        "label": "Team Lead",
        "tier": "Tier 2",
        "hierarchy_rank": ROLE_HIERARCHY["lead"],
        "is_canonical_enum": "lead" in _CANONICAL_ENUM_VALUES,
        "is_assignable_via_role_api": True,
        "description": (
            "Creates and archives projects, delegates tasks, pins discussions, approves formal RCAs, "
            "verifies and closes eligible tickets, and manages tickets they originally created."
        ),
        "highlights": [
            "Approve formal Root Cause Analysis (RCA) reports",
            "Verify and close eligible tickets within authorized projects",
            "Reopen and reassign tickets they originally created",
        ],
    },
    {
        "id": "member",
        "label": "Member",
        "tier": "Tier 3",
        "hierarchy_rank": ROLE_HIERARCHY["member"],
        "is_canonical_enum": "member" in _CANONICAL_ENUM_VALUES,
        "is_assignable_via_role_api": True,
        "description": (
            "Standard workspace contributor. Collaborates across organization-visible and assigned "
            "restricted projects, creates tasks, tickets, discussions, and RCA drafts, and handles "
            "assigned ticket workflow transitions."
        ),
        "highlights": [
            "Create and update tasks they own or are assigned to",
            "Report tickets and execute assigned ticket workflow actions",
            "Participate in discussions, upload files, and draft RCAs",
        ],
    },
    {
        "id": "viewer",
        "label": "Viewer",
        "tier": "Tier 4",
        "hierarchy_rank": ROLE_HIERARCHY["viewer"],
        "is_canonical_enum": "viewer" in _CANONICAL_ENUM_VALUES,
        "is_assignable_via_role_api": True,
        "description": (
            "Read-only lowest tier in the organization role hierarchy. May view authorized projects, tasks, "
            "tickets, discussions, RCAs, SLA overview, and reports, and download authorized files. Write actions "
            "require an explicit contributor or leadership role on a specific project."
        ),
        "highlights": [
            "View organization-visible and assigned restricted projects",
            "Read tasks, tickets, discussions, SLA overviews, and download authorized files",
            "Read-only by default unless granted an explicit contributor or lead role in a project",
        ],
    },
]

PROJECT_ROLE_DEFINITIONS: List[Dict[str, Any]] = [
    {
        "id": "owner",
        "label": "Project Owner",
        "scope": "Project Membership",
        "description": "Assigned automatically to the designated Project Lead; grants restricted project access and ticket verification authority.",
        "ticket_verify_close": "owner" in VERIFY_CLOSE_PROJECT_ROLES,
    },
    {
        "id": "lead",
        "label": "Project Lead",
        "scope": "Designated Project Lead",
        "description": "Allows editing project settings, managing project members, pinning discussions, accessing restricted projects, and verifying or governing created tickets.",
        "ticket_verify_close": "lead" in VERIFY_CLOSE_PROJECT_ROLES,
    },
    {
        "id": "admin",
        "label": "Project Admin",
        "scope": "Project Membership",
        "description": "Grants membership access within assigned restricted projects for project administration.",
        "ticket_verify_close": "admin" in VERIFY_CLOSE_PROJECT_ROLES,
    },
    {
        "id": "maintainer",
        "label": "Maintainer",
        "scope": "Project Membership",
        "description": "Grants membership access within assigned restricted projects with standard project contributor capabilities.",
        "ticket_verify_close": "maintainer" in VERIFY_CLOSE_PROJECT_ROLES,
    },
    {
        "id": "developer",
        "label": "Developer",
        "scope": "Project Membership",
        "description": "Default project role; grants access within assigned restricted projects for tasks, tickets, and collaboration.",
        "ticket_verify_close": "developer" in VERIFY_CLOSE_PROJECT_ROLES,
    },
    {
        "id": "qa",
        "label": "QA Reviewer",
        "scope": "Project Membership",
        "description": "Grants membership access within assigned restricted projects for testing and review collaboration.",
        "ticket_verify_close": "qa" in VERIFY_CLOSE_PROJECT_ROLES,
    },
    {
        "id": "viewer",
        "label": "Project Viewer",
        "scope": "Project Membership",
        "description": "Read-only visibility into assigned projects; write actions remain blocked unless designated Project Lead or Organization Owner.",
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
                "name": "View workspace, SLA, notification, and appearance settings",
                "enforcement": "Available to active organization members",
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
                "name": "Edit workspace identity, logo, appearance, and timezone defaults",
                "enforcement": "Available to Owners and Administrators only",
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
                "enforcement": "Available to Owners and Administrators only",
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
                "name": "View team directory and workload metrics",
                "enforcement": "Available to active organization members",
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
                "name": "Invite members, manage join codes, and review join requests",
                "enforcement": "Available to Owners and Administrators only",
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
                "name": "Change organization member roles",
                "enforcement": "Authorized member role management",
                "roles": {
                    "owner": _cell("allowed", "Allowed", "The last active Organization Owner cannot be demoted."),
                    "admin": _cell("restricted", "Restricted", "May assign non-Owner roles to other non-Owner members; cannot assign or modify Owners or change their own role."),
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
                "name": "View projects and project workspaces",
                "enforcement": "Permissions apply within authorized projects",
                "roles": {
                    "owner": _cell("allowed", "Allowed"),
                    "admin": _cell("conditional", "Conditional", "Organization-visible projects are accessible; restricted project reads require membership or designated Project Lead assignment."),
                    "manager": _cell("conditional", "Conditional", "Organization-visible projects are accessible; restricted projects require membership or designated Project Lead assignment."),
                    "lead": _cell("conditional", "Conditional", "Organization-visible projects are accessible; restricted projects require membership or designated Project Lead assignment."),
                    "member": _cell("conditional", "Conditional", "Organization-visible projects are accessible; restricted projects require membership or designated Project Lead assignment."),
                    "viewer": _cell("conditional", "Conditional", "Organization-visible projects are accessible; restricted projects require membership or designated Project Lead assignment."),
                },
            },
            {
                "id": "projects_create_archive",
                "name": "Create, archive, and restore projects",
                "enforcement": "Available to Owners, Administrators, Managers, and Team Leads within authorized projects",
                "roles": {
                    "owner": _cell("allowed", "Allowed"),
                    "admin": _cell("conditional", "Conditional", "Can create projects; archiving or restoring restricted projects requires membership or designated Project Lead assignment."),
                    "manager": _cell("conditional", "Conditional", "Restricted projects require membership or designated Project Lead assignment to archive or restore."),
                    "lead": _cell("conditional", "Conditional", "Restricted projects require membership or designated Project Lead assignment to archive or restore."),
                    "member": _cell("not_allowed", "Not allowed"),
                    "viewer": _cell("not_allowed", "Not allowed"),
                },
            },
            {
                "id": "projects_settings_members",
                "name": "Edit project settings and manage project members",
                "enforcement": "Owners, authorized Administrators, or designated Project Lead",
                "roles": {
                    "owner": _cell("allowed", "Allowed"),
                    "admin": _cell("conditional", "Conditional", "Organization-visible projects are editable; restricted projects require membership or designated Project Lead assignment."),
                    "manager": _cell("conditional", "Conditional", "Available only when assigned as the designated Project Lead within authorized projects."),
                    "lead": _cell("conditional", "Conditional", "Available only when assigned as the designated Project Lead within authorized projects."),
                    "member": _cell("conditional", "Conditional", "Available only when assigned as the designated Project Lead within authorized projects."),
                    "viewer": _cell("conditional", "Conditional", "Available only when assigned as the designated Project Lead within authorized projects."),
                },
            },
            {
                "id": "projects_delete",
                "name": "Permanently delete projects",
                "enforcement": "Available to Owners and Administrators within authorized projects",
                "roles": {
                    "owner": _cell("allowed", "Allowed"),
                    "admin": _cell("conditional", "Conditional", "Organization-visible projects may be deleted; restricted projects require membership or designated Project Lead assignment."),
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
                "name": "Create tasks and add comments",
                "enforcement": "Permissions apply within authorized projects",
                "roles": {
                    "owner": _cell("allowed", "Allowed"),
                    "admin": _cell("conditional", "Conditional", "Organization-visible projects are writable; restricted projects require membership or designated Project Lead assignment."),
                    "manager": _cell("conditional", "Conditional", "Restricted projects require project membership or designated Project Lead assignment."),
                    "lead": _cell("conditional", "Conditional", "Restricted projects require project membership or designated Project Lead assignment."),
                    "member": _cell("conditional", "Conditional", "Restricted projects require project membership or designated Project Lead assignment."),
                    "viewer": _cell("conditional", "Conditional", "Read-only by default; allowed only within projects where explicitly granted a contributor or leadership project role."),
                },
            },
            {
                "id": "tasks_delegate_assigner",
                "name": "Assign tasks on behalf of another team member",
                "enforcement": "Available to Owners, Administrators, Managers, and Team Leads within authorized projects",
                "roles": {
                    "owner": _cell("allowed", "Allowed"),
                    "admin": _cell("conditional", "Conditional", "Organization-visible projects allowed; restricted projects require membership or designated Project Lead assignment."),
                    "manager": _cell("conditional", "Conditional", "Restricted projects require project membership or designated Project Lead assignment."),
                    "lead": _cell("conditional", "Conditional", "Restricted projects require project membership or designated Project Lead assignment."),
                    "member": _cell("not_allowed", "Not allowed"),
                    "viewer": _cell("not_allowed", "Not allowed"),
                },
            },
            {
                "id": "tasks_edit_delete",
                "name": "Edit task details, update status, or delete tasks",
                "enforcement": "Owners, authorized Administrators, task creator, or assignee (status only) within authorized projects",
                "roles": {
                    "owner": _cell("allowed", "Allowed"),
                    "admin": _cell("conditional", "Conditional", "Organization-visible tasks are editable; restricted project tasks require membership or designated Project Lead assignment."),
                    "manager": _cell("conditional", "Conditional", "May edit or delete tasks they created within authorized projects; task assignees may update status."),
                    "lead": _cell("conditional", "Conditional", "May edit or delete tasks they created within authorized projects; task assignees may update status."),
                    "member": _cell("conditional", "Conditional", "May edit or delete tasks they created within authorized projects; task assignees may update status."),
                    "viewer": _cell("conditional", "Conditional", "Read-only by default; allowed only for created/assigned tasks inside projects with an explicit contributor or leadership role."),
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
                "name": "View, create, and comment on tickets",
                "enforcement": "Permissions apply within authorized projects",
                "roles": {
                    "owner": _cell("allowed", "Allowed"),
                    "admin": _cell("conditional", "Conditional", "Organization-visible projects are accessible; restricted projects require membership or designated Project Lead assignment."),
                    "manager": _cell("conditional", "Conditional", "Restricted projects require project membership or designated Project Lead assignment."),
                    "lead": _cell("conditional", "Conditional", "Restricted projects require project membership or designated Project Lead assignment."),
                    "member": _cell("conditional", "Conditional", "Restricted projects require project membership or designated Project Lead assignment."),
                    "viewer": _cell("conditional", "Conditional", "Read-only viewing in authorized projects; creating or commenting requires an explicit contributor or leadership project role."),
                },
            },
            {
                "id": "tickets_sla_override",
                "name": "Set manual SLA deadline override when creating a ticket",
                "enforcement": "Available to Owners and Administrators within authorized projects",
                "roles": {
                    "owner": _cell("allowed", "Allowed"),
                    "admin": _cell("conditional", "Conditional", "Allowed in organization-visible projects or assigned restricted projects."),
                    "manager": _cell("not_allowed", "Not allowed"),
                    "lead": _cell("not_allowed", "Not allowed"),
                    "member": _cell("not_allowed", "Not allowed"),
                    "viewer": _cell("not_allowed", "Not allowed"),
                },
            },
            {
                "id": "tickets_verify_close",
                "name": "Verify & Close / Close tickets",
                "enforcement": "Requires verification authority and an eligible ticket status",
                "roles": {
                    "owner": _cell("conditional", "Conditional", "Available across organization tickets when the ticket status is eligible for closing."),
                    "admin": _cell("conditional", "Conditional", "Requires designated Project Lead or Project Manager/Lead role on the ticket's project, project access, and an eligible ticket status."),
                    "manager": _cell("conditional", "Conditional", "Requires authorized project access (including restricted project membership) and an eligible ticket status (passed to reviewer, in progress as assignee, or resolved)."),
                    "lead": _cell("conditional", "Conditional", "Requires authorized project access (including restricted project membership) and an eligible ticket status (passed to reviewer, in progress as assignee, or resolved)."),
                    "member": _cell("conditional", "Conditional", "Not allowed by default; available only if designated as Project Lead or Project Manager/Lead on that project."),
                    "viewer": _cell("conditional", "Conditional", "Not allowed by default; available only if designated as Project Lead or Project Manager/Lead on that project."),
                },
            },
            {
                "id": "tickets_creator_governance",
                "name": "Ticket Governance: Reopen and Direct Reassign",
                "enforcement": "Organization Owner or original ticket creator with Manager/Lead authority",
                "roles": {
                    "owner": _cell("allowed", "Allowed", "Authorized across all organization tickets (tickets must be closed or resolved before reopening)."),
                    "admin": _cell("conditional", "Conditional", "Not allowed by default; available only if designated as Project Lead/Manager on the project and also the original ticket creator."),
                    "manager": _cell("conditional", "Conditional", "Available only for tickets they originally created within authorized projects; non-creator Managers are not permitted."),
                    "lead": _cell("conditional", "Conditional", "Available only for tickets they originally created within authorized projects; non-creator Team Leads are not permitted."),
                    "member": _cell("not_allowed", "Not allowed", "Ordinary members cannot reopen or directly reassign tickets."),
                    "viewer": _cell("not_allowed", "Not allowed"),
                },
            },
            {
                "id": "tickets_assignee_workflow",
                "name": "Accept, decline, hand off, hold, or resume an assigned ticket",
                "enforcement": "Current ticket assignee within active organization",
                "roles": {
                    "owner": _cell("conditional", "Conditional", "Available when assigned as the current ticket assignee."),
                    "admin": _cell("conditional", "Conditional", "Available when assigned as the current ticket assignee."),
                    "manager": _cell("conditional", "Conditional", "Available when assigned as the current ticket assignee."),
                    "lead": _cell("conditional", "Conditional", "Available when assigned as the current ticket assignee."),
                    "member": _cell("conditional", "Conditional", "Available when assigned as the current ticket assignee."),
                    "viewer": _cell("conditional", "Conditional", "Read-only by default; available only if granted an explicit contributor or leadership role on the project and assigned."),
                },
            },
            {
                "id": "tickets_delete",
                "name": "Delete ticket",
                "enforcement": "Organization Owner within own organization, or Administrator within authorized project scope",
                "roles": {
                    "owner": _cell("allowed", "Allowed"),
                    "admin": _cell("conditional", "Conditional", "Allowed in organization-visible projects or restricted projects with membership or designated Lead assignment (unless project-level Viewer)."),
                    "manager": _cell("not_allowed", "Not allowed", "Managers cannot delete tickets."),
                    "lead": _cell("not_allowed", "Not allowed", "Team Leads cannot delete tickets."),
                    "member": _cell("not_allowed", "Not allowed", "Members, creators, and assignees cannot delete tickets."),
                    "viewer": _cell("not_allowed", "Not allowed", "Viewers cannot delete tickets."),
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
                "name": "View, start, and reply to discussions",
                "enforcement": "Permissions apply within authorized projects",
                "roles": {
                    "owner": _cell("allowed", "Allowed"),
                    "admin": _cell("conditional", "Conditional", "Organization-visible discussions allowed; restricted projects require membership or designated Project Lead assignment."),
                    "manager": _cell("conditional", "Conditional", "Restricted projects require project membership or designated Project Lead assignment."),
                    "lead": _cell("conditional", "Conditional", "Restricted projects require project membership or designated Project Lead assignment."),
                    "member": _cell("conditional", "Conditional", "Restricted projects require project membership or designated Project Lead assignment."),
                    "viewer": _cell("conditional", "Conditional", "Can view discussions in authorized projects; creating or replying requires an explicit contributor or leadership project role."),
                },
            },
            {
                "id": "discussions_pin",
                "name": "Pin or unpin discussion threads",
                "enforcement": "Owners, Administrators, Managers, Team Leads, or designated Project Lead within authorized projects",
                "roles": {
                    "owner": _cell("allowed", "Allowed"),
                    "admin": _cell("conditional", "Conditional", "Restricted projects require membership or designated Project Lead assignment."),
                    "manager": _cell("conditional", "Conditional", "Restricted projects require membership or designated Project Lead assignment."),
                    "lead": _cell("conditional", "Conditional", "Restricted projects require membership or designated Project Lead assignment."),
                    "member": _cell("conditional", "Conditional", "Available only when assigned as the designated Project Lead."),
                    "viewer": _cell("conditional", "Conditional", "Available only when assigned as the designated Project Lead."),
                },
            },
            {
                "id": "discussions_moderate",
                "name": "Edit or delete discussions, replies, and attachments",
                "enforcement": "Original author/uploader or Owners and authorized Administrators",
                "roles": {
                    "owner": _cell("allowed", "Allowed"),
                    "admin": _cell("conditional", "Conditional", "Organization-visible discussions allowed; restricted projects require membership or designated Project Lead assignment."),
                    "manager": _cell("conditional", "Conditional", "Available for discussions, replies, or attachments they authored or uploaded inside authorized projects."),
                    "lead": _cell("conditional", "Conditional", "Available for discussions, replies, or attachments they authored or uploaded inside authorized projects."),
                    "member": _cell("conditional", "Conditional", "Available for discussions, replies, or attachments they authored or uploaded inside authorized projects."),
                    "viewer": _cell("conditional", "Conditional", "Read-only by default; available only inside projects with an explicit contributor or leadership role for own items."),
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
                "name": "List, upload, and download workspace and project files",
                "enforcement": "Permissions apply within authorized projects",
                "roles": {
                    "owner": _cell("allowed", "Allowed"),
                    "admin": _cell("conditional", "Conditional", "Organization-visible projects are accessible; restricted projects require membership or designated Project Lead assignment."),
                    "manager": _cell("conditional", "Conditional", "Restricted projects require project membership or designated Project Lead assignment."),
                    "lead": _cell("conditional", "Conditional", "Restricted projects require project membership or designated Project Lead assignment."),
                    "member": _cell("conditional", "Conditional", "Restricted projects require project membership or designated Project Lead assignment."),
                    "viewer": _cell("conditional", "Conditional", "May list and download authorized project files; uploading requires an explicit contributor or leadership project role."),
                },
            },
            {
                "id": "files_delete",
                "name": "Delete project files",
                "enforcement": "Owner, authorized Administrator, designated Project Lead, or non-viewer original uploader within authorized projects",
                "roles": {
                    "owner": _cell("allowed", "Allowed"),
                    "admin": _cell("conditional", "Conditional", "Organization-visible files allowed; restricted project files require membership or designated Project Lead assignment (unless project-level Viewer)."),
                    "manager": _cell("conditional", "Conditional", "Allowed for files they uploaded or inside projects where they are designated Project Lead (unless project-level Viewer)."),
                    "lead": _cell("conditional", "Conditional", "Allowed for files they uploaded or inside projects where they are designated Project Lead (unless project-level Viewer)."),
                    "member": _cell("conditional", "Conditional", "Allowed only for files they originally uploaded or when designated Project Lead within authorized projects."),
                    "viewer": _cell("not_allowed", "Not allowed", "Read-only Viewers cannot delete project files, even if they originally uploaded them."),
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
                "name": "View SLA metrics, overview, and active policies",
                "enforcement": "Available to active organization members",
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
                "name": "Create, update, or delete workspace and project SLA policies and thresholds",
                "enforcement": "Available to Organization Owners and Administrators only (restricted projects require membership or Lead assignment for Administrators)",
                "roles": {
                    "owner": _cell("allowed", "Allowed"),
                    "admin": _cell("conditional", "Conditional", "Manages workspace SLA policies and project-specific SLA overrides for accessible projects; restricted projects require membership or designated Project Lead assignment."),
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
                "name": "View, create, and update RCA drafts",
                "enforcement": "Permissions apply within authorized projects",
                "roles": {
                    "owner": _cell("allowed", "Allowed"),
                    "admin": _cell("conditional", "Conditional", "Organization-visible projects are accessible; restricted projects require membership or designated Project Lead assignment."),
                    "manager": _cell("conditional", "Conditional", "Restricted projects require project membership or designated Project Lead assignment."),
                    "lead": _cell("conditional", "Conditional", "Restricted projects require project membership or designated Project Lead assignment."),
                    "member": _cell("conditional", "Conditional", "Restricted projects require project membership or designated Project Lead assignment."),
                    "viewer": _cell("conditional", "Conditional", "Can view RCAs within authorized projects; authoring requires an explicit contributor or leadership project role."),
                },
            },
            {
                "id": "rca_approve",
                "name": "Sign off and approve formal RCA reports",
                "enforcement": "Available to Owners, Administrators, Managers, and Team Leads within authorized projects",
                "roles": {
                    "owner": _cell("allowed", "Allowed"),
                    "admin": _cell("conditional", "Conditional", "Organization-visible projects are accessible; restricted projects require membership or designated Project Lead assignment."),
                    "manager": _cell("conditional", "Conditional", "Included at the same hierarchy tier as Team Lead; restricted projects require membership or designated Project Lead assignment."),
                    "lead": _cell("conditional", "Conditional", "Restricted projects require project membership or designated Project Lead assignment."),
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
                "name": "View reports dashboard and export analytics data",
                "enforcement": "Available to active organization members; restricted project metrics are excluded unless authorized",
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
                "name": "View and export organization audit logs",
                "enforcement": "Available to Organization Owner and Administrators within authorized project scope",
                "roles": {
                    "owner": _cell("allowed", "Allowed"),
                    "admin": _cell("conditional", "Conditional", "Restricted project audit logs are excluded unless Administrator is a Project Member or designated Project Lead."),
                    "manager": _cell("not_allowed", "Not allowed", "Organization audit logs are restricted to Owner and Administrator; project and ticket activity remain visible in authorized workspaces."),
                    "lead": _cell("not_allowed", "Not allowed", "Organization audit logs are restricted to Owner and Administrator; project and ticket activity remain visible in authorized workspaces."),
                    "member": _cell("not_allowed", "Not allowed"),
                    "viewer": _cell("not_allowed", "Not allowed"),
                },
            },
        ],
    },
]


def get_assignable_roles_for_caller(caller_role: str | None) -> List[Dict[str, Any]]:
    """
    Return the canonical organization roles the authenticated caller is authorized to assign.
    """
    clean_caller = normalize_org_role(caller_role)
    if clean_caller not in ("owner", "admin"):
        return []

    role_defs = {r["id"]: r for r in ORGANIZATION_ROLE_DEFINITIONS}
    if clean_caller == "owner":
        allowed_ids = ["owner", "admin", "manager", "lead", "member", "viewer"]
    else:
        allowed_ids = ["admin", "manager", "lead", "member", "viewer"]

    return [
        {
            "id": role_id,
            "label": role_defs[role_id]["label"],
            "tier": role_defs[role_id]["tier"],
            "hierarchy_rank": role_defs[role_id]["hierarchy_rank"],
            "description": role_defs[role_id]["description"],
            "highlights": role_defs[role_id]["highlights"],
        }
        for role_id in allowed_ids
    ]


def normalize_org_role_for_counts(role: str | None) -> str:
    """
    Map persisted organization role identifiers to their canonical role family bucket for display counts.
    """
    normalized = normalize_org_role(role)
    if normalized in CANONICAL_ORG_ROLE_IDS:
        return normalized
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
    effective_caller_role = normalize_org_role(caller_role)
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
        "caller_role": effective_caller_role,
        "assignable_roles": get_assignable_roles_for_caller(effective_caller_role),
        "total_active_members": total_active_members,
        "raw_role_counts": raw_role_counts,
        "organization_roles": org_roles_payload,
        "project_roles": project_roles_payload,
        "permission_categories": PERMISSION_CATEGORIES,
        "read_only": True,
        "governance_rules": {
            "verify_close_org_roles": sorted(VERIFY_CLOSE_ORG_ROLES),
            "verify_close_project_roles": sorted(VERIFY_CLOSE_PROJECT_ROLES),
            "creator_governance_summary": (
                "Organization Owners may reopen or reassign any ticket in the organization. "
                "Managers and Team Leads may verify and close eligible tickets and may reopen or "
                "reassign only tickets they originally created, within non-restricted or assigned "
                "restricted projects."
            ),
        },
    }
