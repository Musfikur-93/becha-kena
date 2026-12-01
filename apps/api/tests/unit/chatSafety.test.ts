import { describe, expect, it } from 'vitest';

import { hardBlock, softWarn } from '../../src/utils/chatSafety.js';

describe('Phase B14 Unit: Chat Safety Filter (<5ms synchronous)', () => {
  it('blocks external links and obfuscated URLs like "visit bit[dot]ly/abc"', () => {
    expect(hardBlock('visit bit[dot]ly/abc for pics')).toEqual({ blocked: true, reason: 'URL' });
    expect(hardBlock('check https://evil.example.com now')).toEqual({ blocked: true, reason: 'URL' });
    expect(hardBlock('msg me on wa.me/8801711223344')).toEqual({ blocked: true, reason: 'URL' });
  });

  it('blocks English, Banglish, and Bengali profanity while avoiding Scunthorpe false positives', () => {
    expect(hardBlock('tui ekta madarchod')).toEqual({ blocked: true, reason: 'PROFANITY' });
    expect(hardBlock('তুমি একটা মাদারচোদ')).toEqual({ blocked: true, reason: 'PROFANITY' });
    expect(hardBlock('This is total bullshit')).toEqual({ blocked: true, reason: 'PROFANITY' });
    expect(hardBlock('Can we meet near Scunthorpe market today?')).toEqual({ blocked: false });
  });

  it('returns SCAM_WARNING for advance payment keywords and OFF_PLATFORM_WARNING (without blocking) for phone numbers', () => {
    expect(hardBlock('bKash e advance pathan please')).toEqual({ blocked: false });
    expect(softWarn('bKash e advance pathan please')).toBe('SCAM_WARNING');
    expect(softWarn('কুরিয়ার ফি অগ্রিম দিন')).toBe('SCAM_WARNING');

    expect(hardBlock('Call me on 01711223344 when you reach Banani')).toEqual({ blocked: false });
    expect(softWarn('Call me on 01711223344 when you reach Banani')).toBe('OFF_PLATFORM_WARNING');

    expect(softWarn('Is the original box and charger included?')).toBe('CLEAN');
  });
});
