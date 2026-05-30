// validators/vies.js — EU VIES VAT Number Validation (SOAP API)
// Pluggable validator module for EU VAT number verification

const https = require('https');

/**
 * Validate a VAT number against the EU VIES SOAP service.
 * @param {string} countryCode - 2-letter EU country code (e.g., 'DE', 'BG')
 * @param {string} vatNumber - VAT number without country prefix
 * @returns {Promise<{valid: boolean, name: string, address: string, error: string|null, raw: string}>}
 */
function validateVAT(countryCode, vatNumber) {
  return new Promise((resolve, reject) => {
    const cc = String(countryCode || '').toUpperCase().trim();
    const vn = String(vatNumber || '').replace(/\s+/g, '').replace(/[^A-Za-z0-9]/g, '').trim();

    if (!cc || cc.length !== 2 || !/^[A-Z]{2}$/.test(cc)) {
      return resolve({ valid: false, name: '', address: '', error: 'Невалиден код на държава', raw: '' });
    }
    if (!vn || vn.length < 2 || !/^[A-Za-z0-9]+$/.test(vn)) {
      return resolve({ valid: false, name: '', address: '', error: 'Невалиден ДДС номер', raw: '' });
    }

    // XML-escape values to prevent SOAP injection
    const escXml = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');

    const xml = `<soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" xmlns:urn="urn:ec.europa.eu:taxud:vies:services:checkVat:types">
  <soapenv:Body>
    <urn:checkVat>
      <urn:countryCode>${escXml(cc)}</urn:countryCode>
      <urn:vatNumber>${escXml(vn)}</urn:vatNumber>
    </urn:checkVat>
  </soapenv:Body>
</soapenv:Envelope>`;

    const options = {
      hostname: 'ec.europa.eu',
      path: '/taxation_customs/vies/services/checkVatService',
      method: 'POST',
      headers: {
        'Content-Type': 'text/xml; charset=utf-8',
        'Content-Length': Buffer.byteLength(xml, 'utf-8'),
        'SOAPAction': ''
      },
      timeout: 10000
    };

    const req = https.request(options, (res) => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => {
        try {
          const valid = data.includes('<valid>true</valid>');
          const name = (data.match(/<name>(.*?)<\/name>/) || [])[1] || '';
          const address = (data.match(/<address>(.*?)<\/address>/) || [])[1] || '';
          resolve({ valid, name: name.trim(), address: address.trim(), error: null, raw: data });
        } catch (parseErr) {
          resolve({ valid: false, name: '', address: '', error: 'Грешка при обработка на отговор от VIES', raw: data });
        }
      });
    });

    req.on('timeout', () => {
      req.destroy();
      resolve({ valid: false, name: '', address: '', error: 'VIES услугата не отговаря (timeout)', raw: '' });
    });

    req.on('error', (err) => {
      // Don't reject — return graceful error so processing isn't blocked
      resolve({ valid: false, name: '', address: '', error: 'VIES услугата е недостъпна: ' + err.message, raw: '' });
    });

    req.write(xml);
    req.end();
  });
}

/**
 * Parse a full VAT number string (e.g., "DE123456789") into country code + number.
 * @param {string} fullVatNumber - Full VAT number with country prefix
 * @returns {{countryCode: string, vatNumber: string}}
 */
function parseVATNumber(fullVatNumber) {
  const cleaned = String(fullVatNumber || '').toUpperCase().replace(/\s+/g, '').trim();
  const match = cleaned.match(/^([A-Z]{2})(.+)$/);
  if (match) {
    return { countryCode: match[1], vatNumber: match[2] };
  }
  return { countryCode: '', vatNumber: cleaned };
}

module.exports = { validateVAT, parseVATNumber };
