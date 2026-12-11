'use strict';

/**
 * CSV -> PostgreSQL importer skeleton (config-driven).
 *
 * Usage:
 *   node import-csv.js <csv-file> <config.json> [--dry-run]
 *
 * --dry-run parses, transforms and validates every row but writes nothing.
 *
 * Config file (see config.categories.json):
 *   table             target table name
 *   columns[]         one entry per target column, in insert order:
 *       column_name   target column in the table (required)
 *       index         0-based position of the value in the CSV row
 *       value         constant used for every row; if present it wins over index
 *       is_currency   true => value like "$12.45" becomes the integer 1245 (cents)
 *   batchSize         rows per INSERT statement
 *   failOnInvalidRow  true => abort and roll back on the first bad row
 *   parseOptions      passed to csv-parse. If parseOptions.columns is truthy the
 *                     first non-empty CSV row is treated as a header and skipped.
 *                     (Rows are always read as arrays so that `index` works.)
 *
 * Places you may want to customize:
 *   transformRow()   - build the row object from a CSV record
 *   validateRow()    - reject bad rows
 *   insertBatch()    - custom SQL (ON CONFLICT, RETURNING, multiple tables, ...)
 */

require('dotenv').config();

const fs = require('fs');
const path = require('path');
const { parse } = require('csv-parse');
const { Pool } = require('pg');

// ---------------------------------------------------------------------------
// Command line + config
// ---------------------------------------------------------------------------

const args = process.argv.slice(2);
const positional = args.filter((a) => !a.startsWith('--'));
const CSV_PATH = positional[0];
const CONFIG_PATH = positional[1];
const DRY_RUN = args.includes('--dry-run');

/** Read the JSON config file, validate it, and return a normalized config. */
function loadConfig(configPath) {
  const raw = JSON.parse(fs.readFileSync(path.resolve(configPath), 'utf8'));

  if (!raw.table || typeof raw.table !== 'string') {
    throw new Error('Config: "table" is required');
  }
  if (!Array.isArray(raw.columns) || raw.columns.length === 0) {
    throw new Error('Config: "columns" must be a non-empty array');
  }

  const columns = raw.columns.map((col, i) => {
    const label = `Config: columns[${i}]`;
    if (!col.column_name || typeof col.column_name !== 'string') {
      throw new Error(`${label} is missing "column_name"`);
    }

    // hasOwnProperty so that constants like false, 0, "" and null are allowed.
    const hasValue = Object.prototype.hasOwnProperty.call(col, 'value');
    const hasIndex = col.index !== undefined && col.index !== null;

    if (!hasValue && !hasIndex) {
      throw new Error(`${label} (${col.column_name}) needs an "index" or a "value"`);
    }
    if (hasIndex && (!Number.isInteger(col.index) || col.index < 0)) {
      throw new Error(`${label} (${col.column_name}) "index" must be an integer >= 0`);
    }

    return {
      name: col.column_name,
      index: hasIndex ? col.index : null,
      hasValue,
      value: hasValue ? col.value : undefined,
      isCurrency: col.is_currency === true,
    };
  });

  const batchSize = raw.batchSize || 500;
  if (batchSize * columns.length > 65535) {
    throw new Error(
      `Config: batchSize (${batchSize}) x columns (${columns.length}) exceeds the ` +
        'Postgres limit of 65,535 parameters per statement'
    );
  }

  const parseOptions = { ...(raw.parseOptions || {}) };
  const hasHeader = Boolean(parseOptions.columns);
  parseOptions.columns = false; // always read rows as arrays so "index" works

  return {
    table: raw.table,
    columns,
    columnNames: columns.map((c) => c.name),
    batchSize,
    failOnInvalidRow: raw.failOnInvalidRow === true,
    hasHeader,
    parseOptions,
  };
}

// ---------------------------------------------------------------------------
// Value conversion
// ---------------------------------------------------------------------------

/**
 * Convert a currency string to an integer number of cents without using
 * floating point math. "$12.45" -> 1245, "1,234.5" -> 123450, "(3.00)" -> -300.
 * Extra decimals are rounded half away from zero: "992.1600000000001" -> 99216.
 * Empty values become null. Anything unparseable throws.
 */
function toCents(input) {
  if (input === undefined || input === null) return null;

  let s = String(input).trim();
  if (s === '') return null;

  let negative = false;
  if (/^\(.*\)$/.test(s)) {
    negative = true; // accounting style negative: (12.45)
    s = s.slice(1, -1);
  }
  s = s.replace(/[$,\s]/g, '');
  if (s.startsWith('-')) {
    negative = true;
    s = s.slice(1);
  } else if (s.startsWith('+')) {
    s = s.slice(1);
  }

  const match = /^(\d*)(?:\.(\d*))?$/.exec(s);
  if (!match || (match[1] === '' && !match[2])) {
    throw new Error(`Invalid currency value: "${input}"`);
  }

  const whole = match[1] || '0';
  const fraction = (match[2] || '').padEnd(3, '0');
  let cents = Number(whole) * 100 + Number(fraction.slice(0, 2));
  if (fraction[2] >= '5') cents += 1;

  if (!Number.isSafeInteger(cents)) {
    throw new Error(`Currency value too large: "${input}"`);
  }
  return negative && cents !== 0 ? -cents : cents;
}

/** Plain (non-currency) values: missing or empty cells become null. */
function toPlainValue(value) {
  if (value === undefined || value === '') return null;
  return value;
}

/** Get the value for one configured column from one CSV record (an array). */
function getColumnValue(col, record) {
  const rawValue = col.hasValue ? col.value : record[col.index];
  return col.isCurrency ? toCents(rawValue) : toPlainValue(rawValue);
}

// ---------------------------------------------------------------------------
// Transform / validate / insert  (customize as needed)
// ---------------------------------------------------------------------------

/**
 * Build the row object to insert from one CSV record (an array of strings).
 * The default implementation applies the column config. Return null to skip
 * the row, or throw to mark it invalid.
 *
 * @param {string[]} record
 * @param {number} recordNumber  1-based, not counting the header row
 * @param {object} config        the normalized config
 * @returns {Object|null}
 */
function transformRow(record, recordNumber, config) {
  const row = {};
  for (const col of config.columns) {
    row[col.name] = getColumnValue(col, record);
  }

  // TODO: any extra per-row logic. Example:
  // if (row.name === 'Total') return null;   // skip summary rows

  return row;
}

/**
 * Return an error message string if the row is invalid, otherwise null.
 *
 * @param {Object} row
 * @returns {string|null}
 */
function validateRow(row) {
  // TODO: add checks. Example:
  // if (!row.name) return 'name is required';
  return null;
}

/**
 * Insert one batch inside the open transaction. The default builds a single
 * parameterized multi-row INSERT. Replace for ON CONFLICT, RETURNING, etc.
 *
 * @param {import('pg').PoolClient} client
 * @param {Object[]} rows
 * @param {object} config
 * @returns {Promise<number>} number of rows inserted
 */
async function insertBatch(client, rows, config) {
  if (rows.length === 0) return 0;

  const { text, values } = buildMultiRowInsert(config.table, config.columnNames, rows);
  // Example upsert: text + ' ON CONFLICT (name) DO NOTHING'
  const result = await client.query(text, values);
  return result.rowCount;
}

// ---------------------------------------------------------------------------
// SQL helpers
// ---------------------------------------------------------------------------

/** Build "INSERT INTO t (a,b) VALUES ($1,$2),($3,$4)..." plus the flat values array. */
function buildMultiRowInsert(table, columnNames, rows) {
  const values = [];
  const placeholders = rows.map((row, rowIndex) => {
    const rowPlaceholders = columnNames.map((name, colIndex) => {
      values.push(row[name] === undefined ? null : row[name]);
      return `$${rowIndex * columnNames.length + colIndex + 1}`;
    });
    return `(${rowPlaceholders.join(', ')})`;
  });

  const quotedColumns = columnNames.map(quoteIdent).join(', ');
  const text = `INSERT INTO ${quoteIdent(table)} (${quotedColumns}) VALUES ${placeholders.join(', ')}`;
  return { text, values };
}

/** Safely quote a table or column name. */
function quoteIdent(name) {
  return `"${String(name).replace(/"/g, '""')}"`;
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main() {
  if (!CSV_PATH || !CONFIG_PATH) {
    console.error('Usage: node import-csv.js <csv-file> <config.json> [--dry-run]');
    process.exit(1);
  }
  for (const file of [CSV_PATH, CONFIG_PATH]) {
    if (!fs.existsSync(file)) {
      console.error(`File not found: ${file}`);
      process.exit(1);
    }
  }

  let config;
  try {
    config = loadConfig(CONFIG_PATH);
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }

  const stats = { read: 0, skipped: 0, invalid: 0, inserted: 0 };
  const pool = DRY_RUN ? null : new Pool(); // reads PG* variables from .env
  const client = pool ? await pool.connect() : null;

  try {
    if (client) await client.query('BEGIN');

    const parser = fs.createReadStream(CSV_PATH).pipe(parse(config.parseOptions));
    let headerPending = config.hasHeader;
    let batch = [];

    for await (const record of parser) {
      if (headerPending) {
        headerPending = false;
        continue;
      }
      stats.read += 1;

      let row = null;
      let error = null;
      try {
        row = transformRow(record, stats.read, config);
        if (row !== null) error = validateRow(row);
      } catch (err) {
        error = err.message;
      }

      if (error) {
        stats.invalid += 1;
        const message = `Record ${stats.read}: ${error}`;
        if (config.failOnInvalidRow) throw new Error(message);
        console.warn(`Skipping. ${message}`);
        continue;
      }
      if (row === null) {
        stats.skipped += 1;
        continue;
      }

      batch.push(row);
      if (batch.length >= config.batchSize) {
        stats.inserted += await flush(client, batch, config);
        batch = [];
      }
    }

    stats.inserted += await flush(client, batch, config);

    if (client) await client.query('COMMIT');
    console.log(DRY_RUN ? 'Dry run complete (nothing written).' : 'Import committed.');
  } catch (err) {
    if (client) await client.query('ROLLBACK');
    console.error('Import failed, transaction rolled back.');
    console.error(err);
    process.exitCode = 1;
  } finally {
    if (client) client.release();
    if (pool) await pool.end();
    console.log(stats);
  }
}

/** Insert a batch, or in dry-run mode just count it. */
async function flush(client, batch, config) {
  if (batch.length === 0) return 0;
  if (DRY_RUN) return batch.length;
  return insertBatch(client, batch, config);
}

if (require.main === module) {
  main();
}

module.exports = { loadConfig, toCents, transformRow, buildMultiRowInsert };