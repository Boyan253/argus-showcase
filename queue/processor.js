// queue/processor.js — Parallel invoice processing with configurable concurrency

const DEFAULT_CONCURRENCY = 5; // Process 5 invoices simultaneously

/**
 * Process a batch of invoice files in parallel with a concurrency limit.
 * @param {object} options
 * @param {number} options.jobId - Job ID in the database
 * @param {Array} options.files - Array of {filename, filepath, buffer, mimeType}
 * @param {string} options.clientEik - Client EIK
 * @param {number} [options.concurrency=5] - Max parallel AI calls
 * @param {Function} options.processOne - Function(file) => result (the actual processing logic)
 * @param {object} options.db - Database module reference
 */
async function processBatch(options) {
  const { jobId, files, clientEik, concurrency = DEFAULT_CONCURRENCY, processOne, db } = options;

  const results = [];
  let processed = 0;
  let successful = 0;
  let failed = 0;

  // Update job to processing
  db.updateJobProgress(jobId, 0, 0, 0);

  // Semaphore-based concurrency control
  const queue = [...files];
  const workers = [];

  async function worker() {
    while (queue.length > 0) {
      const file = queue.shift();
      if (!file) break;

      try {
        const result = await processOne(file, clientEik);
        if (result.rejected) {
          results.push({ filename: file.filename, success: true, rejected: true, rejection_reason: result.rejection_reason });
          // Don't count rejected as successful
        } else {
          results.push({ filename: file.filename, success: true, ...result });
          successful++;
        }
      } catch (err) {
        results.push({ filename: file.filename, success: false, error: err.message });
        failed++;
      }

      processed++;

      // Update progress every item
      try {
        db.updateJobProgress(jobId, processed, successful, failed);
      } catch (e) {
        // Don't fail the job if progress update fails
        console.error('[queue] Progress update error:', e.message);
      }
    }
  }

  // Launch N workers
  const workerCount = Math.min(concurrency, files.length);
  for (let i = 0; i < workerCount; i++) {
    workers.push(worker());
  }

  // Wait for all workers to finish
  await Promise.all(workers);

  // Mark job as complete
  try {
    db.completeJob(jobId, results);
  } catch (e) {
    console.error('[queue] Job completion error:', e.message);
    db.failJob(jobId, e.message);
  }

  return results;
}

module.exports = { processBatch, DEFAULT_CONCURRENCY };
