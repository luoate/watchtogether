// Errors shared by the direct engine, the headless-browser fallback and the
// hybrid router. `code` is the only field routing decisions may depend on.

export class XError extends Error {
  constructor(code, message, { status = 0, retryAt = 0, cause = null } = {}) {
    super(message);
    this.name = 'XError';
    this.code = code;
    this.status = status;
    this.retryAt = retryAt;
    if (cause) this.cause = cause;
  }
}

// Only these failures are likely to be fixed by a real browser. A missing
// login (401) or a rate limit (429) is not: the browser sees the same answer.
const DEGRADABLE = new Set([
  'x_blocked',
  'shell_parse_failed',
  'browser_required',
]);

export function isDegradableError(error) {
  return DEGRADABLE.has(String(error?.code || ''));
}

export function errorCode(error) {
  if (error?.code) return String(error.code);
  if (error?.status) return `http_${error.status}`;
  return 'unknown';
}

export function errorMessage(error, max = 300) {
  return String(error?.message || error || 'unknown error').slice(0, max);
}
