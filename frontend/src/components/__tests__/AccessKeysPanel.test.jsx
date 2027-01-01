import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import AccessKeysPanel from '../AccessKeysPanel';
import { api } from '../../api';

let status;
vi.mock('../../contexts/PasswordContext', () => ({ usePassword: () => ({ passwordStatus: { status } }) }));
vi.mock('../../api', () => ({ api: { get: vi.fn(), post: vi.fn(), delete: vi.fn() } }));

const groups = [
  { id: 'g1', name: 'Tests', databases: ['db_a', 'db_b'] },
  { id: 'g2', name: 'Real', databases: ['db_c'] }
];
let keys;

describe('AccessKeysPanel', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    status = 'set';
    keys = [];
    const answers = { '/api/groups': groups, '/api/profiles': [{ id: 'p1', name: 'Docker', isActive: true }] };
    api.get.mockImplementation(async (route) => ({ success: true, data: answers[route] ?? keys }));
  });

  it('asks for a password before offering keys', async () => {
    status = 'skipped';
    render(<AccessKeysPanel />);
    expect(await screen.findByText(/Set a password above first/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Create key' })).not.toBeInTheDocument();
  });

  it('creates a key for only the chosen groups and shows it', async () => {
    const user = userEvent.setup();
    api.post.mockResolvedValue({ success: true, data: { id: 'k1', name: 'Claude', key: 'sqlp_secret' } });
    render(<AccessKeysPanel />);

    const button = await screen.findByRole('button', { name: 'Create key' });
    await user.type(screen.getByLabelText('Name for this key'), 'Claude');
    expect(button).toBeDisabled();
    await user.click(screen.getByLabelText('Tests (db_a, db_b)'));
    await user.click(button);

    expect(api.post).toHaveBeenCalledWith('/api/access-keys', { name: 'Claude', groupIds: ['g1'] });
    expect(await screen.findByText('sqlp_secret')).toBeInTheDocument();
    expect(screen.getByText(/claude mcp add .*\/mcp --header "Authorization: Bearer sqlp_secret"/)).toBeInTheDocument();
  });

  it('lets a key create databases only when asked to', async () => {
    const user = userEvent.setup();
    api.post.mockResolvedValue({ success: true, data: { id: 'k1', name: 'Claude', key: 'sqlp_secret' } });
    render(<AccessKeysPanel />);

    await user.type(await screen.findByLabelText('Name for this key'), 'Claude');
    expect(screen.queryByLabelText(/SQL Server login/)).not.toBeInTheDocument();
    await user.click(screen.getByLabelText(/create its own test databases on Docker/));
    for (const field of [screen.getByLabelText('Name for this key'), screen.getByLabelText(/SQL Server login/)]) {
      expect(field).toHaveAttribute('autocomplete', 'off');
      expect(field).toHaveAttribute('data-1p-ignore');
    }
    await user.type(screen.getByLabelText(/SQL Server login/), 'tester');
    await user.click(screen.getByRole('button', { name: 'Create key' }));

    expect(api.post).toHaveBeenCalledWith('/api/access-keys',
      { name: 'Claude', groupIds: [], createProfileId: 'p1', databaseLogin: 'tester' });
  });

  it('shows which login a key gives its databases to', async () => {
    keys = [
      { id: 'k1', name: 'With', groupIds: [], createProfileId: 'p1', databaseLogin: 'tester', lastUsedAt: null },
      { id: 'k2', name: 'Without', groupIds: [], createProfileId: 'p1', databaseLogin: null, lastUsedAt: null }
    ];
    render(<AccessKeysPanel />);
    expect(await screen.findByText(/may create databases on Docker, owned by SQL Server login "tester"/)).toBeInTheDocument();
    expect(screen.getByText(/on Docker, with no SQL Server login given access/)).toBeInTheDocument();
  });

  it('revokes only after a second click', async () => {
    const user = userEvent.setup();
    keys = [{ id: 'k1', name: 'Claude', groupIds: ['g1'], lastUsedAt: null }];
    api.delete.mockResolvedValue({ success: true, data: { revoked: true } });
    render(<AccessKeysPanel />);

    await user.click(await screen.findByRole('button', { name: 'Revoke' }));
    expect(api.delete).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: 'Confirm revoke' }));
    expect(api.delete).toHaveBeenCalledWith('/api/access-keys/k1');
  });

  it('shows why a key was refused', async () => {
    const user = userEvent.setup();
    api.post.mockResolvedValue({ success: false, error: 'Nope' });
    render(<AccessKeysPanel />);
    await user.type(await screen.findByLabelText('Name for this key'), 'x');
    await user.click(screen.getByLabelText('Real (db_c)'));
    await user.click(screen.getByRole('button', { name: 'Create key' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Nope');
  });
});
