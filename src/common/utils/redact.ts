const SENSITIVE_KEY_RE =
  /^(password|newpassword|oldpassword|currentpassword|secret|token|refreshtoken|accesstoken|pincode|pin|hash|authorization|cookie)$/i;

export function redactSensitive(val: unknown, depth = 0): unknown {
  if (depth > 5 || val === null || typeof val !== 'object') return val;
  if (Buffer.isBuffer(val) || val instanceof Date) return val;
  if (Array.isArray(val)) {
    return val.map((item) => redactSensitive(item, depth + 1));
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
    out[k] = SENSITIVE_KEY_RE.test(k)
      ? '[REDACTED]'
      : redactSensitive(v, depth + 1);
  }
  return out;
}
