// Regression suite from the mutation review: each test here kills a small, plausible bug
// that the other suites let through when it was planted in src/engine/ by hand.
import { test, eq, ok } from './harness.js';
import { parseFile, scanFile, createFileParser } from '../src/engine/ingest.js';
import { mapColumns, isPaymentToCard } from '../src/engine/columns.js';
import { emptyLedger, mergeFile } from '../src/engine/ledger.js';
import { createEngine } from '../src/engine/engine.js';
import { loadTransactions } from '../src/csv.js';

const H = 'Date,Description,Amount';
const iso = d => new Date(d * 864e5).toISOString().slice(0, 10);
const reasons = r => r.quarantined.map(q => `${q.line}:${q.reason}`);
const file = (name, ...rows) => parseFile(name, [H, ...rows].join('\n'));

test('same day and description, amounts in either file order, give one ledger', () => {
  const a = file('a', '2026-01-01,AAA,-1.00', '2026-01-02,CAFE,-3.00', '2026-01-02,CAFE,-5.00');
  const b = file('b', '2026-01-01,AAA,-1.00', '2026-01-02,CAFE,-5.00', '2026-01-02,CAFE,-3.00');
  const la = mergeFile(emptyLedger(), a).ledger, lb = mergeFile(emptyLedger(), b).ledger;
  eq(la.checksum, lb.checksum);
  eq([...la.cents], [...lb.cents]);
  const ab = mergeFile(la, b);
  eq([ab.ledger.n, ab.receipt.duplicates], [3, 3]);
});

test('calendar: every month length, day 0 and month 0', () => {
  const bad = ['2026-01-32', '2026-03-32', '2026-04-31', '2026-05-32', '2026-06-31', '2026-07-32', '2026-08-32', '2026-09-31', '2026-10-32', '2026-11-31', '2026-12-32', '2026-00-10', '2026-05-00'];
  const good = ['2026-01-31', '2026-04-30', '2026-09-30', '2026-12-31'];
  const r = file('c', ...bad.map(d => `${d},x,-1`), ...good.map(d => `${d},x,-1`));
  eq(r.quarantined.map(q => q.reason), bad.map(() => 'impossible_date'));
  eq([...r.day].map(iso), good);
});

test('leap years: 2000 and 2024 are, 1900 and 2100 are not', () => {
  const r = file('l', '2000-02-29,a,-1', '1900-02-29,b,-1', '2100-02-29,c,-1', '2024-02-29,d,-1');
  eq(reasons(r), ['3:impossible_date', '4:impossible_date']);
  eq([...r.day].map(iso), ['2000-02-29', '2024-02-29']);
});

test('divergence: years outside 1900-2199 are bad_date; v1 loads them', () => {
  const rows = ['1899-12-31,a,-1', '2200-01-01,b,-1', '0203-01-01,c,-1', '1900-01-01,d,-1', '2199-12-31,e,-1'];
  eq(loadTransactions([H, ...rows].join('\n')).length, 5, 'v1 accepts all five;');
  const r = file('y', ...rows);
  eq(reasons(r), ['2:bad_date', '3:bad_date', '4:bad_date']);
  eq(r.n, 2);
});

test('descriptions are trimmed, so padded exports de-duplicate', () => {
  const a = file('a', '2026-01-02,CAFE,-3.00'), b = file('b', '2026-01-02,  CAFE  ,-3.00', '2026-01-02," CAFE",-3.00');
  const m = mergeFile(mergeFile(emptyLedger(), a).ledger, b);
  eq(b.dict, ['CAFE']);
  eq([m.ledger.n, m.receipt.duplicates], [2, 1]);
});

test('a lifted override stays lifted after the next import', () => {
  const e = createEngine();
  e.ingest([{ name: 'a', text: [H, '2026-01-02,MERCADONA MADRID,-3.00'].join('\n') }]);
  e.setOverride('mercadona madrid', 'Travel');
  e.setOverride('mercadona madrid', null);
  e.ingest([{ name: 'b', text: [H, '2026-01-03,MERCADONA MADRID,-4.00'].join('\n') }]);
  eq(e.rows({}, {}).rows.map(r => r.category), ['Groceries', 'Groceries']);
});

test('quarantine counts by reason cover every rejected row, not only the 100-row sample', () => {
  const lines = [H];
  for (let i = 0; i < 150; i++) lines.push(`2026-01-02,ZERO ${i},0.00`);
  for (let i = 0; i < 30; i++) lines.push(`2026-01-02,WORDS ${i},abc`);
  lines.push('2026-01-02,OK,-1');
  const { run } = createEngine().ingest([{ name: 'q', text: lines.join('\n') }]);
  eq(run.quarantine.byReason, { zero_amount: 150, bad_amount: 30 });
  eq([run.quarantine.total, run.quarantine.sample.length], [180, 100]);
});

test('a top merchant shows the category of its first expense row', () => {
  const e = createEngine();
  const s = e.ingest([{ name: 'k', text: [H, '2026-01-01,ACME SHOP MADRID,-50.00', '2026-01-02,ACME SHOP MADRID UBER,-60.00'].join('\n') }]);
  const rows = e.rows({}, { order: 'asc' }).rows;
  eq(rows[0].merchant, rows[1].merchant);
  ok(rows[0].category !== rows[1].category, 'the fixture needs one merchant key in two categories');
  eq(s.results.topMerchants[0].category, rows[0].category);
});

test('format votes: date-order ties go day-first, equal year-first shapes go year-first, equal decimal votes go to the point', () => {
  eq(file('t', '13/02/2026,a,-1', '02/13/2026,b,-1', '03/04/2026,c,-1').format.dateOrder, 'dmy');
  eq(parseFile('f', 'Date;Description;Amount\n2026-01-01;a;1.234,56\n2026-01-02;b;1,234.56').format.decimal, '.');
  eq(file('s', '2026-01-05,a,-1', '05/01/2026,b,-1').format.dateOrder, 'ymd');
});

test('amount and date shapes at their boundaries', () => {
  eq(reasons(file('d', '123/03/2026,a,-1', '01/03/2026,b,-1')), ['2:bad_date'], 'a three-digit first date part is not a calendar error;');
  const z = parseFile('z', 'Date;Description;Amount\n2026-01-01;a;0,500\n2026-01-02;b;0,250');
  eq([[...z.cents], z.format.decimal], [[50, 25], ','], '"0,500" cannot be a thousands group;');
});

// ---- header mapping, signs and the columns a row is read from ----

const centsOf = r => [...r.cents];
const descriptionsOf = r => [...r.desc].map(code => r.dict[code]);
const p2 = v => String(v).padStart(2, '0');

test('"Amount in EUR" is an amount column: "in" and "out" are money words only at the end of a header', () => {
  const eur = parseFile('eur.csv', 'Date,Description,Amount in EUR\n2026-01-15,RENT,-900.00\n2026-01-16,SALARY,2000.00');
  eq([eur.format.layout, centsOf(eur), reasons(eur), eur.format.notes], ['amount', [-90000, 200000], [], []]);
  const usd = parseFile('usd.csv', 'Date,Description,Amount (in USD),Balance (in USD)\n2026-01-15,COFFEE,-4.50,1000.00');
  eq([usd.format.layout, centsOf(usd)], ['amount', [-450]]);
  const one = column => (column === -1 ? [] : [column]);
  const roles = h => { const m = mapColumns(h.split(',')); return [m.amounts, one(m.debit), one(m.credit)]; };
  eq(roles('Date,Description,Amount in EUR'), [[2], [], []]);
  eq(roles('Date,Description,Value in GBP,Fee in GBP'), [[2], [], []]);
  eq(roles('Date,Description,Money In,Money Out'), [[], [3], [2]]);
  eq(roles('Date,Description,Paid out,Paid in'), [[], [2], [3]]);
  eq(roles('Date,Description,Out,In'), [[], [2], [3]]);
  eq(roles('Date,Description,In/Out'), [[2], [], []], 'one column for both directions;');
  eq(roles('In Dispute,Date,Description,Out of Pocket,Debit,Credit'), [[], [4], [5]]);
  // with both an amount word and a closing "in"/"out", the pair is still a debit and a credit column
  eq(roles('Date,Description,Amount Out,Amount In'), [[], [2], [3]]);
});

test('a credit column keeps a minus sign that is written in it; a debit column is always money out', () => {
  // a lone "Paid In" column with signed values is a signed amount column under another name
  const paidIn = parseFile('p.csv', 'Date,Description,Paid In\n2026-01-15,RENT,-900.00\n2026-01-16,SALARY,2000.00');
  eq([paidIn.format.layout, centsOf(paidIn), paidIn.format.notes], ['amount', [-90000, 200000], []]);
  eq(parseFile('c.csv', 'Date,Description,Credit\n2026-01-16,SALARY,2000.00').format.layout, 'debit-credit');
  // next to a debit column, a negative credit is money out, and the receipt says how it was read
  const both = parseFile('b.csv', 'Date,Description,Debit,Credit\n2026-01-15,FEE,2.00,\n2026-01-16,PAY,,100.00\n2026-01-17,PAY REVERSED,,-100.00');
  eq([both.format.layout, centsOf(both)], ['debit-credit', [-200, 10000, -10000]]);
  eq(both.format.notes, ['"Credit" holds amounts with a minus sign; they were read as money out']);
  // debit columns: unsigned and signed spellings are both money out (as in v1) ...
  eq(centsOf(parseFile('w.csv', 'Date,Payee,Withdrawal\n2026-01-01,A,12.00\n2026-01-02,B,7.00')), [-1200, -700]);
  const monzo = parseFile('m.csv', 'Date,Payee,Money Out,Money In\n2026-01-01,A,-12.00,\n2026-01-02,B,,7.00');
  eq([centsOf(monzo), monzo.format.notes], [[-1200, 700], []]);
  // ... and a debit column that mixes them is read the same way, with a note
  const mixed = parseFile('x.csv', 'Date,Payee,Withdrawal\n2026-01-01,A,12.00\n2026-01-02,B,-3.00');
  eq(centsOf(mixed), [-1200, -300]);
  eq(mixed.format.notes, ['"Withdrawal" holds amounts with and without a minus sign; all were read as money out']);
  // both columns filled on one row: not netted, set aside (a zero in the unused column is not "filled")
  const filled = parseFile('n.csv', 'Date,Details,Debit,Credit\n2026-01-01,Fee and refund,10.00,2.50\n2026-01-02,FEE,10.00,0.00');
  eq([centsOf(filled), reasons(filled)], [[-1000], ['2:bad_amount']]);
});

test('a row takes its description from the best-named column that it fills, whatever the other rows hold', () => {
  // "Name" is the payee and "Memo" the bank's boilerplate, constant or not
  const usBank = 'Date,Transaction,Name,Memo,Amount\n2026-01-15,DEBIT,STARBUCKS STORE 123,Download from usbank.com.,-4.50\n'
    + '2026-01-16,DEBIT,SHELL OIL,Download from usbank.com. SHELL 0042,-40.00';
  eq(descriptionsOf(parseFile('usbank.csv', usBank)), ['STARBUCKS STORE 123', 'SHELL OIL']);
  eq(loadTransactions(usBank).map(t => t.description), ['STARBUCKS STORE 123', 'SHELL OIL'], 'v1 agrees;');
  eq(mapColumns('Date,Memo,Name,Merchant Category Code,Amount'.split(',')).descriptions, [2, 1]);
  // an empty "Merchant Name" yields to "Transaction Details" on that row, and only on that row
  const head = 'Date,Amount,Account Number,,Transaction Type,Transaction Details,Balance,Category,Merchant Name';
  eq(descriptionsOf(parseFile('nab1.csv', `${head}\n15/01/2026,-4.50,123456,,EFTPOS DEBIT,STARBUCKS SYDNEY,1000.00,Dining,`)), ['STARBUCKS SYDNEY']);
  const nab = [head, ...Array.from({ length: 40 }, (_, i) => `${p2(1 + (i % 28))}/01/2026,-${i + 1}.50,123456,,EFTPOS DEBIT,SHOP ${i} SYDNEY,1000.00,Dining,${i % 5 ? '' : `Shop ${i}`}`)].join('\n');
  const whole = parseFile('nab.csv', nab);
  eq(descriptionsOf(whole).slice(0, 6), ['Shop 0', 'SHOP 1 SYDNEY', 'SHOP 2 SYDNEY', 'SHOP 3 SYDNEY', 'SHOP 4 SYDNEY', 'Shop 5']);
  for (const cut of [1, 150, 700, nab.length - 1]) {
    const p = createFileParser('nab.csv'); p.push(nab.slice(0, cut)); p.push(nab.slice(cut));
    eq(descriptionsOf(p.finish()), descriptionsOf(whole), `cut at ${cut};`);
  }
  // a constant "Description" is still the description: two coffees do not turn the memo into the merchant
  eq(descriptionsOf(parseFile('one.csv', 'Date,Description,Memo,Amount\n2026-01-15,COFFEE,ref 1,-4.50\n2026-01-16,COFFEE,ref 2,-4.50')), ['COFFEE', 'COFFEE']);
  eq(descriptionsOf(parseFile('e.csv', 'Date,Description,Amount\n2026-01-15,,-4.50')), ['']);
  eq(descriptionsOf(parseFile('s.csv', 'Date,Description,Memo,Amount\n2026-01-15,  ,ref 1,-4.50')), ['ref 1'], 'a cell of spaces is empty;');
  // a column that only resembles a description name never stands in for a real one, even an empty one
  eq(descriptionsOf(parseFile('mcc.csv', 'Date,Description,Merchant Category Code,Amount\n2026-01-15,CARD,5411,-4.50\n2026-01-16,,5812,-4.50')), ['CARD', '']);
});

test('Spanish in/out column names, and the plain German export', () => {
  const mx = parseFile('mx.csv', 'Fecha,Concepto,Retiros,Depósitos,Saldo\n15/01/2026,OXXO,42.10,,1000.00\n16/01/2026,NOMINA,,2000.00,3000.00');
  eq([centsOf(mx), reasons(mx)], [[-4210, 200000], []]);
  eq(centsOf(parseFile('es.csv', 'Fecha;Concepto;Entradas;Salidas;Saldo\n15/01/2026;MERCADONA;;42,10;1.000,00')), [-4210]);
  eq(centsOf(parseFile('es2.csv', 'Fecha;Concepto;Ingresos;Gastos\n15/01/2026;MERCADONA;;42,10\n16/01/2026;NOMINA;2.000,00;')), [-4210, 200000]);
  const de = parseFile('de.csv', 'Buchungstag;Verwendungszweck;Betrag\n15.01.2026;REWE SAGT DANKE;-42,10\n28.01.2026;MIETE JANUAR;-1.234,56\n30.01.2026;GEHALT;2.650,00');
  eq([de.format.dateOrder, de.format.decimal, de.format.layout, reasons(de), de.format.notes], ['dmy', ',', 'amount', [], []]);
  eq([centsOf(de), descriptionsOf(de), [...de.day].map(iso)],
    [[-4210, -123456, 265000], ['REWE SAGT DANKE', 'MIETE JANUAR', 'GEHALT'], ['2026-01-15', '2026-01-28', '2026-01-30']]);
});

// One file per month in US format; `maxDay` 12 makes a file unable to show its own date order.
const monthFile = (name, month, maxDay, rows = 30) => ({
  name,
  text: [H, ...Array.from({ length: rows }, (_, i) => `${p2(month)}/${p2(1 + (i % maxDay))}/2026,SHOP ${month}-${i},-${i + 1}.25`)].join('\n'),
});
const ledgerOf = s => [s.run.ledger.checksum, s.run.ledger.rows, s.run.ledger.from, s.run.ledger.to];

test('importing the same content again reuses the first import\'s parsed rows; every import is still on the receipt', () => {
  for (const maxDay of [28, 12]) {                              // a decided file and an undecided one
    const e = createEngine(), f = monthFile('jan.csv', 1, maxDay);
    const first = e.ingest([f]);
    let s;
    for (let k = 0; k < 4; k++) s = e.ingest([{ name: f.name, text: f.text.slice() }]);
    eq(ledgerOf(s), ledgerOf(first));
    eq(s.run.files.map(r => [r.file, r.name, r.rowsRead, r.loaded, r.duplicates]), [[0, 'jan.csv', 30, 30, 0], ...[1, 2, 3, 4].map(k => [k, 'jan.csv', 30, 0, 30])]);
    eq(s.run.totals, { rowsRead: 150, loaded: 30, duplicates: 120, quarantined: 0 });
    // one parsed file behind all five receipts: they show the very same format object
    ok(s.run.files.every(r => r.format === s.run.files[0].format), `maxDay ${maxDay}: a re-import kept its own copy of the parsed file`);
    eq(s.run.stages[0], { ...s.run.stages[0], rowsIn: 30, rowsOut: 30 }, 'the parse stage still counts the rows of this call;');
    // same name, other content: its own rows. Same content, other name: its own receipt name.
    const other = e.ingest([{ name: 'jan.csv', text: f.text.replace('SHOP 1-0', 'SHOP 1-X') }, { name: 'copy.csv', text: f.text }]);
    eq(other.run.files.slice(-2).map(r => [r.name, r.loaded, r.duplicates]), [['jan.csv', 1, 29], ['copy.csv', 0, 30]]);
    ok(other.run.files.at(-2).format !== s.run.files[0].format);
    // twice in one call
    const twice = createEngine().ingest([f, f]);
    eq(twice.run.files.map(r => [r.loaded, r.duplicates]), [[30, 0], [0, 30]]);
    ok(twice.run.files[0].format === twice.run.files[1].format);
  }
  // a shared undecided file is re-read once, for all of its receipts, when a later file settles it
  const e = createEngine(), a = monthFile('a.csv', 1, 12);
  e.ingest([a]); e.ingest([a]);
  const settled = e.ingest([monthFile('b.csv', 1, 28)]);
  eq(settled.run.files.map(r => [r.name, r.format.dateOrder, r.loaded, r.duplicates]), [['a.csv', 'mdy', 30, 0], ['a.csv', 'mdy', 0, 30], ['b.csv', 'mdy', 18, 12]]);
  eq(ledgerOf(settled), ledgerOf(createEngine().ingest([monthFile('b.csv', 1, 28), a, a])));
  // reset forgets the shared files as well
  e.reset();
  eq(e.ingest([a]).run.files.map(r => [r.file, r.format.dateOrder, r.loaded]), [[0, 'dmy', 30]]);
});

test('a file is read again only when its reading changes; a note that names its lenders is refreshed without a rebuild', () => {
  // a two-row file from another bank cannot show its date order and borrows it from every decided file
  const tiny = { name: 'tiny.csv', text: 'Posting Date,Payee,Amount\n03/04/2026,COFFEE,-3.50\n05/06/2026,COFFEE,-3.50' };
  const months = [1, 2, 3, 4, 5].map(m => monthFile(`m${m}.csv`, m, 28));
  const e = createEngine();
  const alone = e.ingest([tiny]);
  eq([alone.run.reread, alone.run.files[0].format.dateOrder], [{ count: 0, changed: [] }, 'dmy']);
  const first = e.ingest([months[0]]);
  eq([first.run.reread, first.run.stages[0].reread], [{ count: 1, changed: ['tiny.csv'] }, 1], 'the first decided file settles it;');
  eq(first.run.files[0].format.notes, ['date order month/day/year taken from m1.csv: no date in this file has a day above 12']);
  let s = first;
  for (const f of months.slice(1)) {
    const before = s;
    s = e.ingest([f]);
    eq([s.run.reread, s.run.stages[0].reread], [{ count: 0, changed: [] }, undefined], `${f.name}: nothing about tiny.csv's reading changed;`);
    eq(s.run.stages[1].rowsIn, 30, 'the dedupe stage merged this call\'s rows only;');
    ok(Object.isFrozen(before.run.files[0]) && before.run.files[0].format.notes[0] !== s.run.files[0].format.notes[0], 'the earlier state keeps its own note');
  }
  eq(s.run.files[0].format.notes, ['date order month/day/year taken from m1.csv and 4 other files: no date in this file has a day above 12']);
  ok(Object.isFrozen(s.run.files[0].format.notes));
  // the result is the one a single call gives: ledger, receipts and notes
  const fresh = createEngine().ingest([tiny, ...months]);
  eq(ledgerOf(s), ledgerOf(fresh));
  eq(s.run.files, fresh.run.files);
  eq(s.run.totals, fresh.run.totals);
  // a file whose reading does change is still re-read: a day-first file makes the lenders disagree
  const clash = e.ingest([{ name: 'dmy.csv', text: 'Fecha,Concepto,Importe\n25/01/2026,X,-1.00' }]);
  eq([clash.run.reread, clash.run.files[0].format.dateOrder], [{ count: 1, changed: ['tiny.csv'] }, 'dmy']);
  eq(ledgerOf(clash), ledgerOf(createEngine().ingest([{ name: 'dmy.csv', text: 'Fecha,Concepto,Importe\n25/01/2026,X,-1.00' }, ...months, tiny])));
});

test('run.reread says how many earlier imports were read again and which files changed their reading', () => {
  const e = createEngine(), a = monthFile('a.csv', 1, 12), b = monthFile('b.csv', 1, 28);
  eq(e.state().run.reread, { count: 0, changed: [] });
  e.ingest([a]); e.ingest([a]);
  const settled = e.ingest([b]);
  eq(settled.run.reread, { count: 2, changed: ['a.csv'] }, 'two receipts of one file;');
  eq(settled.run.stages[0].reread, 2);
  eq(e.ingest([b]).run.reread, { count: 0, changed: [] });
  eq(e.setOverride('shop 1-0', 'Travel').run.reread, { count: 0, changed: [] }, 'it describes the last call;');
  eq(e.reset().run.reread, { count: 0, changed: [] });
  ok(Object.isFrozen(settled.run.reread) && Object.isFrozen(settled.run.reread.changed));
  // one call that brings both: the undecided file is read once, under its final reading
  eq(createEngine().ingest([a, b]).run.reread, { count: 0, changed: [] });
});

test('a slice of a typed export without a DEBIT row is read like the whole export once both are imported', () => {
  const head = 'Date,Description,Amount,Type';
  const rows = ['2026-01-05,COFFEE,4.50,DEBIT', '2026-01-06,BANK FEE,2.00,FEE', '2026-01-07,SALARY,2000.00,CREDIT'];
  const whole = { name: 'whole.csv', text: [head, ...rows].join('\n') };
  const slice = { name: 'slice.csv', text: [head, rows[1], rows[2]].join('\n') };
  const view = s => [ledgerOf(s), s.run.quarantine.total, Math.round(s.results.summary.income * 100), Math.round(s.results.summary.expenses * 100)];
  const alone = createEngine().ingest([whole]);
  eq(view(alone), [ledgerOf(alone), 1, 200000, 450]);
  for (const groups of [[[slice, whole]], [[whole, slice]], [[slice], [whole]], [[whole], [slice]]]) {
    const e = createEngine();
    let s;
    for (const g of groups) s = e.ingest(g);
    const label = groups.map(g => g.map(f => f.name).join('+')).join(', then ');
    eq(ledgerOf(s), ledgerOf(alone), `${label}:`);
    const receipt = s.run.files.find(f => f.name === 'slice.csv');
    eq([receipt.format.layout, receipt.rowsRead, receipt.quarantined], ['amount-type', 2, 1], `${label}:`);
    eq(receipt.format.notes, ['amounts take their sign from "Type" as in whole.csv: no row of this file says debit'], `${label}:`);
    eq([s.results.summary.income, s.results.summary.expenses], [2000, 4.5], `${label}:`);
  }
  eq(createEngine().ingest([slice]).run.reread, { count: 0, changed: [] });
  const e = createEngine(); e.ingest([slice]);
  eq(e.ingest([whole]).run.reread, { count: 1, changed: ['slice.csv'] });
  // alone, the slice has nothing to go by and is read as written (a known limit)
  const lone = createEngine().ingest([slice]);
  eq([lone.run.files[0].format.layout, lone.run.files[0].format.notes, lone.results.summary.income], ['amount', [], 2002]);
  // an export whose debits carry their own minus lends "as written": nothing changes, nothing is noted
  const signed = { name: 'signed.csv', text: [head, '2026-02-05,COFFEE,-4.50,DEBIT', '2026-02-07,SALARY,2000.00,CREDIT'].join('\n') };
  const asWritten = createEngine().ingest([slice, signed]);
  eq([asWritten.run.files[0].format.layout, asWritten.run.files[0].format.notes, asWritten.run.reread.count], ['amount', [], 0]);
  // a file with other headers never lends its sign rule
  const otherBank = { name: 'other.csv', text: 'Date,Payee,Amount,Type\n2026-03-05,COFFEE,4.50,DEBIT' };
  eq(createEngine().ingest([slice, otherBank]).run.files[0].format.layout, 'amount');
  // two exports with the same headers that disagree settle nothing, and the receipt says so
  const clash = createEngine().ingest([slice, whole, signed]);
  eq([clash.run.files[0].format.layout, clash.run.files[0].format.notes],
    ['amount', ['amounts read as written: the other files with these headers disagree on whether "Type" gives the sign']]);
});

test('anomalies carry the file and line of their row, like rows() does', () => {
  const lines = [H];
  for (let m = 1; m <= 8; m++) for (let d = 1; d <= 6; d++) lines.push(`2026-${p2(m)}-${p2(d * 4)},CAFE CENTRAL,-${3 + (d % 3)}.50`);
  lines.push('2026-08-27,CAFE CENTRAL,-480.00');
  const e = createEngine();
  e.ingest([{ name: 'first.csv', text: lines.slice(0, 20).join('\n') }]);
  const { results } = e.ingest([{ name: 'second.csv', text: [H, ...lines.slice(20)].join('\n') }]);
  eq(results.anomalies.map(a => [a.description, a.amount, a.file, a.line]), [['CAFE CENTRAL', -480, 'second.csv', 31]]);
  const rows = e.rows({}, { limit: 1e9, order: 'asc' }).rows;
  for (const a of results.anomalies) eq([a.file, a.line], [rows[a.id].file, rows[a.id].line]);
});

test('after a re-import the run gives both quarantine counts: distinct rows, and rows counted once per import', () => {
  const text = [H, '2026-01-02,COFFEE,-3.00', '2026-01-03,WORDS,abc', '2026-02-31,NO SUCH DAY,-1.00'].join('\n');
  const counts = s => [s.run.totals.quarantined, s.run.quarantine.total, s.run.quarantine.sample.length, s.run.quarantine.byReason];
  const e = createEngine();
  const once = e.ingest([{ name: 'bank.csv', text }]);
  eq(counts(once), [2, 2, 2, { bad_amount: 1, impossible_date: 1 }]);
  // the same content again: read and counted again on its receipt, listed once
  const twice = e.ingest([{ name: 'bank.csv', text }]);
  eq(counts(twice), [4, 2, 2, { bad_amount: 1, impossible_date: 1 }]);
  eq(twice.run.files.map(f => [f.rowsRead, f.loaded, f.duplicates, f.quarantined]), [[3, 1, 0, 2], [3, 0, 1, 2]]);
  eq(e.quarantine(0, 10).total, 2);
  // another export under the same name is another file: its rejected rows are its own, even
  // one that sits on the same line with the same text
  const other = [H, '2026-03-02,TEA,-2.00', '2026-01-03,WORDS,abc'].join('\n');
  const third = e.ingest([{ name: 'bank.csv', text: other }]);
  eq(counts(third), [5, 3, 3, { bad_amount: 2, impossible_date: 1 }]);
  eq(third.run.quarantine.sample.map(q => [q.file, q.fileName, q.line, q.reason]),
    [[0, 'bank.csv', 3, 'bad_amount'], [0, 'bank.csv', 4, 'impossible_date'], [2, 'bank.csv', 3, 'bad_amount']]);
  // any order and grouping of the same imports gives the same two counts
  const files = [{ name: 'bank.csv', text }, { name: 'bank.csv', text: other }, { name: 'bank.csv', text }];
  eq(counts(createEngine().ingest(files)).slice(0, 2), [5, 3]);
  eq(counts(createEngine().ingest([...files].reverse())).slice(0, 2), [5, 3]);
});

// ---- columns come from the header alone; a row is read by a rule that looks at that row only ----
const importAll = (files, options) => { const engine = createEngine(options); return engine.ingest(files); };
const contentOf = s => [s.run.ledger.rows, s.run.ledger.checksum, s.results.summary.expenses, s.run.quarantine.total];
const orders = files => [files, [...files].reverse(), [files[1], files[2], files[0]], [files[2], files[0], files[1]]];
const csv = (header, rows) => [header, ...rows].join('\n');

test('overlapping slices of one export rebuild the whole when two columns could be the description', () => {
  // a slice that holds only the two coffees: "Description" is constant in it and "Memo" varies
  const memoHead = 'Date,Description,Memo,Amount';
  const memo = ['2026-01-02,MERCADONA MADRID,CARD 4821,-42.10', '2026-01-03,NETFLIX.COM,CARD 4821,-12.99',
    '2026-01-10,STARBUCKS,CARD 4821 ORDER 771,-4.50', '2026-01-11,STARBUCKS,CARD 4821 ORDER 802,-5.10',
    '2026-01-20,IKEA,CARD 4821,-100.00', '2026-01-21,UBER,CARD 4821,-12.00'];
  // "Merchant Name" is filled on card rows only, so some slices are mostly empty there and some are not
  const nabHead = 'Date,Amount,Transaction Details,Merchant Name';
  const nab = ['02/01/2026,-42.10,V1234 MERCADONA MADRID,Mercadona', '03/01/2026,-12.99,V1234 NETFLIX.COM,Netflix',
    '14/01/2026,-1200.00,INTERNET TRANSFER RENT JAN,', '15/01/2026,2650.00,SALARY ACME PTY LTD,',
    '16/01/2026,-60.00,DIRECT DEBIT ENERGY CO,', '20/01/2026,-100.00,V1234 IKEA,Ikea', '21/01/2026,-35.00,BPAY WATER BILL,'];
  // "Memo" is the bank's boilerplate, the same on most rows and different on a few
  const usHead = '"Date","Transaction","Name","Memo","Amount"';
  const us = Array.from({ length: 9 }, (_, i) => `"2026-01-${p2(10 + i)}","DEBIT","SHOP ${i % 4}","Download from usbank.com.${i > 6 ? ` REF ${i}` : ''}","-${i + 1}.0000"`);
  const cases = [[memoHead, memo, [[0, 4], [2, 4], [2, 6]], 6, 176.69], [nabHead, nab, [[0, 5], [1, 7], [0, 3]], 7, 1450.09],
    [usHead, us, [[0, 6], [5, 9], [7, 9]], 9, 45]];
  for (const [head, rows, cuts, count, spend] of cases) {
    const whole = importAll([{ name: 'whole.csv', text: csv(head, rows) }]);
    eq([whole.run.ledger.rows, whole.results.summary.expenses], [count, spend], head);
    const slices = cuts.map(([from, to], k) => ({ name: `slice-${k}.csv`, text: csv(head, rows.slice(from, to)) }));
    for (const order of orders(slices)) eq(contentOf(importAll(order)), contentOf(whole), `${head}: ${order.map(f => f.name)};`);
    // one call per file, and the whole export on top: nothing new
    const engine = createEngine();
    for (const f of slices) engine.ingest([f]);
    eq(contentOf(engine.state()), contentOf(whole), `${head}: one by one;`);
    eq(engine.ingest([{ name: 'whole.csv', text: csv(head, rows) }]).run.files.at(-1).loaded, 0, `${head}: the whole adds nothing;`);
  }
  // the rent keeps its text, and the merchant totals have no empty merchant
  const rent = parseFile('nab.csv', csv(nabHead, nab));
  eq(descriptionsOf(rent)[2], 'INTERNET TRANSFER RENT JAN');
  eq(importAll([{ name: 'nab.csv', text: csv(nabHead, nab) }]).results.topMerchants.some(m => m.merchant === ''), false);
});

test('overlapping slices agree on the money columns too: the amount cell where it is a number, else debit and credit', () => {
  const head = 'Date,Description,Amount,Debit,Credit';
  const rows = ['2026-01-02,COFFEE,,4.50,', '2026-01-03,TEA,,2.00,', '2026-01-04,PAY,,,1000.00', '2026-01-05,BOOK,-12.00,,',
    '2026-01-06,TAXI,-9.00,,', '2026-01-07,LUNCH,-11.00,,', '2026-01-08,RENT,n/a,900.00,'];
  const whole = importAll([{ name: 'whole.csv', text: csv(head, rows) }]);
  eq([whole.run.ledger.rows, whole.results.summary.expenses, whole.results.summary.income], [7, 938.5, 1000]);
  const slices = [[0, 3], [2, 6], [3, 7]].map(([from, to], k) => ({ name: `s${k}.csv`, text: csv(head, rows.slice(from, to)) }));
  for (const order of orders(slices)) eq(contentOf(importAll(order)), contentOf(whole), `${order.map(f => f.name)};`);
});

test('DR and CR next to a currency are the sign; other letters next to a number are refused', () => {
  const amounts = cells => {
    const r = parseFile('c.csv', csv('Date;Description;Amount', cells.map((c, i) => `2026-01-${p2(i + 1)};row ${i};${c}`)));
    const out = cells.map(() => 'bad_amount');
    for (let i = 0; i < r.n; i++) out[r.line[i] - 2] = r.cents[i] / 100;
    return out;
  };
  eq(amounts(['4.50 € DR', '4.50€ DR', '4.50 DR €', '4.50 £DR', '$4.50 DR', '4.50 $ DR', 'DR € 4.50', '€DR 4.50', '4.50 EUR DR', '4.50 kr DR']),
    Array(10).fill(-4.5));
  eq(amounts(['4.50 € CR', '4.50 CR $', 'CR £ 4.50', 'US$ 4.50 CR']), Array(4).fill(4.5));
  eq(amounts(['4.50 DEB', '4.50 OUT', '4.50 NEG', '4.50 OD', '4.50 DBT', '4.50 abc', '4.50 € OUT', '-4.50 € DR', '4.50 DR CR', '4.50 € $']),
    Array(10).fill('bad_amount'));
  // currencies as before, by code, abbreviation or symbol with a country prefix
  eq(amounts(['4.50 USD', 'MXN 4.50', '4.50 zł', '4.50 Kč', 'A$4.50', 'R$ 4.50', '4.50 Fr']), Array(7).fill(4.5));
});

test('a column that says debit or credit is found by its name, and a row takes the first one that speaks', () => {
  const totals = text => { const s = importAll([{ name: 't.csv', text }]); return [s.results.summary.income, s.results.summary.expenses, s.run.quarantine.total]; };
  const rows = (type, out, back) => `15/01/2026,MERCADONA,${type('POS', out)}\n16/01/2026,ATM MADRID,${type('ATM', out)}\n28/01/2026,SALARY ACME,${type('BGC', back)}`;
  // "Type" says POS / ATM and stands left of the column that says DR / CR
  eq(totals(`Date,Description,Type,Amount,Dr/Cr\n15/01/2026,MERCADONA,POS,42.10,DR\n16/01/2026,ATM MADRID,ATM,50.00,DR\n28/01/2026,SALARY ACME,BGC,2650.00,CR`), [2650, 92.1, 0]);
  eq(mapColumns('Date,Description,Type,Amount,Dr/Cr'.split(',')).types, [4, 2]);
  for (const [header, out, back] of [['Cargo/Abono', 'Cargo', 'Abono'], ['Cargo/Abono', '-', '+'], ['Txn Type', 'DEBIT', 'CREDIT'],
    ['Direction', 'Out', 'In'], ['Sign', '-', '+'], ['Tipo', 'Retiro', 'Depósito']]) {
    const body = rows((_, word) => `${word},${word === out ? '10.00' : '2650.00'}`, out, back);
    eq(totals(`Fecha,Descripción,${header},Importe\n${body}`), [2650, 20, 0], header);
  }
  // "Cargo/Abono" alone is still an amount column, and beside one it is not read as money
  eq([mapColumns(['Fecha', 'Concepto', 'Cargo/Abono']).amount, mapColumns(['Fecha', 'Concepto', 'Cargo/Abono', 'Importe']).amounts], [2, [3]]);
  // beside debit and credit columns a "Type" column has nothing to add: every row loads
  const dc = parseFile('dc.csv', 'Date,Description,Type,Debit,Credit\n2026-01-05,COFFEE,POS,4.50,\n2026-01-06,RENT,DEBIT,900.00,\n2026-01-07,PAY,ACH,,1000.00');
  eq([dc.format.layout, centsOf(dc), reasons(dc)], ['debit-credit', [-450, -90000, 100000], []]);
  // more distinct type words than a byte can count, then a DEBIT: it is still money out
  const many = ['Date,Description,Amount,Type', ...Array.from({ length: 600 }, (_, i) => `2026-01-${p2(1 + (i % 28))},SHOP ${i},-${i + 1}.00,WORD${i}`),
    '2026-02-01,COFFEE,4.50,DEBIT', '2026-02-02,PAY,1000.00,CREDIT'].join('\n');
  const typed = parseFile('many.csv', many);
  eq([typed.format.layout, typed.n, [...typed.cents]], ['amount-type', 2, [-450, 100000]]);
  eq(typed.quarantined.at(-1).detail, 'the amounts in this file take their sign from "Type", and "WORD599" does not say money in or money out');
});

test('yy/mm/dd is read year first when a row proves it, and is neither decided nor silent when none does', () => {
  const at2026 = { currentYear: 2026 };
  const dates = r => Array.from(r.day, iso);
  const yy = rows => csv(H, rows);
  const proven = parseFile('jp.csv', yy(['26/01/05,SEVEN ELEVEN,-680', '26/01/25,SALARY,320000', '26/02/03,RENT,-125000', '26/03/31,LAWSON,-216']), at2026);
  eq([dates(proven), proven.format.dateOrder, proven.format.dateOrderDecided, proven.format.notes, reasons(proven)],
    [['2026-01-05', '2026-01-25', '2026-02-03', '2026-03-31'], 'ymd', true, [], []]);
  eq(dates(parseFile('se.csv', yy(['26-01-05,a,-1', '26-03-31,b,-2']), at2026)), ['2026-01-05', '2026-03-31'], 'dashes too;');
  // no row settles it: read by what the parts look like, not decided, and the receipt says so
  const open = parseFile('jp2.csv', yy(['26/01/05,COFFEE,-4.50', '26/01/13,NETFLIX,-12.99']), at2026);
  eq([dates(open), open.format.dateOrderDecided], [['2026-01-05', '2026-01-13'], false]);
  eq(open.format.notes, ['two-digit dates assumed year-month-day: every date in this file is a real date both ways']);
  const scan = scanFile('jp2.csv', yy(['26/01/05,COFFEE,-4.50', '26/01/13,NETFLIX,-12.99']), at2026);
  eq([scan.evidence.dateOrder, scan.evidence.yearPlace, scan.needs.yearPlace], [null, null, true], 'so it lends its order to nobody;');
  // an ordinary day/month/year file: proven by a row that cannot be year-first, quiet when none is there
  const uk = parseFile('uk.csv', yy(['15/01/26,a,-1', '16/01/26,b,-2', '28/01/26,c,-3']), at2026);
  eq([dates(uk), uk.format.dateOrder, uk.format.dateOrderDecided, uk.format.notes], [['2026-01-15', '2026-01-16', '2026-01-28'], 'dmy', true, []]);
  const early = parseFile('uk2.csv', yy(['15/01/26,a,-1', '16/01/26,b,-2', '17/01/26,c,-3']), at2026);
  eq([dates(early), early.format.dateOrderDecided, early.format.notes], [['2026-01-15', '2026-01-16', '2026-01-17'], false, []]);
  // a hint from a file with the same headers settles an open file, and only an open one
  const hinted = parseFile('jp2.csv', yy(['25/12/20,a,-1', '26/01/02,b,-2']), { ...at2026, yearPlace: 'first', yearPlaceFrom: 'jp.csv' });
  eq([dates(hinted), hinted.format.notes], [['2025-12-20', '2026-01-02'],
    ['two-digit dates read year-month-day as in jp.csv: every date in this file is a real date both ways']]);
  eq(dates(parseFile('uk.csv', yy(['15/01/26,a,-1', '28/01/26,c,-3']), { ...at2026, yearPlace: 'first' })), ['2026-01-15', '2026-01-28']);
  // a two-digit year more than a year ahead is refused, in a file that is otherwise day/month/year
  const ahead = parseFile('a.csv', yy(['15/01/26,a,-1', '16/01/26,b,-2', '30/01/26,c,-3', '31/01/26,d,-4', '15/01/28,e,-5']), at2026);
  eq([dates(ahead), reasons(ahead)], [['2026-01-15', '2026-01-16', '2026-01-30', '2026-01-31'], ['6:bad_date']]);
});

test('slices of a yy/mm/dd export borrow the year place from the slice that proves it, in any order', () => {
  const head = 'Date,Description,Amount';
  const rows = ['26/01/05,SEVEN ELEVEN,-680', '26/01/13,NETFLIX,-990', '26/01/25,SALARY,320000', '26/02/03,RENT,-125000', '26/03/31,LAWSON,-216'];
  const options = { currentYear: 2026 };
  const whole = importAll([{ name: 'whole.csv', text: csv(head, rows) }], options);
  eq([whole.run.ledger.from, whole.run.ledger.to, whole.run.ledger.rows], ['2026-01-05', '2026-03-31', 5]);
  // the first slice alone leans year-first; the second, one row, would be read day/month/year alone
  const slices = [[0, 3], [2, 3], [1, 5]].map(([from, to], k) => ({ name: `s${k}.csv`, text: csv(head, rows.slice(from, to)) }));
  eq(importAll([slices[1]], options).run.ledger.from, '2025-01-26', 'one row, nothing to go on;');
  for (const order of orders(slices)) eq(contentOf(importAll(order, options)), contentOf(whole), `${order.map(f => f.name)};`);
  const engine = createEngine(options);
  engine.ingest([slices[1]]);
  const after = engine.ingest([slices[2]]);
  eq(after.run.reread, { count: 1, changed: ['s1.csv'] });
  eq(after.run.files[0].format.notes, ['two-digit dates read year-month-day as in s2.csv: every date in this file is a real date both ways']);
  // an undecided two-digit file does not lend "day/month" to a file of another bank
  const other = { name: 'other.csv', text: 'Fecha;Concepto;Importe\n01/02/2026;CAFE;-1,50' };
  const mixed = importAll([{ name: 'open.csv', text: csv(head, ['26/01/05,COFFEE,-4.50', '26/01/13,NETFLIX,-12.99']) }, other], options);
  eq(mixed.run.files[1].format.notes, ['date order assumed day/month/year: no date in this file has a day above 12']);
});

test('of two amount columns the one in the account\'s currency is read, and the receipt names the other', () => {
  const billing = parseFile('b.csv', 'Date,Description,Transaction Amount,Transaction Currency,Billing Amount,Billing Currency\n'
    + '01/15/2026,OXXO REFORMA,-842.00,MXN,-42.10,USD\n01/16/2026,NETFLIX,-12.99,USD,-12.99,USD');
  eq([centsOf(billing), billing.format.notes], [[-4210, -1299], ['amounts were read from "Billing Amount"; "Transaction Amount" holds other numbers on 1 rows']]);
  const original = parseFile('o.csv', 'Date,Description,Original Amount,Amount (USD)\n01/15/2026,OXXO REFORMA,-842.00,-42.10');
  eq(centsOf(original), [-4210]);
  // two columns that say the same get no note
  eq(parseFile('s.csv', 'Date,Description,Amount,Instructed Amount\n01/15/2026,OXXO,-42.10,-42.10').format.notes, []);
});

test('cells that used to load and should not: split digits, text after a date, a debit cell that says CR', () => {
  const amount = cell => { const r = parseFile('c.csv', `Date;Description;Amount\n2026-01-05;x;${cell}`); return r.n ? r.cents[0] / 100 : reasons(r)[0]; };
  eq(['12 34', '1 2 3 4', '12.50 3', "12'34", '1 2345', '1234 567'].map(amount), Array(6).fill('2:bad_amount'));
  eq(['1 234', "1'234.50", '12 345 678', '1 234,5', '1 234.56'].map(amount), [1234, 1234.5, 12345678, 1234.5, 1234.56]);
  const date = cell => { const r = parseFile('d.csv', `Date,Description,Amount\n${cell},x,-1`); return r.n ? iso(r.day[0]) : reasons(r)[0]; };
  eq(['05/01/2026 garbage', '05/01/2026 - 07/01/2026', '05/01/2026Tx', '2026-01-05 x'].map(date), Array(4).fill('2:bad_date'));
  eq(['2026-01-05T10:00:00', '2026-01-05 10:00', '2026-01-05T10:00:00.000Z', '2026-01-05 9:05 pm', '2026-01-05T10:00:00+01:00', '2026-01-05 10:00:00 UTC']
    .map(date), Array(6).fill('2026-01-05'));
  const dc = parseFile('dc.csv', 'Date,Details,Debit,Credit\n2026-01-01,A,5.00 CR,\n2026-01-02,B,5.00 DR,\n2026-01-03,C,,7.00 CR');
  eq([centsOf(dc), reasons(dc), dc.quarantined[0].detail], [[-500, 700], ['2:bad_amount'], 'the cell under "Debit" says CR, against its own column']);
});

test('a header that only starts like a date is not the date column when a real one exists', () => {
  const aib = 'Posted Account, Posted Transactions Date, Description1, Description2, Debit Amount, Credit Amount,Balance,Posted Currency,Local Currency Amount\n'
    + '"931012-12345678","15/01/2026","VDP-MERCADONA","","42.10","","1000.00",EUR,"42.10"\n'
    + '"931012-12345678","28/01/2026","","ACME SALARY","","2650.00","3650.00",EUR,"2650.00"';
  const r = parseFile('aib.csv', aib);
  eq([Array.from(r.day, iso), descriptionsOf(r), centsOf(r), reasons(r)], [['2026-01-15', '2026-01-28'], ['VDP-MERCADONA', 'ACME SALARY'], [-4210, 265000], []]);
  eq(mapColumns(['Posted', 'Payee', 'Amount']).date, 0, 'alone, "Posted" is still the date;');
});

test('a file with no money-out row says so, and a file with nothing accepted asks for nothing', () => {
  const NOTE = 'no row of this file was read as money out: if it is a card statement that writes charges without a minus sign, they are counted as income here';
  const card = csv(H, Array.from({ length: 5 }, (_, i) => `2026-01-${p2(i + 1)},SHOP ${i},${i + 1}.00`));
  eq(parseFile('card.csv', card).format.notes, [NOTE]);
  eq(parseFile('four.csv', card.split('\n').slice(0, 5).join('\n')).format.notes, [], 'too few rows to tell;');
  eq(parseFile('ok.csv', `${card}\n2026-01-09,RENT,-900.00`).format.notes, []);
  // nothing accepted: no hint is wanted and no note is written, whatever the header promises
  const empty = scanFile('empty.csv', 'Date,Description,Amount,Type\n');
  const allBad = scanFile('bad.csv', 'Date,Description,Amount,Type\n01/02/26,COFFEE,abc,DEBIT\n03/04/26,TEA,n/a,\n,X,1.50,DEBIT');
  for (const scan of [empty, allBad]) {
    eq(scan.needs, { dateOrder: false, yearPlace: false, decimal: false, signRule: false }, scan.name);
    eq(scan.resolve().format.notes.filter(note => !note.startsWith('most cells')), [], scan.name);
  }
});

test('small engine promises: the last call is named, the sample is frozen, a wrong sign always throws', () => {
  const engine = createEngine();
  let thrown = '';
  try { engine.rows({ sign: 'both' }); } catch (e) { thrown = e.message; }
  ok(/sign must be/.test(thrown), 'on an empty ledger too');
  engine.ingest([{ name: 'a.csv', text: `${H}\n2026-01-05,COFFEE,-4.50\n2026-01-06,TEA,abc` }]);
  eq(engine.handle({ id: 1, op: 'rows', args: [{ sign: 'both' }] }).ok, false);
  const s = engine.setCurrency('USD');
  eq(s.run.op, 'setCurrency');
  ok(Object.isFrozen(s.run.quarantine.sample) && Object.isFrozen(s.run.quarantine.sample[0]));
});

test('a note names its lenders: one by name, two as "and 1 other file", more as "other files"', () => {
  const us = (name, from, to) => ({ name, text: csv(H, Array.from({ length: to - from }, (_, i) => `01/${p2(from + i)}/2026,COFFEE ${from + i},-1.00`)) });
  const noteWith = lenders => importAll([us('open.csv', 1, 9), ...lenders]).run.files[0].format.notes[0];
  const why = ': no date in this file has a day above 12';
  eq(noteWith([us('b.csv', 13, 20)]), `date order month/day/year taken from b.csv${why}`);
  eq(noteWith([us('b.csv', 13, 20), us('a.csv', 14, 22)]), `date order month/day/year taken from a.csv and 1 other file${why}`);
  eq(noteWith([us('b.csv', 13, 20), us('a.csv', 14, 22), us('c.csv', 15, 23)]), `date order month/day/year taken from a.csv and 2 other files${why}`);
});

// ---- bank layouts that used to load wrong: card statements, status, both sides, dates ----
const amountsOf = r => centsOf(r).map(c => c / 100);
const AS_CARD = 'read as a card statement: an amount without a minus sign is money out';

test('a card statement with a Type column of Purchase / Payment is read as one, signed payments or not', () => {
  const head = 'Transaction Date,Description,Category,Type,Amount';
  // Apple Card style: purchases positive, payments negative
  const signed = parseFile('card.csv', csv(head, ['01/15/2026,MERCADONA,Grocery,Purchase,42.10', '01/16/2026,NETFLIX,Other,Purchase,12.99',
    '01/28/2026,ACH DEPOSIT,Payment,Payment,-500.00', '01/29/2026,AMAZON,Shopping,Credit,-19.99', '01/30/2026,INTEREST,Other,Interest,3.10']));
  eq([amountsOf(signed), reasons(signed), signed.format.layout], [[-42.1, -12.99, 500, 19.99, -3.1], [], 'amount']);
  eq(signed.format.notes, [`${AS_CARD} ("Type" says "Purchase" on amounts without a minus sign)`]);
  // every amount unsigned: the words give the direction, and a row without one is a charge
  const unsigned = parseFile('u.csv', csv(head, ['01/15/2026,MERCADONA,Grocery,Sale,42.10', '01/28/2026,PAID,Payment,Payment,500.00',
    '01/29/2026,AMAZON,Shopping,Return,19.99', '01/30/2026,AMAZON,Shopping,Refund,5.00', '01/31/2026,LATE FEE,Fees,Fee,25.00']));
  eq([amountsOf(unsigned), reasons(unsigned)], [[-42.1, 500, 19.99, 5, -25], []]);
  eq(scanFile('card.csv', csv(head, ['01/15/2026,MERCADONA,Grocery,Purchase,42.10'])).evidence.signRule, 'card');
  // a card export that signs its charges (Chase: Sale -42.10, Payment 500.00) is read as written, as before
  const chase = parseFile('chase.csv', csv(head, ['01/15/2026,MERCADONA,Groceries,Sale,-42.10', '01/20/2026,Payment Thank You-Mobile,,Payment,500.00']));
  eq([amountsOf(chase), chase.format.notes, scanFile('c.csv', csv(head, ['01/15/2026,MERCADONA,Groceries,Sale,-42.10'])).evidence.signRule],
    [[-42.1, 500], [], 'written']);
  // "Payment" alone proves nothing: in a current account it is money out
  eq(scanFile('bank.csv', csv(head, ['01/15/2026,RENT,Bills,Payment,-900.00', '01/28/2026,SALARY,Income,Deposit,2000.00'])).evidence.signRule, null);
});

test('card statements without a Type column: known headers, a payment received, CR on credits only', () => {
  // American Express: the header row is enough, even for a slice with no payment in it
  const amex = parseFile('amex.csv', 'Date,Description,Card Member,Account #,Amount\n01/15/2026,MERCADONA,A HOLDER,-51009,42.10\n01/27/2026,REFUND AMAZON,A HOLDER,-51009,-19.99');
  eq([amountsOf(amex), amex.format.notes], [[-42.1, 19.99], [`${AS_CARD} (the headers are those of an American Express export)`]]);
  const apple = parseFile('apple.csv', 'Transaction Date,Clearing Date,Description,Merchant,Category,Type,Amount (USD),Purchased By\n01/15/2026,01/16/2026,MERCADONA 4421,Mercadona,Grocery,Other,42.10,A B');
  eq([amountsOf(apple), apple.format.notes], [[-42.1], [`${AS_CARD} (the headers are those of an Apple Card export)`]]);
  eq(mapColumns('Trans. Date,Post Date,Description,Amount,Category'.split(',')).card, 'Discover');
  eq(mapColumns('Date,Description,Card Member,Debit,Credit'.split(',')).card, null, 'debit and credit columns say the direction themselves;');
  // a plain file: "PAYMENT - THANK YOU" with a minus is a payment the card received
  const plainCard = file('plain.csv', '2026-01-15,MERCADONA,42.10', '2026-01-20,ONLINE PAYMENT - THANK YOU,-500.00', '2026-01-22,REFUND AMAZON,-19.99');
  eq([amountsOf(plainCard), plainCard.format.notes], [[-42.1, 500, 19.99], [`${AS_CARD} (payments to the card are written with a minus sign)`]]);
  const spanish = parseFile('es.csv', 'Fecha;Concepto;Importe\n15/01/2026;MERCADONA;42,10\n20/01/2026;SU PAGO - GRACIAS;-500,00');
  eq(amountsOf(spanish), [-42.1, 500]);
  // a "Category" of "Payments and Credits" says the same as the description
  const byCategory = parseFile('cat.csv', 'Date,Description,Amount,Category\n01/15/2026,MERCADONA,42.10,Supermarkets\n01/20/2026,DIRECTPAY FULL BALANCE,-500.00,Payments and Credits');
  eq(amountsOf(byCategory), [-42.1, 500]);
  // the same payment written as money in, next to signed charges, is an ordinary signed file
  const signed = file('signed.csv', '2026-01-15,MERCADONA,-42.10', '2026-01-20,PAYMENT THANK YOU,500.00');
  eq([amountsOf(signed), signed.format.notes, scanFile('s.csv', csv(H, ['2026-01-15,MERCADONA,-42.10', '2026-01-20,PAYMENT THANK YOU,500.00'])).evidence.signRule],
    [[-42.1, 500], [], 'written']);
  // credits marked CR, nothing else signed: the unmarked amounts are the charges
  const marked = file('cr.csv', '2026-01-15,MERCADONA,42.10', '2026-01-28,PAYMENT,"2,650.00 CR"', '2026-01-29,NETFLIX,12.99');
  eq([amountsOf(marked), marked.format.notes], [[-42.1, 2650, -12.99], [`${AS_CARD} (credits are marked CR and no other amount has a sign)`]]);
  // DR and CR both marked, or a minus somewhere: every cell says its own sign, nothing is turned round
  eq(amountsOf(file('both.csv', '2026-01-15,A,42.10 DR', '2026-01-28,B,50.00 CR', '2026-01-29,C,7.00')), [-42.1, 50, 7]);
  eq(amountsOf(file('minus.csv', '2026-01-15,A,-42.10', '2026-01-28,B,50.00 CR', '2026-01-29,C,7.00')), [-42.1, 50, 7]);
});

test('"Debit" and "Credit" columns of ticks beside an amount column give the sign', () => {
  const head = 'Date,Description,Amount,Debit,Credit';
  const r = parseFile('flags.csv', csv(head, ['2026-01-15,MERCADONA,42.10,Y,', '2026-01-16,NETFLIX,12.99,Yes,', '2026-01-28,ACME,2650.00,,X']));
  eq([amountsOf(r), reasons(r), r.format.layout, r.format.notes], [[-42.1, -12.99, 2650], [], 'amount-type', []]);
  // a row with no tick, or two, is not guessed
  const odd = parseFile('odd.csv', csv(head, ['2026-01-15,MERCADONA,42.10,Y,', '2026-01-16,WHO KNOWS,12.99,,', '2026-01-17,BOTH,5.00,Y,Y', '2026-01-28,ACME,2650.00,,Y']));
  eq([amountsOf(odd), reasons(odd)], [[-42.1, 2650], ['3:bad_amount', '4:bad_amount']]);
  eq(odd.quarantined[0].detail, 'the amounts in this file take their sign from "Debit" and "Credit", and "" does not say money in or money out');
  // amounts under "Debit" and "Credit" are not ticks: such a file is read from its amount column as before
  const numbers = parseFile('n.csv', csv(head, ['2026-01-15,MERCADONA,-42.10,42.10,', '2026-01-28,ACME,2650.00,,2650.00']));
  eq([amountsOf(numbers), numbers.format.layout], [[-42.1, 2650], 'amount']);
});

test('a file that only looks like a card statement is read as one, says it is assumed, and yields to proof', () => {
  const rows = ['2026-01-15,MERCADONA,42.10', '2026-01-16,NETFLIX,12.99', '2026-01-20,ONLINE PAYMENT - THANK YOU,500.00', '2026-01-22,IKEA,19.99'];
  const text = csv(H, rows);
  const scan = scanFile('card.csv', text);
  eq([scan.evidence.signRule, scan.needs.signRule], [null, true]);
  const alone = scan.resolve();
  eq(amountsOf(alone), [-42.1, -12.99, 500, -19.99]);
  eq(alone.format.notes, ['assumed to be a card statement, so an amount without a minus sign was read as money out: '
    + 'no amount has a minus sign and 1 of the 4 rows is a payment to the card']);
  // half the rows are payments: not a card statement, and nothing else in the file says so
  eq(amountsOf(file('half.csv', rows[0], rows[2])), [42.1, 500]);
  // a file with the same headers that proves amounts are signed settles it, in either import order
  const signed = { name: 'signed.csv', text: csv(H, ['2026-02-15,MERCADONA,-42.10', '2026-02-20,PAYMENT THANK YOU,500.00']) };
  for (const order of [[{ name: 'card.csv', text }, signed], [signed, { name: 'card.csv', text }]]) {
    const s = importAll(order);
    eq([s.results.summary.income, s.results.summary.expenses], [1075.08, 42.1]);
  }
  const engine = createEngine();
  engine.ingest([{ name: 'card.csv', text }]);
  eq(engine.ingest([signed]).run.reread, { count: 1, changed: ['card.csv'] });
});

test('slices of a card export are read alike in any order and grouping, and a current account is left alone', () => {
  const rows = ['2026-01-05,MERCADONA,42.10', '2026-01-06,NETFLIX,12.99', '2026-01-09,IKEA,100.00', '2026-01-12,REFUND AMAZON,-19.99',
    '2026-01-20,ONLINE PAYMENT - THANK YOU,-500.00', '2026-01-21,UBER,12.00', '2026-01-25,CAFE,4.50'];
  const whole = { name: 'whole.csv', text: csv(H, rows) };
  // the first slice holds no payment, so nothing in it says what it is
  const slices = [[0, 4], [3, 6], [5, 7]].map(([from, to], k) => ({ name: `s${k}.csv`, text: csv(H, rows.slice(from, to)) }));
  const view = s => [s.run.ledger.rows, s.run.ledger.checksum, s.results.summary.income, s.results.summary.expenses, s.run.quarantine.total];
  const expected = view(importAll([whole]));
  eq(expected.slice(2), [519.99, 171.59, 0]);
  for (const order of orders(slices)) {
    eq(view(importAll(order)), expected, `${order.map(f => f.name)} in one call;`);
    const engine = createEngine();
    let s;
    for (const f of order) s = engine.ingest([f]);
    eq(view(s), expected, `${order.map(f => f.name)} one by one;`);
    eq(s.run.files.find(f => f.name === 's0.csv').format.notes, [`${AS_CARD}, as in s1.csv`]);
    const again = engine.ingest(order);
    eq([view(again), again.run.files.slice(-3).map(f => f.loaded)], [expected, [0, 0, 0]], 're-import adds nothing;');
  }
  // alone, the slice without a payment is read as written, and its receipt says what that may mean
  const lone = importAll([slices[0]]);
  eq([lone.results.summary.income, lone.results.summary.expenses], [155.09, 19.99]);
  // a current account with the same header row has more amounts with a minus than without: it does not borrow
  const bank = { name: 'bank.csv', text: csv(H, ['2026-01-05,RENT,-900.00', '2026-01-06,GAS,-40.00', '2026-01-28,SALARY,2000.00']) };
  const mixed = importAll([whole, bank]);
  eq([mixed.results.summary.income, mixed.results.summary.expenses, mixed.run.files[1].format.notes], [2519.99, 1111.59, []]);
  eq(scanFile(bank.name, bank.text).needs.signRule, false);
  // two files with these headers that prove opposite things: the open slice goes back to "as written" and says why
  const signed = { name: 'signed.csv', text: csv(H, ['2026-02-15,MERCADONA,-42.10', '2026-02-20,PAYMENT THANK YOU,500.00']) };
  const split = importAll([slices[0], whole, signed]);
  eq(split.run.files[0].format.notes, ['amounts read as written: the other files with these headers disagree on how amounts are signed']);
});

test('a file with hardly any money out says so on its receipt', () => {
  const rows = Array.from({ length: 12 }, (_, i) => `2026-01-${p2(i + 1)},SHOP ${i},${i ? '' : '-'}${i + 1}.00`);
  eq(parseFile('few.csv', csv(H, rows)).format.notes, ['only 1 of the 12 rows of this file was read as money out: '
    + 'if it is a card statement that writes charges without a minus sign, they are counted as income here']);
  eq(parseFile('fine.csv', csv(H, [...rows, '2026-01-20,RENT,-900.00'])).format.notes, [], 'two in thirteen is an ordinary account;');
});

test('a Type export that writes debits with and without a minus: slices and the whole agree', () => {
  const head = 'Date,Description,Amount,Type';
  const rows = ['2026-01-05,COFFEE,-4.50,DEBIT', '2026-01-06,TEA,2.00,DEBIT', '2026-01-07,SALARY,2000.00,CREDIT', '2026-01-08,BOOK,12.00,DEBIT'];
  const whole = { name: 'whole.csv', text: csv(head, rows) };
  const view = s => [s.run.ledger.rows, s.run.ledger.checksum, s.results.summary.income, s.results.summary.expenses, s.run.quarantine.total];
  const expected = view(importAll([whole]));
  eq(expected.slice(2), [2000, 18.5, 0]);
  const slices = [[0, 2], [1, 3], [2, 4]].map(([from, to], k) => ({ name: `s${k}.csv`, text: csv(head, rows.slice(from, to)) }));
  for (const order of orders(slices)) eq(view(importAll(order)), expected, `${order.map(f => f.name)};`);
});

test('a Status column: declined and reverted rows are set aside, pending rows are loaded and counted', () => {
  const head = 'Date,Description,Amount,State';
  const r = parseFile('rev.csv', csv(head, ['2026-01-15,COFFEE,-4.50,COMPLETED', '2026-01-16,HOTEL HOLD,-500.00,REVERTED', '2026-01-17,TAXI,-12.00,PENDING',
    '2026-01-18,SHOP,-99.99,Declined', '2026-01-19,TEA,-2.00,', '2026-01-20,FAILED TOPUP,abc,FAILED']));
  eq([amountsOf(r), reasons(r)], [[-4.5, -12, -2], ['3:not_completed', '5:not_completed', '7:not_completed']]);
  eq(r.quarantined[0].detail, 'the row is marked "REVERTED" under "State"');
  eq(r.format.notes, ['1 row is marked pending under "State" and loaded like the others; a later export may show them again with another date or amount']);
  eq(r.rowsRead, r.n + r.quarantined.length);
  const es = parseFile('es.csv', 'Fecha;Concepto;Importe;Estado\n15/01/2026;CAFE;-4,50;Liquidado\n16/01/2026;HOTEL;-500,00;Rechazada');
  eq([amountsOf(es), reasons(es)], [[-4.5], ['3:not_completed']]);
  // a column of that name with other words in it changes nothing
  const us = parseFile('us.csv', 'Date,Description,Amount,State\n2026-01-15,COFFEE,-4.50,CA\n2026-01-16,TEA,-2.00,NY');
  eq([amountsOf(us), us.format.notes], [[-4.5, -2], []]);
  eq([mapColumns(head.split(',')).status, mapColumns(H.split(',')).status], [3, -1]);
});

test('a day/month file with two-digit years is not read year-first because of one row dated years ahead', () => {
  const at2026 = { currentYear: 2026 };
  const dates = r => Array.from(r.day, iso);
  const yy = rows => csv(H, rows);
  const stray = parseFile('uk.csv', yy(['15/01/26,a,-1', '16/01/26,b,-2', '17/01/26,c,-3', '15/01/28,e,-5']), at2026);
  eq([dates(stray), reasons(stray), stray.format.dateOrder], [['2026-01-15', '2026-01-16', '2026-01-17'], ['5:bad_date'], 'dmy']);
  eq(scanFile('uk.csv', yy(['15/01/26,a,-1', '16/01/26,b,-2', '17/01/26,c,-3', '15/01/28,e,-5']), at2026).evidence.yearPlace, null);
  // a year-first file is still proven by the rows that read no other way, few as they are
  const jp = parseFile('jp.csv', yy(['26/01/05,a,-1', '26/01/13,b,-2', '26/02/03,c,-3', '26/03/31,d,-4']), at2026);
  eq([dates(jp), reasons(jp)], [['2026-01-05', '2026-01-13', '2026-02-03', '2026-03-31'], []]);
  // ... and so is one whose every row falls on the same day of the month
  const rent = parseFile('rent.csv', yy(['25/12/31,a,-1', '26/01/31,b,-2']), at2026);
  eq(dates(rent), ['2025-12-31', '2026-01-31']);
});

test('dates with the month as a word, and eight digits in a row', () => {
  const dateOf = cell => { const r = parseFile('d.csv', `${H}\n"${cell}",x,-1`, { currentYear: 2026 }); return r.n ? iso(r.day[0]) : reasons(r)[0]; };
  eq(['05 Jan 2026', '5 January 2026', '05-Jan-2026', '05/ENE/2026', '5 de enero de 2026', '05 Jan 26', '5. Januar 2026', '5 janv. 2026',
    'Jan 5, 2026', 'January 5 2026', '05 Jan 2026 10:30'].map(dateOf), Array(11).fill('2026-01-05'));
  eq(['31 Feb 2026', '05 Foo 2026', 'Jan 2026', '05 Jan', 'Jan 5, 26', '05 Jan 2026 x', '05 Jan 28'].map(dateOf),
    ['2:impossible_date', '2:bad_date', '2:bad_date', '2:bad_date', '2:bad_date', '2:bad_date', '2:bad_date']);
  eq(['20260105', '05012026', '20260105 10:30'].map(dateOf), Array(3).fill('2026-01-05'));
  eq(['2026010', '202601055', '20261305', '20260231'].map(dateOf), ['2:bad_date', '2:bad_date', '2:bad_date', '2:impossible_date']);
  // the word settles day and month, so such a file is decided and asks for nothing
  const named = scanFile('uk.csv', csv(H, ['05 Jan 2026,a,-1', '06 Feb 2026,b,-2']));
  eq([named.evidence.dateOrder, named.needs.dateOrder, named.resolve().format.notes], ['dmy', false, []]);
  eq(scanFile('us.csv', csv(H, ['"Jan 5, 2026",a,-1'])).evidence.dateOrder, 'mdy');
  // eight digits that are not year-month-day follow the file's order of day and month
  const compact = parseFile('c.csv', csv(H, ['05012026,a,-1', '25012026,b,-2']));
  eq([Array.from(compact.day, iso), compact.format.dateOrder], [['2026-01-05', '2026-01-25'], 'dmy']);
  // a named date in a file of numeric ones is read whatever the order of the others
  const mixed = parseFile('m.csv', csv(H, ['2026-01-05,a,-1', '06 Jan 2026,b,-2', '01/07/2026,c,-3']));
  eq([Array.from(mixed.day, iso), reasons(mixed)], [['2026-01-05', '2026-01-06'], ['4:bad_date']]);
});

test('headers that used to be refused: title lines above them, pipes, French, three bank exports', () => {
  const titled = parseFile('t.csv', `Account statement 2026\nAccount: 1234\n\n${H}\n2026-01-05,COFFEE,-4.50\n2026-01-06,TEA,abc`);
  eq([amountsOf(titled), reasons(titled), [...titled.line], titled.rowsRead], [[-4.5], ['6:bad_amount'], [5], 2]);
  eq(titled.format.notes, ['2 lines of text above the header row were not read as rows']);
  // a file with no header at all is refused as before, for what its first line lacks
  let message = '';
  try { parseFile('none.csv', 'foo,bar\n1,2\n3,4'); } catch (e) { message = e.message; }
  eq(message, 'Could not find a date column. Expected a header like "Date". The headers in none.csv are: "foo", "bar".');
  // ... however long it is: the search stops after ten lines, and the chunks it arrives in do not matter
  const long = `title\n${Array.from({ length: 12 }, (_, i) => `x${i},y`).join('\n')}\n${H}\n2026-01-05,COFFEE,-4.50`;
  for (const size of [1, 7, 1000]) {
    const parser = createFileParser('long.csv');
    for (let at = 0; at < long.length; at += size) parser.push(long.slice(at, at + size));
    let refused = '';
    try { parser.finish(); } catch (e) { refused = e.message; }
    eq(refused, 'Could not find a date column. Expected a header like "Date". The headers in long.csv are: "title".');
  }
  const piped = parseFile('p.csv', 'Date|Description|Amount\n2026-01-05|COFFEE, LARGE|-4.50');
  eq([piped.format.delimiter, descriptionsOf(piped), amountsOf(piped)], ['|', ['COFFEE, LARGE'], [-4.5]]);
  const fr = parseFile('fr.csv', 'Date;Libellé;Débit;Crédit\n05/01/2026;CARTE CARREFOUR;42,10;\n28/01/2026;VIREMENT SALAIRE;;2650,00');
  eq([descriptionsOf(fr), amountsOf(fr)], [['CARTE CARREFOUR', 'VIREMENT SALAIRE'], [-42.1, 2650]]);
  eq(amountsOf(parseFile('fr2.csv', 'Date opération;Libellé;Montant\n15/01/2026;CARTE CARREFOUR;-42,10')), [-42.1]);
  const columns = h => { const m = mapColumns(h.split(';')); return [m.date, m.descriptions, m.amount]; };
  eq(columns('Date;Counter Party;Reference;Type;Amount (GBP);Balance (GBP);Spending Category;Notes'), [0, [1], 4], 'Starling;');
  eq(columns('Fecha;Fecha valor;Movimiento;Más datos;Importe;Saldo'), [0, [2], 4], 'CaixaBank;');
  eq(columns('F. VALOR;CATEGORÍA;SUBCATEGORÍA;DESCRIPCIÓN;COMENTARIO;IMAGEN;IMPORTE (€);SALDO (€)'), [0, [3], 6], 'ING Spain;');
  // "Movimiento" and "Counterparty" stay second to a header that says description
  eq(columns('Fecha;F.Valor;Concepto;Movimiento;Importe;Divisa;Disponible;Divisa;Observaciones').slice(1), [[2, 3], 4]);
  eq(columns('Date;Name / Description;Account;Counterparty;Code;Debit/credit;Amount (EUR)').slice(1), [[1, 3], 6]);
  // the yen sign that is a letter is a currency like any other
  eq(amountsOf(parseFile('jp.csv', `${H}\n2026/01/05,SEVEN ELEVEN,-680円\n2026/01/06,SALARY,"320,000円"`)), [-680, 320000]);
});

// ---- found by the release patrol ----

test('one transfer that says "pago ... gracias" does not turn a current account into a card statement', () => {
  // Bizum and Zelle memos are free text; most amounts of the account have a minus, so it is not a card
  const account = ['05/01/2026;MERCADONA MADRID;-42,10', '13/01/2026;NETFLIX.COM;-12,99',
    '15/01/2026;BIZUM PAGO CENA GRACIAS;-20,00', '28/01/2026;NOMINA ACME SL;2.650,00',
    '03/02/2026;ALQUILER PISO;-1.234,56', '14/02/2026;CAFE BAR;-4,50'];
  const es = parseFile('es.csv', csv('Fecha;Concepto;Importe', account));
  eq([amountsOf(es), es.format.notes], [[-42.1, -12.99, -20, 2650, -1234.56, -4.5], []]);
  const scan = scanFile('es.csv', csv('Fecha;Concepto;Importe', account));
  eq([scan.evidence.signRule, scan.needs.signRule], [null, false], 'it proves nothing and borrows nothing;');
  const zelle = '2026-01-15,ZELLE PAYMENT TO JOHN THANK YOU FOR DINNER,-20.00';
  const en = file('en.csv', '2026-01-05,TESCO,-42.10', zelle, '2026-01-16,RENT,-900.00', '2026-01-28,SALARY,2650.00');
  eq(amountsOf(en), [-42.1, -20, -900, 2650]);
  // ... and it lends nothing: a second export with the same headers stays as written too
  const first = { name: 'en.csv', text: csv(H, ['2026-01-05,TESCO,-42.10', zelle, '2026-01-16,RENT,-900.00']) };
  const later = { name: 'later.csv', text: csv(H, ['2026-03-05,TESCO,-10.00', '2026-03-28,SALARY,2650.00']) };
  const both = importAll([first, later]);
  eq([both.results.summary.income, both.results.summary.expenses], [2650, 972.1]);
  // a card statement is still one: its charges have no minus, the payment and a refund do
  const card = file('card.csv', '2026-01-15,MERCADONA,42.10', '2026-01-16,NETFLIX,12.99',
    '2026-01-20,PAYMENT - THANK YOU,-500.00', '2026-01-22,REFUND AMAZON,-19.99');
  eq(amountsOf(card), [-42.1, -12.99, 500, 19.99]);
});

test('a slice of a typed export is not proven signed by a credit row that has a minus', () => {
  // the whole export signs by its Type column and sets "CREDIT,-5.00" aside (two signs); so must the slice
  const head = 'Posted Date,Payee,Type,Amount';
  const rows = ['01/15/2026,MERCADONA,DEBIT,42.10', '01/20/2026,PAYMENT - THANK YOU,CREDIT,500.00',
    '01/21/2026,REVERSAL,CREDIT,-5.00'];
  const whole = { name: 'whole.csv', text: csv(head, rows) };
  const slice = { name: 'slice.csv', text: csv(head, rows.slice(1)) };
  eq(scanFile('slice.csv', slice.text).evidence.signRule, null);
  for (const order of [[whole, slice], [slice, whole]]) {
    const s = importAll(order);
    const { income, expenses } = s.results.summary;
    eq([s.run.ledger.rows, s.run.quarantine.total, income, expenses], [2, 2, 500, 42.1]);
  }
});

test('a very long description full of "payment" is checked for a card payment in linear time', () => {
  const long = 'payment '.repeat(60000);   // 480,000 characters, and never a "thank you"
  const thanks = 'thank you '.repeat(60000);
  const started = Date.now();
  const r = file('long.csv', `2026-01-05,${long},-1.00`, `2026-01-06,${thanks},-2.00`, '2026-01-07,PAYMENT THANK YOU,3.00');
  ok(Date.now() - started < 1500, `reading took ${Date.now() - started} ms`);
  eq(amountsOf(r), [-1, -2, 3]);
  const said = ['PAYMENT - THANK YOU', 'Thank you for your payment', 'PAGO RECIBIDO', 'PYMT RECEIVED',
    'EPAYMENT THANK YOU', 'THANK YOU', 'PAYMENT'];
  eq(said.map(isPaymentToCard), [true, true, true, true, false, false, false]);
});

test('a "Status" column is read for declined rows also when a "State" column stands before it', () => {
  const head = 'Date,Description,City,State,Status,Amount';
  eq(mapColumns(head.split(',')).status, 4);
  const rows = ['2026-01-05,TESCO,FRESNO,CA,Posted,-42.10', '2026-01-06,SHELL,ALBANY,NY,Declined,-12.10'];
  const r = parseFile('s.csv', csv(head, rows));
  eq([amountsOf(r), reasons(r)], [[-42.1], ['3:not_completed']]);
  // alone, "State" is still read: Revolut writes REVERTED there
  eq(mapColumns('Date,Description,State,Amount'.split(',')).status, 2);
});

// ---- gaps found by hand-run mutation testing of the sign rule and the header search ----

test('a current account with a "Type" column is not turned upside down by a card export with the same headers', () => {
  // the card export proves CARD; the account has the column but most of its amounts have a minus
  const head = 'Date,Description,Type,Amount';
  const card = { name: 'card.csv', text: csv(head, ['2026-01-05,AMAZON,Purchase,42.10', '2026-01-06,SHELL,Purchase,30.00',
    '2026-01-07,PAYMENT,Payment,-72.10']) };
  const account = { name: 'account.csv', text: csv(head, ['2026-02-05,MERCADONA,POS,-42.10', '2026-02-06,RENT,TRANSFER,-900.00',
    '2026-02-07,GYM,POS,-30.00', '2026-02-28,SALARY,TRANSFER,2650.00']) };
  for (const order of [[card, account], [account, card]]) {
    const s = importAll(order);
    eq([s.results.summary.income, s.results.summary.expenses], [2722.1, 1044.2]);
  }
});

test('payment lines with and without a minus in one file prove nothing about its signs', () => {
  const scan = scanFile('mixed.csv', csv(H, ['2026-01-05,AMAZON,42.10', '2026-01-06,NETFLIX,12.99',
    '2026-01-07,PAYMENT - THANK YOU,-500.00', '2026-01-08,PAYMENT RECEIVED,20.00', '2026-01-09,SHELL,30.00']));
  eq(scan.evidence.signRule, null);
});

test('card exports known by their headers: one more column, or debit and credit columns, and it is not that export', () => {
  const discover = 'Trans. Date,Post Date,Description,Amount,Category';
  const rows = ['01/15/2026,01/16/2026,AMAZON,42.10,Shopping', '01/17/2026,01/18/2026,SHELL,30.00,Gas'];
  eq(amountsOf(parseFile('d.csv', csv(discover, rows))), [-42.1, -30]);
  eq(amountsOf(parseFile('d2.csv', csv(`${discover},Memo`, rows.map(row => `${row},`)))), [42.1, 30]);
  eq(mapColumns('Date,Description,Card Member,Amount,Debit,Credit'.split(',')).card, null);
});

test('a "Category" column that says "Purchases" does not make a file a card statement', () => {
  // banks file refunds and income under such categories too; only a type column may say "purchase"
  const r = parseFile('c.csv', csv('Date,Description,Category,Amount',
    ['2026-01-05,AMAZON,Purchases,42.10', '2026-01-06,SALARY,Income,2650.00', '2026-01-07,RENT,Housing,-900.00']));
  eq([amountsOf(r), r.format.notes], [[42.1, 2650, -900], []]);
});

test('nine lines of title text above the header are skipped, ten are not', () => {
  const titled = lines => `${Array.from({ length: lines }, (_, k) => `Title line ${k + 1}`).join('\n')}\n${H}\n2026-01-05,COFFEE,-4.50`;
  eq(amountsOf(parseFile('nine.csv', titled(9))), [-4.5]);
  let refused = '';
  try { parseFile('ten.csv', titled(10)); } catch (e) { refused = e.message; }
  ok(refused.includes('Could not find'), refused);
});
