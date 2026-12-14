import test from 'node:test';
import assert from 'node:assert/strict';

globalThis.window = {
  location: { origin: 'http://localhost:5173', protocol: 'http:', hostname: 'localhost', host: 'localhost:5173' },
};

const {
  buildWebSocketUrl,
  extractCsrfTokenFromResponse,
  getCookieValue,
  isWsWorkspaceRevocationClose,
  sanitizeInternalRedirect,
  shouldAttemptWsAuthRefresh,
} = await import('../utils/authCookieHelpers.js');

test('buildWebSocketUrl never appends JWT query tokens to WebSocket URLs', () => {
  const url = buildWebSocketUrl('/api/v1/tickets/ws/org_123', 'eyJhbGciOiJIUzI1NiJ9.secret.sig');
  assert.equal(url.includes('token='), false);
  assert.equal(url.endsWith('/api/v1/tickets/ws/org_123'), true);

  const stripped = buildWebSocketUrl('/api/v1/dashboard/ws?token=leaked&foo=bar');
  assert.equal(stripped.includes('token='), false);
  assert.equal(stripped.includes('foo=bar'), true);
});

test('getCookieValue parses CSRF cookie cleanly without reading localStorage', () => {
  globalThis.document = { cookie: 'other=1; lw_csrf_token=csrf_abc123; another=2' };
  assert.equal(getCookieValue('lw_csrf_token'), 'csrf_abc123');
  assert.equal(getCookieValue('missing_cookie'), null);
});

test('extractCsrfTokenFromResponse supports separate-origin exposed headers and response body', () => {
  assert.equal(
    extractCsrfTokenFromResponse({
      headers: { 'x-csrf-token': 'hdr_csrf_1' },
      data: { token_type: 'cookie' },
    }),
    'hdr_csrf_1'
  );
  assert.equal(
    extractCsrfTokenFromResponse({
      headers: new Headers({ 'X-CSRF-Token': 'hdr_csrf_2' }),
      data: {},
    }),
    'hdr_csrf_2'
  );
  assert.equal(
    extractCsrfTokenFromResponse({
      headers: {},
      data: { csrf_token: 'body_csrf_3' },
    }),
    'body_csrf_3'
  );
  assert.equal(extractCsrfTokenFromResponse({ headers: {}, data: {} }), null);
});

test('WebSocket refresh & revocation classifiers prevent infinite loops and false revocations', () => {
  assert.equal(
    shouldAttemptWsAuthRefresh({ code: 1008, reason: 'Invalid or expired token' }, false),
    true
  );
  // Prevent infinite refresh-reconnect loops after one failed/retried attempt
  assert.equal(
    shouldAttemptWsAuthRefresh({ code: 1008, reason: 'Invalid or expired token' }, true),
    false
  );
  assert.equal(
    shouldAttemptWsAuthRefresh({ code: 1008, reason: 'Session expired or revoked' }, false),
    false
  );

  assert.equal(isWsWorkspaceRevocationClose({ code: 1008, reason: 'Session expired or revoked' }), false);
  assert.equal(isWsWorkspaceRevocationClose({ code: 1008, reason: 'Session invalidated' }), false);
  assert.equal(isWsWorkspaceRevocationClose({ code: 1008, reason: 'Invalid or expired token' }), false);
  assert.equal(isWsWorkspaceRevocationClose({ code: 1008, reason: 'membership_suspended' }), true);
  assert.equal(isWsWorkspaceRevocationClose({ code: 1008, reason: 'cross_org_denied' }), true);
});

test('sanitizeInternalRedirect blocks backslash/tab open-redirect payloads and preserves safe workspace paths', () => {
  assert.equal(sanitizeInternalRedirect('/workspace/projects?tab=files'), '/workspace/projects?tab=files');
  assert.equal(sanitizeInternalRedirect('/\\evil.com'), null);
  assert.equal(sanitizeInternalRedirect('//evil.com'), null);
  assert.equal(sanitizeInternalRedirect('/workspace/\tevil'), null);
  assert.equal(sanitizeInternalRedirect('https://evil.com'), null);
  assert.equal(sanitizeInternalRedirect('/auth/google/callback?code=1'), null);
  assert.equal(sanitizeInternalRedirect(''), null);
});
