import { expect, test } from 'vitest';
import { looksLikeSecret } from '../../utils/automation/network-observation';

test('flags credentials that copy buttons commonly reveal', () => {
  for (const value of [
    'sk-proj-abcdefghijklmnop1234',
    'sk-ant-api03-abcdefghijklmnopqrstuv',
    'ghp_abcdefghijklmnopqrstuvwxyz0123',
    'github_pat_11ABCDEFG0123456789_abcdefghij',
    'glpat-abcdefghij0123456789',
    'AKIAIOSFODNN7EXAMPLE',
    'xoxb-1234567890-abcdefghij',
    'AIzaSyA1234567890abcdefghijklmnopqrstu',
    '-----BEGIN RSA PRIVATE KEY-----\nMIIE',
    'Bearer abc.def',
    'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig',
    'https://x.test/cb?access_token=abc',
  ])
    expect(looksLikeSecret(value), value).toBe(true);
});

test('lets ordinary copied text through', () => {
  for (const value of [
    'https://example.com/share/report-2026',
    'Order #A12345',
    'skip-this-step',
    'hello@example.com',
    '42.50 USD',
  ])
    expect(looksLikeSecret(value), value).toBe(false);
});
