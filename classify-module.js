// classify-module.js — Document Classification Module (Agent 7)
// Express Router: classify, confirm, reassign, list classifications

const express = require('express');
const router = express.Router();
const multer = require('multer');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const db = require('./db');
const ai = require('./ai');

// --- RBAC helpers (shared module) ---
const { requireClientAccess, getEffectiveClientEik } = require('./rbac');

// --- File upload config ---
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 }, // 10MB
  fileFilter: (_req, file, cb) => {
    const allowed = ['application/pdf', 'image/jpeg', 'image/png'];
    if (allowed.includes(file.mimetype)) {
      cb(null, true);
    } else {
      cb(new Error('Невалиден формат. Позволени: PDF, JPG, PNG'));
    }
  },
});

// --- Paths ---
const SMETKOPLAN_PATH = path.join(__dirname, 'data', 'smetkoplan.json');
const SAMPLE_DOCS_DIR = path.join(__dirname, 'sample-documents');

// --- In-flight document map (doc_id → doc data) ---
const inFlightDocs = new Map();

// FIX 4 (Argus): TTL + max-size eviction for in-memory Maps
const DOCS_MAX_AGE_MS = 60 * 60 * 1000; // 1 hour
const DOCS_MAX_SIZE = 1000;

function evictOldDocs(store) {
  const now = Date.now();
  for (const [key, value] of store) {
    if (value._createdAt && (now - value._createdAt) > DOCS_MAX_AGE_MS) {
      store.delete(key);
    }
  }
  if (store.size > DOCS_MAX_SIZE) {
    const entries = Array.from(store.entries())
      .sort((a, b) => (a[1]._createdAt || 0) - (b[1]._createdAt || 0));
    const toRemove = entries.length - DOCS_MAX_SIZE;
    for (let i = 0; i < toRemove; i++) {
      store.delete(entries[i][0]);
    }
  }
}

// --- Fixture mode ---
function getFixtureMode() {
  const mode = (process.env.FIXTURE_MODE || 'fallback').toLowerCase();
  if (['force', 'fallback', 'off'].includes(mode)) return mode;
  return 'fallback';
}

// --- Classification prompt (exact copy from BUILD_PLAN_V3.md section 10) ---
const CLASSIFICATION_PROMPT = `You are a Bulgarian document classifier. You receive a scanned document image or PDF.

TASK: Classify this document and extract key metadata.

DETERMINE these fields and return as JSON:
- document_type: EXACTLY ONE of: "фактура", "договор", "разписка", "банково извлечение", "друго"
- buyer_name: string (name of the receiving company, if visible — null if not found or not applicable)
- buyer_eik: string (ЕИК/Булстат of receiving company — 9 or 13 digits, null if not found)
- summary: string (one sentence in Bulgarian describing the document content, e.g. "Фактура от Метро за хранителни стоки на стойност 600 лв")
- confidence: EXACTLY ONE of: "high", "medium", "low"

CLASSIFICATION RULES for document_type:
- "фактура" — invoice document, contains: фактура, данъчна фактура, invoice, номер на фактура, данъчна основа, ДДС
- "договор" — contract/agreement, contains: договор, споразумение, contract, agreement, страни по договора
- "разписка" — receipt, contains: разписка, касова бележка, receipt, потвърждение за плащане
- "банково извлечение" — bank statement, contains: извлечение, банково извлечение, statement, транзакции, салдо
- "друго" — anything that does not clearly fit the above categories

CONFIDENCE RULES:
- "high": document is clearly readable, document_type is unambiguous
- "medium": document is partially readable or document_type is somewhat ambiguous
- "low": document is barely readable or document_type is very uncertain

IMPORTANT:
- Return ONLY valid JSON. No markdown code fences. No explanation text.
- If a field is not visible or not applicable, return null for that field.
- For buyer_eik, look for ЕИК, Булстат, or similar registration number near the buyer/recipient section.
- The summary should be in Bulgarian, one sentence, mentioning the document type and key details (supplier, amount if applicable).`;

// --- Helpers ---

function generateDocId() {
  const hex = crypto.randomBytes(2).toString('hex');
  return `doc_${Date.now()}_${hex}`;
}

function readSmetkoplan() {
  try {
    const raw = fs.readFileSync(SMETKOPLAN_PATH, 'utf-8');
    return JSON.parse(raw);
  } catch {
    return { clients: [] };
  }
}

function lookupClientName(eik) {
  const smetkoplan = readSmetkoplan();
  const clients = smetkoplan.clients || [];
  const found = clients.find((c) => c.eik === eik);
  return found ? found.name : null;
}

function loadFixture(filename) {
  // Match uploaded filename stem to sample-documents/{stem}.fixture.json
  const stem = path.basename(filename, path.extname(filename));
  const fixturePath = path.join(SAMPLE_DOCS_DIR, `${stem}.fixture.json`);
  if (fs.existsSync(fixturePath)) {
    const raw = fs.readFileSync(fixturePath, 'utf-8');
    return JSON.parse(raw);
  }
  return null;
}

async function callClaudeClassify(fileBuffer, mimeType) {
  return ai.callVision(fileBuffer, mimeType, CLASSIFICATION_PROMPT);
}

// ===========================
// POST /api/classify-document
// ===========================
router.post('/api/classify-document', (req, res) => {
  upload.single('file')(req, res, async (uploadErr) => {
    if (uploadErr) {
      if (uploadErr.code === 'LIMIT_FILE_SIZE') {
        return res.status(400).json({ success: false, error: 'Файлът е прекалено голям (макс. 10MB).' });
      }
      if (uploadErr.message && uploadErr.message.includes('Невалиден формат')) {
        return res.status(400).json({ success: false, error: uploadErr.message });
      }
      console.error('classify-document upload error:', uploadErr);
      return res.status(500).json({ success: false, error: 'Грешка при качване на файл.' });
    }

    try {
      if (!req.file) {
        return res.status(400).json({ success: false, error: 'Не е прикачен файл' });
      }

      const filename = req.file.originalname;
      const mimeType = req.file.mimetype;
      const fileBuffer = req.file.buffer;
      const clientEik = getEffectiveClientEik(req);
      if (clientEik === '__none__') {
        return res.status(400).json({ success: false, error: 'Нямате присвоени клиенти.' });
      }
      if (clientEik && !requireClientAccess(req, res, clientEik)) return;

      const fixtureMode = getFixtureMode();
      let classificationResult = null;
      let usedFixture = false;

      if (fixtureMode === 'force') {
        // Force fixture mode — skip API entirely
        classificationResult = loadFixture(filename);
        if (!classificationResult) {
          return res.status(400).json({
            success: false,
            error: `Фикстура не е намерена за: ${filename}`,
          });
        }
        usedFixture = true;
      } else {
        // Try API call (fallback or off mode)
        try {
          classificationResult = await callClaudeClassify(fileBuffer, mimeType);
        } catch (apiError) {
          console.error('AI API error (classify):', apiError.message);
          if (fixtureMode === 'fallback') {
            classificationResult = loadFixture(filename);
            if (!classificationResult) {
              return res.status(500).json({
                success: false,
                error: 'Грешка при AI обработка. Моля, опитайте отново.',
              });
            }
            usedFixture = true;
          } else {
            // off mode — fail hard
            return res.status(500).json({
              success: false,
              error: 'Грешка при AI обработка. Моля, опитайте отново.',
            });
          }
        }
      }

      // Generate doc_id
      const docId = generateDocId();

      // Determine client info
      const suggestedClientEik = classificationResult.buyer_eik || clientEik || null;
      const suggestedClientName =
        classificationResult.buyer_name ||
        (suggestedClientEik ? lookupClientName(suggestedClientEik) : null);

      // Store in-flight doc data
      const docData = {
        doc_id: docId,
        filename: filename,
        document_type: classificationResult.document_type,
        client_eik: suggestedClientEik,
        client_name: suggestedClientName,
        confidence: classificationResult.confidence,
        summary: classificationResult.summary,
        classified_at: new Date().toISOString(),
      };
      // FIX 4 (Argus): Evict old entries before adding new ones
      evictOldDocs(inFlightDocs);
      docData._createdAt = Date.now();
      inFlightDocs.set(docId, docData);

      return res.json({
        success: true,
        doc_id: docId,
        filename: filename,
        document_type: classificationResult.document_type,
        suggested_client: {
          name: suggestedClientName,
          eik: suggestedClientEik,
        },
        confidence: classificationResult.confidence,
        summary: classificationResult.summary,
        fixture_mode: usedFixture,
      });
    } catch (err) {
      console.error('classify-document error:', err);
      return res.status(500).json({
        success: false,
        error: 'Грешка при AI обработка. Моля, опитайте отново.',
      });
    }
  });
});

// ================================
// POST /api/confirm-classification
// ================================
router.post('/api/confirm-classification', express.json(), (req, res) => {
  try {
    const { doc_id, confirmed_type, confirmed_client_eik } = req.body;

    if (!doc_id) {
      return res.status(400).json({ success: false, error: 'Липсва doc_id' });
    }

    // Check in-flight map
    const docData = inFlightDocs.get(doc_id);
    if (!docData) {
      return res.json({ success: false, error: `Документът не е намерен: ${doc_id}` });
    }
    if (docData.client_eik && !requireClientAccess(req, res, docData.client_eik)) return;
    // Also check access to the TARGET client if different
    if (confirmed_client_eik && confirmed_client_eik !== docData.client_eik && !requireClientAccess(req, res, confirmed_client_eik)) return;

    // Check if already in classifications table (finality check)
    const existing = db.findClassification(doc_id);
    if (existing) {
      return res.json({
        success: false,
        error: `Документът вече е ${existing.status}: ${doc_id}`,
      });
    }

    // Look up client name
    const finalClientEik = confirmed_client_eik || docData.client_eik;
    const clientName =
      lookupClientName(finalClientEik) ||
      docData.client_name;

    // Insert confirmed row into SQLite
    const row = {
      doc_id: doc_id,
      filename: docData.filename,
      document_type: confirmed_type || docData.document_type,
      client_eik: finalClientEik,
      client_name: clientName,
      confidence: docData.confidence,
      summary: docData.summary,
      status: 'confirmed',
      classified_at: new Date().toISOString(),
    };
    db.insertClassification(row);

    // Remove from in-flight (finality — confirmed is final)
    inFlightDocs.delete(doc_id);

    return res.json({
      success: true,
      doc_id: doc_id,
      status: 'confirmed',
    });
  } catch (err) {
    console.error('confirm-classification error:', err);
    return res.status(500).json({
      success: false,
      error: 'Грешка при обработка. Моля, опитайте отново.',
    });
  }
});

// ==================================
// POST /api/reassign-classification
// ==================================
router.post('/api/reassign-classification', express.json(), (req, res) => {
  try {
    const { doc_id, new_type, new_client_eik } = req.body;

    if (!doc_id) {
      return res.status(400).json({ success: false, error: 'Липсва doc_id' });
    }

    // Check in-flight map first
    const docData = inFlightDocs.get(doc_id);

    // Also check classifications table
    const existingRow = db.findClassification(doc_id);

    if (!docData && !existingRow) {
      return res.json({ success: false, error: `Документът не е намерен: ${doc_id}` });
    }
    const effectiveClientEik = docData ? docData.client_eik : (existingRow ? existingRow.client_eik : null);
    if (effectiveClientEik && !requireClientAccess(req, res, effectiveClientEik)) return;
    // Also check access to the TARGET client if different
    if (new_client_eik && new_client_eik !== effectiveClientEik && !requireClientAccess(req, res, new_client_eik)) return;

    // If already in classifications table — check finality
    if (existingRow) {
      // Already final — cannot reassign again
      return res.json({
        success: false,
        error: `Документът вече е ${existingRow.status}: ${doc_id}`,
      });
    }

    // Look up new client name from smetkoplan
    const newClientName =
      (new_client_eik ? lookupClientName(new_client_eik) : null) ||
      docData.client_name;

    // Insert reassigned row into SQLite
    const row = {
      doc_id: doc_id,
      filename: docData.filename,
      document_type: new_type || docData.document_type,
      client_eik: new_client_eik || docData.client_eik,
      client_name: newClientName,
      confidence: docData.confidence,
      summary: docData.summary,
      status: 'reassigned',
      classified_at: new Date().toISOString(),
    };
    db.insertClassification(row);

    // Remove from in-flight (finality — reassigned is final)
    inFlightDocs.delete(doc_id);

    return res.json({
      success: true,
      doc_id: doc_id,
      status: 'reassigned',
      new_type: new_type || docData.document_type,
      new_client_eik: new_client_eik || docData.client_eik,
      new_client_name: newClientName,
    });
  } catch (err) {
    console.error('reassign-classification error:', err);
    return res.status(500).json({
      success: false,
      error: 'Грешка при обработка. Моля, опитайте отново.',
    });
  }
});

// ===========================
// GET /api/classifications
// ===========================
router.get('/api/classifications', (req, res) => {
  try {
    const clientEik = getEffectiveClientEik(req);
    if (clientEik === '__none__') {
      return res.json({ classifications: [] });
    }
    if (clientEik && !requireClientAccess(req, res, clientEik)) return;
    let classifications = db.getClassifications(clientEik || null);
    // RBAC: for non-admins without specific client_eik, filter to assigned clients
    if (!clientEik && req.user && req.user.role !== 'admin') {
      const allowed = db.getAssignedClientEiks(req.user.id, true);
      classifications = classifications.filter(c => !c.client_eik || allowed.includes(String(c.client_eik)));
    }
    return res.json({ classifications });
  } catch (err) {
    console.error('get-classifications error:', err);
    return res.status(500).json({
      success: false,
      error: 'Грешка при обработка. Моля, опитайте отново.',
    });
  }
});

module.exports = router;
