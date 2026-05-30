// Full integration test — every endpoint, every adapter, every feature
const http = require('http');
const PORT = 3098;
const BASE = `http://localhost:${PORT}`;

let passed = 0, failed = 0, skipped = 0;
const results = [];

function req(method, path, body) {
  return new Promise((resolve, reject) => {
    const url = new URL(path, BASE);
    const options = {
      hostname: url.hostname, port: url.port, path: url.pathname + url.search,
      method, headers: { 'Content-Type': 'application/json' },
      timeout: 15000
    };
    const r = http.request(options, (res) => {
      let data = '';
      res.on('data', c => data += c);
      res.on('end', () => {
        try { resolve({ status: res.statusCode, headers: res.headers, data: JSON.parse(data) }); }
        catch { resolve({ status: res.statusCode, headers: res.headers, data, raw: true }); }
      });
    });
    r.on('error', reject);
    r.on('timeout', () => { r.destroy(); reject(new Error('timeout')); });
    if (body) r.write(JSON.stringify(body));
    r.end();
  });
}

async function test(name, fn) {
  try {
    await fn();
    passed++;
    results.push('  PASS: ' + name);
  } catch (e) {
    failed++;
    results.push('  FAIL: ' + name + ' — ' + e.message);
  }
}

function assert(cond, msg) { if (!cond) throw new Error(msg || 'assertion failed'); }

(async () => {
  console.log('\n=== FULL INTEGRATION TEST ===\n');

  // Health
  await test('GET /health', async () => {
    const r = await req('GET', '/health');
    assert(r.status === 200, 'status ' + r.status);
  });

  // Auth
  await test('POST /api/auth/login', async () => {
    const r = await req('POST', '/api/auth/login', { email: 'admin@example.com', password: 'DemoPass2026!' });
    assert(r.status === 200, 'login failed: status ' + r.status);
  });

  await test('GET /api/auth/me', async () => {
    const r = await req('GET', '/api/auth/me');
    assert(r.data.success, 'me failed');
  });

  // Branding (public)
  await test('GET /api/branding (public, no auth)', async () => {
    const r = await req('GET', '/api/branding');
    assert(r.status === 200, 'branding not public');
  });

  // Currency
  await test('GET /api/currency-info', async () => {
    const r = await req('GET', '/api/currency-info');
    assert(r.data.success, 'currency-info failed');
    assert(r.data.bnb_eur_rate === 1.95583, 'wrong rate: ' + r.data.bnb_eur_rate);
  });

  // Clients
  await test('GET /api/clients', async () => {
    const r = await req('GET', '/api/clients');
    assert(r.data.success && r.data.clients.length > 0, 'no clients');
  });

  // Dashboard
  await test('GET /api/dashboard', async () => {
    const r = await req('GET', '/api/dashboard');
    assert(r.data.success, 'dashboard failed');
    assert(r.data.anomaly_summary !== undefined, 'no anomaly_summary');
  });

  // Alerts
  await test('GET /api/alerts', async () => {
    const r = await req('GET', '/api/alerts?client_eik=204567893');
    assert(r.data.success, 'alerts failed');
    assert(Array.isArray(r.data.alerts), 'alerts not array');
  });

  // Correction insights
  await test('GET /api/correction-insights', async () => {
    const r = await req('GET', '/api/correction-insights?client_eik=204567893');
    assert(r.data.success, 'correction-insights failed');
    assert(r.data.accuracy_trend !== undefined, 'no accuracy_trend');
  });

  // History
  await test('GET /api/history', async () => {
    const r = await req('GET', '/api/history?client_eik=204567893');
    assert(r.data.success, 'history failed');
  });

  // Smetkoplan
  await test('GET /api/smetkoplan', async () => {
    const r = await req('GET', '/api/smetkoplan');
    assert(r.data.success && r.data.accounts.length >= 76, 'smetkoplan < 76');
  });

  // Invoice processing (fixture)
  await test('POST /api/process (fixture)', async () => {
    const r = await req('POST', '/api/process', { client_eik: '204567893', fixture: 'metro-stoki' });
    assert(r.data.success, 'process failed: ' + JSON.stringify(r.data));
  });

  // Invoice by status
  await test('GET /api/invoices/by-status', async () => {
    const r = await req('GET', '/api/invoices/by-status?client_eik=204567893&status=pending_review');
    assert(r.data.success, 'by-status failed');
  });

  // Workflow counts
  await test('GET /api/invoices/workflow-counts', async () => {
    const r = await req('GET', '/api/invoices/workflow-counts?client_eik=204567893');
    assert(r.data.success, 'workflow-counts failed');
  });

  // VAT journal
  await test('GET /api/vat-journal', async () => {
    const r = await req('GET', '/api/vat-journal?client_eik=204567893&month=3&year=2026');
    assert(r.data.success, 'vat-journal failed');
  });

  // Trial balance
  await test('GET /api/trial-balance', async () => {
    const r = await req('GET', '/api/trial-balance?client_eik=204567893');
    assert(r.data.success, 'trial-balance failed');
  });

  // General ledger
  await test('GET /api/general-ledger', async () => {
    const r = await req('GET', '/api/general-ledger?client_eik=204567893&account=302');
    assert(r.data.success, 'general-ledger failed');
  });

  // Balance sheet
  await test('GET /api/balance-sheet', async () => {
    const r = await req('GET', '/api/balance-sheet?client_eik=204567893');
    assert(r.data.success, 'balance-sheet failed');
  });

  // Income statement
  await test('GET /api/income-statement', async () => {
    const r = await req('GET', '/api/income-statement?client_eik=204567893');
    assert(r.data.success, 'income-statement failed');
  });

  // Aging report
  await test('GET /api/aging-report', async () => {
    const r = await req('GET', '/api/aging-report?client_eik=204567893&account=401');
    assert(r.data.success, 'aging-report failed');
  });

  // Cash flow
  await test('GET /api/cash-flow', async () => {
    const r = await req('GET', '/api/cash-flow?client_eik=204567893&period=2026-03');
    assert(r.data.success, 'cash-flow failed');
  });

  // Adapters registry
  await test('GET /api/adapters (14 adapters)', async () => {
    const r = await req('GET', '/api/adapters');
    assert(r.data.success, 'adapters failed');
    assert(r.data.adapters.length >= 14, 'only ' + r.data.adapters.length + ' adapters, expected 14+');
  });

  // Test each adapter exists
  const adapterIds = ['csv-generic', 'netsuite-vendor-bill', 'netsuite-journal', 'microinvest-delta',
    'ajur', 'sap-b1-journal', 'webhook', 'plus-minus', 'workflow', 'saf-t',
    'business-navigator', '1c-enterprise', 'boman', 'nap-vat', 'softsystems', 'bulmar',
    'alma-prim', 'presenta'];
  for (const aid of adapterIds) {
    await test('GET /api/adapters/' + aid, async () => {
      const r = await req('GET', '/api/adapters/' + aid);
      assert(r.data.success, aid + ' adapter not found');
    });
  }

  // Export CSV
  await test('GET /api/export/csv-generic', async () => {
    const r = await req('GET', '/api/export/csv-generic?client_eik=204567893');
    assert(r.status === 200, 'csv export failed: ' + r.status);
  });

  // Export Microinvest
  await test('GET /api/export/microinvest-delta', async () => {
    const r = await req('GET', '/api/export/microinvest-delta?client_eik=204567893');
    assert(r.status === 200, 'microinvest export: ' + r.status);
  });

  // Export Plus Minus
  await test('GET /api/export/plus-minus', async () => {
    const r = await req('GET', '/api/export/plus-minus?client_eik=204567893');
    assert(r.status === 200, 'plus-minus export: ' + r.status);
  });

  // Export WorkFlow
  await test('GET /api/export/workflow', async () => {
    const r = await req('GET', '/api/export/workflow?client_eik=204567893');
    assert(r.status === 200, 'workflow export: ' + r.status);
  });

  // Export SAF-T
  await test('GET /api/export/saf-t', async () => {
    const r = await req('GET', '/api/export/saf-t?client_eik=204567893&month=3&year=2026');
    assert(r.status === 200, 'saf-t export: ' + r.status);
  });

  // Export Business Navigator
  await test('GET /api/export/business-navigator', async () => {
    const r = await req('GET', '/api/export/business-navigator?client_eik=204567893');
    assert(r.status === 200, 'business-navigator: ' + r.status);
  });

  // Export 1C
  await test('GET /api/export/1c-enterprise', async () => {
    const r = await req('GET', '/api/export/1c-enterprise?client_eik=204567893');
    assert(r.status === 200, '1c-enterprise: ' + r.status);
  });

  // Export BOMAN
  await test('GET /api/export/boman', async () => {
    const r = await req('GET', '/api/export/boman?client_eik=204567893');
    assert(r.status === 200, 'boman: ' + r.status);
  });

  // Excel export
  await test('GET /api/export-excel/trial-balance', async () => {
    const r = await req('GET', '/api/export-excel/trial-balance?client_eik=204567893');
    assert(r.status === 200, 'excel trial-balance: ' + r.status);
  });

  // NAP VAT preview
  await test('GET /api/export/nap-vat/preview', async () => {
    const r = await req('GET', '/api/export/nap-vat/preview?client_eik=204567893&month=3&year=2026');
    assert(r.data.success, 'nap-vat preview failed');
  });

  // VIES declaration
  await test('GET /api/vies-declaration', async () => {
    const r = await req('GET', '/api/vies-declaration?client_eik=204567893&month=3&year=2026');
    assert(r.data.success, 'vies-declaration failed');
  });

  // Protocols
  await test('GET /api/protocols', async () => {
    const r = await req('GET', '/api/protocols?client_eik=204567893');
    assert(r.data.success, 'protocols failed');
  });

  // Memory
  await test('GET /api/memory', async () => {
    const r = await req('GET', '/api/memory?client_eik=204567893');
    assert(r.data.success, 'memory failed');
  });

  // Supplier stats
  await test('GET /api/supplier-stats', async () => {
    const r = await req('GET', '/api/supplier-stats?client_eik=204567893');
    assert(r.data.success, 'supplier-stats failed');
  });

  // Rules
  await test('GET /api/rules', async () => {
    const r = await req('GET', '/api/rules?client_eik=204567893');
    assert(r.data.success, 'rules failed');
  });

  // Audit log
  await test('GET /api/audit-log', async () => {
    const r = await req('GET', '/api/audit-log');
    assert(r.data.success, 'audit-log failed');
  });

  // Settings
  await test('GET /api/settings/company', async () => {
    const r = await req('GET', '/api/settings/company');
    assert(r.data.success, 'settings failed');
  });

  // Users
  await test('GET /api/users', async () => {
    const r = await req('GET', '/api/users');
    assert(r.data.success, 'users failed');
  });

  // Search
  await test('GET /api/search', async () => {
    const r = await req('GET', '/api/search?q=metro&client_eik=204567893');
    assert(r.data.success, 'search failed');
  });

  // Periods
  await test('GET /api/periods', async () => {
    const r = await req('GET', '/api/periods?client_eik=204567893');
    assert(r.data.success, 'periods failed');
  });

  // Fixed assets
  await test('GET /api/fixed-assets', async () => {
    const r = await req('GET', '/api/fixed-assets?client_eik=204567893');
    assert(r.data.success, 'fixed-assets failed');
  });

  // Payroll
  await test('GET /api/payroll', async () => {
    const r = await req('GET', '/api/payroll?client_eik=204567893&period=2026-03');
    assert(r.data.success, 'payroll failed');
  });

  // Advances
  await test('GET /api/advances', async () => {
    const r = await req('GET', '/api/advances?client_eik=204567893');
    assert(r.data.success, 'advances failed');
  });

  // Opening balances
  await test('GET /api/opening-balances', async () => {
    const r = await req('GET', '/api/opening-balances?client_eik=204567893');
    assert(r.data.success, 'opening-balances failed');
  });

  // Email accounts
  await test('GET /api/email-accounts', async () => {
    const r = await req('GET', '/api/email-accounts');
    assert(r.data.success, 'email-accounts failed');
  });

  // Email logs
  await test('GET /api/email-logs', async () => {
    const r = await req('GET', '/api/email-logs');
    assert(r.data.success, 'email-logs failed');
  });

  // Classifications
  await test('GET /api/classifications', async () => {
    const r = await req('GET', '/api/classifications?client_eik=204567893');
    assert(r.data.success, 'classifications failed');
  });

  // Chat sessions
  await test('GET /api/chat/sessions', async () => {
    const r = await req('GET', '/api/chat/sessions');
    assert(r.data.success, 'chat-sessions failed');
  });

  // IBAN validation
  await test('POST /api/validate-iban (valid BG)', async () => {
    const r = await req('POST', '/api/validate-iban', { iban: 'BG80BNBG96611020345678' });
    assert(r.data.success === true || r.data.valid !== undefined, 'iban validation failed');
  });

  // 2FA status
  await test('GET /api/auth/2fa/status', async () => {
    const r = await req('GET', '/api/auth/2fa/status');
    assert(r.data.success, '2fa status failed');
  });

  // Static files
  await test('GET /login (login page)', async () => {
    const r = await req('GET', '/login');
    assert(r.status === 200, 'login page: ' + r.status);
  });

  await test('GET /manifest.json (PWA)', async () => {
    const r = await req('GET', '/manifest.json');
    assert(r.status === 200, 'manifest: ' + r.status);
  });

  await test('GET /sw.js (service worker)', async () => {
    const r = await req('GET', '/sw.js');
    assert(r.status === 200, 'sw.js: ' + r.status);
  });

  await test('GET /offline.html', async () => {
    const r = await req('GET', '/offline.html');
    assert(r.status === 200, 'offline: ' + r.status);
  });

  // Export adapters — new ones
  await test('GET /api/export/softsystems', async () => {
    const r = await req('GET', '/api/export/softsystems?client_eik=204567893');
    assert(r.status === 200, 'softsystems: ' + r.status);
  });

  await test('GET /api/export/bulmar', async () => {
    const r = await req('GET', '/api/export/bulmar?client_eik=204567893');
    assert(r.status === 200, 'bulmar: ' + r.status);
  });

  await test('GET /api/export/alma-prim', async () => {
    const r = await req('GET', '/api/export/alma-prim?client_eik=204567893');
    assert(r.status === 200, 'alma-prim: ' + r.status);
  });

  await test('GET /api/export/presenta', async () => {
    const r = await req('GET', '/api/export/presenta?client_eik=204567893');
    assert(r.status === 200, 'presenta: ' + r.status);
  });

  // Journal entries
  await test('GET /api/journal-entries', async () => {
    const r = await req('GET', '/api/journal-entries?client_eik=204567893');
    assert(r.data.success, 'journal-entries failed');
  });

  // Account statement
  await test('GET /api/account-statement', async () => {
    const r = await req('GET', '/api/account-statement?client_eik=204567893&account=401');
    assert(r.data.success, 'account-statement failed');
  });

  // Depreciation
  await test('GET /api/depreciation', async () => {
    const r = await req('GET', '/api/depreciation?client_eik=204567893');
    assert(r.data.success, 'depreciation failed');
  });

  // GFO export
  await test('GET /api/export/gfo', async () => {
    const r = await req('GET', '/api/export/gfo?client_eik=204567893');
    assert(r.data.success, 'gfo failed');
  });

  // Employees (HR)
  await test('GET /api/employees', async () => {
    const r = await req('GET', '/api/employees?client_eik=204567893');
    assert(r.data.success, 'employees failed');
  });

  // Leave requests
  await test('GET /api/leave-requests', async () => {
    const r = await req('GET', '/api/leave-requests?client_eik=204567893');
    assert(r.data.success, 'leave-requests failed');
  });

  // Tasks
  await test('GET /api/tasks', async () => {
    const r = await req('GET', '/api/tasks?client_eik=204567893');
    assert(r.data.success, 'tasks failed');
  });

  await test('GET /api/tasks/upcoming', async () => {
    const r = await req('GET', '/api/tasks/upcoming?client_eik=204567893&days=14');
    assert(r.data.success, 'tasks-upcoming failed');
  });

  // Corporate tax
  await test('GET /api/corporate-tax', async () => {
    const r = await req('GET', '/api/corporate-tax?client_eik=204567893&year=2026');
    assert(r.data.success, 'corporate-tax failed');
  });

  // Bank connections
  await test('GET /api/bank-connections', async () => {
    const r = await req('GET', '/api/bank-connections?client_eik=204567893');
    assert(r.data.success, 'bank-connections failed');
  });

  // Bank providers
  await test('GET /api/bank-providers', async () => {
    const r = await req('GET', '/api/bank-providers');
    assert(r.data.success, 'bank-providers failed');
  });

  // NAP filings
  await test('GET /api/nap-filings', async () => {
    const r = await req('GET', '/api/nap-filings?client_eik=204567893');
    assert(r.data.success, 'nap-filings failed');
  });

  // NAP filing types
  await test('GET /api/nap-filing-types', async () => {
    const r = await req('GET', '/api/nap-filing-types');
    assert(r.data.success, 'nap-filing-types failed');
  });

  // Messaging log
  await test('GET /api/messaging-log', async () => {
    const r = await req('GET', '/api/messaging-log');
    assert(r.data.success, 'messaging-log failed');
  });

  // Report schedules
  await test('GET /api/report-schedules', async () => {
    const r = await req('GET', '/api/report-schedules?client_eik=204567893');
    assert(r.data.success, 'report-schedules failed');
  });

  // Client dossier
  await test('GET /api/clients/:eik/dossier', async () => {
    const r = await req('GET', '/api/clients/204567893/dossier');
    assert(r.data.success, 'dossier failed');
  });

  // Client stats
  await test('GET /api/clients/:eik/stats', async () => {
    const r = await req('GET', '/api/clients/204567893/stats');
    assert(r.data.success, 'client-stats failed');
  });

  // Audit log stats
  await test('GET /api/audit-log/stats', async () => {
    const r = await req('GET', '/api/audit-log/stats');
    assert(r.data.success, 'audit-log-stats failed');
  });

  // Declaration exports
  await test('GET /api/export/declaration-1', async () => {
    const r = await req('GET', '/api/export/declaration-1?client_eik=204567893&period=2026-03');
    assert(r.data.success !== undefined, 'declaration-1 failed');
  });

  await test('GET /api/export/declaration-6', async () => {
    const r = await req('GET', '/api/export/declaration-6?client_eik=204567893&period=2026-03');
    assert(r.data.success !== undefined, 'declaration-6 failed');
  });

  // Smetkoplan full
  await test('GET /api/smetkoplan-full', async () => {
    const r = await req('GET', '/api/smetkoplan-full');
    assert(r.data.success || r.data.accounts, 'smetkoplan-full failed');
  });

  // POST operations — create employee
  await test('POST /api/employees (create)', async () => {
    const r = await req('POST', '/api/employees', { client_eik: '204567893', name: 'Тест Служител', position: 'QA' });
    assert(r.data.success, 'employee create failed: ' + JSON.stringify(r.data));
  });

  // POST task
  await test('POST /api/tasks (create)', async () => {
    const r = await req('POST', '/api/tasks', { client_eik: '204567893', title: 'Тест задача', priority: 'medium' });
    assert(r.data.success, 'task create failed: ' + JSON.stringify(r.data));
  });

  // Manual journal entry
  await test('POST /api/journal-entry', async () => {
    const r = await req('POST', '/api/journal-entry', {
      client_eik: '204567893',
      date: '2026-03-28',
      description: 'Тест операция',
      debit_lines: [{ account: '501', amount: 100 }],
      credit_lines: [{ account: '401', amount: 100 }]
    });
    assert(r.data.success, 'journal-entry failed: ' + JSON.stringify(r.data));
  });

  // Print summary
  console.log('\n' + results.join('\n'));
  console.log('\n=== SUMMARY ===');
  console.log(`${passed} passed, ${failed} failed, ${skipped} skipped`);
  console.log(`Total: ${passed + failed} tests`);

  if (failed > 0) process.exit(1);
})();
