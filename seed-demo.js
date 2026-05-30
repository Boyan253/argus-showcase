// seed-demo.js — Populate database with realistic demo data for Demo Accounting Ltd presentation
// Usage: node seed-demo.js
// Safe to run multiple times (idempotent — checks for existing demo data)

const crypto = require('crypto');
const path = require('path');
const fs = require('fs');
const db = require('./db');

const SAMPLE_DIR = path.join(__dirname, 'sample-invoices');
const UPLOADS_DIR = path.join(__dirname, 'uploads');

// ========================
// Configuration
// ========================
const CLIENT_EIK = '204567893'; // АБВ Трейд ЕООД
const CLIENT_NAME = 'АБВ Трейд ЕООД';
const DEMO_PREFIX = 'DEMO-'; // All demo invoice_ids start with this

// ========================
// Suppliers with realistic Bulgarian data
// ========================
const SUPPLIERS = [
  {
    name: 'Делта Комерс ЕООД',
    eik: '891234501',
    expense_type: 'Стоки',
    debit_account: '304',
    debit_name: 'Стоки',
    amounts: [245.80, 389.50, 512.30],
  },
  {
    name: 'Меркурий Кеш ЕООД',
    eik: '891234907',
    expense_type: 'Стоки',
    debit_account: '304',
    debit_name: 'Стоки',
    amounts: [1250.00, 876.40],
  },
  {
    name: 'Нова Телеком АД',
    eik: '891234608',
    expense_type: 'Телекомуникации',
    debit_account: '602',
    debit_name: 'Разходи за външни услуги',
    amounts: [89.90, 149.90],
  },
  {
    name: 'БГ Нет Телеком ЕАД',
    eik: '891234711',
    expense_type: 'Телекомуникации',
    debit_account: '602',
    debit_name: 'Разходи за външни услуги',
    amounts: [59.90],
  },
  {
    name: 'ВолтПро Енергия ЕАД',
    eik: '891234800',
    expense_type: 'Комунални услуги',
    debit_account: '602',
    debit_name: 'Разходи за външни услуги',
    amounts: [312.45, 287.60],
  },
  {
    name: 'Офис Партнър ООД',
    eik: '891234507',
    expense_type: 'Канцеларски материали',
    debit_account: '601',
    debit_name: 'Разходи за материали',
    amounts: [156.80, 234.50],
  },
  {
    name: 'ТрансКарго ЕАД',
    eik: '891235208',
    expense_type: 'Транспортни услуги',
    debit_account: '602',
    debit_name: 'Разходи за външни услуги',
    amounts: [420.00],
  },
  {
    name: 'ТехноЛогик ЕООД',
    eik: '891234506',
    expense_type: 'Дълготрайни активи',
    debit_account: '203',
    debit_name: 'Компютърна техника',
    amounts: [2399.00],
  },
  {
    name: 'Имоти Сити ЕООД',
    eik: '891234509',
    expense_type: 'Наем',
    debit_account: '602',
    debit_name: 'Разходи за външни услуги',
    amounts: [1800.00],
  },
  {
    name: 'ДатаХост Онлайн ГмбХ',
    eik: 'DE999888777',
    expense_type: 'Хостинг услуги',
    debit_account: '602',
    debit_name: 'Разходи за външни услуги',
    amounts: [49.90],
  },
];

// ========================
// Invoice definitions (18 total)
// ========================

function buildInvoices() {
  const invoices = [];
  let invNum = 1000240;

  // Helper to generate a date in March 2026
  const marchDate = (day) => `2026-03-${String(day).padStart(2, '0')}`;

  // --- NO pending invoices — queue starts empty for live demo upload ---

  // --- 9 approved invoices (dashboard activity, justify AI memory) ---
  invoices.push(makeInvoice(invNum++, SUPPLIERS[1], marchDate(3), 'approved', 'approved'));    // Меркурий 1250.00
  invoices.push(makeInvoice(invNum++, SUPPLIERS[0], marchDate(5), 'approved', 'approved', 1));     // Делта Комерс 389.50
  invoices.push(makeInvoice(invNum++, SUPPLIERS[4], marchDate(7), 'approved', 'approved'));    // ВолтПро 312.45
  invoices.push(makeInvoice(invNum++, SUPPLIERS[2], marchDate(10), 'approved', 'approved', 1));    // Нова Телеком 149.90
  invoices.push(makeInvoice(invNum++, SUPPLIERS[8], marchDate(12), 'approved', 'approved'));   // Имоти Сити 1800.00
  invoices.push(makeInvoice(invNum++, SUPPLIERS[6], marchDate(14), 'approved', 'approved'));   // ТрансКарго 420.00
  invoices.push(makeInvoice(invNum++, SUPPLIERS[3], marchDate(17), 'approved', 'approved'));   // БГ Нет Телеком 59.90
  invoices.push(makeInvoice(invNum++, SUPPLIERS[5], marchDate(19), 'approved', 'approved', 1));    // Офис Партнър 234.50
  invoices.push(makeInvoice(invNum++, SUPPLIERS[7], marchDate(21), 'approved', 'approved'));   // ТехноЛогик 2399.00

  // --- 4 exported invoices (export center history) ---
  invoices.push(makeInvoice(invNum++, SUPPLIERS[1], marchDate(1), 'exported', 'approved', 1));     // Меркурий 876.40
  invoices.push(makeInvoice(invNum++, SUPPLIERS[4], marchDate(2), 'exported', 'approved'));    // ВолтПро 287.60
  invoices.push(makeInvoice(invNum++, SUPPLIERS[0], marchDate(2), 'exported', 'approved', 2));     // Делта Комерс 512.30
  invoices.push(makeInvoice(invNum++, SUPPLIERS[8], marchDate(4), 'exported', 'approved'));    // Имоти Сити 1800.00

  // --- 1 corrected invoice (AI learning demonstration) ---
  invoices.push(makeCorrectedInvoice(invNum++, SUPPLIERS[6], marchDate(15)));  // ТрансКарго corrected

  return invoices;
}

function makeInvoice(num, supplier, date, workflowStatus, status, amountIdx = 0) {
  const invoiceId = `${DEMO_PREFIX}${num}`;
  const invoiceNumber = `${num}`;
  const amount = supplier.amounts[amountIdx % supplier.amounts.length];
  const taxBase = +(amount / 1.20).toFixed(2);
  const vatAmount = +(amount - taxBase).toFixed(2);

  const extraction = {
    supplier_name: supplier.name,
    supplier_eik: supplier.eik,
    invoice_number: invoiceNumber,
    invoice_date: date,
    total_amount: amount,
    tax_base: taxBase,
    vat_amount: vatAmount,
    buyer_name: CLIENT_NAME,
    buyer_eik: CLIENT_EIK,
    payment_method: 'банков превод',
    currency: 'BGN',
  };

  const totalAmount = amount;
  const kontirovka = {
    debit_lines: [
      {
        account: supplier.debit_account,
        account_name: supplier.debit_name,
        amount: taxBase,
        description: supplier.expense_type,
        cost_center: null,
        project: null,
        department: null,
        partner: supplier.name,
      },
    ],
    vat_line: {
      account: '4532',
      account_name: 'ДДС за възстановяване',
      amount: vatAmount,
      vat_rate: 20,
    },
    credit_lines: [
      {
        account: '401',
        account_name: 'Доставчици',
        amount: totalAmount,
        partner: supplier.name,
      },
    ],
    total_debit: parseFloat((taxBase + vatAmount).toFixed(2)),
    total_credit: parseFloat(totalAmount.toFixed(2)),
    is_balanced: Math.abs((taxBase + vatAmount) - totalAmount) < 0.01,
    currency: 'BGN',
    payment_method: 'bank_transfer',
    payment_method_label: 'Банков превод',
    document_type: 'invoice',
    is_credit_note: false,
    reasoning: {
      source: supplier.amounts.length > 1 ? 'memory' : 'ai_suggestion',
      explanation: supplier.amounts.length > 1
        ? `Избрана от памет: ${supplier.amounts.length} предишни фактури от ${supplier.name}`
        : `AI предложение — първа фактура от ${supplier.name}`,
      confidence_reason: supplier.amounts.length > 1
        ? `Използвана ${supplier.amounts.length} пъти`
        : 'Няма предишни данни — предложение по подразбиране',
      times_used: supplier.amounts.length > 1 ? supplier.amounts.length : 0,
      times_corrected: 0,
    },
    from_memory: supplier.amounts.length > 1,
    from_rule: false,
    primary_expense_type: supplier.expense_type,
    debit_account: supplier.debit_account,
    debit_name: supplier.debit_name,
  };

  const processedAt = workflowStatus === 'pending_review'
    ? null
    : `${date}T${String(8 + Math.floor(Math.random() * 10)).padStart(2, '0')}:${String(Math.floor(Math.random() * 60)).padStart(2, '0')}:00.000Z`;

  return {
    invoice_id: invoiceId,
    client_eik: CLIENT_EIK,
    invoice_number: invoiceNumber,
    invoice_date: date,
    supplier_name: supplier.name,
    supplier_eik: supplier.eik,
    tax_base: taxBase,
    vat_amount: vatAmount,
    total_amount: amount,
    debit_account: supplier.debit_account,
    debit_name: supplier.debit_name,
    primary_expense_type: supplier.expense_type,
    status,
    workflow_status: workflowStatus,
    extraction_json: JSON.stringify(extraction),
    kontirovka_json: JSON.stringify(kontirovka),
    validation_json: JSON.stringify({ valid: true, errors: [], warnings: [] }),
    filename: `faktura_${invoiceNumber}.pdf`,
    document_path: `uploads/faktura_${invoiceNumber}.pdf`,
    fixture_mode: 0,
    processed_at: processedAt,
    direction: 'purchase',
    journal_status: (workflowStatus === 'approved' || workflowStatus === 'exported') ? 'ok' : null,
    currency: 'BGN',
    ai_provider: 'anthropic',
    ai_model: 'claude-sonnet-4-20250514',
  };
}

function makeCorrectedInvoice(num, supplier, date) {
  const inv = makeInvoice(num, supplier, date, 'approved', 'corrected');
  // The AI originally classified this as 601 (materials), but it was corrected to 602 (services)
  inv.edited_fields_json = JSON.stringify({
    debit_account: { old: '601', new: '602' },
    debit_name: { old: 'Разходи за материали', new: 'Разходи за външни услуги' },
    primary_expense_type: { old: 'Материали', new: 'Транспортни услуги' },
  });
  inv.notes = 'Коригирана от счетоводител — транспортна услуга, не материал';
  return inv;
}

// ========================
// Journal entries for approved/exported invoices
// ========================

function buildJournalEntries(invoices) {
  const lines = [];
  let entryIdx = 1;

  for (const inv of invoices) {
    if (inv.workflow_status !== 'approved' && inv.workflow_status !== 'exported') continue;

    const entryId = `DEMO-JE-${String(entryIdx++).padStart(4, '0')}`;
    const kontirovka = JSON.parse(inv.kontirovka_json);
    const period = inv.invoice_date.substring(0, 7); // 2026-03

    // Debit lines
    const debitLines = kontirovka.debit_lines || [];
    for (const dl of debitLines) {
      lines.push({
        entry_id: entryId, entry_date: inv.invoice_date,
        account_code: dl.account, account_name: dl.account_name,
        debit: dl.amount, credit: 0,
        description: dl.description || `${inv.supplier_name}`,
        client_eik: CLIENT_EIK, invoice_id: inv.invoice_id,
        document_type: 'invoice', document_ref: `Ф-ра ${inv.invoice_number}`,
        partner_name: inv.supplier_name, partner_eik: inv.supplier_eik, period,
      });
    }
    // VAT line
    const vatLine = kontirovka.vat_line;
    if (vatLine && vatLine.amount) {
      lines.push({
        entry_id: entryId, entry_date: inv.invoice_date,
        account_code: vatLine.account, account_name: vatLine.account_name,
        debit: vatLine.amount, credit: 0,
        description: `ДДС 20% — ф-ра ${inv.invoice_number}`,
        client_eik: CLIENT_EIK, invoice_id: inv.invoice_id,
        document_type: 'invoice', document_ref: `Ф-ра ${inv.invoice_number}`,
        partner_name: inv.supplier_name, partner_eik: inv.supplier_eik, period,
      });
    }
    // Credit lines
    const creditLines = kontirovka.credit_lines || [];
    for (const cl of creditLines) {
      lines.push({
        entry_id: entryId, entry_date: inv.invoice_date,
        account_code: cl.account, account_name: cl.account_name,
        debit: 0, credit: cl.amount,
        description: `${inv.supplier_name}`,
        client_eik: CLIENT_EIK, invoice_id: inv.invoice_id,
        document_type: 'invoice', document_ref: `Ф-ра ${inv.invoice_number}`,
        partner_name: inv.supplier_name, partner_eik: inv.supplier_eik, period,
      });
    }
  }

  return lines;
}

// ========================
// Pending invoices (for the review queue)
// ========================

function buildPendingInvoices(invoices) {
  return invoices
    .filter((inv) => inv.workflow_status === 'pending_review')
    .map((inv) => ({
      id: inv.invoice_id,
      clientEik: CLIENT_EIK,
      extraction: JSON.parse(inv.extraction_json),
      kontirovka: JSON.parse(inv.kontirovka_json),
      field_confidence: {
        supplier_name: 0.97,
        supplier_eik: 0.95,
        invoice_number: 0.99,
        invoice_date: 0.98,
        total_amount: 0.96,
        tax_base: 0.94,
        vat_amount: 0.93,
      },
      anomalies: [],
      workflow_status: 'pending_review',
      document_path: `uploads/${inv.filename}`,
      original_filename: inv.filename,
      validation: { valid: true, errors: [], warnings: [] },
      trust: { overall_score: 0.95, field_scores: {} },
      fixture_mode: false,
      processed_at: new Date().toISOString(),
      ai_provider: 'anthropic',
      ai_model: 'claude-sonnet-4-20250514',
      direction: 'purchase',
    }));
}

// ========================
// Memory patterns (AI Learning dashboard)
// ========================

function buildMemoryPatterns(invoices) {
  // Count actual approved invoices per supplier to match real data
  const supplierCounts = {};
  for (const inv of invoices) {
    if (inv.workflow_status === 'approved' || inv.workflow_status === 'exported') {
      const key = inv.supplier_eik;
      supplierCounts[key] = (supplierCounts[key] || 0) + 1;
    }
  }
  return SUPPLIERS.map((s) => ({
    memory_key: `${CLIENT_EIK}_${s.eik}`,
    buyer_eik: CLIENT_EIK,
    buyer_name: CLIENT_NAME,
    supplier_eik: s.eik,
    supplier_name: s.name,
    expense_type: s.expense_type,
    debit_account: s.debit_account,
    debit_name: s.debit_name,
    times_used: supplierCounts[s.eik] || 1,
    times_corrected: s.name === 'ТрансКарго ЕАД' ? 1 : 0,
    last_used: '2026-03-28T14:30:00.000Z',
  }));
}

// ========================
// Audit log entries
// ========================

function buildAuditEntries(invoices) {
  const entries = [];

  for (const inv of invoices) {
    // Upload event for all
    entries.push({
      action: 'upload',
      entity_type: 'invoice',
      entity_id: inv.invoice_id,
      details: JSON.stringify({
        client_eik: CLIENT_EIK,
        filename: inv.filename,
        supplier_name: inv.supplier_name,
        invoice_number: inv.invoice_number,
      }),
      date: inv.invoice_date,
    });

    // Process event
    if (inv.workflow_status !== 'pending_review') {
      entries.push({
        action: 'process',
        entity_type: 'invoice',
        entity_id: inv.invoice_id,
        details: JSON.stringify({
          client_eik: CLIENT_EIK,
          supplier_name: inv.supplier_name,
          total_amount: inv.total_amount,
          ai_provider: 'anthropic',
          processing_time: 1200 + Math.floor(Math.random() * 3000),
        }),
        date: inv.invoice_date,
      });
    }

    // Approve event
    if (inv.status === 'approved' || inv.status === 'corrected') {
      entries.push({
        action: inv.status === 'corrected' ? 'correct' : 'approve',
        entity_type: 'invoice',
        entity_id: inv.invoice_id,
        details: JSON.stringify({
          client_eik: CLIENT_EIK,
          supplier_name: inv.supplier_name,
          invoice_number: inv.invoice_number,
          total_amount: inv.total_amount,
          user_email: 'demo@example.com',
        }),
        date: inv.invoice_date,
      });
    }

    // Export event
    if (inv.workflow_status === 'exported') {
      entries.push({
        action: 'export',
        entity_type: 'invoice',
        entity_id: inv.invoice_id,
        details: JSON.stringify({
          client_eik: CLIENT_EIK,
          format: 'csv',
          supplier_name: inv.supplier_name,
          invoice_number: inv.invoice_number,
        }),
        date: inv.invoice_date,
      });
    }
  }

  return entries;
}

// ========================
// Workflow transitions
// ========================

function buildWorkflowTransitions(invoices) {
  const transitions = [];

  for (const inv of invoices) {
    // All invoices: uploaded -> processed
    if (inv.workflow_status !== 'pending_review') {
      transitions.push({ invoice_id: inv.invoice_id, from: null, to: 'uploaded' });
      transitions.push({ invoice_id: inv.invoice_id, from: 'uploaded', to: 'processed' });
    }

    // Approved / corrected / exported: processed -> approved
    if (inv.status === 'approved' || inv.status === 'corrected') {
      transitions.push({ invoice_id: inv.invoice_id, from: 'processed', to: 'approved' });
    }

    // Corrected: approved -> corrected path
    if (inv.status === 'corrected') {
      transitions.push({ invoice_id: inv.invoice_id, from: 'approved', to: 'approved' });
    }

    // Exported
    if (inv.workflow_status === 'exported') {
      transitions.push({ invoice_id: inv.invoice_id, from: 'approved', to: 'exported' });
    }

    // Pending review: uploaded -> pending_review
    if (inv.workflow_status === 'pending_review') {
      transitions.push({ invoice_id: inv.invoice_id, from: null, to: 'uploaded' });
      transitions.push({ invoice_id: inv.invoice_id, from: 'uploaded', to: 'pending_review' });
    }
  }

  return transitions;
}

// ========================
// Bank matches (for bank reconciliation module)
// ========================

function buildBankMatches(invoices) {
  const matches = [];
  // Pick a few exported/approved invoices to have bank matches
  const exportedInvoices = invoices.filter((i) => i.workflow_status === 'exported');

  exportedInvoices.forEach((inv, idx) => {
    matches.push({
      match_id: `DEMO-BM-${String(idx + 1).padStart(4, '0')}`,
      statement_id: `DEMO-STMT-2026-03`,
      transaction_index: 100 + idx,
      invoice_id: inv.invoice_id,
      invoice_number: inv.invoice_number,
      supplier_name: inv.supplier_name,
      amount: inv.total_amount,
      match_confidence: 'high',
      approved_at: `${inv.invoice_date}T16:00:00.000Z`,
    });
  });

  return matches;
}

// ========================
// Supplier-to-sample-PDF mapping (for copying real PDFs to uploads/)
// ========================
const SUPPLIER_SAMPLE_PDF = {
  'Делта Комерс ЕООД': 'abv-merkuriy.pdf',
  'Меркурий Кеш ЕООД': 'abv-merkuriy.pdf',
  'Нова Телеком АД': 'abv-bgnet.pdf',
  'БГ Нет Телеком ЕАД': 'abv-bgnet.pdf',
  'ВолтПро Енергия ЕАД': 'abv-voltpro.pdf',
  'Офис Партнър ООД': 'abv-office.pdf',
  'ТрансКарго ЕАД': 'abv-rent.pdf',
  'ТехноЛогик ЕООД': 'pri-merkuriy.pdf',
  'Имоти Сити ЕООД': 'abv-rent.pdf',
  'ДатаХост Онлайн ГмбХ': 'abv-eu-supplier.pdf',
};

function copyDemoPDFs(invoices) {
  // Ensure uploads/ directory exists
  if (!fs.existsSync(UPLOADS_DIR)) {
    fs.mkdirSync(UPLOADS_DIR, { recursive: true });
  }

  let copied = 0;
  for (const inv of invoices) {
    const samplePdf = SUPPLIER_SAMPLE_PDF[inv.supplier_name];
    if (!samplePdf) continue;

    const srcPath = path.join(SAMPLE_DIR, samplePdf);
    const destPath = path.join(UPLOADS_DIR, inv.filename);

    if (!fs.existsSync(srcPath)) {
      console.error(`  [WARN] Примерен PDF не е намерен: ${srcPath}`);
      continue;
    }

    fs.copyFileSync(srcPath, destPath);
    copied++;
  }

  return copied;
}

// ========================
// Main seed function
// ========================

async function seed() {
  console.log('╔══════════════════════════════════════════════════════════════╗');
  console.log('║  AutomatON Argus — Demo Data Seeder for Demo Accounting Ltd           ║');
  console.log('╚══════════════════════════════════════════════════════════════╝');
  console.log();

  // Initialize DB (runs migrations, seeds default clients/users if needed)
  db.initDB();
  const d = db.getDB();

  // --- Idempotency check ---
  const existingDemo = d.prepare(
    "SELECT COUNT(*) as count FROM invoices WHERE invoice_id LIKE 'DEMO-%'"
  ).get().count;

  if (existingDemo > 0) {
    console.log(`[!] Намерени ${existingDemo} демо фактури в базата данни.`);
    console.log('[!] Изтриване на старите демо данни преди повторно зареждане...');
    console.log();

    // Clean up old demo data in correct order (foreign keys)
    d.prepare("DELETE FROM journal_lines WHERE invoice_id LIKE 'DEMO-%'").run();
    d.prepare("DELETE FROM workflow_transitions WHERE invoice_id LIKE 'DEMO-%'").run();
    d.prepare("DELETE FROM bank_matches WHERE match_id LIKE 'DEMO-%'").run();
    d.prepare("DELETE FROM pending_invoices WHERE id LIKE 'DEMO-%'").run();
    d.prepare("DELETE FROM audit_log WHERE entity_id LIKE 'DEMO-%'").run();
    d.prepare("DELETE FROM memory_patterns WHERE memory_key LIKE ?").run(`${CLIENT_EIK}_%`);
    d.prepare("DELETE FROM invoices WHERE invoice_id LIKE 'DEMO-%'").run();

    console.log('[OK] Старите демо данни са изтрити.');
    console.log();
  }

  // --- Build all data ---
  const invoices = buildInvoices();
  const pendingInvoices = buildPendingInvoices(invoices);
  const journalLines = buildJournalEntries(invoices);
  const memoryPatterns = buildMemoryPatterns(invoices);
  const auditEntries = buildAuditEntries(invoices);
  const workflowTransitions = buildWorkflowTransitions(invoices);
  const bankMatches = buildBankMatches(invoices);

  // --- Insert invoices ---
  console.log(`[1/8] Добавяне на ${invoices.length} фактури...`);
  for (const inv of invoices) {
    db.insertInvoice(inv);
  }
  const byStatus = {};
  for (const inv of invoices) {
    const key = inv.workflow_status;
    byStatus[key] = (byStatus[key] || 0) + 1;
  }
  for (const [status, count] of Object.entries(byStatus)) {
    console.log(`       ${status}: ${count}`);
  }

  // --- Insert pending invoices (review queue) ---
  console.log(`[2/8] Добавяне на ${pendingInvoices.length} чакащи фактури в опашката за преглед...`);
  for (const p of pendingInvoices) {
    db.savePendingInvoice(p.id, p);
  }

  // --- Insert journal entries (balanced, per-entry) ---
  console.log(`[3/8] Добавяне на ${journalLines.length} счетоводни записи...`);
  // Group journal lines by entry_id to insert balanced entries
  const linesByEntry = {};
  for (const line of journalLines) {
    if (!linesByEntry[line.entry_id]) linesByEntry[line.entry_id] = [];
    linesByEntry[line.entry_id].push(line);
  }
  for (const [entryId, lines] of Object.entries(linesByEntry)) {
    try {
      db.insertJournalEntry(lines);
    } catch (e) {
      console.error(`  [WARN] Грешка при запис на ${entryId}: ${e.message}`);
    }
  }

  // --- Insert memory patterns ---
  console.log(`[4/8] Добавяне на ${memoryPatterns.length} AI модела на паметта...`);
  for (const pattern of memoryPatterns) {
    db.upsertMemoryPattern(pattern.memory_key, pattern);
  }

  // --- Insert audit log entries ---
  console.log(`[5/8] Добавяне на ${auditEntries.length} записи в одитния дневник...`);
  for (const entry of auditEntries) {
    db.logAudit(entry.action, entry.entity_type, entry.entity_id, entry.details);
  }

  // --- Insert workflow transitions ---
  console.log(`[6/8] Добавяне на ${workflowTransitions.length} преходи на работния процес...`);
  for (const t of workflowTransitions) {
    db.logWorkflowTransition(t.invoice_id, t.from, t.to, 'demo@example.com');
  }

  // --- Insert bank matches ---
  console.log(`[7/8] Добавяне на ${bankMatches.length} банкови съпоставки...`);
  for (const match of bankMatches) {
    try {
      db.insertMatch(match);
    } catch (e) {
      console.error(`  [WARN] Грешка при банково съпоставяне: ${e.message}`);
    }
  }

  // --- Copy sample PDFs to uploads/ so document viewer works ---
  console.log(`[8/8] Копиране на примерни PDF файлове в uploads/...`);
  const copiedCount = copyDemoPDFs(invoices);
  console.log(`       Копирани: ${copiedCount} PDF файла`);

  // --- Summary ---
  console.log();
  console.log('╔══════════════════════════════════════════════════════════════╗');
  console.log('║  Демо данните са заредени успешно!                          ║');
  console.log('╠══════════════════════════════════════════════════════════════╣');
  console.log(`║  Фактури:                ${String(invoices.length).padStart(3)}                                ║`);
  console.log(`║  ├── За преглед:         ${String(byStatus['pending_review'] || 0).padStart(3)}                                ║`);
  console.log(`║  ├── Одобрени:           ${String(byStatus['approved'] || 0).padStart(3)}                                ║`);
  console.log(`║  ├── Експортирани:       ${String(byStatus['exported'] || 0).padStart(3)}                                ║`);
  console.log(`║  └── Коригирани:         ${String(invoices.filter(i => i.status === 'corrected').length).padStart(3)}                                ║`);
  console.log(`║  Чакащи в опашка:        ${String(pendingInvoices.length).padStart(3)}                                ║`);
  console.log(`║  Счетоводни записи:      ${String(journalLines.length).padStart(3)}                                ║`);
  console.log(`║  AI модели:              ${String(memoryPatterns.length).padStart(3)}                                ║`);
  console.log(`║  Одитен дневник:         ${String(auditEntries.length).padStart(3)}                                ║`);
  console.log(`║  Работни преходи:        ${String(workflowTransitions.length).padStart(3)}                                ║`);
  console.log(`║  Банкови съпоставки:     ${String(bankMatches.length).padStart(3)}                                ║`);
  console.log('╠══════════════════════════════════════════════════════════════╣');
  console.log('║  Клиент: АБВ Трейд ЕООД (ЕИК 204567893)                   ║');
  console.log('║  Период: Март 2026                                         ║');
  console.log('╚══════════════════════════════════════════════════════════════╝');
  console.log();
  console.log('Стартирайте сървъра с: npm start');
  console.log('Изберете клиент "АБВ Трейд ЕООД" от падащото меню.');

  process.exit(0);
}

seed().catch((err) => {
  console.error('[FATAL] Грешка при зареждане на демо данни:', err);
  process.exit(1);
});
