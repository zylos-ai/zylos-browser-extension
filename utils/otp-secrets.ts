// One-time codes (#54) and passwords/keys (#68) the Agent entered on
// owner-allowed sites. Kept only in worker memory, bounded and short-lived, so
// detailed diagnostics can redact them like the connection Key. Never
// persisted, exported or sent anywhere.
const TTL_MS = 10 * 60_000;
const MAX_VALUES = 32;

function secretStore(maxLength: number, trim: boolean) {
  let values: { value: string; at: number }[] = [];
  return {
    remember(value: unknown, now = Date.now()): void {
      if (typeof value !== 'string') return;
      const kept = trim ? value.trim() : value;
      if (!kept.trim() || kept.length > maxLength) return;
      values = [
        ...values.filter((entry) => entry.value !== kept && entry.at > now - TTL_MS),
        { value: kept, at: now },
      ].slice(-MAX_VALUES);
    },
    list(now = Date.now()): string[] {
      values = values.filter((entry) => entry.at > now - TTL_MS && entry.at <= now);
      return values.map((entry) => entry.value);
    },
    clear(): void {
      values = [];
    },
  };
}

const otp = secretStore(64, true);
// Passwords keep their exact characters (spaces included) so redaction matches.
const password = secretStore(1024, false);

export function rememberOtpSecret(value: unknown, now = Date.now()): void {
  otp.remember(value, now);
}
export function otpSecrets(now = Date.now()): string[] {
  return otp.list(now);
}
export function clearOtpSecrets(): void {
  otp.clear();
}

export function rememberPasswordSecret(value: unknown, now = Date.now()): void {
  password.remember(value, now);
}
export function passwordSecrets(now = Date.now()): string[] {
  return password.list(now);
}
export function clearPasswordSecrets(): void {
  password.clear();
}
