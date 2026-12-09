'use strict';

/**
 * Ledger of everything this server was billed for by ElevenLabs.
 *
 * One row per billed operation: each Scribe transcription (including
 * re-transcriptions) and each evaluator conversation (including retries,
 * evaluations that failed after the model replied, and settings samples).
 * Result tables keep only the latest run, so spend is summed from here.
 */

const TABLE = '`asteriskcdrdb`.`elevenlabs_usage`';

const CREATE_TABLE = `
    CREATE TABLE IF NOT EXISTS ${TABLE} (
        \`id\` BIGINT AUTO_INCREMENT PRIMARY KEY,
        \`created_at\` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        \`kind\` VARCHAR(16) NOT NULL,
        \`source_table\` VARCHAR(40) DEFAULT NULL,
        \`source_id\` BIGINT DEFAULT NULL,
        \`conversation_id\` VARCHAR(64) DEFAULT NULL,
        \`model\` VARCHAR(64) DEFAULT NULL,
        \`audio_seconds\` DECIMAL(10,2) DEFAULT NULL,
        \`cost_usd\` DECIMAL(10,6) DEFAULT NULL,
        \`cost_credits\` INT DEFAULT NULL,
        \`cost_attempts\` INT NOT NULL DEFAULT 0,
        UNIQUE KEY \`uniq_el_conversation\` (\`conversation_id\`),
        KEY \`idx_el_usage_time\` (\`kind\`, \`created_at\`)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci`;

async function recordTranscription(pool, { sourceTable, sourceId, model, seconds, costUsd }) {
    await pool.query(
        `INSERT INTO ${TABLE} (kind, source_table, source_id, model, audio_seconds, cost_usd) VALUES ('transcription', ?, ?, ?, ?, ?)`,
        [sourceTable, sourceId || null, model || null, Number(seconds) || 0, Number(costUsd) || 0]);
}

/** kind: 'evaluation' (worker) or 'sample' (settings test). Cost is filled in later. */
async function recordConversation(pool, { kind = 'evaluation', conversationId, sourceId = null, model }) {
    if (!conversationId) return;
    await pool.query(
        `INSERT IGNORE INTO ${TABLE} (kind, source_table, source_id, conversation_id, model) VALUES (?, ?, ?, ?, ?)`,
        [kind === 'sample' ? 'sample' : 'evaluation', kind === 'sample' ? null : 'evaluation_jobs', sourceId, String(conversationId).slice(0, 64), model || null]);
}

/** Fire-and-forget wrapper for hooks that must not throw. */
function safe(promise, label) {
    promise.catch(err => console.error(`[ELEVENLABS-USAGE] Could not record ${label}:`, err.message));
}

module.exports = { TABLE, CREATE_TABLE, recordTranscription, recordConversation, safe };
