// The Agent-facing sensitive-input rule (#54, passwords #68). The extension enforces the same
// policy in code; this text only tells the Agent what it may attempt.
export const DEFAULT_SENSITIVE_INPUT_RULE = 'Passwords/OTP require user input; return blocked.';

const MAX_LISTED_SITES = 20;
// the in-page card's answer arrives in the same round's results.
const INLINE_CONFIRM_RULE =
  'On SENSITIVE_INPUT the extension may ask the owner in a confirmation card on the page and return their answer with the results: retry the refused action once only if an owner-permission note there allows it; otherwise return blocked. If a note says the page changed first, take a fresh observation instead.';

const listSites = (sites: readonly string[]) =>
  sites.slice(0, MAX_LISTED_SITES).join(', ') +
  (sites.length > MAX_LISTED_SITES ? ` and ${sites.length - MAX_LISTED_SITES} more` : '');

export function sensitiveInputRule(
  otpSites: readonly string[],
  passwordSites: readonly string[] = [],
): string {
  if (!otpSites.length && !passwordSites.length)
    return `Passwords/OTP require user input. ${INLINE_CONFIRM_RULE}`;
  const password = passwordSites.length
    ? 'Passwords and key fields require user input, except that the owner allowed Agent ' +
      'password entry in the extension panel for these site rules: ' +
      `${listSites(passwordSites)}. Only there, you may fill or type into a password field ` +
      'with a password or key the owner explicitly gave you for this task. Never guess, ' +
      'generate or try several passwords; do not use keypress in password fields; never ' +
      'repeat or reveal the value in your replies. '
    : 'Passwords always require user input; return blocked. ';
  const otp = otpSites.length
    ? 'One-time codes (OTP) also require ' +
      'user input, except that the owner allowed Agent OTP entry in the extension panel for these ' +
      `site rules: ${listSites(otpSites)}. Only there, you may fill an OTP field with a code the owner ` +
      'made available to you for this task (for example in an owner-authorized mailbox or message). ' +
      'Never guess, generate, reuse an old code or try several codes; do not use keypress in OTP ' +
      'fields. '
    : 'One-time codes (OTP) also require user input. ';
  return password + otp + INLINE_CONFIRM_RULE;
}

/** Replace the default rule in the decision guide; fail closed if it drifted. */
export function withSensitiveInputRule(
  guide: string,
  otpSites: readonly string[],
  passwordSites: readonly string[] = [],
): string {
  if (!guide.includes(DEFAULT_SENSITIVE_INPUT_RULE)) return guide;
  return guide.replace(DEFAULT_SENSITIVE_INPUT_RULE, () =>
    sensitiveInputRule(otpSites, passwordSites),
  );
}

/**
 * The owner's answer to the sidebar credential-entry prompt (#68), as an extra
 * entry at the start of the next `execution.results`. Only the extension adds
 * it; the Agent learns the decision without any change to the Relay protocol.
 */
export function credentialNote(
  status: 'requested' | 'allowed' | 'declined',
  origin: string,
  durationMinutes?: number | null,
) {
  const note =
    status === 'requested'
      ? `The extension refused this sensitive field and asked the owner in the sidebar whether you may fill passwords, keys and codes on ${origin}. If you return blocked, tell the owner they can allow it there and then ask you to continue, or type the value themselves.`
      : status === 'allowed'
        ? `The owner allowed password, key and code entry on ${origin}${
            durationMinutes === null ? ' until revoked' : ''
          }. Retry the refused field once, only with a value the owner gave you for this task; never guess.`
        : `The owner declined password, key and code entry on ${origin}. Do not retry it; ask the owner to type the value themselves and return blocked if you cannot continue without it.`;
  return { method: 'owner-permission', permission: 'credential-entry', status, origin, note };
}

/**
 * The owner's answer in the in-page confirmation card (#79), delivered like
 * `credentialNote`. Never carries a value; only origin, kind and decision.
 */
export function inlineConfirmNote(
  status:
    | 'allowed-once'
    | 'allowed-site'
    | 'declined'
    | 'unanswered'
    | 'page-changed'
    | 'withdrawn'
    | 'tab-not-visible',
  origin: string,
  kind: 'otp' | 'password' | 'action',
) {
  const what =
    kind === 'otp'
      ? 'this one-time code field'
      : kind === 'action'
        ? 'this page action'
        : 'this password/key field';
  const note =
    status === 'tab-not-visible'
      ? `${what[0]!.toUpperCase()}${what.slice(1)} on ${origin} is in a tab the owner is not looking at, so no confirmation card could be shown. Ask the owner to open that tab, then retry the field once; return blocked if you cannot continue without it.`
      : status === 'withdrawn'
        ? `Control of the page or site access for ${origin} changed while the owner was being asked about ${what}. Nothing was allowed. Do not retry it; return blocked unless a new observation shows the step is no longer needed.`
        : status === 'page-changed'
          ? `The page changed, or ${what} on ${origin} or its confirmation card left the page, before the owner answered (the owner may have completed the step themselves). Take a fresh observation and continue if it is no longer needed; never retry the refused action without a new confirmation.`
          : status === 'unanswered'
            ? `The owner did not answer the confirmation for ${what} on ${origin} in time. Do not retry it; return blocked.`
            : status === 'allowed-once'
              ? `The owner allowed ${what} on ${origin} once. Retry exactly that bound action once now. Any other element, page change or delay needs a new confirmation.`
              : status === 'allowed-site'
                ? `The owner allowed password, key and code entry on ${origin} for a limited time. Retry the refused field once, only with a value the owner gave you for this task; never guess.`
                : `The owner declined, or the page removed or tampered with the confirmation for ${what} on ${origin}. Do not retry it; ask the owner to do it themselves and return blocked if you cannot continue without it.`;
  return { method: 'owner-permission', permission: 'inline-confirm', status, origin, note };
}
