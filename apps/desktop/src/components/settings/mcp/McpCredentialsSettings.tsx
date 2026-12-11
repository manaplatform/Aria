import { useState } from 'react';
import type { McpCredentialInput, McpCredentialView, McpSettingsCommand } from '@aria/shared';
import { Button } from '../../ui';
import { SettingsDialog, SettingsSection } from '../components';
import { SettingsPage } from '../SettingsPage';
import { useMcpSettings } from './useMcpSettings';

const labels = { bearer: 'Bearer token', 'api-key': 'API key', header: 'Custom header secret', environment: 'Environment secret', oauth: 'OAuth account' };
const date = (time: number) => new Date(time).toLocaleDateString();

function CredentialEditor({ existing, busy, close, submit }: {
  existing?: McpCredentialView;
  busy: boolean;
  close(): void;
  submit(input: McpSettingsCommand): Promise<boolean>;
}) {
  const [name, setName] = useState(existing?.name ?? '');
  const [type, setType] = useState<McpCredentialInput['type']>(existing?.type === 'oauth' ? 'bearer' : existing?.type ?? 'bearer');
  const [secret, setSecret] = useState('');
  const [expires, setExpires] = useState('');
  return <SettingsDialog open title={existing ? `Replace ${existing.name}` : 'Add credential'}
    description="Aria stores the secret with your operating system’s credential protection."
    variant="primary" busy={busy || !name.trim() || !secret} confirmLabel={existing ? 'Replace credential' : 'Save credential'}
    onOpenChange={(open) => { if (!open) close(); }}
    onConfirm={() => void submit({
      action: 'put-credential', id: existing?.id,
      credential: { name, secret, type, ...(expires && { expiresAt: new Date(expires + 'T23:59:59').getTime() }) },
    }).then((ok) => { if (ok) { setSecret(''); close(); } })}>
    <div className="aria-connector-options">
      <label className="aria-connector-select">Credential name<input autoFocus value={name} maxLength={120} onChange={(event) => setName(event.target.value)} /></label>
      <label className="aria-connector-select">Credential type<select value={type} disabled={Boolean(existing)} onChange={(event) => setType(event.target.value as McpCredentialInput['type'])}>
        {Object.entries(labels).filter(([type]) => type !== 'oauth').map(([key, label]) => <option key={key} value={key}>{label}</option>)}
      </select></label>
      <label className="aria-connector-select">Secret<input type="password" value={secret} autoComplete="off" maxLength={16_384} onChange={(event) => setSecret(event.target.value)} /></label>
      <label className="aria-connector-select">Expiration date (optional)<input type="date" value={expires} onChange={(event) => setExpires(event.target.value)} /></label>
    </div>
  </SettingsDialog>;
}

export default function McpCredentialsSettings() {
  const { view, busy, error, submit } = useMcpSettings();
  const [editor, setEditor] = useState<McpCredentialView | 'new'>();
  const [remove, setRemove] = useState<McpCredentialView>();
  return <SettingsPage title="Credentials & Tokens" description="Manage the encrypted credentials used by MCP servers.">
    <SettingsSection id="mcp-secrets" title="MCP credentials"
      actions={<Button size="sm" disabled={busy || !view?.secureStorage} onClick={() => setEditor('new')}>Add credential</Button>}>
      {busy && <p role="status">Loading credentials…</p>}
      {view && !view.secureStorage && <p role="status">Unlock your operating system’s credential store to manage secrets.</p>}
      {view?.message && <p role="status">{view.message}</p>}
      {error && <p role="alert">{error}</p>}
      {view?.credentials.length === 0 && <p>No credentials saved. Add a token here or sign in to an OAuth server from MCP Servers.</p>}
      {view?.credentials.map((credential) => (
        <SettingsSection key={credential.id} title={credential.name} description={labels[credential.type]}>
          <p>{credential.type === 'oauth' ? 'Connected account' : '••••••••'} · {credential.services.length ? credential.services.join(', ') : 'No associated servers'}</p>
          {credential.type !== 'oauth' && <details><summary>Credential reference</summary><code>{credential.id}</code></details>}
          <p>Created {date(credential.createdAt)} · Updated {date(credential.updatedAt)}{credential.expiresAt ? ` · Expires ${date(credential.expiresAt)}` : ''}</p>
          <div className="aria-connector-actions">
            {credential.type === 'oauth' ? <Button size="sm" disabled={busy} onClick={() => void submit({ action: 'connect', id: credential.id })}>Reconnect OAuth account</Button>
              : <Button size="sm" disabled={busy || !view.secureStorage} onClick={() => setEditor(credential)}>Replace or rotate secret</Button>}
            <Button size="sm" variant="danger" disabled={busy} onClick={() => setRemove(credential)}>Delete</Button>
          </div>
        </SettingsSection>
      ))}
    </SettingsSection>
    {editor && <CredentialEditor existing={editor === 'new' ? undefined : editor} busy={busy} close={() => setEditor(undefined)} submit={submit} />}
    {remove && <SettingsDialog open title={`Delete ${remove.name}?`} description="MCP servers that use this credential will need authorization again."
      confirmLabel="Delete credential" busy={busy} onOpenChange={(open) => { if (!open) setRemove(undefined); }} onConfirm={() =>
        void submit({ action: 'remove-credential', id: remove.id }).then((ok) => { if (ok) setRemove(undefined); })} />}
  </SettingsPage>;
}
