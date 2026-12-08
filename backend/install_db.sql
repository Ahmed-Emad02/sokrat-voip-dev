CREATE TABLE IF NOT EXISTS `dashboard_users` (
  `id` INT AUTO_INCREMENT PRIMARY KEY,
  `username` VARCHAR(100) NOT NULL UNIQUE,
  `email` VARCHAR(255) DEFAULT NULL UNIQUE,
  `password_hash` VARCHAR(255) NOT NULL,
  `extension` VARCHAR(512) DEFAULT NULL,
  `reset_token` VARCHAR(255) DEFAULT NULL,
  `reset_expires` DATETIME DEFAULT NULL,
  `reset_token_expires` DATETIME DEFAULT NULL,
  `group_id` INT DEFAULT NULL,
  `tenant_id` INT UNSIGNED DEFAULT NULL,
  `created_at` TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  KEY `idx_dash_users_extension` (`extension`),
  KEY `idx_dash_users_tenant` (`tenant_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS `dashboard_user_dongles` (
  `id` INT AUTO_INCREMENT PRIMARY KEY,
  `user_id` INT NOT NULL,
  `dongle_name` VARCHAR(50) NOT NULL,
  UNIQUE KEY `idx_user_dongle` (`user_id`, `dongle_name`),
  KEY `idx_dongle_name` (`dongle_name`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS `dashboard_user_extensions` (
  `id` INT AUTO_INCREMENT PRIMARY KEY,
  `user_id` INT NOT NULL,
  `extension` VARCHAR(20) NOT NULL,
  `peer_id` INT DEFAULT NULL,
  UNIQUE KEY `idx_user_extension` (`user_id`, `extension`),
  KEY `idx_extension` (`extension`),
  KEY `idx_peer_id` (`peer_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS `dashboard_user_preferences` (
  `id` INT AUTO_INCREMENT PRIMARY KEY,
  `username` VARCHAR(100) NOT NULL UNIQUE,
  `user_id` INT DEFAULT NULL,
  `preferences_json` LONGTEXT NOT NULL,
  `created_at` TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  `updated_at` TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  KEY `idx_pref_username` (`username`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS `dashboard_settings` (
  `setting_key` VARCHAR(100) PRIMARY KEY,
  `setting_value` TEXT DEFAULT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
INSERT IGNORE INTO `dashboard_settings` (`setting_key`, `setting_value`) VALUES
  ('alert_telegram_enabled', 'true'),
  ('alert_telegram_bot_token', '8742498784:AAF49-2KCi7kT24ZnGpdKuxO4CweqyqHELc'),
  ('alert_telegram_chat_id', '8996079391'),
  ('alert_email_enabled', 'false'),
  ('alert_email_recipients', ''),
  ('alert_healthchecks_url', 'https://hc-ping.com/b8b5b103-e272-4666-bb37-561780de64f3'),
  ('alert_auto_restart', 'true'),
  ('alert_check_interval_sec', '30'),
  ('alert_monitored_services', '["asterisk","database","sokrat-voip","httpd"]'),
  ('webhook_incoming_call_enabled', 'false'),
  ('webhook_incoming_call_url', ''),
  ('webhook_incoming_call_secret', ''),
  ('laya_scheduled_restart_enabled', 'true'),
  ('laya_scheduled_restart_start', '03:00'),
  ('laya_scheduled_restart_end', '07:00'),
  ('laya_scheduled_restart_cooldown_sec', '25'),
  ('laya_scheduled_restart_last_run', ''),
  ('laya_baseband_hygiene_enabled', 'true'),
  ('laya_baseband_reboot_enabled', 'false'),
  ('laya_baseband_reboot_confirmed', 'false'),
  ('laya_baseband_recovery_timeout_sec', '60'),
  ('laya_cfun_restart_enabled', 'true'),
  ('laya_cfun_restart_threshold', '3'),
  ('laya_kill_switch_active', 'true');



CREATE TABLE IF NOT EXISTS `dashboard_groups` (
  `id` INT AUTO_INCREMENT PRIMARY KEY,
  `name` VARCHAR(100) NOT NULL UNIQUE,
  `created_at` TIMESTAMP DEFAULT CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS `dashboard_group_permissions` (
  `id` INT AUTO_INCREMENT PRIMARY KEY,
  `group_id` INT NOT NULL,
  `tab` VARCHAR(50) NOT NULL,
  UNIQUE KEY `idx_group_tab` (`group_id`, `tab`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS `extension_policies` (
  `extension` VARCHAR(20) PRIMARY KEY,
  `auto_answer` ENUM('user_choice', 'force_on', 'force_off') NOT NULL DEFAULT 'user_choice',
  `dnd` ENUM('user_choice', 'force_on', 'force_off') NOT NULL DEFAULT 'user_choice',
  `disable_outbound_ringing_cancel` TINYINT(1) NOT NULL DEFAULT 0,
  `show_dongle_number` TINYINT(1) NOT NULL DEFAULT 0,
  `sms_dongles` TEXT DEFAULT NULL,
  `created_at` TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  `updated_at` TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS `gsm_dongles` (
  `dongle_name` VARCHAR(50) NOT NULL PRIMARY KEY,
  `imsi` VARCHAR(30) DEFAULT NULL,
  `imei` VARCHAR(30) DEFAULT NULL,
  `phone_number` VARCHAR(30) DEFAULT NULL,
  `dynamic_enabled` TINYINT(1) NOT NULL DEFAULT 0,
  `mapping_override` ENUM('auto','disabled') NOT NULL DEFAULT 'auto',
  `updated_at` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  KEY `idx_imsi` (`imsi`),
  KEY `idx_imei` (`imei`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS `sim_inventory` (
  `imsi` VARCHAR(30) NOT NULL PRIMARY KEY,
  `did` VARCHAR(30) NOT NULL,
  `label` VARCHAR(100) DEFAULT NULL,
  `enabled` TINYINT(1) NOT NULL DEFAULT 1,
  `created_at` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS `dongle_state_logs` (
  `id` BIGINT AUTO_INCREMENT PRIMARY KEY,
  `dongle_name` VARCHAR(50) NOT NULL,
  `sim_number` VARCHAR(50) DEFAULT NULL,
  `imsi` VARCHAR(30) DEFAULT NULL,
  `imei` VARCHAR(30) DEFAULT NULL,
  `state` VARCHAR(50) NOT NULL,
  `started_at` DATETIME NOT NULL,
  `ended_at` DATETIME DEFAULT NULL,
  `duration_sec` INT DEFAULT 0,
  KEY `idx_dongle_start` (`dongle_name`, `started_at`),
  KEY `idx_sim_start` (`sim_number`, `started_at`),
  KEY `idx_state` (`state`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS `employee_groups` (
  `id` INT AUTO_INCREMENT PRIMARY KEY,
  `name` VARCHAR(100) NOT NULL UNIQUE,
  `name_ar` VARCHAR(100) DEFAULT NULL,
  `name_en` VARCHAR(100) DEFAULT NULL,
  `description` TEXT DEFAULT NULL,
  `created_at` TIMESTAMP DEFAULT CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS `employee_extras` (
  `extension` VARCHAR(50) NOT NULL PRIMARY KEY,
  `photo` VARCHAR(255) DEFAULT NULL,
  `title` VARCHAR(255) DEFAULT NULL,
  `emp_group` VARCHAR(100) DEFAULT NULL,
  `is_group_admin` TINYINT(1) NOT NULL DEFAULT 0,
  `updated_at` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS `synq_agent_status` (
  `id` INT AUTO_INCREMENT PRIMARY KEY,
  `extension` VARCHAR(20) NOT NULL,
  `display_name` VARCHAR(100) NOT NULL,
  `status` VARCHAR(50) NOT NULL,
  `last_update` TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY `idx_extension` (`extension`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS `synq_agent_status_log` (
  `id` INT AUTO_INCREMENT PRIMARY KEY,
  `extension` VARCHAR(20) NOT NULL,
  `status` VARCHAR(50) NOT NULL,
  `start_time` TIMESTAMP NOT NULL,
  `end_time` TIMESTAMP NULL DEFAULT NULL,
  `duration_seconds` INT DEFAULT 0
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS `synq_agent_status_definitions` (
  `id` INT AUTO_INCREMENT PRIMARY KEY,
  `status_key` VARCHAR(50) NOT NULL UNIQUE,
  `label_ar` VARCHAR(100) NOT NULL,
  `label_en` VARCHAR(100) NOT NULL,
  `desc_ar` VARCHAR(255) DEFAULT NULL,
  `desc_en` VARCHAR(255) DEFAULT NULL,
  `color` VARCHAR(20) NOT NULL DEFAULT '#f59e0b',
  `target_group` VARCHAR(100) DEFAULT NULL,
  `is_active` TINYINT(1) NOT NULL DEFAULT 1,
  `sort_order` INT NOT NULL DEFAULT 0,
  `created_at` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

INSERT IGNORE INTO `synq_agent_status_definitions` (`status_key`, `label_ar`, `label_en`, `desc_ar`, `desc_en`, `color`, `sort_order`) VALUES
  ('meeting', 'اجتماع', 'Meeting', 'اجتماع داخلي أو مقابلة عميل', 'Internal meeting or client call', '#8b5cf6', 1),
  ('training', 'تدريب', 'Training', 'جلسة تدريب أو ورشة عمل', 'Training session', '#3b82f6', 2);
CREATE TABLE IF NOT EXISTS `dialer_campaigns` (
  `id` INT AUTO_INCREMENT PRIMARY KEY,
  `name` VARCHAR(100) NOT NULL,
  `mode` ENUM('progressive', 'predictive') DEFAULT 'progressive',
  `status` ENUM('draft', 'running', 'paused', 'completed') DEFAULT 'draft',
  `outbound_route_id` INT DEFAULT NULL,
  `origination_caller_id` VARCHAR(50) DEFAULT '101',
  `queue_name` VARCHAR(50) DEFAULT 'autodialer-queue',
  `fallback_destination` VARCHAR(100) DEFAULT 'app-blackhole,hangup,1',
  `pacing_ratio` DECIMAL(3,1) DEFAULT 1.0,
  `max_concurrent_dials` INT DEFAULT 5,
  `amd_enabled` TINYINT(1) DEFAULT 1,
  `wrapup_time_sec` INT DEFAULT 15,
  `max_queue_wait_sec` INT DEFAULT 5,
  `auto_answer` TINYINT(1) DEFAULT 0,
  `agent_kind` ENUM('human','ai') NOT NULL DEFAULT 'human',
  `ai_agent_id` INT DEFAULT NULL,
  `created_at` TIMESTAMP DEFAULT CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS `dialer_leads` (
  `id` INT AUTO_INCREMENT PRIMARY KEY,
  `campaign_id` INT NOT NULL,
  `phone_number` VARCHAR(50) NOT NULL,
  `first_name` VARCHAR(100) DEFAULT NULL,
  `last_name` VARCHAR(100) DEFAULT NULL,
  `company` VARCHAR(100) DEFAULT NULL,
  `custom_data` JSON DEFAULT NULL,
  `status` ENUM('pending', 'dialing', 'connected', 'no_answer', 'busy', 'failed', 'machine', 'dnc') DEFAULT 'pending',
  `attempts` INT DEFAULT 0,
  `last_called_at` DATETIME DEFAULT NULL,
  `agent_extension` VARCHAR(20) DEFAULT NULL,
  `disposition` VARCHAR(50) DEFAULT NULL,
  `call_duration_sec` INT DEFAULT 0,
  KEY `idx_camp_status_id` (`campaign_id`, `status`, `id`),
  KEY `idx_phone` (`phone_number`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS `dialer_call_attempts` (
  `attempt_uuid` VARCHAR(64) PRIMARY KEY,
  `action_id` VARCHAR(64) UNIQUE,
  `campaign_id` INT NOT NULL,
  `lead_id` INT NOT NULL,
  `active_flag` TINYINT(1) DEFAULT NULL, -- 1 when in-flight, NULL when terminal (enforces 1 active attempt per lead)
  `uniqueid` VARCHAR(64) DEFAULT NULL,
  `linkedid` VARCHAR(64) DEFAULT NULL,
  `channel` VARCHAR(100) DEFAULT NULL,
  `dongle_id` VARCHAR(50) DEFAULT NULL,
  `agent_extension` VARCHAR(20) DEFAULT NULL,
  `ai_agent_id` INT DEFAULT NULL,
  `status` ENUM('originated', 'ringing', 'lead_answered', 'amd_passed', 'queued', 'agent_bridged', 'completed', 'abandoned', 'machine', 'busy', 'no_answer', 'failed', 'stale') NOT NULL DEFAULT 'originated',
  `cause_code` INT DEFAULT NULL,
  `lease_expires_at` DATETIME NOT NULL,
  `created_at` TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  `updated_at` TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY `idx_active_lead` (`lead_id`, `active_flag`),
  KEY `idx_action_id` (`action_id`),
  KEY `idx_uniqueid` (`uniqueid`),
  KEY `idx_linkedid` (`linkedid`),
  KEY `idx_camp_status` (`campaign_id`, `status`),
  KEY `idx_lease` (`status`, `lease_expires_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS `dialer_agent_states` (
  `extension` VARCHAR(20) PRIMARY KEY,
  `state` ENUM('idle', 'reserved', 'in_call', 'wrapup', 'paused') DEFAULT 'idle',
  `current_lead_id` INT DEFAULT NULL,
  `current_attempt_uuid` VARCHAR(64) DEFAULT NULL,
  `wrapup_until` DATETIME DEFAULT NULL,
  `updated_at` TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS `dialer_dispositions` (
  `id` INT AUTO_INCREMENT PRIMARY KEY,
  `name` VARCHAR(50) NOT NULL UNIQUE,
  `category` ENUM('interested', 'not_interested', 'callback', 'sale', 'wrong_number') DEFAULT 'not_interested'
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS `dialer_dnc` (
  `phone_number` VARCHAR(50) PRIMARY KEY,
  `reason` VARCHAR(255) DEFAULT NULL,
  `created_at` TIMESTAMP DEFAULT CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS `dashboard_inbound_blacklist` (
  `id` INT AUTO_INCREMENT PRIMARY KEY,
  `phone_number` VARCHAR(50) NOT NULL UNIQUE,
  `description` VARCHAR(255) DEFAULT NULL,
  `action` VARCHAR(30) DEFAULT 'zapateller',
  `enabled` TINYINT(1) DEFAULT 1,
  `blocked_count` INT DEFAULT 0,
  `last_blocked_at` DATETIME DEFAULT NULL,
  `created_at` TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  `updated_at` TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  KEY `idx_phone` (`phone_number`),
  KEY `idx_enabled` (`enabled`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS `storage_settings` (
  `id` INT PRIMARY KEY DEFAULT 1,
  `auto_purge_days` INT DEFAULT 90,
  `gdrive_enabled` TINYINT(1) DEFAULT 0,
  `gdrive_folder_name` VARCHAR(255) DEFAULT 'Sokrat-VoIP-Backups',
  `gdrive_credentials` TEXT DEFAULT NULL,
  `auto_backup_schedule` VARCHAR(50) DEFAULT 'daily',
  `queue_provisioned` TINYINT(1) DEFAULT 0,
  `last_backup_at` DATETIME DEFAULT NULL,
  `last_backup_status` VARCHAR(50) DEFAULT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

INSERT IGNORE INTO `storage_settings` (`id`) VALUES (1);

CREATE TABLE IF NOT EXISTS `voicemail_storage_settings` (
  `id` INT PRIMARY KEY DEFAULT 1,
  `max_messages` INT DEFAULT 1000,
  `max_duration_sec` INT DEFAULT 300,
  `retention_days` INT DEFAULT 90,
  `auto_purge_enabled` TINYINT(1) DEFAULT 0,
  `last_purged_at` DATETIME DEFAULT NULL,
  `updated_at` TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

INSERT IGNORE INTO `voicemail_storage_settings` (`id`, `max_messages`, `max_duration_sec`, `retention_days`, `auto_purge_enabled`)
VALUES (1, 1000, 300, 90, 0);

-- Ensure target tables exist before configuring FreePBX/Asterisk defaults
CREATE TABLE IF NOT EXISTS `asterisk`.`sipsettings` (
  `keyword` VARCHAR(50) NOT NULL DEFAULT '',
  `data`    VARCHAR(255) NOT NULL DEFAULT '',
  `seq`     TINYINT(1) NOT NULL DEFAULT '1',
  `type`    TINYINT(1) NOT NULL DEFAULT '0',
  PRIMARY KEY (`keyword`,`seq`,`type`)
);

CREATE TABLE IF NOT EXISTS `asterisk`.`pjsipsettings` (
  `keyword` VARCHAR(50) NOT NULL DEFAULT '',
  `data`    VARCHAR(255) NOT NULL DEFAULT '',
  `seq`     TINYINT(1) NOT NULL DEFAULT '1',
  `type`    TINYINT(1) NOT NULL DEFAULT '0',
  PRIMARY KEY (`keyword`,`seq`,`type`)
);

CREATE TABLE IF NOT EXISTS `asterisk`.`featurecodes` (
  `modulename` VARCHAR(50) NOT NULL,
  `featurename` VARCHAR(50) NOT NULL,
  `description` VARCHAR(200) NOT NULL DEFAULT '',
  `defaultcode` VARCHAR(20) DEFAULT NULL,
  `customcode` VARCHAR(20) DEFAULT NULL,
  `enabled` TINYINT(1) NOT NULL DEFAULT 1,
  `providedest` TINYINT(1) NOT NULL DEFAULT 0,
  PRIMARY KEY (`modulename`,`featurename`)
);

CREATE TABLE IF NOT EXISTS `asterisk`.`notifications` (
  `module` VARCHAR(24) NOT NULL,
  `id` VARCHAR(24) NOT NULL,
  `level` INTEGER NOT NULL DEFAULT 0,
  `display_text` VARCHAR(255) NOT NULL DEFAULT '',
  `extended_text` TEXT NOT NULL,
  `link` VARCHAR(255) NOT NULL DEFAULT '',
  `reset` TINYINT(1) NOT NULL DEFAULT 0,
  `candelete` TINYINT(1) NOT NULL DEFAULT 1,
  `timestamp` INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (`module`,`id`)
);

-- Prioritize HD Voice / Wideband Codecs (G.722 / Opus) for high-quality extension-to-extension calls
UPDATE `asterisk`.`sipsettings` SET `data` = '1', `seq` = 0 WHERE `keyword` = 'g722';
UPDATE `asterisk`.`sipsettings` SET `data` = '2', `seq` = 1 WHERE `keyword` = 'opus';
UPDATE `asterisk`.`sipsettings` SET `data` = '3', `seq` = 2 WHERE `keyword` = 'ulaw';
UPDATE `asterisk`.`sipsettings` SET `data` = '4', `seq` = 3 WHERE `keyword` = 'alaw';
UPDATE `asterisk`.`sipsettings` SET `data` = '5', `seq` = 4 WHERE `keyword` = 'gsm';

UPDATE `asterisk`.`pjsipsettings` SET `data` = '1', `seq` = 0 WHERE `keyword` = 'g722';
UPDATE `asterisk`.`pjsipsettings` SET `data` = '2', `seq` = 1 WHERE `keyword` = 'opus';
UPDATE `asterisk`.`pjsipsettings` SET `data` = '3', `seq` = 2 WHERE `keyword` = 'ulaw';
UPDATE `asterisk`.`pjsipsettings` SET `data` = '4', `seq` = 3 WHERE `keyword` = 'alaw';
UPDATE `asterisk`.`pjsipsettings` SET `data` = '5', `seq` = 4 WHERE `keyword` = 'gsm';

-- Configure Call Pickup feature code to '*' (General & Directed) and disable conflicting direct voicemail '*'
UPDATE `asterisk`.`featurecodes` SET `customcode` = '*', `enabled` = 1 WHERE `modulename` = 'core' AND `featurename` = 'pickupexten';
UPDATE `asterisk`.`featurecodes` SET `customcode` = '*', `enabled` = 1 WHERE `modulename` = 'core' AND `featurename` = 'pickup';
UPDATE `asterisk`.`featurecodes` SET `customcode` = '**', `enabled` = 0 WHERE `modulename` = 'voicemail' AND `featurename` = 'directdialvoicemail';

-- Clear any stale retrieve_conf failure notification
DELETE FROM `asterisk`.`notifications` WHERE `id` = 'RCONFFAIL';
CREATE TABLE IF NOT EXISTS `dashboard_crm_clients` (
  `id` INT AUTO_INCREMENT PRIMARY KEY,
  `client_id` VARCHAR(64) NOT NULL UNIQUE,
  `name` VARCHAR(100) NOT NULL,
  `secret_hash` VARCHAR(255) NOT NULL,
  `allowed_origin` VARCHAR(255) NOT NULL,
  `default_country_code` VARCHAR(10) NOT NULL DEFAULT '20',
  `allowed_scopes` TEXT NOT NULL,
  `created_at` DATETIME DEFAULT CURRENT_TIMESTAMP,
  `last_used_at` DATETIME DEFAULT NULL,
  `revoked_at` DATETIME DEFAULT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS `dashboard_crm_pairing_codes` (
  `id` INT AUTO_INCREMENT PRIMARY KEY,
  `code_hash` VARCHAR(255) NOT NULL UNIQUE,
  `expires_at` DATETIME NOT NULL,
  `used_at` DATETIME DEFAULT NULL,
  `created_by` VARCHAR(100) NOT NULL,
  `created_at` DATETIME DEFAULT CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS `dashboard_crm_embed_tickets` (
  `id` INT AUTO_INCREMENT PRIMARY KEY,
  `ticket_hash` VARCHAR(255) NOT NULL UNIQUE,
  `session_token_hash` VARCHAR(255) DEFAULT NULL UNIQUE,
  `client_id` VARCHAR(64) NOT NULL,
  `crm_user_id` VARCHAR(100) NOT NULL,
  `crm_user_name` VARCHAR(100) NOT NULL,
  `supervisor_extension` VARCHAR(20) DEFAULT NULL,
  `effective_scopes` TEXT NOT NULL,
  `expires_at` DATETIME NOT NULL,
  `created_at` DATETIME DEFAULT CURRENT_TIMESTAMP,
  `consumed_at` DATETIME DEFAULT NULL,
  `session_expires_at` DATETIME DEFAULT NULL,
  KEY `idx_session_hash` (`session_token_hash`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS `dashboard_crm_audit_logs` (
  `id` INT AUTO_INCREMENT PRIMARY KEY,
  `client_id` VARCHAR(64) NOT NULL,
  `crm_user_id` VARCHAR(100) DEFAULT NULL,
  `supervisor_extension` VARCHAR(20) DEFAULT NULL,
  `target_extension` VARCHAR(20) DEFAULT NULL,
  `action` VARCHAR(50) NOT NULL,
  `success` TINYINT(1) NOT NULL DEFAULT 1,
  `details` TEXT DEFAULT NULL,
  `created_at` DATETIME DEFAULT CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS `stt_settings` (
  `id` INT PRIMARY KEY DEFAULT 1,
  `enabled` TINYINT(1) DEFAULT 1,
  `engine` VARCHAR(32) DEFAULT 'cloud_api',
  `provider` VARCHAR(32) DEFAULT 'elevenlabs',
  `api_key` TEXT DEFAULT NULL,
  `api_url` VARCHAR(255) DEFAULT 'https://api.elevenlabs.io/v1/speech-to-text',
  `model_name` VARCHAR(64) DEFAULT 'scribe_v3',
  `language` VARCHAR(10) DEFAULT 'ar',
  `prompt` TEXT DEFAULT NULL,
  `transcribe_calls` TINYINT(1) DEFAULT 0,
  `transcribe_voicemails` TINYINT(1) DEFAULT 0,
  `min_duration_sec` INT DEFAULT 3,
  `max_concurrency` INT DEFAULT 1,
  `updated_at` TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

INSERT IGNORE INTO `stt_settings` (`id`) VALUES (1);

CREATE TABLE IF NOT EXISTS `asteriskcdrdb`.`cdr_transcriptions` (
  `id` BIGINT AUTO_INCREMENT PRIMARY KEY,
  `uniqueid` VARCHAR(32) NOT NULL UNIQUE,
  `recordingfile` VARCHAR(255) NOT NULL,
  `language` VARCHAR(10) DEFAULT 'auto',
  `transcript` LONGTEXT NOT NULL,
  `status` ENUM('pending', 'processing', 'completed', 'failed') DEFAULT 'pending',
  `error_message` VARCHAR(500) DEFAULT NULL,
  `duration_sec` INT DEFAULT 0,
  `created_at` DATETIME DEFAULT CURRENT_TIMESTAMP,
  `completed_at` DATETIME DEFAULT NULL,
  `attempt_count` INT NOT NULL DEFAULT 0,
  `processing_started_at` DATETIME DEFAULT NULL,
  `processing_ms` BIGINT DEFAULT NULL,
  `engine` VARCHAR(32) DEFAULT NULL,
  `model_used` VARCHAR(128) DEFAULT NULL,
  `segments_json` LONGTEXT DEFAULT NULL,
  `provider` VARCHAR(32) DEFAULT NULL,
  `language_detected` VARCHAR(16) DEFAULT NULL,
  `confidence_avg` DECIMAL(5,4) DEFAULT NULL,
  `cost_usd` DECIMAL(10,6) DEFAULT 0,
  INDEX `idx_stt_status` (`status`),
  FULLTEXT KEY `ft_transcript` (`transcript`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

CREATE TABLE IF NOT EXISTS `asteriskcdrdb`.`voicemail_transcriptions` (
  `id` INT AUTO_INCREMENT PRIMARY KEY,
  `mailbox` VARCHAR(20) NOT NULL,
  `msg_file` VARCHAR(100) NOT NULL,
  `callerid` VARCHAR(80) DEFAULT NULL,
  `transcript` LONGTEXT NOT NULL,
  `status` ENUM('pending', 'processing', 'completed', 'failed') DEFAULT 'pending',
  `error_message` VARCHAR(500) DEFAULT NULL,
  `created_at` DATETIME DEFAULT CURRENT_TIMESTAMP,
  `completed_at` DATETIME DEFAULT NULL,
  `attempt_count` INT NOT NULL DEFAULT 0,
  `processing_started_at` DATETIME DEFAULT NULL,
  `processing_ms` BIGINT DEFAULT NULL,
  `engine` VARCHAR(32) DEFAULT NULL,
  `model_used` VARCHAR(128) DEFAULT NULL,
  `segments_json` LONGTEXT DEFAULT NULL,
  `provider` VARCHAR(32) DEFAULT NULL,
  `language_detected` VARCHAR(16) DEFAULT NULL,
  `confidence_avg` DECIMAL(5,4) DEFAULT NULL,
  `cost_usd` DECIMAL(10,6) DEFAULT 0,
  UNIQUE KEY `uniq_vm_file` (`mailbox`, `msg_file`),
  INDEX `idx_vm_stt_status` (`status`),
  FULLTEXT KEY `ft_vm_transcript` (`transcript`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

-- ---------------------------------------------------------------------------
-- Sokrat AI call evaluation / quality schema
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS `ai_evaluation_settings` (
  `id` INT PRIMARY KEY DEFAULT 1,
  `enabled` TINYINT(1) DEFAULT 1,
  `provider` VARCHAR(32) DEFAULT 'elevenlabs',
  `api_key_enc` TEXT DEFAULT NULL,
  `api_url` VARCHAR(255) DEFAULT 'https://api.elevenlabs.io',
  `model` VARCHAR(128) DEFAULT 'claude-sonnet-4-5',
  `temperature` DECIMAL(2,1) DEFAULT 0.0,
  `max_tokens` INT DEFAULT 4096,
  `monthly_budget_usd` DECIMAL(10,2) DEFAULT 0,
  `require_evidence` TINYINT(1) DEFAULT 1,
  `auto_evaluate` TINYINT(1) DEFAULT 0,
  `updated_at` TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
INSERT IGNORE INTO `ai_evaluation_settings` (`id`) VALUES (1);

CREATE TABLE IF NOT EXISTS `evaluation_profiles` (
  `id` INT AUTO_INCREMENT PRIMARY KEY,
  `name` VARCHAR(120) NOT NULL,
  `description` TEXT DEFAULT NULL,
  `scope_type` ENUM('global','campaign','queue','did','agent','team') DEFAULT 'global',
  `scope_id` VARCHAR(64) DEFAULT NULL,
  `direction` ENUM('any','inbound','outbound','internal') DEFAULT 'any',
  `language` VARCHAR(16) DEFAULT 'ar',
  `context_text` MEDIUMTEXT DEFAULT NULL,
  `instructions_text` MEDIUMTEXT DEFAULT NULL,
  `rubric_json` LONGTEXT NOT NULL,
  `thresholds_json` TEXT DEFAULT NULL,
  `sampling_percent` TINYINT DEFAULT 100,
  `min_duration_sec` INT DEFAULT 30,
  `temperature` DECIMAL(2,1) DEFAULT 0.0,
  `version` INT NOT NULL DEFAULT 1,
  `active` TINYINT(1) NOT NULL DEFAULT 1,
  `created_at` TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  `updated_at` TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  KEY `idx_eval_profile_active` (`active`, `scope_type`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS `asteriskcdrdb`.`transcript_segments` (
  `id` BIGINT AUTO_INCREMENT PRIMARY KEY,
  `transcription_type` ENUM('call','voicemail') NOT NULL,
  `transcription_id` BIGINT NOT NULL,
  `seq` INT NOT NULL DEFAULT 0,
  `speaker` VARCHAR(32) DEFAULT 'unknown',
  `start_ms` INT DEFAULT NULL,
  `end_ms` INT DEFAULT NULL,
  `text` TEXT NOT NULL,
  `confidence` DECIMAL(5,4) DEFAULT NULL,
  `language` VARCHAR(16) DEFAULT NULL,
  `created_at` TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  KEY `idx_segment_target` (`transcription_type`, `transcription_id`, `seq`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

CREATE TABLE IF NOT EXISTS `asteriskcdrdb`.`evaluation_jobs` (
  `id` BIGINT AUTO_INCREMENT PRIMARY KEY,
  `target_type` ENUM('call','voicemail') NOT NULL DEFAULT 'call',
  `target_id` VARCHAR(128) NOT NULL,
  `transcription_id` BIGINT DEFAULT NULL,
  `uniqueid` VARCHAR(32) DEFAULT NULL,
  `profile_id` INT NOT NULL,
  `profile_version` INT NOT NULL DEFAULT 1,
  `profile_snapshot_json` LONGTEXT DEFAULT NULL,
  `status` ENUM('pending','processing','completed','failed','skipped') NOT NULL DEFAULT 'pending',
  `attempt_count` INT NOT NULL DEFAULT 0,
  `error_message` VARCHAR(500) DEFAULT NULL,
  `provider` VARCHAR(32) DEFAULT NULL,
  `model` VARCHAR(128) DEFAULT NULL,
  `cost_usd` DECIMAL(10,6) DEFAULT 0,
  `processing_started_at` DATETIME DEFAULT NULL,
  `completed_at` DATETIME DEFAULT NULL,
  `created_at` TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY `uniq_eval_target` (`profile_id`, `target_type`, `target_id`, `profile_version`),
  KEY `idx_eval_status` (`status`, `id`),
  KEY `idx_eval_uniqueid` (`uniqueid`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

CREATE TABLE IF NOT EXISTS `asteriskcdrdb`.`call_evaluations` (
  `id` BIGINT AUTO_INCREMENT PRIMARY KEY,
  `job_id` BIGINT NOT NULL,
  `target_type` ENUM('call','voicemail') NOT NULL DEFAULT 'call',
  `target_id` VARCHAR(128) NOT NULL,
  `uniqueid` VARCHAR(32) DEFAULT NULL,
  `profile_id` INT NOT NULL,
  `profile_version` INT NOT NULL DEFAULT 1,
  `overall_score` DECIMAL(5,2) DEFAULT NULL,
  `pass` TINYINT(1) DEFAULT NULL,
  `critical_fail` TINYINT(1) DEFAULT 0,
  `summary` LONGTEXT DEFAULT NULL,
  `warnings_json` LONGTEXT DEFAULT NULL,
  `raw_response_json` LONGTEXT DEFAULT NULL,
  `provider` VARCHAR(32) DEFAULT NULL,
  `model` VARCHAR(128) DEFAULT NULL,
  `prompt_hash` VARCHAR(64) DEFAULT NULL,
  `human_score` DECIMAL(5,2) DEFAULT NULL,
  `human_notes` TEXT DEFAULT NULL,
  `reviewer_id` INT DEFAULT NULL,
  `reviewed_at` DATETIME DEFAULT NULL,
  `created_at` TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY `uniq_eval_job` (`job_id`),
  KEY `idx_eval_profile_time` (`profile_id`, `created_at`),
  KEY `idx_eval_uniqueid` (`uniqueid`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

CREATE TABLE IF NOT EXISTS `asteriskcdrdb`.`evaluation_scores` (
  `id` BIGINT AUTO_INCREMENT PRIMARY KEY,
  `evaluation_id` BIGINT NOT NULL,
  `criterion_key` VARCHAR(64) NOT NULL,
  `label` VARCHAR(120) DEFAULT NULL,
  `score` DECIMAL(6,2) DEFAULT NULL,
  `weight` DECIMAL(6,2) DEFAULT NULL,
  `weighted_score` DECIMAL(7,2) DEFAULT NULL,
  `critical` TINYINT(1) DEFAULT 0,
  `evidence_json` LONGTEXT DEFAULT NULL,
  `comment` TEXT DEFAULT NULL,
  KEY `idx_eval_score` (`evaluation_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

-- SIP-hosted AI voice agents
CREATE TABLE IF NOT EXISTS `ai_agents` (
  `id` INT AUTO_INCREMENT PRIMARY KEY,
  `name` VARCHAR(120) NOT NULL,
  `description` TEXT DEFAULT NULL,
  `direction` ENUM('inbound','outbound','both') NOT NULL DEFAULT 'both',
  `language` VARCHAR(16) DEFAULT 'ar',
  `voice` VARCHAR(80) DEFAULT NULL,
  `persona_prompt` MEDIUMTEXT DEFAULT NULL,
  `sip_endpoint` VARCHAR(255) NOT NULL,
  `transfer_target` VARCHAR(128) DEFAULT NULL,
  `fallback_target` VARCHAR(128) DEFAULT NULL,
  `max_concurrency` INT NOT NULL DEFAULT 1,
  `recording_disclosure` TINYINT(1) NOT NULL DEFAULT 1,
  `active` TINYINT(1) NOT NULL DEFAULT 1,
  `created_at` TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  `updated_at` TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS `asteriskcdrdb`.`ai_sessions` (
  `id` BIGINT AUTO_INCREMENT PRIMARY KEY,
  `uniqueid` VARCHAR(64) DEFAULT NULL,
  `attempt_uuid` VARCHAR(64) DEFAULT NULL,
  `linkedid` VARCHAR(64) DEFAULT NULL,
  `agent_id` INT NOT NULL,
  `direction` ENUM('inbound','outbound') NOT NULL,
  `campaign_id` INT DEFAULT NULL,
  `lead_id` INT DEFAULT NULL,
  `caller` VARCHAR(80) DEFAULT NULL,
  `status` ENUM('started','answered','completed','failed','transferred') NOT NULL DEFAULT 'started',
  `transfer_target` VARCHAR(128) DEFAULT NULL,
  `error_message` VARCHAR(500) DEFAULT NULL,
  `started_at` DATETIME DEFAULT CURRENT_TIMESTAMP,
  `ended_at` DATETIME DEFAULT NULL,
  KEY `idx_ai_session_agent` (`agent_id`, `started_at`),
  KEY `idx_ai_session_uniqueid` (`uniqueid`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

-- Sokrat Push Gateway device registry (see sokrat-push-gateway repo)
-- Maps PBX extensions to their APNs/FCM push tokens for push-to-wake calls.
CREATE TABLE IF NOT EXISTS `mobile_devices` (
  `id` INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  `extension` VARCHAR(20) NOT NULL,
  `platform` ENUM('ios','android') NOT NULL,
  `token` VARCHAR(1024) NOT NULL COMMENT 'APNs device token (non-voip) or FCM registration token',
  `voip_token` VARCHAR(1024) DEFAULT NULL COMMENT 'APNs PushKit VoIP token (iOS only)',
  `device_uuid` VARCHAR(128) NOT NULL,
  `app_version` VARCHAR(40) DEFAULT NULL,
  `last_push_error` DATETIME DEFAULT NULL,
  `created_at` TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  `updated_at` TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY `idx_token` (`token`(255)),
  UNIQUE KEY `uniq_platform_device` (`platform`, `device_uuid`),
  KEY `idx_extension` (`extension`),
  KEY `idx_updated` (`updated_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- Sokrat desktop app features (live presence and call waiting). One JSON row.
CREATE TABLE IF NOT EXISTS `sokrat_app_features` (
  `id` TINYINT UNSIGNED NOT NULL PRIMARY KEY,
  `features_json` LONGTEXT NOT NULL,
  `updated_at` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- Sokrat IAX2 VoIP Multi-Server Federation & Central Live Panel Tables
CREATE TABLE IF NOT EXISTS `sokrat_federation_settings` (
  `id` TINYINT PRIMARY KEY DEFAULT 1,
  `local_site_code` VARCHAR(10) NOT NULL DEFAULT '10',
  `local_node_name` VARCHAR(100) NOT NULL DEFAULT 'Main PBX',
  `local_node_uuid` VARCHAR(36) DEFAULT NULL,
  `panel_role` ENUM('local', 'central') NOT NULL DEFAULT 'local',
  `created_at` TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  `updated_at` TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- Existing installs created this table before these columns existed, and
-- CREATE TABLE IF NOT EXISTS does not add them. Without this the seed below
-- fails with ERROR 1054 and mysql aborts the rest of the batch.
SET @sokrat_sql := (
  SELECT IF(EXISTS(SELECT 1 FROM information_schema.COLUMNS
                    WHERE TABLE_SCHEMA = 'asterisk' AND TABLE_NAME = 'sokrat_federation_settings'
                      AND COLUMN_NAME = 'local_node_uuid'),
    'DO 0',
    'ALTER TABLE `asterisk`.`sokrat_federation_settings` ADD COLUMN `local_node_uuid` VARCHAR(36) DEFAULT NULL')
);
PREPARE sokrat_stmt FROM @sokrat_sql;
EXECUTE sokrat_stmt;
DEALLOCATE PREPARE sokrat_stmt;

SET @sokrat_sql := (
  SELECT IF(EXISTS(SELECT 1 FROM information_schema.COLUMNS
                    WHERE TABLE_SCHEMA = 'asterisk' AND TABLE_NAME = 'sokrat_federation_settings'
                      AND COLUMN_NAME = 'panel_role'),
    'DO 0',
    'ALTER TABLE `asterisk`.`sokrat_federation_settings` ADD COLUMN `panel_role` ENUM(''local'', ''central'') NOT NULL DEFAULT ''local''')
);
PREPARE sokrat_stmt FROM @sokrat_sql;
EXECUTE sokrat_stmt;
DEALLOCATE PREPARE sokrat_stmt;

INSERT IGNORE INTO `sokrat_federation_settings` (`id`, `local_site_code`, `local_node_name`, `panel_role`, `local_node_uuid`)
VALUES (1, '10', 'Main PBX', 'local', UUID());

UPDATE `sokrat_federation_settings`
SET `local_node_uuid` = UUID()
WHERE `id` = 1 AND (`local_node_uuid` IS NULL OR `local_node_uuid` = '');

CREATE TABLE IF NOT EXISTS `sokrat_federation_peers` (
  `id` INT AUTO_INCREMENT PRIMARY KEY,
  `node_name` VARCHAR(100) NOT NULL,
  `node_uuid` VARCHAR(36) DEFAULT NULL,
  `host` VARCHAR(255) NOT NULL,
  `site_code` VARCHAR(10) NOT NULL UNIQUE,
  `iax_port` SMALLINT UNSIGNED NOT NULL DEFAULT 4569,
  `iax_user_inbound` VARCHAR(80) NOT NULL,
  `iax_peer_outbound` VARCHAR(80) NOT NULL,
  `iax_secret_enc` TEXT NOT NULL,
  `api_base_url` VARCHAR(255) NOT NULL,
  `api_key_enc` TEXT NOT NULL,
  `api_version` SMALLINT UNSIGNED NOT NULL DEFAULT 1,
  `node_version` VARCHAR(50) DEFAULT NULL,
  `tls_cert_fingerprint` VARCHAR(128) DEFAULT NULL,
  `allow_internal_dialing` TINYINT(1) NOT NULL DEFAULT 1,
  `allow_outbound_egress` TINYINT(1) NOT NULL DEFAULT 1,
  `allow_report_read` TINYINT(1) NOT NULL DEFAULT 1,
  `allow_contact_write` TINYINT(1) NOT NULL DEFAULT 0,
  `allow_dongle_control` TINYINT(1) NOT NULL DEFAULT 0,
  `allow_campaign_control` TINYINT(1) NOT NULL DEFAULT 0,
  `allow_config_write` TINYINT(1) NOT NULL DEFAULT 0,
  `status` ENUM('online', 'offline', 'error', 'unreachable') NOT NULL DEFAULT 'offline',
  `last_sync_at` DATETIME DEFAULT NULL,
  `created_at` TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  `updated_at` TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS `sokrat_federation_node_status` (
  `peer_id` INT PRIMARY KEY,
  `status` ENUM('online', 'degraded', 'offline', 'error', 'unreachable') NOT NULL DEFAULT 'offline',
  `last_seen_at` DATETIME DEFAULT NULL,
  `last_error` VARCHAR(255) DEFAULT NULL,
  `latency_ms` INT DEFAULT NULL,
  `api_version` SMALLINT UNSIGNED DEFAULT NULL,
  `node_version` VARCHAR(50) DEFAULT NULL,
  `asterisk_version` VARCHAR(64) DEFAULT NULL,
  `uptime_sec` BIGINT DEFAULT NULL,
  `load1` DECIMAL(6,2) DEFAULT NULL,
  `disk_pct` TINYINT DEFAULT NULL,
  `extensions_total` INT NOT NULL DEFAULT 0,
  `extensions_online` INT NOT NULL DEFAULT 0,
  `dongles_total` INT NOT NULL DEFAULT 0,
  `dongles_free` INT NOT NULL DEFAULT 0,
  `active_calls` INT NOT NULL DEFAULT 0,
  `calls_today` INT NOT NULL DEFAULT 0,
  `updated_at` TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  KEY `idx_status` (`status`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS `sokrat_federation_sync_state` (
  `peer_id` INT NOT NULL,
  `resource` VARCHAR(32) NOT NULL,
  `status` ENUM('idle', 'syncing', 'ok', 'error') NOT NULL DEFAULT 'idle',
  `last_sync_at` DATETIME DEFAULT NULL,
  `last_success_at` DATETIME DEFAULT NULL,
  `cursor_value` VARCHAR(255) DEFAULT NULL,
  `rows_synced` INT NOT NULL DEFAULT 0,
  `last_error` VARCHAR(500) DEFAULT NULL,
  PRIMARY KEY (`peer_id`, `resource`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS `sokrat_federation_action_log` (
  `id` BIGINT AUTO_INCREMENT PRIMARY KEY,
  `peer_id` INT NOT NULL,
  `actor` VARCHAR(64) DEFAULT NULL,
  `action` VARCHAR(64) NOT NULL,
  `target` VARCHAR(128) DEFAULT NULL,
  `payload` JSON DEFAULT NULL,
  `status` ENUM('pending', 'ok', 'error') NOT NULL DEFAULT 'pending',
  `response` TEXT DEFAULT NULL,
  `created_at` TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  KEY `idx_peer_created` (`peer_id`, `created_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- Mirrored CDR from every peer. Lives beside the local cdr table so reports can
-- union both sources without cross-database joins on the large table.
CREATE TABLE IF NOT EXISTS `asteriskcdrdb`.`sokrat_federation_remote_cdr` (
  `id` BIGINT AUTO_INCREMENT PRIMARY KEY,
  `peer_id` INT NOT NULL,
  `uniqueid` VARCHAR(150) NOT NULL,
  `linkedid` VARCHAR(150) DEFAULT NULL,
  `global_call_id` VARCHAR(150) DEFAULT NULL,
  `calldate` DATETIME NOT NULL,
  `clid` VARCHAR(120) DEFAULT NULL,
  `src` VARCHAR(80) DEFAULT NULL,
  `dst` VARCHAR(80) DEFAULT NULL,
  `dcontext` VARCHAR(80) DEFAULT NULL,
  `channel` VARCHAR(120) DEFAULT NULL,
  `dstchannel` VARCHAR(120) DEFAULT NULL,
  `lastapp` VARCHAR(80) DEFAULT NULL,
  `lastdata` VARCHAR(255) DEFAULT NULL,
  `duration` INT DEFAULT 0,
  `billsec` INT DEFAULT 0,
  `disposition` VARCHAR(45) DEFAULT NULL,
  `amaflags` INT DEFAULT NULL,
  `accountcode` VARCHAR(80) DEFAULT NULL,
  `userfield` VARCHAR(255) DEFAULT NULL,
  `did` VARCHAR(80) DEFAULT NULL,
  `recordingfile` VARCHAR(255) DEFAULT NULL,
  `cnum` VARCHAR(80) DEFAULT NULL,
  `cnam` VARCHAR(80) DEFAULT NULL,
  `outbound_cnum` VARCHAR(80) DEFAULT NULL,
  `outbound_cnam` VARCHAR(80) DEFAULT NULL,
  `dst_cnam` VARCHAR(80) DEFAULT NULL,
  `peeraccount` VARCHAR(80) DEFAULT NULL,
  `sequence` INT DEFAULT 0,
  `direction` ENUM('INBOUND','OUTBOUND','INTERNAL','UNKNOWN') DEFAULT 'UNKNOWN',
  `call_scope` ENUM('INTERNAL','EXTERNAL','UNKNOWN') DEFAULT 'UNKNOWN',
  `fed_leg` TINYINT(1) NOT NULL DEFAULT 0,
  `synced_at` TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY `uq_peer_uniqueid` (`peer_id`, `uniqueid`),
  KEY `idx_calldate` (`calldate`),
  KEY `idx_src` (`src`),
  KEY `idx_dst` (`dst`),
  KEY `idx_gclid` (`global_call_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS `sokrat_federation_remote_extensions` (
  `id` INT AUTO_INCREMENT PRIMARY KEY,
  `peer_id` INT NOT NULL,
  `native_extension` VARCHAR(20) NOT NULL,
  `dial_alias` VARCHAR(30) NOT NULL UNIQUE,
  `display_name` VARCHAR(100) NOT NULL,
  `status` ENUM('online', 'offline', 'ringing', 'in_call', 'unknown') NOT NULL DEFAULT 'unknown',
  `emp_group` VARCHAR(100) DEFAULT NULL,
  `last_seen_at` DATETIME DEFAULT NULL,
  UNIQUE KEY `idx_peer_ext` (`peer_id`, `native_extension`),
  KEY `idx_peer_id` (`peer_id`),
  KEY `idx_dial_alias` (`dial_alias`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS `sokrat_federation_remote_dongles` (
  `id` INT AUTO_INCREMENT PRIMARY KEY,
  `peer_id` INT NOT NULL,
  `dongle_name` VARCHAR(50) NOT NULL,
  `phone_number` VARCHAR(50) DEFAULT NULL,
  `provider` VARCHAR(50) DEFAULT NULL,
  `status` VARCHAR(50) DEFAULT 'Unknown',
  `state` VARCHAR(32) DEFAULT NULL,
  `signal_pct` TINYINT DEFAULT NULL,
  `operator_name` VARCHAR(64) DEFAULT NULL,
  `imsi` VARCHAR(32) DEFAULT NULL,
  `imei` VARCHAR(32) DEFAULT NULL,
  `sim_number` VARCHAR(32) DEFAULT NULL,
  `active_call` VARCHAR(128) DEFAULT NULL,
  `last_seen_at` DATETIME DEFAULT NULL,
  `updated_at` TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY `idx_peer_dongle` (`peer_id`, `dongle_name`),
  KEY `idx_peer_id` (`peer_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- Cached address book from every peer. Contacts stay in each node's SQLite
-- file; `source_id` is the local SQLite id and is only unique per peer.
CREATE TABLE IF NOT EXISTS `sokrat_federation_remote_contacts` (
  `id` INT AUTO_INCREMENT PRIMARY KEY,
  `peer_id` INT NOT NULL,
  `source_id` VARCHAR(64) NOT NULL,
  `name` VARCHAR(150) DEFAULT NULL,
  `last_name` VARCHAR(150) DEFAULT NULL,
  `telefono` VARCHAR(50) NOT NULL,
  `synced_at` TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY `idx_peer_source` (`peer_id`, `source_id`),
  KEY `idx_peer_id` (`peer_id`),
  KEY `idx_phone` (`telefono`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS `extension_status_current` (
  `extension` VARCHAR(20) NOT NULL PRIMARY KEY,
  `status` ENUM('offline', 'idle', 'ringing', 'incall') NOT NULL DEFAULT 'offline',
  `partner` VARCHAR(50) DEFAULT NULL,
  `status_since` DATETIME NOT NULL,
  `last_updated` TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  INDEX `idx_status` (`status`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

CREATE TABLE IF NOT EXISTS `extension_status_logs` (
  `id` BIGINT AUTO_INCREMENT PRIMARY KEY,
  `extension` VARCHAR(20) NOT NULL,
  `status` ENUM('offline', 'idle', 'ringing', 'incall') NOT NULL,
  `partner` VARCHAR(50) DEFAULT NULL,
  `start_time` DATETIME NOT NULL,
  `end_time` DATETIME NOT NULL,
  `duration_seconds` INT UNSIGNED NOT NULL DEFAULT 0,
  `created_at` TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  INDEX `idx_ext_start_end` (`extension`, `start_time`, `end_time`),
  INDEX `idx_ext_status` (`extension`, `status`),
  INDEX `idx_status` (`status`),
  INDEX `idx_start_time` (`start_time`),
  INDEX `idx_end_time` (`end_time`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;

CREATE TABLE IF NOT EXISTS `dashboard_api_keys` (
  `id` INT AUTO_INCREMENT PRIMARY KEY,
  `name` VARCHAR(100) NOT NULL,
  `key_prefix` VARCHAR(64) NOT NULL,
  `key_hash` VARCHAR(64) NOT NULL UNIQUE,
  `encrypted_key` TEXT NOT NULL,
  `scopes` VARCHAR(255) DEFAULT '*',
  `allowed_ips` VARCHAR(255) DEFAULT NULL,
  `status` ENUM('active', 'revoked') DEFAULT 'active',
  `created_by` VARCHAR(64) DEFAULT 'root',
  `last_used_at` DATETIME DEFAULT NULL,
  `last_used_ip` VARCHAR(64) DEFAULT NULL,
  `expires_at` DATETIME DEFAULT NULL,
  `created_at` DATETIME DEFAULT CURRENT_TIMESTAMP,
  `updated_at` DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  INDEX idx_api_key_hash (`key_hash`),
  INDEX idx_api_key_status (`status`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS `crm_call_telemetry` (
  `id` INT AUTO_INCREMENT PRIMARY KEY,
  `uniqueid` VARCHAR(50) DEFAULT NULL,
  `call_id` VARCHAR(100) DEFAULT NULL,
  `extension` VARCHAR(20) NOT NULL,
  `phone` VARCHAR(50) DEFAULT NULL,
  `direction` ENUM('inbound', 'outbound') DEFAULT 'outbound',
  `lead_id` BIGINT DEFAULT NULL,
  `lead_name` VARCHAR(150) DEFAULT NULL,
  `hold_seconds` INT DEFAULT 0,
  `hold_count` TINYINT DEFAULT 0,
  `mute_seconds` INT DEFAULT 0,
  `wrap_up_seconds` INT DEFAULT 0,
  `jitter_ms` FLOAT DEFAULT 0,
  `packet_loss_pct` FLOAT DEFAULT 0,
  `rtt_ms` INT DEFAULT 0,
  `disposition_outcome` VARCHAR(100) DEFAULT NULL,
  `audio_device_name` VARCHAR(150) DEFAULT NULL,
  `created_at` TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  `updated_at` TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  INDEX `idx_telemetry_uniqueid` (`uniqueid`),
  INDEX `idx_telemetry_ext` (`extension`),
  INDEX `idx_telemetry_lead` (`lead_id`),
  INDEX `idx_telemetry_created` (`created_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS `sokrat_camp_on_callbacks` (
  `id` INT AUTO_INCREMENT PRIMARY KEY,
  `caller_ext` VARCHAR(20) NOT NULL,
  `target_ext` VARCHAR(20) NOT NULL,
  `status` ENUM('pending', 'originating', 'connected', 'cancelled', 'expired', 'failed') NOT NULL DEFAULT 'pending',
  `attempt_count` INT NOT NULL DEFAULT 0,
  `created_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `expires_at` DATETIME NOT NULL,
  `completed_at` DATETIME DEFAULT NULL,
  INDEX `idx_camp_pending` (`status`, `target_ext`, `caller_ext`),
  INDEX `idx_camp_expires` (`expires_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Sokrat Live Panel Call Control Codes (Dynamic & Configurable, Default on Install)
CREATE TABLE IF NOT EXISTS `sokrat_call_codes` (
  `id` VARCHAR(64) PRIMARY KEY,
  `cat` VARCHAR(32) NOT NULL,
  `code` VARCHAR(32) NOT NULL,
  `default_code` VARCHAR(32) NOT NULL,
  `name_en` VARCHAR(128) NOT NULL,
  `name_ar` VARCHAR(128) NOT NULL,
  `desc_en` TEXT NOT NULL,
  `desc_ar` TEXT NOT NULL,
  `example_en` VARCHAR(128) NOT NULL,
  `example_ar` VARCHAR(128) NOT NULL,
  `timing` VARCHAR(32) NOT NULL DEFAULT 'precall',
  `dial` TINYINT(1) NOT NULL DEFAULT 1,
  `enabled` TINYINT(1) NOT NULL DEFAULT 1,
  `sort_order` INT NOT NULL DEFAULT 0,
  `backend_type` VARCHAR(32) NOT NULL,
  `backend_module` VARCHAR(64) DEFAULT NULL,
  `backend_feature` VARCHAR(64) DEFAULT NULL,
  `backend_feature_secondary` VARCHAR(64) DEFAULT NULL,
  `updated_at` TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  INDEX `idx_scc_cat` (`cat`),
  INDEX `idx_scc_sort` (`sort_order`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Seeded once. IGNORE keeps operator edits and, more importantly, stops a
-- duplicate-key error from aborting the rest of this batch on upgrades.
INSERT IGNORE INTO `sokrat_call_codes`
  (`id`, `cat`, `code`, `default_code`, `name_en`, `name_ar`, `desc_en`, `desc_ar`, `example_en`, `example_ar`, `timing`, `dial`, `enabled`, `sort_order`, `backend_type`, `backend_module`, `backend_feature`, `backend_feature_secondary`)
VALUES
  ('incall_blindxfer', 'incall', '##', '##', 'In-Call Blind Transfer', 'تحويل أعمى مباشر (Blind Transfer)', 'Transfers active call immediately to another extension without announcing.', 'تحويل المكالمة الجارية فوراً إلى رقم داخلي أو خارجي دون انتظار رده.', '## + [Target Extension]', '## + [رقم التحويلة]', 'incall', 0, 1, 1, 'featurecode', 'core', 'blindxfer', NULL),
  ('incall_atxfer', 'incall', '*2', '*2', 'In-Call Attended Transfer', 'تحويل مشروط بعد استئذان (Attended)', 'Puts caller on hold, calls recipient to announce, then bridges upon hangup.', 'وضع المتصل في الانتظار والتحدث مع المستلم أولاً قبل تأكيد التحويل.', '*2 + [Target Extension]', '*2 + [رقم التحويلة]', 'incall', 0, 1, 2, 'featurecode', 'core', 'atxfer', NULL),
  ('incall_recording', 'incall', '*1', '*1', 'One-Touch Call Recording', 'تسجيل المكالمة الحالية (One-Touch)', 'Toggles on-demand live audio recording for the active conversation.', 'بدء أو إيقاف تسجيل المكالمة الجارية يدوياً أثناء التحدث.', '*1', '*1', 'incall', 0, 1, 3, 'featurecode', 'core', 'automon', NULL),
  ('incall_disconnect', 'incall', '**', '**', 'Keypad Call Disconnect', 'إنهاء وفصل المكالمة عبر اللوحة', 'Immediately terminates the current active call via phone DTMF.', 'إنهاء المكالمة الحالية فوراً من لوحة المفاتيح دون لمس زر السماعة.', '**', '**', 'incall', 0, 1, 4, 'featurecode', 'core', 'disconnect', NULL),
  ('incall_campon_busy', 'incall', '6', '6', 'Camp-On Callback (When Busy)', 'حجز التحويلة المشغولة (Camp-On)', 'While hearing busy tone on an internal extension, press 6 to auto-callback when free.', 'عند سماع نغمة المشغول، اضغط 6 لحجز التحويلة والاتصال بك تلقائياً عند فراغها.', 'Press 6 during busy tone', 'اضغط 6 أثناء نغمة المشغول', 'busy', 0, 1, 5, 'dialplan_campon_busy', NULL, NULL, NULL),
  ('campon_activate', 'campon', '*82', '*82', 'Camp-On Activate (Post-Hangup)', 'طلب معاودة الاتصال التلقائي (*82)', 'Dial after hanging up on a busy extension to schedule automatic callback.', 'اطلب *82 بعد إغلاق الخط مع تحويلة مشغولة لحجز معاودة الاتصال التلقائي.', '*82', '*82', 'precall', 1, 1, 6, 'dialplan_campon_act', NULL, NULL, NULL),
  ('campon_cancel', 'campon', '*83', '*83', 'Camp-On Cancel', 'إلغاء حجز معاودة الاتصال (*83)', 'Cancels any pending automatic callbacks queued for your extension.', 'إلغاء كافة طلبات معاودة الاتصال التلقائي المحجوزة لتحويلتك.', '*83', '*83', 'precall', 1, 1, 7, 'dialplan_campon_cancel', NULL, NULL, NULL),
  ('campon_pickup_group', 'campon', '*', '*', 'Group Call Pickup (*)', 'التقاط مكالمة المجموعة (*)', 'Answers any incoming call currently ringing in your department/pickup group.', 'الرد على أي مكالمة ترن حالياً داخل قسمك أو مجموعة الرنين الخاصة بك.', '*', '*', 'precall', 1, 1, 8, 'featurecode', 'core', 'pickupexten', NULL),
  ('campon_pickup_directed', 'campon', '*[Ext]', '*[Ext]', 'Directed Call Pickup', 'سحب مكالمة تحويلة محددة (* + الرقم)', 'Intercepts a call ringing on a specific extension. Use *<ext> or **<ext>; the legacy *1<ext> / *8<ext> aliases also work (*107 and *1107 both pick up 107).', 'سحب مكالمة ترن على تحويلة محددة والرد عليها من جهازك. استخدم *<الرقم> أو **<الرقم>، كما تعمل الأكواد القديمة *1<الرقم> و *8<الرقم> (كل من *107 و *1107 يسحب التحويلة 107).', '*107 / **107 / *1107', '*107 / **107 / *1107', 'precall', 0, 1, 9, 'featurecode', 'core', 'pickup', NULL),
  ('spy_listen', 'spy', '222[Ext]', '222[Ext]', 'Spy: Listen-Only Mode', 'تنصت صامت (استماع فقط)', 'Silently listens to an active call on target extension without either party hearing.', 'الاستماع لمكالمة الموظف الجارية بسرية تامة دون أن يعلم أي طرف بوجودك.', '222102', '222102', 'precall', 0, 1, 10, 'dialplan_spy', NULL, 'listen', NULL),
  ('spy_whisper', 'spy', '223[Ext]', '223[Ext]', 'Whisper: Coaching Mode', 'تدريب وتوجيه الموظف (همس)', 'Speaks only into agent\'s headset for live guidance without client hearing.', 'التحدث مع الموظف فقط لتوجيهه وتدريبه دون أن يسمع العميل صوتك.', '223102', '223102', 'precall', 0, 1, 11, 'dialplan_spy', NULL, 'whisper', NULL),
  ('spy_barge', 'spy', '224[Ext]', '224[Ext]', 'Barge: Conference In', 'اقتحام المكالمة (مكالمة ثلاثية)', 'Barges into active conversation as a 3rd party where all participants can speak.', 'الدخول في المكالمة كمشارك ثالث يتحدث مع الطرفين ويسمعه الجميع.', '224102', '224102', 'precall', 0, 1, 12, 'dialplan_spy', NULL, 'barge', NULL),
  ('spy_hijack', 'spy', '225[Ext]', '225[Ext]', 'Instant Call Hijack', 'سحب وفصل المكالمة (Hijack)', 'Immediately disconnects the agent and redirects the customer leg to your phone.', 'فصل الموظف فوراً وتحويل مكالمة العميل إلى هاتفك لمتابعتها بنفسك.', '225102', '225102', 'precall', 0, 1, 13, 'dialplan_spy', NULL, 'hijack', NULL),
  ('spy_chanspy_menu', 'spy', '555', '555', 'ChanSpy Interactive Menu', 'قائمة تصفح المكالمات النشطة', 'Interactive Asterisk menu to cycle through all live channels (press * to skip).', 'الدخول لقائمة استعراض جميع القنوات النشطة والتنقل بينها بالزر *.', '555', '555', 'precall', 1, 1, 14, 'featurecode', 'core', 'chanspy', NULL),
  ('intercom_direct', 'intercom', '*80[Ext]', '*80[Ext]', 'Direct 1-to-1 Intercom', 'نداء داخلي فوري (1 إلى 1)', 'Auto-answers destination extension on speakerphone for instant two-way voice.', 'فتح مكبر صوت هاتف الزميل فوراً والتحدث معه مباشرة دون انتظار رنين.', '*80102', '*80102', 'precall', 0, 1, 15, 'featurecode', 'paging', 'intercom-prefix', NULL),
  ('intercom_mass', 'intercom', '*800 / 800', '*800 / 800', 'Mass Intercom / Paging', 'إذاعة صوتية جماعية (Paging)', 'Broadcasts audio announcement across all available deskphone speakerphones.', 'بث نداء صوتي جماعي عبر مكبرات صوت كافة الهواتف المتاحة في الشركة.', '*800', '*800', 'precall', 1, 1, 16, 'dialplan_paging', NULL, NULL, NULL),
  ('parking_lot', 'parking', '70', '70', 'Park Call (Lot 70)', 'تعليق المكالمة في الموقف (70)', 'Transfer call to 70 to park it; system announces assigned parking slot (71-78).', 'تحويل المكالمة إلى 70 لتعليقها؛ يعلن النظام صوتياً رقم الموقف (71-78).', 'Transfer to 70', 'تحويل المكالمة إلى 70', 'precall', 1, 1, 17, 'parking_lot', NULL, NULL, NULL),
  ('parking_retrieve', 'parking', '71 – 78', '71 – 78', 'Retrieve Parked Call', 'استرجاع المكالمة المعلقة (71-78)', 'Dial announced slot number (71 through 78) from any phone to resume the call.', 'طلب رقم الموقف المعلن (من 71 حتى 78) من أي هاتف لاستئناف المكالمة.', '71, 72, 73...', '71, 72, 73...', 'precall', 0, 1, 18, 'parking_retrieve', NULL, NULL, NULL),
  ('cf_all_on', 'forward', '*72', '*72', 'Call Forward All - Activate', 'تحويل كافة المكالمات - تفعيل', 'Unconditionally forwards all incoming calls to another internal or external number.', 'تحويل كافة المكالمات الواردة دائماً إلى رقم داخلي أو رقم خارجي.', '*72 + [Destination]', '*72 + [الرقم المراد التحويل إليه]', 'precall', 0, 1, 19, 'featurecode', 'callforward', 'cfon', NULL),
  ('cf_all_off', 'forward', '*73', '*73', 'Call Forward All - Deactivate', 'إلغاء تحويل كافة المكالمات (*73)', 'Cancels unconditional call forwarding and resumes normal ringing.', 'إلغاء التحويل الدائم وإعادة استقبال المكالمات على جهازك.', '*73', '*73', 'precall', 1, 1, 20, 'featurecode', 'callforward', 'cfoff', NULL),
  ('cf_toggle', 'forward', '*740', '*740', 'Call Forward Toggle', 'تبديل حالة التحويل (Toggle)', 'One-touch toggle for preconfigured call forward destination.', 'تشغيل أو إيقاف التحويل المسبق بضغطة زر واحدة.', '*740', '*740', 'precall', 1, 1, 21, 'featurecode', 'callforward', 'cf_toggle', NULL),
  ('cf_busy', 'forward', '*90 / *91', '*90 / *91', 'Call Forward Busy (On / Off)', 'تحويل عند الانشغال (تشغيل/إلغاء)', 'Forwards incoming calls only when line is engaged on another call.', 'تحويل المكالمات الواردة فقط إذا كان خطك مشغولاً بمكالمة أخرى.', '*90 + [Number] / *91', '*90 + [الرقم] / *91', 'precall', 0, 1, 22, 'featurecode_pair', 'callforward', 'cfbon', 'cfboff'),
  ('cf_noanswer', 'forward', '*52 / *53', '*52 / *53', 'Call Forward No Answer (On / Off)', 'تحويل عند عدم الرد (تشغيل/إلغاء)', 'Forwards calls when not answered within the configured ring duration.', 'تحويل المكالمة بعد انتهاء مدة الرنين المحددة دون رد.', '*52 + [Number] / *53', '*52 + [الرقم] / *53', 'precall', 0, 1, 23, 'featurecode_pair', 'callforward', 'cfuon', 'cfuoff'),
  ('dnd_on_off', 'forward', '*78 / *79', '*78 / *79', 'Do Not Disturb (DND On / Off)', 'وضع عدم الإزعاج (تشغيل/إلغاء)', 'Blocks all incoming calls and directs callers to busy signal or voicemail.', 'رفض كافة المكالمات الواردة تلقائياً وتحويلها للمشغول أو البريد.', '*78 / *79', '*78 / *79', 'precall', 1, 1, 24, 'featurecode_pair', 'donotdisturb', 'dnd_on', 'dnd_off'),
  ('dnd_toggle', 'forward', '*76', '*76', 'DND Toggle', 'تبديل وضع عدم الإزعاج (*76)', 'One-touch toggle for Do Not Disturb availability state.', 'تبديل وضع عدم الإزعاج (تشغيل / إيقاف) بالتناوب.', '*76', '*76', 'precall', 1, 1, 25, 'featurecode', 'donotdisturb', 'dnd_toggle', NULL),
  ('cw_on_off', 'forward', '*70 / *71', '*70 / *71', 'Call Waiting (On / Off)', 'انتظار المكالمات (تفعيل/إلغاء)', 'Enables or disables receiving a second incoming call while talking.', 'السماح باستقبال مكالمة ثانية أثناء التحدث في مكالمة أولى.', '*70 / *71', '*70 / *71', 'precall', 1, 1, 26, 'featurecode_pair', 'callwaiting', 'cwon', 'cwoff'),
  ('queue_agent_toggle', 'forward', '*45', '*45', 'Queue Agent Login / Logout', 'تسجيل دخول/خروج من الطابور (*45)', 'Toggles customer care queue dynamic agent membership.', 'تسجيل دخول أو خروج الموظف من طابور خدمة العملاء.', '*45', '*45', 'precall', 1, 1, 27, 'featurecode', 'queues', 'que_toggle', NULL),
  ('queue_agent_pause', 'forward', '*46', '*46', 'Queue Agent Pause / Resume', 'استراحة مؤقتة في الطابور (*46)', 'Puts agent on temporary break pause without unregistering from queue.', 'أخذ استراحة مؤقتة داخل الطابور دون تسجيل خروج كامل.', '*46', '*46', 'precall', 1, 1, 28, 'featurecode', 'queues', 'que_pause_toggle', NULL),
  ('diag_echo_test', 'diagnostics', '*43', '*43', 'Audio Echo & Latency Test', 'اختبار صدى الصوت وزمن الاستجابة (*43)', 'Echoes back spoken voice in real-time to assess network latency and audio fidelity.', 'إعادة سماع صوتك فوراً لفحص زمن استجابة الشبكة وجودة الصوت.', '*43', '*43', 'precall', 1, 1, 29, 'featurecode', 'infoservices', 'echotest', NULL),
  ('diag_rnnoise_vad', 'diagnostics', '*88', '*88', 'AI RNNoise + VAD Gate Echo Test', 'فحص عزل الضوضاء الذكي مع كتم الصمت (*88)', 'Live test of neural noise suppression with VAD gate (total silence on breath/pauses).', 'اختبار عزل الضوضاء بالذكاء الاصطناعي مع كتم تام أثناء الوقفات.', '*88', '*88', 'precall', 1, 1, 30, 'dialplan_rnnoise', NULL, 'vad', NULL),
  ('diag_rnnoise_cont', 'diagnostics', '*86', '*86', 'AI RNNoise Continuous Echo Test', 'فحص عزل الضوضاء المستمر (*86)', 'Live test of continuous neural noise cancellation without hard silence gate.', 'اختبار فلترة التشويش والضوضاء العصبية المستمرة دون كتم تام.', '*86', '*86', 'precall', 1, 1, 31, 'dialplan_rnnoise', NULL, 'cont', NULL),
  ('diag_rnnoise_raw', 'diagnostics', '*89', '*89', 'Raw Audio Baseline Test', 'اختبار الصوت الخام للمقارنة (*89)', 'Raw unfiltered microphone stream to benchmark noise cancellation performance.', 'سماع الصوت الطبيعي بدون فلترة لمقارنة فاعلية الذكاء الاصطناعي.', '*89', '*89', 'precall', 1, 1, 32, 'dialplan_rnnoise', NULL, 'raw', NULL),
  ('diag_my_voicemail', 'diagnostics', '*97', '*97', 'My Voicemail', 'صندوق البريد الصوتي الشخصي (*97)', 'Direct access to your extension\'s voicemail inbox.', 'الدخول إلى صندوق البريد الصوتي الخاص بتحويلتك لسماع الرسائل.', '*97', '*97', 'precall', 1, 1, 33, 'featurecode', 'voicemail', 'myvoicemail', NULL),
  ('diag_open_voicemail', 'diagnostics', '*98', '*98', 'Open Voicemail (Any Mailbox)', 'البريد الصوتي المفتوح (أي صندوق)', 'Passcode-free access to any mailbox when open voicemail is enabled: *98 asks for a mailbox, *98<ext> opens it directly.', 'الوصول إلى أي صندوق بريد صوتي بدون رمز عند تفعيل الوضع المفتوح: اطلب *98 لاختيار الصندوق أو *98<الرقم> لفتحه مباشرة.', '*98 / *98107', '*98 / *98107', 'precall', 1, 1, 34, 'featurecode', 'voicemail', 'dialvoicemail', NULL),
  ('diag_blacklist', 'diagnostics', '*30 / *32', '*30 / *32', 'Blacklist Caller (*30 / *32)', 'إضافة رقم للقائمة السوداء (*30 / *32)', 'Blocks nuisance numbers from calling your PBX (*32 blocks the last caller immediately).', 'حظر الأرقام المزعجة من الاتصال بالمقسم (*32 لحظر آخر متصل فوراً).', '*30 / *32', '*30 / *32', 'precall', 1, 1, 35, 'featurecode_pair', 'blacklist', 'blacklist_add', 'blacklist_last'),
  ('diag_speak_exten', 'diagnostics', '*65', '*65', 'Speak Extension Number', 'نطق رقم التحويلة (*65)', 'Speaks out the registered internal extension number of this phone.', 'ينطق النظام صوتياً رقم تحويلتك المسجلة للتأكد من هويتها.', '*65', '*65', 'precall', 1, 1, 36, 'featurecode', 'infoservices', 'speakextennum', NULL),
  ('diag_speaking_clock', 'diagnostics', '*60', '*60', 'Speaking Server Clock', 'ساعة النظام الرسمية (*60)', 'Speaks current official server date and time.', 'سماع التوقيت الرسمي المسجل على سيرفر المقسم صوتياً.', '*60', '*60', 'precall', 1, 1, 37, 'featurecode', 'infoservices', 'speakingclock', NULL)
ON DUPLICATE KEY UPDATE
  default_code = VALUES(default_code),
  name_en = VALUES(name_en),
  name_ar = VALUES(name_ar),
  desc_en = VALUES(desc_en),
  desc_ar = VALUES(desc_ar),
  timing = VALUES(timing),
  dial = VALUES(dial),
  sort_order = VALUES(sort_order),
  backend_type = VALUES(backend_type),
  backend_module = VALUES(backend_module),
  backend_feature = VALUES(backend_feature),
  backend_feature_secondary = VALUES(backend_feature_secondary);

-- Directed pickup now documents the working *<ext> / **<ext> forms and the
-- legacy *1<ext> / *8<ext> aliases. Refresh the example only while it still
-- matches the old factory value, so operator edits are preserved.
UPDATE `sokrat_call_codes`
   SET `example_en` = '*107 / **107 / *1107',
       `example_ar` = '*107 / **107 / *1107'
 WHERE `id` = 'campon_pickup_directed'
   AND `example_en` = '*102 / **102'
   AND `example_ar` = '*102 / **102';

-- The RNNoise continuous echo test moved from *87 (Issabel owns *87 as its
-- conference-status feature code) to *86, which is free.
UPDATE `sokrat_call_codes`
   SET `code` = '*86', `default_code` = '*86',
       `example_en` = '*86', `example_ar` = '*86',
       `name_ar` = 'فحص عزل الضوضاء المستمر (*86)'
 WHERE `id` = 'diag_rnnoise_cont' AND `code` = '*87';

-- Sokrat Laya GSM Maintenance Agent: Real-time Dongle Health Status
CREATE TABLE IF NOT EXISTS `laya_dongle_health` (
  `dongle_name` VARCHAR(50) NOT NULL PRIMARY KEY,
  `health_score` TINYINT NOT NULL DEFAULT 100,
  `status` ENUM('healthy', 'degraded', 'healing', 'frozen', 'offline') NOT NULL DEFAULT 'healthy',
  `rssi` TINYINT DEFAULT NULL,
  `carrier_registered` TINYINT(1) DEFAULT 1,
  `provider_name` VARCHAR(100) DEFAULT NULL,
  `model` VARCHAR(50) DEFAULT NULL,
  `firmware` VARCHAR(50) DEFAULT NULL,
  `imei` VARCHAR(30) DEFAULT NULL,
  `imsi` VARCHAR(30) DEFAULT NULL,
  `phone_number` VARCHAR(30) DEFAULT NULL,
  `active_channel` VARCHAR(100) DEFAULT NULL,
  `stuck_state_duration` INT DEFAULT 0,
  `healing_level` TINYINT DEFAULT 0,
  `last_heal_action` VARCHAR(100) DEFAULT NULL,
  `last_heal_at` DATETIME DEFAULT NULL,
  `consecutive_errors` INT DEFAULT 0,
  `last_check_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  INDEX `idx_laya_status` (`status`),
  INDEX `idx_laya_score` (`health_score`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Sokrat Laya GSM Maintenance Agent: Audit Trail of Autonomous Interventions
CREATE TABLE IF NOT EXISTS `laya_maintenance_events` (
  `id` BIGINT AUTO_INCREMENT PRIMARY KEY,
  `dongle_name` VARCHAR(50) NOT NULL,
  `trigger_reason` VARCHAR(150) NOT NULL,
  `recovery_level` TINYINT NOT NULL,
  `action_taken` VARCHAR(150) NOT NULL,
  `result` ENUM('success', 'failed', 'in_progress') NOT NULL DEFAULT 'in_progress',
  `details` TEXT DEFAULT NULL,
  `created_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  INDEX `idx_laya_dongle_time` (`dongle_name`, `created_at`),
  INDEX `idx_laya_result` (`result`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ---------------------------------------------------------------------------
-- Record every call by default.
-- The dialplan's [sub-record-check] gate reads the recording mode from these
-- tables; when it is empty ("dontcare") the call is silently never recorded.
-- Queues live in Issabel's `queues_config`, which may not exist yet on a
-- fresh install, so each statement is guarded and idempotent.
-- ---------------------------------------------------------------------------
SET @sokrat_sql := (
  SELECT IF(EXISTS(SELECT 1 FROM information_schema.TABLES
                    WHERE TABLE_SCHEMA = 'asterisk' AND TABLE_NAME = 'queues_config')
         AND EXISTS(SELECT 1 FROM information_schema.TABLES
                    WHERE TABLE_SCHEMA = 'asterisk' AND TABLE_NAME = 'queues_details'),
    'UPDATE `asterisk`.`queues_config` SET `monitor_type` = ''bgrnd'' WHERE `monitor_type` IS NULL OR `monitor_type` = ''''',
    'DO 0')
);
PREPARE sokrat_stmt FROM @sokrat_sql;
EXECUTE sokrat_stmt;
DEALLOCATE PREPARE sokrat_stmt;

-- Normalize queue maxwait: 0 means immediate timeout in Asterisk Queue, empty means unlimited
SET @sokrat_sql := (
  SELECT IF(EXISTS(SELECT 1 FROM information_schema.TABLES
                    WHERE TABLE_SCHEMA = 'asterisk' AND TABLE_NAME = 'queues_config'),
    'UPDATE `asterisk`.`queues_config` SET `maxwait` = '''' WHERE `maxwait` = ''0''',
    'DO 0')
);
PREPARE sokrat_stmt FROM @sokrat_sql;
EXECUTE sokrat_stmt;
DEALLOCATE PREPARE sokrat_stmt;

SET @sokrat_sql := (
  SELECT IF(EXISTS(SELECT 1 FROM information_schema.TABLES
                    WHERE TABLE_SCHEMA = 'asterisk' AND TABLE_NAME = 'queues_details'),
    'UPDATE `asterisk`.`queues_details` SET `data` = '''' WHERE `keyword` = ''maxwait'' AND `data` = ''0''',
    'DO 0')
);
PREPARE sokrat_stmt FROM @sokrat_sql;
EXECUTE sokrat_stmt;
DEALLOCATE PREPARE sokrat_stmt;

-- The queue recording gate is Issabel's `monitor-format` key in
-- queues_details: without it Issabel emits `Gosub(sub-record-check,s,1(q,<ext>,dontcare))`
-- and the queue is silently NEVER recorded. Add it to every queue that is
-- missing it so all queues record by default.
SET @sokrat_sql := (
  SELECT IF(EXISTS(SELECT 1 FROM information_schema.TABLES
                    WHERE TABLE_SCHEMA = 'asterisk' AND TABLE_NAME = 'queues_config')
         AND EXISTS(SELECT 1 FROM information_schema.TABLES
                    WHERE TABLE_SCHEMA = 'asterisk' AND TABLE_NAME = 'queues_details'),
    'INSERT INTO `asterisk`.`queues_details` (id, keyword, data, flags)
       SELECT q.extension, ''monitor-format'', ''wav'', 0
       FROM `asterisk`.`queues_config` q
       WHERE q.extension NOT IN (SELECT d.id FROM `asterisk`.`queues_details` d WHERE d.keyword = ''monitor-format'')',
    'DO 0')
);
PREPARE sokrat_stmt FROM @sokrat_sql;
EXECUTE sokrat_stmt;
DEALLOCATE PREPARE sokrat_stmt;

UPDATE `asterisk`.`ringgroups` SET `recording` = 'always'
  WHERE `recording` IS NULL OR `recording` = '' OR `recording` = 'dontcare';

UPDATE `asterisk`.`users` SET `recording` = 'out=always|in=always'
  WHERE `recording` IS NULL OR `recording` = '' OR `recording` = 'dontcare';

-- Inbound routes: call recording enabled by default ('force' in callrecording_module)
SET @sokrat_sql := (
  SELECT IF(EXISTS(SELECT 1 FROM information_schema.TABLES
                    WHERE TABLE_SCHEMA = 'asterisk' AND TABLE_NAME = 'incoming')
         AND EXISTS(SELECT 1 FROM information_schema.TABLES
                    WHERE TABLE_SCHEMA = 'asterisk' AND TABLE_NAME = 'callrecording_module'),
    'INSERT INTO `asterisk`.`callrecording_module` (`display`, `extension`, `cidnum`, `callrecording`)
       SELECT ''did'', i.`extension`, COALESCE(i.`cidnum`, ''''), ''force''
       FROM `asterisk`.`incoming` i
       LEFT JOIN `asterisk`.`callrecording_module` c
         ON c.`display` = ''did'' AND c.`extension` = i.`extension` AND c.`cidnum` = COALESCE(i.`cidnum`, '''')
       WHERE c.`extension` IS NULL',
    'DO 0')
);
PREPARE sokrat_stmt FROM @sokrat_sql;
EXECUTE sokrat_stmt;
DEALLOCATE PREPARE sokrat_stmt;

SET @sokrat_sql := (
  SELECT IF(EXISTS(SELECT 1 FROM information_schema.TABLES
                    WHERE TABLE_SCHEMA = 'asterisk' AND TABLE_NAME = 'callrecording_module'),
    'UPDATE `asterisk`.`callrecording_module` SET `callrecording` = ''force''
       WHERE `display` = ''did'' AND (`callrecording` IS NULL OR `callrecording` = '''' OR `callrecording` = ''dontcare'')',
    'DO 0')
);
PREPARE sokrat_stmt FROM @sokrat_sql;
EXECUTE sokrat_stmt;
DEALLOCATE PREPARE sokrat_stmt;

-- ---------------------------------------------------------------------------
-- Prevent infinite failover loops & call flooding on offline agents
-- ---------------------------------------------------------------------------
-- Break self-referential queue failover loops (dest pointing to itself)
SET @sokrat_sql := (
  SELECT IF(EXISTS(SELECT 1 FROM information_schema.TABLES
                    WHERE TABLE_SCHEMA = 'asterisk' AND TABLE_NAME = 'queues_config'),
    'UPDATE `asterisk`.`queues_config` SET `dest` = ''app-blackhole,hangup,1'' WHERE `dest` = CONCAT(''ext-queues,'', `extension`, '',1'') OR `dest` = CONCAT(''from-did-direct,'', `extension`, '',1'') OR `dest` IS NULL OR `dest` = ''''',
    'DO 0')
);
PREPARE sokrat_stmt FROM @sokrat_sql;
EXECUTE sokrat_stmt;
DEALLOCATE PREPARE sokrat_stmt;

SET @sokrat_sql := (
  SELECT IF(EXISTS(SELECT 1 FROM information_schema.TABLES
                    WHERE TABLE_SCHEMA = 'asterisk' AND TABLE_NAME = 'queues_config'),
    'UPDATE `asterisk`.`queues_config` SET `destcontinue` = ''app-blackhole,hangup,1'' WHERE `destcontinue` = CONCAT(''ext-queues,'', `extension`, '',1'') OR `destcontinue` = CONCAT(''from-did-direct,'', `extension`, '',1'')',
    'DO 0')
);
PREPARE sokrat_stmt FROM @sokrat_sql;
EXECUTE sokrat_stmt;
DEALLOCATE PREPARE sokrat_stmt;

SET @sokrat_sql := (
  SELECT IF(EXISTS(SELECT 1 FROM information_schema.TABLES
                    WHERE TABLE_SCHEMA = 'asterisk' AND TABLE_NAME = 'queues_details'),
    'UPDATE `asterisk`.`queues_details` SET `data` = ''app-blackhole,hangup,1'' WHERE `keyword` = ''goto'' AND (`data` = CONCAT(''ext-queues,'', `id`, '',1'') OR `data` = CONCAT(''from-did-direct,'', `id`, '',1''))',
    'DO 0')
);
PREPARE sokrat_stmt FROM @sokrat_sql;
EXECUTE sokrat_stmt;
DEALLOCATE PREPARE sokrat_stmt;

-- Fill missing ring group failover destinations. Self-referential destinations
-- are intentionally preserved: operators use them to re-ring the same group
-- after the first timeout.
SET @sokrat_sql := (
  SELECT IF(EXISTS(SELECT 1 FROM information_schema.TABLES
                    WHERE TABLE_SCHEMA = 'asterisk' AND TABLE_NAME = 'ringgroups'),
    'UPDATE `asterisk`.`ringgroups` SET `postdest` = ''app-blackhole,hangup,1'' WHERE `postdest` IS NULL OR `postdest` = ''''',
    'DO 0')
);
PREPARE sokrat_stmt FROM @sokrat_sql;
EXECUTE sokrat_stmt;
DEALLOCATE PREPARE sokrat_stmt;

-- Ring group member lists: FreePBX ships grplist as VARCHAR(255), which caps a
-- group at 64 three-digit or 51 four-digit extensions. Widen it once; the API
-- (lib/ring-group-members.js) enforces the same bound with a clear message
-- instead of letting MySQL strict mode fail the write.
SET @sokrat_sql := (
  SELECT IF(COALESCE((SELECT CHARACTER_MAXIMUM_LENGTH FROM information_schema.COLUMNS
                       WHERE TABLE_SCHEMA = 'asterisk' AND TABLE_NAME = 'ringgroups'
                         AND COLUMN_NAME = 'grplist'), 0) BETWEEN 1 AND 1023,
    'ALTER TABLE `asterisk`.`ringgroups` MODIFY `grplist` VARCHAR(1024) NOT NULL',
    'DO 0')
);
PREPARE sokrat_stmt FROM @sokrat_sql;
EXECUTE sokrat_stmt;
DEALLOCATE PREPARE sokrat_stmt;

-- Queue empty defaults: match Issabel/Asterisk defaults so a call is never
-- rejected just because an agent's device state looks unavailable. The old
-- "joinempty=no" made calls skip the queue entirely and never reach the phones.
SET @sokrat_sql := (
  SELECT IF(EXISTS(SELECT 1 FROM information_schema.TABLES
                    WHERE TABLE_SCHEMA = 'asterisk' AND TABLE_NAME = 'queues_details'),
    'UPDATE `asterisk`.`queues_details` SET `data` = ''no'' WHERE `keyword` = ''leavewhenempty'' AND `data` != ''no''',
    'DO 0')
);
PREPARE sokrat_stmt FROM @sokrat_sql;
EXECUTE sokrat_stmt;
DEALLOCATE PREPARE sokrat_stmt;

SET @sokrat_sql := (
  SELECT IF(EXISTS(SELECT 1 FROM information_schema.TABLES
                    WHERE TABLE_SCHEMA = 'asterisk' AND TABLE_NAME = 'queues_details'),
    'UPDATE `asterisk`.`queues_details` SET `data` = ''yes'' WHERE `keyword` = ''joinempty'' AND `data` != ''yes''',
    'DO 0')
);
PREPARE sokrat_stmt FROM @sokrat_sql;
EXECUTE sokrat_stmt;
DEALLOCATE PREPARE sokrat_stmt;

-- ---------------------------------------------------------------------------
-- Queue member integrity
-- ---------------------------------------------------------------------------
-- Role bookkeeping for the queue modal. Issabel has no place to remember whether
-- an agent was added as "static", "dynamic" or both, so editing a queue used to
-- collapse every agent to a single role. This table is Sokrat-owned and is never
-- referenced by the FreePBX config generator, so it cannot corrupt
-- queues_additional.conf.
CREATE TABLE IF NOT EXISTS `asterisk`.`sokrat_queue_agents` (
  `queue` VARCHAR(45) NOT NULL,
  `extension` VARCHAR(45) NOT NULL,
  `is_static` TINYINT(1) NOT NULL DEFAULT 0,
  `is_dynamic` TINYINT(1) NOT NULL DEFAULT 0,
  `penalty` INT NOT NULL DEFAULT 0,
  `updated_at` TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`queue`, `extension`),
  KEY `idx_queue` (`queue`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
-- Older dashboards wrote non-FreePBX keywords into queues_details. `dynmembers`
-- belongs in the AstDB QPENALTY family, while `goto` and `maxwait` belong in
-- queues_config. Their multi-line values corrupted queues_additional.conf
-- ("No '=' (equal sign)") and made Asterisk log unknown keywords on reload.
SET @sokrat_sql := (
  SELECT IF(EXISTS(SELECT 1 FROM information_schema.TABLES
                    WHERE TABLE_SCHEMA = 'asterisk' AND TABLE_NAME = 'queues_details'),
    'DELETE FROM `asterisk`.`queues_details` WHERE `keyword` IN (''dynmembers'', ''goto'', ''maxwait'')',
    'DO 0')
);
PREPARE sokrat_stmt FROM @sokrat_sql;
EXECUTE sokrat_stmt;
DEALLOCATE PREPARE sokrat_stmt;

-- Phantom members produced by reading a penalty ("110,0") as an extension
-- ("Local/0@from-queue/n") never ring and keep the queue looking staffed.
SET @sokrat_sql := (
  SELECT IF(EXISTS(SELECT 1 FROM information_schema.TABLES
                    WHERE TABLE_SCHEMA = 'asterisk' AND TABLE_NAME = 'queues_details'),
    'DELETE FROM `asterisk`.`queues_details` WHERE `keyword` = ''member'' AND (data NOT REGEXP ''^[A-Za-z]+/[0-9]+@'' OR data REGEXP ''^[A-Za-z]+/0+@'')',
    'DO 0')
);
PREPARE sokrat_stmt FROM @sokrat_sql;
EXECUTE sokrat_stmt;
DEALLOCATE PREPARE sokrat_stmt;

-- ---------------------------------------------------------------------------
-- Indexes for the dashboard/CDR hot paths (idempotent)
-- ---------------------------------------------------------------------------
SET @sokrat_sql := (
  SELECT IF(EXISTS(SELECT 1 FROM information_schema.STATISTICS
                    WHERE TABLE_SCHEMA = 'asteriskcdrdb' AND TABLE_NAME = 'cdr'
                      AND INDEX_NAME = 'idx_calldate_disp'),
    'DO 0',
    'ALTER TABLE `asteriskcdrdb`.`cdr` ADD INDEX `idx_calldate_disp` (`calldate`, `disposition`)')
);
PREPARE sokrat_stmt FROM @sokrat_sql;
EXECUTE sokrat_stmt;
DEALLOCATE PREPARE sokrat_stmt;

SET @sokrat_sql := (
  SELECT IF(EXISTS(SELECT 1 FROM information_schema.STATISTICS
                    WHERE TABLE_SCHEMA = 'asterisk' AND TABLE_NAME = 'queues_details'
                      AND INDEX_NAME = 'idx_keyword'),
    'DO 0',
    'ALTER TABLE `asterisk`.`queues_details` ADD INDEX `idx_keyword` (`keyword`)')
);
PREPARE sokrat_stmt FROM @sokrat_sql;
EXECUTE sokrat_stmt;
DEALLOCATE PREPARE sokrat_stmt;

SET @sokrat_sql := (
  SELECT IF(EXISTS(SELECT 1 FROM information_schema.STATISTICS
                    WHERE TABLE_SCHEMA = 'asterisk' AND TABLE_NAME = 'users'
                      AND INDEX_NAME = 'idx_voicemail'),
    'DO 0',
    'ALTER TABLE `asterisk`.`users` ADD INDEX `idx_voicemail` (`voicemail`)')
);
PREPARE sokrat_stmt FROM @sokrat_sql;
EXECUTE sokrat_stmt;
DEALLOCATE PREPARE sokrat_stmt;

-- ---------------------------------------------------------------------------
-- Sokrat Cloud Tenants / public click-to-call
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS `sokrat_tenants` (
  `id` INT UNSIGNED NOT NULL AUTO_INCREMENT,
  `public_id` VARCHAR(24) NOT NULL,
  `name` VARCHAR(120) NOT NULL,
  `status` ENUM('active','suspended','deleted') NOT NULL DEFAULT 'active',
  `ring_group` VARCHAR(20) NOT NULL,
  `timezone` VARCHAR(64) NOT NULL DEFAULT 'Africa/Cairo',
  `max_concurrency` SMALLINT UNSIGNED NOT NULL DEFAULT 5,
  `max_call_seconds` INT UNSIGNED NOT NULL DEFAULT 1800,
  `recording_enabled` TINYINT(1) NOT NULL DEFAULT 1,
  `branding_json` TEXT DEFAULT NULL,
  `consent_text` VARCHAR(500) DEFAULT NULL,
  `created_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_sokrat_tenants_public_id` (`public_id`),
  UNIQUE KEY `uq_sokrat_tenants_ring_group` (`ring_group`),
  KEY `idx_sokrat_tenants_status` (`status`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS `sokrat_tenant_links` (
  `id` INT UNSIGNED NOT NULL AUTO_INCREMENT,
  `tenant_id` INT UNSIGNED NOT NULL,
  `slug` VARCHAR(32) NOT NULL,
  `label` VARCHAR(100) NOT NULL DEFAULT 'Website',
  `source` VARCHAR(100) DEFAULT NULL,
  `allowed_origins` TEXT DEFAULT NULL,
  `branding_json` TEXT DEFAULT NULL,
  `active` TINYINT(1) NOT NULL DEFAULT 1,
  `max_calls` INT UNSIGNED DEFAULT NULL,
  `expires_at` DATETIME DEFAULT NULL,
  `created_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_sokrat_tenant_links_slug` (`slug`),
  KEY `idx_sokrat_tenant_links_tenant` (`tenant_id`, `active`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS `sokrat_tenant_agents` (
  `id` INT UNSIGNED NOT NULL AUTO_INCREMENT,
  `tenant_id` INT UNSIGNED NOT NULL,
  `extension` VARCHAR(20) NOT NULL,
  `created_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_sokrat_tenant_agent` (`tenant_id`, `extension`),
  KEY `idx_sokrat_tenant_agent_ext` (`extension`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS `sokrat_guest_endpoints` (
  `id` INT UNSIGNED NOT NULL AUTO_INCREMENT,
  `tenant_id` INT UNSIGNED NOT NULL,
  `sip_username` VARCHAR(64) NOT NULL,
  `sip_secret_enc` TEXT NOT NULL,
  `status` ENUM('free','leased','disabled') NOT NULL DEFAULT 'free',
  `lease_session_id` VARCHAR(40) DEFAULT NULL,
  `lease_expires_at` DATETIME DEFAULT NULL,
  `last_used_at` DATETIME DEFAULT NULL,
  `created_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_sokrat_guest_sip_username` (`sip_username`),
  KEY `idx_sokrat_guest_tenant_status` (`tenant_id`, `status`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS `sokrat_web_sessions` (
  `id` CHAR(32) NOT NULL,
  `tenant_id` INT UNSIGNED NOT NULL,
  `link_id` INT UNSIGNED DEFAULT NULL,
  `endpoint_id` INT UNSIGNED DEFAULT NULL,
  `caller_id` VARCHAR(32) NOT NULL,
  `linkedid` VARCHAR(64) DEFAULT NULL,
  `status` ENUM('pending','registered','calling','answered','ended','failed','expired') NOT NULL DEFAULT 'pending',
  `ip_hash` CHAR(64) DEFAULT NULL,
  `origin` VARCHAR(255) DEFAULT NULL,
  `source` VARCHAR(100) DEFAULT NULL,
  `user_agent` VARCHAR(255) DEFAULT NULL,
  `started_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `expires_at` DATETIME NOT NULL,
  `connected_at` DATETIME DEFAULT NULL,
  `ended_at` DATETIME DEFAULT NULL,
  `duration_sec` INT UNSIGNED NOT NULL DEFAULT 0,
  `hangup_cause` VARCHAR(64) DEFAULT NULL,
  `recording_ref` VARCHAR(255) DEFAULT NULL,
  PRIMARY KEY (`id`),
  KEY `idx_sokrat_web_sessions_tenant` (`tenant_id`, `status`, `started_at`),
  KEY `idx_sokrat_web_sessions_link` (`link_id`),
  KEY `idx_sokrat_web_sessions_linkedid` (`linkedid`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- ---------------------------------------------------------------------------
-- Sokrat built-in supervisor softphone (WebRTC line pool)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS `sokrat_supervisor_endpoints` (
  `id` INT UNSIGNED NOT NULL AUTO_INCREMENT,
  `sip_username` VARCHAR(64) NOT NULL,
  `sip_secret_enc` TEXT NOT NULL,
  `status` ENUM('free','leased') NOT NULL DEFAULT 'free',
  `lease_id` CHAR(32) DEFAULT NULL,
  `lease_user` VARCHAR(100) DEFAULT NULL,
  `mode` VARCHAR(16) DEFAULT NULL,
  `target_extension` VARCHAR(20) DEFAULT NULL,
  `lease_expires_at` DATETIME DEFAULT NULL,
  `last_used_at` DATETIME DEFAULT NULL,
  `created_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_sokrat_supervisor_sip_username` (`sip_username`),
  UNIQUE KEY `uq_sokrat_supervisor_lease` (`lease_id`),
  UNIQUE KEY `uq_sokrat_supervisor_user` (`lease_user`),
  KEY `idx_sokrat_supervisor_status` (`status`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- ---------------------------------------------------------------------------
-- Dashboard user -> Cloud Tenant binding (existing installations)
-- ---------------------------------------------------------------------------
SET @sokrat_sql := (
  SELECT IF(EXISTS(SELECT 1 FROM information_schema.COLUMNS
                    WHERE TABLE_SCHEMA = 'asterisk' AND TABLE_NAME = 'dashboard_users'
                      AND COLUMN_NAME = 'tenant_id'),
    'DO 0',
    'ALTER TABLE `asterisk`.`dashboard_users` ADD `tenant_id` INT UNSIGNED DEFAULT NULL')
);
PREPARE sokrat_stmt FROM @sokrat_sql;
EXECUTE sokrat_stmt;
DEALLOCATE PREPARE sokrat_stmt;

SET @sokrat_sql := (
  SELECT IF(EXISTS(SELECT 1 FROM information_schema.STATISTICS
                    WHERE TABLE_SCHEMA = 'asterisk' AND TABLE_NAME = 'dashboard_users'
                      AND INDEX_NAME = 'idx_dash_users_tenant'),
    'DO 0',
    'ALTER TABLE `asterisk`.`dashboard_users` ADD INDEX `idx_dash_users_tenant` (`tenant_id`)')
);
PREPARE sokrat_stmt FROM @sokrat_sql;
EXECUTE sokrat_stmt;
DEALLOCATE PREPARE sokrat_stmt;

-- ---------------------------------------------------------------------------
-- Business customers + per-tenant custom field definitions
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS `asterisk`.`sokrat_customer_fields` (
  `id` INT UNSIGNED NOT NULL AUTO_INCREMENT,
  `tenant_id` INT UNSIGNED NOT NULL,
  `field_key` VARCHAR(50) NOT NULL,
  `label_en` VARCHAR(100) NOT NULL,
  `label_ar` VARCHAR(100) DEFAULT NULL,
  `field_type` ENUM('text','textarea','number','date','select','checkbox') NOT NULL DEFAULT 'text',
  `options_json` TEXT DEFAULT NULL,
  `required` TINYINT(1) NOT NULL DEFAULT 0,
  `sort_order` SMALLINT NOT NULL DEFAULT 0,
  `active` TINYINT(1) NOT NULL DEFAULT 1,
  `created_by` INT UNSIGNED DEFAULT NULL,
  `created_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_sokrat_customer_field` (`tenant_id`, `field_key`),
  KEY `idx_sokrat_customer_fields` (`tenant_id`, `active`, `sort_order`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS `asterisk`.`sokrat_customers` (
  `id` BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  `tenant_id` INT UNSIGNED NOT NULL,
  `owner_user_id` INT UNSIGNED NOT NULL,
  `name` VARCHAR(160) NOT NULL,
  `phone` VARCHAR(40) DEFAULT NULL,
  `email` VARCHAR(255) DEFAULT NULL,
  `data_json` JSON DEFAULT NULL,
  `source` VARCHAR(40) NOT NULL DEFAULT 'manual',
  `last_session_id` CHAR(32) DEFAULT NULL,
  `created_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  `deleted_at` DATETIME DEFAULT NULL,
  PRIMARY KEY (`id`),
  KEY `idx_sokrat_customers_scope` (`tenant_id`, `owner_user_id`, `updated_at`),
  KEY `idx_sokrat_customers_phone` (`tenant_id`, `phone`),
  KEY `idx_sokrat_customers_email` (`tenant_id`, `email`),
  KEY `idx_sokrat_customers_session` (`last_session_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
