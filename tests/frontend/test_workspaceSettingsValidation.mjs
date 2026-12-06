import test from 'node:test';
import assert from 'node:assert/strict';
import {
  getOrganizationInitials,
  validateIndustryOtherInput,
  validateLogoFile,
  validateWorkspaceSettingsForm,
} from '../../frontend/src/modules/settings/utils/workspaceSettingsValidation.js';

test('getOrganizationInitials derives real initials without hardcoded fallback', () => {
  assert.equal(getOrganizationInitials('Alpha Cloud Core'), 'AC');
  assert.equal(getOrganizationInitials('Acme'), 'AC');
  assert.equal(getOrganizationInitials(''), '');
  assert.equal(getOrganizationInitials(null), '');
});

test('validateWorkspaceSettingsForm validates name, slug, timezone, schedule, and industry_other', () => {
  const valid = validateWorkspaceSettingsForm({
    name: 'Alpha Cloud',
    slug: 'alpha-cloud',
    industry: 'technology',
    industry_other: '',
    timezone: 'UTC',
    working_schedule: '24x7 Continuous Tier-1 Operations',
  });
  assert.equal(valid.isValid, true);
  assert.deepEqual(valid.errors, {});

  const invalid = validateWorkspaceSettingsForm({
    name: 'A',
    slug: 'Bad Slug!',
    industry: 'other',
    industry_other: '',
    timezone: '',
    working_schedule: '',
  });
  assert.equal(invalid.isValid, false);
  assert.ok(invalid.errors.name);
  assert.ok(invalid.errors.slug);
  assert.ok(invalid.errors.industry_other);
  assert.ok(invalid.errors.timezone);
  assert.ok(invalid.errors.working_schedule);
});

test('validateIndustryOtherInput enforces onboarding parity rules', () => {
  assert.equal(validateIndustryOtherInput('Cloud & SRE'), null);
  assert.ok(validateIndustryOtherInput(' LeadingSpace'));
  assert.ok(validateIndustryOtherInput('X'));
});

test('validateLogoFile enforces MIME type and 2MB size limit', () => {
  assert.equal(validateLogoFile({ type: 'image/png', size: 1024 }), null);
  assert.ok(validateLogoFile({ type: 'image/svg+xml', size: 1024 }));
  assert.ok(validateLogoFile({ type: 'image/png', size: 3 * 1024 * 1024 }));
});
