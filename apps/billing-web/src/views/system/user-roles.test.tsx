import '@testing-library/jest-dom/vitest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import UserRoles from './UserRoles';
import { api, ApiError } from '@/lib/api';
import type { SystemUser, SystemRole } from '@/lib/types';

vi.mock('@/lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api')>()),
  api: vi.fn(),
}));

const mockedApi = vi.mocked(api);

const ROLES: SystemRole[] = [
  { id: 'r1', name: 'Master Admin', description: 'Full system control', permissions: { all: ['*'] }, is_system: true, created_at: '2026-01-01' },
  { id: 'r2', name: 'Sales Executive', description: 'Sales access', permissions: { Sales: ['view', 'create'] }, is_system: true, created_at: '2026-01-01' },
  { id: 'r3', name: 'Store Trainee', description: 'Custom role', permissions: { Dashboard: ['view'] }, is_system: false, created_at: '2026-01-02' },
];

const USERS: SystemUser[] = [
  { id: 'u1', name: 'Asha Rao', first_name: 'Asha', last_name: 'Rao', username: 'asha', email: 'asha@opal.test', role: 'Master Admin', role_id: 'r1', status: 'Active', force_password_change: false, account_expires_at: null, last_login: '2026-02-01T10:00:00Z', created_at: '2026-01-01' },
  { id: 'u2', name: 'Vikram Sen', first_name: 'Vikram', last_name: 'Sen', username: 'vikram', email: 'vikram@opal.test', role: 'Sales Executive', role_id: 'r2', status: 'Active', force_password_change: false, account_expires_at: null, last_login: null, created_at: '2026-01-05' },
];

const PERMISSIONS = [
  { id: 'p1', key: 'dashboard.view', module: 'Dashboard', resource: 'dashboard', action: 'view', description: 'See the dashboard' },
  { id: 'p2', key: 'sales.invoice.view', module: 'Sales', resource: 'invoice', action: 'view', description: 'See invoices' },
];

function routeApi(overrides: Record<string, () => unknown> = {}) {
  mockedApi.mockImplementation((async (path: string) => {
    const override = overrides[path];
    if (override) return override();
    if (path === '/api/users') return USERS;
    if (path === '/api/roles') return ROLES;
    if (path === '/api/permissions') return PERMISSIONS;
    if (/^\/api\/roles\/[^/]+\/permissions$/.test(path)) return [{ ...PERMISSIONS[0], scope: 'all' }];
    return undefined;
  }) as unknown as typeof api);
}

const originalCreateObjectURL = URL.createObjectURL;
const originalRevokeObjectURL = URL.revokeObjectURL;
const originalAnchorClick = HTMLAnchorElement.prototype.click;
let capturedBlob: Blob | null = null;
let capturedDownload: string | null = null;

beforeEach(() => {
  mockedApi.mockReset();
  capturedBlob = null;
  capturedDownload = null;
  URL.createObjectURL = vi.fn((blob: Blob) => { capturedBlob = blob; return 'blob:roles'; }) as unknown as typeof URL.createObjectURL;
  URL.revokeObjectURL = vi.fn() as unknown as typeof URL.revokeObjectURL;
  HTMLAnchorElement.prototype.click = function click(this: HTMLAnchorElement) { capturedDownload = this.download; };
});

afterEach(() => {
  URL.createObjectURL = originalCreateObjectURL;
  URL.revokeObjectURL = originalRevokeObjectURL;
  HTMLAnchorElement.prototype.click = originalAnchorClick;
});

async function openRow(name: string) {
  const cell = await screen.findByText(name);
  const row = cell.closest('tr');
  if (!row) throw new Error(`no row for ${name}`);
  return row;
}

describe('Users & Roles management', () => {
  it('offers Delete User only to system.users.disable holders', async () => {
    routeApi();
    const { rerender } = render(<UserRoles permissions={['*']} />);
    expect(within(await openRow('Vikram Sen')).getByTitle('Delete User')).toBeInTheDocument();

    rerender(<UserRoles permissions={['system.users.view']} />);
    await waitFor(() => expect(screen.queryByTitle('Delete User')).not.toBeInTheDocument());
    expect(screen.queryByTitle('Edit')).not.toBeInTheDocument();
    expect(screen.queryByTitle('Reset Access')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Add User' })).not.toBeInTheDocument();
  });

  it('confirms deletion in a dialog that states the archive semantics, and cancels cleanly', async () => {
    routeApi();
    render(<UserRoles permissions={['*']} />);
    await userEvent.click(within(await openRow('Vikram Sen')).getByTitle('Delete User'));

    const dialog = await screen.findByRole('alertdialog');
    expect(within(dialog).getByText(/archived/i)).toBeInTheDocument();
    expect(within(dialog).getByText(/historical record is preserved/i)).toBeInTheDocument();
    expect(within(dialog).getByText(/cannot be undone/i)).toBeInTheDocument();
    expect(mockedApi).not.toHaveBeenCalledWith('/api/users/u2', expect.objectContaining({ method: 'DELETE' }));

    await userEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());
    expect(mockedApi).not.toHaveBeenCalledWith('/api/users/u2', expect.objectContaining({ method: 'DELETE' }));
  });

  it('deletes the user only after the dialog is confirmed', async () => {
    routeApi();
    render(<UserRoles permissions={['*']} />);
    await userEvent.click(within(await openRow('Vikram Sen')).getByTitle('Delete User'));
    const dialog = await screen.findByRole('alertdialog');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Delete' }));

    await waitFor(() => expect(mockedApi).toHaveBeenCalledWith('/api/users/u2', { method: 'DELETE' }));
    expect(await screen.findByText(/User archived and sessions revoked/i)).toBeInTheDocument();
  });

  it('surfaces the server refusal when the last manager is targeted', async () => {
    routeApi({ '/api/users/u2': () => { throw new ApiError(409, 'Cannot delete the last active user holding system.permissions.manage'); } });
    render(<UserRoles permissions={['*']} />);
    await userEvent.click(within(await openRow('Vikram Sen')).getByTitle('Delete User'));
    await userEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Delete' }));

    expect(await screen.findByText(/Cannot delete the last active user holding system\.permissions\.manage/)).toBeInTheDocument();
  });

  it('edits a user without ever sending a password', async () => {
    routeApi();
    render(<UserRoles permissions={['*']} />);
    await userEvent.click(within(await openRow('Vikram Sen')).getByTitle('Edit'));

    const dialog = await screen.findByRole('dialog', { name: 'Edit User' });
    expect(within(dialog).queryByLabelText(/password/i)).not.toBeInTheDocument();
    expect(within(dialog).getByLabelText('Email')).toHaveValue('vikram@opal.test');
    expect(within(dialog).getByLabelText('Account Expires On')).toBeInTheDocument();

    const email = within(dialog).getByLabelText('Email');
    await userEvent.clear(email);
    await userEvent.type(email, 'vikram.new@opal.test');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Save Changes' }));

    await waitFor(() => expect(mockedApi).toHaveBeenCalledWith('/api/users/u2', expect.objectContaining({ method: 'PUT' })));
    const call = mockedApi.mock.calls.find(([, options]) => (options as RequestInit | undefined)?.method === 'PUT');
    const payload = JSON.parse(String((call?.[1] as RequestInit).body));
    expect(payload.email).toBe('vikram.new@opal.test');
    expect(payload).not.toHaveProperty('password');
  });

  it('does not tell the admin that Reset Access changes the password', async () => {
    routeApi();
    render(<UserRoles permissions={['*']} />);
    await userEvent.click(within(await openRow('Vikram Sen')).getByTitle('Edit'));

    const dialog = await screen.findByRole('dialog', { name: 'Edit User' });
    expect(within(dialog).queryByText(/use Reset Access instead/i)).not.toBeInTheDocument();
    expect(within(dialog).getByText(/leaves their current password valid/i)).toBeInTheDocument();
  });

  it('labels the advisory flag as an access reset, not an enforced password change', async () => {
    const [flagged] = USERS;
    routeApi({ '/api/users': () => [{ ...flagged, force_password_change: true }] });
    render(<UserRoles permissions={['*']} />);
    await userEvent.click(within(await openRow(flagged.name)).getByTitle('View'));

    expect(await screen.findByText('Access reset')).toBeInTheDocument();
    expect(screen.queryByText(/password change required/i)).not.toBeInTheDocument();
  });

  it('resets access through a confirmation rather than silently', async () => {
    routeApi();
    render(<UserRoles permissions={['*']} />);
    await userEvent.click(within(await openRow('Vikram Sen')).getByTitle('Reset Access'));

    const dialog = await screen.findByRole('alertdialog');
    expect(within(dialog).getByText(/pending password reset links are invalidated/i)).toBeInTheDocument();
    expect(within(dialog).getByText(/current password is not changed/i)).toBeInTheDocument();
    expect(mockedApi).not.toHaveBeenCalledWith('/api/users/u2/reset-access', expect.anything());

    await userEvent.click(within(dialog).getByRole('button', { name: 'Reset Access' }));
    await waitFor(() => expect(mockedApi).toHaveBeenCalledWith('/api/users/u2/reset-access', { method: 'POST' }));
  });

  it('exports roles and their permissions as CSV', async () => {
    routeApi();
    render(<UserRoles permissions={['system.roles.view']} />);
    await userEvent.click(await screen.findByRole('button', { name: 'Roles & Permissions' }));
    await userEvent.click(screen.getByRole('button', { name: 'Export Roles' }));

    expect(capturedDownload).toBe('roles-and-permissions.csv');
    const csv = await capturedBlob!.text();
    expect(csv).toContain('"Master Admin"');
    expect(csv).toContain('"Store Trainee"');
    expect(csv).toContain('Sales.view');
    expect(csv).toContain('Dashboard.view');
  });

  it('lists each permission once in the export even when granted under several scopes', async () => {
    routeApi({
      '/api/roles': () => [
        { id: 'r9', name: 'Scoped Role', description: 'Multi-scope grants', permissions: { Sales: ['view', 'view', 'view', 'create', 'create'] }, is_system: false, created_at: '2026-01-01' },
      ],
    });
    render(<UserRoles permissions={['system.roles.view']} />);
    await userEvent.click(await screen.findByRole('button', { name: 'Roles & Permissions' }));
    await userEvent.click(screen.getByRole('button', { name: 'Export Roles' }));

    const csv = await capturedBlob!.text();
    const permissionsCell = csv.split('\r\n')[1].split(',').pop()!.replace(/^"|"$/g, '').replace(/""/g, '"');
    const keys = permissionsCell.split(' | ');
    expect(keys).toEqual(['Sales.view', 'Sales.create']);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it('never offers to delete a system role', async () => {
    routeApi();
    render(<UserRoles permissions={['*']} />);
    await userEvent.click(await screen.findByRole('button', { name: 'Roles & Permissions' }));

    const systemCard = (await screen.findByText('Master Admin')).closest<HTMLElement>('div.rounded-xl')!;
    const customCard = (await screen.findByText('Store Trainee')).closest<HTMLElement>('div.rounded-xl')!;
    expect(within(systemCard).queryByTitle('Delete Role')).not.toBeInTheDocument();
    expect(within(customCard).getByTitle('Delete Role')).toBeInTheDocument();
  });

  it('deletes a custom role after confirmation', async () => {
    routeApi();
    render(<UserRoles permissions={['*']} />);
    await userEvent.click(await screen.findByRole('button', { name: 'Roles & Permissions' }));
    const customCard = (await screen.findByText('Store Trainee')).closest<HTMLElement>('div.rounded-xl')!;
    await userEvent.click(within(customCard).getByTitle('Delete Role'));

    const dialog = await screen.findByRole('alertdialog');
    expect(within(dialog).getByText(/cannot be deleted/i)).toBeInTheDocument();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(mockedApi).toHaveBeenCalledWith('/api/roles/r3', { method: 'DELETE' }));
  });

  it('reserves the permission matrix for system.permissions.manage', async () => {
    routeApi();
    const { rerender } = render(<UserRoles permissions={['system.roles.view']} />);
    await userEvent.click(await screen.findByRole('button', { name: 'Roles & Permissions' }));
    await userEvent.click((await screen.findAllByRole('button', { name: 'View Permissions' }))[0]);

    expect(await screen.findByText(/need system\.permissions\.manage/i)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Save Permissions' })).not.toBeInTheDocument();
    expect(screen.getByRole('checkbox', { name: /dashboard/i })).toBeDisabled();

    rerender(<UserRoles permissions={['system.roles.view', 'system.permissions.manage']} />);
    expect(await screen.findByRole('button', { name: 'Save Permissions' })).toBeInTheDocument();
    expect(screen.getByRole('checkbox', { name: /dashboard/i })).toBeEnabled();
  });

  it('saves an edited permission set for the role', async () => {
    routeApi();
    render(<UserRoles permissions={['system.roles.view', 'system.permissions.manage']} />);
    await userEvent.click(await screen.findByRole('button', { name: 'Roles & Permissions' }));
    await userEvent.click((await screen.findAllByRole('button', { name: 'View Permissions' }))[0]);

    await userEvent.click(await screen.findByRole('checkbox', { name: /see invoices/i }));
    await userEvent.click(await screen.findByRole('button', { name: 'Save Permissions' }));

    await waitFor(() => expect(mockedApi).toHaveBeenCalledWith('/api/roles/r1/permissions', expect.objectContaining({ method: 'PUT' })));
    const call = mockedApi.mock.calls.find(([, options]) => (options as RequestInit | undefined)?.method === 'PUT');
    const payload = JSON.parse(String((call?.[1] as RequestInit).body));
    expect(payload.permissionIds).toEqual(['p1', 'p2']);
    expect(payload.scope).toBe('all');
  });
});
