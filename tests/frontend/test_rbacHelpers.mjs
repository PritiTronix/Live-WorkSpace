import test from 'node:test';
import assert from 'node:assert/strict';
import {
  filterPermissionCategories,
  formatRoleBadgeLabel,
  getPermissionStatusMeta,
} from '../../frontend/src/modules/roles-permissions/utils/rbacHelpers.js';
import {
  canUserGovernTicket,
  canUserVerifyOrCloseTicket,
} from '../../frontend/src/modules/tickets/utils/ticketPermissions.js';

const SAMPLE_CATEGORIES = [
  {
    id: 'tickets',
    label: 'Tickets',
    capabilities: [
      {
        id: 'tickets_creator_governance',
        name: 'Ticket Governance: Reopen & Direct Reassign',
        enforcement: 'check_ticket_creator_governance_permission',
        roles: {
          owner: { status: 'allowed', summary: 'Allowed', condition: 'Any ticket in org.' },
          manager: { status: 'conditional', summary: 'Conditional', condition: 'Creator only.' },
          member: { status: 'not_allowed', summary: 'Not allowed', condition: null },
        },
      },
    ],
  },
  {
    id: 'sla',
    label: 'SLA',
    capabilities: [
      {
        id: 'sla_manage',
        name: 'Manage SLA policies',
        enforcement: 'require_roles(["owner", "admin"])',
        roles: {
          owner: { status: 'allowed', summary: 'Allowed' },
          manager: { status: 'not_allowed', summary: 'Not allowed' },
        },
      },
    ],
  },
];

test('getPermissionStatusMeta returns accurate labels for all 4 permission states', () => {
  assert.equal(getPermissionStatusMeta('allowed').label, 'Allowed');
  assert.equal(getPermissionStatusMeta('restricted').label, 'Restricted');
  assert.equal(getPermissionStatusMeta('conditional').label, 'Conditional');
  assert.equal(getPermissionStatusMeta('not_allowed').label, 'Not Allowed');
});

test('filterPermissionCategories filters by category and search query across conditions', () => {
  const onlySla = filterPermissionCategories(SAMPLE_CATEGORIES, { categoryId: 'sla' });
  assert.equal(onlySla.length, 1);
  assert.equal(onlySla[0].id, 'sla');

  const creatorSearch = filterPermissionCategories(SAMPLE_CATEGORIES, {
    searchQuery: 'creator only',
    selectedRoleId: 'manager',
  });
  assert.equal(creatorSearch.length, 1);
  assert.equal(creatorSearch[0].id, 'tickets');
});

test('formatRoleBadgeLabel formats underscore identifiers cleanly', () => {
  assert.equal(formatRoleBadgeLabel('project_manager'), 'Project Manager');
  assert.equal(formatRoleBadgeLabel('owner'), 'Owner');
});

test('ticketPermissions.js preserves creator-scoped governance and restricted project rules', () => {
  const manager = { id: 'u-mgr', role: 'manager', organization_id: 'org-1' };
  const member = { id: 'u-mem', role: 'member', organization_id: 'org-1' };
  const ownTicket = {
    reporter_id: 'u-mgr',
    project: { organization_id: 'org-1', visibility: 'organization', lead_id: 'u-other' },
  };
  const otherTicket = {
    reporter_id: 'u-other',
    project: { organization_id: 'org-1', visibility: 'organization', lead_id: 'u-other' },
  };
  const restrictedTicket = {
    reporter_id: 'u-mgr',
    project: { organization_id: 'org-1', visibility: 'restricted', lead_id: 'u-other' },
  };

  assert.equal(canUserVerifyOrCloseTicket(manager, ownTicket), true);
  assert.equal(canUserGovernTicket(manager, ownTicket), true);
  assert.equal(canUserGovernTicket(manager, otherTicket), false);
  assert.equal(canUserGovernTicket(manager, restrictedTicket), false);
  assert.equal(canUserVerifyOrCloseTicket(member, ownTicket), false);
});
