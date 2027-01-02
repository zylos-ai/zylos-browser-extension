// Value-free, localized description for the browser-managed confirmation popup.
import type { AuthRequest } from './sensitive-auth';
import { SITE_GRANT_MINUTES } from './sensitive-auth';
import { translate, type Locale, type TranslationKey } from './i18n';

export const SENSITIVE_BAR_MESSAGE = 'zylos-sensitive-auth-decision';

export type BarSpec = {
  id: string;
  nonce: string;
  messageType: string;
  mode: 'credential' | 'mismatch';
  expiresAt: number;
  text: {
    question: string;
    details: string;
    source: string;
    target: string;
    input: string;
    content: string;
    hint: string;
    once: string;
    site: string;
    deny: string;
  };
  values: { source: string; target: string; input: string; content: string };
};

const KIND_CONTENT: Record<'otp' | 'password', TranslationKey> = {
  otp: 'sensitiveBarContentOtp',
  password: 'sensitiveBarContentPassword',
};

const hostOf = (origin: string) => {
  try {
    return new URL(origin).host;
  } catch {
    return '';
  }
};

/** Localized, value-free card description of a request. */
export function barSpec(request: AuthRequest, locale: Locale): BarSpec {
  const t = (key: TranslationKey, params?: Record<string, string | number>) =>
    translate(locale, key, params);
  const kind = request.target.kind;
  const mode = request.mismatch ? 'mismatch' : 'credential';
  const minutes = Math.max(1, Math.round((request.expiresAt - request.createdAt) / 60_000));
  // Shown in the question itself: the site name is the user's clue.
  const host = hostOf(request.targetOrigin) || request.targetOrigin;
  return {
    id: request.id,
    nonce: request.nonce,
    messageType: SENSITIVE_BAR_MESSAGE,
    mode,
    expiresAt: request.expiresAt,
    text: {
      question:
        mode === 'mismatch'
          ? t('sensitiveCardMismatch', {
              host,
              source: hostOf(request.sourceOrigin) || '-',
              action: kind === 'otp' ? t('sensitiveActionOtp') : t('sensitiveActionPassword'),
            })
          : kind === 'otp'
            ? t('sensitiveCardAskOtp', { host })
            : t('sensitiveCardAskPassword', { host }),
      details: t('sensitiveCardDetails'),
      source: t('sensitiveBarSource'),
      target: t('sensitiveBarTarget'),
      input: t('sensitiveBarInput'),
      content: t('sensitiveBarContent'),
      hint:
        mode === 'mismatch'
          ? t('sensitiveBarHintMismatch')
          : t('sensitiveBarHint', { minutes, siteMinutes: SITE_GRANT_MINUTES }),
      once: mode === 'mismatch' ? t('sensitiveCardAllowAnyway') : t('sensitiveBarAllowOnce'),
      site: t('sensitiveBarAllowSite'),
      deny: t('sensitiveBarDeny'),
    },
    values: {
      source: request.sourceOrigin || '-',
      target: request.targetOrigin,
      input: request.targetLabel || t(KIND_CONTENT[kind]),
      content: t(KIND_CONTENT[kind]),
    },
  };
}
