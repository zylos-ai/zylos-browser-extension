import { describe, expect, it } from 'vitest';
import { roundWatchdogMs } from '../../utils/browser-loop';
import { DOWNLOAD_OPERATION_MS } from '../../utils/tool-catalog';
import { OPERATION_TIMEOUT_MS } from '../../utils/browser-actions';
import { refusedContent } from '../../utils/automation/task-download';

describe('large downloads', () => {
  it('gives download-file the long operation budget, mirrored in the round watchdog', () => {
    expect(OPERATION_TIMEOUT_MS['download-file']).toBe(DOWNLOAD_OPERATION_MS);
    expect(roundWatchdogMs([{ method: 'download-file' } as never])).toBe(
      120_000 + DOWNLOAD_OPERATION_MS + 15_000,
    );
    // An explicit Agent budget still wins; other methods keep 60 s.
    expect(roundWatchdogMs([{ method: 'download-file', timeoutMs: 30_000 } as never])).toBe(
      165_000,
    );
    expect(roundWatchdogMs([{ method: 'click' } as never])).toBe(195_000);
  });

  it('does not refuse binary content for chance key=value bytes', () => {
    // Bytes found at 83 MB of a random 500 MB file.
    expect(refusedContent('\u0000ÿ&X-T=\u0001')).toBe(false);
    expect(refusedContent('\u0000 Bearer abc')).toBe(false);
  });

  it('refuses binary content carrying real tokens (tar, pcap, SQLite style)', () => {
    const token = 'A1b2C3d4E5f6G7h8I9j0';
    expect(refusedContent('ustar\u0000\u0000 GET /cb?access_token=' + token + ' ')).toBe(true);
    expect(refusedContent('\u0000\u0001Authorization: Bearer ' + token)).toBe(true);
    expect(
      refusedContent('SQLite format 3\u0000\u0000eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig'),
    ).toBe(true);
    // A short value after the key is the chance pattern, not a token.
    expect(refusedContent('\u0000\u0001&X-T=ab\u0001')).toBe(false);
  });

  it('still refuses text with key=value credentials and binary with known formats', () => {
    expect(refusedContent('a,b\n?token=abc')).toBe(true);
    expect(refusedContent('\u0000ghp_' + 'a'.repeat(30))).toBe(true);
    expect(refusedContent('\u0000-----BEGIN RSA PRIVATE KEY-----')).toBe(true);
  });
});
