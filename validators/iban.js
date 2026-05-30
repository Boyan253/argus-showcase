// validators/iban.js — IBAN Validation (ISO 13616)
// Pluggable validator module for International Bank Account Numbers

// Country-specific IBAN lengths (subset of most common, especially EU + Bulgaria)
const IBAN_LENGTHS = {
  'AL': 28, 'AD': 24, 'AT': 20, 'AZ': 28, 'BH': 22, 'BY': 28, 'BE': 16,
  'BA': 20, 'BR': 29, 'BG': 22, 'CR': 22, 'HR': 21, 'CY': 28, 'CZ': 24,
  'DK': 18, 'DO': 28, 'TL': 23, 'EE': 20, 'FO': 18, 'FI': 18, 'FR': 27,
  'GE': 22, 'DE': 22, 'GI': 23, 'GR': 27, 'GL': 18, 'GT': 28, 'HU': 28,
  'IS': 26, 'IE': 22, 'IL': 23, 'IT': 27, 'JO': 30, 'KZ': 20, 'XK': 20,
  'KW': 30, 'LV': 21, 'LB': 28, 'LI': 21, 'LT': 20, 'LU': 20, 'MK': 19,
  'MT': 31, 'MR': 27, 'MU': 30, 'MC': 27, 'MD': 24, 'ME': 22, 'NL': 18,
  'NO': 15, 'PK': 24, 'PS': 29, 'PL': 28, 'PT': 25, 'QA': 29, 'RO': 24,
  'LC': 32, 'SM': 27, 'ST': 25, 'SA': 24, 'RS': 22, 'SC': 31, 'SK': 24,
  'SI': 19, 'ES': 24, 'SE': 24, 'CH': 21, 'TN': 24, 'TR': 26, 'UA': 29,
  'AE': 23, 'GB': 22, 'VG': 24,
};

/**
 * Validate an IBAN using the ISO 13616 MOD-97 algorithm.
 * @param {string} iban - IBAN string (spaces allowed, will be stripped)
 * @returns {{valid: boolean, country: string, error: string|null, formatted: string}}
 */
function validateIBAN(iban) {
  // Strip spaces and convert to uppercase
  const cleaned = String(iban || '').replace(/\s+/g, '').toUpperCase();

  // Basic format check: must start with 2 letters + 2 digits
  if (!/^[A-Z]{2}\d{2}/.test(cleaned)) {
    return { valid: false, country: '', error: 'Невалиден формат на IBAN', formatted: cleaned };
  }

  const country = cleaned.slice(0, 2);

  // Length check
  if (cleaned.length < 15 || cleaned.length > 34) {
    return { valid: false, country, error: 'Невалидна дължина на IBAN', formatted: cleaned };
  }

  // Reject unknown country codes
  if (!IBAN_LENGTHS[country]) {
    return { valid: false, country, error: `Непознат код на държава: ${country}`, formatted: cleaned };
  }
  // Country-specific length check
  if (cleaned.length !== IBAN_LENGTHS[country]) {
    return {
      valid: false,
      country,
      error: `IBAN за ${country} трябва да е ${IBAN_LENGTHS[country]} символа (подадени: ${cleaned.length})`,
      formatted: cleaned
    };
  }

  // Only alphanumeric characters allowed
  if (!/^[A-Z0-9]+$/.test(cleaned)) {
    return { valid: false, country, error: 'IBAN съдържа невалидни символи', formatted: cleaned };
  }

  // MOD-97 check: move first 4 chars to end, convert letters to numbers (A=10, B=11, ...)
  const rearranged = cleaned.slice(4) + cleaned.slice(0, 4);
  const numeric = rearranged.replace(/[A-Z]/g, ch => (ch.charCodeAt(0) - 55).toString());

  // Use BigInt for modulo calculation (IBAN numeric string can be very long)
  try {
    const remainder = BigInt(numeric) % 97n;
    if (remainder !== 1n) {
      return { valid: false, country, error: 'Невалидна контролна сума на IBAN', formatted: formatIBAN(cleaned) };
    }
  } catch (e) {
    return { valid: false, country, error: 'Грешка при валидация на IBAN', formatted: cleaned };
  }

  return { valid: true, country, error: null, formatted: formatIBAN(cleaned) };
}

/**
 * Format IBAN with spaces every 4 characters for display.
 * @param {string} iban - Clean IBAN string (no spaces)
 * @returns {string} Formatted IBAN (e.g., "BG80 BNBG 9661 1020 3456 78")
 */
function formatIBAN(iban) {
  const cleaned = String(iban || '').replace(/\s+/g, '').toUpperCase();
  return cleaned.replace(/(.{4})/g, '$1 ').trim();
}

module.exports = { validateIBAN, formatIBAN, IBAN_LENGTHS };
