import { useState } from 'react';
import {
  mcpServerInput, type McpServerInput, type McpSettingsCommand, type McpSettingsView,
} from '@aria/shared';
import { Button } from '../../ui';
import { SettingsDialog } from '../components';

type Saved = McpSettingsView['servers'][number];
type Auth = McpServerInput['auth']['type'];
const empty = mcpServerInput.parse({ name: 'New MCP server', transport: 'http', policy: 'ask' });
const missing = '00000000-0000-4000-8000-000000000000';
const encode = (value: unknown) => JSON.stringify(value, null, 2);

export function McpServerEditor({ server, credentials, busy, notice, submit, close }: {
  server?: Saved;
  credentials: McpSettingsView['credentials'];
  busy: boolean;
  notice?: string;
  submit(command: McpSettingsCommand): Promise<boolean>;
  close(): void;
}) {
  const [config, setConfig] = useState(server ?? { ...empty, name: '' });
  const [mode, setMode] = useState<Auth>(server?.auth.type ?? 'none');
  const [args, setArgs] = useState(encode(server?.args ?? []));
  const [environment, setEnvironment] = useState(encode(server?.environment ?? []));
  const [headers, setHeaders] = useState(encode(server?.auth.type === 'headers' ? server.auth.headers : []));
  const [header, setHeader] = useState(server?.auth.type === 'api-key' ? server.auth.header : 'X-API-Key');
  const [credential, setCredential] = useState(server?.auth.type === 'bearer' || server?.auth.type === 'api-key' ? server.auth.credential : '');
  const [secret, setSecret] = useState('');
  const [error, setError] = useState('');
  const set = <K extends keyof McpServerInput>(key: K, value: McpServerInput[K]) => setConfig((previous) => ({
    ...previous, [key]: value,
  }));

  const send = async (action: 'save' | 'test-config') => {
    setError('');
    try {
      const local = config.transport === 'stdio';
      if (!local && !config.endpoint?.trim()) {
        setError('Enter a Server URL.');
        return;
      }
      const auth = local ? { type: 'none' } : mode === 'headers' ? { type: mode, headers: JSON.parse(headers) }
        : mode === 'bearer' || mode === 'api-key'
          ? { type: mode, credential: credential || (secret ? missing : ''), ...(mode === 'api-key' && { header }) }
          : { type: mode };
      const next = mcpServerInput.parse({
        name: config.name, description: config.description, transport: config.transport,
        ...(local ? { command: config.command, args: JSON.parse(args), environment: JSON.parse(environment) } : { endpoint: config.endpoint?.trim() }),
        auth, policy: config.policy, timeoutMs: config.timeoutMs, concurrency: config.concurrency, publicResults: config.publicResults,
      });
      const grant = !local && secret && (mode === 'bearer' || mode === 'api-key')
        ? { name: `${config.name} credential`.slice(0, 120), type: mode, secret } : undefined;
      const ok = await submit(action === 'save'
        ? { action, id: server?.id, revision: server?.revision, config: next, credential: grant }
        : { action, config: next, credential: grant });
      if (ok && action === 'save') { setSecret(''); close(); }
    } catch {
      setError('Check the required fields, the credential selection, and the format of the advanced settings.');
    }
  };

  return (
    <SettingsDialog open title={server ? 'Edit MCP server' : 'Add MCP server'}
      description="Configure the transport and review which operations Aria can use."
      confirmLabel="Save and connect" variant="primary" onConfirm={() => void send('save')} busy={busy}
      onOpenChange={(open) => { if (!open && !busy) close(); }}>
      <div className="aria-connector-options">
        <label className="aria-connector-select">Server name <input autoFocus value={config.name} onChange={(event) => set('name', event.target.value)} maxLength={120} /></label>
        <label className="aria-connector-select">Transport <select value={config.transport} onChange={(event) => set('transport', event.target.value as McpServerInput['transport'])}>
          <option value="http">Streamable HTTP</option><option value="sse">Legacy HTTP + SSE</option><option value="stdio">Local stdio</option>
        </select></label>
        {config.transport === 'stdio' ? (
          <label className="aria-connector-select">Executable path <input value={config.command ?? ''} onChange={(event) => set('command', event.target.value)} /></label>
        ) : (
          <>
            <label className="aria-connector-select">Server URL <input type="url" value={config.endpoint ?? ''} onChange={(event) => set('endpoint', event.target.value)} /></label>
            <label className="aria-connector-select">Authentication <select value={mode} onChange={(event) => {
              setMode(event.target.value as Auth); setCredential(''); setSecret('');
            }}>
              <option value="none">None</option><option value="bearer">Bearer token</option><option value="api-key">API key</option>
              <option value="headers">Custom header secrets</option><option value="oauth">OAuth</option>
            </select></label>
            {(mode === 'bearer' || mode === 'api-key') && <>
              <label className="aria-connector-select">Credential <select value={credential} disabled={Boolean(secret)} onChange={(event) => setCredential(event.target.value)}>
                <option value="">Select a saved credential</option>
                {credentials.filter(({ type }) => type === mode).map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
              </select></label>
              <label className="aria-connector-select">New {mode === 'bearer' ? 'token' : 'API key'}
                <input autoComplete="off" type="password" value={secret} onChange={(event) => {
                  setSecret(event.target.value);
                  if (event.target.value) setCredential('');
                }} /></label>
              {mode === 'api-key' && <label className="aria-connector-select">API key header <input value={header} onChange={(event) => setHeader(event.target.value)} /></label>}
            </>}
          </>
        )}
        <label className="aria-connector-select">Tool policy <select value={config.policy} onChange={(event) => set('policy', event.target.value as McpServerInput['policy'])}>
          <option value="deny">Deny access</option><option value="read-only">Reviewed reads only</option><option value="ask">Ask before writes</option>
        </select></label>
        <details>
          <summary>Advanced settings</summary>
          <div className="aria-connector-options">
            <label className="aria-connector-select">Description <input value={config.description} onChange={(event) => set('description', event.target.value)} maxLength={500} /></label>
            {config.transport === 'stdio' && <>
              <label className="aria-connector-select">Arguments (JSON array) <textarea value={args} onChange={(event) => setArgs(event.target.value)} /></label>
              <label className="aria-connector-select">Environment credential references (JSON) <textarea value={environment} onChange={(event) => setEnvironment(event.target.value)} /></label>
            </>}
            {config.transport !== 'stdio' && mode === 'headers' &&
              <label className="aria-connector-select">Custom header credential references (JSON) <textarea value={headers} onChange={(event) => setHeaders(event.target.value)} /></label>}
            <label className="aria-connector-select">Operation timeout (seconds) <input type="number" min={1} max={80} value={config.timeoutMs / 1000} onChange={(event) => set('timeoutMs', Number(event.target.value) * 1000)} /></label>
            <label className="aria-connector-select">Concurrent requests <input type="number" min={1} max={4} value={config.concurrency} onChange={(event) => set('concurrency', Number(event.target.value))} /></label>
            <label><input type="checkbox" checked={config.publicResults} onChange={(event) => set('publicResults', event.target.checked)} /> This server returns public information</label>
          </div>
        </details>
        {notice && <p role="status">{notice}</p>}
        {error && <p role="alert">{error}</p>}
        <Button size="sm" variant="secondary" disabled={busy || mode === 'oauth' && config.transport !== 'stdio'} onClick={() => void send('test-config')}>Test connection</Button>
        {mode === 'oauth' && config.transport !== 'stdio' && <p>Save and connect to sign in through your system browser.</p>}
      </div>
    </SettingsDialog>
  );
}
