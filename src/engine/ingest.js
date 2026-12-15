// Ingest: CSV text (whole or in chunks) → typed-array columns + a quarantine.
//
// The rule this file exists for: every data row is accounted for. A row is either accepted
// into the columns or quarantined with its line number, its raw text and a reason, so
// rowsRead === n + quarantined.length for any input. v1 (src/csv.js) drops rows it cannot
// read without counting them, and a few inputs make it load wrong numbers; those cases are
// handled strictly here and pinned in tests/ingest.test.js.
//
// Some decisions need the whole file, so they are made after the last row, not per row:
//   1. date order      (dd/mm vs mm/dd vs yyyy-mm-dd): majority vote over the date column
//   2. year place      (is 26/01/05 the 26th of January or the 5th of January 2026?)
//   3. number format   (is ',' a decimal mark or a thousands separator?): vote over the amounts
//   4. unterminated quotes at end of file
//   5. whether a "Type" column (DEBIT / CREDIT) carries the sign of an unsigned amount column
// Until then each row is stored as a compact "shape" (date parts, digit string as a number,
// separator facts), never as a row object.
//
// 1, 2, 3 and 5 can be impossible to decide from one file: an export that happens to hold
// only days 1 to 12 reads equally well as day/month and month/day. So reading is two steps:
//   scan    text → ParsedFile: the shapes plus `evidence`, what this file's own rows prove
//   resolve ParsedFile.resolve(hints) → FileResult under one reading of those four questions
// A hint ({ dateOrder, yearPlace, decimal, signRule }, e.g. from another export of the
// same account) is used ONLY where the file's own evidence does not decide; evidence in the
// file always wins. With no evidence and no hint the defaults apply (day/month/year, year
// last; "1,234" is a thousand; amounts as written) and format.notes says so in words.
// resolve() can be called again with other hints without re-reading the text;
// src/engine/engine.js does that when a later file settles the question.
//
// What is never decided from the rows is which column is which: that follows from the header
// alone (src/engine/columns.js), and where the header leaves a choice each row is read by a
// rule that looks at that row only. Evidence is a proof, never a likelihood, for the same
// reason: two overlapping slices of one export must not be able to read a shared row in two
// ways, or it would be counted twice.
//
// Only the delimiter sniffing is shared with v1.
import { detectDelimiter } from '../csv.js';
import {
  mapColumns, fold, typeSign, cardWord, isPaymentToCard, statusOf, isFlag,
  CHARGE, PAID_BACK, PAYMENT_TO_CARD, PENDING, NOT_COMPLETED,
} from './columns.js';
import {
  readDateCell, dayOfShape, fullYear, isCalendarDay, NO_DAY, ORDER_WORDS,
  YEAR_FIRST, TWO_DIGIT_YEAR, SHORT_DATE, NAMED_MONTH, MONTH_WRITTEN_FIRST,
} from './date-cell.js';
import {
  QUOTE, DOT, COMMA, MINUS, SPACE, LF, CR, BOM, NBSP, SLASH, DIGIT_0,
  OK, MISSING, BAD, isBlank, allBlank, isDigit, pad2, quoted, detach,
} from './text.js';
import {
  readAmountCell, centsOfShape, MAX_CENTS, TOO_LARGE,
  LAST_IS_DOT, LAST_IS_COMMA, LAST_MASK, DECIMAL_OK, THOUSANDS_OK, NEGATIVE, PRESENT, SAYS_CREDIT, SAYS_DEBIT,
} from './amount-cell.js';

export { MAX_CENTS };
// A row flag beside the date flags of date-cell.js: the money was read from the debit and
// credit cells instead of the amount cell.
const FROM_DEBIT_CREDIT = 8;

/** Quarantine reason codes → the sentence shown to the user. */
export const REASONS = {
  column_count: 'The row has a different number of columns than the header.',
  unterminated_quote:
    'A quote opens on this line and is never closed properly, so the row cannot be split into columns.',
  missing_date: 'The date cell is empty.',
  bad_date: 'The date cell is not a date this file\'s format can read.',
  impossible_date: 'The date does not exist in the calendar.',
  missing_amount: 'The amount cell is empty.',
  bad_amount: 'The amount cell is not a number this file\'s format can read.',
  zero_amount: 'The amount is zero, so there is nothing to count.',
  not_completed: 'The row is marked as declined, reverted, cancelled or failed, so no money moved.',
};

// A file whose two-digit years cover more than this many years gets a note on its receipt.
const SHORT_YEAR_SPAN = 5;
// A file with at least this many rows and not one of them money out gets a note.
const ROWS_BEFORE_NO_SPEND_NOTE = 5;
// What scanning one physical line can end in.
const CLOSED = 0, OPEN = 1, FAIL = 2;
// How the amount cells of a file are signed (the "sign rule"):
//   WRITTEN  as written: a minus is money out
//   TYPE     the amounts are unsigned and a column that says debit or credit gives the sign
//   CARD     a card statement: an amount without a minus sign is a charge, so money out
const WRITTEN = 'written', TYPE = 'type', CARD = 'card';
// Which way one row goes under a sign rule (wayOf): out or in whatever its sign, as written,
// the opposite of what is written, or refused for one of two reasons.
const OUT = -1, IN = 1, AS_WRITTEN = 0, NEGATED = 2, NO_WORD = 3, TWO_SIGNS = 4;
// A header is looked for on the first lines of a file, so that title lines above it
// ("Account statement 2026") do not get the file refused.
const HEADER_SEARCH_LINES = 10;
// "Few rows are money out" is worth a note from this many rows on, when at most one row in
// this many is money out: a card statement read as written looks like that.
const ROWS_BEFORE_FEW_SPEND_NOTE = 10;


/** A typed array of twice the length with the same contents. */
const doubled = column => {
  const next = new column.constructor(column.length * 2);
  next.set(column);
  return next;
};

class FileParser {
  constructor(name, options) {
    this.name = name;
    // Two-digit years: the latest year a statement can plausibly hold is next year (a
    // post-dated row). Injected by tests; otherwise the clock of the machine.
    const injected = Number.isInteger(options?.currentYear);
    this.pivotYear = injected ? options.currentYear : new Date().getFullYear();
    this.size = 0;
    this.ended = false;

    // ---- line splitter
    this.started = false;        // first character seen (BOM check done)
    this.lineParts = [];         // pieces of the current, still unterminated line
    this.heldCR = false;         // the previous chunk ended in \r: the next character decides
    this.lineNo = 0;

    // ---- record scanner
    this.delimiter = COMMA;
    this.cells = [];             // cells of the record being scanned (reused between records)
    this.cell = '';              // text of the cell being scanned
    this.inQuote = false;
    this.quoteAtCellStart = false;   // the open quote began its cell, so it may span lines
    this.pending = null;         // physical lines of a record whose quoted cell spans lines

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

    // ---- outputs of dateShape() and amountShape(), which return only OK / MISSING / BAD
    this.shapePart1 = 0; this.shapePart2 = 0; this.shapePart3 = 0; this.shapeFlags = 0;
    this.shapeDigits = 0; this.shapeMeta = 0;
    this.amountShapeOut = { digits: 0, meta: 0 };
    this.dateShapeOut = { part1: 0, part2: 0, part3: 0, flags: 0 };

    // ---- set by end()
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

  // ---- 1. physical lines -------------------------------------------------------------
  // Lines end at \n, \r\n or a lone \r. A \r at the very end of a chunk is held back so the
  // result cannot depend on where the text was split.
  push(chunk) {
    if (!chunk) return;
    this.size += chunk.length;
    let start = 0;
    const end = chunk.length;
    if (!this.started) {
      this.started = true;
      if (chunk.charCodeAt(0) === BOM) start = 1;
    }
    if (this.heldCR) {
      this.heldCR = false;
      if (chunk.charCodeAt(start) === LF) { this.endLine('', '\r\n'); start++; } else this.endLine('', '\r');
    }
    if (chunk.indexOf('\r', start) === -1) {
      // the common case, and the fast one: only \n ends a line
      for (let at = chunk.indexOf('\n', start); at !== -1; at = chunk.indexOf('\n', start)) {
        this.endLine(chunk.slice(start, at), '\n');
        start = at + 1;
      }
    } else {
      for (let i = start; i < end; i++) {
        const c = chunk.charCodeAt(i);
        if (c === LF) {
          this.endLine(chunk.slice(start, i), '\n');
          start = i + 1;
        } else if (c === CR) {
          if (i + 1 === end) {
            this.lineParts.push(chunk.slice(start, i));
            this.heldCR = true;
            return;
          }
          const crlf = chunk.charCodeAt(i + 1) === LF;
          this.endLine(chunk.slice(start, i), crlf ? '\r\n' : '\r');
          if (crlf) i++;
          start = i + 1;
        }
      }
    }
    if (start < end) this.lineParts.push(chunk.slice(start));
  }

  endLine(tail, terminator) {
    let text = tail;
    if (this.lineParts.length) {
      this.lineParts.push(tail);
      text = this.lineParts.join('');
      this.lineParts = [];
    }
    const replay = this.feed(text, terminator, ++this.lineNo);
    if (replay) this.drain(replay);
  }

  /** Re-read lines that a failed multi-line record had swallowed. A stack, not recursion, so
   *  a huge swallowed span cannot overflow the call stack. */
  drain(lines) {
    const stack = [{ lines, next: 0 }];
    while (stack.length) {
      const top = stack[stack.length - 1];
      if (top.next >= top.lines.length) { stack.pop(); continue; }
      const line = top.lines[top.next++];
      const replay = this.feed(line.text, line.terminator, line.no);
      if (replay) stack.push({ lines: replay, next: 0 });
    }
  }

  // ---- 2. records --------------------------------------------------------------------
  // Quotes toggle anywhere inside one line, exactly like v1. Across lines the rule is
  // stricter, because that is where v1 loses data: a quoted section may continue onto the
  // next line only if the quote began its cell, and it must close right before a delimiter
  // or the end of a line, in a record with the header's column count. If any of that fails,
  // the line where the quote opened is quarantined and reading resumes at the very next line.
  // (A stray opening quote that is later answered by a stray closing quote in exactly the
  // right place is indistinguishable from a real multi-line cell; no parser can tell.)
  //
  // feed() takes one physical line. It returns null, or the lines to read again when a
  // multi-line record has just failed.
  feed(text, terminator, no) {
    if (this.error) return null;
    if (this.pending) return this.feedContinuation(text, terminator, no);
    if (text.length === 0) return null;                       // blank line: not a row
    if (!this.headers) {
      if (isBlank(text)) return null;
      this.delimiter = sniffDelimiter(text);
      // a header is always one line, so an open quote simply ends with it
      if (this.scanLine(text, false) === OPEN) this.cells.push(this.cell);
      this.inQuote = false; this.cell = '';
      this.setHeader();
      return null;
    }
    const scanned = this.scanLine(text, false);
    if (scanned === CLOSED) {
      this.record(no, text);
    } else if (scanned === OPEN && this.quoteAtCellStart) {
      this.pending = [{ text, terminator, no }];
      this.cell += terminator;
    } else {
      this.resetScan();
      const detail = 'a quote in the middle of a cell is not closed on this line';
      this.quarantine(no, text, 'unterminated_quote', detail);
    }
    return null;
  }

  /** The next physical line of a record whose quoted cell is still open. */
  feedContinuation(text, terminator, no) {
    this.pending.push({ text, terminator, no });
    const scanned = this.scanLine(text, true);
    if (scanned === OPEN && this.quoteAtCellStart) { this.cell += terminator; return null; }
    if (scanned !== CLOSED || this.columnCount() !== this.width) {
      return this.failPending('the quoted text does not end where a column ends');
    }
    const lines = this.pending;
    this.pending = null;
    let raw = lines[0].text;
    for (let k = 1; k < lines.length; k++) raw += lines[k - 1].terminator + lines[k].text;
    this.record(lines[0].no, raw);
    return null;
  }

  /** Give up on the open multi-line record: its first line is quarantined, the rest is
   *  returned to be read again as lines of their own. */
  failPending(detail) {
    const lines = this.pending;
    this.pending = null;
    this.resetScan();
    this.quarantine(lines[0].no, lines[0].text, 'unterminated_quote', detail);
    return lines.slice(1);
  }

  resetScan() { this.cells.length = 0; this.cell = ''; this.inQuote = false; }

  /** Scan one physical line into this.cells, continuing an open quote when `continued`. */
  scanLine(line, continued) {
    const cells = this.cells, delimiter = this.delimiter, end = line.length;
    let cell = this.cell, inQuote = this.inQuote, spanning = continued;
    let from = 0;                // start of the text not yet copied into `cell`
    let i = 0;
    if (!continued) { cells.length = 0; cell = ''; inQuote = false; }
    while (i < end) {
      if (inQuote) {
        const close = line.indexOf('"', i);
        if (close === -1) break;
        if (line.charCodeAt(close + 1) === QUOTE) {            // "" is a literal quote
          cell += line.slice(from, close + 1);
          from = i = close + 2;
          continue;
        }
        cell += line.slice(from, close);
        from = i = close + 1;
        inQuote = false;
        // a quoted section that spans lines must close right before a delimiter or the line end
        if (spanning && close + 1 < end && line.charCodeAt(close + 1) !== delimiter) return FAIL;
        spanning = false;
        continue;
      }
      const c = line.charCodeAt(i);
      if (c === delimiter) {
        cells.push(from === i ? cell : cell + line.slice(from, i));
        cell = '';
        from = i + 1;
      } else if (c === QUOTE) {
        cell += line.slice(from, i);
        from = i + 1;
        inQuote = true;
        this.quoteAtCellStart = isBlank(cell);
      }
      i++;
    }
    if (inQuote) {
      this.cell = cell + line.slice(from);
      this.inQuote = true;
      return OPEN;
    }
    cells.push(from === end ? cell : cell + line.slice(from));
    this.cell = '';
    this.inQuote = false;
    return CLOSED;
  }

  /** Number of cells, ignoring empty cells beyond the header's width (trailing delimiters). */
  columnCount() {
    const cells = this.cells;
    let count = cells.length;
    while (count > this.width && isBlank(cells[count - 1])) count--;
    return count;
  }

  /** The cells of the line just scanned as the header row. If they do not name a date, a
   *  description and an amount, the next line is tried, for a few lines: exports often put a
   *  title above the header. A file with no such line is refused for what its first line lacks. */
  setHeader() {
    const headers = this.cells.map(header => detach(header.trim()));
    while (headers.length > 1 && headers[headers.length - 1] === '') headers.pop();
    this.linesTriedAsHeader++;
    let map;
    try {
      map = mapColumns(headers);
    } catch (e) {
      this.headerError ??= new Error(`${e.message} The headers in ${this.name} are: ${quoted(headers).join(', ')}.`);
      if (this.linesTriedAsHeader === HEADER_SEARCH_LINES) this.error = this.headerError;
      return;
    }
    this.headers = headers;
    this.width = headers.length;
    this.map = map;
    if (map.debit !== -1 || map.credit !== -1) {
      this.creditDigits = new Float64Array(this.capacity);
      this.creditMeta = new Uint16Array(this.capacity);
    }
    if (map.amount === -1) return;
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
  }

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

  fullYear(twoDigits) { return fullYear(twoDigits, this.pivotYear); }

  dateShape(cell) {
    const shape = this.dateShapeOut;
    const read = readDateCell(cell, shape);
    this.shapePart1 = shape.part1; this.shapePart2 = shape.part2; this.shapePart3 = shape.part3;
    this.shapeFlags = shape.flags;
    return read;
  }

  dayOf(i, dateOrder, shortYearFirst, reject) {
    return dayOfShape(this.datePart1[i], this.datePart2[i], this.datePart3[i], this.rowFlags[i],
      dateOrder, shortYearFirst, this.pivotYear, reject);
  }

  amountShape(cell) {
    const shape = this.amountShapeOut;
    const read = readAmountCell(cell, shape);
    this.shapeDigits = shape.digits; this.shapeMeta = shape.meta;
    return read;
  }

  /** Read one money cell and count what it looked like. */
  moneyCell(cells, role) {
    const read = this.amountShape(cells[this.map[role]]);
    if (read === OK) this.cellsRead[role]++;
    return read;
  }

  /** One complete data record is in this.cells: read it into the candidate columns, or
   *  quarantine it. */
  record(no, raw) {
    const cells = this.cells, map = this.map;
    const found = this.columnCount();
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
    const dateRead = this.dateShape(dateCell);
    const part1 = this.shapePart1, part2 = this.shapePart2, part3 = this.shapePart3;
    let flags = this.shapeFlags;

    // The money. The amount cell where the file has one and it is a number on this row;
    // otherwise the debit and credit cells. Which of the two comes first follows from the
    // header (map.primary), so the same row is read the same way in any slice of the file.
    let amountDigits = 0, amountMeta = 0, creditDigits = 0, creditMeta = 0;
    let amountRead = MISSING, refused = null, bothSides = false;
    if (map.amount !== -1 && map.primary === 'amount') {
      amountRead = this.moneyCell(cells, 'amount');
      amountDigits = this.shapeDigits; amountMeta = this.shapeMeta;
      if (amountRead === BAD) refused = 'amount';
    }
    if (amountRead !== OK && this.creditDigits) {
      const debitRead = map.debit !== -1 ? this.moneyCell(cells, 'debit') : MISSING;
      const debitDigits = this.shapeDigits, debitMeta = this.shapeMeta;
      const creditRead = map.credit !== -1 ? this.moneyCell(cells, 'credit') : MISSING;
      if (debitRead === BAD || creditRead === BAD) {
        if (!refused) refused = debitRead === BAD ? 'debit' : 'credit';
        amountRead = BAD;
      } else if (debitRead === OK || creditRead === OK) {
        amountRead = OK; refused = null;
        flags |= FROM_DEBIT_CREDIT;
        amountDigits = debitRead === OK ? debitDigits : 0; amountMeta = debitRead === OK ? debitMeta : 0;
        if (creditRead === OK) { creditDigits = this.shapeDigits; creditMeta = this.shapeMeta; }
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
    if (map.amounts.length > 1 && !(flags & FROM_DEBIT_CREDIT) && this.amountShape(cells[map.amounts[1]]) === OK
      && (this.shapeDigits !== amountDigits || this.shapeMeta !== amountMeta)) this.otherAmountDiffers++;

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
    const yearIfLast = flags & TWO_DIGIT_YEAR ? this.fullYear(part3) : part3;
    const readsYearLast = isCalendarDay(yearIfLast, part2, part1) || isCalendarDay(yearIfLast, part1, part2);
    let readsYearFirst = false;
    if (flags & SHORT_DATE) {
      this.shortDates++;
      this.shortFirstParts[part1] = 1; this.shortLastParts[part3] = 1;
      readsYearFirst = isCalendarDay(this.fullYear(part1), part2, part3);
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

  // ---- 3. cells ----------------------------------------------------------------------
  // ---- 4. whole-file decisions --------------------------------------------------------
  /** No more text: flush the last line, settle open quotes, and work out what this file's
   *  own rows prove about its format. Throws if there is nothing to read. */
  end() {
    if (this.ended) { if (this.error) throw this.error; return; }
    this.ended = true;
    if (this.heldCR) { this.heldCR = false; this.endLine('', '\r'); }
    if (this.lineParts.length) this.endLine('', '');
    while (this.pending) this.drain(this.failPending('the quote is still open at the end of the file'));
    if (!this.error && !this.headers) {
      this.error = this.headerError ?? new Error(`${this.name} is empty: there is no header row to read.`);
    }
    if (this.error) throw this.error;
    this.descIndex = null; this.typeIndexes = null; this.statusIndex = null; this.cells = null;
    // Replayed lines are quarantined after later ones, so the list may be out of line order.
    const byLine = (a, b) => a.line - b.line;
    if (this.quarantined.some((q, k, list) => k > 0 && q.line < list[k - 1].line)) this.quarantined.sort(byLine);
    this.collectEvidence();
  }

  /** What the rows of this file prove about its dates, decimal mark and signs; what is
   *  assumed where they prove nothing; and where a hint would change how a row is read. */
  collectEvidence() {
    // Date order. A four-digit first part means year-first. Otherwise a first part above 12
    // must be a day and a second part above 12 must be a day, and the majority wins. If no
    // part is above 12, or both sides tie, the rows of this file do not decide.
    // A month written as a word says the same by where it stands: "05 Jan" is day first.
    const yearFirst = this.yearFirstDates > 0 && this.yearFirstDates >= this.otherDates;
    const dayFirstVotes = this.firstPartOver12 + this.namedDayFirst;
    const monthFirstVotes = this.secondPartOver12 + this.namedMonthFirst;
    let dateOrder = null;
    if (yearFirst) dateOrder = 'ymd';
    else if (monthFirstVotes > dayFirstVotes) dateOrder = 'mdy';
    else if (dayFirstVotes > monthFirstVotes) dateOrder = 'dmy';
    let dayMonthRows = 0, shortRows = 0;
    for (let i = 0; i < this.count; i++) {
      // a date with a named month reads the same under every order: it asks for none
      if (!(this.rowFlags[i] & (YEAR_FIRST | NAMED_MONTH))) dayMonthRows++;
      if (this.rowFlags[i] & SHORT_DATE) shortRows++;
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
    const firstParts = distinct(this.shortFirstParts), lastParts = distinct(this.shortLastParts);
    const strayRowsOnly = lastParts < firstParts && this.yearFirstOnly * 2 <= this.shortDates;
    let yearPlace = null;
    if (!yearFirst && shortRows > 0) {
      if (this.yearFirstOnly > this.yearLastOnly && !strayRowsOnly) yearPlace = 'first';
      else if (this.yearLastOnly > this.yearFirstOnly) yearPlace = 'last';
    }
    const looksYearFirst = !yearFirst && firstParts < lastParts;
    // the usual picture of a day/month/year file: not worth a note
    this.yearPlaceIsPlain = lastParts < firstParts;
    const yearPlaceOpen = !yearFirst && shortRows > 0 && yearPlace === null;

    // Number format. Cells that can only be read one way vote ("12,50", "1.234,56", "1,234.5").
    // Without a majority the rows do not decide; the default is then "." unless the only
    // separator-bearing cells are dots followed by three digits ("1.234"): a lone separator
    // before exactly three digits is read as a thousands separator, because an amount column
    // where every value has three decimals is not money.
    let decimal = null;
    if (this.commaIsDecimal > this.dotIsDecimal) decimal = ',';
    else if (this.dotIsDecimal > this.commaIsDecimal) decimal = '.';
    const voted = this.dotIsDecimal + this.commaIsDecimal > 0;
    const ambiguous = this.ambiguousDot + this.ambiguousComma > 0;
    const onlyDotsBeforeThreeDigits = !voted && this.ambiguousDot > this.ambiguousComma;

    this.noteColumns();
    const signRule = this.signEvidence();

    // A file that has not settled where its year stands proves nothing about day and month
    // to anybody else, and "year first" answers the day/month question for itself.
    const provenOrder = yearPlace === 'first' ? 'ymd' : yearPlaceOpen ? null : dateOrder;
    this.evidence = { dateOrder: provenOrder, yearPlace, decimal, signRule };
    this.ownDateOrder = dateOrder;
    this.defaults = {
      dateOrder: yearFirst ? 'ymd' : 'dmy',
      yearPlace: looksYearFirst ? 'first' : 'last',
      decimal: onlyDotsBeforeThreeDigits ? ',' : '.',
      signRule: this.cardAssumedWhy ? CARD : WRITTEN,
    };
    this.why = {
      dateOrder: dayFirstVotes + monthFirstVotes > 0
        ? 'the dates in this file point both ways'
        : 'no date in this file has a day above 12',
      yearPlace: this.yearFirstOnly + this.yearLastOnly > 0
        ? 'the dates in this file point both ways'
        : 'every date in this file is a real date both ways',
      decimal: voted
        ? 'the amounts in this file point both ways'
        : 'no amount in this file shows which mark is the decimal',
    };
    // A hint is only wanted where a row of this file would be read differently under it.
    // Wherever one is wanted the evidence above is null: no file both asks and answers.
    this.needs = {
      dateOrder: dateOrder === null && dayMonthRows > 0,
      yearPlace: yearPlaceOpen,
      decimal: decimal === null && (voted || ambiguous),
      // the words of a column can only be borrowed by a file that has the column; "this is a
      // card statement" only by a file that looks like one (see signEvidence)
      signRule: signRule === null && this.rowsFromAmount > 0 && (this.signWordsName !== '' || this.cardCandidate),
    };
  }

  /** What there is to say about the money columns that were read, in columnNote. */
  noteColumns() {
    const { map, headers } = this;
    const name = column => `"${headers[column]}"`;
    const doubtful = ['amount', 'debit', 'credit']
      .filter(role => this.cellsRefused[role] > this.cellsRead[role]).map(role => name(map[role]));
    if (doubtful.length) {
      this.addNote(`most cells under ${doubtful.join(' and ')} are not amounts: check that the right column `
        + `was read (headers: ${quoted(headers).join(', ')})`);
    }
    for (let i = 0; i < this.count; i++) {
      if (this.rowFlags[i] & FROM_DEBIT_CREDIT) this.rowsFromDebitCredit++; else this.rowsFromAmount++;
    }
    if (this.rowsFromAmount > 0 && this.rowsFromDebitCredit > 0) {
      const sides = [map.debit, map.credit].filter(column => column !== -1).map(name).join(' and ');
      this.addNote(`${this.rowsFromDebitCredit} rows have no number under ${name(map.amount)} and were read from ${sides}`);
    }
    if (this.otherAmountDiffers > 0) {
      this.addNote(`amounts were read from ${name(map.amount)}; ${name(map.amounts[1])} holds other numbers `
        + `on ${this.otherAmountDiffers} rows`);
    }
    if (this.pendingRows > 0) {
      const rows = this.pendingRows === 1 ? '1 row is' : `${this.pendingRows} rows are`;
      this.addNote(`${rows} marked pending under ${name(map.status)} and loaded like the others; `
        + 'a later export may show them again with another date or amount');
    }
    const linesAbove = this.linesTriedAsHeader - 1;
    if (linesAbove > 0) {
      this.addNote(`${linesAbove === 1 ? '1 line' : `${linesAbove} lines`} of text above the header row `
        + `${linesAbove === 1 ? 'was' : 'were'} not read as rows`);
    }
  }

  addNote(text) { this.columnNote = this.columnNote ? `${this.columnNote}; ${text}` : text; }

  /**
   * What this file's own rows prove about its sign rule: WRITTEN, TYPE, CARD, or null when
   * they prove nothing. Also notes the readings that are a choice, in columnNote, and works
   * out what the file may borrow or assume when its rows prove nothing.
   *
   * Rows read from debit and credit cells have their direction already. A debit cell is money
   * out however it is signed ("4.50" and "-4.50" are both seen in real exports); only a debit
   * cell that says CR is refused. A credit cell is read as written: positive is money in, and
   * a minus in it is money out, whether it is a reversed credit or a signed amount column
   * under a header like "Paid In". Neither rule depends on the other rows.
   *
   * Rows read from the amount cell. What can show how they are signed, strongest first:
   *   1. A row that a column calls a debit (DEBIT, DR, a tick under "Debit") or a charge
   *      (Purchase, Sale) and whose amount has a minus: amounts are signed, WRITTEN.
   *   2. A charge without a minus: CARD.
   *   3. A debit without a minus: TYPE. Then DEBIT rows are money out, CREDIT rows money in,
   *      and a row whose type cell says neither, or whose amount has a sign of its own, is
   *      quarantined (wayOf). A debit is money out under every rule, so a file that writes
   *      its debits both with and without a minus (case 1) still loads them all as money out.
   *   4. A payment received by a card ("PAYMENT - THANK YOU", a "Payments and Credits"
   *      category) with a minus: CARD. Without a minus, next to other amounts that have one:
   *      WRITTEN.
   *   5. Credits marked CR, no debit marked DR, and no other amount with a sign: CARD.
   *   6. The headers of a card export that is known to write its charges unsigned: CARD.
   * Each is a fact about rows that are there, never about rows that are missing, so a slice
   * of an export cannot prove the opposite of what the whole export proves.
   *
   * A file that proves nothing may still look like a card statement: every amount unsigned
   * and a few of the rows payments received. That is a likelihood, not a proof: the file is
   * read as one (cardAssumedWhy), says so, lends nothing and yields to any file that proves
   * otherwise. And CARD is borrowed only by a file that could be a card statement
   * (cardCandidate): at most half of its amounts have a minus that no word of the row
   * explains as a payment, a refund or a credit. A current account, where most rows are
   * money out, is therefore not turned upside down by a card export that happens to share
   * its header row.
   */
  signEvidence() {
    const count = this.count, map = this.map, headers = this.headers;
    this.paymentDescriptions = Uint8Array.from(this.descList, description => (isPaymentToCard(description) ? 1 : 0));
    let debitsUnsigned = 0, debitsSigned = 0, creditsSigned = 0;
    // among the rows read from the amount cell
    let withMinus = 0, withoutMinus = 0;
    let debitWordSigned = 0, debitWordUnsigned = 0, chargeSigned = 0, chargeUnsigned = 0;
    let paymentsSigned = 0, paymentsUnsigned = 0, othersSigned = 0, unexplainedMinus = 0;
    let markedCredit = 0, markedDebit = 0, plainSigned = 0, plainUnsigned = 0;
    let debitWordCode = -1, chargeCode = -1;
    for (let i = 0; i < count; i++) {
      const meta = this.amountMeta[i];
      if (this.rowFlags[i] & FROM_DEBIT_CREDIT) {
        const creditIsMinus = (this.creditMeta[i] & NEGATIVE) !== 0;
        if (meta & PRESENT) { if (meta & NEGATIVE) debitsSigned++; else debitsUnsigned++; }
        if (creditIsMinus) creditsSigned++;
        if (meta & PRESENT || creditIsMinus) this.rowsOutFromDebitCredit++;
        continue;
      }
      const minus = (meta & NEGATIVE) !== 0;
      if (minus) withMinus++; else withoutMinus++;
      if (meta & SAYS_CREDIT) markedCredit++;
      else if (meta & SAYS_DEBIT) markedDebit++;
      else if (minus) plainSigned++; else plainUnsigned++;
      const code = this.typeCode ? this.typeCode[i] : -1;
      const sign = code === -1 ? 0 : this.typeSigns[code], card = code === -1 ? 0 : this.typeCards[code];
      if (sign === -1) {
        if (minus) debitWordSigned++; else debitWordUnsigned++;
        debitWordCode = code;
      } else if (sign === 0 && card === CHARGE) {
        if (minus) chargeSigned++; else chargeUnsigned++;
        chargeCode = code;
      }
      if (card === PAYMENT_TO_CARD || this.paymentDescriptions[this.descCode[i]] === 1) {
        if (minus) paymentsSigned++; else paymentsUnsigned++;
      } else if (minus) {
        othersSigned++;
        if (sign !== 1 && card !== PAID_BACK) unexplainedMinus++;
      }
    }
    if (debitsSigned > 0 && debitsUnsigned > 0) {
      this.addNote(`"${headers[map.debit]}" holds amounts with and without a minus sign; `
        + 'all were read as money out');
    }
    if (creditsSigned > 0) {
      // A credit column on its own that holds minus signs is a signed amount column.
      if (map.debit === -1 && map.amount === -1) this.creditIsSigned = true;
      else this.addNote(`"${headers[map.credit]}" holds amounts with a minus sign; they were read as money out`);
    }
    if (debitWordUnsigned > 0 && debitWordSigned > 0) {
      this.addNote(`"${headers[this.typeColumns[debitWordCode]]}" says debit on rows with and without a minus sign; `
        + 'all were read as money out');
    }
    this.cardCandidate = this.rowsFromAmount > 0 && unexplainedMinus * 2 <= this.rowsFromAmount;

    if (debitWordSigned > 0 || chargeSigned > 0) return WRITTEN;
    if (chargeUnsigned > 0) {
      this.cardWhy = `"${headers[this.typeColumns[chargeCode]]}" says "${this.typeTexts[chargeCode]}" `
        + 'on amounts without a minus sign';
      return CARD;
    }
    if (debitWordUnsigned > 0) return TYPE;
    if (paymentsSigned > 0 && paymentsUnsigned === 0) {
      this.cardWhy = 'payments to the card are written with a minus sign';
      return CARD;
    }
    if (paymentsUnsigned > 0 && paymentsSigned === 0 && othersSigned > 0) return WRITTEN;
    if (markedCredit > 0 && markedDebit === 0 && plainUnsigned > 0 && plainSigned === 0) {
      this.cardWhy = 'credits are marked CR and no other amount has a sign';
      return CARD;
    }
    if (map.card && this.rowsFromAmount > 0) {
      this.cardWhy = `the headers are those of ${/^[AEIOU]/.test(map.card) ? 'an' : 'a'} ${map.card} export`;
      return CARD;
    }
    if (withMinus === 0 && paymentsUnsigned > 0 && paymentsUnsigned * 2 < withoutMinus) {
      this.cardAssumedWhy = `no amount has a minus sign and ${paymentsUnsigned} of the ${withoutMinus} rows `
        + `${paymentsUnsigned === 1 ? 'is a payment' : 'are payments'} to the card`;
    }
    return null;
  }

  /**
   * Which way candidate row i goes under a sign rule, for a row read from the amount cell:
   * OUT or IN whatever its own sign, AS_WRITTEN, NEGATED, or refused (NO_WORD, TWO_SIGNS).
   * A column that calls the row a debit makes it money out under every rule.
   */
  wayOf(i, signRule) {
    const meta = this.amountMeta[i];
    const code = this.typeCode ? this.typeCode[i] : -1;
    const sign = code === -1 ? 0 : this.typeSigns[code];
    if (signRule === WRITTEN) return sign === -1 ? OUT : AS_WRITTEN;
    if (signRule === TYPE) {
      if (sign === 0) return NO_WORD;
      return meta & NEGATIVE ? TWO_SIGNS : sign;
    }
    // A card statement. What the row says in letters or words comes first: CR or DR in the
    // cell, debit or credit in a column, purchase or payment, a payment by its description.
    // Every other amount is a charge when it has no minus and a credit when it has one.
    if (meta & SAYS_CREDIT) return IN;
    if (meta & SAYS_DEBIT) return OUT;
    if (sign !== 0) return sign;
    const card = code === -1 ? 0 : this.typeCards[code];
    if (card === CHARGE) return OUT;
    if (card !== 0 || this.paymentDescriptions[this.descCode[i]] === 1) return IN;
    return NEGATED;
  }

  /** How many candidate rows are money out under a sign rule (counted once per rule). */
  rowsOutUnder(signRule) {
    let rowsOut = this.rowsOut[signRule];
    if (rowsOut !== undefined) return rowsOut;
    rowsOut = this.rowsOutFromDebitCredit;
    for (let i = 0; i < this.count; i++) {
      if (this.rowFlags[i] & FROM_DEBIT_CREDIT) continue;
      const way = this.wayOf(i, signRule);
      const minus = (this.amountMeta[i] & NEGATIVE) !== 0;
      if (way === OUT || (way === AS_WRITTEN && minus) || (way === NEGATED && !minus)) rowsOut++;
    }
    return this.rowsOut[signRule] = rowsOut;
  }

  /**
   * How this file is read under `hints`: { dateOrder, shortYearFirst, decimal, signRule,
   * notes }. dateOrder is 'ymd', 'dmy' or 'mdy'; shortYearFirst says that 'ymd' also covers
   * dates with a two-digit year ("26/01/05"). The file's own evidence comes first, then the
   * hint, then the default; `notes` says in words what was borrowed or assumed. Cheap (no
   * row is touched), so a caller can ask whether new hints would change anything before
   * paying for resolve().
   */
  reading(hints) {
    this.end();
    const { evidence, defaults, needs, why } = this;
    const notes = [];
    const disagree = ', and the other imported files disagree with each other';

    let yearPlace = evidence.yearPlace ?? defaults.yearPlace;
    if (needs.yearPlace) {
      const hinted = hints?.yearPlace === 'first' || hints?.yearPlace === 'last';
      if (hinted) yearPlace = hints.yearPlace;
      const words = yearPlace === 'first' ? 'year-month-day' : 'with the year last';
      if (hinted) {
        notes.push(`two-digit dates read ${words} as in ${hints.yearPlaceFrom || 'another file'}: ${why.yearPlace}`);
      } else if (yearPlace === 'first' || !this.yearPlaceIsPlain || hints?.yearPlaceConflict) {
        notes.push(`two-digit dates assumed ${words}: ${why.yearPlace}`
          + `${hints?.yearPlaceConflict ? ', and the other files with these headers disagree with each other' : ''}`);
      }
    }
    const shortYearFirst = yearPlace === 'first';

    let dateOrder = shortYearFirst ? 'ymd' : this.ownDateOrder ?? defaults.dateOrder;
    if (needs.dateOrder && !shortYearFirst) {
      const hinted = hints?.dateOrder === 'dmy' || hints?.dateOrder === 'mdy';
      if (hinted) dateOrder = hints.dateOrder;
      const words = ORDER_WORDS[dateOrder];
      notes.push(hinted
        ? `date order ${words} taken from ${hints.dateOrderFrom || 'another file'}: ${why.dateOrder}`
        : `date order assumed ${words}: ${why.dateOrder}${hints?.dateOrderConflict ? disagree : ''}`);
    }
    const span = this.shortYearSpan(shortYearFirst);
    if (span) notes.push(`the two-digit years of this file run from ${span[0]} to ${span[1]}: check the date order`);

    let decimal = evidence.decimal ?? defaults.decimal;
    if (needs.decimal) {
      const hinted = hints?.decimal === '.' || hints?.decimal === ',';
      if (hinted) decimal = hints.decimal;
      const example = decimal === '.' ? '"1,234" read as 1234' : '"1.234" read as 1234';
      notes.push(hinted
        ? `decimal mark "${decimal}" taken from ${hints.decimalFrom || 'another file'} (${example}): ${why.decimal}`
        : `decimal mark assumed "${decimal}" (${example}): ${why.decimal}${hints?.decimalConflict ? disagree : ''}`);
    }

    let signRule = evidence.signRule ?? defaults.signRule;
    const asCard = 'read as a card statement: an amount without a minus sign is money out';
    if (needs.signRule) {
      // a hint counts only if this file can follow it: see signEvidence
      const hint = hints?.signRule;
      const hinted = hint === WRITTEN || (hint === TYPE && this.signWordsName !== '')
        || (hint === CARD && this.cardCandidate);
      const lender = hints?.signRuleFrom || 'another file';
      if (hinted) signRule = hint;
      if (hinted && hint === TYPE) {
        notes.push(`amounts take their sign from ${this.signWordsName} as in ${lender}: no row of this file says debit`);
      } else if (hinted && hint === CARD) {
        notes.push(`${asCard}, as in ${lender}`);
      } else if (signRule === CARD) {
        notes.push(`assumed to be a card statement, so an amount without a minus sign was read as money out: `
          + `${this.cardAssumedWhy}${hints?.signRuleConflict ? disagree : ''}`);
      } else if (!hinted && hints?.signRuleConflict) {
        notes.push('amounts read as written: the other files with these headers disagree on '
          + (this.signWordsName !== '' ? `whether ${this.signWordsName} gives the sign` : 'how amounts are signed'));
      }
    } else if (signRule === CARD) {
      notes.push(`${asCard} (${this.cardWhy})`);
    }

    if (this.columnNote) notes.push(this.columnNote);
    // A card statement that could not be recognised as one loads its charges as income. The
    // file cannot say so itself, but it shows: no money out at all, or hardly any.
    if (signRule !== CARD && this.count >= ROWS_BEFORE_NO_SPEND_NOTE) {
      const rowsOut = this.rowsOutUnder(signRule);
      const ifCard = 'if it is a card statement that writes charges without a minus sign, they are counted as income here';
      if (rowsOut === 0) notes.push(`no row of this file was read as money out: ${ifCard}`);
      else if (signRule === WRITTEN && rowsOut * ROWS_BEFORE_FEW_SPEND_NOTE <= this.count) {
        notes.push(`only ${rowsOut} of the ${this.count} rows of this file ${rowsOut === 1 ? 'was' : 'were'} `
          + `read as money out: ${ifCard}`);
      }
    }
    return { dateOrder, shortYearFirst, decimal, signRule, notes };
  }

  /** [first, last] year of the file's two-digit years under a reading, if they cover more
   *  than SHORT_YEAR_SPAN years, which no single statement does; otherwise null. */
  shortYearSpan(shortYearFirst) {
    const seen = shortYearFirst ? this.shortFirstParts : this.shortLastParts;
    let first = Infinity, last = -Infinity;
    for (let twoDigits = 0; twoDigits < 100; twoDigits++) {
      const year = seen[twoDigits] ? this.fullYear(twoDigits) : 0;
      if (year === 0) continue;
      if (year < first) first = year;
      if (year > last) last = year;
    }
    return last - first > SHORT_YEAR_SPAN ? [first, last] : null;
  }

  /**
   * The FileResult under this file's own evidence, falling back to `hints` and then to the
   * defaults (see reading). Reads only the stored shapes, so it can be called again with
   * other hints. hints: { dateOrder: 'dmy'|'mdy', yearPlace: 'first'|'last',
   * decimal: '.'|',', signRule: 'written'|'type'|'card', and for the notes dateOrderFrom /
   * yearPlaceFrom / decimalFrom / signRuleFrom (who the hint came from) and dateOrderConflict /
   * yearPlaceConflict / decimalConflict / signRuleConflict (other files disagree) }.
   */
  resolve(hints) {
    const { dateOrder, shortYearFirst, decimal, signRule, notes } = this.reading(hints);
    const decimalKind = decimal === '.' ? LAST_IS_DOT : LAST_IS_COMMA;
    const count = this.count;
    const day = new Int32Array(count), cents = new Float64Array(count);
    const desc = new Uint32Array(count), line = new Uint32Array(count);
    // the file's dictionary holds only descriptions of accepted rows, in first-seen order
    const newCode = new Int32Array(this.descList.length).fill(-1), dict = [];
    const rejected = [];
    let i = 0, n = 0;
    const reject = (reason, detail) => {
      rejected.push({ line: this.rowLine[i], raw: detach(this.rawLines[i]), reason, detail });
    };
    for (; i < count; i++) {
      const dayNumber = this.dayOf(i, dateOrder, shortYearFirst, reject);
      if (dayNumber === NO_DAY) continue;
      const amount = this.centsOf(i, decimalKind, decimal, signRule, reject);
      if (Number.isNaN(amount)) continue;                     // rejected
      let code = newCode[this.descCode[i]];
      if (code === -1) {
        code = newCode[this.descCode[i]] = dict.length;
        dict.push(this.descList[this.descCode[i]]);
      }
      day[n] = dayNumber; cents[n] = amount; desc[n] = code; line[n] = this.rowLine[i];
      n++;
    }
    let quarantined = this.quarantined;
    if (rejected.length) quarantined = quarantined.concat(rejected).sort((a, b) => a.line - b.line);

    let layout = 'amount';
    if (signRule === TYPE) layout = 'amount-type';
    else if (this.map.amount === -1 ? !this.creditIsSigned : this.rowsFromDebitCredit > this.rowsFromAmount) {
      layout = 'debit-credit';
    }
    const fit = column => (n === count ? column : column.slice(0, n));
    return {
      name: this.name,
      bytes: this.size,
      rowsRead: n + quarantined.length,
      format: {
        delimiter: String.fromCharCode(this.delimiter), dateOrder, decimal, layout,
        headers: this.headers,
        dateOrderDecided: this.evidence.dateOrder !== null,
        decimalDecided: this.evidence.decimal !== null,
        notes,
      },
      n,
      day: fit(day),
      cents: fit(cents),
      desc: fit(desc),
      dict,
      line: fit(line),
      quarantined,
    };
  }

  /** Integer cents of candidate row i (negative = money out), or NaN after rejecting it. */
  centsOf(i, decimalKind, decimal, signRule, reject) {
    const fromDebitCredit = (this.rowFlags[i] & FROM_DEBIT_CREDIT) !== 0;
    const meta = this.amountMeta[i];
    let amount = centsOfShape(this.amountDigits[i], meta, decimalKind);
    const credit = fromDebitCredit ? centsOfShape(this.creditDigits[i], this.creditMeta[i], decimalKind) : 0;
    if (Number.isNaN(amount) || Number.isNaN(credit)) {
      reject('bad_amount', `the separators do not fit this file's number format (decimal mark "${decimal}")`);
      return NaN;
    }
    if (Math.abs(amount) > MAX_CENTS || Math.abs(credit) > MAX_CENTS) {
      reject('bad_amount', TOO_LARGE);
      return NaN;
    }
    if (fromDebitCredit) {
      // the debit cell is money out however it is signed, the credit cell is read as written
      // (see signEvidence)
      if (meta & SAYS_CREDIT) {
        reject('bad_amount', `the cell under "${this.headers[this.map.debit]}" says CR, against its own column`);
        return NaN;
      }
      amount = credit - Math.abs(amount);
    } else if (signRule !== WRITTEN || this.typeCode) {
      const way = this.wayOf(i, signRule);
      if (way === OUT) amount = -Math.abs(amount);
      else if (way === IN) amount = Math.abs(amount);
      else if (way === NEGATED) amount = -amount;
      else if (way === NO_WORD) {
        reject('bad_amount', `the amounts in this file take their sign from ${this.signWordsName}, `
          + `and "${this.typeTexts[this.typeCode[i]]}" does not say money in or money out`);
        return NaN;
      } else if (way === TWO_SIGNS) {
        reject('bad_amount', `the amount has a minus sign although ${this.signWordsName} already says `
          + 'which way the money went');
        return NaN;
      }
    }
    if (amount === 0) {                                       // a debit and a credit that cancel
      reject('zero_amount', '');
      return NaN;
    }
    return amount;
  }

  /** What the engine keeps of a scanned file. The row shapes and raw lines stay alive behind
   *  resolve(), so holding a ParsedFile costs two to three times the file's text in memory. */
  parsed() {
    this.end();
    return {
      name: this.name, bytes: this.size, headers: this.headers,
      evidence: this.evidence, needs: this.needs,
      reading: hints => this.reading(hints),
      resolve: hints => this.resolve(hints),
    };
  }
}

/** The delimiter of a header line: v1's choice among comma, semicolon and tab, or a pipe when
 *  the line has pipes and no comma to split on. */
function sniffDelimiter(line) {
  const delimiter = detectDelimiter(line);
  const pipes = delimiter === ',' && line.indexOf(',') === -1 && line.indexOf('|') !== -1;
  return (pipes ? '|' : delimiter).charCodeAt(0);
}

/**
 * Streaming form: push the text in pieces of any size, then finish() → FileResult, or
 * end() → ParsedFile if the format may have to be settled later (see scanFile).
 * push never throws; a header that cannot be mapped (or an empty file) throws in finish()/end().
 * `hints` are described at parseFile.
 */
export function createFileParser(name, hints) {
  const parser = new FileParser(name, hints);
  return {
    push: chunk => parser.push(chunk),
    end: () => parser.parsed(),
    finish: () => parser.resolve(hints),
  };
}

/**
 * Read one CSV file without committing to a format → ParsedFile:
 *   { name, bytes, headers,
 *     evidence: { dateOrder: 'ymd'|'dmy'|'mdy'|null, yearPlace: 'first'|'last'|null,
 *                 decimal: '.'|','|null,
 *                 signRule: 'written'|'type'|'card'|null }    what this file's rows prove,
 *     needs:    { dateOrder, yearPlace, decimal, signRule }   true where a hint would change
 *                                                             how a row of this file is read,
 *     reading(hints?) → { dateOrder, shortYearFirst, decimal, signRule, notes }
 *                                                             how it would be read,
 *     resolve(hints?) → FileResult }
 * reading and resolve may be called any number of times. options: { currentYear } for
 * two-digit years.
 */
export function scanFile(name, text, options) {
  const parser = new FileParser(name, options);
  parser.push(text);
  return parser.parsed();
}

/**
 * Parse one CSV file held in memory → FileResult:
 *   { name, bytes, rowsRead, n,
 *     format: { delimiter, dateOrder: 'ymd'|'dmy'|'mdy', decimal: '.'|',',
 *               layout: 'amount'|'debit-credit'|'amount-type', headers,
 *               dateOrderDecided, decimalDecided,   true = proven by this file's own rows
 *               notes: string[] },                  what was assumed or borrowed, in words
 *     day: Int32Array(n)     days since 1970-01-01 UTC,
 *     cents: Float64Array(n) integer cents, negative = money out, |cents| <= MAX_CENTS,
 *     desc: Uint32Array(n)   code into dict,   dict: string[] (trimmed, first-seen order),
 *     line: Uint32Array(n)   1-based line of the source text where the row starts,
 *     quarantined: [{ line, raw, reason, detail }]   reason is a key of REASONS }
 * Accepted rows are in source order. rowsRead counts data rows (not the header, not blank
 * lines) and always equals n + quarantined.length. An empty description is accepted as ''
 * (it is still money that moved; v1 keeps such rows too).
 *
 * hints: { dateOrder: 'dmy'|'mdy', decimal: '.'|',', signRule: 'written'|'type'|'card' } say how to read
 * what the file leaves open, and are ignored wherever its own rows decide; { currentYear }
 * sets the pivot for two-digit years (yy is read as the latest year ending in yy that is not
 * after next year). Without hints an undecided file is read day/month/year with "1,234" as a
 * thousand and its amounts as written, and format.notes names the assumptions about dates
 * and decimals.
 */
export function parseFile(name, text, hints) {
  const parser = new FileParser(name, hints);
  parser.push(text);
  return parser.resolve(hints);
}
