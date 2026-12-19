// Columns: which header is the date, the description, the money and the debit/credit marker.
//
// The choice is made from the header row alone. Nothing here looks at a data row, so two
// slices of one export always get the same columns, whichever rows each of them holds; that
// is what lets overlapping exports de-duplicate. Where a header cannot settle it, the answer
// is a ranked list and the reader decides per row, by a rule that looks at that row only:
//   - description: the first candidate whose cell is not empty ("Merchant Name" where it is
//     filled, "Transaction Details" on the rows where it is not);
//   - money: the "Amount" cell if it reads as a number, otherwise the debit/credit cells
//     (see `primary` below);
//   - debit/credit marker: the first candidate whose cell says a direction ("Dr/Cr" when the
//     "Type" column says POS or ATM).
// The same holds for the columns that are read beside the three a statement needs: a "Status"
// column, a "Category" column, and the header sets of a few card exports that write charges
// without a minus sign (see `card` below).
//
// Every header is folded (accents off, lower case, punctuation to spaces) and scored per
// role; the best score wins and ties go to the leftmost column. What the scores encode:
//   - an exact name ("Credit", "Amount") beats a header that merely contains the word;
//   - money words count as whole words only: "Checkout Ref" and "Routing" hold no "out";
//   - "in" and "out" are money words only as the last word of a header ("Money In",
//     "Paid out"): "Amount in EUR" is an amount, "In Dispute" is nothing;
//   - a header that also says card, number, account, balance, type, date ... is never a money
//     column ("Credit Card", "Card Number", "Value Date", "Outstanding Balance");
//   - of two amount columns, the one in the account's currency wins: "Billing Amount" and
//     "Amount (USD)" over "Transaction Amount", "Original Amount" and "Foreign Amount";
//   - "Name" and "Payee" beat "Memo", which banks fill with boilerplate;
//   - "Account Name" is a description, and "Posted Account" a date, only when nothing better
//     exists.
// v1's detectColumns (src/csv.js) takes the first header that contains a keyword, which picks
// "Credit Card" as the credit column and "Value Date" as the amount; tests/ingest.test.js
// shows both answers side by side.
//
// Languages: English and Spanish header names, plus the plain German export
// (Buchungstag;Verwendungszweck;Betrag) and the plain French one (Date;Libellé;Montant, or
// Débit and Crédit). Anything else is refused with the headers named.

const wordSet = list => new Set(list.split('|'));

/** A header or cell reduced to lower-case ASCII words: "Fecha Operación" → "fecha operacion". */
export const fold = text => text.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
  .replace(/[^a-z0-9]+/g, ' ').trim();

// ---- names per role ----------------------------------------------------------------------

const DATE_NAMES = wordSet('date|transaction date|trans date|fecha|fecha operacion|fecha de operacion'
  + '|fecha de la operacion|datum|buchungstag|buchungsdatum|booking date|posting date|posted date'
  + '|date posted|posted|booking|f valor|f operacion|date operation|date de l operation');
// The pattern v1 uses, kept so every date header v1 accepts is still accepted.
const DATE_START = /^(transaction\s*)?(date|fecha|datum|posted|booking)/;
const DATE_WORDS = wordSet('date|fecha|datum');
// "Posted Account" and "Booking Reference" start like a date header and are not one.
const NOT_A_DATE = wordSet('account|acct|number|no|ref|reference|currency|amount|balance|by|type|status|id');

const DESCRIPTION_NAMES = new Map([
  ...scored(6, 'description|descripcion|desc|transaction description|concepto|concept|merchant'
    + '|merchant name|payee|payee name|narrative|verwendungszweck|libelle|libelle operation'
    + '|libelle de l operation'),
  ...scored(5, 'details|transaction details|detalle|detalles'),
  ...scored(4.5, 'name'),
  // "Movimiento" names the row in a CaixaBank export and its kind ("Pago con tarjeta") in a
  // BBVA one, where "Concepto" stands beside it and wins.
  ...scored(4, 'memo|movimiento'),
  // who the money went to: the description where nothing describes the row ("Counter Party,
  // Reference" in a Starling export), second to any header that says description
  ...scored(2.5, 'counter party|counterparty'),
]);
const DESCRIPTION_STEM = /^(desc|merchant|payee|concept|detail|narrat|memo)/;
// The pattern v1 uses: the last resort, so a file v1 could map is still mapped.
const DESCRIPTION_ANYWHERE = /(desc|merchant|payee|concept|details|narrative|name|memo)/;
const NOT_A_DESCRIPTION = wordSet('account|acct|card|bank|holder|customer|client|user|branch|file'
  + '|category|type|code|currency|id|number');
// A candidate scoring below this is used only when it is the best one there is; it never
// stands in for a better-named column whose cell is empty ("Merchant Category Code").
const DESCRIPTION_ALTERNATIVE = 2;

// The usual names of the amount column, and looser ones that lose to them ("Value" next to
// "Amount" is something else).
const AMOUNT_NAMES = wordSet('amount|amounts|amt|importe|betrag|monto|montant');
const AMOUNT_WORDS = wordSet('amount|amounts|amt|importe|value|valor|betrag|sum|summe|monto|montant');
// Next to another amount column these say "in the merchant's currency" / "in the account's".
const FOREIGN_AMOUNT = wordSet('original|foreign|transaction|local|instructed|source|merchant|exchange');
const ACCOUNT_AMOUNT = wordSet('billing|billed|settled|settlement|posted|home|base');
const DEBIT_WORDS = wordSet('debit|debits|debito|debitos|withdrawal|withdrawals|withdrawn|outflow'
  + '|cargo|cargos|debe|soll|retiro|retiros|salida|salidas|gasto|gastos|egreso|egresos');
const CREDIT_WORDS = wordSet('credit|credits|credito|creditos|deposit|deposits|inflow|abono|abonos'
  + '|haber|haben|deposito|depositos|entrada|entradas|ingreso|ingresos');
const NOT_MONEY = wordSet('card|number|no|nr|num|id|ref|reference|account|acct|type|tipo|code|limit'
  + '|score|balance|saldo|name|currency|category|rate|status|time|indicator|flag');
const NOT_MONEY_ANYWHERE = /card|balance|saldo|number|limit|date/;
// Score of a header that names both directions ("Debit/Credit", "Cargo/Abono", "In/Out"): an
// amount column if it is the best there is, otherwise the marker next to the amount.
const BOTH_WAYS = 2;

// Headers of a column that says which way the money went. The first list is columns that
// exist for that purpose; a plain "Type" often holds POS / ATM / FEE instead, so it ranks
// below them.
const MARKER_NAMES = wordSet('dr cr|cr dr|debit credit|credit debit|d c|c d|dc|indicator'
  + '|debit credit indicator|credit debit indicator|cargo abono|abono cargo|direction|sign|signo'
  + '|in out|out in|debit or credit|credit or debit');
const TYPE_NAMES = wordSet('type|tipo|transaction type|trans type|tran type|txn type|tipo de movimiento'
  + '|tipo movimiento|tipo de transaccion');
// What a cell of such a column may say (folded). Anything else is "does not say".
const SAYS_OUT = wordSet('debit|dr|db|d|withdrawal|cargo|debito|out|retiro|salida|egreso|money out|paid out');
const SAYS_IN = wordSet('credit|cr|c|deposit|abono|credito|in|deposito|entrada|ingreso|money in|paid in');


// Words of a card statement. They are weaker than debit and credit: "Payment" is money in on
// a card and money out of a current account, and a seller's export says "Sale" for money in.
// So they never sign a row by themselves; they count as evidence of how a file writes its
// charges, and sign rows only in a file that is read as a card statement (sign-rule.js).
const SAYS_CHARGE = wordSet('purchase|purchases|sale|sales|compra|compras');
const SAYS_PAID_BACK = wordSet('payment|payments|pago|pagos|refund|refunds|return|returns|devolucion'
  + '|devoluciones|reembolso|reembolsos');
// Phrases only a card statement uses for a payment it received, in a type or category cell
// and in a description.
const SAYS_PAYMENT_RECEIVED = wordSet('payments and credits|payment credit|payments credits'
  + '|payment thank you|payment received|pago recibido');
// A payment word followed by thanks or "received", or thanks followed by a payment word. Each
// word is searched for on its own: one pattern with ".*" between the two starts again at every
// "payment" of a description that never says thanks, which is quadratic in its length.
// (The two words may also stand on different lines of a cell that holds a line break.)
const PAYMENT_WORD = /\b(?:payment|pymt|pmt|pago)\b/i;
const THANKS = /\b(?:thank\s*you|gracias)\b/i;
const THANKS_OR_RECEIVED = /\b(?:thank\s*you|gracias|received|recibido)\b/i;
export const CHARGE = -1, PAID_BACK = 1, PAYMENT_TO_CARD = 2;

// A "Status" column. Rows it marks as never completed moved no money; rows it marks as
// pending may still change. Every other word (posted, cleared, completed, gebucht) is a row
// like any other.
const STATUS_NAMES = wordSet('status|state|estado|transaction status|txn status|trans status'
  + '|payment status|booking status|estado de la operacion|estado del movimiento');
const SAYS_NOT_COMPLETED = wordSet('declined|reverted|failed|cancelled|canceled|rejected|voided|void'
  + '|denied|rechazado|rechazada|cancelado|cancelada|fallido|fallida|denegado|denegada|anulado'
  + '|anulada|abgelehnt|storniert');
const SAYS_PENDING = wordSet('pending|pendiente|authorised|authorized|on hold|hold|vorgemerkt');
export const COMPLETED = 0, PENDING = 1, NOT_COMPLETED = 2;

const CATEGORY_NAMES = wordSet('category|categoria|subcategory|subcategoria|transaction category');

// What stands for "yes" in a column named "Debit" or "Credit" that holds flags, not amounts.
const FLAG_WORDS = wordSet('y|yes|x|true|s|si');

// Card exports that write a charge as a positive amount and a payment as a negative one, and
// can be told by their headers alone. Each entry: the name shown on the receipt, and a test
// on the set of folded headers.
const CARD_EXPORTS = [
  { name: 'American Express', matches: headers => headers.has('card member') },
  { name: 'Apple Card', matches: headers => headers.has('clearing date') && headers.has('purchased by') },
  {
    name: 'Discover',
    matches: headers => headers.size === 5
      && ['trans date', 'post date', 'description', 'amount', 'category'].every(name => headers.has(name)),
  },
];

function scored(score, names) { return names.split('|').map(name => [name, score]); }

/** -1 if a cell of a "Type" or "Dr/Cr" column says money out, 1 if it says money in, 0 if neither. */
export function typeSign(cell) {
  const said = fold(cell);
  if (said === '') {
    const mark = cell.trim();
    return mark === '-' || mark === '\u2212' ? -1 : mark === '+' ? 1 : 0;
  }
  return SAYS_OUT.has(said) ? -1 : SAYS_IN.has(said) ? 1 : 0;
}

/** What a cell of a type or category column says in the words of a card statement: CHARGE,
 *  PAID_BACK, PAYMENT_TO_CARD (a phrase only a card statement uses), or 0. */
export function cardWord(cell) {
  const said = fold(cell);
  if (SAYS_CHARGE.has(said)) return CHARGE;
  if (SAYS_PAYMENT_RECEIVED.has(said)) return PAYMENT_TO_CARD;
  return SAYS_PAID_BACK.has(said) ? PAID_BACK : 0;
}

/** Whether a description is a card's line for a payment it received ("PAYMENT - THANK YOU"). */
export function isPaymentToCard(description) {
  const after = (first, then) => {
    const found = first.exec(description);
    return found !== null && then.test(description.slice(found.index + found[0].length));
  };
  return after(PAYMENT_WORD, THANKS_OR_RECEIVED) || after(THANKS, PAYMENT_WORD);
}

/** COMPLETED, PENDING or NOT_COMPLETED: what a cell of a "Status" column says. */
export function statusOf(cell) {
  const said = fold(cell);
  return SAYS_NOT_COMPLETED.has(said) ? NOT_COMPLETED : SAYS_PENDING.has(said) ? PENDING : COMPLETED;
}

/** Whether a cell under "Debit" or "Credit" is a tick ("Y", "X", "Yes") and not an amount. */
export function isFlag(cell) {
  const mark = cell.trim();
  return mark === '✓' || mark === '✔' || FLAG_WORDS.has(fold(mark));
}

function dateScore(header, folded) {
  if (DATE_NAMES.has(folded)) return 4;
  const words = folded.split(' ');
  if (DATE_START.test(folded) || DATE_START.test(header.trim().toLowerCase())) {
    return words.some(word => NOT_A_DATE.has(word)) && !words.some(word => DATE_WORDS.has(word)) ? 1 : 3;
  }
  return words.some(word => DATE_WORDS.has(word)) ? 2 : 0;
}

function descriptionScore(header, folded) {
  if (DESCRIPTION_NAMES.has(folded)) return DESCRIPTION_NAMES.get(folded);
  const words = folded.split(' ');
  if (!words.some(word => NOT_A_DESCRIPTION.has(word))) {
    if (words.some(word => DESCRIPTION_STEM.test(word))) return 3;
    if (words.includes('name')) return 2;
  }
  return DESCRIPTION_ANYWHERE.test(header.toLowerCase()) ? 1 : 0;
}

/**
 * { role: 'amount' | 'debit' | 'credit', score } of a header as a money column, or null.
 * The caller has already ruled out date-like headers.
 */
function moneyRole(folded) {
  if (!folded) return null;
  const words = folded.split(' ');
  if (words.some(word => NOT_MONEY.has(word))) return null;
  // "in" and "out" are too common to count anywhere in a header: only as its last word, or
  // when the header is nothing but the pair ("In/Out").
  const last = words[words.length - 1];
  const onlyInOut = words.every(word => word === 'in' || word === 'out');
  const saysOut = last === 'out' || (onlyInOut && words.includes('out'));
  const saysIn = last === 'in' || (onlyInOut && words.includes('in'));
  const debit = saysOut || words.some(word => DEBIT_WORDS.has(word));
  const credit = saysIn || words.some(word => CREDIT_WORDS.has(word));
  const score = words.length === 1 ? 4 : 3;
  if (debit && credit) return { role: 'amount', score: BOTH_WAYS };
  if (debit) return { role: 'debit', score };                 // "Debit Amount" is a debit column
  if (credit) return { role: 'credit', score };
  if (words.some(word => AMOUNT_WORDS.has(word))) {
    if (words.length === 1) return { role: 'amount', score: AMOUNT_NAMES.has(folded) ? 4 : 3.75 };
    if (words.some(word => ACCOUNT_AMOUNT.has(word))) return { role: 'amount', score: 3.5 };
    return { role: 'amount', score: words.some(word => FOREIGN_AMOUNT.has(word)) ? 2.5 : 3 };
  }
  if (NOT_MONEY_ANYWHERE.test(folded)) return null;
  if (/debit|withdraw|cargo/.test(folded)) return { role: 'debit', score: 1 };   // "Withdrawals2026"
  if (/credit|deposit|abono/.test(folded)) return { role: 'credit', score: 1 };
  if (/^(amount|importe|betrag)/.test(folded)) return { role: 'amount', score: 1 };
  return null;
}

/** 2 for a header that exists to say debit or credit, 1 for a "Type" column, else 0. */
function markerScore(folded) {
  return MARKER_NAMES.has(folded) ? 2 : TYPE_NAMES.has(folded) ? 1 : 0;
}

/**
 * Header cells → the columns a statement needs, and the ones that are read beside them:
 *   { date, descriptions: number[], amount, amounts: number[], debit, credit,
 *     primary: 'amount' | 'debit-credit', types: number[], categories: number[],
 *     status, card }
 * date, amount, debit and credit are column indices, -1 for a money column the file does not
 * have (at least one of the three exists). The lists are ranked, best first:
 *   descriptions  a row's description is its first non-empty cell among these
 *   amounts       every header that names an amount; `amount` is amounts[0]
 *   types         columns that may say debit or credit; a row takes the first that does
 *   categories    "Category" columns: read only for the words of a card statement
 * status is the column that says pending or declined, or -1. card is the name of a card
 * export known by its headers to write charges without a minus sign, or null.
 * primary says which money cells a row is read from when the file has both an amount and
 * debit/credit columns: 'amount' means the amount cell, and the debit/credit cells on a row
 * where it is empty or not a number; 'debit-credit' means those two only (the amount column
 * is then a second-rate one, like "Local Currency Amount" beside "Debit Amount").
 * Throws when a role has no column at all; the three messages are the ones v1 shows.
 */
export function mapColumns(headers) {
  const names = headers.map(header => String(header));
  const folded = names.map(fold);
  const ranked = (score, taken) => names
    .map((name, column) => ({ column, score: taken.includes(column) ? 0 : score(name, folded[column], column) }))
    .filter(entry => entry.score > 0)
    .sort((a, b) => b.score - a.score || a.column - b.column);

  const dates = ranked(dateScore, []);
  if (!dates.length) throw new Error('Could not find a date column. Expected a header like "Date".');
  const date = dates[0].column;

  const described = ranked(descriptionScore, [date]);
  if (!described.length) {
    throw new Error('Could not find a description column (e.g. "Description", "Merchant").');
  }

  const taken = [date, described[0].column];
  const moneyScore = role => (name, foldedName) => {
    if (dateScore(name, foldedName) > 0) return 0;            // a date-like header is never money
    const money = moneyRole(foldedName);
    return money && money.role === role ? money.score : 0;
  };
  let amounts = ranked(moneyScore('amount'), taken);
  const debits = ranked(moneyScore('debit'), taken), credits = ranked(moneyScore('credit'), taken);
  if (!amounts.length && !debits.length && !credits.length) {
    throw new Error('Could not find an amount column (e.g. "Amount", or "Debit"/"Credit").');
  }
  // "Cargo/Abono" beside "Importe" is the marker, not a second amount.
  const markers = amounts.length && amounts[0].score > BOTH_WAYS
    ? amounts.filter(entry => entry.score === BOTH_WAYS).map(entry => entry.column) : [];
  amounts = amounts.filter(entry => !markers.includes(entry.column));

  const sideScore = Math.max(debits.length ? debits[0].score : 0, credits.length ? credits[0].score : 0);
  const primary = amounts.length && amounts[0].score >= sideScore ? 'amount' : 'debit-credit';
  const columnsOf = entries => entries.map(entry => entry.column);
  const money = [...columnsOf(amounts), ...columnsOf(debits), ...columnsOf(credits)];

  const types = ranked((name, foldedName, column) => (markers.includes(column) ? 2 : markerScore(foldedName)),
    [...taken, ...money]).map(entry => entry.column);

  const descriptions = described
    .filter((entry, rank) => rank === 0
      || (entry.score >= DESCRIPTION_ALTERNATIVE && !money.includes(entry.column) && !types.includes(entry.column)))
    .map(entry => entry.column);

  const used = [date, ...descriptions, ...money, ...types];
  const named = wanted => columnsOf(ranked((name, foldedName) => (wanted.has(foldedName) ? 1 : 0), used));
  // "State" is also where an export keeps the merchant's state (CA, NY): beside a column
  // that says status in its name, that one is the status.
  const statusLike = named(STATUS_NAMES);
  const statuses = [...statusLike.filter(column => folded[column].includes('status')), ...statusLike];
  const amount = amounts.length ? amounts[0].column : -1;
  const debit = debits.length ? debits[0].column : -1, credit = credits.length ? credits[0].column : -1;
  // a known card export is one signed amount column; with debit and credit columns the
  // direction is already in the header
  const headerSet = new Set(folded);
  const cardExport = amount !== -1 && debit === -1 && credit === -1
    ? CARD_EXPORTS.find(known => known.matches(headerSet)) : undefined;

  return {
    date, descriptions,
    amount, amounts: columnsOf(amounts), debit, credit,
    primary, types, categories: named(CATEGORY_NAMES),
    status: statuses.length ? statuses[0] : -1,
    card: cardExport ? cardExport.name : null,
  };
}
