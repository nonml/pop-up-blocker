/**
 * Scam wording heuristics (spec 5.3). The page text is read in the service worker, capped first,
 * and never stored. Only the counts leave this module.
 */

export const MAX_TEXT_CHARS = 20_000;

export const SCAM_PHRASES = Object.freeze([
  'your computer is infected',
  'your computer has been locked',
  'your pc is infected',
  'call microsoft support',
  'microsoft support',
  'virus detected',
  'threat detected',
  'do not close this window',
  'do not restart your computer',
  'windows defender alert',
  'your system is at risk',
]);

// Whole words only: "recall" and "unsupported" are not a call for support.
const SUPPORT_WORDS = /\b(?:call(?:s|ing)?|support|helpline|toll[\s-]?free)\b/;
// Phone numbers in the shapes support scams use, rather than any run of digits: a run of digits
// also matches dates, IP addresses, version numbers and order numbers. A separator is a space,
// tab, no-break space, dot or dash, never a line break, so numbers on neighbouring lines stay apart.
const SEP = '[ \\t.\\u00a0\\u2010-\\u2015-]';
const PHONE_SHAPES = [
  // North America: 1-800-555-0100, +1 (888) 555-0199, 2135550199. Area code and exchange never
  // start with 0 or 1, which rules out order numbers such as 123-456-7890.
  `(?:\\+?1${SEP}?)?(?:\\([2-9]\\d{2}\\)|[2-9]\\d{2})${SEP}?[2-9]\\d{2}${SEP}?\\d{4}`,
  // International: +44 20 7946 0958, +44 (0) 20 7946 0958, +66812345678
  `\\+[1-9]\\d{0,2}${SEP}?(?:\\(0\\)${SEP}?)?(?:\\(\\d{1,4}\\)|\\d{1,4})(?:${SEP}?\\d{1,4}){1,4}`,
  // Thailand: landlines 02-123-4567, 02-1234567; mobiles 081-234-5678, 0812345678
  `0[2-57]${SEP}?\\d{3}${SEP}?\\d{4}`,
  `0[689]\\d${SEP}?\\d{3}${SEP}?\\d{4}`,
  // UK: 020 7946 0958, 0800 123 4567. Australia: 1800 123 456
  `0[1-9]\\d{1,3}${SEP}\\d{3,4}${SEP}\\d{3,4}`,
  `1[38]00${SEP}?\\d{3}${SEP}?\\d{3}`,
];
// Not part of a longer number, word or dotted version on either side. A dot after a letter is
// fine: "Tel.1-800-555-0100", "โทร.081-234-5678".
const PHONE = new RegExp(`(?<![\\w+\\u2010-\\u2015-]|\\d\\.)(?:${PHONE_SHAPES.join('|')})(?!\\w|[.\\u2010-\\u2015-]\\d)`, 'g');
const TRAILING_GROUP = new RegExp(`${SEP}?\\d{1,4}$`);
const NEARBY_CHARS = 80;

const digitCount = (value) => value.replace(/\D/g, '').length;

/** True when a phone-like number sits within a few words of a support phrase. */
export function phoneNearSupport(text) {
  const lower = text.toLowerCase();
  for (const match of lower.matchAll(PHONE)) {
    // An international number can run into the number after it: drop the extra groups.
    let number = match[0];
    while (digitCount(number) > 15) number = number.replace(TRAILING_GROUP, '');
    if (digitCount(number) < 9) continue;
    const start = Math.max(0, match.index - NEARBY_CHARS);
    const end = Math.min(lower.length, match.index + match[0].length + NEARBY_CHARS);
    if (SUPPORT_WORDS.test(lower.slice(start, end))) return true;
  }
  return false;
}

/**
 * Count scam hits in the first MAX_TEXT_CHARS of the text. A phrase counts once. The phone
 * pattern counts once. Returns the number of hits.
 */
export function scamHits(text) {
  const sample = text.slice(0, MAX_TEXT_CHARS).toLowerCase();
  let hits = SCAM_PHRASES.filter((phrase) => sample.includes(phrase)).length;
  if (phoneNearSupport(sample)) hits += 1;
  return hits;
}

/** Points from the hits, as spec 5.3: 35 each, capped at 70. */
export function scamPoints(hits) {
  return Math.min(70, hits * 35);
}
