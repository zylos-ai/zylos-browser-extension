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
    expect(roundWatchdogMs([{ method: 'download-file', timeoutMs: 30_000 } as never])).toBe(165_000);
    expect(roundWatchdogMs([{ method: 'click' } as never])).toBe(195_000);
  });

  it('does not refuse binary content for chance key=value bytes', () => {
    // Bytes found at 83 MB of a random 500 MB file.
    expect(refusedContent('\u0000ÿ&X-T=\u0001')).toBe(false);
    expect(refusedContent('\u0000 Bearer abc')).toBe(false);
  });

  it('still refuses text with key=value credentials and binary with known formats', () => {
    expect(refusedContent('a,b\n?token=abc')).toBe(true);
    expect(refusedContent('\u0000ghp_' + 'a'.repeat(30))).toBe(true);
    expect(refusedContent('\u0000-----BEGIN RSA PRIVATE KEY-----')).toBe(true);
  });
});
