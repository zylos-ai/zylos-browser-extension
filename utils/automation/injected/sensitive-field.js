function classifySensitiveField(field) {
  // Inputs without autocomplete=one-time-code can still be one-time-code fields.
  // Conservative: explicit OTP keywords, or a generic "code" with a numeric
  // 4-8 character constraint. Image captchas are not OTP, but SMS/phone
  // "captcha" fields are. Promo, postal, invite, PIN and similar codes only
  // stop the generic "code" rule.
  const otpLike = () => {
    if (field.tagName !== 'INPUT') return false;
    const type = (field.getAttribute('type') || 'text').toLowerCase();
    if (!['text', 'number', 'tel'].includes(type)) return false;
    const hints = ['name', 'id', 'autocomplete', 'aria-label', 'placeholder']
      .map((name) => field.getAttribute(name) || '')
      .join(' ')
      .slice(0, 2048)
      .replace(/([a-z])([A-Z])/g, '$1 $2')
      .toLowerCase();
    if (!hints.trim()) return false;
    if (/captcha/.test(hints) && !/sms|mobile|phone|短信|手机/.test(hints)) return false;
    if (
      /(^|[^a-z])(otp|totp|hotp|2fa|mfa)([^a-z]|$)|one[-_ ]?time|passcode|(verification|verify|auth|authentication|sms|login|2[-_ ]?step|two[-_ ]?factor)[-_ ]?code|(sms|mobile|phone)[-_ ]?captcha|验证码|校验码|动态码|动态密码/.test(
        hints,
      )
    )
      return true;
    if (
      /promo|coupon|voucher|gift|discount|zip|postal|post[-_ ]?code|invit|referr|country|area[-_ ]?code|card|cvv|cvc|csc|(^|[^a-z])pin([^a-z]|$)/.test(
        hints,
      )
    )
      return false;
    const max = Number(field.getAttribute('maxlength'));
    const numeric =
      field.getAttribute('inputmode') === 'numeric' ||
      type === 'number' ||
      type === 'tel' ||
      /^\^?(\[0-9\]|\\d)/.test(field.getAttribute('pattern') || '');
    return /(^|[^a-z])code([^a-z]|$)/.test(hints) && numeric && max >= 4 && max <= 8;
  };
  const password = !!field.matches?.('input[type=password]');
  const otp = !password && (!!field.matches?.('input[autocomplete=one-time-code]') || otpLike());
  return { password, otp };
}
