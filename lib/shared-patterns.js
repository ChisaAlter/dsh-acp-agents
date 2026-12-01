/**
 * Pure-JS shared validation, redaction, and ID-normalization patterns
 * shared between the Node backend and the esbuild-bundled client UI.
 * Must NOT import any `node:*` built-in modules.
 */

export const MAX_AGENT_ID_LENGTH = 48;

export const FORBIDDEN_OPTION_KEY_RE =
  /mode|permission|approval|sandbox|trust|yolo|auto[-_]?approve|bypass|danger/i;

/**
 * Env-var names that look credential-bearing. Whole-token match so
 * `MONKEY`/`HOTKEY`/`HTTPS_PROXY` stay visible while `OPENAI_API_KEY`,
 * `ANTHROPIC_AUTH_TOKEN`, `MY_KEY`, `GPG_KEY` (and URLs containing embedded
 * user:pass credentials) are treated as secrets.
 */
export const SECRET_ENV_KEY =
  /(?:^|_)(?:API_?KEY|TOKEN|SECRET|PASSW(?:OR)?D|CREDENTIALS?|AUTH(?:_?TOKEN)?|PRIVATE_?KEY|KEY)(?:_|$)/i;

export const CREDENTIAL_URL_RE = /:\/\/[^\s/@]+:[^\s/@]+@/;

export function isSecretEnvKey(key, value) {
  if (SECRET_ENV_KEY.test(String(key || ''))) return true;
  if (value !== undefined && value !== null && CREDENTIAL_URL_RE.test(String(value))) return true;
  return false;
}

export function sanitizeId(raw) {
  return String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, MAX_AGENT_ID_LENGTH);
}

export function deriveUniqueAgentId(raw, existingIds, fallbackPrefix = 'custom') {
  const existing = existingIds instanceof Set ? existingIds : new Set(existingIds || []);
  const cleanPrefix = sanitizeId(fallbackPrefix) || 'custom';
  const base = sanitizeId(raw) || `${cleanPrefix}-${Date.now()}`.slice(0, MAX_AGENT_ID_LENGTH);
  if (!existing.has(base)) return base;
  for (let suffix = 2; ; suffix += 1) {
    const suffixText = `-${suffix}`;
    const stem = base
      .slice(0, Math.max(1, MAX_AGENT_ID_LENGTH - suffixText.length))
      .replace(/-+$/, '');
    const candidate = `${stem || cleanPrefix}${suffixText}`;
    if (!existing.has(candidate)) return candidate;
  }
}
