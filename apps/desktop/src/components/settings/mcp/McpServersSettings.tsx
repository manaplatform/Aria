import { useState } from 'react';
import { mcpJsonObject, mcpServerInput, type McpSettingsView, type McpToolReview } from '@aria/shared';
import { Button } from '../../ui';
import { SettingsDialog, SettingsSection, SettingsToggle } from '../components';
import { SettingsPage } from '../SettingsPage';
import { McpServerEditor } from './McpServerEditor';
import { useMcpSettings } from './useMcpSettings';

type Server = McpSettingsView['servers'][number];
type Definition = Server['definitions'][number];
const states = { idle: 'Idle', connecting: 'Connecting', connected: 'Connected', offline: 'Offline', 'auth-required': 'Authentication required', disabled: 'Disabled' };
const transports = { http: 'Streamable HTTP', sse: 'Legacy HTTP + SSE', stdio: 'Local stdio' };

export default function McpServersSettings() {
  const { view, busy, error, submit, refreshServers } = useMcpSettings();
  const [editor, setEditor] = useState<Server | 'new'>();
  const [deletion, setDeletion] = useState<Server>();
  const [test, setTest] = useState<{ server: Server; definition: Definition }>();
  const [args, setArgs] = useState('{}');
  const [testError, setTestError] = useState('');
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState('');
  const [transfer, setTransfer] = useState<'import' | 'export'>();
  const [json, setJson] = useState('');
  const [transferError, setTransferError] = useState('');
  const servers = view?.servers ?? [];
  const matches = servers.filter((server) => (!filter || server.status === filter) &&
    `${server.name} ${server.description} ${transports[server.transport]}`.toLowerCase().includes(query.trim().toLowerCase()));

  return (
    <SettingsPage title="MCP Servers" description="Connect external tools, resources and prompts to Aria.">
      <SettingsSection id="mcp-connections" title="Server inventory"
        description={view ? `${servers.filter(({ status }) => status === 'connected').length} connected · ${servers.reduce((count, item) => count + item.definitions.filter(({ kind, policy }) => kind === 'tool' && policy !== 'deny').length, 0)} tools discovered` : undefined}
        actions={<Button size="sm" disabled={busy} onClick={() => setEditor('new')}>Add server</Button>}>
        {view && <SettingsToggle label="Automatic MCP discovery" description="Let authorized models search MCP tools when relevant to a request."
          checked={view.automatic} disabled={busy} onChange={(enabled) => void submit({ action: 'automatic', enabled })} />}
        <div className="aria-connector-actions">
          <input type="search" aria-label="Search MCP servers" placeholder="Search servers" value={query} onChange={(event) => setQuery(event.target.value)} />
          <select aria-label="Filter MCP servers by status" value={filter} onChange={(event) => setFilter(event.target.value)}>
            <option value="">All statuses</option>
            {Object.entries(states).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
          </select>
          <Button size="sm" variant="secondary" disabled={busy} onClick={() => void refreshServers()}>Refresh MCP Servers</Button>
          <Button size="sm" variant="secondary" disabled={busy} onClick={() => { setTransfer('import'); setJson(''); setTransferError(''); }}>Import JSON</Button>
          <Button size="sm" variant="secondary" disabled={busy || !servers.length} onClick={() => {
            setTransfer('export'); setTransferError('');
            setJson(JSON.stringify({
              version: 1,
              configurations: servers.map((server) => ({
                ...mcpServerInput.strip().parse(server),
                ...(server.transport === 'stdio' && { args: [] }),
              })),
            }, null, 2));
          }}>Export JSON</Button>
        </div>
        {busy && <p role="status">Working with MCP servers…</p>}
        {view?.message && <p role="status">{view.message}</p>}
        {error && <p role="alert">{error}</p>}
        {view && !servers.length && <p>Add a server to discover its tools and review model access.</p>}
        {servers.length > 0 && !matches.length && <p>No servers match these filters.</p>}
      </SettingsSection>

      {matches.map((server) => (
        <SettingsSection key={server.id} title={server.name} description={`${transports[server.transport]} · ${states[server.status]}`}>
          {server.description && <p>{server.description}</p>}
          {server.protocol && <p>Protocol {server.protocol}</p>}
          <p>Inventory: {server.inventoryState} · {server.definitions.filter(({ kind }) => kind === 'tool').length} tools · Authentication: {server.auth.type === 'none' ? 'not configured' : server.status === 'auth-required' ? 'required' : server.status === 'connected' ? 'accepted' : 'not verified'} · Session: {server.status === 'connected' ? 'active' : 'inactive'}</p>
          {server.lastInventoryAt && <p>Last successful inventory refresh: {new Date(server.lastInventoryAt).toLocaleString()}</p>}
          {server.issue && <p role="status">{server.issue}</p>}
          <SettingsToggle label={`Enable ${server.name}`} checked={server.enabled} disabled={busy}
            onChange={(enabled) => void submit({ action: 'enable', id: server.id, enabled })} />
          {server.enabled && server.policy !== 'deny' && !server.authorized && <p>Authorize the primary model to use this server in chat.</p>}
          <div className="aria-connector-actions">
            <Button size="sm" disabled={busy} onClick={() => setEditor(server)}>Edit</Button>
            <Button size="sm" disabled={busy || !server.enabled} onClick={() => void submit({ action: 'connect', id: server.id })}>
              {server.status === 'auth-required' ? 'Sign in' : server.status === 'connected' ? 'Reconnect' : 'Test connection'}
            </Button>
            <Button size="sm" disabled={busy || !server.enabled} onClick={() => void submit({ action: 'refresh', id: server.id })}>Refresh tools</Button>
            <Button size="sm" disabled={busy || !server.enabled} onClick={() => void submit({
              action: server.authorized ? 'revoke-primary' : 'authorize-primary', id: server.id,
            })}>{server.authorized ? 'Revoke primary access' : 'Authorize primary model'}</Button>
            <Button size="sm" variant="danger" disabled={busy} onClick={() => setDeletion(server)}>Delete</Button>
          </div>
          {!!view?.models.some((model) => !model.primary) && <details>
            <summary>Delegated model permissions</summary>
            {view.models.filter((model) => !model.primary).map(({ connectionId, endpoint, model, label }) => {
              const actor = { connectionId, endpoint, model };
              const ref = actor.connectionId + '/' + actor.model;
              return <SettingsToggle key={ref} label={label}
                checked={view.modelGrants[server.id]?.includes(ref) ?? false} disabled={busy || !server.enabled}
                onChange={(allowed) => void submit({ action: 'model-access', id: server.id, actor, allowed })} />;
            })}
          </details>}
          <details>
            <summary>Tools, resources and prompts ({server.definitions.length})</summary>
            {!server.definitions.length && <p>Connect the server to inspect its inventory.</p>}
            {server.definitions.map((definition) => (
              <details key={definition.id}>
                <summary>{definition.name} · {definition.kind} · {definition.policy === 'read' ? 'Reviewed read' : definition.policy === 'deny' ? 'Disabled' : 'Requires approval'}</summary>
                <p>{definition.description}</p>
                <details><summary>Input schema</summary><pre className="overflow-x-auto">{JSON.stringify(definition.inputSchema, null, 2)}</pre></details>
                {definition.outputSchema !== undefined && <details><summary>Output schema</summary><pre className="overflow-x-auto">{JSON.stringify(definition.outputSchema, null, 2)}</pre></details>}
                <label className="aria-connector-select">Permission for {definition.name}
                  <select value={definition.policy} disabled={busy} onChange={(event) => void submit({
                    action: 'review', id: server.id, capability: definition.id, version: definition.revision,
                    policy: event.target.value as McpToolReview,
                  })}><option value="ask">Require approval</option><option value="read">Reviewed read</option><option value="deny">Deny</option></select>
                </label>
                <Button size="sm" disabled={busy || !server.authorized || definition.policy === 'deny'} onClick={() => {
                  setTest({ server, definition }); setArgs('{}'); setTestError('');
                }}>Test {definition.name}</Button>
              </details>
            ))}
          </details>
          <details><summary>Recent activity and diagnostics</summary>
            {server.activity.length === 0 ? <p>No recent activity.</p> : <ul>{server.activity.map((item, index) => (
              <li key={`${item.at}-${index}`}>{new Date(item.at).toLocaleTimeString()} · {item.event.replaceAll('.', ' ')} {item.durationMs !== undefined && `· ${item.durationMs} ms`}</li>
            ))}</ul>}
          </details>
        </SettingsSection>
      ))}
      {editor && view && <McpServerEditor server={editor === 'new' ? undefined : editor} credentials={view.credentials}
        busy={busy} notice={error || view.message} close={() => setEditor(undefined)} submit={submit} />}
      {deletion && <SettingsDialog open title={`Delete ${deletion.name}?`}
        description="Aria will disconnect the server and revoke its model and tool grants." confirmLabel="Delete server" busy={busy}
        onOpenChange={(open) => { if (!open) setDeletion(undefined); }} onConfirm={() => {
          void submit({ action: 'remove', id: deletion.id }).then((ok) => { if (ok) setDeletion(undefined); });
        }} />}
      {test && <SettingsDialog open title={`Test ${test.definition.name}`}
        description="This invokes the selected operation under the same permissions as chat." confirmLabel="Run test" variant="primary"
        busy={busy} onOpenChange={(open) => { if (!open) setTest(undefined); }} onConfirm={() => {
          try {
            const parsed = mcpJsonObject.parse(JSON.parse(args));
            setTestError('');
            void submit({ action: 'test-tool', id: test.server.id, capability: test.definition.id, version: test.definition.revision, args: parsed })
              .then(() => setTest(undefined));
          } catch { setTestError('Enter arguments as a JSON object.'); }
        }}>
        <label className="aria-connector-select">Arguments <textarea value={args} onChange={(event) => setArgs(event.target.value)} /></label>
        {testError && <p role="alert">{testError}</p>}
      </SettingsDialog>}
      {transfer && <SettingsDialog open title={transfer === 'import' ? 'Import MCP configuration' : 'Export MCP configuration'}
        description={transfer === 'import' ? 'Imported servers stay disabled until reviewed.' : 'Copy this configuration. Credential values, launch arguments, and permission grants are omitted.'}
        busy={busy} cancelLabel={transfer === 'export' ? 'Close' : 'Cancel'} variant="primary" confirmLabel="Import"
        onOpenChange={(open) => { if (!open) setTransfer(undefined); }} onConfirm={transfer === 'import' ? () => {
          try {
            if (json.length > 128_000) throw new Error('size');
            const raw = JSON.parse(json);
            const configurations = mcpServerInput.array().min(1).max(16).parse(raw.configurations);
            void submit({ action: 'import', configurations }).then(() => setTransfer(undefined));
          } catch { setTransferError('Enter a valid Aria MCP configuration export.'); }
        } : undefined}>
        <label className="aria-connector-select">Configuration JSON<textarea rows={10} value={json}
          readOnly={transfer === 'export'} onChange={(event) => setJson(event.target.value)} /></label>
        {transferError && <p role="alert">{transferError}</p>}
      </SettingsDialog>}
    </SettingsPage>
  );
}
