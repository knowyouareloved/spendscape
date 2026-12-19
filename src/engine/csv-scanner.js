// The CSV state machine: text in chunks → physical lines → records of cells.
//
// It knows nothing about dates or money. What it finds goes to a sink with three methods:
//   header(cells) → the number of columns if the cells are the file's header row,
//                   NOT_A_HEADER to be offered the next line, REFUSED to stop reading
//   record(cells, columnCount, lineNumber, rawText)   one complete data record
//   broken(lineNumber, rawText, detail)               a line whose quotes cannot be closed
// `cells` is one array reused for every record: a sink keeps what it needs, not the array.
//
// Lines end at \n, \r\n or a lone \r, and the result never depends on where the text was cut
// into chunks. Quotes toggle anywhere inside one line, exactly like v1. Across lines the rule
// is stricter, because that is where v1 loses data: a quoted section may continue onto the
// next line only if the quote began its cell, and it must close right before a delimiter or
// the end of a line, in a record with the header's column count. If any of that fails, the
// line where the quote opened is reported as broken and reading resumes at the very next
// line. (A stray opening quote that is later answered by a stray closing quote in exactly the
// right place is indistinguishable from a real multi-line cell; no parser can tell.)
//
// Only the delimiter sniffing is shared with v1.
import { detectDelimiter } from '../csv.js';
import { QUOTE, COMMA, LF, CR, BOM, isBlank } from './text.js';

/** What a sink's header() may answer instead of a column count. */
export const NOT_A_HEADER = 0, REFUSED = -1;
// What scanning one physical line can end in.
const CLOSED = 0, OPEN = 1, FAIL = 2;

/** The delimiter of a header line: v1's choice among comma, semicolon and tab, or a pipe when
 *  the line has pipes and no comma to split on. */
function sniffDelimiter(line) {
  const delimiter = detectDelimiter(line);
  const pipes = delimiter === ',' && line.indexOf(',') === -1 && line.indexOf('|') !== -1;
  return (pipes ? '|' : delimiter).charCodeAt(0);
}

export class RecordScanner {
  constructor(sink) {
    this.sink = sink;
    this.stopped = false;        // the sink refused the file: the rest of the text is ignored
    this.width = 0;              // number of header cells; 0 until the sink accepts a header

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
  }

  // ---- physical lines
  // Lines end at \n, \r\n or a lone \r. A \r at the very end of a chunk is held back so the
  // result cannot depend on where the text was split.
  push(chunk) {
    if (!chunk) return;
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

  // ---- records (the rule for quotes is in the header comment)
  // feed() takes one physical line. It returns null, or the lines to read again when a
  // multi-line record has just failed.
  feed(text, terminator, no) {
    if (this.stopped) return null;
    if (this.pending) return this.feedContinuation(text, terminator, no);
    if (text.length === 0) return null;                       // blank line: not a row
    if (this.width === 0) {
      if (isBlank(text)) return null;
      this.delimiter = sniffDelimiter(text);
      // a header is always one line, so an open quote simply ends with it
      if (this.scanLine(text, false) === OPEN) this.cells.push(this.cell);
      this.inQuote = false; this.cell = '';
      const width = this.sink.header(this.cells);
      if (width > 0) this.width = width; else if (width === REFUSED) this.stopped = true;
      return null;
    }
    const scanned = this.scanLine(text, false);
    if (scanned === CLOSED) {
      this.sink.record(this.cells, this.columnCount(), no, text);
    } else if (scanned === OPEN && this.quoteAtCellStart) {
      this.pending = [{ text, terminator, no }];
      this.cell += terminator;
    } else {
      this.resetScan();
      const detail = 'a quote in the middle of a cell is not closed on this line';
      this.sink.broken(no, text, detail);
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
    this.sink.record(this.cells, this.columnCount(), lines[0].no, raw);
    return null;
  }

  /** Give up on the open multi-line record: its first line is quarantined, the rest is
   *  returned to be read again as lines of their own. */
  failPending(detail) {
    const lines = this.pending;
    this.pending = null;
    this.resetScan();
    this.sink.broken(lines[0].no, lines[0].text, detail);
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

  /** No more text: end the last line and give up on a quote that is still open. */
  finish() {
    if (this.heldCR) { this.heldCR = false; this.endLine('', '\r'); }
    if (this.lineParts.length) this.endLine('', '');
    while (this.pending) this.drain(this.failPending('the quote is still open at the end of the file'));
  }
}
