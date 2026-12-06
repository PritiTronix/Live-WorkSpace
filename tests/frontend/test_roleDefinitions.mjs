import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CANONICAL_ORG_ROLES,
  canEditMemberRole,
  getAssignableOrgRoles,
  getInvitableOrgRoles,
  getOrgRoleMeta,
  matchesRoleFilter,
} from '../../frontend/src/modules/roles-permissions/constants/roleDefinitions.js';

test('CANONICAL_ORG_ROLES defines all 6 canonical organization role families cleanly', () => {
  const ids = CANONICAL_ORG_ROLES.map((r) => r.id);
  assert.deepEqual(ids, ['owner', 'admin', 'manager', 'lead', 'member', 'viewer']);
});

test('getOrgRoleMeta resolves canonical and legacy persisted roles consistently', () => {
  assert.equal(getOrgRoleMeta('owner').label, 'Organization Owner');
  assert.equal(getOrgRoleMeta('admin').label, 'Administrator');
  assert.equal(getOrgRoleMeta('lead').label, 'Team Lead');
  assert.equal(getOrgRoleMeta('viewer').label, 'Viewer');
  assert.equal(getOrgRoleMeta('project_manager').label, 'Project Manager (Legacy)');
  assert.equal(getOrgRoleMeta('employee').label, 'Employee (Legacy)');
  assert.equal(getOrgRoleMeta('developer').label, 'Developer (Legacy)');
});

test('canEditMemberRole enforces owner/admin hierarchy and blocks admin self-edit or owner modification', () => {
  const owner = { id: 'u1', role: 'owner' };
  const admin = { id: 'u2', role: 'admin' };
  const manager = { id: 'u3', role: 'manager' };
  const member = { id: 'u4', role: 'member' };

  assert.equal(canEditMemberRole(owner, member), true);
  assert.equal(canEditMemberRole(owner, admin), true);
  assert.equal(canEditMemberRole(owner, owner), true);

  assert.equal(canEditMemberRole(admin, member), true);
  assert.equal(canEditMemberRole(admin, manager), true);
  assert.equal(canEditMemberRole(admin, admin), false);
  assert.equal(canEditMemberRole(admin, owner), false);

  assert.equal(canEditMemberRole(manager, member), false);
  assert.equal(canEditMemberRole(member, member), false);
});

test('getAssignableOrgRoles and getInvitableOrgRoles enforce role assignment rules', () => {
  const ownerAssignable = getAssignableOrgRoles('owner').map((r) => r.id);
  assert.deepEqual(ownerAssignable, ['owner', 'admin', 'manager', 'lead', 'member', 'viewer']);

  const adminAssignable = getAssignableOrgRoles('admin').map((r) => r.id);
  assert.deepEqual(adminAssignable, ['admin', 'manager', 'lead', 'member', 'viewer']);

  assert.deepEqual(getAssignableOrgRoles('manager'), []);

  const ownerInvitable = getInvitableOrgRoles('owner').map((r) => r.id);
  const adminInvitable = getInvitableOrgRoles('admin').map((r) => r.id);
  assert.deepEqual(ownerInvitable, ['admin', 'manager', 'lead', 'member', 'viewer']);
  assert.deepEqual(adminInvitable, ['admin', 'manager', 'lead', 'member', 'viewer']);
  assert.deepEqual(getInvitableOrgRoles('lead'), []);
});

test('matchesRoleFilter aligns legacy roles under canonical filter families', () => {
  assert.equal(matchesRoleFilter('project_manager', 'manager'), true);
  assert.equal(matchesRoleFilter('employee', 'member'), true);
  assert.equal(matchesRoleFilter('developer', 'member'), true);
  assert.equal(matchesRoleFilter('lead', 'lead'), true);
  assert.equal(matchesRoleFilter('viewer', 'member'), false);
  assert.equal(matchesRoleFilter('viewer', 'all'), true);
});
