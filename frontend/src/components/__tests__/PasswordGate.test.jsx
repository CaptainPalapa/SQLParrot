import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import PasswordGate from '../PasswordGate';
import { PasswordProvider, usePassword } from '../../contexts/PasswordContext';
import { api } from '../../api';

let validToken;
const json = (status, body) => new Response(JSON.stringify(body), { status });

// Answers as the server does; changing validToken is what a restart does to a login
const server = async (url, { headers, body } = {}) => {
  if (url === '/api/auth/password-status') return json(200, { success: true, data: { status: 'set', passwordSet: true } });
  if (url === '/api/auth/check-password') {
    return JSON.parse(body).password === 'right'
      ? json(200, { success: true, data: { authenticated: true, sessionToken: validToken } })
      : json(401, { success: false, messages: { error: ['Invalid password'] } });
  }
  return headers['X-Session-Token'] === validToken ? json(200, { success: true, data: {} }) : json(401, { success: false });
};

const Page = () => {
  const { isAuthenticated, isLoading } = usePassword();
  if (isLoading) return null;
  return isAuthenticated ? <button onClick={() => api.delete('/api/access-keys/k1')}>Revoke</button> : <PasswordGate />;
};

describe('logging in again', () => {
  beforeEach(() => {
    validToken = 'first';
    sessionStorage.setItem('sessionToken', 'first');
    vi.stubGlobal('fetch', vi.fn(server));
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    sessionStorage.clear();
  });

  it('shows the login page when the server stops accepting the login, then carries on', async () => {
    const user = userEvent.setup();
    render(<PasswordProvider><Page /></PasswordProvider>);
    const revoke = await screen.findByRole('button', { name: 'Revoke' });

    validToken = 'second';
    await user.click(revoke);
    expect(await screen.findByText(/Your login has ended/)).toBeInTheDocument();
    expect(sessionStorage.getItem('sessionToken')).toBeNull();

    await user.type(screen.getByPlaceholderText('Enter password'), 'wrong{Enter}');
    expect(await screen.findByText('Invalid password')).toBeInTheDocument();
    await user.type(screen.getByPlaceholderText('Enter password'), 'right{Enter}');
    expect(await screen.findByRole('button', { name: 'Revoke' })).toBeInTheDocument();
    expect(sessionStorage.getItem('sessionToken')).toBe('second');
  });
});
