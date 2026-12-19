// One amount cell: its text → a compact "shape", and a shape → integer cents.
//
// The two halves are apart because the first cannot finish the job. Whether "1,234" is one
// thousand or one and a quarter depends on the file's decimal mark, and that is known only
// after every row has been seen (format-evidence.js). So a cell is first reduced to what it
// says whatever the mark turns out to be: all its digits as one integer, and a few bits about
// its sign and separators. The digits and bits of a row are two numbers in two typed arrays;
// no row object is made. centsOfShape() finishes the job once the mark is known, and can be
// asked again under the other mark without going back to the text.
//
// What is accepted: a sign in front or behind (ASCII or any Unicode dash), (parentheses),
// DR / CR as the sign (DR = money out), a currency symbol or code on either side, and spaces
// or apostrophes between groups of three digits. Anything else is refused, in particular
// text that cannot be explained ("5%", "5 x", "12abc34", "4.50 OUT"): a character that might
// be a sign must never be dropped as decoration, which is what v1 does when it strips every
// non-numeric character. Two statements about the sign are refused too, "(-5.00)" included:
// some exports mean minus five by it and some plus five.
import {
  QUOTE, DOT, COMMA, MINUS, PLUS, SPACE, APOSTROPHE, OPEN_PAREN, CLOSE_PAREN, DIGIT_0,
  OK, MISSING, BAD, isDigit, isSpace,
} from './text.js';

// Amount shape bits (Uint16 per cell): which separator came last, whether the cell is valid
// with that separator read as a decimal mark / as a thousands separator, the sign, from
// DECIMALS_SHIFT up four bits for the number of digits after the last separator, and above
// them whether the cell itself says "CR" or "DR".
export const LAST_IS_DOT = 1, LAST_IS_COMMA = 2, LAST_MASK = 3;
export const DECIMAL_OK = 4, THOUSANDS_OK = 8, NEGATIVE = 16, PRESENT = 32;
const DECIMALS_SHIFT = 6;
const DECIMALS_MASK = 15;
export const SAYS_CREDIT = 1 << 10, SAYS_DEBIT = 1 << 11;

// Largest amount accepted, in cents: 100,000,000,000.00. A Float64 holds integers exactly up
// to 2^53 (about 9.007e15), so one row could be far larger and still be exact, but the totals
// are sums: with this limit about 900 rows of the maximum size still add up exactly, and no
// personal account comes near it. Anything above is quarantined as bad_amount.
export const MAX_CENTS = 1e13;
export const TOO_LARGE = 'the amount is larger than 100,000,000,000.00, the most that is kept exact to the cent';

// ASCII hyphen-minus, U+2212 minus, the dashes U+2010 to U+2015 (hyphen, figure dash, en dash,
// em dash, horizontal bar) and the small and full-width hyphen-minus: all mean "negative".
const isMinus = c => c === MINUS
  || (c > 0x200f && (c === 0x2212 || c <= 0x2015 || c === 0xfe63 || c === 0xff0d));
// Words allowed next to a number. Each is letters, a currency symbol, or letters on either
// side of one symbol ("US$", "£DR"). The letters must be DR or CR (the sign), a currency
// code, or, touching a symbol, a country prefix. Anything else is refused: "4.50 OUT" or
// "4.50 DEB" may well be a sign, and a sign must not be dropped as decoration.
const WORD_BY_NUMBER = /^(\p{L}*)(\p{Sc}?)(\p{L}*)$/u;
const CURRENCY_CODES = new Set(('AED AFN ALL AMD ANG AOA ARS AUD AWG AZN BAM BBD BDT BGN BHD BIF BMD BND'
  + ' BOB BRL BSD BTN BWP BYN BZD CAD CDF CHF CLP CNH CNY COP CRC CUP CVE CZK DJF DKK DOP DZD EGP ERN ETB'
  + ' EUR FJD FKP GBP GEL GHS GIP GMD GNF GTQ GYD HKD HNL HRK HTG HUF IDR ILS INR IQD IRR ISK JMD JOD JPY'
  + ' KES KGS KHR KMF KPW KRW KWD KYD KZT LAK LBP LKR LRD LSL LYD MAD MDL MGA MKD MMK MNT MOP MRU MUR MVR'
  + ' MWK MXN MYR MZN NAD NGN NIO NOK NPR NZD OMR PAB PEN PGK PHP PKR PLN PYG QAR RMB RON RSD RUB RWF SAR'
  + ' SBD SCR SDG SEK SGD SHP SLE SLL SOS SRD SSP STN SYP SZL THB TJS TMT TND TOP TRY TTD TWD TZS UAH UGX'
  + ' USD UYU UZS VES VND VUV WST XAF XCD XOF XPF YER ZAR ZMW ZWL'
  // written abbreviations that are not ISO codes, and the yen and yuan signs that are letters
  + ' KR DKR NKR SKR Z\u0141 ZL FR SFR RS RM RP K\u010c KC FT TL LEI DH \u5186 \u5143').split(' '));
const SYMBOL_PREFIXES = new Set('US CA AU NZ HK SG MX NT TT BZ RD EC A C R S U J Z'.split(' '));
const IS_CURRENCY = 1, SAYS_DR = 2, SAYS_CR = 4;
const SIGNS_AND_SPACES = /[\s\u00a0\u202f+\-\u2010-\u2015\u2212\ufe63\uff0d]+/;

/**
 * Read an amount cell into shape.digits (all its digits as one integer) and shape.meta (the
 * bits above). Returns OK, MISSING for an empty cell, or BAD; the shape is zero unless OK.
 * `shape` is the caller's own object, reused for every cell, so that reading a cell
 * allocates nothing.
 */
export function readAmountCell(cell, shape) {
  shape.digits = 0; shape.meta = 0;
  let i = 0, end = cell.length;
  while (i < end && (cell.charCodeAt(i) <= SPACE || isSpace(cell.charCodeAt(i)))) i++;
  while (end > i && (cell.charCodeAt(end - 1) <= SPACE || isSpace(cell.charCodeAt(end - 1)))) end--;
  if (i === end) return MISSING;
  let negative = false;
  let signs = 0;               // statements about the sign; more than one is a contradiction
  let unexplained = 0;         // characters that are neither digits, signs, spaces nor separators
  if (cell.charCodeAt(i) === OPEN_PAREN && cell.charCodeAt(end - 1) === CLOSE_PAREN) {
    negative = true; signs = 1;
    i++; end--;
  }

  // before the number: sign, currency
  const prefixStart = i;
  for (; i < end; i++) {
    const c = cell.charCodeAt(i);
    if (isDigit(c)) break;
    // ".50" starts the number, but the dot of "Rs.500" does not
    if ((c === DOT || c === COMMA) && isDigit(cell.charCodeAt(i + 1)) && unexplained === 0) break;
    if (isMinus(c)) { negative = !negative; signs++; }
    else if (c === PLUS) signs++;
    else if (isSpace(c)) continue;
    else if (c === DOT || c === COMMA || c === QUOTE || c === OPEN_PAREN || c === CLOSE_PAREN) return BAD;
    else unexplained++;
  }
  if (i === end) return BAD;

  // the number: digits, with dots and commas between them
  const numberStart = i;
  let digits = 0, digitCount = 0, leadingDigit = -1;
  let last = 0;                // LAST_IS_DOT or LAST_IS_COMMA: the kind of the latest separator
  let lastCount = 0;           // how many times that kind has appeared in a row
  let earlierCount = 0;        // separators of the other kind before it
  let kindChanges = 0;
  let digitsSinceSeparator = 0, digitsBeforeFirst = 0;
  let groupsOfThree = true;    // every group between two separators has three digits
  let spaced = false;          // a space or apostrophe stands between digit groups
  let digitsSinceSpace = 0;
  for (; i < end; i++) {
    const c = cell.charCodeAt(i);
    if (isDigit(c)) {
      if (leadingDigit === -1) leadingDigit = c - DIGIT_0;
      digits = digits * 10 + (c - DIGIT_0);
      digitCount++; digitsSinceSeparator++; digitsSinceSpace++;
    } else if (c === DOT || c === COMMA) {
      const kind = c === DOT ? LAST_IS_DOT : LAST_IS_COMMA;
      if (last === 0) digitsBeforeFirst = digitsSinceSeparator;
      else if (digitsSinceSeparator !== 3) groupsOfThree = false;
      if (kind === last) lastCount++;
      else {
        if (last !== 0) { earlierCount += lastCount; kindChanges++; }
        lastCount = 1; last = kind;
      }
      digitsSinceSeparator = 0;
    } else if ((isSpace(c) || c === APOSTROPHE) && isDigit(cell.charCodeAt(i + 1))) {
      // 1 234 or 1'234: one to three digits, then groups of three, all before any decimal
      // mark. "12 34" is two numbers, not 1234.
      if (last !== 0 || digitsSinceSpace < 1 || digitsSinceSpace > 3 || (spaced && digitsSinceSpace !== 3)) return BAD;
      spaced = true; digitsSinceSpace = 0;
    } else break;
  }
  const numberEnd = i;
  if (spaced) {
    // the spaces were the thousands separators, so a dot or comma can only be the decimal mark
    const wholeDigits = last === 0 ? digitsSinceSpace : digitsSinceSpace - digitsSinceSeparator;
    if (wholeDigits !== 3 || lastCount > 1 || earlierCount > 0) return BAD;
  }

  // after the number: sign, currency
  for (; i < end; i++) {
    const c = cell.charCodeAt(i);
    if (isMinus(c)) { negative = !negative; signs++; }
    else if (isSpace(c)) continue;
    else if (isDigit(c) || c === DOT || c === COMMA || c === PLUS) return BAD;
    else if (c === QUOTE || c === OPEN_PAREN || c === CLOSE_PAREN) return BAD;
    else unexplained++;
  }

  let saysCredit = false, saysDebit = false;
  if (unexplained > 0) {
    // Whatever stands next to the number, signs and spaces aside, must be explained: at
    // most one currency on each side, and DR or CR as the only statement about the sign.
    for (const side of [cell.slice(prefixStart, numberStart), cell.slice(numberEnd, end)]) {
      let currencies = 0;
      for (const word of side.split(SIGNS_AND_SPACES)) {
        if (word === '') continue;
        const said = wordByNumber(word);
        if (said === 0) return BAD;
        if (said & IS_CURRENCY && ++currencies > 1) return BAD;
        if (said & (SAYS_DR | SAYS_CR)) {
          if (signs > 0) return BAD;
          negative = (said & SAYS_DR) !== 0; saysCredit = !negative; saysDebit = negative;
          signs++;
        }
      }
    }
  }
  if (signs > 1 || digitCount === 0 || digitCount > 15) return BAD;

  let meta = PRESENT | (negative ? NEGATIVE : 0) | (saysCredit ? SAYS_CREDIT : 0) | (saysDebit ? SAYS_DEBIT : 0);
  if (last !== 0) {
    const wellGrouped = digitsBeforeFirst >= 1 && digitsBeforeFirst <= 3 && groupsOfThree;
    // valid if the last separator is the decimal mark: it appears once, after well-formed groups
    const asDecimal = lastCount === 1 && kindChanges <= 1 && (earlierCount === 0 || wellGrouped);
    // valid if it is a thousands separator: one kind only, groups of three, no leading zero
    const asThousands = !spaced && earlierCount === 0 && wellGrouped && digitsSinceSeparator === 3
      && leadingDigit !== 0;
    if (!asDecimal && !asThousands) return BAD;
    meta |= last | (asDecimal ? DECIMAL_OK : 0) | (asThousands ? THOUSANDS_OK : 0)
      | (Math.min(digitsSinceSeparator, DECIMALS_MASK) << DECIMALS_SHIFT);
  }
  shape.digits = digits; shape.meta = meta;
  return OK;
}

/** What one word beside a number says: IS_CURRENCY, SAYS_DR, SAYS_CR, two of them ("\u00a3DR"),
 *  or 0 for a word that is neither. */
function wordByNumber(word) {
  const parts = WORD_BY_NUMBER.exec(word);
  if (!parts) return 0;
  const symbol = parts[2];
  let said = symbol ? IS_CURRENCY : 0;
  for (const letters of [parts[1], parts[3]]) {
    if (letters === '') continue;
    const upper = letters.toUpperCase();
    if (upper === 'DR' || upper === 'CR') {
      if (said & (SAYS_DR | SAYS_CR)) return 0;
      said |= upper === 'DR' ? SAYS_DR : SAYS_CR;
    } else if (CURRENCY_CODES.has(upper) || (symbol && SYMBOL_PREFIXES.has(upper))) {
      if (said & IS_CURRENCY && !symbol) return 0;
      said |= IS_CURRENCY;
    } else return 0;
  }
  return said;
}

/** Integer cents of one amount shape under the file's decimal mark; NaN if it does not fit.
 *  A cell that was empty (no PRESENT bit) is 0. */
export function centsOfShape(digits, meta, decimalKind) {
  if (!(meta & PRESENT)) return 0;
  const last = meta & LAST_MASK;
  let cents;
  if (last === 0) {
    cents = digits * 100;
  } else if (last === decimalKind) {
    if (!(meta & DECIMAL_OK)) return NaN;
    const decimals = (meta >> DECIMALS_SHIFT) & DECIMALS_MASK;
    if (decimals <= 2) {
      cents = digits * (decimals === 0 ? 100 : decimals === 1 ? 10 : 1);
    } else {
      // more than two decimals: round half away from zero on the exact digits (v1 rounds a
      // binary float, so "1.005" becomes 1.00 there and 1.01 here)
      const unit = 10 ** (decimals - 2), whole = Math.floor(digits / unit);
      cents = whole + ((digits - whole * unit) * 2 >= unit ? 1 : 0);
    }
  } else {
    if (!(meta & THOUSANDS_OK)) return NaN;
    cents = digits * 100;
  }
  return meta & NEGATIVE ? -cents : cents;
}
