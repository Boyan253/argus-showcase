// bank-module.js — Express router for bank statement matching (Module 2)
const express = require('express');
const router = express.Router();
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const db = require('./db');
const bankParser = require('./parsers');

// --- RBAC helpers (shared module) ---
const { requireClientAccess, getEffectiveClientEik } = require('./rbac');

// Supported bank statement extensions
const SUPPORTED_EXTENSIONS = ['.csv', '.sta', '.mt940', '.940'];

// Multer setup: CSV + MT940, max 2MB, stored in memory
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 2 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    if (!SUPPORTED_EXTENSIONS.includes(ext)) {
      return cb(new Error('UNSUPPORTED_FORMAT'));
    }
    cb(null, true);
  }
});

// In-memory store for parsed statements (keyed by statement_id)
const statementStore = new Map();

// FIX 4 (Argus): TTL + max-size eviction for in-memory Maps
const STORE_MAX_AGE_MS = 60 * 60 * 1000; // 1 hour
const STORE_MAX_SIZE = 1000;

function evictOldEntries(store) {
  const now = Date.now();
  for (const [key, value] of store) {
    if (value._createdAt && (now - value._createdAt) > STORE_MAX_AGE_MS) {
      store.delete(key);
    }
  }
  // If still over max size, remove oldest entries
  if (store.size > STORE_MAX_SIZE) {
    const entries = Array.from(store.entries())
      .sort((a, b) => (a[1]._createdAt || 0) - (b[1]._createdAt || 0));
    const toRemove = entries.length - STORE_MAX_SIZE;
    for (let i = 0; i < toRemove; i++) {
      store.delete(entries[i][0]);
    }
  }
}

// File paths
const FIXTURE_PATH = path.join(__dirname, 'sample-bank-statements', 'abv-bank-march.fixture.json');

// --- Helper: generate IDs ---
function generateId(prefix) {
  const hex = crypto.randomBytes(2).toString('hex');
  return `${prefix}_${Date.now()}_${hex}`;
}

// --- Helper: read JSON file safely ---
function readJSON(filePath, fallback) {
  try {
    const raw = fs.readFileSync(filePath, 'utf-8');
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

// CSV parsing logic extracted to parsers/csv-parser.js
// MT940 parsing logic in parsers/mt940-parser.js
// Auto-detection via parsers/index.js

// --- Payment method → credit account mapping (configurable) ---
const BANK_CREDIT_ACCOUNTS = {
  'bank_transfer': { account: '503', name: 'Разплащателна сметка' },
  'cash':          { account: '501', name: 'Каса' },
  'card':          { account: '503', name: 'Разплащателна сметка', tag: 'card' },
  'foreign':       { account: '505', name: 'Разплащателна сметка във валута' },
};

// --- Detect payment type from transaction description ---
function detectPaymentTypeFromDescription(description) {
  const desc = (description || '').toLowerCase();
  if (/каса|в\s*брой|cash/.test(desc)) return 'cash';
  if (/pos|карт|card|с\s*карта/.test(desc)) return 'card';
  if (/eur|usd|gbp|chf|валут|foreign/.test(desc)) return 'foreign';
  return 'bank_transfer';
}

// --- Determine debit/credit accounts based on direction (purchase vs sale) ---
function getPaymentKontirovka(invoice, paymentType, amount) {
  const creditMapping = BANK_CREDIT_ACCOUNTS[paymentType] || BANK_CREDIT_ACCOUNTS['bank_transfer'];
  const direction = invoice.direction || 'purchase';

  if (direction === 'sale') {
    // Sales payment: Dt 503/501 / Ct 411 (Клиенти)
    return {
      debit_account: creditMapping.account,
      debit_name: creditMapping.name,
      debit_partner: invoice.supplier_name,
      credit_account: '411',
      credit_name: 'Клиенти',
      amount: amount,
      payment_type: paymentType,
      payment_type_label: paymentType === 'cash' ? 'В брой' : paymentType === 'card' ? 'С карта' : paymentType === 'foreign' ? 'Валутен превод' : 'По банков път',
    };
  }

  // Purchase payment: Dt 401 (Доставчици) / Ct 503/501/505
  return {
    debit_account: '401',
    debit_name: 'Доставчици',
    debit_partner: invoice.supplier_name,
    credit_account: creditMapping.account,
    credit_name: creditMapping.name,
    amount: amount,
    payment_type: paymentType,
    payment_type_label: paymentType === 'cash' ? 'В брой' : paymentType === 'card' ? 'С карта' : paymentType === 'foreign' ? 'Валутен превод' : 'По банков път',
  };
}

// --- Match Logic: match bank transactions to invoices ---
// matchedInvoiceIds: Set of fully-matched invoice IDs (exclude from candidates)
// partialMatchedAmounts: Map of invoice_id -> cumulative matched amount (for partial payment tracking)
function matchTransactions(transactions, historyEntries, matchedInvoiceIds, partialMatchedAmounts) {
  // Filter history to only invoice-type entries (not payment entries)
  const invoices = historyEntries.filter(h => !h.type || h.type === 'invoice');
  const partialAmounts = partialMatchedAmounts || new Map();

  return transactions.map((tx, index) => {
    // Find candidate invoices: exclude fully-matched, allow partially-matched
    const candidates = invoices.filter(inv => !matchedInvoiceIds.has(inv.invoice_id));

    let bestMatch = null;
    let confidence = 'none';
    let isPartial = false;

    // Helper: get remaining amount for an invoice after previous partial payments
    function getRemainingAmount(inv) {
      const previouslyMatched = partialAmounts.get(inv.invoice_id) || 0;
      return inv.total_amount - previouslyMatched;
    }

    // --- Helper: check if supplier name matches the transaction description ---
    // Uses EIK-based matching as primary method when EIK is available in description,
    // then falls back to name matching with at least 2 words (or full name if short).
    function supplierMatchesDescription(inv, description) {
      const descLower = description.toLowerCase();

      // Primary: EIK-based matching — most reliable when EIK appears in description
      if (inv.supplier_eik && inv.supplier_eik.length >= 9) {
        if (descLower.includes(inv.supplier_eik)) {
          return true;
        }
      }

      // Secondary: name-based matching with improved logic
      if (!inv.supplier_name) return false;
      const supplierName = inv.supplier_name.toLowerCase().trim();

      // If name is short (< 10 chars), match the full name
      if (supplierName.length < 10) {
        return descLower.includes(supplierName);
      }

      // Match at least the first 2 words (if available) for longer names
      const words = supplierName.split(/\s+/).filter(w => w.length > 0);
      if (words.length >= 2) {
        const twoWordPrefix = words.slice(0, 2).join(' ');
        return descLower.includes(twoWordPrefix);
      }

      // Single-word name: match the whole word
      return descLower.includes(words[0]);
    }

    // Try high confidence first: supplier name match + amount match (±1лв) against remaining
    const highMatches = candidates.filter(inv => {
      const nameMatch = supplierMatchesDescription(inv, tx.description);
      const remaining = getRemainingAmount(inv);
      const amountMatch = Math.abs(remaining - tx.amount) <= 1.0;
      return nameMatch && amountMatch;
    });

    if (highMatches.length > 0) {
      // Tie-breaker: most recent by processed_at
      highMatches.sort((a, b) => new Date(b.processed_at) - new Date(a.processed_at));
      bestMatch = highMatches[0];
      confidence = 'high';
    } else {
      // Try medium confidence: amount match only (±1лв) against remaining
      const mediumMatches = candidates.filter(inv => {
        const remaining = getRemainingAmount(inv);
        return Math.abs(remaining - tx.amount) <= 1.0;
      });

      if (mediumMatches.length > 0) {
        mediumMatches.sort((a, b) => new Date(b.processed_at) - new Date(a.processed_at));
        bestMatch = mediumMatches[0];
        confidence = 'medium';
      } else {
        // Try partial payment: transaction amount < remaining invoice amount, name match
        const partialMatches = candidates.filter(inv => {
          const nameMatch = supplierMatchesDescription(inv, tx.description);
          const remaining = getRemainingAmount(inv);
          return nameMatch && tx.amount > 0 && tx.amount < remaining;
        });
        if (partialMatches.length > 0) {
          partialMatches.sort((a, b) => new Date(b.processed_at) - new Date(a.processed_at));
          bestMatch = partialMatches[0];
          confidence = 'low';
          isPartial = true;
        }
      }
    }

    // Detect payment type from transaction description
    const paymentType = detectPaymentTypeFromDescription(tx.description);

    const previouslyMatchedAmount = bestMatch ? (partialAmounts.get(bestMatch.invoice_id) || 0) : 0;
    const remainingAfterThis = bestMatch && isPartial
      ? parseFloat((bestMatch.total_amount - previouslyMatchedAmount - tx.amount).toFixed(2))
      : null;

    const result = {
      index,
      date: tx.date,
      amount: tx.amount,
      description: tx.description,
      matched_invoice: bestMatch ? {
        invoice_id: bestMatch.invoice_id,
        invoice_number: bestMatch.invoice_number,
        supplier_name: bestMatch.supplier_name,
        total_amount: bestMatch.total_amount,
        direction: bestMatch.direction || 'purchase',
        previously_matched: previouslyMatchedAmount,
      } : null,
      match_confidence: confidence,
      is_partial: isPartial,
      remaining_amount: remainingAfterThis,
      payment_kontirovka: bestMatch ? getPaymentKontirovka(bestMatch, paymentType, tx.amount) : null
    };

    return result;
  });
}

// --- POST /api/upload-statement ---
router.post('/api/upload-statement', (req, res, next) => {
  upload.single('file')(req, res, (err) => {
    if (err) {
      if (err.message === 'UNSUPPORTED_FORMAT') {
        return res.json({
          success: false,
          error: 'Поддържани формати: CSV, MT940 (.csv, .sta, .mt940). PDF банкови извлечения са в следваща версия.'
        });
      }
      return res.json({ success: false, error: err.message });
    }

    try {
      const clientEik = getEffectiveClientEik(req);
      if (clientEik === '__none__') {
        return res.json({ success: false, error: 'Нямате присвоени клиенти.' });
      }
      if (clientEik && !requireClientAccess(req, res, clientEik)) return;
      let transactions;
      let fixtureMode = false;

      // Check FIXTURE_MODE
      const isFixtureForce = process.env.FIXTURE_MODE === 'force';

      if (!req.file && isFixtureForce) {
        // No file uploaded but fixture mode is on — use fixture
        const fixture = readJSON(FIXTURE_PATH, { transactions: [] });
        transactions = fixture.transactions;
        fixtureMode = true;
      } else if (!req.file) {
        return res.json({ success: false, error: 'Не е качен файл.' });
      } else {
        // Parse the uploaded bank statement (auto-detect format: CSV or MT940)
        transactions = bankParser.parse(req.file.buffer, req.file.originalname);
      }

      // Read history and matches/payments from SQLite
      const history = db.getHistory(clientEik || null);
      const matches = db.getMatches(clientEik || null);
      const payments = db.getPayments(clientEik || null);

      // Filter history by client_eik if provided
      const filteredHistory = clientEik
        ? history.filter(h => h.client_eik === clientEik)
        : history;

      // Build set of fully-matched invoice IDs and map of partial amounts
      // An invoice is fully matched only if all its payments sum to >= total_amount
      // or if any payment has status != 'partial'
      const invoicePaymentSums = new Map();
      const invoiceTotals = new Map();
      const partialMatchedAmounts = new Map();
      const fullyMatchedInvoiceIds = new Set();

      // Gather invoice totals from history
      filteredHistory.forEach(h => {
        if ((!h.type || h.type === 'invoice') && h.invoice_id) {
          invoiceTotals.set(h.invoice_id, h.total_amount || 0);
        }
      });

      // Sum payments per invoice and determine full vs partial
      payments.forEach(p => {
        if (!p.invoice_id) return;
        const currentSum = invoicePaymentSums.get(p.invoice_id) || 0;
        invoicePaymentSums.set(p.invoice_id, currentSum + (p.amount || 0));
      });

      for (const [invoiceId, matchedSum] of invoicePaymentSums.entries()) {
        const invoiceTotal = invoiceTotals.get(invoiceId) || 0;
        if (matchedSum >= invoiceTotal - 1.0) {
          // Fully matched (within 1 lev tolerance)
          fullyMatchedInvoiceIds.add(invoiceId);
        } else {
          // Partially matched — track cumulative amount
          partialMatchedAmounts.set(invoiceId, matchedSum);
        }
      }

      // Also mark invoices with non-partial match status as fully matched
      matches.forEach(m => {
        if (m.invoice_id && !fullyMatchedInvoiceIds.has(m.invoice_id)) {
          // Check if this invoice has any payment with non-partial status
          const hasFullPayment = payments.some(p =>
            p.invoice_id === m.invoice_id && p.status !== 'partial'
          );
          if (hasFullPayment) {
            fullyMatchedInvoiceIds.add(m.invoice_id);
            partialMatchedAmounts.delete(m.invoice_id);
          }
        }
      });

      // Run match logic with partial payment awareness
      const matchedTransactions = matchTransactions(transactions, filteredHistory, fullyMatchedInvoiceIds, partialMatchedAmounts);

      // Generate statement_id and store in memory
      const statementId = generateId('stmt');
      // FIX 4 (Argus): Evict old entries before adding new ones
      evictOldEntries(statementStore);
      statementStore.set(statementId, {
        transactions: matchedTransactions,
        client_eik: clientEik,
        created_at: new Date().toISOString(),
        _createdAt: Date.now()
      });

      return res.json({
        success: true,
        statement_id: statementId,
        transactions: matchedTransactions,
        fixture_mode: fixtureMode
      });
    } catch (error) {
      console.error(error);
      return res.json({ success: false, error: 'Грешка при обработка на банково извлечение.' });
    }
  });
});

// --- POST /api/approve-match ---
router.post('/api/approve-match', express.json(), (req, res) => {
  try {
    const { statement_id, transaction_index, invoice_id } = req.body;

    // Validate statement exists in memory
    const statement = statementStore.get(statement_id);
    if (!statement) {
      return res.json({
        success: false,
        error: `Извлечението не е намерено: ${statement_id}`
      });
    }
    const stmtClientEik = statement.client_eik || getEffectiveClientEik(req);
    if (stmtClientEik && stmtClientEik !== '__none__' && !requireClientAccess(req, res, stmtClientEik)) return;
    if (stmtClientEik === '__none__') {
      return res.json({ success: false, error: 'Нямате присвоени клиенти.' });
    }

    // Find the transaction
    const tx = statement.transactions.find(t => t.index === transaction_index);
    if (!tx) {
      return res.json({
        success: false,
        error: `Транзакция с индекс ${transaction_index} не е намерена в извлечение ${statement_id}`
      });
    }

    // NOTE: Invoice finality and cumulative payment checks are now performed
    // inside the SQL transaction (approveMatchAtomic) to prevent race conditions
    // where concurrent requests could both pass the JS-side check.

    if (!tx.matched_invoice) {
      return res.json({
        success: false,
        error: `Няма предложено съвпадение за транзакция с индекс ${transaction_index}`
      });
    }

    if (tx.matched_invoice.invoice_id !== invoice_id) {
      return res.json({
        success: false,
        error: `Фактура ${invoice_id} не е предложеното съвпадение за транзакция ${transaction_index}`
      });
    }

    // Generate match_id
    const matchId = generateId('match');

    // Build match row
    const matchRow = {
      match_id: matchId,
      statement_id: statement_id,
      transaction_index: transaction_index,
      invoice_id: invoice_id,
      invoice_number: tx.matched_invoice ? tx.matched_invoice.invoice_number : '',
      supplier_name: tx.matched_invoice ? tx.matched_invoice.supplier_name : tx.description,
      amount: tx.amount,
      match_confidence: tx.match_confidence,
      approved_at: new Date().toISOString(),
      transaction_date: tx.date || null,
    };

    // Build payment row using dynamic kontirovka
    const kontirovka = tx.payment_kontirovka || {};
    const paymentRow = {
      match_id: matchId,
      statement_id: statement_id,
      transaction_index: transaction_index,
      client_eik: statement.client_eik,
      invoice_id: invoice_id,
      invoice_number: tx.matched_invoice ? tx.matched_invoice.invoice_number : '',
      supplier_name: tx.matched_invoice ? tx.matched_invoice.supplier_name : tx.description,
      supplier_eik: '',
      amount: tx.amount,
      debit_account: kontirovka.debit_account || '401',
      debit_name: kontirovka.debit_name || 'Доставчици',
      debit_partner: kontirovka.debit_partner || (tx.matched_invoice ? tx.matched_invoice.supplier_name : tx.description),
      credit_account: kontirovka.credit_account || '503',
      credit_name: kontirovka.credit_name || 'Разплащателна сметка в лева',
      status: tx.is_partial ? 'partial' : 'approved',
      processed_at: new Date().toISOString()
    };

    // If we have the matched invoice, grab its supplier_eik from the invoices table
    if (tx.matched_invoice) {
      const originalInvoice = db.getInvoice(invoice_id);
      if (originalInvoice && originalInvoice.supplier_eik) {
        paymentRow.supplier_eik = originalInvoice.supplier_eik;
      }
    }

    // FIX: Race condition — use atomic transaction for check-then-insert
    // to prevent duplicate matches from concurrent requests
    const result = db.approveMatchAtomic(matchRow, paymentRow);
    if (result.error) {
      return res.json({ success: false, error: result.error });
    }

    return res.json({
      success: true,
      match_id: matchId,
      status: 'matched'
    });
  } catch (error) {
    console.error(error);
    return res.json({ success: false, error: 'Грешка при потвърждаване на съвпадение.' });
  }
});

module.exports = router;
