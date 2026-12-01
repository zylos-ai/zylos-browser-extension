// One-time codes the Agent entered on owner-allowed sites (#54). Kept only in
// worker memory, bounded and short-lived, so detailed diagnostics can redact
// them like the connection Key. Never persisted, exported or sent anywhere.
const TTL_MS = 10 * 60_000;
const MAX_VALUES = 8;
let values: { value: string; at: number }[] = [];

export function rememberOtpSecret(value: unknown, now = Date.now()): void {
  if (typeof value !== 'string') return;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 64) return;
  values = [
    ...values.filter((entry) => entry.value !== trimmed && entry.at > now - TTL_MS),
    { value: trimmed, at: now },
  ].slice(-MAX_VALUES);
}

export function otpSecrets(now = Date.now()): string[] {
  values = values.filter((entry) => entry.at > now - TTL_MS && entry.at <= now);
  return values.map((entry) => entry.value);
}

export function clearOtpSecrets(): void {
  values = [];
}
