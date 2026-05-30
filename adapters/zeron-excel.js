// adapters/zeron-excel.js — Zeron V/4 Excel import adapter
// Outputs an .xlsx file matching Zeron's periodic import format for invoices.
// Column order mirrors the standard Zeron Excel import template for фактури.
const XLSX = require('xlsx');
const { fmtNum, todayISO, computeAmounts } = require('./helpers');

// Convert DD.MM.YYYY → Excel serial date (XLSX handles JS Date objects natively)
function toJSDate(ddmmyyyy) {
  if (!ddmmyyyy) return '';
  const parts = ddmmyyyy.split('.');
  if (parts.length !== 3) return ddmmyyyy;
  return new Date(parseInt(parts[2], 10), parseInt(parts[1], 10) - 1, parseInt(parts[0], 10));
}

// Due date: invoice date + 30 days (standard payment term)
function dueDate(ddmmyyyy) {
  const d = toJSDate(ddmmyyyy);
  if (!(d instanceof Date)) return '';
  const due = new Date(d);
  due.setDate(due.getDate() + 30);
  return due;
}

module.exports = {
  id: 'zeron-excel',
  name: 'Zeron V/4 Excel',
  nameBG: 'Зерон V/4 Excel експорт',
  icon: 'Z',
  category: 'erp',
  description: 'Експорт към Зерон V/4 — Excel файл с фактури готов за периодичен импорт',
  fileExtension: 'xlsx',
  mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',

  export(invoices, options) {
    const clientEik = options.clientEik || '';
    const today = todayISO();

    // --- Sheet 1: Фактури (покупки + продажби) ---
    const headers = [
      'Вътрешен ID',
      'Тип документ',
      'Номер на документ',
      'Дата',
      'Падеж',
      'Контрагент',
      'ЕИК / ЕГН',
      'Данъчна основа (лв.)',
      'ДДС %',
      'Сума ДДС (лв.)',
      'Обща сума (лв.)',
      'Сметка',
      'Описание',
    ];

    const rows = invoices.map(row => {
      const { totalAmount, vatAmount, taxBase } = computeAmounts(row);
      const isSale = row.direction === 'sale';
      const docType = isSale ? 'Фактура продажба' : 'Фактура покупка';
      const counterpartyName = isSale ? (row.buyer_name || '') : (row.supplier_name || '');
      const counterpartyEik = isSale ? (row.buyer_eik || '') : (row.supplier_eik || '');
      const vatPct = row.vat_rate != null ? row.vat_rate : 20;
      const account = row.debit_account || (isSale ? '411' : '401');
      const description = [
        row.invoice_number ? 'Фактура ' + row.invoice_number : '',
        counterpartyName,
      ].filter(Boolean).join(' | ');

      return [
        row.invoice_id || '',
        docType,
        row.invoice_number || '',
        toJSDate(row.invoice_date),
        dueDate(row.invoice_date),
        counterpartyName,
        counterpartyEik,
        parseFloat(fmtNum(taxBase)),
        vatPct,
        parseFloat(fmtNum(vatAmount)),
        parseFloat(fmtNum(totalAmount)),
        account,
        description,
      ];
    });

    // Totals row
    const totalTaxBase = rows.reduce((s, r) => s + (r[7] || 0), 0);
    const totalVat = rows.reduce((s, r) => s + (r[9] || 0), 0);
    const totalAll = rows.reduce((s, r) => s + (r[10] || 0), 0);
    rows.push([
      '', 'ОБЩО', '', '', '', '', '',
      parseFloat(fmtNum(totalTaxBase)),
      '',
      parseFloat(fmtNum(totalVat)),
      parseFloat(fmtNum(totalAll)),
      '', '',
    ]);

    // Build workbook
    const wb = XLSX.utils.book_new();
    const wsData = [headers, ...rows];
    const ws = XLSX.utils.aoa_to_sheet(wsData);

    // Format date columns (D=col 3, E=col 4, 0-indexed) as dates
    const dateFormat = 'DD.MM.YYYY';
    for (let r = 1; r <= rows.length; r++) {
      const cellD = XLSX.utils.encode_cell({ r, c: 3 });
      const cellE = XLSX.utils.encode_cell({ r, c: 4 });
      if (ws[cellD] && ws[cellD].v instanceof Date) {
        ws[cellD].t = 'd';
        ws[cellD].z = dateFormat;
      }
      if (ws[cellE] && ws[cellE].v instanceof Date) {
        ws[cellE].t = 'd';
        ws[cellE].z = dateFormat;
      }
    }

    // Column widths
    ws['!cols'] = [
      { wch: 10 }, // Вътрешен ID
      { wch: 20 }, // Тип документ
      { wch: 18 }, // Номер
      { wch: 12 }, // Дата
      { wch: 12 }, // Падеж
      { wch: 30 }, // Контрагент
      { wch: 14 }, // ЕИК
      { wch: 18 }, // Данъчна основа
      { wch: 8  }, // ДДС %
      { wch: 16 }, // Сума ДДС
      { wch: 16 }, // Обща сума
      { wch: 10 }, // Сметка
      { wch: 40 }, // Описание
    ];

    // Bold the header row
    const headerRange = XLSX.utils.decode_range(ws['!ref'] || 'A1');
    for (let c = headerRange.s.c; c <= headerRange.e.c; c++) {
      const cell = XLSX.utils.encode_cell({ r: 0, c });
      if (ws[cell]) {
        ws[cell].s = { font: { bold: true } };
      }
    }

    XLSX.utils.book_append_sheet(wb, ws, 'Фактури');

    // --- Sheet 2: Резюме (summary metadata) ---
    const summaryData = [
      ['AutomatON Argus — Зерон V/4 Excel импорт'],
      [''],
      ['Клиент ЕИК:', clientEik],
      ['Дата на генериране:', today],
      ['Брой документи:', rows.length - 1],
      ['Обща данъчна основа:', parseFloat(fmtNum(totalTaxBase))],
      ['Обща сума ДДС:', parseFloat(fmtNum(totalVat))],
      ['Обща сума:', parseFloat(fmtNum(totalAll))],
      [''],
      ['Инструкции за импорт в Зерон V/4:'],
      ['1. Отворете Зерон V/4 → Фактури → Импорт от Excel'],
      ['2. Изберете листа "Фактури" от този файл'],
      ['3. Проверете съответствието на колоните'],
      ['4. Стартирайте импорта'],
    ];
    const wsSummary = XLSX.utils.aoa_to_sheet(summaryData);
    wsSummary['!cols'] = [{ wch: 35 }, { wch: 30 }];
    XLSX.utils.book_append_sheet(wb, wsSummary, 'Инструкции');

    const buffer = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
    const filename = `zeron-faktury-${clientEik}-${today}.xlsx`;

    return { content: buffer, filename, mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' };
  },

  validateConfig() { return { valid: true }; },
  getConfigFields() { return []; },
};
