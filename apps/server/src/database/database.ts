import { SQL } from "bun";
import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";

export function sqliteFilename(databaseUrl: string): string | undefined {
	if (databaseUrl === ":memory:" || databaseUrl.endsWith(":memory:")) {
		return undefined;
	}

	if (!/^(?:sqlite|file):/u.test(databaseUrl)) {
		return undefined;
	}

	return databaseUrl.replace(/^(?:sqlite|file):(?:\/\/)?/u, "").split("?", 1)[0];
}

export async function createDatabase(databaseUrl: string): Promise<SQL> {
	const filename = sqliteFilename(databaseUrl);

	if (filename) {
		await mkdir(dirname(filename), { recursive: true });
	}

	const database = new SQL(databaseUrl);
	await database.connect();

	if (filename || databaseUrl.endsWith(":memory:")) {
		const begin = database.begin.bind(database) as (...parameters: unknown[]) => Promise<unknown>;
		(database as unknown as { begin: (...parameters: unknown[]) => Promise<unknown> }).begin = async (...parameters: unknown[]) =>
			typeof parameters[0] === "function" ? await begin("IMMEDIATE", parameters[0]) : await begin(...parameters);
		await database.unsafe("PRAGMA journal_mode = WAL");
		await database.unsafe("PRAGMA synchronous = NORMAL");
		await database.unsafe("PRAGMA busy_timeout = 10000");
		await database.unsafe("PRAGMA foreign_keys = ON");
	}

	return database;
}

async function createBaselineSchema(database: SQL): Promise<void> {
	await database`
    CREATE TABLE IF NOT EXISTS rabbitmail_accounts (
      id VARCHAR(64) PRIMARY KEY,
      email VARCHAR(320) NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      vault_registration TEXT NOT NULL,
      created_at VARCHAR(32) NOT NULL,
      updated_at VARCHAR(32) NOT NULL
    )
  `;

	await database`
    CREATE TABLE IF NOT EXISTS rabbitmail_sessions (
      token_hash VARCHAR(64) PRIMARY KEY,
      account_id VARCHAR(64) NOT NULL,
      expires_at VARCHAR(32) NOT NULL,
      created_at VARCHAR(32) NOT NULL,
      FOREIGN KEY (account_id) REFERENCES rabbitmail_accounts(id) ON DELETE CASCADE
    )
  `;

	await database`
    CREATE TABLE IF NOT EXISTS rabbitmail_account_quota_state (
      account_id VARCHAR(64) PRIMARY KEY,
      revision BIGINT NOT NULL,
      FOREIGN KEY (account_id) REFERENCES rabbitmail_accounts(id) ON DELETE CASCADE
    )
  `;

	await database`
    CREATE TABLE IF NOT EXISTS rabbitmail_account_status (
      account_id VARCHAR(64) PRIMARY KEY,
      enabled INTEGER NOT NULL,
      updated_by VARCHAR(64),
      updated_at VARCHAR(32) NOT NULL,
      FOREIGN KEY (account_id) REFERENCES rabbitmail_accounts(id) ON DELETE CASCADE,
      FOREIGN KEY (updated_by) REFERENCES rabbitmail_accounts(id) ON DELETE SET NULL
    )
  `;

	await database`
    INSERT INTO rabbitmail_account_status (account_id, enabled, updated_by, updated_at)
    SELECT source_account.id, 1, NULL, source_account.updated_at
    FROM rabbitmail_accounts AS source_account
    WHERE NOT EXISTS (
      SELECT 1
      FROM rabbitmail_account_status status
      WHERE status.account_id = source_account.id
    )
  `;

	await database`
    INSERT INTO rabbitmail_account_quota_state (account_id, revision)
    SELECT source_account.id, 0
    FROM rabbitmail_accounts AS source_account
    WHERE NOT EXISTS (
      SELECT 1
      FROM rabbitmail_account_quota_state state
      WHERE state.account_id = source_account.id
    )
  `;

	await database`
    CREATE TABLE IF NOT EXISTS rabbitmail_vault_objects (
      owner_id VARCHAR(64) NOT NULL,
      record_id VARCHAR(64) NOT NULL,
      object_id VARCHAR(512) NOT NULL,
      mail_account_id VARCHAR(512) NOT NULL,
      purpose VARCHAR(32) NOT NULL,
      key_id VARCHAR(512) NOT NULL,
      plaintext_size BIGINT NOT NULL,
      created_at VARCHAR(32) NOT NULL,
      updated_at VARCHAR(32) NOT NULL,
      PRIMARY KEY (owner_id, record_id),
      FOREIGN KEY (owner_id) REFERENCES rabbitmail_accounts(id) ON DELETE CASCADE
    )
  `;

	await database`
    CREATE TABLE IF NOT EXISTS rabbitmail_mail_accounts (
      id VARCHAR(64) PRIMARY KEY,
      owner_id VARCHAR(64) NOT NULL,
      label VARCHAR(100) NOT NULL,
      email VARCHAR(320) NOT NULL,
      display_name VARCHAR(200) NOT NULL,
      imap_host VARCHAR(253) NOT NULL,
      imap_port INTEGER NOT NULL,
      imap_security VARCHAR(16) NOT NULL,
      imap_username VARCHAR(320) NOT NULL,
      smtp_host VARCHAR(253) NOT NULL,
      smtp_port INTEGER NOT NULL,
      smtp_security VARCHAR(16) NOT NULL,
      smtp_username VARCHAR(320) NOT NULL,
      encrypted_credentials TEXT NOT NULL,
      created_at VARCHAR(32) NOT NULL,
      updated_at VARCHAR(32) NOT NULL,
      FOREIGN KEY (owner_id) REFERENCES rabbitmail_accounts(id) ON DELETE CASCADE
    )
  `;

	await database`
    CREATE TABLE IF NOT EXISTS rabbitmail_mail_sync_state (
      owner_id VARCHAR(64) NOT NULL,
      mail_account_id VARCHAR(64) NOT NULL,
      mailbox VARCHAR(1024) NOT NULL,
      uid_validity VARCHAR(32) NOT NULL,
      last_uid BIGINT NOT NULL,
      updated_at VARCHAR(32) NOT NULL,
      PRIMARY KEY (owner_id, mail_account_id, mailbox),
      FOREIGN KEY (owner_id) REFERENCES rabbitmail_accounts(id) ON DELETE CASCADE,
      FOREIGN KEY (mail_account_id) REFERENCES rabbitmail_mail_accounts(id) ON DELETE CASCADE
    )
  `;

	await database`
    CREATE TABLE IF NOT EXISTS rabbitmail_administrators (
      id VARCHAR(64) PRIMARY KEY,
      email VARCHAR(320) NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      created_at VARCHAR(32) NOT NULL,
      updated_at VARCHAR(32) NOT NULL
    )
  `;

	await database`
    CREATE TABLE IF NOT EXISTS rabbitmail_administrator_sessions (
      token_hash VARCHAR(64) PRIMARY KEY,
      administrator_id VARCHAR(64) NOT NULL,
      expires_at VARCHAR(32) NOT NULL,
      created_at VARCHAR(32) NOT NULL,
      FOREIGN KEY (administrator_id) REFERENCES rabbitmail_administrators(id) ON DELETE CASCADE
    )
  `;

	await database`
    CREATE TABLE IF NOT EXISTS rabbitmail_server_settings (
      id VARCHAR(32) PRIMARY KEY,
      settings_json TEXT NOT NULL,
      updated_at VARCHAR(32) NOT NULL
    )
  `;

	await database`
    CREATE TABLE IF NOT EXISTS rabbitmail_domains (
      id VARCHAR(64) PRIMARY KEY,
      name VARCHAR(253) NOT NULL UNIQUE,
      verification_token VARCHAR(128) NOT NULL,
      verified_at VARCHAR(32),
      created_by VARCHAR(64) NOT NULL,
      created_at VARCHAR(32) NOT NULL,
      updated_at VARCHAR(32) NOT NULL,
      FOREIGN KEY (created_by) REFERENCES rabbitmail_administrators(id) ON DELETE CASCADE
    )
  `;

	await database`
    CREATE TABLE IF NOT EXISTS rabbitmail_domain_policies (
      domain_id VARCHAR(64) PRIMARY KEY,
      max_accounts INTEGER NOT NULL,
      storage_limit_bytes BIGINT NOT NULL,
      monthly_send_limit INTEGER NOT NULL,
      updated_at VARCHAR(32) NOT NULL,
      FOREIGN KEY (domain_id) REFERENCES rabbitmail_domains(id) ON DELETE CASCADE
    )
  `;

	await database`
    INSERT INTO rabbitmail_domain_policies (
      domain_id, max_accounts, storage_limit_bytes, monthly_send_limit, updated_at
    )
    SELECT source_domain.id, 5, 5368709120, 1000, source_domain.updated_at
    FROM rabbitmail_domains AS source_domain
    WHERE NOT EXISTS (
      SELECT 1
      FROM rabbitmail_domain_policies policy
      WHERE policy.domain_id = source_domain.id
    )
  `;

	await database`
    CREATE TABLE IF NOT EXISTS rabbitmail_domain_quota_state (
      domain_id VARCHAR(64) PRIMARY KEY,
      revision BIGINT NOT NULL,
      FOREIGN KEY (domain_id) REFERENCES rabbitmail_domains(id) ON DELETE CASCADE
    )
  `;

	await database`
    INSERT INTO rabbitmail_domain_quota_state (domain_id, revision)
    SELECT source_domain.id, 0
    FROM rabbitmail_domains AS source_domain
    WHERE NOT EXISTS (
      SELECT 1
      FROM rabbitmail_domain_quota_state state
      WHERE state.domain_id = source_domain.id
    )
  `;

	await database`
    CREATE TABLE IF NOT EXISTS rabbitmail_domain_accounts (
      domain_id VARCHAR(64) NOT NULL,
      account_id VARCHAR(64) NOT NULL UNIQUE,
      created_by VARCHAR(64),
      created_at VARCHAR(32) NOT NULL,
      PRIMARY KEY (domain_id, account_id),
      FOREIGN KEY (domain_id) REFERENCES rabbitmail_domains(id) ON DELETE CASCADE,
      FOREIGN KEY (account_id) REFERENCES rabbitmail_accounts(id) ON DELETE CASCADE,
      FOREIGN KEY (created_by) REFERENCES rabbitmail_accounts(id) ON DELETE SET NULL
    )
  `;

	await database`
    CREATE TABLE IF NOT EXISTS rabbitmail_domain_managers (
      domain_id VARCHAR(64) NOT NULL,
      account_id VARCHAR(64) NOT NULL,
      created_at VARCHAR(32) NOT NULL,
      PRIMARY KEY (domain_id, account_id),
      FOREIGN KEY (domain_id) REFERENCES rabbitmail_domains(id) ON DELETE CASCADE,
      FOREIGN KEY (account_id) REFERENCES rabbitmail_accounts(id) ON DELETE CASCADE
    )
  `;

	await database`
    CREATE TABLE IF NOT EXISTS rabbitmail_domain_license_keys (
      id VARCHAR(64) PRIMARY KEY,
      domain_id VARCHAR(64) NOT NULL,
      secret_hash VARCHAR(64) NOT NULL UNIQUE,
      label VARCHAR(100) NOT NULL,
      expires_at VARCHAR(32),
      redeemed_by VARCHAR(64),
      redeemed_at VARCHAR(32),
      revoked_at VARCHAR(32),
      created_by VARCHAR(64) NOT NULL,
      created_at VARCHAR(32) NOT NULL,
      FOREIGN KEY (domain_id) REFERENCES rabbitmail_domains(id) ON DELETE CASCADE,
      FOREIGN KEY (redeemed_by) REFERENCES rabbitmail_accounts(id) ON DELETE SET NULL,
      FOREIGN KEY (created_by) REFERENCES rabbitmail_administrators(id) ON DELETE CASCADE
    )
  `;

	await database`
    CREATE TABLE IF NOT EXISTS rabbitmail_domain_setup_invitations (
      id VARCHAR(64) PRIMARY KEY,
      secret_hash VARCHAR(64) NOT NULL UNIQUE,
      label VARCHAR(100) NOT NULL,
      max_accounts INTEGER NOT NULL,
      storage_limit_bytes BIGINT NOT NULL,
      monthly_send_limit BIGINT NOT NULL,
      expires_at VARCHAR(32),
      used_by VARCHAR(64),
      used_domain_id VARCHAR(64),
      used_at VARCHAR(32),
      revoked_at VARCHAR(32),
      created_by VARCHAR(64) NOT NULL,
      created_at VARCHAR(32) NOT NULL,
      FOREIGN KEY (used_by) REFERENCES rabbitmail_accounts(id) ON DELETE SET NULL,
      FOREIGN KEY (used_domain_id) REFERENCES rabbitmail_domains(id) ON DELETE SET NULL,
      FOREIGN KEY (created_by) REFERENCES rabbitmail_administrators(id) ON DELETE CASCADE
    )
  `;

	await database`
    CREATE TABLE IF NOT EXISTS rabbitmail_license_keys (
      id VARCHAR(64) PRIMARY KEY,
      secret_hash VARCHAR(64) NOT NULL UNIQUE,
      kind VARCHAR(16) NOT NULL,
      storage_bytes BIGINT,
      duration_days INTEGER,
      send_credits BIGINT,
      label VARCHAR(100) NOT NULL,
      redeemed_by VARCHAR(64),
      redeemed_domain_id VARCHAR(64),
      redeemed_at VARCHAR(32),
      entitlement_expires_at VARCHAR(32),
      revoked_at VARCHAR(32),
      created_by VARCHAR(64) NOT NULL,
      created_at VARCHAR(32) NOT NULL,
      FOREIGN KEY (redeemed_by) REFERENCES rabbitmail_accounts(id) ON DELETE SET NULL,
      FOREIGN KEY (redeemed_domain_id) REFERENCES rabbitmail_domains(id) ON DELETE SET NULL,
      FOREIGN KEY (created_by) REFERENCES rabbitmail_administrators(id) ON DELETE CASCADE
    )
  `;

	await database`
    CREATE TABLE IF NOT EXISTS rabbitmail_domain_account_invitations (
      id VARCHAR(64) PRIMARY KEY,
      domain_id VARCHAR(64) NOT NULL,
      email VARCHAR(320) NOT NULL,
      secret_hash VARCHAR(64) NOT NULL UNIQUE,
      expires_at VARCHAR(32) NOT NULL,
      used_by VARCHAR(64),
      used_at VARCHAR(32),
      revoked_at VARCHAR(32),
      created_by VARCHAR(64) NOT NULL,
      created_at VARCHAR(32) NOT NULL,
      FOREIGN KEY (domain_id) REFERENCES rabbitmail_domains(id) ON DELETE CASCADE,
      FOREIGN KEY (used_by) REFERENCES rabbitmail_accounts(id) ON DELETE SET NULL,
      FOREIGN KEY (created_by) REFERENCES rabbitmail_accounts(id) ON DELETE CASCADE
    )
  `;

	await database`
    CREATE TABLE IF NOT EXISTS rabbitmail_mailbox_limits (
      account_id VARCHAR(64) PRIMARY KEY,
      storage_limit_bytes BIGINT,
      monthly_send_limit BIGINT,
      hourly_send_limit BIGINT,
      updated_at VARCHAR(32) NOT NULL,
      FOREIGN KEY (account_id) REFERENCES rabbitmail_accounts(id) ON DELETE CASCADE
    )
  `;

	await database`
    CREATE TABLE IF NOT EXISTS rabbitmail_domain_invitation_limits (
      invitation_id VARCHAR(64) PRIMARY KEY,
      storage_limit_bytes BIGINT,
      monthly_send_limit BIGINT,
      FOREIGN KEY (invitation_id) REFERENCES rabbitmail_domain_account_invitations(id) ON DELETE CASCADE
    )
  `;

	await database`
    CREATE TABLE IF NOT EXISTS rabbitmail_mail_send_events (
      id VARCHAR(64) PRIMARY KEY,
      account_id VARCHAR(64) NOT NULL,
      accepted_recipients INTEGER NOT NULL,
      created_at VARCHAR(32) NOT NULL,
      FOREIGN KEY (account_id) REFERENCES rabbitmail_accounts(id) ON DELETE CASCADE
    )
  `;

	await database`
    CREATE INDEX IF NOT EXISTS rabbitmail_mail_send_events_account
    ON rabbitmail_mail_send_events (account_id, created_at)
  `;

	await database`
    CREATE TABLE IF NOT EXISTS rabbitmail_mail_receive_events (
      id VARCHAR(64) PRIMARY KEY,
      account_id VARCHAR(64) NOT NULL,
      junk INTEGER NOT NULL,
      created_at VARCHAR(32) NOT NULL,
      FOREIGN KEY (account_id) REFERENCES rabbitmail_accounts(id) ON DELETE CASCADE
    )
  `;

	await database`
    CREATE INDEX IF NOT EXISTS rabbitmail_mail_receive_events_account
    ON rabbitmail_mail_receive_events (account_id, created_at)
  `;

	await database`
    CREATE TABLE IF NOT EXISTS rabbitmail_account_invitations (
      id VARCHAR(64) PRIMARY KEY,
      email VARCHAR(320) NOT NULL,
      secret_hash VARCHAR(64) NOT NULL UNIQUE,
      created_by VARCHAR(64) NOT NULL,
      expires_at VARCHAR(32) NOT NULL,
      storage_limit_bytes BIGINT,
      monthly_send_limit BIGINT,
      hourly_send_limit BIGINT,
      used_by VARCHAR(64),
      used_at VARCHAR(32),
      created_at VARCHAR(32) NOT NULL,
      FOREIGN KEY (created_by) REFERENCES rabbitmail_administrators(id) ON DELETE CASCADE,
      FOREIGN KEY (used_by) REFERENCES rabbitmail_accounts(id) ON DELETE SET NULL
    )
  `;

	await database`
    CREATE TABLE IF NOT EXISTS rabbitmail_storage_reservations (
      id VARCHAR(64) PRIMARY KEY,
      account_id VARCHAR(64) NOT NULL,
      reserved_bytes BIGINT NOT NULL,
      expires_at VARCHAR(32) NOT NULL,
      created_at VARCHAR(32) NOT NULL,
      FOREIGN KEY (account_id) REFERENCES rabbitmail_accounts(id) ON DELETE CASCADE
    )
  `;

	await database`
    CREATE TABLE IF NOT EXISTS rabbitmail_send_reservations (
      id VARCHAR(64) PRIMARY KEY,
      account_id VARCHAR(64) NOT NULL,
      recipients INTEGER NOT NULL,
      free_reserved INTEGER NOT NULL,
      paid_reserved INTEGER NOT NULL,
      expires_at VARCHAR(32) NOT NULL,
      created_at VARCHAR(32) NOT NULL,
      FOREIGN KEY (account_id) REFERENCES rabbitmail_accounts(id) ON DELETE CASCADE
    )
  `;

	await database`
    CREATE TABLE IF NOT EXISTS rabbitmail_paid_send_usage (
      event_id VARCHAR(64) PRIMARY KEY,
      account_id VARCHAR(64) NOT NULL,
      domain_id VARCHAR(64),
      amount BIGINT NOT NULL,
      created_at VARCHAR(32) NOT NULL,
      FOREIGN KEY (event_id) REFERENCES rabbitmail_mail_send_events(id) ON DELETE CASCADE,
      FOREIGN KEY (account_id) REFERENCES rabbitmail_accounts(id) ON DELETE CASCADE,
      FOREIGN KEY (domain_id) REFERENCES rabbitmail_domains(id) ON DELETE SET NULL
    )
  `;

	await database`
    CREATE TABLE IF NOT EXISTS rabbitmail_account_vault_keys (
      account_id VARCHAR(64) PRIMARY KEY,
      encrypted_vault_key TEXT NOT NULL,
      created_at VARCHAR(32) NOT NULL,
      FOREIGN KEY (account_id) REFERENCES rabbitmail_accounts(id) ON DELETE CASCADE
    )
  `;

	await database`
    CREATE TABLE IF NOT EXISTS rabbitmail_imap_mailboxes (
      account_id VARCHAR(64) NOT NULL,
      name VARCHAR(255) NOT NULL,
      uid_validity BIGINT NOT NULL,
      uid_next BIGINT NOT NULL,
      PRIMARY KEY (account_id, name),
      FOREIGN KEY (account_id) REFERENCES rabbitmail_accounts(id) ON DELETE CASCADE
    )
  `;

	await database`
    CREATE TABLE IF NOT EXISTS rabbitmail_imap_messages (
      account_id VARCHAR(64) NOT NULL,
      mailbox VARCHAR(255) NOT NULL,
      uid BIGINT NOT NULL,
      record_id VARCHAR(64) NOT NULL,
      flags TEXT NOT NULL,
      internal_date VARCHAR(32) NOT NULL,
      size BIGINT NOT NULL,
      PRIMARY KEY (account_id, mailbox, uid),
      FOREIGN KEY (account_id) REFERENCES rabbitmail_accounts(id) ON DELETE CASCADE
    )
  `;

	await database`
    CREATE INDEX IF NOT EXISTS rabbitmail_imap_messages_record
    ON rabbitmail_imap_messages (account_id, record_id)
  `;

	await database`
    CREATE TABLE IF NOT EXISTS rabbitmail_app_passwords (
      id VARCHAR(64) PRIMARY KEY,
      account_id VARCHAR(64) NOT NULL,
      label VARCHAR(100) NOT NULL,
      secret_hash VARCHAR(64) NOT NULL UNIQUE,
      created_at VARCHAR(32) NOT NULL,
      last_used_at VARCHAR(32),
      FOREIGN KEY (account_id) REFERENCES rabbitmail_accounts(id) ON DELETE CASCADE
    )
  `;

	await database`
    CREATE TABLE IF NOT EXISTS rabbitmail_domain_dkim_keys (
      domain_id VARCHAR(64) PRIMARY KEY,
      selector VARCHAR(63) NOT NULL,
      public_key TEXT NOT NULL,
      encrypted_private_key TEXT NOT NULL,
      created_at VARCHAR(32) NOT NULL,
      FOREIGN KEY (domain_id) REFERENCES rabbitmail_domains(id) ON DELETE CASCADE
    )
  `;

	await database`
    CREATE TABLE IF NOT EXISTS rabbitmail_outbound_messages (
      id VARCHAR(64) PRIMARY KEY,
      account_id VARCHAR(64) NOT NULL,
      envelope_from VARCHAR(320) NOT NULL,
      header_message_id VARCHAR(998) NOT NULL,
      size_bytes BIGINT NOT NULL,
      created_at VARCHAR(32) NOT NULL,
      expires_at VARCHAR(32) NOT NULL,
      FOREIGN KEY (account_id) REFERENCES rabbitmail_accounts(id) ON DELETE CASCADE
    )
  `;

	await database`
    CREATE TABLE IF NOT EXISTS rabbitmail_outbound_recipients (
      id VARCHAR(64) PRIMARY KEY,
      message_id VARCHAR(64) NOT NULL,
      recipient VARCHAR(320) NOT NULL,
      status VARCHAR(16) NOT NULL,
      attempts INTEGER NOT NULL,
      next_attempt_at VARCHAR(32) NOT NULL,
      lease_token VARCHAR(64),
      lease_until VARCHAR(32),
      last_error VARCHAR(500),
      updated_at VARCHAR(32) NOT NULL,
      FOREIGN KEY (message_id) REFERENCES rabbitmail_outbound_messages(id) ON DELETE CASCADE
    )
  `;
}

async function addAdministratorTwoFactor(database: SQL): Promise<void> {
	await database`
    CREATE TABLE IF NOT EXISTS rabbitmail_administrator_two_factor (
      administrator_id VARCHAR(64) PRIMARY KEY,
      secret_envelope TEXT NOT NULL,
      confirmed_at VARCHAR(32),
      last_used_step BIGINT NOT NULL,
      failed_attempts INTEGER NOT NULL,
      locked_until VARCHAR(32),
      claim VARCHAR(64),
      created_at VARCHAR(32) NOT NULL,
      FOREIGN KEY (administrator_id) REFERENCES rabbitmail_administrators(id) ON DELETE CASCADE
    )
  `;

	await database`
    CREATE TABLE IF NOT EXISTS rabbitmail_administrator_recovery_codes (
      code_hash VARCHAR(64) PRIMARY KEY,
      administrator_id VARCHAR(64) NOT NULL,
      used_at VARCHAR(32),
      claim VARCHAR(64),
      created_at VARCHAR(32) NOT NULL,
      FOREIGN KEY (administrator_id) REFERENCES rabbitmail_administrators(id) ON DELETE CASCADE
    )
  `;
}

async function addAccountTwoFactor(database: SQL): Promise<void> {
	await database`
    CREATE TABLE IF NOT EXISTS rabbitmail_account_two_factor (
      account_id VARCHAR(64) PRIMARY KEY,
      secret_envelope TEXT NOT NULL,
      confirmed_at VARCHAR(32),
      last_used_step BIGINT NOT NULL,
      failed_attempts INTEGER NOT NULL,
      locked_until VARCHAR(32),
      claim VARCHAR(64),
      created_at VARCHAR(32) NOT NULL,
      FOREIGN KEY (account_id) REFERENCES rabbitmail_accounts(id) ON DELETE CASCADE
    )
  `;

	await database`
    CREATE TABLE IF NOT EXISTS rabbitmail_account_recovery_codes (
      code_hash VARCHAR(64) PRIMARY KEY,
      account_id VARCHAR(64) NOT NULL,
      used_at VARCHAR(32),
      claim VARCHAR(64),
      created_at VARCHAR(32) NOT NULL,
      FOREIGN KEY (account_id) REFERENCES rabbitmail_accounts(id) ON DELETE CASCADE
    )
  `;
}

async function addEdgeServers(database: SQL): Promise<void> {
	await database`
    CREATE TABLE IF NOT EXISTS rabbitmail_edges (
      id VARCHAR(64) PRIMARY KEY,
      name VARCHAR(100) NOT NULL,
      address VARCHAR(300) NOT NULL UNIQUE,
      hostname VARCHAR(253) NOT NULL,
      pairing_envelope TEXT NOT NULL,
      created_at VARCHAR(32) NOT NULL
    )
  `;

	await database`
    CREATE TABLE IF NOT EXISTS rabbitmail_edge_daily_stats (
      edge_id VARCHAR(64) NOT NULL,
      day VARCHAR(10) NOT NULL,
      connections BIGINT NOT NULL,
      accepted BIGINT NOT NULL,
      refused BIGINT NOT NULL,
      deferred BIGINT NOT NULL,
      recipients_refused BIGINT NOT NULL,
      bytes BIGINT NOT NULL,
      PRIMARY KEY (edge_id, day),
      FOREIGN KEY (edge_id) REFERENCES rabbitmail_edges(id) ON DELETE CASCADE
    )
  `;
}

async function addEdgeSending(database: SQL): Promise<void> {
	await database`ALTER TABLE rabbitmail_edge_daily_stats ADD COLUMN sent BIGINT NOT NULL DEFAULT 0`;
	await database`ALTER TABLE rabbitmail_edge_daily_stats ADD COLUMN send_deferred BIGINT NOT NULL DEFAULT 0`;
	await database`ALTER TABLE rabbitmail_edge_daily_stats ADD COLUMN send_failed BIGINT NOT NULL DEFAULT 0`;
}

async function addEdgeHolding(database: SQL): Promise<void> {
	await database`ALTER TABLE rabbitmail_edge_daily_stats ADD COLUMN held BIGINT NOT NULL DEFAULT 0`;
}

async function addTransportSecurity(database: SQL): Promise<void> {
	await database`
    CREATE TABLE IF NOT EXISTS rabbitmail_domain_mta_sts (
      domain_id VARCHAR(64) PRIMARY KEY,
      mode VARCHAR(16) NOT NULL,
      updated_at VARCHAR(32) NOT NULL,
      FOREIGN KEY (domain_id) REFERENCES rabbitmail_domains(id) ON DELETE CASCADE
    )
  `;

	await database`
    CREATE TABLE IF NOT EXISTS rabbitmail_tls_reports (
      id VARCHAR(64) PRIMARY KEY,
      domain_id VARCHAR(64) NOT NULL,
      organization VARCHAR(200) NOT NULL,
      report_id VARCHAR(200) NOT NULL,
      start_at VARCHAR(32) NOT NULL,
      end_at VARCHAR(32) NOT NULL,
      policy_type VARCHAR(16) NOT NULL,
      successful BIGINT NOT NULL,
      failed BIGINT NOT NULL,
      failures TEXT NOT NULL,
      received_at VARCHAR(32) NOT NULL,
      UNIQUE (domain_id, organization, report_id),
      FOREIGN KEY (domain_id) REFERENCES rabbitmail_domains(id) ON DELETE CASCADE
    )
  `;

	await database`
    CREATE INDEX IF NOT EXISTS rabbitmail_tls_reports_domain_time
    ON rabbitmail_tls_reports (domain_id, end_at)
  `;

	await database`
    CREATE TABLE IF NOT EXISTS rabbitmail_mta_sts_policies (
      domain VARCHAR(253) PRIMARY KEY,
      policy_id VARCHAR(32) NOT NULL,
      mode VARCHAR(16) NOT NULL,
      mx TEXT NOT NULL,
      max_age BIGINT NOT NULL,
      fetched_at BIGINT NOT NULL,
      expires_at BIGINT NOT NULL
    )
  `;
}

async function addMailRouting(database: SQL): Promise<void> {
	await database`
    CREATE TABLE IF NOT EXISTS rabbitmail_aliases (
      address VARCHAR(320) PRIMARY KEY,
      account_id VARCHAR(64) NOT NULL,
      domain_id VARCHAR(64) NOT NULL,
      created_at VARCHAR(32) NOT NULL,
      FOREIGN KEY (account_id) REFERENCES rabbitmail_accounts(id) ON DELETE CASCADE,
      FOREIGN KEY (domain_id) REFERENCES rabbitmail_domains(id) ON DELETE CASCADE
    )
  `;

	await database`
    CREATE INDEX IF NOT EXISTS rabbitmail_aliases_account
    ON rabbitmail_aliases (account_id)
  `;

	await database`
    CREATE TABLE IF NOT EXISTS rabbitmail_catch_all (
      domain_id VARCHAR(64) PRIMARY KEY,
      account_id VARCHAR(64) NOT NULL,
      created_at VARCHAR(32) NOT NULL,
      FOREIGN KEY (domain_id) REFERENCES rabbitmail_domains(id) ON DELETE CASCADE,
      FOREIGN KEY (account_id) REFERENCES rabbitmail_accounts(id) ON DELETE CASCADE
    )
  `;

	await database`
    CREATE TABLE IF NOT EXISTS rabbitmail_forwarding (
      account_id VARCHAR(64) PRIMARY KEY,
      target VARCHAR(320) NOT NULL,
      verified_at VARCHAR(32),
      code_hash VARCHAR(64),
      code_expires_at VARCHAR(32),
      failed_attempts INTEGER NOT NULL,
      updated_at VARCHAR(32) NOT NULL,
      FOREIGN KEY (account_id) REFERENCES rabbitmail_accounts(id) ON DELETE CASCADE
    )
  `;

	await database`
    CREATE TABLE IF NOT EXISTS rabbitmail_auto_replies (
      account_id VARCHAR(64) PRIMARY KEY,
      enabled INTEGER NOT NULL,
      subject VARCHAR(200) NOT NULL,
      body TEXT NOT NULL,
      starts_on VARCHAR(10),
      ends_on VARCHAR(10),
      updated_at VARCHAR(32) NOT NULL,
      FOREIGN KEY (account_id) REFERENCES rabbitmail_accounts(id) ON DELETE CASCADE
    )
  `;

	await database`
    CREATE TABLE IF NOT EXISTS rabbitmail_auto_reply_log (
      account_id VARCHAR(64) NOT NULL,
      sender_hash VARCHAR(64) NOT NULL,
      replied_at VARCHAR(32) NOT NULL,
      PRIMARY KEY (account_id, sender_hash),
      FOREIGN KEY (account_id) REFERENCES rabbitmail_accounts(id) ON DELETE CASCADE
    )
  `;
}

async function addWebmail(database: SQL): Promise<void> {
	await database`ALTER TABLE rabbitmail_vault_objects ADD COLUMN summary TEXT`;

	await database`
    CREATE TABLE IF NOT EXISTS rabbitmail_signatures (
      account_id VARCHAR(64) PRIMARY KEY,
      html TEXT NOT NULL,
      updated_at VARCHAR(32) NOT NULL,
      FOREIGN KEY (account_id) REFERENCES rabbitmail_accounts(id) ON DELETE CASCADE
    )
  `;
}

async function addMailFilters(database: SQL): Promise<void> {
	await database`
    CREATE TABLE IF NOT EXISTS rabbitmail_mail_filters (
      account_id VARCHAR(64) PRIMARY KEY,
      rules TEXT NOT NULL,
      updated_at VARCHAR(32) NOT NULL,
      FOREIGN KEY (account_id) REFERENCES rabbitmail_accounts(id) ON DELETE CASCADE
    )
  `;
}

async function addMailboxDateIndex(database: SQL): Promise<void> {
	await database`
    CREATE INDEX IF NOT EXISTS rabbitmail_imap_messages_date
    ON rabbitmail_imap_messages (account_id, mailbox, internal_date)
  `;
}

async function addImapImport(database: SQL): Promise<void> {
	await database`
    CREATE TABLE IF NOT EXISTS rabbitmail_imap_imports (
      id VARCHAR(64) PRIMARY KEY,
      account_id VARCHAR(64) NOT NULL UNIQUE,
      host VARCHAR(253) NOT NULL,
      port INTEGER NOT NULL,
      security VARCHAR(16) NOT NULL,
      username VARCHAR(320) NOT NULL,
      secret TEXT NOT NULL,
      keep_syncing INTEGER NOT NULL,
      include_junk INTEGER NOT NULL,
      created_at VARCHAR(32) NOT NULL,
      last_started_at VARCHAR(32),
      last_finished_at VARCHAR(32),
      last_status VARCHAR(16) NOT NULL,
      last_error VARCHAR(500),
      FOREIGN KEY (account_id) REFERENCES rabbitmail_accounts(id) ON DELETE CASCADE
    )
  `;

	await database`
    CREATE TABLE IF NOT EXISTS rabbitmail_imap_import_folders (
      import_id VARCHAR(64) NOT NULL,
      source VARCHAR(400) NOT NULL,
      target VARCHAR(200) NOT NULL,
      uid_validity VARCHAR(20) NOT NULL,
      last_uid BIGINT NOT NULL,
      total INTEGER NOT NULL,
      imported INTEGER NOT NULL,
      skipped INTEGER NOT NULL,
      updated_at VARCHAR(32) NOT NULL,
      PRIMARY KEY (import_id, source),
      FOREIGN KEY (import_id) REFERENCES rabbitmail_imap_imports(id) ON DELETE CASCADE
    )
  `;

	await database`
    CREATE TABLE IF NOT EXISTS rabbitmail_imap_import_messages (
      account_id VARCHAR(64) NOT NULL,
      digest VARCHAR(64) NOT NULL,
      record_id VARCHAR(64) NOT NULL,
      import_id VARCHAR(64) NOT NULL,
      source VARCHAR(400) NOT NULL,
      uid_validity VARCHAR(20) NOT NULL,
      uid BIGINT NOT NULL,
      flags VARCHAR(1000) NOT NULL,
      PRIMARY KEY (account_id, digest),
      FOREIGN KEY (account_id) REFERENCES rabbitmail_accounts(id) ON DELETE CASCADE
    )
  `;

	await database`
    CREATE INDEX IF NOT EXISTS rabbitmail_imap_import_messages_source
    ON rabbitmail_imap_import_messages (import_id, source, uid_validity)
  `;
}

interface Migration {
	version: number;
	name: string;
	apply(database: SQL): Promise<void>;
}

async function addCalendars(database: SQL): Promise<void> {
	await database`
    CREATE TABLE IF NOT EXISTS rabbitmail_calendars (
      id VARCHAR(64) PRIMARY KEY,
      account_id VARCHAR(64) NOT NULL,
      name VARCHAR(100) NOT NULL,
      kind VARCHAR(16) NOT NULL,
      url TEXT,
      username VARCHAR(320),
      encrypted_password TEXT,
      created_at VARCHAR(32) NOT NULL,
      updated_at VARCHAR(32) NOT NULL,
      last_synced_at VARCHAR(32),
      sync_error TEXT,
      FOREIGN KEY (account_id) REFERENCES rabbitmail_accounts(id) ON DELETE CASCADE
    )
  `;
	await database`
    CREATE INDEX IF NOT EXISTS rabbitmail_calendars_account
    ON rabbitmail_calendars (account_id, kind)
  `;
	await database`
    CREATE TABLE IF NOT EXISTS rabbitmail_calendar_events (
      id VARCHAR(64) PRIMARY KEY,
      account_id VARCHAR(64) NOT NULL,
      calendar_id VARCHAR(64) NOT NULL,
      resource_name VARCHAR(255) NOT NULL,
      remote_href TEXT,
      remote_etag TEXT,
      uid VARCHAR(255) NOT NULL,
      ical TEXT NOT NULL,
      summary VARCHAR(500) NOT NULL,
      starts_at VARCHAR(32) NOT NULL,
      ends_at VARCHAR(32) NOT NULL,
      all_day INTEGER NOT NULL,
      location VARCHAR(500) NOT NULL,
      description TEXT NOT NULL,
      etag VARCHAR(80) NOT NULL,
      updated_at VARCHAR(32) NOT NULL,
      UNIQUE (calendar_id, resource_name),
      FOREIGN KEY (account_id) REFERENCES rabbitmail_accounts(id) ON DELETE CASCADE,
      FOREIGN KEY (calendar_id) REFERENCES rabbitmail_calendars(id) ON DELETE CASCADE
    )
  `;
	await database`
    CREATE INDEX IF NOT EXISTS rabbitmail_calendar_events_range
    ON rabbitmail_calendar_events (account_id, starts_at, ends_at)
  `;
}

async function addCertificates(database: SQL): Promise<void> {
	await database`
    CREATE TABLE IF NOT EXISTS rabbitmail_certificates (
      id VARCHAR(64) PRIMARY KEY,
      envelope TEXT NOT NULL,
      updated_at VARCHAR(32) NOT NULL
    )
  `;
}

async function addAlternativeDomains(database: SQL): Promise<void> {
	await database`
    CREATE TABLE IF NOT EXISTS rabbitmail_alternative_domains (
      name VARCHAR(253) PRIMARY KEY,
      domain_id VARCHAR(64) NOT NULL,
      verification_token VARCHAR(128) NOT NULL,
      verified_at VARCHAR(32),
      created_at VARCHAR(32) NOT NULL,
      FOREIGN KEY (domain_id) REFERENCES rabbitmail_domains(id) ON DELETE CASCADE
    )
  `;
	await database`
    CREATE INDEX rabbitmail_alternative_domains_domain
    ON rabbitmail_alternative_domains (domain_id)
  `;
}

async function addOpenPgpKeys(database: SQL): Promise<void> {
	await database`
    CREATE TABLE IF NOT EXISTS rabbitmail_openpgp_keys (
      email VARCHAR(320) PRIMARY KEY,
      account_id VARCHAR(64) NOT NULL,
      domain VARCHAR(253) NOT NULL,
      wkd_hash VARCHAR(32) NOT NULL,
      fingerprint VARCHAR(64) NOT NULL,
      public_key TEXT NOT NULL,
      updated_at VARCHAR(32) NOT NULL,
      FOREIGN KEY (account_id) REFERENCES rabbitmail_accounts(id) ON DELETE CASCADE
    )
  `;
	await database`
    CREATE INDEX rabbitmail_openpgp_keys_account
    ON rabbitmail_openpgp_keys (account_id)
  `;
	await database`
    CREATE INDEX rabbitmail_openpgp_keys_wkd
    ON rabbitmail_openpgp_keys (domain, wkd_hash)
  `;
}

async function addScheduledMessages(database: SQL): Promise<void> {
	await database`
    CREATE TABLE IF NOT EXISTS rabbitmail_scheduled_messages (
      id VARCHAR(64) PRIMARY KEY,
      account_id VARCHAR(64) NOT NULL,
      send_at VARCHAR(32) NOT NULL,
      status VARCHAR(16) NOT NULL,
      summary TEXT NOT NULL,
      size_bytes INTEGER NOT NULL,
      last_error VARCHAR(500),
      lease_until VARCHAR(32),
      created_at VARCHAR(32) NOT NULL,
      FOREIGN KEY (account_id) REFERENCES rabbitmail_accounts(id) ON DELETE CASCADE
    )
  `;
	await database`
    CREATE INDEX rabbitmail_scheduled_messages_account
    ON rabbitmail_scheduled_messages (account_id)
  `;
	await database`
    CREATE INDEX rabbitmail_scheduled_messages_due
    ON rabbitmail_scheduled_messages (status, send_at)
  `;
}

async function addDkimLegacySelector(database: SQL): Promise<void> {
	await database`ALTER TABLE rabbitmail_domain_dkim_keys ADD COLUMN legacy_selector VARCHAR(63)`;
}

async function addDaneHosts(database: SQL): Promise<void> {
	await database`
    CREATE TABLE IF NOT EXISTS rabbitmail_dane_hosts (
      hostname VARCHAR(253) PRIMARY KEY,
      enabled_at VARCHAR(32) NOT NULL
    )
  `;
}

async function addAccountDisplayName(database: SQL): Promise<void> {
	await database`ALTER TABLE rabbitmail_accounts ADD COLUMN display_name VARCHAR(120) NOT NULL DEFAULT ''`;
}

async function addMailAccountAutoSync(database: SQL): Promise<void> {
	await database`ALTER TABLE rabbitmail_mail_accounts ADD COLUMN sync_interval_minutes INTEGER NOT NULL DEFAULT 10`;
	await database`ALTER TABLE rabbitmail_mail_accounts ADD COLUMN last_synced_at VARCHAR(32)`;
	await database`ALTER TABLE rabbitmail_mail_accounts ADD COLUMN last_sync_error VARCHAR(300)`;
}

async function addPushNotifications(database: SQL): Promise<void> {
	await database`
    CREATE TABLE IF NOT EXISTS rabbitmail_push_keys (
      id VARCHAR(16) PRIMARY KEY,
      public_key VARCHAR(100) NOT NULL,
      encrypted_private_key TEXT NOT NULL,
      created_at VARCHAR(32) NOT NULL
    )
  `;
	await database`
    CREATE TABLE IF NOT EXISTS rabbitmail_push_subscriptions (
      id VARCHAR(36) PRIMARY KEY,
      account_id VARCHAR(64) NOT NULL,
      session_hash VARCHAR(64) NOT NULL,
      endpoint_hash VARCHAR(64) NOT NULL,
      endpoint TEXT NOT NULL,
      p256dh VARCHAR(100) NOT NULL,
      auth VARCHAR(32) NOT NULL,
      platform VARCHAR(16) NOT NULL,
      preview INTEGER NOT NULL,
      created_at VARCHAR(32) NOT NULL,
      updated_at VARCHAR(32) NOT NULL,
      FOREIGN KEY (account_id) REFERENCES rabbitmail_accounts(id) ON DELETE CASCADE
    )
  `;
	await database`
    CREATE UNIQUE INDEX IF NOT EXISTS rabbitmail_push_subscriptions_endpoint
    ON rabbitmail_push_subscriptions (account_id, endpoint_hash)
  `;
}

async function addMailAccountMessages(database: SQL): Promise<void> {
	await database`
    CREATE TABLE IF NOT EXISTS rabbitmail_mail_account_messages (
      owner_id VARCHAR(64) NOT NULL,
      record_id VARCHAR(64) NOT NULL,
      mail_account_id VARCHAR(64) NOT NULL,
      folder VARCHAR(32) NOT NULL,
      flags VARCHAR(64) NOT NULL,
      remote_folder VARCHAR(32) NOT NULL,
      remote_flags VARCHAR(64) NOT NULL,
      remote_mailbox VARCHAR(1024),
      remote_uid_validity VARCHAR(32),
      remote_uid BIGINT,
      deleted INTEGER NOT NULL,
      updated_at VARCHAR(32) NOT NULL,
      PRIMARY KEY (owner_id, record_id),
      FOREIGN KEY (owner_id) REFERENCES rabbitmail_accounts(id) ON DELETE CASCADE,
      FOREIGN KEY (mail_account_id) REFERENCES rabbitmail_mail_accounts(id) ON DELETE CASCADE
    )
  `;
	await database`
    CREATE INDEX IF NOT EXISTS rabbitmail_mail_account_messages_account
    ON rabbitmail_mail_account_messages (owner_id, mail_account_id)
  `;
}

async function addPrivateAliases(database: SQL): Promise<void> {
	await database`ALTER TABLE rabbitmail_aliases ADD COLUMN created_by VARCHAR(16) NOT NULL DEFAULT 'admin'`;
	await database`ALTER TABLE rabbitmail_aliases ADD COLUMN enabled INTEGER NOT NULL DEFAULT 1`;
	await database`ALTER TABLE rabbitmail_aliases ADD COLUMN note TEXT`;
	await database`ALTER TABLE rabbitmail_aliases ADD COLUMN received_count INTEGER NOT NULL DEFAULT 0`;
	await database`ALTER TABLE rabbitmail_aliases ADD COLUMN refused_count INTEGER NOT NULL DEFAULT 0`;
	await database`ALTER TABLE rabbitmail_aliases ADD COLUMN last_received_at VARCHAR(32)`;
	await database`
    CREATE TABLE IF NOT EXISTS rabbitmail_retired_addresses (
      address VARCHAR(320) PRIMARY KEY,
      account_id VARCHAR(64),
      retired_at VARCHAR(32) NOT NULL
    )
  `;
	await database`
    CREATE INDEX IF NOT EXISTS rabbitmail_retired_addresses_account
    ON rabbitmail_retired_addresses (account_id)
  `;
}

async function addProtectedMessages(database: SQL): Promise<void> {
	await database`
    CREATE TABLE IF NOT EXISTS rabbitmail_protected_messages (
      id VARCHAR(64) PRIMARY KEY,
      account_id VARCHAR(64) NOT NULL,
      sender VARCHAR(320) NOT NULL,
      sender_name VARCHAR(200) NOT NULL,
      hint VARCHAR(200),
      kdf TEXT NOT NULL,
      verifier VARCHAR(64) NOT NULL,
      size_bytes INTEGER NOT NULL,
      created_at VARCHAR(32) NOT NULL,
      expires_at VARCHAR(32) NOT NULL,
      FOREIGN KEY (account_id) REFERENCES rabbitmail_accounts(id) ON DELETE CASCADE
    )
  `;
	await database`
    CREATE INDEX IF NOT EXISTS rabbitmail_protected_messages_account
    ON rabbitmail_protected_messages (account_id)
  `;
	await database`
    CREATE INDEX IF NOT EXISTS rabbitmail_protected_messages_expiry
    ON rabbitmail_protected_messages (expires_at)
  `;
	await database`
    CREATE TABLE IF NOT EXISTS rabbitmail_protected_links (
      id VARCHAR(64) PRIMARY KEY,
      message_id VARCHAR(64) NOT NULL,
      recipient VARCHAR(320) NOT NULL,
      failed_attempts INTEGER NOT NULL DEFAULT 0,
      replies INTEGER NOT NULL DEFAULT 0,
      opened_at VARCHAR(32),
      notice_id VARCHAR(255),
      FOREIGN KEY (message_id) REFERENCES rabbitmail_protected_messages(id) ON DELETE CASCADE
    )
  `;
	await database`
    CREATE INDEX IF NOT EXISTS rabbitmail_protected_links_message
    ON rabbitmail_protected_links (message_id)
  `;
}

async function addContacts(database: SQL): Promise<void> {
	await database`
    CREATE TABLE IF NOT EXISTS rabbitmail_contacts (
      id VARCHAR(64) PRIMARY KEY,
      account_id VARCHAR(64) NOT NULL,
      resource_name VARCHAR(255) NOT NULL,
      uid VARCHAR(255) NOT NULL,
      vcard TEXT NOT NULL,
      name VARCHAR(255) NOT NULL,
      etag VARCHAR(80) NOT NULL,
      updated_at VARCHAR(32) NOT NULL,
      UNIQUE (account_id, resource_name),
      FOREIGN KEY (account_id) REFERENCES rabbitmail_accounts(id) ON DELETE CASCADE
    )
  `;
}

interface MigrationRow {
	version: number | bigint | string;
}

async function addSendApiKeys(database: SQL): Promise<void> {
	await database`
    CREATE TABLE IF NOT EXISTS rabbitmail_api_keys (
      id VARCHAR(64) PRIMARY KEY,
      account_id VARCHAR(64) NOT NULL,
      label VARCHAR(100) NOT NULL,
      secret_hash VARCHAR(64) NOT NULL UNIQUE,
      created_at VARCHAR(32) NOT NULL,
      last_used_at VARCHAR(32),
      FOREIGN KEY (account_id) REFERENCES rabbitmail_accounts(id) ON DELETE CASCADE
    )
  `;
	await database`
    CREATE INDEX IF NOT EXISTS rabbitmail_api_keys_account
    ON rabbitmail_api_keys (account_id)
  `;
	await database`
    CREATE TABLE IF NOT EXISTS rabbitmail_api_idempotency (
      api_key_id VARCHAR(64) NOT NULL,
      key_hash VARCHAR(64) NOT NULL,
      request_hash VARCHAR(64) NOT NULL,
      response_status INTEGER,
      response_json TEXT,
      created_at VARCHAR(32) NOT NULL,
      expires_at VARCHAR(32) NOT NULL,
      PRIMARY KEY (api_key_id, key_hash),
      FOREIGN KEY (api_key_id) REFERENCES rabbitmail_api_keys(id) ON DELETE CASCADE
    )
  `;
	await database`
    CREATE INDEX IF NOT EXISTS rabbitmail_api_idempotency_expiry
    ON rabbitmail_api_idempotency (expires_at)
  `;
}

async function addDeliveryTracking(database: SQL): Promise<void> {
	await database`
    CREATE TABLE IF NOT EXISTS rabbitmail_tracked_messages (
      id VARCHAR(64) PRIMARY KEY,
      account_id VARCHAR(64) NOT NULL,
      outbound_id VARCHAR(64) NOT NULL,
      header_message_id VARCHAR(998) NOT NULL,
      created_at VARCHAR(32) NOT NULL,
      expires_at VARCHAR(32) NOT NULL,
      FOREIGN KEY (account_id) REFERENCES rabbitmail_accounts(id) ON DELETE CASCADE
    )
  `;
	await database`
    CREATE INDEX IF NOT EXISTS rabbitmail_tracked_messages_outbound
    ON rabbitmail_tracked_messages (outbound_id)
  `;
	await database`
    CREATE INDEX IF NOT EXISTS rabbitmail_tracked_messages_expiry
    ON rabbitmail_tracked_messages (expires_at)
  `;
	await database`
    CREATE TABLE IF NOT EXISTS rabbitmail_tracked_recipients (
      tracked_id VARCHAR(64) NOT NULL,
      recipient VARCHAR(320) NOT NULL,
      status VARCHAR(16) NOT NULL,
      attempts INTEGER NOT NULL,
      detail VARCHAR(500),
      updated_at VARCHAR(32) NOT NULL,
      PRIMARY KEY (tracked_id, recipient),
      FOREIGN KEY (tracked_id) REFERENCES rabbitmail_tracked_messages(id) ON DELETE CASCADE
    )
  `;
	await database`ALTER TABLE rabbitmail_scheduled_messages ADD COLUMN tracked INTEGER NOT NULL DEFAULT 0`;
	await database`
    CREATE TABLE IF NOT EXISTS rabbitmail_webhooks (
      id VARCHAR(64) PRIMARY KEY,
      account_id VARCHAR(64) NOT NULL,
      url VARCHAR(2048) NOT NULL,
      secret_envelope TEXT NOT NULL,
      created_at VARCHAR(32) NOT NULL,
      last_attempt_at VARCHAR(32),
      last_result VARCHAR(500),
      FOREIGN KEY (account_id) REFERENCES rabbitmail_accounts(id) ON DELETE CASCADE
    )
  `;
	await database`
    CREATE INDEX IF NOT EXISTS rabbitmail_webhooks_account
    ON rabbitmail_webhooks (account_id)
  `;
	await database`
    CREATE TABLE IF NOT EXISTS rabbitmail_webhook_events (
      id VARCHAR(64) PRIMARY KEY,
      webhook_id VARCHAR(64) NOT NULL,
      payload TEXT NOT NULL,
      attempts INTEGER NOT NULL,
      next_attempt_at VARCHAR(32) NOT NULL,
      lease_until VARCHAR(32),
      created_at VARCHAR(32) NOT NULL,
      FOREIGN KEY (webhook_id) REFERENCES rabbitmail_webhooks(id) ON DELETE CASCADE
    )
  `;
	await database`
    CREATE INDEX IF NOT EXISTS rabbitmail_webhook_events_due
    ON rabbitmail_webhook_events (next_attempt_at)
  `;
}

async function addDmarcReports(database: SQL): Promise<void> {
	await database`
    CREATE TABLE IF NOT EXISTS rabbitmail_dmarc_reports (
      id VARCHAR(64) PRIMARY KEY,
      domain_id VARCHAR(64) NOT NULL,
      organization VARCHAR(200) NOT NULL,
      report_id VARCHAR(200) NOT NULL,
      policy VARCHAR(16) NOT NULL,
      begin_at VARCHAR(32) NOT NULL,
      end_at VARCHAR(32) NOT NULL,
      received_at VARCHAR(32) NOT NULL,
      UNIQUE (domain_id, organization, report_id),
      FOREIGN KEY (domain_id) REFERENCES rabbitmail_domains(id) ON DELETE CASCADE
    )
  `;
	await database`
    CREATE INDEX IF NOT EXISTS rabbitmail_dmarc_reports_domain_end
    ON rabbitmail_dmarc_reports (domain_id, end_at)
  `;
	await database`
    CREATE TABLE IF NOT EXISTS rabbitmail_dmarc_records (
      report_id VARCHAR(64) NOT NULL,
      position INTEGER NOT NULL,
      source_ip VARCHAR(45) NOT NULL,
      message_count BIGINT NOT NULL,
      disposition VARCHAR(16) NOT NULL,
      dkim VARCHAR(8) NOT NULL,
      spf VARCHAR(8) NOT NULL,
      header_from VARCHAR(253) NOT NULL,
      dkim_domains VARCHAR(1300) NOT NULL,
      spf_domain VARCHAR(253) NOT NULL,
      PRIMARY KEY (report_id, position),
      FOREIGN KEY (report_id) REFERENCES rabbitmail_dmarc_reports(id) ON DELETE CASCADE
    )
  `;
}

async function addPublicEndpointChecks(database: SQL): Promise<void> {
	await database`
    CREATE TABLE IF NOT EXISTS rabbitmail_domain_endpoint_checks (
      domain_id VARCHAR(64) PRIMARY KEY,
      checked_at VARCHAR(32) NOT NULL,
      results TEXT NOT NULL,
      FOREIGN KEY (domain_id) REFERENCES rabbitmail_domains(id) ON DELETE CASCADE
    )
  `;
}

async function addRemindersAndSnooze(database: SQL): Promise<void> {
	await database`
    CREATE TABLE IF NOT EXISTS rabbitmail_snoozed_messages (
      account_id VARCHAR(64) NOT NULL,
      record_id VARCHAR(64) NOT NULL,
      wake_at VARCHAR(32) NOT NULL,
      return_mailbox VARCHAR(255) NOT NULL,
      woke_at VARCHAR(32),
      created_at VARCHAR(32) NOT NULL,
      PRIMARY KEY (account_id, record_id),
      FOREIGN KEY (account_id) REFERENCES rabbitmail_accounts(id) ON DELETE CASCADE
    )
  `;
	await database`
    CREATE INDEX IF NOT EXISTS rabbitmail_snoozed_messages_wake
    ON rabbitmail_snoozed_messages (woke_at, wake_at)
  `;
	await database`
    CREATE TABLE IF NOT EXISTS rabbitmail_follow_ups (
      account_id VARCHAR(64) NOT NULL,
      message_hash VARCHAR(64) NOT NULL,
      remind_at VARCHAR(32) NOT NULL,
      due_at VARCHAR(32),
      created_at VARCHAR(32) NOT NULL,
      PRIMARY KEY (account_id, message_hash),
      FOREIGN KEY (account_id) REFERENCES rabbitmail_accounts(id) ON DELETE CASCADE
    )
  `;
	await database`
    CREATE INDEX IF NOT EXISTS rabbitmail_follow_ups_remind
    ON rabbitmail_follow_ups (due_at, remind_at)
  `;
}

async function addSecurityLog(database: SQL): Promise<void> {
	await database`
    CREATE TABLE IF NOT EXISTS rabbitmail_sign_ins (
      account_id VARCHAR(64) NOT NULL,
      device_key VARCHAR(80) NOT NULL,
      kind VARCHAR(16) NOT NULL,
      label VARCHAR(120) NOT NULL,
      protocols VARCHAR(64) NOT NULL,
      address VARCHAR(64) NOT NULL,
      first_at VARCHAR(32) NOT NULL,
      last_at VARCHAR(32) NOT NULL,
      PRIMARY KEY (account_id, device_key),
      FOREIGN KEY (account_id) REFERENCES rabbitmail_accounts(id) ON DELETE CASCADE
    )
  `;
	await database`
    CREATE INDEX IF NOT EXISTS rabbitmail_sign_ins_last
    ON rabbitmail_sign_ins (last_at)
  `;
	await database`
    CREATE TABLE IF NOT EXISTS rabbitmail_sign_in_failures (
      account_id VARCHAR(64) NOT NULL,
      day VARCHAR(10) NOT NULL,
      protocol VARCHAR(16) NOT NULL,
      attempts INTEGER NOT NULL,
      address VARCHAR(64) NOT NULL,
      last_at VARCHAR(32) NOT NULL,
      PRIMARY KEY (account_id, day, protocol),
      FOREIGN KEY (account_id) REFERENCES rabbitmail_accounts(id) ON DELETE CASCADE
    )
  `;
	await database`
    CREATE INDEX IF NOT EXISTS rabbitmail_sign_in_failures_day
    ON rabbitmail_sign_in_failures (day)
  `;
	await database`
    CREATE TABLE IF NOT EXISTS rabbitmail_audit_log (
      id VARCHAR(36) PRIMARY KEY,
      created_at VARCHAR(32) NOT NULL,
      actor_kind VARCHAR(16) NOT NULL,
      actor VARCHAR(320) NOT NULL,
      action VARCHAR(80) NOT NULL,
      target VARCHAR(320) NOT NULL,
      address VARCHAR(64) NOT NULL
    )
  `;
	await database`
    CREATE INDEX IF NOT EXISTS rabbitmail_audit_log_created
    ON rabbitmail_audit_log (created_at)
  `;
}

async function addSharedMailboxes(database: SQL): Promise<void> {
	await database`
    CREATE TABLE IF NOT EXISTS rabbitmail_shared_mailboxes (
      account_id VARCHAR(64) PRIMARY KEY,
      show_member_name INTEGER NOT NULL,
      created_by VARCHAR(320) NOT NULL,
      created_at VARCHAR(32) NOT NULL,
      FOREIGN KEY (account_id) REFERENCES rabbitmail_accounts(id) ON DELETE CASCADE
    )
  `;
	await database`
    CREATE TABLE IF NOT EXISTS rabbitmail_shared_mailbox_members (
      shared_account_id VARCHAR(64) NOT NULL,
      member_account_id VARCHAR(64) NOT NULL,
      role VARCHAR(16) NOT NULL,
      notify INTEGER NOT NULL,
      added_by VARCHAR(320) NOT NULL,
      created_at VARCHAR(32) NOT NULL,
      PRIMARY KEY (shared_account_id, member_account_id),
      FOREIGN KEY (shared_account_id) REFERENCES rabbitmail_shared_mailboxes(account_id) ON DELETE CASCADE,
      FOREIGN KEY (member_account_id) REFERENCES rabbitmail_accounts(id) ON DELETE CASCADE
    )
  `;
	await database`
    CREATE INDEX IF NOT EXISTS rabbitmail_shared_mailbox_members_member
    ON rabbitmail_shared_mailbox_members (member_account_id)
  `;
	await database`
    CREATE TABLE IF NOT EXISTS rabbitmail_shared_activity (
      id VARCHAR(36) PRIMARY KEY,
      shared_account_id VARCHAR(64) NOT NULL,
      member VARCHAR(320) NOT NULL,
      action VARCHAR(32) NOT NULL,
      target_kind VARCHAR(16) NOT NULL,
      target VARCHAR(255) NOT NULL,
      created_at VARCHAR(32) NOT NULL,
      FOREIGN KEY (shared_account_id) REFERENCES rabbitmail_shared_mailboxes(account_id) ON DELETE CASCADE
    )
  `;
	await database`
    CREATE INDEX IF NOT EXISTS rabbitmail_shared_activity_mailbox
    ON rabbitmail_shared_activity (shared_account_id, created_at)
  `;
	await database`ALTER TABLE rabbitmail_sessions ADD COLUMN delegate_of VARCHAR(64)`;
	await database`
    CREATE INDEX IF NOT EXISTS rabbitmail_sessions_delegate
    ON rabbitmail_sessions (delegate_of)
  `;
}

async function addDelegatedSessionParents(database: SQL): Promise<void> {
	await database`ALTER TABLE rabbitmail_sessions ADD COLUMN delegate_parent VARCHAR(64)`;
	await database`
    CREATE INDEX IF NOT EXISTS rabbitmail_sessions_delegate_parent
    ON rabbitmail_sessions (delegate_parent)
  `;
}

async function addMailTrace(database: SQL): Promise<void> {
	await database`
    CREATE TABLE IF NOT EXISTS rabbitmail_mail_trace (
      id VARCHAR(36) PRIMARY KEY,
      created_at VARCHAR(32) NOT NULL,
      direction VARCHAR(8) NOT NULL,
      result VARCHAR(16) NOT NULL,
      sender VARCHAR(320) NOT NULL,
      recipients VARCHAR(2000) NOT NULL,
      remote VARCHAR(64) NOT NULL,
      helo VARCHAR(255) NOT NULL,
      tls INTEGER,
      via VARCHAR(255) NOT NULL,
      message_id VARCHAR(64) NOT NULL,
      bytes INTEGER,
      rating VARCHAR(16) NOT NULL,
      attempt INTEGER,
      detail VARCHAR(500) NOT NULL
    )
  `;
	await database`
    CREATE INDEX IF NOT EXISTS rabbitmail_mail_trace_created
    ON rabbitmail_mail_trace (created_at)
  `;
}

async function addMetricsSettings(database: SQL): Promise<void> {
	await database`
    CREATE TABLE IF NOT EXISTS rabbitmail_metrics_settings (
      id VARCHAR(16) PRIMARY KEY,
      enabled INTEGER NOT NULL,
      require_token INTEGER NOT NULL,
      groups_json VARCHAR(500) NOT NULL,
      token_hash VARCHAR(64),
      token_created_at VARCHAR(32),
      updated_at VARCHAR(32) NOT NULL
    )
  `;
}

async function addPasskeys(database: SQL): Promise<void> {
	await database`
    CREATE TABLE IF NOT EXISTS rabbitmail_passkeys (
      id VARCHAR(64) PRIMARY KEY,
      account_id VARCHAR(64),
      administrator_id VARCHAR(64),
      credential_id VARCHAR(255) NOT NULL UNIQUE,
      public_key VARCHAR(2048) NOT NULL,
      algorithm INTEGER NOT NULL,
      sign_count BIGINT NOT NULL,
      transports VARCHAR(100) NOT NULL,
      rp_id VARCHAR(255) NOT NULL,
      label VARCHAR(64) NOT NULL,
      backed_up INTEGER NOT NULL,
      created_at VARCHAR(32) NOT NULL,
      last_used_at VARCHAR(32),
      FOREIGN KEY (account_id) REFERENCES rabbitmail_accounts(id) ON DELETE CASCADE,
      FOREIGN KEY (administrator_id) REFERENCES rabbitmail_administrators(id) ON DELETE CASCADE
    )
  `;
	await database`CREATE INDEX IF NOT EXISTS rabbitmail_passkeys_account ON rabbitmail_passkeys (account_id)`;
	await database`CREATE INDEX IF NOT EXISTS rabbitmail_passkeys_administrator ON rabbitmail_passkeys (administrator_id)`;
}

async function addAdminTokens(database: SQL): Promise<void> {
	await database`
    CREATE TABLE IF NOT EXISTS rabbitmail_admin_tokens (
      id VARCHAR(64) PRIMARY KEY,
      administrator_id VARCHAR(64) NOT NULL,
      name VARCHAR(64) NOT NULL,
      token_hash VARCHAR(64) NOT NULL UNIQUE,
      prefix VARCHAR(16) NOT NULL,
      scopes VARCHAR(255) NOT NULL,
      allowed_addresses VARCHAR(1024) NOT NULL,
      created_at VARCHAR(32) NOT NULL,
      expires_at VARCHAR(32),
      last_used_at VARCHAR(32),
      last_used_address VARCHAR(64),
      FOREIGN KEY (administrator_id) REFERENCES rabbitmail_administrators(id) ON DELETE CASCADE
    )
  `;
	await database`CREATE INDEX IF NOT EXISTS rabbitmail_admin_tokens_administrator ON rabbitmail_admin_tokens (administrator_id)`;
}

async function addLabels(database: SQL): Promise<void> {
	await database`
    CREATE TABLE IF NOT EXISTS rabbitmail_labels (
      account_id VARCHAR(64) NOT NULL,
      keyword VARCHAR(64) NOT NULL,
      name VARCHAR(64) NOT NULL,
      color VARCHAR(7) NOT NULL,
      created_at VARCHAR(32) NOT NULL,
      updated_at VARCHAR(32) NOT NULL,
      PRIMARY KEY (account_id, keyword),
      FOREIGN KEY (account_id) REFERENCES rabbitmail_accounts(id) ON DELETE CASCADE
    )
  `;
}

async function addApiKeyScopes(database: SQL): Promise<void> {
	await database`ALTER TABLE rabbitmail_api_keys ADD COLUMN scopes VARCHAR(64) NOT NULL DEFAULT 'send'`;
}

async function addWebhookEvents(database: SQL): Promise<void> {
	await database`ALTER TABLE rabbitmail_webhooks ADD COLUMN events VARCHAR(64) NOT NULL DEFAULT 'delivery'`;
}

async function addApiKeyLimits(database: SQL): Promise<void> {
	await database`ALTER TABLE rabbitmail_api_keys ADD COLUMN allowed_addresses VARCHAR(1024) NOT NULL DEFAULT ''`;
	await database`ALTER TABLE rabbitmail_api_keys ADD COLUMN expires_at VARCHAR(32)`;
	await database`ALTER TABLE rabbitmail_api_keys ADD COLUMN last_used_address VARCHAR(64)`;
}

async function addAdminWebhooks(database: SQL): Promise<void> {
	await database`
    CREATE TABLE IF NOT EXISTS rabbitmail_admin_webhooks (
      id VARCHAR(64) PRIMARY KEY,
      owner_id VARCHAR(64) NOT NULL,
      url VARCHAR(2048) NOT NULL,
      secret_envelope TEXT NOT NULL,
      events VARCHAR(128) NOT NULL,
      created_at VARCHAR(32) NOT NULL,
      last_attempt_at VARCHAR(32),
      last_result VARCHAR(500)
    )
  `;
	await database`
    CREATE TABLE IF NOT EXISTS rabbitmail_admin_webhook_events (
      id VARCHAR(64) PRIMARY KEY,
      webhook_id VARCHAR(64) NOT NULL,
      payload TEXT NOT NULL,
      attempts INTEGER NOT NULL,
      next_attempt_at VARCHAR(32) NOT NULL,
      lease_until VARCHAR(32),
      created_at VARCHAR(32) NOT NULL,
      FOREIGN KEY (webhook_id) REFERENCES rabbitmail_admin_webhooks(id) ON DELETE CASCADE
    )
  `;
	await database`
    CREATE INDEX IF NOT EXISTS rabbitmail_admin_webhook_events_due
    ON rabbitmail_admin_webhook_events (next_attempt_at)
  `;
	await database`
    CREATE TABLE IF NOT EXISTS rabbitmail_server_alerts (
      alert_key VARCHAR(400) PRIMARY KEY,
      event VARCHAR(64) NOT NULL,
      data TEXT NOT NULL,
      started_at VARCHAR(32) NOT NULL
    )
  `;
}

async function addSingleSignOn(database: SQL): Promise<void> {
	await database`
    CREATE TABLE IF NOT EXISTS rabbitmail_sso_providers (
      id VARCHAR(64) PRIMARY KEY,
      name VARCHAR(64) NOT NULL,
      issuer VARCHAR(2048) NOT NULL,
      client_id VARCHAR(512) NOT NULL,
      client_secret_envelope TEXT,
      audience VARCHAR(16) NOT NULL,
      domains TEXT NOT NULL,
      enabled INTEGER NOT NULL,
      created_at VARCHAR(32) NOT NULL,
      updated_at VARCHAR(32) NOT NULL
    )
  `;
	await database`
    CREATE TABLE IF NOT EXISTS rabbitmail_sso_identities (
      id VARCHAR(64) PRIMARY KEY,
      provider_id VARCHAR(64) NOT NULL,
      account_id VARCHAR(64),
      administrator_id VARCHAR(64),
      subject VARCHAR(255) NOT NULL,
      label VARCHAR(320) NOT NULL,
      created_at VARCHAR(32) NOT NULL,
      last_used_at VARCHAR(32),
      FOREIGN KEY (provider_id) REFERENCES rabbitmail_sso_providers(id) ON DELETE CASCADE,
      FOREIGN KEY (account_id) REFERENCES rabbitmail_accounts(id) ON DELETE CASCADE,
      FOREIGN KEY (administrator_id) REFERENCES rabbitmail_administrators(id) ON DELETE CASCADE
    )
  `;
	await database`
    CREATE UNIQUE INDEX IF NOT EXISTS rabbitmail_sso_identities_account_subject
    ON rabbitmail_sso_identities (provider_id, subject) WHERE account_id IS NOT NULL
  `;
	await database`
    CREATE UNIQUE INDEX IF NOT EXISTS rabbitmail_sso_identities_administrator_subject
    ON rabbitmail_sso_identities (provider_id, subject) WHERE administrator_id IS NOT NULL
  `;
	await database`
    CREATE UNIQUE INDEX IF NOT EXISTS rabbitmail_sso_identities_account
    ON rabbitmail_sso_identities (provider_id, account_id) WHERE account_id IS NOT NULL
  `;
	await database`
    CREATE UNIQUE INDEX IF NOT EXISTS rabbitmail_sso_identities_administrator
    ON rabbitmail_sso_identities (provider_id, administrator_id) WHERE administrator_id IS NOT NULL
  `;
	await database`
    CREATE TABLE IF NOT EXISTS rabbitmail_sso_logins (
      id_hash VARCHAR(64) PRIMARY KEY,
      provider_id VARCHAR(64) NOT NULL,
      kind VARCHAR(16) NOT NULL,
      purpose VARCHAR(8) NOT NULL,
      owner_id VARCHAR(64),
      pending TEXT,
      challenge VARCHAR(64) NOT NULL,
      return_to VARCHAR(2048) NOT NULL,
      handoff_hash VARCHAR(64),
      subject VARCHAR(255),
      provider_session VARCHAR(255),
      expires_at VARCHAR(32) NOT NULL,
      FOREIGN KEY (provider_id) REFERENCES rabbitmail_sso_providers(id) ON DELETE CASCADE
    )
  `;
	await database`
    CREATE UNIQUE INDEX IF NOT EXISTS rabbitmail_sso_logins_handoff
    ON rabbitmail_sso_logins (handoff_hash)
  `;
	await database`
    CREATE TABLE IF NOT EXISTS rabbitmail_sso_sessions (
      session_hash VARCHAR(64) PRIMARY KEY,
      kind VARCHAR(16) NOT NULL,
      provider_id VARCHAR(64) NOT NULL,
      subject VARCHAR(255) NOT NULL,
      provider_session VARCHAR(255),
      expires_at VARCHAR(32) NOT NULL,
      FOREIGN KEY (provider_id) REFERENCES rabbitmail_sso_providers(id) ON DELETE CASCADE
    )
  `;
	await database`
    CREATE INDEX IF NOT EXISTS rabbitmail_sso_sessions_subject
    ON rabbitmail_sso_sessions (provider_id, subject)
  `;
}

async function addSuppressionList(database: SQL): Promise<void> {
	await database`
    CREATE TABLE IF NOT EXISTS rabbitmail_suppressions (
      account_id VARCHAR(64) NOT NULL,
      recipient VARCHAR(320) NOT NULL,
      reason VARCHAR(16) NOT NULL,
      detail VARCHAR(500),
      created_at VARCHAR(32) NOT NULL,
      PRIMARY KEY (account_id, recipient),
      FOREIGN KEY (account_id) REFERENCES rabbitmail_accounts(id) ON DELETE CASCADE
    )
  `;
	await database`
    CREATE INDEX IF NOT EXISTS rabbitmail_tracked_messages_header
    ON rabbitmail_tracked_messages (header_message_id)
  `;
}

async function addSendClaims(database: SQL): Promise<void> {
	await database`
    CREATE TABLE IF NOT EXISTS rabbitmail_send_claims (
      account_id VARCHAR(64) NOT NULL,
      key_hash VARCHAR(64) NOT NULL,
      claimed_at VARCHAR(32) NOT NULL,
      sent_at VARCHAR(32),
      expires_at VARCHAR(32) NOT NULL,
      PRIMARY KEY (account_id, key_hash),
      FOREIGN KEY (account_id) REFERENCES rabbitmail_accounts(id) ON DELETE CASCADE
    )
  `;
	await database`
    CREATE INDEX IF NOT EXISTS rabbitmail_send_claims_expiry
    ON rabbitmail_send_claims (expires_at)
  `;
}

async function addServerStats(database: SQL): Promise<void> {
	await database`
    CREATE TABLE IF NOT EXISTS rabbitmail_server_stats (
      bucket BIGINT NOT NULL,
      name VARCHAR(48) NOT NULL,
      value BIGINT NOT NULL,
      PRIMARY KEY (bucket, name)
    )
  `;
}

async function addJmapContacts(database: SQL): Promise<void> {
	await database`ALTER TABLE rabbitmail_jmap_states ADD COLUMN contact_seq BIGINT NOT NULL DEFAULT 0`;
}

async function addJmapCalendars(database: SQL): Promise<void> {
	await database`ALTER TABLE rabbitmail_calendars ADD COLUMN settings TEXT`;
	await database`ALTER TABLE rabbitmail_jmap_states ADD COLUMN calendar_seq BIGINT NOT NULL DEFAULT 0`;
	await database`ALTER TABLE rabbitmail_jmap_states ADD COLUMN event_seq BIGINT NOT NULL DEFAULT 0`;
	await database`
    CREATE TABLE IF NOT EXISTS rabbitmail_calendar_alerts (
      event_id VARCHAR(64) NOT NULL,
      alert_id VARCHAR(255) NOT NULL,
      account_id VARCHAR(64) NOT NULL,
      recurrence_id VARCHAR(32),
      action VARCHAR(16) NOT NULL,
      trigger_at VARCHAR(32) NOT NULL,
      PRIMARY KEY (event_id, alert_id),
      FOREIGN KEY (event_id) REFERENCES rabbitmail_calendar_events(id) ON DELETE CASCADE
    )
  `;
	await database`CREATE INDEX IF NOT EXISTS rabbitmail_calendar_alerts_due ON rabbitmail_calendar_alerts (trigger_at)`;
	await database`
    INSERT INTO rabbitmail_calendar_alerts (event_id, alert_id, account_id, recurrence_id, action, trigger_at)
    SELECT rabbitmail_calendar_events.id, ${""}, rabbitmail_calendar_events.account_id, NULL, ${""}, ${new Date().toISOString()}
    FROM rabbitmail_calendar_events
    JOIN rabbitmail_calendars ON rabbitmail_calendars.id = rabbitmail_calendar_events.calendar_id
    WHERE rabbitmail_calendars.kind = ${"hosted"} AND rabbitmail_calendar_events.ical LIKE ${"%BEGIN:VALARM%"}
  `;
}

async function addJmap(database: SQL): Promise<void> {
	await database`ALTER TABLE rabbitmail_imap_mailboxes ADD COLUMN mailbox_id VARCHAR(32) NOT NULL DEFAULT ''`;
	await database`
    CREATE TABLE IF NOT EXISTS rabbitmail_jmap_states (
      account_id VARCHAR(64) PRIMARY KEY,
      seq BIGINT NOT NULL,
      email_seq BIGINT NOT NULL,
      mailbox_seq BIGINT NOT NULL,
      thread_seq BIGINT NOT NULL,
      submission_seq BIGINT NOT NULL,
      floor_seq BIGINT NOT NULL,
      FOREIGN KEY (account_id) REFERENCES rabbitmail_accounts(id) ON DELETE CASCADE
    )
  `;
	await database`
    CREATE TABLE IF NOT EXISTS rabbitmail_jmap_changes (
      account_id VARCHAR(64) NOT NULL,
      seq BIGINT NOT NULL,
      kind VARCHAR(1) NOT NULL,
      object_id VARCHAR(64) NOT NULL,
      action VARCHAR(1) NOT NULL,
      mailbox_id VARCHAR(32),
      created_at VARCHAR(32) NOT NULL,
      PRIMARY KEY (account_id, seq),
      FOREIGN KEY (account_id) REFERENCES rabbitmail_accounts(id) ON DELETE CASCADE
    )
  `;
	await database`
    CREATE INDEX IF NOT EXISTS rabbitmail_jmap_changes_age
    ON rabbitmail_jmap_changes (created_at)
  `;
	await database`
    CREATE TABLE IF NOT EXISTS rabbitmail_jmap_threads (
      account_id VARCHAR(64) NOT NULL,
      record_id VARCHAR(64) NOT NULL,
      thread_id VARCHAR(64) NOT NULL,
      PRIMARY KEY (account_id, record_id),
      FOREIGN KEY (account_id) REFERENCES rabbitmail_accounts(id) ON DELETE CASCADE
    )
  `;
	await database`
    CREATE INDEX IF NOT EXISTS rabbitmail_jmap_threads_thread
    ON rabbitmail_jmap_threads (account_id, thread_id)
  `;
	await database`
    CREATE TABLE IF NOT EXISTS rabbitmail_jmap_thread_keys (
      account_id VARCHAR(64) NOT NULL,
      digest VARCHAR(64) NOT NULL,
      thread_id VARCHAR(64) NOT NULL,
      PRIMARY KEY (account_id, digest),
      FOREIGN KEY (account_id) REFERENCES rabbitmail_accounts(id) ON DELETE CASCADE
    )
  `;
	await database`
    CREATE INDEX IF NOT EXISTS rabbitmail_jmap_thread_keys_thread
    ON rabbitmail_jmap_thread_keys (account_id, thread_id)
  `;
	await database`
    CREATE TABLE IF NOT EXISTS rabbitmail_jmap_submissions (
      id VARCHAR(64) PRIMARY KEY,
      account_id VARCHAR(64) NOT NULL,
      email_id VARCHAR(64) NOT NULL,
      thread_id VARCHAR(64) NOT NULL,
      identity_id VARCHAR(64) NOT NULL,
      send_at VARCHAR(32) NOT NULL,
      FOREIGN KEY (account_id) REFERENCES rabbitmail_accounts(id) ON DELETE CASCADE
    )
  `;
	await database`
    CREATE INDEX IF NOT EXISTS rabbitmail_jmap_submissions_account
    ON rabbitmail_jmap_submissions (account_id, send_at)
  `;
}

export const MIGRATIONS: Migration[] = [
	{ version: 1, name: "baseline", apply: createBaselineSchema },
	{ version: 2, name: "administrator two-factor", apply: addAdministratorTwoFactor },
	{ version: 3, name: "edge servers", apply: addEdgeServers },
	{ version: 4, name: "edge sending", apply: addEdgeSending },
	{ version: 5, name: "edge holding", apply: addEdgeHolding },
	{ version: 6, name: "account two-factor", apply: addAccountTwoFactor },
	{ version: 7, name: "transport security", apply: addTransportSecurity },
	{ version: 8, name: "mail routing", apply: addMailRouting },
	{ version: 9, name: "webmail", apply: addWebmail },
	{ version: 10, name: "imap import", apply: addImapImport },
	{ version: 11, name: "mail filters", apply: addMailFilters },
	{ version: 12, name: "mailbox date index", apply: addMailboxDateIndex },
	{ version: 13, name: "calendars", apply: addCalendars },
	{ version: 14, name: "certificates", apply: addCertificates },
	{ version: 15, name: "alternative domains", apply: addAlternativeDomains },
	{ version: 16, name: "openpgp keys", apply: addOpenPgpKeys },
	{ version: 17, name: "scheduled messages", apply: addScheduledMessages },
	{ version: 18, name: "DKIM selector transition", apply: addDkimLegacySelector },
	{ version: 19, name: "optional inbound DANE hosts", apply: addDaneHosts },
	{ version: 20, name: "account display names", apply: addAccountDisplayName },
	{ version: 21, name: "mail account auto sync", apply: addMailAccountAutoSync },
	{ version: 22, name: "push notifications", apply: addPushNotifications },
	{ version: 23, name: "connected account message state", apply: addMailAccountMessages },
	{ version: 24, name: "contacts", apply: addContacts },
	{ version: 25, name: "private aliases", apply: addPrivateAliases },
	{ version: 26, name: "protected messages", apply: addProtectedMessages },
	{ version: 27, name: "send API keys", apply: addSendApiKeys },
	{ version: 28, name: "delivery tracking and webhooks", apply: addDeliveryTracking },
	{ version: 29, name: "DMARC reports", apply: addDmarcReports },
	{ version: 30, name: "public endpoint checks", apply: addPublicEndpointChecks },
	{ version: 31, name: "snooze and follow-up reminders", apply: addRemindersAndSnooze },
	{ version: 32, name: "sign-in history and audit log", apply: addSecurityLog },
	{ version: 33, name: "shared mailboxes", apply: addSharedMailboxes },
	{ version: 34, name: "delegated session parents", apply: addDelegatedSessionParents },
	{ version: 35, name: "mail trace", apply: addMailTrace },
	{ version: 36, name: "metrics", apply: addMetricsSettings },
	{ version: 37, name: "passkeys", apply: addPasskeys },
	{ version: 38, name: "admin API tokens", apply: addAdminTokens },
	{ version: 39, name: "labels", apply: addLabels },
	{ version: 40, name: "API key scopes", apply: addApiKeyScopes },
	{ version: 41, name: "webhook events", apply: addWebhookEvents },
	{ version: 42, name: "API key limits", apply: addApiKeyLimits },
	{ version: 43, name: "admin webhooks", apply: addAdminWebhooks },
	{ version: 44, name: "single sign-on", apply: addSingleSignOn },
	{ version: 45, name: "suppression list", apply: addSuppressionList },
	{ version: 46, name: "send claims", apply: addSendClaims },
	{ version: 47, name: "JMAP", apply: addJmap },
	{ version: 48, name: "JMAP contacts", apply: addJmapContacts },
	{ version: 49, name: "JMAP calendars", apply: addJmapCalendars },
	{ version: 50, name: "server statistics", apply: addServerStats },
];

export async function appliedSchemaVersions(database: SQL): Promise<number[]> {
	const rows = await database<MigrationRow[]>`
    SELECT version FROM rabbitmail_schema_migrations ORDER BY version ASC
  `;
	return rows.map((row) => Number(row.version));
}

export async function initializeDatabase(database: SQL, migrations: Migration[] = MIGRATIONS): Promise<void> {
	await database`
    CREATE TABLE IF NOT EXISTS rabbitmail_schema_migrations (
      version INTEGER PRIMARY KEY,
      name VARCHAR(100) NOT NULL,
      applied_at VARCHAR(32) NOT NULL
    )
  `;
	const applied = new Set(await appliedSchemaVersions(database));
	const newest = Math.max(0, ...applied);
	const known = Math.max(0, ...migrations.map((migration) => migration.version));

	if (newest > known) {
		throw new Error(`Database schema version ${newest} is newer than this server supports (${known})`);
	}

	for (const migration of [...migrations].sort((left, right) => left.version - right.version)) {
		if (applied.has(migration.version)) {
			continue;
		}

		await database.begin(async (transaction) => {
			await migration.apply(transaction);
			await transaction`
        INSERT INTO rabbitmail_schema_migrations (version, name, applied_at)
        VALUES (${migration.version}, ${migration.name}, ${new Date().toISOString()})
      `;
		});
	}
}
