import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  mcpServerInput, type McpCredentialInput, type McpCredentialView,
  type McpServerInput, type McpToolReview,
} from '@aria/shared';
import type { SecretCipher } from '../provider-storage';
import { RuntimeError, type RuntimeStore } from '../runtime/store';

export function migrateMcp(db: DatabaseSync) {
  db.exec(`
    BEGIN IMMEDIATE;
    CREATE TABLE IF NOT EXISTS mcp_servers (
      id TEXT PRIMARY KEY, config TEXT NOT NULL, revision INTEGER NOT NULL,
      enabled INTEGER NOT NULL, address TEXT, executable TEXT, models TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS mcp_credentials (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, type TEXT NOT NULL,
      created INTEGER NOT NULL, updated INTEGER NOT NULL, expires INTEGER, sealed BLOB NOT NULL
    );
    CREATE TABLE IF NOT EXISTS mcp_credential_targets (
      credential TEXT NOT NULL REFERENCES mcp_credentials(id) ON DELETE CASCADE,
      target TEXT NOT NULL, PRIMARY KEY (credential, target)
    );
    CREATE TABLE IF NOT EXISTS mcp_oauth (
      server TEXT PRIMARY KEY REFERENCES mcp_servers(id) ON DELETE CASCADE,
      created INTEGER NOT NULL, updated INTEGER NOT NULL, expires INTEGER, sealed BLOB NOT NULL
    );
    CREATE TABLE IF NOT EXISTS mcp_reviews (
      server TEXT NOT NULL REFERENCES mcp_servers(id) ON DELETE CASCADE,
      capability TEXT NOT NULL, version TEXT NOT NULL, policy TEXT NOT NULL,
      PRIMARY KEY (server, capability)
    );
    CREATE TABLE IF NOT EXISTS mcp_options (id INTEGER PRIMARY KEY CHECK (id = 1), automatic INTEGER NOT NULL);
    PRAGMA user_version = 12;
    COMMIT;
  `);
}

type ServerRow = {
  id: string; config: string; revision: number; enabled: number;
  address: string | null; executable: string | null; models: string;
};
type CredentialRow = {
  id: string; name: string; type: McpCredentialView['type']; created: number; updated: number; expires: number | null;
};
export type SavedMcpServer = {
  id: string; config: McpServerInput; revision: number; enabled: boolean;
  address?: string; executable?: string; models: string[];
};

export function credentialReferences(config: McpServerInput) {
  const auth = config.auth;
  const headers = auth.type === 'headers' ? auth.headers.map(({ credential }) => credential)
    : auth.type === 'bearer' || auth.type === 'api-key' ? [auth.credential] : [];
  return new Set([...headers, ...config.environment.map(({ credential }) => credential)]);
}

export class McpStore {
  constructor(readonly runtime: RuntimeStore, private readonly cipher: SecretCipher) {}

  available() { return this.cipher.available(); }

  servers(): SavedMcpServer[] {
    if (!this.runtime.exists()) return [];
    const rows = this.runtime.db.prepare('SELECT * FROM mcp_servers ORDER BY rowid LIMIT 16').all() as ServerRow[];
    return rows.map((row) => ({
      id: row.id, config: mcpServerInput.parse(JSON.parse(row.config)), revision: row.revision,
      enabled: Boolean(row.enabled), address: row.address ?? undefined,
      executable: row.executable ?? undefined, models: JSON.parse(row.models) as string[],
    }));
  }

  find(id: string) { return this.servers().find((server) => server.id === id); }

  automatic() {
    return !this.runtime.exists() || this.runtime.db.prepare('SELECT automatic FROM mcp_options WHERE id = 1').get()?.automatic !== 0;
  }

  setAutomatic(enabled: boolean) {
    this.runtime.db.prepare('INSERT INTO mcp_options VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET automatic = excluded.automatic').run(+enabled);
  }

  save(server: SavedMcpServer) {
    this.runtime.db.prepare(`INSERT INTO mcp_servers VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET config=excluded.config, revision=excluded.revision,
      enabled=excluded.enabled, address=excluded.address, executable=excluded.executable, models=excluded.models`)
      .run(server.id, JSON.stringify(server.config), server.revision, +server.enabled,
        server.address ?? null, server.executable ?? null, JSON.stringify(server.models));
  }

  revokeReviews(id: string) {
    this.runtime.db.prepare('DELETE FROM mcp_reviews WHERE server = ?').run(id);
  }

  review(server: string, capability: string, version: string) {
    return (this.runtime.db.prepare('SELECT policy FROM mcp_reviews WHERE server = ? AND capability = ? AND version = ?')
      .get(server, capability, version)?.policy ?? 'ask') as McpToolReview;
  }

  setReview(server: string, capability: string, version: string, policy: McpToolReview) {
    this.runtime.db.prepare(`INSERT INTO mcp_reviews VALUES (?, ?, ?, ?) ON CONFLICT(server,capability)
      DO UPDATE SET version=excluded.version, policy=excluded.policy`).run(server, capability, version, policy);
  }

  remove(id: string) {
    this.runtime.db.exec('PRAGMA secure_delete = ON');
    this.runtime.db.prepare('DELETE FROM mcp_servers WHERE id = ?').run(id);
  }

  metadata(): McpCredentialView[] {
    if (!this.runtime.exists()) return [];
    const servers = this.servers();
    const rows = this.runtime.db.prepare('SELECT id, name, type, created, updated, expires FROM mcp_credentials ORDER BY created').all() as CredentialRow[];
    const oauth = this.runtime.db.prepare('SELECT server, created, updated, expires FROM mcp_oauth ORDER BY created').all();
    return [
      ...rows.map((row) => ({
        id: row.id, name: row.name, type: row.type, createdAt: row.created, updatedAt: row.updated,
        expiresAt: row.expires ?? undefined,
        services: servers.filter(({ config }) => credentialReferences(config).has(row.id)).map(({ config }) => config.name),
      })),
      ...oauth.flatMap((row) => {
        const server = servers.find(({ id }) => id === row.server);
        return server ? [{
          id: server.id, name: server.config.name, type: 'oauth' as const,
          createdAt: Number(row.created), updatedAt: Number(row.updated),
          expiresAt: row.expires == null ? undefined : Number(row.expires), services: [server.config.name],
        }] : [];
      }),
    ];
  }

  async seal(value: string) {
    if (!await this.cipher.available())
      throw new RuntimeError('PERMISSION_DENIED', 'MCP credentials require an available OS-backed credential store.');
    return this.cipher.encrypt(value);
  }

  private async unseal(blob: Uint8Array) {
    try {
      if (!await this.cipher.available()) throw new Error('locked');
      return (await this.cipher.decrypt(Buffer.from(blob))).result;
    } catch {
      throw new RuntimeError('PERMISSION_DENIED', 'Unlock your OS credential store to use this MCP server.');
    }
  }

  credentialTarget(id: string, target: string) {
    return Boolean(this.runtime.exists() && this.runtime.db.prepare(
      'SELECT 1 FROM mcp_credential_targets WHERE credential = ? AND target = ?',
    ).get(id, target));
  }

  bindCredential(id: string, target: string) {
    this.runtime.db.prepare('INSERT OR IGNORE INTO mcp_credential_targets VALUES (?, ?)').run(id, target);
  }

  async credential(id: string) {
    const row = this.runtime.db.prepare('SELECT sealed, expires FROM mcp_credentials WHERE id = ?').get(id);
    if (!(row?.sealed instanceof Uint8Array) || row.expires != null && Number(row.expires) <= Date.now())
      throw new RuntimeError('PERMISSION_DENIED', 'Add or replace the missing or expired MCP credential in Settings.');
    return this.unseal(row.sealed);
  }

  putCredential(input: McpCredentialInput, sealed: Buffer, id: string = randomUUID()) {
    const now = Date.now();
    this.runtime.db.prepare(`INSERT INTO mcp_credentials VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET name=excluded.name, type=excluded.type, updated=excluded.updated,
      expires=excluded.expires, sealed=excluded.sealed`)
      .run(id, input.name, input.type, now, now, input.expiresAt ?? null, sealed);
    return id;
  }

  deleteCredential(id: string) {
    this.runtime.db.exec('PRAGMA secure_delete = ON');
    this.runtime.db.prepare('DELETE FROM mcp_credentials WHERE id = ?').run(id);
    this.runtime.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  }

  async oauth(id: string) {
    const row = this.runtime.db.prepare('SELECT sealed FROM mcp_oauth WHERE server = ?').get(id);
    return row?.sealed instanceof Uint8Array ? this.unseal(row.sealed) : undefined;
  }

  saveOauth(server: string, sealed: Buffer, expires?: number) {
    this.runtime.db.prepare(`INSERT INTO mcp_oauth VALUES (?, ?, ?, ?, ?) ON CONFLICT(server)
      DO UPDATE SET sealed=excluded.sealed, updated=excluded.updated, expires=excluded.expires`)
      .run(server, Date.now(), Date.now(), expires ?? null, sealed);
  }

  deleteOauth(server: string) {
    this.runtime.db.exec('PRAGMA secure_delete = ON');
    this.runtime.db.prepare('DELETE FROM mcp_oauth WHERE server = ?').run(server);
  }
}
