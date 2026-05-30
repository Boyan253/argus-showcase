// adapters/nap-vat.js — НАП VAT journal ZIP export (POKUPKI/PRODAJBI/DEKLAR)
// Full ДДС декларация with all НАП cells (01-03, 11-14, 24, 30-34, 41-44, 50, 60, 70)
const iconv = require('iconv-lite');
const archiver = require('archiver');

module.exports = {
  id: 'nap-vat',
  name: 'NAP VAT Journal',
  nameBG: 'НАП ДДС Дневник',
  icon: '\uD83C\uDFDB\uFE0F',
  category: 'generic',
  description: 'Генерира НАП-съвместими файлове (POKUPKI.TXT, PRODAJBI.TXT, DEKLAR.TXT) в ZIP архив',
  fileExtension: 'zip',
  mimeType: 'application/zip',

  /**
   * NAP VAT export requires special handling — it uses getVatJournalPayload
   * from server.js and needs month/year parameters.
   * The `invoices` param is ignored; data is fetched via options.getVatPayload().
   */
  export(invoices, options) {
    const clientEik = options.clientEik || '';
    const napMonth = options.month;
    const napYear = options.year;
    const napMonthStr = String(napMonth).padStart(2, '0');

    // NAP export uses its own data pipeline (getVatJournalPayload)
    // The caller must provide getVatPayload function in options
    const napPayload = options.getVatPayload
      ? options.getVatPayload(clientEik, napYear + '-' + napMonthStr)
      : { entries: [], sales_entries: [], totals: {}, sales_totals: {}, declaration: null };

    const napEntries = napPayload.entries;
    const napSalesEntries = napPayload.sales_entries;

    function fmtNap(n) { return Number(n || 0).toFixed(2); }
    function padInvNo(num) {
      var s = String(num || '').replace(/\s/g, '').slice(0, 10);
      return s.padStart(10, ' ');
    }

    function buildLine(entry) {
      return [
        String(entry.doc_type || '01'),
        padInvNo(entry.invoice_number),
        entry.invoice_date || '',
        String(entry.supplier_eik || ''),
        String(entry.supplier_name || ''),
        fmtNap(entry.tax_base),
        fmtNap(entry.vat_amount),
        '0.00', '0.00', '0.00', '0.00', '0.00'
      ].join(';');
    }

    var pokupkiLines = napEntries.map(buildLine);
    var prodajbiLines = napSalesEntries.map(buildLine);

    // Build full declaration from payload.declaration or fallback to simple totals
    var decl = napPayload.declaration;
    var deklarLines;

    if (decl && decl.cell_01 !== undefined) {
      // Full declaration with all НАП cells
      deklarLines = [
        // Продажби (Sales)
        '01;' + fmtNap(decl.cell_01),   // Дан. основа облагаеми доставки 20%
        '11;' + fmtNap(decl.cell_11),   // ДДС продажби 20%
        '02;' + fmtNap(decl.cell_02),   // Дан. основа доставки 9%
        '12;' + fmtNap(decl.cell_12),   // ДДС продажби 9%
        '03;' + fmtNap(decl.cell_03),   // Дан. основа доставки 0%
        '13;' + fmtNap(decl.cell_13),   // ДДС = 0
        // ЕС / Чл.117
        '14;' + fmtNap(decl.cell_14),   // Дан. основа ВОП и услуги от ЕС
        '24;' + fmtNap(decl.cell_24),   // Начислен ДДС по чл.117
        // Покупки (Purchases)
        '31;' + fmtNap(decl.cell_31),   // Дан. основа покупки с право на кредит 20%
        '41;' + fmtNap(decl.cell_41),   // ДДС покупки 20%
        '32;' + fmtNap(decl.cell_32),   // Дан. основа покупки 9%
        '42;' + fmtNap(decl.cell_42),   // ДДС покупки 9%
        '30;' + fmtNap(decl.cell_30),   // Дан. основа без право на кредит
        '34;' + fmtNap(decl.cell_34),   // Дан. основа покупки чл.117
        '44;' + fmtNap(decl.cell_44),   // ДДС покупки чл.117
        // Резултат
        '50;' + fmtNap(decl.cell_50),   // ДДС за внасяне/възстановяване
        '60;' + fmtNap(decl.cell_60),   // ДДС от предходен период
        '70;' + fmtNap(decl.cell_70),   // Резултат
        // Възстановяване (Refund)
        '80;' + fmtNap(decl.cell_80 || (decl.cell_70 < 0 ? Math.abs(decl.cell_70) : 0)),
        '81;' + fmtNap(decl.cell_81 || 0),
        '82;' + fmtNap(decl.cell_82 || 0)
      ];
    } else {
      // Fallback: simple 5-line declaration
      var purchaseTotals = napPayload.totals || {};
      var salesTotals = napPayload.sales_totals || {};
      var cell50 = Number(salesTotals.vat_amount || 0) - Number(purchaseTotals.vat_amount || 0);
      deklarLines = [
        '01;' + fmtNap(Number(salesTotals.tax_base || 0)),
        '11;' + fmtNap(Number(salesTotals.vat_amount || 0)),
        '31;' + fmtNap(Number(purchaseTotals.tax_base || 0)),
        '41;' + fmtNap(Number(purchaseTotals.vat_amount || 0)),
        '50;' + fmtNap(cell50)
      ];
    }

    var pokupkiContent = iconv.encode(pokupkiLines.join('\r\n') + (pokupkiLines.length > 0 ? '\r\n' : ''), 'win1251');
    var prodajbiContent = iconv.encode(prodajbiLines.join('\r\n') + (prodajbiLines.length > 0 ? '\r\n' : ''), 'win1251');
    var deklarContent = iconv.encode(deklarLines.join('\r\n') + '\r\n', 'win1251');

    var zipFilename = 'VAT_' + napYear + napMonthStr + '_' + clientEik + '.zip';

    const archive = archiver('zip', { zlib: { level: 9 } });
    archive.append(pokupkiContent, { name: 'POKUPKI.TXT' });
    archive.append(prodajbiContent, { name: 'PRODAJBI.TXT' });
    archive.append(deklarContent, { name: 'DEKLAR.TXT' });

    return { stream: archive, filename: zipFilename, mimeType: 'application/zip' };
  },

  validateConfig(config) {
    if (!config.month || config.month < 1 || config.month > 12) {
      return { valid: false, error: 'Невалиден месец' };
    }
    if (!config.year || config.year < 2000) {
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
