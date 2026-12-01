import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  containsPhoneNumber,
  containsUrl,
  type ModerationFlag
} from '@becha-kena/shared';

import { escapeRegex } from './phoneMask.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function loadWordList(filename: string): string[] {
  const candidates = [
    path.join(__dirname, `../data/profanity/${filename}`),
    path.resolve(process.cwd(), `src/data/profanity/${filename}`),
    path.resolve(process.cwd(), `apps/api/src/data/profanity/${filename}`)
  ];

  for (const p of candidates) {
    if (fs.existsSync(p)) {
      return fs
        .readFileSync(p, 'utf8')
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.length > 0 && !line.startsWith('#'));
    }
  }

  throw new Error(`Profanity dictionary "${filename}" could not be located.`);
}

const latinTerms = [...loadWordList('en.txt'), ...loadWordList('banglish.txt')].map((w) =>
  escapeRegex(w.toLowerCase())
);
const bnTerms = loadWordList('bn.txt').map((w) => escapeRegex(w.normalize('NFC')));

// Word-boundary regex for Latin text (avoids Scunthorpe problem)
const LATIN_PROFANITY_RE =
  latinTerms.length > 0
    ? new RegExp(`(?<![a-z0-9])(?:${latinTerms.join('|')})(?![a-z0-9])`, 'i')
    : null;

// Unicode-letter boundary regex for Bengali script (\b does not match Bengali characters)
const BN_PROFANITY_RE =
  bnTerms.length > 0
    ? new RegExp(`(?<!\\p{L})(?:${bnTerms.join('|')})(?!\\p{L})`, 'u')
    : null;

const SCAM_EN_BANGLISH_RE =
  /\b(?:b?kash|nagad|rocket|advance|courier(?:\s+fee)?|delivery\s+charge|booking\s+money|agrim)\b/i;

const SCAM_BN_RE =
  /(?<!\p{L})(?:বিকাশ|নগদ|রকেট|অগ্রিম|কুরিয়ার(?:\s*ফি)?|আগে\s*টাকা)(?!\p{L})/u;

export interface HardBlockResult {
  blocked: boolean;
  reason?: 'URL' | 'PROFANITY';
}

export function hardBlock(text: string): HardBlockResult {
  if (!text) return { blocked: false };

  if (containsUrl(text)) {
    return { blocked: true, reason: 'URL' };
  }

  const normalizedBn = text.normalize('NFC');
  if (
    (LATIN_PROFANITY_RE && LATIN_PROFANITY_RE.test(text)) ||
    (BN_PROFANITY_RE && BN_PROFANITY_RE.test(normalizedBn))
  ) {
    return { blocked: true, reason: 'PROFANITY' };
  }

  return { blocked: false };
}

export function softWarn(text: string): ModerationFlag {
  if (!text) return 'CLEAN';

  const normalizedBn = text.normalize('NFC');
  if (SCAM_EN_BANGLISH_RE.test(text) || SCAM_BN_RE.test(normalizedBn)) {
    return 'SCAM_WARNING';
  }

  // Phone numbers in chat are permitted, but flagged for buyer safety awareness
  if (containsPhoneNumber(text)) {
    return 'OFF_PLATFORM_WARNING';
  }

  return 'CLEAN';
}
