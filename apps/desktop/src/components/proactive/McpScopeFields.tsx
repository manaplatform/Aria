import { useEffect, useState } from 'react';
import { proactiveScopeSchema, type McpSettingsView, type ProactiveRequest } from '@aria/shared';
import { desktop } from '../../services/desktop';

type Grants = NonNullable<ProactiveRequest['scope']['mcp']>;

export function mcpScopeFromForm(form: FormData) {
  const servers = new Map<string, Grants[number]>();
  for (const raw of form.getAll('mcp-scope')) {
    const [server, revision, id, version] = String(raw).split('/');
    const grant = servers.get(server) ?? { server, revision: Number(revision), capabilities: [] };
    grant.capabilities.push({ id, version });
    servers.set(server, grant);
  }
  return servers.size ? proactiveScopeSchema.shape.mcp.parse([...servers.values()]) : undefined;
}

function useMcpServers() {
  const [servers, setServers] = useState<McpSettingsView['servers']>([]);
  useEffect(() => {
    if (!window.aria?.mcpSettings) return;
    let live = true;
    void desktop().mcpSettings({ action: 'snapshot' }).then((view) => {
      if (live) setServers(view.servers.filter((server) => server.enabled && server.authorized));
    }, () => undefined);
    return () => { live = false; };
  }, []);
  return servers;
}

function selections(servers: McpSettingsView['servers']) {
  return servers.flatMap((server) => server.definitions.filter((definition) =>
    definition.policy !== 'deny' && (definition.policy === 'read' || server.policy === 'ask')).map((definition) => ({
      key: `${server.id}/${server.revision}/${definition.id}/${definition.revision}`,
      label: `${server.name} / ${definition.name}`,
      policy: definition.policy,
    })));
}

function previousSelections(value?: Grants) {
  return new Map<string, string>(value?.flatMap((grant) => grant.capabilities.map((item) =>
    [`${grant.server}/${grant.revision}/${item.id}/${item.version}`, item.id] as const)));
}

export function McpScopeSummary({ value }: { value: Grants }) {
  const servers = useMcpServers();
  const options = new Map<string, string>(selections(servers).map((option) => [option.key, option.label]));
  return <ul>{[...previousSelections(value)].map(([key, id]) => <li key={key}>{options.get(key) ?? id}</li>)}</ul>;
}

export function McpScopeFields({ value }: { value?: Grants }) {
  const servers = useMcpServers();
  const options = selections(servers);
  const previous = previousSelections(value);
  if (!options.length && !previous.size) return null;
  return <fieldset>
    <legend>MCP operations</legend>
    {options.map(({ key, label, policy }) => <label key={key}>
      <input type="checkbox" name="mcp-scope" value={key} defaultChecked={previous.has(key)} />
      {label} {policy === 'read' ? '(reviewed read)' : '(approval required per operation)'}
    </label>)}
    {[...previous].filter(([key]) => !options.some((option) => option.key === key)).map(([key, id]) => (
      <label key={key}>
        <input type="checkbox" name="mcp-scope" value={key} defaultChecked /> {id} (saved scope)
      </label>
    ))}
    <p>Refresh MCP inventories in Settings if an operation is missing.</p>
  </fieldset>;
}
