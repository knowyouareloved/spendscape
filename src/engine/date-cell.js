// One date cell: its text → a compact "shape", and a shape → a day number.
//
// The two halves are apart for the same reason as in amount-cell.js. "03/04/2026" is the
// third of April or the fourth of March depending on the file's date order, and "26/01/05"
// is in 2005 or in 2026 depending on where the file puts its year; both are known only after
// every row has been seen (format-evidence.js). So a cell is first reduced to its three
// numbers as written and a few bits about how they were written, and dayOfShape() turns
// them into a day once the file's reading is settled. It can be asked again under another
// reading without going back to the text.
//
// What is accepted: three numbers split by / - . or a space ("05/01/2026", "2026-01-05",
// "5.1.26"); eight digits in a row ("20260105"); and a date with its month as a word
// ("05 Jan 2026", "Jan 5, 2026", "5 de enero de 2026"). A time of day may follow any of
// them. Anything else is refused: "05/01/2026 - 07/01/2026" is a period and "05/01/2026 x"
// is anyone's guess, and neither is this row's date.
import { daysInMonth, daysFromCivil } from './calendar.js';
import { fold } from './columns.js';
import { DOT, MINUS, SPACE, SLASH, DIGIT_0, OK, MISSING, BAD, isDigit, pad2 } from './text.js';

export const MIN_YEAR = 1900, MAX_YEAR = 2199;
// A year written with two digits is read as the latest year with that ending that is not
// after next year, and refused if that lands before this year: in 2026, "28" would be 1928,
// and nobody has a bank export from 1928.
const FIRST_SHORT_YEAR = 1970;

// Date flags (bits of a Uint8 per row), all about how the date was written:
//   YEAR_FIRST           the first part has four digits
//   TWO_DIGIT_YEAR       the year has two digits
//   SHORT_DATE           two digits first and last ("26/01/05"): the only shape that can
//                        also be year-month-day with a short year
//   NAMED_MONTH          the month was a word, so the parts are stored as day, month, year
//                        whatever the file's date order
//   MONTH_WRITTEN_FIRST  ... and that word stood first ("Jan 5, 2026")
// Bits 8, 64 and 128 are left to the row itself (file-scan.js keeps one more flag there).
export const YEAR_FIRST = 1, TWO_DIGIT_YEAR = 2, SHORT_DATE = 4, NAMED_MONTH = 16, MONTH_WRITTEN_FIRST = 32;

/** What dayOfShape returns for a date it rejected. */
export const NO_DAY = -1e9;
/** A date order in words, for notes and quarantine details. */
export const ORDER_WORDS = { ymd: 'year-month-day', dmy: 'day/month/year', mdy: 'month/day/year' };

const isDateSeparator = code => code === SLASH || code === MINUS || code === DOT || code === SPACE;
// What may follow the three numbers of a date: a time of day, with or without seconds,
// AM/PM and a zone ("T10:00:00.000Z", " 10:00", " 9:05 pm", " 10:00:00 +01:00").
const TIME_OF_DAY = new RegExp('^(?:T|[ \\t]+)\\d{1,2}:\\d{2}(?::\\d{2}(?:[.,]\\d{1,9})?)?'
  + '(?:[ \\t]*[AaPp]\\.?[Mm]\\.?)?(?:[ \\t]*(?:[A-Z]{1,5}|[+-]\\d{2}(?::?\\d{2})?))?$');
// A date with its month as a word: "05 Jan 2026", "5-ene-26", "5 de enero de 2026", and
// "Jan 5, 2026". The last group is whatever follows the year.
const BETWEEN_PARTS = '[\\s/.,-]+(?:de\\s+)?';
const DAY_MONTH_YEAR = new RegExp(
  `^(\\d{1,2})${BETWEEN_PARTS}(\\p{L}{3,12})\\.?${BETWEEN_PARTS}(\\d{4}|\\d{2})(.*)$`, 'u');
const MONTH_DAY_YEAR = /^(\p{L}{3,12})\.?[\s/.-]+(\d{1,2})(?:,\s*|[\s/.-]+)(\d{4})(.*)$/u;
// Month names and their usual abbreviations in English, Spanish, German and French, folded.
const MONTH_NAMES = new Map([
  'jan january ene enero januar janv janvier', 'feb february febrero februar fev fevr fevrier',
  'mar march marzo marz maerz mrz mars', 'apr april abr abril avr avril', 'may mayo mai',
  'jun june junio juni juin', 'jul july julio juli juil juillet', 'aug august ago agosto aout',
  'sep sept september septiembre set setiembre septembre', 'oct october octubre okt oktober octobre',
  'nov november noviembre novembre', 'dec december dic diciembre dez dezember decembre',
].flatMap((names, month) => names.split(' ').map(name => [name, month + 1])));

/** Whether year, month and day name a day of the calendar, within the years that are kept. */
export const isCalendarDay = (year, month, day) => year >= MIN_YEAR && year <= MAX_YEAR
  && month >= 1 && month <= 12 && day >= 1 && day <= daysInMonth(year, month);

/**
 * A two-digit year in full: the latest year with that ending that is not after next year
 * (with pivotYear 2026, 27 is 2027 and 99 is 1999), or 0 if that is before FIRST_SHORT_YEAR.
 * pivotYear is the current year: the latest year a statement can plausibly hold is the next
 * one (a post-dated row).
 */
export function fullYear(twoDigits, pivotYear) {
  const latest = pivotYear + 1;
  let year = twoDigits + Math.floor(pivotYear / 100) * 100;
  if (year > latest) year -= 100; else if (year + 100 <= latest) year += 100;
  return year < FIRST_SHORT_YEAR ? 0 : year;
}

/**
 * Read a date cell into shape.part1, .part2, .part3 and shape.flags. Returns OK, MISSING for
 * an empty cell, or BAD; the shape is meaningful only after OK. The parts are the three
 * numbers in the order written, except for a date with a named month (see NAMED_MONTH).
 * `shape` is the caller's own object, reused for every cell.
 */
export function readDateCell(cell, shape) {
  let start = 0, end = cell.length;
  while (start < end && cell.charCodeAt(start) <= SPACE) start++;
  while (end > start && cell.charCodeAt(end - 1) <= SPACE) end--;
  if (start === end) return MISSING;
  if (readNumericDate(cell, start, end, shape) === OK) return OK;
  return readNamedMonthDate(cell.slice(start, end), shape);
}

/** "05/01/2026", "2026-01-05 10:00", "20260105": OK with the parts in `shape`, or BAD. */
function readNumericDate(cell, start, end, shape) {
  let at = start;
  let part1 = 0, part2 = 0, part3 = 0, digits1 = 0, digits2 = 0, digits3 = 0, code;
  while (at < end && isDigit(code = cell.charCodeAt(at))) { part1 = part1 * 10 + code - DIGIT_0; at++; digits1++; }
  if (digits1 === 8) return readCompactDate(part1, cell.slice(at, end), shape);
  if (digits1 === 0 || digits1 > 4 || !isDateSeparator(cell.charCodeAt(at))) return BAD;
  at++;
  while (at < end && isDigit(code = cell.charCodeAt(at))) { part2 = part2 * 10 + code - DIGIT_0; at++; digits2++; }
  if (digits2 === 0 || digits2 > 2 || !isDateSeparator(cell.charCodeAt(at))) return BAD;
  at++;
  while (at < end && isDigit(code = cell.charCodeAt(at))) { part3 = part3 * 10 + code - DIGIT_0; at++; digits3++; }
  if (digits3 === 0 || digits3 > 4) return BAD;
  if (at < end && !TIME_OF_DAY.test(cell.slice(at, end))) return BAD;
  let flags = 0;
  if (digits1 === 4) {
    if (digits3 > 2) return BAD;
    flags = YEAR_FIRST;
  } else if (digits1 > 2 || (digits3 !== 4 && digits3 !== 2)) {
    return BAD;
  } else if (digits3 === 2) {
    flags = digits1 === 2 ? TWO_DIGIT_YEAR | SHORT_DATE : TWO_DIGIT_YEAR;
  }
  shape.part1 = part1; shape.part2 = part2; shape.part3 = part3;
  shape.flags = flags;
  return OK;
}

/**
 * Eight digits with no separator. "20260105" is year, month, day when it can be: its first
 * four digits are then a year, and no day-first date reads that way too, because digits five
 * and six would be the "19" or "20" of a year. Otherwise the digits are two, two and four
 * ("05012026") in the file's own order of day and month.
 */
function readCompactDate(digits, afterDigits, shape) {
  if (afterDigits !== '' && !TIME_OF_DAY.test(afterDigits)) return BAD;
  const year = Math.floor(digits / 10000), month = Math.floor(digits / 100) % 100, day = digits % 100;
  if (year >= MIN_YEAR && year <= MAX_YEAR && month >= 1 && month <= 12 && day >= 1 && day <= 31) {
    shape.part1 = year; shape.part2 = month; shape.part3 = day;
    shape.flags = YEAR_FIRST;
  } else {
    shape.part1 = Math.floor(digits / 1e6); shape.part2 = Math.floor(digits / 1e4) % 100;
    shape.part3 = digits % 1e4;
    shape.flags = 0;
  }
  return OK;
}

/**
 * "05 Jan 2026", "5-ene-26", "5 de enero de 2026", "Jan 5, 2026": OK with day, month and
 * year in `shape`, or BAD. The word leaves no doubt about day and month, so such a date
 * needs no date order; a two-digit year can only stand last.
 */
function readNamedMonthDate(text, shape) {
  let found = DAY_MONTH_YEAR.exec(text), day, name, year, flags = NAMED_MONTH;
  if (found) {
    [, day, name, year] = found;
  } else {
    found = MONTH_DAY_YEAR.exec(text);
    if (!found) return BAD;
    [, name, day, year] = found;
    flags |= MONTH_WRITTEN_FIRST;
  }
  const month = MONTH_NAMES.get(fold(name));
  const afterYear = found[4];
  if (month === undefined || (afterYear !== '' && !TIME_OF_DAY.test(afterYear))) return BAD;
  if (year.length === 2) flags |= TWO_DIGIT_YEAR;
  shape.part1 = Number(day); shape.part2 = month; shape.part3 = Number(year);
  shape.flags = flags;
  return OK;
}

/**
 * Days since 1970 of one date shape under a reading of the file, or NO_DAY after calling
 * reject(reason, detail). dateOrder is 'ymd', 'dmy' or 'mdy'; shortYearFirst says that
 * 'ymd' also covers dates with a two-digit year ("26/01/05"); pivotYear is the current year
 * (see fullYear).
 */
export function dayOfShape(part1, part2, part3, flags, dateOrder, shortYearFirst, pivotYear, reject) {
  const words = ORDER_WORDS[dateOrder];
  // a two-digit year stands first only in a short date, and only if the file is read so
  const yearFirst = (flags & YEAR_FIRST) !== 0 || (shortYearFirst && (flags & SHORT_DATE) !== 0);
  const named = (flags & NAMED_MONTH) !== 0;
  if (!named && yearFirst !== (dateOrder === 'ymd')) {
    reject('bad_date', `the rest of this file writes dates ${words}`);
    return NO_DAY;
  }
  let year, month, dayOfMonth;
  if (named || dateOrder === 'dmy') {
    dayOfMonth = part1; month = part2; year = part3;
  } else if (dateOrder === 'ymd') {
    year = part1; month = part2; dayOfMonth = part3;
  } else {
    month = part1; dayOfMonth = part2; year = part3;
  }
  if (!(flags & YEAR_FIRST) && flags & TWO_DIGIT_YEAR) {
    const written = year;
    year = fullYear(written, pivotYear);
    if (year === 0) {
      reject('bad_date', `the two-digit year "${pad2(written)}" is more than a year ahead, and `
        + `19${pad2(written)} is too long ago for a two-digit year: write the year in full`);
      return NO_DAY;
    }
  }
  if (year < MIN_YEAR || year > MAX_YEAR) {
    reject('bad_date', `year ${year} is outside ${MIN_YEAR}–${MAX_YEAR}`);
    return NO_DAY;
  }
  if (month < 1 || month > 12) {
    reject('impossible_date', `there is no month ${month} (dates in this file are ${words})`);
    return NO_DAY;
  }
  const days = daysInMonth(year, month);
  if (dayOfMonth < 1 || dayOfMonth > days) {
    reject('impossible_date', `${year}-${pad2(month)} has ${days} days, not ${dayOfMonth}`);
    return NO_DAY;
  }
  return daysFromCivil(year, month, dayOfMonth);
}
