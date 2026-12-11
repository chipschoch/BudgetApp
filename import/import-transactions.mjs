#!/usr/bin/env node
// import-quicken.mjs
//
// Imports a transactions.csv (Quicken -> QIF -> CSV) straight into the budget
// database. It does not use the API, so it reproduces the app's rules itself:
//
//   * negative amounts                      -> purchases, split across categories
//   * positive amounts with no category,
//     or in an income category              -> deposits, allocated across the month's plan
//   * positive amounts in any other
//     category (rent in "Delmar", ...)      -> credits to that category (refund-style)
//   * category "[Other Account]"            -> account-to-account transfers
//   * "Opening Balance" rows                -> the account's opening balance (new accounts only)
//
// Safe by default: without --commit it does all the inserts, validates them,
// then ROLLS BACK and reports what would have happened.
//
// Re-running is safe: every imported row gets an import_key, and the database
// already refuses a second row with the same (account, import_key).
//
// Usage
//   npm install pg csv-parse
//   node import-quicken.mjs transactions.csv --account "Checking"            # dry run
//
// Database settings come from the environment or a .env file (found in the current
// directory, next to this script, or in its parent). See "Connection" in --help.
//   node import-transactions.mjs transactions.csv --account "Checking" --commit   # for real
//
// Run with --help for every option.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

const ACCOUNT_TYPES = ['checking', 'savings', 'credit_card', 'cash', 'loan', 'other'];
const INT4_MAX = 2147483647;
const TRANSFER_RE = /^\[(.+)\]$/;

// Category names that mean "income" (Quicken's defaults and common variants).
const DEFAULT_INCOME_RE =
  /(^|[\s:])(inc|income|salary|salaries|wages?|paycheck|bonus|interest|dividends?|gift received|reimbursements?)\b/i;

// ---------------------------------------------------------------------------
// CSV reading
// ---------------------------------------------------------------------------

/** Guess the delimiter from the header line: comma, semicolon or tab. */
export function detectDelimiter(text) {
  const firstLine = text.replace(/^\uFEFF/, '').split(/\r?\n/, 1)[0] ?? '';
  let best = ',';
  let bestCount = -1;
  for (const d of [',', ';', '\t']) {
    let count = 0;
    let inQuotes = false;
    for (const ch of firstLine) {
      if (ch === '"') inQuotes = !inQuotes;
      else if (ch === d && !inQuotes) count++;
    }
    if (count > bestCount) {
      best = d;
      bestCount = count;
    }
  }
  return best;
}

/**
 * Parse CSV text with the csv-parse library.
 * Returns { headers: string[], rows: [{ line, cells: string[] }] }.
 */
export async function parseTable(text, delimiter = ',') {
  let parse;
  try {
    ({ parse } = await import('csv-parse/sync'));
  } catch {
    throw new Error('The "csv-parse" package is required: npm install csv-parse');
  }
  const records = parse(text, {
    delimiter,
    bom: true,
    relax_column_count: true,
    relax_quotes: true,
    skip_empty_lines: true,
    info: true,
  });
  if (records.length === 0) return { headers: [], rows: [] };
  const [head, ...rest] = records;
  return {
    headers: head.record.map(String),
    rows: rest.map((r, i) => ({ line: r.info?.lines ?? i + 2, cells: r.record.map(String) })),
  };
}

// ---------------------------------------------------------------------------
// Column detection
// ---------------------------------------------------------------------------

const normalizeHeader = (s) => s.toLowerCase().replace(/[^a-z0-9]/g, '');

// Header names (normalized) accepted for each field. QIF's one-letter codes are included.
const FIELD_ALIASES = {
  date: ['date', 'transactiondate', 'posteddate', 'postdate', 'd'],
  amount: ['amount', 'transactionamount', 'total', 't', 'u'],
  debit: ['debit', 'withdrawal', 'withdrawals', 'paidout'],
  credit: ['credit', 'deposit', 'deposits', 'paidin'],
  payee: ['payee', 'p', 'description', 'name', 'merchant'],
  memo: ['memo', 'm', 'notes', 'note'],
  category: ['category', 'categories', 'cat', 'l'],
  number: ['number', 'num', 'n', 'checknumber', 'checkno', 'check', 'ref', 'reference'],
  cleared: ['cleared', 'c', 'status', 'clr', 'reconciled'],
  account: ['account', 'accountname', 'acct'],
  split: ['issplit', 'split', 'splitflag'],
};

/** Map each field to its column index. `overrides` is { field: 'Header Text' }. */
export function resolveColumns(headers, overrides = {}) {
  const normalized = headers.map(normalizeHeader);
  const index = {};

  for (const [field, aliases] of Object.entries(FIELD_ALIASES)) {
    const override = overrides[field];
    if (override !== undefined) {
      const i = headers.findIndex((h) => h.trim().toLowerCase() === override.trim().toLowerCase());
      if (i < 0) throw new Error(`--map ${field}=...: no column named "${override}". Columns: ${headers.join(', ')}`);
      index[field] = i;
      continue;
    }
    for (const alias of aliases) {
      const i = normalized.indexOf(alias);
      if (i >= 0) {
        index[field] = i;
        break;
      }
    }
  }

  if (index.date === undefined) {
    throw new Error(`Can't find a date column. Columns: ${headers.join(', ')}. Use --map date="<header>".`);
  }
  if (index.amount === undefined && index.debit === undefined && index.credit === undefined) {
    throw new Error(`Can't find an amount column. Columns: ${headers.join(', ')}. Use --map amount="<header>".`);
  }
  return index;
}

// ---------------------------------------------------------------------------
// Value parsing
// ---------------------------------------------------------------------------

/**
 * "-1,234.56", "$12", "(5.00)", "5.00-", "0.0" -> integer cents. Works on the
 * digits, so there is no floating-point error. Returns null if it isn't an amount.
 */
export function parseAmount(text) {
  let s = String(text ?? '')
    .replace(/[\u2212\u2013]/g, '-') // unicode minus signs
    .replace(/[\s$,\u00a0]/g, '');
  if (s === '') return null;

  let negative = false;
  if (/^\(.*\)$/.test(s)) {
    negative = true;
    s = s.slice(1, -1);
  }
  if (s.endsWith('-')) {
    negative = true;
    s = s.slice(0, -1);
  }
  if (s.startsWith('-')) {
    negative = !negative;
    s = s.slice(1);
  } else if (s.startsWith('+')) {
    s = s.slice(1);
  }

  const m = /^(\d*)(?:\.(\d*))?$/.exec(s);
  if (!m) return null;
  const whole = m[1] ?? '';
  let frac = m[2] ?? '';
  if (whole === '' && frac === '') return null;
  if (frac.length > 2) {
    if (/[1-9]/.test(frac.slice(2))) return null; // would lose precision
    frac = frac.slice(0, 2);
  }
  const cents = Number(whole || '0') * 100 + Number(frac.padEnd(2, '0'));
  if (!Number.isSafeInteger(cents)) return null;
  return negative ? -cents : cents;
}

/**
 * Dates -> 'YYYY-MM-DD', or null. Handles 2012-04-24, 12/31'25 (apostrophe =
 * 2000s), 1/ 5'25, 12/31/2025 and 12/31/99. dateFormat 'mdy' (default) or 'dmy'
 * decides which number comes first in slash dates.
 */
export function parseDate(text, dateFormat = 'mdy') {
  const s = String(text ?? '').replace(/\s+/g, '');
  if (s === '') return null;

  let y;
  let m;
  let d;
  let match = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/.exec(s);
  if (match) {
    [y, m, d] = [Number(match[1]), Number(match[2]), Number(match[3])];
  } else {
    match = /^(\d{1,2})[-/.](\d{1,2})([-/.'])(\d{2}|\d{4})$/.exec(s);
    if (!match) return null;
    const a = Number(match[1]);
    const b = Number(match[2]);
    const sep = match[3];
    const yearText = match[4];
    [m, d] = dateFormat === 'dmy' ? [b, a] : [a, b];
    if (yearText.length === 4) {
      y = Number(yearText);
    } else {
      const yy = Number(yearText);
      y = sep === "'" ? 2000 + yy : yy >= 70 ? 1900 + yy : 2000 + yy;
    }
  }

  const iso = `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
  const check = new Date(`${iso}T00:00:00Z`);
  if (Number.isNaN(check.getTime()) || check.toISOString().slice(0, 10) !== iso) return null;
  return iso;
}

/** Quicken's cleared flags: * or c = cleared, X or R = reconciled. */
export function parseCleared(text, reconciledAsCleared = false) {
  const s = String(text ?? '').trim().toLowerCase();
  if (s === '*' || s === 'c' || s === 'cleared') return 'cleared';
  if (s === 'x' || s === 'r' || s === 'reconciled') return reconciledAsCleared ? 'cleared' : 'reconciled';
  return 'uncleared';
}

export function formatCents(cents) {
  const sign = cents < 0 ? '-' : '';
  return `${sign}$${(Math.abs(cents) / 100).toFixed(2)}`;
}

const monthStart = (isoDate) => `${isoDate.slice(0, 7)}-01`;

// ---------------------------------------------------------------------------
// Turning CSV rows into transactions
// ---------------------------------------------------------------------------

/**
 * Convert parsed CSV rows into transactions.
 *
 * Split transactions can appear two ways, and both are understood:
 *   * an "Is Split" column: consecutive rows flagged as split lines that share an
 *     account, date, payee and check number are merged into ONE transaction whose
 *     splits are those rows (a "parent" row with no category whose amount equals the
 *     sum of the others is recognized and not double counted);
 *   * continuation rows: a row with no date but a category/amount belongs to the
 *     transaction above it.
 *
 * Returns { txns, problems, groupedSplits, groupedRows }.
 */
export function readTransactions(parsed, cols, options = {}) {
  const { dateFormat = 'mdy', defaultAccount = '', reconciledAsCleared = false } = options;
  const txns = [];
  const problems = [];

  const get = (cells, field) => (cols[field] === undefined ? '' : (cells[cols[field]] ?? '').trim());

  const amountOf = (cells) => {
    if (cols.amount !== undefined) {
      const text = get(cells, 'amount');
      return text === '' ? { empty: true, cents: null } : { empty: false, cents: parseAmount(text) };
    }
    const debitText = get(cells, 'debit');
    const creditText = get(cells, 'credit');
    if (debitText === '' && creditText === '') return { empty: true, cents: null };
    const debit = debitText === '' ? 0 : parseAmount(debitText);
    const credit = creditText === '' ? 0 : parseAmount(creditText);
    if (debit === null || credit === null) return { empty: false, cents: null };
    return { empty: false, cents: Math.abs(credit) - Math.abs(debit) };
  };

  let previous = null;
  for (const { line, cells } of parsed.rows) {
    if (cells.every((cell) => cell.trim() === '')) continue;

    const dateText = get(cells, 'date');
    const { empty: amountEmpty, cents } = amountOf(cells);
    const category = get(cells, 'category');

    // Continuation line of a split transaction.
    if (dateText === '' && previous && (category !== '' || !amountEmpty)) {
      if (cents === null || amountEmpty) {
        problems.push({ row: line, message: 'split line has no valid amount' });
      } else {
        previous.splits.push({ row: line, category, cents, memo: get(cells, 'memo') });
      }
      continue;
    }

    const date = parseDate(dateText, dateFormat);
    if (date === null) {
      problems.push({ row: line, message: `unrecognized date "${dateText}"` });
      previous = null;
      continue;
    }
    if (cents === null) {
      problems.push({ row: line, message: `unrecognized amount "${get(cells, cols.amount !== undefined ? 'amount' : 'debit')}"` });
      previous = null;
      continue;
    }

    previous = {
      row: line,
      date,
      cents,
      payee: get(cells, 'payee'),
      memo: get(cells, 'memo'),
      category: /^--\s*split\s*--$/i.test(category) ? '' : category,
      number: get(cells, 'number'),
      cleared: parseCleared(get(cells, 'cleared'), reconciledAsCleared),
      accountName: get(cells, 'account') || defaultAccount,
      isSplit: /^(y|yes|true|1|x)$/i.test(get(cells, 'split')),
      splits: [],
    };
    txns.push(previous);
  }

  const grouped = groupSplitRows(txns);

  const valid = [];
  for (const t of grouped.txns) {
    if (t.accountName === '') {
      problems.push({ row: t.row, message: 'no account: add an Account column or pass --account' });
      continue;
    }
    if (t.splits.length > 0) {
      const sum = t.splits.reduce((s, x) => s + x.cents, 0);
      if (sum !== t.cents) {
        problems.push({
          row: t.row,
          message: `splits add up to ${formatCents(sum)} but the amount is ${formatCents(t.cents)}`,
        });
        continue;
      }
    }
    valid.push(t);
  }
  return { txns: valid, problems, groupedSplits: grouped.groups, groupedRows: grouped.rows };
}

const sameSplitGroup = (a, b) =>
  b.isSplit &&
  b.splits.length === 0 &&
  a.accountName === b.accountName &&
  a.date === b.date &&
  a.payee === b.payee &&
  a.number === b.number;

/** Merge runs of "Is Split" rows into single split transactions. */
function groupSplitRows(txns) {
  const out = [];
  let groups = 0;
  let rows = 0;
  for (let i = 0; i < txns.length; ) {
    const t = txns[i];
    if (!t.isSplit || t.splits.length > 0) {
      out.push(t);
      i++;
      continue;
    }
    let j = i + 1;
    while (j < txns.length && sameSplitGroup(t, txns[j])) j++;
    const group = txns.slice(i, j);
    if (group.length < 2) {
      out.push(t);
    } else {
      out.push(mergeSplitGroup(group));
      groups++;
      rows += group.length;
    }
    i = j;
  }
  return { txns: out, groups, rows };
}

function mergeSplitGroup(group) {
  const total = group.reduce((s, g) => s + g.cents, 0);
  // A "parent" row: no category, and its amount equals the sum of all the others.
  const parentIndex = group.findIndex((g) => g.category === '' && 2 * g.cents === total);
  const parent = parentIndex >= 0 ? group[parentIndex] : null;
  const children = group.filter((_, k) => k !== parentIndex);
  const header = parent ?? group[0];

  let memo = header.memo;
  let childMemos = children.map((c) => c.memo);
  if (!parent) {
    // No parent row: if every line shares one memo, it describes the whole transaction.
    const first = children[0].memo;
    if (first !== '' && children.every((c) => c.memo === first)) {
      memo = first;
      childMemos = children.map(() => '');
    } else {
      memo = '';
    }
  }

  return {
    ...header,
    cents: parent ? parent.cents : total,
    memo,
    category: '',
    splits: children.map((c, k) => ({ row: c.row, category: c.category, cents: c.cents, memo: childMemos[k] })),
    groupedRows: group.length,
  };
}

/**
 * Payee rules: for rows with no category (or any row, if a rule says
 * override), rewrite the category. A rule with `transfer` turns the row into a
 * transfer to that account. Returns how many rows were changed.
 */
export function applyRules(txns, rules) {
  let applied = 0;
  if (rules.length === 0) return applied;
  for (const t of txns) {
    for (const rule of rules) {
      if (t.splits.length > 0) continue;
      if (!rule.override && t.category.trim() !== '') continue;
      if (!rule.payee.test(t.payee)) continue;
      if (rule.memo && !rule.memo.test(t.memo)) continue;
      if (rule.transfer) t.category = `[${rule.transfer}]`;
      else if (rule.category !== undefined) t.category = rule.category;
      else continue;
      applied++;
      break;
    }
  }
  return applied;
}

/** Stable key for de-duplication. The nth identical row in a file gets occurrence n. */
function assignImportKeys(txns) {
  const seen = new Map();
  for (const t of txns) {
    const lines = [t.cents, ...t.splits.map((s) => `${s.cents}`)].join(',');
    const base = [t.accountName.toLowerCase(), t.date, lines, t.payee, t.memo, t.number].join('|');
    const occurrence = seen.get(base) ?? 0;
    seen.set(base, occurrence + 1);
    t.importKey = 'csv:' + crypto.createHash('sha1').update(`${base}|${occurrence}`).digest('hex').slice(0, 32);
  }
}

// ---------------------------------------------------------------------------
// Options
// ---------------------------------------------------------------------------

export function defaultOptions(overrides = {}) {
  return {
    commit: false,
    defaultAccount: '',
    accountType: 'checking',
    accountTypes: new Map(), // lower-case account name -> type (set by payee rules)
    createAccounts: true,
    createCategories: true,
    reactivateCategories: false,
    categoryMap: new Map(),
    categoryDepth: 0,
    uncategorized: 'Uncategorized',
    incomeCategories: [],
    positivesAreDeposits: false,
    rules: [],
    miscCategory: 'Misc',
    autoPlan: true,
    unpairedTransfers: 'create',
    reconciledAsCleared: false,
    stopOnError: false,
    dateFormat: 'mdy',
    overrides: {},
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// The import
// ---------------------------------------------------------------------------

/**
 * Insert the transactions using an already-connected pg client. Runs in one
 * database transaction; commits only if opts.commit is true.
 */
export async function runImport(client, txns, opts, log = console.log) {
  const report = {
    purchases: 0,
    credits: 0,
    deposits: 0,
    transfers: 0,
    transfersOneSided: 0,
    transfersClaimed: 0,
    openingBalances: 0,
    duplicates: 0,
    skipped: 0,
    zeroAmount: 0,
    rulesApplied: 0,
    errors: [],
    warnings: [],
    accountsCreated: [],
    categoriesCreated: [],
    categoriesReactivated: [],
    plansCreated: [],
    uncategorized: new Map(), // payee -> { count, cents }
    committed: false,
  };

  report.rulesApplied = applyRules(txns, opts.rules);
  assignImportKeys(txns);

  await client.query('BEGIN');
  try {
    // ---- Accounts ----------------------------------------------------------
    const accounts = new Map(); // lower-case name -> { id, name, created }
    for (const a of (await client.query('SELECT id, name, is_closed FROM accounts')).rows) {
      accounts.set(a.name.toLowerCase(), { id: a.id, name: a.name, created: false });
    }
    const accountNames = new Set();
    for (const t of txns) {
      accountNames.add(t.accountName);
      const m = TRANSFER_RE.exec(t.category);
      if (m) accountNames.add(m[1].trim());
    }
    for (const name of accountNames) {
      if (accounts.has(name.toLowerCase())) continue;
      if (!opts.createAccounts) continue; // rows that need it fail individually below
      const type = opts.accountTypes.get(name.toLowerCase()) ?? opts.accountType;
      const { rows } = await client.query(
        `INSERT INTO accounts (name, type, opening_balance_cents)
         VALUES ($1, $2::account_type, 0) RETURNING id`,
        [name, type]
      );
      accounts.set(name.toLowerCase(), { id: rows[0].id, name, created: true });
      report.accountsCreated.push(`${name} (${type})`);
    }
    const accountOf = (name) => accounts.get(String(name).toLowerCase());

    // ---- Classify ----------------------------------------------------------
    const incomeNames = new Set(opts.incomeCategories.map((c) => c.toLowerCase()));
    const isIncomeCategory = (category) => {
      const c = category.trim();
      if (c === '') return true;
      const lower = c.toLowerCase();
      return incomeNames.has(lower) || incomeNames.has(lower.split(':')[0]) || DEFAULT_INCOME_RE.test(c);
    };
    const mapCategory = (raw) => {
      let name = raw.trim();
      if (name === '') return opts.uncategorized;
      const direct = opts.categoryMap.get(name.toLowerCase());
      if (direct !== undefined) return direct || opts.uncategorized;
      if (opts.categoryDepth > 0) name = name.split(':').slice(0, opts.categoryDepth).join(':');
      const truncated = opts.categoryMap.get(name.toLowerCase());
      return truncated !== undefined ? truncated || opts.uncategorized : name;
    };

    const ops = []; // { date, order, kind, ... }
    const transferRows = [];
    for (const t of txns) {
      const fail = (message) => report.errors.push({ row: t.row, message });
      if (t.cents === 0) {
        report.zeroAmount++;
        continue;
      }
      const account = accountOf(t.accountName);
      if (!account) {
        fail(`account "${t.accountName}" doesn't exist (create it, or drop --no-create-accounts)`);
        continue;
      }

      const m = TRANSFER_RE.exec(t.category);
      if (m) {
        const target = m[1].trim();
        if (t.splits.length > 0) {
          fail('a split transaction that includes a transfer is not supported');
          continue;
        }
        if (target.toLowerCase() === t.accountName.toLowerCase()) {
          if (/opening\s*balance/i.test(t.payee)) {
            ops.push({ date: t.date, order: t.row, kind: 'opening', tx: t, account });
          } else {
            fail('transfer to the same account');
          }
          continue;
        }
        const other = accountOf(target);
        if (!other) {
          fail(`transfer account "${target}" doesn't exist (create it, or drop --no-create-accounts)`);
          continue;
        }
        transferRows.push({ tx: t, account, other });
        continue;
      }

      const isDeposit =
        t.cents > 0 && t.splits.length === 0 && (opts.positivesAreDeposits || isIncomeCategory(t.category));
      if (isDeposit) {
        ops.push({ date: t.date, order: t.row, kind: 'deposit', tx: t, account });
        continue;
      }

      const splits =
        t.splits.length > 0
          ? t.splits.map((s) => ({ category: mapCategory(s.category), cents: s.cents, memo: s.memo }))
          : [{ category: mapCategory(t.category), cents: t.cents, memo: '' }];
      if (t.splits.length === 0 && t.category.trim() === '' && t.cents < 0) {
        const entry = report.uncategorized.get(t.payee || '(no payee)') ?? { count: 0, cents: 0 };
        entry.count++;
        entry.cents += t.cents;
        report.uncategorized.set(t.payee || '(no payee)', entry);
      }
      ops.push({ date: t.date, order: t.row, kind: 'purchase', tx: t, account, splits });
    }

    // ---- Pair up transfers ---------------------------------------------------
    // The same transfer appears once in each account's section. Match a negative
    // row on A (to B) with a positive row on B (to A) with the same date and amount.
    const buckets = new Map();
    for (const row of transferRows) {
      const ids = [row.account.id, row.other.id].sort((a, b) => a - b).join('-');
      const key = `${row.tx.date}|${Math.abs(row.tx.cents)}|${ids}`;
      if (!buckets.has(key)) buckets.set(key, []);
      buckets.get(key).push(row);
    }
    for (const rows of buckets.values()) {
      const outs = rows.filter((r) => r.tx.cents < 0);
      const ins = rows.filter((r) => r.tx.cents > 0);
      const unmatched = [];
      for (const out of outs) {
        const at = ins.findIndex((i) => i.account.id === out.other.id);
        if (at < 0) {
          unmatched.push(out);
          continue;
        }
        const inn = ins.splice(at, 1)[0];
        ops.push({
          date: out.tx.date,
          order: Math.min(out.tx.row, inn.tx.row),
          kind: 'transfer',
          from: { tx: out.tx, account: out.account },
          to: { tx: inn.tx, account: inn.account },
        });
      }
      for (const lone of [...unmatched, ...ins]) {
        if (opts.unpairedTransfers === 'skip') {
          report.skipped++;
          report.warnings.push(`row ${lone.tx.row}: transfer with no matching row in the file, skipped`);
          continue;
        }
        ops.push({
          date: lone.tx.date,
          order: lone.tx.row,
          kind: 'transfer-one-sided',
          own: { tx: lone.tx, account: lone.account },
          other: lone.other,
        });
      }
    }

    ops.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : a.order - b.order));

    // ---- Categories (only purchases use envelopes; deposit categories are ignored) ------
    const categories = new Map();
    for (const c of (await client.query('SELECT id, name, is_active FROM categories')).rows) {
      categories.set(c.name.toLowerCase(), { id: c.id, name: c.name, isActive: c.is_active });
    }
    const categoryProblems = new Map(); // lower-case name -> reason
    const ensureCategory = async (name) => {
      const key = name.toLowerCase();
      let cat = categories.get(key);
      if (!cat) {
        if (!opts.createCategories) {
          categoryProblems.set(key, `category "${name}" doesn't exist (drop --no-create-categories to create it)`);
          return;
        }
        const { rows } = await client.query('INSERT INTO categories (name) VALUES ($1) RETURNING id', [name]);
        cat = { id: rows[0].id, name, isActive: true };
        categories.set(key, cat);
        report.categoriesCreated.push(name);
        return;
      }
      if (!cat.isActive) {
        if (!opts.reactivateCategories) {
          categoryProblems.set(key, `category "${cat.name}" is inactive (use --reactivate-categories)`);
          return;
        }
        await client.query('UPDATE categories SET is_active = true WHERE id = $1', [cat.id]);
        cat.isActive = true;
        report.categoriesReactivated.push(cat.name);
      }
    };
    const neededCategories = new Set();
    for (const op of ops) if (op.kind === 'purchase') for (const s of op.splits) neededCategories.add(s.category);
    for (const name of neededCategories) await ensureCategory(name);

    // Misc category + plan bootstrap are only needed for deposits.
    let miscId = null;
    if (opts.autoPlan && ops.some((o) => o.kind === 'deposit')) {
      await ensureCategory(opts.miscCategory);
      const misc = categories.get(opts.miscCategory.toLowerCase());
      if (misc && misc.isActive) miscId = misc.id;
      else report.warnings.push(`Misc category "${opts.miscCategory}" unusable; deposits need an existing plan`);
    }

    // ---- Insert --------------------------------------------------------------------
    const plannedMonths = new Set();
    const ensurePlan = async (month) => {
      if (plannedMonths.has(month)) return;
      const has = async () =>
        (await client.query('SELECT 1 FROM category_months WHERE month = $1::date LIMIT 1', [month])).rows.length > 0;
      if (!(await has())) await client.query('SELECT roll_forward_month($1::date)', [month]);
      if (!(await has())) {
        if (!opts.autoPlan || miscId === null) {
          throw new Error(`budget month ${month} has no plan. Create one in the app first, or drop --no-auto-plan`);
        }
        // Every active category at $0 with Misc as the catch-all: all deposit money lands in Misc.
        await client.query(
          `INSERT INTO category_months (month, category_id, budget_cents, is_misc, sort_order)
           SELECT $1::date, c.id, 0, (c.id = $2::int),
                  (row_number() OVER (ORDER BY lower(c.name)))::int
           FROM categories c WHERE c.is_active`,
          [month, miscId]
        );
        report.plansCreated.push(month);
      }
      plannedMonths.add(month);
    };

    const insertTxn = async (sql, params) => (await client.query(sql, params)).rows[0]?.id ?? null;

    const TXN_SQL = `
      INSERT INTO transactions
        (account_id, kind, txn_date, payee, memo, check_number, total_cents, cleared, import_key)
      VALUES ($1, $2::txn_kind, $3::date, $4, $5, $6, $7::int, $8::cleared_status, $9)
      ON CONFLICT (account_id, import_key) WHERE import_key IS NOT NULL DO NOTHING
      RETURNING id`;
    const txnParams = (op, kind) => [
      op.account.id,
      kind,
      op.tx.date,
      op.tx.payee || null,
      op.tx.memo || null,
      op.tx.number ? op.tx.number.slice(0, 50) : null,
      op.tx.cents,
      op.tx.cleared,
      op.tx.importKey,
    ];

    const HALF_SQL = `
      INSERT INTO transactions
        (account_id, kind, txn_date, payee, memo, total_cents, cleared, import_key, transfer_id)
      VALUES ($1, 'transfer', $2::date, $3, $4, $5::int, $6::cleared_status, $7, $8::uuid)
      ON CONFLICT (account_id, import_key) WHERE import_key IS NOT NULL DO NOTHING
      RETURNING id`;

    async function applyOp(op) {
      if (op.kind === 'opening') {
        if (!op.account.created) {
          report.warnings.push(`row ${op.tx.row}: opening balance for existing account "${op.account.name}" ignored`);
          report.skipped++;
          return 'skipped';
        }
        await client.query(
          'UPDATE accounts SET opening_balance_cents = opening_balance_cents + $2::int WHERE id = $1',
          [op.account.id, op.tx.cents]
        );
        report.openingBalances++;
        return 'created';
      }

      if (op.kind === 'purchase') {
        for (const s of op.splits) {
          const problem = categoryProblems.get(s.category.toLowerCase());
          if (problem) throw new Error(problem);
        }
        const id = await insertTxn(TXN_SQL, txnParams(op, 'normal'));
        if (id === null) return 'duplicate';
        const splits = op.splits.filter((s) => s.cents !== 0);
        await client.query(
          `INSERT INTO splits (transaction_id, category_id, amount_cents, memo)
           SELECT $1, t.category_id, t.amount_cents, t.memo
           FROM unnest($2::int[], $3::int[], $4::text[])
                WITH ORDINALITY AS t(category_id, amount_cents, memo, ord)
           ORDER BY t.ord`,
          [
            id,
            splits.map((s) => categories.get(s.category.toLowerCase()).id),
            splits.map((s) => s.cents),
            splits.map((s) => s.memo || null),
          ]
        );
        report.purchases++;
        if (op.tx.cents > 0) report.credits++;
        return 'created';
      }

      if (op.kind === 'deposit') {
        if (op.tx.cents > INT4_MAX) throw new Error('amount too large');
        const id = await insertTxn(TXN_SQL, txnParams(op, 'deposit'));
        if (id === null) return 'duplicate';
        await ensurePlan(monthStart(op.tx.date));
        await client.query(
          `INSERT INTO splits (transaction_id, category_id, amount_cents)
           SELECT $1, out_category_id, out_amount_cents
           FROM allocate_deposit($2::date, $3::int)`,
          [id, op.tx.date, op.tx.cents]
        );
        report.deposits++;
        return 'created';
      }

      if (op.kind === 'transfer') {
        const transferId = crypto.randomUUID();
        const amount = Math.abs(op.from.tx.cents);
        const payee = op.from.tx.payee || op.to.tx.payee || null;
        const memo = op.from.tx.memo || op.to.tx.memo || null;
        const fromId = await insertTxn(HALF_SQL, [
          op.from.account.id, op.date, payee, memo, -amount, op.from.tx.cleared, op.from.tx.importKey, transferId,
        ]);
        const toId = await insertTxn(HALF_SQL, [
          op.to.account.id, op.date, payee, memo, amount, op.to.tx.cleared, op.to.tx.importKey, transferId,
        ]);
        if (fromId === null && toId === null) return 'duplicate';
        if (fromId === null || toId === null) throw new Error('only one half of this transfer was already imported');
        report.transfers++;
        return 'created';
      }

      // One-sided transfer: only one account's side is in the file.
      const own = op.own;
      const ownCents = own.tx.cents;
      // The other half may already exist from importing the other account's file earlier.
      const existing = await client.query(
        `SELECT id FROM transactions
         WHERE kind = 'transfer' AND account_id = $1 AND txn_date = $2::date
           AND total_cents = $3::int AND import_key IS NULL
         ORDER BY id LIMIT 1 FOR UPDATE`,
        [own.account.id, own.tx.date, ownCents]
      );
      if (existing.rows.length > 0) {
        const claimed = await client.query(
          `UPDATE transactions SET import_key = $2
           WHERE id = $1 AND NOT EXISTS (
             SELECT 1 FROM transactions WHERE account_id = $3 AND import_key = $2)`,
          [existing.rows[0].id, own.tx.importKey, own.account.id]
        );
        if (claimed.rowCount === 0) return 'duplicate';
        report.transfersClaimed++;
        return 'claimed';
      }

      const transferId = crypto.randomUUID();
      const payee = own.tx.payee || null;
      const memo = own.tx.memo || null;
      const ownId = await insertTxn(HALF_SQL, [
        own.account.id, own.tx.date, payee, memo, ownCents, own.tx.cleared, own.tx.importKey, transferId,
      ]);
      if (ownId === null) return 'duplicate';
      await insertTxn(HALF_SQL, [
        op.other.id, own.tx.date, payee, memo, -ownCents, 'uncleared', null, transferId,
      ]);
      report.transfersOneSided++;
      return 'created';
    }

    for (const op of ops) {
      const row = op.tx?.row ?? op.from?.tx.row ?? op.own?.tx.row;
      await client.query('SAVEPOINT op');
      const plansBefore = report.plansCreated.length;
      try {
        const outcome = await applyOp(op);
        if (outcome === 'duplicate') report.duplicates++;
        // Check split and plan rules for this operation now, so a bad row is reported on its own.
        await client.query('SET CONSTRAINTS ALL IMMEDIATE');
        await client.query('SET CONSTRAINTS ALL DEFERRED');
        await client.query('RELEASE SAVEPOINT op');
      } catch (e) {
        await client.query('ROLLBACK TO SAVEPOINT op');
        await client.query('SET CONSTRAINTS ALL DEFERRED');
        // Any plan created by this operation was rolled back with it; forget it.
        report.plansCreated.length = plansBefore;
        plannedMonths.clear();
        report.errors.push({ row, message: e.message });
        if (opts.stopOnError) throw new Error(`Stopped at row ${row}: ${e.message}`);
      }
    }

    if (opts.commit) {
      await client.query('SET CONSTRAINTS ALL IMMEDIATE');
      await client.query('COMMIT');
      report.committed = true;
    } else {
      await client.query('ROLLBACK');
    }
  } catch (e) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw e;
  }

  log(formatReport(report, opts));
  return report;
}

// ---------------------------------------------------------------------------
// Reporting
// ---------------------------------------------------------------------------

export function formatReport(r, opts) {
  const lines = [];
  lines.push('');
  lines.push(r.committed ? 'IMPORT COMMITTED' : 'DRY RUN: nothing was saved (add --commit to save)');
  lines.push('');
  lines.push(`  Purchases:             ${r.purchases - r.credits}`);
  lines.push(`  Credits to categories: ${r.credits}   (positive amounts in a non-income category)`);
  lines.push(`  Deposits:              ${r.deposits}   (allocated through the month's plan)`);
  lines.push(`  Transfers:             ${r.transfers} paired, ${r.transfersOneSided} one-sided, ${r.transfersClaimed} matched to existing`);
  lines.push(`  Opening balances set:  ${r.openingBalances}`);
  lines.push(`  Already imported:      ${r.duplicates}`);
  lines.push(`  Skipped:               ${r.skipped + r.zeroAmount}${r.zeroAmount ? ` (${r.zeroAmount} with a zero amount)` : ''}`);
  if (r.rulesApplied) lines.push(`  Payee rules applied:   ${r.rulesApplied}`);
  lines.push(`  Errors:                ${r.errors.length}`);
  if (r.accountsCreated.length) lines.push(`\n  Accounts created: ${r.accountsCreated.join(', ')}`);
  if (r.categoriesCreated.length) lines.push(`  Categories created (${r.categoriesCreated.length}): ${r.categoriesCreated.join(', ')}`);
  if (r.categoriesReactivated.length) lines.push(`  Categories reactivated: ${r.categoriesReactivated.join(', ')}`);
  if (r.plansCreated.length) {
    lines.push(
      `  Budget plans created (${r.plansCreated.length}; all categories at $0, deposits go to ${opts.miscCategory}): ` +
        `${r.plansCreated.slice(0, 6).join(', ')}${r.plansCreated.length > 6 ? ', ...' : ''}`
    );
  }

  const show = (title, items, fmt) => {
    if (items.length === 0) return;
    lines.push(`\n  ${title} (${items.length}${items.length > 25 ? ', showing 25' : ''}):`);
    for (const item of items.slice(0, 25)) lines.push(`    ${fmt(item)}`);
  };

  const uncategorized = [...r.uncategorized.entries()].sort((a, b) => a[1].cents - b[1].cents);
  if (uncategorized.length > 0) {
    const total = uncategorized.reduce((s, [, v]) => s + v.count, 0);
    lines.push(`\n  Purchases with no category -> "${opts.uncategorized}" (${total} rows). Biggest payees:`);
    for (const [payee, v] of uncategorized.slice(0, 15)) {
      lines.push(`    ${payee.slice(0, 40).padEnd(40)} ${String(v.count).padStart(4)}x  ${formatCents(v.cents)}`);
    }
    lines.push('  If some are really transfers (credit card payments?), add --rules; see --help.');
  }
  show('Warnings', r.warnings, (w) => w);
  show('Errors', r.errors, (e) => `line ${e.row}: ${e.message}`);
  lines.push('');
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// Database connection settings (.env support)
// ---------------------------------------------------------------------------

/** Find the .env file: --env-file, else ./.env, else next to this script, else its parent. */
export function findEnvFile(explicit) {
  if (explicit) {
    if (!fs.existsSync(explicit)) throw new Error(`--env-file: "${explicit}" not found`);
    return path.resolve(explicit);
  }
  const scriptDir = path.dirname(fileURLToPath(import.meta.url));
  for (const dir of [process.cwd(), scriptDir, path.dirname(scriptDir)]) {
    const candidate = path.join(dir, '.env');
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

/**
 * Load a .env file into process.env. Variables that are already set in the
 * environment win. Uses Node's built-in loader (Node 20.12+ / 21.7+), else the
 * dotenv package if it is installed.
 */
export async function loadEnvFile(file) {
  if (typeof process.loadEnvFile === 'function') {
    process.loadEnvFile(file);
    return;
  }
  try {
    const dotenv = (await import('dotenv')).default;
    dotenv.config({ path: file });
  } catch {
    throw new Error(
      `Can't read ${file}: this Node version has no built-in .env support. ` +
        'Upgrade to Node 20.12+, run "npm install dotenv", or start the script with: node --env-file=.env import-quicken.mjs ...'
    );
  }
}

const URL_VARS = ['DATABASE_URL', 'POSTGRES_URL', 'POSTGRESQL_URL', 'PG_URL', 'DB_URL'];
const HOST_VARS = ['PGHOST', 'DB_HOST', 'POSTGRES_HOST', 'DATABASE_HOST'];
const PORT_VARS = ['PGPORT', 'DB_PORT', 'POSTGRES_PORT', 'DATABASE_PORT'];
const USER_VARS = ['PGUSER', 'DB_USER', 'DB_USERNAME', 'POSTGRES_USER', 'DATABASE_USER'];
const PASSWORD_VARS = ['PGPASSWORD', 'DB_PASSWORD', 'DB_PASS', 'POSTGRES_PASSWORD', 'DATABASE_PASSWORD'];
const NAME_VARS = ['PGDATABASE', 'DB_NAME', 'DB_DATABASE', 'POSTGRES_DB', 'POSTGRES_DATABASE', 'DATABASE_NAME'];
const SSL_VARS = ['DB_SSL', 'DATABASE_SSL', 'PGSSL'];

/**
 * Work out how to connect. A connection URL wins (--database-url, then
 * DATABASE_URL and similar); otherwise the separate host/user/password/database
 * variables are used (PGHOST..., DB_HOST..., POSTGRES_...).
 * Returns { config, source, describe }; the password is never part of `describe`.
 */
export function resolveDatabaseConfig(env, cliUrl) {
  const first = (names) => {
    for (const name of names) if (env[name]) return { name, value: env[name] };
    return null;
  };

  const url = cliUrl ? { name: '--database-url', value: cliUrl } : first(URL_VARS);
  if (url) {
    let describe = 'the configured connection string';
    try {
      const u = new URL(url.value);
      describe = `${u.hostname}${u.port ? ':' + u.port : ''}${u.pathname}`;
    } catch {
      /* not a standard URL; pg will still try it */
    }
    return { config: { connectionString: url.value }, source: url.name, describe };
  }

  const database = first(NAME_VARS);
  if (!database) return null;
  const host = first(HOST_VARS);
  const port = first(PORT_VARS);
  const user = first(USER_VARS);
  const password = first(PASSWORD_VARS);
  const ssl = first(SSL_VARS);

  const config = { database: database.value };
  if (host) config.host = host.value;
  if (port) config.port = Number(port.value);
  if (user) config.user = user.value;
  if (password) config.password = password.value;
  if (ssl && /^(1|true|require)$/i.test(ssl.value)) config.ssl = { rejectUnauthorized: false };

  const used = [host, port, user, password, database].filter(Boolean).map((v) => v.name);
  return {
    config,
    source: used.join(', '),
    describe: `${config.host ?? 'localhost'}${config.port ? ':' + config.port : ''}/${config.database}`,
  };
}

// ---------------------------------------------------------------------------
// Command line
// ---------------------------------------------------------------------------

const HELP = `
Usage: node import-quicken.mjs <transactions.csv> [options]

Imports a Quicken (QIF -> CSV) export directly into the budget database.
Without --commit it does everything, validates it, then rolls back.

Connection
  Settings are read from the environment, after loading a .env file (looked for in the
  current directory, then next to this script, then its parent). Recognized variables:
    DATABASE_URL            (also POSTGRES_URL, DB_URL), or separate settings:
    PGHOST / DB_HOST / POSTGRES_HOST         PGPORT / DB_PORT
    PGUSER / DB_USER / POSTGRES_USER         PGPASSWORD / DB_PASSWORD / POSTGRES_PASSWORD
    PGDATABASE / DB_NAME / POSTGRES_DB       DB_SSL=true (for hosted databases)
  Variables already set in your shell take precedence over the .env file.
  --env-file <path>           Use this .env file instead of searching
  --database-url <url>        Connection string; overrides everything above

Behavior
  --commit                    Save the import (default is a dry run)
  --account <name>            Account for rows when the CSV has no Account column
  --account-type <type>       Type for accounts that get created (default checking):
                              ${ACCOUNT_TYPES.join(', ')}
  --no-create-accounts        Fail rows whose account doesn't already exist
  --no-create-categories      Fail rows whose category doesn't already exist
  --reactivate-categories     Reactivate inactive categories that rows need
  --category-map <file.json>  { "Quicken category": "Envelope name" }  ("" = uncategorized)
  --category-depth <n>        Keep only the first n levels of "Parent:Child" categories
  --uncategorized <name>      Category for purchases with none (default "Uncategorized")
  --rules <file.json>         Payee rules, e.g. to mark credit card payments as transfers:
      [ { "payee": "(payment|pymt)$", "transfer": "Chase Signature", "accountType": "credit_card" },
        { "payee": "^Mom$", "category": "Giving" } ]
      A rule applies to rows with no category (add "override": true to apply to any row).
      "payee" and optional "memo" are case-insensitive regular expressions.
  --income-categories <list>  Comma-separated names to treat as income, in addition to the
                              built-in ones (names containing Inc, Income, Salary, Interest, ...)
  --positives-are-deposits    Treat every positive amount as a deposit, whatever its category
  --misc-category <name>      Misc category used when plans are created (default "Misc")
  --no-auto-plan              Don't create a $0 plan for months with no plan (deposits there fail)
  --unpaired-transfers <m>    create (default) or skip transfers whose other side isn't in the file
  --reconciled-as-cleared     Import Quicken "reconciled" (X) rows as merely cleared
  --stop-on-error             Abort at the first bad row (default: report and continue)

CSV format
  --map <field>=<Header>      Override column detection; repeatable. Fields: date, amount,
                              debit, credit, payee, memo, category, number, cleared, account, split
  --date-format <mdy|dmy>     Day/month order for 12/31/2025 style dates (default mdy)
  --delimiter <char>          Default: detected (comma, semicolon or tab)
`;

function parseOptions(argv) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      'database-url': { type: 'string' },
      'env-file': { type: 'string' },
      commit: { type: 'boolean' },
      account: { type: 'string' },
      'account-type': { type: 'string' },
      'no-create-accounts': { type: 'boolean' },
      'no-create-categories': { type: 'boolean' },
      'reactivate-categories': { type: 'boolean' },
      'category-map': { type: 'string' },
      'category-depth': { type: 'string' },
      uncategorized: { type: 'string' },
      rules: { type: 'string' },
      'income-categories': { type: 'string' },
      'positives-are-deposits': { type: 'boolean' },
      'misc-category': { type: 'string' },
      'no-auto-plan': { type: 'boolean' },
      'unpaired-transfers': { type: 'string' },
      'reconciled-as-cleared': { type: 'boolean' },
      'stop-on-error': { type: 'boolean' },
      map: { type: 'string', multiple: true },
      'date-format': { type: 'string' },
      delimiter: { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
  });

  if (values.help || positionals.length === 0) {
    console.log(HELP);
    process.exit(values.help ? 0 : 1);
  }
  if (positionals.length > 1) throw new Error('Pass exactly one CSV file');

  const accountType = values['account-type'] ?? 'checking';
  if (!ACCOUNT_TYPES.includes(accountType)) {
    throw new Error(`--account-type must be one of: ${ACCOUNT_TYPES.join(', ')}`);
  }
  const unpaired = values['unpaired-transfers'] ?? 'create';
  if (!['create', 'skip'].includes(unpaired)) throw new Error('--unpaired-transfers must be create or skip');
  const dateFormat = values['date-format'] ?? 'mdy';
  if (!['mdy', 'dmy'].includes(dateFormat)) throw new Error('--date-format must be mdy or dmy');
  const depth = values['category-depth'] === undefined ? 0 : Number(values['category-depth']);
  if (!Number.isInteger(depth) || depth < 0) throw new Error('--category-depth must be a non-negative integer');

  const overrides = {};
  for (const m of values.map ?? []) {
    const eq = m.indexOf('=');
    if (eq < 1) throw new Error(`--map expects field=Header, got "${m}"`);
    overrides[m.slice(0, eq).trim()] = m.slice(eq + 1);
  }

  const categoryMap = new Map();
  if (values['category-map']) {
    const parsed = JSON.parse(fs.readFileSync(values['category-map'], 'utf8'));
    for (const [from, to] of Object.entries(parsed)) categoryMap.set(from.trim().toLowerCase(), String(to ?? '').trim());
  }

  const rules = [];
  const accountTypes = new Map();
  if (values.rules) {
    const parsed = JSON.parse(fs.readFileSync(values.rules, 'utf8'));
    if (!Array.isArray(parsed)) throw new Error('--rules file must contain a JSON array');
    parsed.forEach((r, i) => {
      const where = `--rules entry ${i + 1}`;
      if (typeof r.payee !== 'string') throw new Error(`${where}: "payee" (a regular expression) is required`);
      if ((r.transfer === undefined) === (r.category === undefined)) {
        throw new Error(`${where}: give exactly one of "transfer" or "category"`);
      }
      if (r.accountType !== undefined && !ACCOUNT_TYPES.includes(r.accountType)) {
        throw new Error(`${where}: accountType must be one of ${ACCOUNT_TYPES.join(', ')}`);
      }
      if (r.transfer && r.accountType) accountTypes.set(String(r.transfer).toLowerCase(), r.accountType);
      rules.push({
        payee: new RegExp(r.payee, 'i'),
        memo: r.memo ? new RegExp(r.memo, 'i') : undefined,
        transfer: r.transfer,
        category: r.category,
        override: r.override === true,
      });
    });
  }

  return defaultOptions({
    file: positionals[0],
    databaseUrl: values['database-url'],
    envFile: values['env-file'],
    commit: values.commit === true,
    defaultAccount: values.account ?? '',
    accountType,
    accountTypes,
    createAccounts: values['no-create-accounts'] !== true,
    createCategories: values['no-create-categories'] !== true,
    reactivateCategories: values['reactivate-categories'] === true,
    categoryMap,
    categoryDepth: depth,
    uncategorized: values.uncategorized ?? 'Uncategorized',
    incomeCategories: (values['income-categories'] ?? '').split(',').map((s) => s.trim()).filter(Boolean),
    positivesAreDeposits: values['positives-are-deposits'] === true,
    rules,
    miscCategory: values['misc-category'] ?? 'Misc',
    autoPlan: values['no-auto-plan'] !== true,
    unpairedTransfers: unpaired,
    reconciledAsCleared: values['reconciled-as-cleared'] === true,
    stopOnError: values['stop-on-error'] === true,
    overrides,
    dateFormat,
    delimiter: values.delimiter,
  });
}

async function main() {
  const opts = parseOptions(process.argv.slice(2));

  const envFile = findEnvFile(opts.envFile);
  if (envFile) {
    await loadEnvFile(envFile);
    console.log(`Loaded environment from ${envFile}`);
  }
  const db = resolveDatabaseConfig(process.env, opts.databaseUrl);
  if (!db) {
    throw new Error(
      'No database settings found. Set DATABASE_URL (or PGHOST/PGUSER/PGPASSWORD/PGDATABASE, ' +
        'or DB_HOST/DB_USER/DB_PASSWORD/DB_NAME) in the environment or a .env file. ' +
        (envFile ? `Checked ${envFile}.` : 'No .env file was found; use --env-file <path> if yours is elsewhere.')
    );
  }
  console.log(`Database settings from: ${db.source}`);

  const text = fs.readFileSync(opts.file, 'utf8');
  const parsed = await parseTable(text, opts.delimiter ?? detectDelimiter(text));
  if (parsed.rows.length === 0) throw new Error('The CSV has no data rows');

  const cols = resolveColumns(parsed.headers, opts.overrides);
  console.log('Columns detected:');
  for (const [field, i] of Object.entries(cols)) console.log(`  ${field.padEnd(9)} <- "${parsed.headers[i]}"`);
  if (cols.account === undefined && !opts.defaultAccount) {
    throw new Error('The CSV has no Account column, so pass --account "<account name>"');
  }

  const { txns, problems, groupedSplits, groupedRows } = readTransactions(parsed, cols, opts);
  console.log(`\nRead ${txns.length} transactions from ${parsed.rows.length} rows.`);
  if (groupedSplits > 0) {
    console.log(`Assembled ${groupedSplits} split transaction(s) from ${groupedRows} "Is Split" rows.`);
  }
  if (problems.length > 0) {
    console.log(`${problems.length} row(s) could not be read:`);
    for (const p of problems.slice(0, 25)) console.log(`  line ${p.row}: ${p.message}`);
    if (problems.length > 25) console.log(`  ...and ${problems.length - 25} more`);
  }
  if (txns.length === 0) throw new Error('Nothing to import');

  const pgModule = await import('pg').catch(() => {
    throw new Error('The "pg" package is required: npm install pg');
  });
  const pg = pgModule.default ?? pgModule;
  const client = new pg.Client(db.config);
  await client.connect();
  try {
    console.log(`\nDatabase: ${db.describe}   Mode: ${opts.commit ? 'COMMIT' : 'dry run'}`);
    const report = await runImport(client, txns, opts);
    process.exitCode = report.errors.length > 0 || problems.length > 0 ? 2 : 0;
  } finally {
    await client.end();
  }
}

// Run only when executed directly (so the functions above can be imported and tested).
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => {
    console.error(`\nError: ${e.message}`);
    process.exit(1);
  });
}