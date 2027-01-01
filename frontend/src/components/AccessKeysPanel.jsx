// ABOUTME: Settings card for access keys, which let an AI or a script manage snapshots
// ABOUTME: A person picks the groups each key may use; the key is shown once, at creation

import { useState, useEffect, useCallback } from 'react';
import { Bot, AlertCircle, Trash2 } from 'lucide-react';
import FormInput from './ui/FormInput';
import FormCheckbox from './ui/FormCheckbox';
import { api } from '../api';
import { usePassword } from '../contexts/PasswordContext';

const errorFrom = (response) => response.messages?.error?.[0] || response.error || 'Something went wrong. Please try again.';

// What is typed here is shown on screen, so browsers and password managers are asked not
// to fill it in. "off" covers browsers; the rest are 1Password, Bitwarden, LastPass, Dashlane.
const NO_AUTOFILL = {
  autoComplete: 'off',
  'data-1p-ignore': 'true',
  'data-bwignore': 'true',
  'data-lpignore': 'true',
  'data-form-type': 'other'
};

const AccessKeysPanel = () => {
  const { passwordStatus } = usePassword();
  const [keys, setKeys] = useState([]);
  const [groups, setGroups] = useState([]);
  const [name, setName] = useState('');
  const [chosen, setChosen] = useState([]);
  const [profiles, setProfiles] = useState([]);
  const [mayCreate, setMayCreate] = useState(false);
  const [databaseLogin, setDatabaseLogin] = useState('');
  const [newKey, setNewKey] = useState(null);
  const [confirmingId, setConfirmingId] = useState(null);
  const [error, setError] = useState('');
  const passwordSet = passwordStatus?.status === 'set';

  const load = useCallback(async () => {
    const [keyResponse, groupResponse, profileResponse] = await Promise.all([
      api.get('/api/access-keys'),
      api.get('/api/groups'),
      api.get('/api/profiles')
    ]);
    if (keyResponse.success) setKeys(keyResponse.data);
    else setError(errorFrom(keyResponse));
    if (groupResponse.success) setGroups(groupResponse.data);
    if (profileResponse.success) setProfiles(profileResponse.data);
  }, []);

  const activeProfile = profiles.find(p => p.isActive);

  useEffect(() => {
    load().catch(() => setError('Could not load access keys.'));
  }, [load]);

  const send = async (request, onSuccess) => {
    setError('');
    try {
      const response = await request();
      if (!response.success) {
        setError(errorFrom(response));
        return;
      }
      onSuccess(response.data);
      await load();
    } catch {
      setError('Could not reach SQL Parrot. Please try again.');
    }
  };

  const create = (event) => {
    event.preventDefault();
    const creating = mayCreate ? { createProfileId: activeProfile.id, databaseLogin } : {};
    return send(() => api.post('/api/access-keys', { name, groupIds: chosen, ...creating }), (data) => {
      setNewKey(data);
      setName('');
      setChosen([]);
      setMayCreate(false);
      setDatabaseLogin('');
    });
  };

  const revoke = (id) => send(() => api.delete(`/api/access-keys/${id}`), () => {
    setConfirmingId(null);
    if (newKey?.id === id) setNewKey(null);
  });

  const describeAccess = ({ groupIds, createProfileId, databaseLogin: login }) => {
    const names = groupIds.map(id => groups.find(g => g.id === id)?.name).filter(Boolean);
    const hidden = groupIds.length - names.length;
    if (hidden > 0) names.push(`${hidden} deleted or on another connection`);
    if (createProfileId) {
      const profile = profiles.find(p => p.id === createProfileId);
      const access = login ? `owned by SQL Server login "${login}"` : 'with no SQL Server login given access';
      names.push(`may create databases on ${profile?.name ?? 'a deleted connection'}, ${access}`);
    }
    return names.join(', ');
  };

  return (
    <div className="card p-6">
      <h3 className="text-lg font-semibold text-secondary-900 dark:text-white mb-2 flex items-center space-x-2">
        <Bot className="w-5 h-5" />
        <span>AI and Script Access</span>
      </h3>
      <p className="text-sm text-secondary-600 dark:text-secondary-400 mb-4">
        An access key lets an AI or a test script take, restore and remove snapshots, only in the groups you choose.
        It cannot change those groups, or any connection or setting.
      </p>

      {error && (
        <p role="alert" className="flex items-center gap-2 text-sm text-red-600 dark:text-red-400 mb-4">
          <AlertCircle className="w-4 h-4 flex-shrink-0" />
          <span>{error}</span>
        </p>
      )}

      {newKey && (
        <div className="bg-green-50 dark:bg-green-900/20 border border-green-200 dark:border-green-800 rounded-lg p-4 mb-4">
          <p className="text-sm text-green-800 dark:text-green-200 mb-2">
            Copy the key for <strong>{newKey.name}</strong> now. You won&apos;t be able to see it again.
          </p>
          <code className="block break-all select-all bg-green-100 dark:bg-green-800 text-green-900 dark:text-green-100 px-2 py-1 rounded text-xs">
            {newKey.key}
          </code>
          <p className="text-sm text-green-800 dark:text-green-200 mt-4 mb-2">To connect Claude Code over MCP, run:</p>
          <code className="block break-all select-all bg-green-100 dark:bg-green-800 text-green-900 dark:text-green-100 px-2 py-1 rounded text-xs">
            {`claude mcp add --transport http sqlparrot ${window.location.origin}/mcp --header "Authorization: Bearer ${newKey.key}"`}
          </code>
        </div>
      )}

      {keys.length > 0 && (
        <ul className="divide-y divide-secondary-200 dark:divide-secondary-700 mb-4">
          {keys.map((key) => (
            <li key={key.id} className="py-3 flex items-center justify-between gap-4">
              <div>
                <p className="text-sm font-medium text-secondary-900 dark:text-white">{key.name}</p>
                <p className="text-xs text-secondary-500 dark:text-secondary-400">
                  {describeAccess(key)} · {key.lastUsedAt ? `last used ${new Date(key.lastUsedAt).toLocaleString()}` : 'never used'}
                </p>
              </div>
              <button
                type="button"
                onClick={() => (confirmingId === key.id ? revoke(key.id) : setConfirmingId(key.id))}
                className="btn btn-secondary flex items-center space-x-1 flex-shrink-0"
              >
                <Trash2 className="w-4 h-4" />
                <span>{confirmingId === key.id ? 'Confirm revoke' : 'Revoke'}</span>
              </button>
            </li>
          ))}
        </ul>
      )}

      {!passwordSet ? (
        <p className="text-sm text-secondary-700 dark:text-secondary-300">
          Set a password above first. Without one, anything that can reach SQL Parrot already has full access, so a key would not limit it.
        </p>
      ) : groups.length === 0 && !activeProfile ? (
        <p className="text-sm text-secondary-700 dark:text-secondary-300">Create a group first, then come back to make a key for it.</p>
      ) : (
        <form onSubmit={create} className="space-y-4">
          <div>
            <FormInput id="accessKeyName" label="Name for this key" value={name} onChange={setName} placeholder="For example, Claude" {...NO_AUTOFILL} />
            <p className="text-xs text-secondary-500 dark:text-secondary-400 mt-1">
              Any name you like, to tell your keys apart here and in the history. It is not a SQL Server login.
            </p>
          </div>
          {groups.length > 0 && <fieldset>
            <legend className="text-sm font-medium text-secondary-700 dark:text-secondary-300 mb-2">Groups it may use</legend>
            {groups.map((group) => (
              <FormCheckbox
                key={group.id}
                label={`${group.name} (${group.databases.join(', ')})`}
                checked={chosen.includes(group.id)}
                onChange={(checked) => setChosen(prev => (checked ? [...prev, group.id] : prev.filter(id => id !== group.id)))}
              />
            ))}
          </fieldset>}
          {activeProfile && (
            <FormCheckbox
              label={`Also let it create its own test databases on ${activeProfile.name}, and delete those`}
              checked={mayCreate}
              onChange={setMayCreate}
            />
          )}
          {mayCreate && (
            <div>
              <FormInput
                id="accessKeyDatabaseLogin"
                label="SQL Server login your tests use (optional)"
                value={databaseLogin}
                onChange={setDatabaseLogin}
                {...NO_AUTOFILL}
              />
              <p className="text-xs text-secondary-500 dark:text-secondary-400 mt-1">
                An existing login. It becomes owner of the databases this key creates, and no others. Without one, only
                SQL Parrot&apos;s own login and administrators can open them.
              </p>
            </div>
          )}
          <p className="text-xs text-secondary-500 dark:text-secondary-400">
            Restoring throws away everything since the snapshot, without asking you. Only choose groups of test databases.
          </p>
          <button type="submit" className="btn btn-primary" disabled={!name.trim() || (chosen.length === 0 && !mayCreate)}>
            Create key
          </button>
        </form>
      )}
    </div>
  );
};

export default AccessKeysPanel;
