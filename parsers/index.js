// parsers/index.js — Bank statement parser registry (pluggable)
// Add a new format: create parsers/<name>-parser.js, register it here.

const parsers = {
  csv: require('./csv-parser'),
  mt940: require('./mt940-parser'),
};

/**
 * Detect the format of a bank statement file.
 * @param {Buffer} buffer — raw file contents
 * @param {string} filename — original filename
 * @returns {string} — parser key ('csv', 'mt940', etc.)
 */
function detectFormat(buffer, filename) {
  const lowerName = (filename || '').toLowerCase();

  // Check file extension first
  if (lowerName.endsWith('.sta') || lowerName.endsWith('.mt940') || lowerName.endsWith('.940')) {
    return 'mt940';
  }

  // Check content signature — MT940 files start with :20: or contain SWIFT tags
  const head = buffer.toString('utf-8', 0, Math.min(buffer.length, 512));
  if (/^:20:/.test(head.trim()) || /\n:20:/.test(head)) {
    return 'mt940';
  }

  // Default to CSV
  return 'csv';
}

/**
 * Parse a bank statement file using auto-detected format.
 * @param {Buffer} buffer — raw file contents
 * @param {string} filename — original filename
 * @returns {Array<{date: string, amount: number, description: string, [direction]: string, [reference]: string}>}
 */
function parse(buffer, filename) {
  const format = detectFormat(buffer, filename);
  if (!parsers[format]) {
    throw new Error('Неподдържан формат на банково извлечение: ' + format);
  }
  return parsers[format].parse(buffer);
}

/**
 * Register a new parser format.
 * @param {string} name — format key
 * @param {{parse: function}} parser — parser module with parse(buffer) method
 */
function registerParser(name, parser) {
  if (!parser || typeof parser.parse !== 'function') {
    throw new Error('Parser must export a parse(buffer) function');
  }
  parsers[name] = parser;
}

module.exports = { parse, detectFormat, registerParser };
