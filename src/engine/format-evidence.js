// What one scanned file proves about its own format, and what it leaves open.
//
// Four things cannot be read off a single row: the date order (dd/mm or mm/dd), where a
// two-digit year stands (is 26/01/05 in 2005 or in 2026?), the decimal mark (is "1,234" a
// thousand?), and the sign rule (sign-rule.js). The scan has tallied what every readable cell
// says about them (file-scan.js); collectEvidence() turns the tallies into
//   evidence   what the rows prove: a value per question, or null
//   defaults   what is assumed where they prove nothing
//   needs      where a hint from another file would change how a row of this file is read
//   why        the reason, in words, for the receipt
// Evidence is a proof, never a likelihood: two overlapping slices of one export must not be
// able to read a shared row in two ways, or it would be counted twice. Where a file only
// looks one way (a first date part that takes fewer values than the last looks like a year),
// that goes into `defaults`: the file is read so, says so, and lends nothing.
import { FROM_DEBIT_CREDIT } from './file-scan.js';
import { YEAR_FIRST, SHORT_DATE, NAMED_MONTH, fullYear } from './date-cell.js';
import { signEvidence, WRITTEN, CARD } from './sign-rule.js';
import { quoted } from './text.js';

// A file whose two-digit years cover more than this many years gets a note on its receipt.
const SHORT_YEAR_SPAN = 5;

/** What the rows of this file prove about its dates, decimal mark and signs; what is
 *  assumed where they prove nothing; and where a hint would change how a row is read. */
export function collectEvidence(scan) {
  // Date order. A four-digit first part means year-first. Otherwise a first part above 12
  // must be a day and a second part above 12 must be a day, and the majority wins. If no
  // part is above 12, or both sides tie, the rows of this file do not decide.
  // A month written as a word says the same by where it stands: "05 Jan" is day first.
  const yearFirst = scan.yearFirstDates > 0 && scan.yearFirstDates >= scan.otherDates;
  const dayFirstVotes = scan.firstPartOver12 + scan.namedDayFirst;
  const monthFirstVotes = scan.secondPartOver12 + scan.namedMonthFirst;
  let dateOrder = null;
  if (yearFirst) dateOrder = 'ymd';
  else if (monthFirstVotes > dayFirstVotes) dateOrder = 'mdy';
  else if (dayFirstVotes > monthFirstVotes) dateOrder = 'dmy';
  let dayMonthRows = 0, shortRows = 0;
  for (let i = 0; i < scan.count; i++) {
    // a date with a named month reads the same under every order: it asks for none
    if (!(scan.rowFlags[i] & (YEAR_FIRST | NAMED_MONTH))) dayMonthRows++;
    if (scan.rowFlags[i] & SHORT_DATE) shortRows++;
  }

  // Year place. "26/01/05" is 26 January 2005 or 5 January 2026. A date settles it when it
  // is a real date one way only ("26/03/31": there is no month 26, and "31" is no year a
  // two-digit year can stand for), and the majority of such dates wins. Likelihood is not
  // proof: a first part that takes fewer values than the last one looks like a year in
  // front, and the file is then read that way, but it stays undecided and says so.
  //
  // One kind of row must not count as such a proof. "15/01/28" in 2026 is a real date only
  // year-first (2015), because 2028 is too far ahead; but a day/month/year file with one
  // post-dated or mistyped row holds exactly that. The rest of the file tells the two
  // apart: where the last part takes fewer values than the first (the usual picture of
  // day/month/year: many days, one or two years) and most dates read with the year last,
  // the few that do not are bad rows, not evidence, and are set aside when the file is read.
  const distinct = seen => seen.reduce((sum, flag) => sum + flag, 0);
  const firstParts = distinct(scan.shortFirstParts), lastParts = distinct(scan.shortLastParts);
  const strayRowsOnly = lastParts < firstParts && scan.yearFirstOnly * 2 <= scan.shortDates;
  let yearPlace = null;
  if (!yearFirst && shortRows > 0) {
    if (scan.yearFirstOnly > scan.yearLastOnly && !strayRowsOnly) yearPlace = 'first';
    else if (scan.yearLastOnly > scan.yearFirstOnly) yearPlace = 'last';
  }
  const looksYearFirst = !yearFirst && firstParts < lastParts;
  // the usual picture of a day/month/year file: not worth a note
  scan.yearPlaceIsPlain = lastParts < firstParts;
  const yearPlaceOpen = !yearFirst && shortRows > 0 && yearPlace === null;

  // Number format. Cells that can only be read one way vote ("12,50", "1.234,56", "1,234.5").
  // Without a majority the rows do not decide; the default is then "." unless the only
  // separator-bearing cells are dots followed by three digits ("1.234"): a lone separator
  // before exactly three digits is read as a thousands separator, because an amount column
  // where every value has three decimals is not money.
  let decimal = null;
  if (scan.commaIsDecimal > scan.dotIsDecimal) decimal = ',';
  else if (scan.dotIsDecimal > scan.commaIsDecimal) decimal = '.';
  const voted = scan.dotIsDecimal + scan.commaIsDecimal > 0;
  const ambiguous = scan.ambiguousDot + scan.ambiguousComma > 0;
  const onlyDotsBeforeThreeDigits = !voted && scan.ambiguousDot > scan.ambiguousComma;

  noteColumns(scan);
  const signRule = signEvidence(scan);

  // A file that has not settled where its year stands proves nothing about day and month
  // to anybody else, and "year first" answers the day/month question for itself.
  const provenOrder = yearPlace === 'first' ? 'ymd' : yearPlaceOpen ? null : dateOrder;
  scan.evidence = { dateOrder: provenOrder, yearPlace, decimal, signRule };
  scan.ownDateOrder = dateOrder;
  scan.defaults = {
    dateOrder: yearFirst ? 'ymd' : 'dmy',
    yearPlace: looksYearFirst ? 'first' : 'last',
    decimal: onlyDotsBeforeThreeDigits ? ',' : '.',
    signRule: scan.cardAssumedWhy ? CARD : WRITTEN,
  };
  scan.why = {
    dateOrder: dayFirstVotes + monthFirstVotes > 0
      ? 'the dates in this file point both ways'
      : 'no date in this file has a day above 12',
    yearPlace: scan.yearFirstOnly + scan.yearLastOnly > 0
      ? 'the dates in this file point both ways'
      : 'every date in this file is a real date both ways',
    decimal: voted
      ? 'the amounts in this file point both ways'
      : 'no amount in this file shows which mark is the decimal',
  };
  // A hint is only wanted where a row of this file would be read differently under it.
  // Wherever one is wanted the evidence above is null: no file both asks and answers.
  scan.needs = {
    dateOrder: dateOrder === null && dayMonthRows > 0,
    yearPlace: yearPlaceOpen,
    decimal: decimal === null && (voted || ambiguous),
    // the words of a column can only be borrowed by a file that has the column; "this is a
    // card statement" only by a file that looks like one (see signEvidence)
    signRule: signRule === null && scan.rowsFromAmount > 0 && (scan.signWordsName !== '' || scan.cardCandidate),
  };
}

/** What there is to say about the money columns that were read, in columnNote. */
function noteColumns(scan) {
  const { map, headers } = scan;
  const name = column => `"${headers[column]}"`;
  const doubtful = ['amount', 'debit', 'credit']
    .filter(role => scan.cellsRefused[role] > scan.cellsRead[role]).map(role => name(map[role]));
  if (doubtful.length) {
    scan.addNote(`most cells under ${doubtful.join(' and ')} are not amounts: check that the right column `
      + `was read (headers: ${quoted(headers).join(', ')})`);
  }
  for (let i = 0; i < scan.count; i++) {
    if (scan.rowFlags[i] & FROM_DEBIT_CREDIT) scan.rowsFromDebitCredit++; else scan.rowsFromAmount++;
  }
  if (scan.rowsFromAmount > 0 && scan.rowsFromDebitCredit > 0) {
    const sides = [map.debit, map.credit].filter(column => column !== -1).map(name).join(' and ');
    scan.addNote(`${scan.rowsFromDebitCredit} rows have no number under ${name(map.amount)} `
      + `and were read from ${sides}`);
  }
  if (scan.otherAmountDiffers > 0) {
    scan.addNote(`amounts were read from ${name(map.amount)}; ${name(map.amounts[1])} holds other numbers `
      + `on ${scan.otherAmountDiffers} rows`);
  }
  if (scan.pendingRows > 0) {
    const rows = scan.pendingRows === 1 ? '1 row is' : `${scan.pendingRows} rows are`;
    scan.addNote(`${rows} marked pending under ${name(map.status)} and loaded like the others; `
      + 'a later export may show them again with another date or amount');
  }
  const linesAbove = scan.linesTriedAsHeader - 1;
  if (linesAbove > 0) {
    scan.addNote(`${linesAbove === 1 ? '1 line' : `${linesAbove} lines`} of text above the header row `
      + `${linesAbove === 1 ? 'was' : 'were'} not read as rows`);
  }
}

/** [first, last] year of the file's two-digit years under a reading, if they cover more
 *  than SHORT_YEAR_SPAN years, which no single statement does; otherwise null. */
export function shortYearSpan(scan, shortYearFirst) {
  const seen = shortYearFirst ? scan.shortFirstParts : scan.shortLastParts;
  let first = Infinity, last = -Infinity;
  for (let twoDigits = 0; twoDigits < 100; twoDigits++) {
    const year = seen[twoDigits] ? fullYear(twoDigits, scan.pivotYear) : 0;
    if (year === 0) continue;
    if (year < first) first = year;
    if (year > last) last = year;
  }
  return last - first > SHORT_YEAR_SPAN ? [first, last] : null;
}
