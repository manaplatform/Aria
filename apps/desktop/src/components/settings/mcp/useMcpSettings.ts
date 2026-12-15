import { useCallback, useEffect, useState } from 'react';
import type { McpSettingsCommand, McpSettingsView } from '@aria/shared';
import { desktop, errorMessage } from '../../../services/desktop';

export function useMcpSettings() {
  const [view, setView] = useState<McpSettingsView>();
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState('');

  const submit = useCallback(async (command: McpSettingsCommand) => {
    setBusy(true);
    setError('');
    try {
      const next = await desktop().mcpSettings(command);
      setView(next);
      return !next.message || command.action === 'save';
    } catch (failure) {
      setError(errorMessage(failure));
      return false;
    } finally {
      setBusy(false);
    }
  }, []);

  const refreshServers = useCallback(async () => {
    setBusy(true);
    setError('');
    try {
      await desktop().refreshMcpHealth();
      setView(await desktop().mcpSettings({ action: 'snapshot' }));
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      setBusy(false);
    }
  }, []);

  useEffect(() => { void submit({ action: 'snapshot' }); }, [submit]);
  return { view, busy, error, submit, refreshServers };
}
