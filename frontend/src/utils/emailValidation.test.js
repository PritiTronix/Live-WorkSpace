import test from 'node:test';
import assert from 'node:assert/strict';
import {
  getEmailTypoSuggestion,
  normalizeEmail,
  validateEmail,
} from './emailValidation.js';

test('supports valid public, corporate, custom domains, subdomains, plus-addressing, and modern TLDs', () => {
  const validEmails = [
    'alice@gmail.com',
    'bob@outlook.com',
    'carol@acme-corp.co.uk',
    'eng@internal-system.technology',
    'alice+jira@mail.sub.company.dev',
    'founder@startup.ai',
    '  Mixed.Case+Tag@Enterprise.CLOUD  ',
  ];

  for (const raw of validEmails) {
    const res = validateEmail(raw);
    assert.equal(res.valid, true, `Expected valid for ${raw}: ${res.error}`);
    assert.equal(res.error, null);
    assert.equal(res.normalized, raw.trim().toLowerCase());
  }
});

test('trims whitespace and normalizes consistently without colliding plus-addressed accounts', () => {
  assert.equal(normalizeEmail('  Alice+Work@Example.COM  '), 'alice+work@example.com');
  assert.notEqual(
    normalizeEmail('alice+work@gmail.com'),
    normalizeEmail('alice@gmail.com')
  );
  assert.notEqual(
    normalizeEmail('a.lice@company.com'),
    normalizeEmail('alice@company.com')
  );
});

test('rejects malformed email syntax and invalid domain structures', () => {
  const invalidEmails = [
    '',
    '   ',
    'plainaddress',
    '@company.com',
    'user@',
    'user@domain',
    'user@domain..com',
    'user@-domain.com',
    'user@domain-.com',
    'user..dots@domain.com',
    'user name@domain.com',
    'user@127.0.0.1',
    'user@domain.123',
    'user@a.b',
    'user@example.com.',
  ];

  for (const bad of invalidEmails) {
    const res = validateEmail(bad);
    assert.equal(res.valid, false, `Expected invalid for ${bad}`);
    assert.ok(res.error);
  }
});

test('provides non-blocking typo suggestions and preserves custom domains', () => {
  const cases = [
    ['alice@gmial.com', 'alice@gmail.com'],
    ['alice+work@gmal.com', 'alice+work@gmail.com'],
    ['bob@hotmial.com', 'bob@hotmail.com'],
    ['carol@outlok.com', 'carol@outlook.com'],
  ];

  for (const [input, expectedSuggestion] of cases) {
    // Syntax validation itself remains non-blocking
    assert.equal(validateEmail(input).valid, true);
    const suggestion = getEmailTypoSuggestion(input);
    assert.ok(suggestion, `Expected typo suggestion for ${input}`);
    assert.equal(suggestion.suggestedEmail, expectedSuggestion);
  }

  // Explicit acceptance simulation: caller receives suggestedEmail without input mutation
  const original = 'user@gmial.com';
  const suggestion = getEmailTypoSuggestion(original);
  assert.equal(original, 'user@gmial.com');
  assert.equal(suggestion.suggestedEmail, 'user@gmail.com');

  // Custom domains must not trigger false typo blocks or rejections
  assert.equal(validateEmail('team@gmal-corp.com').valid, true);
  assert.equal(getEmailTypoSuggestion('team@gmal-corp.com'), null);
  assert.equal(validateEmail('ops@acme-outlok.io').valid, true);
  assert.equal(getEmailTypoSuggestion('ops@acme-outlok.io'), null);
});
