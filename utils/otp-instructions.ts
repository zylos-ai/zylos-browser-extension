// The Agent-facing sensitive-input rule (#54). The extension enforces the same
// policy in code; this text only tells the Agent what it may attempt.
export const DEFAULT_SENSITIVE_INPUT_RULE = 'Passwords/OTP require user input; return blocked.';

const MAX_LISTED_SITES = 20;

export function sensitiveInputRule(otpSites: readonly string[]): string {
  if (!otpSites.length) return DEFAULT_SENSITIVE_INPUT_RULE;
  const listed = otpSites.slice(0, MAX_LISTED_SITES).join(', ');
  const more =
    otpSites.length > MAX_LISTED_SITES ? ` and ${otpSites.length - MAX_LISTED_SITES} more` : '';
  return (
    'Passwords always require user input; return blocked. One-time codes (OTP) also require ' +
    'user input, except that the owner allowed Agent OTP entry in the extension panel for these ' +
    `site rules: ${listed}${more}. Only there, you may fill an OTP field with a code the owner ` +
    'made available to you for this task (for example in an owner-authorized mailbox or message). ' +
    'Never guess, generate, reuse an old code or try several codes; do not use keypress in OTP ' +
    'fields. On SENSITIVE_INPUT or anywhere else, return blocked.'
  );
}

/** Replace the default rule in the decision guide; fail closed if it drifted. */
export function withSensitiveInputRule(guide: string, otpSites: readonly string[]): string {
  if (!guide.includes(DEFAULT_SENSITIVE_INPUT_RULE)) return guide;
  return guide.replace(DEFAULT_SENSITIVE_INPUT_RULE, () => sensitiveInputRule(otpSites));
}
