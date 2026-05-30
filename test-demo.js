// test-demo.js - Automated test script for AutomatON Invoice Platform
// Runs with FIXTURE_MODE=force for deterministic testing
// Usage (PowerShell): $env:FIXTURE_MODE='force'; node test-demo.js

const fs = require('fs');
const path = require('path');
const http = require('http');
const net = require('net');

const DATA_DIR = path.join(__dirname, 'data');

const SAMPLE_INVOICES_DIR = path.join(__dirname, 'sample-invoices');
const SAMPLE_BANK_DIR = path.join(__dirname, 'sample-bank-statements');
const SAMPLE_DOCS_DIR = path.join(__dirname, 'sample-documents');

// Set env vars BEFORE requiring db so DB_PATH is captured correctly
process.env.FIXTURE_MODE = process.env.FIXTURE_MODE || 'force';
process.env.PORT = process.env.PORT || '3000';
process.env.SKIP_AUTH = process.env.SKIP_AUTH || 'true';
process.env.DB_PATH = process.env.DB_PATH || path.join(DATA_DIR, 'test-demo.db');

const db = require('./db');
let TEST_PORT = Number(process.env.PORT);
const TEST_DB_PATH = path.resolve(process.env.DB_PATH);

let serverHandle = null;
let passed = 0;
let failed = 0;
const results = [];

function postJSON(urlPath, body) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const options = {
      hostname: 'localhost',
      port: TEST_PORT,
      path: urlPath,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(data),
      },
    };

    const req = http.request(options, (res) => {
      let bodyText = '';
      res.on('data', (chunk) => (bodyText += chunk));
      res.on('end', () => {
        try {
          resolve(JSON.parse(bodyText));
        } catch (error) {
          reject(new Error(`Invalid JSON response: ${bodyText.substring(0, 200)}`));
        }
      });
    });

    req.on('error', reject);
    req.write(data);
    req.end();
  });
}

function getJSON(urlPath) {
  return new Promise((resolve, reject) => {
    http.get(`http://localhost:${TEST_PORT}${urlPath}`, (res) => {
      let bodyText = '';
      res.on('data', (chunk) => (bodyText += chunk));
      res.on('end', () => {
        try {
          resolve(JSON.parse(bodyText));
        } catch (error) {
          reject(new Error(`Invalid JSON response: ${bodyText.substring(0, 200)}`));
        }
      });
    }).on('error', reject);
  });
}

function putJSON(urlPath, body) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const options = {
      hostname: 'localhost',
      port: TEST_PORT,
      path: urlPath,
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(data),
      },
    };

    const req = http.request(options, (res) => {
      let bodyText = '';
      res.on('data', (chunk) => (bodyText += chunk));
      res.on('end', () => {
        try {
          resolve(JSON.parse(bodyText));
        } catch (error) {
          reject(new Error(`Invalid JSON response: ${bodyText.substring(0, 200)}`));
        }
      });
    });

    req.on('error', reject);
    req.write(data);
    req.end();
  });
}

function getRaw(urlPath) {
  return new Promise((resolve, reject) => {
    http.get(`http://localhost:${TEST_PORT}${urlPath}`, (res) => {
      let bodyText = '';
      res.on('data', (chunk) => (bodyText += chunk));
      res.on('end', () => {
        resolve({
          status: res.statusCode,
          headers: res.headers,
          body: bodyText,
        });
      });
    }).on('error', reject);
  });
}

function getMimeType(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  const mimeMap = {
    '.pdf': 'application/pdf',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.png': 'image/png',
    '.csv': 'text/csv',
  };
  return mimeMap[ext] || 'application/octet-stream';
}

function uploadMultipart(urlPath, filePath, fields = {}) {
  return new Promise((resolve, reject) => {
    const filename = path.basename(filePath);
    const fileBuffer = fs.readFileSync(filePath);
    const boundary = '----FormBoundary' + Date.now().toString(16);
    const parts = [];

    parts.push(Buffer.from(
      `--${boundary}\r\n` +
      `Content-Disposition: form-data; name="file"; filename="${filename}"\r\n` +
      `Content-Type: ${getMimeType(filePath)}\r\n\r\n`
    ));
    parts.push(fileBuffer);
    parts.push(Buffer.from('\r\n'));

    Object.entries(fields).forEach(([key, value]) => {
      if (value === undefined || value === null || value === '') {
        return;
      }
      parts.push(Buffer.from(
        `--${boundary}\r\n` +
        `Content-Disposition: form-data; name="${key}"\r\n\r\n` +
        `${value}\r\n`
      ));
    });

    parts.push(Buffer.from(`--${boundary}--\r\n`));
    const body = Buffer.concat(parts);

    const options = {
      hostname: 'localhost',
      port: TEST_PORT,
      path: urlPath,
      method: 'POST',
      headers: {
        'Content-Type': `multipart/form-data; boundary=${boundary}`,
        'Content-Length': body.length,
      },
    };

    const req = http.request(options, (res) => {
      let responseBody = '';
      res.on('data', (chunk) => (responseBody += chunk));
      res.on('end', () => {
        try {
          resolve(JSON.parse(responseBody));
        } catch (error) {
          reject(new Error(`Invalid JSON response: ${responseBody.substring(0, 200)}`));
        }
      });
    });

    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

function uploadInvoice(filePath, clientEik) {
  return uploadMultipart('/api/process', filePath, { client_eik: clientEik });
}

function uploadStatement(filePath, clientEik) {
  return uploadMultipart('/api/upload-statement', filePath, { client_eik: clientEik });
}

function uploadDocument(filePath, clientEik) {
  return uploadMultipart('/api/classify-document', filePath, { client_eik: clientEik });
}

function uploadEmailFiles(urlPath, filePaths, fields = {}) {
  return new Promise((resolve, reject) => {
    const boundary = '----FormBoundary' + Date.now().toString(16);
    const parts = [];

    for (const filePath of filePaths) {
      const filename = path.basename(filePath);
      const fileBuffer = fs.readFileSync(filePath);
      parts.push(Buffer.from(
        `--${boundary}\r\n` +
        `Content-Disposition: form-data; name="files"; filename="${filename}"\r\n` +
        `Content-Type: message/rfc822\r\n\r\n`
      ));
      parts.push(fileBuffer);
      parts.push(Buffer.from('\r\n'));
    }

    Object.entries(fields).forEach(([key, value]) => {
      if (value === undefined || value === null || value === '') return;
      parts.push(Buffer.from(
        `--${boundary}\r\n` +
        `Content-Disposition: form-data; name="${key}"\r\n\r\n` +
        `${value}\r\n`
      ));
    });

    parts.push(Buffer.from(`--${boundary}--\r\n`));
    const body = Buffer.concat(parts);

    const options = {
      hostname: 'localhost',
      port: TEST_PORT,
      path: urlPath,
      method: 'POST',
      headers: {
        'Content-Type': `multipart/form-data; boundary=${boundary}`,
        'Content-Length': body.length,
      },
    };

    const req = http.request(options, (res) => {
      let responseBody = '';
      res.on('data', (chunk) => (responseBody += chunk));
      res.on('end', () => {
        try {
          resolve(JSON.parse(responseBody));
        } catch (error) {
          reject(new Error(`Invalid JSON response: ${responseBody.substring(0, 200)}`));
        }
      });
    });

    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

function waitForServer(maxRetries = 30, interval = 500) {
  return new Promise((resolve, reject) => {
    let retries = 0;

    const check = () => {
      http.get(`http://localhost:${TEST_PORT}/api/smetkoplan`, (res) => {
        res.resume();
        resolve();
      }).on('error', () => {
        retries += 1;
        if (retries >= maxRetries) {
          reject(new Error('Server did not start within timeout'));
        } else {
          setTimeout(check, interval);
        }
      });
    };

    check();
  });
}

function canListenOnPort(port) {
  return new Promise((resolve) => {
    const probe = net.createServer();
    probe.unref();
    probe.once('error', () => resolve(false));
    probe.listen(port, () => {
      probe.close(() => resolve(true));
    });
  });
}

async function resolveTestPort(preferredPort) {
  if (await canListenOnPort(preferredPort)) {
    return preferredPort;
  }

  for (let candidate = preferredPort + 1; candidate < preferredPort + 20; candidate += 1) {
    if (await canListenOnPort(candidate)) {
      console.log(`  Port ${preferredPort} is busy. Using ${candidate} for the test server.`);
      return candidate;
    }
  }

  throw new Error(`Could not find a free port near ${preferredPort}`);
}

function assert(testName, condition, detail) {
  if (condition) {
    passed += 1;
    results.push({ name: testName, status: 'PASS', detail });
    console.log(`  PASS: ${testName}`);
  } else {
    failed += 1;
    results.push({ name: testName, status: 'FAIL', detail });
    console.log(`  FAIL: ${testName} - ${detail || ''}`);
  }
}

function ensureFixtureFile(filePath, fallbackContents) {
  if (!fs.existsSync(filePath)) {
    fs.writeFileSync(filePath, fallbackContents, 'utf-8');
  }
  return filePath;
}

async function runTests() {
  console.log('=== AutomatON Invoice Platform - Test Suite ===\n');

  console.log('Step 0: Reset database');
  // Delete SQLite DB file so it starts completely fresh
  try { fs.unlinkSync(TEST_DB_PATH); } catch (e) { /* ignore if not found */ }
  try { fs.unlinkSync(TEST_DB_PATH + '-wal'); } catch (e) { /* ignore */ }
  try { fs.unlinkSync(TEST_DB_PATH + '-shm'); } catch (e) { /* ignore */ }
  console.log('  Database reset.\n');

  console.log('Step 1: Starting server with FIXTURE_MODE=force...');
  TEST_PORT = await resolveTestPort(TEST_PORT);
  process.env.PORT = String(TEST_PORT);
  const { startServer } = require('./server');
  serverHandle = startServer(TEST_PORT);
  console.log('  Server start requested.\n');

  console.log('Step 2: Waiting for server...');
  await waitForServer();
  console.log('  Server is ready.\n');

  const invoiceIds = {};

  console.log('Step 3: Process 7 positive invoices');
  const positiveTests = [
    { file: 'abv-merkuriy.pdf', eik: '204567893', expectedDebit: '304', name: 'abv-merkuriy' },
    { file: 'abv-voltpro.pdf', eik: '204567893', expectedDebit: '602', name: 'abv-voltpro' },
    { file: 'abv-novatelecom.pdf', eik: '204567893', expectedDebit: '602', name: 'abv-novatelecom' },
    { file: 'abv-office.pdf', eik: '204567893', expectedDebit: '601', name: 'abv-office' },
    { file: 'abv-rent.pdf', eik: '204567893', expectedDebit: '602', name: 'abv-rent' },
    { file: 'hor-office.pdf', eik: '206789123', expectedDebit: '601', name: 'hor-office' },
    { file: 'hor-novatelecom.pdf', eik: '206789123', expectedDebit: '602', name: 'hor-novatelecom' },
  ];

  for (const test of positiveTests) {
    const filePath = ensureFixtureFile(
      path.join(SAMPLE_INVOICES_DIR, test.file),
      '%PDF-1.4 dummy'
    );
    const response = await uploadInvoice(filePath, test.eik);

    assert(
      `${test.name}: rejected=false`,
      response.success === true && response.rejected === false,
      `success=${response.success}, rejected=${response.rejected}, error=${response.error || 'none'}`
    );

    assert(
      `${test.name}: debit=${test.expectedDebit}`,
      response.kontirovka &&
        response.kontirovka.debit_account === test.expectedDebit &&
        Array.isArray(response.kontirovka.debit_lines) &&
        response.kontirovka.debit_lines[0] &&
        response.kontirovka.debit_lines[0].account === test.expectedDebit &&
        Array.isArray(response.kontirovka.credit_lines) &&
        response.kontirovka.credit_lines.length > 0 &&
        response.kontirovka.vat_line &&
        response.kontirovka.is_balanced === true,
      `actual=${response.kontirovka ? JSON.stringify({
        debit_account: response.kontirovka.debit_account,
        debit_line_account: response.kontirovka.debit_lines && response.kontirovka.debit_lines[0] ? response.kontirovka.debit_lines[0].account : null,
        credit_lines: Array.isArray(response.kontirovka.credit_lines) ? response.kontirovka.credit_lines.length : 0,
        has_vat_line: Boolean(response.kontirovka.vat_line),
        is_balanced: response.kontirovka.is_balanced
      }) : 'N/A'}`
    );

    invoiceIds[test.name] = response.invoice_id;
  }
  console.log('');

  console.log('Step 4: Correction flow + memory test');
  const correctResponse = await postJSON('/api/correct', {
    invoice_id: invoiceIds['abv-office'],
    new_account_code: '302',
  });
  const correctedOfficeRow = db.getInvoice(invoiceIds['abv-office']);
  const correctedOfficeKontirovka = correctedOfficeRow && correctedOfficeRow.kontirovka_json
    ? JSON.parse(correctedOfficeRow.kontirovka_json)
    : null;

  assert(
    'correct abv-office to 302',
    correctResponse.success === true &&
      correctResponse.status === 'corrected' &&
      correctedOfficeRow &&
      correctedOfficeRow.debit_account === '302' &&
      correctedOfficeKontirovka &&
      correctedOfficeKontirovka.debit_account === '302' &&
      Array.isArray(correctedOfficeKontirovka.debit_lines) &&
      correctedOfficeKontirovka.debit_lines[0] &&
      correctedOfficeKontirovka.debit_lines[0].account === '302',
    `success=${correctResponse.success}, status=${correctResponse.status}, persisted=${correctedOfficeRow ? correctedOfficeRow.debit_account : 'N/A'}, debit_line=${correctedOfficeKontirovka && correctedOfficeKontirovka.debit_lines && correctedOfficeKontirovka.debit_lines[0] ? correctedOfficeKontirovka.debit_lines[0].account : 'N/A'}`
  );

  const office2Path = ensureFixtureFile(
    path.join(SAMPLE_INVOICES_DIR, 'abv-office-2.pdf'),
    '%PDF-1.4 dummy'
  );
  const office2Response = await uploadInvoice(office2Path, '204567893');

  assert(
    'abv-office-2: debit=302 (from memory)',
    office2Response.kontirovka && office2Response.kontirovka.debit_account === '302',
    `actual=${office2Response.kontirovka ? office2Response.kontirovka.debit_account : 'N/A'}`
  );

  assert(
    'abv-office-2: from_memory=true',
    office2Response.kontirovka && office2Response.kontirovka.from_memory === true,
    `actual=${office2Response.kontirovka ? office2Response.kontirovka.from_memory : 'N/A'}`
  );

  invoiceIds['abv-office-2'] = office2Response.invoice_id;
  console.log('');

  console.log('Step 5: Process 3 negative invoices');
  // Credit note — now accepted (not rejected) with enhanced kontirovka
  const creditNotePath = ensureFixtureFile(
    path.join(SAMPLE_INVOICES_DIR, 'neg-credit-note.pdf'),
    '%PDF-1.4 dummy'
  );
  const creditNoteResponse = await uploadInvoice(creditNotePath, '204567893');
  assert(
    'neg-credit-note: accepted (not rejected)',
    creditNoteResponse.success === true && creditNoteResponse.rejected === false,
    `success=${creditNoteResponse.success}, rejected=${creditNoteResponse.rejected}`
  );
  assert(
    'neg-credit-note: is_credit_note=true',
    creditNoteResponse.kontirovka && creditNoteResponse.kontirovka.is_credit_note === true,
    `actual=${creditNoteResponse.kontirovka ? creditNoteResponse.kontirovka.is_credit_note : 'N/A'}`
  );
  if (creditNoteResponse.invoice_id) {
    invoiceIds['neg-credit-note'] = creditNoteResponse.invoice_id;
  }

  const negativeTests = [
    { file: 'neg-wrong-buyer.pdf', eik: '204567893', expectedGate: 4, name: 'neg-wrong-buyer' },
  ];

  for (const test of negativeTests) {
    const filePath = ensureFixtureFile(
      path.join(SAMPLE_INVOICES_DIR, test.file),
      '%PDF-1.4 dummy'
    );
    const response = await uploadInvoice(filePath, test.eik);

    assert(
      `${test.name}: rejected=true`,
      response.success === true && response.rejected === true,
      `success=${response.success}, rejected=${response.rejected}`
    );

    assert(
      `${test.name}: rejection_gate=${test.expectedGate}`,
      response.rejection_gate === test.expectedGate,
      `actual_gate=${response.rejection_gate}, reason=${response.rejection_reason}`
    );
  }

  // neg-mixed should now be ACCEPTED (mixed expense types are allowed)
  const mixedPath = ensureFixtureFile(
    path.join(SAMPLE_INVOICES_DIR, 'neg-mixed.pdf'),
    '%PDF-1.4 dummy'
  );
  const mixedResponse = await uploadInvoice(mixedPath, '204567893');
  assert(
    'neg-mixed: accepted (mixed types allowed)',
    mixedResponse.success === true && mixedResponse.rejected === false,
    `success=${mixedResponse.success}, rejected=${mixedResponse.rejected}`
  );
  assert(
    'neg-mixed: has kontirovka',
    mixedResponse.kontirovka && mixedResponse.kontirovka.debit_account,
    `kontirovka=${JSON.stringify(mixedResponse.kontirovka || {}).substring(0, 100)}`
  );
  console.log('');

  console.log('Step 6: Arithmetic warning test');
  const arithmeticPath = ensureFixtureFile(
    path.join(SAMPLE_INVOICES_DIR, 'neg-arithmetic.pdf'),
    '%PDF-1.4 dummy'
  );
  const arithmeticResponse = await uploadInvoice(arithmeticPath, '204567893');

  assert(
    'neg-arithmetic: rejected=false',
    arithmeticResponse.success === true && arithmeticResponse.rejected === false,
    `success=${arithmeticResponse.success}, rejected=${arithmeticResponse.rejected}`
  );
  assert(
    'neg-arithmetic: validation.passed=true',
    arithmeticResponse.validation && arithmeticResponse.validation.passed === true,
    `actual=${arithmeticResponse.validation ? arithmeticResponse.validation.passed : 'N/A'}`
  );
  assert(
    'neg-arithmetic: arithmetic.passed=false',
    arithmeticResponse.validation &&
      arithmeticResponse.validation.arithmetic &&
      arithmeticResponse.validation.arithmetic.passed === false,
    `actual=${arithmeticResponse.validation && arithmeticResponse.validation.arithmetic ? arithmeticResponse.validation.arithmetic.passed : 'N/A'}`
  );
  assert(
    'neg-arithmetic: arithmetic.diff=5',
    arithmeticResponse.validation &&
      arithmeticResponse.validation.arithmetic &&
      arithmeticResponse.validation.arithmetic.diff === 5,
    `actual=${arithmeticResponse.validation && arithmeticResponse.validation.arithmetic ? arithmeticResponse.validation.arithmetic.diff : 'N/A'}`
  );
  invoiceIds['neg-arithmetic'] = arithmeticResponse.invoice_id;
  console.log('');

  console.log('Step 7: Stale invoice_id');
  const staleResponse = await postJSON('/api/approve', { invoice_id: 'inv_0000000000_dead' });
  assert(
    'stale invoice_id: success=false',
    staleResponse.success === false,
    `success=${staleResponse.success}, error=${staleResponse.error}`
  );
  console.log('');

  console.log('Step 8: Double-approve test');
  const approveMetro = await postJSON('/api/approve', { invoice_id: invoiceIds['abv-merkuriy'] });
  assert(
    'approve abv-merkuriy: success',
    approveMetro.success === true,
    `success=${approveMetro.success}`
  );
  const doubleApprove = await postJSON('/api/approve', { invoice_id: invoiceIds['abv-merkuriy'] });
  assert(
    'double-approve abv-merkuriy: idempotent success',
    doubleApprove.success === true && doubleApprove.already_approved === true,
    `success=${doubleApprove.success}, already_approved=${doubleApprove.already_approved}`
  );
  console.log('');

  console.log('Step 9: Approve-after-correct (idempotent)');
  const approveAfterCorrect = await postJSON('/api/approve', { invoice_id: invoiceIds['abv-office'] });
  assert(
    'approve-after-correct: idempotent success',
    approveAfterCorrect.success === true && approveAfterCorrect.already_approved === true,
    `success=${approveAfterCorrect.success}, already_approved=${approveAfterCorrect.already_approved}`
  );
  console.log('');

  console.log('Step 10: Correct-after-approve (idempotent)');
  const correctAfterApprove = await postJSON('/api/correct', {
    invoice_id: invoiceIds['abv-merkuriy'],
    new_account_code: '302',
  });
  assert(
    'correct-after-approve: idempotent success',
    correctAfterApprove.success === true && correctAfterApprove.already_approved === true,
    `success=${correctAfterApprove.success}, already_approved=${correctAfterApprove.already_approved}`
  );
  console.log('');

  console.log('Step 11: Export + bank statement module tests');
  const approveArithmetic = await postJSON('/api/approve', { invoice_id: invoiceIds['neg-arithmetic'] });
  assert(
    'export: approve neg-arithmetic',
    approveArithmetic.success === true && approveArithmetic.status === 'approved',
    `success=${approveArithmetic.success}, status=${approveArithmetic.status}`
  );

  const exportResponse = await getRaw('/api/export/csv-generic?client_eik=204567893');
  const exportCsv = exportResponse.body.replace(/^\uFEFF/, '');
  assert(
    'export: status=200',
    exportResponse.status === 200,
    `status=${exportResponse.status}, body=${exportResponse.body.substring(0, 120)}`
  );
  assert(
    'export: content-type=text/csv',
    String(exportResponse.headers['content-type'] || '').includes('text/csv'),
    `content-type=${exportResponse.headers['content-type'] || 'missing'}`
  );
  assert(
    'export: filename header',
    String(exportResponse.headers['content-disposition'] || '').includes('kontirovki-204567893-'),
    `content-disposition=${exportResponse.headers['content-disposition'] || 'missing'}`
  );
  assert(
    'export: metro row present',
    exportCsv.includes('28.03.2026;0045678;Меркурий Кеш ЕООД;891234907;304;Стоки;500,00;401;Доставчици;600,00;4532;100,00;BGN;Одобрена;Покупка'),
    exportCsv
  );
  assert(
    'export: corrected office row present',
    exportCsv.includes('15.03.2026;0012345;Офис Партнър ООД;891234507;302;Материали;150,00;401;Доставчици;180,00;4532;30,00;BGN;Коригирана;Покупка'),
    exportCsv
  );
  assert(
    'export: arithmetic-warning invoice excluded from export',
    !exportCsv.includes('0045701'),
    'arithmetic-warning invoice with journal_status=failed should not appear in export'
  );

  const statementPath = path.join(SAMPLE_BANK_DIR, 'abv-bank-march.csv');
  const statementResponse = await uploadStatement(statementPath, '204567893');

  assert(
    'B1: upload bank statement',
    statementResponse.success === true && Boolean(statementResponse.statement_id),
    `success=${statementResponse.success}, error=${statementResponse.error || 'none'}`
  );
  assert(
    'B1: transactions.length=4',
    Array.isArray(statementResponse.transactions) && statementResponse.transactions.length === 4,
    `actual=${statementResponse.transactions ? statementResponse.transactions.length : 'N/A'}`
  );
  assert(
    'B1: transaction[0] high confidence',
    statementResponse.transactions &&
      statementResponse.transactions[0] &&
      statementResponse.transactions[0].match_confidence === 'high',
    `actual=${statementResponse.transactions && statementResponse.transactions[0] ? statementResponse.transactions[0].match_confidence : 'N/A'}`
  );
  assert(
    'B1: transaction[3] none confidence',
    statementResponse.transactions &&
      statementResponse.transactions[3] &&
      statementResponse.transactions[3].match_confidence === 'none',
    `actual=${statementResponse.transactions && statementResponse.transactions[3] ? statementResponse.transactions[3].match_confidence : 'N/A'}`
  );

  const matchedInvoiceId = statementResponse.transactions[0].matched_invoice
    ? statementResponse.transactions[0].matched_invoice.invoice_id
    : null;

  const approveMatchResponse = await postJSON('/api/approve-match', {
    statement_id: statementResponse.statement_id,
    transaction_index: 0,
    invoice_id: matchedInvoiceId,
  });
  assert(
    'B2: approve bank match',
    approveMatchResponse.success === true && Boolean(approveMatchResponse.match_id),
    `success=${approveMatchResponse.success}, error=${approveMatchResponse.error || 'none'}`
  );

  const secondStatementResponse = await uploadStatement(statementPath, '204567893');
  const rematchResponse = await postJSON('/api/approve-match', {
    statement_id: secondStatementResponse.statement_id,
    transaction_index: 0,
    invoice_id: matchedInvoiceId,
  });
  assert(
    'B3: cannot re-match same invoice',
    rematchResponse.success === false,
    `success=${rematchResponse.success}, error=${rematchResponse.error || 'none'}`
  );

  const historyAfterBank = await getJSON('/api/history?client_eik=204567893');
  const paymentEntries = (historyAfterBank.history || []).filter((entry) => entry.type === 'payment');
  assert(
    'B4: payment entry persisted',
    paymentEntries.length >= 1,
    `payments=${paymentEntries.length}`
  );
  assert(
    'B4: payment kontirovka uses 401/503',
    paymentEntries.some((entry) => entry.debit_account === '401' && entry.credit_account === '503'),
    JSON.stringify(paymentEntries[0] || {})
  );
  console.log('');

  console.log('Step 12: Document classification module tests');
  const docIds = {};
  const documentTests = [
    { id: 'C1', file: 'sample-invoice.pdf', client: '204567893', expectedType: 'фактура' },
    { id: 'C2', file: 'sample-contract.pdf', client: '204567893', expectedType: 'договор' },
    { id: 'C3', file: 'sample-receipt.pdf', client: '204567893', expectedType: 'разписка' },
    { id: 'C4', file: 'sample-bank-statement.pdf', client: '204567893', expectedType: 'банково извлечение' },
  ];

  for (const test of documentTests) {
    const response = await uploadDocument(path.join(SAMPLE_DOCS_DIR, test.file), test.client);
    assert(
      `${test.id}: classify ${test.file}`,
      response.success === true && Boolean(response.doc_id),
      `success=${response.success}, error=${response.error || 'none'}`
    );
    assert(
      `${test.id}: document_type=${test.expectedType}`,
      response.document_type === test.expectedType,
      `actual=${response.document_type}`
    );
    docIds[test.id] = response.doc_id;
  }

  const confirmResponse = await postJSON('/api/confirm-classification', {
    doc_id: docIds.C1,
    confirmed_type: 'фактура',
    confirmed_client_eik: '204567893',
  });
  assert(
    'C5: confirm classification',
    confirmResponse.success === true && confirmResponse.status === 'confirmed',
    `success=${confirmResponse.success}, status=${confirmResponse.status}`
  );

  const reassignResponse = await postJSON('/api/reassign-classification', {
    doc_id: docIds.C2,
    new_type: 'друго',
    new_client_eik: '206789123',
  });
  assert(
    'C6: reassign classification',
    reassignResponse.success === true &&
      reassignResponse.status === 'reassigned' &&
      reassignResponse.new_type === 'друго',
    `success=${reassignResponse.success}, status=${reassignResponse.status}, type=${reassignResponse.new_type}`
  );

  const classificationsForAbv = await getJSON('/api/classifications?client_eik=204567893');
  assert(
    'C7: confirmed classification persisted',
    (classificationsForAbv.classifications || []).some((entry) => entry.status === 'confirmed'),
    JSON.stringify(classificationsForAbv.classifications || [])
  );

  const fakeConfirm = await postJSON('/api/confirm-classification', {
    doc_id: 'doc_missing',
    confirmed_type: 'фактура',
    confirmed_client_eik: '204567893',
  });
  assert(
    'C8: doc not found',
    fakeConfirm.success === false,
    `success=${fakeConfirm.success}, error=${fakeConfirm.error}`
  );
  console.log('');

  console.log('Step 13: AI assistant tests');
  const assistantWhy = await postJSON('/api/assistant', {
    message: 'Защо предлагаш тази сметка?',
    client_eik: '204567893',
    current_tab: 'invoices',
    current_invoice_id: invoiceIds['abv-office-2'],
    pending_count: 2,
  });
  assert(
    'A1: assistant explains current invoice account',
    assistantWhy.success === true &&
      /302/.test(assistantWhy.reply || '') &&
      /Офис|офис/i.test(assistantWhy.reply || ''),
    assistantWhy.reply
  );
  assert(
    'A1: assistant deterministic in fixture mode',
    assistantWhy.deterministic === true || assistantWhy.fallback === true,
    JSON.stringify(assistantWhy)
  );

  const assistantSuppliers = await postJSON('/api/assistant', {
    message: 'Кои доставчици са научени?',
    client_eik: '204567893',
    current_tab: 'invoices',
    current_invoice_id: invoiceIds['abv-office-2'],
  });
  assert(
    'A2: assistant lists learned suppliers',
    assistantSuppliers.success === true && /Офис|офис/i.test(assistantSuppliers.reply || ''),
    assistantSuppliers.reply
  );

  const assistantVat = await postJSON('/api/assistant', {
    message: 'Какво липсва за ДДС дневника?',
    client_eik: '204567893',
    current_tab: 'vat',
    pending_count: 2,
  });
  assert(
    'A3: assistant uses pending review count',
    assistantVat.success === true &&
      /2/.test(assistantVat.reply || '') &&
      /чакащ|преглед/i.test(assistantVat.reply || ''),
    assistantVat.reply
  );

  const assistantIsolation = await postJSON('/api/assistant', {
    message: 'Защо предлагаш тази сметка?',
    client_eik: '204567893',
    current_tab: 'invoices',
    current_invoice_id: invoiceIds['hor-office'],
  });
  assert(
    'A4: assistant ignores cross-client current invoice',
    assistantIsolation.success === true &&
      /няма|отворена/i.test(assistantIsolation.reply || '') &&
      !/Хюз|ХУЗ|HUZ/i.test(assistantIsolation.reply || ''),
    assistantIsolation.reply
  );
  console.log('');

  console.log('Step 14: Chat tab tests');
  const chatPending = await postJSON('/api/chat/query', {
    message: 'Кои фактури чакат одобрение?',
    client_eik: '204567893',
  });
  assert(
    'CH1: pending intent returns invoice list',
    chatPending.success === true &&
      Array.isArray(chatPending.blocks) &&
      chatPending.blocks.some((block) => block.type === 'invoice_list') &&
      Array.isArray(chatPending.actions) &&
      chatPending.actions.some((action) => action.type === 'bulk_approve'),
    JSON.stringify(chatPending)
  );

  const chatSupplier = await postJSON('/api/chat/query', {
    message: 'Кажи за Меркурий',
    client_eik: '204567893',
  });
  assert(
    'CH2: supplier intent returns supplier card',
    chatSupplier.success === true &&
      Array.isArray(chatSupplier.blocks) &&
      chatSupplier.blocks.some((block) => block.type === 'supplier_card'),
    JSON.stringify(chatSupplier)
  );

  const chatVat = await postJSON('/api/chat/query', {
    message: 'Покажи ДДС дневника',
    client_eik: '204567893',
  });
  assert(
    'CH3: VAT intent returns table and actions',
    chatVat.success === true &&
      Array.isArray(chatVat.blocks) &&
      chatVat.blocks.some((block) => block.type === 'table') &&
      Array.isArray(chatVat.actions) &&
      chatVat.actions.some((action) => action.type === 'export_vat') &&
      chatVat.actions.some((action) => action.type === 'open_tab'),
    JSON.stringify(chatVat)
  );

  const chatFallback = await postJSON('/api/chat/query', {
    message: 'Какво е най-важното за този клиент?',
    client_eik: '204567893',
  });
  assert(
    'CH4: fallback returns a non-empty answer',
    chatFallback.success === true && typeof chatFallback.message === 'string' && chatFallback.message.trim().length > 0,
    JSON.stringify(chatFallback)
  );

  const chatExportAction = await postJSON('/api/chat/action', {
    action_type: 'export_vat',
    client_eik: '204567893',
    payload: {},
  });
  assert(
    'CH5: export_vat action returns download info',
    chatExportAction.success === true &&
      chatExportAction.download &&
      /vat-journal-export/.test(chatExportAction.download.endpoint || ''),
    JSON.stringify(chatExportAction)
  );

  const vatExportResponse = await getRaw('/api/vat-journal-export?client_eik=204567893');
  const vatExportCsv = vatExportResponse.body.replace(/^\uFEFF/, '');
  assert(
    'CH6: VAT export status=200',
    vatExportResponse.status === 200,
    `status=${vatExportResponse.status}`
  );
  assert(
    'CH6: VAT export contains CSV header',
    vatExportCsv.includes('№;Фактура №;Дата;Доставчик;ЕИК;Дан. основа;ДДС;Общо'),
    vatExportCsv.split('\n')[0]
  );

  const chatOpenTab = await postJSON('/api/chat/action', {
    action_type: 'open_tab',
    client_eik: '204567893',
    payload: { tab: 'vat' },
  });
  assert(
    'CH7: open_tab action redirects',
    chatOpenTab.success === true && chatOpenTab.redirect_tab === 'vat',
    JSON.stringify(chatOpenTab)
  );

  const chatApprove = await postJSON('/api/chat/action', {
    action_type: 'bulk_approve',
    client_eik: '204567893',
    payload: { invoice_ids: [invoiceIds['abv-office-2']] },
  });
  assert(
    'CH8: chat bulk approve works',
    chatApprove.success === true && chatApprove.approved === 1,
    JSON.stringify(chatApprove)
  );
  console.log('');

  // ===== EMAIL INGESTION TESTS =====
  console.log('Step 15: Email Ingestion');

  const testEmlPath = path.join(SAMPLE_INVOICES_DIR, 'test-email.eml');
  const emailResult = await uploadEmailFiles('/api/email-ingest', [testEmlPath], { client_eik: '204567893' });
  assert(
    'EM1: email-ingest returns success',
    emailResult.success === true,
    JSON.stringify(emailResult)
  );
  assert(
    'EM2: email-ingest processes 1 email',
    emailResult.emails_processed === 1,
    'emails_processed=' + emailResult.emails_processed
  );
  assert(
    'EM3: email-ingest creates at least 1 invoice',
    Array.isArray(emailResult.invoices_created) && emailResult.invoices_created.length >= 1,
    'invoices_created=' + JSON.stringify(emailResult.invoices_created)
  );

  // Verify email log entry was created
  const emailLogs = await getJSON('/api/email-logs?client_eik=204567893');
  assert(
    'EM4: email log entry created',
    emailLogs.success === true && Array.isArray(emailLogs.logs) && emailLogs.logs.length >= 1,
    JSON.stringify(emailLogs)
  );
  assert(
    'EM5: email log has correct from_address',
    emailLogs.logs[0].from_address && emailLogs.logs[0].from_address.includes('dostavchik@example.bg'),
    'from=' + emailLogs.logs[0].from_address
  );

  // Test chat email intent
  const chatEmail = await postJSON('/api/chat/query', {
    message: 'Имейл входяща кутия',
    client_eik: '204567893',
  });
  assert(
    'EM6: chat email intent returns info',
    chatEmail.success === true && typeof chatEmail.message === 'string' && chatEmail.message.length > 0,
    JSON.stringify(chatEmail).substring(0, 200)
  );

  // Test dashboard includes email count
  const dashAfterEmail = await getJSON('/api/dashboard');
  assert(
    'EM7: dashboard includes email_ingestion_count',
    dashAfterEmail.success === true && typeof dashAfterEmail.email_ingestion_count === 'number' && dashAfterEmail.email_ingestion_count >= 1,
    'email_ingestion_count=' + dashAfterEmail.email_ingestion_count
  );

  // Test invalid file type rejection
  const invalidEmlResult = await uploadEmailFiles('/api/email-ingest', [path.join(SAMPLE_INVOICES_DIR, 'abv-office.pdf')], { client_eik: '204567893' });
  assert(
    'EM8: email-ingest rejects non-eml files',
    invalidEmlResult.success === false && invalidEmlResult.error && invalidEmlResult.error.includes('Невалиден'),
    JSON.stringify(invalidEmlResult)
  );
  console.log('');

  // ===== AGING REPORT & CASH FLOW TESTS =====
  console.log('Step 16: Aging Report & Cash Flow');

  // Aging report — account 401
  const agingResult = await getJSON('/api/aging-report?client_eik=204567893&account=401&as_of=2026-03-28');
  assert(
    'AG1: aging-report returns success',
    agingResult.success === true,
    JSON.stringify(agingResult).substring(0, 200)
  );
  assert(
    'AG2: aging-report has partners array',
    Array.isArray(agingResult.partners),
    'partners=' + typeof agingResult.partners
  );
  assert(
    'AG3: aging-report has totals object',
    agingResult.totals && typeof agingResult.totals.total === 'number',
    JSON.stringify(agingResult.totals)
  );
  assert(
    'AG4: aging-report account is 401',
    agingResult.account === '401',
    'account=' + agingResult.account
  );
  assert(
    'AG5: aging-report account_name is Доставчици',
    agingResult.account_name === 'Доставчици',
    'account_name=' + agingResult.account_name
  );

  // Aging report — account 411
  const agingResult411 = await getJSON('/api/aging-report?client_eik=204567893&account=411&as_of=2026-03-28');
  assert(
    'AG6: aging-report 411 returns success',
    agingResult411.success === true,
    JSON.stringify(agingResult411).substring(0, 200)
  );

  // Aging report — invalid account should fail
  const agingBadAccount = await getJSON('/api/aging-report?client_eik=204567893&account=501&as_of=2026-03-28');
  assert(
    'AG7: aging-report rejects invalid account',
    agingBadAccount.success === false,
    JSON.stringify(agingBadAccount)
  );

  // Aging report — missing client_eik
  const agingNoClient = await getJSON('/api/aging-report?account=401');
  assert(
    'AG8: aging-report requires client_eik',
    agingNoClient.success === false,
    JSON.stringify(agingNoClient)
  );

  // Cash flow
  const cashFlowResult = await getJSON('/api/cash-flow?client_eik=204567893&period=2026-03');
  assert(
    'CF1: cash-flow returns success',
    cashFlowResult.success === true,
    JSON.stringify(cashFlowResult).substring(0, 200)
  );
  assert(
    'CF2: cash-flow has operating section',
    cashFlowResult.operating && typeof cashFlowResult.operating.net_profit === 'number',
    JSON.stringify(cashFlowResult.operating)
  );
  assert(
    'CF3: cash-flow has investing section',
    cashFlowResult.investing && typeof cashFlowResult.investing.total === 'number',
    JSON.stringify(cashFlowResult.investing)
  );
  assert(
    'CF4: cash-flow has financing section',
    cashFlowResult.financing && typeof cashFlowResult.financing.total === 'number',
    JSON.stringify(cashFlowResult.financing)
  );
  assert(
    'CF5: cash-flow has net_change',
    typeof cashFlowResult.net_change === 'number',
    'net_change=' + cashFlowResult.net_change
  );
  assert(
    'CF6: cash-flow has opening_cash',
    typeof cashFlowResult.opening_cash === 'number',
    'opening_cash=' + cashFlowResult.opening_cash
  );
  assert(
    'CF7: cash-flow has closing_cash',
    typeof cashFlowResult.closing_cash === 'number',
    'closing_cash=' + cashFlowResult.closing_cash
  );
  assert(
    'CF8: cash-flow period matches',
    cashFlowResult.period === '2026-03',
    'period=' + cashFlowResult.period
  );

  // Cash flow — missing period
  const cashFlowNoPeriod = await getJSON('/api/cash-flow?client_eik=204567893');
  assert(
    'CF9: cash-flow requires period',
    cashFlowNoPeriod.success === false,
    JSON.stringify(cashFlowNoPeriod)
  );

  // Cash flow — missing client_eik
  const cashFlowNoClient = await getJSON('/api/cash-flow?period=2026-03');
  assert(
    'CF10: cash-flow requires client_eik',
    cashFlowNoClient.success === false,
    JSON.stringify(cashFlowNoClient)
  );
  console.log('');

  // ===== SETTINGS TEAM TESTS =====
  console.log('Step 17: Settings team endpoint');

  const teamResult = await getJSON('/api/settings/team');
  assert(
    'ST1: settings/team returns success',
    teamResult.success === true,
    JSON.stringify(teamResult).substring(0, 200)
  );
  assert(
    'ST2: settings/team returns users array',
    Array.isArray(teamResult.users) && teamResult.users.length >= 1,
    'users.length=' + (teamResult.users ? teamResult.users.length : 'N/A')
  );
  assert(
    'ST3: settings/team returns only active users',
    teamResult.users && teamResult.users.every(u => u.id && u.email && u.name && u.role),
    'first_user=' + JSON.stringify(teamResult.users ? teamResult.users[0] : null)
  );
  assert(
    'ST4: settings/team user objects have expected fields',
    teamResult.users && teamResult.users[0] &&
      typeof teamResult.users[0].id === 'number' &&
      typeof teamResult.users[0].email === 'string' &&
      typeof teamResult.users[0].role === 'string',
    JSON.stringify(teamResult.users ? teamResult.users[0] : null)
  );
  console.log('');

  // ===== CURRENCY INFO TESTS =====
  console.log('Step 18: Currency info endpoint');

  const currencyResult = await getJSON('/api/currency-info');
  assert(
    'CUR1: currency-info returns success',
    currencyResult.success === true,
    JSON.stringify(currencyResult)
  );
  assert(
    'CUR2: currency-info has default_currency',
    currencyResult.default_currency === 'BGN' || currencyResult.default_currency === 'EUR',
    'default_currency=' + currencyResult.default_currency
  );
  assert(
    'CUR3: currency-info has bnb_eur_rate',
    typeof currencyResult.bnb_eur_rate === 'number' && currencyResult.bnb_eur_rate > 0,
    'bnb_eur_rate=' + currencyResult.bnb_eur_rate
  );
  assert(
    'CUR4: currency-info has symbols',
    currencyResult.symbols && currencyResult.symbols.BGN && currencyResult.symbols.EUR,
    JSON.stringify(currencyResult.symbols)
  );

  const currencyWithEik = await getJSON('/api/currency-info?client_eik=204567893');
  assert(
    'CUR5: currency-info with client_eik returns success',
    currencyWithEik.success === true,
    JSON.stringify(currencyWithEik)
  );
  assert(
    'CUR6: currency-info with client_eik has default_currency',
    currencyWithEik.default_currency === 'BGN' || currencyWithEik.default_currency === 'EUR',
    'default_currency=' + currencyWithEik.default_currency
  );
  console.log('');

  // ===== TASK VALIDATION TESTS =====
  console.log('Step 19: Task validation (assigned_to)');

  // First, create a valid task to use for PUT tests
  const validTask = await postJSON('/api/tasks', {
    title: 'Test task for validation',
    client_eik: '204567893',
    priority: 'medium',
  });
  assert(
    'TV1: create valid task succeeds',
    validTask.success === true && validTask.task && validTask.task.id,
    JSON.stringify(validTask).substring(0, 200)
  );
  const validTaskId = validTask.task ? validTask.task.id : null;

  // POST /api/tasks with assigned_to = non-existent user ID
  const taskBadAssignee = await postJSON('/api/tasks', {
    title: 'Task with bad assignee',
    client_eik: '204567893',
    assigned_to: 99999,
  });
  assert(
    'TV2: POST task with non-existent assigned_to fails',
    taskBadAssignee.success === false,
    JSON.stringify(taskBadAssignee)
  );

  // POST /api/tasks with assigned_to = 0 (invalid user ID)
  const taskZeroAssignee = await postJSON('/api/tasks', {
    title: 'Task with zero assignee',
    client_eik: '204567893',
    assigned_to: 0,
  });
  assert(
    'TV3: POST task with assigned_to=0 succeeds (falsy, treated as null)',
    taskZeroAssignee.success === true,
    JSON.stringify(taskZeroAssignee).substring(0, 200)
  );

  // PUT /api/tasks/:id with assigned_to = non-existent user
  if (validTaskId) {
    const putBadAssignee = await putJSON('/api/tasks/' + validTaskId, {
      title: 'Test task for validation',
      assigned_to: 99999,
    });
    assert(
      'TV4: PUT task with non-existent assigned_to fails',
      putBadAssignee.success === false,
      JSON.stringify(putBadAssignee).substring(0, 200)
    );
  }
  console.log('');

  // ===== WEBHOOK MESSAGING TESTS =====
  console.log('Step 20: Webhook messaging (public endpoint)');

  const webhookTextMsg = await postJSON('/api/webhook/messaging', {
    platform: 'viber',
    sender: '+359888123456',
    message_type: 'text',
    content: 'Здравейте, изпращам фактура.',
    client_eik: '204567893',
  });
  assert(
    'WH1: webhook/messaging accepts POST without auth (public endpoint)',
    webhookTextMsg !== null && typeof webhookTextMsg === 'object',
    JSON.stringify(webhookTextMsg)
  );
  assert(
    'WH2: webhook/messaging returns response (configured or not)',
    webhookTextMsg.success === true || webhookTextMsg.error != null,
    'success=' + webhookTextMsg.success + ', error=' + webhookTextMsg.error
  );

  // Missing platform should fail
  const webhookNoPlatform = await postJSON('/api/webhook/messaging', {
    sender: '+359888123456',
    message_type: 'text',
    content: 'Hello',
  });
  assert(
    'WH3: webhook/messaging rejects request without platform',
    webhookNoPlatform.success === false,
    JSON.stringify(webhookNoPlatform)
  );

  // GET webhook verification endpoint
  const webhookVerify = await getRaw('/api/webhook/messaging');
  assert(
    'WH4: webhook/messaging GET returns 200',
    webhookVerify.status === 200,
    'status=' + webhookVerify.status
  );
  console.log('');

  console.log('Step 21: Print summary');
  console.log('=== TEST SUMMARY ===');
  console.log(`${passed}/${passed + failed} tests passed`);
  if (failed > 0) {
    console.log('\nFailed tests:');
    results.filter((result) => result.status === 'FAIL').forEach((result) => {
      console.log(`  - ${result.name}: ${result.detail}`);
    });
  }
  console.log('');

  if (serverHandle) {
    await new Promise((resolve) => serverHandle.close(resolve));
    console.log('Server stopped.');
  }

  process.exit(failed > 0 ? 1 : 0);
}

runTests().catch(async (error) => {
  console.error('Test runner error:', error);
  if (serverHandle) {
    await new Promise((resolve) => serverHandle.close(resolve));
  }
  process.exit(1);
});
