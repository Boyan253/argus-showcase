// db.js — SQLite database layer for AutomatON Invoice Platform
// Replaces all JSON file storage (memory.json, history.json, matches.json, classifications.json, users.json)
// smetkoplan.json stays as static JSON — not migrated here.

const Database = require('better-sqlite3');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');

const DB_PATH = process.env.DB_PATH || path.join(__dirname, 'data', 'automaton.db');

// ========================
// Secret Encryption (IMAP passwords)
// ========================
const ENCRYPTION_KEY = (() => {
  if (process.env.JWT_SECRET) return process.env.JWT_SECRET;
  if (process.env.NODE_ENV === 'production') {
    throw new Error('JWT_SECRET must be set in production for encryption');
  }
  // Stable dev fallback — must persist across restarts or encrypted DB data becomes unreadable
  if (process.env.NODE_ENV !== 'test') {
    console.warn('[SECURITY WARNING] Using default dev encryption key. Set JWT_SECRET env var for production.');
  }
  return 'automaton-dev-encryption-key-2026';
})();
const ALGORITHM = 'aes-256-cbc';

function encryptSecret(text) {
  if (!text) return text;
  const salt = crypto.randomBytes(16);
  const key = crypto.scryptSync(ENCRYPTION_KEY, salt, 32);
  const iv = crypto.randomBytes(16);
  const cipher = crypto.createCipheriv(ALGORITHM, key, iv);
  let encrypted = cipher.update(text, 'utf8', 'hex');
  encrypted += cipher.final('hex');
  return salt.toString('hex') + ':' + iv.toString('hex') + ':' + encrypted;
}

function decryptSecret(encrypted) {
  if (!encrypted) return encrypted;
  const parts = encrypted.split(':');

  // New 3-part format: salt_hex:iv_hex:encrypted_hex (salt = 16 bytes = 32 hex chars)
  if (parts.length === 3 && /^[0-9a-f]{32}$/i.test(parts[0])) {
    const [saltHex, ivHex, encHex] = parts;
    try {
      const salt = Buffer.from(saltHex, 'hex');
      const key = crypto.scryptSync(ENCRYPTION_KEY, salt, 32);
      const iv = Buffer.from(ivHex, 'hex');
      const decipher = crypto.createDecipheriv(ALGORITHM, key, iv);
      let decrypted = decipher.update(encHex, 'hex', 'utf8');
      decrypted += decipher.final('utf8');
      return decrypted;
    } catch (e) {
      return encrypted; // decryption failed — return raw value (backward compat)
    }
  }

  // Legacy 2-part format: iv_hex:encrypted_hex (static salt)
  if (parts.length === 2 && parts[0].length === 32) {
    const [ivHex, encHex] = parts;
    try {
      const key = crypto.scryptSync(ENCRYPTION_KEY, 'salt', 32);
      const iv = Buffer.from(ivHex, 'hex');
      const decipher = crypto.createDecipheriv(ALGORITHM, key, iv);
      let decrypted = decipher.update(encHex, 'hex', 'utf8');
      decrypted += decipher.final('utf8');
      return decrypted;
    } catch (e) {
      return encrypted; // decryption failed — return raw value (backward compat)
    }
  }

  return encrypted; // not encrypted, return as-is (backward compat)
}

let db = null;

function getDB() {
  if (!db) {
    // Ensure db directory exists (handles both default and custom DB_PATH)
    const dbDir = path.dirname(DB_PATH);
    if (!fs.existsSync(dbDir)) {
      fs.mkdirSync(dbDir, { recursive: true });
    }
    db = new Database(DB_PATH);
    db.pragma('journal_mode = WAL');
    // NOTE: REFERENCES clauses in CREATE TABLE IF NOT EXISTS only apply when tables
    // are first created (fresh DB). For existing databases, SQLite does not support
    // ALTER TABLE ADD CONSTRAINT for foreign keys. This is acceptable — FK enforcement
    // kicks in on new deployments; existing data integrity is handled by application logic.
    db.pragma('foreign_keys = ON');
  }
  return db;
}

function initDB() {
  const d = getDB();

  d.exec(`
    CREATE TABLE IF NOT EXISTS memory_patterns (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      memory_key TEXT UNIQUE NOT NULL,
      buyer_eik TEXT,
      buyer_name TEXT,
      supplier_eik TEXT,
      supplier_name TEXT,
      expense_type TEXT,
      debit_account TEXT,
      debit_name TEXT,
      times_used INTEGER DEFAULT 0,
      times_corrected INTEGER DEFAULT 0,
      last_used TEXT
    );

    CREATE TABLE IF NOT EXISTS invoices (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      invoice_id TEXT UNIQUE NOT NULL,
      client_eik TEXT REFERENCES clients(eik) ON DELETE SET NULL,
      invoice_number TEXT,
      invoice_date TEXT,
      supplier_name TEXT,
      supplier_eik TEXT,
      tax_base REAL,
      vat_amount REAL,
      total_amount REAL,
      debit_account TEXT,
      debit_name TEXT,
      primary_expense_type TEXT,
      status TEXT DEFAULT 'pending',
      extraction_json TEXT,
      kontirovka_json TEXT,
      validation_json TEXT,
      filename TEXT,
      fixture_mode INTEGER DEFAULT 0,
      processed_at TEXT,
      created_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS bank_matches (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      match_id TEXT UNIQUE NOT NULL,
      statement_id TEXT,
      transaction_index INTEGER,
      invoice_id TEXT REFERENCES invoices(invoice_id) ON DELETE SET NULL,
      invoice_number TEXT,
      supplier_name TEXT,
      amount REAL,
      match_confidence TEXT,
      approved_at TEXT
    );

    CREATE TABLE IF NOT EXISTS bank_payments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      match_id TEXT REFERENCES bank_matches(match_id) ON DELETE CASCADE,
      statement_id TEXT,
      transaction_index INTEGER,
      client_eik TEXT REFERENCES clients(eik) ON DELETE SET NULL,
      invoice_id TEXT REFERENCES invoices(invoice_id) ON DELETE SET NULL,
      invoice_number TEXT,
      supplier_name TEXT,
      supplier_eik TEXT,
      amount REAL,
      debit_account TEXT,
      debit_name TEXT,
      debit_partner TEXT,
      credit_account TEXT,
      credit_name TEXT,
      status TEXT,
      processed_at TEXT
    );

    CREATE TABLE IF NOT EXISTS classifications (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      doc_id TEXT UNIQUE NOT NULL,
      filename TEXT,
      document_type TEXT,
      client_eik TEXT,
      client_name TEXT,
      confidence TEXT,
      summary TEXT,
      status TEXT,
      classified_at TEXT
    );

    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      email TEXT UNIQUE NOT NULL,
      password_hash TEXT,
      name TEXT,
      role TEXT,
      created_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS audit_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      action TEXT,
      entity_type TEXT,
      entity_id TEXT,
      details TEXT,
      created_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS supplier_rules (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      client_eik TEXT NOT NULL,
      supplier_eik TEXT,
      supplier_name TEXT,
      rule_type TEXT NOT NULL,
      rule_value TEXT NOT NULL,
      rule_label TEXT,
      created_at TEXT DEFAULT (datetime('now')),
      UNIQUE(client_eik, supplier_eik, rule_type)
    );

    CREATE TABLE IF NOT EXISTS clients (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      eik TEXT UNIQUE NOT NULL,
      city TEXT,
      contact_person TEXT,
      phone TEXT,
      email TEXT,
      archived INTEGER DEFAULT 0,
      default_adapter TEXT,
      notes TEXT,
      created_at TEXT DEFAULT (datetime('now')),
      last_activity TEXT
    );

    CREATE TABLE IF NOT EXISTS workflow_transitions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      invoice_id TEXT NOT NULL REFERENCES invoices(invoice_id) ON DELETE CASCADE,
      from_status TEXT,
      to_status TEXT NOT NULL,
      created_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS pending_invoices (
      id TEXT PRIMARY KEY,
      client_eik TEXT,
      extraction_json TEXT,
      kontirovka_json TEXT,
      field_confidence_json TEXT,
      anomalies_json TEXT,
      workflow_status TEXT DEFAULT 'pending_review',
      document_path TEXT,
      original_filename TEXT,
      validation_json TEXT,
      trust_json TEXT,
      fixture_mode INTEGER DEFAULT 0,
      processed_at TEXT,
      created_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS protocols (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      protocol_number TEXT UNIQUE NOT NULL,
      date TEXT,
      client_eik TEXT REFERENCES clients(eik) ON DELETE SET NULL,
      supplier_name TEXT,
      supplier_vat TEXT,
      country TEXT,
      tax_base REAL,
      vat_amount REAL,
      total REAL,
      invoice_reference TEXT,
      invoice_id TEXT REFERENCES invoices(invoice_id) ON DELETE SET NULL,
      created_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS email_ingestion_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      client_eik TEXT,
      from_address TEXT,
      subject TEXT,
      received_date TEXT,
      attachment_count INTEGER DEFAULT 0,
      invoices_created TEXT,
      status TEXT DEFAULT 'processed',
      created_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS settings (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      category TEXT NOT NULL,
      setting_key TEXT NOT NULL,
      setting_value TEXT,
      client_eik TEXT,
      user_id INTEGER,
      updated_at TEXT DEFAULT (datetime('now')),
      UNIQUE(category, setting_key, client_eik, user_id)
    );

    CREATE TABLE IF NOT EXISTS netsuite_sync_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      invoice_id TEXT NOT NULL REFERENCES invoices(invoice_id) ON DELETE CASCADE,
      netsuite_id TEXT,
      status TEXT DEFAULT 'pending',
      error TEXT,
      synced_at TEXT,
      created_at TEXT DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_netsuite_sync_invoice ON netsuite_sync_log(invoice_id);
    CREATE INDEX IF NOT EXISTS idx_netsuite_sync_status ON netsuite_sync_log(status);

    CREATE TABLE IF NOT EXISTS journal_lines (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      entry_id TEXT NOT NULL,
      entry_date TEXT NOT NULL,
      account_code TEXT NOT NULL,
      account_name TEXT,
      debit REAL DEFAULT 0,
      credit REAL DEFAULT 0,
      description TEXT,
      client_eik TEXT NOT NULL REFERENCES clients(eik) ON DELETE CASCADE,
      invoice_id TEXT REFERENCES invoices(invoice_id) ON DELETE SET NULL DEFERRABLE INITIALLY DEFERRED,
      document_type TEXT DEFAULT 'invoice',
      document_ref TEXT,
      partner_name TEXT,
      partner_eik TEXT,
      period TEXT,
      user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at TEXT DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_journal_lines_entry ON journal_lines(entry_id);
    CREATE INDEX IF NOT EXISTS idx_journal_lines_account ON journal_lines(account_code, client_eik);
    CREATE INDEX IF NOT EXISTS idx_journal_lines_client ON journal_lines(client_eik, period);
    CREATE INDEX IF NOT EXISTS idx_journal_lines_invoice ON journal_lines(invoice_id);

    CREATE TABLE IF NOT EXISTS accounting_periods (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      client_eik TEXT NOT NULL,
      period TEXT NOT NULL,
      status TEXT DEFAULT 'open',
      closed_at TEXT,
      closed_by INTEGER,
      created_at TEXT DEFAULT (datetime('now')),
      UNIQUE(client_eik, period)
    );
    CREATE INDEX IF NOT EXISTS idx_accounting_periods_client ON accounting_periods(client_eik);

    CREATE TABLE IF NOT EXISTS fixed_assets (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      client_eik TEXT NOT NULL REFERENCES clients(eik) ON DELETE CASCADE,
      asset_code TEXT,
      name TEXT NOT NULL,
      category TEXT NOT NULL,
      account_code TEXT NOT NULL,
      amortization_account TEXT,
      acquisition_date TEXT NOT NULL,
      acquisition_value REAL NOT NULL,
      useful_life_months INTEGER NOT NULL,
      depreciation_method TEXT DEFAULT 'linear',
      monthly_depreciation REAL,
      accumulated_depreciation REAL DEFAULT 0,
      residual_value REAL DEFAULT 0,
      status TEXT DEFAULT 'active',
      disposed_date TEXT,
      invoice_id TEXT REFERENCES invoices(invoice_id) ON DELETE SET NULL,
      notes TEXT,
      created_at TEXT DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_fixed_assets_client ON fixed_assets(client_eik);

    CREATE TABLE IF NOT EXISTS depreciation_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      client_eik TEXT NOT NULL REFERENCES clients(eik) ON DELETE CASCADE,
      asset_id INTEGER NOT NULL REFERENCES fixed_assets(id) ON DELETE CASCADE,
      period TEXT NOT NULL,
      amount REAL NOT NULL,
      entry_id TEXT,
      created_at TEXT DEFAULT (datetime('now')),
      UNIQUE(asset_id, period)
    );
    CREATE INDEX IF NOT EXISTS idx_depreciation_log_client ON depreciation_log(client_eik, period);

    CREATE TABLE IF NOT EXISTS email_accounts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      client_eik TEXT NOT NULL,
      email_address TEXT NOT NULL,
      imap_host TEXT NOT NULL,
      imap_port INTEGER DEFAULT 993,
      imap_user TEXT NOT NULL,
      imap_password TEXT NOT NULL,
      use_tls INTEGER DEFAULT 1,
      folder TEXT DEFAULT 'INBOX',
      poll_interval_minutes INTEGER DEFAULT 15,
      last_poll_at TEXT,
      status TEXT DEFAULT 'active',
      created_at TEXT DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_email_accounts_client ON email_accounts(client_eik);

    -- FIX 3 (Argus): Add missing indexes on tables defined in this block
    CREATE INDEX IF NOT EXISTS idx_invoices_client_eik ON invoices(client_eik);
    CREATE INDEX IF NOT EXISTS idx_invoices_status ON invoices(status);
    CREATE INDEX IF NOT EXISTS idx_invoices_supplier_eik ON invoices(supplier_eik);
    CREATE INDEX IF NOT EXISTS idx_bank_matches_invoice ON bank_matches(invoice_id);
    CREATE INDEX IF NOT EXISTS idx_bank_payments_client ON bank_payments(client_eik);
    CREATE INDEX IF NOT EXISTS idx_bank_payments_invoice ON bank_payments(invoice_id);
    CREATE INDEX IF NOT EXISTS idx_pending_invoices_client ON pending_invoices(client_eik);
    CREATE INDEX IF NOT EXISTS idx_memory_patterns_client ON memory_patterns(memory_key);

    -- FIX: Race condition prevention — UNIQUE constraint on bank_matches to prevent
    -- duplicate match approvals for the same statement+transaction or same invoice
    CREATE UNIQUE INDEX IF NOT EXISTS idx_bank_matches_stmt_tx
      ON bank_matches(statement_id, transaction_index);

    -- FIX: Prevent duplicate protocols for same invoice
    CREATE UNIQUE INDEX IF NOT EXISTS idx_protocols_invoice_id
      ON protocols(invoice_id) WHERE invoice_id IS NOT NULL;

    -- Invoice comments / collaboration
    CREATE TABLE IF NOT EXISTS invoice_comments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      invoice_id TEXT NOT NULL,
      user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
      user_email TEXT,
      content TEXT NOT NULL,
      created_at TEXT DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_comments_invoice ON invoice_comments(invoice_id);

    -- CRM: Client documents
    CREATE TABLE IF NOT EXISTS client_documents (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      client_eik TEXT NOT NULL REFERENCES clients(eik) ON DELETE CASCADE,
      name TEXT NOT NULL,
      type TEXT,
      content_base64 TEXT,
      uploaded_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at TEXT DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_client_documents_eik ON client_documents(client_eik);

    -- CRM: Client communications
    CREATE TABLE IF NOT EXISTS client_communications (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      client_eik TEXT NOT NULL REFERENCES clients(eik) ON DELETE CASCADE,
      type TEXT DEFAULT 'note',
      subject TEXT,
      content TEXT,
      user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at TEXT DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_client_communications_eik ON client_communications(client_eik);

    -- HR: Employees
    CREATE TABLE IF NOT EXISTS employees (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      client_eik TEXT NOT NULL REFERENCES clients(eik) ON DELETE CASCADE,
      name TEXT NOT NULL,
      egn TEXT,
      position TEXT,
      hire_date TEXT,
      contract_type TEXT DEFAULT 'permanent',
      base_salary REAL,
      status TEXT DEFAULT 'active',
      email TEXT,
      phone TEXT,
      address TEXT,
      created_at TEXT DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_employees_client ON employees(client_eik);

    -- HR: Leave requests
    CREATE TABLE IF NOT EXISTS leave_requests (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      employee_id INTEGER NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
      client_eik TEXT NOT NULL REFERENCES clients(eik) ON DELETE CASCADE,
      type TEXT DEFAULT 'paid',
      start_date TEXT,
      end_date TEXT,
      days INTEGER,
      status TEXT DEFAULT 'pending',
      approved_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      notes TEXT,
      created_at TEXT DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_leave_requests_employee ON leave_requests(employee_id);
    CREATE INDEX IF NOT EXISTS idx_leave_requests_client ON leave_requests(client_eik);

    -- Tasks / Calendar
    CREATE TABLE IF NOT EXISTS tasks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      client_eik TEXT REFERENCES clients(eik) ON DELETE SET NULL,
      title TEXT NOT NULL,
      description TEXT,
      due_date TEXT,
      assigned_to INTEGER REFERENCES users(id) ON DELETE SET NULL,
      status TEXT DEFAULT 'pending',
      priority TEXT DEFAULT 'medium',
      recurring TEXT,
      completed_at TEXT,
      created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at TEXT DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_tasks_client ON tasks(client_eik);
    CREATE INDEX IF NOT EXISTS idx_tasks_assigned ON tasks(assigned_to);
    CREATE INDEX IF NOT EXISTS idx_tasks_due ON tasks(due_date);
    CREATE INDEX IF NOT EXISTS idx_tasks_status ON tasks(status);

    -- Open Banking (PSD2 stub)
    CREATE TABLE IF NOT EXISTS bank_connections (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      client_eik TEXT NOT NULL REFERENCES clients(eik) ON DELETE CASCADE,
      bank_name TEXT NOT NULL,
      bank_bic TEXT,
      iban TEXT,
      provider TEXT DEFAULT 'manual',
      api_key_encrypted TEXT,
      status TEXT DEFAULT 'pending',
      last_sync TEXT,
      created_at TEXT DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_bank_connections_client ON bank_connections(client_eik);

    -- НАП E-Filing (stub)
    CREATE TABLE IF NOT EXISTS nap_filings (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      client_eik TEXT NOT NULL REFERENCES clients(eik) ON DELETE CASCADE,
      filing_type TEXT NOT NULL,
      period TEXT,
      year INTEGER,
      status TEXT DEFAULT 'draft',
      submission_id TEXT,
      submitted_at TEXT,
      response_data TEXT,
      created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at TEXT DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_nap_filings_client ON nap_filings(client_eik);
    CREATE INDEX IF NOT EXISTS idx_nap_filings_type ON nap_filings(filing_type);

    -- Messaging log (Viber/WhatsApp document ingestion)
    CREATE TABLE IF NOT EXISTS messaging_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      platform TEXT NOT NULL,
      sender TEXT,
      message_type TEXT,
      client_eik TEXT,
      invoice_id TEXT,
      status TEXT DEFAULT 'received',
      error_message TEXT,
      created_at TEXT DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_messaging_log_platform ON messaging_log(platform);
    CREATE INDEX IF NOT EXISTS idx_messaging_log_client ON messaging_log(client_eik);

    -- Report schedules (scheduled/email reports)
    CREATE TABLE IF NOT EXISTS report_schedules (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      client_eik TEXT NOT NULL REFERENCES clients(eik) ON DELETE CASCADE,
      report_type TEXT NOT NULL,
      frequency TEXT DEFAULT 'monthly',
      recipients TEXT,
      format TEXT DEFAULT 'excel',
      enabled INTEGER DEFAULT 1,
      last_sent TEXT,
      next_run TEXT,
      created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at TEXT DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_report_schedules_client ON report_schedules(client_eik);
    CREATE INDEX IF NOT EXISTS idx_report_schedules_next ON report_schedules(next_run);

    -- Schema version tracking for lightweight migration management
    CREATE TABLE IF NOT EXISTS schema_versions (
      version INTEGER PRIMARY KEY,
      description TEXT,
      applied_at TEXT DEFAULT (datetime('now'))
    );
  `);

  // --- Schema version helper: check if a migration version has been applied ---
  const _hasSchemaVersion = (version) => {
    return d.prepare('SELECT 1 FROM schema_versions WHERE version = ?').get(version) != null;
  };
  const _recordSchemaVersion = (version, description) => {
    d.prepare('INSERT OR IGNORE INTO schema_versions (version, description) VALUES (?, ?)').run(version, description);
  };

  const settingsRowCount = d.prepare('SELECT COUNT(*) as count FROM settings').get().count;
  const distinctSettingsRowCount = d.prepare(`
    SELECT COUNT(*) as count
    FROM (
      SELECT 1
      FROM settings
      GROUP BY
        category,
        setting_key,
        COALESCE(client_eik, '__GLOBAL__'),
        COALESCE(user_id, -1)
    )
  `).get().count;
  if (settingsRowCount > distinctSettingsRowCount) {
    d.exec(`
      DELETE FROM settings
      WHERE id NOT IN (
        SELECT MAX(id)
        FROM settings
        GROUP BY
          category,
          setting_key,
          COALESCE(client_eik, '__GLOBAL__'),
          COALESCE(user_id, -1)
      )
    `);
    console.log(`[db] Deduplicated ${settingsRowCount - distinctSettingsRowCount} duplicate settings rows`);
  }

  d.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_settings_scope_unique
    ON settings (
      category,
      setting_key,
      COALESCE(client_eik, '__GLOBAL__'),
      COALESCE(user_id, -1)
    )
  `);

  // --- Migration v1: add workflow_status column to invoices if missing ---
  const colCheck = d.prepare("PRAGMA table_info(invoices)").all();
  const hasWorkflowStatus = colCheck.some(c => c.name === 'workflow_status');
  if (!hasWorkflowStatus && !_hasSchemaVersion(1)) {
    d.exec("ALTER TABLE invoices ADD COLUMN workflow_status TEXT DEFAULT 'uploaded'");
    // Back-fill existing rows based on their current status
    d.exec("UPDATE invoices SET workflow_status = 'approved' WHERE status IN ('approved', 'corrected')");
    _recordSchemaVersion(1, 'Add workflow_status column to invoices');
    console.log('[db] Migrated: added workflow_status column to invoices');
  } else if (!_hasSchemaVersion(1)) {
    _recordSchemaVersion(1, 'Add workflow_status column to invoices (already present)');
  }

  // --- Migration v2: add edited_fields_json and notes columns to invoices if missing ---
  const hasEditedFields = colCheck.some(c => c.name === 'edited_fields_json');
  if (!hasEditedFields) {
    d.exec("ALTER TABLE invoices ADD COLUMN edited_fields_json TEXT");
    console.log('[db] Migrated: added edited_fields_json column to invoices');
  }
  const hasNotes = colCheck.some(c => c.name === 'notes');
  if (!hasNotes) {
    d.exec("ALTER TABLE invoices ADD COLUMN notes TEXT");
    console.log('[db] Migrated: added notes column to invoices');
  }
  if (!_hasSchemaVersion(2)) {
    _recordSchemaVersion(2, 'Add edited_fields_json and notes columns to invoices');
  }

  const pendingColCheck = d.prepare("PRAGMA table_info(pending_invoices)").all();
  const hasPendingDuplicates = pendingColCheck.some(c => c.name === 'duplicates_json');
  if (!hasPendingDuplicates) {
    d.exec("ALTER TABLE pending_invoices ADD COLUMN duplicates_json TEXT");
    console.log('[db] Migrated: added duplicates_json column to pending_invoices');
  }

  // --- Migration v3: add ai_provider and ai_model columns to invoices + pending_invoices ---
  const hasAiProvider = colCheck.some(c => c.name === 'ai_provider');
  if (!hasAiProvider) {
    d.exec("ALTER TABLE invoices ADD COLUMN ai_provider TEXT");
    console.log('[db] Migrated: added ai_provider column to invoices');
  }
  const hasAiModel = colCheck.some(c => c.name === 'ai_model');
  if (!hasAiModel) {
    d.exec("ALTER TABLE invoices ADD COLUMN ai_model TEXT");
    console.log('[db] Migrated: added ai_model column to invoices');
  }
  const hasPendingAiProvider = pendingColCheck.some(c => c.name === 'ai_provider');
  if (!hasPendingAiProvider) {
    d.exec("ALTER TABLE pending_invoices ADD COLUMN ai_provider TEXT");
    console.log('[db] Migrated: added ai_provider column to pending_invoices');
  }
  const hasPendingAiModel = pendingColCheck.some(c => c.name === 'ai_model');
  if (!hasPendingAiModel) {
    d.exec("ALTER TABLE pending_invoices ADD COLUMN ai_model TEXT");
    console.log('[db] Migrated: added ai_model column to pending_invoices');
  }
  if (!_hasSchemaVersion(3)) {
    _recordSchemaVersion(3, 'Add ai_provider and ai_model columns to invoices and pending_invoices');
  }

  // Correct the bad initial back-fill from the workflow rollout:
  // older databases could have every approved/corrected invoice marked as exported
  // even though no export transition was ever recorded.
  const incorrectExportedCount = d.prepare(`
    SELECT COUNT(*) as count
    FROM invoices i
    WHERE i.workflow_status = 'exported'
      AND i.status IN ('approved', 'corrected')
      AND NOT EXISTS (
        SELECT 1
        FROM workflow_transitions wt
        WHERE wt.invoice_id = i.invoice_id
          AND wt.to_status = 'exported'
      )
  `).get().count;
  if (incorrectExportedCount > 0) {
    d.exec(`
      UPDATE invoices
      SET workflow_status = 'approved'
      WHERE workflow_status = 'exported'
        AND status IN ('approved', 'corrected')
        AND invoice_id NOT IN (
          SELECT invoice_id
          FROM workflow_transitions
          WHERE to_status = 'exported'
        )
    `);
    console.log(`[db] Corrected ${incorrectExportedCount} invoice workflow statuses`);
  }

  // --- Migration: add archived, default_adapter, notes columns to clients if missing ---
  const clientColCheck = d.prepare("PRAGMA table_info(clients)").all();
  const hasArchived = clientColCheck.some(c => c.name === 'archived');
  if (!hasArchived) {
    d.exec("ALTER TABLE clients ADD COLUMN archived INTEGER DEFAULT 0");
    console.log('[db] Migrated: added archived column to clients');
  }
  const hasDefaultAdapter = clientColCheck.some(c => c.name === 'default_adapter');
  if (!hasDefaultAdapter) {
    d.exec("ALTER TABLE clients ADD COLUMN default_adapter TEXT");
    console.log('[db] Migrated: added default_adapter column to clients');
  }
  const hasClientNotes = clientColCheck.some(c => c.name === 'notes');
  if (!hasClientNotes) {
    d.exec("ALTER TABLE clients ADD COLUMN notes TEXT");
    console.log('[db] Migrated: added notes column to clients');
  }

  // --- Migration: CRM dossier columns on clients ---
  const hasAddress = clientColCheck.some(c => c.name === 'address');
  if (!hasAddress) {
    d.exec("ALTER TABLE clients ADD COLUMN address TEXT");
    console.log('[db] Migrated: added address column to clients');
  }
  const hasContractStart = clientColCheck.some(c => c.name === 'contract_start');
  if (!hasContractStart) {
    d.exec("ALTER TABLE clients ADD COLUMN contract_start TEXT");
    console.log('[db] Migrated: added contract_start column to clients');
  }
  const hasContractEnd = clientColCheck.some(c => c.name === 'contract_end');
  if (!hasContractEnd) {
    d.exec("ALTER TABLE clients ADD COLUMN contract_end TEXT");
    console.log('[db] Migrated: added contract_end column to clients');
  }
  const hasMonthlyFee = clientColCheck.some(c => c.name === 'monthly_fee');
  if (!hasMonthlyFee) {
    d.exec("ALTER TABLE clients ADD COLUMN monthly_fee REAL");
    console.log('[db] Migrated: added monthly_fee column to clients');
  }
  const hasTags = clientColCheck.some(c => c.name === 'tags');
  if (!hasTags) {
    d.exec("ALTER TABLE clients ADD COLUMN tags TEXT");
    console.log('[db] Migrated: added tags column to clients');
  }
  const hasClientStatus = clientColCheck.some(c => c.name === 'client_status');
  if (!hasClientStatus) {
    d.exec("ALTER TABLE clients ADD COLUMN client_status TEXT DEFAULT 'active'");
    console.log('[db] Migrated: added client_status column to clients');
  }

  // --- Migration: add acted_by column to workflow_transitions if missing ---
  const wtColCheck = d.prepare("PRAGMA table_info(workflow_transitions)").all();
  const hasActedBy = wtColCheck.some(c => c.name === 'acted_by');
  if (!hasActedBy) {
    d.exec("ALTER TABLE workflow_transitions ADD COLUMN acted_by TEXT");
    console.log('[db] Migrated: added acted_by column to workflow_transitions');
  }

  // --- Migration: add is_active, last_login_at columns to users if missing ---
  const userColCheck = d.prepare("PRAGMA table_info(users)").all();
  const hasIsActive = userColCheck.some(c => c.name === 'is_active');
  if (!hasIsActive) {
    d.exec("ALTER TABLE users ADD COLUMN is_active INTEGER DEFAULT 1");
    console.log('[db] Migrated: added is_active column to users');
  }
  const hasLastLogin = userColCheck.some(c => c.name === 'last_login_at');
  if (!hasLastLogin) {
    d.exec("ALTER TABLE users ADD COLUMN last_login_at TEXT");
    console.log('[db] Migrated: added last_login_at column to users');
  }

  // --- Migration: create user_client_access table ---
  d.exec(`
    CREATE TABLE IF NOT EXISTS user_client_access (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      client_eik TEXT NOT NULL REFERENCES clients(eik) ON DELETE CASCADE,
      created_at TEXT DEFAULT (datetime('now')),
      UNIQUE(user_id, client_eik)
    );
    CREATE INDEX IF NOT EXISTS idx_user_client_access_user ON user_client_access(user_id);
    CREATE INDEX IF NOT EXISTS idx_user_client_access_eik ON user_client_access(client_eik);
  `);

  // --- Migration: normalize any role that isn't 'admin' to 'user' ---
  d.exec("UPDATE users SET role = 'user' WHERE role IS NULL OR (role != 'admin' AND role != 'user')");

  // --- Migration: add user_id and user_email columns to audit_log + index ---
  const auditColCheck = d.prepare("PRAGMA table_info(audit_log)").all();
  const hasAuditUserId = auditColCheck.some(c => c.name === 'user_id');
  if (!hasAuditUserId) {
    d.exec("ALTER TABLE audit_log ADD COLUMN user_id INTEGER");
    console.log('[db] Migrated: added user_id column to audit_log');
  }
  const hasAuditUserEmail = auditColCheck.some(c => c.name === 'user_email');
  if (!hasAuditUserEmail) {
    d.exec("ALTER TABLE audit_log ADD COLUMN user_email TEXT");
    console.log('[db] Migrated: added user_email column to audit_log');
  }
  d.exec("CREATE INDEX IF NOT EXISTS idx_audit_log_user_id ON audit_log(user_id)");
  d.exec("CREATE INDEX IF NOT EXISTS idx_audit_log_user_email ON audit_log(user_email)");

  // --- Migration: create chat_messages table ---
  d.exec(`
    CREATE TABLE IF NOT EXISTS chat_messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      client_eik TEXT NOT NULL REFERENCES clients(eik) ON DELETE CASCADE,
      role TEXT NOT NULL,
      content TEXT NOT NULL,
      created_at TEXT DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_chat_messages_session ON chat_messages(session_id);
    CREATE INDEX IF NOT EXISTS idx_chat_messages_user ON chat_messages(user_id, client_eik);
    CREATE INDEX IF NOT EXISTS idx_chat_messages_user_client_session ON chat_messages(user_id, client_eik, session_id);
  `);

  // --- Migration: add metadata column to chat_messages (FIX 4) ---
  const chatCols = d.prepare("PRAGMA table_info(chat_messages)").all();
  const hasMetadata = chatCols.some(c => c.name === 'metadata');
  if (!hasMetadata) {
    d.exec("ALTER TABLE chat_messages ADD COLUMN metadata TEXT");
    console.log('[db] Migrated: added metadata column to chat_messages');
  }

  // --- Create journal_entries table for manual journal entries and opening balances ---
  d.exec(`
    CREATE TABLE IF NOT EXISTS journal_entries (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      entry_id TEXT UNIQUE NOT NULL,
      client_eik TEXT NOT NULL REFERENCES clients(eik) ON DELETE CASCADE,
      entry_date TEXT,
      description TEXT,
      document_type TEXT DEFAULT 'manual',
      period TEXT,
      lines_json TEXT,
      total_debit REAL DEFAULT 0,
      total_credit REAL DEFAULT 0,
      created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at TEXT DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_journal_entries_client ON journal_entries(client_eik);
    CREATE INDEX IF NOT EXISTS idx_journal_entries_type ON journal_entries(document_type);
    CREATE INDEX IF NOT EXISTS idx_journal_entries_period ON journal_entries(client_eik, period);
  `);

  // --- Migration: add document_path and document_mime columns to invoices ---
  const hasDocumentPath = colCheck.some(c => c.name === 'document_path');
  if (!hasDocumentPath) {
    d.exec("ALTER TABLE invoices ADD COLUMN document_path TEXT");
    console.log('[db] Migrated: added document_path column to invoices');
  }
  const hasDocumentMime = colCheck.some(c => c.name === 'document_mime');
  if (!hasDocumentMime) {
    d.exec("ALTER TABLE invoices ADD COLUMN document_mime TEXT");
    console.log('[db] Migrated: added document_mime column to invoices');
  }

  // --- Migration v4: add direction column to invoices (purchase vs sale) ---
  const hasDirection = colCheck.some(c => c.name === 'direction');
  if (!hasDirection) {
    d.exec("ALTER TABLE invoices ADD COLUMN direction TEXT DEFAULT 'purchase'");
    d.exec("UPDATE invoices SET direction = 'purchase' WHERE direction IS NULL");
    console.log('[db] Migrated: added direction column to invoices');
  }

  // --- Migration: add direction column to pending_invoices ---
  const hasPendingDirection = pendingColCheck.some(c => c.name === 'direction');
  if (!hasPendingDirection) {
    d.exec("ALTER TABLE pending_invoices ADD COLUMN direction TEXT DEFAULT 'purchase'");
    console.log('[db] Migrated: added direction column to pending_invoices');
  }
  if (!_hasSchemaVersion(4)) {
    _recordSchemaVersion(4, 'Add direction column to invoices and pending_invoices');
  }

  // --- Migration: add journal_status column to invoices (tracks journal write outcome) ---
  const hasJournalStatus = colCheck.some(c => c.name === 'journal_status');
  if (!hasJournalStatus) {
    d.exec("ALTER TABLE invoices ADD COLUMN journal_status TEXT DEFAULT 'ok'");
    console.log('[db] Migrated: added journal_status column to invoices');
  }

  const hasCurrencyCol = d.prepare("PRAGMA table_info(invoices)").all().some(c => c.name === 'currency');
  if (!hasCurrencyCol) {
    d.exec("ALTER TABLE invoices ADD COLUMN currency TEXT DEFAULT 'BGN'");
    console.log('[db] Migrated: added currency column to invoices');
  }

  // FIX 3 (Argus): Add indexes on migration-added columns (after all ALTERs have run)
  d.exec(`
    CREATE INDEX IF NOT EXISTS idx_invoices_workflow_status ON invoices(workflow_status);
    CREATE INDEX IF NOT EXISTS idx_invoices_direction ON invoices(client_eik, direction);
  `);

  // --- Migration: add tax depreciation columns to fixed_assets ---
  const faColCheck = d.prepare("PRAGMA table_info(fixed_assets)").all();
  const hasTaxDepreciationRate = faColCheck.some(c => c.name === 'tax_depreciation_rate');
  if (!hasTaxDepreciationRate) {
    d.exec("ALTER TABLE fixed_assets ADD COLUMN tax_depreciation_rate REAL");
    console.log('[db] Migrated: added tax_depreciation_rate column to fixed_assets');
  }
  const hasTaxAccumDepr = faColCheck.some(c => c.name === 'tax_accumulated_depreciation');
  if (!hasTaxAccumDepr) {
    d.exec("ALTER TABLE fixed_assets ADD COLUMN tax_accumulated_depreciation REAL DEFAULT 0");
    console.log('[db] Migrated: added tax_accumulated_depreciation column to fixed_assets');
  }

  // --- Migration: add tax_amount column to depreciation_log ---
  const dlColCheck = d.prepare("PRAGMA table_info(depreciation_log)").all();
  const hasTaxAmount = dlColCheck.some(c => c.name === 'tax_amount');
  if (!hasTaxAmount) {
    d.exec("ALTER TABLE depreciation_log ADD COLUMN tax_amount REAL");
    console.log('[db] Migrated: added tax_amount column to depreciation_log');
  }

  // --- Migration v5: add TOTP columns to users ---
  const userColCheckTotp = d.prepare("PRAGMA table_info(users)").all();
  const hasTotpSecret = userColCheckTotp.some(c => c.name === 'totp_secret');
  if (!hasTotpSecret) {
    d.exec("ALTER TABLE users ADD COLUMN totp_secret TEXT");
    console.log('[db] Migrated: added totp_secret column to users');
  }
  const hasTotpEnabled = userColCheckTotp.some(c => c.name === 'totp_enabled');
  if (!hasTotpEnabled) {
    d.exec("ALTER TABLE users ADD COLUMN totp_enabled INTEGER DEFAULT 0");
    console.log('[db] Migrated: added totp_enabled column to users');
  }
  if (!_hasSchemaVersion(5)) {
    _recordSchemaVersion(5, 'Add TOTP columns to users');
  }

  // --- Migration v6: add requisition_id to bank_connections and prepared_at to nap_filings ---
  const bankConnColCheck = d.prepare("PRAGMA table_info(bank_connections)").all();
  const hasRequisitionId = bankConnColCheck.some(c => c.name === 'requisition_id');
  if (!hasRequisitionId) {
    d.exec("ALTER TABLE bank_connections ADD COLUMN requisition_id TEXT");
    console.log('[db] Migrated: added requisition_id column to bank_connections');
  }
  const napFilingsColCheck = d.prepare("PRAGMA table_info(nap_filings)").all();
  const hasPreparedAt = napFilingsColCheck.some(c => c.name === 'prepared_at');
  if (!hasPreparedAt) {
    d.exec("ALTER TABLE nap_filings ADD COLUMN prepared_at TEXT");
    console.log('[db] Migrated: added prepared_at column to nap_filings');
  }
  if (!_hasSchemaVersion(6)) {
    _recordSchemaVersion(6, 'Add requisition_id to bank_connections, prepared_at to nap_filings');
  }

  // Seed default user if no users exist
  const userCount = d.prepare('SELECT COUNT(*) as count FROM users').get().count;
  if (userCount === 0) {
    const bcrypt = require('bcryptjs');
    const crypto = require('crypto');
    const randomPassword = process.env.DEFAULT_ADMIN_PASS || 'DemoPass2026!';
    d.prepare(`
      INSERT INTO users (email, password_hash, name, role, is_active)
      VALUES (@email, @password_hash, @name, @role, 1)
    `).run({
      email: 'demo@example.com',
      password_hash: bcrypt.hashSync(randomPassword, 10),
      name: 'Demo Accounting Ltd',
      role: 'admin',
    });
    console.log('[db] Seeded default user: demo@example.com');
    if (process.env.NODE_ENV !== 'test') {
      console.warn('╔══════════════════════════════════════════════════════════════╗');
      console.warn('║  [SECURITY] DEFAULT ADMIN PASSWORD (one-time display)       ║');
      console.warn('║  Email:    demo@example.com                               ║');
      console.warn('║  Password: ' + randomPassword.padEnd(48) + '║');
      console.warn('║                                                              ║');
      console.warn('║  CHANGE THIS PASSWORD IMMEDIATELY via Settings > User.       ║');
      console.warn('║  This password will NOT be shown again.                      ║');
      console.warn('╚══════════════════════════════════════════════════════════════╝');
    }
  }

  // Seed default clients if no clients exist
  const clientCount = d.prepare('SELECT COUNT(*) as count FROM clients').get().count;
  if (clientCount === 0) {
    // Клиенти на счетоводната фирма (фирми на които Demo Accounting Ltd води счетоводство)
    // НЕ доставчици — те идват от фактурите
    const defaultClients = [
      { name: 'АБВ Трейд ЕООД', eik: '204567893', city: 'София', contact_person: 'Иван Петров', phone: '0888 123 456', email: 'ivan@abvtrade.bg' },
      { name: 'Хоризонт Инженеринг ООД', eik: '204891234', city: 'Пловдив', contact_person: 'Димитър Колев', phone: '0877 234 567', email: 'office@horizont-eng.bg' },
      { name: 'Прима Консулт ЕООД', eik: '205123678', city: 'София', contact_person: 'Мария Тодорова', phone: '0899 345 678', email: 'maria@primaconsult.bg' },
    ];

    const insertClient = d.prepare(`
      INSERT INTO clients (name, eik, city, contact_person, phone, email, last_activity)
      VALUES (@name, @eik, @city, @contact_person, @phone, @email, @last_activity)
    `);

    for (const client of defaultClients) {
      insertClient.run({
        ...client,
        last_activity: new Date().toISOString(),
      });
    }
    console.log(`[db] Seeded ${defaultClients.length} default clients`);
  }

  // Seed default settings if none exist
  const settingsCount = d.prepare('SELECT COUNT(*) as count FROM settings').get().count;
  if (settingsCount === 0) {
    const defaultSettings = [
      { category: 'company', setting_key: 'name', setting_value: 'Demo Accounting Ltd' },
      { category: 'company', setting_key: 'eik', setting_value: '123456789' },
      { category: 'company', setting_key: 'city', setting_value: 'София' },
      { category: 'company', setting_key: 'email', setting_value: 'info@example.com' },
      { category: 'company', setting_key: 'phone', setting_value: '02 123 4567' },
      { category: 'company', setting_key: 'logo_path', setting_value: '' },
      { category: 'user', setting_key: 'display_name', setting_value: 'Demo Accounting Ltd' },
      { category: 'user', setting_key: 'language', setting_value: 'bg' },
      { category: 'user', setting_key: 'theme', setting_value: 'light' },
      { category: 'user', setting_key: 'default_client', setting_value: '' },
      { category: 'user', setting_key: 'notifications', setting_value: 'true' },
    ];
    const insertSetting = d.prepare(`
      INSERT INTO settings (category, setting_key, setting_value, client_eik, user_id)
      VALUES (@category, @setting_key, @setting_value, NULL, NULL)
    `);
    for (const s of defaultSettings) {
      insertSetting.run(s);
    }
    console.log(`[db] Seeded ${defaultSettings.length} default settings`);
  }

  // --- Create tax_adjustments table for Corporate Income Tax module ---
  d.exec(`
    CREATE TABLE IF NOT EXISTS tax_adjustments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      client_eik TEXT NOT NULL REFERENCES clients(eik) ON DELETE CASCADE,
      year INTEGER NOT NULL,
      type TEXT NOT NULL,
      description TEXT,
      amount REAL,
      created_at TEXT DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_tax_adjustments_client_year ON tax_adjustments(client_eik, year);
  `);

  // --- Create job_queue table for batch invoice processing ---
  d.exec(`
    CREATE TABLE IF NOT EXISTS job_queue (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      type TEXT NOT NULL DEFAULT 'batch_process',
      status TEXT NOT NULL DEFAULT 'pending',
      client_eik TEXT NOT NULL,
      created_by INTEGER,
      total_items INTEGER DEFAULT 0,
      processed_items INTEGER DEFAULT 0,
      successful_items INTEGER DEFAULT 0,
      failed_items INTEGER DEFAULT 0,
      results_json TEXT,
      error TEXT,
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now'))
    );
  `);

  return d;
}

// ========================
// Memory functions
// ========================

function getMemory(clientEik) {
  const d = getDB();
  let rows;
  if (clientEik) {
    rows = d.prepare('SELECT * FROM memory_patterns WHERE memory_key LIKE ? || \'_%\'').all(clientEik);
  } else {
    rows = d.prepare('SELECT * FROM memory_patterns').all();
  }
  const result = {};
  for (const row of rows) {
    result[row.memory_key] = {
      buyer_eik: row.buyer_eik,
      buyer_name: row.buyer_name,
      supplier_eik: row.supplier_eik,
      supplier_name: row.supplier_name,
      expense_type: row.expense_type,
      debit_account: row.debit_account,
      debit_name: row.debit_name,
      times_used: row.times_used,
      times_corrected: row.times_corrected,
      last_used: row.last_used,
    };
  }
  return result;
}

function getMemoryPattern(memoryKey) {
  const d = getDB();
  const row = d.prepare('SELECT * FROM memory_patterns WHERE memory_key = ?').get(memoryKey);
  if (!row) return null;
  return {
    buyer_eik: row.buyer_eik,
    buyer_name: row.buyer_name,
    supplier_eik: row.supplier_eik,
    supplier_name: row.supplier_name,
    expense_type: row.expense_type,
    debit_account: row.debit_account,
    debit_name: row.debit_name,
    times_used: row.times_used,
    times_corrected: row.times_corrected,
    last_used: row.last_used,
  };
}

function upsertMemoryPattern(memoryKey, data) {
  const d = getDB();
  d.prepare(`
    INSERT INTO memory_patterns (memory_key, buyer_eik, buyer_name, supplier_eik, supplier_name, expense_type, debit_account, debit_name, times_used, times_corrected, last_used)
    VALUES (@memory_key, @buyer_eik, @buyer_name, @supplier_eik, @supplier_name, @expense_type, @debit_account, @debit_name, @times_used, @times_corrected, @last_used)
    ON CONFLICT(memory_key) DO UPDATE SET
      buyer_eik = @buyer_eik,
      buyer_name = @buyer_name,
      supplier_eik = @supplier_eik,
      supplier_name = @supplier_name,
      expense_type = @expense_type,
      debit_account = @debit_account,
      debit_name = @debit_name,
      times_used = @times_used,
      times_corrected = @times_corrected,
      last_used = @last_used
  `).run({
    memory_key: memoryKey,
    buyer_eik: data.buyer_eik || null,
    buyer_name: data.buyer_name || null,
    supplier_eik: data.supplier_eik || null,
    supplier_name: data.supplier_name || null,
    expense_type: data.expense_type || null,
    debit_account: data.debit_account || null,
    debit_name: data.debit_name || null,
    times_used: data.times_used || 0,
    times_corrected: data.times_corrected || 0,
    last_used: data.last_used || null,
  });
}

// ========================
// History / Invoices
// ========================

function getHistory(clientEik, direction) {
  const d = getDB();

  // Get invoice entries, optionally filtered by direction (purchase/sale)
  let invoices;
  const dirFilter = direction ? " AND COALESCE(direction, 'purchase') = ?" : '';
  const dirParams = direction ? [direction] : [];
  if (clientEik) {
    invoices = d.prepare(
      'SELECT * FROM invoices WHERE client_eik = ?' + dirFilter + ' ORDER BY processed_at'
    ).all(clientEik, ...dirParams);
  } else {
    invoices = d.prepare(
      'SELECT * FROM invoices WHERE 1=1' + dirFilter + ' ORDER BY processed_at'
    ).all(...dirParams);
  }

  // Get payment entries
  let payments;
  if (clientEik) {
    payments = d.prepare(
      'SELECT * FROM bank_payments WHERE client_eik = ? ORDER BY processed_at'
    ).all(clientEik);
  } else {
    payments = d.prepare(
      'SELECT * FROM bank_payments ORDER BY processed_at'
    ).all();
  }

  // Convert to history format (same shape as old history.json)
  const result = [];

  for (const inv of invoices) {
    result.push({
      type: 'invoice',
      invoice_id: inv.invoice_id,
      client_eik: inv.client_eik,
      invoice_number: inv.invoice_number,
      invoice_date: inv.invoice_date,
      supplier_name: inv.supplier_name,
      supplier_eik: inv.supplier_eik,
      tax_base: inv.tax_base,
      vat_amount: inv.vat_amount,
      debit_account: inv.debit_account,
      debit_name: inv.debit_name,
      total_amount: inv.total_amount,
      status: inv.status,
      journal_status: inv.journal_status || null,
      workflow_status: inv.workflow_status || 'approved',
      direction: inv.direction || 'purchase',
      currency: inv.currency || 'BGN',
      processed_at: inv.processed_at,
      extraction_json: inv.extraction_json || null,
      kontirovka_json: inv.kontirovka_json || null,
      document_type: inv.document_type || null,
    });
  }

  for (const pay of payments) {
    result.push({
      type: 'payment',
      match_id: pay.match_id,
      statement_id: pay.statement_id,
      transaction_index: pay.transaction_index,
      client_eik: pay.client_eik,
      invoice_id: pay.invoice_id,
      invoice_number: pay.invoice_number,
      supplier_name: pay.supplier_name,
      supplier_eik: pay.supplier_eik,
      amount: pay.amount,
      debit_account: pay.debit_account,
      debit_name: pay.debit_name,
      debit_partner: pay.debit_partner,
      credit_account: pay.credit_account,
      credit_name: pay.credit_name,
      status: pay.status,
      processed_at: pay.processed_at,
    });
  }

  return result;
}

function getSalesHistory(clientEik) {
  return getHistory(clientEik, 'sale');
}

function insertInvoice(row) {
  const d = getDB();
  d.prepare(`
    INSERT INTO invoices (invoice_id, client_eik, invoice_number, invoice_date, supplier_name, supplier_eik, tax_base, vat_amount, total_amount, debit_account, debit_name, primary_expense_type, status, extraction_json, kontirovka_json, validation_json, filename, fixture_mode, processed_at, workflow_status, edited_fields_json, notes, ai_provider, ai_model, document_path, document_mime, direction, journal_status, currency)
    VALUES (@invoice_id, @client_eik, @invoice_number, @invoice_date, @supplier_name, @supplier_eik, @tax_base, @vat_amount, @total_amount, @debit_account, @debit_name, @primary_expense_type, @status, @extraction_json, @kontirovka_json, @validation_json, @filename, @fixture_mode, @processed_at, @workflow_status, @edited_fields_json, @notes, @ai_provider, @ai_model, @document_path, @document_mime, @direction, @journal_status, @currency)
    ON CONFLICT(invoice_id) DO UPDATE SET
      client_eik = @client_eik,
      invoice_number = @invoice_number,
      invoice_date = @invoice_date,
      supplier_name = @supplier_name,
      supplier_eik = @supplier_eik,
      tax_base = @tax_base,
      vat_amount = @vat_amount,
      total_amount = @total_amount,
      debit_account = @debit_account,
      debit_name = @debit_name,
      primary_expense_type = @primary_expense_type,
      status = @status,
      extraction_json = @extraction_json,
      kontirovka_json = @kontirovka_json,
      validation_json = @validation_json,
      filename = @filename,
      fixture_mode = @fixture_mode,
      processed_at = @processed_at,
      workflow_status = @workflow_status,
      edited_fields_json = @edited_fields_json,
      notes = @notes,
      ai_provider = @ai_provider,
      ai_model = @ai_model,
      document_path = @document_path,
      document_mime = @document_mime,
      direction = @direction,
      journal_status = @journal_status,
      currency = @currency
  `).run({
    invoice_id: row.invoice_id,
    client_eik: row.client_eik || null,
    invoice_number: row.invoice_number || null,
    invoice_date: row.invoice_date || null,
    supplier_name: row.supplier_name || null,
    supplier_eik: row.supplier_eik || null,
    tax_base: row.tax_base != null ? row.tax_base : null,
    vat_amount: row.vat_amount != null ? row.vat_amount : null,
    total_amount: row.total_amount != null ? row.total_amount : null,
    debit_account: row.debit_account || null,
    debit_name: row.debit_name || null,
    primary_expense_type: row.primary_expense_type || null,
    status: row.status || 'pending',
    extraction_json: row.extraction_json || null,
    kontirovka_json: row.kontirovka_json || null,
    validation_json: row.validation_json || null,
    filename: row.filename || null,
    fixture_mode: row.fixture_mode ? 1 : 0,
    processed_at: row.processed_at || null,
    workflow_status: row.workflow_status || 'uploaded',
    edited_fields_json: row.edited_fields_json || null,
    notes: row.notes || null,
    ai_provider: row.ai_provider || null,
    ai_model: row.ai_model || null,
    document_path: row.document_path || null,
    document_mime: row.document_mime || null,
    direction: row.direction || 'purchase',
    journal_status: row.journal_status || 'ok',
    currency: row.currency || 'BGN',
  });
}

function getInvoice(invoiceId) {
  const d = getDB();
  const row = d.prepare('SELECT * FROM invoices WHERE invoice_id = ?').get(invoiceId);
  if (!row) return null;
  return row;
}

function getInvoices(filters) {
  const d = getDB();
  const conditions = [];
  const params = {};
  filters = filters || {};

  if (filters.clientEik) {
    conditions.push('client_eik = @clientEik');
    params.clientEik = filters.clientEik;
  }
  if (filters.status) {
    conditions.push('status = @status');
    params.status = filters.status;
  }
  if (filters.supplier) {
    conditions.push('supplier_name LIKE @supplier');
    params.supplier = '%' + filters.supplier + '%';
  }

  const where = conditions.length > 0 ? 'WHERE ' + conditions.join(' AND ') : '';
  const page = filters.page || 1;
  const limit = filters.limit || 50;
  const offset = (page - 1) * limit;

  const total = d.prepare(`SELECT COUNT(*) as count FROM invoices ${where}`).get(params).count;
  const invoices = d.prepare(`SELECT * FROM invoices ${where} ORDER BY created_at DESC LIMIT @limit OFFSET @offset`).all({ ...params, limit, offset });

  return { invoices, total };
}

// ========================
// Bank matches
// ========================

function getMatches(clientEik) {
  const d = getDB();
  let rows;
  if (clientEik) {
    // Filter matches to only those whose invoice belongs to the given client
    rows = d.prepare(`
      SELECT bm.* FROM bank_matches bm
      INNER JOIN invoices i ON i.invoice_id = bm.invoice_id
      WHERE i.client_eik = ?
      ORDER BY bm.approved_at
    `).all(clientEik);
  } else {
    rows = d.prepare('SELECT * FROM bank_matches ORDER BY approved_at').all();
  }
  return rows.map(row => ({
    match_id: row.match_id,
    statement_id: row.statement_id,
    transaction_index: row.transaction_index,
    invoice_id: row.invoice_id,
    invoice_number: row.invoice_number,
    supplier_name: row.supplier_name,
    amount: row.amount,
    match_confidence: row.match_confidence,
    approved_at: row.approved_at,
  }));
}

function insertMatch(row) {
  const d = getDB();
  d.prepare(`
    INSERT INTO bank_matches (match_id, statement_id, transaction_index, invoice_id, invoice_number, supplier_name, amount, match_confidence, approved_at)
    VALUES (@match_id, @statement_id, @transaction_index, @invoice_id, @invoice_number, @supplier_name, @amount, @match_confidence, @approved_at)
  `).run({
    match_id: row.match_id,
    statement_id: row.statement_id || null,
    transaction_index: row.transaction_index != null ? row.transaction_index : null,
    invoice_id: row.invoice_id || null,
    invoice_number: row.invoice_number || null,
    supplier_name: row.supplier_name || null,
    amount: row.amount != null ? row.amount : null,
    match_confidence: row.match_confidence || null,
    approved_at: row.approved_at || null,
  });
}

// FIX: Race condition — atomic check-then-insert for bank match approval.
// Wraps match existence check + match insert + payment insert in a single transaction.
function approveMatchAtomic(matchRow, paymentRow) {
  const d = getDB();
  const txn = d.transaction((mRow, pRow) => {
    // Check if this statement+transaction is already matched (inside the transaction)
    const existing = d.prepare(
      'SELECT id FROM bank_matches WHERE statement_id = ? AND transaction_index = ?'
    ).get(mRow.statement_id, mRow.transaction_index);
    if (existing) {
      return { error: `Transaction ${mRow.transaction_index} in statement ${mRow.statement_id} is already matched.` };
    }

    // Check invoice finality inside the transaction to prevent race conditions
    if (mRow.invoice_id) {
      const existingMatch = d.prepare(
        'SELECT id FROM bank_matches WHERE invoice_id = ?'
      ).get(mRow.invoice_id);
      if (existingMatch) {
        // Check if all existing payments for this invoice are partial
        const nonPartialCount = d.prepare(
          "SELECT COUNT(*) as count FROM bank_payments WHERE invoice_id = ? AND status != 'partial'"
        ).get(mRow.invoice_id).count;
        if (nonPartialCount > 0) {
          return { error: `Фактура ${mRow.invoice_id} вече е съпоставена с друга транзакция.` };
        }
        // Cumulative payment sum check inside the transaction (prevents race condition)
        const paidRow = d.prepare(
          'SELECT COALESCE(SUM(amount), 0) as paid FROM bank_payments WHERE invoice_id = ? AND client_eik = ?'
        ).get(mRow.invoice_id, pRow.client_eik || '');
        const cumulativePaid = paidRow.paid;
        const newAmount = Number(mRow.amount) || 0;
        // Get invoice total from invoices table
        const invoiceRow = d.prepare(
          'SELECT total_amount FROM invoices WHERE invoice_id = ?'
        ).get(mRow.invoice_id);
        const invoiceTotal = invoiceRow ? (invoiceRow.total_amount || 0) : 0;
        if (cumulativePaid + newAmount > invoiceTotal + 1.0) {
          return { error: `Общата сума на плащанията (${(cumulativePaid + newAmount).toFixed(2)}) надвишава сумата на фактурата (${invoiceTotal.toFixed(2)}).` };
        }
      }
    }

    // Insert match
    d.prepare(
      'INSERT INTO bank_matches (match_id, statement_id, transaction_index, invoice_id, invoice_number, supplier_name, amount, match_confidence, approved_at) VALUES (@match_id, @statement_id, @transaction_index, @invoice_id, @invoice_number, @supplier_name, @amount, @match_confidence, @approved_at)'
    ).run({
      match_id: mRow.match_id,
      statement_id: mRow.statement_id || null,
      transaction_index: mRow.transaction_index != null ? mRow.transaction_index : null,
      invoice_id: mRow.invoice_id || null,
      invoice_number: mRow.invoice_number || null,
      supplier_name: mRow.supplier_name || null,
      amount: mRow.amount != null ? mRow.amount : null,
      match_confidence: mRow.match_confidence || null,
      approved_at: mRow.approved_at || null,
    });

    // Insert payment
    d.prepare(
      'INSERT INTO bank_payments (match_id, statement_id, transaction_index, client_eik, invoice_id, invoice_number, supplier_name, supplier_eik, amount, debit_account, debit_name, debit_partner, credit_account, credit_name, status, processed_at) VALUES (@match_id, @statement_id, @transaction_index, @client_eik, @invoice_id, @invoice_number, @supplier_name, @supplier_eik, @amount, @debit_account, @debit_name, @debit_partner, @credit_account, @credit_name, @status, @processed_at)'
    ).run({
      match_id: pRow.match_id || null,
      statement_id: pRow.statement_id || null,
      transaction_index: pRow.transaction_index != null ? pRow.transaction_index : null,
      client_eik: pRow.client_eik || null,
      invoice_id: pRow.invoice_id || null,
      invoice_number: pRow.invoice_number || null,
      supplier_name: pRow.supplier_name || null,
      supplier_eik: pRow.supplier_eik != null ? pRow.supplier_eik : null,
      amount: pRow.amount != null ? pRow.amount : null,
      debit_account: pRow.debit_account || null,
      debit_name: pRow.debit_name || null,
      debit_partner: pRow.debit_partner || null,
      credit_account: pRow.credit_account || null,
      credit_name: pRow.credit_name || null,
      status: pRow.status || null,
      processed_at: pRow.processed_at || null,
    });

    // Insert journal_lines for the payment entry (double-entry bookkeeping)
    // Debit 401 (Доставчици) / Credit 503 (Разплащателна сметка) — or as specified in payment kontirovka
    if (pRow.client_eik && pRow.amount) {
      const paymentEntryId = 'PAY_' + mRow.match_id;
      const entryDate = (mRow.transaction_date || pRow.processed_at || new Date().toISOString()).slice(0, 10);
      const period = entryDate.slice(0, 7); // YYYY-MM
      const paymentAmount = Number(pRow.amount) || 0;
      const debitAcct = pRow.debit_account || '401';
      const debitName = pRow.debit_name || 'Доставчици';
      const creditAcct = pRow.credit_account || '503';
      const creditName = pRow.credit_name || 'Разплащателна сметка';

      const journalStmt = d.prepare(`
        INSERT INTO journal_lines (entry_id, entry_date, account_code, account_name, debit, credit, description, client_eik, invoice_id, document_type, document_ref, partner_name, partner_eik, period, user_id)
        VALUES (@entry_id, @entry_date, @account_code, @account_name, @debit, @credit, @description, @client_eik, @invoice_id, @document_type, @document_ref, @partner_name, @partner_eik, @period, @user_id)
      `);

      // Debit line
      journalStmt.run({
        entry_id: paymentEntryId,
        entry_date: entryDate,
        account_code: debitAcct,
        account_name: debitName,
        debit: paymentAmount,
        credit: 0,
        description: 'Банково плащане: ' + (pRow.supplier_name || pRow.invoice_number || mRow.match_id),
        client_eik: pRow.client_eik,
        invoice_id: pRow.invoice_id || null,
        document_type: 'payment',
        document_ref: mRow.match_id,
        partner_name: pRow.supplier_name || null,
        partner_eik: pRow.supplier_eik || null,
        period: period,
        user_id: null,
      });

      // Credit line
      journalStmt.run({
        entry_id: paymentEntryId,
        entry_date: entryDate,
        account_code: creditAcct,
        account_name: creditName,
        debit: 0,
        credit: paymentAmount,
        description: 'Банково плащане: ' + (pRow.supplier_name || pRow.invoice_number || mRow.match_id),
        client_eik: pRow.client_eik,
        invoice_id: pRow.invoice_id || null,
        document_type: 'payment',
        document_ref: mRow.match_id,
        partner_name: pRow.supplier_name || null,
        partner_eik: pRow.supplier_eik || null,
        period: period,
        user_id: null,
      });
    }

    return { success: true };
  });
  return txn(matchRow, paymentRow);
}

function findMatchByInvoiceId(invoiceId) {
  const d = getDB();
  return d.prepare('SELECT * FROM bank_matches WHERE invoice_id = ?').get(invoiceId) || null;
}

function findMatchByStatementAndIndex(statementId, transactionIndex) {
  const d = getDB();
  return d.prepare(
    'SELECT * FROM bank_matches WHERE statement_id = ? AND transaction_index = ?'
  ).get(statementId, transactionIndex) || null;
}

function insertPayment(row) {
  const d = getDB();
  d.prepare(`
    INSERT INTO bank_payments (match_id, statement_id, transaction_index, client_eik, invoice_id, invoice_number, supplier_name, supplier_eik, amount, debit_account, debit_name, debit_partner, credit_account, credit_name, status, processed_at)
    VALUES (@match_id, @statement_id, @transaction_index, @client_eik, @invoice_id, @invoice_number, @supplier_name, @supplier_eik, @amount, @debit_account, @debit_name, @debit_partner, @credit_account, @credit_name, @status, @processed_at)
  `).run({
    match_id: row.match_id || null,
    statement_id: row.statement_id || null,
    transaction_index: row.transaction_index != null ? row.transaction_index : null,
    client_eik: row.client_eik || null,
    invoice_id: row.invoice_id || null,
    invoice_number: row.invoice_number || null,
    supplier_name: row.supplier_name || null,
    supplier_eik: row.supplier_eik != null ? row.supplier_eik : null,
    amount: row.amount != null ? row.amount : null,
    debit_account: row.debit_account || null,
    debit_name: row.debit_name || null,
    debit_partner: row.debit_partner || null,
    credit_account: row.credit_account || null,
    credit_name: row.credit_name || null,
    status: row.status || null,
    processed_at: row.processed_at || null,
  });
}

function getPayments(clientEik) {
  const d = getDB();
  if (clientEik) {
    return d.prepare('SELECT * FROM bank_payments WHERE client_eik = ? ORDER BY processed_at').all(clientEik);
  }
  return d.prepare('SELECT * FROM bank_payments ORDER BY processed_at').all();
}

// ========================
// Classifications
// ========================

function getClassifications(clientEik) {
  const d = getDB();
  let rows;
  if (clientEik) {
    rows = d.prepare('SELECT * FROM classifications WHERE client_eik = ? ORDER BY classified_at').all(clientEik);
  } else {
    rows = d.prepare('SELECT * FROM classifications ORDER BY classified_at').all();
  }
  return rows.map(row => ({
    doc_id: row.doc_id,
    filename: row.filename,
    document_type: row.document_type,
    client_eik: row.client_eik,
    client_name: row.client_name,
    confidence: row.confidence,
    summary: row.summary,
    status: row.status,
    classified_at: row.classified_at,
  }));
}

function insertClassification(row) {
  const d = getDB();
  d.prepare(`
    INSERT INTO classifications (doc_id, filename, document_type, client_eik, client_name, confidence, summary, status, classified_at)
    VALUES (@doc_id, @filename, @document_type, @client_eik, @client_name, @confidence, @summary, @status, @classified_at)
  `).run({
    doc_id: row.doc_id,
    filename: row.filename || null,
    document_type: row.document_type || null,
    client_eik: row.client_eik || null,
    client_name: row.client_name || null,
    confidence: row.confidence || null,
    summary: row.summary || null,
    status: row.status || null,
    classified_at: row.classified_at || null,
  });
}

function findClassification(docId) {
  const d = getDB();
  return d.prepare('SELECT * FROM classifications WHERE doc_id = ?').get(docId) || null;
}

// ========================
// Auth
// ========================

function getUserByEmail(email) {
  const d = getDB();
  return d.prepare('SELECT * FROM users WHERE email = ?').get(email) || null;
}

function createUser(email, passwordHash, name, role) {
  const d = getDB();
  const result = d.prepare(`
    INSERT INTO users (email, password_hash, name, role, is_active)
    VALUES (@email, @password_hash, @name, @role, 1)
  `).run({
    email,
    password_hash: passwordHash,
    name: name || null,
    role: (role === 'admin') ? 'admin' : 'user',
  });
  return result.lastInsertRowid;
}

function getUserById(id) {
  const d = getDB();
  return d.prepare('SELECT * FROM users WHERE id = ?').get(id) || null;
}

function listUsers() {
  const d = getDB();
  return d.prepare('SELECT id, email, name, role, is_active, last_login_at, created_at FROM users ORDER BY role, name').all();
}

function updateUser(id, { email, name, role, isActive, totp_secret, totp_enabled }) {
  const d = getDB();
  const sets = [];
  const params = { id };

  if (email !== undefined) { sets.push('email = @email'); params.email = email; }
  if (name !== undefined) { sets.push('name = @name'); params.name = name; }
  if (role !== undefined) { sets.push('role = @role'); params.role = (role === 'admin') ? 'admin' : 'user'; }
  if (isActive !== undefined) { sets.push('is_active = @is_active'); params.is_active = isActive ? 1 : 0; }
  if (totp_secret !== undefined) { sets.push('totp_secret = @totp_secret'); params.totp_secret = totp_secret; }
  if (totp_enabled !== undefined) { sets.push('totp_enabled = @totp_enabled'); params.totp_enabled = totp_enabled ? 1 : 0; }

  if (sets.length === 0) return;
  d.prepare(`UPDATE users SET ${sets.join(', ')} WHERE id = @id`).run(params);
}

function updateUserPassword(id, passwordHash) {
  const d = getDB();
  d.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(passwordHash, id);
}

function updateUserLastLogin(id) {
  const d = getDB();
  d.prepare("UPDATE users SET last_login_at = datetime('now') WHERE id = ?").run(id);
}

function countActiveAdmins(excludeUserId) {
  const d = getDB();
  if (excludeUserId) {
    return d.prepare("SELECT COUNT(*) as count FROM users WHERE role = 'admin' AND is_active = 1 AND id != ?").get(excludeUserId).count;
  }
  return d.prepare("SELECT COUNT(*) as count FROM users WHERE role = 'admin' AND is_active = 1").get().count;
}

function getUserClientAccess(userId) {
  const d = getDB();
  return d.prepare(`
    SELECT uca.client_eik, c.name as client_name, c.archived
    FROM user_client_access uca
    LEFT JOIN clients c ON c.eik = uca.client_eik
    WHERE uca.user_id = ?
    ORDER BY c.name
  `).all(userId);
}

function getAssignedClientEiks(userId, includeArchived) {
  const d = getDB();
  let rows;
  if (includeArchived) {
    rows = d.prepare('SELECT client_eik FROM user_client_access WHERE user_id = ?').all(userId);
  } else {
    rows = d.prepare(`
      SELECT uca.client_eik
      FROM user_client_access uca
      LEFT JOIN clients c ON c.eik = uca.client_eik
      WHERE uca.user_id = ? AND (c.archived IS NULL OR c.archived = 0)
    `).all(userId);
  }
  return rows.map(r => String(r.client_eik));
}

function setUserClientAccess(userId, clientEiks) {
  const d = getDB();
  const del = d.prepare('DELETE FROM user_client_access WHERE user_id = ?');
  const ins = d.prepare('INSERT INTO user_client_access (user_id, client_eik) VALUES (?, ?)');

  const txn = d.transaction((uid, eiks) => {
    del.run(uid);
    for (const eik of eiks) {
      ins.run(uid, String(eik));
    }
  });

  txn(userId, clientEiks || []);
}

// ========================
// Duplicate detection
// ========================

function findDuplicates(clientEik, supplierEik, invoiceNumber, totalAmount) {
  const d = getDB();
  // Check for exact match: same client, supplier, invoice number
  const exactMatch = d.prepare(
    'SELECT invoice_id, invoice_number, invoice_date, supplier_name, total_amount, status FROM invoices WHERE client_eik = ? AND supplier_eik = ? AND invoice_number = ? AND status IN (\'approved\', \'corrected\')'
  ).all(clientEik, supplierEik, invoiceNumber);

  // Check for fuzzy match: same client, supplier, similar amount (within 1 lv)
  const amountMatch = d.prepare(
    'SELECT invoice_id, invoice_number, invoice_date, supplier_name, total_amount, status FROM invoices WHERE client_eik = ? AND supplier_eik = ? AND ABS(total_amount - ?) <= 1.0 AND invoice_number != ? AND status IN (\'approved\', \'corrected\')'
  ).all(clientEik, supplierEik, totalAmount, invoiceNumber || '');

  return {
    exact: exactMatch,
    similar: amountMatch,
    has_duplicate: exactMatch.length > 0,
    has_similar: amountMatch.length > 0
  };
}

// ========================
// Reset
// ========================

function resetAll() {
  const d = getDB();
  d.exec(`
    DELETE FROM memory_patterns;
    DELETE FROM invoices;
    DELETE FROM bank_matches;
    DELETE FROM bank_payments;
    DELETE FROM classifications;
    DELETE FROM audit_log;
    DELETE FROM supplier_rules;
    DELETE FROM workflow_transitions;
    DELETE FROM protocols;
    DELETE FROM pending_invoices;
    DELETE FROM settings;
    DELETE FROM journal_lines;
  `);
  // Note: users table is NOT cleared on reset (default user stays)
}

// ========================
// Protocols (Art.117)
// ========================
function getNextProtocolNumber(clientEik) {
  const d = getDB();
  // FIX: Use MAX-based sequence instead of COUNT to avoid gaps/collisions after deletions
  const row = d.prepare(
    "SELECT MAX(CAST(SUBSTR(protocol_number, LENGTH(protocol_number) - 3) AS INTEGER)) as max_seq FROM protocols WHERE client_eik = ?"
  ).get(clientEik);
  const seq = (row && row.max_seq ? row.max_seq : 0) + 1;
  const year = new Date().getFullYear();
  return '\u041F117-' + year + '-' + String(seq).padStart(4, '0');
}

// FIX: Race condition — wrap protocol number generation + insert in a single transaction
// so two concurrent requests cannot get the same protocol number.
function insertProtocol(row) {
  const d = getDB();
  if (row.protocol_number) {
    // Caller already provided a protocol number — just insert
    d.prepare(
      'INSERT INTO protocols (protocol_number, date, client_eik, supplier_name, supplier_vat, country, tax_base, vat_amount, total, invoice_reference, invoice_id) VALUES (@protocol_number, @date, @client_eik, @supplier_name, @supplier_vat, @country, @tax_base, @vat_amount, @total, @invoice_reference, @invoice_id)'
    ).run({
      protocol_number: row.protocol_number,
      date: row.date || null,
      client_eik: row.client_eik || null,
      supplier_name: row.supplier_name || null,
      supplier_vat: row.supplier_vat || null,
      country: row.country || null,
      tax_base: row.tax_base != null ? row.tax_base : null,
      vat_amount: row.vat_amount != null ? row.vat_amount : null,
      total: row.total != null ? row.total : null,
      invoice_reference: row.invoice_reference || null,
      invoice_id: row.invoice_id || null,
    });
  }
}

// Atomic protocol creation: generates number + inserts in one transaction to prevent race conditions
function insertProtocolAtomic(row) {
  const d = getDB();
  const txn = d.transaction((r) => {
    const seqRow = d.prepare(
      "SELECT MAX(CAST(SUBSTR(protocol_number, LENGTH(protocol_number) - 3) AS INTEGER)) as max_seq FROM protocols WHERE client_eik = ?"
    ).get(r.client_eik || '');
    const seq = (seqRow && seqRow.max_seq ? seqRow.max_seq : 0) + 1;
    const year = new Date().getFullYear();
    const protocolNumber = '\u041F117-' + year + '-' + String(seq).padStart(4, '0');

    d.prepare(
      'INSERT INTO protocols (protocol_number, date, client_eik, supplier_name, supplier_vat, country, tax_base, vat_amount, total, invoice_reference, invoice_id) VALUES (@protocol_number, @date, @client_eik, @supplier_name, @supplier_vat, @country, @tax_base, @vat_amount, @total, @invoice_reference, @invoice_id)'
    ).run({
      protocol_number: protocolNumber,
      date: r.date || null,
      client_eik: r.client_eik || null,
      supplier_name: r.supplier_name || null,
      supplier_vat: r.supplier_vat || null,
      country: r.country || null,
      tax_base: r.tax_base != null ? r.tax_base : null,
      vat_amount: r.vat_amount != null ? r.vat_amount : null,
      total: r.total != null ? r.total : null,
      invoice_reference: r.invoice_reference || null,
      invoice_id: r.invoice_id || null,
    });
    return protocolNumber;
  });
  return txn(row);
}
function getProtocols(clientEik) { const d = getDB(); if (clientEik) { return d.prepare('SELECT * FROM protocols WHERE client_eik = ? ORDER BY created_at DESC').all(clientEik); } return d.prepare('SELECT * FROM protocols ORDER BY created_at DESC').all(); }
function getProtocolByInvoiceId(invoiceId) { const d = getDB(); return d.prepare('SELECT * FROM protocols WHERE invoice_id = ?').get(invoiceId) || null; }

// ========================
// Audit
// ========================

function getRecentAudit(limit = 20) {
  const d = getDB();
  // `created_at` is second-granularity in SQLite, so keep `id` as a tie-breaker
  // to preserve true insertion order in the dashboard feed.
  return d.prepare('SELECT * FROM audit_log ORDER BY created_at DESC, id DESC LIMIT ?').all(limit);
}

function logAudit(action, entityType, entityId, details) {
  const d = getDB();
  // Extract user_id and user_email from details for indexed lookup
  let userId = null;
  let userEmail = null;
  const detailsStr = typeof details === 'string' ? details : JSON.stringify(details || null);
  try {
    const parsed = typeof details === 'string' ? JSON.parse(details) : details;
    if (parsed && typeof parsed === 'object') {
      userId = parsed.user_id || parsed.userId || null;
      userEmail = parsed.user_email || parsed.userEmail || parsed.email || null;
    }
  } catch (_) { /* ignore parse errors */ }
  d.prepare(`
    INSERT INTO audit_log (action, entity_type, entity_id, details, user_id, user_email)
    VALUES (@action, @entity_type, @entity_id, @details, @user_id, @user_email)
  `).run({
    action: action || null,
    entity_type: entityType || null,
    entity_id: entityId || null,
    details: detailsStr,
    user_id: userId ? Number(userId) : null,
    user_email: userEmail || null,
  });
}

function getAuditLog({ clientEik, action, dateFrom, dateTo, limit = 50, offset = 0 } = {}) {
  const d = getDB();
  const conditions = [];
  const params = {};

  if (clientEik) {
    conditions.push(`
      (
        details LIKE '%"client_eik":"' || @clientEik || '"%'
        OR (
          details LIKE '%"client_eiks"%'
          AND details LIKE '%"' || @clientEik || '"%'
        )
        OR entity_id = @clientEik
      )
    `);
    params.clientEik = clientEik;
  }
  if (action) {
    conditions.push('action = @action');
    params.action = action;
  }
  if (dateFrom) {
    conditions.push('created_at >= @dateFrom');
    params.dateFrom = dateFrom;
  }
  if (dateTo) {
    conditions.push("created_at <= @dateTo || ' 23:59:59'");
    params.dateTo = dateTo;
  }

  const where = conditions.length > 0 ? 'WHERE ' + conditions.join(' AND ') : '';

  const countRow = d.prepare(`SELECT COUNT(*) as total FROM audit_log ${where}`).get(params);
  const total = countRow ? countRow.total : 0;

  params.limit = limit;
  params.offset = offset;
  const entries = d.prepare(
    `SELECT * FROM audit_log ${where} ORDER BY created_at DESC, id DESC LIMIT @limit OFFSET @offset`
  ).all(params);

  return { entries, total };
}

function getAuditStats(clientEik) {
  const d = getDB();
  let rows;
  if (clientEik) {
    rows = d.prepare(`
      SELECT action, COUNT(*) as count
      FROM audit_log
      WHERE
        details LIKE '%"client_eik":"' || @clientEik || '"%'
        OR (
          details LIKE '%"client_eiks"%'
          AND details LIKE '%"' || @clientEik || '"%'
        )
        OR entity_id = @clientEik
      GROUP BY action
    `).all({ clientEik });
  } else {
    rows = d.prepare('SELECT action, COUNT(*) as count FROM audit_log GROUP BY action').all();
  }
  const stats = {};
  for (const row of rows) {
    if (row.action) stats[row.action] = row.count;
  }
  return stats;
}

function getAuditDailySummary(date) {
  const d = getDB();
  const dateStr = date || new Date().toISOString().slice(0, 10);

  // Total actions for the day
  const totalRow = d.prepare(
    `SELECT COUNT(*) as total FROM audit_log WHERE created_at >= @dateFrom AND created_at <= @dateTo`
  ).get({ dateFrom: dateStr, dateTo: dateStr + ' 23:59:59' });
  const total_actions = totalRow ? totalRow.total : 0;

  // Breakdown by action type
  const byTypeRows = d.prepare(
    `SELECT action, COUNT(*) as count FROM audit_log WHERE created_at >= @dateFrom AND created_at <= @dateTo GROUP BY action`
  ).all({ dateFrom: dateStr, dateTo: dateStr + ' 23:59:59' });
  const by_type = {};
  for (const row of byTypeRows) {
    if (row.action) by_type[row.action] = row.count;
  }

  // Breakdown by hour
  const byHourRows = d.prepare(
    `SELECT CAST(strftime('%H', created_at) AS INTEGER) as hour, COUNT(*) as count FROM audit_log WHERE created_at >= @dateFrom AND created_at <= @dateTo GROUP BY hour ORDER BY hour`
  ).all({ dateFrom: dateStr, dateTo: dateStr + ' 23:59:59' });
  const by_hour = {};
  for (const row of byHourRows) {
    by_hour[String(row.hour)] = row.count;
  }

  // Average processing time — estimate from approve/correct actions that have details with processing_time
  let avg_processing_time = 0;
  try {
    const timeRows = d.prepare(
      `SELECT details FROM audit_log WHERE created_at >= @dateFrom AND created_at <= @dateTo AND action IN ('approve','correct','process')`
    ).all({ dateFrom: dateStr, dateTo: dateStr + ' 23:59:59' });
    let totalTime = 0;
    let timeCount = 0;
    for (const row of timeRows) {
      try {
        const det = JSON.parse(row.details || '{}');
        if (det.processing_time && typeof det.processing_time === 'number') {
          totalTime += det.processing_time;
          timeCount++;
        }
      } catch (e) { /* ignore */ }
    }
    avg_processing_time = timeCount > 0 ? Math.round(totalTime / timeCount) : 0;
  } catch (e) { /* ignore */ }

  // AI accuracy — ratio of approved vs corrected
  const approvedCount = by_type['approve'] || 0;
  const correctedCount = by_type['correct'] || 0;
  const totalJudged = approvedCount + correctedCount;
  const ai_accuracy = totalJudged > 0 ? Math.round((approvedCount / totalJudged) * 100) / 100 : 0;

  return {
    date: dateStr,
    total_actions,
    by_type,
    by_hour,
    avg_processing_time,
    ai_accuracy,
  };
}

// ========================
// Supplier Rules
// ========================

function getRules(clientEik, supplierEik) {
  const d = getDB();
  if (supplierEik) {
    return d.prepare(
      'SELECT * FROM supplier_rules WHERE client_eik = ? AND supplier_eik = ? ORDER BY created_at'
    ).all(clientEik, supplierEik);
  }
  return [];
}

function getAllRules(clientEik) {
  const d = getDB();
  return d.prepare(
    'SELECT * FROM supplier_rules WHERE client_eik = ? ORDER BY supplier_name, created_at'
  ).all(clientEik);
}

function getRuleById(ruleId) {
  const d = getDB();
  return d.prepare('SELECT * FROM supplier_rules WHERE id = ?').get(ruleId) || null;
}

function upsertRule(clientEik, supplierEik, supplierName, ruleType, ruleValue, ruleLabel) {
  const d = getDB();
  d.prepare(`
    INSERT INTO supplier_rules (client_eik, supplier_eik, supplier_name, rule_type, rule_value, rule_label)
    VALUES (@client_eik, @supplier_eik, @supplier_name, @rule_type, @rule_value, @rule_label)
    ON CONFLICT(client_eik, supplier_eik, rule_type) DO UPDATE SET
      supplier_name = @supplier_name,
      rule_value = @rule_value,
      rule_label = @rule_label
  `).run({
    client_eik: clientEik,
    supplier_eik: supplierEik || null,
    supplier_name: supplierName || null,
    rule_type: ruleType,
    rule_value: ruleValue,
    rule_label: ruleLabel || null,
  });
}

function deleteRule(ruleId) {
  const d = getDB();
  d.prepare('DELETE FROM supplier_rules WHERE id = ?').run(ruleId);
}

// ========================
// Invoice Comments
// ========================

function getInvoiceComments(invoiceId) {
  const d = getDB();
  return d.prepare(
    'SELECT ic.*, u.name as user_name FROM invoice_comments ic LEFT JOIN users u ON ic.user_id = u.id WHERE ic.invoice_id = ? ORDER BY ic.created_at ASC'
  ).all(invoiceId);
}

function addInvoiceComment(invoiceId, userId, userEmail, content) {
  const d = getDB();
  return d.prepare(
    'INSERT INTO invoice_comments (invoice_id, user_id, user_email, content) VALUES (?, ?, ?, ?)'
  ).run(invoiceId, userId, userEmail, content);
}

function deleteInvoiceComment(commentId) {
  const d = getDB();
  return d.prepare('DELETE FROM invoice_comments WHERE id = ?').run(commentId);
}

function getInvoiceComment(commentId) {
  const d = getDB();
  return d.prepare('SELECT * FROM invoice_comments WHERE id = ?').get(commentId) || null;
}

function normalizeRequiredText(value) {
  return String(value || '').trim();
}

function normalizeNullableText(value) {
  const normalized = String(value == null ? '' : value).trim();
  return normalized || null;
}

// ========================
// Clients
// ========================

function getClients(includeArchived) {
  const d = getDB();
  if (includeArchived) {
    return d.prepare('SELECT * FROM clients ORDER BY name').all();
  }
  return d.prepare('SELECT * FROM clients WHERE archived = 0 ORDER BY name').all();
}

function getClient(eik) {
  const d = getDB();
  return d.prepare('SELECT * FROM clients WHERE eik = ?').get(normalizeRequiredText(eik)) || null;
}

function createClient({ name, eik, city, contact_person, phone, email, default_adapter, notes, address, contract_start, contract_end, monthly_fee, tags, client_status }) {
  const d = getDB();
  return d.prepare(`
    INSERT INTO clients (name, eik, city, contact_person, phone, email, default_adapter, notes, address, contract_start, contract_end, monthly_fee, tags, client_status, last_activity)
    VALUES (@name, @eik, @city, @contact_person, @phone, @email, @default_adapter, @notes, @address, @contract_start, @contract_end, @monthly_fee, @tags, @client_status, datetime('now'))
  `).run({
    name: normalizeRequiredText(name),
    eik: normalizeRequiredText(eik),
    city: normalizeNullableText(city),
    contact_person: normalizeNullableText(contact_person),
    phone: normalizeNullableText(phone),
    email: normalizeNullableText(email),
    default_adapter: normalizeNullableText(default_adapter),
    notes: normalizeNullableText(notes),
    address: normalizeNullableText(address),
    contract_start: normalizeNullableText(contract_start),
    contract_end: normalizeNullableText(contract_end),
    monthly_fee: monthly_fee != null ? monthly_fee : null,
    tags: normalizeNullableText(tags),
    client_status: normalizeNullableText(client_status) || 'active',
  });
}

function updateClient(eik, { name, city, contact_person, phone, email, default_adapter, notes, address, contract_start, contract_end, monthly_fee, tags, client_status }) {
  const d = getDB();
  return d.prepare(`
    UPDATE clients SET
      name = @name,
      city = @city,
      contact_person = @contact_person,
      phone = @phone,
      email = @email,
      default_adapter = @default_adapter,
      notes = @notes,
      address = @address,
      contract_start = @contract_start,
      contract_end = @contract_end,
      monthly_fee = @monthly_fee,
      tags = @tags,
      client_status = @client_status
    WHERE eik = @eik
  `).run({
    eik: normalizeRequiredText(eik),
    name: normalizeRequiredText(name),
    city: normalizeNullableText(city),
    contact_person: normalizeNullableText(contact_person),
    phone: normalizeNullableText(phone),
    email: normalizeNullableText(email),
    default_adapter: normalizeNullableText(default_adapter),
    notes: normalizeNullableText(notes),
    address: normalizeNullableText(address),
    contract_start: normalizeNullableText(contract_start),
    contract_end: normalizeNullableText(contract_end),
    monthly_fee: monthly_fee != null ? monthly_fee : null,
    tags: normalizeNullableText(tags),
    client_status: normalizeNullableText(client_status) || 'active',
  });
}

function archiveClient(eik, archived) {
  const d = getDB();
  return d.prepare('UPDATE clients SET archived = @archived WHERE eik = @eik').run({
    eik: normalizeRequiredText(eik),
    archived: archived ? 1 : 0,
  });
}

function updateClientActivity(eik) {
  const d = getDB();
  d.prepare('UPDATE clients SET last_activity = datetime(\'now\') WHERE eik = ?').run(normalizeRequiredText(eik));
}

// ========================
// Workflow
// ========================

function getInvoicesByWorkflowStatus(clientEik, workflowStatus) {
  const d = getDB();
  const conditions = [];
  const params = {};

  if (clientEik) {
    conditions.push('client_eik = @clientEik');
    params.clientEik = clientEik;
  }
  if (workflowStatus) {
    conditions.push('workflow_status = @workflowStatus');
    params.workflowStatus = workflowStatus;
  }

  const where = conditions.length > 0 ? 'WHERE ' + conditions.join(' AND ') : '';
  return d.prepare(`SELECT * FROM invoices ${where} ORDER BY created_at DESC`).all(params);
}

function getWorkflowStatusCounts(clientEik, direction) {
  const d = getDB();
  let rows;
  const dirFilter = direction ? ' AND direction = ?' : '';
  const params = [];
  if (clientEik) {
    params.push(clientEik);
    if (direction) params.push(direction);
    rows = d.prepare(
      'SELECT workflow_status, COUNT(*) as count FROM invoices WHERE client_eik = ?' + dirFilter + ' GROUP BY workflow_status'
    ).all(...params);
  } else {
    if (direction) params.push(direction);
    rows = d.prepare(
      'SELECT workflow_status, COUNT(*) as count FROM invoices' + (direction ? ' WHERE direction = ?' : '') + ' GROUP BY workflow_status'
    ).all(...params);
  }
  const counts = { uploaded: 0, processed: 0, pending_review: 0, reviewed: 0, approved: 0, exported: 0 };
  for (const row of rows) {
    if (row.workflow_status && counts.hasOwnProperty(row.workflow_status)) {
      counts[row.workflow_status] = row.count;
    }
  }
  counts.total = Object.values(counts).reduce((s, v) => s + v, 0);
  return counts;
}

function logWorkflowTransition(invoiceId, fromStatus, toStatus, actedBy) {
  const d = getDB();
  d.prepare(`
    INSERT INTO workflow_transitions (invoice_id, from_status, to_status, acted_by)
    VALUES (@invoice_id, @from_status, @to_status, @acted_by)
  `).run({
    invoice_id: invoiceId,
    from_status: fromStatus || null,
    to_status: toStatus,
    acted_by: actedBy || null,
  });
}

function setWorkflowStatus(invoiceId, newStatus) {
  const d = getDB();
  const current = d.prepare('SELECT workflow_status FROM invoices WHERE invoice_id = ?').get(invoiceId);
  if (!current) return false;

  const fromStatus = current.workflow_status || null;
  if (fromStatus === newStatus) return false;

  d.prepare('UPDATE invoices SET workflow_status = ? WHERE invoice_id = ?').run(newStatus, invoiceId);
  logWorkflowTransition(invoiceId, fromStatus, newStatus);
  return true;
}

function getWorkflowTransitionsForInvoice(invoiceId) {
  const d = getDB();
  return d.prepare(`
    SELECT wt.id, wt.invoice_id, wt.from_status, wt.to_status, wt.acted_by, wt.created_at,
           u.email AS actor_email, u.name AS actor_name
    FROM workflow_transitions wt
    LEFT JOIN users u ON CAST(wt.acted_by AS INTEGER) = u.id AND wt.acted_by IS NOT NULL AND wt.acted_by != ''
    WHERE wt.invoice_id = ?
    ORDER BY wt.created_at ASC
  `).all(invoiceId);
}

// ========================
// Pending Invoices (in-flight persistence)
// ========================

function _deserializePendingRow(row) {
  if (!row) return null;
  const result = { ...row };
  for (const key of ['extraction_json', 'kontirovka_json', 'field_confidence_json', 'anomalies_json', 'validation_json', 'trust_json', 'duplicates_json']) {
    if (result[key]) {
      try { result[key.replace('_json', '')] = JSON.parse(result[key]); } catch(e) { /* ignore */ }
    }
    delete result[key];
  }
  result.clientEik = result.clientEik || result.client_eik || null;
  result.fieldConfidence = result.fieldConfidence || result.field_confidence || null;
  result.savedFilename = result.savedFilename || result.document_path || null;
  result.filename = result.filename || result.original_filename || null;
  result.processedAt = result.processedAt || result.processed_at || null;
  result.fixtureMode = Object.prototype.hasOwnProperty.call(result, 'fixtureMode')
    ? !!result.fixtureMode
    : !!result.fixture_mode;
  result.fixture_mode = result.fixtureMode;
  // FIX 4: Ensure direction is read back from pending_invoices
  result.direction = result.direction || 'purchase';
  return result;
}

function savePendingInvoice(id, data) {
  const d = getDB();
  // FIX: Preserve original created_at on updates (don't use INSERT OR REPLACE which resets it)
  d.prepare(`
    INSERT INTO pending_invoices (id, client_eik, extraction_json, kontirovka_json,
      field_confidence_json, anomalies_json, workflow_status, document_path, original_filename,
      validation_json, trust_json, duplicates_json, fixture_mode, processed_at, ai_provider, ai_model, direction)
    VALUES (@id, @client_eik, @extraction_json, @kontirovka_json,
      @field_confidence_json, @anomalies_json, @workflow_status, @document_path, @original_filename,
      @validation_json, @trust_json, @duplicates_json, @fixture_mode, @processed_at, @ai_provider, @ai_model, @direction)
    ON CONFLICT(id) DO UPDATE SET
      client_eik = excluded.client_eik, extraction_json = excluded.extraction_json,
      kontirovka_json = excluded.kontirovka_json, field_confidence_json = excluded.field_confidence_json,
      anomalies_json = excluded.anomalies_json, workflow_status = excluded.workflow_status,
      document_path = excluded.document_path, original_filename = excluded.original_filename,
      validation_json = excluded.validation_json, trust_json = excluded.trust_json,
      duplicates_json = excluded.duplicates_json, fixture_mode = excluded.fixture_mode,
      processed_at = excluded.processed_at, ai_provider = excluded.ai_provider,
      ai_model = excluded.ai_model, direction = excluded.direction
  `).run({
    id,
    client_eik: data.clientEik || data.client_eik || null,
    extraction_json: data.extraction ? JSON.stringify(data.extraction) : null,
    kontirovka_json: data.kontirovka ? JSON.stringify(data.kontirovka) : null,
    field_confidence_json: data.field_confidence
      ? JSON.stringify(data.field_confidence)
      : (data.fieldConfidence ? JSON.stringify(data.fieldConfidence) : null),
    anomalies_json: data.anomalies ? JSON.stringify(data.anomalies) : null,
    workflow_status: data.workflow_status || 'pending_review',
    document_path: data.document_path || data.savedFilename || null,
    original_filename: data.original_filename || data.filename || null,
    validation_json: data.validation ? JSON.stringify(data.validation) : null,
    trust_json: data.trust ? JSON.stringify(data.trust) : null,
    duplicates_json: data.duplicates ? JSON.stringify(data.duplicates) : null,
    fixture_mode: (data.fixture_mode || data.fixtureMode) ? 1 : 0,
    processed_at: data.processed_at || data.processedAt || new Date().toISOString(),
    ai_provider: data.ai_provider || null,
    ai_model: data.ai_model || null,
    direction: data.direction || 'purchase',
  });
}

function getPendingInvoice(id) {
  const d = getDB();
  const row = d.prepare('SELECT * FROM pending_invoices WHERE id = ?').get(id);
  return _deserializePendingRow(row);
}

function getPendingInvoices(clientEik) {
  const d = getDB();
  const rows = d.prepare('SELECT * FROM pending_invoices WHERE client_eik = ? ORDER BY created_at DESC').all(clientEik);
  return rows.map(_deserializePendingRow);
}

function getAllPendingInvoices() {
  const d = getDB();
  const rows = d.prepare('SELECT * FROM pending_invoices ORDER BY created_at DESC').all();
  return rows.map(_deserializePendingRow);
}

function deletePendingInvoice(id) {
  const d = getDB();
  d.prepare('DELETE FROM pending_invoices WHERE id = ?').run(id);
}

// ========================
// Email Ingestion Log
// ========================

function insertEmailLog(row) {
  const d = getDB();
  d.prepare(`
    INSERT INTO email_ingestion_log (client_eik, from_address, subject, received_date, attachment_count, invoices_created, status)
    VALUES (@client_eik, @from_address, @subject, @received_date, @attachment_count, @invoices_created, @status)
  `).run({
    client_eik: row.client_eik || null,
    from_address: row.from_address || null,
    subject: row.subject || null,
    received_date: row.received_date || null,
    attachment_count: row.attachment_count || 0,
    invoices_created: row.invoices_created || '[]',
    status: row.status || 'processed',
  });
}

function getEmailLogs(clientEik) {
  const d = getDB();
  if (clientEik) {
    return d.prepare('SELECT * FROM email_ingestion_log WHERE client_eik = ? ORDER BY created_at DESC').all(clientEik);
  }
  return d.prepare('SELECT * FROM email_ingestion_log ORDER BY created_at DESC').all();
}

function getEmailIngestionCount() {
  const d = getDB();
  return d.prepare('SELECT COUNT(*) as count FROM email_ingestion_log').get().count;
}

// ========================
// Settings
// ========================

function getSetting(category, key, clientEik, userId) {
  const d = getDB();
  const row = d.prepare(`
    SELECT setting_value FROM settings
    WHERE category = ? AND setting_key = ?
      AND (client_eik IS ? OR (client_eik IS NULL AND ? IS NULL))
      AND (user_id IS ? OR (user_id IS NULL AND ? IS NULL))
    ORDER BY updated_at DESC, id DESC
    LIMIT 1
  `).get(category, key, clientEik || null, clientEik || null, userId || null, userId || null);
  return row ? row.setting_value : null;
}

function getSettings(category, clientEik, userId) {
  const d = getDB();
  const rows = d.prepare(`
    SELECT setting_key, setting_value, updated_at FROM settings
    WHERE category = ?
      AND (client_eik IS ? OR (client_eik IS NULL AND ? IS NULL))
      AND (user_id IS ? OR (user_id IS NULL AND ? IS NULL))
    ORDER BY setting_key, updated_at DESC, id DESC
  `).all(category, clientEik || null, clientEik || null, userId || null, userId || null);
  const result = {};
  for (const row of rows) {
    if (Object.prototype.hasOwnProperty.call(result, row.setting_key)) continue;
    result[row.setting_key] = row.setting_value;
  }
  return result;
}

function upsertSetting(category, key, value, clientEik, userId) {
  const d = getDB();
  const settingValue = value != null ? String(value) : null;
  const existing = d.prepare(`
    SELECT id FROM settings
    WHERE category = @category AND setting_key = @setting_key
      AND (client_eik IS @client_eik OR (client_eik IS NULL AND @client_eik IS NULL))
      AND (user_id IS @user_id OR (user_id IS NULL AND @user_id IS NULL))
    ORDER BY updated_at DESC, id DESC
    LIMIT 1
  `).get({
    category,
    setting_key: key,
    client_eik: clientEik || null,
    user_id: userId || null,
  });

  if (existing) {
    d.prepare(`
      UPDATE settings
      SET setting_value = @setting_value,
          updated_at = datetime('now')
      WHERE id = @id
    `).run({
      id: existing.id,
      setting_value: settingValue,
    });
    return;
  }

  d.prepare(`
    INSERT INTO settings (category, setting_key, setting_value, client_eik, user_id, updated_at)
    VALUES (@category, @setting_key, @setting_value, @client_eik, @user_id, datetime('now'))
  `).run({
    category,
    setting_key: key,
    setting_value: settingValue,
    client_eik: clientEik || null,
    user_id: userId || null,
  });
}

function deleteSetting(category, key, clientEik, userId) {
  const d = getDB();
  d.prepare(`
    DELETE FROM settings
    WHERE category = ? AND setting_key = ?
      AND (client_eik IS ? OR (client_eik IS NULL AND ? IS NULL))
      AND (user_id IS ? OR (user_id IS NULL AND ? IS NULL))
  `).run(category, key, clientEik || null, clientEik || null, userId || null, userId || null);
}

// ========================
// Chat History
// ========================

function saveChatMessage(sessionId, userId, clientEik, role, content, metadata) {
  const d = getDB();
  d.prepare(`
    INSERT INTO chat_messages (session_id, user_id, client_eik, role, content, metadata)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(sessionId, userId, clientEik, role, content, metadata || null);
}

function getChatHistory(sessionId, userId, limit = 20) {
  const d = getDB();
  return d.prepare(`
    SELECT * FROM (
      SELECT id, session_id, role, content, metadata, created_at
      FROM chat_messages
      WHERE session_id = ? AND user_id = ?
      ORDER BY id DESC LIMIT ?
    ) ORDER BY id ASC
  `).all(sessionId, userId, limit);
}

function getChatSessions(userId, clientEik, limit = 20) {
  const d = getDB();
  return d.prepare(`
    SELECT session_id,
           MAX(created_at) as last_message_at,
           (SELECT content FROM chat_messages cm2 WHERE cm2.session_id = cm.session_id AND cm2.role = 'user' ORDER BY cm2.id ASC LIMIT 1) as first_message
    FROM chat_messages cm
    WHERE user_id = ? AND client_eik = ?
    GROUP BY session_id
    ORDER BY last_message_at DESC
    LIMIT ?
  `).all(userId, clientEik, limit);
}

function deleteChatSession(sessionId, userId) {
  const d = getDB();
  d.prepare(`
    DELETE FROM chat_messages WHERE session_id = ? AND user_id = ?
  `).run(sessionId, userId);
}

// ========================
// Journal Engine
// ========================

function insertJournalEntry(lines) {
  if (!Array.isArray(lines) || lines.length === 0) {
    throw new Error('Journal entry must have at least one line');
  }

  // Validate balanced entry: total debits === total credits
  const totalDebit = lines.reduce((sum, l) => sum + (Number(l.debit) || 0), 0);
  const totalCredit = lines.reduce((sum, l) => sum + (Number(l.credit) || 0), 0);
  if (Math.abs(totalDebit - totalCredit) > 0.01) {
    throw new Error(`Unbalanced journal entry: debits=${totalDebit.toFixed(2)}, credits=${totalCredit.toFixed(2)}`);
  }

  const d = getDB();
  const stmt = d.prepare(`
    INSERT INTO journal_lines (entry_id, entry_date, account_code, account_name, debit, credit, description, client_eik, invoice_id, document_type, document_ref, partner_name, partner_eik, period, user_id)
    VALUES (@entry_id, @entry_date, @account_code, @account_name, @debit, @credit, @description, @client_eik, @invoice_id, @document_type, @document_ref, @partner_name, @partner_eik, @period, @user_id)
  `);

  const txn = d.transaction((rows) => {
    for (const line of rows) {
      stmt.run({
        entry_id: line.entry_id,
        entry_date: line.entry_date || null,
        account_code: line.account_code,
        account_name: line.account_name || null,
        debit: Number(line.debit) || 0,
        credit: Number(line.credit) || 0,
        description: line.description || null,
        client_eik: line.client_eik,
        invoice_id: line.invoice_id || null,
        document_type: line.document_type || 'invoice',
        document_ref: line.document_ref || null,
        partner_name: line.partner_name || null,
        partner_eik: line.partner_eik || null,
        period: line.period || null,
        user_id: line.user_id || null,
      });
    }
  });

  txn(lines);
}

function getJournalEntries(clientEik, opts) {
  const d = getDB();
  opts = opts || {};
  const conditions = ['client_eik = @clientEik'];
  const params = { clientEik };

  if (opts.period) {
    conditions.push('period = @period');
    params.period = opts.period;
  }
  if (opts.accountCode) {
    conditions.push('account_code = @accountCode');
    params.accountCode = opts.accountCode;
  }
  if (opts.fromDate) {
    conditions.push('entry_date >= @fromDate');
    params.fromDate = opts.fromDate;
  }
  if (opts.toDate) {
    conditions.push('entry_date <= @toDate');
    params.toDate = opts.toDate;
  }

  const where = 'WHERE ' + conditions.join(' AND ');
  const limit = opts.limit || 500;
  const offset = opts.offset || 0;
  params.limit = limit;
  params.offset = offset;

  const total = d.prepare(`SELECT COUNT(*) as count FROM journal_lines ${where}`).get(params).count;
  const rows = d.prepare(`SELECT * FROM journal_lines ${where} ORDER BY entry_date, entry_id, id LIMIT @limit OFFSET @offset`).all(params);

  return { entries: rows, total };
}

function getAccountBalance(clientEik, accountCode, upToDate) {
  const d = getDB();
  const conditions = ['client_eik = @clientEik', 'account_code = @accountCode'];
  const params = { clientEik, accountCode };

  if (upToDate) {
    conditions.push('entry_date <= @upToDate');
    params.upToDate = upToDate;
  }

  const where = 'WHERE ' + conditions.join(' AND ');
  const row = d.prepare(`SELECT COALESCE(SUM(debit), 0) as total_debit, COALESCE(SUM(credit), 0) as total_credit FROM journal_lines ${where}`).get(params);

  // Determine account nature by first digit of account_code
  // 1xx,2xx,3xx = assets, 4xx = mixed (liabilities by default), 5xx = cash (asset), 6xx,7xx = expense/revenue
  // Bulgarian chart: 1-3 = assets, 4 = liabilities, 5 = cash (asset), 6 = expenses, 7 = revenue
  const firstDigit = String(accountCode).charAt(0);
  const isDebitNature = ['1', '2', '3', '5', '6'].includes(firstDigit);

  if (isDebitNature) {
    return { balance: row.total_debit - row.total_credit, total_debit: row.total_debit, total_credit: row.total_credit };
  }
  return { balance: row.total_credit - row.total_debit, total_debit: row.total_debit, total_credit: row.total_credit };
}

function getTrialBalance(clientEik, period) {
  const d = getDB();

  // Period format: "2026-03" — we compute opening balance (everything before period start)
  // and period activity
  let periodStart = null;
  let periodEnd = null;
  if (period) {
    periodStart = period + '-01';
    // Compute end of month
    const [y, m] = period.split('-').map(Number);
    const lastDay = new Date(y, m, 0).getDate();
    periodEnd = period + '-' + String(lastDay).padStart(2, '0');
  }

  // Get all accounts with any activity for this client
  const accountRows = d.prepare(`
    SELECT DISTINCT account_code, account_name
    FROM journal_lines
    WHERE client_eik = ?
    ORDER BY account_code
  `).all(clientEik);

  const result = [];

  for (const acc of accountRows) {
    const code = acc.account_code;
    const name = acc.account_name;

    // Opening balances (before period)
    let openingDebit = 0;
    let openingCredit = 0;
    if (periodStart) {
      const opening = d.prepare(`
        SELECT COALESCE(SUM(debit), 0) as d, COALESCE(SUM(credit), 0) as c
        FROM journal_lines
        WHERE client_eik = ? AND account_code = ? AND entry_date < ?
      `).get(clientEik, code, periodStart);
      openingDebit = opening.d;
      openingCredit = opening.c;
    }

    // Period activity
    let periodDebit = 0;
    let periodCredit = 0;
    if (periodStart && periodEnd) {
      const activity = d.prepare(`
        SELECT COALESCE(SUM(debit), 0) as d, COALESCE(SUM(credit), 0) as c
        FROM journal_lines
        WHERE client_eik = ? AND account_code = ? AND entry_date >= ? AND entry_date <= ?
      `).get(clientEik, code, periodStart, periodEnd);
      periodDebit = activity.d;
      periodCredit = activity.c;
    } else {
      // No period filter: all activity is "period" activity
      const all = d.prepare(`
        SELECT COALESCE(SUM(debit), 0) as d, COALESCE(SUM(credit), 0) as c
        FROM journal_lines
        WHERE client_eik = ? AND account_code = ?
      `).get(clientEik, code);
      periodDebit = all.d;
      periodCredit = all.c;
    }

    // Closing = opening + period
    const closingDebit = openingDebit + periodDebit;
    const closingCredit = openingCredit + periodCredit;

    result.push({
      account_code: code,
      account_name: name,
      opening_debit: parseFloat(openingDebit.toFixed(2)),
      opening_credit: parseFloat(openingCredit.toFixed(2)),
      period_debit: parseFloat(periodDebit.toFixed(2)),
      period_credit: parseFloat(periodCredit.toFixed(2)),
      closing_debit: parseFloat(closingDebit.toFixed(2)),
      closing_credit: parseFloat(closingCredit.toFixed(2)),
    });
  }

  return result;
}

function getGeneralLedger(clientEik, accountCode, opts) {
  const d = getDB();
  opts = opts || {};
  const conditions = ['client_eik = @clientEik', 'account_code = @accountCode'];
  const params = { clientEik, accountCode };

  if (opts.fromDate) {
    conditions.push('entry_date >= @fromDate');
    params.fromDate = opts.fromDate;
  }
  if (opts.toDate) {
    conditions.push('entry_date <= @toDate');
    params.toDate = opts.toDate;
  }

  const where = 'WHERE ' + conditions.join(' AND ');
  const rows = d.prepare(`SELECT * FROM journal_lines ${where} ORDER BY entry_date, entry_id, id`).all(params);

  // Compute running balance
  // Determine account nature
  const firstDigit = String(accountCode).charAt(0);
  const isDebitNature = ['1', '2', '3', '5', '6'].includes(firstDigit);

  let runningBalance = 0;

  // If fromDate specified, compute opening balance (everything before fromDate)
  if (opts.fromDate) {
    const openingParams = { clientEik, accountCode, beforeDate: opts.fromDate };
    const opening = d.prepare(`
      SELECT COALESCE(SUM(debit), 0) as d, COALESCE(SUM(credit), 0) as c
      FROM journal_lines
      WHERE client_eik = @clientEik AND account_code = @accountCode AND entry_date < @beforeDate
    `).get(openingParams);
    runningBalance = isDebitNature ? (opening.d - opening.c) : (opening.c - opening.d);
  }

  const openingBalance = parseFloat(runningBalance.toFixed(2));

  const entries = rows.map(row => {
    if (isDebitNature) {
      runningBalance += (row.debit - row.credit);
    } else {
      runningBalance += (row.credit - row.debit);
    }
    return {
      ...row,
      running_balance: parseFloat(runningBalance.toFixed(2)),
    };
  });

  return { entries, opening_balance: openingBalance };
}

function getAccountStatement(clientEik, accountCode, partnerEik, opts) {
  const d = getDB();
  opts = opts || {};
  const conditions = ['client_eik = @clientEik', 'account_code = @accountCode'];
  const params = { clientEik, accountCode };

  if (partnerEik) {
    conditions.push('partner_eik = @partnerEik');
    params.partnerEik = partnerEik;
  }
  if (opts.fromDate) {
    conditions.push('entry_date >= @fromDate');
    params.fromDate = opts.fromDate;
  }
  if (opts.toDate) {
    conditions.push('entry_date <= @toDate');
    params.toDate = opts.toDate;
  }

  const where = 'WHERE ' + conditions.join(' AND ');
  const rows = d.prepare(`SELECT * FROM journal_lines ${where} ORDER BY entry_date, entry_id, id`).all(params);

  return { entries: rows };
}

function deleteJournalEntriesByInvoice(invoiceId) {
  const d = getDB();
  d.prepare('DELETE FROM journal_lines WHERE invoice_id = ?').run(invoiceId);
}

// ========================
// Journal Entry Headers (opening balances + manual entries)
// ========================

function saveJournalEntryHeader(entryId, clientEik, entryDate, description, documentType, period, linesJson, totalDebit, totalCredit, createdBy) {
  const d = getDB();
  d.prepare(`
    INSERT OR REPLACE INTO journal_entries (entry_id, client_eik, entry_date, description, document_type, period, lines_json, total_debit, total_credit, created_by, created_at)
    VALUES (@entry_id, @client_eik, @entry_date, @description, @document_type, @period, @lines_json, @total_debit, @total_credit, @created_by, datetime('now'))
  `).run({
    entry_id: entryId,
    client_eik: clientEik,
    entry_date: entryDate || null,
    description: description || null,
    document_type: documentType || 'manual',
    period: period || null,
    lines_json: typeof linesJson === 'string' ? linesJson : JSON.stringify(linesJson),
    total_debit: totalDebit || 0,
    total_credit: totalCredit || 0,
    created_by: createdBy || null,
  });
}

function getJournalEntryHeaders(clientEik, documentType, period) {
  const d = getDB();
  const conditions = ['client_eik = @clientEik'];
  const params = { clientEik };
  if (documentType) {
    conditions.push('document_type = @documentType');
    params.documentType = documentType;
  }
  if (period) {
    conditions.push('period = @period');
    params.period = period;
  }
  const where = 'WHERE ' + conditions.join(' AND ');
  return d.prepare(`SELECT * FROM journal_entries ${where} ORDER BY created_at DESC`).all(params);
}

function deleteJournalEntryHeader(entryId) {
  const d = getDB();
  d.prepare('DELETE FROM journal_entries WHERE entry_id = ?').run(entryId);
}

function deleteJournalLinesByEntryId(entryId) {
  const d = getDB();
  d.prepare('DELETE FROM journal_lines WHERE entry_id = ?').run(entryId);
}

// ========================
// Aging Report
// ========================

function getAgingReport(clientEik, accountCode, asOfDate) {
  const d = getDB();

  // FIX 3: Open-item approach — group by partner + entry_id (the original document)
  // For each entry_id, sum all debits and credits to get net balance.
  // If net balance > 0 (still outstanding), age it based on the ORIGINAL entry date.
  // Skip fully settled entries (net balance ≈ 0).
  const rows = d.prepare(`
    SELECT partner_eik, partner_name, entry_id, MIN(entry_date) as original_date,
           COALESCE(SUM(debit), 0) as total_debit, COALESCE(SUM(credit), 0) as total_credit
    FROM journal_lines
    WHERE client_eik = @clientEik AND account_code = @accountCode AND entry_date <= @asOfDate
    GROUP BY partner_eik, partner_name, entry_id
    ORDER BY partner_eik, original_date
  `).all({ clientEik, accountCode, asOfDate });

  // Group by partner
  const partnerMap = {};
  for (const row of rows) {
    const key = row.partner_eik || row.partner_name || '__unknown__';
    if (!partnerMap[key]) {
      partnerMap[key] = {
        partner_name: row.partner_name || 'Неизвестен',
        partner_eik: row.partner_eik || null,
        entries: [],
      };
    }
    partnerMap[key].entries.push(row);
  }

  // 401 (liability): outstanding = credit - debit (positive = we owe)
  // 411 (asset): outstanding = debit - credit (positive = they owe us)
  const isLiability = accountCode === '401' || accountCode === '412' || accountCode === '499';

  const partners = [];
  for (const key of Object.keys(partnerMap)) {
    const p = partnerMap[key];
    let current = 0, days31_60 = 0, days61_90 = 0, over90 = 0;

    for (const entry of p.entries) {
      const outstanding = isLiability
        ? (entry.total_credit - entry.total_debit)
        : (entry.total_debit - entry.total_credit);

      // Skip fully settled entries
      if (Math.abs(outstanding) < 0.005) continue;

      // Age based on original entry date (the document date)
      const entryTime = new Date(entry.original_date).getTime();
      const asOfTime = new Date(asOfDate).getTime();
      const ageDays = Math.floor((asOfTime - entryTime) / (1000 * 60 * 60 * 24));

      if (ageDays <= 30) current += outstanding;
      else if (ageDays <= 60) days31_60 += outstanding;
      else if (ageDays <= 90) days61_90 += outstanding;
      else over90 += outstanding;
    }

    const total = current + days31_60 + days61_90 + over90;
    if (Math.abs(total) < 0.005) continue;

    partners.push({
      partner_name: p.partner_name,
      partner_eik: p.partner_eik,
      total: parseFloat(total.toFixed(2)),
      current: parseFloat(current.toFixed(2)),
      days_31_60: parseFloat(days31_60.toFixed(2)),
      days_61_90: parseFloat(days61_90.toFixed(2)),
      over_90: parseFloat(over90.toFixed(2)),
    });
  }

  const totals = {
    total: parseFloat(partners.reduce((s, p) => s + p.total, 0).toFixed(2)),
    current: parseFloat(partners.reduce((s, p) => s + p.current, 0).toFixed(2)),
    days_31_60: parseFloat(partners.reduce((s, p) => s + p.days_31_60, 0).toFixed(2)),
    days_61_90: parseFloat(partners.reduce((s, p) => s + p.days_61_90, 0).toFixed(2)),
    over_90: parseFloat(partners.reduce((s, p) => s + p.over_90, 0).toFixed(2)),
  };

  return { partners, totals };
}

// ========================
// Cash Flow Statement
// ========================

function getCashFlowData(clientEik, period) {
  const d = getDB();

  const periodStart = period + '-01';
  const [y, m] = period.split('-').map(Number);
  const lastDay = new Date(y, m, 0).getDate();
  const periodEnd = period + '-' + String(lastDay).padStart(2, '0');

  // Previous period end for change calculations
  const prevMonth = m === 1 ? 12 : m - 1;
  const prevYear = m === 1 ? y - 1 : y;
  const prevPeriodEnd = prevYear + '-' + String(prevMonth).padStart(2, '0') + '-' + String(new Date(prevYear, prevMonth, 0).getDate()).padStart(2, '0');

  function sumAccountPeriod(accountPattern, startDate, endDate) {
    return d.prepare(`
      SELECT COALESCE(SUM(debit), 0) as d, COALESCE(SUM(credit), 0) as c
      FROM journal_lines
      WHERE client_eik = @clientEik AND account_code LIKE @pattern AND entry_date >= @startDate AND entry_date <= @endDate
    `).get({ clientEik, pattern: accountPattern, startDate, endDate });
  }

  function balanceAt(accountCode, upToDate) {
    return d.prepare(`
      SELECT COALESCE(SUM(debit), 0) as d, COALESCE(SUM(credit), 0) as c
      FROM journal_lines
      WHERE client_eik = @clientEik AND account_code = @accountCode AND entry_date <= @upToDate
    `).get({ clientEik, accountCode, upToDate });
  }

  function balancePatternAt(pattern, upToDate) {
    return d.prepare(`
      SELECT COALESCE(SUM(debit), 0) as d, COALESCE(SUM(credit), 0) as c
      FROM journal_lines
      WHERE client_eik = @clientEik AND account_code LIKE @pattern AND entry_date <= @upToDate
    `).get({ clientEik, pattern, upToDate });
  }

  // Net profit = revenue (7xx net credit) - expenses (6xx net debit)
  const rev = sumAccountPeriod('7%', periodStart, periodEnd);
  const exp = sumAccountPeriod('6%', periodStart, periodEnd);
  const netProfit = (rev.c - rev.d) - (exp.d - exp.c);

  // Depreciation (603) — add back
  const depr = sumAccountPeriod('603', periodStart, periodEnd);
  const depreciation = depr.d - depr.c;

  // Change in receivables (411): increase = cash outflow
  const recv_now = balanceAt('411', periodEnd);
  const recv_prev = balanceAt('411', prevPeriodEnd);
  const receivablesChange = -((recv_now.d - recv_now.c) - (recv_prev.d - recv_prev.c));

  // Change in payables (401): increase = cash inflow
  const pay_now = balanceAt('401', periodEnd);
  const pay_prev = balanceAt('401', prevPeriodEnd);
  const payablesChange = (pay_now.c - pay_now.d) - (pay_prev.c - pay_prev.d);

  // Change in inventory (3xx): increase = cash outflow
  const inv_now = balancePatternAt('3%', periodEnd);
  const inv_prev = balancePatternAt('3%', prevPeriodEnd);
  const inventoryChange = -((inv_now.d - inv_now.c) - (inv_prev.d - inv_prev.c));

  const operatingTotal = parseFloat((netProfit + depreciation + receivablesChange + payablesChange + inventoryChange).toFixed(2));

  // FIX 4: Investing/Financing — only count entries where the counterparty is a cash account (501, 503, 505).
  // This avoids counting non-cash transactions (e.g. assets bought on credit Dt 204 / Ct 401).

  // Helper: get movements for a target account pattern only in entries that also touch a cash account
  function sumCashCounterparty(targetPattern, startDate, endDate) {
    // Find all entry_ids in the period that have a cash account (501, 503, 505) movement
    const cashEntries = d.prepare(`
      SELECT DISTINCT entry_id FROM journal_lines
      WHERE client_eik = @clientEik AND entry_date >= @startDate AND entry_date <= @endDate
        AND (account_code = '501' OR account_code = '503' OR account_code = '505')
    `).all({ clientEik, startDate, endDate });
    if (cashEntries.length === 0) return { d: 0, c: 0 };
    const entryIds = cashEntries.map(e => e.entry_id);
    // Build parameterized IN clause
    const placeholders = entryIds.map((_, i) => '@eid' + i).join(', ');
    const params = { clientEik, pattern: targetPattern, startDate, endDate };
    entryIds.forEach((id, i) => { params['eid' + i] = id; });
    const result = d.prepare(`
      SELECT COALESCE(SUM(debit), 0) as d, COALESCE(SUM(credit), 0) as c
      FROM journal_lines
      WHERE client_eik = @clientEik AND account_code LIKE @pattern
        AND entry_date >= @startDate AND entry_date <= @endDate
        AND entry_id IN (${placeholders})
    `).get(params);
    return result;
  }

  // Investing: fixed assets (2xx excl. 24x amortization) — only cash transactions
  const fa_period = sumCashCounterparty('2%', periodStart, periodEnd);
  // Exclude amortization accounts (24x) from the result — run a separate query
  const fa_amort = sumCashCounterparty('24%', periodStart, periodEnd);
  const assetPurchases = -((fa_period.d - fa_amort.d));
  const assetDisposals = (fa_period.c - fa_amort.c);
  const investingTotal = parseFloat((assetPurchases + assetDisposals).toFixed(2));

  // Financing: loans (151, 152) + capital (101) — only cash transactions
  const loans151 = sumCashCounterparty('151', periodStart, periodEnd);
  const loans152 = sumCashCounterparty('152', periodStart, periodEnd);
  const loansReceived = (loans151.c - loans151.d) + (loans152.c - loans152.d);
  const capital = sumCashCounterparty('101', periodStart, periodEnd);
  const capitalContributions = capital.c - capital.d;
  const financingTotal = parseFloat((loansReceived + capitalContributions).toFixed(2));

  // Cash balances (501 + 503)
  const cash501_open = balanceAt('501', prevPeriodEnd);
  const cash503_open = balanceAt('503', prevPeriodEnd);
  const openingCash = parseFloat(((cash501_open.d - cash501_open.c) + (cash503_open.d - cash503_open.c)).toFixed(2));

  const cash501_close = balanceAt('501', periodEnd);
  const cash503_close = balanceAt('503', periodEnd);
  const closingCash = parseFloat(((cash501_close.d - cash501_close.c) + (cash503_close.d - cash503_close.c)).toFixed(2));

  const netChange = parseFloat((operatingTotal + investingTotal + financingTotal).toFixed(2));

  return {
    period,
    operating: {
      net_profit: parseFloat(netProfit.toFixed(2)),
      depreciation: parseFloat(depreciation.toFixed(2)),
      receivables_change: parseFloat(receivablesChange.toFixed(2)),
      payables_change: parseFloat(payablesChange.toFixed(2)),
      inventory_change: parseFloat(inventoryChange.toFixed(2)),
      total: operatingTotal,
    },
    investing: {
      asset_purchases: parseFloat(assetPurchases.toFixed(2)),
      asset_disposals: parseFloat(assetDisposals.toFixed(2)),
      total: investingTotal,
    },
    financing: {
      loans: parseFloat(loansReceived.toFixed(2)),
      capital: parseFloat(capitalContributions.toFixed(2)),
      total: financingTotal,
    },
    net_change: netChange,
    opening_cash: openingCash,
    closing_cash: closingCash,
  };
}

// ========================
// Accounting Periods
// ========================

function getAccountingPeriods(clientEik) {
  const d = getDB();
  return d.prepare('SELECT * FROM accounting_periods WHERE client_eik = ? ORDER BY period').all(clientEik);
}

function getAccountingPeriod(clientEik, period) {
  const d = getDB();
  return d.prepare('SELECT * FROM accounting_periods WHERE client_eik = ? AND period = ?').get(clientEik, period);
}

function upsertAccountingPeriod(clientEik, period, status, closedBy) {
  const d = getDB();
  d.prepare(`
    INSERT INTO accounting_periods (client_eik, period, status, closed_at, closed_by)
    VALUES (@client_eik, @period, @status, @closed_at, @closed_by)
    ON CONFLICT(client_eik, period) DO UPDATE SET
      status = @status,
      closed_at = @closed_at,
      closed_by = @closed_by
  `).run({
    client_eik: clientEik,
    period: period,
    status: status,
    closed_at: status === 'closed' ? new Date().toISOString() : null,
    closed_by: closedBy || null,
  });
}

function isPeriodClosed(clientEik, period) {
  const d = getDB();
  const row = d.prepare('SELECT status FROM accounting_periods WHERE client_eik = ? AND period = ?').get(clientEik, period);
  return row ? row.status === 'closed' : false;
}

function closeAllPeriodsForYear(clientEik, year, closedBy) {
  const d = getDB();
  // Close all 12 months for the given year
  for (let m = 1; m <= 12; m++) {
    const period = year + '-' + String(m).padStart(2, '0');
    upsertAccountingPeriod(clientEik, period, 'closed', closedBy);
  }
}

function getPeriodsForYear(clientEik, year) {
  const d = getDB();
  return d.prepare("SELECT * FROM accounting_periods WHERE client_eik = ? AND period LIKE ? ORDER BY period")
    .all(clientEik, year + '-%');
}

// ========================
// Payroll
// ========================

function savePayroll(clientEik, period, employeesJson, journalEntryId, createdBy) {
  const d = getDB();
  d.exec(`
    CREATE TABLE IF NOT EXISTS payroll (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      client_eik TEXT NOT NULL REFERENCES clients(eik) ON DELETE CASCADE,
      period TEXT NOT NULL,
      employees_json TEXT,
      journal_entry_id TEXT,
      status TEXT DEFAULT 'posted',
      created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at TEXT DEFAULT (datetime('now')),
      UNIQUE(client_eik, period)
    )
  `);
  d.prepare(`
    INSERT OR REPLACE INTO payroll (client_eik, period, employees_json, journal_entry_id, status, created_by, created_at)
    VALUES (@client_eik, @period, @employees_json, @journal_entry_id, 'posted', @created_by, datetime('now'))
  `).run({
    client_eik: clientEik,
    period: period,
    employees_json: typeof employeesJson === 'string' ? employeesJson : JSON.stringify(employeesJson),
    journal_entry_id: journalEntryId || null,
    created_by: createdBy || null,
  });
}

function getPayroll(clientEik, period) {
  const d = getDB();
  // Ensure table exists (idempotent)
  d.exec(`
    CREATE TABLE IF NOT EXISTS payroll (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      client_eik TEXT NOT NULL REFERENCES clients(eik) ON DELETE CASCADE,
      period TEXT NOT NULL,
      employees_json TEXT,
      journal_entry_id TEXT,
      status TEXT DEFAULT 'posted',
      created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at TEXT DEFAULT (datetime('now')),
      UNIQUE(client_eik, period)
    )
  `);
  const conditions = ['client_eik = @clientEik'];
  const params = { clientEik };
  if (period) {
    conditions.push('period = @period');
    params.period = period;
  }
  const where = 'WHERE ' + conditions.join(' AND ');
  return d.prepare(`SELECT * FROM payroll ${where} ORDER BY period DESC`).all(params);
}

function deletePayroll(clientEik, period) {
  const d = getDB();
  d.prepare('DELETE FROM payroll WHERE client_eik = ? AND period = ?').run(clientEik, period);
}

// ========================
// Email Accounts (IMAP polling)
// ========================

function _decryptAccountPassword(account) {
  if (account && account.imap_password) {
    account.imap_password = decryptSecret(account.imap_password);
  }
  return account;
}

function getEmailAccounts(clientEik) {
  const d = getDB();
  let rows;
  if (clientEik) {
    rows = d.prepare('SELECT * FROM email_accounts WHERE client_eik = ? ORDER BY created_at DESC').all(clientEik);
  } else {
    rows = d.prepare('SELECT * FROM email_accounts ORDER BY created_at DESC').all();
  }
  return rows.map(_decryptAccountPassword);
}

function getAllActiveEmailAccounts() {
  const d = getDB();
  return d.prepare("SELECT * FROM email_accounts WHERE status = 'active'").all().map(_decryptAccountPassword);
}

function getEmailAccountById(id) {
  const d = getDB();
  const row = d.prepare('SELECT * FROM email_accounts WHERE id = ?').get(id);
  return _decryptAccountPassword(row);
}

function addEmailAccount(account) {
  const d = getDB();
  const result = d.prepare(`
    INSERT INTO email_accounts (client_eik, email_address, imap_host, imap_port, imap_user, imap_password, use_tls, folder, poll_interval_minutes, status)
    VALUES (@client_eik, @email_address, @imap_host, @imap_port, @imap_user, @imap_password, @use_tls, @folder, @poll_interval_minutes, @status)
  `).run({
    client_eik: account.client_eik,
    email_address: account.email_address,
    imap_host: account.imap_host,
    imap_port: account.imap_port || 993,
    imap_user: account.imap_user,
    imap_password: encryptSecret(account.imap_password),
    use_tls: account.use_tls != null ? account.use_tls : 1,
    folder: account.folder || 'INBOX',
    poll_interval_minutes: account.poll_interval_minutes || 15,
    status: account.status || 'active',
  });
  return result.lastInsertRowid;
}

function updateEmailAccount(id, updates) {
  const d = getDB();
  const allowed = ['email_address', 'imap_host', 'imap_port', 'imap_user', 'imap_password', 'use_tls', 'folder', 'poll_interval_minutes', 'status', 'client_eik'];
  const setClauses = [];
  const params = { id };
  for (const key of allowed) {
    if (updates[key] !== undefined) {
      setClauses.push(`${key} = @${key}`);
      // Encrypt password before storing
      params[key] = key === 'imap_password' ? encryptSecret(updates[key]) : updates[key];
    }
  }
  if (setClauses.length === 0) return;
  d.prepare(`UPDATE email_accounts SET ${setClauses.join(', ')} WHERE id = @id`).run(params);
}

function deleteEmailAccount(id) {
  const d = getDB();
  d.prepare('DELETE FROM email_accounts WHERE id = ?').run(id);
}

function updateLastPollTime(id) {
  const d = getDB();
  d.prepare("UPDATE email_accounts SET last_poll_at = datetime('now') WHERE id = ?").run(id);
}

// ========================
// Fixed Assets — Depreciation Methods Registry
// ========================

/**
 * Depreciation methods registry (map pattern — no if/else chains).
 * Each method: function(asset, periodIndex) → monthly amount.
 * periodIndex = number of months already depreciated (0-based).
 */
const DEPRECIATION_METHODS = {
  linear: function(asset, _periodIndex) {
    const base = (Number(asset.acquisition_value) || 0) - (Number(asset.residual_value) || 0);
    const months = Number(asset.useful_life_months) || 1;
    return Math.round((base / months) * 100) / 100;
  },
  declining_balance: function(asset, periodIndex) {
    const acquisitionValue = Number(asset.acquisition_value) || 0;
    const residualValue = Number(asset.residual_value) || 0;
    const usefulLifeMonths = Number(asset.useful_life_months) || 1;
    const usefulLifeYears = usefulLifeMonths / 12;
    const annualRate = 2 / usefulLifeYears; // Double declining balance rate
    const accumulated = Number(asset.accumulated_depreciation) || 0;
    const depreciableBase = acquisitionValue - residualValue;
    const bookValue = depreciableBase - accumulated;
    if (bookValue <= 0) return 0;

    const remainingMonths = usefulLifeMonths - periodIndex;
    if (remainingMonths <= 0) return 0;

    // Declining balance monthly amount
    const decliningMonthly = Math.round((bookValue * annualRate / 12) * 100) / 100;
    // Straight-line monthly from remaining
    const linearMonthly = Math.round((bookValue / remainingMonths) * 100) / 100;

    // Switch to linear when linear produces a higher amount (standard practice)
    return Math.max(decliningMonthly, linearMonthly);
  },
};

function calculateMonthlyDepreciation(asset, periodIndex) {
  const method = DEPRECIATION_METHODS[asset.depreciation_method] || DEPRECIATION_METHODS.linear;
  return method(asset, periodIndex || 0);
}

/**
 * Calculate tax depreciation amount using the tax rate from ЗКПО.
 * Tax depreciation uses a fixed annual rate applied to the remaining book value.
 */
function calculateTaxDepreciation(asset) {
  const taxRate = Number(asset.tax_depreciation_rate);
  if (!taxRate || taxRate <= 0) return null;
  const acquisitionValue = Number(asset.acquisition_value) || 0;
  const residualValue = Number(asset.residual_value) || 0;
  const accumulated = Number(asset.tax_accumulated_depreciation) || Number(asset.accumulated_depreciation) || 0;
  const depreciableBase = acquisitionValue - residualValue;
  const bookValue = depreciableBase - accumulated;
  if (bookValue <= 0) return 0;
  const annualAmount = Math.round(bookValue * (taxRate / 100) * 100) / 100;
  return Math.round((annualAmount / 12) * 100) / 100;
}

function insertFixedAsset(asset) {
  const d = getDB();
  const monthlyDepr = calculateMonthlyDepreciation(asset, 0);
  const result = d.prepare(`
    INSERT INTO fixed_assets (client_eik, asset_code, name, category, account_code, amortization_account,
      acquisition_date, acquisition_value, useful_life_months, depreciation_method, monthly_depreciation,
      accumulated_depreciation, residual_value, status, invoice_id, notes,
      tax_depreciation_rate, tax_accumulated_depreciation)
    VALUES (@client_eik, @asset_code, @name, @category, @account_code, @amortization_account,
      @acquisition_date, @acquisition_value, @useful_life_months, @depreciation_method, @monthly_depreciation,
      @accumulated_depreciation, @residual_value, @status, @invoice_id, @notes,
      @tax_depreciation_rate, @tax_accumulated_depreciation)
  `).run({
    client_eik: normalizeRequiredText(asset.client_eik),
    asset_code: normalizeNullableText(asset.asset_code),
    name: normalizeRequiredText(asset.name),
    category: normalizeRequiredText(asset.category),
    account_code: normalizeRequiredText(asset.account_code),
    amortization_account: normalizeNullableText(asset.amortization_account),
    acquisition_date: normalizeRequiredText(asset.acquisition_date),
    acquisition_value: Number(asset.acquisition_value) || 0,
    useful_life_months: Number(asset.useful_life_months) || 1,
    depreciation_method: asset.depreciation_method || 'linear',
    monthly_depreciation: monthlyDepr,
    accumulated_depreciation: Number(asset.accumulated_depreciation) || 0,
    residual_value: Number(asset.residual_value) || 0,
    status: asset.status || 'active',
    invoice_id: normalizeNullableText(asset.invoice_id),
    notes: normalizeNullableText(asset.notes),
    tax_depreciation_rate: asset.tax_depreciation_rate != null ? Number(asset.tax_depreciation_rate) : null,
    tax_accumulated_depreciation: Number(asset.tax_accumulated_depreciation) || 0,
  });
  return d.prepare('SELECT * FROM fixed_assets WHERE id = ?').get(result.lastInsertRowid);
}

function getFixedAssets(clientEik, filters = {}) {
  const d = getDB();
  const conditions = ['client_eik = @client_eik'];
  const params = { client_eik: normalizeRequiredText(clientEik) };

  if (filters.status) {
    conditions.push('status = @status');
    params.status = filters.status;
  }
  if (filters.category) {
    conditions.push('category = @category');
    params.category = filters.category;
  }

  const where = conditions.length > 0 ? 'WHERE ' + conditions.join(' AND ') : '';
  return d.prepare(`SELECT * FROM fixed_assets ${where} ORDER BY acquisition_date DESC, id DESC`).all(params);
}

function getFixedAsset(id) {
  const d = getDB();
  return d.prepare('SELECT * FROM fixed_assets WHERE id = ?').get(id) || null;
}

function updateFixedAsset(id, updates) {
  const d = getDB();
  const current = d.prepare('SELECT * FROM fixed_assets WHERE id = ?').get(id);
  if (!current) return null;

  const merged = { ...current, ...updates };
  const monthlyDepr = calculateMonthlyDepreciation(merged, 0);

  d.prepare(`
    UPDATE fixed_assets SET
      asset_code = @asset_code, name = @name, category = @category,
      account_code = @account_code, amortization_account = @amortization_account,
      acquisition_date = @acquisition_date, acquisition_value = @acquisition_value,
      useful_life_months = @useful_life_months, depreciation_method = @depreciation_method,
      monthly_depreciation = @monthly_depreciation, accumulated_depreciation = @accumulated_depreciation,
      residual_value = @residual_value, status = @status, disposed_date = @disposed_date,
      invoice_id = @invoice_id, notes = @notes,
      tax_depreciation_rate = @tax_depreciation_rate, tax_accumulated_depreciation = @tax_accumulated_depreciation
    WHERE id = @id
  `).run({
    id: id,
    asset_code: normalizeNullableText(merged.asset_code),
    name: normalizeRequiredText(merged.name),
    category: normalizeRequiredText(merged.category),
    account_code: normalizeRequiredText(merged.account_code),
    amortization_account: normalizeNullableText(merged.amortization_account),
    acquisition_date: normalizeRequiredText(merged.acquisition_date),
    acquisition_value: Number(merged.acquisition_value) || 0,
    useful_life_months: Number(merged.useful_life_months) || 1,
    depreciation_method: merged.depreciation_method || 'linear',
    monthly_depreciation: monthlyDepr,
    accumulated_depreciation: Number(merged.accumulated_depreciation) || 0,
    residual_value: Number(merged.residual_value) || 0,
    status: merged.status || 'active',
    disposed_date: normalizeNullableText(merged.disposed_date),
    invoice_id: normalizeNullableText(merged.invoice_id),
    notes: normalizeNullableText(merged.notes),
    tax_depreciation_rate: merged.tax_depreciation_rate != null ? Number(merged.tax_depreciation_rate) : null,
    tax_accumulated_depreciation: Number(merged.tax_accumulated_depreciation) || 0,
  });

  return d.prepare('SELECT * FROM fixed_assets WHERE id = ?').get(id);
}

function disposeFixedAsset(id, date, saleAmount) {
  const d = getDB();
  const asset = d.prepare('SELECT * FROM fixed_assets WHERE id = ?').get(id);
  if (!asset) return null;

  d.prepare(`
    UPDATE fixed_assets SET status = 'disposed', disposed_date = ? WHERE id = ?
  `).run(date || new Date().toISOString().slice(0, 10), id);

  return d.prepare('SELECT * FROM fixed_assets WHERE id = ?').get(id);
}

function getDepreciationLog(clientEik, period) {
  const d = getDB();
  if (period) {
    return d.prepare('SELECT dl.*, fa.name as asset_name, fa.account_code, fa.amortization_account FROM depreciation_log dl JOIN fixed_assets fa ON dl.asset_id = fa.id WHERE dl.client_eik = ? AND dl.period = ? ORDER BY dl.created_at DESC').all(clientEik, period);
  }
  return d.prepare('SELECT dl.*, fa.name as asset_name, fa.account_code, fa.amortization_account FROM depreciation_log dl JOIN fixed_assets fa ON dl.asset_id = fa.id WHERE dl.client_eik = ? ORDER BY dl.period DESC, dl.created_at DESC').all(clientEik);
}

function insertDepreciationLogEntry(clientEik, assetId, period, amount, entryId, taxAmount) {
  const d = getDB();
  return d.prepare(`
    INSERT OR REPLACE INTO depreciation_log (client_eik, asset_id, period, amount, entry_id, tax_amount)
    VALUES (@client_eik, @asset_id, @period, @amount, @entry_id, @tax_amount)
  `).run({
    client_eik: clientEik,
    asset_id: assetId,
    period: period,
    amount: amount,
    entry_id: entryId || null,
    tax_amount: taxAmount != null ? taxAmount : null,
  });
}

function isDepreciationCalculated(clientEik, period) {
  const d = getDB();
  const row = d.prepare('SELECT COUNT(*) as count FROM depreciation_log WHERE client_eik = ? AND period = ?').get(clientEik, period);
  return row.count > 0;
}

// ========================
// Bank Connections (Open Banking / PSD2 stub)
// ========================

function getBankConnections(clientEik) {
  const d = getDB();
  return d.prepare('SELECT * FROM bank_connections WHERE client_eik = ? ORDER BY created_at DESC').all(clientEik);
}

function getBankConnection(id) {
  const d = getDB();
  return d.prepare('SELECT * FROM bank_connections WHERE id = ?').get(id) || null;
}

function addBankConnection(data) {
  const d = getDB();
  return d.prepare(`
    INSERT INTO bank_connections (client_eik, bank_name, bank_bic, iban, provider, api_key_encrypted, status)
    VALUES (@client_eik, @bank_name, @bank_bic, @iban, @provider, @api_key_encrypted, @status)
  `).run({
    client_eik: data.client_eik,
    bank_name: data.bank_name,
    bank_bic: data.bank_bic || null,
    iban: data.iban || null,
    provider: data.provider || 'manual',
    api_key_encrypted: data.api_key_encrypted || null,
    status: data.status || 'pending',
  });
}

function deleteBankConnection(id) {
  const d = getDB();
  return d.prepare('DELETE FROM bank_connections WHERE id = ?').run(id);
}

function updateBankConnectionSync(id, status, lastSync) {
  const d = getDB();
  return d.prepare('UPDATE bank_connections SET status = ?, last_sync = ? WHERE id = ?').run(status, lastSync, id);
}

// ========================
// НАП E-Filing (stub)
// ========================

function getNapFilings(clientEik, filters) {
  const d = getDB();
  const conditions = ['client_eik = @client_eik'];
  const params = { client_eik: clientEik };
  if (filters && filters.filing_type) {
    conditions.push('filing_type = @filing_type');
    params.filing_type = filters.filing_type;
  }
  if (filters && filters.year) {
    conditions.push('year = @year');
    params.year = filters.year;
  }
  if (filters && filters.status) {
    conditions.push('status = @status');
    params.status = filters.status;
  }
  const where = conditions.join(' AND ');
  return d.prepare(`SELECT * FROM nap_filings WHERE ${where} ORDER BY created_at DESC`).all(params);
}

function getNapFiling(id) {
  const d = getDB();
  return d.prepare('SELECT * FROM nap_filings WHERE id = ?').get(id) || null;
}

function insertNapFiling(data) {
  const d = getDB();
  return d.prepare(`
    INSERT INTO nap_filings (client_eik, filing_type, period, year, status, submission_id, submitted_at, response_data, created_by)
    VALUES (@client_eik, @filing_type, @period, @year, @status, @submission_id, @submitted_at, @response_data, @created_by)
  `).run({
    client_eik: data.client_eik,
    filing_type: data.filing_type,
    period: data.period || null,
    year: data.year || null,
    status: data.status || 'draft',
    submission_id: data.submission_id || null,
    submitted_at: data.submitted_at || null,
    response_data: data.response_data || null,
    created_by: data.created_by || null,
  });
}

function updateNapFiling(id, updates) {
  const d = getDB();
  const current = d.prepare('SELECT * FROM nap_filings WHERE id = ?').get(id);
  if (!current) return null;
  const merged = { ...current, ...updates };
  d.prepare(`
    UPDATE nap_filings SET
      status = @status,
      submission_id = @submission_id,
      submitted_at = @submitted_at,
      response_data = @response_data
    WHERE id = @id
  `).run({
    id: id,
    status: merged.status,
    submission_id: merged.submission_id || null,
    submitted_at: merged.submitted_at || null,
    response_data: merged.response_data || null,
  });
  return d.prepare('SELECT * FROM nap_filings WHERE id = ?').get(id);
}

// ========================
// Messaging Log (Viber/WhatsApp)
// ========================

function insertMessagingLog(data) {
  const d = getDB();
  const result = d.prepare(`
    INSERT INTO messaging_log (platform, sender, message_type, client_eik, invoice_id, status, error_message)
    VALUES (@platform, @sender, @message_type, @client_eik, @invoice_id, @status, @error_message)
  `).run({
    platform: data.platform,
    sender: data.sender || null,
    message_type: data.message_type || null,
    client_eik: data.client_eik || null,
    invoice_id: data.invoice_id || null,
    status: data.status || 'received',
    error_message: data.error_message || null,
  });
  return result.lastInsertRowid;
}

function getMessagingLogs(clientEik, limit) {
  const d = getDB();
  const max = limit || 100;
  if (clientEik) {
    return d.prepare('SELECT * FROM messaging_log WHERE client_eik = ? ORDER BY created_at DESC LIMIT ?').all(clientEik, max);
  }
  return d.prepare('SELECT * FROM messaging_log ORDER BY created_at DESC LIMIT ?').all(max);
}

function updateMessagingLog(id, updates) {
  const d = getDB();
  const setClauses = [];
  const params = { id };
  if (updates.status !== undefined) { setClauses.push('status = @status'); params.status = updates.status; }
  if (updates.invoice_id !== undefined) { setClauses.push('invoice_id = @invoice_id'); params.invoice_id = updates.invoice_id; }
  if (updates.error_message !== undefined) { setClauses.push('error_message = @error_message'); params.error_message = updates.error_message; }
  if (setClauses.length === 0) return;
  d.prepare(`UPDATE messaging_log SET ${setClauses.join(', ')} WHERE id = @id`).run(params);
}

// ========================
// Report Schedules
// ========================

function getReportSchedules(clientEik) {
  const d = getDB();
  if (clientEik) {
    return d.prepare('SELECT * FROM report_schedules WHERE client_eik = ? ORDER BY created_at DESC').all(clientEik);
  }
  return d.prepare('SELECT * FROM report_schedules ORDER BY created_at DESC').all();
}

function getReportSchedule(id) {
  const d = getDB();
  return d.prepare('SELECT * FROM report_schedules WHERE id = ?').get(id) || null;
}

function insertReportSchedule(data) {
  const d = getDB();
  const result = d.prepare(`
    INSERT INTO report_schedules (client_eik, report_type, frequency, recipients, format, enabled, next_run, created_by)
    VALUES (@client_eik, @report_type, @frequency, @recipients, @format, @enabled, @next_run, @created_by)
  `).run({
    client_eik: data.client_eik,
    report_type: data.report_type,
    frequency: data.frequency || 'monthly',
    recipients: data.recipients || null,
    format: data.format || 'excel',
    enabled: data.enabled != null ? data.enabled : 1,
    next_run: data.next_run || null,
    created_by: data.created_by || null,
  });
  return result.lastInsertRowid;
}

function updateReportSchedule(id, updates) {
  const d = getDB();
  const current = d.prepare('SELECT * FROM report_schedules WHERE id = ?').get(id);
  if (!current) return null;
  const merged = { ...current, ...updates };
  d.prepare(`
    UPDATE report_schedules SET
      report_type = @report_type,
      frequency = @frequency,
      recipients = @recipients,
      format = @format,
      enabled = @enabled,
      next_run = @next_run,
      last_sent = @last_sent
    WHERE id = @id
  `).run({
    id: id,
    report_type: merged.report_type,
    frequency: merged.frequency,
    recipients: merged.recipients,
    format: merged.format,
    enabled: merged.enabled,
    next_run: merged.next_run || null,
    last_sent: merged.last_sent || null,
  });
  return d.prepare('SELECT * FROM report_schedules WHERE id = ?').get(id);
}

function deleteReportSchedule(id) {
  const d = getDB();
  return d.prepare('DELETE FROM report_schedules WHERE id = ?').run(id);
}

function getDueReportSchedules(nowISO) {
  const d = getDB();
  return d.prepare(`
    SELECT * FROM report_schedules
    WHERE enabled = 1
      AND next_run IS NOT NULL
      AND next_run <= ?
    ORDER BY next_run ASC
  `).all(nowISO);
}

function calculateNextRun(frequency, fromDate) {
  const d = fromDate ? new Date(fromDate) : new Date();
  switch (frequency) {
    case 'daily':
      d.setDate(d.getDate() + 1);
      d.setHours(8, 0, 0, 0);
      break;
    case 'weekly':
      d.setDate(d.getDate() + 7);
      d.setHours(8, 0, 0, 0);
      break;
    case 'monthly':
    default:
      d.setMonth(d.getMonth() + 1);
      d.setDate(1);
      d.setHours(8, 0, 0, 0);
      break;
  }
  return d.toISOString();
}

// ========================
// Close (for testing / cleanup)
// ========================

function closeDB() {
  if (db) {
    db.close();
    db = null;
  }
}

// --- EIK checksum validation (Bulgarian company ID) ---
function validateEIK(eik) {
  const s = String(eik || '').replace(/\s+/g, '').trim();
  if (!/^\d{9}$/.test(s) && !/^\d{13}$/.test(s)) {
    return { valid: false, error: 'ЕИК трябва да бъде 9 или 13 цифри.' };
  }
  const digits = s.split('').map(Number);

  // --- Validate EIK-9 (first 9 digits) ---
  const weights1 = [1, 2, 3, 4, 5, 6, 7, 8];
  let sum = 0;
  for (let i = 0; i < 8; i++) sum += digits[i] * weights1[i];
  let remainder = sum % 11;
  let checkDigit;
  if (remainder < 10) {
    checkDigit = remainder;
  } else {
    // Second pass with weights [3,4,5,6,7,8,9,10]
    const weights2 = [3, 4, 5, 6, 7, 8, 9, 10];
    sum = 0;
    for (let i = 0; i < 8; i++) sum += digits[i] * weights2[i];
    remainder = sum % 11;
    checkDigit = remainder < 10 ? remainder : 0;
  }
  if (digits[8] !== checkDigit) {
    return { valid: false, error: 'Невалиден ЕИК — грешна контролна цифра.' };
  }

  // --- Validate EIK-13 extra digits if present ---
  if (s.length === 13) {
    const weights13a = [2, 7, 3, 5];
    let sum13 = 0;
    for (let i = 0; i < 4; i++) sum13 += digits[8 + i] * weights13a[i];
    let rem13 = sum13 % 11;
    let checkDigit13;
    if (rem13 < 10) {
      checkDigit13 = rem13;
    } else {
      const weights13b = [4, 9, 5, 7];
      sum13 = 0;
      for (let i = 0; i < 4; i++) sum13 += digits[8 + i] * weights13b[i];
      rem13 = sum13 % 11;
      checkDigit13 = rem13 < 10 ? rem13 : 0;
    }
    if (digits[12] !== checkDigit13) {
      return { valid: false, error: 'Невалиден ЕИК — грешна контролна цифра.' };
    }
  }

  return { valid: true };
}

// ========================
// Tax Adjustments (Corporate Income Tax)
// ========================

function getTaxAdjustments(clientEik, year) {
  const d = getDB();
  return d.prepare('SELECT * FROM tax_adjustments WHERE client_eik = ? AND year = ? ORDER BY id').all(clientEik, year);
}

function saveTaxAdjustments(clientEik, year, adjustments) {
  const d = getDB();
  const insertTx = d.transaction(() => {
    // Clear existing adjustments for this client+year
    d.prepare('DELETE FROM tax_adjustments WHERE client_eik = ? AND year = ?').run(clientEik, year);
    // Insert new adjustments
    const stmt = d.prepare('INSERT INTO tax_adjustments (client_eik, year, type, description, amount) VALUES (?, ?, ?, ?, ?)');
    for (const adj of adjustments) {
      stmt.run(clientEik, year, adj.type, adj.description || '', adj.amount || 0);
    }
    return adjustments.length;
  });
  return insertTx();
}

function deleteTaxAdjustment(id) {
  const d = getDB();
  return d.prepare('DELETE FROM tax_adjustments WHERE id = ?').run(id);
}

// ========================
// CRM: Client Documents
// ========================

function getClientDocuments(clientEik) {
  const d = getDB();
  return d.prepare('SELECT * FROM client_documents WHERE client_eik = ? ORDER BY created_at DESC').all(clientEik);
}

function addClientDocument({ client_eik, name, type, content_base64, uploaded_by }) {
  const d = getDB();
  return d.prepare(`
    INSERT INTO client_documents (client_eik, name, type, content_base64, uploaded_by)
    VALUES (@client_eik, @name, @type, @content_base64, @uploaded_by)
  `).run({
    client_eik,
    name: normalizeRequiredText(name),
    type: normalizeNullableText(type),
    content_base64: content_base64 || null,
    uploaded_by: uploaded_by || null,
  });
}

function deleteClientDocument(id) {
  const d = getDB();
  return d.prepare('DELETE FROM client_documents WHERE id = ?').run(id);
}

function getClientDocument(id) {
  const d = getDB();
  return d.prepare('SELECT * FROM client_documents WHERE id = ?').get(id) || null;
}

// ========================
// CRM: Client Communications
// ========================

function getClientCommunications(clientEik) {
  const d = getDB();
  return d.prepare('SELECT * FROM client_communications WHERE client_eik = ? ORDER BY created_at DESC').all(clientEik);
}

function addClientCommunication({ client_eik, type, subject, content, user_id }) {
  const d = getDB();
  return d.prepare(`
    INSERT INTO client_communications (client_eik, type, subject, content, user_id)
    VALUES (@client_eik, @type, @subject, @content, @user_id)
  `).run({
    client_eik,
    type: normalizeNullableText(type) || 'note',
    subject: normalizeNullableText(subject),
    content: normalizeNullableText(content),
    user_id: user_id || null,
  });
}

function deleteClientCommunication(id) {
  const d = getDB();
  return d.prepare('DELETE FROM client_communications WHERE id = ?').run(id);
}

function getClientCommunication(id) {
  const d = getDB();
  return d.prepare('SELECT * FROM client_communications WHERE id = ?').get(id) || null;
}

// ========================
// HR: Employees
// ========================

function getEmployees(clientEik, includeInactive) {
  const d = getDB();
  if (includeInactive) {
    return d.prepare('SELECT * FROM employees WHERE client_eik = ? ORDER BY name').all(clientEik);
  }
  return d.prepare("SELECT * FROM employees WHERE client_eik = ? AND status = 'active' ORDER BY name").all(clientEik);
}

function getEmployee(id) {
  const d = getDB();
  return d.prepare('SELECT * FROM employees WHERE id = ?').get(id) || null;
}

function createEmployee({ client_eik, name, egn, position, hire_date, contract_type, base_salary, status, email, phone, address }) {
  const d = getDB();
  return d.prepare(`
    INSERT INTO employees (client_eik, name, egn, position, hire_date, contract_type, base_salary, status, email, phone, address)
    VALUES (@client_eik, @name, @egn, @position, @hire_date, @contract_type, @base_salary, @status, @email, @phone, @address)
  `).run({
    client_eik,
    name: normalizeRequiredText(name),
    egn: normalizeNullableText(egn),
    position: normalizeNullableText(position),
    hire_date: normalizeNullableText(hire_date),
    contract_type: normalizeNullableText(contract_type) || 'permanent',
    base_salary: base_salary != null ? base_salary : null,
    status: normalizeNullableText(status) || 'active',
    email: normalizeNullableText(email),
    phone: normalizeNullableText(phone),
    address: normalizeNullableText(address),
  });
}

function updateEmployee(id, { name, egn, position, hire_date, contract_type, base_salary, status, email, phone, address }) {
  const d = getDB();
  return d.prepare(`
    UPDATE employees SET
      name = @name, egn = @egn, position = @position,
      hire_date = @hire_date, contract_type = @contract_type,
      base_salary = @base_salary, status = @status,
      email = @email, phone = @phone, address = @address
    WHERE id = @id
  `).run({
    id,
    name: normalizeRequiredText(name),
    egn: normalizeNullableText(egn),
    position: normalizeNullableText(position),
    hire_date: normalizeNullableText(hire_date),
    contract_type: normalizeNullableText(contract_type) || 'permanent',
    base_salary: base_salary != null ? base_salary : null,
    status: normalizeNullableText(status) || 'active',
    email: normalizeNullableText(email),
    phone: normalizeNullableText(phone),
    address: normalizeNullableText(address),
  });
}

function deleteEmployee(id) {
  const d = getDB();
  return d.prepare('DELETE FROM employees WHERE id = ?').run(id);
}

// ========================
// HR: Leave Requests
// ========================

function getLeaveRequests(clientEik, filters) {
  const d = getDB();
  let sql = 'SELECT lr.*, e.name as employee_name FROM leave_requests lr JOIN employees e ON lr.employee_id = e.id WHERE lr.client_eik = ?';
  const params = [clientEik];
  if (filters && filters.employee_id) {
    sql += ' AND lr.employee_id = ?';
    params.push(filters.employee_id);
  }
  if (filters && filters.status) {
    sql += ' AND lr.status = ?';
    params.push(filters.status);
  }
  sql += ' ORDER BY lr.created_at DESC';
  return d.prepare(sql).all(...params);
}

function getLeaveRequest(id) {
  const d = getDB();
  return d.prepare('SELECT lr.*, e.name as employee_name FROM leave_requests lr JOIN employees e ON lr.employee_id = e.id WHERE lr.id = ?').get(id) || null;
}

function createLeaveRequest({ employee_id, client_eik, type, start_date, end_date, days, notes }) {
  const d = getDB();
  return d.prepare(`
    INSERT INTO leave_requests (employee_id, client_eik, type, start_date, end_date, days, notes)
    VALUES (@employee_id, @client_eik, @type, @start_date, @end_date, @days, @notes)
  `).run({
    employee_id,
    client_eik,
    type: normalizeNullableText(type) || 'paid',
    start_date: normalizeNullableText(start_date),
    end_date: normalizeNullableText(end_date),
    days: days || null,
    notes: normalizeNullableText(notes),
  });
}

function approveLeaveRequest(id, approvedBy) {
  const d = getDB();
  return d.prepare("UPDATE leave_requests SET status = 'approved', approved_by = ? WHERE id = ?").run(approvedBy, id);
}

function rejectLeaveRequest(id) {
  const d = getDB();
  return d.prepare("UPDATE leave_requests SET status = 'rejected' WHERE id = ?").run(id);
}

function deleteLeaveRequest(id) {
  const d = getDB();
  return d.prepare('DELETE FROM leave_requests WHERE id = ?').run(id);
}

// ========================
// Tasks / Calendar
// ========================

function getTasks(filters) {
  const d = getDB();
  let sql = 'SELECT t.*, u.email as assigned_email, u.name as assigned_name FROM tasks t LEFT JOIN users u ON t.assigned_to = u.id WHERE 1=1';
  const params = [];
  if (filters && filters.client_eik) {
    sql += ' AND t.client_eik = ?';
    params.push(filters.client_eik);
  }
  if (filters && filters.status) {
    sql += ' AND t.status = ?';
    params.push(filters.status);
  }
  if (filters && filters.assigned_to) {
    sql += ' AND t.assigned_to = ?';
    params.push(filters.assigned_to);
  }
  if (filters && filters.priority) {
    sql += ' AND t.priority = ?';
    params.push(filters.priority);
  }
  sql += " ORDER BY CASE t.priority WHEN 'high' THEN 1 WHEN 'medium' THEN 2 WHEN 'low' THEN 3 ELSE 4 END, t.due_date ASC";
  return d.prepare(sql).all(...params);
}

function getTask(id) {
  const d = getDB();
  return d.prepare('SELECT t.*, u.email as assigned_email, u.name as assigned_name FROM tasks t LEFT JOIN users u ON t.assigned_to = u.id WHERE t.id = ?').get(id) || null;
}

function createTask({ client_eik, title, description, due_date, assigned_to, priority, recurring, created_by }) {
  const d = getDB();
  return d.prepare(`
    INSERT INTO tasks (client_eik, title, description, due_date, assigned_to, priority, recurring, created_by)
    VALUES (@client_eik, @title, @description, @due_date, @assigned_to, @priority, @recurring, @created_by)
  `).run({
    client_eik: normalizeNullableText(client_eik),
    title: normalizeRequiredText(title),
    description: normalizeNullableText(description),
    due_date: normalizeNullableText(due_date),
    assigned_to: assigned_to || null,
    priority: normalizeNullableText(priority) || 'medium',
    recurring: normalizeNullableText(recurring),
    created_by: created_by || null,
  });
}

function updateTask(id, { client_eik, title, description, due_date, assigned_to, status, priority, recurring }) {
  const d = getDB();
  return d.prepare(`
    UPDATE tasks SET
      client_eik = @client_eik, title = @title, description = @description,
      due_date = @due_date, assigned_to = @assigned_to, status = @status,
      priority = @priority, recurring = @recurring
    WHERE id = @id
  `).run({
    id,
    client_eik: normalizeNullableText(client_eik),
    title: normalizeRequiredText(title),
    description: normalizeNullableText(description),
    due_date: normalizeNullableText(due_date),
    assigned_to: assigned_to || null,
    status: normalizeNullableText(status) || 'pending',
    priority: normalizeNullableText(priority) || 'medium',
    recurring: normalizeNullableText(recurring),
  });
}

function completeTask(id) {
  const d = getDB();
  return d.prepare("UPDATE tasks SET status = 'completed', completed_at = datetime('now') WHERE id = ?").run(id);
}

function deleteTask(id) {
  const d = getDB();
  return d.prepare('DELETE FROM tasks WHERE id = ?').run(id);
}

function getUpcomingTasks(clientEik, days) {
  const d = getDB();
  const daysLimit = days || 14;
  let sql = "SELECT t.*, u.email as assigned_email, u.name as assigned_name FROM tasks t LEFT JOIN users u ON t.assigned_to = u.id WHERE t.status != 'completed' AND t.due_date IS NOT NULL AND t.due_date <= date('now', '+' || ? || ' days')";
  const params = [daysLimit];
  if (clientEik) {
    sql += ' AND t.client_eik = ?';
    params.push(clientEik);
  }
  sql += ' ORDER BY t.due_date ASC';
  return d.prepare(sql).all(...params);
}

// ========================
// Job Queue
// ========================

function createJob(type, clientEik, totalItems, createdBy) {
  const stmt = getDB().prepare(`INSERT INTO job_queue (type, status, client_eik, created_by, total_items) VALUES (?, 'pending', ?, ?, ?)`);
  return stmt.run(type, clientEik, createdBy, totalItems);
}

function getJob(jobId) {
  return getDB().prepare('SELECT * FROM job_queue WHERE id = ?').get(jobId);
}

function getJobsByClient(clientEik, limit) {
  return getDB().prepare('SELECT * FROM job_queue WHERE client_eik = ? ORDER BY created_at DESC LIMIT ?').all(clientEik, limit || 20);
}

function updateJobProgress(jobId, processed, successful, failed) {
  getDB().prepare(`UPDATE job_queue SET processed_items = ?, successful_items = ?, failed_items = ?, status = 'processing', updated_at = datetime('now') WHERE id = ?`).run(processed, successful, failed, jobId);
}

function completeJob(jobId, resultsJson) {
  getDB().prepare(`UPDATE job_queue SET status = 'completed', results_json = ?, updated_at = datetime('now') WHERE id = ?`).run(JSON.stringify(resultsJson), jobId);
}

function failJob(jobId, error) {
  getDB().prepare(`UPDATE job_queue SET status = 'failed', error = ?, updated_at = datetime('now') WHERE id = ?`).run(error, jobId);
}

// ========================
// NetSuite Sync Log
// ========================

function insertNetsuiteSyncLog(invoiceId, status, netsuiteId, error) {
  const d = getDB();
  const syncedAt = status === 'synced' ? new Date().toISOString() : null;
  return d.prepare(`
    INSERT INTO netsuite_sync_log (invoice_id, netsuite_id, status, error, synced_at)
    VALUES (?, ?, ?, ?, ?)
  `).run(invoiceId, netsuiteId || null, status, error || null, syncedAt);
}

function updateNetsuiteSyncLog(id, status, netsuiteId, error) {
  const d = getDB();
  const syncedAt = status === 'synced' ? new Date().toISOString() : null;
  return d.prepare(`
    UPDATE netsuite_sync_log
    SET status = ?, netsuite_id = ?, error = ?, synced_at = COALESCE(?, synced_at)
    WHERE id = ?
  `).run(status, netsuiteId || null, error || null, syncedAt, id);
}

function getNetsuiteSyncLog(invoiceId) {
  const d = getDB();
  if (invoiceId) {
    return d.prepare('SELECT * FROM netsuite_sync_log WHERE invoice_id = ? ORDER BY created_at DESC').all(invoiceId);
  }
  return d.prepare('SELECT * FROM netsuite_sync_log ORDER BY created_at DESC LIMIT 200').all();
}

function getNetsuiteSyncStatus() {
  const d = getDB();
  const total = d.prepare('SELECT COUNT(*) as count FROM netsuite_sync_log').get().count;
  const synced = d.prepare("SELECT COUNT(*) as count FROM netsuite_sync_log WHERE status = 'synced'").get().count;
  const failed = d.prepare("SELECT COUNT(*) as count FROM netsuite_sync_log WHERE status = 'failed'").get().count;
  const pending = d.prepare("SELECT COUNT(*) as count FROM netsuite_sync_log WHERE status = 'pending'").get().count;
  const lastSync = d.prepare("SELECT synced_at FROM netsuite_sync_log WHERE status = 'synced' ORDER BY synced_at DESC LIMIT 1").get();
  return {
    total,
    synced,
    failed,
    pending,
    last_synced_at: lastSync ? lastSync.synced_at : null,
  };
}

module.exports = {
  initDB,
  getDB,
  closeDB,
  // Memory
  getMemory,
  getMemoryPattern,
  upsertMemoryPattern,
  // History / Invoices
  getHistory,
  getSalesHistory,
  insertInvoice,
  getInvoice,
  getInvoices,
  // Bank
  getMatches,
  insertMatch,
  approveMatchAtomic,
  findMatchByInvoiceId,
  findMatchByStatementAndIndex,
  insertPayment,
  getPayments,
  // Classifications
  getClassifications,
  insertClassification,
  findClassification,
  // Auth / Users
  getUserByEmail,
  getUserById,
  createUser,
  listUsers,
  updateUser,
  updateUserPassword,
  updateUserLastLogin,
  countActiveAdmins,
  getUserClientAccess,
  getAssignedClientEiks,
  setUserClientAccess,
  // Duplicates
  findDuplicates,
  // Reset
  resetAll,
  // Audit
  logAudit,
  getRecentAudit,
  getAuditLog,
  getAuditStats,
  getAuditDailySummary,
  // Supplier Rules
  getRules,
  getAllRules,
  getRuleById,
  upsertRule,
  deleteRule,
  // Invoice Comments
  getInvoiceComments,
  addInvoiceComment,
  deleteInvoiceComment,
  getInvoiceComment,
  // Clients
  getClients,
  getClient,
  createClient,
  updateClient,
  archiveClient,
  updateClientActivity,
  // Workflow
  getInvoicesByWorkflowStatus,
  getWorkflowStatusCounts,
  logWorkflowTransition,
  setWorkflowStatus,
  getWorkflowTransitionsForInvoice,
  // Protocols (Art.117)
  getNextProtocolNumber,
  insertProtocol,
  insertProtocolAtomic,
  getProtocols,
  getProtocolByInvoiceId,
  // Pending Invoices
  savePendingInvoice,
  getPendingInvoice,
  getPendingInvoices,
  getAllPendingInvoices,
  deletePendingInvoice,
  // Email Ingestion
  insertEmailLog,
  getEmailLogs,
  getEmailIngestionCount,
  // Settings
  getSetting,
  getSettings,
  upsertSetting,
  deleteSetting,
  // Chat History
  saveChatMessage,
  getChatHistory,
  getChatSessions,
  deleteChatSession,
  // Journal Engine
  insertJournalEntry,
  getJournalEntries,
  getAccountBalance,
  getTrialBalance,
  getGeneralLedger,
  getAccountStatement,
  deleteJournalEntriesByInvoice,
  // Journal Entry Headers (opening balances + manual entries)
  saveJournalEntryHeader,
  getJournalEntryHeaders,
  deleteJournalEntryHeader,
  deleteJournalLinesByEntryId,
  // Aging Report & Cash Flow
  getAgingReport,
  getCashFlowData,
  // Accounting Periods
  getAccountingPeriods,
  getAccountingPeriod,
  upsertAccountingPeriod,
  isPeriodClosed,
  closeAllPeriodsForYear,
  getPeriodsForYear,
  // Payroll
  savePayroll,
  getPayroll,
  deletePayroll,
  // Email Accounts (IMAP polling)
  getEmailAccounts,
  getAllActiveEmailAccounts,
  getEmailAccountById,
  addEmailAccount,
  updateEmailAccount,
  deleteEmailAccount,
  updateLastPollTime,
  // Fixed Assets
  DEPRECIATION_METHODS,
  calculateMonthlyDepreciation,
  calculateTaxDepreciation,
  insertFixedAsset,
  getFixedAssets,
  getFixedAsset,
  updateFixedAsset,
  disposeFixedAsset,
  getDepreciationLog,
  insertDepreciationLogEntry,
  isDepreciationCalculated,
  // Crypto helpers
  encryptSecret,
  decryptSecret,
  // EIK validation
  validateEIK,
  // Bank Connections (Open Banking / PSD2 stub)
  getBankConnections,
  getBankConnection,
  addBankConnection,
  deleteBankConnection,
  updateBankConnectionSync,
  // НАП E-Filing (stub)
  getNapFilings,
  getNapFiling,
  insertNapFiling,
  updateNapFiling,
  // Messaging Log (Viber/WhatsApp)
  insertMessagingLog,
  getMessagingLogs,
  updateMessagingLog,
  // Report Schedules
  getReportSchedules,
  getReportSchedule,
  insertReportSchedule,
  updateReportSchedule,
  deleteReportSchedule,
  getDueReportSchedules,
  calculateNextRun,
  // CRM: Client Documents
  getClientDocuments,
  addClientDocument,
  deleteClientDocument,
  getClientDocument,
  // CRM: Client Communications
  getClientCommunications,
  addClientCommunication,
  deleteClientCommunication,
  getClientCommunication,
  // HR: Employees
  getEmployees,
  getEmployee,
  createEmployee,
  updateEmployee,
  deleteEmployee,
  // HR: Leave Requests
  getLeaveRequests,
  getLeaveRequest,
  createLeaveRequest,
  approveLeaveRequest,
  rejectLeaveRequest,
  deleteLeaveRequest,
  // Tasks / Calendar
  getTasks,
  getTask,
  createTask,
  updateTask,
  completeTask,
  deleteTask,
  getUpcomingTasks,
  // Job Queue
  createJob,
  getJob,
  getJobsByClient,
  updateJobProgress,
  completeJob,
  failJob,
  // Tax Adjustments (Corporate Income Tax)
  getTaxAdjustments,
  saveTaxAdjustments,
  deleteTaxAdjustment,
  // NetSuite Sync Log
  insertNetsuiteSyncLog,
  updateNetsuiteSyncLog,
  getNetsuiteSyncLog,
  getNetsuiteSyncStatus,
};
