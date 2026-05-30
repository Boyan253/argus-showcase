// adapters/helpers.js — Shared helper functions for export adapters

/**
 * Convert DD.MM.YYYY to MM/DD/YYYY (NetSuite default date format)
 */
function toUSDate(ddmmyyyy) {
  if (!ddmmyyyy) return '';
  const parts = ddmmyyyy.split('.');
  if (parts.length !== 3) return ddmmyyyy;
  const dd = String(parseInt(parts[0], 10)).padStart(2, '0');
  const mm = String(parseInt(parts[1], 10)).padStart(2, '0');
  const yyyy = parts[2];
  return `${mm}/${dd}/${yyyy}`;
}

/**
 * Add N days to DD.MM.YYYY date and return MM/DD/YYYY
 */
function addDays(ddmmyyyy, days) {
  if (!ddmmyyyy) return '';
  const parts = ddmmyyyy.split('.');
  if (parts.length !== 3) return '';
  const d = new Date(parseInt(parts[2], 10), parseInt(parts[1], 10) - 1, parseInt(parts[0], 10));
  d.setDate(d.getDate() + days);
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  const yyyy = d.getFullYear();
  return `${mm}/${dd}/${yyyy}`;
}

/**
 * Format number with dot decimal (never comma), 2 decimal places
 */
function fmtNum(num) {
  return (Number(num) || 0).toFixed(2);
}

/**
 * Format number with comma decimal (Bulgarian format), 2 decimal places
 */
function fmtBG(num) {
  return (Number(num) || 0).toFixed(2).replace('.', ',');
}

/**
 * Escape CSV field (comma-separated)
 */
function csvField(val) {
  let s = String(val || '');
  // Neutralize formula injection at start of field (=, +, -, @, tab, carriage return)
  if (/^[=+\-@\t\r]/.test(s)) {
    s = "'" + s;
  }
  // Neutralize formula injection chars after newlines within the field
  // (a newline inside a quoted CSV field could start a new logical row in some parsers)
  s = s.replace(/(\n)([=+\-@\t\r])/g, "$1'$2");
  if (s.includes(',') || s.includes('"') || s.includes('\n')) {
    return '"' + s.replace(/"/g, '""') + '"';
  }
  return s;
}

/**
 * Escape CSV field (semicolon-separated) — same injection protection as csvField,
 * but quotes fields containing semicolons instead of commas.
 * Use this for Bulgarian adapters that produce semicolon-delimited CSV.
 */
function csvFieldSemicolon(val) {
  let s = String(val || '');
  if (/^[=+\-@\t\r]/.test(s)) {
    s = "'" + s;
  }
  s = s.replace(/(\n)([=+\-@\t\r])/g, "$1'$2");
  if (s.includes(';') || s.includes('"') || s.includes('\n')) {
    return '"' + s.replace(/"/g, '""') + '"';
  }
  return s;
}

/**
 * Convert DD.MM.YYYY to YYYY-MM-DD (ISO)
 */
function toISODate(ddmmyyyy) {
  if (!ddmmyyyy) return '';
  const parts = ddmmyyyy.split('.');
  if (parts.length !== 3) return ddmmyyyy;
  return `${parts[2]}-${parts[1].padStart(2, '0')}-${parts[0].padStart(2, '0')}`;
}

/**
 * Get today's date as YYYY-MM-DD
 */
function todayISO() {
  return new Date().toISOString().split('T')[0];
}

/**
 * Compute VAT amounts from a history row
 */
function computeAmounts(row) {
  const totalAmount = row.total_amount || 0;
  // Use actual VAT rate if available, fallback to 20% (totalAmount / 6)
  let vatAmount;
  if (row.vat_amount != null) {
    vatAmount = row.vat_amount;
  } else if (row.vat_rate != null && row.vat_rate > 0) {
    vatAmount = parseFloat((totalAmount * row.vat_rate / (100 + row.vat_rate)).toFixed(2));
  } else {
    // Bulgarian standard VAT rate fallback (20% = total / 6)
    vatAmount = parseFloat((totalAmount / 6).toFixed(2));
  }
  const taxBase = row.tax_base != null
    ? row.tax_base
    : parseFloat((totalAmount - vatAmount).toFixed(2));
  return { totalAmount, vatAmount, taxBase };
}

module.exports = {
  toUSDate,
  addDays,
  fmtNum,
  fmtBG,
  csvField,
  csvFieldSemicolon,
  toISODate,
  todayISO,
  computeAmounts
};
