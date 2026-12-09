/**
 * Shared Frontend Email Validation, Normalization, and Non-Blocking Typo Suggestions
 *
 * - Supports valid public providers, corporate domains, custom domains, subdomains,
 *   plus-addressing (`user+tag@domain.tld`), modern TLDs, and Unicode/IDN characters.
 * - Rejects malformed syntax, missing domain parts, invalid characters, and invalid
 *   domain structures (`..`, leading/trailing `-`, trailing `.`, numeric TLDs).
 * - Trims leading/trailing whitespace and normalizes consistently without stripping
 *   local-part `+tag` or `.` semantics.
 * - Provides non-blocking typo suggestions without altering user input.
 */

export const COMMON_EMAIL_DOMAIN_TYPOS = Object.freeze({
  'gmial.com': 'gmail.com',
  'gmal.com': 'gmail.com',
  'gamil.com': 'gmail.com',
  'gnail.com': 'gmail.com',
  'gmali.com': 'gmail.com',
  'gmaill.com': 'gmail.com',
  'gmai.com': 'gmail.com',
  'gmaul.com': 'gmail.com',
  'gimail.com': 'gmail.com',
  'gmsil.com': 'gmail.com',
  'gmail.con': 'gmail.com',
  'gmail.co': 'gmail.com',
  'gmail.cm': 'gmail.com',
  'gmail.om': 'gmail.com',
  'hotmial.com': 'hotmail.com',
  'hotmal.com': 'hotmail.com',
  'hotamil.com': 'hotmail.com',
  'hotmaill.com': 'hotmail.com',
  'hotmai.com': 'hotmail.com',
  'homail.com': 'hotmail.com',
  'htmail.com': 'hotmail.com',
  'hotmail.con': 'hotmail.com',
  'hotmail.cm': 'hotmail.com',
  'outlok.com': 'outlook.com',
  'outllok.com': 'outlook.com',
  'oulook.com': 'outlook.com',
  'outloook.com': 'outlook.com',
  'otlook.com': 'outlook.com',
  'outook.com': 'outlook.com',
  'outlook.con': 'outlook.com',
  'outlook.cm': 'outlook.com',
  'yaho.com': 'yahoo.com',
  'yahooo.com': 'yahoo.com',
  'yhoo.com': 'yahoo.com',
  'yaoo.com': 'yahoo.com',
  'yhaoo.com': 'yahoo.com',
  'yahoo.con': 'yahoo.com',
  'yahoo.cm': 'yahoo.com',
  'iclod.com': 'icloud.com',
  'icoud.com': 'icloud.com',
  'icluod.com': 'icloud.com',
  'icloud.con': 'icloud.com',
  'icloud.cm': 'icloud.com',
  'protonmal.com': 'protonmail.com',
  'protonmial.com': 'protonmail.com',
  'protonmail.con': 'protonmail.com',
  'live.con': 'live.com',
});

const LOCAL_PART_REGEX = /^[\p{L}\p{N}.!#$%&'*+/=?^_`{|}~-]+$/u;
const DOMAIN_LABEL_REGEX = /^[\p{L}\p{N}](?:[\p{L}\p{N}-]{0,61}[\p{L}\p{N}])?$/u;

export function normalizeEmail(value) {
  if (typeof value !== 'string') return '';
  return value.trim().toLowerCase();
}

/**
 * Validate email syntax cleanly without provider allowlists.
 * @param {string} value
 * @param {{ requiredMessage?: string, invalidMessage?: string, allowSingleCharTld?: boolean }} [options]
 * @returns {{ valid: boolean, normalized: string, error: string | null }}
 */
export function validateEmail(value, options = {}) {
  const {
    requiredMessage = 'Please enter an email address.',
    invalidMessage = 'Please enter a valid email address (e.g., name@company.com).',
    allowSingleCharTld = false,
  } = options;

  if (typeof value !== 'string') {
    return { valid: false, normalized: '', error: requiredMessage };
  }

  const trimmed = value.trim();
  if (!trimmed) {
    return { valid: false, normalized: '', error: requiredMessage };
  }

  if (trimmed.length > 254 || /\s/.test(trimmed)) {
    return { valid: false, normalized: '', error: invalidMessage };
  }

  // Must contain exactly one @
  const firstAt = trimmed.indexOf('@');
  const lastAt = trimmed.lastIndexOf('@');
  if (firstAt <= 0 || firstAt !== lastAt || lastAt === trimmed.length - 1) {
    return { valid: false, normalized: '', error: invalidMessage };
  }

  const localPart = trimmed.slice(0, firstAt);
  const domainPart = trimmed.slice(firstAt + 1);

  if (localPart.length > 64 || domainPart.length > 253) {
    return { valid: false, normalized: '', error: invalidMessage };
  }

  if (
    localPart.startsWith('.') ||
    localPart.endsWith('.') ||
    localPart.includes('..') ||
    !LOCAL_PART_REGEX.test(localPart)
  ) {
    return { valid: false, normalized: '', error: invalidMessage };
  }

  if (
    domainPart.startsWith('.') ||
    domainPart.endsWith('.') ||
    domainPart.includes('..') ||
    !domainPart.includes('.')
  ) {
    return { valid: false, normalized: '', error: invalidMessage };
  }

  const labels = domainPart.split('.');
  if (labels.length < 2) {
    return { valid: false, normalized: '', error: invalidMessage };
  }

  for (const label of labels) {
    if (!DOMAIN_LABEL_REGEX.test(label)) {
      return { valid: false, normalized: '', error: invalidMessage };
    }
  }

  const tld = labels[labels.length - 1];
  const minTldLen = allowSingleCharTld ? 1 : 2;
  const isPunycodeTld = tld.toLowerCase().startsWith('xn--') && tld.length > 4;
  const isAllDigits = /^\d+$/.test(tld);
  if (isAllDigits || (!isPunycodeTld && tld.length < minTldLen)) {
    return { valid: false, normalized: '', error: invalidMessage };
  }

  return {
    valid: true,
    normalized: `${localPart.toLowerCase()}@${domainPart.toLowerCase()}`,
    error: null,
  };
}

/**
 * Non-blocking advisory typo check for common public email domains.
 * Never mutates input, never blocks custom domains, never acts as an allowlist.
 * @param {string} value
 * @returns {{ originalDomain: string, suggestedDomain: string, suggestedEmail: string } | null}
 */
export function getEmailTypoSuggestion(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || /\s/.test(trimmed)) return null;

  const atIndex = trimmed.lastIndexOf('@');
  if (atIndex <= 0 || atIndex === trimmed.length - 1) return null;

  const localPart = trimmed.slice(0, atIndex);
  const domainPart = trimmed.slice(atIndex + 1);
  if (!localPart || !domainPart || !LOCAL_PART_REGEX.test(localPart)) return null;

  const domainLower = domainPart.toLowerCase();
  const suggestedDomain = COMMON_EMAIL_DOMAIN_TYPOS[domainLower];
  if (!suggestedDomain || suggestedDomain === domainLower) {
    return null;
  }

  return {
    originalDomain: domainLower,
    suggestedDomain,
    suggestedEmail: `${localPart}@${suggestedDomain}`,
  };
}
