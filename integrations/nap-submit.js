// integrations/nap-submit.js — NAP (НАП) file generation for Bulgarian tax filing
// Generates proper NAP-format files: VAT declaration, purchase/sales journals,
// Declaration 1 (Декларация обр.1) and Declaration 6 (Декларация обр.6)
// Files are packaged as ZIP for upload to the NAP portal (inetdec.nra.bg)

'use strict';

const archiver = require('archiver');
const iconv = require('iconv-lite');
const { Readable } = require('stream');

// ========================
// NAP format helpers
// ========================

function fmtNap(n) {
  return Number(n || 0).toFixed(2);
}

function fmtInt(n) {
  return String(Math.round(Number(n || 0)));
}

function padLeft(str, len, char) {
  str = String(str || '');
  char = char || ' ';
  while (str.length < len) str = char + str;
  return str;
}

function padRight(str, len, char) {
  str = String(str || '');
  char = char || ' ';
  while (str.length < len) str = str + char;
  return str.substring(0, len);
}

/**
 * Bulgarian working days per month (2026 approximate).
 * Used when employee data doesn't specify days worked.
 */
const BG_WORKING_DAYS_2026 = {
  1: 21,   // January
  2: 20,   // February
  3: 22,   // March
  4: 22,   // April
  5: 20,   // May
  6: 21,   // June
  7: 23,   // July
  8: 21,   // August
  9: 22,   // September
  10: 22,  // October
  11: 20,  // November
  12: 21,  // December
};

/**
 * Get working days for a given month.
 * Uses employee-specific data if available, otherwise falls back to the
 * Bulgarian 2026 working days lookup table.
 *
 * @param {number} month — 1-12
 * @param {object} [emp] — employee record, may contain days_worked
 * @returns {number}
 */
function getWorkingDays(month, emp) {
  if (emp && emp.days_worked != null && emp.days_worked !== '') {
    return parseInt(emp.days_worked, 10) || 22;
  }
  return BG_WORKING_DAYS_2026[month] || 22;
}

/**
 * Format date as DD.MM.YYYY (NAP standard format).
 */
function formatNapDate(dateStr) {
  if (!dateStr) return '';
  // Handle ISO format
  if (dateStr.includes('-') && dateStr.length >= 10) {
    const parts = dateStr.substring(0, 10).split('-');
    if (parts.length === 3) return parts[2] + '.' + parts[1] + '.' + parts[0];
  }
  // Already in DD.MM.YYYY
  if (/^\d{2}\.\d{2}\.\d{4}$/.test(dateStr)) return dateStr;
  return dateStr;
}

/**
 * Format EIK/BULSTAT with proper padding for NAP.
 */
function formatEik(eik) {
  return String(eik || '').replace(/\s/g, '').padStart(13, ' ');
}

// ========================
// VAT Declaration XML generation
// ========================

/**
 * Generate NAP-format VAT declaration XML (Справка-декларация по ЗДДС).
 * This generates the XML per NAP XSD specifications for electronic filing.
 *
 * @param {string} clientEik — company EIK/BULSTAT
 * @param {string} period — YYYY-MM format
 * @param {Array} purchaseJournal — purchase entries from getVatJournalPayload
 * @param {Array} salesJournal — sales entries from getVatJournalPayload
 * @param {object} [declaration] — pre-computed declaration cells (from buildNapDeclaration)
 * @param {object} [companyInfo] — { name, mol, address, city }
 * @returns {string} XML content
 */
function generateVatDeclarationXML(clientEik, period, purchaseJournal, salesJournal, declaration, companyInfo) {
  const periodParts = (period || '').split('-');
  const year = periodParts[0] || new Date().getFullYear().toString();
  const month = periodParts[1] || '01';

  const info = companyInfo || {};
  const companyName = escapeXml(info.name || '');
  const mol = escapeXml(info.mol || '');
  const address = escapeXml(info.address || '');
  const city = escapeXml(info.city || '');

  // Compute declaration totals if not provided
  const decl = declaration || computeDeclarationFromJournals(purchaseJournal, salesJournal);

  const xml = [
    '<?xml version="1.0" encoding="windows-1251"?>',
    '<VATDeclaration xmlns="http://www.nap.bg/xsd/vat_declaration">',
    '  <Header>',
    '    <EIK>' + escapeXml(clientEik) + '</EIK>',
    '    <CompanyName>' + companyName + '</CompanyName>',
    '    <MOL>' + mol + '</MOL>',
    '    <Address>' + address + '</Address>',
    '    <City>' + city + '</City>',
    '    <TaxPeriod>',
    '      <Year>' + year + '</Year>',
    '      <Month>' + month + '</Month>',
    '    </TaxPeriod>',
    '  </Header>',
    '  <Declaration>',
    '    <!-- Продажби (Sales) -->',
    '    <Cell01>' + fmtNap(decl.cell_01) + '</Cell01>',
    '    <Cell11>' + fmtNap(decl.cell_11) + '</Cell11>',
    '    <Cell02>' + fmtNap(decl.cell_02) + '</Cell02>',
    '    <Cell12>' + fmtNap(decl.cell_12) + '</Cell12>',
    '    <Cell03>' + fmtNap(decl.cell_03) + '</Cell03>',
    '    <Cell13>' + fmtNap(decl.cell_13) + '</Cell13>',
    '    <!-- ВОП / Чл.117 -->',
    '    <Cell14>' + fmtNap(decl.cell_14) + '</Cell14>',
    '    <Cell24>' + fmtNap(decl.cell_24) + '</Cell24>',
    '    <!-- Покупки (Purchases) -->',
    '    <Cell31>' + fmtNap(decl.cell_31) + '</Cell31>',
    '    <Cell41>' + fmtNap(decl.cell_41) + '</Cell41>',
    '    <Cell32>' + fmtNap(decl.cell_32) + '</Cell32>',
    '    <Cell42>' + fmtNap(decl.cell_42) + '</Cell42>',
    '    <Cell30>' + fmtNap(decl.cell_30) + '</Cell30>',
    '    <Cell34>' + fmtNap(decl.cell_34) + '</Cell34>',
    '    <Cell44>' + fmtNap(decl.cell_44) + '</Cell44>',
    '    <!-- Резултат -->',
    '    <Cell50>' + fmtNap(decl.cell_50) + '</Cell50>',
    '    <Cell60>' + fmtNap(decl.cell_60) + '</Cell60>',
    '    <Cell70>' + fmtNap(decl.cell_70) + '</Cell70>',
    '    <Cell80>' + fmtNap(decl.cell_80) + '</Cell80>',
    '    <Cell81>' + fmtNap(decl.cell_81) + '</Cell81>',
    '    <Cell82>' + fmtNap(decl.cell_82) + '</Cell82>',
    '  </Declaration>',
    '  <PurchaseJournal>',
    '    <EntryCount>' + (purchaseJournal || []).length + '</EntryCount>',
    '    <TotalTaxBase>' + fmtNap(sumField(purchaseJournal, 'tax_base')) + '</TotalTaxBase>',
    '    <TotalVAT>' + fmtNap(sumField(purchaseJournal, 'vat_amount')) + '</TotalVAT>',
    '  </PurchaseJournal>',
    '  <SalesJournal>',
    '    <EntryCount>' + (salesJournal || []).length + '</EntryCount>',
    '    <TotalTaxBase>' + fmtNap(sumField(salesJournal, 'tax_base')) + '</TotalTaxBase>',
    '    <TotalVAT>' + fmtNap(sumField(salesJournal, 'vat_amount')) + '</TotalVAT>',
    '  </SalesJournal>',
    '</VATDeclaration>',
  ];

  return xml.join('\r\n');
}

/**
 * Generate NAP purchase journal text file (POKUPKI.TXT) — win1251 encoded.
 */
function generatePurchaseJournalTxt(entries) {
  const lines = (entries || []).map((e) => buildNapLine(e));
  return lines.join('\r\n') + (lines.length > 0 ? '\r\n' : '');
}

/**
 * Generate NAP sales journal text file (PRODAJBI.TXT) — win1251 encoded.
 */
function generateSalesJournalTxt(entries) {
  const lines = (entries || []).map((e) => buildNapLine(e));
  return lines.join('\r\n') + (lines.length > 0 ? '\r\n' : '');
}

/**
 * Generate NAP declaration text file (DEKLAR.TXT) — win1251 encoded.
 */
function generateDeclarationTxt(declaration) {
  const decl = declaration || {};
  const lines = [
    '01;' + fmtNap(decl.cell_01),
    '11;' + fmtNap(decl.cell_11),
    '02;' + fmtNap(decl.cell_02),
    '12;' + fmtNap(decl.cell_12),
    '03;' + fmtNap(decl.cell_03),
    '13;' + fmtNap(decl.cell_13),
    '14;' + fmtNap(decl.cell_14),
    '24;' + fmtNap(decl.cell_24),
    '31;' + fmtNap(decl.cell_31),
    '41;' + fmtNap(decl.cell_41),
    '32;' + fmtNap(decl.cell_32),
    '42;' + fmtNap(decl.cell_42),
    '30;' + fmtNap(decl.cell_30),
    '34;' + fmtNap(decl.cell_34),
    '44;' + fmtNap(decl.cell_44),
    '50;' + fmtNap(decl.cell_50),
    '60;' + fmtNap(decl.cell_60),
    '70;' + fmtNap(decl.cell_70),
    '80;' + fmtNap(decl.cell_80 || (decl.cell_70 < 0 ? Math.abs(decl.cell_70) : 0)),
    '81;' + fmtNap(decl.cell_81 || 0),
    '82;' + fmtNap(decl.cell_82 || 0),
  ];
  return lines.join('\r\n') + '\r\n';
}

function buildNapLine(entry) {
  var padInvNo = function (num) {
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
    '0.00',
  ].join('|');
}

// ========================
// Declaration 1 (Декларация обр.1) — Employee insurance data
// ========================

/**
 * Generate Declaration 1 XML (Данни за осигуряване на лица).
 * Per Наредба Н-13, this declares monthly social/health insurance per employee.
 *
 * @param {Array} employees — employee records with salary, egn, insurance data
 * @param {string} period — YYYY-MM
 * @param {string} clientEik — company EIK
 * @param {object} [companyInfo] — { name, mol }
 * @returns {string} XML content
 */
function generateDeclaration1XML(employees, period, clientEik, companyInfo) {
  const periodParts = (period || '').split('-');
  const year = periodParts[0] || new Date().getFullYear().toString();
  const month = periodParts[1] || '01';
  const info = companyInfo || {};

  const employeeEntries = (employees || []).map((emp) => {
    const baseSalary = parseFloat(emp.base_salary) || 0;
    // Bulgarian social insurance rates (2026 approximate)
    const doiRate = 0.1858; // ДОО employer portion
    const zzRate = 0.048;   // ЗО employer portion
    const doiEmployee = 0.1382; // ДОО employee portion
    const zzEmployee = 0.032;   // ЗО employee portion
    const ddflRate = 0.10;  // ДДФЛ (flat 10% income tax)

    const insuranceIncome = baseSalary;
    const doiEmployer = roundBg(baseSalary * doiRate);
    const zzEmployer = roundBg(baseSalary * zzRate);
    const doiEmp = roundBg(baseSalary * doiEmployee);
    const zzEmp = roundBg(baseSalary * zzEmployee);
    const taxableIncome = roundBg(baseSalary - doiEmp - zzEmp);
    const incomeTax = roundBg(taxableIncome * ddflRate);

    return [
      '  <Employee>',
      '    <EGN>' + escapeXml(emp.egn || '') + '</EGN>',
      '    <Name>' + escapeXml(emp.name || '') + '</Name>',
      '    <InsuranceType>01</InsuranceType>',
      '    <DaysWorked>' + getWorkingDays(parseInt(month, 10), emp) + '</DaysWorked>',
      '    <InsuranceIncome>' + fmtNap(insuranceIncome) + '</InsuranceIncome>',
      '    <DOO_Employer>' + fmtNap(doiEmployer) + '</DOO_Employer>',
      '    <DOO_Employee>' + fmtNap(doiEmp) + '</DOO_Employee>',
      '    <ZO_Employer>' + fmtNap(zzEmployer) + '</ZO_Employer>',
      '    <ZO_Employee>' + fmtNap(zzEmp) + '</ZO_Employee>',
      '    <TaxableIncome>' + fmtNap(taxableIncome) + '</TaxableIncome>',
      '    <IncomeTax>' + fmtNap(incomeTax) + '</IncomeTax>',
      '  </Employee>',
    ].join('\r\n');
  });

  const xml = [
    '<?xml version="1.0" encoding="windows-1251"?>',
    '<Declaration1 xmlns="http://www.nap.bg/xsd/declaration1">',
    '  <Header>',
    '    <EIK>' + escapeXml(clientEik || '') + '</EIK>',
    '    <CompanyName>' + escapeXml(info.name || '') + '</CompanyName>',
    '    <MOL>' + escapeXml(info.mol || '') + '</MOL>',
    '    <TaxPeriod>',
    '      <Year>' + year + '</Year>',
    '      <Month>' + month + '</Month>',
    '    </TaxPeriod>',
    '    <EmployeeCount>' + (employees || []).length + '</EmployeeCount>',
    '  </Header>',
    '  <Employees>',
    employeeEntries.join('\r\n'),
    '  </Employees>',
    '</Declaration1>',
  ];

  return xml.join('\r\n');
}

/**
 * Generate Declaration 1 text file (EMPL2001.TXT format for NAP).
 * This is the flat-file format that NAP actually accepts.
 *
 * @param {Array} employees
 * @param {string} period — YYYY-MM
 * @param {string} clientEik
 * @returns {string} text content (to be win1251 encoded)
 */
function generateDeclaration1Txt(employees, period, clientEik) {
  const periodParts = (period || '').split('-');
  const year = periodParts[0] || new Date().getFullYear().toString();
  const month = periodParts[1] || '01';

  const lines = (employees || []).map((emp, idx) => {
    const baseSalary = parseFloat(emp.base_salary) || 0;
    const doiEmp = roundBg(baseSalary * 0.1382);
    const zzEmp = roundBg(baseSalary * 0.032);
    const taxableIncome = roundBg(baseSalary - doiEmp - zzEmp);
    const incomeTax = roundBg(taxableIncome * 0.10);

    // NAP Declaration 1 line format (pipe-delimited per NAP spec):
    // record_type|EGN|name|insurance_type|days_worked|gross_salary|DOO_employer|DOO_employee|ZO_employer|ZO_employee|DDFL
    const workingDays = getWorkingDays(parseInt(month, 10), emp);
    return [
      '01',                                    // record type
      String(emp.egn || ''),                    // employee EGN
      String(emp.name || ''),                   // employee name
      '01',                                     // insurance type (01 = standard employment)
      String(workingDays),                       // working days for the month
      fmtNap(baseSalary),                       // gross salary / insurance income
      fmtNap(roundBg(baseSalary * 0.1858)),     // DOO employer
      fmtNap(doiEmp),                           // DOO employee
      fmtNap(roundBg(baseSalary * 0.048)),      // ZO employer
      fmtNap(zzEmp),                            // ZO employee
      fmtNap(incomeTax),                        // DDFL (income tax)
    ].join('|');
  });

  return lines.join('\r\n') + (lines.length > 0 ? '\r\n' : '');
}

// ========================
// Declaration 6 (Декларация обр.6) — Total insurance obligations
// ========================

/**
 * Generate Declaration 6 XML (Данни за дължими осигурителни вноски).
 * Monthly aggregate of all insurance contributions due.
 *
 * @param {object} totals — { totalDOO, totalZO, totalDDFL, employeeCount, totalInsuranceIncome }
 * @param {string} period — YYYY-MM
 * @param {string} clientEik
 * @param {object} [companyInfo] — { name, mol }
 * @returns {string} XML content
 */
function generateDeclaration6XML(totals, period, clientEik, companyInfo) {
  const periodParts = (period || '').split('-');
  const year = periodParts[0] || new Date().getFullYear().toString();
  const month = periodParts[1] || '01';
  const info = companyInfo || {};
  const t = totals || {};

  const xml = [
    '<?xml version="1.0" encoding="windows-1251"?>',
    '<Declaration6 xmlns="http://www.nap.bg/xsd/declaration6">',
    '  <Header>',
    '    <EIK>' + escapeXml(clientEik || '') + '</EIK>',
    '    <CompanyName>' + escapeXml(info.name || '') + '</CompanyName>',
    '    <MOL>' + escapeXml(info.mol || '') + '</MOL>',
    '    <TaxPeriod>',
    '      <Year>' + year + '</Year>',
    '      <Month>' + month + '</Month>',
    '    </TaxPeriod>',
    '  </Header>',
    '  <Obligations>',
    '    <Code>1</Code>',
    '    <PaymentDate>' + year + '-' + month + '-25</PaymentDate>',
    '    <EmployeeCount>' + fmtInt(t.employeeCount) + '</EmployeeCount>',
    '    <TotalInsuranceIncome>' + fmtNap(t.totalInsuranceIncome) + '</TotalInsuranceIncome>',
    '    <DOO>' + fmtNap(t.totalDOO) + '</DOO>',
    '    <ZO>' + fmtNap(t.totalZO) + '</ZO>',
    '    <DDFL>' + fmtNap(t.totalDDFL) + '</DDFL>',
    '    <TotalDue>' + fmtNap((t.totalDOO || 0) + (t.totalZO || 0) + (t.totalDDFL || 0)) + '</TotalDue>',
    '  </Obligations>',
    '</Declaration6>',
  ];

  return xml.join('\r\n');
}

/**
 * Generate Declaration 6 text file (flat format for NAP).
 *
 * @param {object} totals
 * @param {string} period — YYYY-MM
 * @param {string} clientEik
 * @returns {string} text content
 */
function generateDeclaration6Txt(totals, period, clientEik) {
  const periodParts = (period || '').split('-');
  const year = periodParts[0] || new Date().getFullYear().toString();
  const month = periodParts[1] || '01';
  const t = totals || {};

  // NAP Declaration 6 line format (pipe-delimited per NAP spec)
  const line = [
    '06',                                // record type
    String(clientEik || ''),             // EIK
    month,                              // month
    year,                               // year
    '1',                                // code (1 = regular employment)
    year + '-' + month + '-25',         // payment date
    fmtInt(t.employeeCount),            // employee count
    fmtNap(t.totalInsuranceIncome),     // total insurance income
    fmtNap(t.totalDOO),                // total DOO
    fmtNap(t.totalZO),                 // total ZO
    fmtNap(t.totalDDFL),               // total DDFL
  ].join('|');

  return line + '\r\n';
}

// ========================
// Compute declaration totals from employee data
// ========================

/**
 * Compute Declaration 6 totals from employee list.
 * @param {Array} employees
 * @returns {object} { totalDOO, totalZO, totalDDFL, employeeCount, totalInsuranceIncome }
 */
function computeDeclaration6Totals(employees) {
  const emps = employees || [];
  let totalDOO = 0;
  let totalZO = 0;
  let totalDDFL = 0;
  let totalInsuranceIncome = 0;

  for (const emp of emps) {
    const baseSalary = parseFloat(emp.base_salary) || 0;
    totalInsuranceIncome += baseSalary;

    // Total DOO = employer + employee portions
    totalDOO += roundBg(baseSalary * 0.1858) + roundBg(baseSalary * 0.1382);
    // Total ZO = employer + employee portions
    totalZO += roundBg(baseSalary * 0.048) + roundBg(baseSalary * 0.032);

    const doiEmp = roundBg(baseSalary * 0.1382);
    const zzEmp = roundBg(baseSalary * 0.032);
    const taxableIncome = roundBg(baseSalary - doiEmp - zzEmp);
    totalDDFL += roundBg(taxableIncome * 0.10);
  }

  return {
    totalDOO: roundBg(totalDOO),
    totalZO: roundBg(totalZO),
    totalDDFL: roundBg(totalDDFL),
    employeeCount: emps.length,
    totalInsuranceIncome: roundBg(totalInsuranceIncome),
  };
}

// ========================
// Package for NAP (ZIP)
// ========================

/**
 * Package multiple files into a ZIP archive for NAP submission.
 * Returns a Promise that resolves with a Buffer containing the ZIP.
 *
 * @param {Array<{ name: string, content: string|Buffer, encoding?: string }>} files
 *   Each file: { name: 'POKUPKI.TXT', content: '...', encoding: 'win1251' }
 * @returns {Promise<Buffer>}
 */
function packageForNap(files) {
  return new Promise((resolve, reject) => {
    const archive = archiver('zip', { zlib: { level: 9 } });
    const chunks = [];

    archive.on('data', (chunk) => chunks.push(chunk));
    archive.on('end', () => resolve(Buffer.concat(chunks)));
    archive.on('error', (err) => reject(new Error('Грешка при създаване на ZIP архив: ' + err.message)));

    for (const file of (files || [])) {
      let content = file.content;
      // Encode to Windows-1251 if specified (NAP requires win1251 for TXT files)
      if (file.encoding === 'win1251' && typeof content === 'string') {
        content = iconv.encode(content, 'win1251');
      } else if (typeof content === 'string') {
        content = Buffer.from(content, 'utf8');
      }
      archive.append(content, { name: file.name });
    }

    archive.finalize();
  });
}

/**
 * Prepare a complete VAT filing package for NAP.
 * Generates all required files and packages them as ZIP.
 *
 * @param {string} clientEik
 * @param {string} period — YYYY-MM
 * @param {Array} purchaseJournal
 * @param {Array} salesJournal
 * @param {object} declaration — declaration cells
 * @param {object} [companyInfo]
 * @returns {Promise<{ zipBuffer: Buffer, filename: string, files: string[] }>}
 */
async function prepareVatFiling(clientEik, period, purchaseJournal, salesJournal, declaration, companyInfo) {
  const periodParts = (period || '').split('-');
  const year = periodParts[0] || '';
  const month = periodParts[1] || '';

  const pokupkiTxt = generatePurchaseJournalTxt(purchaseJournal);
  const prodajbiTxt = generateSalesJournalTxt(salesJournal);
  const deklarTxt = generateDeclarationTxt(declaration);
  const vatXml = generateVatDeclarationXML(clientEik, period, purchaseJournal, salesJournal, declaration, companyInfo);

  const files = [
    { name: 'POKUPKI.TXT', content: pokupkiTxt, encoding: 'win1251' },
    { name: 'PRODAJBI.TXT', content: prodajbiTxt, encoding: 'win1251' },
    { name: 'DEKLAR.TXT', content: deklarTxt, encoding: 'win1251' },
    { name: 'VAT_DECLARATION.xml', content: vatXml },
  ];

  const zipBuffer = await packageForNap(files);
  const filename = 'VAT_' + year + month + '_' + clientEik + '.zip';

  return {
    zipBuffer,
    filename,
    files: files.map((f) => f.name),
    purchaseCount: (purchaseJournal || []).length,
    salesCount: (salesJournal || []).length,
    declaration,
  };
}

/**
 * Prepare a Declaration 1 + Declaration 6 filing package.
 *
 * @param {string} clientEik
 * @param {string} period — YYYY-MM
 * @param {Array} employees
 * @param {object} [companyInfo]
 * @returns {Promise<{ zipBuffer: Buffer, filename: string, files: string[], totals: object }>}
 */
async function prepareInsuranceFiling(clientEik, period, employees, companyInfo) {
  const periodParts = (period || '').split('-');
  const year = periodParts[0] || '';
  const month = periodParts[1] || '';

  const totals = computeDeclaration6Totals(employees);

  const decl1Xml = generateDeclaration1XML(employees, period, clientEik, companyInfo);
  const decl1Txt = generateDeclaration1Txt(employees, period, clientEik);
  const decl6Xml = generateDeclaration6XML(totals, period, clientEik, companyInfo);
  const decl6Txt = generateDeclaration6Txt(totals, period, clientEik);

  const files = [
    { name: 'DECL1.xml', content: decl1Xml },
    { name: 'EMPL2001.TXT', content: decl1Txt, encoding: 'win1251' },
    { name: 'DECL6.xml', content: decl6Xml },
    { name: 'DECL6.TXT', content: decl6Txt, encoding: 'win1251' },
  ];

  const zipBuffer = await packageForNap(files);
  const filename = 'DECL_1_6_' + year + month + '_' + clientEik + '.zip';

  return {
    zipBuffer,
    filename,
    files: files.map((f) => f.name),
    totals,
    employeeCount: (employees || []).length,
  };
}

// ========================
// Utility functions
// ========================

function escapeXml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function roundBg(n) {
  return Math.round((n + Number.EPSILON) * 100) / 100;
}

function sumField(arr, field) {
  return (arr || []).reduce((s, e) => s + (parseFloat(e[field]) || 0), 0);
}

function computeDeclarationFromJournals(purchaseJournal, salesJournal) {
  const purchaseTaxBase = sumField(purchaseJournal, 'tax_base');
  const purchaseVat = sumField(purchaseJournal, 'vat_amount');
  const salesTaxBase = sumField(salesJournal, 'tax_base');
  const salesVat = sumField(salesJournal, 'vat_amount');
  const cell_50 = salesVat - purchaseVat;

  return {
    cell_01: salesTaxBase,
    cell_11: salesVat,
    cell_02: 0, cell_12: 0,
    cell_03: 0, cell_13: 0,
    cell_14: 0, cell_24: 0,
    cell_31: purchaseTaxBase,
    cell_41: purchaseVat,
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

module.exports = {
  // VAT Declaration
  generateVatDeclarationXML,
  generatePurchaseJournalTxt,
  generateSalesJournalTxt,
  generateDeclarationTxt,
  prepareVatFiling,
  // Declaration 1
  generateDeclaration1XML,
  generateDeclaration1Txt,
  // Declaration 6
  generateDeclaration6XML,
  generateDeclaration6Txt,
  computeDeclaration6Totals,
  // Insurance filing (Decl 1+6)
  prepareInsuranceFiling,
  // ZIP packaging
  packageForNap,
};
