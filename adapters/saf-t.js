// adapters/saf-t.js — SAF-T (Standard Audit File for Tax) XML export
// OECD/EU standard, mandatory in Bulgaria from 2026 (large companies) to 2030 (all).
// Namespace: urn:StandardAuditFile-Tax:BG_1.0

const { todayISO } = require('./helpers');

module.exports = {
  id: 'saf-t',
  name: 'SAF-T',
  nameBG: 'SAF-T Одит файл',
  icon: '\uD83D\uDEE1\uFE0F',
  category: 'compliance',
  description: 'Standard Audit File for Tax (OECD/EU) — стандартен одит файл за данъчни цели',
  fileExtension: 'xml',
  mimeType: 'application/xml',

  export(invoices, options) {
    const clientEik = options.clientEik || options.client_eik || '';
    const month = parseInt(options.month, 10);
    const year = parseInt(options.year, 10);
    const monthStr = String(month).padStart(2, '0');
    const periodStart = year + '-' + monthStr + '-01';
    const lastDay = new Date(year, month, 0).getDate();
    const periodEnd = year + '-' + monthStr + '-' + String(lastDay).padStart(2, '0');
    const period = year + '-' + monthStr;

    // Load dependencies lazily (db is a singleton, smetkoplan is static JSON)
    const db = require('../db');
    const smetkoplan = require('../data/smetkoplan.json');
    const accounts = smetkoplan.accounts || [];

    // Get client info
    const client = db.getClient(clientEik);
    const companyName = client ? client.name : '';
    const companyCity = client ? (client.city || '') : '';

    // Filter invoices by period (invoice_date within month/year)
    const periodInvoices = invoices.filter(function(inv) {
      if (!inv.invoice_date) return false;
      // invoice_date can be YYYY-MM-DD or DD.MM.YYYY
      var d = normalizeDate(inv.invoice_date);
      return d >= periodStart && d <= periodEnd;
    });
    const exportedIds = periodInvoices.map(function(inv) { return inv.invoice_id; }).filter(Boolean);

    // Get journal data for the period
    var journalLines = [];
    try {
      var result = db.getJournalEntries(clientEik, { period: period, limit: 100000 });
      journalLines = result.entries || [];
    } catch (e) {
      // If journal query fails, continue with empty journal
      journalLines = [];
    }

    // Get journal entry headers for descriptions
    var journalHeaders = [];
    try {
      journalHeaders = db.getJournalEntryHeaders(clientEik, null, period) || [];
    } catch (e) {
      journalHeaders = [];
    }

    // Build XML document
    var xml = '<?xml version="1.0" encoding="UTF-8"?>\n';
    xml += '<AuditFile xmlns="urn:StandardAuditFile-Tax:BG_1.0">\n';

    // ========== HEADER ==========
    xml += '  <Header>\n';
    xml += '    <AuditFileVersion>1.0</AuditFileVersion>\n';
    xml += '    <CompanyID>' + esc(clientEik) + '</CompanyID>\n';
    xml += '    <TaxRegistrationNumber>' + esc(clientEik) + '</TaxRegistrationNumber>\n';
    xml += '    <CompanyName>' + esc(companyName) + '</CompanyName>\n';
    if (companyCity) {
      xml += '    <CompanyAddress>\n';
      xml += '      <City>' + esc(companyCity) + '</City>\n';
      xml += '      <Country>BG</Country>\n';
      xml += '    </CompanyAddress>\n';
    }
    xml += '    <FiscalYear>' + year + '</FiscalYear>\n';
    xml += '    <SelectionCriteria>\n';
    xml += '      <SelectionStartDate>' + periodStart + '</SelectionStartDate>\n';
    xml += '      <SelectionEndDate>' + periodEnd + '</SelectionEndDate>\n';
    xml += '    </SelectionCriteria>\n';
    xml += '    <TaxAccountingBasis>A</TaxAccountingBasis>\n';
    xml += '    <DateCreated>' + todayISO() + '</DateCreated>\n';
    xml += '    <SoftwareCompanyName>AutomatON</SoftwareCompanyName>\n';
    xml += '    <SoftwareID>Argus</SoftwareID>\n';
    xml += '    <SoftwareVersion>1.0</SoftwareVersion>\n';
    xml += '  </Header>\n';

    // ========== MASTER FILES ==========
    xml += '  <MasterFiles>\n';

    // Chart of Accounts
    xml += '    <GeneralLedgerAccounts>\n';
    for (var i = 0; i < accounts.length; i++) {
      var acc = accounts[i];
      xml += '      <Account>\n';
      xml += '        <AccountID>' + esc(acc.code) + '</AccountID>\n';
      xml += '        <AccountDescription>' + esc(acc.name) + '</AccountDescription>\n';
      xml += '        <StandardAccountID>' + esc(acc.code) + '</StandardAccountID>\n';
      xml += '        <AccountType>' + mapAccountType(acc.type) + '</AccountType>\n';
      xml += '      </Account>\n';
    }
    xml += '    </GeneralLedgerAccounts>\n';

    // Suppliers (unique from invoices, purchase direction)
    var uniqueSuppliers = {};
    for (var s = 0; s < periodInvoices.length; s++) {
      var sinv = periodInvoices[s];
      if (sinv.supplier_eik && !uniqueSuppliers[sinv.supplier_eik]) {
        uniqueSuppliers[sinv.supplier_eik] = sinv.supplier_name || '';
      }
    }
    xml += '    <Suppliers>\n';
    var supplierEiks = Object.keys(uniqueSuppliers);
    for (var si = 0; si < supplierEiks.length; si++) {
      var seik = supplierEiks[si];
      xml += '      <Supplier>\n';
      xml += '        <SupplierID>' + esc(seik) + '</SupplierID>\n';
      xml += '        <Name>' + esc(uniqueSuppliers[seik]) + '</Name>\n';
      xml += '        <TaxRegistrationNumber>' + esc(seik) + '</TaxRegistrationNumber>\n';
      xml += '      </Supplier>\n';
    }
    xml += '    </Suppliers>\n';

    // Customers (unique from sales invoices)
    var uniqueCustomers = {};
    for (var c = 0; c < periodInvoices.length; c++) {
      var cinv = periodInvoices[c];
      if (cinv.direction === 'sale' && cinv.supplier_eik && !uniqueCustomers[cinv.supplier_eik]) {
        uniqueCustomers[cinv.supplier_eik] = cinv.supplier_name || '';
      }
    }
    if (Object.keys(uniqueCustomers).length > 0) {
      xml += '    <Customers>\n';
      var customerEiks = Object.keys(uniqueCustomers);
      for (var ci = 0; ci < customerEiks.length; ci++) {
        var ceik = customerEiks[ci];
        xml += '      <Customer>\n';
        xml += '        <CustomerID>' + esc(ceik) + '</CustomerID>\n';
        xml += '        <Name>' + esc(uniqueCustomers[ceik]) + '</Name>\n';
        xml += '        <TaxRegistrationNumber>' + esc(ceik) + '</TaxRegistrationNumber>\n';
        xml += '      </Customer>\n';
      }
      xml += '    </Customers>\n';
    }

    // TaxTable
    xml += '    <TaxTable>\n';
    xml += '      <TaxTableEntry>\n';
    xml += '        <TaxType>ДДС</TaxType>\n';
    xml += '        <Description>Данък добавена стойност 20%</Description>\n';
    xml += '        <TaxPercentage>20.00</TaxPercentage>\n';
    xml += '      </TaxTableEntry>\n';
    xml += '      <TaxTableEntry>\n';
    xml += '        <TaxType>ДДС</TaxType>\n';
    xml += '        <Description>Данък добавена стойност 9%</Description>\n';
    xml += '        <TaxPercentage>9.00</TaxPercentage>\n';
    xml += '      </TaxTableEntry>\n';
    xml += '      <TaxTableEntry>\n';
    xml += '        <TaxType>ДДС</TaxType>\n';
    xml += '        <Description>Нулева ставка</Description>\n';
    xml += '        <TaxPercentage>0.00</TaxPercentage>\n';
    xml += '      </TaxTableEntry>\n';
    xml += '    </TaxTable>\n';

    xml += '  </MasterFiles>\n';

    // ========== GENERAL LEDGER ENTRIES ==========
    xml += '  <GeneralLedgerEntries>\n';

    // Summary totals
    var totalDebit = 0;
    var totalCredit = 0;
    for (var jl = 0; jl < journalLines.length; jl++) {
      totalDebit += Number(journalLines[jl].debit || 0);
      totalCredit += Number(journalLines[jl].credit || 0);
    }
    // Count unique entry_ids from journal_lines (not headers, which may be missing for invoice-generated entries)
    var uniqueEntryIds = new Set(journalLines.map(function(l) { return l.entry_id; }));
    var numberOfEntries = uniqueEntryIds.size;
    xml += '    <NumberOfEntries>' + numberOfEntries + '</NumberOfEntries>\n';
    xml += '    <TotalDebit>' + totalDebit.toFixed(2) + '</TotalDebit>\n';
    xml += '    <TotalCredit>' + totalCredit.toFixed(2) + '</TotalCredit>\n';

    // Build a lookup of header descriptions by entry_id
    var headerMap = {};
    for (var hi = 0; hi < journalHeaders.length; hi++) {
      headerMap[journalHeaders[hi].entry_id] = journalHeaders[hi];
    }

    // Group journal_lines by entry_id
    var entriesMap = {};
    var entryOrder = [];
    for (var jli = 0; jli < journalLines.length; jli++) {
      var line = journalLines[jli];
      if (!entriesMap[line.entry_id]) {
        entriesMap[line.entry_id] = [];
        entryOrder.push(line.entry_id);
      }
      entriesMap[line.entry_id].push(line);
    }

    // Render each journal entry
    for (var ei = 0; ei < entryOrder.length; ei++) {
      var entryId = entryOrder[ei];
      var lines = entriesMap[entryId];
      var header = headerMap[entryId] || {};
      var entryDate = lines[0].entry_date || '';
      var entryDesc = header.description || lines[0].description || '';

      xml += '    <Journal>\n';
      xml += '      <JournalID>1</JournalID>\n';
      xml += '      <Description>Главен журнал</Description>\n';
      xml += '      <Transaction>\n';
      xml += '        <TransactionID>' + esc(entryId) + '</TransactionID>\n';
      xml += '        <Period>' + monthStr + '</Period>\n';
      xml += '        <TransactionDate>' + entryDate + '</TransactionDate>\n';
      xml += '        <Description>' + esc(entryDesc) + '</Description>\n';
      xml += '        <SystemEntryDate>' + entryDate + '</SystemEntryDate>\n';

      for (var li = 0; li < lines.length; li++) {
        var ln = lines[li];
        xml += '        <Line>\n';
        xml += '          <RecordID>' + ln.id + '</RecordID>\n';
        xml += '          <AccountID>' + esc(ln.account_code) + '</AccountID>\n';
        if (Number(ln.debit) > 0) {
          xml += '          <DebitAmount>\n';
          xml += '            <Amount>' + Number(ln.debit).toFixed(2) + '</Amount>\n';
          xml += '          </DebitAmount>\n';
        }
        if (Number(ln.credit) > 0) {
          xml += '          <CreditAmount>\n';
          xml += '            <Amount>' + Number(ln.credit).toFixed(2) + '</Amount>\n';
          xml += '          </CreditAmount>\n';
        }
        xml += '          <Description>' + esc(ln.description || ln.account_name || '') + '</Description>\n';
        xml += '        </Line>\n';
      }
      xml += '      </Transaction>\n';
      xml += '    </Journal>\n';
    }

    xml += '  </GeneralLedgerEntries>\n';

    // ========== SOURCE DOCUMENTS ==========
    xml += '  <SourceDocuments>\n';

    // Purchase Invoices
    var purchaseInvoices = periodInvoices.filter(function(inv) { return inv.direction !== 'sale'; });
    xml += '    <PurchaseInvoices>\n';
    xml += '      <NumberOfEntries>' + purchaseInvoices.length + '</NumberOfEntries>\n';
    var purchaseTotal = 0;
    for (var pi = 0; pi < purchaseInvoices.length; pi++) {
      purchaseTotal += Number(purchaseInvoices[pi].total_amount || 0);
    }
    xml += '      <TotalDebit>' + purchaseTotal.toFixed(2) + '</TotalDebit>\n';
    for (var pii = 0; pii < purchaseInvoices.length; pii++) {
      var pinv = purchaseInvoices[pii];
      xml += '      <Invoice>\n';
      xml += '        <InvoiceNo>' + esc(pinv.invoice_number || '') + '</InvoiceNo>\n';
      xml += '        <InvoiceDate>' + normalizeDate(pinv.invoice_date) + '</InvoiceDate>\n';
      xml += '        <SupplierID>' + esc(pinv.supplier_eik || '') + '</SupplierID>\n';
      xml += '        <SupplierName>' + esc(pinv.supplier_name || '') + '</SupplierName>\n';
      xml += '        <InvoiceType>' + getSAFTDocType(pinv) + '</InvoiceType>\n';

      var pTaxBase = Number(pinv.tax_base || 0);
      var pVat = Number(pinv.vat_amount || 0);
      var pTotal = Number(pinv.total_amount || 0);

      xml += '        <DocumentTotals>\n';
      xml += '          <TaxPayable>' + pVat.toFixed(2) + '</TaxPayable>\n';
      xml += '          <NetTotal>' + pTaxBase.toFixed(2) + '</NetTotal>\n';
      xml += '          <GrossTotal>' + pTotal.toFixed(2) + '</GrossTotal>\n';
      xml += '        </DocumentTotals>\n';
      xml += '      </Invoice>\n';
    }
    xml += '    </PurchaseInvoices>\n';

    // Sales Invoices
    var salesInvoices = periodInvoices.filter(function(inv) { return inv.direction === 'sale'; });
    xml += '    <SalesInvoices>\n';
    xml += '      <NumberOfEntries>' + salesInvoices.length + '</NumberOfEntries>\n';
    var salesTotal = 0;
    for (var sti = 0; sti < salesInvoices.length; sti++) {
      salesTotal += Number(salesInvoices[sti].total_amount || 0);
    }
    xml += '      <TotalCredit>' + salesTotal.toFixed(2) + '</TotalCredit>\n';
    for (var sii = 0; sii < salesInvoices.length; sii++) {
      var sinv2 = salesInvoices[sii];
      xml += '      <Invoice>\n';
      xml += '        <InvoiceNo>' + esc(sinv2.invoice_number || '') + '</InvoiceNo>\n';
      xml += '        <InvoiceDate>' + normalizeDate(sinv2.invoice_date) + '</InvoiceDate>\n';
      if (sinv2.supplier_eik) {
        xml += '        <CustomerID>' + esc(sinv2.supplier_eik) + '</CustomerID>\n';
        xml += '        <CustomerName>' + esc(sinv2.supplier_name || '') + '</CustomerName>\n';
      }
      xml += '        <InvoiceType>' + getSAFTDocType(sinv2) + '</InvoiceType>\n';

      var sTaxBase = Number(sinv2.tax_base || 0);
      var sVat = Number(sinv2.vat_amount || 0);
      var sTotal = Number(sinv2.total_amount || 0);

      xml += '        <DocumentTotals>\n';
      xml += '          <TaxPayable>' + sVat.toFixed(2) + '</TaxPayable>\n';
      xml += '          <NetTotal>' + sTaxBase.toFixed(2) + '</NetTotal>\n';
      xml += '          <GrossTotal>' + sTotal.toFixed(2) + '</GrossTotal>\n';
      xml += '        </DocumentTotals>\n';
      xml += '      </Invoice>\n';
    }
    xml += '    </SalesInvoices>\n';

    xml += '  </SourceDocuments>\n';
    xml += '</AuditFile>';

    return {
      content: xml,
      contentType: 'application/xml',
      mimeType: 'application/xml',
      filename: 'SAF-T_' + clientEik + '_' + year + '_' + monthStr + '.xml',
      exportedIds
    };
  },

  validateConfig(config) {
    var m = parseInt(config.month, 10);
    var y = parseInt(config.year, 10);
    if (!m || m < 1 || m > 12) {
      return { valid: false, error: 'Невалиден месец (1-12)' };
    }
    if (!y || y < 2000 || y > 2100) {
      return { valid: false, error: 'Невалидна година' };
    }
    return { valid: true };
  },

  getConfigFields() {
    return [
      { name: 'month', label: 'Месец', type: 'number', required: true },
      { name: 'year', label: 'Година', type: 'number', required: true }
    ];
  }
};

/**
 * Derive SAF-T document type code from invoice row data.
 * Credit notes → 'NC' (Nota de Crédito), regular invoices → 'FT' (Fatura).
 */
function getSAFTDocType(row) {
  // Check explicit document_type
  if (row.document_type === 'credit_note') return 'NC';
  // Check is_credit_note flag from extraction
  if (row.is_credit_note) return 'NC';
  // Check extraction_json for credit note indicator
  try {
    var ext = typeof row.extraction_json === 'string' ? JSON.parse(row.extraction_json) : row.extraction_json;
    if (ext && ext.is_credit_note) return 'NC';
  } catch(e) {}
  // Check if total_amount is negative (common credit note indicator)
  if (row.total_amount < 0) return 'NC';
  return 'FT'; // Regular invoice
}

/**
 * Escape XML special characters.
 */
function esc(str) {
  if (!str) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/**
 * Normalize date to YYYY-MM-DD format.
 * Handles DD.MM.YYYY (Bulgarian), YYYY-MM-DD (ISO), and other formats.
 */
function normalizeDate(dateStr) {
  if (!dateStr) return '';
  var s = String(dateStr).trim();

  // Already ISO: YYYY-MM-DD
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;

  // Bulgarian: DD.MM.YYYY
  var dotParts = s.split('.');
  if (dotParts.length === 3 && dotParts[2].length === 4) {
    return dotParts[2] + '-' + dotParts[1].padStart(2, '0') + '-' + dotParts[0].padStart(2, '0');
  }

  // Slash: DD/MM/YYYY
  var slashParts = s.split('/');
  if (slashParts.length === 3 && slashParts[2].length === 4) {
    return slashParts[2] + '-' + slashParts[1].padStart(2, '0') + '-' + slashParts[0].padStart(2, '0');
  }

  return s;
}

/**
 * Map smetkoplan account type to SAF-T account type codes.
 */
function mapAccountType(type) {
  switch (type) {
    case 'asset': return 'Asset';
    case 'liability': return 'Liability';
    case 'equity': return 'Equity';
    case 'revenue': return 'Revenue';
    case 'expense': return 'Expense';
    case 'off-balance': return 'OtherAccountType';
    default: return 'OtherAccountType';
  }
}
