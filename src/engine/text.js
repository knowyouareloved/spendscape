// Character codes and the few text helpers that the readers of a CSV file share
// (csv-scanner.js, date-cell.js, amount-cell.js, file-scan.js).

export const QUOTE = 34, DOT = 46, COMMA = 44, MINUS = 45, PLUS = 43, SPACE = 32, TAB = 9;
export const LF = 10, CR = 13, BOM = 0xfeff, NBSP = 0xa0, NNBSP = 0x202f, APOSTROPHE = 39;
export const OPEN_PAREN = 40, CLOSE_PAREN = 41, SLASH = 47, DIGIT_0 = 48, DIGIT_9 = 57;

// What reading one cell can end in: a value, an empty cell, or text that is not a value.
export const OK = 0, MISSING = 1, BAD = 2;

export const isBlank = text => text.length === 0 || text.trim() === '';
export const allBlank = cells => cells.every(isBlank);
export const isDigit = code => code >= DIGIT_0 && code <= DIGIT_9;
/** The spaces that stand inside or around a number: space, tab, and the two no-break spaces
 *  that group thousands in European exports. */
export const isSpace = code => code === SPACE || code === TAB || code === NBSP || code === NNBSP;

export const pad2 = value => String(value).padStart(2, '0');
/** ['a', 'b'] → ['"a"', '"b"'], for naming headers in a message. */
export const quoted = names => names.map(name => `"${name}"`);

/** A copy of a string that shares no memory with it. A slice of a long string keeps the
 *  whole string alive in V8, so anything cut from a file's text and kept is copied first. */
export const detach = text => text.split('').join('');
