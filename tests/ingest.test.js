// Ingest suite: parseFile / createFileParser (src/engine/ingest.js).
// Part 1 pins parity with v1's loadTransactions on clean input. Part 2 names every place
// where the new parser deliberately disagrees with v1 and shows both answers side by side.
// Part 3 covers the things v1 has no notion of: line numbers, quarantine, chunked input.
// Part 4 covers what a single file cannot decide (date order, decimal mark) and how a hint
// settles it; part 5 the engine's own header mapping; part 6 signs, limits and two-digit years.
import { test, eq, ok, throws } from './harness.js';
import { parseFile, createFileParser, scanFile, REASONS, MAX_CENTS } from '../src/engine/ingest.js';
import { daysFromCivil } from '../src/engine/calendar.js';
import { mapColumns } from '../src/engine/columns.js';
import { loadTransactions, toCSV } from '../src/csv.js';
import { generateSampleCSV } from '../src/sample.js';

// ---- helpers ----
const isoOfDay = d => new Date(d * 86_400_000).toISOString().slice(0, 10);
/** Accepted rows as v1-shaped objects, in source order. */
const rowsOf = r => Array.from({ length: r.n }, (_, i) => ({ date: isoOfDay(r.day[i]), description: r.dict[r.desc[i]], amount: r.cents[i] / 100 }));
const keyOf = t => `${t.date}|${t.description}|${Math.round(t.amount * 100)}`;
const multiset = rows => rows.map(keyOf).sort();
const v1 = text => loadTransactions(text);
const v1Error = text => { try { loadTransactions(text); return null; } catch (e) { return e.message; } };
const reasons = r => r.quarantined.map(q => `${q.line}:${q.reason}`);
/** A FileResult with typed arrays turned into plain arrays, so eq() can compare two of them. */
const plain = r => ({ ...r, day: [...r.day], cents: [...r.cents], desc: [...r.desc], line: [...r.line] });
const sameAsV1 = (text, label) => {
  const r = parseFile(label, text);
  eq(multiset(rowsOf(r)), multiset(v1(text)), `${label}: accepted rows differ from loadTransactions;`);
  eq(r.quarantined, [], `${label}: clean input must not quarantine anything;`);
  eq(r.rowsRead, r.n, `${label}: rowsRead;`);
  return r;
};
function mulberry32(seed) {
  return () => {
    seed |= 0; seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
/** Feed `text` to the chunked parser, cut at the given positions. */
const parseInChunks = (name, text, cuts, hints) => {
  const p = createFileParser(name, hints);
  let from = 0;
  for (const cut of [...cuts].sort((a, b) => a - b)) { p.push(text.slice(from, cut)); from = cut; }
  p.push(text.slice(from));
  return p.finish();
};

const README_FORMATS = [
  'Date,Description,Amount\n2026-03-01,MERCADONA MADRID,-42.10',
  'Fecha;Concepto;Importe\n01/03/2026;NOMINA ACME SL;2.650,00',
  'Transaction Date,Payee,Debit,Credit\n03/15/2026,Starbucks,4.50,',
];
// One file with one of everything that should be quarantined, plus legal oddities that should not.
const DIRTY = [
  'Date,Description,Amount',                        // 1
  '2026-01-01,"SHOP, WITH COMMA",-10.00',           // 2  ok
  '2026-01-02,BAR "EL RINCON,-10.00',               // 3  unterminated_quote (mid-cell)
  '2026-01-03,SHOP 3,-10.00',                       // 4  ok
  '2026-01-04,"OPENS AND NEVER CLOSES,-10.00',      // 5  unterminated_quote (at cell start)
  '2026-01-05,SHOP 5,-10.00',                       // 6  ok
  '2026-01-06,"two',                                // 7  ok: a legal two-line cell
  'lines",-5.00',                                   // 8  (second line of the record above)
  '',                                               // 9  blank line: not a row
  '2026-02-31,NO SUCH DAY,-1.00',                   // 10 impossible_date
  '2026-13-01,NO SUCH MONTH,-1.00',                 // 11 impossible_date
  '2026-01-07,ZERO,0.00',                           // 12 zero_amount
  '2026-01-08,WORDS,abc',                           // 13 bad_amount
  '2026-01-09,TOO, MANY,-3.00',                     // 14 column_count
  '2026-01-10,TOO FEW',                             // 15 column_count
  ',NO DATE,-3.00',                                 // 16 missing_date
  'pending,NOT A DATE,-3.00',                       // 17 bad_date
  '2026-01-11,NO AMOUNT,',                          // 18 missing_amount
  ',,',                                             // 19 all cells empty: a blank line
  '2026-01-12,"say ""hi""",7.25',                   // 20 ok
].join('\n');
const DIRTY_REASONS = ['3:unterminated_quote', '5:unterminated_quote', '10:impossible_date', '11:impossible_date', '12:zero_amount',
  '13:bad_amount', '14:column_count', '15:column_count', '16:missing_date', '17:bad_date', '18:missing_amount'];

// ---- 1. parity with v1 on clean input ----
test('parity: 32 seeds of the sample generator load exactly like loadTransactions', () => {
  for (let seed = 1; seed <= 32; seed++) {
    const text = generateSampleCSV({ seed, months: 3 + (seed % 12) });
    const r = sameAsV1(text, `seed ${seed}`);
    ok(r.n > 50, `seed ${seed}: only ${r.n} rows`);
  }
  sameAsV1(generateSampleCSV(), 'default sample');
});
test('parity: the three formats shown in the README', () => {
  const [iso, spanish, debitCredit] = README_FORMATS.map((text, i) => sameAsV1(text, `README format ${i + 1}`));
  // each of the three decides its own decimal mark; the one-row Spanish file cannot show its
  // date order (1 March or 3 January?), so that is read by the default and said out loud
  const decided = { dateOrderDecided: true, decimalDecided: true, notes: [] };
  eq(iso.format, { delimiter: ',', dateOrder: 'ymd', decimal: '.', layout: 'amount', headers: ['Date', 'Description', 'Amount'], ...decided });
  eq(spanish.format, { delimiter: ';', dateOrder: 'dmy', decimal: ',', layout: 'amount', headers: ['Fecha', 'Concepto', 'Importe'],
    dateOrderDecided: false, decimalDecided: true, notes: ['date order assumed day/month/year: no date in this file has a day above 12'] });
  eq(debitCredit.format, { delimiter: ',', dateOrder: 'mdy', decimal: '.', layout: 'debit-credit', headers: ['Transaction Date', 'Payee', 'Debit', 'Credit'], ...decided });
  eq(rowsOf(spanish), [{ date: '2026-03-01', description: 'NOMINA ACME SL', amount: 2650 }]);
  eq(rowsOf(debitCredit), [{ date: '2026-03-15', description: 'Starbucks', amount: -4.5 }]);
});
test('parity: the CSV inputs used by the v1 suite (tests/tests.js)', () => {
  sameAsV1('Date,Details,Debit,Credit\n2026-01-02,Coffee,3.50,\n2026-01-01,Salary,,2000', 'debit/credit');
  sameAsV1('Fecha;Concepto;Importe\n01/02/2026;Mercadona;-12,50', 'semicolon');
  // the quoting case from the parseCSV test, under a header that maps
  sameAsV1('Date,Description,Amount\r\n2026-01-01,"x, y","1,234.56"\r\n2026-01-02,"say ""hi""",-2\r\n', 'quotes + CRLF');
  // whatever toCSV writes must read back
  const rows = [{ date: '2026-01-01', description: 'x,y', amount: -3.5 }, { date: '2026-01-02', description: 'he said "hi"', amount: 12 }];
  eq(rowsOf(sameAsV1(toCSV(rows, ['date', 'description', 'amount']), 'toCSV round trip')), rows);
});
test('parity: amount notations v1 documents (US, EU, parentheses, trailing minus, currency)', () => {
  const cells = ['1,234.56', '-12.00', '(40.00)', '15.00-', '€ 9.99', '9.99 EUR', '+7', '$-3.10', '-0.5', '.75', "1'234.50", '1,234,567.89'];
  const text = ['Date;Description;Amount', ...cells.map((c, i) => `2026-01-${String(i + 1).padStart(2, '0')};row ${i};${c}`)].join('\n');
  eq(rowsOf(sameAsV1(text, 'US cells')).map(t => t.amount), [1234.56, -12, -40, -15, 9.99, 9.99, 7, -3.1, -0.5, 0.75, 1234.5, 1234567.89]);
  const eu = ['1.234,56', '-12,5', '(40,00)', '15,00-', '9,99 €', '1 234,56', '1.234.567,89'];
  const euText = ['Fecha;Concepto;Importe', ...eu.map((c, i) => `${String(i + 1).padStart(2, '0')}/01/2026;row ${i};${c}`)].join('\n');
  eq(rowsOf(sameAsV1(euText, 'EU cells')).map(t => t.amount), [1234.56, -12.5, -40, -15, 9.99, 1234.56, 1234567.89]);
});
test('parity: the header mapping error still talks about the date column, and names the headers found', () => {
  ok(/date column/i.test(v1Error('foo,bar\n1,2')), 'v1 message');
  throws(() => parseFile('odd.csv', 'foo,bar\n1,2'), /date column.*odd\.csv.*"foo", "bar"/i);
  throws(() => parseFile('x.csv', 'Date,Amount\n2026-01-01,5'), /description column.*"Date", "Amount"/i);
  throws(() => parseFile('x.csv', 'Date,Description\n2026-01-01,a'), /amount column/i);
  throws(() => parseFile('nothing.csv', ' \n\n'), /nothing\.csv is empty/);
});

// ---- 2. deliberate divergences from v1: each test shows v1's answer, then ours ----
test('divergence: impossible dates (31/02, month 13) are quarantined; v1 loads 31 February', () => {
  const text = 'Fecha;Concepto;Importe\n31/02/2026;ALQUILER;-950,00\n15/13/2026;LUZ;-60,00\n01/03/2026;GYM;-29,99';
  // v1: 31 February is accepted as a date string (and later lands on 3 March); month 13 vanishes
  eq(v1(text), [{ date: '2026-02-31', description: 'ALQUILER', amount: -950 }, { date: '2026-03-01', description: 'GYM', amount: -29.99 }]);
  const r = parseFile('f.csv', text);
  eq(rowsOf(r), [{ date: '2026-03-01', description: 'GYM', amount: -29.99 }]);
  eq(reasons(r), ['2:impossible_date', '3:impossible_date']);
  eq(r.quarantined[0].detail, '2026-02 has 28 days, not 31');
  eq(r.quarantined[0].raw, '31/02/2026;ALQUILER;-950,00');
  // 29 February exists only in leap years
  eq(reasons(parseFile('leap.csv', 'Date,Description,Amount\n2024-02-29,a,-1\n2026-02-29,b,-1\n2100-02-29,c,-1')), ['3:impossible_date', '4:impossible_date']);
});
test('divergence: "1,234" and "12,500" are thousands when the column has no decimals; v1 reads them 1000x low', () => {
  // a yen statement: no cell has a decimal part, so a comma followed by three digits is a thousands separator
  const text = 'Date,Description,Amount\n2026-04-25,"SALARY","320,000"\n2026-04-26,"KONBINI","-1,234"\n2026-04-27,"RENT","-12,500"\n2026-04-28,"TRAIN",-980';
  eq(v1(text).map(t => t.amount), [320, -1.23, -12.5, -980]);
  const r = parseFile('yen.csv', text);
  eq(rowsOf(r).map(t => t.amount), [320000, -1234, -12500, -980]);
  eq(r.format.decimal, '.');
  eq(r.quarantined, []);
  // the same for a file that groups thousands with dots and has no decimals at all
  const dots = parseFile('dots.csv', 'Fecha;Concepto;Importe\n01/03/2026;A;-1.234\n02/03/2026;B;12.500\n03/03/2026;C;-980');
  eq(rowsOf(dots).map(t => t.amount), [-1234, 12500, -980]);
  eq(dots.format.decimal, ',');
});
test('divergence: the number format is inferred from the whole column, so "12,50" and "12,500" follow it', () => {
  // decimal-comma column: "12,50" is 12.50 (v1 agrees), "-1.234" is one thousand (v1: 1.23), "12,500" is 12.50
  const text = 'Fecha;Concepto;Importe\n01/03/2026;NOMINA;2.650,00\n02/03/2026;ALQUILER;-1.234\n03/03/2026;CAFE;-12,50\n04/03/2026;BONO;12,500';
  eq(v1(text).map(t => t.amount), [2650, -1.23, -12.5, 12.5]);
  const r = parseFile('es.csv', text);
  eq(rowsOf(r).map(t => t.amount), [2650, -1234, -12.5, 12.5]);
  eq(r.format.decimal, ',');
  // decimal-point column: "1,234" is one thousand, and a cell that only fits the other
  // convention ("12,50") is quarantined rather than guessed. v1 reads 1.23 and 12.50.
  const us = 'Date,Description,Amount\n2026-03-01,A,"1,234"\n2026-03-02,B,-12.50\n2026-03-03,C,"12,50"\n2026-03-04,D,"-2,500.00"';
  eq(v1(us).map(t => t.amount), [1.23, -12.5, 12.5, -2500]);
  const r2 = parseFile('us.csv', us);
  eq(rowsOf(r2).map(t => t.amount), [1234, -12.5, -2500]);
  eq(reasons(r2), ['4:bad_amount']);
  eq(r2.format.decimal, '.');
});
test('divergence: a stray quote costs one row, not the rest of the file; v1 loads 2 of 10 rows', () => {
  const lines = ['Date,Description,Amount'];
  for (let i = 1; i <= 10; i++) lines.push(`2026-01-${String(i).padStart(2, '0')},${i === 3 ? 'BAR "EL RINCON' : `SHOP ${i}`},-10.00`);
  const text = lines.join('\n');
  eq(v1(text).length, 2);   // everything after the quote became one giant cell
  const r = parseFile('stray.csv', text);
  eq(r.n, 9);
  eq(r.quarantined, [{ line: 4, raw: '2026-01-03,BAR "EL RINCON,-10.00', reason: 'unterminated_quote', detail: 'a quote in the middle of a cell is not closed on this line' }]);
  eq([...r.line], [2, 3, 5, 6, 7, 8, 9, 10, 11]);
  // the same when the quote opens the cell (which could have been a legal multi-line cell) and never closes
  const text2 = text.replace('BAR "EL RINCON', '"BAR EL RINCON');
  eq(v1(text2).length, 2);
  const r2 = parseFile('stray2.csv', text2);
  eq(r2.n, 9);
  eq(reasons(r2), ['4:unterminated_quote']);
  // and when a later quote "closes" it in the middle of another row, both rows are named
  const text3 = text2.replace('SHOP 7', 'SHOP "7');
  const r3 = parseFile('stray3.csv', text3);
  eq(r3.n, 8);
  eq(reasons(r3), ['4:unterminated_quote', '8:unterminated_quote']);
});
test('divergence: zero-amount rows are quarantined as zero_amount; v1 drops them without a trace', () => {
  const text = 'Date,Description,Amount\n2026-01-01,CARD CHECK,0.00\n2026-01-02,COFFEE,-3.50\n2026-01-03,REVERSAL,-0';
  eq(v1(text), [{ date: '2026-01-02', description: 'COFFEE', amount: -3.5 }]);
  const r = parseFile('zero.csv', text);
  eq(rowsOf(r), [{ date: '2026-01-02', description: 'COFFEE', amount: -3.5 }]);
  eq(reasons(r), ['2:zero_amount', '4:zero_amount']);
  // debit/credit layout: a zero in one column and nothing in the other
  eq(reasons(parseFile('dc.csv', 'Date,Details,Debit,Credit\n2026-01-01,A,0.00,\n2026-01-02,B,3.00,')), ['2:zero_amount']);
});
test('divergence: every row v1 drops silently is counted and explained', () => {
  const text = 'Date,Description,Amount\n2026-01-01,A,-1\nnot a date,B,-2\n2026-01-03,C,abc\n2026-01-04,D,0\n2026-01-05,E,-5\n,F,-6\n2026-01-07,G,';
  eq(v1(text).map(t => t.description), ['A', 'E']);   // five rows gone, no count, no reason
  const r = parseFile('mixed.csv', text);
  eq(rowsOf(r).map(t => t.description), ['A', 'E']);
  eq(r.rowsRead, 7);
  eq(reasons(r), ['3:bad_date', '4:bad_amount', '5:zero_amount', '7:missing_date', '8:missing_amount']);
  eq(r.quarantined[1], { line: 4, raw: '2026-01-03,C,abc', reason: 'bad_amount', detail: '"abc" is not a number' });
});
test('divergence: a file with no usable row returns its quarantine; v1 throws and shows nothing', () => {
  const text = 'Date,Description,Amount\nsoon,A,-1\n2026-01-02,B,n/a';
  ok(/No valid transactions/.test(v1Error(text)), 'v1 throws');
  const r = parseFile('none.csv', text);
  eq([r.n, r.rowsRead], [0, 2]);
  eq(reasons(r), ['2:bad_date', '3:bad_amount']);
  ok(/no data rows/.test(v1Error('Date,Description,Amount\n')), 'v1 throws on a header-only file');
  const empty = parseFile('header-only.csv', 'Date,Description,Amount\n');
  eq([empty.n, empty.rowsRead, empty.quarantined.length, empty.dict.length], [0, 0, 0, 0]);
});
test('divergence: a row with the wrong number of columns is quarantined; v1 reads the wrong cell as the amount', () => {
  // an unquoted comma in the description shifts every later cell: v1 loads +2.00 for a 3.50 coffee
  const text = 'Date,Description,Amount\n2026-01-01,Coffee, 2 cups,-3.50\n2026-01-02,Tea,-2.00';
  eq(v1(text), [{ date: '2026-01-01', description: 'Coffee', amount: 2 }, { date: '2026-01-02', description: 'Tea', amount: -2 }]);
  const r = parseFile('shift.csv', text);
  eq(rowsOf(r), [{ date: '2026-01-02', description: 'Tea', amount: -2 }]);
  eq(r.quarantined, [{ line: 2, raw: '2026-01-01,Coffee, 2 cups,-3.50', reason: 'column_count', detail: 'expected 3 columns, found 4' }]);
  // a short row: v1 assumes the missing cell was an empty Credit
  const short = 'Date,Details,Debit,Credit\n2026-01-01,Coffee,3.50\n2026-01-02,Salary,,2000';
  eq(v1(short).map(t => t.amount), [-3.5, 2000]);
  const r2 = parseFile('short.csv', short);
  eq(rowsOf(r2).map(t => t.amount), [2000]);
  eq(reasons(r2), ['2:column_count']);
  // trailing delimiters are not extra columns
  eq(parseFile('trail.csv', 'Date,Description,Amount,\n2026-01-01,a,-1,\n2026-01-02,b,-2,,').n, 2);
});
test('divergence: text inside a number is bad_amount; v1 deletes the text and loads 1234', () => {
  const text = 'Date,Description,Amount\n2026-01-01,REFUND,12abc34\n2026-01-02,Tea,-2.00';
  eq(v1(text).map(t => t.amount), [1234, -2]);
  const r = parseFile('junk.csv', text);
  eq(rowsOf(r).map(t => t.amount), [-2]);
  eq(reasons(r), ['2:bad_amount']);
  // debit/credit: v1 reads an unreadable Debit as 0 and loads the Credit alone
  const dc = 'Date,Details,Debit,Credit\n2026-01-01,X,abc,5\n2026-01-02,Y,3,';
  eq(v1(dc).map(t => t.amount), [5, -3]);
  const r2 = parseFile('dc.csv', dc);
  eq(rowsOf(r2).map(t => t.amount), [-3]);
  eq(reasons(r2), ['2:bad_amount']);
  for (const cell of ['--5', '1.2.3,4.5', '5e3', 'N/A', '12,34,56', '1,2345.00', '1234567890123456'])
    eq(reasons(parseFile('bad.csv', `Date;Description;Amount\n2026-01-01;x;${cell}`)), ['2:bad_amount'], `"${cell}"`);
});
test('divergence: date order is a majority vote; in v1 one year-first-looking cell rejects the whole file', () => {
  const text = 'Fecha;Concepto;Importe\n01/03/2026;A;-1,00\n02/03/2026;B;-2,00\n2026-13-45;C;-3,00\n25/03/2026;D;-4,00';
  ok(/No valid transactions/.test(v1Error(text)), 'v1 decides "ymd" from the third row and then cannot read any date');
  const r = parseFile('vote.csv', text);
  eq(r.format.dateOrder, 'dmy');
  eq(rowsOf(r).map(t => t.date), ['2026-03-01', '2026-03-02', '2026-03-25']);
  eq(r.quarantined.map(q => [q.line, q.reason, q.detail]), [[4, 'bad_date', 'the rest of this file writes dates day/month/year']]);
  // month/day files: the day position is found by which part exceeds 12, and a row that
  // contradicts the majority is impossible in this file's calendar
  const us = parseFile('us.csv', 'Date,Description,Amount\n03/15/2026,a,-1\n03/16/2026,b,-1\n17/03/2026,c,-1');
  eq(us.format.dateOrder, 'mdy');
  eq(reasons(us), ['4:impossible_date']);
});
test('divergence: a date must be three numbers; v1 loads "05/03/abc" as the date "NaN-03-05"', () => {
  const text = 'Fecha;Concepto;Importe\n05/03/abc;A;-1,00\n06/03/2026;B;-2,00';
  eq(v1(text).map(t => t.date), ['2026-03-06', 'NaN-03-05']);
  const r = parseFile('nan.csv', text);
  eq(rowsOf(r).map(t => t.date), ['2026-03-06']);
  eq(reasons(r), ['2:bad_date']);
  // still read like v1: two-digit years, a time after the date, dots and dashes
  const fine = parseFile('fine.csv', 'Date,Description,Amount\n5/3/26,a,-1\n14.03.2026 10:30,b,-1\n15-03-2026,c,-1');
  eq(rowsOf(fine).map(t => t.date), ['2026-03-05', '2026-03-14', '2026-03-15']);
  eq(rowsOf(parseFile('t.csv', 'Date,Description,Amount\n2026-03-05T09:15:00Z,a,-1')).map(t => t.date), ['2026-03-05']);
});
test('divergence: amounts with more than two decimals round on the written digits; v1 rounds a binary float', () => {
  // (the third row is what tells the column vote that "." is the decimal mark here)
  const text = 'Date,Description,Amount\n2026-01-01,A,1.005\n2026-01-02,B,-2.675\n2026-01-03,C,-3.50';
  eq(v1(text).map(t => t.amount), [1, -2.67, -3.5]);
  eq([...parseFile('round.csv', text).cents], [101, -268, -350]);
});
test('divergence: blank lines before the header are skipped; v1 detects the delimiter from the empty first line', () => {
  const text = '\nFecha;Concepto;Importe\n01/03/2026;A;-1,00';
  ok(/description column/.test(v1Error(text)), 'v1 throws');
  const r = parseFile('lead.csv', text);
  eq(rowsOf(r), [{ date: '2026-03-01', description: 'A', amount: -1 }]);
  eq([...r.line], [3]);
});

// ---- 3. what the FileResult promises ----
test('FileResult: typed columns, per-file dictionary, 1-based line numbers, days equal toDay()', () => {
  const text = generateSampleCSV();
  const r = parseFile('sample.csv', text);
  ok(r.day instanceof Int32Array && r.cents instanceof Float64Array && r.desc instanceof Uint32Array && r.line instanceof Uint32Array, 'column types');
  eq([r.day.length, r.cents.length, r.desc.length, r.line.length], [r.n, r.n, r.n, r.n]);
  eq([r.name, r.bytes], ['sample.csv', text.length]);
  const lines = text.split('\n');
  eq(r.rowsRead, lines.length - 1);
  eq(new Set(r.dict).size, r.dict.length, 'dictionary holds each description once;');
  for (let i = 0; i < r.n; i++) {
    const [date, , amount] = lines[r.line[i] - 1].split(/,"|",/);   // line 1 is the header, so index = line - 1
    eq(isoOfDay(r.day[i]), date);
    eq(r.day[i], Date.UTC(+date.slice(0, 4), +date.slice(5, 7) - 1, +date.slice(8, 10)) / 86_400_000);
    eq(r.cents[i], Math.round(Number(amount) * 100));
    ok(lines[r.line[i] - 1].includes(`"${r.dict[r.desc[i]]}"`), 'description comes from that line');
    ok(Number.isInteger(r.cents[i]), 'cents are integers');
  }
  eq(daysFromCivil(1970, 1, 1), 0);
  eq(daysFromCivil(2024, 2, 29), Date.UTC(2024, 1, 29) / 86_400_000);
});
test('quarantine: one entry per rejected row with line, raw text, reason and detail; rowsRead always balances', () => {
  const r = parseFile('dirty.csv', DIRTY);
  eq(reasons(r), DIRTY_REASONS);
  eq(rowsOf(r).map(t => t.description), ['SHOP, WITH COMMA', 'SHOP 3', 'SHOP 5', 'two\nlines', 'say "hi"']);
  eq([...r.line], [2, 4, 6, 7, 20]);
  eq(r.rowsRead, r.n + r.quarantined.length);
  eq(r.rowsRead, 16);   // 20 lines - header - 1 continuation line - 2 blank lines
  const sourceLines = DIRTY.split('\n');
  for (const q of r.quarantined) {
    eq(q.raw, sourceLines[q.line - 1], 'raw is the source line;');
    ok(typeof REASONS[q.reason] === 'string' && REASONS[q.reason].length > 10, `REASONS explains ${q.reason}`);
    ok(typeof q.detail === 'string', 'detail is a string');
  }
  eq(Object.keys(REASONS).sort(), ['bad_amount', 'bad_date', 'column_count', 'impossible_date', 'missing_amount', 'missing_date', 'not_completed', 'unterminated_quote', 'zero_amount']);
  // only descriptions of accepted rows reach the dictionary
  eq(r.dict, ['SHOP, WITH COMMA', 'SHOP 3', 'SHOP 5', 'two\nlines', 'say "hi"']);
});
test('multi-line quoted cells are legal CSV: they load, like v1, and later line numbers stay right', () => {
  const text = 'Date,Description,Amount\n2026-01-01,"FIRST\nSECOND\nTHIRD",-1\n2026-01-02,C,-2\n2026-01-03,"a ""quoted""\r\nname",-3\n2026-01-04,D,oops';
  eq(multiset(rowsOf(parseFile('ml.csv', text))), multiset(v1(text).filter(t => t.description !== 'D')));
  const r = parseFile('ml.csv', text);
  eq(r.dict, ['FIRST\nSECOND\nTHIRD', 'C', 'a "quoted"\r\nname']);
  eq([...r.line], [2, 5, 6]);
  eq(r.quarantined, [{ line: 8, raw: '2026-01-04,D,oops', reason: 'bad_amount', detail: '"oops" is not a number' }]);
  // a multi-line cell that is rejected for another reason keeps all of its lines as raw text
  const bad = parseFile('ml2.csv', 'Date,Description,Amount\n2026-01-01,"A\nB",0');
  eq(bad.quarantined, [{ line: 2, raw: '2026-01-01,"A\nB",0', reason: 'zero_amount', detail: '' }]);
});
test('line endings, BOM and a missing final newline do not change the result', () => {
  const base = parseFile('f.csv', DIRTY);
  const strip = r => ({ ...plain(r), bytes: 0 });
  eq(strip(parseFile('f.csv', DIRTY + '\n')), strip(base), 'trailing newline;');
  eq(strip(parseFile('f.csv', '﻿' + DIRTY)), strip(base), 'byte order mark;');
  // CRLF and lone CR: same rows and line numbers; only the newline kept inside the quoted cell differs
  for (const eol of ['\r\n', '\r']) {
    const r = parseFile('f.csv', DIRTY.split('\n').join(eol));
    eq(reasons(r), DIRTY_REASONS, JSON.stringify(eol));
    eq([...r.line], [...base.line]);
    eq([...r.cents], [...base.cents]);
    eq(r.dict[3], `two${eol}lines`);
  }
  const quotedHeader = parseFile('q.csv', '"Date","Description","Amount"\n"2026-01-01","a","-1.50"');
  eq(rowsOf(quotedHeader), [{ date: '2026-01-01', description: 'a', amount: -1.5 }]);
});
test('chunked input: splitting the text at any character gives the identical FileResult', () => {
  const texts = {
    dirty: DIRTY,
    'dirty crlf': DIRTY.split('\n').join('\r\n') + '\r\n',
    'dirty cr': '﻿' + DIRTY.split('\n').join('\r'),
    spanish: 'Fecha;Concepto;Importe\r\n01/03/2026;NOMINA ACME SL;2.650,00\r\n31/02/2026;X;-1,00\r\n17/03/2026;"CAFE; BAR";-3,20\r\n18/03/2026;"ABIERTA;-1,00\r\n19/03/2026;Y;-1.234',
    'debit-credit': 'Transaction Date,Payee,Debit,Credit\n03/15/2026,Starbucks,4.50,\n03/16/2026,Payroll,,"2,650.00"\n03/17/2026,Nothing,,\n',
  };
  for (const [label, text] of Object.entries(texts)) {
    const whole = plain(parseFile(label, text));
    // every single cut position, then one character at a time
    for (let cut = 0; cut <= text.length; cut++) eq(plain(parseInChunks(label, text, [cut])), whole, `${label} cut at ${cut};`);
    eq(plain(parseInChunks(label, text, Array.from(text, (_, i) => i))), whole, `${label} one character per chunk;`);
  }
  // larger file: many seeded multi-cut splits
  const rand = mulberry32(7);
  const sample = generateSampleCSV({ seed: 5, months: 4 }).split('\n').join('\r\n');
  const whole = plain(parseFile('sample', sample));
  for (let round = 0; round < 60; round++) {
    const cuts = Array.from({ length: 1 + Math.floor(rand() * 12) }, () => Math.floor(rand() * (sample.length + 1)));
    eq(plain(parseInChunks('sample', sample, cuts)), whole, `sample cuts ${cuts};`);
  }
  // errors behave the same way in chunks: push never throws, finish does
  const p = createFileParser('odd.csv');
  p.push('foo,b'); p.push('ar\n1,2\n'); p.push('3,4');
  throws(() => p.finish(), /date column/i);
});
test('an opening quote that never closes does not hide or slow down the rest of a large file', () => {
  const lines = ['Date,Description,Amount', '2026-01-01,"NEVER CLOSED,-1.00'];
  for (let i = 0; i < 20000; i++) lines.push(`2026-01-${String(1 + (i % 28)).padStart(2, '0')},SHOP ${i % 50},-${(i % 90) + 1}.00`);
  const r = parseFile('big.csv', lines.join('\n'));
  eq([r.n, r.rowsRead, r.dict.length], [20000, 20001, 50]);
  eq(r.quarantined.map(q => [q.line, q.reason, q.detail]), [[2, 'unterminated_quote', 'the quote is still open at the end of the file']]);
  eq([r.line[0], r.line[19999]], [3, 20002]);
});
test('random junk: every row is accounted for exactly once, and chunking never changes the answer', () => {
  const rand = mulberry32(2026), pick = xs => xs[Math.floor(rand() * xs.length)];
  const atoms = ['2026-01-05', '05/01/2026', '31/02/2026', '"', '""', ',', ';', '\n', '\r\n', '\r', 'SHOP', ' ', '-12.50', '1,234', '12,5', '0', 'abc', '"a,b"', '"multi\nline"', '(4.00)', '€', '2026-13-01', '\t', '.', '-'];
  let parsed = 0, quarantined = 0, accepted = 0;
  for (let t = 0; t < 400; t++) {
    const head = pick(['Date,Description,Amount', 'Fecha;Concepto;Importe', 'Date,Details,Debit,Credit', 'Date\tPayee\tAmount']);
    const d = head.includes(';') ? ';' : head.includes('\t') ? '\t' : ',';
    let text = head + pick(['\n', '\r\n', '\r']);
    for (let l = 0, lines = 1 + Math.floor(rand() * 12); l < lines; l++) {
      if (rand() < 0.5) text += `${pick(['2026-01-05', '05/01/2026', '01/25/2026'])}${d}${pick(['SHOP', '"A B"', 'x'])}${d}${pick(['-1.50', '2,50', '1.234', '7'])}${head.includes('Debit') ? d + pick(['', '5']) : ''}`;
      else for (let k = 0, m = Math.floor(rand() * 8); k < m; k++) text += pick(atoms);
      text += pick(['\n', '\n', '\r\n', '\r', '']);
    }
    const whole = parseFile('fuzz.csv', text), shown = JSON.stringify(text);
    eq(whole.rowsRead, whole.n + whole.quarantined.length, `identity for ${shown};`);
    const lines = new Set([...whole.line, ...whole.quarantined.map(q => q.line)]);
    eq(lines.size, whole.rowsRead, `a line was counted twice in ${shown};`);
    const lineCount = text.split(/\r\n|\n|\r/).length;
    for (const line of lines) ok(line >= 2 && line <= lineCount, `line ${line} is outside ${shown}`);
    for (const q of whole.quarantined) ok(q.reason in REASONS && typeof q.raw === 'string' && q.raw.length > 0, `quarantine entry ${JSON.stringify(q)}`);
    for (let i = 0; i < whole.n; i++) ok(Number.isInteger(whole.cents[i]) && whole.cents[i] !== 0 && whole.desc[i] < whole.dict.length && (i === 0 || whole.line[i] > whole.line[i - 1]), `row ${i} of ${shown}`);
    const expected = plain(whole);
    for (let c = 0; c < 4; c++) {
      const cuts = Array.from({ length: 1 + Math.floor(rand() * 5) }, () => Math.floor(rand() * (text.length + 1)));
      eq(plain(parseInChunks('fuzz.csv', text, cuts)), expected, `${shown} cut at ${cuts};`);
    }
    parsed++; quarantined += whole.quarantined.length; accepted += whole.n;
  }
  ok(parsed === 400 && quarantined > 500 && accepted > 500, `the generator must produce both kinds of row (${accepted} accepted, ${quarantined} quarantined)`);
});
test('layouts: tab-delimited files, a Debit column with no Credit; divergence: v1 nets a row with both columns filled', () => {
  const tab = parseFile('tab.tsv', 'Date\tPayee\tAmount\n2026-01-01\tA, B\t-1.50');
  eq([tab.format.delimiter, rowsOf(tab)], ['\t', [{ date: '2026-01-01', description: 'A, B', amount: -1.5 }]]);
  const debitOnly = 'Date,Payee,Withdrawal\n2026-01-01,A,12.00\n2026-01-02,B,-3.00';
  eq(rowsOf(sameAsV1(debitOnly, 'debit only')).map(t => t.amount), [-12, -3]);
  const both = 'Date,Details,Debit,Credit\n2026-01-01,Fee and refund,10.00,2.50\n2026-01-02,Same,5.00,5.00';
  eq(v1(both).map(t => t.amount), [-7.5]);
  // an amount in both cells is not a movement in one direction: the row is shown, not netted
  const r = parseFile('both.csv', `${both}\n2026-01-03,Coffee,4.50,0.00\n2026-01-04,Pay,0.00,90.00\n2026-01-05,Nothing,0.00,0.00`);
  eq([rowsOf(r).map(t => t.amount), reasons(r)], [[-4.5, 90], ['2:bad_amount', '3:bad_amount', '6:zero_amount']]);
  eq(r.quarantined[0].detail, '"10.00" under "Debit" and "2.50" under "Credit": the row does not say which way the money went');
  eq(r.rowsRead, r.n + r.quarantined.length);
});

// ---- 4. what one file cannot decide: evidence, hints, notes ----
const US_ROWS = Array.from({ length: 28 }, (_, i) => `01/${String(i + 1).padStart(2, '0')}/2026,COFFEE ${i + 1},-${i + 1}.00`);
const US = (from, to) => ['Date,Description,Amount', ...US_ROWS.slice(from, to)].join('\n');
const DATE_NOTE = 'date order assumed day/month/year: no date in this file has a day above 12';

test('format says whether the date order was proven by the file; an undecided file takes a hint, a decided one ignores it', () => {
  // the reviewer's export: 1 to 28 January written month/day/year, and its first twelve days alone
  const whole = parseFile('whole.csv', US(0, 28));
  eq([whole.format.dateOrder, whole.format.dateOrderDecided, whole.format.notes], ['mdy', true, []]);
  const early = parseFile('early.csv', US(0, 12));
  eq([early.format.dateOrder, early.format.dateOrderDecided, early.format.notes], ['dmy', false, [DATE_NOTE]]);
  eq(rowsOf(early)[4].date, '2026-05-01', 'the default reads 01/05 as 1 May;');

  const hinted = parseFile('early.csv', US(0, 12), { dateOrder: 'mdy', dateOrderFrom: 'late.csv' });
  eq([hinted.format.dateOrder, hinted.format.dateOrderDecided], ['mdy', false], 'a hint does not make the file decided;');
  eq(hinted.format.notes, ['date order month/day/year taken from late.csv: no date in this file has a day above 12']);
  eq(rowsOf(hinted), rowsOf(whole).slice(0, 12));
  eq(parseFile('early.csv', US(0, 12), { dateOrder: 'mdy' }).format.notes[0].startsWith('date order month/day/year taken from another file'), true);

  // evidence inside the file always beats a hint, in both directions and for year-first files
  eq(plain(parseFile('whole.csv', US(0, 28), { dateOrder: 'dmy', decimal: ',' })), plain(whole));
  const dmy = 'Date,Description,Amount\n25/01/2026,a,-1.50\n02/01/2026,b,-2.50';
  eq(plain(parseFile('dmy.csv', dmy, { dateOrder: 'mdy' })), plain(parseFile('dmy.csv', dmy)));
  const iso = 'Date,Description,Amount\n2026-01-05,a,-1\n2026-02-03,b,-2';
  eq(plain(parseFile('iso.csv', iso, { dateOrder: 'mdy', decimal: ',' })), plain(parseFile('iso.csv', iso)));
  eq(parseFile('iso.csv', iso).format, { delimiter: ',', dateOrder: 'ymd', decimal: '.', layout: 'amount', headers: ['Date', 'Description', 'Amount'],
    dateOrderDecided: true, decimalDecided: false, notes: [] }, 'no separator in any amount: nothing to decide, so nothing to note;');
  // a nonsense hint is the same as no hint
  eq(plain(parseFile('early.csv', US(0, 12), { dateOrder: 'ymd', decimal: ';' })), plain(early));
  // dates that point both ways are a tie, not a decision: the hint applies and the note says why
  const tie = 'Date,Description,Amount\n13/01/2026,a,-1\n01/13/2026,b,-2\n02/03/2026,c,-3';
  eq(parseFile('tie.csv', tie).format.notes, ['date order assumed day/month/year: the dates in this file point both ways']);
  eq([parseFile('tie.csv', tie).format.dateOrder, parseFile('tie.csv', tie, { dateOrder: 'mdy' }).format.dateOrder], ['dmy', 'mdy']);
});
test('format says whether the decimal mark was proven; "-1,200" follows a hint only when no amount decides', () => {
  const head = 'Date,Description,Amount\n';
  const two = head + '2026-01-01,RENT,"-1,200"\n2026-01-02,TV,"-1,499"';
  const four = two + '\n2026-01-03,COFFEE,"-3,50"\n2026-01-04,LUNCH,"-12,90"';
  const alone = parseFile('two.csv', two);
  eq([[...alone.cents], alone.format.decimal, alone.format.decimalDecided], [[-120000, -149900], '.', false]);
  eq(alone.format.notes, ['decimal mark assumed "." ("1,234" read as 1234): no amount in this file shows which mark is the decimal']);
  const whole = parseFile('four.csv', four);
  eq([[...whole.cents], whole.format.decimal, whole.format.decimalDecided, whole.format.notes], [[-120, -150, -350, -1290], ',', true, []]);
  const hinted = parseFile('two.csv', two, { decimal: ',', decimalFrom: 'four.csv' });
  eq([[...hinted.cents], hinted.format.decimal, hinted.format.decimalDecided], [[-120, -150], ',', false]);
  eq(hinted.format.notes, ['decimal mark "," taken from four.csv ("1.234" read as 1234): no amount in this file shows which mark is the decimal']);
  eq(plain(parseFile('four.csv', four, { decimal: '.' })), plain(whole), 'the file\'s own "-3,50" beats the hint;');
  // dots: the default already reads "1.234" as a thousand; a "." hint turns it into 1.23
  const dots = 'Fecha;Concepto;Importe\n20/03/2026;A;-1.234\n21/03/2026;B;12.500';
  eq([[...parseFile('d.csv', dots).cents], parseFile('d.csv', dots).format.decimal], [[-123400, 1250000], ',']);
  eq([[...parseFile('d.csv', dots, { decimal: '.' }).cents]], [[-123, 1250]]);
  // one vote each way is a tie: read with "." as before, flagged, and open to a hint
  const split = head + '2026-01-01,a,"12,50"\n2026-01-02,b,12.50\n2026-01-03,c,7';
  eq(parseFile('s.csv', split).format.notes, ['decimal mark assumed "." ("1,234" read as 1234): the amounts in this file point both ways']);
  eq([reasons(parseFile('s.csv', split)), reasons(parseFile('s.csv', split, { decimal: ',' }))], [['2:bad_amount'], ['3:bad_amount']]);
});
test('scanFile: evidence and needs, and resolve() under different hints without reading the text again', () => {
  const scan = scanFile('early.csv', US(0, 12));
  eq([scan.name, scan.bytes, scan.headers], ['early.csv', US(0, 12).length, ['Date', 'Description', 'Amount']]);
  eq([scan.evidence, scan.needs], [{ dateOrder: null, yearPlace: null, decimal: '.', signRule: null },
    { dateOrder: true, yearPlace: false, decimal: false, signRule: false }]);
  const asDefault = plain(scan.resolve()), asUS = plain(scan.resolve({ dateOrder: 'mdy' }));
  eq(asDefault, plain(parseFile('early.csv', US(0, 12))));
  eq(asUS, plain(parseFile('early.csv', US(0, 12), { dateOrder: 'mdy' })));
  eq(plain(scan.resolve()), asDefault, 'resolving again gives the same answer: nothing was used up;');
  ok(asDefault.day.join() !== asUS.day.join(), 'the two readings differ');
  // rows that only one reading can hold are quarantined under the other, with the right count either way
  const mixed = scanFile('m.csv', 'Date,Description,Amount\n01/02/2026,a,-1\n02/03/2026,b,-2\n,c,-3');
  for (const hints of [undefined, { dateOrder: 'mdy' }]) { const r = mixed.resolve(hints); eq([r.rowsRead, r.n, reasons(r)], [3, 2, ['4:missing_date']]); }
  eq(scanFile('iso.csv', 'Date,Description,Amount\n2026-01-05,a,-1').needs, { dateOrder: false, yearPlace: false, decimal: false, signRule: false });
  eq(scanFile('whole.csv', US(0, 28)).evidence, { dateOrder: 'mdy', yearPlace: null, decimal: '.', signRule: null });
  eq(scanFile('none.csv', 'Date,Description,Amount\n').evidence, { dateOrder: null, yearPlace: null, decimal: null, signRule: null });
  throws(() => scanFile('odd.csv', 'foo,bar\n1,2'), /date column/i);
  // the streaming form: end() is the same scan, finish() uses the hints given at creation
  const text = US(0, 12);
  for (const cut of [0, 7, 30, 31, text.length - 1]) {
    eq(plain(parseInChunks('early.csv', text, [cut], { dateOrder: 'mdy' })), asUS, `cut at ${cut};`);
    const p = createFileParser('early.csv'); p.push(text.slice(0, cut)); p.push(text.slice(cut));
    eq(plain(p.end().resolve({ dateOrder: 'mdy' })), asUS);
  }
});

// ---- 5. header mapping (the engine's own; v1's detectColumns takes the first substring match) ----
const cellsOf = (header, row, name = 'h.csv') => { const r = parseFile(name, `${header}\n${row}`); return [r.format.layout, rowsOf(r), reasons(r)]; };
test('divergence: the reviewer\'s four header cases load the right column; v1 loads wrong numbers or nothing', () => {
  // 1. "Credit Card" is not the credit column: v1 computes 1234 - 4.50
  const card = 'Credit Card,Date,Description,Debit,Credit\n1234,2026-01-05,COFFEE,4.50,';
  eq(v1(card).map(t => t.amount), [1229.5]);
  eq(cellsOf(...card.split('\n')), ['debit-credit', [{ date: '2026-01-05', description: 'COFFEE', amount: -4.5 }], []]);
  // 2. "Account Name" is not the description when a "Description" exists
  const account = 'Date,Account Name,Description,Amount\n2026-01-05,Checking,COFFEE,-4.50';
  eq(v1(account).map(t => t.description), ['Checking']);
  eq(cellsOf(...account.split('\n'))[1], [{ date: '2026-01-05', description: 'COFFEE', amount: -4.5 }]);
  // 3. a header ending in "date" is never the amount: v1 cannot read a single row
  const valueDate = 'Date,Value Date,Description,Amount\n2026-01-05,2026-01-06,COFFEE,-4.50';
  eq(v1(valueDate).map(t => t.amount), [2026], 'v1 reads the year of the value date as the amount;');
  eq(cellsOf(...valueDate.split('\n')), ['amount', [{ date: '2026-01-05', description: 'COFFEE', amount: -4.5 }], []]);
  // 4. unsigned amounts with DEBIT / CREDIT in a "Type" column: v1 loads the coffee as income
  const typed = 'Date,Description,Amount,Type\n2026-01-05,COFFEE,4.50,DEBIT\n2026-01-06,SALARY,1000.00,CREDIT';
  eq(v1(typed).map(t => t.amount), [4.5, 1000]);
  eq(cellsOf(...typed.split('\n').slice(0, 2)), ['amount-type', [{ date: '2026-01-05', description: 'COFFEE', amount: -4.5 }], []]);
  eq(rowsOf(parseFile('typed.csv', typed)).map(t => t.amount), [-4.5, 1000]);
});
test('header mapping: exact names beat partial ones, money words are whole words, accents and case do not matter', () => {
  const cols = h => { const m = mapColumns(h.split(',')); return [m.date, m.descriptions[0], m.amount, m.debit, m.credit, m.types]; };
  eq(cols('Date,Description,Amount'), [0, 1, 2, -1, -1, []]);
  eq(cols('Card Number,Date,Description,Debit,Credit'), [1, 2, -1, 3, 4, []]);
  eq(cols('In Dispute,Date,Description,Out,In'), [1, 2, -1, 3, 4, []], '"in" is a money word only as the last word: "In Dispute" is no credit column;');
  eq(cols('Date,Description,Outstanding Balance,Checkout Ref,Routing,Withdrawal,Deposit'), [0, 1, -1, 5, 6, []]);
  eq(cols('Value Date,Date,Details,Description,Amount (EUR),Balance'), [1, 3, 4, -1, -1, []], '"Description" beats "Details", "Date" beats "Value Date";');
  eq(cols('Fecha operación,Fecha valor,Concepto,Débito,Crédito,Saldo'), [0, 2, -1, 3, 4, []]);
  eq(cols('FECHA,CONCEPTO,IMPORTE,TIPO'), [0, 1, 2, -1, -1, [3]]);
  eq(cols('Date,Account Name,Amount'), [0, 1, 2, -1, -1, []], 'with nothing better, "Account Name" is still the description (as in v1);');
  eq(cols('Date,Original Description,Amount,Transaction Type,Category,Account Name'), [0, 1, 2, -1, -1, [3]]);
  eq(cols('Date,Payee,Money Out,Money In'), [0, 1, -1, 2, 3, []]);
  eq(cols('Date,Payee,Debit Amount,Credit Amount'), [0, 1, -1, 2, 3, []]);
  throws(() => mapColumns(['Date', 'Description', 'Credit Card', 'Value Date', 'Balance']), /amount column/i);
  // real exports: the Spanish debit/credit layout v1 cannot map, and a US checking export whose
  // "Details" column holds DEBIT / CREDIT next to signed amounts
  ok(/amount column/.test(v1Error('Fecha;Concepto;Débito;Crédito\n05/01/2026;CAFE;4,50;')), 'v1 throws');
  eq(cellsOf('Fecha;Concepto;Débito;Crédito', '25/01/2026;CAFE;4,50;'), ['debit-credit', [{ date: '2026-01-25', description: 'CAFE', amount: -4.5 }], []]);
  const checking = 'Details,Posting Date,Description,Amount,Type,Balance,Check or Slip #\nDEBIT,01/25/2026,COFFEE,-4.50,DEBIT_CARD,100.00,\nCREDIT,01/26/2026,PAYROLL,1000.00,ACH_CREDIT,1100.00,';
  const r = parseFile('checking.csv', checking);
  eq([r.format.layout, rowsOf(r)], ['amount', [{ date: '2026-01-25', description: 'COFFEE', amount: -4.5 }, { date: '2026-01-26', description: 'PAYROLL', amount: 1000 }]]);
});
test('header mapping: the header alone ranks the money columns, and each row is read from the best one it fills', () => {
  const money = h => { const m = mapColumns(h.split(',')); return [m.amounts, m.debit, m.credit, m.primary]; };
  // two headers could be the amount: the usual name wins wherever it stands, "Value" is the alternative
  eq(money('Date,Description,Value,Amount'), [[3, 2], -1, -1, 'amount']);
  const two = parseFile('two.csv', 'Date,Description,Value,Amount\n2026-01-05,COFFEE,pending,-4.50\n2026-01-06,TEA,posted,-2.00');
  eq([rowsOf(two).map(t => t.amount), reasons(two), two.format.notes], [[-4.5, -2], [], []]);
  // an exact name outscores a longer one, on either side of it
  eq(money('Date,Description,Original Amount,Amount'), [[3, 2], -1, -1, 'amount']);
  eq(money('Date,Description,Amount,Original Amount'), [[2, 3], -1, -1, 'amount']);
  const exact = parseFile('x.csv', 'Date,Description,Original Amount,Amount\n2026-01-05,HOTEL,-842.00,-42.10');
  eq([rowsOf(exact).map(t => t.amount), exact.format.notes],
    [[-42.1], ['amounts were read from "Amount"; "Original Amount" holds other numbers on 1 rows']]);
  // an "Amount" column of words, or an empty one, next to debit/credit columns that hold the numbers
  const dc = parseFile('dc.csv', 'Date,Description,Amount,Debit,Credit\n2026-01-05,COFFEE,n/a,4.50,\n2026-01-06,PAY,n/a,,1000');
  eq([dc.format.layout, rowsOf(dc).map(t => t.amount), dc.format.notes], ['debit-credit', [-4.5, 1000], []]);
  eq(rowsOf(parseFile('e.csv', 'Date,Description,Amount,Debit,Credit\n2026-01-05,COFFEE,,4.50,')).map(t => t.amount), [-4.5]);
  // but an "Amount" cell that is a number wins over the debit/credit cells of its row, as in v1
  eq(rowsOf(parseFile('a.csv', 'Date,Description,Amount,Debit,Credit\n2026-01-05,COFFEE,-4.50,9,9')).map(t => t.amount), [-4.5]);
  // the rule is per row, so a file may use both, and its receipt says so
  const mixed = parseFile('m.csv', 'Date,Description,Amount,Debit,Credit\n2026-01-05,COFFEE,-4.50,,\n2026-01-06,TEA,,2.00,\n2026-01-07,PAY,n/a,,1000\n2026-01-08,X,n/a,,');
  eq([mixed.format.layout, rowsOf(mixed).map(t => t.amount), reasons(mixed)], ['debit-credit', [-4.5, -2, 1000], ['5:bad_amount']]);
  eq(mixed.format.notes, ['2 rows have no number under "Amount" and were read from "Debit" and "Credit"']);
  // a second-rate amount column never stands in for well-named debit and credit columns
  eq(money('Date,Description,Debit Amount,Credit Amount,Local Currency Amount'), [[], 2, 3, 'debit-credit']);
  eq(money('Date,Description,Debit Amount,Credit Amount,Transaction Amount'), [[4], 2, 3, 'debit-credit']);
  eq(rowsOf(parseFile('s.csv', 'Date,Description,Debit Amount,Credit Amount,Transaction Amount\n2026-01-05,COFFEE,4.50,,90.00\n2026-01-06,PAY,,,7.00')).map(t => t.amount), [-4.5]);
  // nothing looks like amounts: the rows are quarantined one by one, and the receipt says which column was tried
  const bad = parseFile('bad.csv', 'Date,Description,Amount\n2026-01-05,COFFEE,four fifty\n2026-01-06,TEA,two');
  eq([bad.n, reasons(bad)], [0, ['2:bad_amount', '3:bad_amount']]);
  eq(bad.format.notes, ['most cells under "Amount" are not amounts: check that the right column was read (headers: "Date", "Description", "Amount")']);
  // no row is looked at before the columns are fixed, so chunking cannot change them
  const long = ['Date,Description,Value,Amount', ...Array.from({ length: 80 }, (_, i) => `2026-01-${String(1 + (i % 28)).padStart(2, '0')},SHOP ${i},${i % 3 ? 'x' : i},-${i + 1}.50`)].join('\r\n');
  const whole = plain(parseFile('long.csv', long));
  eq([whole.n, whole.cents[79]], [80, -8050]);
  const rand = mulberry32(11);
  for (let k = 0; k < 40; k++) eq(plain(parseInChunks('long.csv', long, Array.from({ length: 1 + Math.floor(rand() * 6) }, () => Math.floor(rand() * long.length)))), whole);
});
test('a "Type" column gives the sign only when the file shows debits written without a minus', () => {
  const head = 'Date,Description,Amount,Transaction Type';
  const mint = [head, '1/25/2026,COFFEE,4.50,debit', '1/26/2026,PAYROLL,"1,000.00",credit', '1/27/2026,RENT,950.00,debit'].join('\n');
  const r = parseFile('mint.csv', mint);
  eq([r.format.layout, rowsOf(r).map(t => t.amount), r.quarantined], ['amount-type', [-4.5, 1000, -950], []]);
  // other spellings: DR / CR, Spanish, single letters
  eq(rowsOf(parseFile('t.csv', 'Fecha;Concepto;Importe;Tipo\n25/01/2026;CAFE;4,50;Cargo\n26/01/2026;NOMINA;1000,00;Abono\n27/01/2026;X;3,00;DR\n28/01/2026;Y;3,00;C')).map(t => t.amount), [-4.5, 1000, -3, 3]);
  // once the type column carries the sign, a row it cannot sign is refused, not guessed
  const odd = parseFile('odd.csv', [head, '1/25/2026,COFFEE,4.50,debit', '1/26/2026,FEE,2.00,fee', '1/27/2026,REFUND,-3.00,credit', '1/28/2026,BLANK,1.00,'].join('\n'));
  eq([rowsOf(odd).map(t => t.amount), reasons(odd)], [[-4.5], ['3:bad_amount', '4:bad_amount', '5:bad_amount']]);
  eq(odd.quarantined.map(q => q.detail), [
    'the amounts in this file take their sign from "Transaction Type", and "fee" does not say money in or money out',
    'the amount has a minus sign although "Transaction Type" already says which way the money went',
    'the amounts in this file take their sign from "Transaction Type", and "" does not say money in or money out']);
  eq(odd.rowsRead, odd.n + odd.quarantined.length);
  // signed amounts next to a type column are read as written (the layout stays "amount") ...
  const signed = parseFile('s.csv', [head, '1/25/2026,COFFEE,-4.50,debit', '1/26/2026,PAYROLL,1000.00,credit', '1/27/2026,FEE,-2.00,fee'].join('\n'));
  eq([signed.format.layout, rowsOf(signed).map(t => t.amount), signed.format.notes], ['amount', [-4.5, 1000, -2], []]);
  // ... as are files whose type column never says debit, and credits-only files
  eq(rowsOf(parseFile('k.csv', [head, '1/25/2026,COFFEE,-4.50,Sale', '1/26/2026,PAID,100.00,Payment'].join('\n'))).map(t => t.amount), [-4.5, 100]);
  eq(rowsOf(parseFile('c.csv', [head, '1/25/2026,PAYROLL,1000.00,credit'].join('\n'))).map(t => t.amount), [1000]);
  // debits both with and without a minus: a row the column calls a debit is money out either way,
  // every other row is read as written, and the receipt says so
  const both = parseFile('b.csv', [head, '1/25/2026,COFFEE,-4.50,debit', '1/26/2026,TEA,2.00,debit', '1/27/2026,PAY,9.00,credit', '1/28/2026,FEE,-1.00,fee'].join('\n'));
  eq([both.format.layout, rowsOf(both).map(t => t.amount), reasons(both)], ['amount', [-4.5, -2, 9, -1], []]);
  eq(both.format.notes, ['"Transaction Type" says debit on rows with and without a minus sign; all were read as money out']);
  // a long file, any chunking
  const long = [head, ...Array.from({ length: 70 }, (_, i) => `1/${1 + (i % 28)}/2026,SHOP ${i},${i + 1}.25,${i % 5 ? 'DEBIT' : 'CREDIT'}`)].join('\n');
  const whole = plain(parseFile('long.csv', long));
  eq([whole.n, whole.cents[0], whole.cents[1], whole.cents[69]], [70, 125, -225, -7025]);
  for (const cuts of [[1], [40, 41], [500, 900, 1300], Array.from(long.slice(0, 300), (_, i) => i)]) eq(plain(parseInChunks('long.csv', long, cuts)), whole);
});

// ---- 6. signs, limits, two-digit years ----
const amountsOf = cells => {
  const r = parseFile('cells.csv', ['Date;Description;Amount', ...cells.map((c, i) => `2026-01-${String(i + 1).padStart(2, '0')};row ${i};${c}`)].join('\n'));
  const out = cells.map(() => 'bad_amount');
  for (let i = 0; i < r.n; i++) out[r.line[i] - 2] = r.cents[i] / 100;
  eq(r.quarantined.every(q => q.reason === 'bad_amount'), true);
  return out;
};
test('divergence: every dash is a minus and DR / CR are signs; v1 loads "–5.00" and "5.00 DR" as +5', () => {
  const dashes = ['‐', '‑', '‒', '–', '—', '―', '−', '﹣', '－', '-'];
  eq(v1(`Date,Description,Amount\n2026-03-09,i,–5.00\n2026-03-10,j,5.00 DR`).map(t => t.amount), [5, 5]);
  eq(amountsOf(dashes.map(d => `${d}5.00`)), dashes.map(() => -5));
  eq(amountsOf(dashes.map(d => `5,00${d}`)), dashes.map(() => -5), 'trailing;');
  eq(amountsOf(['– 5.00', '−$5.00', '$–5.00']), [-5, -5, -5]);
  eq(amountsOf(['5.00 DR', '5.00 CR', '5.00dr', 'CR 5.00', 'DR5.00', '1,234.50 DR', '5.00 Cr']), [-5, 5, -5, 5, -5, -1234.5, 5]);
  // two statements about the sign are refused, as "--5" always was
  eq(amountsOf(['-5.00 DR', '5.00- CR', '(5.00 DR)', 'DR 5.00 CR', '––5', '-5–']), Array(6).fill('bad_amount'));
  // parentheses are a statement about the sign too: "(-5.00)" means -5 in some exports and +5 in others
  eq(amountsOf(['(5.00)', '($5.00)', '(–5.00)', '(-5.00)', '(5.00-)', '($-5.00)', '-(5.00)', '(+5.00)']),
    [-5, -5, ...Array(6).fill('bad_amount')]);
  // in a debit/credit layout the marker is harmless: the column already says the direction
  eq(rowsOf(parseFile('dc.csv', 'Date,Details,Debit,Credit\n2026-01-01,A,5.00 DR,\n2026-01-02,B,,7.00 CR')).map(t => t.amount), [-5, 7]);
});
test('divergence: text next to a number must be a currency; v1 strips "5%" and "5 x" down to 5', () => {
  eq(v1('Date,Description,Amount\n2026-03-11,k,5%\n2026-03-12,l,5 x').map(t => t.amount), [5, 5]);
  eq(amountsOf(['5%', '5 x', '5 D', '5 C', 'R5', '5 #', '5*', '~5', '5 units', '5 DB', '=5', '5/1', '€€5', '5 EUR USD', '5 EURO']), Array(15).fill('bad_amount'));
  // currency symbols and codes on either side still load
  eq(amountsOf(['€ 9.99', '9.99 EUR', '$-3.10', '-$3.10', 'US$ 5', 'CHF 1 234.50', '12 kr', '12.50 zł', '£1\'234.50', 'Rs 500', '¥980', '5.00 USD', '$5.00 USD', 'R$ 7']),
    [9.99, 9.99, -3.1, -3.1, 5, 1234.5, 12, 12.5, 1234.5, 500, 980, 5, 5, 7]);
});
test('amounts above 100,000,000,000.00 are quarantined: beyond that, cents and their sums stop being exact', () => {
  eq(MAX_CENTS, 1e13);
  ok(MAX_CENTS * 900 < Number.MAX_SAFE_INTEGER, '900 rows of the largest amount still add up exactly');
  eq(amountsOf(['100000000000.00', '-100000000000', '100,000,000,000.00', '99999999999.99']), [1e11, -1e11, 1e11, 99999999999.99]);
  eq(amountsOf(['100000000000.01', '-100000000001', '999999999999999', '-999999999999999', '90071992547409.93', '1.000.000.000.000,00']), Array(6).fill('bad_amount'));
  // the reviewer's file: the two huge rows are set aside with a reason, the cents that remain are exact
  const r = parseFile('h.csv', 'Date,Description,Amount\n2026-01-01,a,-999999999999999\n2026-01-01,b,-0.01\n2026-01-01,c,-0.01\n2026-01-01,d,-999999999999999');
  eq([[...r.cents], reasons(r)], [[-1, -1], ['2:bad_amount', '5:bad_amount']]);
  eq(r.quarantined[0].detail, 'the amount is larger than 100,000,000,000.00, the most that is kept exact to the cent');
  // debit/credit: either side too large, even when the difference is small
  const dc = parseFile('dc.csv', 'Date,Details,Debit,Credit\n2026-01-01,A,999999999999999,999999999999998\n2026-01-02,B,,200000000000\n2026-01-03,C,200000000000,\n2026-01-04,D,5,');
  eq([[...dc.cents], reasons(dc)], [[-500], ['2:bad_amount', '3:bad_amount', '4:bad_amount']]);
  for (let i = 0; i < r.n; i++) ok(Number.isSafeInteger(r.cents[i]));
});
test('divergence: a two-digit year is never more than a year ahead; v1 reads 15/03/99 as 2099', () => {
  const text = 'Date,Description,Amount\n15/03/99,a,-1\n15/03/05,b,-2\n15/03/00,c,-3';
  eq(v1(text).map(t => t.date).sort(), ['2000-03-15', '2005-03-15', '2099-03-15']);
  // with the machine's clock: far cases only, so this holds until 2098
  eq(rowsOf(parseFile('yy.csv', text)).map(t => t.date), ['1999-03-15', '2005-03-15', '2000-03-15']);
  // with the pivot injected: the current year and the next are this century, the one after is last century
  const years = (currentYear, yys) => rowsOf(parseFile('yy.csv', ['Date,Description,Amount', ...yys.map(yy => `15/03/${yy},x,-1`)].join('\n'), { currentYear })).map(t => +t.date.slice(0, 4));
  eq(years(2026, ['26', '27', '99', '00', '25', '70']), [2026, 2027, 1999, 2000, 2025, 1970]);
  eq(years(2099, ['99', '00', '01', '98']), [2099, 2100, 2001, 2098]);
  eq(years(2100, ['00', '01', '02', '99']), [2100, 2101, 2002, 2099]);
  // four-digit years are never touched, and a year-first two-digit date is still not a date
  eq(years(2026, ['2099', '1999']), [2099, 1999]);
});
