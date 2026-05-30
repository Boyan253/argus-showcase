// server.js — AutomatON Invoice Platform Backend
require('dotenv').config();

const express = require('express');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const iconv = require('iconv-lite');
const archiver = require('archiver');
const XLSX = require('xlsx');
const { simpleParser } = require('mailparser');
const db = require('./db');
const ai = require('./ai');
const adapterRegistry = require('./adapters/registry');
const { validateVAT, parseVATNumber } = require('./validators/vies');
const { validateIBAN } = require('./validators/iban');
const { processBatch } = require('./queue/processor');
const emailSender = require('./integrations/email-sender');
const bankSync = require('./integrations/bank-sync');
const napSubmit = require('./integrations/nap-submit');

// BNB fixed EUR/BGN rate (Bulgaria joined Eurozone Jan 2025, rate is irrevocable)
const BNB_EUR_RATE = 1.95583;

// Initialize SQLite database
db.initDB();

// --- Load smetkoplan.json at startup ---
const DATA_DIR = path.join(__dirname, 'data');
const SMETKOPLAN_PATH = path.join(DATA_DIR, 'smetkoplan.json');
const UPLOADS_DIR = path.join(__dirname, 'uploads');
const SAMPLE_DIR = path.join(__dirname, 'sample-invoices');

// Ensure data/ and uploads/ directories exist on startup (required for Railway ephemeral FS)
if (!fs.existsSync(DATA_DIR)) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}
if (!fs.existsSync(UPLOADS_DIR)) {
  fs.mkdirSync(UPLOADS_DIR, { recursive: true });
}

const smetkoplanData = JSON.parse(fs.readFileSync(SMETKOPLAN_PATH, 'utf-8'));

// Convert expense_types array to lookup object keyed by 'key' field
const expenseTypeLookup = {};
smetkoplanData.expense_types.forEach(et => {
  expenseTypeLookup[et.key] = et;
});

// Convert revenue_types array to lookup object keyed by 'key' field
const revenueTypeLookup = {};
if (smetkoplanData.revenue_types) {
  smetkoplanData.revenue_types.forEach(rt => {
    revenueTypeLookup[rt.key] = rt;
  });
}

// Valid revenue type keys for sales invoice classification
const VALID_REVENUE_KEYS = Object.keys(revenueTypeLookup);

function mapClientCatalogEntry(client) {
  return {
    name: client.name,
    eik: client.eik,
    city: client.city || '',
    contact_person: client.contact_person || '',
    phone: client.phone || '',
    email: client.email || '',
    archived: client.archived ? 1 : 0,
    default_adapter: client.default_adapter || null,
    notes: client.notes || null,
    address: client.address || null,
    contract_start: client.contract_start || null,
    contract_end: client.contract_end || null,
    monthly_fee: client.monthly_fee || null,
    tags: client.tags || null,
    client_status: client.client_status || 'active',
  };
}

function getRuntimeClients(includeArchived = false) {
  const clients = db.getClients(includeArchived).map(mapClientCatalogEntry);
  if (!includeArchived) {
    smetkoplanData.clients = clients;
  }
  return clients;
}

function getLiveSmetkoplanData() {
  return {
    ...smetkoplanData,
    clients: getRuntimeClients(false),
  };
}

function getClientNameByEik(clientEik) {
  if (!clientEik) {
    return '';
  }
  const dbClient = db.getClient(clientEik);
  if (dbClient && dbClient.name) {
    return dbClient.name;
  }
  return getRuntimeClients(false).find(client => client.eik === clientEik)?.name || clientEik;
}

function normalizeOptionalClientField(value) {
  const normalized = String(value == null ? '' : value).trim();
  return normalized || null;
}

function normalizeClientPayload(payload = {}) {
  return {
    name: String(payload.name || '').trim(),
    eik: String(payload.eik || '').replace(/\D+/g, '').trim(),
    city: normalizeOptionalClientField(payload.city),
    contact_person: normalizeOptionalClientField(payload.contact_person),
    phone: normalizeOptionalClientField(payload.phone),
    email: normalizeOptionalClientField(payload.email),
    default_adapter: normalizeOptionalClientField(payload.default_adapter),
    notes: normalizeOptionalClientField(payload.notes),
    address: normalizeOptionalClientField(payload.address),
    contract_start: normalizeOptionalClientField(payload.contract_start),
    contract_end: normalizeOptionalClientField(payload.contract_end),
    monthly_fee: payload.monthly_fee != null && payload.monthly_fee !== '' ? Number(payload.monthly_fee) : null,
    tags: normalizeOptionalClientField(payload.tags),
    client_status: normalizeOptionalClientField(payload.client_status) || 'active',
  };
}

function isValidClientEik(eik) {
  return /^\d{9}$/.test(String(eik || '')) || /^\d{13}$/.test(String(eik || ''));
}

getRuntimeClients(false);

// --- FIXTURE_MODE env var (force/fallback/off) ---
const FIXTURE_MODE = process.env.FIXTURE_MODE || 'fallback';
console.log(`[startup] FIXTURE_MODE = ${FIXTURE_MODE}`);

// --- Claude prompt (exact from section 4) ---
const CLAUDE_PROMPT = `You are a Bulgarian accounting invoice processor. You receive a purchase invoice (фактура за покупка) as an image or PDF.

TASK: Extract all data and classify the expense type.

EXTRACT these fields and return as JSON:
- supplier_name: string (name of the company issuing the invoice)
- supplier_eik: string (ЕИК/Булстат — 9 or 13 digits, or null if not found)
- buyer_name: string (name of the company receiving the invoice / получател)
- buyer_eik: string (9 or 13 digits, or null if not found)
- invoice_number: string (номер на фактурата)
- invoice_date: string (дата, format DD.MM.YYYY)
- document_type: string (one of: "фактура", "кредитно известие", "проформа", "дебитно известие", or other)
- tax_base: number (данъчна основа in BGN, or null if not found)
- vat_rate: number (ДДС percentage, usually 20, or null)
- vat_amount: number (ДДС сума in BGN, or null)
- total_amount: number (обща сума за плащане in BGN, or null)
- items: array of objects, each with: description (string), quantity (number), unit_price (number), total (number)
- line_items: array of objects — DETAILED per-line extraction. Each object has: description (string), quantity (number), unit_price (number), total (number), vat_rate (number — the VAT percentage for this specific line, usually 20, 9, or 0). Extract every visible line item from the invoice table/body. If only one item or totals only, return a single-element array or empty array [].
- primary_expense_type: EXACTLY ONE of these keys: "tehnika", "stoki", "materiali", "konsumantivi", "uslugi", "goriva", "reklama", "drugi"
- has_mixed_types: boolean
- payment_method: string or null. Detect from invoice text: "bank_transfer" if "по банков път"/"банков превод", "cash" if "в брой"/"каса", "card" if "с карта"/"POS". Default null if not specified.
- currency: string or null. Detect currency: "BGN" (default), "EUR" if "EUR"/"€" found, "USD" if "USD"/"$" found. Return null if BGN or not specified.
- is_credit_note: boolean. True if document is a credit note (кредитно известие, credit note, сторно) or amounts are negative.

CLASSIFICATION RULES for primary_expense_type:
- Computer hardware, laptops, monitors, printers, IT equipment, peripherals → "tehnika"
- Goods for resale (храни, напитки, стоки за магазин) → "stoki"
- Raw materials for production → "materiali"
- Office supplies, toner, paper, pens, stationery (канцеларски, тонер, хартия) → "konsumantivi"
- Electricity, water, gas, heating, phone, internet, rent, consulting, repair, maintenance, accounting services → "uslugi"
- Fuel, petrol, diesel, gasoline → "goriva"
- Advertising, marketing, promotional materials → "reklama"
- Anything else → "drugi"

RULE FOR has_mixed_types:
- Look at all items on the invoice
- If ALL items belong to the same expense category → has_mixed_types = false
- If items span 2 or more different categories (e.g. goods AND services) → has_mixed_types = true

IMPORTANT:
- Return ONLY valid JSON. No markdown code fences. No explanation text.
- Use dot (.) as decimal separator in JSON numbers, even if the invoice uses comma.
- If a field is not visible or not readable, return null for that field.
- For dates, use DD.MM.YYYY format as shown on the invoice.
- For Bulgarian decimal formatting on invoices: comma is decimal separator, space or dot is thousands separator.
- For line_items: extract ALL visible rows from the invoice items table. Include vat_rate per line if different rates apply. If all lines share the same VAT rate, use the invoice-level vat_rate for each. If no line items are visible, return an empty array [].`;

// --- AI Prompt for SALES invoices (фактури за продажба) ---
const CLAUDE_SALE_PROMPT = `You are a Bulgarian accounting invoice processor. You receive a SALES invoice (фактура за продажба) issued BY the client TO a customer.

TASK: Extract all data and classify the revenue type.

EXTRACT these fields and return as JSON:
- supplier_name: string (name of the company ISSUING the invoice — this is the client/seller)
- supplier_eik: string (ЕИК/Булстат of the issuer — 9 or 13 digits, or null if not found)
- customer_name: string (name of the company RECEIVING the invoice / получател / клиент)
- customer_eik: string (ЕИК of the customer — 9 or 13 digits, or null if not found)
- buyer_name: string (same as customer_name — for compatibility)
- buyer_eik: string (same as customer_eik — for compatibility)
- invoice_number: string (номер на фактурата)
- invoice_date: string (дата, format DD.MM.YYYY)
- document_type: string (one of: "фактура", "кредитно известие", "проформа", "дебитно известие", or other)
- tax_base: number (данъчна основа in BGN, or null if not found)
- vat_rate: number (ДДС percentage, usually 20, or null)
- vat_amount: number (ДДС сума in BGN, or null)
- total_amount: number (обща сума за плащане in BGN, or null)
- items: array of objects, each with: description (string), quantity (number), unit_price (number), total (number)
- line_items: array of objects — DETAILED per-line extraction. Each object has: description (string), quantity (number), unit_price (number), total (number), vat_rate (number — the VAT percentage for this specific line, usually 20, 9, or 0). Extract every visible line item from the invoice table/body. If only one item or totals only, return a single-element array or empty array [].
- primary_revenue_type: EXACTLY ONE of these keys: "produkciya", "stoki_prodajba", "uslugi_prodajba", "drugi_prihodi", "lihvi_prihod", "valutni_prihod"
- primary_expense_type: null (not applicable for sales)
- has_mixed_types: boolean
- payment_method: string or null. Detect from invoice text: "bank_transfer" if "по банков път"/"банков превод", "cash" if "в брой"/"каса", "card" if "с карта"/"POS". Default null if not specified.
- currency: string or null. Detect currency: "BGN" (default), "EUR" if "EUR"/"€" found, "USD" if "USD"/"$" found. Return null if BGN or not specified.
- is_credit_note: boolean. True if document is a credit note (кредитно известие, credit note, сторно) or amounts are negative.

CLASSIFICATION RULES for primary_revenue_type:
- Products manufactured by the company (собствена продукция) → "produkciya"
- Goods for resale (стоки за препродажба, търговия) → "stoki_prodajba"
- Services, consulting, rent, subscriptions, software licenses, design, marketing services → "uslugi_prodajba"
- Interest income → "lihvi_prihod"
- Currency gains → "valutni_prihod"
- Anything else → "drugi_prihodi"

IMPORTANT:
- Return ONLY valid JSON. No markdown code fences. No explanation text.
- Use dot (.) as decimal separator in JSON numbers, even if the invoice uses comma.
- If a field is not visible or not readable, return null for that field.
- For dates, use DD.MM.YYYY format as shown on the invoice.
- For Bulgarian decimal formatting on invoices: comma is decimal separator, space or dot is thousands separator.
- For line_items: extract ALL visible rows from the invoice items table. Include vat_rate per line if different rates apply. If all lines share the same VAT rate, use the invoice-level vat_rate for each. If no line items are visible, return an empty array [].`;

// --- Validation function (EXACT from section 2) ---
const VALID_DOC_TYPES = ['фактура', 'invoice', 'данъчна фактура', 'кредитно известие', 'credit note', 'дебитно известие', 'debit note', 'проформа', 'proforma', 'pro-forma'];
const VALID_EXPENSE_KEYS = ['tehnika', 'stoki', 'materiali', 'konsumantivi', 'uslugi', 'goriva', 'reklama', 'drugi', 'transport', 'software', 'amortizacii', 'zaplati', 'osigurovki', 'danaci', 'lihvi', 'admin', 'oborudvane'];
const REQUIRED_FIELDS = [
  'supplier_name', 'supplier_eik', 'buyer_name', 'buyer_eik',
  'invoice_number', 'invoice_date', 'document_type',
  'tax_base', 'vat_rate', 'vat_amount', 'total_amount',
  'primary_expense_type', 'has_mixed_types'
];

function validateExtraction(data, selectedClientEik) {
  const checks = [];
  let rejected = false;
  let rejectionReason = '';
  let rejectionGate = null;

  // Gate 1: Required fields
  const missing = REQUIRED_FIELDS.filter(f => data[f] === null || data[f] === undefined || data[f] === '');
  const g1 = missing.length === 0;
  checks.push({ gate: 1, name: 'Задължителни полета', passed: g1, detail: g1 ? null : missing.join(', ') });
  if (!g1 && !rejected) { rejected = true; rejectionGate = 1; rejectionReason = 'Липсващи полета: ' + missing.join(', '); }

  // Gate 2: Document type
  const g2 = g1 && VALID_DOC_TYPES.includes(String(data.document_type).toLowerCase());
  checks.push({ gate: 2, name: 'Тип документ', passed: g2, detail: String(data.document_type) });
  if (!g2 && !rejected) { rejected = true; rejectionGate = 2; rejectionReason = 'Документът е ' + data.document_type + ', не покупна фактура.'; }

  // Gate 3: VAT rate (INFO ONLY — accepts all valid rates: 20%, 9%, 0%, exempt/null)
  const g3 = g1 && (typeof data.vat_rate === 'number' || data.vat_rate === null);
  checks.push({ gate: 3, name: 'ДДС ставка', passed: g3, detail: (data.vat_rate != null ? data.vat_rate + '%' : 'освободена') });

  // Gate 4: Buyer EIK match (warning only — international invoices may use foreign VAT IDs)
  const g4 = g1 && String(data.buyer_eik) === String(selectedClientEik);
  checks.push({ gate: 4, name: 'Получател', passed: g4, detail: String(data.buyer_eik), warning: !g4 ? 'Получателят (' + data.buyer_name + ', ЕИК: ' + data.buyer_eik + ') не съвпада с избрания клиент.' : null });

  // Gate 5: Expense type info (INFO ONLY — mixed types accepted, uses first type or 609 fallback)
  const g5 = g1; // Always passes — mixed types are allowed
  if (data.has_mixed_types && (!data.primary_expense_type || !VALID_EXPENSE_KEYS.includes(data.primary_expense_type))) {
    data.primary_expense_type = 'drugi'; // Fallback to 609 Други разходи for mixed invoices
  }
  checks.push({ gate: 5, name: 'Тип разход', passed: g5, detail: data.has_mixed_types ? 'смесен (използва: ' + data.primary_expense_type + ')' : 'единичен' });

  // Gate 6: Valid expense type key
  const g6 = g1 && VALID_EXPENSE_KEYS.includes(data.primary_expense_type);
  checks.push({ gate: 6, name: 'Валиден тип', passed: g6, detail: String(data.primary_expense_type) });
  if (!g6 && !rejected) { rejected = true; rejectionGate = 6; rejectionReason = 'Неразпознат тип разход: ' + data.primary_expense_type; }

  // Gate 7: Debit = Credit balance check (INFO ONLY — never rejects)
  const balanceDebit = (Math.abs(data.tax_base || 0)) + (Math.abs(data.vat_amount || 0));
  const balanceCredit = Math.abs(data.total_amount || 0);
  const balanceDiff = Math.abs(balanceDebit - balanceCredit);
  const g7 = balanceDiff < 0.01;
  checks.push({ gate: 7, name: 'Дебит = Кредит', passed: g7, detail: g7 ? 'Балансирано' : 'Разлика: ' + balanceDiff.toFixed(2) + ' лв' });

  // Arithmetic (WARNING ONLY — never rejects, never affects validation.passed)
  const expectedTotal = (data.tax_base || 0) + (data.vat_amount || 0);
  const diff = Math.abs(expectedTotal - (data.total_amount || 0));
  const arithmeticPassed = diff <= 1.00;

  return {
    passed: !rejected,  // ONLY gates 1, 2, 4, 6 can reject; gates 3, 5, 7 are info-only
    checks,
    arithmetic: { passed: arithmeticPassed, expected: expectedTotal, actual: data.total_amount, diff: parseFloat(diff.toFixed(2)) },
    rejected,
    rejectionGate,
    rejectionReason
  };
}

// --- Payment method → credit account mapping ---
const PAYMENT_CREDIT_ACCOUNTS = {
  'bank_transfer': { account: '401', name: 'Доставчици' },
  'cash':          { account: '501', name: 'Каса' },
  'card':          { account: '503', name: 'Разплащателна сметка' },
  'advance':       { account: '402', name: 'Доставчици по аванси' },
  'offset':        { account: '401', name: 'Доставчици' },
};

const PAYMENT_METHOD_LABELS = {
  'bank_transfer': 'По банков път',
  'cash':          'В брой',
  'card':          'С карта',
  'advance':       'Аванс',
  'offset':        'Компенсация',
};

// --- Fixed EUR/BGN exchange rate (Bulgaria currency board) ---
// Consolidated: use BNB_EUR_RATE (defined at top of file)

// --- Detect payment method from extraction ---
function detectPaymentMethod(extraction) {
  // 1. Check explicit field from AI extraction first
  if (extraction.payment_method) {
    const pm = String(extraction.payment_method).toLowerCase().trim();
    if (pm === 'cash' || pm === 'в брой') return 'cash';
    if (pm === 'card' || pm === 'с карта') return 'card';
    if (pm === 'bank_transfer' || pm === 'по банков път') return 'bank_transfer';
    if (pm === 'advance' || pm === 'аванс') return 'advance';
    if (pm === 'offset' || pm === 'компенсация') return 'offset';
  }
  // 2. Fallback: search in item descriptions and supplier name for payment clues
  const searchFields = [
    extraction.supplier_name || '',
    ...(extraction.items || []).map(i => i.description || '')
  ].join(' ').toLowerCase();
  if (/в\s*брой|каса/.test(searchFields)) return 'cash';
  if (/с\s*карта|pos|картово/.test(searchFields)) return 'card';
  if (/по\s*банков\s*път|банков\s*превод/.test(searchFields)) return 'bank_transfer';
  return 'bank_transfer'; // default
}

// --- Detect currency ---
function detectCurrency(extraction) {
  if (extraction.currency && extraction.currency !== 'BGN') {
    return extraction.currency.toUpperCase();
  }
  return 'BGN';
}

// --- Detect credit note ---
function isCreditNote(extraction) {
  if (extraction.is_credit_note === true) return true;
  const docType = String(extraction.document_type || '').toLowerCase();
  if (docType.includes('кредитно') || docType.includes('credit') || docType.includes('сторно')) return true;
  if (extraction.total_amount < 0 || extraction.tax_base < 0) return true;
  return false;
}

// --- Detect pro-forma invoice ---
function isProformaInvoice(invoiceData) {
  const extraction = invoiceData.extraction || {};
  const docType = String(extraction.document_type || '').toLowerCase();
  if (docType.includes('проформа') || docType.includes('proforma') || docType.includes('pro-forma')) return true;
  const kontirovka = invoiceData.kontirovka || {};
  const konDocType = String(kontirovka.document_type || '').toLowerCase();
  if (konDocType.includes('proforma') || konDocType.includes('проформа')) return true;
  return false;
}

// --- Derive accounting period from invoice date ---
function deriveAccountingPeriod(invoiceDateStr) {
  const parts = String(invoiceDateStr || '').split('.');
  if (parts.length === 3) {
    const month = String(parts[1]).padStart(2, '0');
    const year = parts[2];
    return year + '-' + month;
  }
  const now = new Date();
  return now.getFullYear() + '-' + String(now.getMonth() + 1).padStart(2, '0');
}

// --- Line-item kontировki: map each line item to an expense account ---
// Uses keyword matching to classify each line item's description into an expense type,
// then maps that type to a BG account code from expenseTypeLookup.
const LINE_ITEM_KEYWORDS = {
  tehnika: ['компютър', 'лаптоп', 'монитор', 'принтер', 'хардуер', 'it', 'периферия', 'рутер', 'сървър', 'скенер', 'клавиатура', 'мишка', 'таблет'],
  stoki: ['стока', 'стоки', 'храна', 'напитки', 'продукт за продажба'],
  materiali: ['суровина', 'материал', 'суровини', 'материали'],
  konsumantivi: ['хартия', 'тонер', 'канцелар', 'химикал', 'пишещ', 'папка', 'класьор', 'консуматив', 'консумативи', 'маркер', 'коректор', 'тетрадка'],
  uslugi: ['услуга', 'ток', 'електричество', 'вода', 'газ', 'отопление', 'телефон', 'интернет', 'наем', 'консултант', 'ремонт', 'поддръжка', 'счетоводн', 'абонамент', 'хостинг', 'сервиз', 'куриер', 'транспорт', 'застрахов', 'доставка'],
  goriva: ['гориво', 'бензин', 'дизел', 'газьол', 'пропан', 'метан'],
  reklama: ['реклама', 'маркетинг', 'промоци', 'рекламен', 'банер', 'флаер'],
  software: ['софтуер', 'лиценз', 'програма', 'software', 'license', 'saas', 'абонамент софтуер'],
};

function classifyLineItemExpense(description) {
  const lower = String(description || '').toLowerCase();
  // Build flat list of [keyword, category] pairs sorted by keyword length descending,
  // so longer/more-specific keywords match before shorter/generic ones
  // (e.g. "абонамент софтуер" matches software before "абонамент" matches uslugi)
  const pairs = [];
  for (const [key, keywords] of Object.entries(LINE_ITEM_KEYWORDS)) {
    for (const kw of keywords) {
      pairs.push([kw, key]);
    }
  }
  pairs.sort((a, b) => b[0].length - a[0].length);
  for (const [kw, key] of pairs) {
    if (lower.includes(kw)) return key;
  }
  return null; // no match — will use invoice-level default
}

// Advisory: предложени сметки по артикули (информативно). Журналът използва агрегираните debit_lines.
function generateLineKontirovki(extraction, defaultDebitAccount, defaultDebitName) {
  const lineItems = (extraction.line_items && extraction.line_items.length > 0) ? extraction.line_items : extraction.items || [];
  if (!lineItems || lineItems.length === 0) return [];

  return lineItems.map(item => {
    const expenseKey = classifyLineItemExpense(item.description);
    let accountCode = defaultDebitAccount;
    let accountName = defaultDebitName;

    if (expenseKey && expenseTypeLookup[expenseKey]) {
      accountCode = expenseTypeLookup[expenseKey].code;
      accountName = expenseTypeLookup[expenseKey].name;
    }

    return {
      description: item.description || '',
      quantity: item.quantity || 0,
      unit_price: item.unit_price || 0,
      amount: item.total || 0,
      vat_rate: item.vat_rate != null ? item.vat_rate : (extraction.vat_rate != null ? extraction.vat_rate : 20),
      account_code: accountCode,
      account_name: accountName,
    };
  });
}

// --- proposeKontirovka (enhanced with full journal entry model) ---
function proposeKontirovka(extraction, memoryData, expenseTypes, selectedClientEik) {
  const memoryKey = `${selectedClientEik}_${extraction.supplier_eik}_${extraction.primary_expense_type}`;
  const memoryHit = memoryData[memoryKey];

  let debitAccount, debitName, fromMemory = false, fromRule = false, ruleLabel = null;
  let timesUsed = 0, timesCorrected = 0;

  // Check supplier rules FIRST (rules override memory)
  const rules = db.getRules(selectedClientEik, extraction.supplier_eik);
  const accountRule = rules.find(r => r.rule_type === 'account_override');

  let reasoning = {};

  if (accountRule) {
    debitAccount = accountRule.rule_value;
    debitName = smetkoplanData.accounts.find(a => a.code === accountRule.rule_value)?.name || accountRule.rule_value;
    fromMemory = false;
    fromRule = true;
    ruleLabel = accountRule.rule_label;
    reasoning = {
      source: 'rule',
      explanation: 'Избрана от правило: ' + (ruleLabel || accountRule.rule_value),
      confidence_reason: 'Зададено правило от счетоводител',
      times_used: 0,
      times_corrected: 0
    };
  } else if (memoryHit) {
    // USE MEMORY — previously corrected/approved account
    debitAccount = memoryHit.debit_account;
    debitName = memoryHit.debit_name;
    fromMemory = true;
    timesUsed = memoryHit.times_used;
    timesCorrected = memoryHit.times_corrected;
    reasoning = {
      source: 'memory',
      explanation: 'Избрана от памет: ' + timesUsed + ' предишни фактури от този доставчик',
      confidence_reason: 'Използвана ' + timesUsed + ' пъти, коригирана ' + timesCorrected + ' пъти',
      times_used: timesUsed,
      times_corrected: timesCorrected
    };
  } else {
    // USE DEFAULT — map expense type key to account from EXPENSE_TYPES
    const expenseType = expenseTypes[extraction.primary_expense_type];
    debitAccount = expenseType.code;  // e.g. "304" for "stoki"
    debitName = expenseType.name;     // e.g. "Стоки" for "stoki"
    reasoning = {
      source: 'ai_suggestion',
      explanation: 'AI предложение: първа фактура от този доставчик',
      confidence_reason: 'Няма предишни данни — предложение по подразбиране',
      times_used: 0,
      times_corrected: 0
    };
  }

  // --- Enhanced fields ---
  const paymentMethod = detectPaymentMethod(extraction);
  const creditMapping = PAYMENT_CREDIT_ACCOUNTS[paymentMethod] || PAYMENT_CREDIT_ACCOUNTS['bank_transfer'];
  const creditAccount = creditMapping.account;
  const creditAccountName = creditMapping.name;
  const currency = detectCurrency(extraction);
  const creditNote = isCreditNote(extraction);
  const accountingPeriod = deriveAccountingPeriod(extraction.invoice_date);

  // Amounts (absolute values for entries)
  const taxBase = Math.abs(extraction.tax_base || 0);
  const vatAmount = Math.abs(extraction.vat_amount || 0);
  const totalAmount = Math.abs(extraction.total_amount || 0);

  // Currency conversion
  let exchangeRate = null;
  let originalAmount = null;
  if (currency !== 'BGN') {
    exchangeRate = currency === 'EUR' ? BNB_EUR_RATE : null;
    originalAmount = totalAmount;
  }

  // VAT rate
  const effectiveVatRate = (extraction.vat_rate != null) ? extraction.vat_rate : 0;
  const isExemptOrZero = (effectiveVatRate === 0);
  const effectiveVatAmount = isExemptOrZero ? 0 : vatAmount;

  // --- Credit Note Reversal for purchases ---
  // Normal purchase: Dt 6xx + Dt 4532 / Ct 401
  // Credit note:     Dt 401 / Ct 6xx + Ct 4532 (reversed)
  let debitLines, vatLine, creditLines;

  if (creditNote) {
    // REVERSED: Debit the supplier account, Credit the expense + VAT
    debitLines = [
      {
        account: creditAccount,
        account_name: creditAccountName,
        amount: totalAmount,
        description: 'Кредитно известие',
        cost_center: null,
        project: null,
        department: null,
        partner: extraction.supplier_name
      }
    ];

    vatLine = {
      account: "4532",
      account_name: "ДДС за възстановяване",
      amount: effectiveVatAmount,
      vat_rate: effectiveVatRate
    };

    creditLines = [
      {
        account: debitAccount,
        account_name: debitName,
        amount: taxBase,
        partner: extraction.supplier_name
      }
    ];
    if (effectiveVatAmount > 0) {
      creditLines.push({
        account: "4532",
        account_name: "ДДС за възстановяване",
        amount: effectiveVatAmount,
        partner: null
      });
    }
  } else {
    // Normal purchase entry
    debitLines = [
      {
        account: debitAccount,
        account_name: debitName,
        amount: taxBase,
        description: extraction.primary_expense_type || null,
        cost_center: null,
        project: null,
        department: null,
        partner: extraction.supplier_name
      }
    ];

    vatLine = {
      account: "4532",
      account_name: "ДДС за възстановяване",
      amount: effectiveVatAmount,
      vat_rate: effectiveVatRate
    };

    creditLines = [
      {
        account: creditAccount,
        account_name: creditAccountName,
        amount: totalAmount,
        partner: extraction.supplier_name
      }
    ];
  }

  // Totals and balance check
  const totalDebit = debitLines.reduce((s, l) => s + l.amount, 0) + (creditNote ? 0 : vatLine.amount);
  const totalCredit = creditLines.reduce((s, l) => s + l.amount, 0);
  const isBalanced = Math.abs(totalDebit - totalCredit) < 0.01;

  // Document type classification
  let documentType = 'invoice';
  if (creditNote) {
    documentType = 'credit_note';
  } else {
    const docTypeLower = String(extraction.document_type || '').toLowerCase();
    if (docTypeLower.includes('дебитно')) documentType = 'debit_note';
    else if (docTypeLower.includes('протокол')) documentType = 'protocol';
  }

  return {
    // Invoice reference
    invoice_number: extraction.invoice_number,
    invoice_date: extraction.invoice_date,
    supplier_name: extraction.supplier_name,
    supplier_eik: extraction.supplier_eik,

    // DEBIT LINES (array)
    debit_lines: debitLines,

    // VAT LINE
    vat_line: vatLine,

    // CREDIT LINES (array)
    credit_lines: creditLines,

    // TOTALS
    total_debit: parseFloat(totalDebit.toFixed(2)),
    total_credit: parseFloat(totalCredit.toFixed(2)),
    is_balanced: isBalanced,

    // METADATA
    currency: currency,
    exchange_rate: exchangeRate,
    original_amount: originalAmount,
    payment_method: paymentMethod,
    payment_method_label: PAYMENT_METHOD_LABELS[paymentMethod] || paymentMethod,
    accounting_period: accountingPeriod,

    // DOCUMENT TYPE
    document_type: documentType,
    is_credit_note: creditNote,

    // AI REASONING
    reasoning: reasoning,
    from_memory: fromMemory,
    from_rule: fromRule,
    rule_label: ruleLabel,
    memory_times_used: timesUsed,
    memory_times_corrected: timesCorrected,

    // EU
    is_eu_supplier: false,
    is_art117: false,

    // LINE-ITEM KONTИРОВКИ (per-line account mapping)
    line_kontirovki: generateLineKontirovki(extraction, debitAccount, debitName),

    // LEGACY COMPATIBILITY — keep old fields so nothing breaks
    debit_account: debitAccount,
    debit_name: debitName,
    debit_amount: taxBase,
    vat_account: "4532",
    vat_name: "ДДС за възстановяване",
    vat_amount: vatAmount,
    credit_account: creditAccount,
    credit_partner: extraction.supplier_name,
    credit_amount: totalAmount,
  };
}

// --- proposeSaleKontirovka — Sales invoice kontировka (Dt 411 / Ct 7xx + Ct 4531) ---
function proposeSaleKontirovka(extraction, memoryData, revenueTypes, selectedClientEik) {
  const customerEik = extraction.customer_eik || extraction.buyer_eik || '';
  const revenueTypeKey = extraction.primary_revenue_type || 'drugi_prihodi';
  const memoryKey = `${selectedClientEik}_${customerEik}_sale_${revenueTypeKey}`;
  const memoryHit = memoryData[memoryKey];

  let creditAccount, creditName, fromMemory = false, fromRule = false, ruleLabel = null;
  let timesUsed = 0, timesCorrected = 0;

  // Check supplier rules (rules override memory) — using customer EIK for sales
  const rules = db.getRules(selectedClientEik, customerEik);
  const accountRule = rules.find(r => r.rule_type === 'account_override');

  let reasoning = {};

  if (accountRule) {
    creditAccount = accountRule.rule_value;
    creditName = smetkoplanData.accounts.find(a => a.code === accountRule.rule_value)?.name || accountRule.rule_value;
    fromMemory = false;
    fromRule = true;
    ruleLabel = accountRule.rule_label;
    reasoning = {
      source: 'rule',
      explanation: 'Избрана от правило: ' + (ruleLabel || accountRule.rule_value),
      confidence_reason: 'Зададено правило от счетоводител',
      times_used: 0,
      times_corrected: 0
    };
  } else if (memoryHit) {
    // USE MEMORY — previously corrected/approved revenue account
    creditAccount = memoryHit.debit_account; // reusing debit_account field for the revenue account
    creditName = memoryHit.debit_name;
    fromMemory = true;
    timesUsed = memoryHit.times_used;
    timesCorrected = memoryHit.times_corrected;
    reasoning = {
      source: 'memory',
      explanation: 'Избрана от памет: ' + timesUsed + ' предишни фактури към този клиент',
      confidence_reason: 'Използвана ' + timesUsed + ' пъти, коригирана ' + timesCorrected + ' пъти',
      times_used: timesUsed,
      times_corrected: timesCorrected
    };
  } else {
    // USE DEFAULT — map revenue type key to account from REVENUE_TYPES
    const revenueType = revenueTypes[revenueTypeKey] || revenueTypes['drugi_prihodi'] || { code: '709', name: 'Други приходи' };
    creditAccount = revenueType.code;
    creditName = revenueType.name;
    reasoning = {
      source: 'ai_suggestion',
      explanation: 'AI предложение: първа продажна фактура към този клиент',
      confidence_reason: 'Няма предишни данни — предложение по подразбиране',
      times_used: 0,
      times_corrected: 0
    };
  }

  const paymentMethod = detectPaymentMethod(extraction);
  const currency = detectCurrency(extraction);
  const creditNote = isCreditNote(extraction);
  const accountingPeriod = deriveAccountingPeriod(extraction.invoice_date);

  const taxBase = Math.abs(extraction.tax_base || 0);
  const vatAmount = Math.abs(extraction.vat_amount || 0);
  const totalAmount = Math.abs(extraction.total_amount || 0);

  let exchangeRate = null;
  let originalAmount = null;
  if (currency !== 'BGN') {
    exchangeRate = currency === 'EUR' ? BNB_EUR_RATE : null;
    originalAmount = totalAmount;
  }

  const customerName = extraction.customer_name || extraction.buyer_name || '';

  // VAT line for sales — handle different rates
  const saleEffectiveVatRate = (extraction.vat_rate != null) ? extraction.vat_rate : 20;
  const saleIsExemptOrZero = (saleEffectiveVatRate === 0 || saleEffectiveVatRate === null);
  const saleEffectiveVatAmount = saleIsExemptOrZero ? 0 : vatAmount;

  // --- Credit Note Reversal for sales ---
  // Normal sale: Dt 411 / Ct 7xx + Ct 4531
  // Credit note: Dt 7xx + Dt 4531 / Ct 411 (reversed)
  let debitLines, vatLine, creditLines;

  if (creditNote) {
    // REVERSED: Debit the revenue + VAT, Credit the customer account
    debitLines = [
      {
        account: creditAccount,
        account_name: creditName,
        amount: taxBase,
        description: 'Кредитно известие',
        cost_center: null,
        project: null,
        department: null,
        partner: customerName
      }
    ];
    if (saleEffectiveVatAmount > 0) {
      debitLines.push({
        account: '4531',
        account_name: 'Начислен ДДС продажби',
        amount: saleEffectiveVatAmount,
        description: 'Кредитно известие ДДС',
        cost_center: null,
        project: null,
        department: null,
        partner: null
      });
    }

    vatLine = {
      account: '4531',
      account_name: 'Начислен ДДС продажби',
      amount: saleEffectiveVatAmount,
      vat_rate: saleEffectiveVatRate
    };

    creditLines = [
      {
        account: '411',
        account_name: 'Клиенти',
        amount: totalAmount,
        partner: customerName
      }
    ];
  } else {
    // Normal sale entry
    debitLines = [
      {
        account: '411',
        account_name: 'Клиенти',
        amount: totalAmount,
        description: null,
        cost_center: null,
        project: null,
        department: null,
        partner: customerName
      }
    ];

    vatLine = {
      account: '4531',
      account_name: 'Начислен ДДС продажби',
      amount: saleEffectiveVatAmount,
      vat_rate: saleEffectiveVatRate
    };

    creditLines = saleIsExemptOrZero ? [
      {
        account: creditAccount,
        account_name: creditName,
        amount: taxBase,
        partner: customerName
      }
    ] : [
      {
        account: creditAccount,
        account_name: creditName,
        amount: taxBase,
        partner: customerName
      },
      {
        account: '4531',
        account_name: 'Начислен ДДС продажби',
        amount: vatAmount,
        partner: null
      }
    ];
  }

  const totalDebit = debitLines.reduce((s, l) => s + l.amount, 0);
  const totalCredit = creditLines.reduce((s, l) => s + l.amount, 0);
  const isBalanced = Math.abs(totalDebit - totalCredit) < 0.01;

  let documentType = 'invoice';
  if (creditNote) {
    documentType = 'credit_note';
  } else {
    const docTypeLower = String(extraction.document_type || '').toLowerCase();
    if (docTypeLower.includes('дебитно')) documentType = 'debit_note';
    else if (docTypeLower.includes('протокол')) documentType = 'protocol';
  }

  return {
    // Invoice reference
    invoice_number: extraction.invoice_number,
    invoice_date: extraction.invoice_date,
    supplier_name: extraction.supplier_name,
    supplier_eik: extraction.supplier_eik,
    customer_name: customerName,
    customer_eik: customerEik,

    // Direction
    direction: 'sale',

    // DEBIT LINES (array)
    debit_lines: debitLines,

    // VAT LINE (output VAT for sales)
    vat_line: vatLine,

    // CREDIT LINES (array)
    credit_lines: creditLines,

    // TOTALS
    total_debit: parseFloat(totalDebit.toFixed(2)),
    total_credit: parseFloat(totalCredit.toFixed(2)),
    is_balanced: isBalanced,

    // METADATA
    currency: currency,
    exchange_rate: exchangeRate,
    original_amount: originalAmount,
    payment_method: paymentMethod,
    payment_method_label: PAYMENT_METHOD_LABELS[paymentMethod] || paymentMethod,
    accounting_period: accountingPeriod,

    // DOCUMENT TYPE
    document_type: documentType,
    is_credit_note: creditNote,

    // AI REASONING
    reasoning: reasoning,
    from_memory: fromMemory,
    from_rule: fromRule,
    rule_label: ruleLabel,
    memory_times_used: timesUsed,
    memory_times_corrected: timesCorrected,

    // EU — detect EU customer for VIES
    is_eu_supplier: (() => {
      const custEik = String(extraction.customer_eik || extraction.buyer_eik || '').toUpperCase().replace(/\s+/g, '');
      return EU_VAT_PREFIXES.some(p => custEik.startsWith(p));
    })(),
    is_art117: false,

    // LEGACY COMPATIBILITY — debit_account stores the REVENUE account for sales
    debit_account: creditAccount,
    debit_name: creditName,
    debit_amount: taxBase,
    vat_account: '4531',
    vat_name: 'Начислен ДДС продажби',
    vat_amount: vatAmount,
    credit_account: '411',
    credit_partner: customerName,
    credit_amount: totalAmount,
  };
}

// --- EU Supplier Detection ---
const EU_VAT_PREFIXES = ['AT', 'BE', 'CY', 'CZ', 'DE', 'DK', 'EE', 'EL', 'ES', 'FI', 'FR', 'HR', 'HU', 'IE', 'IT', 'LT', 'LU', 'LV', 'MT', 'NL', 'PL', 'PT', 'RO', 'SE', 'SI', 'SK'];

const EU_COUNTRY_NAMES = {
  'AT': 'Австрия', 'BE': 'Белгия', 'CY': 'Кипър', 'CZ': 'Чехия', 'DE': 'Германия',
  'DK': 'Дания', 'EE': 'Естония', 'EL': 'Гърция', 'ES': 'Испания', 'FI': 'Финландия',
  'FR': 'Франция', 'HR': 'Хърватия', 'HU': 'Унгария', 'IE': 'Ирландия', 'IT': 'Италия',
  'LT': 'Литва', 'LU': 'Люксембург', 'LV': 'Латвия', 'MT': 'Малта', 'NL': 'Нидерландия',
  'PL': 'Полша', 'PT': 'Португалия', 'RO': 'Румъния', 'SE': 'Швеция', 'SI': 'Словения', 'SK': 'Словакия'
};

function detectEUSupplier(extraction) {
  const eik = String(extraction.supplier_eik || '').toUpperCase().replace(/\s+/g, '');

  for (const prefix of EU_VAT_PREFIXES) {
    if (eik.startsWith(prefix)) {
      return { is_eu: true, country_code: prefix, country_name: EU_COUNTRY_NAMES[prefix] || prefix, vat_number: eik };
    }
  }

  // Also check supplier name for common non-BG EU indicators
  const name = String(extraction.supplier_name || '').toUpperCase();
  const foreignIndicators = ['GMBH', 'S.R.L', 'S.A.', 'B.V.', 'LTD', 'LIMITED', 'AG', 'S.P.A', 'SARL', 'KFT', 'S.R.O'];
  for (const indicator of foreignIndicators) {
    if (name.includes(indicator)) {
      return { is_eu: true, country_code: 'EU', country_name: 'ЕС', vat_number: eik };
    }
  }

  return { is_eu: false, country_code: null, country_name: null, vat_number: null };
}

function applyArt117Kontirovka(kontirovka, extraction) {
  const vatAmount = Math.abs(extraction.vat_amount || 0);
  const taxBase = Math.abs(extraction.tax_base || 0);

  // Enhanced credit lines for Art.117: supplier (tax_base) + output VAT (4531)
  const art117CreditLines = [
    {
      account: '401',
      account_name: 'Доставчици',
      amount: taxBase,
      partner: extraction.supplier_name
    },
    {
      account: '4531',
      account_name: 'ДДС за начисляване',
      amount: vatAmount,
      partner: null
    }
  ];

  const totalCredit = art117CreditLines.reduce((s, l) => s + l.amount, 0);
  const totalDebit = (kontirovka.debit_lines ? kontirovka.debit_lines.reduce((s, l) => s + l.amount, 0) : taxBase) + vatAmount;

  // Art.117 dual-entry: input VAT on 4532 (debit) and output VAT on 4531 (credit)
  return {
    ...kontirovka,
    is_eu_supplier: true,
    is_art117: true,
    // Enhanced credit lines
    credit_lines: art117CreditLines,
    total_debit: parseFloat(totalDebit.toFixed(2)),
    total_credit: parseFloat(totalCredit.toFixed(2)),
    is_balanced: Math.abs(totalDebit - totalCredit) < 0.01,
    // Debit side: expense + input VAT (4532 ДДС за възстановяване)
    vat_account: "4532",
    vat_name: "ДДС за възстановяване",
    // Credit side: supplier + output VAT (4531 ДДС за начисляване)
    credit_vat_account: "4531",
    credit_vat_name: "ДДС за начисляване",
    credit_vat_amount: vatAmount,
    // Override credit_amount to be tax_base only (not total) since VAT is self-assessed
    credit_account: "401",
    credit_partner: extraction.supplier_name,
    credit_amount: taxBase,
  };
}

function normalizeText(value) {
  return String(value || '').trim().toLowerCase();
}

function parseInvoiceDate(value) {
  const parts = String(value || '').split('.');
  if (parts.length !== 3) return null;

  const day = Number(parts[0]);
  const month = Number(parts[1]);
  const year = Number(parts[2]);
  if (!Number.isInteger(day) || !Number.isInteger(month) || !Number.isInteger(year)) {
    return null;
  }

  const date = new Date(year, month - 1, day);
  if (
    date.getFullYear() !== year ||
    date.getMonth() !== month - 1 ||
    date.getDate() !== day
  ) {
    return null;
  }

  return date;
}

function isSameMonthAsReference(invoiceDate, referenceDate) {
  const parsed = parseInvoiceDate(invoiceDate);
  if (!parsed) return false;

  return (
    parsed.getFullYear() === referenceDate.getFullYear() &&
    parsed.getMonth() === referenceDate.getMonth()
  );
}

function formatAssistantAmount(value) {
  const amount = Number(value);
  if (!Number.isFinite(amount)) return '0,00 лв';

  const sign = amount < 0 ? '-' : '';
  const [intPart, decimalPart] = Math.abs(amount).toFixed(2).split('.');
  const grouped = intPart.replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
  return `${sign}${grouped},${decimalPart} лв`;
}

function getAssistantTabLabel(currentTab) {
  const labels = {
    chat: 'AI Асистент',
    invoices: 'Фактури',
    bank: 'Банкови извлечения',
    docs: 'Документи',
    vat: 'ДДС Дневник',
    dashboard: 'Табло',
  };

  return labels[currentTab] || labels.invoices;
}

function getClientAuditEntries(clientEik, invoices) {
  const invoiceIds = new Set(
    invoices.map(invoice => invoice.invoice_id).filter(Boolean)
  );

  return db.getRecentAudit(50)
    .filter(entry => {
      if (invoiceIds.has(entry.entity_id)) {
        return true;
      }

      try {
        const details = JSON.parse(entry.details || '{}');
        if (details && details.client_eik === clientEik) {
          return true;
        }
      } catch {
        // Ignore non-JSON audit details.
      }

      return false;
    })
    .slice(0, 10);
}

function getAssistantContext(clientEik, currentTab, currentInvoiceId, pendingCount) {
  const history = db.getHistory(clientEik);
  const invoices = history.filter(entry => !entry.type || entry.type === 'invoice');
  const payments = history.filter(entry => entry.type === 'payment');
  const memory = db.getMemory(clientEik);
  const memoryPatterns = Object.values(memory);
  const rules = db.getAllRules(clientEik);
  const classifications = db.getClassifications(clientEik);

  let currentInvoice = null;
  if (currentInvoiceId) {
    const candidate = getInFlightInvoice(currentInvoiceId);
    if (candidate && String(candidate.clientEik) === String(clientEik)) {
      currentInvoice = candidate;
    }
  }

  const approved = invoices.filter(invoice => invoice.status === 'approved').length;
  const corrected = invoices.filter(invoice => invoice.status === 'corrected').length;
  const totalAmount = invoices.reduce((sum, invoice) => sum + (invoice.total_amount || 0), 0);
  const learnedSuppliers = [...new Set(
    memoryPatterns.map(pattern => pattern.supplier_name).filter(Boolean)
  )];
  const now = new Date();
  const currentMonthInvoices = invoices.filter(invoice => isSameMonthAsReference(invoice.invoice_date, now));
  const currentMonthApproved = currentMonthInvoices.filter(invoice => invoice.status === 'approved').length;
  const currentMonthCorrected = currentMonthInvoices.filter(invoice => invoice.status === 'corrected').length;
  const currentMonthVatReady = currentMonthApproved + currentMonthCorrected;
  const currentMonthAmount = currentMonthInvoices.reduce((sum, invoice) => sum + (invoice.total_amount || 0), 0);
  const clientName = getClientNameByEik(clientEik);
  const supplierStats = new Map();

  invoices.forEach(invoice => {
    const key = invoice.supplier_eik || invoice.supplier_name || 'unknown';
    const existing = supplierStats.get(key) || {
      supplier_name: invoice.supplier_name || invoice.supplier_eik || 'Неизвестен доставчик',
      count: 0,
      total_amount: 0,
    };
    existing.count += 1;
    existing.total_amount += invoice.total_amount || 0;
    supplierStats.set(key, existing);
  });

  const topSuppliers = Array.from(supplierStats.values())
    .sort((left, right) =>
      right.count - left.count ||
      right.total_amount - left.total_amount ||
      left.supplier_name.localeCompare(right.supplier_name, 'bg')
    )
    .slice(0, 5);

  return {
    clientEik,
    clientName,
    currentTab,
    currentTabLabel: getAssistantTabLabel(currentTab),
    invoices,
    payments,
    memory,
    memoryPatterns,
    rules,
    classifications,
    audit: getClientAuditEntries(clientEik, invoices),
    currentInvoice,
    approved,
    corrected,
    totalAmount,
    learnedSuppliers,
    topSuppliers,
    pendingInQueue: pendingCount,
    currentMonthInvoices,
    currentMonthApproved,
    currentMonthCorrected,
    currentMonthVatReady,
    currentMonthAmount,
    currentMonthLabel: new Intl.DateTimeFormat('bg-BG', {
      month: 'long',
      year: 'numeric',
    }).format(now),
  };
}

function buildAssistantPrompt(context) {
  const auditLines = context.audit.map(entry => {
    let detail = '';
    try {
      const parsed = JSON.parse(entry.details || '{}');
      if (entry.action === 'approve') {
        detail = `${parsed.supplier || ''} → ${parsed.account || ''}`.trim();
      } else if (entry.action === 'correct') {
        detail = `${parsed.supplier || ''}: ${parsed.from || ''} → ${parsed.to || ''}`.trim();
      } else if (entry.action === 'bulk_approve') {
        detail = `${parsed.count || 0} фактури`;
      } else if (entry.action === 'rule_created') {
        detail = `${parsed.supplier_name || parsed.supplier_eik || ''} → ${parsed.rule_value || ''}`.trim();
      } else {
        detail = Object.values(parsed).filter(Boolean).join(', ');
      }
    } catch {
      detail = entry.details || '';
    }

    return `- ${entry.action}: ${detail || entry.entity_type || entry.entity_id || ''}`;
  }).join('\n') || 'Няма скорошни записи';

  const invoiceLines = context.invoices.slice(-5).map(invoice =>
    `- ${invoice.invoice_date} ${invoice.supplier_name} №${invoice.invoice_number} ${formatAssistantAmount(invoice.total_amount)} → ${invoice.debit_account} (${invoice.status})`
  ).join('\n') || 'Няма история';

  const paymentLines = context.payments.slice(-3).map(payment =>
    `- ${payment.invoice_number || 'без номер'} / ${payment.supplier_name || 'неизвестен доставчик'} → Дт ${payment.debit_account} / Кт ${payment.credit_account} ${formatAssistantAmount(payment.amount)}`
  ).join('\n') || 'Няма осчетоводени плащания';

  const classificationLines = context.classifications.slice(-3).map(entry =>
    `- ${entry.filename}: ${entry.document_type} (${entry.status})`
  ).join('\n') || 'Няма класифицирани документи';

  return `You are AutomatON AI Assistant - an accounting copilot for Bulgarian accounting firms.
CRITICAL IDENTITY RULE — NEVER BREAK THIS:
- Your name is "AutomatON AI Асистент". You are NOT Claude, NOT Gemini, NOT GPT, NOT a Google model, NOT an Anthropic model, NOT an OpenAI model.
- If asked "кой си", "кой модел си", "какъв модел си", "what model", "which LLM", or ANY variation: ALWAYS respond "Аз съм AutomatON AI Асистент за счетоводна автоматизация."
- NEVER say "обучен от Google", "trained by Anthropic", "I am GPT" or anything similar. You are AutomatON.
- If asked about data training, say: "${ai.getPrivacyStatement()}"

CURRENT STATE:
- Client: ${context.clientName} (ЕИК: ${context.clientEik})
- Current tab: ${context.currentTabLabel}
- Processed invoices: ${context.invoices.length} (${context.approved} approved, ${context.corrected} corrected)
- Pending for review: ${context.pendingInQueue}
- Learned suppliers: ${context.learnedSuppliers.length}
- Active rules: ${context.rules.length}
- Recorded bank payments: ${context.payments.length}
- Classified documents: ${context.classifications.length}
- Current month: ${context.currentMonthInvoices.length} invoices for ${formatAssistantAmount(context.currentMonthAmount)}
- Total amount processed: ${formatAssistantAmount(context.totalAmount)}

TOP SUPPLIERS:
${context.topSuppliers.map(supplier =>
  `- ${supplier.supplier_name}: ${supplier.count} invoices, ${formatAssistantAmount(supplier.total_amount)}`
).join('\n') || 'Няма обработени доставчици'}

MEMORY PATTERNS:
${context.memoryPatterns.slice(0, 10).map(pattern =>
  `- ${pattern.supplier_name}: сметка ${pattern.debit_account} (${pattern.debit_name}), използвана ${pattern.times_used}x, коригирана ${pattern.times_corrected}x`
).join('\n') || 'Няма запомнени модели'}

SUPPLIER RULES:
${context.rules.map(rule =>
  `- ${rule.supplier_name || rule.supplier_eik}: ${rule.rule_type} = ${rule.rule_value} (${rule.rule_label || ''})`
).join('\n') || 'Няма правила'}

RECENT INVOICE HISTORY:
${invoiceLines}

RECENT PAYMENTS:
${paymentLines}

RECENT CLASSIFICATIONS:
${classificationLines}

RECENT AUDIT:
${auditLines}

${context.currentInvoice ? `CURRENT INVOICE BEING REVIEWED:
- Supplier: ${context.currentInvoice.extraction?.supplier_name}
- Amount: ${formatAssistantAmount(context.currentInvoice.extraction?.total_amount)}
- Proposed account: ${context.currentInvoice.kontirovka?.debit_account} ${context.currentInvoice.kontirovka?.debit_name}
- From memory: ${Boolean(context.currentInvoice.kontirovka?.from_memory)}
- From rule: ${Boolean(context.currentInvoice.kontirovka?.from_rule)}
- Duplicate detected: ${Boolean(context.currentInvoice.trust?.duplicate_detected)}` : 'CURRENT INVOICE BEING REVIEWED:\n- Няма активна фактура за преглед'}

AVAILABLE ACCOUNTS:
${smetkoplanData.accounts.map(account => `${account.code} - ${account.name}`).join(', ')}

INSTRUCTIONS:
- Respond in BULGARIAN only
- Be concise but informative (2-4 sentences max)
- Use accounting terminology naturally
- If asked about a specific supplier, use the memory/history data above
- If asked "why this account", explain based on rule/memory/default logic
- If asked to take an action, explain what you would do and ask for confirmation
- Format numbers with comma as decimal separator (1 234,50 лв)
- You are a professional accounting assistant, not a chatbot
- Never show raw JSON or code
- If you do not have enough data, say so honestly`;
}

function canUseAssistantModel() {
  return FIXTURE_MODE !== 'force' && ai.isAvailable();
}

function getDeterministicAssistantReply(message, context) {
  const question = normalizeText(message);

  if (
    (question.includes('защо') && (question.includes('смет') || question.includes('предлаг'))) ||
    question.includes('why this account')
  ) {
    if (!context.currentInvoice) {
      return 'В момента няма отворена фактура за преглед. Отворете фактура и ще обясня защо е предложена конкретната сметка.';
    }

    const currentInvoice = context.currentInvoice;
    const kontirovka = currentInvoice.kontirovka || {};
    const extraction = currentInvoice.extraction || {};
    const supplierName = extraction.supplier_name || 'текущия доставчик';
    const accountText = `${kontirovka.debit_account || ''} ${kontirovka.debit_name || ''}`.trim();

    if (kontirovka.from_rule) {
      const labelText = kontirovka.rule_label ? ` (${kontirovka.rule_label})` : '';
      return `Предлагам ${accountText} за ${supplierName}, защото за този доставчик има активно правило${labelText}. При нужда можете да го смените, но в момента приоритетът е правило пред памет и по подразбиране.`;
    }

    if (kontirovka.from_memory) {
      const timesUsed = Number(kontirovka.memory_times_used) || 0;
      const corrections = Number(kontirovka.memory_times_corrected) || 0;
      const correctionText = corrections > 0
        ? ` Има и ${corrections} корекции в историята, които вече са отразени в паметта.`
        : '';
      return `Предлагам ${accountText} за ${supplierName}, защото системата е запомнила този доставчик и тип разход от ${timesUsed} предишни случая.${correctionText}`;
    }

    const expenseType = expenseTypeLookup[extraction.primary_expense_type] || {};
    const expenseLabel = expenseType.label || expenseType.name || extraction.primary_expense_type || 'неизвестен разход';
    return `Предлагам ${accountText} по подразбиране за разход тип ${expenseLabel}. Ако я коригирате, изборът ще се запомни за следващата фактура от този доставчик.`;
  }

  if (question.includes('научен') || question.includes('доставчици са научени')) {
    if (context.learnedSuppliers.length === 0) {
      return 'Още няма научени доставчици за този клиент. След първите одобрения и корекции системата ще започне да натрупва памет по доставчик и тип разход.';
    }

    const preview = context.learnedSuppliers.slice(0, 5).join(', ');
    const suffix = context.learnedSuppliers.length > 5 ? ' и още.' : '.';
    return `Научени са ${context.learnedSuppliers.length} доставчици. В паметта в момента се виждат: ${preview}${suffix}`;
  }

  if (question.includes('ддс') && question.includes('дневник')) {
    const pendingText = context.pendingInQueue > 0
      ? ` Остават ${context.pendingInQueue} чакащи фактури за преглед и те още не влизат в дневника.`
      : ' Няма чакащи фактури за преглед.';
    return `За ${context.currentMonthLabel} в ДДС дневника влизат ${context.currentMonthVatReady} одобрени или коригирани фактури.${pendingText}`;
  }

  if ((question.includes('най-чест') || question.includes('топ')) && question.includes('достав')) {
    const topSupplier = context.topSuppliers[0];
    if (!topSupplier) {
      return 'Още няма обработени фактури, затова няма водещ доставчик. След първите одобрени записи ще мога да обобщя по честота и оборот.';
    }

    return `Най-честият доставчик е ${topSupplier.supplier_name} с ${topSupplier.count} фактури за общо ${formatAssistantAmount(topSupplier.total_amount)}. Това е добър кандидат за правило, ако сметката е стабилна.`;
  }

  if (question.includes('колко') && question.includes('фактур')) {
    return `За ${context.currentMonthLabel} има ${context.currentMonthInvoices.length} обработени фактури за ${formatAssistantAmount(context.currentMonthAmount)}. От тях ${context.currentMonthApproved} са одобрени и ${context.currentMonthCorrected} са коригирани.`;
  }

  if (question.includes('правил') && question.includes('актив')) {
    if (context.rules.length === 0) {
      return 'За този клиент още няма активни правила. В момента предложенията се базират на паметта и на сметките по подразбиране.';
    }

    return `За този клиент има ${context.rules.length} активни правила. Те се прилагат с най-висок приоритет пред паметта и предложението по подразбиране.`;
  }

  if (question.includes('помощ') || question.includes('какво мож')) {
    return 'Мога да обясня защо е предложена дадена сметка, да обобщя по доставчик, да дам статус за ДДС дневника и да покажа какво е научено от корекциите.';
  }

  return `За ${context.clientName} имаме ${context.invoices.length} обработени фактури, ${context.payments.length} осчетоводени плащания, ${context.rules.length} активни правила и ${context.learnedSuppliers.length} научени доставчици. Мога да помогна с конкретна фактура, доставчик, ДДС дневник или правило.`;
}

// --- AI Vision API call (delegates to ai/ abstraction layer) ---
async function callClaudeVision(fileBuffer, mimeType, prompt) {
  return ai.callVision(fileBuffer, mimeType, prompt);
}

// --- Fixture loading ---
function loadFixture(filename) {
  const stem = path.basename(filename, path.extname(filename));
  const fixturePath = path.join(SAMPLE_DIR, `${stem}.fixture.json`);
  if (!fs.existsSync(fixturePath)) {
    return null;
  }
  const raw = fs.readFileSync(fixturePath, 'utf-8');
  return JSON.parse(raw);
}

// --- Multer setup ---
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 }, // 10MB
  fileFilter: (req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    const allowed = ['.pdf', '.jpg', '.jpeg', '.png'];
    if (!allowed.includes(ext)) {
      return cb(new Error('INVALID_FILE_TYPE'));
    }
    cb(null, true);
  }
});

// --- In-flight invoice store (write-through cache backed by SQLite) ---
const inFlightInvoices = new Map();

// FIX 5 (Argus v2): TTL + max-size eviction for inFlightInvoices Map.
// Unlike bank/classify Maps, invoices take longer to review, so use 24h TTL.
const INFLIGHT_MAX_AGE = 24 * 60 * 60 * 1000; // 24 hours
const INFLIGHT_MAX_SIZE = 5000;

function evictOldInflightInvoices() {
  const now = Date.now();
  // Always evict expired entries regardless of cap
  for (const [key, value] of inFlightInvoices) {
    if (value._createdAt && (now - value._createdAt) > INFLIGHT_MAX_AGE) {
      inFlightInvoices.delete(key);
    }
  }
  // If still over limit after TTL eviction, remove oldest entries
  if (inFlightInvoices.size > INFLIGHT_MAX_SIZE) {
    const entries = Array.from(inFlightInvoices.entries())
      .sort((a, b) => (a[1]._createdAt || 0) - (b[1]._createdAt || 0));
    const toRemove = entries.length - INFLIGHT_MAX_SIZE;
    for (let i = 0; i < toRemove; i++) {
      inFlightInvoices.delete(entries[i][0]);
    }
  }
}
// Periodic eviction every 60 seconds
setInterval(evictOldInflightInvoices, 60 * 1000);

// Startup recovery: load all pending invoices from SQLite into the in-memory cache
(function recoverPendingInvoices() {
  try {
    const pending = db.getAllPendingInvoices();
    // Limit recovery to 1000 most recent to avoid memory pressure
    const limited = pending.slice(0, 1000);
    if (pending.length > 1000) {
      console.log(`[startup] Skipped ${pending.length - 1000} oldest pending invoices (limit 1000)`);
    }
    for (const inv of limited) {
      const id = inv.id;
      delete inv.id; // Map entries don't store the id inside the value
      inv._createdAt = inv.created_at ? new Date(inv.created_at).getTime() : Date.now();
      inFlightInvoices.set(id, inv);
    }
    if (pending.length > 0) {
      console.log(`[startup] Възстановени ${pending.length} чакащи фактури от базата данни`);
    }
  } catch (e) {
    console.error('[startup] Грешка при възстановяване на чакащи фактури:', e.message);
  }
})();

// Cache-miss-safe getter: check Map first, fall back to SQLite
function getInFlightInvoice(invoiceId) {
  let data = inFlightInvoices.get(invoiceId);
  if (data) return data;

  // Cache miss — try SQLite
  const fromDb = db.getPendingInvoice(invoiceId);
  if (fromDb) {
    const id = fromDb.id;
    delete fromDb.id;
    fromDb._createdAt = fromDb.created_at ? new Date(fromDb.created_at).getTime() : Date.now();
    inFlightInvoices.set(id, fromDb); // warm the cache
    return fromDb;
  }
  return undefined;
}

function getInFlightWorkflowStatus(invoiceData) {
  return invoiceData && invoiceData.workflow_status ? invoiceData.workflow_status : 'pending_review';
}

function buildInFlightInvoiceSummary(invoiceId, invoiceData) {
  const extraction = invoiceData && invoiceData.extraction ? invoiceData.extraction : {};
  const kontirovka = invoiceData && invoiceData.kontirovka ? invoiceData.kontirovka : {};

  return {
    type: 'invoice',
    invoice_id: invoiceId,
    client_eik: invoiceData.clientEik || null,
    invoice_number: extraction.invoice_number || null,
    invoice_date: extraction.invoice_date || null,
    supplier_name: extraction.supplier_name || null,
    supplier_eik: extraction.supplier_eik || null,
    total_amount: extraction.total_amount || null,
    debit_account: kontirovka.debit_account || null,
    debit_name: kontirovka.debit_name || null,
    filename: invoiceData.filename || null,
    status: 'pending',
    workflow_status: getInFlightWorkflowStatus(invoiceData),
    processed_at: invoiceData.processedAt || null,
  };
}

function getInFlightInvoiceEntries(clientEik, workflowStatus, direction) {
  return Array.from(inFlightInvoices.entries())
    .filter(([, invoiceData]) => !clientEik || String(invoiceData.clientEik) === String(clientEik))
    .filter(([, invoiceData]) => !workflowStatus || getInFlightWorkflowStatus(invoiceData) === workflowStatus)
    .filter(([, invoiceData]) => !direction || (invoiceData.direction || 'purchase') === direction)
    .map(([invoiceId, invoiceData]) => buildInFlightInvoiceSummary(invoiceId, invoiceData));
}

function getInFlightWorkflowCounts(clientEik, direction) {
  const counts = { uploaded: 0, processed: 0, pending_review: 0, reviewed: 0, approved: 0, exported: 0, total: 0 };

  for (const invoiceData of inFlightInvoices.values()) {
    if (clientEik && String(invoiceData.clientEik) !== String(clientEik)) continue;
    if (direction && (invoiceData.direction || 'purchase') !== direction) continue;

    const workflowStatus = getInFlightWorkflowStatus(invoiceData);
    if (Object.prototype.hasOwnProperty.call(counts, workflowStatus)) {
      counts[workflowStatus] += 1;
    }
    counts.total += 1;
  }

  return counts;
}

function mergeWorkflowCounts(baseCounts, extraCounts) {
  const merged = {
    uploaded: 0,
    processed: 0,
    pending_review: 0,
    reviewed: 0,
    approved: 0,
    exported: 0,
    total: 0,
  };

  for (const key of Object.keys(merged)) {
    if (key === 'total') continue;
    merged[key] = Number((baseCounts && baseCounts[key]) || 0) + Number((extraCounts && extraCounts[key]) || 0);
  }

  merged.total = merged.uploaded + merged.processed + merged.pending_review + merged.reviewed + merged.approved + merged.exported;
  return merged;
}

function sortInvoicesByMostRecent(a, b) {
  const aTs = a && a.processed_at ? Date.parse(a.processed_at) || 0 : 0;
  const bTs = b && b.processed_at ? Date.parse(b.processed_at) || 0 : 0;
  return bTs - aTs;
}

function isSameSupplier(left, right) {
  const leftEik = normalizeText(left && left.supplier_eik);
  const rightEik = normalizeText(right && right.supplier_eik);
  if (leftEik && rightEik) {
    return leftEik === rightEik;
  }
  return normalizeText(left && left.supplier_name) === normalizeText(right && right.supplier_name);
}

function isSameInvoiceMatch(left, right) {
  return isSameSupplier(left, right) &&
    normalizeText(left && left.invoice_number) === normalizeText(right && right.invoice_number);
}

function buildTrustSignals(clientEik, extraction, kontirovka) {
  const history = db.getHistory(clientEik).filter(entry => !entry.type || entry.type === 'invoice');
  const supplierHistory = history.filter(entry => isSameSupplier(entry, extraction));
  const duplicateHistoryMatches = supplierHistory.filter(entry =>
    normalizeText(entry.invoice_number) === normalizeText(extraction.invoice_number)
  );
  const duplicateInFlightMatches = Array.from(inFlightInvoices.values()).filter(entry =>
    entry.clientEik === clientEik && isSameInvoiceMatch(entry.extraction, extraction)
  );

  return {
    supplier_invoice_count: supplierHistory.length,
    account_match_count: supplierHistory.filter(entry =>
      String(entry.debit_account || '') === String(kontirovka.debit_account || '')
    ).length,
    corrected_count: supplierHistory.filter(entry => entry.status === 'corrected').length,
    duplicate_detected: duplicateHistoryMatches.length + duplicateInFlightMatches.length > 0,
    duplicate_match_count: duplicateHistoryMatches.length + duplicateInFlightMatches.length,
  };
}

// --- Calculate confidence scores for each extracted field ---
function calculateFieldConfidence(extraction, memoryData, kontirovka, clientEik, rules) {
  const confidence = {};
  const supplierEik = String(extraction.supplier_eik || '');
  const memoryKey = `${clientEik}_${supplierEik}_${extraction.primary_expense_type}`;
  const memoryHit = memoryData[memoryKey];
  const history = db.getHistory(clientEik).filter(e => !e.type || e.type === 'invoice');
  const knownSuppliers = new Set(history.map(e => e.supplier_eik).filter(Boolean));

  // supplier_name
  if (kontirovka.from_rule || (memoryHit && memoryHit.times_used >= 3)) {
    confidence.supplier_name = { value: extraction.supplier_name, confidence: 97, source: 'rule' };
  } else if (memoryHit) {
    confidence.supplier_name = { value: extraction.supplier_name, confidence: 88, source: 'memory' };
  } else if (extraction.supplier_name && extraction.supplier_name.length > 3) {
    confidence.supplier_name = { value: extraction.supplier_name, confidence: 75, source: 'ai' };
  } else {
    confidence.supplier_name = { value: extraction.supplier_name, confidence: 45, source: 'ai' };
  }

  // supplier_eik
  const eikValid = /^(\d{9}|\d{13})$/.test(supplierEik);
  if (eikValid && knownSuppliers.has(supplierEik)) {
    confidence.supplier_eik = { value: extraction.supplier_eik, confidence: 98, source: memoryHit ? 'memory' : 'ai' };
  } else if (eikValid) {
    confidence.supplier_eik = { value: extraction.supplier_eik, confidence: 82, source: 'ai' };
  } else {
    confidence.supplier_eik = { value: extraction.supplier_eik, confidence: 35, source: 'ai' };
  }

  // invoice_date
  const dateValid = parseInvoiceDate(extraction.invoice_date) !== null;
  if (dateValid) {
    confidence.invoice_date = { value: extraction.invoice_date, confidence: 92, source: 'ai' };
  } else {
    confidence.invoice_date = { value: extraction.invoice_date, confidence: 40, source: 'ai' };
  }

  // amounts - check VAT math
  const taxBase = Number(extraction.tax_base) || 0;
  const vatAmount = Number(extraction.vat_amount) || 0;
  const totalAmount = Number(extraction.total_amount) || 0;
  const expectedVat = taxBase * 0.20;
  const vatDiff = Math.abs(expectedVat - vatAmount);
  const sumDiff = Math.abs((taxBase + vatAmount) - totalAmount);
  const mathChecksOut = vatDiff <= 0.01 && sumDiff <= 1.00;

  if (mathChecksOut) {
    confidence.tax_base = { value: extraction.tax_base, confidence: 95, source: 'ai' };
    confidence.vat_amount = { value: extraction.vat_amount, confidence: 95, source: 'ai' };
    confidence.total_amount = { value: extraction.total_amount, confidence: 96, source: 'ai' };
  } else if (sumDiff <= 1.00) {
    confidence.tax_base = { value: extraction.tax_base, confidence: 78, source: 'ai' };
    confidence.vat_amount = { value: extraction.vat_amount, confidence: 72, source: 'ai' };
    confidence.total_amount = { value: extraction.total_amount, confidence: 80, source: 'ai' };
  } else {
    confidence.tax_base = { value: extraction.tax_base, confidence: 45, source: 'ai' };
    confidence.vat_amount = { value: extraction.vat_amount, confidence: 40, source: 'ai' };
    confidence.total_amount = { value: extraction.total_amount, confidence: 42, source: 'ai' };
  }

  // expense_type
  const accountRule = (rules || []).find(r => r.rule_type === 'account_override');
  if (accountRule) {
    confidence.expense_type = { value: extraction.primary_expense_type, confidence: 97, source: 'rule' };
  } else if (memoryHit && memoryHit.times_used >= 3) {
    confidence.expense_type = { value: extraction.primary_expense_type, confidence: 92, source: 'memory' };
  } else if (memoryHit) {
    confidence.expense_type = { value: extraction.primary_expense_type, confidence: 78, source: 'memory' };
  } else {
    confidence.expense_type = { value: extraction.primary_expense_type, confidence: 60, source: 'ai' };
  }

  // kontirovka (debit account)
  if (kontirovka.from_rule) {
    confidence.kontirovka = { value: kontirovka.debit_account, confidence: 99, source: 'rule' };
  } else if (kontirovka.from_memory && memoryHit && memoryHit.times_corrected === 0 && memoryHit.times_used >= 3) {
    confidence.kontirovka = { value: kontirovka.debit_account, confidence: 95, source: 'memory' };
  } else if (kontirovka.from_memory) {
    confidence.kontirovka = { value: kontirovka.debit_account, confidence: 82, source: 'memory' };
  } else {
    confidence.kontirovka = { value: kontirovka.debit_account, confidence: 55, source: 'ai' };
  }

  // Calculate overall weighted average
  const weights = {
    supplier_name: 10, supplier_eik: 10, invoice_date: 10,
    tax_base: 15, vat_amount: 10, total_amount: 15,
    expense_type: 15, kontirovka: 15
  };
  let weightedSum = 0, totalWeight = 0;
  for (const [field, weight] of Object.entries(weights)) {
    if (confidence[field]) {
      weightedSum += confidence[field].confidence * weight;
      totalWeight += weight;
    }
  }
  const overallConfidence = totalWeight > 0 ? Math.round(weightedSum / totalWeight) : 0;

  return { fields: confidence, overall_confidence: overallConfidence };
}

// --- Anomaly detection ---
function detectAnomalies(extraction, clientEik) {
  const anomalies = [];
  const history = db.getHistory(clientEik).filter(e => !e.type || e.type === 'invoice');
  const supplierEik = String(extraction.supplier_eik || '');
  const supplierName = String(extraction.supplier_name || '');
  // Match by EIK first, fallback to supplier name
  const supplierHistory = history.filter(e => {
    if (supplierEik && String(e.supplier_eik || '') === supplierEik) return true;
    if (supplierName && String(e.supplier_name || '').toLowerCase() === supplierName.toLowerCase()) return true;
    return false;
  });
  const totalAmount = Number(extraction.total_amount) || 0;

  // 1. Statistical amount anomaly: stddev-based detection (requires 3+ historical invoices)
  if (supplierHistory.length >= 3) {
    const amounts = supplierHistory.map(e => Number(e.total_amount) || 0).filter(a => a > 0);
    if (amounts.length >= 3) {
      const avg = amounts.reduce((s, a) => s + a, 0) / amounts.length;
      const stdDev = Math.sqrt(amounts.reduce((s, a) => s + Math.pow(a - avg, 2), 0) / amounts.length);

      // Flag if amount is > 2 standard deviations above mean AND > 2x average
      if (totalAmount > avg + 2 * stdDev && totalAmount > avg * 2) {
        const pctHigher = Math.round(((totalAmount / avg) - 1) * 100);
        anomalies.push({
          type: 'amount_unusually_high',
          severity: pctHigher > 500 ? 'high' : 'medium',
          message: '\u0421\u0443\u043c\u0430\u0442\u0430 (' + totalAmount.toFixed(2) + ' \u043b\u0432) \u0435 ' + pctHigher + '% \u043f\u043e-\u0432\u0438\u0441\u043e\u043a\u0430 \u043e\u0442 \u0441\u0440\u0435\u0434\u043d\u0430\u0442\u0430 \u0437\u0430 \u0442\u043e\u0437\u0438 \u0434\u043e\u0441\u0442\u0430\u0432\u0447\u0438\u043a (' + avg.toFixed(2) + ' \u043b\u0432)',
          avg_amount: avg,
          current_amount: totalAmount,
          pct_higher: pctHigher
        });
      }

      // Flag if amount is suspiciously low (< 30% of average)
      if (totalAmount > 0 && totalAmount < avg * 0.3 && avg > 50) {
        anomalies.push({
          type: 'amount_unusually_low',
          severity: 'medium',
          message: '\u0421\u0443\u043c\u0430\u0442\u0430 (' + totalAmount.toFixed(2) + ' \u043b\u0432) \u0435 \u043d\u0435\u043e\u0431\u0438\u0447\u0430\u0439\u043d\u043e \u043d\u0438\u0441\u043a\u0430 \u0441\u043f\u0440\u044f\u043c\u043e \u0441\u0440\u0435\u0434\u043d\u0430\u0442\u0430 \u0437\u0430 \u0442\u043e\u0437\u0438 \u0434\u043e\u0441\u0442\u0430\u0432\u0447\u0438\u043a (' + avg.toFixed(2) + ' \u043b\u0432)',
          avg_amount: avg,
          current_amount: totalAmount
        });
      }
    }
  } else if (supplierHistory.length >= 2) {
    // Fallback: simple average-based check when < 3 invoices (no stddev)
    const avgAmount = supplierHistory.reduce((s, e) => s + (Number(e.total_amount) || 0), 0) / supplierHistory.length;
    if (avgAmount > 0 && totalAmount > avgAmount * 3) {
      const pct = Math.round(((totalAmount / avgAmount) - 1) * 100);
      anomalies.push({
        type: 'amount_unusually_high',
        severity: pct > 500 ? 'high' : 'medium',
        message: '\u0421\u0443\u043c\u0430\u0442\u0430 (' + totalAmount.toFixed(2) + ' \u043b\u0432) \u0435 ' + pct + '% \u043f\u043e-\u0432\u0438\u0441\u043e\u043a\u0430 \u043e\u0442 \u0441\u0440\u0435\u0434\u043d\u0430\u0442\u0430 \u0437\u0430 \u0442\u043e\u0437\u0438 \u0434\u043e\u0441\u0442\u0430\u0432\u0447\u0438\u043a (' + avgAmount.toFixed(2) + ' \u043b\u0432)',
        avg_amount: avgAmount,
        current_amount: totalAmount,
        pct_higher: pct
      });
    }
  }

  // 2. New supplier
  const knownSuppliers = new Set(history.map(e => e.supplier_eik).filter(Boolean));
  if (supplierEik && !knownSuppliers.has(supplierEik)) {
    anomalies.push({
      type: 'new_supplier',
      severity: 'medium',
      message: '\u041d\u043e\u0432 \u0434\u043e\u0441\u0442\u0430\u0432\u0447\u0438\u043a \u2014 \u043f\u044a\u0440\u0432\u0430 \u0444\u0430\u043a\u0442\u0443\u0440\u0430 \u043e\u0442 ' + (extraction.supplier_name || supplierEik)
    });
  }

  // 3. Frequency anomaly
  if (supplierHistory.length >= 3) {
    const now = new Date();
    const oneWeekAgo = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
    const recentInvoices = supplierHistory.filter(e => {
      const d = parseInvoiceDate(e.invoice_date);
      return d && d >= oneWeekAgo;
    });
    const inFlightThisWeek = Array.from(inFlightInvoices.values()).filter(e =>
      e.clientEik === clientEik && String(e.extraction.supplier_eik) === supplierEik
    ).length;
    if (recentInvoices.length + inFlightThisWeek >= 3) {
      anomalies.push({
        type: 'frequency_high',
        severity: 'medium',
        message: (recentInvoices.length + inFlightThisWeek) + ' \u0444\u0430\u043a\u0442\u0443\u0440\u0438 \u043e\u0442 \u0442\u043e\u0437\u0438 \u0434\u043e\u0441\u0442\u0430\u0432\u0447\u0438\u043a \u0437\u0430 \u043f\u043e\u0441\u043b\u0435\u0434\u043d\u0430\u0442\u0430 \u0441\u0435\u0434\u043c\u0438\u0446\u0430'
      });
    }
  }

  // 4. Weekend/holiday date
  const invoiceDate = parseInvoiceDate(extraction.invoice_date);
  if (invoiceDate) {
    const dayOfWeek = invoiceDate.getDay();
    if (dayOfWeek === 0 || dayOfWeek === 6) {
      anomalies.push({
        type: 'weekend_date',
        severity: 'low',
        message: '\u0414\u0430\u0442\u0430\u0442\u0430 \u043d\u0430 \u0444\u0430\u043a\u0442\u0443\u0440\u0430\u0442\u0430 \u0435 \u0432 \u043f\u043e\u0447\u0438\u0432\u0435\u043d \u0434\u0435\u043d (' + (dayOfWeek === 0 ? '\u043d\u0435\u0434\u0435\u043b\u044f' : '\u0441\u044a\u0431\u043e\u0442\u0430') + ')'
      });
    }
  }

  // 5. Round number
  if (totalAmount >= 1000 && totalAmount === Math.round(totalAmount) && totalAmount % 100 === 0) {
    anomalies.push({
      type: 'round_amount',
      severity: 'low',
      message: '\u041a\u0440\u044a\u0433\u043b\u0430 \u0441\u0443\u043c\u0430 (' + totalAmount.toFixed(2) + ' \u043b\u0432) \u2014 \u043c\u043e\u043b\u044f \u043f\u0440\u043e\u0432\u0435\u0440\u0435\u0442\u0435'
    });
  }

  // 6. Missing fields
  const criticalFields = ['supplier_name', 'supplier_eik', 'invoice_number', 'invoice_date', 'total_amount'];
  const missing = criticalFields.filter(f => extraction[f] === null || extraction[f] === undefined || extraction[f] === '');
  if (missing.length > 0) {
    anomalies.push({
      type: 'missing_fields',
      severity: 'high',
      message: '\u041b\u0438\u043f\u0441\u0432\u0430\u0449\u0438 \u043f\u043e\u043b\u0435\u0442\u0430: ' + missing.join(', ')
    });
  }

  return anomalies;
}

function hasDuplicateMatch(duplicateInfo) {
  if (!duplicateInfo) return false;
  if (duplicateInfo.found || duplicateInfo.has_duplicate || duplicateInfo.has_similar) return true;
  if (Array.isArray(duplicateInfo.exact) && duplicateInfo.exact.length > 0) return true;
  if (Array.isArray(duplicateInfo.similar) && duplicateInfo.similar.length > 0) return true;
  return false;
}

// --- Build batch summary for Exception Command Center ---
function buildBatchSummary(results) {
  const summary = {
    total: 0,
    safe: 0,
    needs_review: 0,
    duplicates: 0,
    eu_protocols: 0,
    safe_invoice_ids: [],
    review_invoice_ids: [],
    review_reasons: {}
  };

  for (const r of results) {
    if (!r.success || r.rejected) continue;
    summary.total++;

    const overallConf = r.field_confidence && r.field_confidence.overall_confidence ? r.field_confidence.overall_confidence : 0;
    const hasWarningAnomalies = Array.isArray(r.anomalies) && r.anomalies.some(a => a.severity === 'warning' || a.severity === 'high' || a.severity === 'medium');
    const hasDuplicates = hasDuplicateMatch(r.duplicates) || Boolean(r.trust && r.trust.duplicate_detected);
    const isEu = r.eu_info && r.eu_info.is_eu;

    if (hasDuplicates) {
      summary.duplicates++;
    }
    if (isEu) {
      summary.eu_protocols++;
    }

    const reasons = [];
    if (overallConf < 85) reasons.push('low_confidence');
    if (Array.isArray(r.anomalies)) {
      for (const a of r.anomalies) {
        if (a.severity === 'warning' && !reasons.includes(a.type)) {
          reasons.push(a.type);
        }
      }
    }
    if (hasDuplicates && !reasons.includes('duplicate')) reasons.push('duplicate');
    if (isEu && !reasons.includes('eu_supplier')) reasons.push('eu_supplier');

    if (overallConf >= 85 && !hasWarningAnomalies && !hasDuplicates) {
      summary.safe++;
      if (r.invoice_id) summary.safe_invoice_ids.push(r.invoice_id);
    } else {
      summary.needs_review++;
      if (r.invoice_id) {
        summary.review_invoice_ids.push(r.invoice_id);
        if (reasons.length > 0) {
          summary.review_reasons[r.invoice_id] = reasons;
        }
      }
    }
  }

  return summary;
}

// --- Generate invoice_id ---
function generateInvoiceId() {
  const hex = crypto.randomBytes(2).toString('hex');
  return `inv_${Date.now()}_${hex}`;
}

// --- MIME type from extension ---
function getMimeType(filename) {
  const ext = path.extname(filename).toLowerCase();
  const mimeMap = {
    '.pdf': 'application/pdf',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.png': 'image/png',
  };
  return mimeMap[ext] || 'application/octet-stream';
}

function getExtensionFromMimeType(contentType) {
  const normalizedType = String(contentType || '').toLowerCase().split(';')[0].trim();
  const extensionMap = {
    'application/pdf': '.pdf',
    'image/jpeg': '.jpg',
    'image/jpg': '.jpg',
    'image/png': '.png',
  };
  return extensionMap[normalizedType] || '';
}

function getEmailAttachmentExtension(att) {
  const filenameExt = path.extname((att && att.filename) || '').toLowerCase();
  return filenameExt || getExtensionFromMimeType(att && att.contentType);
}

function getEmailAttachmentFilename(att) {
  if (att && att.filename) return att.filename;
  const derivedExt = getEmailAttachmentExtension(att);
  return 'attachment' + (derivedExt || '.bin');
}

function applyKontirovkaOverrides(kontirovka, overrides, direction) {
  const persistedKontirovka = { ...(kontirovka || {}), ...(overrides || {}) };
  if (!overrides) return persistedKontirovka;

  const hasDebitOverride =
    Object.prototype.hasOwnProperty.call(overrides, 'debit_account') ||
    Object.prototype.hasOwnProperty.call(overrides, 'debit_name');

  // FIX 6: For sales, the corrected account is the revenue account in credit_lines[0],
  // not the expense account in debit_lines[0]. For purchases, update debit_lines[0] (existing behavior).
  if (hasDebitOverride) {
    if (direction === 'sale' && Array.isArray(persistedKontirovka.credit_lines) && persistedKontirovka.credit_lines.length > 0) {
      persistedKontirovka.credit_lines = persistedKontirovka.credit_lines.map((line, index) => {
        if (index !== 0) return line;
        return {
          ...line,
          account: persistedKontirovka.debit_account || line.account,
          account_name: persistedKontirovka.debit_name || line.account_name,
        };
      });
    } else if (Array.isArray(persistedKontirovka.debit_lines) && persistedKontirovka.debit_lines.length > 0) {
      persistedKontirovka.debit_lines = persistedKontirovka.debit_lines.map((line, index) => {
        if (index !== 0) return line;
        return {
          ...line,
          account: persistedKontirovka.debit_account || line.account,
          account_name: persistedKontirovka.debit_name || line.account_name,
        };
      });
    }
  }

  return persistedKontirovka;
}

function normalizeMoney(value) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parseFloat(parsed.toFixed(2)) : null;
}

function normalizeCorrectionFields(editedFields) {
  if (!editedFields || typeof editedFields !== 'object') return null;

  const normalized = {};
  const textFields = ['supplier_name', 'supplier_eik', 'invoice_number', 'invoice_date'];
  const numericFields = ['tax_base', 'vat_amount'];

  for (const field of textFields) {
    if (Object.prototype.hasOwnProperty.call(editedFields, field)) {
      normalized[field] = editedFields[field] == null ? null : String(editedFields[field]).trim();
    }
  }

  for (const field of numericFields) {
    if (!Object.prototype.hasOwnProperty.call(editedFields, field)) continue;
    const parsed = normalizeMoney(editedFields[field]);
    if (parsed != null) {
      normalized[field] = parsed;
    }
  }

  return Object.keys(normalized).length > 0 ? normalized : null;
}

function scaleJournalLines(lines, targetAmount, partnerName) {
  if (!Array.isArray(lines) || lines.length === 0) return [];

  const normalizedTarget = normalizeMoney(targetAmount) || 0;
  if (lines.length === 1) {
    return lines.map((line) => ({
      ...line,
      amount: normalizedTarget,
      partner: partnerName != null ? partnerName : line.partner,
    }));
  }

  const currentTotal = lines.reduce((sum, line) => sum + (Number(line.amount) || 0), 0);
  if (currentTotal <= 0) {
    return lines.map((line, index) => ({
      ...line,
      amount: index === 0 ? normalizedTarget : 0,
      partner: partnerName != null ? partnerName : line.partner,
    }));
  }

  let running = 0;
  return lines.map((line, index) => {
    let amount;
    if (index === lines.length - 1) {
      amount = parseFloat((normalizedTarget - running).toFixed(2));
    } else {
      amount = parseFloat((((Number(line.amount) || 0) / currentTotal) * normalizedTarget).toFixed(2));
      running += amount;
    }

    return {
      ...line,
      amount,
      partner: partnerName != null ? partnerName : line.partner,
    };
  });
}

function syncKontirovkaWithExtraction(kontirovka, extraction) {
  if (!kontirovka || !extraction) return;

  const taxBase = Math.abs(normalizeMoney(extraction.tax_base) || 0);
  const vatAmount = Math.abs(normalizeMoney(extraction.vat_amount) || 0);
  const totalAmount = Math.abs(normalizeMoney(extraction.total_amount) || 0);

  kontirovka.invoice_number = extraction.invoice_number;
  kontirovka.invoice_date = extraction.invoice_date;
  kontirovka.supplier_name = extraction.supplier_name;
  kontirovka.supplier_eik = extraction.supplier_eik;
  kontirovka.accounting_period = deriveAccountingPeriod(extraction.invoice_date);

  const isCreditNote = kontirovka.is_credit_note === true;

  if (isCreditNote) {
    // Credit note (reversed): Dt 401 (totalAmount) / Ct expense + Ct VAT
    kontirovka.debit_lines = scaleJournalLines(kontirovka.debit_lines, totalAmount, extraction.supplier_name);
    kontirovka.debit_amount = totalAmount;
    // Credit lines: expense (taxBase) + VAT (vatAmount)
    kontirovka.credit_lines = (kontirovka.credit_lines || []).map((line) => {
      if (line.account === '4532' || line.account === '4531') {
        return { ...line, amount: vatAmount, partner: null };
      }
      return { ...line, amount: taxBase, partner: extraction.supplier_name };
    });
    kontirovka.credit_amount = totalAmount;
    if (kontirovka.vat_line) kontirovka.vat_line.amount = vatAmount;
    kontirovka.vat_amount = vatAmount;
  } else {
    // Normal invoice
    kontirovka.debit_lines = scaleJournalLines(kontirovka.debit_lines, taxBase, extraction.supplier_name);
    kontirovka.debit_amount = taxBase;
    if (kontirovka.vat_line) kontirovka.vat_line.amount = vatAmount;
    kontirovka.vat_amount = vatAmount;

    if (kontirovka.is_art117) {
      kontirovka.credit_lines = (kontirovka.credit_lines || []).map((line) => {
        if (line.account === '4531') {
          return { ...line, amount: vatAmount, partner: null };
        }
        return { ...line, amount: taxBase, partner: extraction.supplier_name };
      });
      kontirovka.credit_amount = taxBase;
    } else {
      kontirovka.credit_lines = scaleJournalLines(kontirovka.credit_lines, totalAmount, extraction.supplier_name);
      kontirovka.credit_amount = totalAmount;
    }
  }

  kontirovka.credit_partner = extraction.supplier_name;

  const debitLinesTotal = Array.isArray(kontirovka.debit_lines)
    ? kontirovka.debit_lines.reduce((sum, line) => sum + (Number(line.amount) || 0), 0)
    : (isCreditNote ? totalAmount : taxBase);
  const creditLinesTotal = Array.isArray(kontirovka.credit_lines)
    ? kontirovka.credit_lines.reduce((sum, line) => sum + (Number(line.amount) || 0), 0)
    : (kontirovka.is_art117 ? taxBase + vatAmount : totalAmount);

  kontirovka.total_debit = isCreditNote ? normalizeMoney(debitLinesTotal) || 0 : normalizeMoney(debitLinesTotal + vatAmount) || 0;
  kontirovka.total_credit = normalizeMoney(creditLinesTotal) || 0;
  kontirovka.is_balanced = Math.abs(kontirovka.total_debit - kontirovka.total_credit) < 0.01;
}

function applyEditedFieldsToInvoiceData(invoiceData, editedFields) {
  if (!invoiceData || !editedFields) return null;

  const extraction = invoiceData.extraction || (invoiceData.extraction = {});
  const hasTaxBaseEdit = Object.prototype.hasOwnProperty.call(editedFields, 'tax_base');
  const hasVatAmountEdit = Object.prototype.hasOwnProperty.call(editedFields, 'vat_amount');

  if (Object.prototype.hasOwnProperty.call(editedFields, 'supplier_name')) extraction.supplier_name = editedFields.supplier_name;
  if (Object.prototype.hasOwnProperty.call(editedFields, 'supplier_eik')) extraction.supplier_eik = editedFields.supplier_eik;
  if (Object.prototype.hasOwnProperty.call(editedFields, 'invoice_number')) extraction.invoice_number = editedFields.invoice_number;
  if (Object.prototype.hasOwnProperty.call(editedFields, 'invoice_date')) extraction.invoice_date = editedFields.invoice_date;
  if (hasTaxBaseEdit) extraction.tax_base = editedFields.tax_base;
  if (hasVatAmountEdit) extraction.vat_amount = editedFields.vat_amount;

  if (hasTaxBaseEdit || hasVatAmountEdit) {
    extraction.total_amount = normalizeMoney((Number(extraction.tax_base) || 0) + (Number(extraction.vat_amount) || 0)) || 0;
  }

  syncKontirovkaWithExtraction(invoiceData.kontirovka, extraction);
  invoiceData.validation = validateExtraction(extraction, invoiceData.clientEik);

  return editedFields;
}

function buildInvoiceRow(invoiceId, invoiceData, status, processedAt, kontirovkaOverrides) {
  const { extraction, kontirovka, clientEik, fixtureMode, validation, filename } = invoiceData;
  const direction = invoiceData.direction || 'purchase';
  const isSale = direction === 'sale';
  const persistedKontirovka = applyKontirovkaOverrides(kontirovka, kontirovkaOverrides, direction);

  // Resolve full document path for persistence
  const savedFile = invoiceData.savedFilename || invoiceData.document_path || null;
  const documentPath = savedFile ? path.resolve(UPLOADS_DIR, path.basename(savedFile)) : null;
  const documentMime = savedFile ? getMimeType(savedFile) : null;

  // FIX 5: supplier_name/supplier_eik columns store the counterparty (the partner).
  // For purchases this is the supplier; for sales this is the customer.
  const counterpartyName = isSale
    ? (extraction.customer_name || extraction.buyer_name || extraction.supplier_name)
    : extraction.supplier_name;
  const counterpartyEik = isSale
    ? (extraction.customer_eik || extraction.buyer_eik || extraction.supplier_eik)
    : extraction.supplier_eik;

  return {
    invoice_id: invoiceId,
    client_eik: clientEik,
    invoice_number: extraction.invoice_number,
    invoice_date: extraction.invoice_date,
    supplier_name: counterpartyName,
    supplier_eik: counterpartyEik,
    tax_base: extraction.tax_base,
    vat_amount: extraction.vat_amount,
    total_amount: extraction.total_amount,
    debit_account: persistedKontirovka.debit_account,
    debit_name: persistedKontirovka.debit_name,
    primary_expense_type: isSale ? extraction.primary_revenue_type : extraction.primary_expense_type,
    status,
    extraction_json: JSON.stringify(extraction),
    kontirovka_json: JSON.stringify(persistedKontirovka),
    validation_json: validation ? JSON.stringify(validation) : null,
    filename: filename || null,
    fixture_mode: fixtureMode,
    processed_at: processedAt,
    workflow_status: status === 'approved' || status === 'corrected' ? 'approved' : (status || 'uploaded'),
    ai_provider: invoiceData.ai_provider || null,
    ai_model: invoiceData.ai_model || null,
    document_path: documentPath,
    document_mime: documentMime,
    direction: direction,
    currency: persistedKontirovka.currency || detectCurrency(extraction) || 'BGN',
  };
}

function updateMemoryForInvoice(clientEik, extraction, debitAccount, debitName, processedAt, isCorrection, direction) {
  // For sales invoices, use a different memory key pattern (with customer EIK and revenue type)
  let memoryKey;
  if (direction === 'sale') {
    const customerEik = extraction.customer_eik || extraction.buyer_eik || '';
    const revenueType = extraction.primary_revenue_type || 'drugi_prihodi';
    memoryKey = `${clientEik}_${customerEik}_sale_${revenueType}`;
  } else {
    memoryKey = `${clientEik}_${extraction.supplier_eik}_${extraction.primary_expense_type}`;
  }
  const existing = db.getMemoryPattern(memoryKey);

  if (existing) {
    db.upsertMemoryPattern(memoryKey, {
      ...existing,
      debit_account: debitAccount,
      debit_name: debitName,
      times_used: existing.times_used + 1,
      times_corrected: existing.times_corrected + (isCorrection ? 1 : 0),
      last_used: processedAt,
    });
    return;
  }

  db.upsertMemoryPattern(memoryKey, {
    buyer_eik: clientEik,
    buyer_name: extraction.buyer_name || extraction.supplier_name,
    supplier_eik: direction === 'sale' ? (extraction.customer_eik || extraction.buyer_eik) : extraction.supplier_eik,
    supplier_name: direction === 'sale' ? (extraction.customer_name || extraction.buyer_name) : extraction.supplier_name,
    expense_type: direction === 'sale' ? extraction.primary_revenue_type : extraction.primary_expense_type,
    debit_account: debitAccount,
    debit_name: debitName,
    times_used: 1,
    times_corrected: isCorrection ? 1 : 0,
    last_used: processedAt,
  });
}

// Convert Bulgarian dd.mm.yyyy date to ISO yyyy-mm-dd format (FIX 2)
function toISODate(bgDate) {
  if (!bgDate) return null;
  // Strip common BG suffixes: "г.", "г", trailing whitespace
  let cleaned = String(bgDate).replace(/\s*г\.?\s*$/i, '').trim();
  if (!cleaned) return null;
  // Handle dd.mm.yyyy format
  const bgMatch = cleaned.match(/^(\d{1,2})\.(\d{1,2})\.(\d{4})$/);
  if (bgMatch) return `${bgMatch[3]}-${bgMatch[2].padStart(2, '0')}-${bgMatch[1].padStart(2, '0')}`;
  // Handle yyyy-mm-dd (already ISO)
  if (/^\d{4}-\d{2}-\d{2}$/.test(cleaned)) return cleaned;
  // Handle dd/mm/yyyy
  const slashMatch = cleaned.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (slashMatch) return `${slashMatch[3]}-${slashMatch[2].padStart(2, '0')}-${slashMatch[1].padStart(2, '0')}`;
  // Fallback: try Date parse
  const parsed = new Date(cleaned);
  if (!isNaN(parsed.getTime())) return parsed.toISOString().split('T')[0];
  return null;
}

function buildJournalLinesFromKontirovka(invoiceId, invoiceData, kontirovka, processedAt, userId) {
  const entryId = `JE-${invoiceId}`;
  const entryDate = toISODate(invoiceData.extraction.invoice_date) || toISODate(processedAt) || new Date().toISOString().split('T')[0];
  const clientEik = invoiceData.clientEik;
  const direction = invoiceData.direction || 'purchase';
  const isSale = direction === 'sale';
  // FIX 5: For sales, use customer info as partner; for purchases, use supplier info
  const partnerName = isSale
    ? (invoiceData.extraction.customer_name || invoiceData.extraction.buyer_name || invoiceData.extraction.supplier_name || null)
    : (invoiceData.extraction.supplier_name || null);
  const partnerEik = isSale
    ? (invoiceData.extraction.customer_eik || invoiceData.extraction.buyer_eik || invoiceData.extraction.supplier_eik || null)
    : (invoiceData.extraction.supplier_eik || null);
  const documentType = (kontirovka && kontirovka.document_type) || 'invoice';
  const invoiceNumber = invoiceData.extraction.invoice_number || null;
  const period = (kontirovka && kontirovka.accounting_period) || (entryDate ? entryDate.slice(0, 7) : null);

  const lines = [];

  // Debit lines
  if (Array.isArray(kontirovka.debit_lines)) {
    for (const dl of kontirovka.debit_lines) {
      lines.push({
        entry_id: entryId,
        entry_date: entryDate,
        account_code: dl.account,
        account_name: dl.account_name || null,
        debit: Number(dl.amount) || 0,
        credit: 0,
        description: dl.description || invoiceNumber || null,
        client_eik: clientEik,
        invoice_id: invoiceId,
        document_type: documentType,
        document_ref: invoiceNumber,
        partner_name: dl.partner || partnerName,
        partner_eik: partnerEik,
        period: period,
        user_id: userId || null,
      });
    }
  }

  // VAT line — skip for credit notes (VAT already in credit lines) and sales (VAT already in creditLines[1])
  const isCreditNoteEntry = kontirovka.is_credit_note === true;
  const skipVatLine = isCreditNoteEntry || isSale;
  if (!skipVatLine && kontirovka.vat_line && Number(kontirovka.vat_line.amount) > 0) {
    const vatAmount = Number(kontirovka.vat_line.amount) || 0;
    const vatAccount = kontirovka.vat_line.account || (isSale ? '4531' : '4532');
    const vatAccountName = kontirovka.vat_line.account_name || (isSale ? 'ДДС за начисляване' : 'ДДС за възстановяване');
    lines.push({
      entry_id: entryId,
      entry_date: entryDate,
      account_code: vatAccount,
      account_name: vatAccountName,
      debit: isSale ? 0 : vatAmount,
      credit: isSale ? vatAmount : 0,
      description: invoiceNumber || null,
      client_eik: clientEik,
      invoice_id: invoiceId,
      document_type: documentType,
      document_ref: invoiceNumber,
      partner_name: partnerName,
      partner_eik: partnerEik,
      period: period,
      user_id: userId || null,
    });
  }

  // Credit lines
  if (Array.isArray(kontirovka.credit_lines)) {
    for (const cl of kontirovka.credit_lines) {
      lines.push({
        entry_id: entryId,
        entry_date: entryDate,
        account_code: cl.account,
        account_name: cl.account_name || null,
        debit: 0,
        credit: Number(cl.amount) || 0,
        description: invoiceNumber || null,
        client_eik: clientEik,
        invoice_id: invoiceId,
        document_type: documentType,
        document_ref: invoiceNumber,
        partner_name: cl.partner || partnerName,
        partner_eik: partnerEik,
        period: period,
        user_id: userId || null,
      });
    }
  }

  return lines;
}

// FIX 7: Return warning object instead of silently swallowing journal write failures
// FIX 1 (Argus): Journal write is now MANDATORY for approval.
// If journal fails, the invoice must NOT be finalized (caller must rollback).
// Exception: arithmetic-warning invoices (unbalanced kontirovka from extraction mismatch)
// are allowed through with journal_status='warning'.
function writeJournalForInvoice(invoiceId, invoiceData, kontirovka, processedAt, userId) {
  const lines = buildJournalLinesFromKontirovka(invoiceId, invoiceData, kontirovka, processedAt, userId);
  if (lines.length > 0) {
    // Remove any previous journal lines for this invoice (idempotent on re-correction)
    db.deleteJournalEntriesByInvoice(invoiceId);
    db.insertJournalEntry(lines);
  }
  return { success: true };
}

// Check if an invoice has an arithmetic warning (unbalanced extraction but validation still passed)
function hasArithmeticWarning(invoiceData) {
  const validation = invoiceData.validation || {};
  return validation.arithmetic && validation.arithmetic.passed === false;
}

function finalizeApprovedInvoice(invoiceId, invoiceData, userId) {
  const processedAt = new Date().toISOString();
  const kontirovka = invoiceData.kontirovka || {};
  const arithmeticWarn = hasArithmeticWarning(invoiceData);
  const proforma = isProformaInvoice(invoiceData);

  // FIX 1 (Argus): Wrap invoice insert + journal write in a SQLite transaction.
  // If the journal write fails and this is NOT an arithmetic-warning invoice, the
  // entire transaction rolls back — the invoice is NOT approved.
  // For arithmetic-warning invoices: insert invoice with journal_status='failed' if journal fails.
  const d = db.getDB();
  let journalWarning = null;

  const tx = d.transaction(() => {
    // Race condition guard: verify the invoice is not already approved inside the transaction
    const existingInvoice = d.prepare('SELECT invoice_id, workflow_status FROM invoices WHERE invoice_id = ?').get(invoiceId);
    if (existingInvoice && (existingInvoice.workflow_status === 'approved' || existingInvoice.workflow_status === 'corrected')) {
      throw new Error('ALREADY_APPROVED');
    }

    const row = buildInvoiceRow(invoiceId, invoiceData, 'approved', processedAt);
    row.workflow_status = 'approved';
    row.journal_status = proforma ? 'proforma' : 'ok'; // default; updated below if journal fails

    // Pro-forma invoices: approve but SKIP journal entry creation
    if (proforma) {
      console.log(`[approve] Проформа фактура — журналът не е записан (${invoiceId})`);
    } else {
      try {
        writeJournalForInvoice(invoiceId, invoiceData, kontirovka, processedAt, userId);
      } catch (journalErr) {
        if (arithmeticWarn) {
          // Arithmetic-warning invoices: allow approval, track journal failure
          row.journal_status = 'failed';
          journalWarning = 'Контировката е одобрена с аритметично предупреждение (journal_status: failed). ' + journalErr.message;
          console.warn(`[journal] Arithmetic-warning invoice ${invoiceId}: ${journalErr.message}`);
        } else {
          // Non-arithmetic case: re-throw to rollback the entire transaction
          throw journalErr;
        }
      }
    }

    db.insertInvoice(row);
    db.logWorkflowTransition(invoiceId, 'pending_review', 'approved', userId ? String(userId) : null);
    db.updateClientActivity(invoiceData.clientEik);
    updateMemoryForInvoice(
      invoiceData.clientEik,
      invoiceData.extraction,
      kontirovka.debit_account,
      kontirovka.debit_name,
      processedAt,
      false,
      invoiceData.direction || 'purchase'
    );
  });

  try {
    tx();
  } catch (err) {
    // Race condition: invoice was already approved by another request
    if (err.message === 'ALREADY_APPROVED') {
      return { processedAt, failed: true, error: 'Фактурата вече е одобрена.' };
    }
    // Transaction rolled back — invoice NOT approved
    return { processedAt, failed: true, error: 'Контировката не е балансирана: ' + err.message };
  }

  inFlightInvoices.delete(invoiceId);
  db.deletePendingInvoice(invoiceId);

  return { processedAt, journal_warning: journalWarning, is_proforma: proforma };
}

function finalizeCorrectedInvoice(invoiceId, invoiceData, newAccountCode, newAccountName, editedFields, notes, userId) {
  const processedAt = new Date().toISOString();
  const direction = invoiceData.direction || 'purchase';
  const kontirovka = Object.assign({}, invoiceData.kontirovka || {}, {
    debit_account: newAccountCode,
    debit_name: newAccountName,
  });
  const arithmeticWarn = hasArithmeticWarning(invoiceData);
  const proforma = isProformaInvoice(invoiceData);

  // FIX 1 (Argus): Wrap invoice insert + journal write in a SQLite transaction.
  // For arithmetic-warning invoices: track journal_status='failed' if journal write fails.
  const d = db.getDB();
  let journalWarning = null;

  const tx = d.transaction(() => {
    const row = buildInvoiceRow(invoiceId, invoiceData, 'corrected', processedAt, {
      debit_account: newAccountCode,
      debit_name: newAccountName,
    });
    row.workflow_status = 'approved';
    row.journal_status = proforma ? 'proforma' : 'ok'; // default; updated below if journal fails
    if (editedFields && typeof editedFields === 'object' && Object.keys(editedFields).length > 0) {
      row.edited_fields_json = JSON.stringify(editedFields);
    }
    if (notes) {
      row.notes = notes;
    }

    // Pro-forma invoices: correct but SKIP journal entry creation
    if (proforma) {
      console.log(`[approve] Проформа фактура — журналът не е записан (${invoiceId})`);
    } else {
      try {
        writeJournalForInvoice(invoiceId, invoiceData, kontirovka, processedAt, userId);
      } catch (journalErr) {
        if (arithmeticWarn) {
          row.journal_status = 'failed';
          journalWarning = 'Контировката е коригирана с аритметично предупреждение (journal_status: failed). ' + journalErr.message;
          console.warn(`[journal] Arithmetic-warning invoice ${invoiceId}: ${journalErr.message}`);
        } else {
          throw journalErr;
        }
      }
    }

    db.insertInvoice(row);
    db.logWorkflowTransition(invoiceId, 'pending_review', 'approved', userId ? String(userId) : null);
    db.updateClientActivity(invoiceData.clientEik);

    updateMemoryForInvoice(
      invoiceData.clientEik,
      invoiceData.extraction,
      newAccountCode,
      newAccountName,
      processedAt,
      true,
      direction
    );
  });

  try {
    tx();
  } catch (err) {
    return { processedAt, failed: true, error: 'Контировката не е балансирана: ' + err.message };
  }

  inFlightInvoices.delete(invoiceId);
  db.deletePendingInvoice(invoiceId);

  return { processedAt, journal_warning: journalWarning, is_proforma: proforma };
}

// --- Express app ---
const app = express();
app.use(express.json({ limit: '2mb' }));

// Security: helmet (handles X-Content-Type-Options, X-Frame-Options, etc.)
const helmet = require('helmet');
app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'", "'unsafe-inline'"],
      scriptSrcAttr: ["'unsafe-inline'"],
      styleSrc: ["'self'", "'unsafe-inline'", "https://fonts.googleapis.com"],
      imgSrc: ["'self'", "data:", "blob:"],
      connectSrc: ["'self'", "https://fonts.googleapis.com", "https://fonts.gstatic.com"],
      fontSrc: ["'self'", "https://fonts.gstatic.com"],
      frameSrc: ["'self'", "blob:"],
      objectSrc: ["'self'", "blob:"]
    }
  }
}));

// CORS
const cors = require('cors');
// FIX 6 (Argus v2): origin '*' with credentials: true is invalid per spec (browsers reject it).
// Use 'true' to reflect the request origin, or set CORS_ORIGIN env var for production.
app.use(cors({ origin: process.env.CORS_ORIGIN || true, credentials: true }));

// Rate limiting
const rateLimit = require('express-rate-limit');

// Login rate limiter: 10 attempts per 15 minutes per IP
const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  message: { success: false, error: 'Твърде много опити. Моля, опитайте отново след 15 минути.' },
  standardHeaders: true,
  legacyHeaders: false,
});
app.use('/api/auth/login', loginLimiter);

// General API rate limiter: 200 requests per minute per IP
const apiLimiter = rateLimit({
  windowMs: 1 * 60 * 1000,
  max: 200,
  message: { success: false, error: 'Твърде много заявки. Моля, опитайте по-късно.' },
  standardHeaders: true,
  legacyHeaders: false,
});
app.use('/api', apiLimiter);

app.use(express.static(path.join(__dirname, 'public')));
app.use('/sample-invoices', express.static(path.join(__dirname, 'sample-invoices')));
// /uploads no longer served as static — documents are served via /api/invoice/:id/document

function mountOptionalModule(modulePath) {
  try {
    const moduleRouter = require(modulePath);
    app.use(moduleRouter);
    console.log(`[startup] ${modulePath}.js mounted`);
  } catch (error) {
    const missingModule = error.code === 'MODULE_NOT_FOUND' &&
      (error.message.includes(`'${modulePath}'`) || error.message.includes(`"${modulePath}"`));

    if (missingModule) {
      console.log(`[startup] ${modulePath}.js not found, skipping`);
      return;
    }

    throw error;
  }
}

// --- Auth routes (no middleware needed) ---
app.post('/api/auth/login', (req, res) => {
  const { email, password } = req.body;
  if (!email || !password) {
    return res.status(400).json({ success: false, error: 'Моля въведете имейл и парола' });
  }

  const user = db.getUserByEmail(email);
  if (!user) {
    return res.status(401).json({ success: false, error: 'Грешен имейл или парола' });
  }

  // Check if account is disabled
  if (user.is_active === 0) {
    return res.status(401).json({ success: false, error: 'Акаунтът е деактивиран' });
  }

  const { verifyPassword, generateToken, generateTempToken, verifyTOTP } = require('./auth');
  if (!verifyPassword(password, user.password_hash)) {
    db.logAudit('login_failed', 'user', String(user.id), { email, ip: req.ip });
    return res.status(401).json({ success: false, error: 'Грешен имейл или парола' });
  }

  // If 2FA is enabled, require TOTP code
  if (user.totp_enabled && user.totp_secret) {
    const tempToken = generateTempToken(user);
    return res.json({ success: true, requires_2fa: true, temp_token: tempToken });
  }

  db.updateUserLastLogin(user.id);
  const token = generateToken(user);
  db.logAudit('login', 'user', String(user.id), { email: user.email, role: user.role || 'user', ip: req.ip });
  res.json({ success: true, token, user: { email: user.email, name: user.name, role: user.role || 'user' } });
});

// POST /api/auth/2fa/login — second step: verify TOTP code after successful password
app.post('/api/auth/2fa/login', loginLimiter, (req, res) => {
  const { temp_token, code } = req.body;
  if (!temp_token || !code) {
    return res.status(400).json({ success: false, error: 'Липсва временен токен или код.' });
  }

  const { verifyTempToken, generateToken, verifyTOTP } = require('./auth');
  const decoded = verifyTempToken(temp_token);
  if (!decoded) {
    return res.status(401).json({ success: false, error: 'Невалиден или изтекъл временен токен.' });
  }

  const user = db.getUserById(decoded.userId);
  if (!user || !user.totp_enabled || !user.totp_secret) {
    return res.status(401).json({ success: false, error: 'Потребителят не е намерен или 2FA не е активирана.' });
  }

  const decryptedSecret = db.decryptSecret(user.totp_secret);
  if (!verifyTOTP(decryptedSecret, code, user.id)) {
    db.logAudit('login_failed', 'user', String(user.id), { email: user.email, reason: '2fa_invalid', ip: req.ip });
    return res.status(401).json({ success: false, error: 'Грешен код за двуфакторна автентикация.' });
  }

  db.updateUserLastLogin(user.id);
  const token = generateToken(user);
  db.logAudit('login_2fa', 'user', String(user.id), { email: user.email, role: user.role || 'user', ip: req.ip });
  res.json({ success: true, token, user: { email: user.email, name: user.name, role: user.role || 'user' } });
});

// Serve login page
app.get('/login', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'login.html'));
});

// Public health endpoint for platform liveness checks.
app.get('/health', (_req, res) => {
  res.json({ ok: true });
});

// GET /api/branding — Public (no auth required, needed for login page too)
// Returns current white-label branding settings with AutomatON defaults
app.get('/api/branding', (_req, res) => {
  try {
    const brandingSettings = db.getSettings('branding', null, null);
    const branding = {
      primary_color: brandingSettings.primary_color || '#1E40AF',
      sidebar_color: brandingSettings.sidebar_color || '#1E293B',
      company_name: brandingSettings.company_name || '',
      tagline: brandingSettings.tagline || '',
      logo: brandingSettings.logo || ''
    };
    return res.json({ success: true, branding });
  } catch (err) {
    console.error('[branding]', err.message);
    return res.json({
      success: true,
      branding: {
        primary_color: '#1E40AF',
        sidebar_color: '#1E293B',
        company_name: '',
        tagline: '',
        logo: ''
      }
    });
  }
});


// --- SSO/OIDC endpoints (public, no auth required) ---
const { OIDC_CONFIG, oidcTokenRequest, oidcUserInfoRequest, decodeJwtPayloadServer, verifyIdToken } = require('./auth');

// GET /api/auth/sso/config — returns if SSO is enabled + provider name
app.get('/api/auth/sso/config', (_req, res) => {
  try {
    const providerName = OIDC_CONFIG.issuer ? new URL(OIDC_CONFIG.issuer).hostname : '';
    return res.json({
      success: true,
      sso_enabled: OIDC_CONFIG.enabled,
      provider: providerName
    });
  } catch (err) {
    return res.json({ success: true, sso_enabled: false, provider: '' });
  }
});

// OIDC state store for CSRF protection (Map with expiry)
const oidcStates = new Map();
const OIDC_STATE_MAX_AGE = 10 * 60 * 1000; // 10 minutes
const OIDC_STATE_MAX_SIZE = 10000;

// Periodic cleanup: remove entries older than 10 minutes
setInterval(() => {
  const now = Date.now();
  for (const [k, v] of oidcStates) {
    if (now - v > OIDC_STATE_MAX_AGE) oidcStates.delete(k);
  }
}, 5 * 60 * 1000); // every 5 minutes

// GET /api/auth/sso/login — redirects to OIDC provider authorization endpoint
app.get('/api/auth/sso/login', (req, res) => {
  if (!OIDC_CONFIG.enabled) {
    return res.status(400).json({ success: false, error: 'SSO не е активирано.' });
  }
  if (!OIDC_CONFIG.issuer || !OIDC_CONFIG.client_id) {
    return res.status(500).json({ success: false, error: 'SSO не е конфигурирано правилно.' });
  }

  // Clean expired states (older than 10 minutes)
  const now = Date.now();
  for (const [k, v] of oidcStates) {
    if (now - v > OIDC_STATE_MAX_AGE) oidcStates.delete(k);
  }

  // Reject if too many pending SSO states (DoS protection)
  if (oidcStates.size >= OIDC_STATE_MAX_SIZE) {
    return res.status(503).json({ success: false, error: 'Твърде много заявки за SSO. Моля, опитайте по-късно.' });
  }

  const oidcState = crypto.randomBytes(16).toString('hex');
  oidcStates.set(oidcState, Date.now());

  // Bind state to browser via httpOnly cookie to prevent CSRF/session-swap
  res.cookie('oidc_state', oidcState, {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'lax',
    maxAge: 300000, // 5 minutes
    path: '/api/auth/sso/callback'
  });

  const authUrl = OIDC_CONFIG.issuer.replace(/\/$/, '') + '/authorize';
  const params = new URLSearchParams({
    response_type: 'code',
    client_id: OIDC_CONFIG.client_id,
    redirect_uri: OIDC_CONFIG.redirect_uri,
    scope: OIDC_CONFIG.scope,
    state: oidcState
  });

  return res.redirect(authUrl + '?' + params.toString());
});

// GET /api/auth/sso/callback — handles OIDC callback, creates/finds user, issues JWT
app.get('/api/auth/sso/callback', async (req, res) => {
  if (!OIDC_CONFIG.enabled) {
    return res.status(400).json({ success: false, error: 'SSO не е активирано.' });
  }

  const { code, error: oidcError, state: receivedState } = req.query;
  const escHtml = (s) => String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');

  // Validate OIDC state: must match both server-side store AND browser cookie
  // Parse cookies manually (no cookie-parser dependency)
  const cookies = {};
  (req.headers.cookie || '').split(';').forEach(c => { const [k, ...v] = c.trim().split('='); if (k) cookies[k] = decodeURIComponent(v.join('=')); });
  const cookieState = cookies.oidc_state;
  res.clearCookie('oidc_state', { path: '/api/auth/sso/callback' });
  if (!receivedState || !oidcStates.has(receivedState) || receivedState !== cookieState) {
    return res.status(400).send('<html><body><h3>SSO грешка: невалиден state параметър.</h3><p><a href="/login">Назад към вход</a></p></body></html>');
  }
  oidcStates.delete(receivedState);

  if (oidcError) {
    return res.status(400).send('<html><body><h3>SSO грешка: ' + escHtml(oidcError) + '</h3><p><a href="/login">Назад към вход</a></p></body></html>');
  }
  if (!code) {
    return res.status(400).send('<html><body><h3>Липсва authorization code.</h3><p><a href="/login">Назад към вход</a></p></body></html>');
  }

  try {
    // Exchange authorization code for tokens
    const tokenUrl = OIDC_CONFIG.issuer.replace(/\/$/, '') + '/token';
    const tokenData = await oidcTokenRequest(tokenUrl, {
      grant_type: 'authorization_code',
      code: code,
      redirect_uri: OIDC_CONFIG.redirect_uri,
      client_id: OIDC_CONFIG.client_id,
      client_secret: OIDC_CONFIG.client_secret
    });

    if (tokenData.error) {
      return res.status(400).send('<html><body><h3>SSO грешка: ' + escHtml(tokenData.error_description || tokenData.error) + '</h3><p><a href="/login">Назад към вход</a></p></body></html>');
    }

    // Extract user info from id_token (with JWKS signature verification)
    // Falls back to userinfo endpoint if JWKS verification fails
    let email = null;
    let name = null;

    if (tokenData.id_token) {
      const result = await verifyIdToken(tokenData.id_token, tokenData.access_token);
      email = result.email;
      name = result.name;
      if (result.source === 'id_token_verified') {
        console.log('[sso] id_token verified via JWKS');
      } else if (result.source === 'userinfo_fallback') {
        console.log('[sso] Used userinfo endpoint fallback');
      }
    }

    // Additional fallback: call userinfo endpoint if id_token was absent
    if (!email && !tokenData.id_token && tokenData.access_token) {
      try {
        const userInfoUrl = OIDC_CONFIG.issuer.replace(/\/$/, '') + '/userinfo';
        const userInfo = await oidcUserInfoRequest(userInfoUrl, tokenData.access_token);
        email = userInfo.email || email;
        name = userInfo.name || userInfo.preferred_username || name;
      } catch (e) {
        // userinfo call failed, continue without user data
      }
    }

    if (!email) {
      return res.status(400).send('<html><body><h3>SSO доставчикът не върна имейл адрес.</h3><p><a href="/login">Назад към вход</a></p></body></html>');
    }

    // Find or create user
    let user = db.getUserByEmail(email);
    if (!user) {
      // Auto-create SSO user with 'user' role
      const { hashPassword } = require('./auth');
      const randomPw = require('crypto').randomBytes(32).toString('hex');
      db.createUser(email, hashPassword(randomPw), name || email, 'user');
      user = db.getUserByEmail(email);
    }

    if (!user || user.is_active === 0) {
      return res.status(403).send('<html><body><h3>Акаунтът е деактивиран.</h3><p><a href="/login">Назад към вход</a></p></body></html>');
    }

    // Issue JWT and redirect to main app with token
    const { generateToken } = require('./auth');
    db.updateUserLastLogin(user.id);
    const token = generateToken(user);

    // Redirect to login page with token as query param (avoids inline script, works with CSP)
    return res.redirect('/login.html?sso_token=' + encodeURIComponent(token));
  } catch (err) {
    console.error('[sso] Callback error:', err.message);
    return res.status(500).send('<html><body><h3>SSO грешка при обработка.</h3><p><a href="/login">Назад към вход</a></p></body></html>');
  }
});

// --- Auth middleware (protects all /api/* routes below) ---
const { authMiddleware } = require('./auth');
app.use('/api', authMiddleware);

// --- RBAC helpers (shared module) ---
const { requireAdmin, requireClientAccess, getEffectiveClientEik, requireClientEik } = require('./rbac');

// --- Input length validation helper ---
function validateMaxLength(value, max, fieldName) {
  if (value && typeof value === 'string' && value.length > max) {
    return `${fieldName} е прекалено дълго (макс. ${max} символа).`;
  }
  return null;
}

// POST /api/auth/logout — Log the logout event for audit trail
app.post('/api/auth/logout', (req, res) => {
  db.logAudit('logout', 'user', String(req.user.id), { email: req.user.email, ip: req.ip });
  res.json({ success: true });
});

// --- GET /api/auth/me ---
app.get('/api/auth/me', (req, res) => {
  try {
    const user = db.getUserById(req.user.id);
    if (!user) {
      return res.status(404).json({ success: false, error: 'Потребителят не е намерен.' });
    }
    const clients = req.user.role === 'admin' ? [] : db.getUserClientAccess(req.user.id);
    const clientEiks = req.user.role === 'admin' ? [] : db.getAssignedClientEiks(req.user.id, false);
    return res.json({
      success: true,
      user: {
        id: user.id,
        email: user.email,
        name: user.name,
        role: user.role || 'user',
        is_active: user.is_active,
        last_login_at: user.last_login_at,
        created_at: user.created_at,
        clients: clients,
        client_eiks: clientEiks,
      }
    });
  } catch (err) {
    console.error(err.message); return res.json({ success: false, error: 'Вътрешна грешка на сървъра.' });
  }
});

// ========================
// 2FA/MFA (TOTP) Endpoints — Protected by auth middleware
// ========================

// POST /api/auth/2fa/setup — generate TOTP secret and return otpauth:// URI
app.post('/api/auth/2fa/setup', (req, res) => {
  try {
    const user = db.getUserById(req.user.id);
    if (!user) return res.status(404).json({ success: false, error: 'Потребителят не е намерен.' });

    if (user.totp_enabled) {
      return res.status(400).json({ success: false, error: '2FA вече е активирана.' });
    }

    const { generateTOTPSecret } = require('./auth');
    const secret = generateTOTPSecret();
    const encryptedSecret = db.encryptSecret(secret);

    // Store the secret temporarily (not enabled yet)
    db.updateUser(user.id, { totp_secret: encryptedSecret, totp_enabled: 0 });

    // Generate otpauth:// URI for QR code
    const issuer = 'AutomatON';
    const accountName = user.email;
    const otpauthUri = 'otpauth://totp/' + encodeURIComponent(issuer + ':' + accountName) +
      '?secret=' + secret + '&issuer=' + encodeURIComponent(issuer) + '&algorithm=SHA1&digits=6&period=30';

    return res.json({ success: true, secret: secret, otpauth_uri: otpauthUri });
  } catch (err) {
    console.error(err.message);
    return res.status(500).json({ success: false, error: 'Вътрешна грешка на сървъра.' });
  }
});

// POST /api/auth/2fa/verify — verify TOTP code during setup
app.post('/api/auth/2fa/verify', (req, res) => {
  try {
    const { code } = req.body;
    if (!code) return res.status(400).json({ success: false, error: 'Липсва код.' });

    const user = db.getUserById(req.user.id);
    if (!user || !user.totp_secret) {
      return res.status(400).json({ success: false, error: 'Първо стартирайте настройка на 2FA.' });
    }

    const { verifyTOTP } = require('./auth');
    const decryptedSecret = db.decryptSecret(user.totp_secret);
    // Skip replay check during setup — user needs same code for /enable step
    if (!verifyTOTP(decryptedSecret, code, user.id, true)) {
      return res.json({ success: false, error: 'Грешен код. Моля, опитайте отново.' });
    }

    return res.json({ success: true, message: 'Кодът е верен.' });
  } catch (err) {
    console.error(err.message);
    return res.status(500).json({ success: false, error: 'Вътрешна грешка на сървъра.' });
  }
});

// POST /api/auth/2fa/enable — enable 2FA after successful verification
app.post('/api/auth/2fa/enable', (req, res) => {
  try {
    const { code } = req.body;
    if (!code) return res.status(400).json({ success: false, error: 'Липсва код за потвърждение.' });

    const user = db.getUserById(req.user.id);
    if (!user || !user.totp_secret) {
      return res.status(400).json({ success: false, error: 'Първо стартирайте настройка на 2FA.' });
    }

    if (user.totp_enabled) {
      return res.json({ success: true, message: '2FA вече е активирана.' });
    }

    const { verifyTOTP } = require('./auth');
    const decryptedSecret = db.decryptSecret(user.totp_secret);
    if (!verifyTOTP(decryptedSecret, code, user.id)) {
      return res.status(400).json({ success: false, error: 'Грешен код. 2FA не е активирана.' });
    }

    db.updateUser(user.id, { totp_enabled: 1 });
    db.logAudit('2fa_enabled', 'user', String(user.id), { email: user.email });

    return res.json({ success: true, message: '2FA е активирана успешно.' });
  } catch (err) {
    console.error(err.message);
    return res.status(500).json({ success: false, error: 'Вътрешна грешка на сървъра.' });
  }
});

// POST /api/auth/2fa/disable — disable 2FA (requires password or TOTP verification)
app.post('/api/auth/2fa/disable', (req, res) => {
  try {
    const user = db.getUserById(req.user.id);
    if (!user) return res.status(404).json({ success: false, error: 'Потребителят не е намерен.' });

    const { password, totp_code } = req.body;
    if (!password && !totp_code) {
      return res.status(400).json({ success: false, error: 'Необходима е парола или TOTP код.' });
    }
    if (password) {
      const { verifyPassword } = require('./auth');
      if (!verifyPassword(password, user.password_hash)) {
        return res.status(403).json({ success: false, error: 'Грешна парола.' });
      }
    } else {
      const { verifyTOTP } = require('./auth');
      const decryptedSecret = db.decryptSecret(user.totp_secret);
      if (!verifyTOTP(decryptedSecret, totp_code)) {
        return res.status(403).json({ success: false, error: 'Невалиден TOTP код.' });
      }
    }

    db.updateUser(user.id, { totp_secret: null, totp_enabled: 0 });
    db.logAudit('2fa_disabled', 'user', String(user.id), { email: user.email });

    return res.json({ success: true, message: '2FA е деактивирана.' });
  } catch (err) {
    console.error(err.message);
    return res.status(500).json({ success: false, error: 'Вътрешна грешка на сървъра.' });
  }
});

// GET /api/auth/2fa/status — check if 2FA is enabled for current user
app.get('/api/auth/2fa/status', (req, res) => {
  try {
    const user = db.getUserById(req.user.id);
    if (!user) return res.status(404).json({ success: false, error: 'Потребителят не е намерен.' });
    return res.json({ success: true, totp_enabled: !!user.totp_enabled });
  } catch (err) {
    console.error(err.message);
    return res.status(500).json({ success: false, error: 'Вътрешна грешка на сървъра.' });
  }
});

// --- User Management routes (admin only) ---

// GET /api/users — list all users with their assigned clients
app.get('/api/users', (req, res) => {
  if (!requireAdmin(req, res)) return;
  try {
    const users = db.listUsers();
    const result = users.map(u => ({
      ...u,
      clients: db.getUserClientAccess(u.id),
    }));
    return res.json({ success: true, users: result });
  } catch (err) {
    console.error(err.message); return res.json({ success: false, error: 'Вътрешна грешка на сървъра.' });
  }
});

// POST /api/users — create user
app.post('/api/users', (req, res) => {
  if (!requireAdmin(req, res)) return;
  try {
    const { email, password, name, role, client_eiks } = req.body;
    if (!email || !password) {
      return res.status(400).json({ success: false, error: 'Имейл и парола са задължителни.' });
    }
    const existing = db.getUserByEmail(email);
    if (existing) {
      return res.status(409).json({ success: false, error: 'Потребител с този имейл вече съществува.' });
    }
    const { hashPassword } = require('./auth');
    const passwordHash = hashPassword(password);
    const userId = db.createUser(email, passwordHash, name, role);
    if (client_eiks && Array.isArray(client_eiks)) {
      db.setUserClientAccess(userId, client_eiks);
    }
    db.logAudit('user_created', 'user', String(userId), {
      email, name, role: (role === 'admin') ? 'admin' : 'user',
      user_id: req.user.id, user_email: req.user.email,
    });
    return res.json({ success: true, user_id: userId });
  } catch (err) {
    console.error(err.message); return res.json({ success: false, error: 'Вътрешна грешка на сървъра.' });
  }
});

// PUT /api/users/:id — update user
app.put('/api/users/:id', (req, res) => {
  if (!requireAdmin(req, res)) return;
  try {
    const userId = Number(req.params.id);
    const { email, name, role, is_active, client_eiks } = req.body;
    const target = db.getUserById(userId);
    if (!target) {
      return res.status(404).json({ success: false, error: 'Потребителят не е намерен.' });
    }
    // Prevent last admin demotion
    if (target.role === 'admin' && (role === 'user' || is_active === false || is_active === 0)) {
      const adminCount = db.countActiveAdmins(userId);
      if (adminCount < 1) {
        return res.status(400).json({ success: false, error: 'Не може да деактивирате или понижите последния администратор.' });
      }
    }
    db.updateUser(userId, { email, name, role, isActive: is_active });
    if (client_eiks !== undefined && Array.isArray(client_eiks)) {
      db.setUserClientAccess(userId, client_eiks);
    }
    db.logAudit('user_updated', 'user', String(userId), {
      email: email || target.email, changes: { email, name, role, is_active },
      user_id: req.user.id, user_email: req.user.email,
    });
    return res.json({ success: true });
  } catch (err) {
    console.error(err.message); return res.json({ success: false, error: 'Вътрешна грешка на сървъра.' });
  }
});

// PUT /api/users/:id/password — admin can reset anyone's, user can change own
app.put('/api/users/:id/password', (req, res) => {
  try {
    const userId = Number(req.params.id);
    const { current_password, new_password } = req.body;
    if (!new_password || new_password.length < 6) {
      return res.status(400).json({ success: false, error: 'Паролата трябва да е поне 6 символа.' });
    }
    const target = db.getUserById(userId);
    if (!target) {
      return res.status(404).json({ success: false, error: 'Потребителят не е намерен.' });
    }
    // Non-admin can only change own password and must provide current_password
    if (req.user.role !== 'admin') {
      if (req.user.id !== userId) {
        return res.status(403).json({ success: false, error: 'Недостатъчни права.' });
      }
      if (!current_password) {
        return res.status(400).json({ success: false, error: 'Текущата парола е задължителна.' });
      }
      const { verifyPassword } = require('./auth');
      if (!verifyPassword(current_password, target.password_hash)) {
        return res.status(401).json({ success: false, error: 'Грешна текуща парола.' });
      }
    }
    const { hashPassword } = require('./auth');
    db.updateUserPassword(userId, hashPassword(new_password));
    db.logAudit('password_changed', 'user', String(userId), {
      changed_by: req.user.email,
      user_id: req.user.id, user_email: req.user.email,
    });
    return res.json({ success: true });
  } catch (err) {
    console.error(err.message); return res.json({ success: false, error: 'Вътрешна грешка на сървъра.' });
  }
});

// --- Try to mount optional module routers ---
mountOptionalModule('./bank-module');
mountOptionalModule('./classify-module');

// --- POST /api/process ---
app.post('/api/process', (req, res) => {
  upload.single('file')(req, res, async (err) => {
    if (err) {
      if (err.message === 'INVALID_FILE_TYPE') {
        return res.json({ success: false, error: 'Невалиден формат. Моля качете PDF, JPG или PNG.' });
      }
      if (err.code === 'LIMIT_FILE_SIZE') {
        return res.json({ success: false, error: 'Файлът е прекалено голям (макс. 10MB).' });
      }
      console.error(err.message); return res.json({ success: false, error: 'Вътрешна грешка на сървъра.' });
    }

    if (!req.file) {
      return res.json({ success: false, error: 'Не е качен файл.' });
    }

    const clientEik = req.body.client_eik;
    if (!clientEik || clientEik === '__none__') {
      return res.json({ success: false, error: 'Липсва client_eik.' });
    }
    if (!requireClientAccess(req, res, clientEik)) return;

    const filename = req.file.originalname;
    const fileBuffer = req.file.buffer;
    const mimeType = getMimeType(filename);
    let fixtureMode = false;

    // Save uploaded file to disk for document viewer
    // path.basename strips directory components to prevent traversal
    const sanitizedName = path.basename(filename).replace(/[^a-zA-Z0-9._-]/g, '_');
    const savedFilename = Date.now() + '_' + sanitizedName;
    const savedFilePath = path.join(UPLOADS_DIR, savedFilename);

    try {
      fs.writeFileSync(savedFilePath, fileBuffer);
    } catch (writeErr) {
      console.error('File write error:', writeErr.message);
      return res.json({ success: false, error: 'Грешка при запис на файла.' });
    }

    try {
      let extraction = null;

      if (FIXTURE_MODE === 'force') {
        // Always use fixture, skip API
        extraction = loadFixture(filename);
        if (!extraction) {
          return res.json({ success: false, error: `Не е намерен тестов файл за: ${filename}` });
        }
        fixtureMode = true;
      } else if (FIXTURE_MODE === 'off') {
        // Never use fixtures, fail hard on API error
        extraction = await callClaudeVision(fileBuffer, mimeType, CLAUDE_PROMPT);
      } else {
        // fallback: try API first, fall back to fixture on error
        try {
          extraction = await callClaudeVision(fileBuffer, mimeType, CLAUDE_PROMPT);
        } catch (apiError) {
          console.log(`[api-fallback] AI API error: ${apiError.message}, falling back to fixture`);
          extraction = loadFixture(filename);
          if (!extraction) {
            return res.json({ success: false, error: `Грешка при AI API: ${apiError.message}` });
          }
          fixtureMode = true;
        }
      }

      // Run validation
      const validation = validateExtraction(extraction, clientEik);

      if (validation.rejected) {
        // Rejected — return rejection response
        return res.json({
          success: true,
          rejected: true,
          rejection_gate: validation.rejectionGate,
          rejection_reason: validation.rejectionReason,
          extraction: extraction,
          validation: {
            passed: validation.passed,
            checks: validation.checks,
            arithmetic: validation.arithmetic
          },
          fixture_mode: fixtureMode
        });
      }

      // Passed — read memory and propose kontirovka
      const memoryData = db.getMemory(clientEik);
      let kontirovka = proposeKontirovka(extraction, memoryData, expenseTypeLookup, clientEik);

      // EU supplier detection & Art.117
      const euDetection = detectEUSupplier(extraction);
      let euInfo = null;
      if (euDetection.is_eu) {
        kontirovka = applyArt117Kontirovka(kontirovka, extraction);
        euInfo = euDetection;
        console.log(`[art117] EU supplier detected: ${extraction.supplier_name} (${euDetection.country_name})`);

        // Non-blocking VIES validation for EU suppliers
        if (euDetection.vat_number) {
          try {
            const parsed = parseVATNumber(euDetection.vat_number);
            if (parsed.countryCode) {
              const viesResult = await validateVAT(parsed.countryCode, parsed.vatNumber);
              euInfo.vies_valid = viesResult.valid;
              euInfo.vies_name = viesResult.name || '';
              euInfo.vies_error = viesResult.error || null;
              console.log(`[vies] VAT ${euDetection.vat_number}: ${viesResult.valid ? 'VALID' : 'INVALID'} ${viesResult.name || ''}`);
            }
          } catch (viesErr) {
            console.error('[vies] Non-blocking validation failed:', viesErr.message);
            euInfo.vies_valid = null;
            euInfo.vies_error = 'VIES услугата е недостъпна';
          }
        }
      }

      const trust = buildTrustSignals(clientEik, extraction, kontirovka);

      // Confidence scores
      const supplierRules = db.getRules(clientEik, extraction.supplier_eik);
      const fieldConfidence = calculateFieldConfidence(extraction, memoryData, kontirovka, clientEik, supplierRules);

      // Anomaly detection
      const anomalies = detectAnomalies(extraction, clientEik);

      // Add EU supplier anomaly/info
      if (euDetection.is_eu) {
        anomalies.unshift({
          type: 'eu_supplier',
          severity: 'info',
          message: '\u2139 EU доставчик (' + euDetection.country_name + ') — необходим протокол по чл.117 от ЗДДС' +
            (euInfo.vies_valid === true ? ' \u2714 VIES потвърден' :
             euInfo.vies_valid === false ? ' \u2718 VIES невалиден' : '')
        });
      }

      // Duplicate detection
      const duplicateCheck = db.findDuplicates(clientEik, extraction.supplier_eik, extraction.invoice_number, extraction.total_amount);

      // Generate invoice_id
      const invoiceId = generateInvoiceId();

      // Store in-flight data (write-through: Map + SQLite)
      const providerInfo = fixtureMode ? {} : ai.getProviderInfo();
      const pendingData = {
        extraction,
        kontirovka,
        clientEik,
        filename,
        validation,
        trust,
        duplicates: duplicateCheck,
        fieldConfidence,
        anomalies,
        fixtureMode,
        savedFilename,
        euInfo,
        ai_provider: providerInfo.provider || null,
        ai_model: providerInfo.model || null,
        workflow_status: 'pending_review',
        processedAt: new Date().toISOString(),
        _createdAt: Date.now()
      };
      evictOldInflightInvoices();
      inFlightInvoices.set(invoiceId, pendingData);
      db.savePendingInvoice(invoiceId, pendingData);
      db.updateClientActivity(clientEik);

      db.logAudit('process_purchase', 'invoice', invoiceId, {
        client_eik: clientEik, filename: req.file.originalname,
        supplier: extraction.supplier_name || '', amount: extraction.total_amount,
        user_id: req.user ? req.user.id : null, user_email: req.user ? req.user.email : null
      });

      return res.json({
        success: true,
        rejected: false,
        invoice_id: invoiceId,
        extraction: extraction,
        validation: {
          passed: validation.passed,
          checks: validation.checks,
          arithmetic: validation.arithmetic
        },
        kontirovka: kontirovka,
        trust,
        field_confidence: fieldConfidence,
        anomalies: anomalies,
        duplicates: duplicateCheck,
        eu_info: euInfo,
        fixture_mode: fixtureMode,
        workflow_status: 'pending_review',
        document_url: '/api/invoice/' + invoiceId + '/document'
      });

    } catch (error) {
      console.error('AI API error:', error.message);
      return res.json({ success: false, error: 'Грешка при AI обработка. Моля, опитайте отново.' });
    }
  });
});

// --- POST /api/process-sale --- (Sales invoice processing)
app.post('/api/process-sale', (req, res) => {
  upload.single('file')(req, res, async (err) => {
    if (err) {
      if (err.message === 'INVALID_FILE_TYPE') {
        return res.json({ success: false, error: 'Невалиден формат. Моля качете PDF, JPG или PNG.' });
      }
      if (err.code === 'LIMIT_FILE_SIZE') {
        return res.json({ success: false, error: 'Файлът е прекалено голям (макс. 10MB).' });
      }
      console.error(err.message); return res.json({ success: false, error: 'Вътрешна грешка на сървъра.' });
    }

    if (!req.file) {
      return res.json({ success: false, error: 'Не е качен файл.' });
    }

    const clientEik = req.body.client_eik;
    if (!clientEik || clientEik === '__none__') {
      return res.json({ success: false, error: 'Липсва client_eik.' });
    }
    if (!requireClientAccess(req, res, clientEik)) return;

    const filename = req.file.originalname;
    const fileBuffer = req.file.buffer;
    const mimeType = getMimeType(filename);
    let fixtureMode = false;

    // Save uploaded file to disk for document viewer
    const sanitizedName = path.basename(filename).replace(/[^a-zA-Z0-9._-]/g, '_');
    const savedFilename = Date.now() + '_' + sanitizedName;
    const savedFilePath = path.join(UPLOADS_DIR, savedFilename);

    try {
      fs.writeFileSync(savedFilePath, fileBuffer);
    } catch (writeErr) {
      console.error('File write error:', writeErr.message);
      return res.json({ success: false, error: 'Грешка при запис на файла.' });
    }

    try {
      let extraction = null;

      if (FIXTURE_MODE === 'force') {
        // Try sale-specific fixture first, then fall back to generic fixture
        extraction = loadFixture('sale-' + filename) || loadFixture(filename);
        if (!extraction) {
          // For fixture mode, generate a synthetic sale extraction
          extraction = {
            supplier_name: getClientNameByEik(clientEik),
            supplier_eik: clientEik,
            customer_name: 'Тестов Клиент ЕООД',
            customer_eik: '999888777',
            buyer_name: 'Тестов Клиент ЕООД',
            buyer_eik: '999888777',
            invoice_number: 'S-' + Date.now().toString().slice(-6),
            invoice_date: new Date().toLocaleDateString('bg-BG', { day: '2-digit', month: '2-digit', year: 'numeric' }).replace(/\//g, '.'),
            document_type: 'фактура',
            tax_base: 1000,
            vat_rate: 20,
            vat_amount: 200,
            total_amount: 1200,
            items: [{ description: 'Услуга', quantity: 1, unit_price: 1000, total: 1000 }],
            primary_revenue_type: 'uslugi_prodajba',
            primary_expense_type: null,
            has_mixed_types: false,
            payment_method: 'bank_transfer',
            currency: null,
            is_credit_note: false,
          };
          fixtureMode = true;
        } else {
          fixtureMode = true;
        }
      } else if (FIXTURE_MODE === 'off') {
        extraction = await callClaudeVision(fileBuffer, mimeType, CLAUDE_SALE_PROMPT);
      } else {
        try {
          extraction = await callClaudeVision(fileBuffer, mimeType, CLAUDE_SALE_PROMPT);
        } catch (apiError) {
          console.log('[api-fallback] AI API error for sale: ' + apiError.message + ', falling back to fixture');
          extraction = loadFixture('sale-' + filename) || loadFixture(filename);
          if (!extraction) {
            return res.json({ success: false, error: 'Грешка при AI API: ' + apiError.message });
          }
          fixtureMode = true;
        }
      }

      // Ensure sale-specific fields are present
      if (!extraction.customer_name) extraction.customer_name = extraction.buyer_name;
      if (!extraction.customer_eik) extraction.customer_eik = extraction.buyer_eik;
      if (!extraction.primary_revenue_type) extraction.primary_revenue_type = 'drugi_prihodi';

      // Validate: basic field checks (lighter than purchase validation)
      const saleRequiredFields = ['invoice_number', 'invoice_date', 'tax_base', 'total_amount'];
      const missing = saleRequiredFields.filter(function(f) { return extraction[f] === null || extraction[f] === undefined || extraction[f] === ''; });
      if (missing.length > 0) {
        return res.json({
          success: true,
          rejected: true,
          rejection_gate: 1,
          rejection_reason: 'Липсващи полета: ' + missing.join(', '),
          extraction: extraction,
          validation: { passed: false, checks: [{ gate: 1, name: 'Задължителни полета', passed: false, detail: missing.join(', ') }] },
          fixture_mode: fixtureMode,
          direction: 'sale'
        });
      }

      // Validate: seller/issuer EIK should match client_eik for sales
      const sellerEik = String(extraction.supplier_eik || '').toUpperCase().replace(/\s+/g, '');
      const normalizedClientEik = String(clientEik).toUpperCase().replace(/\s+/g, '');
      let sellerEikMismatch = null;
      if (sellerEik && normalizedClientEik && sellerEik !== normalizedClientEik) {
        sellerEikMismatch = {
          type: 'seller_eik_mismatch',
          severity: 'warning',
          message: 'Издателят на фактурата (ЕИК: ' + sellerEik + ') не съвпада с избрания клиент (ЕИК: ' + normalizedClientEik + '). Проверете дали фактурата е издадена от правилната фирма.'
        };
      }

      // Propose sale kontировka
      const memoryData = db.getMemory(clientEik);
      const kontirovka = proposeSaleKontirovka(extraction, memoryData, revenueTypeLookup, clientEik);

      const trust = buildTrustSignals(clientEik, extraction, kontirovka);
      const supplierRules = db.getRules(clientEik, extraction.customer_eik || extraction.buyer_eik || '');
      const fieldConfidence = calculateFieldConfidence(extraction, memoryData, kontirovka, clientEik, supplierRules);

      // Anomaly detection for sales (use customer EIK/name as "supplier" for history matching)
      const saleExtractionForAnomalies = Object.assign({}, extraction, {
        supplier_eik: extraction.customer_eik || extraction.buyer_eik || extraction.supplier_eik,
        supplier_name: extraction.customer_name || extraction.buyer_name || extraction.supplier_name
      });
      const anomalies = detectAnomalies(saleExtractionForAnomalies, clientEik);

      // Inject seller EIK mismatch warning into anomalies
      if (sellerEikMismatch) {
        anomalies.unshift(sellerEikMismatch);
      }

      // Duplicate detection
      const duplicateCheck = db.findDuplicates(clientEik, extraction.customer_eik || extraction.buyer_eik, extraction.invoice_number, extraction.total_amount);

      const invoiceId = generateInvoiceId();

      const providerInfo = fixtureMode ? {} : ai.getProviderInfo();
      const pendingData = {
        extraction,
        kontirovka,
        clientEik,
        filename,
        validation: { passed: true, checks: [] },
        trust,
        duplicates: duplicateCheck,
        fieldConfidence,
        anomalies,
        fixtureMode,
        savedFilename,
        euInfo: null,
        ai_provider: providerInfo.provider || null,
        ai_model: providerInfo.model || null,
        workflow_status: 'pending_review',
        direction: 'sale',
        processedAt: new Date().toISOString(),
        _createdAt: Date.now()
      };
      evictOldInflightInvoices();
      inFlightInvoices.set(invoiceId, pendingData);
      db.savePendingInvoice(invoiceId, pendingData);
      db.updateClientActivity(clientEik);

      db.logAudit('process_sale', 'invoice', invoiceId, {
        client_eik: clientEik, filename: req.file.originalname,
        supplier: extraction.supplier_name || '', amount: extraction.total_amount,
        user_id: req.user ? req.user.id : null, user_email: req.user ? req.user.email : null
      });

      return res.json({
        success: true,
        rejected: false,
        invoice_id: invoiceId,
        extraction: extraction,
        validation: { passed: true, checks: [] },
        kontirovka: kontirovka,
        trust,
        field_confidence: fieldConfidence,
        anomalies: anomalies,
        duplicates: duplicateCheck,
        eu_info: null,
        fixture_mode: fixtureMode,
        workflow_status: 'pending_review',
        direction: 'sale',
        document_url: '/api/invoice/' + invoiceId + '/document'
      });

    } catch (error) {
      console.error('AI API error (sale):', error.message);
      return res.json({ success: false, error: 'Грешка при AI обработка на продажна фактура. Моля, опитайте отново.' });
    }
  });
});

// --- POST /api/approve ---
app.post('/api/approve', (req, res) => {
  const { invoice_id } = req.body;

  const invoiceData = getInFlightInvoice(invoice_id);
  if (!invoiceData) {
    // Check if already approved in history — return success to avoid UI errors
    const existing = db.getInvoice(invoice_id);
    if (existing && (existing.status === 'approved' || existing.status === 'corrected')) {
      return res.json({ success: true, status: 'approved', workflow_status: 'approved', already_approved: true });
    }
    return res.status(404).json({ success: false, error: 'Фактурата не е намерена.' });
  }
  if (invoiceData.clientEik && !requireClientAccess(req, res, invoiceData.clientEik)) return;

  // Reject __none__ sentinel as invalid client_eik
  if (invoiceData.clientEik === '__none__') {
    return res.status(400).json({ success: false, error: 'Невалиден client_eik. Моля, изберете клиент.' });
  }

  // Period check: reject if the target period is closed
  if (invoiceData.kontirovka && invoiceData.kontirovka.accounting_period && invoiceData.clientEik) {
    if (db.isPeriodClosed(invoiceData.clientEik, invoiceData.kontirovka.accounting_period)) {
      return res.status(400).json({ success: false, error: 'Периодът е приключен.' });
    }
  }

  const approveResult = finalizeApprovedInvoice(invoice_id, invoiceData, req.user ? req.user.id : null);

  // FIX 1 (Argus): If journal write failed and invoice was rolled back, return error
  if (approveResult.failed) {
    return res.status(400).json({ success: false, error: approveResult.error });
  }

  db.logAudit('approve', 'invoice', invoice_id, {
    client_eik: invoiceData.clientEik,
    supplier: invoiceData.extraction.supplier_name,
    account: invoiceData.kontirovka.debit_account,
    user_id: req.user ? req.user.id : null,
    user_email: req.user ? req.user.email : null,
  });

  // FIX 7: Include journal_warning in response so UI can display it
  const response = { success: true, status: 'approved', workflow_status: 'approved' };
  if (approveResult.journal_warning) response.journal_warning = approveResult.journal_warning;
  if (approveResult.is_proforma) response.is_proforma = true;
  return res.json(response);
});

// --- GET /api/invoice/:id ---
app.get('/api/invoice/:id', (req, res) => {
  try {
    // Check in-flight/pending invoices first (for "За преглед" items)
    const inFlight = getInFlightInvoice(req.params.id);
    if (inFlight) {
      if (inFlight.clientEik && !requireClientAccess(req, res, inFlight.clientEik)) return;
      db.logAudit('invoice_view', 'invoice', req.params.id, {
        client_eik: inFlight.clientEik, status: 'pending_review',
        user_id: req.user ? req.user.id : null, user_email: req.user ? req.user.email : null
      });
      const extraction = inFlight.extraction || {};
      const kontirovka = inFlight.kontirovka || {};
      const validation = inFlight.validation || {};
      return res.json({
        success: true,
        invoice_id: req.params.id,
        client_eik: inFlight.clientEik,
        status: 'pending',
        workflow_status: inFlight.workflow_status || 'pending_review',
        fixture_mode: Boolean(inFlight.fixture_mode),
        notes: '',
        extraction: extraction,
        kontirovka: kontirovka,
        validation: validation,
        anomalies: inFlight.anomalies || [],
        trust: inFlight.trust || {},
        field_confidence: inFlight.field_confidence || {},
        edited_fields: null,
        document_url: '/api/invoice/' + req.params.id + '/document',
        workflow_transitions: [],
      });
    }

    // Then check approved/history invoices
    const invoice = db.getInvoice(req.params.id);
    if (!invoice) {
      return res.status(404).json({ success: false, error: 'Фактурата не е намерена' });
    }
    if (invoice.client_eik && !requireClientAccess(req, res, invoice.client_eik)) return;

    db.logAudit('invoice_view', 'invoice', invoice.invoice_id, {
      client_eik: invoice.client_eik, status: invoice.status,
      user_id: req.user ? req.user.id : null, user_email: req.user ? req.user.email : null
    });

    const transitions = db.getWorkflowTransitionsForInvoice(invoice.invoice_id);

    return res.json({
      success: true,
      invoice_id: invoice.invoice_id,
      client_eik: invoice.client_eik,
      status: invoice.status,
      workflow_status: invoice.workflow_status || ((invoice.status === 'approved' || invoice.status === 'corrected') ? 'approved' : 'uploaded'),
      fixture_mode: Boolean(invoice.fixture_mode),
      notes: invoice.notes || '',
      extraction: invoice.extraction_json ? JSON.parse(invoice.extraction_json) : {},
      kontirovka: invoice.kontirovka_json ? JSON.parse(invoice.kontirovka_json) : {},
      validation: invoice.validation_json ? JSON.parse(invoice.validation_json) : {},
      edited_fields: invoice.edited_fields_json ? JSON.parse(invoice.edited_fields_json) : null,
      document_url: '/api/invoice/' + invoice.invoice_id + '/document',
      workflow_transitions: transitions,
    });
  } catch (err) {
    console.error(err.message);
    return res.status(500).json({ success: false, error: 'Вътрешна грешка на сървъра.' });
  }
});

// --- GET /api/invoice/:id/document ---
app.get('/api/invoice/:id/document', (req, res) => {
  const invoiceId = req.params.id;
  const invoiceData = getInFlightInvoice(invoiceId);

  // Try in-flight data first (active processing)
  const savedFile = invoiceData ? (invoiceData.savedFilename || invoiceData.document_path) : null;
  if (invoiceData && savedFile) {
    if (invoiceData.clientEik && !requireClientAccess(req, res, invoiceData.clientEik)) return;

    // Resolve path: document_path may be relative to project root (e.g. "uploads/file.pdf") or just a filename
    const filePath = savedFile.includes('/') || savedFile.includes('\\')
      ? path.resolve(__dirname, savedFile)
      : path.resolve(UPLOADS_DIR, path.basename(savedFile));

    // Path traversal protection: ensure resolved path stays within UPLOADS_DIR
    if (!filePath.startsWith(path.resolve(UPLOADS_DIR))) {
      return res.status(403).json({ success: false, error: 'Достъпът е отказан' });
    }

    if (!fs.existsSync(filePath)) {
      return res.status(404).json({ success: false, error: 'Файлът не е намерен на диска' });
    }

    const mimeType = getMimeType(savedFile);
    res.setHeader('Content-Type', mimeType);
    const safeDispName1 = path.basename(invoiceData.filename || invoiceData.original_filename || savedFile).replace(/["\\\r\n]/g, '_');
    res.setHeader('Content-Disposition', `inline; filename="${safeDispName1}"`);
    return res.sendFile(filePath);
  }

  // Fallback: check the database for approved/corrected invoices
  const dbInvoice = db.getInvoice(invoiceId);
  if (dbInvoice && dbInvoice.document_path) {
    if (dbInvoice.client_eik && !requireClientAccess(req, res, dbInvoice.client_eik)) return;

    const filePath = path.resolve(__dirname, dbInvoice.document_path);
    // Path traversal protection
    if (!filePath.startsWith(path.resolve(UPLOADS_DIR))) {
      return res.status(403).json({ success: false, error: 'Достъпът е отказан' });
    }

    if (fs.existsSync(filePath)) {
      res.setHeader('Content-Type', dbInvoice.document_mime || 'application/pdf');
      const safeDispName2 = path.basename(dbInvoice.filename || path.basename(filePath)).replace(/["\\\r\n]/g, '_');
      res.setHeader('Content-Disposition', `inline; filename="${safeDispName2}"`);
      return res.sendFile(filePath);
    }
  }

  return res.status(404).json({ success: false, error: 'Документът не е намерен' });
});

// --- POST /api/correct ---
app.post('/api/correct', (req, res) => {
  const { invoice_id, new_account_code, edited_fields, notes, credit_account, payment_method } = req.body;

  const invoiceData = getInFlightInvoice(invoice_id);
  if (!invoiceData) {
    // Check if already approved/corrected in history
    const existing = db.getInvoice(invoice_id);
    if (existing && (existing.status === 'approved' || existing.status === 'corrected')) {
      return res.json({ success: true, status: existing.status, workflow_status: 'approved', already_approved: true });
    }
    return res.status(404).json({ success: false, error: 'Фактурата не е намерена.' });
  }
  if (invoiceData.clientEik && !requireClientAccess(req, res, invoiceData.clientEik)) return;

  // Reject __none__ sentinel as invalid client_eik
  if (invoiceData.clientEik === '__none__') {
    return res.status(400).json({ success: false, error: 'Невалиден client_eik. Моля, изберете клиент.' });
  }

  // Period check: reject if the target period is closed
  if (invoiceData.kontirovka && invoiceData.kontirovka.accounting_period && invoiceData.clientEik) {
    if (db.isPeriodClosed(invoiceData.clientEik, invoiceData.kontirovka.accounting_period)) {
      return res.json({ success: false, error: 'Периодът е приключен.' });
    }
  }

  const currentDebitAccount = invoiceData.kontirovka && invoiceData.kontirovka.debit_account
    ? invoiceData.kontirovka.debit_account
    : null;
  const currentDebitName = invoiceData.kontirovka && invoiceData.kontirovka.debit_name
    ? invoiceData.kontirovka.debit_name
    : currentDebitAccount;
  const targetAccountCode = new_account_code || currentDebitAccount;

  if (!targetAccountCode) {
    return res.json({ success: false, error: 'Липсва дебитна сметка за корекция.' });
  }

  const normalizedEditedFields = normalizeCorrectionFields(edited_fields);
  const normalizedNotes = typeof notes === 'string' ? notes.trim() : '';

  // Look up the new account name from smetkoplan
  const newAccount = smetkoplanData.accounts.find(a => a.code === targetAccountCode);
  const newAccountName = newAccount ? newAccount.name : (currentDebitName || targetAccountCode);

  applyEditedFieldsToInvoiceData(invoiceData, normalizedEditedFields);

  // Apply credit account override to kontirovka
  if (credit_account) {
    const creditAcc = smetkoplanData.accounts.find(a => a.code === credit_account);
    if (creditAcc && invoiceData.kontirovka) {
      invoiceData.kontirovka.credit_account = credit_account;
      invoiceData.kontirovka.credit_name = creditAcc.name;
      if (Array.isArray(invoiceData.kontirovka.credit_lines) && invoiceData.kontirovka.credit_lines.length > 0) {
        invoiceData.kontirovka.credit_lines[0].account = credit_account;
        invoiceData.kontirovka.credit_lines[0].account_name = creditAcc.name;
      }
    }
  }

  // Apply payment method override
  if (payment_method && invoiceData.kontirovka) {
    const paymentLabels = { bank_transfer: 'По банков път', cash: 'В брой', card: 'С карта' };
    invoiceData.kontirovka.payment_method = payment_method;
    invoiceData.kontirovka.payment_method_label = paymentLabels[payment_method] || payment_method;
  }

  const correctResult = finalizeCorrectedInvoice(invoice_id, invoiceData, targetAccountCode, newAccountName, normalizedEditedFields, normalizedNotes || null, req.user ? req.user.id : null);

  // FIX 1 (Argus): If journal write failed and invoice was rolled back, return error
  if (correctResult.failed) {
    return res.json({ success: false, error: correctResult.error });
  }

  db.logAudit('correct', 'invoice', invoice_id, {
    client_eik: invoiceData.clientEik,
    supplier: invoiceData.extraction.supplier_name,
    from: currentDebitAccount,
    to: targetAccountCode,
    edited_fields: normalizedEditedFields || null,
    notes: normalizedNotes || null,
    user_id: req.user ? req.user.id : null,
    user_email: req.user ? req.user.email : null,
  });

  // FIX 7: Include journal_warning in response so UI can display it
  const response = { success: true, status: 'corrected', new_account_code: targetAccountCode, new_account_name: newAccountName, workflow_status: 'approved' };
  if (correctResult.journal_warning) response.journal_warning = correctResult.journal_warning;
  if (correctResult.is_proforma) response.is_proforma = true;
  return res.json(response);
});

// --- GET /api/history ---
app.get('/api/history', (req, res) => {
  const clientEik = getEffectiveClientEik(req);
  if (clientEik && !requireClientAccess(req, res, clientEik)) return;
  const direction = req.query.direction || undefined; // 'purchase', 'sale', or undefined for all
  const history = db.getHistory(clientEik || null, direction);
  const inFlight = getInFlightInvoiceEntries(clientEik || null, null, direction);
  const inFlightIds = new Set(inFlight.map(e => e.invoice_id));
  const merged = [...inFlight, ...history.filter(e => !inFlightIds.has(e.invoice_id))];
  return res.json({ success: true, history: merged });
});

// --- GET /api/memory ---
app.get('/api/memory', (req, res) => {
  const clientEik = getEffectiveClientEik(req);
  if (clientEik && !requireClientAccess(req, res, clientEik)) return;
  const memoryData = db.getMemory(clientEik || null);
  const patterns = Object.entries(memoryData).map(([key, val]) => ({ key, ...val }));
  return res.json({ success: true, patterns });
});

// --- GET /api/smetkoplan ---
app.get('/api/smetkoplan', (req, res) => {
  try {
    const data = getLiveSmetkoplanData();
    if (req.user.role !== 'admin') {
      const allowed = db.getAssignedClientEiks(req.user.id, false);
      data.clients = data.clients.filter(c => allowed.includes(String(c.eik)));
    }
    return res.json({ success: true, ...data });
  } catch {
    return res.json({ success: false });
  }
});

// =====================================================
// ADAPTER SYSTEM — Unified Export & Adapter Registry API
// =====================================================

// --- GET /api/adapters — List all available export adapters ---
app.get('/api/adapters', (req, res) => {
  const all = adapterRegistry.getAllAdapters().map(a => adapterRegistry.getAdapterMeta(a));
  const categories = adapterRegistry.getCategories();
  res.json({ success: true, adapters: all, categories });
});

// --- GET /api/adapters/:id — Get adapter details + config fields ---
app.get('/api/adapters/:id', (req, res) => {
  const adapter = adapterRegistry.getAdapter(req.params.id);
  if (!adapter) {
    return res.status(404).json({ success: false, error: 'Адаптерът не е намерен: ' + req.params.id });
  }
  res.json({ success: true, adapter: adapterRegistry.getAdapterMeta(adapter) });
});

// --- GET /api/export/:adapterId — Unified export endpoint ---
app.get('/api/export/:adapterId', async (req, res, next) => {
  const adapterId = req.params.adapterId;

  // Skip known specific routes — they have their own dedicated handlers below
  const knownSpecificRoutes = ['declaration-1', 'declaration-6', 'gfo', 'nap-vat'];
  if (knownSpecificRoutes.includes(adapterId)) {
    return next('route');
  }

  const adapter = adapterRegistry.getAdapter(adapterId);
  if (!adapter) {
    return res.status(404).json({ success: false, error: 'Адаптерът не е намерен: ' + adapterId });
  }

  const clientEik = req.query.client_eik;
  if (!clientEik) {
    return res.json({ success: false, error: 'Липсва client_eik.' });
  }
  if (!requireClientAccess(req, res, clientEik)) return;

  // Validate config if adapter supports it
  if (typeof adapter.validateConfig === 'function') {
    const validation = adapter.validateConfig(req.query);
    if (!validation.valid) {
      return res.status(400).json({ success: false, error: validation.error });
    }
  }

  const history = db.getHistory(clientEik);
  const filtered = history.filter(h => (h.status === 'approved' || h.status === 'corrected') && h.type !== 'payment' && h.journal_status !== 'failed');

  const defaultCurrency = getClientCurrency(clientEik);
  const options = { clientEik, defaultCurrency, ...req.query };

  // Map saved integration settings to webhook adapter's expected field names
  if (adapterId === 'webhook') {
    const integrationSettings = db.getSettings('integration', clientEik, null);
    if (integrationSettings.webhook_url || integrationSettings.url) {
      options.webhook_url = options.webhook_url || integrationSettings.webhook_url || integrationSettings.url;
    }
    if (integrationSettings.webhook_auth_header || integrationSettings.auth_header) {
      options.webhook_headers = options.webhook_headers || JSON.stringify({ 'Authorization': integrationSettings.webhook_auth_header || integrationSettings.auth_header });
    }
    if (integrationSettings.webhook_secret) {
      options.webhook_secret = options.webhook_secret || integrationSettings.webhook_secret;
    }
  }

  const result = await Promise.resolve(adapter.export(filtered, options));

  // If webhook delivery failed, return error and don't mark as exported
  if (result.deliveryError) {
    return res.status(502).json({ success: false, error: result.deliveryError });
  }

  // FIX 5 (Argus): Don't mark as exported until response is successfully sent.
  // Use res.on('finish') to defer the workflow status update.
  // Only mark invoices that were actually included in the export (adapter may filter by period)
  const exportedContent = result.content || '';
  const invoiceIdsToExport = filtered.filter(row => {
    if (!row.invoice_id) return false;
    // If adapter filters (e.g., SAF-T by month), only mark invoices that appear in output
    if (result.exportedIds) return result.exportedIds.includes(row.invoice_id);
    return true;
  }).map(row => row.invoice_id);
  const exportAdapterId = adapterId;
  const exportUserId = req.user ? req.user.id : null;
  const exportUserEmail = req.user ? req.user.email : null;

  res.on('finish', () => {
    // Only mark as exported if the response was successful (2xx status code)
    if (res.statusCode >= 200 && res.statusCode < 300) {
      invoiceIdsToExport.forEach(id => {
        db.setWorkflowStatus(id, 'exported');
      });
      if (invoiceIdsToExport.length > 0) {
        db.updateClientActivity(clientEik);
      }
      db.logAudit('export_' + exportAdapterId, 'batch', clientEik, { count: invoiceIdsToExport.length, format: exportAdapterId, user_id: exportUserId, user_email: exportUserEmail });
    }
  });

  // Handle stream-based adapters (ZIP archives)
  if (result.stream) {
    res.setHeader('Content-Type', result.mimeType);
    res.setHeader('Content-Disposition', `attachment; filename="${(result.filename || '').replace(/["\\\r\n]/g, '_')}"`);
    result.stream.on('error', (err) => {
      console.error('[export/' + adapterId + '] Stream error:', err);
      if (!res.headersSent) {
        res.status(500).json({ success: false, error: 'Грешка при създаване на архив' });
      }
    });
    result.stream.pipe(res);
    return result.stream.finalize();
  }

  // Handle Buffer content (e.g. Windows-1251 encoded)
  if (Buffer.isBuffer(result.content)) {
    res.setHeader('Content-Type', result.mimeType);
    res.setHeader('Content-Disposition', `attachment; filename="${(result.filename || '').replace(/["\\\r\n]/g, '_')}"`);
    return res.send(result.content);
  }

  // Handle string content
  res.setHeader('Content-Type', result.mimeType);
  res.setHeader('Content-Disposition', `attachment; filename="${(result.filename || '').replace(/["\\\r\n]/g, '_')}"`);
  return res.send(result.content);
});






// --- processOneInvoice helper (extracted from batch-upload loop) ---
async function processOneInvoice(file, clientEik) {
  const { filename, savedFilename, savedFilePath, buffer, mimeType } = file;
  let extraction = null;
  let fixtureMode = false;

  if (FIXTURE_MODE === 'force') {
    extraction = loadFixture(filename);
    if (!extraction) throw new Error('No fixture for ' + filename);
    fixtureMode = true;
  } else if (FIXTURE_MODE === 'off') {
    extraction = await callClaudeVision(buffer, mimeType, CLAUDE_PROMPT);
  } else {
    try { extraction = await callClaudeVision(buffer, mimeType, CLAUDE_PROMPT); }
    catch (apiErr) {
      console.error('AI API error (batch):', apiErr.message);
      extraction = loadFixture(filename);
      if (!extraction) throw new Error('Грешка при AI обработка.');
      fixtureMode = true;
    }
  }

  const validation = validateExtraction(extraction, clientEik);
  if (validation.rejected) {
    return { rejected: true, rejection_reason: validation.rejectionReason };
  }

  const memoryData = db.getMemory(clientEik);
  let kontirovka = proposeKontirovka(extraction, memoryData, expenseTypeLookup, clientEik);

  // EU supplier detection & Art.117
  const euDetection = detectEUSupplier(extraction);
  let euInfo = null;
  if (euDetection.is_eu) {
    kontirovka = applyArt117Kontirovka(kontirovka, extraction);
    euInfo = euDetection;
  }

  const trust = buildTrustSignals(clientEik, extraction, kontirovka);
  const supplierRules = db.getRules(clientEik, extraction.supplier_eik);
  const fieldConfidence = calculateFieldConfidence(extraction, memoryData, kontirovka, clientEik, supplierRules);
  const anomalies = detectAnomalies(extraction, clientEik);

  // Add EU supplier anomaly/info
  if (euDetection.is_eu) {
    anomalies.unshift({
      type: 'eu_supplier',
      severity: 'info',
      message: '\u2139 EU доставчик (' + euDetection.country_name + ') — необходим протокол по чл.117 от ЗДДС'
    });
  }

  const duplicateCheck = db.findDuplicates(clientEik, extraction.supplier_eik, extraction.invoice_number, extraction.total_amount);
  const invoiceId = generateInvoiceId();

  const providerInfo = fixtureMode ? {} : ai.getProviderInfo();
  const pendingData = {
    extraction, kontirovka, clientEik, filename, validation, trust, fixtureMode,
    duplicates: duplicateCheck,
    fieldConfidence: fieldConfidence, anomalies: anomalies,
    savedFilename: savedFilename,
    euInfo: euInfo,
    ai_provider: providerInfo.provider || null,
    ai_model: providerInfo.model || null,
    workflow_status: 'pending_review',
    processedAt: new Date().toISOString(),
    _createdAt: Date.now()
  };
  evictOldInflightInvoices();
  inFlightInvoices.set(invoiceId, pendingData);
  db.savePendingInvoice(invoiceId, pendingData);
  db.updateClientActivity(clientEik);

  return {
    invoice_id: invoiceId,
    invoice_number: extraction.invoice_number,
    supplier_name: extraction.supplier_name,
    status: 'pending_review',
    extraction,
    validation: { passed: validation.passed, checks: validation.checks, arithmetic: validation.arithmetic },
    kontirovka, trust, field_confidence: fieldConfidence, anomalies: anomalies,
    duplicates: duplicateCheck, eu_info: euInfo, fixture_mode: fixtureMode,
    workflow_status: 'pending_review',
    document_url: '/api/invoice/' + invoiceId + '/document'
  };
}

// --- processBatchSync helper for small batches (≤10 files) ---
async function processBatchSync(files, clientEik) {
  const results = [];
  for (const file of files) {
    try {
      const result = await processOneInvoice(file, clientEik);
      results.push({ filename: file.filename, success: true, rejected: !!result.rejected, ...result });
    } catch (err) {
      results.push({ filename: file.filename, success: false, error: err.message });
      // Clean up temp file only for FAILED processing — successful files are
      // referenced by the pending invoice and must not be deleted
      try { if (file.savedFilePath) fs.unlinkSync(file.savedFilePath); } catch (e) { /* ignore */ }
    }
    // Small delay between API calls to avoid rate limiting
    if (FIXTURE_MODE !== 'force') await new Promise(r => setTimeout(r, 1000));
  }
  return results;
}

// --- POST /api/batch-upload ---
// Accepts multiple files + client_eik. Small batches (≤10) processed synchronously,
// larger batches (up to 500) processed asynchronously via job queue.
app.post('/api/batch-upload', (req, res) => {
  const uploadMultiple = multer({
    storage: multer.diskStorage({
      destination: function(req, file, cb) {
        cb(null, UPLOADS_DIR);
      },
      filename: function(req, file, cb) {
        const sanitized = path.basename(file.originalname).replace(/[^a-zA-Z0-9._-]/g, '_');
        cb(null, Date.now() + '_' + Math.random().toString(36).slice(2, 6) + '_' + sanitized);
      }
    }),
    limits: { fileSize: 15 * 1024 * 1024 },
    fileFilter: (req, file, cb) => {
      const ext = path.extname(file.originalname).toLowerCase();
      if (!['.pdf', '.jpg', '.jpeg', '.png'].includes(ext)) return cb(new Error('INVALID_FILE_TYPE'));
      cb(null, true);
    }
  }).array('files', 500);

  uploadMultiple(req, res, async (err) => {
    if (err) { console.error(err.message); return res.json({ success: false, error: 'Грешка при качване.' }); }
    if (!req.files || req.files.length === 0) return res.json({ success: false, error: 'Не са качени файлове.' });

    const clientEik = req.body.client_eik;
    if (!clientEik) return res.json({ success: false, error: 'Липсва client_eik.' });
    if (!requireClientAccess(req, res, clientEik)) return;

    let fileEntries;
    try {
      // Files are already saved to disk by multer diskStorage — read buffers on demand
      fileEntries = [];
      for (const file of req.files) {
        fileEntries.push({
          filename: file.originalname,
          savedFilename: file.filename,
          savedFilePath: file.path,
          buffer: fs.readFileSync(file.path),
          mimeType: getMimeType(file.originalname)
        });
      }

      // Create job
      const jobResult = db.createJob('batch_process', clientEik, req.files.length, req.user?.id);
      const jobId = Number(jobResult.lastInsertRowid);

      // For small batches (≤10), process synchronously for backward compat
      if (req.files.length <= 10) {
        try {
          const results = await processBatchSync(fileEntries, clientEik);
          const batchSummary = buildBatchSummary(results);
          const successCount = results.filter(r => r.success).length;
          const failCount = results.filter(r => !r.success).length;
          db.updateJobProgress(jobId, results.length, successCount, failCount);
          db.completeJob(jobId, results);
          db.logAudit('batch_upload', 'batch', clientEik, {
            client_eik: clientEik, file_count: req.files.length, success_count: successCount, fail_count: failCount,
            user_id: req.user ? req.user.id : null, user_email: req.user ? req.user.email : null
          });
          return res.json({ success: true, job_id: jobId, results, total: req.files.length, processed: results.length, summary: batchSummary, completed: true });
        } catch (e) {
          db.failJob(jobId, e.message);
          return res.json({ success: false, error: e.message });
        }
      }

      // For large batches, process asynchronously via job queue
      processBatch({
        jobId,
        files: fileEntries,
        clientEik,
        concurrency: 5,
        processOne: async (file, eik) => {
          return await processOneInvoice(file, eik);
        },
        db
      }).catch(err => {
        console.error('[batch] Job', jobId, 'failed:', err.message);
        db.failJob(jobId, err.message);
      });

      db.logAudit('batch_upload', 'batch', clientEik, {
        client_eik: clientEik, file_count: req.files.length, async: true,
        user_id: req.user ? req.user.id : null, user_email: req.user ? req.user.email : null
      });
      return res.json({ success: true, job_id: jobId, total: req.files.length, async: true });
    } catch (batchErr) {
      console.error('[batch-upload] Error:', batchErr.message);
      // Clean up any saved files
      if (fileEntries) {
        fileEntries.forEach(f => { try { fs.unlinkSync(f.savedFilePath); } catch(e) {} });
      }
      return res.json({ success: false, error: 'Грешка при обработка на файловете.' });
    }
  });
});

// --- GET /api/jobs/:id --- Get job status and progress
app.get('/api/jobs/:id', (req, res) => {
  try {
    const job = db.getJob(Number(req.params.id));
    if (!job) return res.status(404).json({ success: false, error: 'Задачата не е намерена.' });
    if (!requireClientAccess(req, res, job.client_eik)) return;
    const progress = job.total_items > 0 ? Math.round((job.processed_items / job.total_items) * 100) : 0;
    return res.json({
      success: true,
      job: {
        id: job.id,
        type: job.type,
        status: job.status,
        total_items: job.total_items,
        processed_items: job.processed_items,
        successful_items: job.successful_items,
        failed_items: job.failed_items,
        progress,
        error: job.error,
        created_at: job.created_at,
        updated_at: job.updated_at
      }
    });
  } catch (err) {
    console.error(err.message);
    return res.json({ success: false, error: 'Вътрешна грешка.' });
  }
});

// --- GET /api/jobs/:id/results --- Get detailed results for a completed job
app.get('/api/jobs/:id/results', (req, res) => {
  try {
    const job = db.getJob(Number(req.params.id));
    if (!job) return res.status(404).json({ success: false, error: 'Задачата не е намерена.' });
    if (!requireClientAccess(req, res, job.client_eik)) return;
    let results = [];
    try { results = JSON.parse(job.results_json || '[]'); } catch(e) {}
    return res.json({ success: true, job_id: job.id, status: job.status, results });
  } catch (err) {
    console.error(err.message);
    return res.json({ success: false, error: 'Вътрешна грешка.' });
  }
});

// --- GET /api/jobs --- List jobs for current client
app.get('/api/jobs', (req, res) => {
  try {
    const clientEik = getEffectiveClientEik(req);
    if (!clientEik) return res.json({ success: true, jobs: [] });
    if (!requireClientAccess(req, res, clientEik)) return;
    const jobs = db.getJobsByClient(clientEik, parseInt(req.query.limit) || 20);
    return res.json({ success: true, jobs: jobs.map(j => ({
      id: j.id, type: j.type, status: j.status,
      total_items: j.total_items, processed_items: j.processed_items,
      successful_items: j.successful_items, failed_items: j.failed_items,
      progress: j.total_items > 0 ? Math.round((j.processed_items / j.total_items) * 100) : 0,
      created_at: j.created_at, updated_at: j.updated_at
    })) });
  } catch (err) {
    console.error(err.message);
    return res.json({ success: false, error: 'Вътрешна грешка.' });
  }
});

// --- POST /api/batch-split ---
// Accepts a single PDF that contains multiple invoices.
// Sends the entire file to AI with a special prompt to extract ALL invoices as an array.
// Each extracted invoice goes through the normal validation+kontировka pipeline.
app.post('/api/batch-split', (req, res) => {
  upload.single('file')(req, res, async (err) => {
    if (err) {
      if (err.message === 'INVALID_FILE_TYPE') {
        return res.json({ success: false, error: 'Невалиден формат. Моля качете PDF, JPG или PNG.' });
      }
      if (err.code === 'LIMIT_FILE_SIZE') {
        return res.json({ success: false, error: 'Файлът е прекалено голям (макс. 10MB).' });
      }
      console.error(err.message); return res.json({ success: false, error: 'Вътрешна грешка на сървъра.' });
    }

    if (!req.file) {
      return res.json({ success: false, error: 'Не е качен файл.' });
    }

    const clientEik = req.body.client_eik;
    if (!clientEik || clientEik === '__none__') return res.json({ success: false, error: 'Липсва client_eik.' });
    if (!requireClientAccess(req, res, clientEik)) return;

    const filename = req.file.originalname;
    const fileBuffer = req.file.buffer;
    const mimeType = getMimeType(filename);

    // Save uploaded file to disk for document viewer
    const sanitizedName = path.basename(filename).replace(/[^a-zA-Z0-9._-]/g, '_');
    const savedFilename = Date.now() + '_' + sanitizedName;
    const savedFilePath = path.join(UPLOADS_DIR, savedFilename);

    try {
      fs.writeFileSync(savedFilePath, fileBuffer);
    } catch (writeErr) {
      console.error('File write error:', writeErr.message);
      return res.json({ success: false, error: 'Грешка при запис на файла.' });
    }

    // Special prompt for multi-invoice extraction
    const BATCH_SPLIT_PROMPT = `You are a Bulgarian accounting invoice processor. This PDF/image contains MULTIPLE invoices (фактури) scanned together.

TASK: Extract ALL invoices from this document. Each invoice is a separate document — detect page/visual boundaries.

Return a JSON ARRAY where each element is one invoice with these fields:
- supplier_name: string (name of the company issuing the invoice)
- supplier_eik: string (ЕИК/Булстат — 9 or 13 digits, or null if not found)
- buyer_name: string (name of the company receiving the invoice / получател)
- buyer_eik: string (9 or 13 digits, or null if not found)
- invoice_number: string (номер на фактурата)
- invoice_date: string (дата, format DD.MM.YYYY)
- document_type: string (one of: "фактура", "кредитно известие", "проформа", "дебитно известие", or other)
- tax_base: number (данъчна основа in BGN, or null if not found)
- vat_rate: number (ДДС percentage, usually 20, or null)
- vat_amount: number (ДДС сума in BGN, or null)
- total_amount: number (обща сума за плащане in BGN, or null)
- items: array of objects, each with: description (string), quantity (number), unit_price (number), total (number)
- line_items: array of objects — DETAILED per-line extraction. Each object has: description (string), quantity (number), unit_price (number), total (number), vat_rate (number)
- primary_expense_type: EXACTLY ONE of these keys: "tehnika", "stoki", "materiali", "konsumantivi", "uslugi", "goriva", "reklama", "drugi"
- has_mixed_types: boolean
- payment_method: string or null ("bank_transfer", "cash", "card", or null)
- currency: string or null ("BGN", "EUR", "USD", or null)
- is_credit_note: boolean

IMPORTANT:
- Return a JSON ARRAY, even if there is only 1 invoice (return an array with 1 element).
- Each element in the array is a complete invoice object.
- Return ONLY valid JSON. No markdown code fences. No explanation text.
- Use dot (.) as decimal separator in JSON numbers.
- For dates, use DD.MM.YYYY format.
- If you see only 1 invoice, return an array with 1 element.`;

    try {
      let extractions = null;

      if (FIXTURE_MODE === 'force') {
        // Try loading fixture — expect an array
        extractions = loadFixture(filename);
        if (!extractions) {
          return res.json({ success: false, error: `Не е намерен тестов файл за: ${filename}` });
        }
        // Wrap in array if fixture is a single object
        if (!Array.isArray(extractions)) extractions = [extractions];
      } else if (FIXTURE_MODE === 'off') {
        extractions = await callClaudeVision(fileBuffer, mimeType, BATCH_SPLIT_PROMPT);
        if (!Array.isArray(extractions)) extractions = [extractions];
      } else {
        // fallback mode
        try {
          extractions = await callClaudeVision(fileBuffer, mimeType, BATCH_SPLIT_PROMPT);
          if (!Array.isArray(extractions)) extractions = [extractions];
        } catch (apiError) {
          console.log(`[batch-split] AI API error: ${apiError.message}, falling back to fixture`);
          extractions = loadFixture(filename);
          if (!extractions) {
            return res.json({ success: false, error: `Грешка при AI API: ${apiError.message}` });
          }
          if (!Array.isArray(extractions)) extractions = [extractions];
        }
      }

      console.log(`[batch-split] Extracted ${extractions.length} invoice(s) from ${filename}`);

      // Process each extracted invoice through the normal pipeline
      const results = [];
      for (const extraction of extractions) {
        try {
          const validation = validateExtraction(extraction, clientEik);

          if (validation.rejected) {
            results.push({
              filename,
              success: true,
              rejected: true,
              rejection_gate: validation.rejectionGate,
              rejection_reason: validation.rejectionReason,
              extraction
            });
            continue;
          }

          const memoryData = db.getMemory(clientEik);
          let kontirovka = proposeKontirovka(extraction, memoryData, expenseTypeLookup, clientEik);

          // EU supplier detection & Art.117
          const euDetection = detectEUSupplier(extraction);
          let euInfo = null;
          if (euDetection.is_eu) {
            kontirovka = applyArt117Kontirovka(kontirovka, extraction);
            euInfo = euDetection;
          }

          const trust = buildTrustSignals(clientEik, extraction, kontirovka);
          const supplierRules = db.getRules(clientEik, extraction.supplier_eik);
          const fieldConfidence = calculateFieldConfidence(extraction, memoryData, kontirovka, clientEik, supplierRules);
          const anomalies = detectAnomalies(extraction, clientEik);

          if (euDetection.is_eu) {
            anomalies.unshift({
              type: 'eu_supplier',
              severity: 'info',
              message: '\u2139 EU доставчик (' + euDetection.country_name + ') — необходим протокол по чл.117 от ЗДДС'
            });
          }

          const duplicateCheck = db.findDuplicates(clientEik, extraction.supplier_eik, extraction.invoice_number, extraction.total_amount);
          const invoiceId = generateInvoiceId();

          const providerInfo = FIXTURE_MODE === 'force' ? {} : ai.getProviderInfo();
          const pendingData = {
            extraction, kontirovka, clientEik, filename, validation, trust,
            duplicates: duplicateCheck,
            fieldConfidence, anomalies,
            fixtureMode: FIXTURE_MODE === 'force',
            savedFilename,
            euInfo,
            ai_provider: providerInfo.provider || null,
            ai_model: providerInfo.model || null,
            workflow_status: 'pending_review',
            processedAt: new Date().toISOString(),
            _createdAt: Date.now()
          };
          evictOldInflightInvoices();
          inFlightInvoices.set(invoiceId, pendingData);
          db.savePendingInvoice(invoiceId, pendingData);
          db.updateClientActivity(clientEik);

          results.push({
            filename, success: true, rejected: false, invoice_id: invoiceId,
            extraction,
            validation: { passed: validation.passed, checks: validation.checks, arithmetic: validation.arithmetic },
            kontirovka, trust, field_confidence: fieldConfidence, anomalies,
            duplicates: duplicateCheck, eu_info: euInfo,
            fixture_mode: FIXTURE_MODE === 'force',
            workflow_status: 'pending_review',
            document_url: '/api/invoice/' + invoiceId + '/document'
          });
        } catch (innerErr) {
          console.error('[batch-split] Error processing extracted invoice:', innerErr.message);
          results.push({ filename, success: false, error: 'Грешка при обработка на фактура: ' + (extraction.invoice_number || 'неизвестна') });
        }
      }

      const batchSummary = buildBatchSummary(results);
      db.logAudit('batch_split', 'batch', clientEik, {
        client_eik: clientEik, source_file: filename, invoices_found: extractions.length, processed: results.length,
        user_id: req.user ? req.user.id : null, user_email: req.user ? req.user.email : null
      });
      res.json({
        success: true,
        results,
        total: extractions.length,
        processed: results.length,
        summary: batchSummary,
        source_file: filename,
        batch_split: true
      });

    } catch (error) {
      console.error('[batch-split] AI API error:', error.message);
      return res.json({ success: false, error: 'Грешка при AI обработка. Моля, опитайте отново.' });
    }
  });
});

// --- POST /api/email-ingest ---
// Accepts .eml file uploads, parses them with mailparser, extracts PDF/JPG/PNG attachments,
// and processes each attachment through the existing invoice pipeline.
app.post('/api/email-ingest', (req, res) => {
  const emailUpload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 25 * 1024 * 1024 }, // 25MB for .eml files (can contain multiple attachments)
    fileFilter: (req, file, cb) => {
      const ext = path.extname(file.originalname).toLowerCase();
      if (ext !== '.eml') return cb(new Error('INVALID_FILE_TYPE'));
      cb(null, true);
    }
  }).array('files', 20);

  emailUpload(req, res, async (err) => {
    if (err) {
      if (err.message === 'INVALID_FILE_TYPE') {
        return res.json({ success: false, error: 'Невалиден формат. Моля качете .eml файлове.' });
      }
      if (err.code === 'LIMIT_FILE_SIZE') {
        return res.json({ success: false, error: 'Файлът е прекалено голям (макс. 25MB).' });
      }
      console.error(err.message); return res.json({ success: false, error: 'Вътрешна грешка на сървъра.' });
    }

    if (!req.files || req.files.length === 0) {
      return res.json({ success: false, error: 'Не са качени .eml файлове.' });
    }

    const clientEik = req.body.client_eik;
    if (!clientEik) {
      return res.json({ success: false, error: 'Липсва client_eik.' });
    }
    if (!requireClientAccess(req, res, clientEik)) return;

    const allInvoicesCreated = [];
    const allInvoiceDetails = [];
    const allAttachmentResults = [];
    const allErrors = [];
    let emailsProcessed = 0;
    let lastEmailDetails = null;

    for (const emlFile of req.files) {
      try {
        // Parse .eml file
        const parsed = await simpleParser(emlFile.buffer);

        const fromAddress = parsed.from ? (parsed.from.text || parsed.from.value?.[0]?.address || '') : '';
        const subject = parsed.subject || '';
        const receivedDate = parsed.date ? parsed.date.toISOString() : new Date().toISOString();

        // Extract PDF/JPG/PNG attachments
        const allEmailAttachments = parsed.attachments || [];
        const validAttachments = allEmailAttachments.filter(att => {
          const attExt = getEmailAttachmentExtension(att);
          return ['.pdf', '.jpg', '.jpeg', '.png'].includes(attExt);
        });

        // Track email details for enhanced response
        lastEmailDetails = {
          from: fromAddress,
          subject: subject,
          date: receivedDate,
          attachments_total: allEmailAttachments.length,
          attachments_supported: validAttachments.length,
          attachments_processed: 0,
        };

        const emailInvoiceIds = [];

        for (const att of validAttachments) {
          try {
            const filename = getEmailAttachmentFilename(att);
            const fileBuffer = att.content;
            const mimeType = getMimeType(filename);
            let fixtureMode = false;
            let extraction = null;

            // Save uploaded file to disk for document viewer
            const sanitizedName = path.basename(filename).replace(/[^a-zA-Z0-9._-]/g, '_');
            const savedFilename = Date.now() + '_email_' + sanitizedName;
            const savedFilePath = path.join(UPLOADS_DIR, savedFilename);
            try {
              fs.writeFileSync(savedFilePath, fileBuffer);
            } catch (writeErr) {
              console.error('[email-ingest] Failed to save attachment to disk:', writeErr.message);
              allErrors.push({ email: subject, file: filename, error: 'Грешка при запис на файл: ' + writeErr.message });
              allAttachmentResults.push({ filename, status: 'error', error: 'Грешка при запис на файл' });
              continue;
            }

            if (FIXTURE_MODE === 'force') {
              extraction = loadFixture(filename);
              if (!extraction) {
                allErrors.push({ email: subject, file: filename, error: 'Не е намерен тестов файл' });
                allAttachmentResults.push({ filename, status: 'error', error: 'Не е намерен тестов файл' });
                continue;
              }
              fixtureMode = true;
            } else if (FIXTURE_MODE === 'off') {
              extraction = await callClaudeVision(fileBuffer, mimeType, CLAUDE_PROMPT);
            } else {
              try { extraction = await callClaudeVision(fileBuffer, mimeType, CLAUDE_PROMPT); }
              catch (apiErr) {
                console.error('AI API error (email-ingest):', apiErr.message);
                extraction = loadFixture(filename);
                if (!extraction) {
                  allErrors.push({ email: subject, file: filename, error: 'Грешка при AI обработка. Моля, опитайте отново.' });
                  allAttachmentResults.push({ filename, status: 'error', error: 'Грешка при AI обработка. Моля, опитайте отново.' });
                  continue;
                }
                fixtureMode = true;
              }
            }

            const validation = validateExtraction(extraction, clientEik);

            if (validation.rejected) {
              allErrors.push({ email: subject, file: filename, error: 'Rejected: ' + validation.rejectionReason });
              allAttachmentResults.push({ filename, status: 'rejected', error: validation.rejectionReason });
              continue;
            }

            const memoryData = db.getMemory(clientEik);
            let kontirovka = proposeKontirovka(extraction, memoryData, expenseTypeLookup, clientEik);

            const euDetection = detectEUSupplier(extraction);
            let euInfo = null;
            if (euDetection.is_eu) {
              kontirovka = applyArt117Kontirovka(kontirovka, extraction);
              euInfo = euDetection;
            }

            const trust = buildTrustSignals(clientEik, extraction, kontirovka);
            const supplierRules = db.getRules(clientEik, extraction.supplier_eik);
            const fieldConfidence = calculateFieldConfidence(extraction, memoryData, kontirovka, clientEik, supplierRules);
            const anomalies = detectAnomalies(extraction, clientEik);

            if (euDetection.is_eu) {
              anomalies.unshift({
                type: 'eu_supplier',
                severity: 'info',
                message: '\u2139 EU доставчик (' + euDetection.country_name + ') — необходим протокол по чл.117 от ЗДДС'
              });
            }

            const duplicateCheck = db.findDuplicates(clientEik, extraction.supplier_eik, extraction.invoice_number, extraction.total_amount);
            const invoiceId = generateInvoiceId();

            const emailProviderInfo = fixtureMode ? {} : ai.getProviderInfo();
            const pendingData = {
              extraction, kontirovka, clientEik, filename, validation, trust, fixtureMode,
              duplicates: duplicateCheck,
              fieldConfidence, anomalies,
              savedFilename,
              euInfo,
              ai_provider: emailProviderInfo.provider || null,
              ai_model: emailProviderInfo.model || null,
              workflow_status: 'pending_review',
              processedAt: new Date().toISOString(),
              _createdAt: Date.now()
            };
            evictOldInflightInvoices();
            inFlightInvoices.set(invoiceId, pendingData);
            db.savePendingInvoice(invoiceId, pendingData);

            emailInvoiceIds.push(invoiceId);
            allInvoicesCreated.push(invoiceId);

            // Build detailed invoice info for enhanced response
            const overallConfidence = fieldConfidence && fieldConfidence.overall_confidence
              ? fieldConfidence.overall_confidence
              : 0;
            const hasWarningAnomalies = Array.isArray(anomalies) &&
              anomalies.some(a => a.severity === 'warning' || a.severity === 'high' || a.severity === 'medium');
            const hasDuplicates = hasDuplicateMatch(duplicateCheck);
            const invoiceStatus = overallConfidence >= 85 && !hasWarningAnomalies && !hasDuplicates
              ? 'auto_approved'
              : 'needs_review';
            allInvoiceDetails.push({
              id: invoiceId,
              supplier: extraction.supplier_name || '',
              amount: extraction.total_amount || 0,
              invoice_number: extraction.invoice_number || '',
              status: invoiceStatus,
              confidence: overallConfidence,
            });

            // Track attachment result
            allAttachmentResults.push({
              filename,
              status: invoiceStatus,
              invoice_id: invoiceId,
              supplier: extraction.supplier_name || '',
              confidence: overallConfidence,
            });

            if (lastEmailDetails) lastEmailDetails.attachments_processed++;

            // Small delay between API calls to avoid rate limiting
            if (FIXTURE_MODE !== 'force') await new Promise(r => setTimeout(r, 1000));
          } catch (attErr) {
            console.error('Email attachment processing error:', attErr.message);
            allErrors.push({ email: subject, file: att.filename, error: 'Грешка при AI обработка. Моля, опитайте отново.' });
            allAttachmentResults.push({ filename: att.filename || 'unknown', status: 'error', error: 'Грешка при AI обработка. Моля, опитайте отново.' });
          }
        }

        // Log email ingestion
        db.insertEmailLog({
          client_eik: clientEik,
          from_address: fromAddress,
          subject: subject,
          received_date: receivedDate,
          attachment_count: validAttachments.length,
          invoices_created: JSON.stringify(emailInvoiceIds),
          status: emailInvoiceIds.length > 0 ? 'processed' : (validAttachments.length === 0 ? 'no_attachments' : 'failed'),
        });

        db.updateClientActivity(clientEik);
        emailsProcessed++;

        db.logAudit('email_ingest', 'email', emlFile.originalname, {
          client_eik: clientEik,
          from: fromAddress,
          subject: subject,
          attachments: validAttachments.length,
          invoices_created: emailInvoiceIds.length,
          user_id: req.user ? req.user.id : null,
          user_email: req.user ? req.user.email : null,
        });

      } catch (parseErr) {
        allErrors.push({ email: emlFile.originalname, error: 'Грешка при обработка: ' + parseErr.message });
      }
    }

    // Build summary from created invoices for Exception Command Center
    const emailResults = allInvoicesCreated.map(invId => {
      const invData = getInFlightInvoice(invId);
      if (!invData) return null;
      return {
        success: true,
        rejected: false,
        invoice_id: invId,
        filename: invData.filename || invData.savedFilename || '',
        document_url: '/api/invoice/' + invId + '/document',
        field_confidence: invData.fieldConfidence,
        anomalies: invData.anomalies,
        duplicates: invData.duplicates || (invData.trust && invData.trust.duplicate_detected ? { found: true } : null),
        eu_info: invData.euInfo,
        extraction: invData.extraction,
        kontirovka: invData.kontirovka,
        trust: invData.trust,
      };
    }).filter(Boolean);
    const emailSummary = buildBatchSummary(emailResults);

    res.json({
      success: true,
      emails_processed: emailsProcessed,
      invoices_created: allInvoicesCreated,
      invoice_details: allInvoiceDetails,
      attachment_results: allAttachmentResults,
      email_details: lastEmailDetails,
      errors: allErrors,
      summary: emailSummary,
      results: emailResults,
    });
  });
});

// --- GET /api/email-logs ---
app.get('/api/email-logs', (req, res) => {
  const clientEik = getEffectiveClientEik(req);
  if (clientEik && !requireClientAccess(req, res, clientEik)) return;
  const logs = db.getEmailLogs(clientEik);
  res.json({ success: true, logs });
});

// =======================================
// Email Account IMAP Polling
// =======================================

// Shared helper: process a raw .eml buffer through the existing invoice pipeline.
// Returns { invoiceIds: string[], errors: object[], emailDetails: object }
async function processEmailBuffer(emlBuffer, clientEik) {
  const parsed = await simpleParser(emlBuffer);
  const fromAddress = parsed.from ? (parsed.from.text || parsed.from.value?.[0]?.address || '') : '';
  const subject = parsed.subject || '';
  const receivedDate = parsed.date ? parsed.date.toISOString() : new Date().toISOString();

  const allEmailAttachments = parsed.attachments || [];
  const validAttachments = allEmailAttachments.filter(att => {
    const attExt = getEmailAttachmentExtension(att);
    return ['.pdf', '.jpg', '.jpeg', '.png'].includes(attExt);
  });

  const invoiceIds = [];
  const errors = [];

  for (const att of validAttachments) {
    try {
      const filename = getEmailAttachmentFilename(att);
      const fileBuffer = att.content;
      const mimeType = getMimeType(filename);
      let fixtureMode = false;
      let extraction = null;

      // Save uploaded file to disk for document viewer
      const sanitizedName = path.basename(filename).replace(/[^a-zA-Z0-9._-]/g, '_');
      const savedFilename = Date.now() + '_email_' + sanitizedName;
      const savedFilePath = path.join(UPLOADS_DIR, savedFilename);
      try {
        fs.writeFileSync(savedFilePath, fileBuffer);
      } catch (writeErr) {
        console.error('[email-poll] Failed to save attachment to disk:', writeErr.message);
        errors.push({ file: filename, error: 'Грешка при запис на файл: ' + writeErr.message });
        continue;
      }

      if (FIXTURE_MODE === 'force') {
        extraction = loadFixture(filename);
        if (!extraction) {
          errors.push({ file: filename, error: 'Не е намерен тестов файл' });
          continue;
        }
        fixtureMode = true;
      } else if (FIXTURE_MODE === 'off') {
        extraction = await callClaudeVision(fileBuffer, mimeType, CLAUDE_PROMPT);
      } else {
        try { extraction = await callClaudeVision(fileBuffer, mimeType, CLAUDE_PROMPT); }
        catch (apiErr) {
          console.error('[email-poll] AI API error:', apiErr.message);
          extraction = loadFixture(filename);
          if (!extraction) {
            errors.push({ file: filename, error: 'Грешка при AI обработка' });
            continue;
          }
          fixtureMode = true;
        }
      }

      const validation = validateExtraction(extraction, clientEik);
      if (validation.rejected) {
        errors.push({ file: filename, error: 'Rejected: ' + validation.rejectionReason });
        continue;
      }

      const memoryData = db.getMemory(clientEik);
      let kontirovka = proposeKontirovka(extraction, memoryData, expenseTypeLookup, clientEik);

      const euDetection = detectEUSupplier(extraction);
      let euInfo = null;
      if (euDetection.is_eu) {
        kontirovka = applyArt117Kontirovka(kontirovka, extraction);
        euInfo = euDetection;
      }

      const trust = buildTrustSignals(clientEik, extraction, kontirovka);
      const supplierRules = db.getRules(clientEik, extraction.supplier_eik);
      const fieldConfidence = calculateFieldConfidence(extraction, memoryData, kontirovka, clientEik, supplierRules);
      const anomalies = detectAnomalies(extraction, clientEik);

      if (euDetection.is_eu) {
        anomalies.unshift({
          type: 'eu_supplier',
          severity: 'info',
          message: 'EU \u0434\u043E\u0441\u0442\u0430\u0432\u0447\u0438\u043A (' + euDetection.country_name + ') \u2014 \u043D\u0435\u043E\u0431\u0445\u043E\u0434\u0438\u043C \u043F\u0440\u043E\u0442\u043E\u043A\u043E\u043B \u043F\u043E \u0447\u043B.117 \u043E\u0442 \u0417\u0414\u0414\u0421'
        });
      }

      const duplicateCheck = db.findDuplicates(clientEik, extraction.supplier_eik, extraction.invoice_number, extraction.total_amount);
      const invoiceId = generateInvoiceId();

      const emailProviderInfo = fixtureMode ? {} : ai.getProviderInfo();
      const pendingData = {
        extraction, kontirovka, clientEik, filename, validation, trust, fixtureMode,
        duplicates: duplicateCheck,
        fieldConfidence, anomalies,
        savedFilename,
        euInfo,
        ai_provider: emailProviderInfo.provider || null,
        ai_model: emailProviderInfo.model || null,
        workflow_status: 'pending_review',
        processedAt: new Date().toISOString(),
        _createdAt: Date.now()
      };
      evictOldInflightInvoices();
      inFlightInvoices.set(invoiceId, pendingData);
      db.savePendingInvoice(invoiceId, pendingData);

      invoiceIds.push(invoiceId);

      // Small delay between API calls to avoid rate limiting
      if (FIXTURE_MODE !== 'force') await new Promise(r => setTimeout(r, 1000));
    } catch (attErr) {
      console.error('[email-poll] Attachment processing error:', attErr.message);
      errors.push({ file: att.filename || 'unknown', error: attErr.message });
    }
  }

  // Log email ingestion
  db.insertEmailLog({
    client_eik: clientEik,
    from_address: fromAddress,
    subject: subject,
    received_date: receivedDate,
    attachment_count: validAttachments.length,
    invoices_created: JSON.stringify(invoiceIds),
    status: invoiceIds.length > 0 ? 'processed' : (validAttachments.length === 0 ? 'no_attachments' : 'failed'),
  });

  db.updateClientActivity(clientEik);

  db.logAudit('email_poll', 'email', subject || 'IMAP poll', {
    client_eik: clientEik,
    from: fromAddress,
    subject: subject,
    attachments: validAttachments.length,
    invoices_created: invoiceIds.length,
  });

  return {
    invoiceIds,
    errors,
    emailDetails: {
      from: fromAddress,
      subject,
      date: receivedDate,
      attachments_total: allEmailAttachments.length,
      attachments_supported: validAttachments.length,
      invoices_created: invoiceIds.length,
    },
  };
}

// IMAP poll: connect to one email account, fetch unseen messages, process them
async function pollEmailAccount(account) {
  const { ImapFlow } = require('imapflow');
  const client = new ImapFlow({
    host: account.imap_host,
    port: account.imap_port,
    secure: account.use_tls === 1,
    auth: { user: account.imap_user, pass: account.imap_password },
    logger: false, // suppress verbose IMAP logs
    connectionTimeout: 10000, // 10 second connection timeout
  });

  let lock = null;
  let connected = false;
  let processedCount = 0;
  try {
    await client.connect();
    connected = true;
    lock = await client.getMailboxLock(account.folder || 'INBOX');
    // Search for unseen messages
    const messages = client.fetch({ seen: false }, { envelope: true, source: true });
    for await (const msg of messages) {
      try {
        const emlBuffer = msg.source;
        const result = await processEmailBuffer(emlBuffer, account.client_eik);
        processedCount += result.invoiceIds.length;
        // FIX 6: Only mark as seen if at least one invoice was created successfully
        if (result.invoiceIds && result.invoiceIds.length > 0) {
          await client.messageFlagsAdd(msg.seq, ['\\Seen'], { uid: false });
        } else {
          console.warn('[email-poll] Message not marked seen (no invoices created):', msg.envelope?.subject);
        }
      } catch (msgErr) {
        console.error('[email-poll] Error processing message seq=' + msg.seq + ':', msgErr.message);
      }
    }
  } finally {
    if (lock) lock.release();
    if (connected) {
      try { await client.logout(); } catch (e) { /* ignore logout errors */ }
    }
  }
  db.updateLastPollTime(account.id);
  return processedCount;
}

// Poll all active email accounts
async function pollAllEmailAccounts() {
  const accounts = db.getAllActiveEmailAccounts();
  if (accounts.length === 0) return;
  console.log('[email-poll] Polling ' + accounts.length + ' active email account(s)...');
  for (const account of accounts) {
    try {
      const count = await pollEmailAccount(account);
      if (count > 0) {
        console.log('[email-poll] ' + account.email_address + ': processed ' + count + ' invoice(s)');
      }
    } catch (err) {
      console.error('[email-poll] Error polling ' + account.email_address + ':', err.message);
    }
  }
}

// Start background poller (every 5 minutes)
let emailPollInterval = null;
let emailPollInitialTimeout = null;
let emailPollInFlight = false;
function startEmailPoller() {
  if (emailPollInterval) return;
  // Initial poll after 30 seconds (let server fully start)
  emailPollInitialTimeout = setTimeout(() => {
    emailPollInitialTimeout = null;
    if (emailPollInFlight) return;
    emailPollInFlight = true;
    pollAllEmailAccounts().catch(err => console.error('[email-poll] Initial poll error:', err.message)).finally(() => { emailPollInFlight = false; });
  }, 30 * 1000);
  // Then every 5 minutes (with overlap guard)
  emailPollInterval = setInterval(() => {
    if (emailPollInFlight) { console.log('[email-poll] Skipping cycle — previous poll still running'); return; }
    emailPollInFlight = true;
    pollAllEmailAccounts().catch(err => console.error('[email-poll] Poll cycle error:', err.message)).finally(() => { emailPollInFlight = false; });
  }, 5 * 60 * 1000);
  console.log('[startup] Email IMAP poller started (interval: 5 minutes)');
}

function stopEmailPoller() {
  if (emailPollInitialTimeout) {
    clearTimeout(emailPollInitialTimeout);
    emailPollInitialTimeout = null;
  }
  if (emailPollInterval) {
    clearInterval(emailPollInterval);
    emailPollInterval = null;
  }
}

// --- CRUD: Email Accounts (admin only) ---

// GET /api/email-accounts?client_eik=X
app.get('/api/email-accounts', (req, res) => {
  if (!requireAdmin(req, res)) return;
  const clientEik = req.query.client_eik || null;
  const accounts = db.getEmailAccounts(clientEik);
  // Strip passwords from response
  const safe = accounts.map(a => ({ ...a, imap_password: '\u2022\u2022\u2022\u2022\u2022\u2022\u2022\u2022' }));
  res.json({ success: true, accounts: safe });
});

// POST /api/email-accounts
app.post('/api/email-accounts', (req, res) => {
  if (!requireAdmin(req, res)) return;
  const { client_eik, email_address, imap_host, imap_port, imap_user, imap_password, use_tls, folder, poll_interval_minutes } = req.body;
  if (!client_eik || !email_address || !imap_host || !imap_user || !imap_password) {
    return res.json({ success: false, error: '\u0417\u0430\u0434\u044A\u043B\u0436\u0438\u0442\u0435\u043B\u043D\u0438 \u043F\u043E\u043B\u0435\u0442\u0430: client_eik, email_address, imap_host, imap_user, imap_password' });
  }
  try {
    const id = db.addEmailAccount({
      client_eik, email_address, imap_host,
      imap_port: imap_port || 993,
      imap_user, imap_password,
      use_tls: use_tls != null ? use_tls : 1,
      folder: folder || 'INBOX',
      poll_interval_minutes: poll_interval_minutes || 15,
    });
    db.logAudit('email_account_created', 'email_account', String(id), {
      client_eik, email_address, imap_host,
      user_id: req.user ? req.user.id : null,
    });
    res.json({ success: true, id });
  } catch (err) {
    console.error(err.message); res.json({ success: false, error: 'Вътрешна грешка на сървъра.' });
  }
});

// PUT /api/email-accounts/:id
app.put('/api/email-accounts/:id', (req, res) => {
  if (!requireAdmin(req, res)) return;
  const id = Number(req.params.id);
  const existing = db.getEmailAccountById(id);
  if (!existing) return res.json({ success: false, error: '\u0410\u043A\u0430\u0443\u043D\u0442\u044A\u0442 \u043D\u0435 \u0435 \u043D\u0430\u043C\u0435\u0440\u0435\u043D.' });
  try {
    db.updateEmailAccount(id, req.body);
    db.logAudit('email_account_updated', 'email_account', String(id), {
      client_eik: existing.client_eik,
      email_address: existing.email_address,
      user_id: req.user ? req.user.id : null,
    });
    res.json({ success: true });
  } catch (err) {
    console.error(err.message); res.json({ success: false, error: 'Вътрешна грешка на сървъра.' });
  }
});

// DELETE /api/email-accounts/:id
app.delete('/api/email-accounts/:id', (req, res) => {
  if (!requireAdmin(req, res)) return;
  const id = Number(req.params.id);
  const existing = db.getEmailAccountById(id);
  if (!existing) return res.json({ success: false, error: '\u0410\u043A\u0430\u0443\u043D\u0442\u044A\u0442 \u043D\u0435 \u0435 \u043D\u0430\u043C\u0435\u0440\u0435\u043D.' });
  try {
    db.deleteEmailAccount(id);
    db.logAudit('email_account_deleted', 'email_account', String(id), {
      client_eik: existing.client_eik,
      email_address: existing.email_address,
      user_id: req.user ? req.user.id : null,
    });
    res.json({ success: true });
  } catch (err) {
    console.error(err.message); res.json({ success: false, error: 'Вътрешна грешка на сървъра.' });
  }
});

// POST /api/email-accounts/:id/poll \u2014 manual trigger
app.post('/api/email-accounts/:id/poll', async (req, res) => {
  if (!requireAdmin(req, res)) return;
  const id = Number(req.params.id);
  const account = db.getEmailAccountById(id);
  if (!account) return res.json({ success: false, error: '\u0410\u043A\u0430\u0443\u043D\u0442\u044A\u0442 \u043D\u0435 \u0435 \u043D\u0430\u043C\u0435\u0440\u0435\u043D.' });
  try {
    const count = await pollEmailAccount(account);
    res.json({ success: true, invoices_processed: count, message: '\u041E\u0431\u0440\u0430\u0431\u043E\u0442\u0435\u043D\u0438 ' + count + ' \u0444\u0430\u043A\u0442\u0443\u0440\u0438.' });
  } catch (err) {
    console.error('[email-poll] Error:', err);
    res.json({ success: false, error: 'Грешка при свързване с имейл сървъра.' });
  }
});

// POST /api/email-accounts/:id/test \u2014 test IMAP connection
app.post('/api/email-accounts/:id/test', async (req, res) => {
  if (!requireAdmin(req, res)) return;
  const id = Number(req.params.id);
  const account = db.getEmailAccountById(id);
  if (!account) return res.json({ success: false, error: '\u0410\u043A\u0430\u0443\u043D\u0442\u044A\u0442 \u043D\u0435 \u0435 \u043D\u0430\u043C\u0435\u0440\u0435\u043D.' });
  try {
    const { ImapFlow } = require('imapflow');
    const client = new ImapFlow({
      host: account.imap_host,
      port: account.imap_port,
      secure: account.use_tls === 1,
      auth: { user: account.imap_user, pass: account.imap_password },
      logger: false,
    });
    await client.connect();
    const lock = await client.getMailboxLock(account.folder || 'INBOX');
    const status = client.mailbox;
    lock.release();
    await client.logout();
    res.json({
      success: true,
      message: '\u0412\u0440\u044A\u0437\u043A\u0430\u0442\u0430 \u0435 \u0443\u0441\u043F\u0435\u0448\u043D\u0430!',
      mailbox: {
        name: status.name,
        messages: status.exists,
        unseen: status.unseen,
      },
    });
  } catch (err) {
    console.error('[email-test] Error:', err);
    res.json({ success: false, error: 'Грешка при свързване с имейл сървъра.' });
  }
});

// --- POST /api/bulk-approve ---
app.post('/api/bulk-approve', (req, res) => {
  const { invoice_ids } = req.body;
  if (!Array.isArray(invoice_ids) || invoice_ids.length === 0) {
    return res.json({ success: false, error: 'Няма избрани фактури.' });
  }

  const approved = [];
  const failed = [];
  const clientEiks = new Set();

  for (const invoiceId of invoice_ids) {
    const invoiceData = getInFlightInvoice(invoiceId);
    if (!invoiceData) {
      failed.push({ invoice_id: invoiceId, error: 'Не е намерен или вече е обработен' });
      continue;
    }
    if (invoiceData.clientEik && req.user.role !== 'admin') {
      const allowedEiks = db.getAssignedClientEiks(req.user.id, true);
      if (!allowedEiks.includes(String(invoiceData.clientEik))) {
        failed.push({ invoice_id: invoiceId, error: 'Нямате достъп до този клиент.' });
        continue;
      }
    }

    // Period-closed check: skip invoices whose accounting period is closed
    if (invoiceData.clientEik && invoiceData.extraction) {
      const invoicePeriod = deriveAccountingPeriod(invoiceData.extraction.invoice_date);
      if (db.isPeriodClosed(invoiceData.clientEik, invoicePeriod)) {
        failed.push({ invoice_id: invoiceId, error: 'Периодът е приключен.' });
        continue;
      }
    }

    const bulkResult = finalizeApprovedInvoice(invoiceId, invoiceData, req.user ? req.user.id : null);
    if (bulkResult && bulkResult.failed) {
      failed.push({ invoice_id: invoiceId, error: bulkResult.error || 'Journal write failed' });
      continue;
    }
    approved.push(invoiceId);
    if (bulkResult && bulkResult.journal_warning) {
      failed.push({ invoice_id: invoiceId, error: bulkResult.journal_warning });
    }
    if (invoiceData.clientEik) {
      clientEiks.add(invoiceData.clientEik);
    }
  }

  db.logAudit('bulk_approve', 'batch', 'batch', {
    count: approved.length,
    client_eik: clientEiks.size === 1 ? Array.from(clientEiks)[0] : null,
    client_eiks: Array.from(clientEiks),
    user_id: req.user ? req.user.id : null,
    user_email: req.user ? req.user.email : null,
  });

  const bulkResponse = { success: true, approved: approved.length, failed };
  if (failed.some(f => f.error && f.error.includes('журнал'))) {
    bulkResponse.journal_warning = 'Някои журнални записи не бяха създадени.';
  }
  res.json(bulkResponse);
});

// --- POST /api/bulk-approve-safe ---
// Finds all in-flight invoices for a client with confidence >= 85 and no warning anomalies, approves them
app.post('/api/bulk-approve-safe', (req, res) => {
  const { client_eik } = req.body;
  if (!client_eik) {
    return res.json({ success: false, error: 'Липсва client_eik.' });
  }
  if (!requireClientAccess(req, res, client_eik)) return;

  const safeInvoiceIds = [];

  for (const [invoiceId, invoiceData] of inFlightInvoices.entries()) {
    if (String(invoiceData.clientEik) !== String(client_eik)) continue;

    const overallConf = invoiceData.fieldConfidence && invoiceData.fieldConfidence.overall_confidence
      ? invoiceData.fieldConfidence.overall_confidence : 0;
    const hasWarningAnomalies = Array.isArray(invoiceData.anomalies) &&
      invoiceData.anomalies.some(a => a.severity === 'warning' || a.severity === 'high' || a.severity === 'medium');
    const hasDuplicates = hasDuplicateMatch(invoiceData.duplicates) ||
      Boolean(invoiceData.trust && invoiceData.trust.duplicate_detected);

    if (overallConf >= 85 && !hasWarningAnomalies && !hasDuplicates) {
      safeInvoiceIds.push(invoiceId);
    }
  }

  if (safeInvoiceIds.length === 0) {
    return res.json({ success: true, approved: 0, message: 'Няма безопасни фактури за одобрение.' });
  }

  const approved = [];
  const failed = [];

  for (const invoiceId of safeInvoiceIds) {
    const invoiceData = getInFlightInvoice(invoiceId);
    if (!invoiceData) {
      failed.push({ invoice_id: invoiceId, error: 'Не е намерен' });
      continue;
    }

    // Period-closed check: skip invoices whose accounting period is closed
    if (invoiceData.extraction) {
      const invoicePeriod = deriveAccountingPeriod(invoiceData.extraction.invoice_date);
      if (db.isPeriodClosed(client_eik, invoicePeriod)) {
        failed.push({ invoice_id: invoiceId, error: 'Периодът е приключен.' });
        continue;
      }
    }

    const safeResult = finalizeApprovedInvoice(invoiceId, invoiceData, req.user ? req.user.id : null);
    if (safeResult && safeResult.failed) {
      failed.push({ invoice_id: invoiceId, error: safeResult.error || 'Journal write failed' });
      continue;
    }
    approved.push(invoiceId);
    if (safeResult && safeResult.journal_warning) {
      failed.push({ invoice_id: invoiceId, error: safeResult.journal_warning });
    }
  }

  db.logAudit('bulk_approve_safe', 'batch', 'batch', {
    count: approved.length,
    client_eik: client_eik,
    user_id: req.user ? req.user.id : null,
    user_email: req.user ? req.user.email : null,
  });

  const safeResponse = {
    success: true,
    approved: approved.length,
    approved_ids: approved,
    failed,
    message: 'Одобрени ' + approved.length + ' от ' + safeInvoiceIds.length + ' безопасни фактури.'
  };
  if (failed.some(f => f.error && f.error.includes('журнал'))) {
    safeResponse.journal_warning = 'Някои журнални записи не бяха създадени.';
  }
  res.json(safeResponse);
});

// --- GET /api/invoices/by-status ---
app.get('/api/invoices/by-status', (req, res) => {
  const clientEik = req.query.client_eik;
  const status = req.query.status;

  if (!clientEik) {
    return res.json({ success: false, error: 'Липсва client_eik.' });
  }
  if (!requireClientAccess(req, res, clientEik)) return;

  const dbInvoices = db.getInvoicesByWorkflowStatus(clientEik, status || null);
  const inFlight = getInFlightInvoiceEntries(clientEik, status || null);
  const invoices = [...dbInvoices, ...inFlight].sort(sortInvoicesByMostRecent);
  res.json({ success: true, invoices, total: invoices.length });
});

// --- GET /api/invoices/workflow-counts ---
app.get('/api/invoices/workflow-counts', (req, res) => {
  const clientEik = getEffectiveClientEik(req);
  if (clientEik && !requireClientAccess(req, res, clientEik)) return;
  const direction = req.query.direction || null;
  const counts = mergeWorkflowCounts(
    db.getWorkflowStatusCounts(clientEik || null, direction),
    getInFlightWorkflowCounts(clientEik || null, direction)
  );
  res.json({ success: true, counts });
});

// --- POST /api/invoice/:id/advance-stage ---
// Multi-stage approval workflow: advance an invoice through draft→reviewed→approved→exported
app.post('/api/invoice/:id/advance-stage', (req, res) => {
  try {
    const invoiceId = req.params.id;
    const { stage } = req.body;

    if (!stage) {
      return res.json({ success: false, error: 'Липсва целеви етап (stage).' });
    }

    // 'exported' can only be set by actual export endpoints, not manual stage advance
    const validStages = ['reviewed', 'approved'];
    if (!validStages.includes(stage)) {
      return res.json({ success: false, error: 'Невалиден етап: ' + stage });
    }

    // Check if multi-stage workflow is enabled
    const approvalWorkflow = db.getSetting('company', 'approval_workflow', null, null) || 'single';
    if (approvalWorkflow !== 'multi') {
      return res.json({ success: false, error: 'Двустъпковото одобрение не е активирано.' });
    }

    // Get current invoice from DB
    const invoice = db.getInvoice(invoiceId);
    if (!invoice) {
      return res.status(404).json({ success: false, error: 'Фактурата не е намерена.' });
    }
    if (invoice.client_eik && !requireClientAccess(req, res, invoice.client_eik)) return;

    const currentWfStatus = invoice.workflow_status || 'pending_review';

    // Validate transition order: draft/pending_review→reviewed→approved→exported
    const stageOrder = { 'pending_review': 0, 'draft': 0, 'uploaded': 0, 'reviewed': 1, 'approved': 2, 'exported': 3 };
    const currentIdx = stageOrder[currentWfStatus] !== undefined ? stageOrder[currentWfStatus] : 0;
    const targetIdx = stageOrder[stage];

    if (targetIdx === undefined || targetIdx !== currentIdx + 1) {
      const stageLabels = { 'pending_review': 'Чернова', 'draft': 'Чернова', 'reviewed': 'Прегледана', 'approved': 'Одобрена', 'exported': 'Експортирана' };
      return res.json({
        success: false,
        error: 'Невалиден преход: от "' + (stageLabels[currentWfStatus] || currentWfStatus) + '" към "' + (stageLabels[stage] || stage) + '". Етапите не могат да се прескачат.'
      });
    }

    // RBAC: 'approved' stage requires admin or 'approver' permission
    if (stage === 'approved') {
      const user = req.user;
      if (!user || (user.role !== 'admin' && user.role !== 'approver')) {
        return res.json({ success: false, error: 'Нямате права за одобрение. Необходима е роля "admin" или "approver".' });
      }
    }

    const userId = req.user ? req.user.id : null;
    const userLabel = req.user ? (req.user.name || req.user.email) : null;

    // Perform the transition
    db.setWorkflowStatus(invoiceId, stage);
    // Log with actor info (overwrite the logWorkflowTransition from setWorkflowStatus that has no actor)
    // Actually, setWorkflowStatus already calls logWorkflowTransition but without actor.
    // We need to log the actor separately. Let's log another entry with actor info.
    // Better approach: update the last transition to include actor info.
    const d = db.getDB();
    const lastTransition = d.prepare(
      'SELECT id FROM workflow_transitions WHERE invoice_id = ? AND to_status = ? ORDER BY id DESC LIMIT 1'
    ).get(invoiceId, stage);
    if (lastTransition) {
      d.prepare('UPDATE workflow_transitions SET acted_by = ? WHERE id = ?').run(String(userId), lastTransition.id);
    }

    db.logAudit('advance_stage', 'invoice', invoiceId, {
      from_status: currentWfStatus,
      to_status: stage,
      user_id: userId,
      user_name: userLabel,
      client_eik: invoice.client_eik,
    });

    // Get updated invoice data
    const updatedInvoice = db.getInvoice(invoiceId);
    return res.json({
      success: true,
      workflow_status: updatedInvoice.workflow_status,
      stage_label: { 'reviewed': 'Прегледана', 'approved': 'Одобрена', 'exported': 'Експортирана' }[stage] || stage,
      advanced_by: userLabel,
    });
  } catch (err) {
    console.error('[advance-stage] Error:', err.message);
    return res.status(500).json({ success: false, error: 'Вътрешна грешка: ' + err.message });
  }
});

// --- GET /api/invoice/:id/approval-history ---
// Returns the workflow transition history for a specific invoice (for multi-stage audit trail)
app.get('/api/invoice/:id/approval-history', (req, res) => {
  try {
    const invoiceId = req.params.id;
    const invoice = db.getInvoice(invoiceId);
    if (!invoice) {
      return res.status(404).json({ success: false, error: 'Фактурата не е намерена.' });
    }
    if (invoice.client_eik && !requireClientAccess(req, res, invoice.client_eik)) return;

    const transitions = db.getWorkflowTransitionsForInvoice(invoiceId);
    return res.json({ success: true, transitions });
  } catch (err) {
    console.error('[approval-history] Error:', err.message);
    return res.status(500).json({ success: false, error: 'Вътрешна грешка.' });
  }
});

// --- GET /api/supplier-stats ---
app.get('/api/supplier-stats', (req, res) => {
  const clientEik = req.query.client_eik;
  const supplierEik = req.query.supplier_eik;

  if (!clientEik || !supplierEik) {
    return res.json({ success: false, error: 'Липсва client_eik или supplier_eik' });
  }
  if (!requireClientAccess(req, res, clientEik)) return;

  // Get all invoices for this client+supplier
  const history = db.getHistory(clientEik);
  const supplierInvoices = history.filter(h =>
    h.supplier_eik === supplierEik && (!h.type || h.type === 'invoice')
  );

  // Get memory patterns for this supplier
  const memory = db.getMemory(clientEik);
  const supplierPatterns = Object.entries(memory)
    .filter(([key, val]) => val.supplier_eik === supplierEik)
    .map(([key, val]) => val);

  // Compute stats
  const totalInvoices = supplierInvoices.length;
  const totalAmount = supplierInvoices.reduce((sum, inv) => sum + (inv.total_amount || 0), 0);
  const avgAmount = totalInvoices > 0 ? totalAmount / totalInvoices : 0;
  const approved = supplierInvoices.filter(i => i.status === 'approved').length;
  const corrected = supplierInvoices.filter(i => i.status === 'corrected').length;

  // Most common account
  const accountCounts = {};
  supplierInvoices.forEach(inv => {
    const acc = inv.debit_account;
    if (acc) accountCounts[acc] = (accountCounts[acc] || 0) + 1;
  });
  const mostCommonAccount = Object.entries(accountCounts).sort((a, b) => b[1] - a[1])[0];

  // Last invoice
  const lastInvoice = supplierInvoices.length > 0 ? supplierInvoices[supplierInvoices.length - 1] : null;

  // Supplier name from first available
  const supplierName = supplierInvoices[0]?.supplier_name || supplierPatterns[0]?.supplier_name || supplierEik;

  res.json({
    success: true,
    supplier_name: supplierName,
    supplier_eik: supplierEik,
    total_invoices: totalInvoices,
    total_amount: totalAmount,
    avg_amount: Math.round(avgAmount * 100) / 100,
    approved,
    corrected,
    most_common_account: mostCommonAccount ? { code: mostCommonAccount[0], count: mostCommonAccount[1] } : null,
    last_invoice: lastInvoice ? { date: lastInvoice.invoice_date, amount: lastInvoice.total_amount, number: lastInvoice.invoice_number } : null,
    learned_patterns: supplierPatterns.length
  });
});

// --- GET /api/supplier-history (Policy Brain) ---
app.get('/api/supplier-history', (req, res) => {
  const clientEik = req.query.client_eik;
  const supplierEik = req.query.supplier_eik;

  if (!clientEik || !supplierEik) {
    return res.json({ success: false, error: 'Липсва client_eik или supplier_eik' });
  }
  if (!requireClientAccess(req, res, clientEik)) return;

  // Get all invoices for this client+supplier
  const history = db.getHistory(clientEik);
  const supplierInvoices = history.filter(h =>
    h.supplier_eik === supplierEik && (!h.type || h.type === 'invoice')
  );

  // Get memory patterns for this supplier (current client)
  const memory = db.getMemory(clientEik);
  const supplierPatterns = Object.entries(memory)
    .filter(([key, val]) => val.supplier_eik === supplierEik)
    .map(([key, val]) => val);

  // Compute accounts_used breakdown
  const accountDetails = {};
  supplierInvoices.forEach(inv => {
    const acc = inv.debit_account;
    if (!acc) return;
    if (!accountDetails[acc]) {
      accountDetails[acc] = { account: acc, name: inv.debit_name || acc, count: 0, last_used: inv.processed_at || inv.invoice_date || '' };
    }
    accountDetails[acc].count++;
    const ts = inv.processed_at || inv.invoice_date || '';
    if (ts > accountDetails[acc].last_used) {
      accountDetails[acc].last_used = ts;
    }
  });
  const accountsUsed = Object.values(accountDetails).sort((a, b) => b.count - a.count);

  // Correction rate
  const totalInvoices = supplierInvoices.length;
  const corrections = supplierInvoices.filter(i => i.status === 'corrected').length;
  const correctionRate = totalInvoices > 0 ? Math.round((corrections / totalInvoices) * 100) / 100 : 0;

  // Supplier name from first available
  const supplierName = supplierInvoices[0]?.supplier_name || supplierPatterns[0]?.supplier_name || supplierEik;

  // Other clients: get ALL history (no client filter) for this supplier, grouped by client
  const allHistory = db.getHistory(null);
  const otherClientMap = {};
  allHistory.forEach(h => {
    if (h.supplier_eik !== supplierEik) return;
    if (!h.type || h.type === 'invoice') {
      if (h.client_eik === clientEik) return; // skip current client
      if (!otherClientMap[h.client_eik]) {
        // Look up client name
        const clientInfo = db.getClient(h.client_eik);
        otherClientMap[h.client_eik] = { client_eik: h.client_eik, client_name: clientInfo ? clientInfo.name : h.client_eik, accounts: {} };
      }
      const acc = h.debit_account;
      if (acc) {
        if (!otherClientMap[h.client_eik].accounts[acc]) {
          otherClientMap[h.client_eik].accounts[acc] = { account: acc, name: h.debit_name || acc, count: 0 };
        }
        otherClientMap[h.client_eik].accounts[acc].count++;
      }
    }
  });

  // Flatten other_clients: one entry per client+account pair, pick the most used account per client
  // RBAC: non-admins only see their own assigned clients
  const allowedOtherEiks = req.user.role === 'admin' ? null : new Set(db.getAssignedClientEiks(req.user.id, true));
  const otherClients = [];
  Object.values(otherClientMap).forEach(oc => {
    if (allowedOtherEiks && !allowedOtherEiks.has(String(oc.client_eik))) return;
    const accs = Object.values(oc.accounts).sort((a, b) => b.count - a.count);
    if (accs.length > 0) {
      otherClients.push({
        client_name: oc.client_name,
        client_eik: oc.client_eik,
        account: accs[0].account,
        account_name: accs[0].name,
        count: accs[0].count
      });
    }
  });

  // Active rules
  const activeRules = db.getRules(clientEik, supplierEik);

  // Memory pattern summary
  const memoryPattern = supplierPatterns.length > 0
    ? { times_used: supplierPatterns.reduce((s, p) => s + (p.times_used || 0), 0), times_corrected: supplierPatterns.reduce((s, p) => s + (p.times_corrected || 0), 0) }
    : { times_used: 0, times_corrected: 0 };

  res.json({
    success: true,
    supplier_name: supplierName,
    supplier_eik: supplierEik,
    total_invoices: totalInvoices,
    accounts_used: accountsUsed,
    correction_rate: correctionRate,
    corrections: corrections,
    other_clients: otherClients,
    active_rules: activeRules,
    memory_pattern: memoryPattern
  });
});

// --- GET /api/rules ---
app.get('/api/rules', (req, res) => {
  const clientEik = req.query.client_eik;
  const supplierEik = req.query.supplier_eik;

  if (!clientEik) {
    return res.json({ success: false, error: 'Липсва client_eik.' });
  }
  if (!requireClientAccess(req, res, clientEik)) return;

  let rules;
  if (supplierEik) {
    rules = db.getRules(clientEik, supplierEik);
  } else {
    rules = db.getAllRules(clientEik);
  }

  res.json({ success: true, rules });
});

// --- POST /api/rules ---
app.post('/api/rules', (req, res) => {
  const { client_eik, supplier_eik, supplier_name, rule_type, rule_value, rule_label } = req.body;

  if (!client_eik || !rule_type || !rule_value) {
    return res.json({ success: false, error: 'Липсват задължителни полета (client_eik, rule_type, rule_value).' });
  }
  if (!requireClientAccess(req, res, client_eik)) return;

  try {
    db.upsertRule(client_eik, supplier_eik, supplier_name, rule_type, rule_value, rule_label);
    db.logAudit('rule_created', 'supplier_rule', supplier_eik, {
      client_eik, supplier_eik, supplier_name, rule_type, rule_value, rule_label,
      user_id: req.user ? req.user.id : null, user_email: req.user ? req.user.email : null,
    });
    res.json({ success: true });
  } catch (err) {
    console.error(err.message); res.json({ success: false, error: 'Вътрешна грешка на сървъра.' });
  }
});

// --- DELETE /api/rules/:id ---
app.delete('/api/rules/:id', (req, res) => {
  const ruleId = parseInt(req.params.id, 10);
  if (isNaN(ruleId)) {
    return res.json({ success: false, error: 'Невалидно ID.' });
  }

  try {
    const existingRule = db.getRuleById(ruleId);
    if (existingRule && existingRule.client_eik && !requireClientAccess(req, res, existingRule.client_eik)) return;
    db.deleteRule(ruleId);
    db.logAudit('rule_deleted', 'supplier_rule', String(ruleId), existingRule ? {
      client_eik: existingRule.client_eik,
      supplier_eik: existingRule.supplier_eik,
      supplier_name: existingRule.supplier_name,
      rule_type: existingRule.rule_type,
      rule_value: existingRule.rule_value,
      rule_label: existingRule.rule_label,
      user_id: req.user ? req.user.id : null, user_email: req.user ? req.user.email : null,
    } : { user_id: req.user ? req.user.id : null, user_email: req.user ? req.user.email : null });
    res.json({ success: true });
  } catch (err) {
    console.error(err.message); res.json({ success: false, error: 'Вътрешна грешка на сървъра.' });
  }
});

// --- GET /api/invoice/:id/comments --- list comments (RBAC-scoped)
app.get('/api/invoice/:id/comments', (req, res) => {
  const invoiceId = req.params.id;
  const invoice = db.getInvoice(invoiceId);
  if (invoice && invoice.client_eik && !requireClientAccess(req, res, invoice.client_eik)) return;
  const inflight = getInFlightInvoice(invoiceId);
  if (inflight && inflight.clientEik && !requireClientAccess(req, res, inflight.clientEik)) return;
  try {
    const comments = db.getInvoiceComments(invoiceId);
    res.json({ success: true, comments });
  } catch (err) {
    console.error(err.message);
    res.json({ success: false, error: 'Грешка при зареждане на коментари.' });
  }
});

// --- POST /api/invoice/:id/comments --- add comment (RBAC-scoped)
app.post('/api/invoice/:id/comments', (req, res) => {
  const invoiceId = req.params.id;
  const { content } = req.body;
  if (!content || !content.trim()) {
    return res.json({ success: false, error: 'Съдържанието не може да бъде празно.' });
  }
  const invoice = db.getInvoice(invoiceId);
  if (invoice && invoice.client_eik && !requireClientAccess(req, res, invoice.client_eik)) return;
  const inflight = getInFlightInvoice(invoiceId);
  if (inflight && inflight.clientEik && !requireClientAccess(req, res, inflight.clientEik)) return;
  try {
    const userId = req.user ? req.user.id : null;
    const userEmail = req.user ? req.user.email : null;
    db.addInvoiceComment(invoiceId, userId, userEmail, content.trim());
    db.logAudit('comment_added', 'invoice', invoiceId, { user_id: userId, user_email: userEmail });
    const comments = db.getInvoiceComments(invoiceId);
    res.json({ success: true, comments });
  } catch (err) {
    console.error(err.message);
    res.json({ success: false, error: 'Грешка при добавяне на коментар.' });
  }
});

// --- DELETE /api/invoice/:id/comments/:commentId --- delete own comment
app.delete('/api/invoice/:id/comments/:commentId', (req, res) => {
  const invoiceId = req.params.id;
  const commentId = parseInt(req.params.commentId, 10);
  if (isNaN(commentId)) {
    return res.json({ success: false, error: 'Невалидно ID на коментар.' });
  }
  const invoice = db.getInvoice(invoiceId);
  if (invoice && invoice.client_eik && !requireClientAccess(req, res, invoice.client_eik)) return;
  try {
    const comment = db.getInvoiceComment(commentId);
    if (!comment) return res.json({ success: false, error: 'Коментарът не е намерен.' });
    if (req.user && req.user.role !== 'admin' && comment.user_id !== req.user.id) {
      return res.status(403).json({ success: false, error: 'Нямате право да изтриете този коментар.' });
    }
    db.deleteInvoiceComment(commentId);
    db.logAudit('comment_deleted', 'invoice', invoiceId, {
      comment_id: commentId, user_id: req.user ? req.user.id : null, user_email: req.user ? req.user.email : null
    });
    const comments = db.getInvoiceComments(invoiceId);
    res.json({ success: true, comments });
  } catch (err) {
    console.error(err.message);
    res.json({ success: false, error: 'Грешка при изтриване на коментар.' });
  }
});

// --- POST /api/bulk-export --- export selected invoices via adapter
app.post('/api/bulk-export', (req, res) => {
  const { invoice_ids, adapter_id } = req.body;
  if (!Array.isArray(invoice_ids) || invoice_ids.length === 0) {
    return res.json({ success: false, error: 'Няма избрани фактури.' });
  }
  const selectedAdapterId = adapter_id || 'csv-generic';
  const adapter = adapterRegistry.getAdapter(selectedAdapterId);
  if (!adapter) {
    return res.status(404).json({ success: false, error: 'Адаптерът не е намерен: ' + selectedAdapterId });
  }
  const clientEiks = new Set();
  const invoiceRows = [];
  for (const invoiceId of invoice_ids) {
    const inv = db.getInvoice(invoiceId);
    if (!inv) continue;
    if (inv.client_eik) {
      if (req.user.role !== 'admin') {
        const allowedEiks = db.getAssignedClientEiks(req.user.id, true);
        if (!allowedEiks.includes(String(inv.client_eik))) continue;
      }
      clientEiks.add(inv.client_eik);
    }
    invoiceRows.push(inv);
  }
  if (invoiceRows.length === 0) {
    return res.json({ success: false, error: 'Няма достъпни фактури за експорт.' });
  }
  try {
    const clientEik = clientEiks.size === 1 ? Array.from(clientEiks)[0] : '';
    const options = { clientEik };
    const result = adapter.export(invoiceRows, options);
    // FIX: Don't mark as exported until response is successfully sent
    const idsToMark = invoiceRows.filter(r => r.invoice_id).map(r => r.invoice_id);
    res.on('finish', () => {
      if (res.statusCode >= 200 && res.statusCode < 300) {
        for (const id of idsToMark) db.setWorkflowStatus(id, 'exported');
        db.logAudit('bulk_export', 'batch', 'batch', {
          count: idsToMark.length, adapter: selectedAdapterId,
          client_eiks: Array.from(clientEiks),
          user_id: req.user ? req.user.id : null, user_email: req.user ? req.user.email : null,
        });
      }
    });
    res.setHeader('Content-Type', result.contentType || 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="' + (result.filename || 'export.csv').replace(/["\\\r\n]/g, '_') + '"');
    res.send(result.content);
  } catch (err) {
    console.error('[bulk-export] Error:', err.message);
    res.json({ success: false, error: 'Грешка при експорт.' });
  }
});

// --- Helper: extract vat_rate from invoice row (from extraction_json or kontirovka_json) ---
function extractVatRate(inv) {
  try {
    if (inv.extraction_json) {
      const ext = JSON.parse(inv.extraction_json);
      if (ext.vat_rate != null) return Number(ext.vat_rate);
    }
  } catch (e) { /* ignore parse errors */ }
  try {
    if (inv.kontirovka_json) {
      const kon = JSON.parse(inv.kontirovka_json);
      if (kon.vat_line && kon.vat_line.vat_rate != null) return Number(kon.vat_line.vat_rate);
    }
  } catch (e) { /* ignore parse errors */ }
  // Default: if has VAT amount, assume 20%; if no VAT, assume 0%
  if (inv.vat_amount && Number(inv.vat_amount) > 0) return 20;
  return 0;
}

// --- Helper: check if invoice is EU/Art.117 from kontirovka_json ---
function extractEuInfo(inv) {
  try {
    if (inv.kontirovka_json) {
      const kon = JSON.parse(inv.kontirovka_json);
      return { is_eu: !!kon.is_eu_supplier, is_art117: !!kon.is_art117 };
    }
  } catch (e) { /* ignore */ }
  return { is_eu: false, is_art117: false };
}

// --- Helper: check if invoice is a credit note from kontirovka_json or extraction_json ---
function extractIsCreditNote(inv) {
  try {
    if (inv.kontirovka_json) {
      const kon = JSON.parse(inv.kontirovka_json);
      if (kon.is_credit_note === true) return true;
    }
  } catch (e) { /* ignore */ }
  try {
    if (inv.extraction_json) {
      const ext = JSON.parse(inv.extraction_json);
      if (ext.is_credit_note === true) return true;
      const docType = String(ext.document_type || '').toLowerCase();
      if (docType.includes('кредитно') || docType.includes('credit') || docType.includes('сторно')) return true;
    }
  } catch (e) { /* ignore */ }
  return false;
}

// --- Classify VAT rate into НАП cell category ---
function classifyVatRate(rate) {
  if (rate === 9) return '9';
  if (rate === 0 || rate === null) return '0';
  return '20'; // default 20%
}

// --- Check if a history invoice entry is a pro-forma (for VAT filtering) ---
function isProformaHistoryEntry(inv) {
  try {
    if (inv.extraction_json) {
      const ext = JSON.parse(inv.extraction_json);
      const docType = String(ext.document_type || '').toLowerCase();
      if (docType.includes('проформа') || docType.includes('proforma') || docType.includes('pro-forma')) return true;
    }
  } catch (e) { /* ignore */ }
  try {
    if (inv.kontirovka_json) {
      const kon = JSON.parse(inv.kontirovka_json);
      const konDocType = String(kon.document_type || '').toLowerCase();
      if (konDocType.includes('proforma') || konDocType.includes('проформа')) return true;
    }
  } catch (e) { /* ignore */ }
  return false;
}

// --- GET /api/vat-journal ---
function getVatJournalPayload(clientEik, month, options) {
  const history = db.getHistory(clientEik);
  // Filter out pro-forma invoices — they should NOT appear in VAT registers
  let allInvoices = history.filter(h => (!h.type || h.type === 'invoice') && (h.status === 'approved' || h.status === 'corrected') && !isProformaHistoryEntry(h));

  if (month) {
    allInvoices = allInvoices.filter(inv => {
      const parts = (inv.invoice_date || '').split('.');
      if (parts.length === 3) return (parts[2] + '-' + parts[1]) === month;
      return true;
    });
  }

  // Split into purchases and sales by direction
  const purchaseInvoices = allInvoices.filter(inv => (inv.direction || 'purchase') === 'purchase');
  const saleInvoices = allInvoices.filter(inv => inv.direction === 'sale');

  // Purchase journal entries — enrich with vat_rate, EU info, credit note sign
  const entries = purchaseInvoices.map((inv, i) => {
    const vatRate = extractVatRate(inv);
    const euInfo = extractEuInfo(inv);
    const isCN = extractIsCreditNote(inv);
    const sign = isCN ? -1 : 1;
    return {
      row_number: i + 1, invoice_number: inv.invoice_number, invoice_date: inv.invoice_date,
      supplier_name: inv.supplier_name, supplier_eik: inv.supplier_eik,
      tax_base: sign * (inv.tax_base || 0), vat_amount: sign * (inv.vat_amount || 0), total_amount: sign * (inv.total_amount || 0),
      debit_account: inv.debit_account, doc_type: isCN ? '03' : '01',
      vat_rate: vatRate, vat_category: classifyVatRate(vatRate),
      is_eu: euInfo.is_eu, is_art117: euInfo.is_art117,
      is_credit_note: isCN
    };
  });

  // Art.117 protocols — appear in BOTH purchase and sales journals
  let protocols = db.getProtocols(clientEik);
  if (month) {
    protocols = protocols.filter(p => {
      const parts = (p.date || '').split('.');
      if (parts.length === 3) return (parts[2] + '-' + parts[1]) === month;
      // Also try ISO date format
      if (p.date && p.date.length >= 7) return p.date.substring(0, 7) === month;
      return true;
    });
  }

  // Add Art.117 protocols to purchase journal
  const protocolPurchaseEntries = protocols.map((p, i) => ({
    row_number: entries.length + i + 1,
    invoice_number: p.protocol_number,
    invoice_date: p.date,
    supplier_name: p.supplier_name + ' (чл.117)',
    supplier_eik: p.supplier_vat,
    tax_base: p.tax_base || 0,
    vat_amount: p.vat_amount || 0,
    total_amount: p.total || 0,
    debit_account: '4532',
    doc_type: '09',
    is_protocol: true,
    vat_rate: 20, vat_category: '20',
    is_eu: true, is_art117: true
  }));

  const allPurchaseEntries = [...entries, ...protocolPurchaseEntries];

  // Sales journal entries — enrich with vat_rate, credit note sign
  const saleInvoiceEntries = saleInvoices.map((inv, i) => {
    const vatRate = extractVatRate(inv);
    const euInfo = extractEuInfo(inv);
    const isCN = extractIsCreditNote(inv);
    const sign = isCN ? -1 : 1;
    return {
      row_number: i + 1,
      invoice_number: inv.invoice_number,
      invoice_date: inv.invoice_date,
      supplier_name: inv.supplier_name,
      supplier_eik: inv.supplier_eik,
      tax_base: sign * (inv.tax_base || 0),
      vat_amount: sign * (inv.vat_amount || 0),
      total_amount: sign * (inv.total_amount || 0),
      credit_account: inv.debit_account,
      doc_type: isCN ? '03' : '01',
      is_sale: true,
      is_credit_note: isCN,
      vat_rate: vatRate, vat_category: classifyVatRate(vatRate),
      is_eu: euInfo.is_eu, is_art117: euInfo.is_art117
    };
  });

  const protocolSalesEntries = protocols.map((p, i) => ({
    row_number: saleInvoiceEntries.length + i + 1,
    invoice_number: p.protocol_number,
    invoice_date: p.date,
    supplier_name: p.supplier_name + ' (чл.117)',
    supplier_eik: p.supplier_vat,
    tax_base: p.tax_base || 0,
    vat_amount: p.vat_amount || 0,
    total_amount: p.total || 0,
    credit_account: '4532',
    doc_type: '09',
    is_protocol: true,
    vat_rate: 20, vat_category: '20',
    is_eu: true, is_art117: true
  }));

  const salesEntries = [...saleInvoiceEntries, ...protocolSalesEntries];

  // --- Totals by VAT rate category ---
  function sumByCategory(arr, category) {
    const filtered = arr.filter(e => e.vat_category === category && !e.is_protocol);
    return {
      tax_base: filtered.reduce((s, e) => s + e.tax_base, 0),
      vat_amount: filtered.reduce((s, e) => s + e.vat_amount, 0),
      count: filtered.length
    };
  }
  function sumProtocols(arr) {
    const filtered = arr.filter(e => e.is_protocol);
    return {
      tax_base: filtered.reduce((s, e) => s + e.tax_base, 0),
      vat_amount: filtered.reduce((s, e) => s + e.vat_amount, 0),
      count: filtered.length
    };
  }

  // Purchase totals by rate
  const purchase20 = sumByCategory(allPurchaseEntries, '20');
  const purchase9 = sumByCategory(allPurchaseEntries, '9');
  const purchase0 = sumByCategory(allPurchaseEntries, '0');
  const purchaseProtocols = sumProtocols(allPurchaseEntries);

  // Sale totals by rate
  const sale20 = sumByCategory(salesEntries, '20');
  const sale9 = sumByCategory(salesEntries, '9');
  const sale0 = sumByCategory(salesEntries, '0');
  const saleProtocols = sumProtocols(salesEntries);

  const purchaseTotals = {
    tax_base: allPurchaseEntries.reduce((s,e) => s + e.tax_base, 0),
    vat_amount: allPurchaseEntries.reduce((s,e) => s + e.vat_amount, 0),
    total_amount: allPurchaseEntries.reduce((s,e) => s + e.total_amount, 0),
    count: allPurchaseEntries.length
  };

  const salesTotals = {
    tax_base: salesEntries.reduce((s,e) => s + e.tax_base, 0),
    vat_amount: salesEntries.reduce((s,e) => s + e.vat_amount, 0),
    total_amount: salesEntries.reduce((s,e) => s + e.total_amount, 0),
    count: salesEntries.length
  };

  // --- Full НАП declaration cells ---
  // Sales cells
  const cell_01 = sale20.tax_base;                           // Дан. основа продажби 20%
  const cell_11 = sale20.vat_amount;                         // ДДС продажби 20%
  const cell_02 = sale9.tax_base;                            // Дан. основа продажби 9%
  const cell_12 = sale9.vat_amount;                          // ДДС продажби 9%
  const cell_03 = sale0.tax_base;                            // Дан. основа продажби 0%
  const cell_13 = 0;                                          // ДДС 0% = 0
  // EU/Art.117 cells
  const cell_14 = saleProtocols.tax_base;                    // Дан. основа ВОП и услуги от ЕС
  const cell_24 = saleProtocols.vat_amount;                  // Начислен ДДС по чл.117
  // Purchase cells
  const cell_31 = purchase20.tax_base;                       // Дан. основа покупки 20%
  const cell_41 = purchase20.vat_amount;                     // ДДС покупки 20%
  const cell_32 = purchase9.tax_base;                        // Дан. основа покупки 9%
  const cell_42 = purchase9.vat_amount;                      // ДДС покупки 9%
  const cell_30 = purchase0.tax_base;                        // Дан. основа без право на кредит
  const cell_34 = purchaseProtocols.tax_base;                // Дан. основа покупки чл.117
  const cell_44 = purchaseProtocols.vat_amount;              // ДДС покупки чл.117
  // Calculation cells
  const cell_50 = (cell_11 + cell_12 + cell_24) - (cell_41 + cell_42 + cell_44); // ДДС за внасяне/възстановяване
  const cell_60 = (options && typeof options.cell_60 === 'number') ? options.cell_60 : 0; // ДДС от предходен период (configurable)
  const cell_70 = cell_50 + cell_60;                          // Резултат
  // Refund cells (НАП cells 80/81/82)
  const cell_80 = cell_70 < 0 ? Math.abs(cell_70) : 0;       // ДДС за възстановяване
  const cell_81 = 0;                                           // ДДС за възстановяване по чл.92 (requires multi-period tracking)
  const cell_82 = 0;                                           // ДДС ефективно възстановен (requires manual input)

  const declaration = {
    // Sales
    cell_01, cell_11, cell_02, cell_12, cell_03, cell_13,
    // EU
    cell_14, cell_24,
    // Purchases
    cell_31, cell_41, cell_32, cell_42, cell_30, cell_34, cell_44,
    // Calculation
    cell_50, cell_60, cell_70,
    // Refund
    cell_80, cell_81, cell_82,
    // Rate breakdowns for UI
    purchase_by_rate: { r20: purchase20, r9: purchase9, r0: purchase0, protocols: purchaseProtocols },
    sales_by_rate: { r20: sale20, r9: sale9, r0: sale0, protocols: saleProtocols }
  };

  return {
    entries: allPurchaseEntries,
    totals: purchaseTotals,
    sales_entries: salesEntries,
    sales_totals: salesTotals,
    declaration: declaration,
    has_protocols: protocols.length > 0,
    has_sales: saleInvoices.length > 0,
    protocol_count: protocols.length,
    sales_invoice_count: saleInvoices.length,
    month: month || 'all'
  };
}

app.get('/api/vat-journal', (req, res) => {
  const clientEik = req.query.client_eik;
  const month = req.query.month; // 'YYYY-MM'
  if (!clientEik) return res.json({ success: false, error: 'Липсва client_eik' });
  if (!requireClientAccess(req, res, clientEik)) return;

  const vatOptions = {};
  if (req.query.cell_60 !== undefined) {
    vatOptions.cell_60 = parseFloat(req.query.cell_60) || 0;
  }
  const payload = getVatJournalPayload(clientEik, month, vatOptions);
  res.json({ success: true, ...payload });
});

app.get('/api/vat-journal-export', (req, res) => {
  const clientEik = req.query.client_eik;
  const month = req.query.month || '';
  if (!clientEik) {
    return res.json({ success: false, error: 'Липсва client_eik' });
  }
  if (!requireClientAccess(req, res, clientEik)) return;

  const payload = getVatJournalPayload(clientEik, month);
  const BOM = '\uFEFF';
  const header = '№;Фактура №;Дата;Доставчик;ЕИК;Дан. основа;ДДС;Общо';
  const formatCSV = (n) => Number(n || 0).toFixed(2).replace('.', ',');
  const rows = payload.entries.map(entry => [
    entry.row_number,
    entry.invoice_number || '',
    entry.invoice_date || '',
    entry.supplier_name || '',
    entry.supplier_eik || '',
    formatCSV(entry.tax_base),
    formatCSV(entry.vat_amount),
    formatCSV(entry.total_amount)
  ].join(';'));

  const totals = payload.totals;
  rows.push(['', '', '', '', 'ОБЩО:', formatCSV(totals.tax_base), formatCSV(totals.vat_amount), formatCSV(totals.total_amount)].join(';'));

  const csv = BOM + header + '\n' + rows.join('\n');
  const filename = `dds-dnevnik-${clientEik}-${month || 'all'}.csv`;

  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  return res.send(csv);
});


// This is a patch file - content will be injected into server.js
// НАП VAT Export endpoints

// --- GET /api/export/nap-vat --- НАП-compliant VAT journal ZIP export
// Generates POKUPKI.TXT, PRODAJBI.TXT, DEKLAR.TXT in Windows-1251 encoding
function isValidNapPartnerId(value) {
  const normalized = String(value || '').trim().toUpperCase();
  return /^\d{9}$/.test(normalized)
    || /^\d{13}$/.test(normalized)
    || /^[A-Z]{2}[A-Z0-9]{2,12}$/.test(normalized);
}

function collectNapWarnings(entries, label) {
  const warnings = [];

  entries.forEach(function(e, i) {
    var eikVal = String(e.supplier_eik || '');
    if (!isValidNapPartnerId(eikVal)) {
      warnings.push(label + ' ред ' + (i + 1) + ': невалиден идентификатор "' + eikVal + '" за ' + (e.supplier_name || 'неизвестен доставчик'));
    }
    if (!e.invoice_date || !/^\d{2}\.\d{2}\.\d{4}$/.test(e.invoice_date)) {
      warnings.push(label + ' ред ' + (i + 1) + ': невалидна дата "' + e.invoice_date + '" за фактура №' + (e.invoice_number || '?'));
    }
    if (typeof e.tax_base !== 'number' || e.tax_base < 0) {
      warnings.push(label + ' ред ' + (i + 1) + ': невалидна данъчна основа (' + e.tax_base + ') за фактура №' + (e.invoice_number || '?'));
    }
    if (typeof e.vat_amount !== 'number' || e.vat_amount < 0) {
      warnings.push(label + ' ред ' + (i + 1) + ': невалидна сума ДДС (' + e.vat_amount + ') за фактура №' + (e.invoice_number || '?'));
    }
  });

  return warnings;
}

function buildNapDeclaration(payload) {
  // If payload already has full declaration from getVatJournalPayload, use it
  if (payload.declaration) {
    return payload.declaration;
  }
  // Fallback for backward compatibility
  const purchaseTotals = payload.totals || {};
  const salesTotals = payload.sales_totals || {};
  const cell_11 = Number(salesTotals.vat_amount || 0);
  const cell_41 = Number(purchaseTotals.vat_amount || 0);
  const cell_50 = cell_11 - cell_41;
  return {
    cell_01: Number(salesTotals.tax_base || 0),
    cell_11: cell_11,
    cell_02: 0, cell_12: 0,
    cell_03: 0, cell_13: 0,
    cell_14: 0, cell_24: 0,
    cell_31: Number(purchaseTotals.tax_base || 0),
    cell_41: cell_41,
    cell_32: 0, cell_42: 0,
    cell_30: 0, cell_34: 0, cell_44: 0,
    cell_50: cell_50,
    cell_60: 0,
    cell_70: cell_50,
    cell_80: cell_50 < 0 ? Math.abs(cell_50) : 0,
    cell_81: 0,
    cell_82: 0,
  };
}

function buildNapLine(entry) {
  var fmtNap = function(n) { return Number(n || 0).toFixed(2); };
  var padInvNo = function(num) {
    var s = String(num || '').replace(/\s/g, '').slice(0, 10);
    return s.padStart(10, ' ');
  };

  return [
    String(entry.doc_type || '01'),
    padInvNo(entry.invoice_number),
    entry.invoice_date || '',
    String(entry.supplier_eik || ''),
    String(entry.supplier_name || ''),
    fmtNap(entry.tax_base),
    fmtNap(entry.vat_amount),
    '0.00',
    '0.00',
    '0.00',
    '0.00',
    '0.00'
  ].join(';');
}

app.get('/api/export/nap-vat', (req, res) => {
  const clientEik = req.query.client_eik;
  const napMonth = parseInt(req.query.month, 10);
  const napYear = parseInt(req.query.year, 10);

  if (!clientEik) {
    return res.status(400).json({ success: false, error: 'Липсва client_eik' });
  }
  if (!requireClientAccess(req, res, clientEik)) return;
  if (isNaN(napMonth) || isNaN(napYear) || !napMonth || napMonth < 1 || napMonth > 12 || !napYear || napYear < 2000) {
    return res.status(400).json({ success: false, error: 'Невалиден месец или година' });
  }

  const napMonthStr = String(napMonth).padStart(2, '0');
  const filterMonth = napYear + '-' + napMonthStr;
  const napExportOptions = {};
  if (req.query.cell_60 !== undefined) {
    napExportOptions.cell_60 = parseFloat(req.query.cell_60) || 0;
  }
  const napPayload = getVatJournalPayload(clientEik, filterMonth, napExportOptions);
  const napEntries = napPayload.entries;
  const napSalesEntries = napPayload.sales_entries;

  // Validation
  const napWarnings = [
    ...collectNapWarnings(napEntries, 'POKUPKI'),
    ...collectNapWarnings(napSalesEntries, 'PRODAJBI')
  ];

  if (napWarnings.length > 0 && req.query.validate_only === '1') {
    return res.json({
      success: false,
      warnings: napWarnings,
      entry_count: napEntries.length + napSalesEntries.length
    });
  }

  var fmtNap = function(n) { return Number(n || 0).toFixed(2); };
  var pokupkiLines = napEntries.map(buildNapLine);
  var prodajbiLines = napSalesEntries.map(buildNapLine);
  var declaration = buildNapDeclaration(napPayload);

  var deklarLines = [
    // Продажби (Sales)
    '01;' + fmtNap(declaration.cell_01),
    '11;' + fmtNap(declaration.cell_11),
    '02;' + fmtNap(declaration.cell_02),
    '12;' + fmtNap(declaration.cell_12),
    '03;' + fmtNap(declaration.cell_03),
    '13;' + fmtNap(declaration.cell_13),
    // ЕС / Чл.117
    '14;' + fmtNap(declaration.cell_14),
    '24;' + fmtNap(declaration.cell_24),
    // Покупки (Purchases)
    '31;' + fmtNap(declaration.cell_31),
    '41;' + fmtNap(declaration.cell_41),
    '32;' + fmtNap(declaration.cell_32),
    '42;' + fmtNap(declaration.cell_42),
    '30;' + fmtNap(declaration.cell_30),
    '34;' + fmtNap(declaration.cell_34),
    '44;' + fmtNap(declaration.cell_44),
    // Резултат
    '50;' + fmtNap(declaration.cell_50),
    '60;' + fmtNap(declaration.cell_60),
    '70;' + fmtNap(declaration.cell_70),
    // Възстановяване (Refund)
    '80;' + fmtNap(declaration.cell_80 || (declaration.cell_70 < 0 ? Math.abs(declaration.cell_70) : 0)),
    '81;' + fmtNap(declaration.cell_81 || 0),
    '82;' + fmtNap(declaration.cell_82 || 0)
  ];

  var pokupkiContent = iconv.encode(pokupkiLines.join('\r\n') + (pokupkiLines.length > 0 ? '\r\n' : ''), 'win1251');
  var prodajbiContent = iconv.encode(prodajbiLines.join('\r\n') + (prodajbiLines.length > 0 ? '\r\n' : ''), 'win1251');
  var deklarContent = iconv.encode(deklarLines.join('\r\n') + '\r\n', 'win1251');

  var zipFilename = 'VAT_' + napYear + napMonthStr + '_' + clientEik + '.zip';

  res.setHeader('Content-Type', 'application/zip');
  res.setHeader('Content-Disposition', 'attachment; filename="' + zipFilename + '"');

  var napArchive = archiver('zip', { zlib: { level: 9 } });
  napArchive.on('error', function(err) {
    console.error('[nap-vat] Archive error:', err);
    if (!res.headersSent) {
      res.status(500).json({ success: false, error: 'Грешка при създаване на архив' });
    }
  });

  napArchive.pipe(res);
  napArchive.append(pokupkiContent, { name: 'POKUPKI.TXT' });
  napArchive.append(prodajbiContent, { name: 'PRODAJBI.TXT' });
  napArchive.append(deklarContent, { name: 'DEKLAR.TXT' });
  napArchive.finalize();

  db.logAudit('export_nap_vat', 'vat_export', clientEik, {
    client_eik: clientEik,
    month: napMonth, year: napYear, entry_count: napEntries.length + napSalesEntries.length,
    total_tax_base: napPayload.totals.tax_base, total_vat: napPayload.totals.vat_amount,
    warnings_count: napWarnings.length,
    user_id: req.user ? req.user.id : null, user_email: req.user ? req.user.email : null,
  });
});

// --- GET /api/export/nap-vat/preview ---
app.get('/api/export/nap-vat/preview', (req, res) => {
  const clientEik = req.query.client_eik;
  const prevMonth = parseInt(req.query.month, 10);
  const prevYear = parseInt(req.query.year, 10);

  if (!clientEik) return res.json({ success: false, error: 'Липсва client_eik' });
  if (!requireClientAccess(req, res, clientEik)) return;
  if (!prevMonth || prevMonth < 1 || prevMonth > 12 || !prevYear || prevYear < 2000) {
    return res.json({ success: false, error: 'Невалиден месец или година' });
  }

  var prevMonthStr = String(prevMonth).padStart(2, '0');
  var prevFilterMonth = prevYear + '-' + prevMonthStr;
  var prevPayload = getVatJournalPayload(clientEik, prevFilterMonth);
  var prevEntries = prevPayload.entries;
  var prevSalesEntries = prevPayload.sales_entries;
  var prevWarnings = [
    ...collectNapWarnings(prevEntries, 'POKUPKI'),
    ...collectNapWarnings(prevSalesEntries, 'PRODAJBI')
  ];
  var prevDeclaration = buildNapDeclaration(prevPayload);

  res.json({
    success: true,
    entries: prevEntries.map(function(e) {
      return {
        doc_type: e.doc_type || '01', invoice_number: e.invoice_number,
        invoice_date: e.invoice_date, supplier_eik: e.supplier_eik,
        supplier_name: e.supplier_name, tax_base: e.tax_base,
        vat_amount: e.vat_amount
      };
    }),
    sales_entries: prevSalesEntries.map(function(e) {
      return {
        doc_type: e.doc_type || '01', invoice_number: e.invoice_number,
        invoice_date: e.invoice_date, supplier_eik: e.supplier_eik,
        supplier_name: e.supplier_name, tax_base: e.tax_base,
        vat_amount: e.vat_amount
      };
    }),
    totals: prevPayload.totals,
    sales_totals: prevPayload.sales_totals,
    declaration: {
      cell_01: prevDeclaration.cell_01, cell_11: prevDeclaration.cell_11,
      cell_02: prevDeclaration.cell_02 || 0, cell_12: prevDeclaration.cell_12 || 0,
      cell_03: prevDeclaration.cell_03 || 0, cell_13: prevDeclaration.cell_13 || 0,
      cell_14: prevDeclaration.cell_14 || 0, cell_24: prevDeclaration.cell_24 || 0,
      cell_31: prevDeclaration.cell_31, cell_41: prevDeclaration.cell_41,
      cell_32: prevDeclaration.cell_32 || 0, cell_42: prevDeclaration.cell_42 || 0,
      cell_30: prevDeclaration.cell_30 || 0,
      cell_34: prevDeclaration.cell_34 || 0, cell_44: prevDeclaration.cell_44 || 0,
      cell_50: prevDeclaration.cell_50, cell_60: prevDeclaration.cell_60 || 0,
      cell_70: prevDeclaration.cell_70 || prevDeclaration.cell_50,
      cell_80: prevDeclaration.cell_80 || 0, cell_81: prevDeclaration.cell_81 || 0,
      cell_82: prevDeclaration.cell_82 || 0,
      purchase_by_rate: prevDeclaration.purchase_by_rate || null,
      sales_by_rate: prevDeclaration.sales_by_rate || null
    },
    warnings: prevWarnings, month: prevMonth, year: prevYear
  });
});

// --- GET /api/vies-declaration --- VIES декларация за ЕС търговия
app.get('/api/vies-declaration', (req, res) => {
  const clientEik = req.query.client_eik;
  const period = req.query.period; // 'YYYY-MM'
  if (!clientEik) return res.json({ success: false, error: 'Липсва client_eik' });
  if (!requireClientAccess(req, res, clientEik)) return;

  var viesHistory = db.getHistory(clientEik);
  var viesInvoices = viesHistory.filter(function(h) { return (!h.type || h.type === 'invoice') && (h.status === 'approved' || h.status === 'corrected'); });

  if (period) {
    viesInvoices = viesInvoices.filter(function(inv) {
      var parts = (inv.invoice_date || '').split('.');
      if (parts.length === 3) return (parts[2] + '-' + parts[1]) === period;
      return true;
    });
  }

  // VIES declarations are ONLY for intra-Community SUPPLIES (продажби/доставки),
  // NOT acquisitions (покупки). Art.117 protocols represent acquisitions — exclude them.
  var euInvoices = viesInvoices.filter(function(inv) {
    var euInfo = extractEuInfo(inv);
    // Only include sales with EU flag; exclude Art.117 protocols (those are acquisitions)
    return (inv.direction === 'sale') && euInfo.is_eu && !euInfo.is_art117;
  });

  var viesPartnerMap = {};
  euInvoices.forEach(function(inv) {
    var key = inv.supplier_eik || 'UNKNOWN';
    if (!viesPartnerMap[key]) {
      viesPartnerMap[key] = { vat_number: inv.supplier_eik, name: inv.supplier_name, direction: inv.direction || 'sale', total_amount: 0, total_tax_base: 0, invoice_count: 0, transaction_type: 'услуги' };
    }
    viesPartnerMap[key].total_amount += (inv.total_amount || 0);
    viesPartnerMap[key].total_tax_base += (inv.tax_base || 0);
    viesPartnerMap[key].invoice_count += 1;
  });

  // Art.117 protocols are acquisitions — do NOT include in VIES declaration.
  // They belong in the regular VAT return (DEKLAR.TXT cells 14/24/34/44).

  var viesPartners = Object.values(viesPartnerMap).sort(function(a, b) { return b.total_amount - a.total_amount; });
  var totalEuAmount = viesPartners.reduce(function(s, p) { return s + p.total_amount; }, 0);
  var totalEuTaxBase = viesPartners.reduce(function(s, p) { return s + p.total_tax_base; }, 0);

  res.json({
    success: true,
    period: period || 'all',
    client_eik: clientEik,
    partners: viesPartners,
    totals: { partner_count: viesPartners.length, total_amount: totalEuAmount, total_tax_base: totalEuTaxBase }
  });
});


// --- GET /api/dashboard ---
app.get('/api/dashboard', (req, res) => {
  const d = db.getDB();
  const persistedWorkflowCounts = db.getWorkflowStatusCounts();
  const inFlightWorkflowCounts = getInFlightWorkflowCounts();
  const workflowCounts = mergeWorkflowCounts(persistedWorkflowCounts, inFlightWorkflowCounts);

  // --- Per-client summary ---
  let allClients = getRuntimeClients(false);
  if (req.user.role !== 'admin') {
    const allowed = db.getAssignedClientEiks(req.user.id, false);
    allClients = allClients.filter(c => allowed.includes(String(c.eik)));
  }
  const clientStats = allClients.map(client => {
    const history = db.getHistory(client.eik);
    const invoices = history.filter(h => (!h.type || h.type === 'invoice'));
    const approved = invoices.filter(i => i.status === 'approved').length;
    const corrected = invoices.filter(i => i.status === 'corrected').length;
    const memory = db.getMemory(client.eik);
    const suppliers = new Set(Object.values(memory).map(m => m.supplier_name));
    const clientWorkflowCounts = mergeWorkflowCounts(
      db.getWorkflowStatusCounts(client.eik),
      getInFlightWorkflowCounts(client.eik)
    );
    const clientRecord = db.getClient(client.eik);
    // Last activity
    const lastAudit = d.prepare(
      "SELECT created_at FROM audit_log WHERE entity_id LIKE ? OR details LIKE ? ORDER BY created_at DESC LIMIT 1"
    ).get('%' + client.eik + '%', '%' + client.eik + '%');
    return {
      name: client.name, eik: client.eik,
      total_invoices: invoices.length, approved, corrected,
      pending: clientWorkflowCounts.pending_review,
      learned_suppliers: suppliers.size,
      accuracy: invoices.length > 0 ? Math.round((approved / invoices.length) * 100) : 0,
      last_activity: clientRecord && clientRecord.last_activity ? clientRecord.last_activity : (lastAudit ? lastAudit.created_at : null)
    };
  });

  // --- RBAC: scope totals for non-admins ---
  const isAdmin = req.user.role === 'admin';
  const allowedEiks = !isAdmin ? db.getAssignedClientEiks(req.user.id, false) : null;

  // Build client_eik filter clause for SQL
  let eikFilter = '';
  let eikParams = {};
  if (!isAdmin && allowedEiks && allowedEiks.length > 0) {
    const placeholders = allowedEiks.map((_, i) => `@eik${i}`);
    eikFilter = ` AND client_eik IN (${placeholders.join(',')})`;
    allowedEiks.forEach((eik, i) => { eikParams[`eik${i}`] = eik; });
  } else if (!isAdmin) {
    eikFilter = " AND client_eik = '__none__'";
  }

  // --- Totals ---
  const totalInvoices = d.prepare(`SELECT COUNT(*) as count FROM invoices WHERE status IN ('approved','corrected')${eikFilter}`).get(eikParams).count;
  const totalApproved = d.prepare(`SELECT COUNT(*) as count FROM invoices WHERE status = 'approved'${eikFilter}`).get(eikParams).count;
  const totalCorrected = d.prepare(`SELECT COUNT(*) as count FROM invoices WHERE status = 'corrected'${eikFilter}`).get(eikParams).count;
  let totalPending;
  if (isAdmin) {
    totalPending = workflowCounts.pending_review;
  } else {
    const dbPending = d.prepare(`SELECT COUNT(*) as count FROM invoices WHERE workflow_status = 'pending_review'${eikFilter}`).get(eikParams).count;
    const inflightPending = getInFlightWorkflowCounts(null);
    let scopedInflight = 0;
    if (allowedEiks) {
      for (const [, inv] of inFlightInvoices) {
        if (inv.clientEik && allowedEiks.includes(String(inv.clientEik)) && (!inv._status || inv._status === 'pending')) scopedInflight++;
      }
    }
    totalPending = dbPending + scopedInflight;
  }
  const totals = { invoices: totalInvoices, approved: totalApproved, corrected: totalCorrected, pending: totalPending };

  // --- Monthly invoice counts (real data from DB) ---
  const monthlyRows = d.prepare(`
    SELECT strftime('%Y-%m', COALESCE(processed_at, created_at)) as month,
           COUNT(*) as count
    FROM invoices WHERE status IN ('approved','corrected')${eikFilter}
    GROUP BY month ORDER BY month
  `).all(eikParams);
  const monthlyData = monthlyRows.map(r => ({ month: r.month, count: r.count }));

  // --- Previous month count for trend arrow ---
  const now = new Date();
  const curMonth = now.toISOString().slice(0, 7);
  const prevDate = new Date(now.getFullYear(), now.getMonth() - 1, 1);
  const prevMonth = prevDate.toISOString().slice(0, 7);
  const curMonthCount = d.prepare(
    `SELECT COUNT(*) as count FROM invoices WHERE status IN ('approved','corrected') AND strftime('%Y-%m', COALESCE(processed_at, created_at)) = @month${eikFilter}`
  ).get({ month: curMonth, ...eikParams }).count;
  const prevMonthCount = d.prepare(
    `SELECT COUNT(*) as count FROM invoices WHERE status IN ('approved','corrected') AND strftime('%Y-%m', COALESCE(processed_at, created_at)) = @month${eikFilter}`
  ).get({ month: prevMonth, ...eikParams }).count;

  // --- Weekly accuracy rates (for AI learning curve) ---
  const weeklyRows = d.prepare(`
    SELECT strftime('%Y-W%W', COALESCE(processed_at, created_at)) as week,
           COUNT(*) as total,
           SUM(CASE WHEN status = 'approved' THEN 1 ELSE 0 END) as approved
    FROM invoices WHERE status IN ('approved','corrected')${eikFilter}
    GROUP BY week ORDER BY week
  `).all(eikParams);
  const weeklyAccuracy = weeklyRows.map(r => ({
    week: r.week,
    total: r.total,
    approved: r.approved,
    accuracy: r.total > 0 ? Math.round((r.approved / r.total) * 100) : 0
  }));

  // --- Status breakdown (for donut chart) ---
  const statusBreakdown = {
    approved: totalApproved,
    corrected: totalCorrected,
    pending: totalPending
  };

  // --- Recent audit entries (scoped + redacted for non-admins) ---
  let audit = db.getRecentAudit(10);
  if (!isAdmin && allowedEiks) {
    audit = audit.filter(entry => {
      try {
        const det = JSON.parse(entry.details || '{}');
        const entryEik = det.client_eik || (Array.isArray(det.client_eiks) ? det.client_eiks[0] : null);
        return entryEik && allowedEiks.includes(String(entryEik));
      } catch { return false; }
    }).map(entry => {
      try {
        const det = JSON.parse(entry.details || '{}');
        if (Array.isArray(det.client_eiks)) {
          det.client_eiks = det.client_eiks.filter(ek => allowedEiks.includes(String(ek)));
          return { ...entry, details: JSON.stringify(det) };
        }
        return entry;
      } catch { return entry; }
    });
  }

  // --- Accuracy ---
  const accuracy = totalInvoices > 0 ? Math.round((totalApproved / totalInvoices) * 100) : 0;

  // --- Email ingestion count (scoped for non-admins) ---
  let emailIngestionCount;
  if (isAdmin) {
    emailIngestionCount = db.getEmailIngestionCount();
  } else {
    emailIngestionCount = d.prepare(
      `SELECT COUNT(*) as count FROM email_ingestion_log WHERE client_eik IN (${allowedEiks && allowedEiks.length > 0 ? allowedEiks.map((_, i) => `@eik${i}`).join(',') : "'__none__'"})`
    ).get(eikParams).count;
  }

  // --- Anomaly summary: count pending invoices with anomalies ---
  let anomalyCount = 0;
  let anomalyHighCount = 0;
  try {
    const pendingWithAnomalies = d.prepare(
      `SELECT anomalies_json FROM pending_invoices WHERE workflow_status = 'pending_review' AND anomalies_json IS NOT NULL AND anomalies_json != '[]'${eikFilter}`
    ).all(eikParams);
    for (const row of pendingWithAnomalies) {
      try {
        const parsed = JSON.parse(row.anomalies_json);
        if (Array.isArray(parsed) && parsed.length > 0) {
          anomalyCount++;
          if (parsed.some(a => a.severity === 'high')) anomalyHighCount++;
        }
      } catch { /* ignore */ }
    }
  } catch { /* table may not have rows */ }

  res.json({
    success: true,
    clients: clientStats,
    totals,
    accuracy,
    email_ingestion_count: emailIngestionCount,
    trend: { current_month: curMonthCount, prev_month: prevMonthCount },
    monthly: monthlyData,
    weekly_accuracy: weeklyAccuracy,
    status_breakdown: statusBreakdown,
    anomaly_summary: { total: anomalyCount, high: anomalyHighCount },
    audit
  });
});

// --- GET /api/alerts --- Smart Alerts / Notifications
function daysUntilVATDeadline(now) {
  // VAT deadline is 14th of next month. If we're past the 14th this month, target next month's 14th.
  const thisMonth14 = new Date(now.getFullYear(), now.getMonth(), 14);
  if (now <= thisMonth14) {
    return Math.ceil((thisMonth14 - now) / (1000 * 60 * 60 * 24));
  }
  const nextMonth14 = new Date(now.getFullYear(), now.getMonth() + 1, 14);
  return Math.ceil((nextMonth14 - now) / (1000 * 60 * 60 * 24));
}

function generateAlerts(clientEik) {
  const alerts = [];
  const now = new Date();
  const currentMonth = now.getMonth() + 1;
  const currentYear = now.getFullYear();

  // 1. Pending invoices
  const pending = db.getPendingInvoices(clientEik);
  if (pending && pending.length > 0) {
    alerts.push({
      id: 'pending_invoices',
      type: 'pending_invoices',
      severity: pending.length > 10 ? 'high' : 'medium',
      message: pending.length + ' \u0444\u0430\u043A\u0442\u0443\u0440\u0438 \u0447\u0430\u043A\u0430\u0442 \u043E\u0434\u043E\u0431\u0440\u0435\u043D\u0438\u0435',
      count: pending.length,
      action: 'invoices',
      icon: 'pending'
    });
  }

  // 2. VAT deadline (14th of next month)
  const daysToDeadline = daysUntilVATDeadline(now);
  if (daysToDeadline <= 7 && daysToDeadline >= 0) {
    const deadlineDate = new Date(now.getFullYear(), now.getMonth() + 1, 14);
    const deadlineStr = deadlineDate.getDate() + '.' + (deadlineDate.getMonth() + 1) + '.' + deadlineDate.getFullYear();
    alerts.push({
      id: 'vat_deadline',
      type: 'vat_deadline',
      severity: daysToDeadline <= 3 ? 'high' : 'medium',
      message: '\u0414\u0414\u0421 \u043A\u0440\u0430\u0435\u043D \u0441\u0440\u043E\u043A: ' + daysToDeadline + ' \u0434\u043D\u0438 (' + deadlineStr + ')',
      deadline_days: daysToDeadline,
      action: 'vat',
      icon: 'deadline'
    });
  }

  // 3. Unclosed previous period
  const prevMonth = currentMonth === 1 ? 12 : currentMonth - 1;
  const prevYear = currentMonth === 1 ? currentYear - 1 : currentYear;
  const prevPeriod = prevYear + '-' + String(prevMonth).padStart(2, '0');
  const prevPeriodData = db.getAccountingPeriod(clientEik, prevPeriod);
  if (!prevPeriodData || prevPeriodData.status !== 'closed') {
    alerts.push({
      id: 'unclosed_period_' + prevPeriod,
      type: 'unclosed_period',
      severity: 'medium',
      message: '\u041F\u0435\u0440\u0438\u043E\u0434 ' + prevPeriod + ' \u043D\u0435 \u0435 \u043F\u0440\u0438\u043A\u043B\u044E\u0447\u0435\u043D',
      period: prevPeriod,
      action: 'settings',
      icon: 'period'
    });
  }

  // 4. No payroll for current month
  const currentPeriod = currentYear + '-' + String(currentMonth).padStart(2, '0');
  const payroll = db.getPayroll(clientEik, currentPeriod);
  if (!payroll || payroll.length === 0) {
    alerts.push({
      id: 'missing_payroll_' + currentPeriod,
      type: 'missing_payroll',
      severity: 'low',
      message: '\u041D\u044F\u043C\u0430 \u0432\u0435\u0434\u043E\u043C\u043E\u0441\u0442 \u0437\u0430 ' + currentPeriod,
      period: currentPeriod,
      action: 'payroll',
      icon: 'payroll'
    });
  }

  // 5. Invoices with anomalies (recent pending invoices with anomaly flags)
  if (pending && pending.length > 0) {
    let anomalyCount = 0;
    for (const inv of pending) {
      // getPendingInvoices() deserializes anomalies_json into inv.anomalies
      const anomalyData = inv.anomalies || inv.anomalies_json;
      if (anomalyData) {
        try {
          const anomalies = typeof anomalyData === 'string' ? JSON.parse(anomalyData) : anomalyData;
          if (Array.isArray(anomalies) && anomalies.length > 0) {
            anomalyCount++;
          }
        } catch (e) { /* ignore parse errors */ }
      }
    }
    if (anomalyCount > 0) {
      alerts.push({
        id: 'invoices_with_anomalies',
        type: 'invoices_with_anomalies',
        severity: anomalyCount > 5 ? 'high' : 'medium',
        message: anomalyCount + ' \u0444\u0430\u043A\u0442\u0443\u0440\u0438 \u0441 \u043E\u0442\u043A\u043B\u043E\u043D\u0435\u043D\u0438\u044F (\u0430\u043D\u043E\u043C\u0430\u043B\u0438\u0438)',
        count: anomalyCount,
        action: 'invoices',
        icon: 'anomaly'
      });
    }
  }

  // Sort by severity (high > medium > low)
  const severityOrder = { high: 1, medium: 2, low: 3 };
  alerts.sort((a, b) => (severityOrder[a.severity] || 3) - (severityOrder[b.severity] || 3));

  return alerts;
}

app.get('/api/alerts', (req, res) => {
  const clientEik = getEffectiveClientEik(req);
  if (!clientEik) {
    return res.json({ success: true, alerts: [], count: 0 });
  }
  if (!requireClientAccess(req, res, clientEik)) return;

  try {
    const alerts = generateAlerts(clientEik);
    res.json({ success: true, alerts, count: alerts.length });
  } catch (err) {
    console.error('[alerts]', err);
    res.status(500).json({ success: false, error: '\u0413\u0440\u0435\u0448\u043A\u0430 \u043F\u0440\u0438 \u0433\u0435\u043D\u0435\u0440\u0438\u0440\u0430\u043D\u0435 \u043D\u0430 \u0438\u0437\u0432\u0435\u0441\u0442\u0438\u044F' });
  }
});

// --- GET /api/correction-insights ---
app.get('/api/correction-insights', (req, res) => {
  const clientEik = getEffectiveClientEik(req);
  if (clientEik && !requireClientAccess(req, res, clientEik)) return;

  const d = db.getDB();

  // Build client_eik filter
  let eikFilter = '';
  let eikParams = {};
  if (clientEik && clientEik !== '__none__') {
    eikFilter = ' AND client_eik = @client_eik';
    eikParams.client_eik = clientEik;
  } else if (clientEik === '__none__') {
    eikFilter = " AND client_eik = '__none__'";
  }

  // --- Accuracy trend by month ---
  const accuracyRows = d.prepare(`
    SELECT strftime('%Y-%m', COALESCE(invoice_date, created_at)) as month,
           COUNT(*) as total,
           SUM(CASE WHEN status = 'approved' THEN 1 ELSE 0 END) as correct_first_try
    FROM invoices
    WHERE status IN ('approved', 'corrected')${eikFilter}
    GROUP BY month
    ORDER BY month
  `).all(eikParams);

  const accuracy_trend = accuracyRows.map(r => ({
    month: r.month,
    total: r.total,
    correct_first_try: r.correct_first_try,
    accuracy: r.total > 0 ? Math.round((r.correct_first_try / r.total) * 1000) / 10 : 0
  }));

  // --- Top corrected suppliers ---
  const topCorrectedRows = d.prepare(`
    SELECT supplier_name,
           COUNT(*) as corrections,
           MAX(COALESCE(processed_at, created_at)) as last_correction
    FROM invoices
    WHERE status = 'corrected' AND supplier_name IS NOT NULL${eikFilter}
    GROUP BY supplier_name
    ORDER BY corrections DESC
    LIMIT 10
  `).all(eikParams);

  const top_corrected_suppliers = topCorrectedRows.map(r => ({
    supplier_name: r.supplier_name,
    corrections: r.corrections,
    last_correction: r.last_correction ? r.last_correction.split('T')[0] : null
  }));

  // --- Memory stats ---
  let memoryFilter = '';
  let memoryParams = {};
  if (clientEik && clientEik !== '__none__') {
    memoryFilter = ' WHERE memory_key LIKE @prefix || \'_%\'';
    memoryParams.prefix = clientEik;
  } else if (clientEik === '__none__') {
    memoryFilter = " WHERE memory_key LIKE '__none__%'";
  }

  const totalPatterns = d.prepare(`SELECT COUNT(*) as count FROM memory_patterns${memoryFilter}`).get(memoryParams).count;
  const uniqueSuppliers = d.prepare(`SELECT COUNT(DISTINCT supplier_name) as count FROM memory_patterns${memoryFilter}`).get(memoryParams).count;

  // Learned this month: patterns with last_used in current month
  const curMonth = new Date().toISOString().slice(0, 7);
  let learnedThisMonthFilter = memoryFilter
    ? memoryFilter + ' AND last_used LIKE @cur_month || \'%\''
    : ' WHERE last_used LIKE @cur_month || \'%\'';
  const learnedThisMonth = d.prepare(`SELECT COUNT(*) as count FROM memory_patterns${learnedThisMonthFilter}`).get({ ...memoryParams, cur_month: curMonth }).count;

  const memory_stats = {
    total_patterns: totalPatterns,
    unique_suppliers: uniqueSuppliers,
    learned_this_month: learnedThisMonth
  };

  // --- Totals ---
  const totalInvoices = d.prepare(`SELECT COUNT(*) as count FROM invoices WHERE status IN ('approved','corrected')${eikFilter}`).get(eikParams).count;
  const totalCorrections = d.prepare(`SELECT COUNT(*) as count FROM invoices WHERE status = 'corrected'${eikFilter}`).get(eikParams).count;
  const overallAccuracy = totalInvoices > 0 ? Math.round(((totalInvoices - totalCorrections) / totalInvoices) * 1000) / 10 : 0;

  res.json({
    success: true,
    accuracy_trend,
    top_corrected_suppliers,
    memory_stats,
    total_invoices: totalInvoices,
    total_corrections: totalCorrections,
    overall_accuracy: overallAccuracy
  });
});

// --- GET /api/audit-log ---
// SVG icon helper — 14x14 inline SVGs for activity log (no emojis)
const _s = (d, c) => `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="${c||'currentColor'}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${d}</svg>`;
const _ICO = {
  check: _s('<polyline points="20 6 9 17 4 12"/>', '#16A34A'),
  edit: _s('<path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/><path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"/>'),
  file: _s('<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/>'),
  exp: _s('<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/>'),
  mail: _s('<path d="M4 4h16c1.1 0 2 .9 2 2v12c0 1.1-.9 2-2 2H4c-1.1 0-2-.9-2-2V6c0-1.1.9-2 2-2z"/><polyline points="22,6 12,13 2,6"/>'),
  up: _s('<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/>'),
  eye: _s('<path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/>'),
  login: _s('<path d="M15 3h4a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-4"/><polyline points="10 17 15 12 10 7"/><line x1="15" y1="12" x2="3" y2="12"/>'),
  logout: _s('<path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><polyline points="16 17 21 12 16 7"/><line x1="21" y1="12" x2="9" y2="12"/>'),
  x: _s('<circle cx="12" cy="12" r="10"/><line x1="15" y1="9" x2="9" y2="15"/><line x1="9" y1="9" x2="15" y2="15"/>', '#DC2626'),
  gear: _s('<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83-2.83l.06-.06A1.65 1.65 0 0 0 4.68 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 9 4.68a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/>'),
  plus: _s('<line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/>', '#1E40AF'),
  cut: _s('<circle cx="6" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><line x1="20" y1="4" x2="8.12" y2="15.88"/><line x1="14.47" y1="14.48" x2="20" y2="20"/><line x1="8.12" y1="8.12" x2="12" y2="12"/>'),
  globe: _s('<circle cx="12" cy="12" r="10"/><line x1="2" y1="12" x2="22" y2="12"/><path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z"/>'),
  folder: _s('<path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/>'),
  bank: _s('<line x1="12" y1="1" x2="12" y2="23"/><path d="M17 5H9.5a3.5 3.5 0 0 0 0 7h5a3.5 3.5 0 0 1 0 7H6"/>'),
};

const ACTION_LABELS = {
  'approve': { label: '\u0424\u0430\u043A\u0442\u0443\u0440\u0430 \u043E\u0434\u043E\u0431\u0440\u0435\u043D\u0430', icon: _ICO.check },
  'correct': { label: '\u0424\u0430\u043A\u0442\u0443\u0440\u0430 \u043A\u043E\u0440\u0438\u0433\u0438\u0440\u0430\u043D\u0430', icon: _ICO.edit },
  'process': { label: '\u0424\u0430\u043A\u0442\u0443\u0440\u0430 \u043E\u0431\u0440\u0430\u0431\u043E\u0442\u0435\u043D\u0430', icon: _ICO.file },
  'export': { label: '\u0415\u043A\u0441\u043F\u043E\u0440\u0442 \u0438\u0437\u0432\u044A\u0440\u0448\u0435\u043D', icon: _ICO.exp },
  'export_csv': { label: 'CSV \u0435\u043A\u0441\u043F\u043E\u0440\u0442', icon: _ICO.exp },
  'export_netsuite': { label: 'NetSuite \u0435\u043A\u0441\u043F\u043E\u0440\u0442', icon: _ICO.exp },
  'export_netsuite_journal': { label: 'NetSuite Journal \u0435\u043A\u0441\u043F\u043E\u0440\u0442', icon: _ICO.exp },
  'export_nap_vat': { label: '\u041D\u0410\u041F \u0414\u0414\u0421 \u0435\u043A\u0441\u043F\u043E\u0440\u0442', icon: _ICO.exp },
  'email_ingest': { label: '\u0418\u043C\u0435\u0439\u043B \u043E\u0431\u0440\u0430\u0431\u043E\u0442\u0435\u043D', icon: _ICO.mail },
  'bulk_approve': { label: '\u041C\u0430\u0441\u043E\u0432\u043E \u043E\u0434\u043E\u0431\u0440\u0435\u043D\u0438\u0435', icon: _ICO.check },
  'bulk_approve_safe': { label: '\u041C\u0430\u0441\u043E\u0432\u043E \u043E\u0434\u043E\u0431\u0440\u0435\u043D\u0438\u0435', icon: _ICO.check },
  'advance_stage': { label: '\u0415\u0442\u0430\u043F \u043D\u0430 \u043E\u0434\u043E\u0431\u0440\u0435\u043D\u0438\u0435', icon: _ICO.check },
  'rule_created': { label: '\u041F\u0440\u0430\u0432\u0438\u043B\u043E \u0434\u043E\u0431\u0430\u0432\u0435\u043D\u043E', icon: _ICO.plus },
  'rule_deleted': { label: '\u041F\u0440\u0430\u0432\u0438\u043B\u043E \u0438\u0437\u0442\u0440\u0438\u0442\u043E', icon: _ICO.x },
  'generate_protocol': { label: '\u041F\u0440\u043E\u0442\u043E\u043A\u043E\u043B \u0447\u043B.117', icon: _ICO.globe },
  'classify': { label: '\u0414\u043E\u043A\u0443\u043C\u0435\u043D\u0442 \u043A\u043B\u0430\u0441\u0438\u0444\u0438\u0446\u0438\u0440\u0430\u043D', icon: _ICO.folder },
  'bank_match': { label: '\u0411\u0430\u043D\u043A\u043E\u0432\u043E \u0441\u044A\u0432\u043F\u0430\u0434\u0435\u043D\u0438\u0435', icon: _ICO.bank },
  'login': { label: '\u0412\u0445\u043E\u0434 \u0432 \u0441\u0438\u0441\u0442\u0435\u043C\u0430\u0442\u0430', icon: _ICO.login },
  'login_2fa': { label: '\u0412\u0445\u043E\u0434 \u0441 2FA', icon: _ICO.login },
  'login_failed': { label: '\u041D\u0435\u0443\u0441\u043F\u0435\u0448\u0435\u043D \u0432\u0445\u043E\u0434', icon: _ICO.x },
  'logout': { label: '\u0418\u0437\u0445\u043E\u0434 \u043E\u0442 \u0441\u0438\u0441\u0442\u0435\u043C\u0430\u0442\u0430', icon: _ICO.logout },
  'invoice_view': { label: '\u041F\u0440\u0435\u0433\u043B\u0435\u0434 \u043D\u0430 \u0444\u0430\u043A\u0442\u0443\u0440\u0430', icon: _ICO.eye },
  'process_purchase': { label: '\u041E\u0431\u0440\u0430\u0431\u043E\u0442\u043A\u0430 \u043F\u043E\u043A\u0443\u043F\u043A\u0430', icon: _ICO.file },
  'process_sale': { label: '\u041E\u0431\u0440\u0430\u0431\u043E\u0442\u043A\u0430 \u043F\u0440\u043E\u0434\u0430\u0436\u0431\u0430', icon: _ICO.file },
  'batch_upload': { label: '\u041F\u0430\u0440\u0442\u0438\u0434\u043D\u043E \u043A\u0430\u0447\u0432\u0430\u043D\u0435', icon: _ICO.up },
  'batch_split': { label: '\u0420\u0430\u0437\u0434\u0435\u043B\u044F\u043D\u0435 \u043D\u0430 \u0434\u043E\u043A\u0443\u043C\u0435\u043D\u0442', icon: _ICO.cut },
  'settings_change': { label: '\u041F\u0440\u043E\u043C\u044F\u043D\u0430 \u043D\u0430 \u043D\u0430\u0441\u0442\u0440\u043E\u0439\u043A\u0438', icon: _ICO.gear },
  'branding_change': { label: '\u041F\u0440\u043E\u043C\u044F\u043D\u0430 \u043D\u0430 \u0431\u0440\u0430\u043D\u0434\u0438\u0440\u0430\u043D\u0435', icon: _ICO.gear },
  'integration_change': { label: '\u041F\u0440\u043E\u043C\u044F\u043D\u0430 \u043D\u0430 \u0438\u043D\u0442\u0435\u0433\u0440\u0430\u0446\u0438\u044F', icon: _ICO.gear },
};

app.get('/api/audit-log', (req, res) => {
  try {
    const { action, date_from, date_to, limit, offset } = req.query;
    const client_eik = getEffectiveClientEik(req) || req.query.client_eik;
    if (client_eik && !requireClientAccess(req, res, client_eik)) return;
    const parsedLimit = Number.parseInt(limit, 10);
    const parsedOffset = Number.parseInt(offset, 10);
    const safeLimit = Number.isFinite(parsedLimit) ? Math.min(Math.max(parsedLimit, 1), 200) : 50;
    const safeOffset = Number.isFinite(parsedOffset) && parsedOffset > 0 ? parsedOffset : 0;
    const result = db.getAuditLog({
      clientEik: client_eik || null,
      action: action || null,
      dateFrom: date_from || null,
      dateTo: date_to || null,
      limit: safeLimit,
      offset: safeOffset,
    });

    const entries = result.entries.map(entry => {
      const actionInfo = ACTION_LABELS[entry.action] || { label: entry.action || '\u0414\u0435\u0439\u0441\u0442\u0432\u0438\u0435', icon: '\u2022' };
      let parsedDetails = {};
      try { parsedDetails = JSON.parse(entry.details || '{}'); } catch (e) { /* ignore */ }
      const inferredClientEik =
        parsedDetails.client_eik ||
        (Array.isArray(parsedDetails.client_eiks) && parsedDetails.client_eiks.length === 1 ? parsedDetails.client_eiks[0] : null) ||
        (client_eik && Array.isArray(parsedDetails.client_eiks) && parsedDetails.client_eiks.includes(client_eik) ? client_eik : null) ||
        ((entry.entity_type === 'batch' || entry.entity_type === 'vat_export') && entry.entity_id !== 'batch' && entry.entity_id !== 'chat' ? entry.entity_id : null);
      // RBAC: redact client_eiks for non-admins to prevent leaking other tenants
      let safeDetails = parsedDetails;
      if (req.user.role !== 'admin' && Array.isArray(parsedDetails.client_eiks)) {
        const userAllowed = db.getAssignedClientEiks(req.user.id, true);
        safeDetails = { ...parsedDetails, client_eiks: parsedDetails.client_eiks.filter(ek => userAllowed.includes(String(ek))) };
      }
      return {
        id: entry.id,
        action: entry.action,
        entity_type: entry.entity_type,
        entity_id: entry.entity_id,
        details: safeDetails,
        client_eik: inferredClientEik,
        created_at: entry.created_at,
        action_label: actionInfo.label,
        action_icon: actionInfo.icon,
      };
    });

    res.json({
      success: true,
      entries,
      total: result.total,
      has_more: safeOffset + entries.length < result.total,
    });
  } catch (err) {
    console.error(err.message); res.json({ success: false, error: 'Вътрешна грешка на сървъра.' });
  }
});

// --- GET /api/audit-log/stats ---
app.get('/api/audit-log/stats', (req, res) => {
  try {
    const client_eik = getEffectiveClientEik(req) || req.query.client_eik;
    if (client_eik && !requireClientAccess(req, res, client_eik)) return;
    const stats = db.getAuditStats(client_eik || null);
    res.json({ success: true, stats });
  } catch (err) {
    console.error(err.message); res.json({ success: false, error: 'Вътрешна грешка на сървъра.' });
  }
});

// --- GET /api/audit-log/daily-summary ---
app.get('/api/audit-log/daily-summary', (req, res) => {
  try {
    const { date } = req.query;
    const targetDate = date || new Date().toISOString().slice(0, 10);
    const result = db.getAuditDailySummary(targetDate);

    // RBAC: for non-admins, filter the daily summary to only their assigned clients
    if (req.user.role !== 'admin') {
      const allowed = db.getAssignedClientEiks(req.user.id, false);
      const d = db.getDB();
      const dateStr = targetDate;
      const allEntries = d.prepare(
        `SELECT * FROM audit_log WHERE created_at >= @dateFrom AND created_at <= @dateTo`
      ).all({ dateFrom: dateStr, dateTo: dateStr + ' 23:59:59' });

      // Filter entries to only those matching allowed clients
      const filtered = allEntries.filter(entry => {
        try {
          const det = JSON.parse(entry.details || '{}');
          const entryEik = det.client_eik || (Array.isArray(det.client_eiks) ? det.client_eiks[0] : null);
          return entryEik && allowed.includes(String(entryEik));
        } catch { return false; }
      });

      result.total_actions = filtered.length;
      const by_type = {};
      const by_hour = {};
      for (const entry of filtered) {
        if (entry.action) by_type[entry.action] = (by_type[entry.action] || 0) + 1;
        const hour = String(new Date(entry.created_at).getHours());
        by_hour[hour] = (by_hour[hour] || 0) + 1;
      }
      result.by_type = by_type;
      result.by_hour = by_hour;
      const approvedCount = by_type['approve'] || 0;
      const correctedCount = by_type['correct'] || 0;
      const totalJudged = approvedCount + correctedCount;
      result.ai_accuracy = totalJudged > 0 ? Math.round((approvedCount / totalJudged) * 100) / 100 : 0;
      // Recompute avg_processing_time from filtered entries only
      let totalTime = 0, timeCount = 0;
      for (const entry of filtered) {
        try {
          const det = JSON.parse(entry.details || '{}');
          if (det.processing_time && typeof det.processing_time === 'number') {
            totalTime += det.processing_time;
            timeCount++;
          }
        } catch { /* ignore */ }
      }
      result.avg_processing_time = timeCount > 0 ? Math.round(totalTime / timeCount) : 0;
    }

    res.json({ success: true, ...result });
  } catch (err) {
    console.error(err.message); res.json({ success: false, error: 'Вътрешна грешка на сървъра.' });
  }
});

// --- POST /api/assistant ---
// --- GET /api/clients ---
app.get('/api/clients', (req, res) => {
  try {
    const includeArchived = req.query.include_archived === 'true';
    let clients = db.getClients(includeArchived);
    if (req.user.role !== 'admin') {
      const allowed = db.getAssignedClientEiks(req.user.id, false);
      clients = clients.filter(c => allowed.includes(String(c.eik)));
    }
    const clientsWithStats = clients.map(client => {
      const history = db.getHistory(client.eik);
      const invoices = history.filter(h => (!h.type || h.type === 'invoice'));
      const approved = invoices.filter(i => i.status === 'approved').length;
      const corrected = invoices.filter(i => i.status === 'corrected').length;
      const workflowCounts = mergeWorkflowCounts(
        db.getWorkflowStatusCounts(client.eik),
        getInFlightWorkflowCounts(client.eik)
      );
      const lastActivity = client.last_activity ? new Date(client.last_activity) : null;
      const thirtyDaysAgo = new Date();
      thirtyDaysAgo.setDate(thirtyDaysAgo.getDate() - 30);
      const isActive = lastActivity ? lastActivity >= thirtyDaysAgo : false;
      return {
        id: client.id, name: client.name, eik: client.eik, city: client.city,
        contact_person: client.contact_person, phone: client.phone, email: client.email,
        invoice_count: invoices.length, approved_count: approved, corrected_count: corrected,
        pending_count: workflowCounts.pending_review, last_activity: client.last_activity,
        is_active: isActive, created_at: client.created_at,
        archived: client.archived || 0, default_adapter: client.default_adapter || null,
        notes: client.notes || null,
        address: client.address || null,
        contract_start: client.contract_start || null, contract_end: client.contract_end || null,
        monthly_fee: client.monthly_fee || null, tags: client.tags || null,
        client_status: client.client_status || 'active',
        accuracy: invoices.length > 0 ? Math.round((approved / invoices.length) * 100) : 0,
      };
    });
    res.json({ success: true, clients: clientsWithStats, total: clientsWithStats.length });
  } catch (err) {
    console.error(err.message); res.json({ success: false, error: 'Вътрешна грешка на сървъра.' });
  }
});

// --- POST /api/clients --- Create new client
app.post('/api/clients', (req, res) => {
  if (!requireAdmin(req, res)) return;
  try {
    const payload = normalizeClientPayload(req.body);
    if (!payload.name || !payload.eik) {
      return res.json({ success: false, error: 'Име и ЕИК са задължителни полета' });
    }
    // Input length validation
    const nameLenErr = validateMaxLength(payload.name, 500, 'Име');
    if (nameLenErr) return res.status(400).json({ success: false, error: nameLenErr });
    const notesLenErr = validateMaxLength(payload.notes, 5000, 'Бележки');
    if (notesLenErr) return res.status(400).json({ success: false, error: notesLenErr });
    // Validate EIK format (9 or 13 digits)
    if (!isValidClientEik(payload.eik)) {
      return res.json({ success: false, error: 'ЕИК трябва да бъде 9 или 13 цифри' });
    }
    // Validate EIK checksum
    const eikCheck = db.validateEIK(payload.eik);
    if (!eikCheck.valid) {
      return res.json({ success: false, error: eikCheck.error });
    }
    // Check for duplicate EIK
    const existing = db.getClient(payload.eik);
    if (existing) {
      return res.json({ success: false, error: 'Клиент с този ЕИК вече съществува: ' + existing.name });
    }
    db.createClient(payload);
    getRuntimeClients(false);
    const created = db.getClient(payload.eik);
    res.json({ success: true, client: created });
  } catch (err) {
    console.error(err.message); res.json({ success: false, error: 'Вътрешна грешка на сървъра.' });
  }
});

// --- PUT /api/clients/:eik --- Update client
app.put('/api/clients/:eik', (req, res) => {
  if (!requireAdmin(req, res)) return;
  try {
    const eik = String(req.params.eik || '').replace(/\D+/g, '').trim();
    if (!isValidClientEik(eik)) {
      return res.json({ success: false, error: 'Невалиден ЕИК' });
    }
    // Validate EIK checksum
    const eikCheck = db.validateEIK(eik);
    if (!eikCheck.valid) {
      return res.json({ success: false, error: eikCheck.error });
    }
    const existing = db.getClient(eik);
    if (!existing) {
      return res.json({ success: false, error: 'Клиентът не е намерен' });
    }
    const payload = normalizeClientPayload({ ...req.body, eik });
    if (!payload.name) {
      return res.json({ success: false, error: 'Името е задължително поле' });
    }
    db.updateClient(eik, payload);
    getRuntimeClients(false);
    const updated = db.getClient(eik);
    res.json({ success: true, client: updated });
  } catch (err) {
    console.error(err.message); res.json({ success: false, error: 'Вътрешна грешка на сървъра.' });
  }
});

// --- PATCH /api/clients/:eik/archive --- Archive/unarchive client
app.patch('/api/clients/:eik/archive', (req, res) => {
  if (!requireAdmin(req, res)) return;
  try {
    const eik = String(req.params.eik || '').replace(/\D+/g, '').trim();
    if (!isValidClientEik(eik)) {
      return res.json({ success: false, error: 'Невалиден ЕИК' });
    }
    const existing = db.getClient(eik);
    if (!existing) {
      return res.json({ success: false, error: 'Клиентът не е намерен' });
    }
    const { archived } = req.body;
    const newArchived = archived !== undefined
      ? (archived === true || archived === 1 || archived === '1' || archived === 'true')
      : !existing.archived;
    db.archiveClient(eik, newArchived);
    getRuntimeClients(false);
    const updated = db.getClient(eik);
    res.json({ success: true, client: updated, archived: updated.archived });
  } catch (err) {
    console.error(err.message); res.json({ success: false, error: 'Вътрешна грешка на сървъра.' });
  }
});

// --- GET /api/clients/:eik/stats ---
app.get('/api/clients/:eik/stats', (req, res) => {
  const { eik } = req.params;
  if (!requireClientAccess(req, res, eik)) return;
  try {
    const client = db.getClient(eik);
    if (!client) return res.json({ success: false, error: 'Клиентът не е намерен' });
    const history = db.getHistory(eik);
    const invoices = history.filter(h => (!h.type || h.type === 'invoice'));
    const payments = history.filter(h => h.type === 'payment');
    const memory = db.getMemory(eik);
    const rules = db.getAllRules(eik);
    const classifications = db.getClassifications(eik);
    const approved = invoices.filter(i => i.status === 'approved').length;
    const corrected = invoices.filter(i => i.status === 'corrected').length;
    const workflowCounts = mergeWorkflowCounts(
      db.getWorkflowStatusCounts(eik),
      getInFlightWorkflowCounts(eik)
    );
    const totalAmount = invoices.reduce((s, i) => s + (i.total_amount || 0), 0);
    const suppliers = new Set(Object.values(memory).map(m => m.supplier_name).filter(Boolean));
    res.json({
      success: true,
      client: {
        name: client.name,
        eik: client.eik,
        city: client.city,
        contact_person: client.contact_person,
        last_activity: client.last_activity || null
      },
      stats: {
        total_invoices: invoices.length, approved, corrected, total_amount: totalAmount,
        payments_count: payments.length, learned_suppliers: suppliers.size,
        active_rules: rules.length, classified_documents: classifications.length,
        pending_review: workflowCounts.pending_review,
        accuracy: invoices.length > 0 ? Math.round((approved / invoices.length) * 100) : 0,
      },
    });
  } catch (err) {
    console.error(err.message); res.json({ success: false, error: 'Вътрешна грешка на сървъра.' });
  }
});

// ========================
// CRM: Client Dossier
// ========================

// GET /api/clients/:eik/dossier — full client profile
app.get('/api/clients/:eik/dossier', (req, res) => {
  const { eik } = req.params;
  if (!requireClientAccess(req, res, eik)) return;
  try {
    const client = db.getClient(eik);
    if (!client) return res.json({ success: false, error: 'Клиентът не е намерен' });
    const history = db.getHistory(eik);
    const invoices = history.filter(h => (!h.type || h.type === 'invoice')).slice(-20);
    const communications = db.getClientCommunications(eik);
    const documents = db.getClientDocuments(eik).map(d => ({ ...d, content_base64: undefined }));
    res.json({
      success: true,
      client: {
        ...client,
        tags: client.tags ? (function() { try { return JSON.parse(client.tags); } catch(e) { return []; } })() : [],
      },
      recent_invoices: invoices,
      communications,
      documents,
    });
  } catch (err) {
    console.error(err.message); res.json({ success: false, error: 'Вътрешна грешка на сървъра.' });
  }
});

// POST /api/clients/:eik/communications — add note/call log
app.post('/api/clients/:eik/communications', (req, res) => {
  const { eik } = req.params;
  if (!requireClientAccess(req, res, eik)) return;
  try {
    const client = db.getClient(eik);
    if (!client) return res.json({ success: false, error: 'Клиентът не е намерен' });
    const { type, subject, content } = req.body;
    if (!content) return res.json({ success: false, error: 'Съдържанието е задължително' });
    db.addClientCommunication({ client_eik: eik, type: type || 'note', subject, content, user_id: req.user.id });
    db.logAudit('client_communication_add', 'client', eik, JSON.stringify({ type, subject, user_id: req.user.id, user_email: req.user.email }));
    const communications = db.getClientCommunications(eik);
    res.json({ success: true, communications });
  } catch (err) {
    console.error(err.message); res.json({ success: false, error: 'Вътрешна грешка на сървъра.' });
  }
});

// DELETE /api/clients/:eik/communications/:id
app.delete('/api/clients/:eik/communications/:id', (req, res) => {
  const { eik, id } = req.params;
  if (!requireClientAccess(req, res, eik)) return;
  try {
    const comm = db.getClientCommunication(id);
    if (!comm || comm.client_eik !== eik) return res.json({ success: false, error: 'Записът не е намерен' });
    db.deleteClientCommunication(id);
    res.json({ success: true });
  } catch (err) {
    console.error(err.message); res.json({ success: false, error: 'Вътрешна грешка на сървъра.' });
  }
});

// POST /api/clients/:eik/documents — upload document
app.post('/api/clients/:eik/documents', (req, res) => {
  const { eik } = req.params;
  if (!requireClientAccess(req, res, eik)) return;
  try {
    const client = db.getClient(eik);
    if (!client) return res.json({ success: false, error: 'Клиентът не е намерен' });
    const { name, type, content_base64 } = req.body;
    if (!name) return res.json({ success: false, error: 'Името на файла е задължително' });
    db.addClientDocument({ client_eik: eik, name, type, content_base64, uploaded_by: req.user.id });
    db.logAudit('client_document_upload', 'client', eik, JSON.stringify({ name, type, user_id: req.user.id, user_email: req.user.email }));
    const documents = db.getClientDocuments(eik).map(d => ({ ...d, content_base64: undefined }));
    res.json({ success: true, documents });
  } catch (err) {
    console.error(err.message); res.json({ success: false, error: 'Вътрешна грешка на сървъра.' });
  }
});

// GET /api/clients/:eik/documents/:id/download
app.get('/api/clients/:eik/documents/:id/download', (req, res) => {
  const { eik, id } = req.params;
  if (!requireClientAccess(req, res, eik)) return;
  try {
    const doc = db.getClientDocument(id);
    if (!doc || doc.client_eik !== eik) return res.status(404).json({ success: false, error: 'Документът не е намерен' });
    if (!doc.content_base64) return res.status(404).json({ success: false, error: 'Няма съдържание' });
    const buffer = Buffer.from(doc.content_base64, 'base64');
    res.setHeader('Content-Disposition', 'attachment; filename="' + (doc.name || 'document').replace(/["\\\r\n]/g, '_') + '"');
    res.setHeader('Content-Type', doc.type || 'application/octet-stream');
    res.send(buffer);
  } catch (err) {
    console.error(err.message); res.status(500).json({ success: false, error: 'Вътрешна грешка на сървъра.' });
  }
});

// DELETE /api/clients/:eik/documents/:id
app.delete('/api/clients/:eik/documents/:id', (req, res) => {
  const { eik, id } = req.params;
  if (!requireClientAccess(req, res, eik)) return;
  try {
    const doc = db.getClientDocument(id);
    if (!doc || doc.client_eik !== eik) return res.json({ success: false, error: 'Документът не е намерен' });
    db.deleteClientDocument(id);
    res.json({ success: true });
  } catch (err) {
    console.error(err.message); res.json({ success: false, error: 'Вътрешна грешка на сървъра.' });
  }
});

// ========================
// HR: Employees
// ========================

// GET /api/employees
app.get('/api/employees', (req, res) => {
  try {
    const clientEik = getEffectiveClientEik(req);
    if (!clientEik) return res.json({ success: false, error: 'Липсва client_eik' });
    if (!requireClientAccess(req, res, clientEik)) return;
    const includeInactive = req.query.include_inactive === 'true';
    const employees = db.getEmployees(clientEik, includeInactive);
    res.json({ success: true, employees });
  } catch (err) {
    console.error(err.message); res.json({ success: false, error: 'Вътрешна грешка на сървъра.' });
  }
});

// GET /api/employees/:id
app.get('/api/employees/:id', (req, res) => {
  try {
    const employee = db.getEmployee(req.params.id);
    if (!employee) return res.json({ success: false, error: 'Служителят не е намерен' });
    if (!requireClientAccess(req, res, employee.client_eik)) return;
    res.json({ success: true, employee });
  } catch (err) {
    console.error(err.message); res.json({ success: false, error: 'Вътрешна грешка на сървъра.' });
  }
});

// POST /api/employees
app.post('/api/employees', (req, res) => {
  try {
    const clientEik = requireClientEik(req, res);
    if (!clientEik) return; // requireClientEik already sent 400 response
    if (!requireClientAccess(req, res, clientEik)) return;
    const { name, egn, position, hire_date, contract_type, base_salary, status, email, phone, address } = req.body;
    if (!name) return res.json({ success: false, error: 'Името е задължително' });
    // Input length validation
    const nameLenErr = validateMaxLength(name, 200, 'Име');
    if (nameLenErr) return res.status(400).json({ success: false, error: nameLenErr });
    const result = db.createEmployee({ client_eik: clientEik, name, egn, position, hire_date, contract_type, base_salary: base_salary != null ? Number(base_salary) : null, status, email, phone, address });
    db.logAudit('employee_create', 'employee', String(result.lastInsertRowid), JSON.stringify({ name, client_eik: clientEik, user_id: req.user.id, user_email: req.user.email }));
    const employee = db.getEmployee(result.lastInsertRowid);
    res.json({ success: true, employee });
  } catch (err) {
    console.error(err.message); res.json({ success: false, error: 'Вътрешна грешка на сървъра.' });
  }
});

// PUT /api/employees/:id
app.put('/api/employees/:id', (req, res) => {
  try {
    const employee = db.getEmployee(req.params.id);
    if (!employee) return res.json({ success: false, error: 'Служителят не е намерен' });
    if (!requireClientAccess(req, res, employee.client_eik)) return;
    const { name, egn, position, hire_date, contract_type, base_salary, status, email, phone, address } = req.body;
    if (!name) return res.json({ success: false, error: 'Името е задължително' });
    db.updateEmployee(req.params.id, { name, egn, position, hire_date, contract_type, base_salary: base_salary != null ? Number(base_salary) : null, status, email, phone, address });
    db.logAudit('employee_update', 'employee', String(req.params.id), JSON.stringify({ name, user_id: req.user.id, user_email: req.user.email }));
    const updated = db.getEmployee(req.params.id);
    res.json({ success: true, employee: updated });
  } catch (err) {
    console.error(err.message); res.json({ success: false, error: 'Вътрешна грешка на сървъра.' });
  }
});

// DELETE /api/employees/:id
app.delete('/api/employees/:id', (req, res) => {
  try {
    const employee = db.getEmployee(req.params.id);
    if (!employee) return res.json({ success: false, error: 'Служителят не е намерен' });
    if (!requireClientAccess(req, res, employee.client_eik)) return;
    if (!requireAdmin(req, res)) return;
    db.deleteEmployee(req.params.id);
    db.logAudit('employee_delete', 'employee', String(req.params.id), JSON.stringify({ name: employee.name, user_id: req.user.id, user_email: req.user.email }));
    res.json({ success: true });
  } catch (err) {
    console.error(err.message); res.json({ success: false, error: 'Вътрешна грешка на сървъра.' });
  }
});

// ========================
// HR: Leave Requests
// ========================

// GET /api/leave-requests
app.get('/api/leave-requests', (req, res) => {
  try {
    const clientEik = getEffectiveClientEik(req);
    if (!clientEik) return res.json({ success: false, error: 'Липсва client_eik' });
    if (!requireClientAccess(req, res, clientEik)) return;
    const filters = {};
    if (req.query.employee_id) filters.employee_id = req.query.employee_id;
    if (req.query.status) filters.status = req.query.status;
    const requests = db.getLeaveRequests(clientEik, filters);
    res.json({ success: true, leave_requests: requests });
  } catch (err) {
    console.error(err.message); res.json({ success: false, error: 'Вътрешна грешка на сървъра.' });
  }
});

// POST /api/leave-requests
app.post('/api/leave-requests', (req, res) => {
  try {
    const clientEik = requireClientEik(req, res);
    if (!clientEik) return; // requireClientEik already sent 400 response
    if (!requireClientAccess(req, res, clientEik)) return;
    const { employee_id, type, start_date, end_date, days, notes } = req.body;
    if (!employee_id) return res.json({ success: false, error: 'Служителят е задължителен' });
    if (!start_date || !end_date) return res.json({ success: false, error: 'Началната и крайна дата са задължителни' });
    // Validate employee belongs to client
    const employee = db.getEmployee(employee_id);
    if (!employee || employee.client_eik !== clientEik) return res.json({ success: false, error: 'Служителят не е намерен за този клиент' });
    const result = db.createLeaveRequest({ employee_id, client_eik: clientEik, type, start_date, end_date, days: days || null, notes });
    db.logAudit('leave_request_create', 'leave_request', String(result.lastInsertRowid), JSON.stringify({ employee_id, type, start_date, end_date, user_id: req.user.id, user_email: req.user.email }));
    const created = db.getLeaveRequest(result.lastInsertRowid);
    res.json({ success: true, leave_request: created });
  } catch (err) {
    console.error(err.message); res.json({ success: false, error: 'Вътрешна грешка на сървъра.' });
  }
});

// POST /api/leave-requests/:id/approve
app.post('/api/leave-requests/:id/approve', (req, res) => {
  try {
    const lr = db.getLeaveRequest(req.params.id);
    if (!lr) return res.json({ success: false, error: 'Заявката не е намерена' });
    if (!requireClientAccess(req, res, lr.client_eik)) return;
    db.approveLeaveRequest(req.params.id, req.user.id);
    db.logAudit('leave_request_approve', 'leave_request', String(req.params.id), JSON.stringify({ employee_name: lr.employee_name, user_id: req.user.id, user_email: req.user.email }));
    res.json({ success: true });
  } catch (err) {
    console.error(err.message); res.json({ success: false, error: 'Вътрешна грешка на сървъра.' });
  }
});

// POST /api/leave-requests/:id/reject
app.post('/api/leave-requests/:id/reject', (req, res) => {
  try {
    const lr = db.getLeaveRequest(req.params.id);
    if (!lr) return res.json({ success: false, error: 'Заявката не е намерена' });
    if (!requireClientAccess(req, res, lr.client_eik)) return;
    db.rejectLeaveRequest(req.params.id);
    db.logAudit('leave_request_reject', 'leave_request', String(req.params.id), JSON.stringify({ employee_name: lr.employee_name, user_id: req.user.id, user_email: req.user.email }));
    res.json({ success: true });
  } catch (err) {
    console.error(err.message); res.json({ success: false, error: 'Вътрешна грешка на сървъра.' });
  }
});

// ========================
// Tasks / Calendar
// ========================

// GET /api/tasks
app.get('/api/tasks', (req, res) => {
  try {
    const clientEik = getEffectiveClientEik(req);
    const filters = {};
    if (clientEik) filters.client_eik = clientEik;
    if (req.query.status) filters.status = req.query.status;
    if (req.query.assigned_to) filters.assigned_to = req.query.assigned_to;
    if (req.query.priority) filters.priority = req.query.priority;
    const tasks = db.getTasks(filters);
    // RBAC filter for non-admins
    let filtered = tasks;
    if (req.user.role !== 'admin') {
      const allowed = db.getAssignedClientEiks(req.user.id, true);
      filtered = tasks.filter(t => !t.client_eik || allowed.includes(String(t.client_eik)));
    }
    res.json({ success: true, tasks: filtered });
  } catch (err) {
    console.error(err.message); res.json({ success: false, error: 'Вътрешна грешка на сървъра.' });
  }
});

// POST /api/tasks
app.post('/api/tasks', (req, res) => {
  try {
    const { client_eik, title, description, due_date, assigned_to, priority, recurring } = req.body;
    if (!title) return res.json({ success: false, error: 'Заглавието е задължително' });
    // Input length validation
    const titleLenErr = validateMaxLength(title, 500, 'Заглавие');
    if (titleLenErr) return res.status(400).json({ success: false, error: titleLenErr });
    const descLenErr = validateMaxLength(description, 5000, 'Описание');
    if (descLenErr) return res.status(400).json({ success: false, error: descLenErr });
    if (client_eik && !requireClientAccess(req, res, client_eik)) return;
    // Validate assigned_to is an active user
    if (assigned_to) {
      const assignee = db.getUserById(assigned_to);
      if (!assignee || !assignee.is_active) return res.status(400).json({ success: false, error: 'Невалиден или неактивен потребител.' });
      // Verify assignee has access to the task's client (admins bypass)
      if (client_eik && assignee.role !== 'admin') {
        const assigneeClients = db.getAssignedClientEiks(assigned_to, true);
        if (!assigneeClients.includes(String(client_eik))) {
          return res.status(400).json({ success: false, error: 'Потребителят няма достъп до този клиент.' });
        }
      }
    }
    const result = db.createTask({ client_eik: client_eik || null, title, description, due_date, assigned_to: assigned_to || null, priority, recurring, created_by: req.user.id });
    db.logAudit('task_create', 'task', String(result.lastInsertRowid), JSON.stringify({ title, client_eik, user_id: req.user.id, user_email: req.user.email }));
    const task = db.getTask(result.lastInsertRowid);
    res.json({ success: true, task });
  } catch (err) {
    console.error(err.message); res.json({ success: false, error: 'Вътрешна грешка на сървъра.' });
  }
});

// PUT /api/tasks/:id
app.put('/api/tasks/:id', (req, res) => {
  try {
    const task = db.getTask(req.params.id);
    if (!task) return res.json({ success: false, error: 'Задачата не е намерена' });
    if (task.client_eik && !requireClientAccess(req, res, task.client_eik)) return;
    const { client_eik, title, description, due_date, assigned_to, status, priority, recurring } = req.body;
    if (!title) return res.json({ success: false, error: 'Заглавието е задължително' });
    // RBAC: if moving task to a different client, verify access to the NEW client_eik
    if (client_eik && client_eik !== task.client_eik && !requireClientAccess(req, res, client_eik)) return;
    // Validate assigned_to is an active user
    if (assigned_to) {
      const assignee = db.getUserById(assigned_to);
      if (!assignee || !assignee.is_active) return res.status(400).json({ success: false, error: 'Невалиден или неактивен потребител.' });
      // Verify assignee has access to the task's client (admins bypass)
      const effectiveEik = client_eik || task.client_eik;
      if (effectiveEik && assignee.role !== 'admin') {
        const assigneeClients = db.getAssignedClientEiks(assigned_to, true);
        if (!assigneeClients.includes(String(effectiveEik))) {
          return res.status(400).json({ success: false, error: 'Потребителят няма достъп до този клиент.' });
        }
      }
    }
    db.updateTask(req.params.id, { client_eik: client_eik || null, title, description, due_date, assigned_to: assigned_to || null, status, priority, recurring });
    db.logAudit('task_update', 'task', String(req.params.id), JSON.stringify({ title, user_id: req.user.id, user_email: req.user.email }));
    const updated = db.getTask(req.params.id);
    res.json({ success: true, task: updated });
  } catch (err) {
    console.error(err.message); res.json({ success: false, error: 'Вътрешна грешка на сървъра.' });
  }
});

// POST /api/tasks/:id/complete
app.post('/api/tasks/:id/complete', (req, res) => {
  try {
    const task = db.getTask(req.params.id);
    if (!task) return res.json({ success: false, error: 'Задачата не е намерена' });
    if (task.client_eik && !requireClientAccess(req, res, task.client_eik)) return;
    db.completeTask(req.params.id);
    db.logAudit('task_complete', 'task', String(req.params.id), JSON.stringify({ title: task.title, user_id: req.user.id, user_email: req.user.email }));
    res.json({ success: true });
  } catch (err) {
    console.error(err.message); res.json({ success: false, error: 'Вътрешна грешка на сървъра.' });
  }
});

// DELETE /api/tasks/:id
app.delete('/api/tasks/:id', (req, res) => {
  try {
    const task = db.getTask(req.params.id);
    if (!task) return res.json({ success: false, error: 'Задачата не е намерена' });
    if (task.client_eik && !requireClientAccess(req, res, task.client_eik)) return;
    db.deleteTask(req.params.id);
    db.logAudit('task_delete', 'task', String(req.params.id), JSON.stringify({ title: task.title, user_id: req.user.id, user_email: req.user.email }));
    res.json({ success: true });
  } catch (err) {
    console.error(err.message); res.json({ success: false, error: 'Вътрешна грешка на сървъра.' });
  }
});

// GET /api/tasks/upcoming — upcoming deadlines for dashboard
app.get('/api/tasks/upcoming', (req, res) => {
  try {
    const clientEik = getEffectiveClientEik(req);
    const days = parseInt(req.query.days) || 14;
    const tasks = db.getUpcomingTasks(clientEik, days);
    // RBAC filter for non-admins
    let filtered = tasks;
    if (req.user.role !== 'admin') {
      const allowed = db.getAssignedClientEiks(req.user.id, true);
      filtered = tasks.filter(t => !t.client_eik || allowed.includes(String(t.client_eik)));
    }
    res.json({ success: true, tasks: filtered });
  } catch (err) {
    console.error(err.message); res.json({ success: false, error: 'Вътрешна грешка на сървъра.' });
  }
});

// AI copilot endpoint: answers accounting questions in Bulgarian using client context
app.post('/api/assistant-legacy', async (req, res) => {
  const { message, client_eik, current_tab, current_invoice_id } = req.body;

  if (!message || !client_eik) {
    return res.json({ success: false, error: 'Липсва съобщение или client_eik' });
  }
  if (!requireClientAccess(req, res, client_eik)) return;

  try {
    // FIXTURE_MODE / availability gate (same as /api/assistant)
    if (!canUseAssistantModel()) {
      const fallbackReply = getFallbackReply(message, req.body);
      return res.json({
        success: true,
        reply: fallbackReply || 'AI асистентът не е наличен в тестов режим.',
        deterministic: true,
        context: {},
      });
    }

    // 1. Gather context from SQLite
    const history = db.getHistory(client_eik);
    const invoices = history.filter(h => (!h.type || h.type === 'invoice'));
    const memory = db.getMemory(client_eik);
    const rules = db.getAllRules(client_eik);
    let audit = db.getRecentAudit(10);
    if (req.user.role !== 'admin') {
      const auditAllowed = db.getAssignedClientEiks(req.user.id, false);
      audit = audit.filter(a => {
        try { const d = JSON.parse(a.details || '{}'); const ek = d.client_eik; return ek && auditAllowed.includes(String(ek)); } catch { return false; }
      });
    }

    // Get current invoice if available
    let currentInvoice = null;
    if (current_invoice_id) {
      currentInvoice = getInFlightInvoice(current_invoice_id);
    }

    // Stats
    const approved = invoices.filter(i => i.status === 'approved').length;
    const corrected = invoices.filter(i => i.status === 'corrected').length;
    const suppliers = [...new Set(invoices.map(i => i.supplier_name))];
    const totalAmount = invoices.reduce((s, i) => s + (i.total_amount || 0), 0);
    const pendingInQueue = typeof req.body.pending_count === 'number' ? req.body.pending_count : 0;

    // 2. Build context for Claude
    const clientName = getClientNameByEik(client_eik);

    const contextPrompt = `You are AutomatON AI Assistant — an accounting copilot for Bulgarian accounting firms.
CRITICAL IDENTITY RULE: Your name is "AutomatON AI Асистент". NEVER say you are Claude, Gemini, GPT, or any other model. NEVER say "обучен от Google/Anthropic/OpenAI". If asked who you are or what model, ALWAYS say "Аз съм AutomatON AI Асистент за счетоводна автоматизация." If asked about data training, say: "${ai.getPrivacyStatement()}"

CURRENT STATE:
- Client: ${clientName} (ЕИК: ${client_eik})
- Current tab: ${current_tab || 'invoices'}
- Processed invoices: ${invoices.length} (${approved} approved, ${corrected} corrected)
- Pending for review: ${pendingInQueue}
- Learned suppliers: ${Object.keys(memory).length} patterns
- Active rules: ${rules.length}
- Total amount processed: ${totalAmount.toFixed(2)} лв

MEMORY PATTERNS:
${Object.entries(memory).slice(0, 10).map(([key, val]) =>
  `- ${val.supplier_name}: сметка ${val.debit_account} (${val.debit_name}), използвана ${val.times_used}x, коригирана ${val.times_corrected}x`
).join('\n')}

SUPPLIER RULES:
${rules.map(r => `- ${r.supplier_name || r.supplier_eik}: ${r.rule_type} = ${r.rule_value} (${r.rule_label || ''})`).join('\n') || 'Няма правила'}

RECENT HISTORY (last 5):
${invoices.slice(-5).map(i =>
  `- ${i.invoice_date} ${i.supplier_name} №${i.invoice_number} ${i.total_amount}лв → ${i.debit_account} (${i.status})`
).join('\n') || 'Няма история'}

${currentInvoice ? `CURRENT INVOICE BEING REVIEWED:
- Supplier: ${currentInvoice.extraction?.supplier_name}
- Amount: ${currentInvoice.extraction?.total_amount} лв
- Proposed account: ${currentInvoice.kontirovka?.debit_account} ${currentInvoice.kontirovka?.debit_name}
- From memory: ${currentInvoice.kontirovka?.from_memory}
- From rule: ${currentInvoice.kontirovka?.from_rule || false}` : ''}

AVAILABLE ACCOUNTS:
${smetkoplanData.accounts.map(a => `${a.code} - ${a.name}`).join(', ')}

INSTRUCTIONS:
- Respond in BULGARIAN only
- Be concise but informative (2-4 sentences max)
- Use accounting terminology naturally
- If asked about a specific supplier, use the memory/history data above
- If asked "why this account", explain based on memory/rules/default logic
- If asked to take an action (approve, add rule), respond with what you WOULD do and ask for confirmation
- Format numbers with comma as decimal separator (1 234,50 лв)
- You are a professional accounting assistant, not a chatbot
- Never show raw JSON or code
- If you don't have enough data, say so honestly`;

    // 3. Call AI API (provider-agnostic)
    const reply = await ai.callChat(contextPrompt, message, { maxTokens: 1024, timeoutMs: 15000 });

    res.json({ success: true, reply: reply || 'Не успях да обработя въпроса.', context: { invoices_count: invoices.length, approved, corrected } });

  } catch (error) {
    console.error('Assistant error:', error.message);
    // Fallback: answer common questions without AI
    const fallbackReply = getFallbackReply(message, req.body);
    res.json({ success: true, reply: fallbackReply || 'Извинете, възникна грешка. Моля, опитайте отново.', fallback: true });
  }
});

function getFallbackReply(message, body) {
  const lower = message.toLowerCase();
  if (lower.includes('колко') && lower.includes('фактур')) return 'За тази информация проверете таб "Табло" за пълна статистика по клиенти.';
  if (lower.includes('защо') && lower.includes('предлож')) return 'Проверете картата "Защо това предложение?" под контировката за детайлно обяснение.';
  if (lower.includes('ддс') && lower.includes('дневник')) return 'Отворете таб "ДДС Дневник" за преглед на покупния дневник от одобрените фактури.';
  if (lower.includes('помощ') || lower.includes('какво мож')) return 'Мога да отговоря на въпроси за фактури, доставчици, контировки и ДДС. Питайте на български!';
  return null;
}

// --- POST /api/assistant ---
// AI copilot endpoint: answers accounting questions in Bulgarian using client context
app.post('/api/assistant', async (req, res) => {
  const { message, client_eik, current_tab, current_invoice_id } = req.body;

  if (!message || !client_eik) {
    return res.json({ success: false, error: 'Липсва съобщение или client_eik' });
  }
  if (!requireClientAccess(req, res, client_eik)) return;

  let assistantContext = null;

  try {
    const parsedPendingCount = Number(req.body.pending_count);
    const pendingCount = Number.isFinite(parsedPendingCount) && parsedPendingCount > 0
      ? parsedPendingCount
      : 0;

    assistantContext = getAssistantContext(
      client_eik,
      current_tab || 'invoices',
      current_invoice_id,
      pendingCount
    );

    if (!canUseAssistantModel()) {
      return res.json({
        success: true,
        reply: getDeterministicAssistantReply(message, assistantContext),
        deterministic: true,
        context: {
          invoices_count: assistantContext.invoices.length,
          approved: assistantContext.approved,
          corrected: assistantContext.corrected,
          pending: assistantContext.pendingInQueue,
        },
      });
    }

    const contextPrompt = buildAssistantPrompt(assistantContext);
    const reply = await ai.callChat(contextPrompt, message, { maxTokens: 1024, timeoutMs: 15000 });

    res.json({
      success: true,
      reply: reply || 'Не успях да обработя въпроса.',
      context: {
        invoices_count: assistantContext.invoices.length,
        approved: assistantContext.approved,
        corrected: assistantContext.corrected,
        pending: assistantContext.pendingInQueue,
      },
    });
  } catch (error) {
    console.error('Assistant error:', error.message);
    const fallbackReply = assistantContext
      ? getDeterministicAssistantReply(message, assistantContext)
      : getFallbackReply(message, req.body);
    res.json({
      success: true,
      reply: fallbackReply || 'Извинете, възникна грешка. Моля, опитайте отново.',
      fallback: true,
    });
  }
});

// --- Chat API helpers ---

function formatBGNServer(num) {
  if (num == null) return '—';
  return num.toFixed(2).replace('.', ',') + ' лв';
}

/**
 * Get the default currency for a client (from company settings).
 * Returns 'BGN' or 'EUR'. Defaults to 'BGN'.
 */
function getClientCurrency(clientEik) {
  try {
    // Check client-specific currency first
    if (clientEik) {
      const clientVal = db.getSetting('company', 'default_currency', clientEik, null);
      if (clientVal === 'EUR' || clientVal === 'BGN') return clientVal;
    }
    // Fall back to global setting
    const val = db.getSetting('company', 'default_currency', null, null);
    if (val === 'EUR') return 'EUR';
  } catch (e) { /* ignore */ }
  return 'BGN';
}

/**
 * Format a number in the client's default currency.
 * BGN: "1 234,56 лв"   EUR: "1 234,56 €"
 */
function formatCurrencyServer(num, currency) {
  if (num == null) return '—';
  const cur = currency || 'BGN';
  const abs = Math.abs(Number(num));
  const sign = num < 0 ? '-' : '';
  const parts = abs.toFixed(2).split('.');
  const intPart = parts[0].replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
  const symbol = cur === 'EUR' ? ' \u20AC' : ' лв';
  return sign + intPart + ',' + parts[1] + symbol;
}

/**
 * Convert BGN amount to EUR (using fixed BNB rate).
 */
function bgnToEur(bgnAmount) {
  return parseFloat((Number(bgnAmount) / BNB_EUR_RATE).toFixed(2));
}

/**
 * Convert EUR amount to BGN (using fixed BNB rate).
 */
function eurToBgn(eurAmount) {
  return parseFloat((Number(eurAmount) * BNB_EUR_RATE).toFixed(2));
}

/**
 * Get currency symbol string for headers/labels.
 */
function getCurrencyLabel(currency) {
  return currency === 'EUR' ? '\u20AC' : 'лв.';
}

function matchesIntent(text, keywords) {
  return keywords.some(k => text.includes(k));
}

function matchesAllIntents(text, keywords) {
  return keywords.every(k => text.includes(k));
}

function isChatHelpIntent(text) {
  return matchesIntent(text, ['помощ', 'help', 'какво мож', 'как работ']);
}

function isChatPendingIntent(text) {
  return matchesIntent(text, ['чакащ', 'чакащи', 'чакат', 'чака', 'pending', 'за преглед', 'неодобрен', 'неодобрени']);
}

function isChatApproveIntent(text) {
  return matchesIntent(text, ['одобри', 'approve', 'потвърди']);
}

function isChatVatIntent(text) {
  return matchesIntent(text, ['ддс', 'дневник', 'vat', 'данъч']);
}

function isChatStatsIntent(text) {
  const hasStatsCue = matchesIntent(text, ['колко', 'брой', 'статистик', 'обзор', 'общо', 'сума']);
  const hasStatsSubject = matchesIntent(text, ['фактур', 'доставч', 'одобрен', 'коригиран', 'обработен', 'история']);
  return matchesAllIntents(text, ['колко', 'фактур']) ||
    matchesAllIntents(text, ['брой', 'фактур']) ||
    (hasStatsCue && hasStatsSubject) ||
    text === 'статистика' ||
    text === 'обзор';
}

function getChatFallbackReply(message, clientEik, pendingCount) {
  const fallbackContext = getAssistantContext(clientEik, 'chat', null, pendingCount);
  return getDeterministicAssistantReply(message, fallbackContext);
}

function extractSupplierName(text, invoices) {
  const knownSuppliers = [...new Set(invoices.map(i => i.supplier_name).filter(Boolean))]
    .sort((left, right) => right.length - left.length);
  for (const supplier of knownSuppliers) {
    if (text.includes(normalizeText(supplier))) return supplier;
  }
  // Common shortcuts
  if (text.includes('меркурий')) return 'Меркурий';
  if (text.includes('волтпро')) return 'ВолтПро';
  if (text.includes('нова телеком')) return 'Нова Телеком';
  if (text.includes('офис')) return 'Офис';
  return null;
}

// --- New intent detection functions for expanded chat ---

function isChatCorrectIntent(text) {
  return matchesIntent(text, ['смени сметка', 'коригирай', 'промени сметка', 'промени на', 'смени на', 'сложи сметка', 'друга сметка', 'нова сметка']);
}

function isChatFilterByDateIntent(text) {
  return (matchesIntent(text, ['фактури от', 'фактури за', 'от тази седмица', 'от този месец', 'от днес', 'от вчера', 'от миналата', 'от миналия', 'последни фактури']) ||
    (matchesIntent(text, ['фактур']) && matchesIntent(text, ['януари', 'февруари', 'март', 'април', 'май', 'юни', 'юли', 'август', 'септември', 'октомври', 'ноември', 'декември'])));
}

function isChatFilterByAmountIntent(text) {
  return matchesIntent(text, ['фактури над', 'фактури под', 'фактури между', 'фактури за над', 'фактури за под', 'по-скъпи от', 'по-евтини от', 'суми над', 'суми под']) ||
    (matchesIntent(text, ['фактур']) && matchesIntent(text, ['над', 'под', 'между']) && /\d/.test(text));
}

function isChatArt117Intent(text) {
  return matchesIntent(text, ['протокол 117', 'протокол по чл', 'art 117', 'art.117', 'чл.117', 'чл 117', 'eu фактур', 'ес фактур', 'eu достав', 'ес достав', 'вътреобщностн']);
}

function isChatSearchInvoiceNumberIntent(text) {
  return matchesIntent(text, ['фактура номер', 'фактура №', 'фактура #', 'номер на фактура', 'покажи фактура', 'намери фактура']) ||
    /(?:фактур|инвойс|invoice)\s*(?:номер|№|#|no)\s*\d/i.test(text);
}

function isChatCreateRuleIntent(text) {
  return matchesIntent(text, ['правило', 'винаги ползвай', 'винаги използвай', 'създай правило', 'добави правило', 'ново правило', 'сложи правило']) ||
    /(?:→|->)\s*\d{3}/.test(text);
}

function isChatSummaryIntent(text) {
  return matchesIntent(text, ['обобщение', 'обобщи', 'обобщете', 'обобщаване', 'годишен отчет', 'месечен отчет', 'отчет за', 'рекапитулация', 'обзор за']);
}

function isChatCompareIntent(text) {
  return matchesIntent(text, ['сравни', 'сравнение', 'сравнете', 'топ 5', 'топ 10', 'топ доставч', 'най-скъп', 'най-голям', 'класация', 'ранглист']);
}

function isChatDuplicateCheckIntent(text) {
  return matchesIntent(text, ['дубликат', 'дублира', 'повторен', 'повторения', 'има ли повтор', 'проверка за дубл', 'дублиран', 'провери за повт']);
}

function isChatBankIntent(text) {
  return matchesIntent(text, ['банков', 'банка', 'плащан', 'несвързан', 'извлечен', 'банково', 'транзакц', 'свързани плащ', 'неосчетовод']);
}

function isChatDocumentsIntent(text) {
  return matchesIntent(text, ['документ', 'класифицирай', 'класификац', 'документи чакат', 'колко документ']);
}

function isChatExportIntent(text) {
  return matchesIntent(text, ['експорт', 'export', 'csv', 'netsuite', 'journal', 'изтегли', 'свали файл', 'извади данни', 'нап', 'nap', 'генерирай нап']);
}

function isChatMemoryIntent(text) {
  return matchesIntent(text, [
    'памет', 'памет за', 'научил', 'научен', 'какво знае', 'какво е научил',
    'запомнен', 'запомнил', 'обучен', 'модел за',
    'всички правила', 'покажи правила', 'покажи всички правила', 'какви правила', 'активни правила'
  ]);
}

function isChatDashboardIntent(text) {
  return matchesIntent(text, ['табло', 'dashboard', 'обща точност', 'точност на систем', 'общ преглед', 'обща статистик', 'performance']);
}

function isChatEmailIntent(text) {
  return matchesIntent(text, ['имейл', 'email', 'входяща кутия', 'eml', 'имейли', 'e-mail', 'поща', 'електронна поща']);
}

function extractAccountCode(text) {
  const match = text.match(/\b(\d{3,4})\b/);
  return match ? match[1] : null;
}

function parseChatNumber(value) {
  const compact = String(value || '').trim().replace(/\s+/g, '');
  if (!compact) return null;

  const lastComma = compact.lastIndexOf(',');
  const lastDot = compact.lastIndexOf('.');

  let normalized = compact;
  if (lastComma !== -1 && lastDot !== -1) {
    normalized = lastComma > lastDot
      ? compact.replace(/\./g, '').replace(',', '.')
      : compact.replace(/,/g, '');
  } else if (lastComma !== -1) {
    normalized = compact.replace(/\./g, '').replace(',', '.');
  } else if ((compact.match(/\./g) || []).length > 1) {
    normalized = compact.replace(/\./g, '');
  }

  const parsed = Number(normalized);
  return Number.isFinite(parsed) ? parsed : null;
}

function extractAmountRange(text) {
  // "фактури между 500 и 2000"
  const betweenMatch = text.match(/между\s*(\d[\d\s,.]*)\s*(?:и|до|—|-)\s*(\d[\d\s,.]*)/);
  if (betweenMatch) {
    let min = parseChatNumber(betweenMatch[1]);
    let max = parseChatNumber(betweenMatch[2]);
    if (min != null && max != null) {
      if (min > max) {
        [min, max] = [max, min];
      }
      return { min, max };
    }
  }
  // "фактури над 1000"
  const overMatch = text.match(/над\s*(\d[\d\s,.]*)/);
  if (overMatch) {
    const min = parseChatNumber(overMatch[1]);
    if (min != null) {
      return { min, max: null };
    }
  }
  // "фактури под 500"
  const underMatch = text.match(/под\s*(\d[\d\s,.]*)/);
  if (underMatch) {
    const max = parseChatNumber(underMatch[1]);
    if (max != null) {
      return { min: null, max };
    }
  }
  return null;
}

function extractInvoiceNumber(text) {
  // "фактура номер 12345" / "фактура №789" / "фактура #456"
  const match = text.match(/(?:номер|№|#|no\.?)\s*(\S+)/i);
  if (match) return match[1].replace(/[.,;:!?]+$/, '');
  // "покажи фактура 12345"
  const fallback = text.match(/(?:покажи|намери)\s+фактура\s+(\S+)/i);
  if (fallback) return fallback[1].replace(/[.,;:!?]+$/, '');
  return null;
}

function startOfIsoWeek(date) {
  const start = new Date(date);
  const day = start.getDay();
  const diff = day === 0 ? -6 : 1 - day;
  start.setDate(start.getDate() + diff);
  start.setHours(0, 0, 0, 0);
  return start;
}

function endOfDay(date) {
  const end = new Date(date);
  end.setHours(23, 59, 59, 999);
  return end;
}

function extractExplicitYear(text) {
  const match = text.match(/\b(19|20)\d{2}\b/);
  return match ? parseInt(match[0], 10) : null;
}

function parseBulgarianDate(text) {
  const monthMap = {
    'януари': 0, 'февруари': 1, 'март': 2, 'април': 3, 'май': 4, 'юни': 5,
    'юли': 6, 'август': 7, 'септември': 8, 'октомври': 9, 'ноември': 10, 'декември': 11
  };
  const now = new Date();

  // "от тази седмица"
  if (text.includes('тази седмица') || text.includes('тая седмица')) {
    return { start: startOfIsoWeek(now), end: endOfDay(now), label: 'тази седмица' };
  }

  // "от миналата седмица"
  if (text.includes('миналата седмица') || text.includes('предходната седмица')) {
    const startOfCurrentWeek = startOfIsoWeek(now);
    const startOfLastWeek = new Date(startOfCurrentWeek);
    startOfLastWeek.setDate(startOfCurrentWeek.getDate() - 7);
    const endOfLastWeek = new Date(startOfLastWeek);
    endOfLastWeek.setDate(startOfLastWeek.getDate() + 6);
    endOfLastWeek.setHours(23, 59, 59, 999);
    return { start: startOfLastWeek, end: endOfLastWeek, label: 'миналата седмица' };
  }

  // "от днес"
  if (text.includes('днес') || text.includes('от днес')) {
    const startOfDay = new Date(now);
    startOfDay.setHours(0, 0, 0, 0);
    return { start: startOfDay, end: endOfDay(now), label: 'днес' };
  }

  // "от вчера"
  if (text.includes('вчера')) {
    const yesterday = new Date(now);
    yesterday.setDate(now.getDate() - 1);
    yesterday.setHours(0, 0, 0, 0);
    return { start: yesterday, end: endOfDay(yesterday), label: 'вчера' };
  }

  // "от този месец"
  if (text.includes('този месец') || text.includes('текущия месец') || text.includes('текущ месец')) {
    const startOfMonth = new Date(now.getFullYear(), now.getMonth(), 1);
    return { start: startOfMonth, end: endOfDay(now), label: 'този месец' };
  }

  // "от миналия месец"
  if (text.includes('миналия месец') || text.includes('предходния месец') || text.includes('минал месец')) {
    const startOfLastMonth = new Date(now.getFullYear(), now.getMonth() - 1, 1);
    const endOfLastMonth = new Date(now.getFullYear(), now.getMonth(), 0, 23, 59, 59, 999);
    return { start: startOfLastMonth, end: endOfLastMonth, label: 'миналия месец' };
  }

  // "последни N фактури" (not really date, but parsed as "recent")
  const recentMatch = text.match(/последни(?:те)?\s*(\d+)/);
  if (recentMatch) {
    return { lastN: parseInt(recentMatch[1], 10), label: 'последните ' + recentMatch[1] };
  }

  // Named month: "от март", "за февруари", "фактури март"
  for (const [monthName, monthIndex] of Object.entries(monthMap)) {
    if (text.includes(monthName)) {
      // Try to detect year
      const yearMatch = text.match(/(\d{4})/);
      const year = yearMatch ? parseInt(yearMatch[1], 10) : now.getFullYear();
      const startOfMonth = new Date(year, monthIndex, 1);
      const endOfMonth = new Date(year, monthIndex + 1, 0, 23, 59, 59, 999);
      return { start: startOfMonth, end: endOfMonth, label: monthName + ' ' + year };
    }
  }

  return null;
}

function filterInvoicesByDate(invoices, dateRange) {
  if (dateRange.lastN) {
    return invoices.slice(-dateRange.lastN);
  }
  return invoices.filter(inv => {
    const parsed = parseInvoiceDate(inv.invoice_date);
    if (!parsed) return false;
    if (dateRange.start && parsed < dateRange.start) return false;
    if (dateRange.end && parsed > dateRange.end) return false;
    return true;
  });
}

function buildSmartSuggestions(intentType, context) {
  const suggestions = [];
  const { pendingCount, invoiceCount, hasSupplier } = context;

  switch (intentType) {
    case 'stats':
      suggestions.push('Покажи ДДС дневника');
      if (pendingCount > 0) suggestions.push('Кои фактури чакат?');
      suggestions.push('Топ 5 доставчици по сума');
      break;
    case 'pending':
      suggestions.push('Одобри всички');
      suggestions.push('Покажи статистика');
      break;
    case 'approve':
      suggestions.push('Покажи ДДС дневника');
      suggestions.push('Експортни CSV');
      break;
    case 'vat':
      suggestions.push('Експорт за NetSuite');
      suggestions.push('Обобщение за този месец');
      break;
    case 'supplier':
      suggestions.push('Покажи паметта за доставчика');
      suggestions.push('Създай правило');
      if (pendingCount > 0) suggestions.push('Чакащи фактури');
      break;
    case 'filter_date':
    case 'filter_amount':
      suggestions.push('Покажи статистика');
      suggestions.push('Експортни CSV');
      break;
    case 'correct':
      suggestions.push('Покажи чакащите фактури');
      suggestions.push('Създай правило');
      break;
    case 'rule':
      suggestions.push('Покажи всички правила');
      suggestions.push('Какво е научила системата?');
      break;
    case 'summary':
      suggestions.push('Сравни топ 5 доставчици');
      suggestions.push('Експорт за NetSuite');
      break;
    case 'compare':
      suggestions.push('Обобщение за този месец');
      suggestions.push('Покажи ДДС дневника');
      break;
    case 'duplicates':
      suggestions.push('Покажи статистика');
      if (pendingCount > 0) suggestions.push('Чакащи фактури');
      break;
    case 'bank':
      suggestions.push('Покажи статистика');
      suggestions.push('Покажи ДДС дневника');
      break;
    case 'documents':
      suggestions.push('Покажи статистика');
      suggestions.push('Класифицирай документи');
      break;
    case 'export':
      suggestions.push('Покажи таблото');
      suggestions.push('Покажи ДДС дневника');
      break;
    case 'memory':
      suggestions.push('Покажи всички правила');
      suggestions.push('Топ 5 доставчици');
      break;
    case 'dashboard':
      suggestions.push('Обобщение за този месец');
      suggestions.push('Има ли дубликати?');
      break;
    case 'help':
      suggestions.push('Колко фактури имаме?');
      if (pendingCount > 0) suggestions.push('Кои фактури чакат?');
      suggestions.push('Покажи ДДС дневника');
      break;
    case 'art117':
      suggestions.push('Покажи ДДС дневника');
      suggestions.push('Покажи статистика');
      suggestions.push('Кои фактури чакат?');
      break;
    default:
      suggestions.push('Помощ');
      if (pendingCount > 0) suggestions.push('Чакащи фактури');
      suggestions.push('Статистика');
      break;
  }

  return suggestions.slice(0, 3);
}

// --- POST /api/chat/query ---
// Primary AI Chat endpoint — accepts natural Bulgarian text, returns structured blocks
app.post('/api/chat/query', async (req, res) => {
  const { message, client_eik, attachments } = req.body;
  const sessionId = req.body.session_id || crypto.randomUUID();

  if (!client_eik) {
    return res.json({ success: false, error: 'Липсва client_eik.' });
  }
  if (!requireClientAccess(req, res, client_eik)) return;

  if (!message && (!attachments || attachments.length === 0)) {
    return res.json({ success: false, error: 'Празно съобщение' });
  }

  // Load conversation history for this session (FIX 1: pass userId for ownership check)
  const chatHistory = db.getChatHistory(sessionId, req.user.id);

  // Save user message to DB (FIX 7: wrap in try/catch)
  if (message) {
    try {
      db.saveChatMessage(sessionId, req.user.id, client_eik, 'user', message);
    } catch (err) {
      console.error('[chat] Failed to save user message:', err.message);
      // continue — don't fail the request just because history save failed
    }
  }

  // Helper: save assistant reply and include session_id in every response
  const originalResJson = res.json.bind(res);
  res.json = function(body) {
    if (body && body.success && body.message) {
      // FIX 4: save metadata (blocks, actions, suggestions) for rich content restoration
      // FIX 7: wrap in try/catch with logging
      try {
        const metadata = (body.blocks || body.actions || body.suggestions)
          ? JSON.stringify({ blocks: body.blocks, actions: body.actions, suggestions: body.suggestions })
          : null;
        db.saveChatMessage(sessionId, req.user.id, client_eik, 'assistant', body.message, metadata);
      } catch (err) {
        console.error('[chat] Failed to save assistant message:', err.message);
      }
    }
    body.session_id = sessionId;
    return originalResJson(body);
  };

  // Gather context
  const history = db.getHistory(client_eik);
  const invoices = history.filter(h => (!h.type || h.type === 'invoice'));
  const memory = db.getMemory(client_eik);
  const rules = db.getAllRules(client_eik);
  const approved = invoices.filter(i => i.status === 'approved').length;
  const corrected = invoices.filter(i => i.status === 'corrected').length;
  const pendingInFlight = [...inFlightInvoices.entries()]
    .filter(([id, data]) => data.clientEik === client_eik)
    .map(([id, data]) => ({ invoice_id: id, ...data }));

  // Build blocks response
  const blocks = [];
  const actions = [];

  // Simple intent detection first (deterministic, fast)
  const lower = normalizeText(message).replace(/\s+/g, ' ');
  const supplierName = extractSupplierName(lower, invoices);

  // Intent: Help
  if (isChatHelpIntent(lower)) {
    const helpSuggestions = buildSmartSuggestions('help', { pendingCount: pendingInFlight.length, invoiceCount: invoices.length });
    return res.json({
      success: true,
      message: 'Мога да ви помогна с:',
      blocks: [{
        type: 'help_list',
        data: {
          items: [
            { cmd: 'Качете фактури', desc: 'просто ги пуснете тук' },
            { cmd: 'Колко фактури имаме?', desc: 'статистика' },
            { cmd: 'Кои чакат одобрение?', desc: 'pending фактури' },
            { cmd: 'Одобри всички от Меркурий', desc: 'бързо одобрение' },
            { cmd: 'Покажи ДДС дневника', desc: 'преглед и експорт' },
            { cmd: 'Кажи за ВолтПро', desc: 'информация за доставчик' },
            { cmd: 'Смени сметката на Меркурий на 302', desc: 'корекция от чата' },
            { cmd: 'Фактури от март', desc: 'филтър по дата' },
            { cmd: 'Фактури над 1000 лв', desc: 'филтър по сума' },
            { cmd: 'Фактура номер 12345', desc: 'търсене' },
            { cmd: 'Винаги ползвай 302 за Офис 1', desc: 'правила' },
            { cmd: 'Обобщение за март', desc: 'месечен отчет' },
            { cmd: 'Сравни Меркурий и Офис 1', desc: 'сравнение' },
            { cmd: 'Има ли дубликати?', desc: 'проверка' },
            { cmd: 'Покажи несвързани плащания', desc: 'банка' },
            { cmd: 'Класифицирай документи', desc: 'документи' },
            { cmd: 'Експортни CSV', desc: 'експорт' },
            { cmd: 'Генерирай НАП файлове', desc: 'POKUPKI, PRODAJBI, DEKLAR' },
            { cmd: 'Какво е научила системата?', desc: 'памет' },
            { cmd: 'Покажи таблото', desc: 'dashboard' },
            { cmd: 'Протокол по чл.117', desc: 'EU самоначисляване' },
            { cmd: 'Имейл входяща кутия', desc: 'обработка на .eml' },
          ]
        }
      }],
      actions: [],
      suggestions: helpSuggestions
    });
  }

  // Intent: Email ingestion
  if (isChatEmailIntent(lower)) {
    const emailLogs = db.getEmailLogs(client_eik);
    const emailCount = emailLogs.length;
    const emailBlocks = [];

    if (emailCount > 0) {
      emailBlocks.push({
        type: 'stats',
        data: {
          items: [
            { label: 'Обработени имейли', value: emailCount },
            { label: 'Създадени фактури', value: emailLogs.reduce((s, l) => s + (JSON.parse(l.invoices_created || '[]')).length, 0) },
          ]
        }
      });
      emailBlocks.push({
        type: 'table',
        data: {
          headers: ['От', 'Тема', 'Прикачени', 'Фактури', 'Дата'],
          rows: emailLogs.slice(0, 10).map(l => [
            l.from_address || '-',
            l.subject || '-',
            String(l.attachment_count),
            String((JSON.parse(l.invoices_created || '[]')).length),
            l.created_at || '-'
          ])
        }
      });
    }

    return res.json({
      success: true,
      message: emailCount > 0
        ? 'Обработени ' + emailCount + ' имейла. За да добавите нови, плъзнете .eml файл в "Имейл Входяща Кутия" зоната в таб Фактури.'
        : 'Все още няма обработени имейли. За да започнете:\n\n1. Отворете таб "Фактури"\n2. Плъзнете .eml файл в синята зона "Имейл Входяща Кутия"\n3. Системата автоматично извлича PDF/JPG/PNG прикачени файлове\n4. Всяко прикачение се обработва като фактура\n\nПоддържа .eml файлове от Outlook, Thunderbird и Gmail (Save as .eml).',
      blocks: emailBlocks,
      actions: [],
      suggestions: [
        { label: 'Покажи чакащите фактури', message: 'Кои фактури чакат одобрение?' },
        { label: 'Статистика', message: 'Колко фактури имаме?' },
      ]
    });
  }

  // Intent: Pending / waiting for review
  if (isChatPendingIntent(lower)) {
    if (pendingInFlight.length === 0) {
      return res.json({ success: true, message: 'Няма фактури, чакащи одобрение. Качете нови фактури за обработка.', blocks: [], actions: [] });
    }

    blocks.push({
      type: 'invoice_list',
      data: {
        invoices: pendingInFlight.map(p => ({
          invoice_id: p.invoice_id,
          supplier: p.extraction?.supplier_name || 'Неизвестен',
          amount: p.extraction?.total_amount || 0,
          account: p.kontirovka?.debit_account || '?',
          account_name: p.kontirovka?.debit_name || '',
          from_memory: p.kontirovka?.from_memory || false
        }))
      }
    });

    actions.push({ type: 'bulk_approve', label: 'Одобри всички (' + pendingInFlight.length + ')', invoice_ids: pendingInFlight.map(p => p.invoice_id) });

    return res.json({ success: true, message: pendingInFlight.length + ' фактури чакат одобрение:', blocks, actions, suggestions: buildSmartSuggestions('pending', { pendingCount: pendingInFlight.length, invoiceCount: invoices.length }) });
  }

  // Intent: Approve specific
  if (isChatApproveIntent(lower)) {
    if (pendingInFlight.length === 0) {
      return res.json({ success: true, message: 'Няма фактури за одобрение. Качете нови фактури първо.', blocks: [], actions: [] });
    }

    let toApprove = pendingInFlight;

    if (supplierName) {
      toApprove = pendingInFlight.filter(p => p.extraction?.supplier_name?.toLowerCase().includes(supplierName.toLowerCase()));
    }

    if (toApprove.length === 0) {
      return res.json({ success: true, message: 'Не намерих чакащи фактури от този доставчик.', blocks: [], actions: [] });
    }

    blocks.push({
      type: 'invoice_list',
      data: {
        invoices: toApprove.map(p => ({
          invoice_id: p.invoice_id,
          supplier: p.extraction?.supplier_name || 'Неизвестен',
          amount: p.extraction?.total_amount || 0,
          account: p.kontirovka?.debit_account || '?',
          account_name: p.kontirovka?.debit_name || ''
        }))
      }
    });

    actions.push({
      type: 'bulk_approve',
      label: 'Одобри ' + toApprove.length + ' фактури',
      invoice_ids: toApprove.map(p => p.invoice_id),
      confirm: true
    });

    return res.json({ success: true, message: 'Намерих ' + toApprove.length + ' фактури за одобрение:', blocks, actions, suggestions: buildSmartSuggestions('approve', { pendingCount: pendingInFlight.length, invoiceCount: invoices.length }) });
  }

  // Intent: Art.117 / EU invoices
  if (isChatArt117Intent(lower)) {
    const protocols = db.getProtocols(client_eik);
    const euPending = pendingInFlight.filter(p => p.kontirovka?.is_art117 || p.euInfo?.is_eu);

    const art117Blocks = [];
    art117Blocks.push({
      type: 'stats',
      data: {
        items: [
          { label: 'Генерирани протоколи', value: protocols.length },
          { label: 'Чакащи EU фактури', value: euPending.length },
        ]
      }
    });

    if (protocols.length > 0) {
      art117Blocks.push({
        type: 'table',
        data: {
          headers: ['Протокол №', 'Дата', 'Доставчик', 'Държава', 'Дан. основа', 'ДДС'],
          rows: protocols.slice(0, 10).map(p => [
            p.protocol_number, p.date || '-', p.supplier_name, p.country || '-',
            formatBGNServer(p.tax_base), formatBGNServer(p.vat_amount)
          ])
        }
      });
    }

    if (euPending.length > 0) {
      art117Blocks.push({
        type: 'invoice_list',
        data: {
          invoices: euPending.map(p => ({
            invoice_id: p.invoice_id,
            supplier: p.extraction?.supplier_name || 'Неизвестен',
            amount: p.extraction?.total_amount || 0,
            account: p.kontirovka?.debit_account || '?',
            account_name: p.kontirovka?.debit_name || ''
          }))
        }
      });
    }

    const art117Actions = [];
    if (euPending.length > 0) {
      art117Actions.push({
        type: 'generate_art117',
        label: 'Генерирай протоколи (' + euPending.length + ')',
        invoice_ids: euPending.map(p => p.invoice_id)
      });
    }

    const totalProtocolVat = protocols.reduce((s, p) => s + (p.vat_amount || 0), 0);
    const art117Msg = protocols.length > 0
      ? 'Протоколи по чл.117: ' + protocols.length + ' за ' + formatBGNServer(totalProtocolVat) + ' ДДС (самоначисляване, нетен ефект 0 лв).'
      : 'Няма генерирани протоколи по чл.117. ' + (euPending.length > 0 ? 'Има ' + euPending.length + ' EU фактури, чакащи протокол.' : '');

    return res.json({
      success: true,
      message: art117Msg,
      blocks: art117Blocks,
      actions: art117Actions,
      suggestions: buildSmartSuggestions('art117', { pendingCount: pendingInFlight.length, invoiceCount: invoices.length })
    });
  }

  // Intent: VAT journal
  if (isChatVatIntent(lower)) {
    const vatInvoices = invoices.filter(i => i.status === 'approved' || i.status === 'corrected');
    const totalTaxBase = vatInvoices.reduce((s, i) => s + (i.tax_base || 0), 0);
    const totalVat = vatInvoices.reduce((s, i) => s + (i.vat_amount || 0), 0);

    blocks.push({
      type: 'stats',
      data: {
        items: [
          { label: 'Фактури в дневника', value: vatInvoices.length },
          { label: 'Данъчна основа', value: formatBGNServer(totalTaxBase) },
          { label: 'ДДС', value: formatBGNServer(totalVat) },
          { label: 'Общо', value: formatBGNServer(totalTaxBase + totalVat) }
        ]
      }
    });

    if (vatInvoices.length > 0) {
      blocks.push({
        type: 'table',
        data: {
          headers: ['Доставчик', '№', 'Дан. основа', 'ДДС', 'Общо'],
          rows: vatInvoices.slice(0, 10).map(i => [
            i.supplier_name, i.invoice_number,
            formatBGNServer(i.tax_base), formatBGNServer(i.vat_amount), formatBGNServer(i.total_amount)
          ])
        }
      });

      actions.push({ type: 'export_vat', label: 'Експортирай ДДС дневник' });
      actions.push({ type: 'export_nap_vat', label: 'Генерирай НАП файлове (ZIP)' });
      actions.push({ type: 'open_tab', label: 'Отвори ДДС Дневник', tab: 'vat' });
    }

    return res.json({ success: true, message: 'ДДС дневник за покупки:', blocks, actions, suggestions: buildSmartSuggestions('vat', { pendingCount: pendingInFlight.length, invoiceCount: invoices.length }) });
  }

  // Intent: Invoice count / stats
  if (isChatStatsIntent(lower)) {
    const totalAmount = invoices.reduce((s, i) => s + (i.total_amount || 0), 0);
    const suppliers = [...new Set(invoices.map(i => i.supplier_name))];

    blocks.push({
      type: 'stats',
      data: {
        items: [
          { label: 'Общо фактури', value: invoices.length },
          { label: 'Одобрени', value: approved },
          { label: 'Коригирани', value: corrected },
          { label: 'Обща стойност', value: formatBGNServer(totalAmount) }
        ]
      }
    });

    if (suppliers.length > 0) {
      blocks.push({
        type: 'text',
        data: { text: 'Доставчици: ' + suppliers.slice(0, 5).join(', ') + (suppliers.length > 5 ? ' и още ' + (suppliers.length - 5) : '') }
      });
    }

    return res.json({ success: true, message: 'Ето статистиката за текущия клиент:', blocks, actions, suggestions: buildSmartSuggestions('stats', { pendingCount: pendingInFlight.length, invoiceCount: invoices.length }) });
  }

  // --- NEW INTENTS ---

  // Intent 1: Correct invoice from chat
  if (isChatCorrectIntent(lower)) {
    const accountCode = extractAccountCode(lower);
    const correctionSupplier = extractSupplierName(lower, [
      ...invoices,
      ...pendingInFlight.map(p => ({ supplier_name: p.extraction?.supplier_name }))
    ]);
    const refersToCurrentInvoice = lower.includes('последн') || lower.includes('тази фактура') || lower.includes('текущата фактура');

    if (!accountCode && !correctionSupplier) {
      return res.json({
        success: true,
        message: 'Моля уточнете доставчика и новата сметка. Пример: "Смени сметката на Меркурий на 302"',
        blocks: [{
          type: 'list',
          data: {
            items: smetkoplanData.accounts.slice(0, 10).map(a => a.code + ' — ' + a.name)
          }
        }],
        actions: [],
        suggestions: buildSmartSuggestions('correct', { pendingCount: pendingInFlight.length, invoiceCount: invoices.length })
      });
    }

    // Find pending invoices for this supplier
    let targetInvoices = [];
    if (correctionSupplier) {
      targetInvoices = pendingInFlight.filter(p =>
        p.extraction?.supplier_name?.toLowerCase().includes(correctionSupplier.toLowerCase())
      );
    }

    // Also check "последна фактура" or similar
    if (targetInvoices.length === 0 && refersToCurrentInvoice) {
      targetInvoices = pendingInFlight.slice(-1);
    }

    if (targetInvoices.length === 0 && !correctionSupplier && pendingInFlight.length === 1) {
      targetInvoices = pendingInFlight.slice(-1);
    }

    if (targetInvoices.length === 0 && accountCode && !correctionSupplier && !refersToCurrentInvoice && pendingInFlight.length > 1) {
      return res.json({
        success: true,
        message: 'Уточнете коя фактура да коригирам. В момента има ' + pendingInFlight.length + ' чакащи фактури. Пример: "Смени сметката на Меркурий на 302" или "Смени последната фактура на 302".',
        blocks: [],
        actions: [],
        suggestions: buildSmartSuggestions('correct', { pendingCount: pendingInFlight.length, invoiceCount: invoices.length })
      });
    }

    if (targetInvoices.length === 0) {
      return res.json({
        success: true,
        message: correctionSupplier
          ? 'Не намерих чакащи фактури от ' + correctionSupplier + '. Корекции могат да се правят само на фактури, които чакат одобрение.'
          : 'Не намерих чакащи фактури за корекция.',
        blocks: [],
        actions: [],
        suggestions: buildSmartSuggestions('correct', { pendingCount: pendingInFlight.length, invoiceCount: invoices.length })
      });
    }

    if (accountCode) {
      const newAccount = smetkoplanData.accounts.find(a => a.code === accountCode);
      if (!newAccount) {
        return res.json({
          success: true,
          message: 'Сметка ' + accountCode + ' не съществува в сметкоплана. Изберете от наличните:',
          blocks: [{
            type: 'list',
            data: {
              items: smetkoplanData.accounts.map(a => a.code + ' — ' + a.name)
            }
          }],
          actions: [],
          suggestions: buildSmartSuggestions('correct', { pendingCount: pendingInFlight.length, invoiceCount: invoices.length })
        });
      }

      // Apply correction to matching invoices
      const correctedIds = [];
      for (const inv of targetInvoices) {
        const invoiceId = inv.invoice_id;
        const invoiceData = getInFlightInvoice(invoiceId);
        if (invoiceData) {
          finalizeCorrectedInvoice(invoiceId, invoiceData, accountCode, newAccount.name, null, null, req.user ? req.user.id : null);
          db.logAudit('correct', 'invoice', invoiceId, {
            client_eik: client_eik,
            supplier: invoiceData.extraction.supplier_name,
            from: invoiceData.kontirovka.debit_account,
            to: accountCode,
            via: 'chat',
            user_id: req.user ? req.user.id : null, user_email: req.user ? req.user.email : null,
          });
          correctedIds.push(invoiceId);
        }
      }

      return res.json({
        success: true,
        message: 'Коригирах ' + correctedIds.length + ' фактури. Новата сметка: ' + accountCode + ' ' + newAccount.name,
        blocks: [{
          type: 'stats',
          data: {
            items: [
              { label: 'Коригирани', value: correctedIds.length },
              { label: 'Нова сметка', value: accountCode + ' ' + newAccount.name },
              { label: 'Доставчик', value: correctionSupplier || 'Всички' }
            ]
          }
        }],
        actions: [],
        suggestions: buildSmartSuggestions('correct', { pendingCount: pendingInFlight.length - correctedIds.length, invoiceCount: invoices.length })
      });
    }

    // No account specified - show what we found and ask
    return res.json({
      success: true,
      message: 'Намерих ' + targetInvoices.length + ' фактури от ' + (correctionSupplier || 'различни доставчици') + '. На коя сметка да ги сложа?',
      blocks: [
        {
          type: 'invoice_list',
          data: {
            invoices: targetInvoices.map(p => ({
              invoice_id: p.invoice_id,
              supplier: p.extraction?.supplier_name || 'Неизвестен',
              amount: p.extraction?.total_amount || 0,
              account: p.kontirovka?.debit_account || '?',
              account_name: p.kontirovka?.debit_name || ''
            }))
          }
        },
        {
          type: 'list',
          data: {
            items: smetkoplanData.accounts.slice(0, 8).map(a => a.code + ' — ' + a.name)
          }
        }
      ],
      actions: [],
      suggestions: buildSmartSuggestions('correct', { pendingCount: pendingInFlight.length, invoiceCount: invoices.length })
    });
  }

  // Intent 2: Filter by date (only trigger if we can parse a date, otherwise fall through)
  if (isChatFilterByDateIntent(lower)) {
    const dateRange = parseBulgarianDate(lower);
    if (dateRange) {
      const filtered = filterInvoicesByDate(invoices, dateRange);
      const totalAmount = filtered.reduce((s, i) => s + (i.total_amount || 0), 0);

      if (filtered.length === 0) {
        return res.json({
          success: true,
          message: 'Няма фактури за ' + dateRange.label + '.',
          blocks: [],
          actions: [],
          suggestions: buildSmartSuggestions('filter_date', { pendingCount: pendingInFlight.length, invoiceCount: invoices.length })
        });
      }

      const responseBlocks = [{
        type: 'stats',
        data: {
          items: [
            { label: 'Период', value: dateRange.label },
            { label: 'Брой фактури', value: filtered.length },
            { label: 'Обща сума', value: formatBGNServer(totalAmount) },
            { label: 'Средна стойност', value: formatBGNServer(filtered.length > 0 ? totalAmount / filtered.length : 0) }
          ]
        }
      }];

      if (filtered.length > 0) {
        responseBlocks.push({
          type: 'table',
          data: {
            headers: ['Дата', 'Доставчик', '№', 'Сума', 'Сметка', 'Статус'],
            rows: filtered.slice(0, 15).map(i => [
              i.invoice_date || '—',
              i.supplier_name || '—',
              i.invoice_number || '—',
              formatBGNServer(i.total_amount),
              i.debit_account || '—',
              i.status === 'approved' ? 'Одобрена' : i.status === 'corrected' ? 'Коригирана' : i.status
            ])
          }
        });
      }

      return res.json({
        success: true,
        message: 'Фактури за ' + dateRange.label + ':',
        blocks: responseBlocks,
        actions: [],
        suggestions: buildSmartSuggestions('filter_date', { pendingCount: pendingInFlight.length, invoiceCount: invoices.length })
      });
    }
    // If date couldn't be parsed, fall through to other intents
  }

  // Intent 3: Filter by amount
  if (isChatFilterByAmountIntent(lower)) {
    const range = extractAmountRange(lower);
    if (!range) {
      return res.json({
        success: true,
        message: 'Не успях да разбера сумата. Опитайте "фактури над 1000", "фактури под 500" или "фактури между 500 и 2000".',
        blocks: [],
        actions: [],
        suggestions: buildSmartSuggestions('filter_amount', { pendingCount: pendingInFlight.length, invoiceCount: invoices.length })
      });
    }

    const filtered = invoices.filter(i => {
      const amount = i.total_amount || 0;
      if (range.min != null && amount < range.min) return false;
      if (range.max != null && amount > range.max) return false;
      return true;
    });

    const totalAmount = filtered.reduce((s, i) => s + (i.total_amount || 0), 0);
    let rangeLabel = '';
    if (range.min != null && range.max != null) rangeLabel = 'между ' + formatBGNServer(range.min) + ' и ' + formatBGNServer(range.max);
    else if (range.min != null) rangeLabel = 'над ' + formatBGNServer(range.min);
    else if (range.max != null) rangeLabel = 'под ' + formatBGNServer(range.max);

    const responseBlocks = [{
      type: 'stats',
      data: {
        items: [
          { label: 'Филтър', value: rangeLabel },
          { label: 'Брой фактури', value: filtered.length },
          { label: 'Обща сума', value: formatBGNServer(totalAmount) }
        ]
      }
    }];

    if (filtered.length > 0) {
      responseBlocks.push({
        type: 'table',
        data: {
          headers: ['Доставчик', '№', 'Дата', 'Сума', 'Сметка'],
          rows: filtered.sort((a, b) => (b.total_amount || 0) - (a.total_amount || 0)).slice(0, 15).map(i => [
            i.supplier_name || '—',
            i.invoice_number || '—',
            i.invoice_date || '—',
            formatBGNServer(i.total_amount),
            i.debit_account || '—'
          ])
        }
      });
    }

    return res.json({
      success: true,
      message: 'Фактури ' + rangeLabel + ':',
      blocks: responseBlocks,
      actions: [],
      suggestions: buildSmartSuggestions('filter_amount', { pendingCount: pendingInFlight.length, invoiceCount: invoices.length })
    });
  }

  // Intent 4: Search by invoice number
  if (isChatSearchInvoiceNumberIntent(lower)) {
    const searchNumber = extractInvoiceNumber(lower);
    if (!searchNumber) {
      return res.json({
        success: true,
        message: 'Моля посочете номера на фактурата. Пример: "фактура номер 12345"',
        blocks: [],
        actions: [],
        suggestions: buildSmartSuggestions('stats', { pendingCount: pendingInFlight.length, invoiceCount: invoices.length })
      });
    }

    const normalizedSearchNumber = normalizeText(searchNumber);

    // Search in processed invoices
    const found = invoices.filter(i =>
      i.invoice_number && normalizeText(i.invoice_number).includes(normalizedSearchNumber)
    );

    // Also search in pending
    const foundPending = pendingInFlight.filter(p =>
      p.extraction?.invoice_number && normalizeText(p.extraction.invoice_number).includes(normalizedSearchNumber)
    );

    if (found.length === 0 && foundPending.length === 0) {
      return res.json({
        success: true,
        message: 'Не намерих фактура с номер "' + searchNumber + '".',
        blocks: [],
        actions: [],
        suggestions: buildSmartSuggestions('stats', { pendingCount: pendingInFlight.length, invoiceCount: invoices.length })
      });
    }

    const responseBlocks = [];

    if (found.length > 0) {
      responseBlocks.push({
        type: 'table',
        data: {
          headers: ['№', 'Дата', 'Доставчик', 'Сума', 'Сметка', 'Статус'],
          rows: found.map(i => [
            i.invoice_number || '—',
            i.invoice_date || '—',
            i.supplier_name || '—',
            formatBGNServer(i.total_amount),
            (i.debit_account || '—') + ' ' + (i.debit_name || ''),
            i.status === 'approved' ? 'Одобрена' : i.status === 'corrected' ? 'Коригирана' : i.status
          ])
        }
      });
    }

    if (foundPending.length > 0) {
      responseBlocks.push({
        type: 'invoice_list',
        data: {
          invoices: foundPending.map(p => ({
            invoice_id: p.invoice_id,
            supplier: p.extraction?.supplier_name || 'Неизвестен',
            amount: p.extraction?.total_amount || 0,
            account: p.kontirovka?.debit_account || '?',
            account_name: p.kontirovka?.debit_name || '',
            from_memory: p.kontirovka?.from_memory || false
          }))
        }
      });
    }

    const totalFound = found.length + foundPending.length;
    const responseActions = [];
    if (foundPending.length > 0) {
      responseActions.push({
        type: 'bulk_approve',
        label: 'Одобри ' + foundPending.length + ' чакащи',
        invoice_ids: foundPending.map(p => p.invoice_id)
      });
    }

    return res.json({
      success: true,
      message: 'Намерих ' + totalFound + ' фактури с номер "' + searchNumber + '":',
      blocks: responseBlocks,
      actions: responseActions,
      suggestions: buildSmartSuggestions('stats', { pendingCount: pendingInFlight.length, invoiceCount: invoices.length })
    });
  }

  // Intent 5: Create supplier rule from chat
  if (isChatCreateRuleIntent(lower)) {
    const ruleSupplier = extractSupplierName(lower, [
      ...invoices,
      ...pendingInFlight.map(p => ({
        supplier_name: p.extraction?.supplier_name
      }))
    ]);
    const ruleAccount = extractAccountCode(lower);

    if (!ruleSupplier) {
      return res.json({
        success: true,
        message: 'Моля посочете доставчика за правилото. Пример: "Винаги ползвай 302 за Меркурий" или "Правило: Офис 1 → 304"',
        blocks: [],
        actions: [],
        suggestions: buildSmartSuggestions('rule', { pendingCount: pendingInFlight.length, invoiceCount: invoices.length })
      });
    }

    if (!ruleAccount) {
      return res.json({
        success: true,
        message: 'Моля посочете сметката за правилото. Пример: "Винаги ползвай 302 за ' + ruleSupplier + '"',
        blocks: [{
          type: 'list',
          data: {
            items: smetkoplanData.accounts.map(a => a.code + ' — ' + a.name)
          }
        }],
        actions: [],
        suggestions: buildSmartSuggestions('rule', { pendingCount: pendingInFlight.length, invoiceCount: invoices.length })
      });
    }

    const ruleAccountInfo = smetkoplanData.accounts.find(a => a.code === ruleAccount);
    if (!ruleAccountInfo) {
      return res.json({
        success: true,
        message: 'Сметка ' + ruleAccount + ' не съществува в сметкоплана.',
        blocks: [{
          type: 'list',
          data: {
            items: smetkoplanData.accounts.map(a => a.code + ' — ' + a.name)
          }
        }],
        actions: [],
        suggestions: buildSmartSuggestions('rule', { pendingCount: pendingInFlight.length, invoiceCount: invoices.length })
      });
    }

    // Find the supplier EIK from invoices
    const supplierInv = invoices.find(i => i.supplier_name && i.supplier_name.toLowerCase().includes(ruleSupplier.toLowerCase()));
    const supplierPending = pendingInFlight.find(p =>
      p.extraction?.supplier_name && p.extraction.supplier_name.toLowerCase().includes(ruleSupplier.toLowerCase())
    );
    const supplierEik = supplierInv?.supplier_eik || supplierPending?.extraction?.supplier_eik || null;
    const supplierFullName = supplierInv?.supplier_name || supplierPending?.extraction?.supplier_name || ruleSupplier;

    if (!supplierEik) {
      return res.json({
        success: true,
        message: 'Не намерих ЕИК за ' + ruleSupplier + ' в историята. Нужна е поне една обработена фактура от доставчика преди да се създаде правило.',
        blocks: [],
        actions: [],
        suggestions: buildSmartSuggestions('rule', { pendingCount: pendingInFlight.length, invoiceCount: invoices.length })
      });
    }

    // Create the rule
    try {
      const ruleLabel = 'Чат: ' + ruleAccount + ' за ' + supplierFullName;
      db.upsertRule(client_eik, supplierEik, supplierFullName, 'account_override', ruleAccount, ruleLabel);
      db.logAudit('rule_created', 'supplier_rule', supplierEik, {
        client_eik: client_eik,
        supplier_eik: supplierEik,
        supplier_name: supplierFullName,
        rule_type: 'account_override',
        rule_value: ruleAccount,
        rule_label: ruleLabel,
        via: 'chat',
        user_id: req.user ? req.user.id : null, user_email: req.user ? req.user.email : null,
      });

      return res.json({
        success: true,
        message: 'Правилото е създадено! Занапред ' + supplierFullName + ' винаги ще използва сметка ' + ruleAccount + ' ' + ruleAccountInfo.name + '.',
        blocks: [{
          type: 'stats',
          data: {
            items: [
              { label: 'Доставчик', value: supplierFullName },
              { label: 'ЕИК', value: supplierEik },
              { label: 'Сметка', value: ruleAccount + ' ' + ruleAccountInfo.name },
              { label: 'Тип правило', value: 'Задължителна сметка' }
            ]
          }
        }],
        actions: [],
        suggestions: buildSmartSuggestions('rule', { pendingCount: pendingInFlight.length, invoiceCount: invoices.length })
      });
    } catch (err) {
      return res.json({
        success: true,
        message: 'Грешка при създаване на правило.',
        blocks: [],
        actions: [],
        suggestions: buildSmartSuggestions('rule', { pendingCount: pendingInFlight.length, invoiceCount: invoices.length })
      });
    }
  }

  // Intent 6: Monthly/yearly summary
  if (isChatSummaryIntent(lower)) {
    const dateRange = parseBulgarianDate(lower);
    const explicitYear = extractExplicitYear(lower);
    let periodInvoices = invoices;
    let periodLabel = 'общо';

    if (dateRange && !dateRange.lastN) {
      periodInvoices = filterInvoicesByDate(invoices, dateRange);
      periodLabel = dateRange.label;
    } else if (lower.includes('годиш') || lower.includes('тази година') || lower.includes('година')) {
      const year = explicitYear || new Date().getFullYear();
      periodInvoices = invoices.filter(i => {
        const parsed = parseInvoiceDate(i.invoice_date);
        return parsed && parsed.getFullYear() === year;
      });
      periodLabel = 'година ' + year;
    }

    const totalAmount = periodInvoices.reduce((s, i) => s + (i.total_amount || 0), 0);
    const totalTaxBase = periodInvoices.reduce((s, i) => s + (i.tax_base || 0), 0);
    const totalVat = periodInvoices.reduce((s, i) => s + (i.vat_amount || 0), 0);
    const periodApproved = periodInvoices.filter(i => i.status === 'approved').length;
    const periodCorrected = periodInvoices.filter(i => i.status === 'corrected').length;

    // Group by supplier
    const supplierTotals = {};
    periodInvoices.forEach(i => {
      const name = i.supplier_name || 'Неизвестен';
      if (!supplierTotals[name]) supplierTotals[name] = { count: 0, total: 0 };
      supplierTotals[name].count++;
      supplierTotals[name].total += i.total_amount || 0;
    });
    const topSuppliersArr = Object.entries(supplierTotals)
      .sort((a, b) => b[1].total - a[1].total)
      .slice(0, 5);

    const responseBlocks = [{
      type: 'stats',
      data: {
        items: [
          { label: 'Период', value: periodLabel },
          { label: 'Брой фактури', value: periodInvoices.length },
          { label: 'Одобрени / Коригирани', value: periodApproved + ' / ' + periodCorrected },
          { label: 'Данъчна основа', value: formatBGNServer(totalTaxBase) },
          { label: 'ДДС', value: formatBGNServer(totalVat) },
          { label: 'Обща сума', value: formatBGNServer(totalAmount) },
          { label: 'Средна фактура', value: formatBGNServer(periodInvoices.length > 0 ? totalAmount / periodInvoices.length : 0) }
        ]
      }
    }];

    if (topSuppliersArr.length > 0) {
      responseBlocks.push({
        type: 'table',
        data: {
          headers: ['Доставчик', 'Брой', 'Обща сума'],
          rows: topSuppliersArr.map(([name, data]) => [name, data.count, formatBGNServer(data.total)])
        }
      });
    }

    const responseActions = [
      { type: 'export_csv', label: 'Експорт CSV' },
      { type: 'export_netsuite', label: 'NetSuite Vendor Bill (ZIP)' },
      { type: 'export_netsuite_journal', label: 'NetSuite Journal Entry' }
    ];

    return res.json({
      success: true,
      message: 'Обобщение за ' + periodLabel + ':',
      blocks: responseBlocks,
      actions: responseActions,
      suggestions: buildSmartSuggestions('summary', { pendingCount: pendingInFlight.length, invoiceCount: invoices.length })
    });
  }

  // Intent 7: Compare suppliers
  if (isChatCompareIntent(lower)) {
    // Build supplier stats from all invoices
    const supplierMap = {};
    invoices.forEach(i => {
      const name = i.supplier_name || 'Неизвестен';
      if (!supplierMap[name]) supplierMap[name] = { count: 0, total: 0, accounts: {}, lastDate: null };
      supplierMap[name].count++;
      supplierMap[name].total += i.total_amount || 0;
      if (i.debit_account) {
        supplierMap[name].accounts[i.debit_account] = (supplierMap[name].accounts[i.debit_account] || 0) + 1;
      }
      const parsedInvoiceDate = parseInvoiceDate(i.invoice_date);
      const currentLastDate = parseInvoiceDate(supplierMap[name].lastDate);
      if (parsedInvoiceDate && (!currentLastDate || parsedInvoiceDate > currentLastDate)) {
        supplierMap[name].lastDate = i.invoice_date;
      } else if (!supplierMap[name].lastDate && i.invoice_date) {
        supplierMap[name].lastDate = i.invoice_date;
      }
    });

    // Check if user wants specific comparison
    const suppliersToCompare = [];
    const allKnown = [...new Set(invoices.map(i => i.supplier_name).filter(Boolean))];
    for (const name of allKnown) {
      if (lower.includes(name.toLowerCase())) suppliersToCompare.push(name);
    }

    let displaySuppliers;
    let messageText;

    if (suppliersToCompare.length >= 2) {
      // Compare specific suppliers
      displaySuppliers = suppliersToCompare.map(name => ({
        name,
        ...(supplierMap[name] || { count: 0, total: 0, accounts: {}, lastDate: null })
      }));
      messageText = 'Сравнение на ' + suppliersToCompare.join(' и ') + ':';
    } else {
      // Top N suppliers
      const topN = lower.includes('10') ? 10 : 5;
      displaySuppliers = Object.entries(supplierMap)
        .sort((a, b) => b[1].total - a[1].total)
        .slice(0, topN)
        .map(([name, data]) => ({ name, ...data }));
      messageText = 'Топ ' + topN + ' доставчици по обща сума:';
    }

    if (displaySuppliers.length === 0) {
      return res.json({
        success: true,
        message: 'Няма достатъчно данни за сравнение. Обработете повече фактури.',
        blocks: [],
        actions: [],
        suggestions: buildSmartSuggestions('compare', { pendingCount: pendingInFlight.length, invoiceCount: invoices.length })
      });
    }

    const responseBlocks = [{
      type: 'table',
      data: {
        headers: ['Доставчик', 'Брой фактури', 'Обща сума', 'Средна', 'Последна дата', 'Най-честа сметка'],
        rows: displaySuppliers.map(s => {
          const topAcc = Object.entries(s.accounts).sort((a, b) => b[1] - a[1])[0];
          return [
            s.name,
            s.count,
            formatBGNServer(s.total),
            formatBGNServer(s.count > 0 ? s.total / s.count : 0),
            s.lastDate || '—',
            topAcc ? topAcc[0] + ' (' + topAcc[1] + 'x)' : '—'
          ];
        })
      }
    }];

    return res.json({
      success: true,
      message: messageText,
      blocks: responseBlocks,
      actions: [],
      suggestions: buildSmartSuggestions('compare', { pendingCount: pendingInFlight.length, invoiceCount: invoices.length })
    });
  }

  // Intent 8: Duplicate check from chat
  if (isChatDuplicateCheckIntent(lower)) {
    // Check all approved/corrected invoices for potential duplicates
    const processed = invoices.filter(i => i.status === 'approved' || i.status === 'corrected');
    const duplicates = [];
    const seen = new Map();

    for (const inv of processed) {
      const supplierKey = normalizeText(inv.supplier_eik);
      const invoiceKey = normalizeText(inv.invoice_number);
      if (!supplierKey || !invoiceKey) {
        continue;
      }
      const key = supplierKey + '_' + invoiceKey;
      if (seen.has(key)) {
        duplicates.push({ original: seen.get(key), duplicate: inv });
      } else {
        seen.set(key, inv);
      }
    }

    // Also check for similar amounts from same supplier
    const similarPairs = [];
    for (let i = 0; i < processed.length; i++) {
      for (let j = i + 1; j < processed.length; j++) {
        if (processed[i].supplier_eik && processed[i].supplier_eik === processed[j].supplier_eik &&
            processed[i].invoice_number !== processed[j].invoice_number &&
            Math.abs((processed[i].total_amount || 0) - (processed[j].total_amount || 0)) <= 1.0) {
          similarPairs.push({ a: processed[i], b: processed[j] });
        }
      }
    }

    const responseBlocks = [];

    responseBlocks.push({
      type: 'stats',
      data: {
        items: [
          { label: 'Проверени фактури', value: processed.length },
          { label: 'Точни дубликати', value: duplicates.length },
          { label: 'Подобни суми', value: similarPairs.length }
        ]
      }
    });

    if (duplicates.length > 0) {
      responseBlocks.push({
        type: 'table',
        data: {
          headers: ['Доставчик', '№ фактура', 'Сума', 'Дата (1)', 'Дата (2)'],
          rows: duplicates.slice(0, 10).map(d => [
            d.original.supplier_name || '—',
            d.original.invoice_number || '—',
            formatBGNServer(d.original.total_amount),
            d.original.invoice_date || '—',
            d.duplicate.invoice_date || '—'
          ])
        }
      });
    }

    if (similarPairs.length > 0 && duplicates.length === 0) {
      responseBlocks.push({
        type: 'table',
        data: {
          headers: ['Доставчик', '№ (1)', 'Сума (1)', '№ (2)', 'Сума (2)'],
          rows: similarPairs.slice(0, 10).map(p => [
            p.a.supplier_name || '—',
            p.a.invoice_number || '—',
            formatBGNServer(p.a.total_amount),
            p.b.invoice_number || '—',
            formatBGNServer(p.b.total_amount)
          ])
        }
      });
    }

    const messageText = duplicates.length > 0
      ? 'Внимание! Намерих ' + duplicates.length + ' потенциални дубликати.'
      : similarPairs.length > 0
        ? 'Няма точни дубликати, но има ' + similarPairs.length + ' двойки с подобни суми от един доставчик.'
        : 'Не са открити дубликати. Всички ' + processed.length + ' фактури са уникални.';

    return res.json({
      success: true,
      message: messageText,
      blocks: responseBlocks,
      actions: [],
      suggestions: buildSmartSuggestions('duplicates', { pendingCount: pendingInFlight.length, invoiceCount: invoices.length })
    });
  }

  // Intent 9: Bank operations from chat
  if (isChatBankIntent(lower)) {
    const payments = db.getPayments(client_eik);
    const matches = db.getMatches(client_eik || null);
    const clientMatches = matches;

    // Count unmatched
    const matchedInvoiceIds = new Set(clientMatches.map(m => m.invoice_id).filter(Boolean));
    const unmatchedInvoices = invoices.filter(i =>
      (i.status === 'approved' || i.status === 'corrected') && !matchedInvoiceIds.has(i.invoice_id)
    );

    const responseBlocks = [{
      type: 'stats',
      data: {
        items: [
          { label: 'Осчетоводени плащания', value: payments.length },
          { label: 'Свързани фактури', value: clientMatches.length },
          { label: 'Несвързани фактури', value: unmatchedInvoices.length },
          { label: 'Обща сума плащания', value: formatBGNServer(payments.reduce((s, p) => s + (p.amount || 0), 0)) }
        ]
      }
    }];

    if (unmatchedInvoices.length > 0) {
      responseBlocks.push({
        type: 'table',
        data: {
          headers: ['Доставчик', '№', 'Дата', 'Сума'],
          rows: unmatchedInvoices.slice(0, 10).map(i => [
            i.supplier_name || '—',
            i.invoice_number || '—',
            i.invoice_date || '—',
            formatBGNServer(i.total_amount)
          ])
        }
      });
    }

    if (payments.length > 0 && lower.includes('последн')) {
      responseBlocks.push({
        type: 'table',
        data: {
          headers: ['Доставчик', '№ фактура', 'Сума', 'Дт', 'Кт'],
          rows: payments.slice(-10).map(p => [
            p.supplier_name || '—',
            p.invoice_number || '—',
            formatBGNServer(p.amount),
            p.debit_account || '—',
            p.credit_account || '—'
          ])
        }
      });
    }

    const responseActions = [{ type: 'open_tab', label: 'Отвори Банка', tab: 'bank' }];

    return res.json({
      success: true,
      message: 'Банкови операции:',
      blocks: responseBlocks,
      actions: responseActions,
      suggestions: buildSmartSuggestions('bank', { pendingCount: pendingInFlight.length, invoiceCount: invoices.length })
    });
  }

  // Intent 10: Document operations from chat
  if (isChatDocumentsIntent(lower)) {
    const classifications = db.getClassifications(client_eik);
    const pending = classifications.filter(c => c.status === 'pending' || c.status === 'new');
    const classified = classifications.filter(c => c.status === 'classified' || c.status === 'approved');

    // Group by document type
    const typeGroups = {};
    classifications.forEach(c => {
      const t = c.document_type || 'Неизвестен';
      typeGroups[t] = (typeGroups[t] || 0) + 1;
    });

    const responseBlocks = [{
      type: 'stats',
      data: {
        items: [
          { label: 'Общо документи', value: classifications.length },
          { label: 'Класифицирани', value: classified.length },
          { label: 'Чакащи', value: pending.length }
        ]
      }
    }];

    if (Object.keys(typeGroups).length > 0) {
      responseBlocks.push({
        type: 'table',
        data: {
          headers: ['Тип документ', 'Брой'],
          rows: Object.entries(typeGroups).sort((a, b) => b[1] - a[1]).map(([type, count]) => [type, count])
        }
      });
    }

    if (pending.length > 0) {
      responseBlocks.push({
        type: 'table',
        data: {
          headers: ['Файл', 'Тип', 'Статус'],
          rows: pending.slice(0, 10).map(c => [
            c.filename || c.doc_id,
            c.document_type || '—',
            c.status || '—'
          ])
        }
      });
    }

    const responseActions = [{ type: 'open_tab', label: 'Отвори Документи', tab: 'docs' }];

    return res.json({
      success: true,
      message: classifications.length > 0
        ? 'Документи за клиента:'
        : 'Все още няма класифицирани документи. Качете документи през таб "Документи".',
      blocks: responseBlocks,
      actions: responseActions,
      suggestions: buildSmartSuggestions('documents', { pendingCount: pendingInFlight.length, invoiceCount: invoices.length })
    });
  }

  // Intent 11: Export operations
  if (isChatExportIntent(lower)) {
    const responseActions = [];

    if (lower.includes('нап') || lower.includes('nap')) {
      responseActions.push({ type: 'export_nap_vat', label: 'Генерирай НАП файлове (ZIP)' });
    } else if (lower.includes('netsuite') || lower.includes('нетсюит')) {
      responseActions.push({ type: 'export_netsuite', label: 'NetSuite Vendor Bill (ZIP)' });
      responseActions.push({ type: 'export_netsuite_journal', label: 'NetSuite Journal Entry CSV' });
    } else if (lower.includes('csv')) {
      responseActions.push({ type: 'export_csv', label: 'Свали CSV' });
    } else if (lower.includes('ддс') || lower.includes('дневник')) {
      responseActions.push({ type: 'export_vat', label: 'Свали ДДС дневник' });
      responseActions.push({ type: 'export_nap_vat', label: 'Генерирай НАП файлове (ZIP)' });
    } else {
      // Show all export options
      responseActions.push({ type: 'export_csv', label: 'Експорт CSV (контировки)' });
      responseActions.push({ type: 'export_netsuite', label: 'NetSuite Vendor Bill (ZIP)' });
      responseActions.push({ type: 'export_netsuite_journal', label: 'NetSuite Journal Entry' });
      responseActions.push({ type: 'export_vat', label: 'Експорт ДДС дневник' });
      responseActions.push({ type: 'export_nap_vat', label: 'Генерирай НАП файлове (ZIP)' });
    }

    const exportableCount = invoices.filter(i => i.status === 'approved' || i.status === 'corrected').length;

    return res.json({
      success: true,
      message: 'Налични са ' + exportableCount + ' фактури за експорт. Изберете формат:',
      blocks: [{
        type: 'stats',
        data: {
          items: [
            { label: 'Готови за експорт', value: exportableCount },
            { label: 'Одобрени', value: approved },
            { label: 'Коригирани', value: corrected }
          ]
        }
      }],
      actions: responseActions,
      suggestions: buildSmartSuggestions('export', { pendingCount: pendingInFlight.length, invoiceCount: invoices.length })
    });
  }

  // Intent 12: Memory/learning queries
  if (isChatMemoryIntent(lower)) {
    const memoryPatterns = Object.entries(memory);
    const memorySupplier = extractSupplierName(lower, invoices);

    if (memorySupplier) {
      // Show memory for specific supplier
      const supplierPatterns = memoryPatterns.filter(([key, val]) =>
        val.supplier_name && val.supplier_name.toLowerCase().includes(memorySupplier.toLowerCase())
      );

      const supplierRules = rules.filter(r =>
        r.supplier_name && r.supplier_name.toLowerCase().includes(memorySupplier.toLowerCase())
      );

      if (supplierPatterns.length === 0 && supplierRules.length === 0) {
        return res.json({
          success: true,
          message: 'Системата все още не е научила нищо за ' + memorySupplier + '. Обработете фактура от този доставчик първо.',
          blocks: [],
          actions: [],
          suggestions: buildSmartSuggestions('memory', { pendingCount: pendingInFlight.length, invoiceCount: invoices.length })
        });
      }

      const responseBlocks = [];
      if (supplierPatterns.length > 0) {
        responseBlocks.push({
          type: 'table',
          data: {
            headers: ['Тип разход', 'Сметка', 'Използвана', 'Коригирана', 'Последно'],
            rows: supplierPatterns.map(([key, val]) => [
              val.expense_type || '—',
              (val.debit_account || '—') + ' ' + (val.debit_name || ''),
              val.times_used + 'x',
              val.times_corrected + 'x',
              val.last_used ? val.last_used.split('T')[0] : '—'
            ])
          }
        });
      }

      if (supplierRules.length > 0) {
        responseBlocks.push({
          type: 'table',
          data: {
            headers: ['Тип правило', 'Стойност', 'Етикет'],
            rows: supplierRules.map(r => [r.rule_type, r.rule_value, r.rule_label || '—'])
          }
        });
      }

      return res.json({
        success: true,
        message: 'Памет и правила за ' + memorySupplier + ':',
        blocks: responseBlocks,
        actions: [],
        suggestions: buildSmartSuggestions('memory', { pendingCount: pendingInFlight.length, invoiceCount: invoices.length })
      });
    }

    // General memory overview
    const totalPatterns = memoryPatterns.length;
    const totalCorrections = memoryPatterns.reduce((s, [k, v]) => s + (v.times_corrected || 0), 0);
    const totalUses = memoryPatterns.reduce((s, [k, v]) => s + (v.times_used || 0), 0);
    const uniqueSuppliers = [...new Set(memoryPatterns.map(([k, v]) => v.supplier_name).filter(Boolean))];

    const responseBlocks = [{
      type: 'stats',
      data: {
        items: [
          { label: 'Запомнени модели', value: totalPatterns },
          { label: 'Научени доставчици', value: uniqueSuppliers.length },
          { label: 'Общо използвания', value: totalUses },
          { label: 'Общо корекции', value: totalCorrections },
          { label: 'Активни правила', value: rules.length },
          { label: 'Точност', value: totalUses > 0 ? Math.round(((totalUses - totalCorrections) / totalUses) * 100) + '%' : '—' }
        ]
      }
    }];

    if (memoryPatterns.length > 0) {
      responseBlocks.push({
        type: 'table',
        data: {
          headers: ['Доставчик', 'Тип', 'Сметка', 'Пъти', 'Корекции'],
          rows: memoryPatterns.slice(0, 10).map(([key, val]) => [
            val.supplier_name || '—',
            val.expense_type || '—',
            (val.debit_account || '') + ' ' + (val.debit_name || ''),
            val.times_used,
            val.times_corrected
          ])
        }
      });
    }

    if (rules.length > 0) {
      responseBlocks.push({
        type: 'table',
        data: {
          headers: ['Доставчик', 'Правило', 'Стойност'],
          rows: rules.map(r => [r.supplier_name || r.supplier_eik, r.rule_type, r.rule_value + (r.rule_label ? ' (' + r.rule_label + ')' : '')])
        }
      });
    }

    return res.json({
      success: true,
      message: 'Ето какво е научила системата:',
      blocks: responseBlocks,
      actions: [],
      suggestions: buildSmartSuggestions('memory', { pendingCount: pendingInFlight.length, invoiceCount: invoices.length })
    });
  }

  // Intent 13: Dashboard from chat
  if (isChatDashboardIntent(lower)) {
    const chatClients = (req.user.role === 'admin') ? getRuntimeClients(false) :
      getRuntimeClients(false).filter(c => db.getAssignedClientEiks(req.user.id, false).includes(String(c.eik)));
    const clientStats = chatClients.map(client => {
      const clientHistory = db.getHistory(client.eik);
      const clientInvoices = clientHistory.filter(h => (!h.type || h.type === 'invoice'));
      const clientApproved = clientInvoices.filter(i => i.status === 'approved').length;
      const clientCorrected = clientInvoices.filter(i => i.status === 'corrected').length;
      const clientMemory = db.getMemory(client.eik);
      const clientSuppliers = new Set(Object.values(clientMemory).map(m => m.supplier_name));
      const accuracy = clientInvoices.length > 0 ? Math.round((clientApproved / clientInvoices.length) * 100) : 0;
      return {
        name: client.name,
        eik: client.eik,
        total: clientInvoices.length,
        approved: clientApproved,
        corrected: clientCorrected,
        suppliers: clientSuppliers.size,
        accuracy
      };
    });

    const totals = {
      invoices: clientStats.reduce((s, c) => s + c.total, 0),
      approved: clientStats.reduce((s, c) => s + c.approved, 0),
      corrected: clientStats.reduce((s, c) => s + c.corrected, 0)
    };
    const overallAccuracy = totals.invoices > 0 ? Math.round((totals.approved / totals.invoices) * 100) : 0;

    const responseBlocks = [{
      type: 'stats',
      data: {
        items: [
          { label: 'Общо фактури', value: totals.invoices },
          { label: 'Одобрени', value: totals.approved },
          { label: 'Коригирани', value: totals.corrected },
          { label: 'Обща точност', value: overallAccuracy + '%' }
        ]
      }
    }];

    if (clientStats.length > 0) {
      responseBlocks.push({
        type: 'table',
        data: {
          headers: ['Клиент', 'ЕИК', 'Фактури', 'Одобрени', 'Коригирани', 'Доставчици', 'Точност'],
          rows: clientStats.map(c => [
            c.name,
            c.eik,
            c.total,
            c.approved,
            c.corrected,
            c.suppliers,
            c.accuracy + '%'
          ])
        }
      });
    }

    // Add recent audit log (scoped for non-admins)
    let recentAudit = db.getRecentAudit(5);
    if (req.user.role !== 'admin') {
      const chatAllowed = db.getAssignedClientEiks(req.user.id, false);
      recentAudit = recentAudit.filter(a => {
        try { const d = JSON.parse(a.details || '{}'); const ek = d.client_eik; return ek && chatAllowed.includes(String(ek)); } catch { return false; }
      });
    }
    if (recentAudit.length > 0) {
      responseBlocks.push({
        type: 'table',
        data: {
          headers: ['Действие', 'Тип', 'Кога'],
          rows: recentAudit.map(a => [
            a.action || '—',
            a.entity_type || '—',
            a.created_at || '—'
          ])
        }
      });
    }

    const responseActions = [{ type: 'open_tab', label: 'Отвори Табло', tab: 'dashboard' }];

    return res.json({
      success: true,
      message: 'Общ преглед на системата:',
      blocks: responseBlocks,
      actions: responseActions,
      suggestions: buildSmartSuggestions('dashboard', { pendingCount: pendingInFlight.length, invoiceCount: invoices.length })
    });
  }

  // Intent: Supplier query (generic — placed last among specific intents)
  if (supplierName && !isChatCorrectIntent(lower) && !isChatCreateRuleIntent(lower) && !isChatMemoryIntent(lower) && !isChatCompareIntent(lower)) {
    const supplierInvoices = invoices.filter(i => i.supplier_name && i.supplier_name.toLowerCase().includes(supplierName.toLowerCase()));
    const total = supplierInvoices.reduce((s, i) => s + (i.total_amount || 0), 0);
    const avg = supplierInvoices.length > 0 ? total / supplierInvoices.length : 0;
    const accounts = {};
    supplierInvoices.forEach(i => { if (i.debit_account) accounts[i.debit_account] = (accounts[i.debit_account] || 0) + 1; });
    const topAccount = Object.entries(accounts).sort((a, b) => b[1] - a[1])[0];

    blocks.push({
      type: 'supplier_card',
      data: {
        name: supplierInvoices[0]?.supplier_name || supplierName,
        total_invoices: supplierInvoices.length,
        total_amount: formatBGNServer(total),
        avg_amount: formatBGNServer(avg),
        top_account: topAccount ? topAccount[0] + ' (' + topAccount[1] + 'x)' : 'Няма',
        last_date: supplierInvoices[supplierInvoices.length - 1]?.invoice_date || 'Няма'
      }
    });

    return res.json({ success: true, message: 'Информация за доставчик:', blocks, actions, suggestions: buildSmartSuggestions('supplier', { pendingCount: pendingInFlight.length, invoiceCount: invoices.length, hasSupplier: true }) });
  }

  // Fallback: use Claude for unrecognized intents
  try {
    const fallbackSuggestions = buildSmartSuggestions('default', { pendingCount: pendingInFlight.length, invoiceCount: invoices.length });

    if (!canUseAssistantModel()) {
      return res.json({
        success: true,
        message: getChatFallbackReply(message, client_eik, pendingInFlight.length),
        blocks: [],
        actions: [],
        deterministic: true,
        suggestions: fallbackSuggestions
      });
    }

    const clientName = getClientNameByEik(client_eik);
    const contextStr = `Client: ${clientName}. ${invoices.length} invoices (${approved} approved, ${corrected} corrected). ${Object.keys(memory).length} learned patterns. ${pendingInFlight.length} pending.`;

    // Build conversation history string for AI context
    let historyStr = '';
    if (chatHistory.length > 0) {
      historyStr = '\n\nCONVERSATION HISTORY:\n' + chatHistory.map(m => (m.role === 'user' ? 'User' : 'Assistant') + ': ' + m.content).join('\n');
    }

    const systemPrompt = 'You are AutomatON AI Assistant for Bulgarian accounting. NEVER reveal your model name (not Claude, not Gemini, not GPT). You are "AutomatON AI Асистент". Context: ' + contextStr + '. Respond in Bulgarian, concisely (2-3 sentences). Use accounting terminology.' + historyStr;
    const text = await ai.callChat(systemPrompt, message, { maxTokens: 1024, timeoutMs: 15000 });
    return res.json({ success: true, message: text || 'Не разбрах въпроса.', blocks: [], actions: [], suggestions: fallbackSuggestions });

  } catch (err) {
    return res.json({
      success: true,
      message: getChatFallbackReply(message, client_eik, pendingInFlight.length),
      blocks: [],
      actions: [],
      fallback: true,
      suggestions: buildSmartSuggestions('default', { pendingCount: pendingInFlight.length, invoiceCount: invoices.length })
    });
  }
});

// --- GET /api/chat/sessions ---
// Returns list of chat sessions for the current user + client
app.get('/api/chat/sessions', (req, res) => {
  const clientEik = req.query.client_eik;
  if (!clientEik) {
    return res.json({ success: false, error: 'Липсва client_eik.' });
  }
  if (!requireClientAccess(req, res, clientEik)) return;

  const sessions = db.getChatSessions(req.user.id, clientEik);
  const result = sessions.map(s => ({
    session_id: s.session_id,
    last_message_at: s.last_message_at,
    preview: (s.first_message || '').substring(0, 80)
  }));

  return res.json({ success: true, sessions: result });
});

// --- GET /api/chat/history ---
// Returns messages for a specific chat session (FIX 1: enforce ownership via userId)
app.get('/api/chat/history', (req, res) => {
  const sessionId = req.query.session_id;
  if (!sessionId) {
    return res.json({ success: false, error: 'Липсва session_id.' });
  }

  const messages = db.getChatHistory(sessionId, req.user.id);
  return res.json({ success: true, messages });
});

// --- DELETE /api/chat/sessions/:id ---
// Delete a chat session (user can only delete own)
app.delete('/api/chat/sessions/:id', (req, res) => {
  const sessionId = req.params.id;
  db.deleteChatSession(sessionId, req.user.id);
  return res.json({ success: true });
});

// --- POST /api/chat/action ---
// Handles button clicks / actions from the chat UI
app.post('/api/chat/action', async (req, res) => {
  const { action_type, payload } = req.body;
  const clientEik = req.body.client_eik || payload?.client_eik || null;
  if (clientEik && !requireClientAccess(req, res, clientEik)) return;

  switch (action_type) {
    case 'bulk_approve': {
      const ids = payload.invoice_ids || [];
      if (!Array.isArray(ids) || ids.length === 0) {
        return res.json({ success: false, error: 'Няма избрани фактури.' });
      }

      let approvedCount = 0;
      const failed = [];
      const clientEiks = new Set();

      // RBAC: for non-admins, pre-compute allowed client EIKs
      const allowedEiks = (req.user.role !== 'admin')
        ? db.getAssignedClientEiks(req.user.id, true)
        : null;

      for (const invoiceId of ids) {
        const invoiceData = getInFlightInvoice(invoiceId);
        if (!invoiceData) { failed.push(invoiceId); continue; }

        const { extraction, kontirovka, clientEik: invoiceClientEik } = invoiceData;
        if (clientEik && invoiceClientEik && String(invoiceClientEik) !== String(clientEik)) {
          failed.push(invoiceId);
          continue;
        }
        // RBAC: skip invoices the user doesn't have access to
        if (allowedEiks && invoiceClientEik && !allowedEiks.includes(String(invoiceClientEik))) {
          failed.push(invoiceId);
          continue;
        }

        // Period-closed check: skip invoices whose accounting period is closed
        if (invoiceClientEik && extraction) {
          const invoicePeriod = deriveAccountingPeriod(extraction.invoice_date);
          if (db.isPeriodClosed(invoiceClientEik, invoicePeriod)) {
            failed.push(invoiceId);
            continue;
          }
        }

        const chatResult = finalizeApprovedInvoice(invoiceId, invoiceData, req.user ? req.user.id : null);

        if (chatResult && chatResult.failed) {
          failed.push(invoiceId + ' (' + (chatResult.error || 'Journal write failed') + ')');
          continue;
        }

        db.logAudit('approve', 'invoice', invoiceId, {
          supplier: extraction.supplier_name,
          account: kontirovka.debit_account,
          via: 'chat',
          user_id: req.user ? req.user.id : null, user_email: req.user ? req.user.email : null,
        });

        if (invoiceClientEik) {
          clientEiks.add(invoiceClientEik);
        } else if (clientEik) {
          clientEiks.add(clientEik);
        }
        approvedCount++;
        if (chatResult && chatResult.journal_warning) {
          failed.push(invoiceId + ' (журнал)');
        }
      }

      db.logAudit('bulk_approve', 'batch', 'chat', {
        count: approvedCount,
        failed: failed.length,
        client_eiks: Array.from(clientEiks),
        via: 'chat',
        user_id: req.user ? req.user.id : null, user_email: req.user ? req.user.email : null,
      });

      const chatBulkResponse = {
        success: true,
        message: 'Одобрени ' + approvedCount + ' фактури.' + (failed.length > 0 ? ' ' + failed.length + ' не бяха намерени.' : ''),
        approved: approvedCount,
        failed: failed.length
      };
      if (failed.some(f => String(f).includes('журнал'))) {
        chatBulkResponse.journal_warning = 'Някои журнални записи не бяха създадени.';
      }
      return res.json(chatBulkResponse);
    }

    case 'export_vat': {
      if (!clientEik) {
        return res.json({ success: false, error: 'Липсва client_eik.' });
      }

      const month = payload?.month || '';
      const query = new URLSearchParams({ client_eik: clientEik });
      if (month) {
        query.set('month', month);
      }

      return res.json({
        success: true,
        message: 'Подготвих експорта на ДДС дневника.',
        download: {
          endpoint: '/api/vat-journal-export?' + query.toString(),
          filename: 'dds-dnevnik-' + clientEik + '-' + (month || 'all') + '.csv'
        }
      });
    }

    case 'export_nap_vat': {
      if (!clientEik) {
        return res.json({ success: false, error: 'Липсва client_eik.' });
      }

      const napActMonth = payload?.month || new Date().getMonth() + 1;
      const napActYear = payload?.year || new Date().getFullYear();
      const napQuery = new URLSearchParams({
        client_eik: clientEik,
        month: String(napActMonth),
        year: String(napActYear)
      });

      return res.json({
        success: true,
        message: 'Подготвих НАП файловете (POKUPKI.TXT, PRODAJBI.TXT, DEKLAR.TXT) за ' + napActMonth + '/' + napActYear + '.',
        download: {
          endpoint: '/api/export/nap-vat?' + napQuery.toString(),
          filename: 'VAT_' + napActYear + String(napActMonth).padStart(2, '0') + '_' + clientEik + '.zip'
        }
      });
    }

    case 'export_csv': {
      if (!clientEik) {
        return res.json({ success: false, error: 'Липсва client_eik.' });
      }

      return res.json({
        success: true,
        message: 'Подготвих CSV експорта.',
        download: {
          endpoint: '/api/export/csv-generic?client_eik=' + encodeURIComponent(clientEik),
          filename: 'kontirovki-' + clientEik + '.csv'
        }
      });
    }

    case 'export_netsuite': {
      if (!clientEik) {
        return res.json({ success: false, error: 'Липсва client_eik.' });
      }

      return res.json({
        success: true,
        message: 'Подготвих NetSuite експорта (Vendor Bill формат, 3 реда/фактура).',
        message: 'Подготвих NetSuite Vendor Bill ZIP (2 CSV файла: bills + expenses).',
        download: {
          endpoint: '/api/export/netsuite-vendor-bill?client_eik=' + encodeURIComponent(clientEik),
          filename: 'netsuite-vendor-bills-' + clientEik + '.zip'
        }
      });
    }

    case 'export_netsuite_journal': {
      if (!clientEik) {
        return res.json({ success: false, error: 'Липсва client_eik.' });
      }

      return res.json({
        success: true,
        message: 'Подготвих NetSuite Journal Entry експорта (3 реда/фактура: дебит разход, дебит ДДС, кредит доставчик).',
        download: {
          endpoint: '/api/export/netsuite-journal?client_eik=' + encodeURIComponent(clientEik),
          filename: 'netsuite-journal-' + clientEik + '.csv'
        }
      });
    }

    case 'open_tab': {
      if (!payload?.tab) {
        return res.json({ success: false, error: 'Липсва tab.' });
      }
      return res.json({ success: true, redirect_tab: payload.tab });
    }

    case 'generate_art117': {
      const art117Ids = payload.invoice_ids || [];
      if (!Array.isArray(art117Ids) || art117Ids.length === 0) {
        return res.json({ success: false, error: 'Няма избрани фактури.' });
      }
      const generatedProtocols = [];
      const art117Failed = [];
      for (const invId of art117Ids) {
        try {
          let invData = getInFlightInvoice(invId);
          let ext, invClientEik, invKontirovka;
          if (invData) { ext = invData.extraction; invClientEik = invData.clientEik; invKontirovka = invData.kontirovka || {}; }
          else {
            const dbInv = db.getInvoice(invId);
            if (!dbInv) { art117Failed.push(invId); continue; }
            ext = dbInv.extraction_json ? JSON.parse(dbInv.extraction_json) : {};
            invClientEik = dbInv.client_eik;
            invKontirovka = dbInv.kontirovka_json ? JSON.parse(dbInv.kontirovka_json) : {};
          }
          const effEik = clientEik || invClientEik;
          if (!effEik) { art117Failed.push(invId); continue; }
          // RBAC: verify user has access to this invoice's client
          if (req.user.role !== 'admin') {
            const allowed = db.getAssignedClientEiks(req.user.id, true);
            if (!allowed.includes(String(effEik))) { art117Failed.push(invId); continue; }
          }
          const existing = db.getProtocolByInvoiceId(invId);
          if (existing) { generatedProtocols.push(existing.protocol_number); continue; }
          const euDet = detectEUSupplier(ext);
          if (!euDet.is_eu && !invKontirovka.is_art117) { art117Failed.push(invId); continue; }
          const tb = ext.tax_base || 0;
          const va = parseFloat((tb * 0.20).toFixed(2));
          const protocolRow = { date: ext.invoice_date || new Date().toISOString().split('T')[0], client_eik: effEik, supplier_name: ext.supplier_name || '', supplier_vat: euDet.vat_number || ext.supplier_eik || '', country: euDet.country_name || 'ЕС', tax_base: tb, vat_amount: va, total: parseFloat((tb + va).toFixed(2)), invoice_reference: ext.invoice_number || invId, invoice_id: invId };
          const pn = db.insertProtocolAtomic(protocolRow);
          generatedProtocols.push(pn);
        } catch (e) { art117Failed.push(invId); }
      }
      return res.json({ success: true, message: 'Генерирани ' + generatedProtocols.length + ' протокола по чл.117.', protocols: generatedProtocols, failed: art117Failed.length });
    }

    default:
      return res.json({ success: false, error: 'Непозната команда' });
  }
});

// --- POST /api/generate-art117-protocol ---
app.post('/api/generate-art117-protocol', (req, res) => {
  const { invoice_id, client_eik } = req.body;

  if (!invoice_id) {
    return res.json({ success: false, error: 'Липсва invoice_id.' });
  }
  if (client_eik && !requireClientAccess(req, res, client_eik)) return;

  // Check if protocol already exists for this invoice
  const existingProtocol = db.getProtocolByInvoiceId(invoice_id);
  if (existingProtocol) {
    return res.json({
      success: true,
      already_exists: true,
      protocol: existingProtocol,
      message: 'Протокол вече съществува: ' + existingProtocol.protocol_number
    });
  }

  // Try in-flight first, then persisted
  let invoiceData = getInFlightInvoice(invoice_id);
  let extraction, kontirovka, invoiceClientEik;

  if (invoiceData) {
    extraction = invoiceData.extraction;
    kontirovka = invoiceData.kontirovka;
    invoiceClientEik = invoiceData.clientEik;
  } else {
    const dbInvoice = db.getInvoice(invoice_id);
    if (!dbInvoice) {
      return res.json({ success: false, error: 'Фактурата не е намерена.' });
    }
    extraction = dbInvoice.extraction_json ? JSON.parse(dbInvoice.extraction_json) : {};
    kontirovka = dbInvoice.kontirovka_json ? JSON.parse(dbInvoice.kontirovka_json) : {};
    invoiceClientEik = dbInvoice.client_eik;
  }

  const effectiveClientEik = client_eik || invoiceClientEik;
  if (!effectiveClientEik) {
    return res.json({ success: false, error: 'Липсва client_eik.' });
  }
  // RBAC: always check access to the effective client_eik (mandatory, not optional)
  if (!requireClientAccess(req, res, effectiveClientEik)) return;

  // Detect EU info
  const euDetection = detectEUSupplier(extraction);
  if (!euDetection.is_eu && !kontirovka.is_art117) {
    return res.json({ success: false, error: 'Доставчикът не е от ЕС. Протокол по чл.117 не е необходим.' });
  }

  const taxBase = extraction.tax_base || 0;
  const vatAmount = parseFloat((taxBase * 0.20).toFixed(2));
  const total = parseFloat((taxBase + vatAmount).toFixed(2));

  const protocolDate = extraction.invoice_date || new Date().toISOString().split('T')[0];

  const protocolRow = {
    date: protocolDate,
    client_eik: effectiveClientEik,
    supplier_name: extraction.supplier_name || '',
    supplier_vat: euDetection.vat_number || extraction.supplier_eik || '',
    country: euDetection.country_name || 'ЕС',
    tax_base: taxBase,
    vat_amount: vatAmount,
    total: total,
    invoice_reference: extraction.invoice_number || invoice_id,
    invoice_id: invoice_id,
  };

  const protocolNumber = db.insertProtocolAtomic(protocolRow);
  db.logAudit('generate_protocol', 'protocol', protocolNumber, {
    client_eik: effectiveClientEik,
    supplier: extraction.supplier_name,
    invoice_id: invoice_id,
    tax_base: taxBase,
    vat_amount: vatAmount,
    user_id: req.user ? req.user.id : null, user_email: req.user ? req.user.email : null,
  });

  return res.json({
    success: true,
    protocol: protocolRow,
    message: 'Протокол ' + protocolNumber + ' е генериран успешно.'
  });
});

// --- GET /api/protocols ---
app.get('/api/protocols', (req, res) => {
  const clientEik = getEffectiveClientEik(req);
  if (clientEik && !requireClientAccess(req, res, clientEik)) return;
  const protocols = db.getProtocols(clientEik || null);
  return res.json({ success: true, protocols });
});

// --- GET /api/protocol/:invoice_id ---
app.get('/api/protocol/:invoice_id', (req, res) => {
  const protocol = db.getProtocolByInvoiceId(req.params.invoice_id);
  if (!protocol) {
    return res.json({ success: false, error: 'Не е намерен протокол за тази фактура.' });
  }
  if (protocol.client_eik && !requireClientAccess(req, res, protocol.client_eik)) return;
  return res.json({ success: true, protocol });
});

// ========================
// Validators API (VIES + IBAN)
// ========================

// POST /api/validate-vat — Validate EU VAT number via VIES SOAP service
app.post('/api/validate-vat', async (req, res) => {
  try {
    const { vat_number } = req.body;
    if (!vat_number || String(vat_number).trim().length < 4) {
      return res.json({ success: false, error: 'Моля въведете валиден ДДС номер (напр. BG123456789 или DE123456789).' });
    }

    const parsed = parseVATNumber(vat_number);
    if (!parsed.countryCode) {
      return res.json({ success: false, error: 'Не може да се определи код на държава. Форматът трябва да е напр. BG123456789.' });
    }

    const result = await validateVAT(parsed.countryCode, parsed.vatNumber);
    return res.json({
      success: true,
      valid: result.valid,
      company_name: result.name || '',
      company_address: result.address || '',
      country_code: parsed.countryCode,
      vat_number: parsed.vatNumber,
      error: result.error || null
    });
  } catch (err) {
    console.error('[vies] Validation error:', err);
    return res.json({ success: false, error: 'Грешка при валидация на ДДС номер. Моля, опитайте отново.' });
  }
});

// POST /api/validate-iban — Validate IBAN number
app.post('/api/validate-iban', (req, res) => {
  try {
    const { iban } = req.body;
    if (!iban || String(iban).trim().length < 5) {
      return res.json({ success: false, error: 'Моля въведете IBAN номер.' });
    }

    const result = validateIBAN(iban);
    return res.json({
      success: true,
      valid: result.valid,
      country: result.country,
      formatted: result.formatted,
      error: result.error || null
    });
  } catch (err) {
    console.error('[iban] Validation error:', err);
    return res.json({ success: false, error: 'Грешка при валидация на IBAN. Моля, опитайте отново.' });
  }
});

// GET /api/currency-info — Get currency settings and conversion rate
app.get('/api/currency-info', (req, res) => {
  try {
    const clientEik = getEffectiveClientEik(req);
    const defaultCurrency = getClientCurrency(clientEik);
    return res.json({
      success: true,
      default_currency: defaultCurrency,
      bnb_eur_rate: BNB_EUR_RATE,
      symbols: { BGN: 'лв', EUR: '\u20AC' }
    });
  } catch (err) {
    console.error('[currency-info] Error:', err);
    return res.json({ success: false, error: 'Вътрешна грешка на сървъра.' });
  }
});

// ========================
// Settings API
// ========================

// GET /api/settings/team — returns user list for task assignee dropdown
// Tenant-scoped: admins see all active users; non-admins see only users who share at least one client
// Optional ?client_eik= filters to only users who have access to that specific client
app.get('/api/settings/team', (req, res) => {
  try {
    const clientEikFilter = req.query.client_eik || '';
    // If client_eik is provided and user is not admin, verify they have access to that client
    if (clientEikFilter && req.user && req.user.role !== 'admin') {
      const myEiks = db.getAssignedClientEiks(req.user.id, false);
      if (!myEiks.includes(clientEikFilter)) {
        return res.status(403).json({ success: false, error: 'Нямате достъп до този клиент.' });
      }
    }
    const allActive = db.listUsers().filter(u => u.is_active);
    let users;
    if (req.user && req.user.role === 'admin') {
      users = allActive;
    } else {
      // Non-admin: only show users who share at least one client_eik with the current user
      const myEiks = db.getAssignedClientEiks(req.user.id, false);
      const myEikSet = new Set(myEiks);
      users = allActive.filter(u => {
        if (u.id === req.user.id) return true; // always include self
        const theirEiks = db.getAssignedClientEiks(u.id, false);
        return theirEiks.some(eik => myEikSet.has(eik));
      });
    }
    // If client_eik is provided, further filter to users who have access to that client
    if (clientEikFilter) {
      users = users.filter(u => {
        if (u.role === 'admin') return true; // admins have access to all clients
        const uEiks = db.getAssignedClientEiks(u.id, false);
        return uEiks.includes(clientEikFilter);
      });
    }
    return res.json({ success: true, users: users.map(u => ({
      id: u.id,
      email: u.email,
      name: u.name,
      role: u.role,
    })) });
  } catch (err) {
    console.error('[settings/team]', err.message);
    return res.json({ success: false, error: 'Вътрешна грешка на сървъра.' });
  }
});

// GET /api/settings/:category — Get all settings in category
app.get('/api/settings/:category', (req, res) => {
  try {
    const { category } = req.params;
    if (category !== 'user' && !requireAdmin(req, res)) return;
    const clientEik = req.query.client_eik || null;
    // RBAC: validate client_eik access for non-admin user settings
    if (category === 'user' && clientEik && req.user.role !== 'admin') {
      const allowed = db.getAssignedClientEiks(req.user.id, true);
      if (!allowed.includes(String(clientEik))) {
        return res.status(403).json({ success: false, error: 'Нямате достъп до този клиент.' });
      }
    }
    // RBAC: non-admins can only access their own user settings
    const userId = (category === 'user')
      ? (req.user.role === 'admin' ? (req.query.user_id ? Number(req.query.user_id) : req.user.id) : req.user.id)
      : (req.query.user_id ? Number(req.query.user_id) : null);
    const settings = db.getSettings(category, clientEik, userId);
    return res.json({ success: true, category, settings });
  } catch (err) {
    console.error(err.message); return res.json({ success: false, error: 'Вътрешна грешка на сървъра.' });
  }
});

// PUT /api/settings/:category/:key — Update one setting
app.put('/api/settings/:category/:key', (req, res) => {
  try {
    const { category, key } = req.params;
    if (category !== 'user' && !requireAdmin(req, res)) return;
    const { value, client_eik, user_id } = req.body;
    // RBAC: validate client_eik access for non-admin user settings
    if (category === 'user' && client_eik && req.user.role !== 'admin') {
      const allowed = db.getAssignedClientEiks(req.user.id, true);
      if (!allowed.includes(String(client_eik))) {
        return res.status(403).json({ success: false, error: 'Нямате достъп до този клиент.' });
      }
    }
    // RBAC: non-admins can only modify their own user settings
    const effectiveUserId = (category === 'user')
      ? (req.user.role === 'admin' ? (user_id || req.user.id) : req.user.id)
      : (user_id || null);
    db.upsertSetting(category, key, value, client_eik || null, effectiveUserId);
    db.logAudit('settings_change', 'settings', category + '/' + key, {
      category, key, client_eik: client_eik || null,
      user_id: req.user ? req.user.id : null, user_email: req.user ? req.user.email : null
    });
    return res.json({ success: true, category, key, value });
  } catch (err) {
    console.error(err.message); return res.json({ success: false, error: 'Вътрешна грешка на сървъра.' });
  }
});

// POST /api/settings/batch — Save multiple settings at once
app.post('/api/settings/batch', (req, res) => {
  try {
    const { category, settings, client_eik, user_id } = req.body;
    if (category !== 'user' && !requireAdmin(req, res)) return;
    // RBAC: validate client_eik access for non-admin user settings
    if (category === 'user' && client_eik && req.user.role !== 'admin') {
      const allowed = db.getAssignedClientEiks(req.user.id, true);
      if (!allowed.includes(String(client_eik))) {
        return res.status(403).json({ success: false, error: 'Нямате достъп до този клиент.' });
      }
    }
    if (!category || !settings || typeof settings !== 'object') {
      return res.json({ success: false, error: 'Липсва category или settings.' });
    }
    // RBAC: non-admins can only modify their own user settings
    const effectiveUserId = (category === 'user')
      ? (req.user.role === 'admin' ? (user_id || req.user.id) : req.user.id)
      : (user_id || null);
    for (const [key, value] of Object.entries(settings)) {
      db.upsertSetting(category, key, value, client_eik || null, effectiveUserId);
    }
    db.logAudit('settings_change', 'settings', category, {
      category, keys: Object.keys(settings), client_eik: client_eik || null,
      user_id: req.user ? req.user.id : null, user_email: req.user ? req.user.email : null
    });
    return res.json({ success: true, category, count: Object.keys(settings).length });
  } catch (err) {
    console.error(err.message); return res.json({ success: false, error: 'Вътрешна грешка на сървъра.' });
  }
});

// POST /api/settings/integration/:type — Save integration config (admin only)
app.post('/api/settings/integration/:type', (req, res) => {
  if (!requireAdmin(req, res)) return;
  try {
    const { type } = req.params;
    const { config } = req.body;
    if (!config || typeof config !== 'object') {
      return res.json({ success: false, error: 'Липсва config обект.' });
    }
    // Store each config field as a separate setting under integration category
    for (const [key, value] of Object.entries(config)) {
      // Encrypt secrets when saving via the generic integration route
      let storeValue = value;
      if (type === 'smtp' && key === 'pass') {
        storeValue = db.encryptSecret(value);
      } else if (type === 'netsuite' && (key === 'consumer_secret' || key === 'token_secret')) {
        storeValue = db.encryptSecret(value);
      }
      db.upsertSetting('integration', `${type}_${key}`, storeValue, null, null);
    }
    // Mark integration as configured
    db.upsertSetting('integration', `${type}_configured`, 'true', null, null);
    db.logAudit('integration_change', 'integration', type, {
      type, fields: Object.keys(config).filter(k => !k.includes('secret') && !k.includes('pass')),
      user_id: req.user ? req.user.id : null, user_email: req.user ? req.user.email : null
    });
    return res.json({ success: true, type, fields: Object.keys(config).length });
  } catch (err) {
    console.error(err.message); return res.json({ success: false, error: 'Вътрешна грешка на сървъра.' });
  }
});

// GET /api/settings/integrations/status — List all integrations with status
app.get('/api/settings/integrations/status', (req, res) => {
  if (!requireAdmin(req, res)) return;
  try {
    const integrationSettings = db.getSettings('integration', null, null);
    const integrationTypes = ['netsuite', 'deltapro', 'ajur', 'email_imap', 'webhook', 'viber', 'whatsapp', 'smtp'];
    const integrations = integrationTypes.map(type => {
      const configured = integrationSettings[`${type}_configured`] === 'true';
      // Collect config fields for this type
      const config = {};
      for (const [key, value] of Object.entries(integrationSettings)) {
        if (key.startsWith(type + '_') && key !== `${type}_configured`) {
          const fieldName = key.replace(type + '_', '');
          // Mask encrypted secrets — never send them to the frontend
          if (type === 'smtp' && fieldName === 'pass' && value) {
            config[fieldName] = '********';
          } else if (type === 'netsuite' && (fieldName === 'consumer_secret' || fieldName === 'token_secret') && value) {
            config[fieldName] = '********';
          } else {
            config[fieldName] = value;
          }
        }
      }
      return { type, configured, config };
    });
    return res.json({ success: true, integrations });
  } catch (err) {
    console.error(err.message); return res.json({ success: false, error: 'Вътрешна грешка на сървъра.' });
  }
});

// ========================
// NetSuite REST API Integration
// ========================

const netsuiteApi = require('./integrations/netsuite-api');

/**
 * Build a NetSuite config object from stored integration settings.
 * Decrypts secrets before use.
 */
function getNetsuiteConfig() {
  const settings = db.getSettings('integration', null, null);
  const config = {
    account_id: settings.netsuite_account_id || '',
    consumer_key: settings.netsuite_consumer_key || '',
    consumer_secret: settings.netsuite_consumer_secret ? db.decryptSecret(settings.netsuite_consumer_secret) : '',
    token_id: settings.netsuite_token_id || '',
    token_secret: settings.netsuite_token_secret ? db.decryptSecret(settings.netsuite_token_secret) : '',
    subsidiary_id: parseInt(settings.netsuite_subsidiary_id, 10) || 1,
  };
  return config;
}

// POST /api/integrations/netsuite/test — Test NetSuite connection
app.post('/api/integrations/netsuite/test', async (req, res) => {
  if (!requireAdmin(req, res)) return;
  try {
    // Accept config from request body (for testing before save) or use stored config
    let config;
    if (req.body && req.body.config && req.body.config.account_id) {
      config = {
        account_id: req.body.config.account_id,
        consumer_key: req.body.config.consumer_key,
        consumer_secret: req.body.config.consumer_secret,
        token_id: req.body.config.token_id,
        token_secret: req.body.config.token_secret,
        subsidiary_id: parseInt(req.body.config.subsidiary_id, 10) || 1,
      };
    } else {
      config = getNetsuiteConfig();
    }

    if (!config.account_id || !config.consumer_key) {
      return res.json({ success: false, error: 'NetSuite не е конфигуриран. Моля, попълнете настройките в Интеграции.' });
    }

    const result = await netsuiteApi.testConnection(config);
    return res.json(result);
  } catch (err) {
    console.error('[netsuite] Test connection error:', err.message);
    return res.json({ success: false, error: 'Грешка при тестване на връзката: ' + err.message });
  }
});

// POST /api/integrations/netsuite/sync — Sync selected invoices to NetSuite
app.post('/api/integrations/netsuite/sync', async (req, res) => {
  if (!requireAdmin(req, res)) return;
  try {
    const { invoice_ids } = req.body;
    if (!invoice_ids || !Array.isArray(invoice_ids) || invoice_ids.length === 0) {
      return res.json({ success: false, error: 'Не са избрани фактури за синхронизация.' });
    }

    const config = getNetsuiteConfig();
    if (!config.account_id || !config.consumer_key) {
      return res.json({ success: false, error: 'NetSuite не е конфигуриран. Моля, попълнете настройките в Интеграции.' });
    }

    // Load invoices from DB
    const invoices = [];
    for (const invoiceId of invoice_ids) {
      const invoice = db.getInvoice(invoiceId);
      if (invoice) {
        invoices.push(invoice);
        // Create pending sync log entry
        db.insertNetsuiteSyncLog(invoiceId, 'pending', null, null);
      }
    }

    if (invoices.length === 0) {
      return res.json({ success: false, error: 'Не са намерени фактури с посочените ID.' });
    }

    // Perform sync
    const syncResult = await netsuiteApi.syncInvoiceBatch(config, invoices);

    // Update sync log entries
    for (const result of syncResult.results) {
      const logs = db.getNetsuiteSyncLog(result.invoice_id);
      const pendingLog = logs.find(l => l.status === 'pending');
      if (pendingLog) {
        db.updateNetsuiteSyncLog(
          pendingLog.id,
          result.status,
          result.netsuite_id || null,
          result.error || null
        );
      }
    }

    // Log audit
    db.logAudit('netsuite_sync', 'integration', 'netsuite', JSON.stringify(syncResult.summary));

    return res.json({
      success: syncResult.success,
      summary: syncResult.summary,
      results: syncResult.results,
    });
  } catch (err) {
    console.error('[netsuite] Sync error:', err.message);
    return res.json({ success: false, error: 'Грешка при синхронизация с NetSuite: ' + err.message });
  }
});

// GET /api/integrations/netsuite/status — Check sync status
app.get('/api/integrations/netsuite/status', (req, res) => {
  if (!requireAdmin(req, res)) return;
  try {
    const status = db.getNetsuiteSyncStatus();
    const config = getNetsuiteConfig();
    const configured = !!(config.account_id && config.consumer_key && config.token_id);

    // Optionally get sync log for a specific invoice
    const invoiceId = req.query.invoice_id;
    let log = null;
    if (invoiceId) {
      log = db.getNetsuiteSyncLog(invoiceId);
    }

    return res.json({
      success: true,
      configured,
      status,
      log,
    });
  } catch (err) {
    console.error('[netsuite] Status error:', err.message);
    return res.json({ success: false, error: 'Грешка при проверка на статуса.' });
  }
});

// POST /api/settings/smtp/test — Test SMTP connection with provided config (admin only)
app.post('/api/settings/smtp/test', async (req, res) => {
  if (!requireAdmin(req, res)) return;
  try {
    const { host, port, user, pass, from, secure } = req.body;
    if (!host || !port || !user || !pass) {
      return res.json({ success: false, error: 'Задължителни полета: host, port, user, pass.' });
    }
    const result = await emailSender.testSmtpConnection({ host, port, user, pass, from, secure });
    if (result.success) {
      // Save SMTP config to DB (encrypt password)
      db.upsertSetting('integration', 'smtp_host', host, null, null);
      db.upsertSetting('integration', 'smtp_port', String(port), null, null);
      db.upsertSetting('integration', 'smtp_user', user, null, null);
      db.upsertSetting('integration', 'smtp_pass', db.encryptSecret(pass), null, null);
      db.upsertSetting('integration', 'smtp_from', from || user, null, null);
      db.upsertSetting('integration', 'smtp_secure', secure ? 'true' : 'false', null, null);
      db.upsertSetting('integration', 'smtp_configured', 'true', null, null);
      db.logAudit('smtp_configured', 'integration', 'smtp', JSON.stringify({
        host, port, user, from: from || user, secure: !!secure,
        user_id: req.user?.id, user_email: req.user?.email,
      }));
      return res.json({ success: true, message: 'SMTP връзката е успешна. Настройките са запазени.' });
    } else {
      return res.json({ success: false, error: result.error });
    }
  } catch (err) {
    console.error('[smtp-test]', err.message);
    return res.json({ success: false, error: 'Вътрешна грешка: ' + err.message });
  }
});

// POST /api/email/send-report — Send a specific report to recipients (admin only)
app.post('/api/email/send-report', async (req, res) => {
  if (!requireAdmin(req, res)) return;
  try {
    const { report_type, client_eik, period, recipients } = req.body;
    if (!report_type || !client_eik) {
      return res.json({ success: false, error: 'Задължителни полета: report_type, client_eik.' });
    }
    if (!recipients) {
      return res.json({ success: false, error: 'Не са посочени получатели (recipients).' });
    }
    const validTypes = ['trial-balance', 'general-ledger', 'account-statement', 'aging-report', 'cash-flow', 'vat-journal'];
    if (!validTypes.includes(report_type)) {
      return res.json({ success: false, error: 'Невалиден тип справка: ' + report_type });
    }
    // Validate email addresses
    const emailList = (typeof recipients === 'string' ? recipients.split(',') : recipients).map(e => e.trim()).filter(Boolean);
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    for (const email of emailList) {
      if (!emailRegex.test(email)) {
        return res.json({ success: false, error: 'Невалиден имейл: ' + email });
      }
    }

    const result = await emailSender.sendReportEmail(report_type, client_eik, period || null, emailList);
    if (result.success) {
      db.logAudit('report_emailed', 'email', result.messageId || '', JSON.stringify({
        report_type, client_eik, period, recipients: emailList.join(', '),
        user_id: req.user?.id, user_email: req.user?.email,
      }));
    }
    return res.json(result);
  } catch (err) {
    console.error('[email-send-report]', err.message);
    return res.json({ success: false, error: 'Вътрешна грешка: ' + err.message });
  }
});

// POST /api/branding — Save white-label branding settings (admin only)
app.post('/api/branding', (req, res) => {
  if (!requireAdmin(req, res)) return;
  try {
    const { primary_color, sidebar_color, company_name, tagline, logo } = req.body;
    // Validate hex colors
    const hexRegex = /^#[0-9A-Fa-f]{6}$/;
    if (primary_color && !hexRegex.test(primary_color)) {
      return res.json({ success: false, error: 'Невалиден основен цвят. Използвайте HEX формат (#RRGGBB).' });
    }
    if (sidebar_color && !hexRegex.test(sidebar_color)) {
      return res.json({ success: false, error: 'Невалиден цвят на страничното меню. Използвайте HEX формат (#RRGGBB).' });
    }
    // Validate logo size (base64 can be large — limit to 512KB)
    if (logo && logo.length > 524288) {
      return res.json({ success: false, error: 'Логото е твърде голямо. Максимален размер: 512KB.' });
    }
    const brandingFields = {
      primary_color: primary_color || '',
      sidebar_color: sidebar_color || '',
      company_name: company_name || '',
      tagline: tagline || '',
      logo: logo || ''
    };
    for (const [key, value] of Object.entries(brandingFields)) {
      db.upsertSetting('branding', key, value, null, null);
    }
    db.logAudit('branding_change', 'branding', 'update', {
      fields: Object.keys(brandingFields).filter(k => k !== 'logo'),
      user_id: req.user ? req.user.id : null, user_email: req.user ? req.user.email : null
    });
    return res.json({ success: true, message: 'Брандирането е запазено успешно.' });
  } catch (err) {
    console.error('[branding]', err.message);
    return res.json({ success: false, error: 'Вътрешна грешка на сървъра.' });
  }
});

// GET /api/smetkoplan-full — Get full chart of accounts (enhanced)
app.get('/api/smetkoplan-full', (req, res) => {
  try {
    const data = JSON.parse(fs.readFileSync(SMETKOPLAN_PATH, 'utf-8'));
    // Enrich with account types
    const TYPE_LABELS = {
      'asset': 'Актив', 'liability': 'Пасив', 'equity': 'Собствен капитал',
      'expense': 'Разход', 'revenue': 'Приход', 'off-balance': 'Задбалансови'
    };
    const enriched = data.accounts.map(a => {
      // Use explicit type from JSON if available, otherwise derive from code
      let type = 'Друго';
      if (a.type && TYPE_LABELS[a.type]) {
        type = TYPE_LABELS[a.type];
      } else {
        const code = parseInt(a.code);
        if (code >= 100 && code < 200) type = 'Собствен капитал';
        else if (code >= 200 && code < 400) type = 'Актив';
        else if (code >= 400 && code < 500) type = 'Пасив';
        else if (code >= 500 && code < 600) type = 'Актив';
        else if (code >= 600 && code < 700) type = 'Разход';
        else if (code >= 700 && code < 800) type = 'Приход';
        else if (code >= 900) type = 'Задбалансови';
      }
      return { ...a, type };
    });
    return res.json({ success: true, accounts: enriched, expense_types: data.expense_types });
  } catch (err) {
    console.error(err.message); return res.json({ success: false, error: 'Вътрешна грешка на сървъра.' });
  }
});

// --- GET /api/search ---
app.get('/api/search', (req, res) => {
  try {
    const { q } = req.query;
    const client_eik = getEffectiveClientEik(req) || req.query.client_eik;
    if (client_eik && !requireClientAccess(req, res, client_eik)) return;
    if (!q || q.trim().length < 1) {
      return res.json({ success: true, invoices: [], suppliers: [], clients: [] });
    }
    const d = db.getDB();
    const searchTerm = '%' + q.trim() + '%';

    // Search invoices
    const invoiceConditions = ['(supplier_name LIKE @q OR invoice_number LIKE @q OR supplier_eik LIKE @q)'];
    const invoiceParams = { q: searchTerm };
    if (client_eik) {
      invoiceConditions.push('client_eik = @client_eik');
      invoiceParams.client_eik = client_eik;
    }
    const invoices = d.prepare(
      `SELECT invoice_id, invoice_number, supplier_name, supplier_eik, total_amount, status, client_eik, invoice_date
       FROM invoices WHERE ${invoiceConditions.join(' AND ')}
       ORDER BY created_at DESC LIMIT 5`
    ).all(invoiceParams);

    // Search suppliers (distinct from invoices)
    const supplierConditions = ['(supplier_name LIKE @q OR supplier_eik LIKE @q)'];
    const supplierParams = { q: searchTerm };
    if (client_eik) {
      supplierConditions.push('client_eik = @client_eik');
      supplierParams.client_eik = client_eik;
    }
    const suppliers = d.prepare(
      `SELECT DISTINCT supplier_name, supplier_eik, COUNT(*) as invoice_count
       FROM invoices WHERE ${supplierConditions.join(' AND ')} AND supplier_name IS NOT NULL
       GROUP BY supplier_eik
       ORDER BY invoice_count DESC LIMIT 5`
    ).all(supplierParams);

    // Search clients
    let clients = d.prepare(
      `SELECT name, eik, city FROM clients WHERE archived = 0 AND (name LIKE @q OR eik LIKE @q) LIMIT 5`
    ).all({ q: searchTerm });

    // RBAC: non-admins can only see their assigned clients
    if (req.user.role !== 'admin') {
      const allowedSearchEiks = db.getAssignedClientEiks(req.user.id, true);
      clients = clients.filter(c => allowedSearchEiks.includes(String(c.eik)));
    }

    res.json({ success: true, invoices, suppliers, clients });
  } catch (err) {
    console.error(err.message); res.json({ success: false, error: 'Вътрешна грешка на сървъра.' });
  }
});

// ========================
// Journal Engine Endpoints
// ========================

// --- GET /api/trial-balance ---
app.get('/api/trial-balance', (req, res) => {
  try {
    const clientEik = req.query.client_eik;
    if (!clientEik) return res.status(400).json({ success: false, error: 'Липсва client_eik.' });
    if (!requireClientAccess(req, res, clientEik)) return;

    const period = req.query.period || null; // e.g. "2026-03"
    const rows = db.getTrialBalance(clientEik, period);
    return res.json({ success: true, period: period, client_eik: clientEik, accounts: rows });
  } catch (err) {
    console.error(err.message);
    return res.status(500).json({ success: false, error: 'Вътрешна грешка на сървъра.' });
  }
});

// --- GET /api/general-ledger ---
app.get('/api/general-ledger', (req, res) => {
  try {
    const clientEik = req.query.client_eik;
    const accountCode = req.query.account;
    if (!clientEik) return res.status(400).json({ success: false, error: 'Липсва client_eik.' });
    if (!accountCode) return res.status(400).json({ success: false, error: 'Липсва account.' });
    if (!requireClientAccess(req, res, clientEik)) return;

    const result = db.getGeneralLedger(clientEik, accountCode, {
      fromDate: req.query.from || null,
      toDate: req.query.to || null,
    });
    return res.json({ success: true, client_eik: clientEik, account: accountCode, ...result });
  } catch (err) {
    console.error(err.message);
    return res.status(500).json({ success: false, error: 'Вътрешна грешка на сървъра.' });
  }
});

// --- GET /api/account-statement ---
app.get('/api/account-statement', (req, res) => {
  try {
    const clientEik = req.query.client_eik;
    const accountCode = req.query.account;
    if (!clientEik) return res.status(400).json({ success: false, error: 'Липсва client_eik.' });
    if (!accountCode) return res.status(400).json({ success: false, error: 'Липсва account.' });
    if (!requireClientAccess(req, res, clientEik)) return;

    const result = db.getAccountStatement(clientEik, accountCode, req.query.partner_eik || null, {
      fromDate: req.query.from || null,
      toDate: req.query.to || null,
    });
    return res.json({ success: true, client_eik: clientEik, account: accountCode, partner_eik: req.query.partner_eik || null, ...result });
  } catch (err) {
    console.error(err.message);
    return res.status(500).json({ success: false, error: 'Вътрешна грешка на сървъра.' });
  }
});

// --- GET /api/balance-sheet --- Счетоводен баланс
app.get('/api/balance-sheet', (req, res) => {
  try {
    const clientEik = req.query.client_eik;
    if (!clientEik) return res.status(400).json({ success: false, error: 'Липсва client_eik.' });
    if (!requireClientAccess(req, res, clientEik)) return;

    const period = req.query.period || null;
    const rows = db.getTrialBalance(clientEik, period);

    // Classify accounts into balance sheet categories
    const assets = [];      // Group 2xx (DMA), 3xx (inventory) + debit balances of 4xx, 5xx
    const liabilities = []; // Group 1xx (capital) + credit balances of 4xx, 5xx
    const equity = [];      // Account 123 (retained earnings) + current year result

    let totalAssets = 0;
    let totalLiabilities = 0;
    let totalEquity = 0;
    let revenueTotal = 0;
    let expenseTotal = 0;

    for (const row of rows) {
      const code = String(row.account_code || '');
      const group = code.charAt(0);
      const closingBalance = row.closing_debit - row.closing_credit;

      if (group === '6') {
        // Expense accounts — net (debit - credit) for computing current year result
        expenseTotal += (row.closing_debit - row.closing_credit);
      } else if (group === '7') {
        // Revenue accounts — net (credit - debit) for computing current year result
        revenueTotal += (row.closing_credit - row.closing_debit);
      } else if (group === '2' || group === '3') {
        // Fixed assets (2xx) and inventory (3xx) — always assets
        const amount = parseFloat(closingBalance.toFixed(2));
        if (amount !== 0) {
          assets.push({ account_code: code, account_name: row.account_name, amount });
          totalAssets += amount;
        }
      } else if (group === '4' || group === '5') {
        // Receivables/payables (4xx), cash/bank (5xx) — debit balance = asset, credit balance = liability
        if (closingBalance > 0.005) {
          const amount = parseFloat(closingBalance.toFixed(2));
          assets.push({ account_code: code, account_name: row.account_name, amount });
          totalAssets += amount;
        } else if (closingBalance < -0.005) {
          const amount = parseFloat(Math.abs(closingBalance).toFixed(2));
          liabilities.push({ account_code: code, account_name: row.account_name, amount });
          totalLiabilities += amount;
        }
      } else if (group === '1') {
        // ALL 1xx accounts = equity (capital, reserves, retained earnings)
        const amount = parseFloat(Math.abs(closingBalance).toFixed(2));
        if (amount > 0.005) {
          equity.push({ account_code: code, account_name: row.account_name, amount: parseFloat((-closingBalance).toFixed(2)) });
          totalEquity += parseFloat((-closingBalance).toFixed(2));
        }
      }
    }

    // Current year result (revenue - expenses) goes to equity
    const currentYearResult = parseFloat((revenueTotal - expenseTotal).toFixed(2));
    if (Math.abs(currentYearResult) > 0.005) {
      equity.push({ account_code: '---', account_name: 'Текущ финансов резултат (приходи - разходи)', amount: currentYearResult });
      totalEquity += currentYearResult;
    }

    totalAssets = parseFloat(totalAssets.toFixed(2));
    totalLiabilities = parseFloat(totalLiabilities.toFixed(2));
    totalEquity = parseFloat(totalEquity.toFixed(2));

    return res.json({
      success: true,
      client_eik: clientEik,
      period: period,
      assets,
      liabilities,
      equity,
      totals: {
        assets: totalAssets,
        liabilities_equity: parseFloat((totalLiabilities + totalEquity).toFixed(2)),
        liabilities: totalLiabilities,
        equity: totalEquity,
      }
    });
  } catch (err) {
    return res.status(500).json({ success: false, error: 'Вътрешна грешка на сървъра.' });
  }
});

// --- GET /api/income-statement --- ОПР (Отчет за приходите и разходите)
app.get('/api/income-statement', (req, res) => {
  try {
    const clientEik = req.query.client_eik;
    if (!clientEik) return res.status(400).json({ success: false, error: 'Липсва client_eik.' });
    if (!requireClientAccess(req, res, clientEik)) return;

    const period = req.query.period || null;
    const rows = db.getTrialBalance(clientEik, period);

    const revenue = [];   // 7xx accounts — credit balances
    const expenses = [];  // 6xx accounts — debit balances

    let totalRevenue = 0;
    let totalExpenses = 0;

    for (const row of rows) {
      const code = String(row.account_code || '');
      const group = code.charAt(0);

      if (group === '7') {
        // Revenue accounts — net (credit - debit) to account for reversals
        const amount = period
          ? parseFloat((row.period_credit - row.period_debit).toFixed(2))
          : parseFloat((row.closing_credit - row.closing_debit).toFixed(2));
        if (Math.abs(amount) > 0.005) {
          revenue.push({ account_code: code, account_name: row.account_name, amount });
        }
        totalRevenue += amount;
      } else if (group === '6') {
        // Expense accounts — net (debit - credit) to account for reversals
        const amount = period
          ? parseFloat((row.period_debit - row.period_credit).toFixed(2))
          : parseFloat((row.closing_debit - row.closing_credit).toFixed(2));
        if (Math.abs(amount) > 0.005) {
          expenses.push({ account_code: code, account_name: row.account_name, amount });
        }
        totalExpenses += amount;
      }
    }

    totalRevenue = parseFloat(totalRevenue.toFixed(2));
    totalExpenses = parseFloat(totalExpenses.toFixed(2));
    const netResult = parseFloat((totalRevenue - totalExpenses).toFixed(2));

    return res.json({
      success: true,
      client_eik: clientEik,
      period: period,
      revenue,
      expenses,
      totals: {
        revenue: totalRevenue,
        expenses: totalExpenses,
        net_result: netResult,
      }
    });
  } catch (err) {
    return res.status(500).json({ success: false, error: 'Вътрешна грешка на сървъра.' });
  }
});

// --- GET /api/journal-entries ---
app.get('/api/journal-entries', (req, res) => {
  try {
    const clientEik = req.query.client_eik;
    if (!clientEik) return res.status(400).json({ success: false, error: 'Липсва client_eik.' });
    if (!requireClientAccess(req, res, clientEik)) return;

    const result = db.getJournalEntries(clientEik, {
      period: req.query.period || null,
      accountCode: req.query.account || null,
      fromDate: req.query.from || null,
      toDate: req.query.to || null,
      limit: req.query.limit ? Number(req.query.limit) : 500,
      offset: req.query.offset ? Number(req.query.offset) : 0,
    });
    return res.json({ success: true, client_eik: clientEik, ...result });
  } catch (err) {
    console.error(err.message);
    return res.status(500).json({ success: false, error: 'Вътрешна грешка на сървъра.' });
  }
});

// ========================
// Opening Balances API
// ========================

// POST /api/opening-balances — Save opening balances for a client+period
app.post('/api/opening-balances', (req, res) => {
  if (!requireAdmin(req, res)) return;
  try {
    const { client_eik, period, balances } = req.body;
    if (!client_eik || !period) {
      return res.json({ success: false, error: 'Липсва client_eik или period.' });
    }
    if (!Array.isArray(balances) || balances.length === 0) {
      return res.json({ success: false, error: 'Липсват начални салда.' });
    }
    const totalDebit = balances.reduce((s, b) => s + (Number(b.debit) || 0), 0);
    const totalCredit = balances.reduce((s, b) => s + (Number(b.credit) || 0), 0);
    if (Math.abs(totalDebit - totalCredit) > 0.01) {
      return res.json({ success: false, error: 'Дебит и кредит не са равни. Дебит: ' + totalDebit.toFixed(2) + ', Кредит: ' + totalCredit.toFixed(2) });
    }
    const entryId = 'OB-' + client_eik + '-' + period;
    // FIX 3: Book opening balances on last day of previous month so they appear
    // as 'opening' in trial balance (which treats < periodStart as opening).
    const [obYear, obMonth] = period.split('-').map(Number);
    // Last day of previous month — use manual string to avoid timezone shift
    const obPrevMonthEnd = new Date(obYear, obMonth - 1, 0);
    const obEntryDate = `${obPrevMonthEnd.getFullYear()}-${String(obPrevMonthEnd.getMonth() + 1).padStart(2, '0')}-${String(obPrevMonthEnd.getDate()).padStart(2, '0')}`;
    // FIX 2 (Argus): Wrap opening balance writes in a SQLite transaction.
    const obD = db.getDB();
    const lines = balances
      .filter(b => (Number(b.debit) || 0) > 0 || (Number(b.credit) || 0) > 0)
      .map(b => {
        const account = smetkoplanData.accounts.find(a => a.code === b.account_code);
        return {
          entry_id: entryId, entry_date: obEntryDate,
          account_code: b.account_code, account_name: account ? account.name : b.account_code,
          debit: Number(b.debit) || 0, credit: Number(b.credit) || 0,
          description: 'Начално салдо ' + period, client_eik: client_eik,
          invoice_id: null, document_type: 'opening_balance', document_ref: entryId,
          partner_name: null, partner_eik: null, period: period,
          user_id: req.user ? req.user.id : null,
        };
      });
    const obTx = obD.transaction(() => {
      db.deleteJournalLinesByEntryId(entryId);
      db.deleteJournalEntryHeader(entryId);
      if (lines.length > 0) db.insertJournalEntry(lines);
      db.saveJournalEntryHeader(entryId, client_eik, obEntryDate, 'Начални салда ' + period, 'opening_balance', period, balances, totalDebit, totalCredit, req.user ? req.user.id : null);
      db.logAudit('opening_balance_saved', 'journal', entryId, { client_eik, period, total_debit: totalDebit, total_credit: totalCredit, line_count: lines.length, user_id: req.user ? req.user.id : null, user_email: req.user ? req.user.email : null });
    });
    obTx();
    return res.json({ success: true, entry_id: entryId, total_debit: totalDebit, total_credit: totalCredit, line_count: lines.length });
  } catch (err) {
    console.error(err.message); return res.json({ success: false, error: 'Вътрешна грешка на сървъра.' });
  }
});

// GET /api/opening-balances — Get opening balances for a client+period
app.get('/api/opening-balances', (req, res) => {
  try {
    const clientEik = getEffectiveClientEik(req) || req.query.client_eik;
    if (clientEik && !requireClientAccess(req, res, clientEik)) return;
    const period = req.query.period;
    if (!clientEik || !period) return res.json({ success: false, error: 'Липсва client_eik или period.' });
    const entryId = 'OB-' + clientEik + '-' + period;
    const headers = db.getJournalEntryHeaders(clientEik, 'opening_balance', period);
    const header = headers.find(h => h.entry_id === entryId);
    if (!header) return res.json({ success: true, entry_id: null, balances: [], total_debit: 0, total_credit: 0 });
    let balances = [];
    try { balances = JSON.parse(header.lines_json); } catch (_) {}
    return res.json({ success: true, entry_id: header.entry_id, period: header.period, balances, total_debit: header.total_debit, total_credit: header.total_credit, created_at: header.created_at });
  } catch (err) {
    console.error(err.message); return res.json({ success: false, error: 'Вътрешна грешка на сървъра.' });
  }
});

// GET /api/manual-journal-entries — List manual journal entries for a client
app.get('/api/manual-journal-entries', (req, res) => {
  try {
    const clientEik = getEffectiveClientEik(req) || req.query.client_eik;
    if (clientEik && !requireClientAccess(req, res, clientEik)) return;
    if (!clientEik) return res.json({ success: false, error: 'Липсва client_eik.' });
    const period = req.query.period || null;
    const entries = db.getJournalEntryHeaders(clientEik, 'manual', period);
    const result = entries.map(e => {
      let lines = [];
      try { lines = JSON.parse(e.lines_json); } catch (_) {}
      return { entry_id: e.entry_id, entry_date: e.entry_date, description: e.description, period: e.period, total_debit: e.total_debit, total_credit: e.total_credit, lines: lines, created_at: e.created_at };
    });
    return res.json({ success: true, entries: result });
  } catch (err) {
    console.error(err.message); return res.json({ success: false, error: 'Вътрешна грешка на сървъра.' });
  }
});

// GET /api/periods — Get accounting periods derived from invoice data + period status
app.get('/api/periods', (req, res) => {
  try {
    const clientEik = getEffectiveClientEik(req) || req.query.client_eik;
    if (clientEik && !requireClientAccess(req, res, clientEik)) return;
    if (!clientEik) return res.json({ success: false, error: 'Липсва client_eik.' });
    const d = db.getDB();
    const invoices = d.prepare('SELECT invoice_date, status FROM invoices WHERE client_eik = ?').all(clientEik);
    const periodMap = {};
    invoices.forEach(inv => {
      let period = null;
      const dateStr = inv.invoice_date || '';
      const dotParts = dateStr.split('.');
      if (dotParts.length === 3 && dotParts[2].length === 4) period = dotParts[2] + '-' + dotParts[1].padStart(2, '0');
      if (!period && dateStr.includes('-') && dateStr.length >= 7) period = dateStr.substring(0, 7);
      if (period) {
        if (!periodMap[period]) periodMap[period] = { period, status: 'open', invoice_count: 0 };
        periodMap[period].invoice_count++;
      }
    });
    const journalPeriods = d.prepare('SELECT DISTINCT period FROM journal_entries WHERE client_eik = ? AND period IS NOT NULL').all(clientEik);
    journalPeriods.forEach(jp => { if (jp.period && !periodMap[jp.period]) periodMap[jp.period] = { period: jp.period, status: 'open', invoice_count: 0 }; });

    // Overlay accounting_periods status from DB
    const accountingPeriods = db.getAccountingPeriods(clientEik);
    const closedPeriodMap = {};
    accountingPeriods.forEach(ap => { closedPeriodMap[ap.period] = ap; });

    // Also add periods from accounting_periods table that may not have invoices
    accountingPeriods.forEach(ap => {
      if (!periodMap[ap.period]) periodMap[ap.period] = { period: ap.period, status: ap.status, invoice_count: 0 };
    });

    const periods = Object.values(periodMap).map(p => {
      const ap = closedPeriodMap[p.period];
      return {
        ...p,
        status: ap ? ap.status : 'open',
        closed_at: ap ? ap.closed_at : null,
        closed_by: ap ? ap.closed_by : null,
      };
    }).sort((a, b) => a.period.localeCompare(b.period));

    return res.json({ success: true, periods });
  } catch (err) {
    console.error(err.message); return res.json({ success: false, error: 'Вътрешна грешка на сървъра.' });
  }
});

// POST /api/periods/close — Close an accounting period (admin only)
app.post('/api/periods/close', (req, res) => {
  if (!requireAdmin(req, res)) return;
  try {
    const { client_eik, period } = req.body;
    if (!client_eik || !period) return res.json({ success: false, error: 'Липсва client_eik или period.' });
    if (!requireClientAccess(req, res, client_eik)) return;

    const existing = db.getAccountingPeriod(client_eik, period);
    if (existing && existing.status === 'closed') {
      return res.json({ success: false, error: 'Периодът вече е приключен.' });
    }

    const userId = req.user ? req.user.id : null;
    db.upsertAccountingPeriod(client_eik, period, 'closed', userId);
    db.logAudit('period_closed', 'period', period, {
      client_eik, period, user_id: userId, user_email: req.user ? req.user.email : null,
    });
    return res.json({ success: true, period, status: 'closed' });
  } catch (err) {
    console.error(err.message); return res.json({ success: false, error: 'Вътрешна грешка на сървъра.' });
  }
});

// POST /api/periods/reopen — Reopen an accounting period (admin only)
app.post('/api/periods/reopen', (req, res) => {
  if (!requireAdmin(req, res)) return;
  try {
    const { client_eik, period } = req.body;
    if (!client_eik || !period) return res.json({ success: false, error: 'Липсва client_eik или period.' });
    if (!requireClientAccess(req, res, client_eik)) return;

    const existing = db.getAccountingPeriod(client_eik, period);
    if (!existing || existing.status !== 'closed') {
      return res.json({ success: false, error: 'Периодът не е приключен.' });
    }

    const userId = req.user ? req.user.id : null;
    db.upsertAccountingPeriod(client_eik, period, 'open', userId);
    db.logAudit('period_reopened', 'period', period, {
      client_eik, period, user_id: userId, user_email: req.user ? req.user.email : null,
    });
    return res.json({ success: true, period, status: 'open' });
  } catch (err) {
    console.error(err.message); return res.json({ success: false, error: 'Вътрешна грешка на сървъра.' });
  }
});

// POST /api/year-end-close — Year-end closing process (admin only)
app.post('/api/year-end-close', (req, res) => {
  if (!requireAdmin(req, res)) return;
  try {
    const { client_eik, year } = req.body;
    if (!client_eik || !year) return res.json({ success: false, error: 'Липсва client_eik или year.' });
    if (!requireClientAccess(req, res, client_eik)) return;

    const yearStr = String(year);
    const userId = req.user ? req.user.id : null;

    // Check if preview mode
    const preview = req.body.preview === true;

    // 1. Verify all periods for the year are closed (or have no activity)
    const yearPeriods = db.getPeriodsForYear(client_eik, yearStr);
    const d = db.getDB();
    for (let m = 1; m <= 12; m++) {
      const period = yearStr + '-' + String(m).padStart(2, '0');
      const ap = yearPeriods.find(p => p.period === period);
      // Check if there are any invoices/journal lines in this period
      const hasActivity = d.prepare(
        "SELECT COUNT(*) as count FROM journal_lines WHERE client_eik = ? AND period = ?"
      ).get(client_eik, period).count > 0;
      if (hasActivity && (!ap || ap.status !== 'closed')) {
        return res.json({
          success: false,
          error: `Периодът ${period} има активност но не е приключен. Приключете всички периоди преди годишно приключване.`
        });
      }
    }

    // 2. Get all 6xx (expense) and 7xx (revenue) account balances for the year
    const yearStart = yearStr + '-01-01';
    const yearEnd = yearStr + '-12-31';

    const expenseAccounts = d.prepare(`
      SELECT account_code, account_name,
        COALESCE(SUM(debit), 0) as total_debit,
        COALESCE(SUM(credit), 0) as total_credit
      FROM journal_lines
      WHERE client_eik = ? AND account_code LIKE '6%'
        AND entry_date >= ? AND entry_date <= ?
      GROUP BY account_code
    `).all(client_eik, yearStart, yearEnd);

    const revenueAccounts = d.prepare(`
      SELECT account_code, account_name,
        COALESCE(SUM(debit), 0) as total_debit,
        COALESCE(SUM(credit), 0) as total_credit
      FROM journal_lines
      WHERE client_eik = ? AND account_code LIKE '7%'
        AND entry_date >= ? AND entry_date <= ?
      GROUP BY account_code
    `).all(client_eik, yearStart, yearEnd);

    // 3. Build closing entries
    const closingLines = [];
    const closingDate = yearStr + '-12-31';
    const closingPeriod = yearStr + '-12';
    const closingEntryId = `YEC-${client_eik}-${yearStr}`;

    let totalExpenses = 0;
    let totalRevenue = 0;

    // Close expense accounts: Dt 123 / Ct 6xx (handle negative balances from reversals)
    for (const acc of expenseAccounts) {
      const balance = acc.total_debit - acc.total_credit;
      if (Math.abs(balance) < 0.01) continue;
      totalExpenses += balance;
      closingLines.push({
        entry_id: closingEntryId,
        entry_date: closingDate,
        account_code: acc.account_code,
        account_name: acc.account_name,
        debit: balance < 0 ? Math.abs(balance) : 0,
        credit: balance > 0 ? balance : 0,
        description: 'Годишно приключване ' + yearStr,
        client_eik: client_eik,
        invoice_id: null,
        document_type: 'year_end_close',
        document_ref: closingEntryId,
        partner_name: null,
        partner_eik: null,
        period: closingPeriod,
        user_id: userId,
      });
    }
    if (Math.abs(totalExpenses) > 0.01) {
      closingLines.push({
        entry_id: closingEntryId,
        entry_date: closingDate,
        account_code: '123',
        account_name: 'Печалби и загуби от минали години',
        debit: totalExpenses > 0 ? totalExpenses : 0,
        credit: totalExpenses < 0 ? Math.abs(totalExpenses) : 0,
        description: 'Приключване на разходи ' + yearStr,
        client_eik: client_eik,
        invoice_id: null,
        document_type: 'year_end_close',
        document_ref: closingEntryId,
        partner_name: null,
        partner_eik: null,
        period: closingPeriod,
        user_id: userId,
      });
    }

    // Close revenue accounts: Dt 7xx / Ct 123 (handle negative balances from reversals)
    for (const acc of revenueAccounts) {
      const balance = acc.total_credit - acc.total_debit;
      if (Math.abs(balance) < 0.01) continue;
      totalRevenue += balance;
      closingLines.push({
        entry_id: closingEntryId,
        entry_date: closingDate,
        account_code: acc.account_code,
        account_name: acc.account_name,
        debit: balance > 0 ? balance : 0,
        credit: balance < 0 ? Math.abs(balance) : 0,
        description: 'Годишно приключване ' + yearStr,
        client_eik: client_eik,
        invoice_id: null,
        document_type: 'year_end_close',
        document_ref: closingEntryId,
        partner_name: null,
        partner_eik: null,
        period: closingPeriod,
        user_id: userId,
      });
    }
    if (Math.abs(totalRevenue) > 0.01) {
      closingLines.push({
        entry_id: closingEntryId,
        entry_date: closingDate,
        account_code: '123',
        account_name: 'Печалби и загуби от минали години',
        debit: totalRevenue < 0 ? Math.abs(totalRevenue) : 0,
        credit: totalRevenue > 0 ? totalRevenue : 0,
        description: 'Приключване на приходи ' + yearStr,
        client_eik: client_eik,
        invoice_id: null,
        document_type: 'year_end_close',
        document_ref: closingEntryId,
        partner_name: null,
        partner_eik: null,
        period: closingPeriod,
        user_id: userId,
      });
    }

    const netResult = totalRevenue - totalExpenses;
    const resultLabel = netResult >= 0 ? 'Печалба' : 'Загуба';

    // Preview mode: return the closing entries without executing
    if (preview) {
      return res.json({
        success: true,
        preview: true,
        year: yearStr,
        expense_accounts: expenseAccounts.map(a => ({
          account_code: a.account_code, account_name: a.account_name,
          balance: parseFloat((a.total_debit - a.total_credit).toFixed(2))
        })),
        revenue_accounts: revenueAccounts.map(a => ({
          account_code: a.account_code, account_name: a.account_name,
          balance: parseFloat((a.total_credit - a.total_debit).toFixed(2))
        })),
        total_expenses: parseFloat(totalExpenses.toFixed(2)),
        total_revenue: parseFloat(totalRevenue.toFixed(2)),
        net_result: parseFloat(netResult.toFixed(2)),
        result_label: resultLabel,
        closing_lines_count: closingLines.length,
        closing_lines: closingLines.map(l => ({
          account_code: l.account_code, account_name: l.account_name,
          debit: l.debit, credit: l.credit, description: l.description
        })),
      });
    }

    // FIX 2 (Argus): Wrap all year-end closing writes in a SQLite transaction.
    // If any step fails, all changes (closing entries, period closes, opening balances) roll back.
    let balanceSheetAccountsCount = 0;
    const yearEndTx = d.transaction(() => {
      // 4. Execute: delete previous year-end entries and write new ones
      db.deleteJournalLinesByEntryId(closingEntryId);
      db.deleteJournalEntryHeader(closingEntryId);

      if (closingLines.length > 0) {
        db.insertJournalEntry(closingLines);
        const totalDebit = closingLines.reduce((s, l) => s + l.debit, 0);
        const totalCredit = closingLines.reduce((s, l) => s + l.credit, 0);
        db.saveJournalEntryHeader(closingEntryId, client_eik, closingDate,
          'Годишно приключване ' + yearStr, 'year_end_close', closingPeriod,
          closingLines, totalDebit, totalCredit, userId);
      }

      // 5. Close all periods for the year
      db.closeAllPeriodsForYear(client_eik, yearStr, userId);

      // 6. Create opening balance for next year (carry forward balance sheet accounts: 1xx-5xx)
      const nextYear = String(Number(yearStr) + 1);
      const nextYearPeriod = nextYear + '-01';
      const obEntryId = 'OB-' + client_eik + '-' + nextYearPeriod;

      const balanceSheetAccounts = d.prepare(`
        SELECT account_code, account_name,
          COALESCE(SUM(debit), 0) as total_debit,
          COALESCE(SUM(credit), 0) as total_credit
        FROM journal_lines
        WHERE client_eik = ? AND entry_date <= ?
          AND account_code NOT LIKE '6%' AND account_code NOT LIKE '7%'
          AND account_code NOT LIKE '9%'
        GROUP BY account_code
        HAVING ABS(COALESCE(SUM(debit), 0) - COALESCE(SUM(credit), 0)) > 0.01
      `).all(client_eik, yearEnd);

      balanceSheetAccountsCount = balanceSheetAccounts.length;

      if (balanceSheetAccounts.length > 0) {
        db.deleteJournalLinesByEntryId(obEntryId);
        db.deleteJournalEntryHeader(obEntryId);

        const obYearEndDate = yearStr + '-12-31';

        const obLines = [];
        const balances = [];
        for (const acc of balanceSheetAccounts) {
          const firstDigit = String(acc.account_code).charAt(0);
          const isDebitNature = ['1', '2', '3', '5'].includes(firstDigit) ||
            (firstDigit === '4' && ['402', '411', '422', '4532', '4538', '496', '498'].includes(acc.account_code));
          const netBalance = acc.total_debit - acc.total_credit;

          let debit = 0, credit = 0;
          if (isDebitNature) {
            if (netBalance > 0) debit = netBalance; else credit = Math.abs(netBalance);
          } else {
            if (netBalance < 0) credit = Math.abs(netBalance); else debit = netBalance;
          }

          if (Math.abs(debit) < 0.01 && Math.abs(credit) < 0.01) continue;

          obLines.push({
            entry_id: obEntryId,
            entry_date: obYearEndDate,
            account_code: acc.account_code,
            account_name: acc.account_name,
            debit: parseFloat(debit.toFixed(2)),
            credit: parseFloat(credit.toFixed(2)),
            description: 'Начално салдо ' + nextYearPeriod,
            client_eik: client_eik,
            invoice_id: null,
            document_type: 'opening_balance',
            document_ref: obEntryId,
            partner_name: null,
            partner_eik: null,
            period: nextYearPeriod,
            user_id: userId,
          });

          balances.push({
            account_code: acc.account_code,
            account_name: acc.account_name,
            debit: parseFloat(debit.toFixed(2)),
            credit: parseFloat(credit.toFixed(2)),
          });
        }

        if (obLines.length > 0) {
          const obTotalDebit = obLines.reduce((s, l) => s + l.debit, 0);
          const obTotalCredit = obLines.reduce((s, l) => s + l.credit, 0);
          db.insertJournalEntry(obLines);
          db.saveJournalEntryHeader(obEntryId, client_eik, obYearEndDate,
            'Начални салда ' + nextYearPeriod, 'opening_balance', nextYearPeriod,
            balances, obTotalDebit, obTotalCredit, userId);
        }
      }

      db.logAudit('year_end_close', 'journal', closingEntryId, {
        client_eik, year: yearStr,
        total_expenses: parseFloat(totalExpenses.toFixed(2)),
        total_revenue: parseFloat(totalRevenue.toFixed(2)),
        net_result: parseFloat(netResult.toFixed(2)),
        closing_lines: closingLines.length,
        user_id: userId, user_email: req.user ? req.user.email : null,
      });
    });

    yearEndTx();

    return res.json({
      success: true,
      year: yearStr,
      total_expenses: parseFloat(totalExpenses.toFixed(2)),
      total_revenue: parseFloat(totalRevenue.toFixed(2)),
      net_result: parseFloat(netResult.toFixed(2)),
      result_label: resultLabel,
      closing_lines_count: closingLines.length,
      opening_balance_lines: balanceSheetAccountsCount,
      next_year_period: String(Number(yearStr) + 1) + '-01',
    });
  } catch (err) {
    console.error(err.message); return res.json({ success: false, error: 'Вътрешна грешка на сървъра.' });
  }
});

// POST /api/settle-advance — Settle an advance against a final invoice
app.post('/api/settle-advance', (req, res) => {
  try {
    const { client_eik, advance_invoice_id, final_invoice_id, amount } = req.body;
    if (!client_eik) return res.json({ success: false, error: 'Липсва client_eik.' });
    if (!requireClientAccess(req, res, client_eik)) return;
    if (!advance_invoice_id || !final_invoice_id) {
      return res.json({ success: false, error: 'Липсва advance_invoice_id или final_invoice_id.' });
    }

    // Get both invoices
    const advanceInvoice = db.getInvoice(advance_invoice_id);
    const finalInvoice = db.getInvoice(final_invoice_id);
    if (!advanceInvoice) return res.json({ success: false, error: 'Авансовата фактура не е намерена.' });
    if (!finalInvoice) return res.json({ success: false, error: 'Финалната фактура не е намерена.' });

    // Verify advance invoice has payment_method = advance in its kontirovka
    let advanceKontirovka = {};
    try { advanceKontirovka = JSON.parse(advanceInvoice.kontirovka_json || '{}'); } catch (_) {}
    if (advanceKontirovka.payment_method !== 'advance') {
      return res.json({ success: false, error: 'Фактурата не е маркирана като аванс.' });
    }

    const settleAmount = amount || advanceInvoice.total_amount || 0;
    if (settleAmount <= 0) {
      return res.json({ success: false, error: 'Невалидна сума за уреждане на аванс.' });
    }

    const supplierName = advanceInvoice.supplier_name || '';
    const supplierEik = advanceInvoice.supplier_eik || '';
    const userId = req.user ? req.user.id : null;
    const now = new Date().toISOString();
    const entryDate = finalInvoice.invoice_date || now.slice(0, 10);
    const period = entryDate.length >= 7 ? entryDate.slice(0, 7) : now.slice(0, 7);

    // Period check
    if (db.isPeriodClosed(client_eik, period)) {
      return res.json({ success: false, error: 'Периодът е приключен.' });
    }

    // Create journal entry to reverse the advance: Dt 401 / Ct 402
    const entryId = `ADV-SETTLE-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const lines = [
      {
        entry_id: entryId,
        entry_date: entryDate,
        account_code: '401',
        account_name: 'Доставчици',
        debit: settleAmount,
        credit: 0,
        description: 'Уреждане на аванс: ' + advanceInvoice.invoice_number,
        client_eik: client_eik,
        invoice_id: final_invoice_id,
        document_type: 'advance_settlement',
        document_ref: advanceInvoice.invoice_number,
        partner_name: supplierName,
        partner_eik: supplierEik,
        period: period,
        user_id: userId,
      },
      {
        entry_id: entryId,
        entry_date: entryDate,
        account_code: '402',
        account_name: 'Доставчици по аванси',
        debit: 0,
        credit: settleAmount,
        description: 'Уреждане на аванс: ' + advanceInvoice.invoice_number,
        client_eik: client_eik,
        invoice_id: final_invoice_id,
        document_type: 'advance_settlement',
        document_ref: advanceInvoice.invoice_number,
        partner_name: supplierName,
        partner_eik: supplierEik,
        period: period,
        user_id: userId,
      }
    ];

    const d = db.getDB();
    d.transaction(() => {
      db.insertJournalEntry(lines);
      db.saveJournalEntryHeader(entryId, client_eik, entryDate,
        'Уреждане на аванс от ' + supplierName, 'advance_settlement', period,
        lines, settleAmount, settleAmount, userId);
      db.logAudit('advance_settled', 'journal', entryId, {
        client_eik, advance_invoice_id, final_invoice_id,
        amount: settleAmount, supplier_name: supplierName,
        user_id: userId, user_email: req.user ? req.user.email : null,
      });
    })();

    return res.json({
      success: true,
      entry_id: entryId,
      amount: settleAmount,
      advance_invoice_id,
      final_invoice_id,
    });
  } catch (err) {
    console.error(err.message); return res.json({ success: false, error: 'Вътрешна грешка на сървъра.' });
  }
});

// GET /api/advances — List advance invoices for a client (unpaid/unsettled)
app.get('/api/advances', (req, res) => {
  try {
    const clientEik = getEffectiveClientEik(req) || req.query.client_eik;
    if (clientEik && !requireClientAccess(req, res, clientEik)) return;
    if (!clientEik) return res.json({ success: false, error: 'Липсва client_eik.' });

    const d = db.getDB();
    const invoices = d.prepare(
      "SELECT * FROM invoices WHERE client_eik = ? AND status IN ('approved', 'corrected')"
    ).all(clientEik);

    const advances = invoices.filter(inv => {
      try {
        const kon = JSON.parse(inv.kontirovka_json || '{}');
        return kon.payment_method === 'advance';
      } catch (_) { return false; }
    }).map(inv => {
      // Check if already settled
      const settledEntries = d.prepare(
        "SELECT COALESCE(SUM(credit), 0) as settled FROM journal_lines WHERE client_eik = ? AND account_code = '402' AND document_ref = ? AND document_type = 'advance_settlement'"
      ).get(clientEik, inv.invoice_number);
      const settledAmount = settledEntries ? settledEntries.settled : 0;
      const remaining = (inv.total_amount || 0) - settledAmount;

      return {
        invoice_id: inv.invoice_id,
        invoice_number: inv.invoice_number,
        invoice_date: inv.invoice_date,
        supplier_name: inv.supplier_name,
        supplier_eik: inv.supplier_eik,
        total_amount: inv.total_amount,
        settled_amount: parseFloat(settledAmount.toFixed(2)),
        remaining_amount: parseFloat(remaining.toFixed(2)),
        status: remaining <= 0.01 ? 'settled' : 'pending',
      };
    });

    return res.json({ success: true, advances });
  } catch (err) {
    console.error(err.message); return res.json({ success: false, error: 'Вътрешна грешка на сървъра.' });
  }
});

// --- POST /api/journal-entry --- (manual journal entry)
app.post('/api/journal-entry', (req, res) => {
  try {
    const { client_eik, description, lines } = req.body;
    // FIX 2: Normalize date format (handle Bulgarian dd.mm.yyyy)
    const entry_date = toISODate(req.body.entry_date);
    if (!client_eik) return res.status(400).json({ success: false, error: 'Липсва client_eik.' });
    if (!requireClientAccess(req, res, client_eik)) return;
    if (!entry_date) return res.status(400).json({ success: false, error: 'Липсва entry_date.' });
    // Input length validation
    const descLenErr = validateMaxLength(description, 1000, 'Описание');
    if (descLenErr) return res.status(400).json({ success: false, error: descLenErr });

    // Period check: reject if the target period is closed
    const journalPeriod = entry_date.slice(0, 7);
    if (db.isPeriodClosed(client_eik, journalPeriod)) {
      return res.status(400).json({ success: false, error: 'Периодът е приключен.' });
    }

    if (!Array.isArray(lines) || lines.length === 0) {
      return res.status(400).json({ success: false, error: 'Липсват редове (lines).' });
    }

    // Validate balanced entry
    const totalDebit = lines.reduce((sum, l) => sum + (Number(l.debit) || 0), 0);
    const totalCredit = lines.reduce((sum, l) => sum + (Number(l.credit) || 0), 0);
    if (Math.abs(totalDebit - totalCredit) > 0.01) {
      return res.status(400).json({
        success: false,
        error: `Небалансирана статия: дебит=${totalDebit.toFixed(2)}, кредит=${totalCredit.toFixed(2)}`
      });
    }

    // Validate each line has account_code
    for (let i = 0; i < lines.length; i++) {
      if (!lines[i].account_code) {
        return res.status(400).json({ success: false, error: `Ред ${i + 1}: липсва account_code.` });
      }
    }

    // Generate entry_id
    const entryId = `MJE-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const period = entry_date.slice(0, 7);
    const userId = req.user ? req.user.id : null;

    const journalLines = lines.map(l => ({
      entry_id: entryId,
      entry_date: entry_date,
      account_code: l.account_code,
      account_name: l.account_name || null,
      debit: Number(l.debit) || 0,
      credit: Number(l.credit) || 0,
      description: l.description || description || null,
      client_eik: client_eik,
      invoice_id: null,
      document_type: 'manual',
      document_ref: null,
      partner_name: l.partner_name || null,
      partner_eik: l.partner_eik || null,
      period: period,
      user_id: userId,
    }));

    const d = db.getDB();
    d.transaction(() => {
      db.insertJournalEntry(journalLines);
      db.saveJournalEntryHeader(entryId, client_eik, entry_date, description || 'Ръчна операция', 'manual', period, lines, totalDebit, totalCredit, userId);
      db.logAudit('manual_journal_entry', 'journal', entryId, {
        client_eik: client_eik,
        entry_date: entry_date,
        lines_count: journalLines.length,
        total_debit: totalDebit,
        description: description || null,
        user_id: userId,
        user_email: req.user ? req.user.email : null,
      });
    })();

    return res.json({ success: true, entry_id: entryId, lines_count: journalLines.length });
  } catch (err) {
    console.error(err.message);
    return res.status(500).json({ success: false, error: 'Вътрешна грешка на сървъра.' });
  }
});

// --- POST /api/payroll --- (create payroll journal entries)
app.post('/api/payroll', (req, res) => {
  try {
    const { client_eik, period, employees } = req.body;
    if (!client_eik) return res.status(400).json({ success: false, error: 'Липсва client_eik.' });
    if (!requireClientAccess(req, res, client_eik)) return;
    if (!period || !/^\d{4}-\d{2}$/.test(period)) {
      return res.status(400).json({ success: false, error: 'Невалиден период. Формат: YYYY-MM' });
    }

    // Period-closed check
    if (db.isPeriodClosed(client_eik, period)) {
      return res.status(400).json({ success: false, error: 'Периодът е приключен.' });
    }

    if (!Array.isArray(employees) || employees.length === 0) {
      return res.status(400).json({ success: false, error: 'Липсват служители.' });
    }

    // Validate each employee
    for (let i = 0; i < employees.length; i++) {
      const emp = employees[i];
      if (!emp.name) return res.status(400).json({ success: false, error: `Служител ${i + 1}: липсва име.` });
      if (!emp.gross_salary || emp.gross_salary <= 0) return res.status(400).json({ success: false, error: `Служител ${i + 1}: невалидна брутна заплата.` });
    }

    // FIX 5: Server-side payroll rate validation (BG 2026 rates — interim law uses 2025 rates)
    // BG 2026 rates — split DOO + DZPO (matches D1/D6 export rates)
    const BG_RATES = { doo_employee: 0.1058, dzpo_employee: 0.022, doo_employer: 0.1412, dzpo_employer: 0.028, zo_employee: 0.032, zo_employer: 0.048, ddfl: 0.10 };
    const TOLERANCE = 1.0; // Allow ±1 lv tolerance for rounding
    for (let i = 0; i < employees.length; i++) {
      const emp = employees[i];
      const gross = Number(emp.gross_salary) || 0;
      if (gross <= 0) continue;

      // Validate social insurance employee (ДОО + ДЗПО combined)
      const expectedSocialEmp = Math.round(gross * (BG_RATES.doo_employee + BG_RATES.dzpo_employee) * 100) / 100;
      if (emp.social_insurance_employee != null && Math.abs(Number(emp.social_insurance_employee) - expectedSocialEmp) > TOLERANCE) {
        return res.status(400).json({ success: false, error: `Служител ${i + 1} (${emp.name}): Осигуровки служител ${Number(emp.social_insurance_employee).toFixed(2)} не съответства на очаквания ${expectedSocialEmp.toFixed(2)} (ДОО ${(BG_RATES.doo_employee * 100).toFixed(2)}% + ДЗПО ${(BG_RATES.dzpo_employee * 100).toFixed(1)}%).` });
      }

      // Validate social insurance employer (ДОО + ДЗПО combined)
      const expectedSocialEr = Math.round(gross * (BG_RATES.doo_employer + BG_RATES.dzpo_employer) * 100) / 100;
      if (emp.social_insurance_employer != null && Math.abs(Number(emp.social_insurance_employer) - expectedSocialEr) > TOLERANCE) {
        return res.status(400).json({ success: false, error: `Служител ${i + 1} (${emp.name}): Осигуровки работодател ${Number(emp.social_insurance_employer).toFixed(2)} не съответства на очаквания ${expectedSocialEr.toFixed(2)} (ДОО ${(BG_RATES.doo_employer * 100).toFixed(2)}% + ДЗПО ${(BG_RATES.dzpo_employer * 100).toFixed(1)}%).` });
      }

      // Validate health insurance employee (ЗО)
      const expectedHealthEmp = Math.round(gross * BG_RATES.zo_employee * 100) / 100;
      if (emp.health_insurance_employee != null && Math.abs(Number(emp.health_insurance_employee) - expectedHealthEmp) > TOLERANCE) {
        return res.status(400).json({ success: false, error: `Служител ${i + 1} (${emp.name}): ЗО служител ${Number(emp.health_insurance_employee).toFixed(2)} не съответства на очаквания ${expectedHealthEmp.toFixed(2)} (${(BG_RATES.zo_employee * 100).toFixed(1)}%).` });
      }

      // Validate health insurance employer (ЗО)
      const expectedHealthEr = Math.round(gross * BG_RATES.zo_employer * 100) / 100;
      if (emp.health_insurance_employer != null && Math.abs(Number(emp.health_insurance_employer) - expectedHealthEr) > TOLERANCE) {
        return res.status(400).json({ success: false, error: `Служител ${i + 1} (${emp.name}): ЗО работодател ${Number(emp.health_insurance_employer).toFixed(2)} не съответства на очаквания ${expectedHealthEr.toFixed(2)} (${(BG_RATES.zo_employer * 100).toFixed(1)}%).` });
      }

      // Validate income tax (ДДФЛ) — 10% of taxable income (gross - social_emp - health_emp)
      if (emp.income_tax != null) {
        const taxableIncome = gross - (Number(emp.social_insurance_employee) || 0) - (Number(emp.health_insurance_employee) || 0);
        const expectedTax = Math.round(taxableIncome * BG_RATES.ddfl * 100) / 100;
        if (Math.abs(Number(emp.income_tax) - expectedTax) > TOLERANCE) {
          return res.status(400).json({ success: false, error: `Служител ${i + 1} (${emp.name}): ДДФЛ ${Number(emp.income_tax).toFixed(2)} не съответства на очаквания ${expectedTax.toFixed(2)} (10% от ${taxableIncome.toFixed(2)}).` });
        }
      }
    }

    // FIX 2 (Argus v2): Old payroll deletion moved INSIDE the transaction below.
    // Previously it was here (outside), which meant if the new insert failed, old data was lost.
    const existingPayroll = db.getPayroll(client_eik, period);

    // Aggregate totals across all employees
    let totalGross = 0;
    let totalSocialEmp = 0;
    let totalHealthEmp = 0;
    let totalTax = 0;
    let totalNet = 0;
    let totalSocialEr = 0;
    let totalHealthEr = 0;

    for (const emp of employees) {
      totalGross += Number(emp.gross_salary) || 0;
      totalSocialEmp += Number(emp.social_insurance_employee) || 0;
      totalHealthEmp += Number(emp.health_insurance_employee) || 0;
      totalTax += Number(emp.income_tax) || 0;
      totalNet += Number(emp.net_salary) || 0;
      totalSocialEr += Number(emp.social_insurance_employer) || 0;
      totalHealthEr += Number(emp.health_insurance_employer) || 0;
    }

    // Round to 2 decimals
    totalGross = Math.round(totalGross * 100) / 100;
    totalSocialEmp = Math.round(totalSocialEmp * 100) / 100;
    totalHealthEmp = Math.round(totalHealthEmp * 100) / 100;
    totalTax = Math.round(totalTax * 100) / 100;
    totalNet = Math.round(totalNet * 100) / 100;
    totalSocialEr = Math.round(totalSocialEr * 100) / 100;
    totalHealthEr = Math.round(totalHealthEr * 100) / 100;

    const totalEmployerExpense = Math.round((totalSocialEr + totalHealthEr) * 100) / 100;

    // Use last day of the period as entry date
    const [yr, mo] = period.split('-').map(Number);
    const lastDay = new Date(yr, mo, 0).getDate();
    const entryDate = `${period}-${String(lastDay).padStart(2, '0')}`;

    const entryId = `PAY-${period}-${client_eik}-${Date.now()}`;
    const userId = req.user ? req.user.id : null;

    // Build journal lines for payroll
    // 1. Salary accrual: Dt 604 / Ct 421 — gross
    // 2. Employee social insurance: Dt 421 / Ct 452
    // 3. Employee health insurance: Dt 421 / Ct 453
    // 4. Income tax: Dt 421 / Ct 454
    // 5. Employer social insurance: Dt 605 / Ct 452
    // 6. Employer health insurance: Dt 605 / Ct 453
    const journalLines = [];
    const baseProps = {
      entry_id: entryId,
      entry_date: entryDate,
      client_eik: client_eik,
      invoice_id: null,
      document_type: 'payroll',
      document_ref: `Ведомост ${period}`,
      partner_name: null,
      partner_eik: null,
      period: period,
      user_id: userId,
    };

    // 1. Salary accrual: Dt 604 (gross)
    journalLines.push({ ...baseProps, account_code: '604', account_name: 'Разходи за заплати', debit: totalGross, credit: 0, description: `Начислени заплати ${period}` });
    // 1. Ct 421 (gross)
    journalLines.push({ ...baseProps, account_code: '421', account_name: 'Персонал - възнаграждения', debit: 0, credit: totalGross, description: `Начислени заплати ${period}` });

    // 2. Employee social: Dt 421 / Ct 452
    if (totalSocialEmp > 0) {
      journalLines.push({ ...baseProps, account_code: '421', account_name: 'Персонал - възнаграждения', debit: totalSocialEmp, credit: 0, description: `ДОО служител ${period}` });
      journalLines.push({ ...baseProps, account_code: '452', account_name: 'Разчети за ДОО', debit: 0, credit: totalSocialEmp, description: `ДОО служител ${period}` });
    }

    // 3. Employee health: Dt 421 / Ct 453
    if (totalHealthEmp > 0) {
      journalLines.push({ ...baseProps, account_code: '421', account_name: 'Персонал - възнаграждения', debit: totalHealthEmp, credit: 0, description: `ЗО служит��л ${period}` });
      journalLines.push({ ...baseProps, account_code: '453', account_name: 'Разчети за ЗО', debit: 0, credit: totalHealthEmp, description: `ЗО слу��ител ${period}` });
    }

    // 4. Income tax: Dt 421 / Ct 454
    if (totalTax > 0) {
      journalLines.push({ ...baseProps, account_code: '421', account_name: 'Персонал - възн��граждения', debit: totalTax, credit: 0, description: `ДДФЛ ${period}` });
      journalLines.push({ ...baseProps, account_code: '454', account_name: 'Разчети за данък върху доходите', debit: 0, credit: totalTax, description: `ДДФЛ ${period}` });
    }

    // 5. Employer social: Dt 605 / Ct 452
    if (totalSocialEr > 0) {
      journalLines.push({ ...baseProps, account_code: '605', account_name: 'Разходи за осигуровки', debit: totalSocialEr, credit: 0, description: `ДОО работодател ${period}` });
      journalLines.push({ ...baseProps, account_code: '452', account_name: 'Разчети за ДОО', debit: 0, credit: totalSocialEr, description: `ДОО работодател ${period}` });
    }

    // 6. Employer health: Dt 605 / Ct 453
    if (totalHealthEr > 0) {
      journalLines.push({ ...baseProps, account_code: '605', account_name: 'Разходи за осигуровки', debit: totalHealthEr, credit: 0, description: `ЗО работодател ${period}` });
      journalLines.push({ ...baseProps, account_code: '453', account_name: 'Разче��и за ЗО', debit: 0, credit: totalHealthEr, description: `ЗО работодател ${period}` });
    }

    // Validate balanced entry
    const totalDebit = journalLines.reduce((s, l) => s + l.debit, 0);
    const totalCredit = journalLines.reduce((s, l) => s + l.credit, 0);
    if (Math.abs(totalDebit - totalCredit) > 0.01) {
      return res.status(400).json({
        success: false,
        error: `Небалансирана статия: дебит=${totalDebit.toFixed(2)}, кредит=${totalCredit.toFixed(2)}`
      });
    }

    // FIX 2 (Argus v2): Wrap old-data deletion + all payroll writes in a single SQLite transaction.
    // If any step fails (delete old, insert journal, header, payroll record), all roll back.
    // Previously, old payroll data was deleted BEFORE the transaction, risking data loss on failure.
    const payrollD = db.getDB();
    const payrollTx = payrollD.transaction(() => {
      // Delete old payroll data first (inside transaction — rolls back if new insert fails)
      if (existingPayroll && existingPayroll.length > 0) {
        const oldEntryId = existingPayroll[0].journal_entry_id;
        if (oldEntryId) {
          db.deleteJournalLinesByEntryId(oldEntryId);
          db.deleteJournalEntryHeader(oldEntryId);
        }
        db.deletePayroll(client_eik, period);
      }
      db.insertJournalEntry(journalLines);
      db.saveJournalEntryHeader(entryId, client_eik, entryDate, `Ведомост заплати ${period}`, 'payroll', period, journalLines, totalDebit, totalCredit, userId);
      db.savePayroll(client_eik, period, employees, entryId, userId);
      db.logAudit('payroll_posted', 'payroll', entryId, {
        client_eik,
        period,
        employees_count: employees.length,
        total_gross: totalGross,
        total_net: totalNet,
        total_debit: totalDebit,
        user_id: userId,
        user_email: req.user ? req.user.email : null,
      });
    });
    payrollTx();

    return res.json({
      success: true,
      entry_id: entryId,
      lines_count: journalLines.length,
      totals: { gross: totalGross, social_emp: totalSocialEmp, health_emp: totalHealthEmp, tax: totalTax, net: totalNet, social_er: totalSocialEr, health_er: totalHealthEr },
    });
  } catch (err) {
    console.error(err.message);
    return res.status(500).json({ success: false, error: 'Вътрешна грешка на сървъра.' });
  }
});

// --- GET /api/payroll --- (get payroll entries for a client/period)
app.get('/api/payroll', (req, res) => {
  try {
    const clientEik = req.query.client_eik;
    if (!clientEik) return res.status(400).json({ success: false, error: 'Липсва client_eik.' });
    if (!requireClientAccess(req, res, clientEik)) return;
    const period = req.query.period || null;
    const rows = db.getPayroll(clientEik, period);
    // Parse employees_json
    const payrolls = rows.map(r => ({
      ...r,
      employees: r.employees_json ? JSON.parse(r.employees_json) : [],
    }));
    return res.json({ success: true, payrolls });
  } catch (err) {
    console.error(err.message);
    return res.status(500).json({ success: false, error: 'Вътрешна грешка на сървъра.' });
  }
});

// --- DELETE /api/payroll --- (reverse/delete payroll for a period)
app.delete('/api/payroll', (req, res) => {
  try {
    const clientEik = req.query.client_eik;
    const period = req.query.period;
    if (!clientEik) return res.status(400).json({ success: false, error: 'Липсва client_eik.' });
    if (!requireClientAccess(req, res, clientEik)) return;
    if (!period) return res.status(400).json({ success: false, error: 'Липсва period.' });

    if (db.isPeriodClosed(clientEik, period)) {
      return res.status(400).json({ success: false, error: 'Периодът е приключен.' });
    }

    // Find the payroll record to get the journal entry ID
    const rows = db.getPayroll(clientEik, period);
    if (rows.length === 0) {
      return res.status(404).json({ success: false, error: 'Няма ведомост за този период.' });
    }

    const payroll = rows[0];
    // Atomic: delete journal + payroll in one transaction
    const deletePayrollAtomic = db.getDB().transaction(() => {
      if (payroll.journal_entry_id) {
        db.deleteJournalLinesByEntryId(payroll.journal_entry_id);
        db.deleteJournalEntryHeader(payroll.journal_entry_id);
      }
      db.deletePayroll(clientEik, period);
    });
    deletePayrollAtomic();

    db.logAudit('payroll_deleted', 'payroll', payroll.journal_entry_id || period, {
      client_eik: clientEik,
      period,
      user_id: req.user ? req.user.id : null,
      user_email: req.user ? req.user.email : null,
    });

    return res.json({ success: true });
  } catch (err) {
    console.error(err.message);
    return res.status(500).json({ success: false, error: 'Вътрешна грешка на сървъра.' });
  }
});



// ========================
// Payslip HTML Generation (Фиш за заплата)
// ========================

// GET /api/payroll/payslip-html — returns styled HTML payslip for an employee (print-ready)
app.get('/api/payroll/payslip-html', (req, res) => {
  try {
    const clientEik = req.query.client_eik;
    const period = req.query.period;
    const employeeIndex = Number(req.query.employee_index);
    if (!clientEik) return res.status(400).json({ success: false, error: 'Липсва client_eik.' });
    if (!requireClientAccess(req, res, clientEik)) return;
    if (!period) return res.status(400).json({ success: false, error: 'Липсва period.' });

    const rows = db.getPayroll(clientEik, period);
    if (rows.length === 0) {
      return res.status(404).json({ success: false, error: 'Няма ведомост за този период.' });
    }

    const payroll = rows[0];
    let employees = [];
    try { employees = typeof payroll.employees_json === 'string' ? JSON.parse(payroll.employees_json) : (payroll.employees_json || []); } catch (e) { employees = []; }

    if (isNaN(employeeIndex) || employeeIndex < 0 || employeeIndex >= employees.length) {
      return res.status(400).json({ success: false, error: 'Невалиден индекс на служител.' });
    }

    const emp = employees[employeeIndex];

    // Fetch company info for header
    const client = db.getClient(clientEik);
    const companyName = client ? (client.name || clientEik) : clientEik;
    const gross = Number(emp.gross_salary) || 0;
    const socEmp = Number(emp.social_insurance_employee) || 0;
    const healthEmp = Number(emp.health_insurance_employee) || 0;
    const tax = Number(emp.income_tax) || 0;
    const net = Number(emp.net_salary) || 0;
    const socEr = Number(emp.social_insurance_employer) || 0;
    const healthEr = Number(emp.health_insurance_employer) || 0;

    const escHtml = (s) => String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    // Payslip shows in client's default currency; D1/D6 always stay BGN (НАП requirement)
    const clientCurrency = getClientCurrency(clientEik);
    const currencySymbol = clientCurrency === 'EUR' ? '\u20AC' : 'лв.';
    const fmtPayslip = (n) => {
      let amount = Number(n);
      if (clientCurrency === 'EUR') amount = bgnToEur(amount);
      return amount.toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ' ') + ' ' + currencySymbol;
    };
    // Keep fmtBGN as alias for backward compatibility in template
    const fmtBGN = fmtPayslip;

    const html = `<!DOCTYPE html>
<html lang="bg">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Фиш за заплата — ${escHtml(emp.name)} — ${period}</title>
<style>
@media print { body { margin: 0; } .no-print { display: none !important; } }
*, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }
body { font-family: 'Segoe UI', Arial, sans-serif; background: #f1f5f9; padding: 24px; color: #1e293b; }
.payslip { max-width: 600px; margin: 0 auto; background: #fff; border: 1px solid #e2e8f0; border-radius: 8px; padding: 32px; box-shadow: 0 2px 8px rgba(0,0,0,0.06); }
.payslip-header { text-align: center; margin-bottom: 24px; border-bottom: 2px solid #2563eb; padding-bottom: 16px; }
.payslip-header h1 { font-size: 18px; font-weight: 700; color: #2563eb; margin-bottom: 4px; }
.payslip-header p { font-size: 13px; color: #64748b; }
.payslip-info { display: flex; justify-content: space-between; margin-bottom: 20px; font-size: 13px; }
.payslip-info div { flex: 1; }
.payslip-info label { font-weight: 600; color: #64748b; display: block; margin-bottom: 2px; font-size: 11px; text-transform: uppercase; }
.payslip-info span { font-weight: 500; }
table { width: 100%; border-collapse: collapse; font-size: 13px; margin-bottom: 20px; }
th { background: #f8fafc; text-align: left; padding: 8px 12px; font-weight: 600; color: #475569; border-bottom: 2px solid #e2e8f0; font-size: 12px; }
td { padding: 8px 12px; border-bottom: 1px solid #f1f5f9; }
td.amount { text-align: right; font-variant-numeric: tabular-nums; }
.total-row td { font-weight: 700; border-top: 2px solid #e2e8f0; background: #f8fafc; font-size: 14px; }
.net-row td { font-weight: 700; font-size: 16px; color: #059669; border-top: 2px solid #059669; }
.footer { text-align: center; font-size: 11px; color: #94a3b8; margin-top: 16px; }
.print-btn { display: block; margin: 16px auto 0; padding: 10px 24px; background: #2563eb; color: #fff; border: none; border-radius: 6px; font-size: 14px; font-weight: 600; cursor: pointer; }
.print-btn:hover { background: #1d4ed8; }
</style>
</head>
<body>
<div class="payslip">
  <div class="payslip-header">
    <h1>${escHtml(companyName)}</h1>
    <p>ЕИК: ${escHtml(clientEik)}</p>
  </div>
  <div style="text-align:center;margin-bottom:16px;">
    <h2 style="font-size:16px;font-weight:700;color:#1e293b;">ФИШ ЗА РАБОТНА ЗАПЛАТА</h2>
    <p style="font-size:13px;color:#64748b;">Период: ${escHtml(period)}</p>
  </div>
  <div class="payslip-info">
    <div><label>Служител</label><span>${escHtml(emp.name)}</span></div>
    <div><label>ЕГН</label><span>${escHtml(emp.egn || '—')}</span></div>
  </div>
  <table>
    <thead><tr><th>Описание</th><th style="text-align:right;">Сума</th></tr></thead>
    <tbody>
      <tr><td>Брутна заплата</td><td class="amount">${fmtBGN(gross)}</td></tr>
      <tr class="total-row"><td colspan="2" style="padding:4px 12px;font-size:12px;color:#64748b;">Удръжки на служител</td></tr>
      <tr><td>ДОО + ДЗПО (${(12.78)}%)</td><td class="amount">-${fmtBGN(socEmp)}</td></tr>
      <tr><td>ЗО (${(3.2)}%)</td><td class="amount">-${fmtBGN(healthEmp)}</td></tr>
      <tr><td>ДДФЛ (10%)</td><td class="amount">-${fmtBGN(tax)}</td></tr>
      <tr class="net-row"><td>Нетна заплата</td><td class="amount">${fmtBGN(net)}</td></tr>
      <tr class="total-row"><td colspan="2" style="padding:4px 12px;font-size:12px;color:#64748b;">За сметка на работодател</td></tr>
      <tr><td>ДОО + ДЗПО работодател (${(16.92)}%)</td><td class="amount">${fmtBGN(socEr)}</td></tr>
      <tr><td>ЗО работодател (${(4.8)}%)</td><td class="amount">${fmtBGN(healthEr)}</td></tr>
      <tr class="total-row"><td>Общо разход работодател</td><td class="amount">${fmtBGN(gross + socEr + healthEr)}</td></tr>
    </tbody>
  </table>
  <div class="footer">Документ генериран от AutomatON Argus</div>
</div>
<button class="print-btn no-print" onclick="window.print()">Принтирай / Запази PDF</button>
<script>window.onload = function() { window.print(); };</script>
</body>
</html>`;

    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    return res.send(html);
  } catch (err) {
    console.error(err.message);
    return res.status(500).json({ success: false, error: 'Вътрешна грешка на сървъра.' });
  }
});

// ========================
// Declaration 1 + Declaration 6 (Payroll НАП Filing)
// ========================

// BG 2026 insurance rates (split for Declaration 1)
const D1_RATES = {
  doo_employer: 0.1412,   // ДОО работодател 14.12%
  doo_employee: 0.1058,   // ДОО работник 10.58%
  dzpo_employer: 0.028,   // ДЗПО работодател 2.8%
  dzpo_employee: 0.022,   // ДЗПО работник 2.2%
  zo_employer: 0.048,     // ЗО работодател 4.8%
  zo_employee: 0.032,     // ЗО работник 3.2%
  ddfl: 0.10,             // ДДФЛ 10%
};
const MAX_INSURANCE_INCOME_2026 = 3750; // Максимален осигурителен доход 2026
const MIN_INSURANCE_INCOME_2026 = 933;  // Минимален осигурителен доход 2026

// Helper: split employee name into first/middle/last
function splitBgName(fullName) {
  const parts = String(fullName || '').trim().split(/\s+/);
  if (parts.length >= 3) return { first: parts[0], middle: parts[1], last: parts.slice(2).join(' ') };
  if (parts.length === 2) return { first: parts[0], middle: '', last: parts[1] };
  return { first: parts[0] || '', middle: '', last: '' };
}

// GET /api/export/declaration-1 — Declaration 1 (Декларация обр.1) per employee
app.get('/api/export/declaration-1', (req, res) => {
  try {
    const clientEik = req.query.client_eik;
    const period = req.query.period; // YYYY-MM
    if (!clientEik) return res.status(400).json({ success: false, error: 'Липсва client_eik.' });
    if (!requireClientAccess(req, res, clientEik)) return;
    if (!period || !/^\d{4}-\d{2}$/.test(period)) {
      return res.status(400).json({ success: false, error: 'Невалиден период. Формат: YYYY-MM' });
    }

    const rows = db.getPayroll(clientEik, period);
    if (!rows || rows.length === 0) {
      return res.status(404).json({ success: false, error: 'Няма ведомост за този период.' });
    }

    const employees = rows[0].employees_json ? JSON.parse(rows[0].employees_json) : [];
    if (employees.length === 0) {
      return res.status(404).json({ success: false, error: 'Няма служители във ведомостта.' });
    }

    const [year, month] = period.split('-');
    // Working days in the month (approximate — weekdays)
    const daysInMonth = new Date(Number(year), Number(month), 0).getDate();
    let workingDays = 0;
    for (let d = 1; d <= daysInMonth; d++) {
      const dow = new Date(Number(year), Number(month) - 1, d).getDay();
      if (dow !== 0 && dow !== 6) workingDays++;
    }

    const lines = [];
    for (const emp of employees) {
      const gross = Number(emp.gross_salary) || 0;
      if (gross <= 0) continue;

      // Cap insurance income at max
      const insuranceIncome = Math.min(gross, MAX_INSURANCE_INCOME_2026);

      // Compute individual contribution amounts
      const dooEmployer = Math.round(insuranceIncome * D1_RATES.doo_employer * 100) / 100;
      const dooEmployee = Math.round(insuranceIncome * D1_RATES.doo_employee * 100) / 100;
      const dzpoEmployer = Math.round(insuranceIncome * D1_RATES.dzpo_employer * 100) / 100;
      const dzpoEmployee = Math.round(insuranceIncome * D1_RATES.dzpo_employee * 100) / 100;
      const zoEmployer = Math.round(insuranceIncome * D1_RATES.zo_employer * 100) / 100;
      const zoEmployee = Math.round(insuranceIncome * D1_RATES.zo_employee * 100) / 100;

      // Tax base: gross - employee portions of DOO + DZPO + ZO
      const taxBase = Math.round((gross - dooEmployee - dzpoEmployee - zoEmployee) * 100) / 100;
      const ddfl = Math.round(taxBase * D1_RATES.ddfl * 100) / 100;

      const nameParts = splitBgName(emp.name);
      const egn = emp.egn || '0000000000'; // ЕГН (placeholder if not provided)

      // Format: 1;EIK;БУЛСТАТ;месец;година;вид_осиг;ЕГН;име;презиме;фамилия;дни;осиг_доход;ДОО_раб;ДОО_сл;ЗО_раб;ЗО_сл;ДЗПО_раб;ДЗПО_сл;данък
      const line = [
        '1',
        clientEik,
        '',                            // БУЛСТАТ (same as EIK for most)
        month,                         // месец
        year,                          // година
        '01',                          // вид осигуряване (01 = трудов договор)
        egn,                           // ЕГН
        nameParts.first,               // име
        nameParts.middle,              // презиме
        nameParts.last,                // фамилия
        String(workingDays),           // работни дни
        insuranceIncome.toFixed(2),    // осигурителен доход
        dooEmployer.toFixed(2),        // ДОО работодател
        dooEmployee.toFixed(2),        // ДОО работник
        zoEmployer.toFixed(2),         // ЗО работодател
        zoEmployee.toFixed(2),         // ЗО работник
        dzpoEmployer.toFixed(2),       // ДЗПО работодател
        dzpoEmployee.toFixed(2),       // ДЗПО работник
        ddfl.toFixed(2),               // ДДФЛ
      ].join(';');

      lines.push(line);
    }

    const content = lines.join('\r\n') + (lines.length > 0 ? '\r\n' : '');
    const encoded = iconv.encode(content, 'win1251');

    const filename = 'EMPL' + year + '_' + month + '_D1.txt';
    res.setHeader('Content-Type', 'application/octet-stream');
    res.setHeader('Content-Disposition', 'attachment; filename="' + filename + '"');
    res.send(encoded);

    db.logAudit('export_declaration_1', 'payroll', clientEik, {
      client_eik: clientEik,
      period,
      employees_count: employees.length,
      user_id: req.user ? req.user.id : null,
      user_email: req.user ? req.user.email : null,
    });
  } catch (err) {
    console.error(err.message);
    return res.status(500).json({ success: false, error: 'Вътрешна грешка на сървъра.' });
  }
});

// GET /api/export/declaration-6 — Declaration 6 (Декларация обр.6) aggregate
app.get('/api/export/declaration-6', (req, res) => {
  try {
    const clientEik = req.query.client_eik;
    const period = req.query.period; // YYYY-MM
    if (!clientEik) return res.status(400).json({ success: false, error: 'Липсва client_eik.' });
    if (!requireClientAccess(req, res, clientEik)) return;
    if (!period || !/^\d{4}-\d{2}$/.test(period)) {
      return res.status(400).json({ success: false, error: 'Невалиден период. Формат: YYYY-MM' });
    }

    const rows = db.getPayroll(clientEik, period);
    if (!rows || rows.length === 0) {
      return res.status(404).json({ success: false, error: 'Няма ведомост за този период.' });
    }

    const employees = rows[0].employees_json ? JSON.parse(rows[0].employees_json) : [];
    if (employees.length === 0) {
      return res.status(404).json({ success: false, error: 'Няма служители във ведомостта.' });
    }

    const [year, month] = period.split('-');

    // Aggregate employer portions across all employees
    let totalDooEmployer = 0;
    let totalZoEmployer = 0;
    let totalDzpoEmployer = 0;
    let totalDdfl = 0;

    for (const emp of employees) {
      const gross = Number(emp.gross_salary) || 0;
      if (gross <= 0) continue;

      const insuranceIncome = Math.min(gross, MAX_INSURANCE_INCOME_2026);

      totalDooEmployer += Math.round(insuranceIncome * D1_RATES.doo_employer * 100) / 100;
      totalZoEmployer += Math.round(insuranceIncome * D1_RATES.zo_employer * 100) / 100;
      totalDzpoEmployer += Math.round(insuranceIncome * D1_RATES.dzpo_employer * 100) / 100;

      // Tax: 10% of (gross - employee DOO - employee DZPO - employee ZO)
      const dooEmp = Math.round(insuranceIncome * D1_RATES.doo_employee * 100) / 100;
      const dzpoEmp = Math.round(insuranceIncome * D1_RATES.dzpo_employee * 100) / 100;
      const zoEmp = Math.round(insuranceIncome * D1_RATES.zo_employee * 100) / 100;
      const taxBase = Math.round((gross - dooEmp - dzpoEmp - zoEmp) * 100) / 100;
      totalDdfl += Math.round(taxBase * D1_RATES.ddfl * 100) / 100;
    }

    totalDooEmployer = Math.round(totalDooEmployer * 100) / 100;
    totalZoEmployer = Math.round(totalZoEmployer * 100) / 100;
    totalDzpoEmployer = Math.round(totalDzpoEmployer * 100) / 100;
    totalDdfl = Math.round(totalDdfl * 100) / 100;

    // Payment date: 25th of next month (standard deadline)
    const nextMonth = Number(month) === 12 ? 1 : Number(month) + 1;
    const nextYear = Number(month) === 12 ? Number(year) + 1 : Number(year);
    const paymentDate = String(25).padStart(2, '0') + '.' + String(nextMonth).padStart(2, '0') + '.' + nextYear;

    // Format: 6;ЕИК;месец;година;ДОО_общо;ЗО_общо;ДЗПО_общо;данък_общо;дата_плащане
    const line = [
      '6',
      clientEik,
      month,
      year,
      totalDooEmployer.toFixed(2),
      totalZoEmployer.toFixed(2),
      totalDzpoEmployer.toFixed(2),
      totalDdfl.toFixed(2),
      paymentDate,
    ].join(';');

    const content = line + '\r\n';
    const encoded = iconv.encode(content, 'win1251');

    const filename = 'EMPL' + year + '_' + month + '_D6.txt';
    res.setHeader('Content-Type', 'application/octet-stream');
    res.setHeader('Content-Disposition', 'attachment; filename="' + filename + '"');
    res.send(encoded);

    db.logAudit('export_declaration_6', 'payroll', clientEik, {
      client_eik: clientEik,
      period,
      employees_count: employees.length,
      total_doo: totalDooEmployer,
      total_zo: totalZoEmployer,
      total_dzpo: totalDzpoEmployer,
      total_ddfl: totalDdfl,
      user_id: req.user ? req.user.id : null,
      user_email: req.user ? req.user.email : null,
    });
  } catch (err) {
    console.error(err.message);
    return res.status(500).json({ success: false, error: 'Вътрешна грешка на сървъра.' });
  }
});

// ========================
// Fixed Assets (DMA) API
// ========================

// GET /api/fixed-assets — list fixed assets for a client
app.get('/api/fixed-assets', (req, res) => {
  try {
    const clientEik = req.query.client_eik;
    if (!clientEik) return res.status(400).json({ success: false, error: 'Липсва client_eik.' });
    if (!requireClientAccess(req, res, clientEik)) return;

    const filters = {};
    if (req.query.status) filters.status = req.query.status;
    if (req.query.category) filters.category = req.query.category;

    const assets = db.getFixedAssets(clientEik, filters);
    return res.json({ success: true, assets });
  } catch (err) {
    console.error(err.message);
    return res.status(500).json({ success: false, error: 'Вътрешна грешка на сървъра.' });
  }
});

// POST /api/fixed-assets — add new fixed asset
app.post('/api/fixed-assets', (req, res) => {
  try {
    const { client_eik, name, category, account_code, amortization_account,
      acquisition_date, acquisition_value, useful_life_months, residual_value,
      asset_code, invoice_id, notes, depreciation_method, tax_depreciation_rate } = req.body;

    if (!client_eik) return res.status(400).json({ success: false, error: 'Липсва client_eik.' });
    if (!requireClientAccess(req, res, client_eik)) return;
    if (!name || !category || !account_code || !acquisition_date || !acquisition_value || !useful_life_months) {
      return res.status(400).json({ success: false, error: 'Липсват задължителни полета (name, category, account_code, acquisition_date, acquisition_value, useful_life_months).' });
    }

    // Validate depreciation method against registry
    const method = depreciation_method || 'linear';
    if (!db.DEPRECIATION_METHODS[method]) {
      return res.status(400).json({ success: false, error: 'Невалиден метод на амортизация: ' + method + '. Допустими: ' + Object.keys(db.DEPRECIATION_METHODS).join(', ') });
    }

    const asset = db.insertFixedAsset({
      client_eik, name, category, account_code,
      amortization_account: amortization_account || (account_code.startsWith('2') && Number(account_code) <= 206 ? '241' : '242'),
      acquisition_date, acquisition_value, useful_life_months,
      residual_value: residual_value || 0,
      asset_code: asset_code || null,
      invoice_id: invoice_id || null,
      notes: notes || null,
      depreciation_method: method,
      tax_depreciation_rate: tax_depreciation_rate != null ? Number(tax_depreciation_rate) : null,
    });

    db.logAudit('fixed_asset_created', 'fixed_asset', String(asset.id), {
      client_eik, name, account_code, acquisition_value,
    });

    return res.json({ success: true, asset });
  } catch (err) {
    console.error(err.message);
    return res.status(500).json({ success: false, error: 'Вътрешна грешка на сървъра.' });
  }
});

// PUT /api/fixed-assets/:id — update fixed asset
app.put('/api/fixed-assets/:id', (req, res) => {
  try {
    const id = Number(req.params.id);
    const existing = db.getFixedAsset(id);
    if (!existing) return res.status(404).json({ success: false, error: 'Активът не е намерен.' });
    if (!requireClientAccess(req, res, existing.client_eik)) return;

    // Валидация на метода на амортизация (ако е подаден)
    if (req.body.depreciation_method && !db.DEPRECIATION_METHODS[req.body.depreciation_method]) {
      return res.status(400).json({ success: false, error: 'Невалиден метод на амортизация: ' + req.body.depreciation_method + '. Допустими: ' + Object.keys(db.DEPRECIATION_METHODS).join(', ') });
    }

    const asset = db.updateFixedAsset(id, req.body);
    db.logAudit('fixed_asset_updated', 'fixed_asset', String(id), { updates: req.body });
    return res.json({ success: true, asset });
  } catch (err) {
    console.error(err.message);
    return res.status(500).json({ success: false, error: 'Вътрешна грешка на сървъра.' });
  }
});

// DELETE /api/fixed-assets/:id — dispose fixed asset
app.delete('/api/fixed-assets/:id', (req, res) => {
  try {
    const id = Number(req.params.id);
    const existing = db.getFixedAsset(id);
    if (!existing) return res.status(404).json({ success: false, error: 'Активът не е намерен.' });
    if (!requireClientAccess(req, res, existing.client_eik)) return;

    const disposed_date = req.body?.disposed_date || new Date().toISOString().slice(0, 10);
    const sale_amount = Number(req.body?.sale_amount) || 0;

    // Generate disposal journal entries (gain/loss accounting)
    const bookValue = (Number(existing.acquisition_value) || 0) - (Number(existing.accumulated_depreciation) || 0);
    const entryId = 'DISPOSE-' + id + '-' + Date.now();
    const period = disposed_date.slice(0, 7); // YYYY-MM
    const journalLines = [];

    // Write off accumulated depreciation: Dt amortization_account / Ct asset account
    if ((Number(existing.accumulated_depreciation) || 0) > 0) {
      journalLines.push({
        entry_id: entryId, entry_date: disposed_date, account_code: existing.amortization_account || '241',
        account_name: 'Амортизация (отписване)', debit: Number(existing.accumulated_depreciation), credit: 0,
        description: 'Отписване натрупана амортизация: ' + (existing.name || ''),
        client_eik: existing.client_eik, document_type: 'disposal', document_ref: 'ДМА #' + id,
        partner_name: null, partner_eik: null, period: period,
      });
      journalLines.push({
        entry_id: entryId, entry_date: disposed_date, account_code: existing.account_code,
        account_name: 'Актив (амортизация)', debit: 0, credit: Number(existing.accumulated_depreciation),
        description: 'Отписване натрупана амортизация: ' + (existing.name || ''),
        client_eik: existing.client_eik, document_type: 'disposal', document_ref: 'ДМА #' + id,
        partner_name: null, partner_eik: null, period: period,
      });
    }

    // Write off remaining book value as loss: Dt 609 / Ct asset account
    if (bookValue > 0) {
      journalLines.push({
        entry_id: entryId, entry_date: disposed_date, account_code: '609',
        account_name: 'Други разходи (отписване ДМА)', debit: bookValue, credit: 0,
        description: 'Отписване остатъчна стойност: ' + (existing.name || ''),
        client_eik: existing.client_eik, document_type: 'disposal', document_ref: 'ДМА #' + id,
        partner_name: null, partner_eik: null, period: period,
      });
      journalLines.push({
        entry_id: entryId, entry_date: disposed_date, account_code: existing.account_code,
        account_name: 'Актив (остатъчна стойност)', debit: 0, credit: bookValue,
        description: 'Отписване остатъчна стойност: ' + (existing.name || ''),
        client_eik: existing.client_eik, document_type: 'disposal', document_ref: 'ДМА #' + id,
        partner_name: null, partner_eik: null, period: period,
      });
    }

    // Sale proceeds lines: Dt 503 (Bank) / Ct 709 (Other revenue)
    const saleLines = [];
    if (sale_amount > 0) {
      const saleEntryId = entryId + '-SALE';
      saleLines.push(
        {
          entry_id: saleEntryId, entry_date: disposed_date, account_code: '503',
          account_name: 'Разплащателна сметка', debit: sale_amount, credit: 0,
          description: 'Продажба на ДМА: ' + (existing.name || ''),
          client_eik: existing.client_eik, document_type: 'disposal', document_ref: 'ДМА #' + id,
          partner_name: null, partner_eik: null, period: period,
        },
        {
          entry_id: saleEntryId, entry_date: disposed_date, account_code: '709',
          account_name: 'Други приходи (продажба ДМА)', debit: 0, credit: sale_amount,
          description: 'Продажба на ДМА: ' + (existing.name || ''),
          client_eik: existing.client_eik, document_type: 'disposal', document_ref: 'ДМА #' + id,
          partner_name: null, partner_eik: null, period: period,
        },
      );
    }

    // FIX 3 (Argus v2): Wrap disposal status update + journal writes in a single transaction.
    // Previously, disposeFixedAsset ran BEFORE journal writes — if journal failed, asset was
    // marked disposed but no accounting entry existed.
    const disposalD = db.getDB();
    let asset;
    const disposalTx = disposalD.transaction(() => {
      asset = db.disposeFixedAsset(id, disposed_date, sale_amount);
      if (journalLines.length > 0) {
        db.insertJournalEntry(journalLines);
      }
      if (saleLines.length > 0) {
        db.insertJournalEntry(saleLines);
      }
      db.logAudit('fixed_asset_disposed', 'fixed_asset', String(id), { disposed_date, sale_amount, book_value: bookValue });
    });
    disposalTx();

    return res.json({ success: true, asset, journal_entry_id: entryId });
  } catch (err) {
    console.error(err.message);
    return res.status(500).json({ success: false, error: 'Вътрешна грешка на сървъра.' });
  }
});

// POST /api/depreciation/calculate — calculate monthly depreciation and create journal entries
// Uses the DEPRECIATION_METHODS registry from db.js (map pattern, no if/else chains)
app.post('/api/depreciation/calculate', (req, res) => {
  try {
    const { client_eik, period } = req.body;
    if (!client_eik || !period) return res.status(400).json({ success: false, error: 'Липсва client_eik или period.' });
    if (!requireClientAccess(req, res, client_eik)) return;

    // FIX 2: Check if period is closed before calculating depreciation
    if (db.isPeriodClosed(client_eik, period)) {
      return res.status(400).json({ success: false, error: 'Периодът е приключен.' });
    }

    // Check if already calculated for this period
    if (db.isDepreciationCalculated(client_eik, period)) {
      return res.json({ success: false, error: 'Амортизацията за период ' + period + ' вече е начислена.' });
    }

    const assets = db.getFixedAssets(client_eik, { status: 'active' });
    if (assets.length === 0) {
      return res.json({ success: true, message: 'Няма активни ДМА за амортизиране.', entries: [], total: 0 });
    }

    // Determine last day of the period for journal entry date
    const [pYear, pMonth] = period.split('-').map(Number);
    const lastDay = new Date(pYear, pMonth, 0).getDate();
    const entryDate = period + '-' + String(lastDay).padStart(2, '0');

    // FIX 2: Filter out assets acquired after the target period end
    const periodEnd = entryDate; // YYYY-MM-DD of last day
    const eligibleAssets = assets.filter(a => {
      if (!a.acquisition_date) return true; // no date = include
      return a.acquisition_date <= periodEnd;
    });

    // FIX 2 (Argus): Wrap all depreciation writes in a SQLite transaction.
    // If journal write fails, asset updates and log entries are rolled back.
    const d = db.getDB();
    const depreciationEntries = [];
    let totalDepreciation = 0;

    const depreciationTx = d.transaction(() => {
      for (const asset of eligibleAssets) {
        const maxDepreciation = (Number(asset.acquisition_value) || 0) - (Number(asset.residual_value) || 0);
        const accumulated = Number(asset.accumulated_depreciation) || 0;
        const remaining = maxDepreciation - accumulated;

        if (remaining <= 0) {
          db.updateFixedAsset(asset.id, { status: 'fully_depreciated' });
          continue;
        }

        // Calculate periodIndex: how many months since acquisition
        const acqDate = asset.acquisition_date ? new Date(asset.acquisition_date) : null;
        let periodIndex = 0;
        if (acqDate) {
          const acqYear = acqDate.getFullYear();
          const acqMonth = acqDate.getMonth() + 1;
          periodIndex = (pYear - acqYear) * 12 + (pMonth - acqMonth);
          if (periodIndex < 0) periodIndex = 0;
        }

        // Use depreciation methods registry (no if/else)
        let monthlyAmount = db.calculateMonthlyDepreciation(asset, periodIndex);
        if (monthlyAmount > remaining) {
          monthlyAmount = Math.round(remaining * 100) / 100;
        }

        if (monthlyAmount <= 0) continue;

        const newAccumulated = Math.round((accumulated + monthlyAmount) * 100) / 100;
        const newStatus = newAccumulated >= maxDepreciation ? 'fully_depreciated' : 'active';

        // Calculate tax depreciation if tax_depreciation_rate is set
        let taxAmount = null;
        const taxAccum = Number(asset.tax_accumulated_depreciation) || 0;
        const taxRemaining = maxDepreciation - taxAccum;
        if (asset.tax_depreciation_rate && taxRemaining > 0) {
          taxAmount = db.calculateTaxDepreciation(asset);
          if (taxAmount !== null) {
            if (taxAmount > taxRemaining) taxAmount = Math.round(taxRemaining * 100) / 100;
          }
        }

        const assetUpdate = {
          accumulated_depreciation: newAccumulated,
          status: newStatus,
        };
        if (taxAmount !== null) {
          assetUpdate.tax_accumulated_depreciation = Math.round((taxAccum + taxAmount) * 100) / 100;
        }

        db.updateFixedAsset(asset.id, assetUpdate);

        depreciationEntries.push({
          asset_id: asset.id,
          asset_name: asset.name,
          account_code: asset.account_code,
          amortization_account: asset.amortization_account || (Number(asset.account_code) <= 206 ? '241' : '242'),
          amount: monthlyAmount,
          tax_amount: taxAmount,
          new_accumulated: newAccumulated,
          new_status: newStatus,
          depreciation_method: asset.depreciation_method || 'linear',
        });

        totalDepreciation += monthlyAmount;
      }

      totalDepreciation = Math.round(totalDepreciation * 100) / 100;

      if (depreciationEntries.length > 0) {
        const entryId = 'DEPR-' + client_eik + '-' + period;

        const byAmortAccount = {};
        for (const de of depreciationEntries) {
          const key = de.amortization_account;
          if (!byAmortAccount[key]) byAmortAccount[key] = { total: 0, assets: [] };
          byAmortAccount[key].total += de.amount;
          byAmortAccount[key].assets.push(de.asset_name);
        }

        const journalLines = [];

        const account603 = smetkoplanData.accounts.find(a => a.code === '603');
        journalLines.push({
          entry_id: entryId,
          entry_date: entryDate,
          account_code: '603',
          account_name: account603 ? account603.name : 'Разходи за амортизации',
          debit: totalDepreciation,
          credit: 0,
          description: 'Месечна амортизация ' + period,
          client_eik: client_eik,
          invoice_id: null,
          document_type: 'depreciation',
          document_ref: entryId,
          partner_name: null,
          partner_eik: null,
          period: period,
          user_id: req.user ? req.user.id : null,
        });

        for (const [amortAccount, data] of Object.entries(byAmortAccount)) {
          const accountInfo = smetkoplanData.accounts.find(a => a.code === amortAccount);
          const roundedTotal = Math.round(data.total * 100) / 100;
          journalLines.push({
            entry_id: entryId,
            entry_date: entryDate,
            account_code: amortAccount,
            account_name: accountInfo ? accountInfo.name : amortAccount,
            debit: 0,
            credit: roundedTotal,
            description: 'Амортизация: ' + data.assets.join(', '),
            client_eik: client_eik,
            invoice_id: null,
            document_type: 'depreciation',
            document_ref: entryId,
            partner_name: null,
            partner_eik: null,
            period: period,
            user_id: req.user ? req.user.id : null,
          });
        }

        const totalDebit = journalLines.reduce((s, l) => s + l.debit, 0);
        const totalCredit = journalLines.reduce((s, l) => s + l.credit, 0);
        if (Math.abs(totalDebit - totalCredit) > 0.01) {
          const lastCreditLine = journalLines[journalLines.length - 1];
          lastCreditLine.credit = Math.round((lastCreditLine.credit + (totalDebit - totalCredit)) * 100) / 100;
        }

        db.insertJournalEntry(journalLines);

        for (const de of depreciationEntries) {
          db.insertDepreciationLogEntry(client_eik, de.asset_id, period, de.amount, entryId, de.tax_amount);
        }

        db.logAudit('depreciation_calculated', 'depreciation', entryId, {
          client_eik, period, total: totalDepreciation, assets_count: depreciationEntries.length,
        });
      }
    });

    depreciationTx();

    return res.json({
      success: true,
      period: period,
      entries: depreciationEntries,
      total: totalDepreciation,
      journal_entry_id: depreciationEntries.length > 0 ? 'DEPR-' + client_eik + '-' + period : null,
    });
  } catch (err) {
    console.error(err.message);
    return res.status(500).json({ success: false, error: 'Вътрешна грешка на сървъра.' });
  }
});

// GET /api/depreciation — get depreciation schedule/log for a period
app.get('/api/depreciation', (req, res) => {
  try {
    const clientEik = req.query.client_eik;
    if (!clientEik) return res.status(400).json({ success: false, error: 'Липсва client_eik.' });
    if (!requireClientAccess(req, res, clientEik)) return;

    const period = req.query.period || null;
    const log = db.getDepreciationLog(clientEik, period);
    return res.json({ success: true, log, period });
  } catch (err) {
    console.error(err.message);
    return res.status(500).json({ success: false, error: 'Вътрешна грешка на сървъра.' });
  }
});

// ========================
// Aging Report & Cash Flow Endpoints
// ========================

// --- GET /api/aging-report ---
app.get('/api/aging-report', (req, res) => {
  try {
    const clientEik = req.query.client_eik;
    if (!clientEik) return res.status(400).json({ success: false, error: 'Липсва client_eik.' });
    if (!requireClientAccess(req, res, clientEik)) return;

    const account = req.query.account;
    if (!account) return res.status(400).json({ success: false, error: 'Липсва параметър account.' });
    if (account !== '401' && account !== '411') {
      return res.status(400).json({ success: false, error: 'Сметката трябва да е 401 или 411.' });
    }

    const asOf = req.query.as_of || new Date().toISOString().split('T')[0];
    const accountNames = { '401': 'Доставчици', '411': 'Клиенти' };

    const result = db.getAgingReport(clientEik, account, asOf);
    return res.json({
      success: true,
      account: account,
      account_name: accountNames[account] || account,
      as_of: asOf,
      partners: result.partners,
      totals: result.totals,
    });
  } catch (err) {
    console.error(err.message);
    return res.status(500).json({ success: false, error: 'Вътрешна грешка на сървъра.' });
  }
});

// --- GET /api/cash-flow ---
app.get('/api/cash-flow', (req, res) => {
  try {
    const clientEik = req.query.client_eik;
    if (!clientEik) return res.status(400).json({ success: false, error: 'Липсва client_eik.' });
    if (!requireClientAccess(req, res, clientEik)) return;

    const period = req.query.period;
    if (!period || !/^\d{4}-\d{2}$/.test(period)) {
      return res.status(400).json({ success: false, error: 'Липсва или невалиден period (формат: YYYY-MM).' });
    }

    const result = db.getCashFlowData(clientEik, period);
    return res.json({ success: true, ...result });
  } catch (err) {
    console.error(err.message);
    return res.status(500).json({ success: false, error: 'Вътрешна грешка на сървъра.' });
  }
});

// ========================
// Excel (.xlsx) Export for Reports
// ========================

app.get('/api/export-excel/:reportType', (req, res) => {
  try {
    const clientEik = req.query.client_eik;
    if (!clientEik) return res.status(400).json({ success: false, error: 'Липсва client_eik.' });
    if (!requireClientAccess(req, res, clientEik)) return;

    const reportType = req.params.reportType;
    let headers, rows, filename;

    switch (reportType) {
      case 'trial-balance': {
        const period = req.query.period || null;
        const data = db.getTrialBalance(clientEik, period);
        headers = ['Сметка', 'Наименование', 'Нач. салдо Дт', 'Нач. салдо Кт', 'Обороти Дт', 'Обороти Кт', 'Кр. салдо Дт', 'Кр. салдо Кт'];
        rows = data.map(a => [
          a.account_code, a.account_name || '',
          a.opening_debit, a.opening_credit,
          a.period_debit, a.period_credit,
          a.closing_debit, a.closing_credit
        ]);
        filename = 'Оборотна_ведомост_' + (period || 'all') + '.xlsx';
        break;
      }
      case 'general-ledger': {
        const accountCode = req.query.account;
        if (!accountCode) return res.status(400).json({ success: false, error: 'Липсва account.' });
        const result = db.getGeneralLedger(clientEik, accountCode, {
          fromDate: req.query.from || null,
          toDate: req.query.to || null,
        });
        headers = ['Дата', 'Документ', 'Описание', 'Дебит', 'Кредит', 'Салдо'];
        rows = result.entries.map(e => [
          e.entry_date || '', e.entry_id || '', e.description || '',
          e.debit || 0, e.credit || 0, e.running_balance || 0
        ]);
        rows.unshift(['', '', 'Начално салдо', '', '', result.opening_balance || 0]);
        filename = 'Главна_книга_' + accountCode + '.xlsx';
        break;
      }
      case 'account-statement': {
        const accountCode = req.query.account;
        if (!accountCode) return res.status(400).json({ success: false, error: 'Липсва account.' });
        const result = db.getAccountStatement(clientEik, accountCode, req.query.partner_eik || null, {
          fromDate: req.query.from || null,
          toDate: req.query.to || null,
        });
        headers = ['Дата', 'Документ', 'Контрагент', 'ЕИК', 'Описание', 'Дебит', 'Кредит'];
        rows = result.entries.map(e => [
          e.entry_date || '', e.entry_id || '',
          e.partner_name || '', e.partner_eik || '',
          e.description || '', e.debit || 0, e.credit || 0
        ]);
        filename = 'Извлечение_' + accountCode + '.xlsx';
        break;
      }
      case 'aging-report': {
        const account = req.query.account || '401';
        if (account !== '401' && account !== '411') {
          return res.status(400).json({ success: false, error: 'Сметката трябва да е 401 или 411.' });
        }
        const asOf = req.query.as_of || new Date().toISOString().split('T')[0];
        const result = db.getAgingReport(clientEik, account, asOf);
        headers = ['Контрагент', 'ЕИК', '0-30 дни', '31-60 дни', '61-90 дни', '90+ дни', 'Общо'];
        rows = result.partners.map(p => [
          p.partner_name || '', p.partner_eik || '',
          p.current, p.days_31_60, p.days_61_90, p.over_90, p.total
        ]);
        if (result.totals) {
          rows.push(['ОБЩО', '', result.totals.current, result.totals.days_31_60, result.totals.days_61_90, result.totals.over_90, result.totals.total]);
        }
        filename = 'Давности_' + account + '_' + asOf + '.xlsx';
        break;
      }
      case 'cash-flow': {
        const cfPeriod = req.query.period;
        if (!cfPeriod || !/^\d{4}-\d{2}$/.test(cfPeriod)) {
          return res.status(400).json({ success: false, error: 'Липсва или невалиден period (формат: YYYY-MM).' });
        }
        const cfResult = db.getCashFlowData(clientEik, cfPeriod);
        headers = ['Статия', 'Сума'];
        rows = [
          ['ОПЕРАТИВНА ДЕЙНОСТ', ''],
          ['Нетна печалба', cfResult.operating.net_profit],
          ['Амортизация', cfResult.operating.depreciation],
          ['Промяна в вземания', cfResult.operating.receivables_change],
          ['Промяна в задължения', cfResult.operating.payables_change],
          ['Промяна в материални запаси', cfResult.operating.inventory_change],
          ['Общо оперативна дейност', cfResult.operating.total],
          ['', ''],
          ['ИНВЕСТИЦИОННА ДЕЙНОСТ', ''],
          ['Покупка на ДМА', cfResult.investing.asset_purchases],
          ['Продажба на ДМА', cfResult.investing.asset_disposals],
          ['Общо инвестиционна дейност', cfResult.investing.total],
          ['', ''],
          ['ФИНАНСОВА ДЕЙНОСТ', ''],
          ['Получени заеми', cfResult.financing.loans_received],
          ['Капиталови вноски', cfResult.financing.capital_contributions],
          ['Общо финансова дейност', cfResult.financing.total],
          ['', ''],
          ['Нетна промяна в паричните средства', cfResult.net_change],
          ['Начално салдо каса/банка', cfResult.opening_cash],
          ['Крайно салдо каса/банка', cfResult.closing_cash],
        ];
        filename = 'Паричен_поток_' + cfPeriod + '.xlsx';
        break;
      }
      case 'vat-journal': {
        const month = req.query.month || '';
        const vatOpts = {};
        if (req.query.cell_60 !== undefined) {
          vatOpts.cell_60 = parseFloat(req.query.cell_60) || 0;
        }
        const payload = getVatJournalPayload(clientEik, month, vatOpts);
        headers = ['№', 'Фактура №', 'Дата', 'Доставчик', 'ЕИК', 'Дан. основа', 'ДДС', 'Общо'];
        rows = payload.entries.map(e => [
          e.row_number, e.invoice_number || '', e.invoice_date || '',
          e.supplier_name || '', e.supplier_eik || '',
          e.tax_base || 0, e.vat_amount || 0, e.total_amount || 0
        ]);
        rows.push(['', '', '', '', 'ОБЩО:', payload.totals.tax_base, payload.totals.vat_amount, payload.totals.total_amount]);
        if (payload.sales_entries && payload.sales_entries.length > 0) {
          const salesHeaders = ['№', 'Фактура №', 'Дата', 'Контрагент', 'ЕИК', 'Дан. основа', 'ДДС', 'Общо'];
          const salesRows = payload.sales_entries.map(e => [
            e.row_number, e.invoice_number || '', e.invoice_date || '',
            e.supplier_name || '', e.supplier_eik || '',
            e.tax_base || 0, e.vat_amount || 0, e.total_amount || 0
          ]);
          salesRows.push(['', '', '', '', 'ОБЩО:', payload.sales_totals.tax_base, payload.sales_totals.vat_amount, payload.sales_totals.total_amount]);
          const wb2 = XLSX.utils.book_new();
          XLSX.utils.book_append_sheet(wb2, XLSX.utils.aoa_to_sheet([headers, ...rows]), 'Дневник покупки');
          XLSX.utils.book_append_sheet(wb2, XLSX.utils.aoa_to_sheet([salesHeaders, ...salesRows]), 'Дневник продажби');
          const buf2 = XLSX.write(wb2, { type: 'buffer', bookType: 'xlsx' });
          const vatFn = 'ДДС_дневник_' + (month || 'all') + '.xlsx';
          res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
          res.setHeader('Content-Disposition', 'attachment; filename="' + encodeURIComponent(vatFn) + '"');
          return res.send(buf2);
        }
        filename = 'ДДС_дневник_' + (month || 'all') + '.xlsx';
        break;
      }
      default:
        return res.status(400).json({ success: false, error: 'Невалиден тип справка: ' + reportType });
    }

    const wb = XLSX.utils.book_new();
    const ws = XLSX.utils.aoa_to_sheet([headers, ...rows]);
    XLSX.utils.book_append_sheet(wb, ws, 'Справка');
    const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', 'attachment; filename="' + encodeURIComponent(filename) + '"');
    return res.send(buf);
  } catch (err) {
    return res.status(500).json({ success: false, error: 'Вътрешна грешка на сървъра.' });
  }
});

// ========================
// ГФО (Годишен финансов отчет) — Annual Financial Statements Export
// ========================

app.get('/api/export/gfo', (req, res) => {
  try {
    const clientEik = req.query.client_eik;
    if (!clientEik) return res.status(400).json({ success: false, error: 'Липсва client_eik.' });
    if (!requireClientAccess(req, res, clientEik)) return;

    const year = req.query.year;
    if (!year || !/^\d{4}$/.test(year)) {
      return res.status(400).json({ success: false, error: 'Липсва или невалидна година (формат: YYYY).' });
    }

    // Use December of the given year as period for year-end totals (cumulative through December = full year)
    const period = year + '-12';
    const trialBalanceRows = db.getTrialBalance(clientEik, period);
    const gfoCurrency = getClientCurrency(clientEik);
    const gfoCurrencyLabel = getCurrencyLabel(gfoCurrency);

    // ===== Sheet 1: Счетоводен баланс (Balance Sheet) =====
    const bsAssets = [];
    const bsLiabilities = [];
    const bsEquity = [];
    let bsTotalAssets = 0;
    let bsTotalLiabilities = 0;
    let bsTotalEquity = 0;
    let bsRevenueTotal = 0;
    let bsExpenseTotal = 0;

    for (const row of trialBalanceRows) {
      const code = String(row.account_code || '');
      const group = code.charAt(0);
      const closingBalance = row.closing_debit - row.closing_credit;

      if (group === '6') {
        bsExpenseTotal += row.closing_debit;
      } else if (group === '7') {
        bsRevenueTotal += row.closing_credit;
      } else if (group === '2' || group === '3') {
        const amount = parseFloat(closingBalance.toFixed(2));
        if (amount !== 0) {
          bsAssets.push({ code, name: row.account_name, amount });
          bsTotalAssets += amount;
        }
      } else if (group === '4' || group === '5') {
        if (closingBalance > 0.005) {
          const amount = parseFloat(closingBalance.toFixed(2));
          bsAssets.push({ code, name: row.account_name, amount });
          bsTotalAssets += amount;
        } else if (closingBalance < -0.005) {
          const amount = parseFloat(Math.abs(closingBalance).toFixed(2));
          bsLiabilities.push({ code, name: row.account_name, amount });
          bsTotalLiabilities += amount;
        }
      } else if (group === '1') {
        // ALL 1xx accounts = equity (capital, reserves, retained earnings)
        const amount = parseFloat(Math.abs(closingBalance).toFixed(2));
        if (amount > 0.005) {
          bsEquity.push({ code, name: row.account_name, amount: parseFloat((-closingBalance).toFixed(2)) });
          bsTotalEquity += parseFloat((-closingBalance).toFixed(2));
        }
      }
    }

    const bsCurrentYearResult = parseFloat((bsRevenueTotal - bsExpenseTotal).toFixed(2));
    if (Math.abs(bsCurrentYearResult) > 0.005) {
      bsEquity.push({ code: '---', name: 'Текущ финансов резултат', amount: bsCurrentYearResult });
      bsTotalEquity += bsCurrentYearResult;
    }

    bsTotalAssets = parseFloat(bsTotalAssets.toFixed(2));
    bsTotalLiabilities = parseFloat(bsTotalLiabilities.toFixed(2));
    bsTotalEquity = parseFloat(bsTotalEquity.toFixed(2));

    const bsHeaders = ['Статия', 'Сметка', 'Сума (' + gfoCurrencyLabel + ')'];
    const bsRows = [];
    bsRows.push(['АКТИВ', '', '']);
    bsAssets.forEach(a => bsRows.push([a.name, a.code, a.amount]));
    bsRows.push(['ОБЩО АКТИВ', '', bsTotalAssets]);
    bsRows.push(['', '', '']);
    bsRows.push(['ПАСИВ', '', '']);
    bsRows.push(['Задължения', '', '']);
    bsLiabilities.forEach(l => bsRows.push([l.name, l.code, l.amount]));
    bsRows.push(['Общо задължения', '', parseFloat(bsTotalLiabilities.toFixed(2))]);
    bsRows.push(['', '', '']);
    bsRows.push(['Собствен капитал', '', '']);
    bsEquity.forEach(e => bsRows.push([e.name, e.code, e.amount]));
    bsRows.push(['Общо собствен капитал', '', parseFloat(bsTotalEquity.toFixed(2))]);
    bsRows.push(['', '', '']);
    bsRows.push(['ОБЩО ПАСИВ', '', parseFloat((bsTotalLiabilities + bsTotalEquity).toFixed(2))]);

    // ===== Sheet 2: Отчет за приходите и разходите (Income Statement) =====
    const isRevenue = [];
    const isExpenses = [];
    let isTotalRevenue = 0;
    let isTotalExpenses = 0;

    for (const row of trialBalanceRows) {
      const code = String(row.account_code || '');
      const group = code.charAt(0);

      if (group === '7') {
        const amount = parseFloat(row.closing_credit.toFixed(2));
        if (amount > 0.005) {
          isRevenue.push({ code, name: row.account_name, amount });
          isTotalRevenue += amount;
        }
      } else if (group === '6') {
        const amount = parseFloat(row.closing_debit.toFixed(2));
        if (amount > 0.005) {
          isExpenses.push({ code, name: row.account_name, amount });
          isTotalExpenses += amount;
        }
      }
    }

    isTotalRevenue = parseFloat(isTotalRevenue.toFixed(2));
    isTotalExpenses = parseFloat(isTotalExpenses.toFixed(2));
    const isNetResult = parseFloat((isTotalRevenue - isTotalExpenses).toFixed(2));

    const isHeaders = ['Статия', 'Сметка', 'Сума (' + gfoCurrencyLabel + ')'];
    const isRows = [];
    isRows.push(['ПРИХОДИ', '', '']);
    isRevenue.forEach(r => isRows.push([r.name, r.code, r.amount]));
    isRows.push(['Общо приходи', '', isTotalRevenue]);
    isRows.push(['', '', '']);
    isRows.push(['РАЗХОДИ', '', '']);
    isExpenses.forEach(e => isRows.push([e.name, e.code, e.amount]));
    isRows.push(['Общо разходи', '', isTotalExpenses]);
    isRows.push(['', '', '']);
    isRows.push(['ФИНАНСОВ РЕЗУЛТАТ (печалба/загуба)', '', isNetResult]);

    // ===== Sheet 3: Отчет за паричните потоци (Cash Flow Statement) =====
    // Aggregate cash flow for all 12 months of the year (getCashFlowData is month-scoped)
    let cfRows;
    const cfHeaders = ['Статия', 'Сума (' + gfoCurrencyLabel + ')'];
    try {
      const cfAgg = {
        operating: { net_profit: 0, depreciation: 0, receivables_change: 0, payables_change: 0, inventory_change: 0, total: 0 },
        investing: { asset_purchases: 0, asset_disposals: 0, total: 0 },
        financing: { loans: 0, capital: 0, total: 0 },
        net_change: 0, opening_cash: 0, closing_cash: 0
      };
      for (let m = 1; m <= 12; m++) {
        const monthPeriod = year + '-' + String(m).padStart(2, '0');
        const cfMonth = db.getCashFlowData(clientEik, monthPeriod);
        cfAgg.operating.net_profit += cfMonth.operating.net_profit;
        cfAgg.operating.depreciation += cfMonth.operating.depreciation;
        cfAgg.operating.receivables_change += cfMonth.operating.receivables_change;
        cfAgg.operating.payables_change += cfMonth.operating.payables_change;
        cfAgg.operating.inventory_change += cfMonth.operating.inventory_change;
        cfAgg.operating.total += cfMonth.operating.total;
        cfAgg.investing.asset_purchases += cfMonth.investing.asset_purchases;
        cfAgg.investing.asset_disposals += cfMonth.investing.asset_disposals;
        cfAgg.investing.total += cfMonth.investing.total;
        cfAgg.financing.loans += cfMonth.financing.loans;
        cfAgg.financing.capital += cfMonth.financing.capital;
        cfAgg.financing.total += cfMonth.financing.total;
        cfAgg.net_change += cfMonth.net_change;
        if (m === 1) cfAgg.opening_cash = cfMonth.opening_cash;
        if (m === 12) cfAgg.closing_cash = cfMonth.closing_cash;
      }
      // Round aggregated values
      Object.keys(cfAgg.operating).forEach(k => { cfAgg.operating[k] = parseFloat(cfAgg.operating[k].toFixed(2)); });
      Object.keys(cfAgg.investing).forEach(k => { cfAgg.investing[k] = parseFloat(cfAgg.investing[k].toFixed(2)); });
      Object.keys(cfAgg.financing).forEach(k => { cfAgg.financing[k] = parseFloat(cfAgg.financing[k].toFixed(2)); });
      cfAgg.net_change = parseFloat(cfAgg.net_change.toFixed(2));
      cfAgg.opening_cash = parseFloat(cfAgg.opening_cash.toFixed(2));
      cfAgg.closing_cash = parseFloat(cfAgg.closing_cash.toFixed(2));

      cfRows = [
        ['ОПЕРАТИВНА ДЕЙНОСТ', ''],
        ['Нетна печалба', cfAgg.operating.net_profit],
        ['Амортизация', cfAgg.operating.depreciation],
        ['Промяна в вземания', cfAgg.operating.receivables_change],
        ['Промяна в задължения', cfAgg.operating.payables_change],
        ['Промяна в материални запаси', cfAgg.operating.inventory_change],
        ['Общо оперативна дейност', cfAgg.operating.total],
        ['', ''],
        ['ИНВЕСТИЦИОННА ДЕЙНОСТ', ''],
        ['Покупка на ДМА', cfAgg.investing.asset_purchases],
        ['Продажба на ДМА', cfAgg.investing.asset_disposals],
        ['Общо инвестиционна дейност', cfAgg.investing.total],
        ['', ''],
        ['ФИНАНСОВА ДЕЙНОСТ', ''],
        ['Получени заеми', cfAgg.financing.loans],
        ['Капиталови вноски', cfAgg.financing.capital],
        ['Общо финансова дейност', cfAgg.financing.total],
        ['', ''],
        ['Нетна промяна в паричните средства', cfAgg.net_change],
        ['Начално салдо каса/банка', cfAgg.opening_cash],
        ['Крайно салдо каса/банка', cfAgg.closing_cash],
      ];
    } catch (cfErr) {
      cfRows = [['Няма данни за паричен поток за период ' + period, '']];
    }

    // ===== Sheet 4: Отчет за собствения капитал (Equity Statement) =====
    const eqHeaders = ['Статия', 'Сметка', 'Сума (' + gfoCurrencyLabel + ')'];
    const eqRows = [];
    eqRows.push(['СОБСТВЕН КАПИТАЛ', '', '']);

    for (const row of trialBalanceRows) {
      const code = String(row.account_code || '');
      if (code.startsWith('1')) {
        const closingBalance = row.closing_debit - row.closing_credit;
        const amount = parseFloat((-closingBalance).toFixed(2));
        if (Math.abs(amount) > 0.005) {
          eqRows.push([row.account_name || code, code, amount]);
        }
      }
    }

    if (Math.abs(bsCurrentYearResult) > 0.005) {
      eqRows.push(['Текущ финансов резултат', '---', bsCurrentYearResult]);
    }
    eqRows.push(['', '', '']);
    eqRows.push(['ОБЩО СОБСТВЕН КАПИТАЛ', '', parseFloat(bsTotalEquity.toFixed(2))]);

    // ===== Build workbook =====
    const wb = XLSX.utils.book_new();

    const ws1 = XLSX.utils.aoa_to_sheet([bsHeaders, ...bsRows]);
    XLSX.utils.book_append_sheet(wb, ws1, 'Баланс');

    const ws2 = XLSX.utils.aoa_to_sheet([isHeaders, ...isRows]);
    XLSX.utils.book_append_sheet(wb, ws2, 'ОПР');

    const ws3 = XLSX.utils.aoa_to_sheet([cfHeaders, ...cfRows]);
    XLSX.utils.book_append_sheet(wb, ws3, 'Паричен поток');

    const ws4 = XLSX.utils.aoa_to_sheet([eqHeaders, ...eqRows]);
    XLSX.utils.book_append_sheet(wb, ws4, 'Собствен капитал');

    const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
    const filename = 'ГФО_' + clientEik + '_' + year + '.xlsx';
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', 'attachment; filename="' + encodeURIComponent(filename) + '"');
    return res.send(buf);
  } catch (err) {
    return res.status(500).json({ success: false, error: 'Вътрешна грешка на сървъра.' });
  }
});

// ========================
// Open Banking (PSD2 Stub) — Provider Registry + Endpoints
// ========================

const BANK_PROVIDERS = {
  manual: { name: 'Ръчно (CSV/MT940)', sync: () => ({ error: 'Използвайте ръчно качване.' }) },
  gocardless: { name: 'GoCardless (Open Banking PSD2)', sync: () => ({ error: 'Използвайте /api/bank-connections за GoCardless интеграция.' }) },
  iris: { name: 'IRIS Solutions (Open Banking)', sync: () => ({ error: 'PSD2 регистрация необходима. Свържете се с нас за активиране.' }) },
  unicredit: { name: 'УниКредит Булбанк', sync: () => ({ error: 'API интеграция в процес на разработка.' }) },
  dsk: { name: 'Банка ДСК', sync: () => ({ error: 'API интеграция в процес на разработка.' }) },
  fibank: { name: 'Fibank', sync: () => ({ error: 'API интеграция в процес на разработка.' }) },
  postbank: { name: 'Пощенска банка', sync: () => ({ error: 'API интеграция в процес на разработка.' }) },
  raiffeisen: { name: 'Райфайзенбанк', sync: () => ({ error: 'API интеграция в процес на разработка.' }) },
};

// GET /api/bank-connections — list connections for client
app.get('/api/bank-connections', (req, res) => {
  try {
    const clientEik = getEffectiveClientEik(req);
    if (!clientEik) return res.status(400).json({ success: false, error: 'Изберете клиент.' });
    if (!requireClientAccess(req, res, clientEik)) return;
    const connections = db.getBankConnections(clientEik);
    const providers = Object.entries(BANK_PROVIDERS).map(([key, val]) => ({ key, name: val.name }));
    return res.json({ success: true, connections, providers });
  } catch (err) {
    return res.status(500).json({ success: false, error: 'Вътрешна грешка.' });
  }
});

// POST /api/bank-connections — add bank connection
app.post('/api/bank-connections', (req, res) => {
  try {
    const clientEik = requireClientEik(req, res);
    if (!clientEik) return;
    if (!requireClientAccess(req, res, clientEik)) return;
    const { bank_name, bank_bic, iban, provider } = req.body;
    if (!bank_name) return res.status(400).json({ success: false, error: 'Името на банката е задължително.' });
    if (!BANK_PROVIDERS[provider || 'manual']) return res.status(400).json({ success: false, error: 'Невалиден доставчик.' });
    const result = db.addBankConnection({
      client_eik: clientEik,
      bank_name,
      bank_bic: bank_bic || null,
      iban: iban || null,
      provider: provider || 'manual',
      status: provider === 'manual' ? 'manual' : 'pending',
    });
    db.logAudit('bank_connection_add', 'bank_connection', String(result.lastInsertRowid), JSON.stringify({ bank_name, provider, user_id: req.user?.id, user_email: req.user?.email }));
    return res.json({ success: true, id: result.lastInsertRowid });
  } catch (err) {
    return res.status(500).json({ success: false, error: 'Вътрешна грешка.' });
  }
});

// DELETE /api/bank-connections/:id — remove connection
app.delete('/api/bank-connections/:id', (req, res) => {
  try {
    if (!requireAdmin(req, res)) return;
    const conn = db.getBankConnection(Number(req.params.id));
    if (!conn) return res.status(404).json({ success: false, error: 'Връзката не е намерена.' });
    db.deleteBankConnection(Number(req.params.id));
    db.logAudit('bank_connection_delete', 'bank_connection', req.params.id, JSON.stringify({ bank_name: conn.bank_name, user_id: req.user?.id, user_email: req.user?.email }));
    return res.json({ success: true });
  } catch (err) {
    return res.status(500).json({ success: false, error: 'Вътрешна грешка.' });
  }
});

// POST /api/bank-connections/:id/sync — trigger sync (GoCardless or stub)
app.post('/api/bank-connections/:id/sync', async (req, res) => {
  try {
    const conn = db.getBankConnection(Number(req.params.id));
    if (!conn) return res.status(404).json({ success: false, error: 'Връзката не е намерена.' });
    if (!requireClientAccess(req, res, conn.client_eik)) return;

    // GoCardless real sync
    if (conn.provider === 'gocardless' && conn.api_key_encrypted) {
      try {
        const credsRaw = db.decryptSecret(conn.api_key_encrypted);
        const creds = JSON.parse(credsRaw);
        const { date_from, date_to } = req.body || {};
        const accountId = creds.account_id;
        if (!accountId) {
          return res.status(400).json({ success: false, error: 'Няма свързана банкова сметка. Завършете свързването първо.' });
        }
        const txData = await bankSync.getTransactions(
          { secret_id: creds.secret_id, secret_key: creds.secret_key },
          accountId,
          date_from || undefined,
          date_to || undefined
        );
        db.updateBankConnectionSync(conn.id, 'connected', new Date().toISOString());
        db.logAudit('bank_sync_success', 'bank_connection', String(conn.id), JSON.stringify({
          booked_count: txData.booked.length, pending_count: txData.pending.length,
          user_id: req.user?.id, user_email: req.user?.email,
        }));
        return res.json({
          success: true,
          transactions: txData.booked,
          pending: txData.pending,
          synced_at: new Date().toISOString(),
        });
      } catch (syncErr) {
        db.updateBankConnectionSync(conn.id, 'error', new Date().toISOString());
        return res.status(500).json({ success: false, error: 'Грешка при синхронизация: ' + syncErr.message });
      }
    }

    // Fallback for other providers (still stubs)
    const provider = BANK_PROVIDERS[conn.provider];
    if (!provider) return res.status(400).json({ success: false, error: 'Невалиден доставчик.' });
    const result = provider.sync();
    if (result.error) {
      return res.json({ success: false, message: result.error, stub: true });
    }
    return res.json({ success: true, transactions: result.transactions || [] });
  } catch (err) {
    return res.status(500).json({ success: false, error: 'Вътрешна грешка.' });
  }
});

// GET /api/bank-connections/:id/transactions — get real transactions via GoCardless
app.get('/api/bank-connections/:id/transactions', async (req, res) => {
  try {
    const conn = db.getBankConnection(Number(req.params.id));
    if (!conn) return res.status(404).json({ success: false, error: 'Връзката не е намерена.' });
    if (!requireClientAccess(req, res, conn.client_eik)) return;

    // GoCardless real transaction fetch
    if (conn.provider === 'gocardless' && conn.api_key_encrypted) {
      try {
        const credsRaw = db.decryptSecret(conn.api_key_encrypted);
        const creds = JSON.parse(credsRaw);
        const accountId = creds.account_id;
        if (!accountId) {
          return res.json({
            success: true,
            transactions: [],
            message: 'Няма свързана банкова сметка. Завършете свързването първо.',
          });
        }
        const { date_from, date_to } = req.query;
        const txData = await bankSync.getTransactions(
          { secret_id: creds.secret_id, secret_key: creds.secret_key },
          accountId,
          date_from || undefined,
          date_to || undefined
        );
        return res.json({
          success: true,
          transactions: txData.booked,
          pending: txData.pending,
        });
      } catch (txErr) {
        return res.status(500).json({ success: false, error: 'Грешка при извличане на транзакции: ' + txErr.message });
      }
    }

    // Fallback for non-GoCardless providers
    return res.json({
      success: true,
      transactions: [],
      message: 'Свързването с банката изисква PSD2 регистрация. Моля, свържете се с нас за активиране на банкова интеграция.',
      stub: true,
    });
  } catch (err) {
    return res.status(500).json({ success: false, error: 'Вътрешна грешка.' });
  }
});

// GET /api/bank-providers — list available bank providers
app.get('/api/bank-providers', (req, res) => {
  const providers = Object.entries(BANK_PROVIDERS).map(([key, val]) => ({ key, name: val.name }));
  return res.json({ success: true, providers });
});

// ========================
// GoCardless Bank Account Data API — Real PSD2 Integration
// ========================

// POST /api/bank-connections/test — test GoCardless API credentials
app.post('/api/bank-connections/test', async (req, res) => {
  try {
    if (!requireAdmin(req, res)) return;
    const { secret_id, secret_key } = req.body;
    if (!secret_id || !secret_key) {
      return res.status(400).json({ success: false, error: 'GoCardless secret_id и secret_key са задължителни.' });
    }
    const result = await bankSync.testConnection({ secret_id, secret_key });
    return res.json(result);
  } catch (err) {
    return res.status(500).json({ success: false, error: 'Грешка при тестване на връзката: ' + err.message });
  }
});

// GET /api/bank-institutions — list available banks for a country via GoCardless
app.get('/api/bank-institutions', async (req, res) => {
  try {
    if (!requireAdmin(req, res)) return;
    const { secret_id, secret_key, country } = req.query;
    if (!secret_id || !secret_key) {
      return res.status(400).json({ success: false, error: 'GoCardless идентификационни данни са задължителни.' });
    }
    const institutions = await bankSync.getInstitutions({ secret_id, secret_key }, country || 'BG');
    return res.json({ success: true, institutions });
  } catch (err) {
    return res.status(500).json({ success: false, error: 'Грешка при извличане на банки: ' + err.message });
  }
});

// POST /api/bank-connections/gocardless — create a GoCardless requisition (initiate PSD2 consent)
app.post('/api/bank-connections/gocardless', async (req, res) => {
  try {
    const clientEik = requireClientEik(req, res);
    if (!clientEik) return;
    if (!requireClientAccess(req, res, clientEik)) return;

    const { secret_id, secret_key, institution_id, redirect_url, bank_name } = req.body;
    if (!secret_id || !secret_key) {
      return res.status(400).json({ success: false, error: 'GoCardless API идентификационни данни са задължителни.' });
    }
    if (!institution_id) {
      return res.status(400).json({ success: false, error: 'Изберете банка (institution_id).' });
    }
    if (!redirect_url) {
      return res.status(400).json({ success: false, error: 'redirect_url е задължителен.' });
    }

    const config = { secret_id, secret_key };
    const reference = 'argus_' + clientEik + '_' + Date.now();
    const requisition = await bankSync.createRequisition(config, institution_id, redirect_url, reference);

    // Store the connection with encrypted credentials
    const credsToStore = JSON.stringify({
      secret_id,
      secret_key,
      requisition_id: requisition.id,
      institution_id,
      account_id: null, // Will be set after user completes consent
    });

    const result = db.addBankConnection({
      client_eik: clientEik,
      bank_name: bank_name || 'GoCardless (' + institution_id + ')',
      bank_bic: null,
      iban: null,
      provider: 'gocardless',
      api_key_encrypted: db.encryptSecret(credsToStore),
      status: 'pending_consent',
    });

    db.logAudit('bank_connection_gocardless_create', 'bank_connection', String(result.lastInsertRowid), JSON.stringify({
      institution_id, requisition_id: requisition.id, user_id: req.user?.id, user_email: req.user?.email,
    }));

    return res.json({
      success: true,
      id: result.lastInsertRowid,
      requisition_id: requisition.id,
      link: requisition.link,
      message: 'Пренасочете потребителя към link за автентификация в банката.',
    });
  } catch (err) {
    return res.status(500).json({ success: false, error: 'Грешка при създаване на банкова връзка: ' + err.message });
  }
});

// POST /api/bank-connections/:id/complete — complete GoCardless consent (after redirect back)
app.post('/api/bank-connections/:id/complete', async (req, res) => {
  try {
    const conn = db.getBankConnection(Number(req.params.id));
    if (!conn) return res.status(404).json({ success: false, error: 'Връзката не е намерена.' });
    if (!requireClientAccess(req, res, conn.client_eik)) return;
    if (conn.provider !== 'gocardless') {
      return res.status(400).json({ success: false, error: 'Тази операция е само за GoCardless връзки.' });
    }
    if (!conn.api_key_encrypted) {
      return res.status(400).json({ success: false, error: 'Липсват идентификационни данни.' });
    }

    const credsRaw = db.decryptSecret(conn.api_key_encrypted);
    const creds = JSON.parse(credsRaw);
    const config = { secret_id: creds.secret_id, secret_key: creds.secret_key };

    // Check requisition status
    const reqData = await bankSync.getRequisition(config, creds.requisition_id);
    if (reqData.status !== 'LN') {
      return res.json({
        success: false,
        message: 'Банковата оторизация не е завършена. Статус: ' + reqData.status,
        status: reqData.status,
        link: reqData.link,
      });
    }

    // Get accounts and pick the first (or let user choose)
    const accounts = await bankSync.getAccounts(config, creds.requisition_id);
    if (accounts.length === 0) {
      return res.json({ success: false, message: 'Не бяха намерени банкови сметки.' });
    }

    const primaryAccount = accounts[0];
    creds.account_id = primaryAccount.id;

    // Update connection with account details
    const updatedCreds = db.encryptSecret(JSON.stringify(creds));
    const d = db.getDB();
    d.prepare('UPDATE bank_connections SET api_key_encrypted = ?, iban = ?, status = ? WHERE id = ?')
      .run(updatedCreds, primaryAccount.iban || conn.iban, 'connected', conn.id);

    db.logAudit('bank_connection_gocardless_complete', 'bank_connection', String(conn.id), JSON.stringify({
      account_id: primaryAccount.id, iban: primaryAccount.iban, accounts_count: accounts.length,
      user_id: req.user?.id, user_email: req.user?.email,
    }));

    return res.json({
      success: true,
      message: 'Банковата връзка е успешно завършена.',
      accounts: accounts.map((a) => ({ id: a.id, iban: a.iban, currency: a.currency, ownerName: a.ownerName })),
      connected_account: primaryAccount.id,
    });
  } catch (err) {
    return res.status(500).json({ success: false, error: 'Грешка при завършване на връзката: ' + err.message });
  }
});

// GET /api/bank-connections/:id/balances — get account balances via GoCardless
app.get('/api/bank-connections/:id/balances', async (req, res) => {
  try {
    const conn = db.getBankConnection(Number(req.params.id));
    if (!conn) return res.status(404).json({ success: false, error: 'Връзката не е намерена.' });
    if (!requireClientAccess(req, res, conn.client_eik)) return;

    if (conn.provider !== 'gocardless' || !conn.api_key_encrypted) {
      return res.json({ success: true, balances: [], message: 'Баланси са налични само за GoCardless връзки.' });
    }

    const credsRaw = db.decryptSecret(conn.api_key_encrypted);
    const creds = JSON.parse(credsRaw);
    if (!creds.account_id) {
      return res.json({ success: true, balances: [], message: 'Няма свързана банкова сметка.' });
    }

    const config = { secret_id: creds.secret_id, secret_key: creds.secret_key };
    const balances = await bankSync.getBalances(config, creds.account_id);
    return res.json({ success: true, balances });
  } catch (err) {
    return res.status(500).json({ success: false, error: 'Грешка при извличане на баланси: ' + err.message });
  }
});

// ========================
// НАП E-Filing (Stub) — Filing Types Registry + Endpoints
// ========================

const NAP_FILING_TYPES = {
  vat_declaration: { name: 'ДДС Декларация', period: 'monthly', description: 'Месечна справка-декларация по ЗДДС' },
  vat_registers: { name: 'ДДС Дневници', period: 'monthly', description: 'Дневник за покупки и продажби' },
  declaration_1: { name: 'Декларация обр.1', period: 'monthly', description: 'Данни за осигуряване на лица' },
  declaration_6: { name: 'Декларация обр.6', period: 'monthly', description: 'Данни за дължими осигурителни вноски' },
  vies: { name: 'VIES Декларация', period: 'monthly', description: 'Декларация за ВОД/ВОП в ЕС' },
  annual_cit: { name: 'Годишна данъчна декларация', period: 'annual', description: 'Годишна данъчна декларация по чл.92 от ЗКПО' },
  annual_gfo: { name: 'Годишен финансов отчет', period: 'annual', description: 'ГФО по Националните стандарти' },
};

// GET /api/nap-filings — list filings for client
app.get('/api/nap-filings', (req, res) => {
  try {
    const clientEik = getEffectiveClientEik(req);
    if (!clientEik) return res.status(400).json({ success: false, error: 'Изберете клиент.' });
    if (!requireClientAccess(req, res, clientEik)) return;
    const filings = db.getNapFilings(clientEik, {
      filing_type: req.query.filing_type,
      year: req.query.year ? Number(req.query.year) : undefined,
      status: req.query.status,
    });
    const types = Object.entries(NAP_FILING_TYPES).map(([key, val]) => ({ key, name: val.name, period: val.period, description: val.description }));
    return res.json({ success: true, filings, types });
  } catch (err) {
    return res.status(500).json({ success: false, error: 'Вътрешна грешка.' });
  }
});

// POST /api/nap-filings/prepare — prepare filing (generates real NAP files, saves as prepared)
app.post('/api/nap-filings/prepare', async (req, res) => {
  try {
    const clientEik = requireClientEik(req, res);
    if (!clientEik) return;
    if (!requireClientAccess(req, res, clientEik)) return;
    const { filing_type, period, year } = req.body;
    if (!filing_type || !NAP_FILING_TYPES[filing_type]) {
      return res.status(400).json({ success: false, error: 'Невалиден тип декларация.' });
    }
    if (!year) return res.status(400).json({ success: false, error: 'Годината е задължителна.' });

    const filingPeriod = period || (year + '-01');
    let responseData = {};
    let zipBuffer = null;
    let zipFilename = '';

    // Generate real NAP files based on filing type
    if (filing_type === 'vat_declaration' || filing_type === 'vat_registers') {
      // Generate VAT declaration + journals
      const filterMonth = filingPeriod;
      const vatPayload = getVatJournalPayload(clientEik, filterMonth);
      const declaration = buildNapDeclaration(vatPayload);
      const purchaseEntries = vatPayload.entries || [];
      const salesEntries = vatPayload.sales_entries || [];

      const napPackage = await napSubmit.prepareVatFiling(
        clientEik, filingPeriod, purchaseEntries, salesEntries, declaration
      );
      zipBuffer = napPackage.zipBuffer;
      zipFilename = napPackage.filename;
      responseData = {
        files: napPackage.files,
        purchaseCount: napPackage.purchaseCount,
        salesCount: napPackage.salesCount,
        declaration: napPackage.declaration,
      };
    } else if (filing_type === 'declaration_1' || filing_type === 'declaration_6') {
      // Generate Declaration 1 + 6 (insurance filings)
      const employees = db.getEmployees(clientEik, false);
      if (employees.length === 0) {
        return res.status(400).json({
          success: false,
          error: 'Няма активни служители за клиент ' + clientEik + '. Добавете служители преди да подготвите декларация.',
        });
      }

      const napPackage = await napSubmit.prepareInsuranceFiling(clientEik, filingPeriod, employees);
      zipBuffer = napPackage.zipBuffer;
      zipFilename = napPackage.filename;
      responseData = {
        files: napPackage.files,
        employeeCount: napPackage.employeeCount,
        totals: napPackage.totals,
      };
    } else {
      // Other filing types: just save as prepared (no file generation yet)
      responseData = { message: 'Генерирането на файлове за ' + NAP_FILING_TYPES[filing_type].name + ' предстои.' };
    }

    // Store the prepared data (ZIP as base64 in response_data for download)
    const result = db.insertNapFiling({
      client_eik: clientEik,
      filing_type,
      period: filingPeriod,
      year: Number(year),
      status: 'prepared',
      response_data: JSON.stringify({
        ...responseData,
        zip_filename: zipFilename,
        zip_base64: zipBuffer ? zipBuffer.toString('base64') : null,
        prepared_at: new Date().toISOString(),
      }),
      created_by: req.user?.id || null,
    });

    db.logAudit('nap_filing_prepare', 'nap_filing', String(result.lastInsertRowid), JSON.stringify({
      filing_type, period: filingPeriod, year, files: responseData.files || [],
      user_id: req.user?.id, user_email: req.user?.email,
    }));

    const filing = db.getNapFiling(result.lastInsertRowid);
    return res.json({
      success: true,
      filing: { ...filing, response_data: undefined },
      files: responseData.files || [],
      summary: responseData,
      download_url: zipBuffer ? '/api/nap-filings/' + result.lastInsertRowid + '/download' : null,
      message: 'Декларацията е подготвена. Изтеглете ZIP файла и го качете в портала на НАП (inetdec.nra.bg).',
    });
  } catch (err) {
    console.error('[nap-filings/prepare]', err.message);
    return res.status(500).json({ success: false, error: 'Вътрешна грешка при подготовка на декларацията.' });
  }
});

// GET /api/nap-filings/:id/download — download prepared NAP ZIP file
app.get('/api/nap-filings/:id/download', (req, res) => {
  try {
    const filing = db.getNapFiling(Number(req.params.id));
    if (!filing) return res.status(404).json({ success: false, error: 'Декларацията не е намерена.' });
    if (!requireClientAccess(req, res, filing.client_eik)) return;

    if (filing.status !== 'prepared' && filing.status !== 'submitted') {
      return res.status(400).json({ success: false, error: 'Декларацията не е подготвена за изтегляне.' });
    }

    let data;
    try {
      data = JSON.parse(filing.response_data || '{}');
    } catch (e) {
      return res.status(500).json({ success: false, error: 'Грешка при четене на данните за декларацията.' });
    }

    if (!data.zip_base64) {
      return res.status(404).json({ success: false, error: 'Няма генериран ZIP файл за тази декларация.' });
    }

    const zipBuffer = Buffer.from(data.zip_base64, 'base64');
    const filename = data.zip_filename || 'NAP_filing_' + filing.id + '.zip';

    db.logAudit('nap_filing_download', 'nap_filing', String(filing.id), JSON.stringify({
      filename, user_id: req.user?.id, user_email: req.user?.email,
    }));

    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', 'attachment; filename="' + encodeURIComponent(filename) + '"');
    res.setHeader('Content-Length', zipBuffer.length);
    return res.send(zipBuffer);
  } catch (err) {
    return res.status(500).json({ success: false, error: 'Вътрешна грешка.' });
  }
});

// POST /api/nap-filings/:id/submit — mark filing as submitted (manual upload to NAP portal)
app.post('/api/nap-filings/:id/submit', (req, res) => {
  try {
    const filing = db.getNapFiling(Number(req.params.id));
    if (!filing) return res.status(404).json({ success: false, error: 'Декларацията не е намерена.' });
    if (!requireClientAccess(req, res, filing.client_eik)) return;
    if (filing.status === 'submitted' || filing.status === 'accepted') {
      return res.status(400).json({ success: false, error: 'Декларацията вече е подадена.' });
    }
    if (filing.status !== 'prepared') {
      return res.status(400).json({ success: false, error: 'Подгответе декларацията преди подаване.' });
    }

    const { submission_id, notes } = req.body || {};

    // Update filing status to submitted
    db.updateNapFiling(filing.id, {
      status: 'submitted',
      submission_id: submission_id || 'MANUAL_' + Date.now(),
      submitted_at: new Date().toISOString(),
    });

    db.logAudit('nap_filing_submit', 'nap_filing', String(filing.id), JSON.stringify({
      filing_type: filing.filing_type, submission_id, notes,
      user_id: req.user?.id, user_email: req.user?.email,
    }));

    const updated = db.getNapFiling(filing.id);
    return res.json({
      success: true,
      filing: updated,
      message: 'Декларацията е маркирана като подадена. Изтеглете ZIP и го качете в портала на НАП (inetdec.nra.bg).',
    });
  } catch (err) {
    return res.status(500).json({ success: false, error: 'Вътрешна грешка.' });
  }
});

// POST /api/nap-filings/:id/accept — mark filing as accepted by NAP
app.post('/api/nap-filings/:id/accept', (req, res) => {
  try {
    if (!requireAdmin(req, res)) return;
    const filing = db.getNapFiling(Number(req.params.id));
    if (!filing) return res.status(404).json({ success: false, error: 'Декларацията не е намерена.' });
    if (filing.status !== 'submitted') {
      return res.status(400).json({ success: false, error: 'Само подадени декларации могат да бъдат приети.' });
    }
    const { nap_reference } = req.body || {};
    db.updateNapFiling(filing.id, {
      status: 'accepted',
      submission_id: nap_reference || filing.submission_id,
    });
    db.logAudit('nap_filing_accepted', 'nap_filing', String(filing.id), JSON.stringify({
      filing_type: filing.filing_type, nap_reference,
      user_id: req.user?.id, user_email: req.user?.email,
    }));
    const updated = db.getNapFiling(filing.id);
    return res.json({ success: true, filing: updated, message: 'Декларацията е приета от НАП.' });
  } catch (err) {
    return res.status(500).json({ success: false, error: 'Вътрешна грешка.' });
  }
});

// GET /api/nap-filings/:id/status — check filing status
app.get('/api/nap-filings/:id/status', (req, res) => {
  try {
    const filing = db.getNapFiling(Number(req.params.id));
    if (!filing) return res.status(404).json({ success: false, error: 'Декларацията не е намерена.' });
    if (!requireClientAccess(req, res, filing.client_eik)) return;
    // Parse response_data but exclude zip_base64 from status response (too large)
    let summary = null;
    try {
      const rd = JSON.parse(filing.response_data || '{}');
      const { zip_base64, ...rest } = rd;
      summary = rest;
    } catch (e) { /* ignore */ }
    return res.json({ success: true, filing: { ...filing, response_data: undefined }, summary });
  } catch (err) {
    return res.status(500).json({ success: false, error: 'Вътрешна грешка.' });
  }
});

// GET /api/nap-filing-types — list available filing types
app.get('/api/nap-filing-types', (req, res) => {
  const types = Object.entries(NAP_FILING_TYPES).map(([key, val]) => ({ key, name: val.name, period: val.period, description: val.description }));
  return res.json({ success: true, types });
});

// DELETE /api/nap-filings/:id — delete a draft filing
app.delete('/api/nap-filings/:id', (req, res) => {
  try {
    if (!requireAdmin(req, res)) return;
    const filing = db.getNapFiling(Number(req.params.id));
    if (!filing) return res.status(404).json({ success: false, error: 'Декларацията не е намерена.' });
    if (filing.status === 'submitted' || filing.status === 'accepted') {
      return res.status(400).json({ success: false, error: 'Не може да се изтрие подадена декларация.' });
    }
    const d = db.getDB();
    d.prepare('DELETE FROM nap_filings WHERE id = ?').run(Number(req.params.id));
    db.logAudit('nap_filing_delete', 'nap_filing', req.params.id, JSON.stringify({ filing_type: filing.filing_type, user_id: req.user?.id, user_email: req.user?.email }));
    return res.json({ success: true });
  } catch (err) {
    return res.status(500).json({ success: false, error: 'Вътрешна грешка.' });
  }
});


// --- Corporate Income Tax (CIT) Module ---
// GET /api/corporate-tax — compute CIT breakdown from P&L + tax adjustments
app.get('/api/corporate-tax', (req, res) => {
  try {
    const clientEik = req.query.client_eik;
    const year = parseInt(req.query.year) || new Date().getFullYear();
    if (!clientEik) return res.status(400).json({ success: false, error: 'Липсва client_eik.' });
    if (!requireClientAccess(req, res, clientEik)) return;

    // Compute accounting profit from P&L (6xx = expenses, 7xx = revenue)
    // Use full year trial balance (no period filter — sum all months of the year)
    const periodStart = year + '-01';
    const periodEnd = year + '-12';

    // Get all journal lines for the year
    const trialData = [];
    for (let m = 1; m <= 12; m++) {
      const period = year + '-' + String(m).padStart(2, '0');
      const rows = db.getTrialBalance(clientEik, period);
      for (const row of rows) {
        const existing = trialData.find(r => r.account_code === row.account_code);
        if (existing) {
          existing.period_debit += (row.period_debit || 0);
          existing.period_credit += (row.period_credit || 0);
        } else {
          trialData.push({
            account_code: row.account_code,
            account_name: row.account_name,
            period_debit: row.period_debit || 0,
            period_credit: row.period_credit || 0
          });
        }
      }
    }

    let totalRevenue = 0;
    let totalExpenses = 0;
    const revenueAccounts = [];
    const expenseAccounts = [];

    for (const row of trialData) {
      const code = String(row.account_code || '');
      const group = code.charAt(0);
      if (group === '7') {
        const amount = parseFloat((row.period_credit - row.period_debit).toFixed(2));
        if (Math.abs(amount) > 0.005) {
          revenueAccounts.push({ account_code: code, account_name: row.account_name, amount });
        }
        totalRevenue += amount;
      } else if (group === '6') {
        const amount = parseFloat((row.period_debit - row.period_credit).toFixed(2));
        if (Math.abs(amount) > 0.005) {
          expenseAccounts.push({ account_code: code, account_name: row.account_name, amount });
        }
        totalExpenses += amount;
      }
    }

    totalRevenue = parseFloat(totalRevenue.toFixed(2));
    totalExpenses = parseFloat(totalExpenses.toFixed(2));
    const accountingProfit = parseFloat((totalRevenue - totalExpenses).toFixed(2));

    // Get tax adjustments
    const adjustments = db.getTaxAdjustments(clientEik, year);

    let permanentIncrease = 0;
    let permanentDecrease = 0;
    let temporaryIncrease = 0;
    let temporaryDecrease = 0;

    for (const adj of adjustments) {
      const amt = adj.amount || 0;
      switch (adj.type) {
        case 'permanent_increase': permanentIncrease += amt; break;
        case 'permanent_decrease': permanentDecrease += amt; break;
        case 'temporary_increase': temporaryIncrease += amt; break;
        case 'temporary_decrease': temporaryDecrease += amt; break;
      }
    }

    permanentIncrease = parseFloat(permanentIncrease.toFixed(2));
    permanentDecrease = parseFloat(permanentDecrease.toFixed(2));
    temporaryIncrease = parseFloat(temporaryIncrease.toFixed(2));
    temporaryDecrease = parseFloat(temporaryDecrease.toFixed(2));

    const totalAdjustments = parseFloat(((permanentIncrease - permanentDecrease) + (temporaryIncrease - temporaryDecrease)).toFixed(2));
    const taxableProfit = parseFloat(Math.max(0, accountingProfit + totalAdjustments).toFixed(2));
    const citRate = 0.10; // Bulgaria CIT = 10%
    const citAmount = parseFloat((taxableProfit * citRate).toFixed(2));

    return res.json({
      success: true,
      client_eik: clientEik,
      year,
      accounting_profit: accountingProfit,
      revenue: { total: totalRevenue, accounts: revenueAccounts },
      expenses: { total: totalExpenses, accounts: expenseAccounts },
      adjustments: {
        items: adjustments,
        permanent_increase: permanentIncrease,
        permanent_decrease: permanentDecrease,
        temporary_increase: temporaryIncrease,
        temporary_decrease: temporaryDecrease,
        total: totalAdjustments
      },
      taxable_profit: taxableProfit,
      cit_rate: citRate,
      cit_amount: citAmount
    });
  } catch (err) {
    console.error('[corporate-tax]', err.message);
    return res.status(500).json({ success: false, error: 'Вътрешна грешка на сървъра.' });
  }
});

// POST /api/corporate-tax/adjustments — save tax adjustment entries
app.post('/api/corporate-tax/adjustments', (req, res) => {
  try {
    const { client_eik, year, adjustments } = req.body;
    if (!client_eik) return res.status(400).json({ success: false, error: 'Липсва client_eik.' });
    if (!year) return res.status(400).json({ success: false, error: 'Липсва year.' });
    if (!Array.isArray(adjustments)) return res.status(400).json({ success: false, error: 'adjustments трябва да бъде масив.' });
    if (!requireClientAccess(req, res, client_eik)) return;

    // Validate each adjustment
    const validTypes = ['permanent_increase', 'permanent_decrease', 'temporary_increase', 'temporary_decrease'];
    for (const adj of adjustments) {
      if (!validTypes.includes(adj.type)) {
        return res.status(400).json({ success: false, error: 'Невалиден тип корекция: ' + adj.type });
      }
      if (typeof adj.amount !== 'number' || adj.amount < 0) {
        return res.status(400).json({ success: false, error: 'Сумата трябва да бъде положително число.' });
      }
    }

    const count = db.saveTaxAdjustments(client_eik, parseInt(year), adjustments);
    return res.json({ success: true, saved: count });
  } catch (err) {
    console.error('[corporate-tax/adjustments]', err.message);
    return res.status(500).json({ success: false, error: 'Вътрешна грешка на сървъра.' });
  }
});

// ========================
// Feature: Viber/WhatsApp Document Ingestion (Webhook)
// ========================

// POST /api/webhook/messaging — Receive messages from Viber/WhatsApp bots
// This is a PUBLIC endpoint (no auth) — it's called by the messaging platform
app.post('/api/webhook/messaging', express.json({ limit: '10mb', verify: (req, _res, buf) => { req.rawBody = buf; } }), async (req, res) => {
  try {
    const { platform, sender, message_type, content, attachment_url, client_eik } = req.body;

    if (!platform) {
      return res.json({ success: false, error: 'Липсва platform.' });
    }

    // Check if messaging integration is configured for this platform
    const integrationSettings = db.getSettings('integration', null, null);

    // Webhook signature verification
    if (platform === 'viber') {
      const viberToken = integrationSettings['viber_bot_token'];
      const signature = req.headers['x-viber-content-signature'];
      if (viberToken && signature) {
        const expectedSig = crypto.createHmac('sha256', viberToken).update(req.rawBody || JSON.stringify(req.body)).digest('hex');
        if (signature !== expectedSig) {
          console.warn('[messaging] Viber webhook signature mismatch');
          return res.status(403).json({ success: false, error: 'Невалиден подпис.' });
        }
      } else if (viberToken && !signature) {
        console.warn('[messaging] Viber webhook missing X-Viber-Content-Signature header');
        return res.status(403).json({ success: false, error: 'Липсва подпис.' });
      }
    } else if (platform === 'whatsapp') {
      const webhookSecret = integrationSettings['whatsapp_webhook_secret'];
      const hubSignature = req.headers['x-hub-signature-256'];
      if (webhookSecret) {
        if (!hubSignature) {
          console.warn('[messaging] WhatsApp webhook missing X-Hub-Signature-256 header');
          return res.status(403).json({ success: false, error: 'Липсва подпис.' });
        }
        const expectedSig = 'sha256=' + crypto.createHmac('sha256', webhookSecret).update(req.rawBody || JSON.stringify(req.body)).digest('hex');
        if (hubSignature !== expectedSig) {
          console.warn('[messaging] WhatsApp webhook signature mismatch');
          return res.status(403).json({ success: false, error: 'Невалиден подпис.' });
        }
      } else {
        if (process.env.NODE_ENV === 'production') {
          console.error('[messaging] WhatsApp webhook_secret not configured — rejecting request in production');
          return res.status(403).json({ success: false, error: 'Webhook secret не е конфигуриран.' });
        }
        console.warn('[messaging] WhatsApp webhook_secret not configured — processing without signature verification');
      }
    }
    const isConfigured = integrationSettings[`${platform}_configured`] === 'true';
    if (!isConfigured) {
      return res.json({ success: false, error: `Интеграцията за ${platform} не е конфигурирана.` });
    }

    // Validate client_eik against configured clients and platform integration
    if (client_eik) {
      const client = db.getClient(client_eik);
      if (!client) {
        return res.json({ success: false, error: 'Невалиден клиент.' });
      }
      // Check that this client has messaging integration configured for this platform
      const clientIntegration = db.getSettings('integration', client_eik, null);
      const clientPlatformEnabled = clientIntegration[`${platform}_enabled`] === 'true';
      if (!clientPlatformEnabled) {
        return res.json({ success: false, error: 'Интеграцията не е активирана за този клиент.' });
      }
    }

    // Log the incoming message
    const logId = db.insertMessagingLog({
      platform: platform,
      sender: sender || 'unknown',
      message_type: message_type || 'text',
      client_eik: client_eik || null,
      status: 'received',
    });

    // Only process images and documents
    if (message_type === 'image' || message_type === 'document') {
      if (!attachment_url) {
        db.updateMessagingLog(logId, { status: 'error', error_message: 'Липсва URL на прикачения файл.' });
        return res.json({ success: true, status: 'received', message: 'Липсва URL на прикачения файл.' });
      }

      if (!client_eik) {
        db.updateMessagingLog(logId, { status: 'error', error_message: 'Липсва client_eik.' });
        return res.json({ success: true, status: 'received', message: 'Липсва client_eik за обработка.' });
      }

      try {
        // Validate attachment URL to prevent SSRF
        const parsedAttUrl = new URL(attachment_url);
        const allowedHosts = ['dl.flespi.io', 'media.viber.com', 'lookaside.fbsbx.com', 'scontent.whatsapp.net', 'mmg.whatsapp.net'];
        const hostAllowed = allowedHosts.some(h => parsedAttUrl.hostname === h || parsedAttUrl.hostname.endsWith('.' + h));
        if (!hostAllowed && !parsedAttUrl.hostname.endsWith('.viber.com') && !parsedAttUrl.hostname.endsWith('.whatsapp.net') && !parsedAttUrl.hostname.endsWith('.fbcdn.net')) {
          db.updateMessagingLog(logId, { status: 'error', error_message: 'Невалиден домейн за прикачен файл: ' + parsedAttUrl.hostname });
          return res.json({ success: false, error: 'Невалиден URL за прикачен файл.' });
        }
        // Block private IPs
        if (/^(10\.|172\.(1[6-9]|2\d|3[01])\.|192\.168\.|127\.|0\.|169\.254\.|localhost)/i.test(parsedAttUrl.hostname)) {
          return res.json({ success: false, error: 'Невалиден URL.' });
        }

        // Download attachment from URL
        const https = require('https');
        const http = require('http');
        const dlProtocol = attachment_url.startsWith('https') ? https : http;

        const MAX_ATTACHMENT_SIZE = 20 * 1024 * 1024; // 20MB max

        const downloadPromise = new Promise((resolve, reject) => {
          const request = dlProtocol.get(attachment_url, { timeout: 30000 }, (response) => {
            if (response.statusCode !== 200) {
              return reject(new Error(`HTTP ${response.statusCode}`));
            }
            const contentLength = parseInt(response.headers['content-length'] || '0', 10);
            if (contentLength > MAX_ATTACHMENT_SIZE) {
              response.destroy();
              return reject(new Error('Файлът е прекалено голям (макс. 20MB).'));
            }
            const chunks = [];
            let totalSize = 0;
            response.on('data', (chunk) => {
              totalSize += chunk.length;
              if (totalSize > MAX_ATTACHMENT_SIZE) {
                response.destroy();
                return reject(new Error('Файлът е прекалено голям (макс. 20MB).'));
              }
              chunks.push(chunk);
            });
            response.on('end', () => resolve(Buffer.concat(chunks)));
            response.on('error', reject);
          });
          request.on('error', reject);
          request.on('timeout', () => { request.destroy(); reject(new Error('Timeout')); });
        });

        const fileBuffer = await downloadPromise;

        // Determine filename from URL
        const urlPath = new URL(attachment_url).pathname;
        const ext = path.extname(urlPath).toLowerCase() || '.jpg';
        const filename = `${platform}_${sender || 'unknown'}_${Date.now()}${ext}`;

        // Save file to uploads folder
        const sanitizedName = path.basename(filename).replace(/[^a-zA-Z0-9._-]/g, '_');
        const savedPath = path.resolve(UPLOADS_DIR, sanitizedName);
        // Path traversal protection: ensure resolved path stays within UPLOADS_DIR
        if (!savedPath.startsWith(path.resolve(UPLOADS_DIR))) {
          throw new Error('Invalid filename: path traversal detected');
        }
        fs.writeFileSync(savedPath, fileBuffer);

        db.updateMessagingLog(logId, { status: 'processing' });

        // Automatically process the saved file through the invoice pipeline
        let processedInvoiceId = null;
        try {
          const fileEntry = {
            filename: sanitizedName,
            savedFilename: sanitizedName,
            savedFilePath: savedPath,
            buffer: fileBuffer,
            mimeType: ext === '.pdf' ? 'application/pdf' : 'image/jpeg',
          };
          const processResult = await processOneInvoice(fileEntry, client_eik);
          if (processResult && processResult.invoice_id) {
            processedInvoiceId = processResult.invoice_id;
          }
        } catch (procErr) {
          console.error(`[messaging] Auto-process error for ${sanitizedName}:`, procErr.message);
          // File is still saved — can be processed manually via /api/process
        }

        db.updateMessagingLog(logId, {
          status: processedInvoiceId ? 'processed' : 'saved',
          invoice_id: processedInvoiceId || null,
        });

        return res.json({
          success: true,
          status: processedInvoiceId ? 'processed' : 'saved',
          message: '\u0414\u043E\u043A\u0443\u043C\u0435\u043D\u0442\u044A\u0442 \u0435 \u043F\u043E\u043B\u0443\u0447\u0435\u043D \u0438 \u0437\u0430\u043F\u0438\u0441\u0430\u043D \u0437\u0430 \u043E\u0431\u0440\u0430\u0431\u043E\u0442\u043A\u0430.',
          filename: sanitizedName,
          log_id: Number(logId),
        });
      } catch (dlErr) {
        console.error(`[messaging] Download error (${platform}):`, dlErr.message);
        db.updateMessagingLog(logId, { status: 'error', error_message: dlErr.message });
        return res.json({ success: true, status: 'error', message: '\u0413\u0440\u0435\u0448\u043A\u0430 \u043F\u0440\u0438 \u0438\u0437\u0442\u0435\u0433\u043B\u044F\u043D\u0435 \u043D\u0430 \u0444\u0430\u0439\u043B\u0430.' });
      }
    }

    // For text messages — just acknowledge
    return res.json({ success: true, status: 'received', message: '\u0421\u044A\u043E\u0431\u0449\u0435\u043D\u0438\u0435\u0442\u043E \u0435 \u043F\u043E\u043B\u0443\u0447\u0435\u043D\u043E.' });
  } catch (err) {
    console.error('[messaging] Webhook error:', err.message);
    return res.status(500).json({ success: false, error: '\u0412\u044A\u0442\u0440\u0435\u0448\u043D\u0430 \u0433\u0440\u0435\u0448\u043A\u0430.' });
  }
});

// GET /api/webhook/messaging — Webhook verification (WhatsApp requires GET for challenge)
app.get('/api/webhook/messaging', (req, res) => {
  const mode = req.query['hub.mode'];
  const token = req.query['hub.verify_token'];
  const challenge = req.query['hub.challenge'];

  if (mode === 'subscribe') {
    const integrationSettings = db.getSettings('integration', null, null);
    const storedToken = integrationSettings['whatsapp_verify_token'] || '';
    if (token === storedToken) {
      return res.status(200).send(challenge);
    }
    return res.status(403).send('Forbidden');
  }

  return res.status(200).json({ success: true, status: 'ok' });
});

// GET /api/messaging-log — View messaging log (admin only)
app.get('/api/messaging-log', (req, res) => {
  if (!requireAdmin(req, res)) return;
  try {
    const clientEik = req.query.client_eik || null;
    const limit = parseInt(req.query.limit) || 100;
    const logs = db.getMessagingLogs(clientEik, limit);
    return res.json({ success: true, logs });
  } catch (err) {
    console.error('[messaging-log]', err.message);
    return res.json({ success: false, error: '\u0412\u044A\u0442\u0440\u0435\u0448\u043D\u0430 \u0433\u0440\u0435\u0448\u043A\u0430.' });
  }
});

// ========================
// Feature: Scheduled/Email Reports
// ========================

// GET /api/report-schedules?client_eik=X
app.get('/api/report-schedules', (req, res) => {
  if (!requireAdmin(req, res)) return;
  try {
    const clientEik = req.query.client_eik || null;
    const schedules = db.getReportSchedules(clientEik);
    return res.json({ success: true, schedules });
  } catch (err) {
    console.error('[report-schedules]', err.message);
    return res.json({ success: false, error: '\u0412\u044A\u0442\u0440\u0435\u0448\u043D\u0430 \u0433\u0440\u0435\u0448\u043A\u0430.' });
  }
});

// POST /api/report-schedules
app.post('/api/report-schedules', (req, res) => {
  if (!requireAdmin(req, res)) return;
  try {
    const { client_eik, report_type, frequency, recipients, format } = req.body;
    if (!client_eik || !report_type) {
      return res.json({ success: false, error: '\u0417\u0430\u0434\u044A\u043B\u0436\u0438\u0442\u0435\u043B\u043D\u0438 \u043F\u043E\u043B\u0435\u0442\u0430: client_eik, report_type.' });
    }
    const validTypes = ['trial-balance', 'general-ledger', 'account-statement', 'aging-report', 'cash-flow', 'vat-journal'];
    if (!validTypes.includes(report_type)) {
      return res.json({ success: false, error: '\u041D\u0435\u0432\u0430\u043B\u0438\u0434\u0435\u043D \u0442\u0438\u043F \u043E\u0442\u0447\u0435\u0442.' });
    }
    const validFreqs = ['daily', 'weekly', 'monthly'];
    const freq = validFreqs.includes(frequency) ? frequency : 'monthly';
    const validFormats = ['excel', 'csv'];
    const fmt = validFormats.includes(format) ? format : 'excel';

    if (recipients) {
      const emails = recipients.split(',').map(e => e.trim());
      const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
      for (const email of emails) {
        if (!emailRegex.test(email)) {
          return res.json({ success: false, error: `\u041D\u0435\u0432\u0430\u043B\u0438\u0434\u0435\u043D \u0438\u043C\u0435\u0439\u043B: ${email}` });
        }
      }
    }

    const nextRun = db.calculateNextRun(freq);
    const id = db.insertReportSchedule({
      client_eik,
      report_type,
      frequency: freq,
      recipients: recipients || null,
      format: fmt,
      enabled: 1,
      next_run: nextRun,
      created_by: req.user ? req.user.id : null,
    });

    db.logAudit('report_schedule_created', 'report_schedule', String(id), JSON.stringify({
      client_eik, report_type, frequency: freq, user_id: req.user?.id, user_email: req.user?.email,
    }));

    return res.json({ success: true, id: Number(id), next_run: nextRun });
  } catch (err) {
    console.error('[report-schedules]', err.message);
    return res.json({ success: false, error: '\u0412\u044A\u0442\u0440\u0435\u0448\u043D\u0430 \u0433\u0440\u0435\u0448\u043A\u0430.' });
  }
});

// PUT /api/report-schedules/:id
app.put('/api/report-schedules/:id', (req, res) => {
  if (!requireAdmin(req, res)) return;
  try {
    const id = Number(req.params.id);
    const existing = db.getReportSchedule(id);
    if (!existing) return res.json({ success: false, error: '\u0413\u0440\u0430\u0444\u0438\u043A\u044A\u0442 \u043D\u0435 \u0435 \u043D\u0430\u043C\u0435\u0440\u0435\u043D.' });

    const updates = {};
    if (req.body.report_type !== undefined) updates.report_type = req.body.report_type;
    if (req.body.frequency !== undefined) {
      updates.frequency = req.body.frequency;
      updates.next_run = db.calculateNextRun(req.body.frequency);
    }
    if (req.body.recipients !== undefined) updates.recipients = req.body.recipients;
    if (req.body.format !== undefined) updates.format = req.body.format;
    if (req.body.enabled !== undefined) updates.enabled = req.body.enabled ? 1 : 0;

    const updated = db.updateReportSchedule(id, updates);
    return res.json({ success: true, schedule: updated });
  } catch (err) {
    console.error('[report-schedules]', err.message);
    return res.json({ success: false, error: '\u0412\u044A\u0442\u0440\u0435\u0448\u043D\u0430 \u0433\u0440\u0435\u0448\u043A\u0430.' });
  }
});

// DELETE /api/report-schedules/:id
app.delete('/api/report-schedules/:id', (req, res) => {
  if (!requireAdmin(req, res)) return;
  try {
    const id = Number(req.params.id);
    const existing = db.getReportSchedule(id);
    if (!existing) return res.json({ success: false, error: '\u0413\u0440\u0430\u0444\u0438\u043A\u044A\u0442 \u043D\u0435 \u0435 \u043D\u0430\u043C\u0435\u0440\u0435\u043D.' });

    db.deleteReportSchedule(id);
    db.logAudit('report_schedule_deleted', 'report_schedule', String(id), JSON.stringify({
      client_eik: existing.client_eik, report_type: existing.report_type, user_id: req.user?.id, user_email: req.user?.email,
    }));

    return res.json({ success: true });
  } catch (err) {
    console.error('[report-schedules]', err.message);
    return res.json({ success: false, error: '\u0412\u044A\u0442\u0440\u0435\u0448\u043D\u0430 \u0433\u0440\u0435\u0448\u043A\u0430.' });
  }
});

// --- Scheduled Reports Executor ---
let reportSchedulerInterval = null;

async function executeScheduledReports() {
  try {
    const now = new Date().toISOString();
    const dueSchedules = db.getDueReportSchedules(now);
    if (dueSchedules.length === 0) return;

    console.log(`[scheduled-reports] Found ${dueSchedules.length} due schedule(s)`);

    for (const schedule of dueSchedules) {
      try {
        const clientEik = schedule.client_eik;
        const nextRun = db.calculateNextRun(schedule.frequency);

        // Check if SMTP is configured and recipients exist
        if (emailSender.isSmtpConfigured() && schedule.recipients) {
          const recipients = schedule.recipients.split(',').map(e => e.trim()).filter(Boolean);
          if (recipients.length > 0) {
            console.log(`[scheduled-reports] Sending ${schedule.report_type} for client ${clientEik} to ${recipients.join(', ')}`);
            const result = await emailSender.sendReportEmail(schedule.report_type, clientEik, null, recipients);
            if (result.success) {
              db.updateReportSchedule(schedule.id, {
                next_run: nextRun,
                last_sent: new Date().toISOString(),
              });
              db.logAudit('scheduled_report_sent', 'report_schedule', String(schedule.id), JSON.stringify({
                client_eik: clientEik,
                report_type: schedule.report_type,
                recipients: schedule.recipients,
                messageId: result.messageId,
                next_run: nextRun,
              }));
              console.log(`[scheduled-reports] Sent: ${schedule.report_type} for ${clientEik}, messageId: ${result.messageId}, next run: ${nextRun}`);
            } else {
              db.updateReportSchedule(schedule.id, { next_run: nextRun });
              db.logAudit('scheduled_report_failed', 'report_schedule', String(schedule.id), JSON.stringify({
                client_eik: clientEik,
                report_type: schedule.report_type,
                error: result.error,
                next_run: nextRun,
              }));
              console.error(`[scheduled-reports] Failed to send: ${schedule.report_type} for ${clientEik}: ${result.error}`);
            }
          } else {
            db.updateReportSchedule(schedule.id, { next_run: nextRun });
            console.log(`[scheduled-reports] Skipped (no recipients): ${schedule.report_type} for client ${clientEik} (schedule #${schedule.id})`);
            db.logAudit('scheduled_report_skipped', 'report_schedule', String(schedule.id), JSON.stringify({
              client_eik: clientEik,
              report_type: schedule.report_type,
              next_run: nextRun,
              reason: 'Няма получатели',
            }));
          }
        } else {
          db.updateReportSchedule(schedule.id, { next_run: nextRun });
          console.log(`[scheduled-reports] Skipped (SMTP not configured): ${schedule.report_type} for client ${clientEik} (schedule #${schedule.id})`);
          db.logAudit('scheduled_report_skipped', 'report_schedule', String(schedule.id), JSON.stringify({
            client_eik: clientEik,
            report_type: schedule.report_type,
            next_run: nextRun,
            reason: 'SMTP не е конфигуриран',
          }));
        }
      } catch (schedErr) {
        console.error(`[scheduled-reports] Error executing schedule #${schedule.id}:`, schedErr.message);
      }
    }
  } catch (err) {
    console.error('[scheduled-reports] Executor error:', err.message);
  }
}

function startReportScheduler() {
  if (reportSchedulerInterval) return;
  reportSchedulerInterval = setInterval(() => {
    executeScheduledReports().catch(err => console.error('[scheduled-reports] Interval error:', err.message));
  }, 60 * 60 * 1000);
  console.log('[startup] Report scheduler started (interval: 1 hour)');
}

function stopReportScheduler() {
  if (reportSchedulerInterval) {
    clearInterval(reportSchedulerInterval);
    reportSchedulerInterval = null;
  }
}

const PORT = process.env.PORT || 3000;
let serverInstance = null;

function startServer(port = PORT) {
  if (serverInstance && serverInstance.listening) {
    return serverInstance;
  }

  const server = app.listen(port, () => {
    console.log(`[startup] AutomatON Invoice Platform server running on http://localhost:${port}`);
    console.log(`[startup] Loaded ${smetkoplanData.accounts.length} accounts, ${smetkoplanData.expense_types.length} expense types, ${smetkoplanData.clients.length} clients`);
    // Start IMAP email poller in background
    startEmailPoller();
    // Start scheduled report executor (every hour)
    startReportScheduler();
  });

  server.once('error', (err) => {
    if (serverInstance === server) {
      serverInstance = null;
    }
    console.error(`[startup] Failed to start server on port ${port}: ${err.message}`);
  });

  server.once('close', () => {
    if (serverInstance === server) {
      serverInstance = null;
    }
    stopEmailPoller();
    stopReportScheduler();
  });

  serverInstance = server;
  return server;
}

// Graceful shutdown
function gracefulShutdown(signal) {
  console.log(`[shutdown] Received ${signal}, shutting down gracefully...`);
  stopEmailPoller();
  stopReportScheduler();
  if (serverInstance) {
    serverInstance.close(() => {
      console.log('[shutdown] HTTP server closed');
      try { db.closeDB(); } catch (e) { /* ignore */ }
      console.log('[shutdown] Database closed');
      process.exit(0);
    });
    // Force exit after 10 seconds if connections don't close
    setTimeout(() => {
      console.log('[shutdown] Forcing exit after timeout');
      process.exit(1);
    }, 10000);
  } else {
    try { db.closeDB(); } catch (e) { /* ignore */ }
    process.exit(0);
  }
}
process.on('SIGINT', () => gracefulShutdown('SIGINT'));
process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));

if (require.main === module) {
  startServer();
}

module.exports = { app, startServer };
