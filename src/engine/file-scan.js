// The scan: one CSV file's records → candidate rows in typed-array columns + a quarantine.
//
// The rule this exists for: every data row is accounted for. A record is either kept as a
// candidate row or quarantined with its line number, its raw text and a reason.
//
// A candidate is not a transaction yet. Its date is three numbers whose order is not known,
// its amount a string of digits whose decimal mark is not known (date-cell.js,
// amount-cell.js), because both follow from the whole file and are settled after the last
// row (format-evidence.js), sometimes by another file (engine.js). resolve.js turns the
// candidates into days and cents under one reading, and may still quarantine some. Until
// then a row is a slot in a handful of typed arrays, never an object.
//
// What is never decided from the rows is which column is which: that follows from the header
// alone (columns.js), and where the header leaves a choice each record is read by a rule that
// looks at that record only (the first non-empty description, the amount cell before the
// debit and credit cells, the first column that says a direction). Two overlapping slices of
// one export therefore read a shared row the same way, which is what lets them de-duplicate.
//
// While reading, the scan also tallies what each readable cell says about the file's date
// order, year place and decimal mark; format-evidence.js interprets the tallies.
import { RecordScanner, NOT_A_HEADER, REFUSED } from './csv-scanner.js';
import {
  mapColumns, typeSign, cardWord, statusOf, isFlag, CHARGE, PENDING, NOT_COMPLETED,
} from './columns.js';
import {
  readDateCell, fullYear, isCalendarDay, YEAR_FIRST, TWO_DIGIT_YEAR, SHORT_DATE, NAMED_MONTH, MONTH_WRITTEN_FIRST,
} from './date-cell.js';
import { readAmountCell, LAST_IS_DOT, LAST_MASK, DECIMAL_OK, THOUSANDS_OK } from './amount-cell.js';
import { COMMA, SPACE, NBSP, OK, MISSING, BAD, allBlank, quoted, detach } from './text.js';

// A row flag beside the date flags of date-cell.js (it shares their byte): the money was
// read from the debit and credit cells instead of the amount cell.
export const FROM_DEBIT_CREDIT = 8;
// A header is looked for on the first lines of a file, so that title lines above it
// ("Account statement 2026") do not get the file refused.
const HEADER_SEARCH_LINES = 10;

/** A typed array of twice the length with the same contents. */
const doubled = column => {
  const next = new column.constructor(column.length * 2);
  next.set(column);
  return next;
};

export class FileScan {
  constructor(name, options) {
    this.name = name;
    // Two-digit years: the latest year a statement can plausibly hold is next year (a
    // post-dated row). Injected by tests; otherwise the clock of the machine.
    const injected = Number.isInteger(options?.currentYear);
    this.pivotYear = injected ? options.currentYear : new Date().getFullYear();
    this.size = 0;
    this.ended = false;

    this.scanner = new RecordScanner(this);
    this.delimiter = COMMA;

    // ---- header
    this.headers = null;
    this.width = 0;              // number of header cells
    this.map = null;             // which column is which (mapColumns)
    this.error = null;
    this.headerError = null;     // why the first line is not a header, while later lines are tried
    this.linesTriedAsHeader = 0;

    // ---- candidate rows: accepted unless resolve() finds a reason. One slot per row in each
    // column; all columns grow together (growColumns).
    this.capacity = 1024;
    this.count = 0;
    // the three numbers of the date as written; their meaning depends on the date order
    this.datePart1 = new Uint16Array(this.capacity);
    this.datePart2 = new Uint16Array(this.capacity);
    this.datePart3 = new Uint16Array(this.capacity);
    this.rowFlags = new Uint8Array(this.capacity);         // YEAR_FIRST ... FROM_DEBIT_CREDIT
    // the amount cell (or the debit cell of a row read from debit and credit): all its digits
    // as one integer, and the shape bits
    this.amountDigits = new Float64Array(this.capacity);
    this.amountMeta = new Uint16Array(this.capacity);
    // the credit cell; allocated only when the file has debit or credit columns
    this.creditDigits = null;
    this.creditMeta = null;
    this.descCode = new Uint32Array(this.capacity);        // index into descList
    this.rowLine = new Uint32Array(this.capacity);         // line number in the source text
    // What the row itself says about its direction, beside its amount: per row an index into
    // typeTexts. Allocated only when the file has something that can say it: "Type" / "Dr/Cr"
    // and "Category" columns (signSources, best first), or "Debit" / "Credit" columns of ticks
    // beside the amount column (hasFlagColumns).
    this.typeCode = null;
    this.signSources = [];
    this.hasFlagColumns = false;
    this.typeTexts = [];         // the distinct cell texts, as written
    this.typeSigns = [];         // -1 money out, 1 money in, 0 does not say; parallel to typeTexts
    this.typeCards = [];         // CHARGE, PAID_BACK, PAYMENT_TO_CARD or 0: a card statement's words
    this.typeColumns = [];       // the column each text was read from
    this.typeIndexes = [];       // per sign source: cell text → code
    this.flagCodes = [-1, -1, -1];   // codes of "a tick under Debit", "no tick", "a tick under Credit"
    this.statusIndex = new Map();    // cell text of the status column → COMPLETED ... NOT_COMPLETED
    this.pendingRows = 0;        // accepted rows that the status column marks as pending
    // Raw line per candidate: resolve() may still have to quarantine it, and a quarantine
    // entry must show the original text. These are slices of the file's text, so they keep
    // it alive for as long as the parser (or a ParsedFile made from it) is held. Everything
    // that outlives the scan (descriptions, headers, quarantined lines) is copied instead.
    this.rawLines = [];
    this.descIndex = new Map();
    this.descList = [];
    this.quarantined = [];

    // ---- votes on the file's format
    this.yearFirstDates = 0;     // dates whose first part has four digits
    this.otherDates = 0;
    this.firstPartOver12 = 0;    // among the other dates: the first part can only be a day
    this.secondPartOver12 = 0;
    this.namedDayFirst = 0;      // "05 Jan 2026": the day stands before the month
    this.namedMonthFirst = 0;    // "Jan 5, 2026"
    this.shortDates = 0;         // dates with two digits first and last
    // among the other dates: a real date only with the year last / only with the year first
    this.yearLastOnly = 0;
    this.yearFirstOnly = 0;
    // which two-digit values the first and the last part of a short date ("26/01/05") take
    this.shortFirstParts = new Uint8Array(100);
    this.shortLastParts = new Uint8Array(100);
    this.dotIsDecimal = 0;       // amounts that read only with "." as the decimal mark
    this.commaIsDecimal = 0;
    this.ambiguousDot = 0;       // "1.234": reads both ways
    this.ambiguousComma = 0;

    // ---- what the money cells looked like, for the notes
    this.cellsRead = { amount: 0, debit: 0, credit: 0 };   // cells that read as a number
    this.cellsRefused = { amount: 0, debit: 0, credit: 0 };
    this.otherAmountDiffers = 0; // rows where the second-best amount column says something else

    // ---- what the cell readers write into: one object each, reused for every cell
    this.dateShape = { part1: 0, part2: 0, part3: 0, flags: 0 };
    this.amountShape = { digits: 0, meta: 0 };

    // ---- set by collectEvidence() once the scan has ended (format-evidence.js, sign-rule.js)
    this.evidence = null; this.defaults = null; this.why = null; this.needs = null;
    this.creditIsSigned = false;
    this.columnNote = '';        // what the columns and signs of this file leave to say
    this.rowsFromAmount = 0; this.rowsFromDebitCredit = 0;
    this.rowsOutFromDebitCredit = 0;   // rows read from debit and credit cells that are money out
    this.rowsOut = {};           // sign rule → candidate rows that are money out under it (rowsOutUnder)
    this.paymentDescriptions = null;   // per description: 1 if it is a card's "payment received" line
    this.signWordsName = '';     // the header(s) that say debit or credit, quoted for a note
    this.cardWhy = '';           // what in this file shows that it is a card statement
    this.cardAssumedWhy = '';    // ... or makes it likely, when nothing shows it
    this.cardCandidate = false;  // may be read as a card statement on another file's word
    this.yearPlaceIsPlain = false;
  }

  /** The cells of the line just scanned as the header row. If they do not name a date, a
   *  description and an amount, the next line is tried, for a few lines: exports often put a
   *  title above the header. A file with no such line is refused for what its first line lacks. */
  header(cells) {
    const headers = cells.map(header => detach(header.trim()));
    while (headers.length > 1 && headers[headers.length - 1] === '') headers.pop();
    this.linesTriedAsHeader++;
    let map;
    try {
      map = mapColumns(headers);
    } catch (e) {
      this.headerError ??= new Error(`${e.message} The headers in ${this.name} are: ${quoted(headers).join(', ')}.`);
      if (this.linesTriedAsHeader < HEADER_SEARCH_LINES) return NOT_A_HEADER;
      this.error = this.headerError;
      return REFUSED;
    }
    this.headers = headers;
    this.width = headers.length;
    this.delimiter = this.scanner.delimiter;
    this.map = map;
    if (map.debit !== -1 || map.credit !== -1) {
      this.creditDigits = new Float64Array(this.capacity);
      this.creditMeta = new Uint16Array(this.capacity);
    }
    if (map.amount === -1) return this.width;
    const name = column => `"${headers[column]}"`;
    this.signSources = [...map.types, ...map.categories];
    this.hasFlagColumns = map.primary === 'amount' && (map.debit !== -1 || map.credit !== -1);
    if (map.types.length) this.signWordsName = name(map.types[0]);
    else if (this.hasFlagColumns) {
      this.signWordsName = [map.debit, map.credit].filter(column => column !== -1).map(name).join(' and ');
    }
    if (this.signSources.length || this.hasFlagColumns) {
      this.typeCode = new Uint32Array(this.capacity);
      this.typeIndexes = this.signSources.map(() => new Map());
    }
    return this.width;
  }

  /** A line whose quotes cannot be closed. */
  broken(line, raw, detail) { this.quarantine(line, raw, 'unterminated_quote', detail); }

  quarantine(line, raw, reason, detail) {
    this.quarantined.push({ line, raw: detach(raw), reason, detail: detach(detail) });
  }

  /** A new code for something a row can say about its direction. */
  newTypeCode(text, sign, card, column) {
    this.typeTexts.push(text); this.typeSigns.push(sign);
    this.typeCards.push(card); this.typeColumns.push(column);
    return this.typeTexts.length - 1;
  }

  /** The code of a cell of the k-th sign source: an index into typeTexts and its parallels. */
  typeCodeOf(k, cell) {
    const index = this.typeIndexes[k];
    let code = index.get(cell);
    if (code === undefined) {
      // only a column that exists to say it may say debit or credit: a "Category" column
      // holds "Deposit" and "Credit" as kinds of spending too, and files a refund under
      // "Purchases"; what it can say is that a row is a payment or a refund
      const fromTypeColumn = k < this.map.types.length;
      const sign = fromTypeColumn ? typeSign(cell) : 0;
      let card = cardWord(cell);
      if (!fromTypeColumn && card === CHARGE) card = 0;
      code = this.newTypeCode(detach(cell.trim()), sign, card, this.signSources[k]);
      index.set(cell, code);
    }
    return code;
  }

  /** The code of a tick under "Debit" (-1) or "Credit" (1), or of no tick at all (0). */
  flagCodeOf(sign) {
    let code = this.flagCodes[sign + 1];
    if (code === -1) {
      const column = sign === 1 ? this.map.credit : this.map.debit;
      const text = sign === 0 ? '' : `a tick under "${this.headers[column]}"`;
      code = this.flagCodes[sign + 1] = this.newTypeCode(text, sign, 0, column);
    }
    return code;
  }

  /** The type code of the record in `cells`: of the first type column that says debit or
   *  credit on this row; failing that of a tick under "Debit" or "Credit"; failing that of
   *  the first column that says a card statement's word; or of the best-named one if none
   *  says anything. Looks at this row only, like everything that is decided per row. */
  typeCodeOfRow(cells) {
    const sources = this.signSources;
    let first = -1, cardWordCode = -1;
    for (let k = 0; k < sources.length; k++) {
      const code = this.typeCodeOf(k, cells[sources[k]]);
      if (this.typeSigns[code] !== 0) return code;
      if (k === 0) first = code;
      if (cardWordCode === -1 && this.typeCards[code] !== 0) cardWordCode = code;
    }
    if (this.hasFlagColumns) {
      const map = this.map;
      const debitTicked = map.debit !== -1 && isFlag(cells[map.debit]);
      const creditTicked = map.credit !== -1 && isFlag(cells[map.credit]);
      if (debitTicked !== creditTicked) return this.flagCodeOf(debitTicked ? -1 : 1);
    }
    if (cardWordCode !== -1) return cardWordCode;
    return first !== -1 ? first : this.flagCodeOf(0);
  }

  /** COMPLETED, PENDING or NOT_COMPLETED: what the status cell of a row says. */
  statusOfCell(cell) {
    let status = this.statusIndex.get(cell);
    if (status === undefined) this.statusIndex.set(cell, status = statusOf(cell));
    return status;
  }

  /** Read one money cell and count what it looked like. */
  moneyCell(cells, role) {
    const read = readAmountCell(cells[this.map[role]], this.amountShape);
    if (read === OK) this.cellsRead[role]++;
    return read;
  }

  /** One complete data record is in this.cells: read it into the candidate columns, or
   *  quarantine it. */
  record(cells, found, no, raw) {
    const map = this.map;
    if (found !== this.width) {
      if (allBlank(cells)) return;                            // ",,," or spaces only: a blank line
      return this.quarantine(no, raw, 'column_count', `expected ${this.width} columns, found ${found}`);
    }
    // A row the bank marks as declined or reverted moved no money, whatever its other cells say.
    let pending = false;
    if (map.status !== -1) {
      const status = this.statusOfCell(cells[map.status]);
      if (status === NOT_COMPLETED) {
        const detail = `the row is marked "${cells[map.status].trim()}" under "${this.headers[map.status]}"`;
        return this.quarantine(no, raw, 'not_completed', detail);
      }
      pending = status === PENDING;
    }
    const dateCell = cells[map.date];
    const dateShape = this.dateShape, amountShape = this.amountShape;
    const dateRead = readDateCell(dateCell, dateShape);
    const part1 = dateShape.part1, part2 = dateShape.part2, part3 = dateShape.part3;
    let flags = dateShape.flags;

    // The money. The amount cell where the file has one and it is a number on this row;
    // otherwise the debit and credit cells. Which of the two comes first follows from the
    // header (map.primary), so the same row is read the same way in any slice of the file.
    let amountDigits = 0, amountMeta = 0, creditDigits = 0, creditMeta = 0;
    let amountRead = MISSING, refused = null, bothSides = false;
    if (map.amount !== -1 && map.primary === 'amount') {
      amountRead = this.moneyCell(cells, 'amount');
      amountDigits = amountShape.digits; amountMeta = amountShape.meta;
      if (amountRead === BAD) refused = 'amount';
    }
    if (amountRead !== OK && this.creditDigits) {
      const debitRead = map.debit !== -1 ? this.moneyCell(cells, 'debit') : MISSING;
      const debitDigits = amountShape.digits, debitMeta = amountShape.meta;
      const creditRead = map.credit !== -1 ? this.moneyCell(cells, 'credit') : MISSING;
      if (debitRead === BAD || creditRead === BAD) {
        if (!refused) refused = debitRead === BAD ? 'debit' : 'credit';
        amountRead = BAD;
      } else if (debitRead === OK || creditRead === OK) {
        amountRead = OK; refused = null;
        flags |= FROM_DEBIT_CREDIT;
        amountDigits = debitRead === OK ? debitDigits : 0; amountMeta = debitRead === OK ? debitMeta : 0;
        if (creditRead === OK) { creditDigits = amountShape.digits; creditMeta = amountShape.meta; }
        bothSides = amountDigits !== 0 && creditDigits !== 0;
      }
    }
    if (refused) this.cellsRefused[refused]++;
    if (dateRead === MISSING && amountRead === MISSING && allBlank(cells)) return;

    // A readable cell votes on the file's format even if the rest of its row is unusable.
    if (dateRead === OK) this.voteOnDate(part1, part2, part3, flags);
    if (amountRead === OK) {
      this.voteOnDecimal(amountMeta);
      if (creditMeta) this.voteOnDecimal(creditMeta);
    }

    if (dateRead === MISSING) return this.quarantine(no, raw, 'missing_date', '');
    if (dateRead === BAD) {
      const detail = `"${dateCell.trim()}" is not a day, a month and a year`;
      return this.quarantine(no, raw, 'bad_date', detail);
    }
    if (amountRead === MISSING) return this.quarantine(no, raw, 'missing_amount', '');
    if (amountRead === BAD) {
      const shown = [map.amount, map.debit, map.credit]
        .filter(column => column !== -1).map(column => cells[column].trim()).filter(Boolean);
      return this.quarantine(no, raw, 'bad_amount', `"${shown.join('" / "')}" is not a number`);
    }
    if (amountDigits === 0 && creditDigits === 0) return this.quarantine(no, raw, 'zero_amount', '');
    if (bothSides) {
      // An amount in both cells is not a movement in one direction: it may be a total line, a
      // reversal or a mistake, and the difference of the two (what v1 loads) is none of them.
      const under = column => `"${cells[column].trim()}" under "${this.headers[column]}"`;
      const detail = `${under(map.debit)} and ${under(map.credit)}: the row does not say which way the money went`;
      return this.quarantine(no, raw, 'bad_amount', detail);
    }
    if (pending) this.pendingRows++;

    if (this.count === this.capacity) this.growColumns();
    const at = this.count++;
    this.datePart1[at] = part1; this.datePart2[at] = part2; this.datePart3[at] = part3;
    this.rowFlags[at] = flags;
    this.amountDigits[at] = amountDigits; this.amountMeta[at] = amountMeta;
    if (this.creditDigits) { this.creditDigits[at] = creditDigits; this.creditMeta[at] = creditMeta; }
    if (this.typeCode) this.typeCode[at] = this.typeCodeOfRow(cells);
    this.rowLine[at] = no;
    this.rawLines.push(raw);
    if (map.amounts.length > 1 && !(flags & FROM_DEBIT_CREDIT)
      && readAmountCell(cells[map.amounts[1]], amountShape) === OK
      && (amountShape.digits !== amountDigits || amountShape.meta !== amountMeta)) this.otherAmountDiffers++;

    // The description: the best-named column, or on a row where that cell is empty the next
    // best one that is not.
    const descriptions = map.descriptions;
    let description = cells[descriptions[0]];
    // trim() only when an end of the cell can be white space: most cells have none
    const first = description.charCodeAt(0), last = description.charCodeAt(description.length - 1);
    if (first <= SPACE || last <= SPACE || first >= NBSP || last >= NBSP) description = description.trim();
    for (let k = 1; description === '' && k < descriptions.length; k++) description = cells[descriptions[k]].trim();
    let code = this.descIndex.get(description);
    if (code === undefined) {
      code = this.descList.length;
      // a copy, so that the dictionary does not keep the whole file's text alive
      description = detach(description);
      this.descIndex.set(description, code);
      this.descList.push(description);
    }
    this.descCode[at] = code;
  }

  /** Double the capacity of every candidate column. */
  growColumns() {
    this.capacity *= 2;
    const always = ['datePart1', 'datePart2', 'datePart3', 'rowFlags',
      'amountDigits', 'amountMeta', 'descCode', 'rowLine'];
    for (const column of always) this[column] = doubled(this[column]);
    if (this.creditDigits) {
      this.creditDigits = doubled(this.creditDigits);
      this.creditMeta = doubled(this.creditMeta);
    }
    if (this.typeCode) this.typeCode = doubled(this.typeCode);
  }

  /** Count what one date says about the file's date order and about where its year stands. */
  voteOnDate(part1, part2, part3, flags) {
    if (flags & YEAR_FIRST) { this.yearFirstDates++; return; }
    if (flags & NAMED_MONTH) {
      // the word settles this date; where it stands says how the file orders day and month
      if (flags & MONTH_WRITTEN_FIRST) this.namedMonthFirst++; else this.namedDayFirst++;
      return;
    }
    this.otherDates++;
    if (part1 > 12) this.firstPartOver12++;
    if (part2 > 12) this.secondPartOver12++;
    const yearIfLast = flags & TWO_DIGIT_YEAR ? fullYear(part3, this.pivotYear) : part3;
    const readsYearLast = isCalendarDay(yearIfLast, part2, part1) || isCalendarDay(yearIfLast, part1, part2);
    let readsYearFirst = false;
    if (flags & SHORT_DATE) {
      this.shortDates++;
      this.shortFirstParts[part1] = 1; this.shortLastParts[part3] = 1;
      readsYearFirst = isCalendarDay(fullYear(part1, this.pivotYear), part2, part3);
    }
    if (readsYearLast && !readsYearFirst) this.yearLastOnly++;
    else if (readsYearFirst && !readsYearLast) this.yearFirstOnly++;
  }

  /** Count what one amount cell says about the file's decimal mark. */
  voteOnDecimal(meta) {
    const last = meta & LAST_MASK;
    if (!last) return;                                        // no separator: no opinion
    const asDecimal = (meta & DECIMAL_OK) !== 0, asThousands = (meta & THOUSANDS_OK) !== 0;
    if (asDecimal && asThousands) {
      if (last === LAST_IS_DOT) this.ambiguousDot++; else this.ambiguousComma++;
      return;
    }
    // "12.50" (dot as decimal) and "1,234,567" (comma as thousands) both say the mark is "."
    const dotIsDecimal = asDecimal === (last === LAST_IS_DOT);
    if (dotIsDecimal) this.dotIsDecimal++; else this.commaIsDecimal++;
  }

  /** No more text: end the last line, settle open quotes and put the quarantine in line
   *  order. Throws if the file has no header row to read, now and on every later call. */
  end() {
    if (this.ended) { if (this.error) throw this.error; return; }
    this.ended = true;
    this.scanner.finish();
    if (!this.error && !this.headers) {
      this.error = this.headerError ?? new Error(`${this.name} is empty: there is no header row to read.`);
    }
    if (this.error) throw this.error;
    this.descIndex = null; this.typeIndexes = null; this.statusIndex = null; this.scanner = null;
    // Replayed lines are quarantined after later ones, so the list may be out of line order.
    const byLine = (a, b) => a.line - b.line;
    if (this.quarantined.some((q, k, list) => k > 0 && q.line < list[k - 1].line)) this.quarantined.sort(byLine);
  }

  /** Add to what the columns and signs of this file leave to say on its receipt. */
  addNote(text) { this.columnNote = this.columnNote ? `${this.columnNote}; ${text}` : text; }

  /** More of the file's text, in pieces of any size. Never throws. */
  push(chunk) {
    if (!chunk) return;
    this.size += chunk.length;
    this.scanner.push(chunk);
  }
}
