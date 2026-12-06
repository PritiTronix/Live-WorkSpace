import test from 'node:test';
import assert from 'node:assert/strict';
import {
  resolveActiveOrganizationName,
  resolveActiveOrganizationIndustry,
  getAudienceLabel,
  getReactionInfo,
  isValidDiscussionSummary,
  getDiscussionPermissions,
} from './discussionHelpers.js';

test('getReactionInfo maps user-ID arrays to numeric counts and never returns raw user IDs', () => {
  const disc = {
    id: 'disc_1',
    reactions: JSON.stringify({ '👍': ['usr_38df8983', 'usr_23fdf662'], '🚀': [] }),
  };

  const thumbs = getReactionInfo(disc, '👍', 'usr_23fdf662');
  assert.equal(thumbs.count, 2);
  assert.equal(thumbs.userReacted, true);

  const thumbsOther = getReactionInfo(disc, '👍', 'usr_999');
  assert.equal(thumbsOther.count, 2);
  assert.equal(thumbsOther.userReacted, false);

  const rocket = getReactionInfo(disc, '🚀', 'usr_23fdf662');
  assert.equal(rocket.count, 0);
  assert.equal(rocket.userReacted, false);

  const heart = getReactionInfo(disc, '❤️', 'usr_23fdf662');
  assert.equal(heart.count, 0);
});

test('getReactionInfo prefers server reaction_summary when present', () => {
  const disc = {
    id: 'disc_2',
    reactions: '{"👍":["usr_38df8983"]}',
    reaction_summary: {
      '👍': {
        count: 1,
        user_reacted: true,
        users: [{ id: 'usr_38df8983', full_name: 'prit', avatar_url: null }],
      },
    },
  };

  const info = getReactionInfo(disc, '👍', 'usr_38df8983');
  assert.equal(info.count, 1);
  assert.equal(info.userReacted, true);
  assert.equal(info.users[0].full_name, 'prit');
});

test('resolveActiveOrganizationName resolves active org without hardcoded fallback', () => {
  assert.equal(resolveActiveOrganizationName(null), '');
  assert.equal(resolveActiveOrganizationName({}), '');
  assert.equal(
    resolveActiveOrganizationName({
      organization_id: 'org_2',
      memberships: [
        { id: 'org_1', name: 'TCS' },
        { id: 'org_2', name: 'Automax' },
      ],
    }),
    'Automax'
  );
  assert.equal(
    resolveActiveOrganizationName({
      organization_id: 'org_2',
      organization: { id: 'org_2', name: 'Automax', industry: 'Other', industry_other: 'Robotics' },
    }),
    'Automax'
  );
  assert.equal(
    resolveActiveOrganizationIndustry({
      organization: { id: 'org_2', name: 'Automax', industry: 'Other', industry_other: 'Robotics' },
    }),
    'Robotics'
  );
});

test('getAudienceLabel reflects project visibility accurately', () => {
  assert.equal(getAudienceLabel({ project_visibility: 'organization', project_name: 'MyBillBook' }), 'Entire Workspace');
  assert.equal(getAudienceLabel({ project_visibility: 'restricted', project_name: 'Secret Ops' }), 'Project Members (Secret Ops)');
});

test('isValidDiscussionSummary rejects invalid payloads and accepts legitimate zero counts', () => {
  assert.equal(isValidDiscussionSummary(null), false);
  assert.equal(isValidDiscussionSummary({ total: 0 }), false);
  assert.equal(
    isValidDiscussionSummary({
      total: 0,
      counts: { all: 0, announcement: 0, question: 0, rfc: 0, general: 0 },
      pinned_notices: [],
      topics: [],
      trending_topics: [],
    }),
    true
  );
});

test('getDiscussionPermissions enforces author and admin boundaries', () => {
  const disc = { author_id: 'usr_1' };
  assert.deepEqual(getDiscussionPermissions(disc, { id: 'usr_1', role: 'member' }), {
    canEdit: true,
    canDelete: true,
    canPin: true,
  });
  assert.deepEqual(getDiscussionPermissions(disc, { id: 'usr_2', role: 'member' }), {
    canEdit: false,
    canDelete: false,
    canPin: false,
  });
  assert.deepEqual(getDiscussionPermissions(disc, { id: 'usr_3', role: 'owner' }), {
    canEdit: true,
    canDelete: true,
    canPin: true,
  });
  // Read-only viewer cannot edit/delete/pin even if listed as author
  assert.deepEqual(getDiscussionPermissions(disc, { id: 'usr_1', role: 'viewer' }), {
    canEdit: false,
    canDelete: false,
    canPin: false,
  });
  // Legacy project_manager maps to Manager pin capability
  assert.deepEqual(getDiscussionPermissions(disc, { id: 'usr_4', role: 'project_manager' }), {
    canEdit: false,
    canDelete: false,
    canPin: true,
  });
});
