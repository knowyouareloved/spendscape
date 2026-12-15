// Property tests for ingest + ledger over seeded messy inputs.
// One statement is cut into overlapping windows, each window is written the way a
// different bank would export it (ISO / Spanish / US debit-credit, LF or CRLF), malformed
// rows are slipped in, and the files are imported in a shuffled order. Whatever the cut,
// the formats and the order, the ledger must be exactly the statement, and every row of
// every file must be accounted for.
import { test, eq, ok } from './harness.js';
import { parseFile, createFileParser } from '../src/engine/ingest.js';
import { emptyLedger, mergeFile } from '../src/engine/ledger.js';
import { createEngine } from '../src/engine/engine.js';
import { mulberry32, generateRows, formatRows } from '../bench/gen.mjs';

const SEEDS = 60;
const BAD = {
  iso: ['2026-13-45,"NOT A DATE",-1.00', '2026-02-31,"IMPOSSIBLE",-1.00', '2026-01-05,"NO AMOUNT",abc', '2026-01-05,"ZERO",0.00', 'just one field'],
  es: ['31/02/2026;IMPOSIBLE;-1,00', '05/01/2026;SIN IMPORTE;n/d', '05/01/2026;CERO;0,00', '05/01/2026;DEMASIADAS;COLUMNAS;-1,00', ';SIN FECHA;-1,00'],
  us: ['02/31/2026,IMPOSSIBLE,1.00,', '01/05/2026,NO AMOUNT,abc,', '01/05/2026,ZERO,0.00,', 'just one field', ',NO DATE,1.00,'],
};
const content = l => ({ n: l.n, day: [...l.day], cents: [...l.cents], desc: [...l.desc], dict: l.dict, checksum: l.checksum });
const merge = files => files.reduce((acc, f) => {
  const { ledger, receipt } = mergeFile(acc.ledger, f);
  return { ledger, receipts: [...acc.receipts, receipt] };
}, { ledger: emptyLedger(), receipts: [] });
const shuffled = (xs, rand) => {
  const a = [...xs];
  for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(rand() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; }
  return a;
};

/** One seeded scenario: the statement's rows and the messy files cut from it. */
function scenario(seed) {
  const rand = mulberry32(seed * 104729 + 7);
  const rows = generateRows({ rows: 500, years: 1, seed, refShare: 0.3 });
  const k = 2 + Math.floor(rand() * 3), step = Math.ceil(rows.length / k);
  const files = [];
  let injected = 0;
  for (let i = 0; i < k; i++) {
    // windows cover every row and overlap their neighbours by up to half a step
    const from = Math.max(0, i * step - Math.floor(rand() * step * 0.5));
    const to = Math.min(rows.length, (i + 1) * step + Math.floor(rand() * step * 0.5));
    const part = rows.slice(from, to);
    const format = ['iso', 'es', 'us'][Math.floor(rand() * 3)];
    const extraLines = [];
    const dirt = Math.floor(rand() * 5);
    for (let d = 0; d < dirt; d++) {
      extraLines.push({ before: 1 + Math.floor(rand() * (part.length - 1)), raw: BAD[format][Math.floor(rand() * BAD[format].length)] });
    }
    injected += dirt;
    const text = formatRows(rand() < 0.5 ? part : [...part].reverse(), {   // some banks export newest first
      format, eol: rand() < 0.5 ? '\n' : '\r\n', quoteAll: rand() < 0.3, trailingNewline: rand() < 0.5, extraLines,
    });
    files.push({ name: `export-${seed}-${i}-${format}.csv`, text, good: part.length, dirt });
  }
  return { rows, files, injected, rand };
}
/** The ledger the statement itself gives, written cleanly as one file. */
const truth = rows => merge([parseFile('truth.csv', formatRows(rows))]).ledger;

test(`overlapping exports in mixed formats and any order rebuild the statement exactly (${SEEDS} seeds)`, () => {
  for (let seed = 1; seed <= SEEDS; seed++) {
    const { rows, files, rand } = scenario(seed);
    const expected = content(truth(rows));
    eq(expected.n, rows.length, `seed ${seed}: the clean statement loads completely;`);
    const parsed = files.map(f => parseFile(f.name, f.text));
    const a = merge(shuffled(parsed, rand)).ledger, b = merge(shuffled(parsed, rand)).ledger;
    eq(content(a), expected, `seed ${seed}: ledger differs from the statement;`);
    eq(content(b), expected, `seed ${seed}: a second import order gave a different ledger;`);
  }
});

test(`every row of every file is accounted for, and exactly the seeded bad rows are quarantined (${SEEDS} seeds)`, () => {
  for (let seed = 1; seed <= SEEDS; seed++) {
    const { rows, files, injected, rand } = scenario(seed);
    const parsed = files.map(f => parseFile(f.name, f.text));
    parsed.forEach((p, i) => {
      eq(p.rowsRead, files[i].good + files[i].dirt, `seed ${seed} file ${i}: rows read;`);
      eq(p.quarantined.length, files[i].dirt, `seed ${seed} file ${i}: quarantined ${JSON.stringify(p.quarantined.map(q => q.reason))};`);
    });
    const { ledger, receipts } = merge(shuffled(parsed, rand));
    for (const r of receipts) eq(r.rowsRead, r.loaded + r.duplicates + r.quarantined, `seed ${seed} ${r.name}: receipt identity;`);
    const sum = key => receipts.reduce((acc, r) => acc + r[key], 0);
    eq(sum('loaded'), rows.length, `seed ${seed}: rows loaded across files;`);
    eq(sum('quarantined'), injected, `seed ${seed}: quarantined across files;`);
    eq(ledger.quarantine.length, injected, `seed ${seed}: quarantine list;`);
  }
});

test('importing everything a second time loads nothing and leaves the checksum alone', () => {
  for (let seed = 1; seed <= 20; seed++) {
    const { files } = scenario(seed);
    const parsed = files.map(f => parseFile(f.name, f.text));
    const once = merge(parsed), twice = merge([...parsed, ...parsed]);
    eq(twice.ledger.checksum, once.ledger.checksum, `seed ${seed};`);
    eq(twice.receipts.slice(parsed.length).map(r => r.loaded), parsed.map(() => 0), `seed ${seed}: second pass loaded rows;`);
  }
});

test('feeding a messy file to the parser in arbitrary chunks gives the identical result', () => {
  const plain = r => ({ ...r, day: [...r.day], cents: [...r.cents], desc: [...r.desc], line: [...r.line] });
  for (let seed = 1; seed <= 20; seed++) {
    const { files, rand } = scenario(seed);
    for (const f of files) {
      const whole = plain(parseFile(f.name, f.text));
      const p = createFileParser(f.name);
      for (let at = 0; at < f.text.length;) {
        const size = 1 + Math.floor(rand() * 400);
        p.push(f.text.slice(at, at + size));
        at += size;
      }
      ok(JSON.stringify(plain(p.finish())) === JSON.stringify(whole), `seed ${seed} ${f.name}: chunked result differs`);
    }
  }
});

// ---- card statements: the sign rule is settled across files, so order and grouping cannot matter ----
// One statement written the way three card exports write it (charges without a minus sign):
// with a Type column, with nothing but a "payment received" line to go by, and with every
// amount unsigned. Slices that hold no telling row borrow from the ones that do. The third
// way proves nothing (the file is only assumed to be a card statement), so its slices are
// held to the invariant, not to the whole export.
const CARD_FORMATS = {
  typed: {
    header: 'Transaction Date,Description,Category,Type,Amount',
    row: t => `${t.date},"${t.description}",Other,${t.cents < 0 ? 'Purchase' : 'Payment'},${(-t.cents / 100).toFixed(2)}`,
  },
  plain: {
    header: 'Date,Description,Amount',
    row: t => `${t.date},"${t.description}",${(-t.cents / 100).toFixed(2)}`,
    payment: day => `${day},PAYMENT RECEIVED - THANK YOU,-250.00`,
  },
  words: {
    header: 'Date,Details,Kind,Amount',
    row: t => `${t.date},"${t.description}",x,${(Math.abs(t.cents) / 100).toFixed(2)}`,
    payment: day => `${day},ONLINE PAYMENT - THANK YOU,x,250.00`,
    assumedOnly: true,
  },
};
function cardScenario(seed) {
  const rand = mulberry32(seed * 7919 + 3);
  const kind = ['typed', 'plain', 'words'][seed % 3];
  const format = CARD_FORMATS[kind];
  // "words" has no way to tell a refund from a charge, so its statement holds charges only
  const all = generateRows({ rows: 120, years: 1, seed, refShare: 0.3 });
  const rows = kind === 'words' ? all.filter(t => t.cents < 0) : all;
  const lines = rows.map(format.row);
  if (format.payment) for (let at = 10; at < rows.length; at += 25) lines.splice(at, 0, format.payment(rows[at].date));
  const text = (from, to) => [format.header, ...lines.slice(from, to)].join('\n');
  const files = [];
  const count = 3 + Math.floor(rand() * 4);
  for (let k = 0; k < count; k++) {
    const from = Math.floor(rand() * lines.length), length = 1 + Math.floor(rand() * 40);
    files.push({ name: `card-${seed}-${k}.csv`, text: text(from, from + length) });
  }
  files.push({ name: `card-${seed}-all.csv`, text: text(0, lines.length) });
  const proven = !format.assumedOnly;
  return { kind, proven, rows, payments: lines.length - rows.length, whole: files[files.length - 1], files, rand };
}
const engineView = (engine, state) => ({
  checksum: state.run.ledger.checksum,
  rows: state.run.ledger.rows,
  summary: state.results.summary,
  quarantine: engine.quarantine(0, 1e6).rows.map(q => `${q.fileName}:${q.line}:${q.reason}`).sort(),
  receipts: state.run.files.map(f => [f.name, f.rowsRead, f.format.layout, f.format.notes]).sort(),
});

test('card statements: slices in any order and grouping give one ledger, the whole export\'s (45 seeds)', () => {
  for (let seed = 1; seed <= 45; seed++) {
    const { kind, proven, rows, payments, whole, files, rand } = cardScenario(seed);
    const alone = createEngine();
    const truth = alone.ingest([whole]);
    eq(truth.run.ledger.rows, rows.length + payments, `seed ${seed} (${kind}): the whole export loads completely;`);
    const spent = rows.reduce((sum, t) => sum + (t.cents < 0 ? -t.cents : 0), 0);
    eq(Math.round(truth.results.summary.expenses * 100), spent, `seed ${seed} (${kind}): charges are money out;`);

    const oneCall = createEngine();
    const expected = engineView(oneCall, oneCall.ingest(shuffled(files, rand)));
    if (proven) {
      eq([expected.checksum, expected.rows], [truth.run.ledger.checksum, truth.run.ledger.rows], `seed ${seed} (${kind}): slices rebuild the whole;`);
    }

    const oneByOne = createEngine();
    let state;
    for (const f of shuffled(files, rand)) state = oneByOne.ingest([f]);
    eq(engineView(oneByOne, state), expected, `seed ${seed} (${kind}): one by one;`);

    const grouped = createEngine();
    const order = shuffled(files, rand);
    for (let at = 0; at < order.length;) {
      const size = 1 + Math.floor(rand() * 3);
      state = grouped.ingest(order.slice(at, at + size));
      at += size;
    }
    eq(engineView(grouped, state), expected, `seed ${seed} (${kind}): grouped;`);

    const again = grouped.ingest(shuffled(files, rand));
    eq(again.run.files.slice(-files.length).map(f => f.loaded), files.map(() => 0), `seed ${seed} (${kind}): a re-import loads nothing;`);
    eq([again.run.ledger.checksum, again.run.quarantine.total], [expected.checksum, expected.quarantine.length], `seed ${seed} (${kind}): a re-import changes nothing;`);
  }
});

test('card statements and current accounts under one header row: any order and grouping give the same result (30 seeds)', () => {
  // The files disagree on purpose: a card export, slices of it with nothing to go by, and a
  // signed account, all with the same headers. What each file is read as may be the default,
  // but it must be the same whatever the order.
  for (let seed = 1; seed <= 30; seed++) {
    const { files: cardFiles, rand } = cardScenario(seed * 3 + 1);          // the "plain" kind
    const bank = generateRows({ rows: 60, years: 1, seed: seed + 500, refShare: 0.3 });
    const bankLines = bank.map(t => `${t.date},"${t.description}",${(t.cents / 100).toFixed(2)}`);
    bankLines.splice(5, 0, `${bank[5].date},PAYMENT RECEIVED - THANK YOU,90.00`);
    const files = [...cardFiles,
      { name: `bank-${seed}.csv`, text: ['Date,Description,Amount', ...bankLines].join('\n') },
      { name: `bank-${seed}-part.csv`, text: ['Date,Description,Amount', ...bankLines.slice(20, 40)].join('\n') }];
    const first = createEngine();
    const expected = engineView(first, first.ingest(files));
    const notesOf = name => expected.receipts.find(receipt => receipt[0] === name)[3];
    ok(notesOf(cardFiles[cardFiles.length - 1].name)[0].startsWith('read as a card statement'), `seed ${seed}: the card export is read as one`);
    eq(notesOf(`bank-${seed}.csv`), [], `seed ${seed}: the account that proves its signs is read as written`);
    for (let round = 0; round < 3; round++) {
      const engine = createEngine();
      const order = shuffled(files, rand);
      let state;
      for (let at = 0; at < order.length;) {
        const size = 1 + Math.floor(rand() * 3);
        state = engine.ingest(order.slice(at, at + size));
        at += size;
      }
      eq(engineView(engine, state), expected, `seed ${seed}, round ${round};`);
    }
  }
});
