import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import { Search, Plus, Eye, ShieldCheck, UserCog, CheckCircle, XCircle, KeyRound, Download, Pencil, Trash2 } from 'lucide-react';
import type { SystemUser, SystemRole } from '@/lib/types';
import { Badge, EmptyState, Panel } from '@/components/ui';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { api } from '@/lib/api';
import { UserFormModal, RoleFormModal } from './user-forms';
import { RolePermissionsPanel } from './RolePermissionsPanel';

type Feedback = { tone: 'ok' | 'error'; text: string } | null;
type PendingKind = 'delete-user' | 'reset-access' | 'delete-role';
type PendingAction = { kind: PendingKind; target: SystemUser | SystemRole } | null;

const PENDING_COPY: Record<PendingKind, { title: string; confirm: string; message: string; success: string }> = {
  'delete-user': {
    title: 'Delete user?',
    confirm: 'Delete',
    message: 'The account is archived: sign-in is blocked, all sessions and pending reset tokens are revoked, and every historical record is preserved. This cannot be undone.',
    success: 'User archived and sessions revoked',
  },
  'reset-access': {
    title: 'Reset access?',
    confirm: 'Reset Access',
    message: 'Every active session is signed out and pending password reset links are invalidated. The current password is not changed — arrange a new one separately.',
    success: 'Access reset',
  },
  'delete-role': {
    title: 'Delete role?',
    confirm: 'Delete',
    message: 'Deleting a role removes its permission grants. Roles still assigned to users cannot be deleted.',
    success: 'Role deleted',
  },
};

export default function UserRoles({ permissions = [] }: { permissions?: string[] }) {
  const can = (key: string) => permissions.includes('*') || permissions.includes(key);
  const canViewUsers = can('system.users.view');
  const canViewRoles = can('system.roles.view');
  const canCreateUsers = can('system.users.create');
  const canEditUsers = can('system.users.edit');
  const canDisableUsers = can('system.users.disable');
  const canCreateRoles = can('system.roles.create');
  const canEditRoles = can('system.roles.edit');
  const canDeleteRoles = can('system.roles.delete');
  const canManagePermissions = can('system.permissions.manage');

  const [tab, setTab] = useState<'users' | 'roles'>('users');
  const [users, setUsers] = useState<SystemUser[]>([]);
  const [roles, setRoles] = useState<SystemRole[]>([]);
  const [search, setSearch] = useState('');
  const [roleFilter, setRoleFilter] = useState('All');
  const [statusFilter, setStatusFilter] = useState('All');
  const [selectedUser, setSelectedUser] = useState<SystemUser | null>(null);
  const [selectedRole, setSelectedRole] = useState<SystemRole | null>(null);
  const [editingUser, setEditingUser] = useState<SystemUser | null | undefined>(undefined);
  const [editingRole, setEditingRole] = useState<SystemRole | null | undefined>(undefined);
  const [pending, setPending] = useState<PendingAction>(null);
  const [busy, setBusy] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<Feedback>(null);

  const load = useCallback(async () => {
    try {
      const [nextUsers, nextRoles] = await Promise.all([api<SystemUser[]>('/api/users'), api<SystemRole[]>('/api/roles')]);
      setUsers(nextUsers);
      setRoles(nextRoles);
      setLoadError(null);
    } catch (error) {
      setLoadError(error instanceof Error ? error.message : 'Unable to load users and roles');
    }
  }, []);

  useEffect(() => { if (canViewUsers || canViewRoles) load(); }, [canViewUsers, canViewRoles, load]);

  const filteredUsers = useMemo(() => {
    const q = search.toLowerCase();
    return users.filter((u) => {
      if (q && !u.name.toLowerCase().includes(q) && !u.username.toLowerCase().includes(q) && !u.email.toLowerCase().includes(q)) return false;
      if (roleFilter !== 'All' && u.role !== roleFilter) return false;
      if (statusFilter !== 'All' && u.status !== statusFilter) return false;
      return true;
    });
  }, [users, search, roleFilter, statusFilter]);

  async function runAction() {
    if (!pending) return;
    setBusy(true);
    setFeedback(null);
    try {
      if (pending.kind === 'delete-user') await api(`/api/users/${pending.target.id}`, { method: 'DELETE' });
      if (pending.kind === 'reset-access') await api(`/api/users/${pending.target.id}/reset-access`, { method: 'POST' });
      if (pending.kind === 'delete-role') await api(`/api/roles/${pending.target.id}`, { method: 'DELETE' });
      setFeedback({ tone: 'ok', text: PENDING_COPY[pending.kind].success });
      if (pending.kind === 'delete-user') setSelectedUser(null);
      if (pending.kind === 'delete-role') setSelectedRole(null);
      await load();
    } catch (error) {
      setFeedback({ tone: 'error', text: error instanceof Error ? error.message : 'Action failed' });
    } finally {
      setBusy(false);
      setPending(null);
    }
  }

  const requestAction = (kind: PendingKind, target: SystemUser | SystemRole) => setPending({ kind, target });

  function exportRoles() {
    const header = ['Role', 'Type', 'Users', 'Permissions'];
    // A role holds the same permission once per data scope, so the raw entries repeat.
    const rows = roles.map((r) => {
      const keys = new Set(Object.entries(r.permissions).flatMap(([m, a]) => a.map((x) => `${m}.${x}`)));
      return [r.name, r.is_system ? 'System' : 'Custom', String(users.filter((u) => u.role === r.name).length), [...keys].join(' | ')];
    });
    const csv = [header, ...rows].map((row) => row.map((cell) => `"${cell.replace(/"/g, '""')}"`).join(',')).join('\r\n');
    const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8;' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = 'roles-and-permissions.csv';
    link.click();
    URL.revokeObjectURL(url);
    setFeedback({ tone: 'ok', text: `Exported ${roles.length} role(s)` });
  }

  const overlays = (
    <>
      {editingUser !== undefined && <UserFormModal user={editingUser} roles={roles} onClose={() => setEditingUser(undefined)} onSaved={() => { setEditingUser(undefined); setFeedback({ tone: 'ok', text: editingUser ? 'User updated' : 'User created' }); load(); }} />}
      {editingRole !== undefined && <RoleFormModal role={editingRole} onClose={() => setEditingRole(undefined)} onSaved={() => { setEditingRole(undefined); setFeedback({ tone: 'ok', text: editingRole ? 'Role updated' : 'Role created' }); load(); }} />}
      {pending && (
        <ConfirmDialog
          open
          busy={busy}
          title={`${PENDING_COPY[pending.kind].title} (${pending.target.name})`}
          confirmLabel={PENDING_COPY[pending.kind].confirm}
          message={PENDING_COPY[pending.kind].message}
          onCancel={() => setPending(null)}
          onConfirm={runAction}
        />
      )}
    </>
  );

  if (!canViewUsers && !canViewRoles) {
    return <><div className="rounded-xl border border-amber-200 bg-amber-50 p-8 text-center"><ShieldCheck size={30} className="mx-auto text-amber-600" /><h2 className="mt-3 text-sm font-bold text-amber-900">Master Admin access required</h2><p className="mx-auto mt-1 max-w-md text-[11px] text-amber-800">The Manager role is intentionally restricted from user, role, and permission administration. Sign in as Master Admin to assign roles.</p></div>{overlays}</>;
  }

  if (selectedUser) {
    return <><UserDetail user={selectedUser} role={roles.find((r) => r.id === selectedUser.role_id)} canEdit={canEditUsers} canDisable={canDisableUsers} onBack={() => setSelectedUser(null)} onEdit={() => setEditingUser(selectedUser)} onRequestAction={(kind) => requestAction(kind, selectedUser)} />{overlays}</>;
  }
  if (selectedRole) {
    return <><RoleDetail role={selectedRole} canEdit={canEditRoles} canDelete={canDeleteRoles} canManagePermissions={canManagePermissions} onBack={() => setSelectedRole(null)} onEdit={() => setEditingRole(selectedRole)} onRequestAction={(kind) => requestAction(kind, selectedRole)} onChanged={load} />{overlays}</>;
  }

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap gap-1">
        <button onClick={() => setTab('users')} className={`rounded-md px-3 py-1.5 text-[10px] font-bold ${tab === 'users' ? 'bg-[#4714a1] text-white' : 'border border-slate-200 bg-white text-slate-600 hover:bg-slate-50'}`}>Users</button>
        <button onClick={() => setTab('roles')} className={`rounded-md px-3 py-1.5 text-[10px] font-bold ${tab === 'roles' ? 'bg-[#4714a1] text-white' : 'border border-slate-200 bg-white text-slate-600 hover:bg-slate-50'}`}>Roles &amp; Permissions</button>
        {tab === 'users' && canCreateUsers && <button onClick={() => setEditingUser(null)} className="ml-auto flex h-8 items-center gap-1.5 rounded-md bg-[#4714a1] px-3 text-[11px] font-bold text-white hover:bg-[#5419b5]"><Plus size={14} /> Add User</button>}
        {tab === 'roles' && <button onClick={exportRoles} className="ml-auto flex h-8 items-center gap-1.5 rounded-md border border-slate-200 px-3 text-[11px] font-semibold text-slate-600 hover:bg-slate-50"><Download size={14} /> Export Roles</button>}
        {tab === 'roles' && canCreateRoles && <button onClick={() => setEditingRole(null)} className={`flex h-8 items-center gap-1.5 rounded-md bg-[#4714a1] px-3 text-[11px] font-bold text-white hover:bg-[#5419b5] ${tab === 'roles' ? '' : 'ml-auto'}`}><Plus size={14} /> Add Role</button>}
      </div>
      {loadError && <div className="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-[10px] font-semibold text-red-600">{loadError}. Check that you are signed in and the API is running.</div>}
      {feedback && <div role="status" className={`rounded-md border px-3 py-2 text-[10px] font-semibold ${feedback.tone === 'ok' ? 'border-emerald-200 bg-emerald-50 text-emerald-700' : 'border-red-200 bg-red-50 text-red-600'}`}>{feedback.text}</div>}

      {tab === 'users' && (
        <div className="rounded-xl border border-slate-100 bg-white shadow-sm">
          <div className="flex flex-wrap items-center gap-2 border-b border-slate-100 px-4 py-3">
            <div className="flex h-8 items-center gap-2 rounded-md bg-slate-50 px-3 text-slate-400"><Search size={14} /><input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Search name, username, email..." className="w-40 bg-transparent text-xs outline-none" /></div>
            <select value={roleFilter} onChange={(e) => setRoleFilter(e.target.value)} className="h-8 rounded-md border border-slate-200 px-2 text-[11px] outline-none"><option>All</option>{roles.map((r) => <option key={r.id}>{r.name}</option>)}</select>
            <select value={statusFilter} onChange={(e) => setStatusFilter(e.target.value)} className="h-8 rounded-md border border-slate-200 px-2 text-[11px] outline-none">{['All', 'Active', 'Inactive'].map((s) => <option key={s}>{s}</option>)}</select>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-[11px]">
              <thead className="bg-slate-50 text-[9px] uppercase tracking-wider text-slate-400"><tr>{['Name', 'Username', 'Email', 'Role', 'Status', 'Last Login', 'Created', 'Actions'].map((h) => <th key={h} className="px-3 py-2.5 text-left font-bold">{h}</th>)}</tr></thead>
              <tbody>
                {filteredUsers.map((u) => <tr key={u.id} className="border-t border-slate-50 hover:bg-slate-50/50">
                  <td className="px-3 py-2.5 font-bold">{u.name}</td>
                  <td className="px-3 py-2.5 text-slate-500">{u.username}</td>
                  <td className="px-3 py-2.5 text-slate-500">{u.email}</td>
                  <td className="px-3 py-2.5"><Badge color="violet">{u.role}</Badge></td>
                  <td className="px-3 py-2.5"><Badge color={u.status === 'Active' ? 'green' : 'red'}>{u.status}</Badge></td>
                  <td className="px-3 py-2.5 text-slate-400">{u.last_login ? new Date(u.last_login).toLocaleString('en-IN', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' }) : '—'}</td>
                  <td className="px-3 py-2.5 text-slate-400">{new Date(u.created_at).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' })}</td>
                  <td className="px-3 py-2.5"><div className="flex items-center gap-1">
                    <button onClick={() => setSelectedUser(u)} className="grid h-6 w-6 place-items-center rounded bg-slate-100 text-slate-500 hover:bg-slate-200" title="View"><Eye size={12} /></button>
                    {canEditUsers && <button onClick={() => setEditingUser(u)} className="grid h-6 w-6 place-items-center rounded bg-slate-100 text-slate-500 hover:bg-slate-200" title="Edit"><Pencil size={12} /></button>}
                    {canEditUsers && <button onClick={() => requestAction('reset-access', u)} className="grid h-6 w-6 place-items-center rounded bg-slate-100 text-slate-500 hover:bg-slate-200" title="Reset Access"><KeyRound size={12} /></button>}
                    {canDisableUsers && <button onClick={() => requestAction('delete-user', u)} className="grid h-6 w-6 place-items-center rounded bg-red-50 text-red-500 hover:bg-red-100" title="Delete User"><Trash2 size={12} /></button>}
                  </div></td>
                </tr>)}
              </tbody>
            </table>
            {filteredUsers.length === 0 && <EmptyState message="No users found" />}
          </div>
        </div>
      )}

      {tab === 'roles' && (
        <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
          {roles.map((r) => {
            const userCount = users.filter((u) => u.role === r.name).length;
            const isFullAccess = !!r.permissions.all;
            return <div key={r.id} className="rounded-xl border border-slate-100 bg-white p-4 shadow-sm">
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-2"><span className={`grid h-8 w-8 place-items-center rounded-lg ${r.is_system ? 'bg-purple-50 text-[#6f39bd]' : 'bg-emerald-50 text-emerald-600'}`}><ShieldCheck size={16} /></span><div><p className="text-xs font-bold">{r.name}</p><p className="text-[9px] text-slate-400">{r.is_system ? 'System Role' : 'Custom Role'}</p></div></div>
                <Badge color="slate">{userCount} users</Badge>
              </div>
              <p className="mt-3 text-[10px] text-slate-500">{r.description}</p>
              <div className="mt-3 flex flex-wrap gap-1">
                {isFullAccess ? <Badge color="violet">Full System Access</Badge> : Object.keys(r.permissions).map((m) => <Badge key={m} color="slate">{m}</Badge>)}
              </div>
              <div className="mt-3 flex gap-1.5 border-t border-slate-50 pt-3 text-[9px] text-slate-400">
                <span>{isFullAccess ? 'All permissions' : `${Object.keys(r.permissions).length} modules`}</span>
              </div>
              <div className="mt-3 flex gap-1.5">
                <button onClick={() => setSelectedRole(r)} className="flex-1 rounded-md border border-slate-200 py-2 text-[10px] font-bold text-slate-600 hover:bg-slate-50">View Permissions</button>
                {canEditRoles && <button onClick={() => setEditingRole(r)} className="grid h-8 w-8 place-items-center rounded-md border border-slate-200 text-slate-500 hover:bg-slate-50" title="Edit Role"><Pencil size={13} /></button>}
                {canDeleteRoles && !r.is_system && <button onClick={() => requestAction('delete-role', r)} className="grid h-8 w-8 place-items-center rounded-md border border-red-200 text-red-500 hover:bg-red-50" title="Delete Role"><Trash2 size={13} /></button>}
              </div>
            </div>;
          })}
        </div>
      )}

      {overlays}
    </div>
  );
}

function UserDetail({ user, role, canEdit, canDisable, onBack, onEdit, onRequestAction }: { user: SystemUser; role: SystemRole | undefined; canEdit: boolean; canDisable: boolean; onBack: () => void; onEdit: () => void; onRequestAction: (kind: PendingKind) => void }) {
  const [status, setStatus] = useState(user.status);
  const [err, setErr] = useState<string | null>(null);

  async function toggleStatus() {
    const next = status === 'Active' ? 'Inactive' : 'Active';
    setErr(null);
    try {
      await api(`/api/users/${user.id}/${next === 'Active' ? 'activate' : 'deactivate'}`, { method: 'POST' });
      setStatus(next);
    } catch (error) {
      setErr(error instanceof Error ? error.message : 'Unable to change status');
    }
  }

  return (
    <div className="space-y-3">
      <div className="flex items-center gap-3">
        <button onClick={onBack} className="grid h-8 w-8 place-items-center rounded-full border border-slate-200 text-slate-500 hover:bg-slate-50">←</button>
        <div className="grid h-10 w-10 place-items-center rounded-lg bg-[#4714a1] text-sm font-bold text-white">{user.name.split(' ').map((n) => n[0]).join('').slice(0, 2)}</div>
        <div><h2 className="text-base font-bold">{user.name}</h2><p className="text-[10px] text-slate-400">{user.email}</p></div>
        <Badge color={status === 'Active' ? 'green' : 'red'}>{status}</Badge>
        {user.force_password_change && <Badge color="amber">Access reset</Badge>}
      </div>
      {err && <p role="alert" className="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-[10px] font-semibold text-red-600">{err}</p>}
      <div className="grid gap-3 xl:grid-cols-3">
        <Panel title="User Information" icon={UserCog}>
          <div className="space-y-2 text-[11px]">
            {[['Name', user.name], ['Username', user.username], ['Email', user.email], ['Role', user.role], ['Status', status], ['Account Expires', user.account_expires_at ? new Date(user.account_expires_at).toLocaleDateString('en-IN') : 'Never'], ['Last Login', user.last_login ? new Date(user.last_login).toLocaleString('en-IN') : '—'], ['Created', new Date(user.created_at).toLocaleDateString('en-IN')]].map(([k, v]) => <div key={k} className="flex justify-between border-b border-slate-50 pb-1.5"><span className="text-slate-500">{k}</span><b>{v}</b></div>)}
          </div>
        </Panel>
        <Panel title="Role & Permissions" icon={ShieldCheck}>
          {role ? <div className="space-y-2 text-[11px]">
            <div className="flex justify-between border-b border-slate-50 pb-1.5"><span className="text-slate-500">Role</span><b>{role.name}</b></div>
            <p className="text-[10px] text-slate-500">{role.description}</p>
            <div className="mt-2 space-y-1">
              {role.permissions.all ? <Badge color="violet">Full System Access</Badge> : Object.entries(role.permissions).map(([mod, perms]) => <div key={mod} className="rounded-md bg-slate-50 p-2"><p className="text-[10px] font-bold">{mod}</p><div className="mt-1 flex flex-wrap gap-1">{perms.map((p) => <Badge key={p} color="slate">{p}</Badge>)}</div></div>)}
            </div>
          </div> : <EmptyState message="Role not found" />}
        </Panel>
        <Panel title="Actions" icon={UserCog}>
          <div className="space-y-2">
            {canDisable && <button onClick={toggleStatus} className={`flex w-full items-center justify-center gap-2 rounded-md py-2.5 text-[10px] font-bold ${status === 'Active' ? 'bg-red-50 text-red-600 hover:bg-red-100' : 'bg-emerald-50 text-emerald-600 hover:bg-emerald-100'}`}>{status === 'Active' ? <><XCircle size={14} /> Deactivate User</> : <><CheckCircle size={14} /> Activate User</>}</button>}
            {canEdit && <button onClick={() => onRequestAction('reset-access')} className="flex w-full items-center justify-center gap-2 rounded-md border border-slate-200 py-2.5 text-[10px] font-bold text-slate-600 hover:bg-slate-50"><KeyRound size={14} /> Reset Access</button>}
            {canEdit && <button onClick={onEdit} className="flex w-full items-center justify-center gap-2 rounded-md border border-slate-200 py-2.5 text-[10px] font-bold text-slate-600 hover:bg-slate-50"><Pencil size={14} /> Edit User</button>}
            {canDisable && <button onClick={() => onRequestAction('delete-user')} className="flex w-full items-center justify-center gap-2 rounded-md border border-red-200 py-2.5 text-[10px] font-bold text-red-600 hover:bg-red-50"><Trash2 size={14} /> Delete User</button>}
            {!canEdit && !canDisable && <p className="text-[10px] text-slate-400">You do not have permission to manage this account.</p>}
          </div>
        </Panel>
      </div>
    </div>
  );
}

function RoleDetail({ role, canEdit, canDelete, canManagePermissions, onBack, onEdit, onRequestAction, onChanged }: { role: SystemRole; canEdit: boolean; canDelete: boolean; canManagePermissions: boolean; onBack: () => void; onEdit: () => void; onRequestAction: (kind: PendingKind) => void; onChanged: () => void }) {
  return (
    <div className="space-y-3">
      <div className="flex items-center gap-3">
        <button onClick={onBack} className="grid h-8 w-8 place-items-center rounded-full border border-slate-200 text-slate-500 hover:bg-slate-50">←</button>
        <h2 className="text-base font-bold">{role.name}</h2>
        {role.is_system && <Badge color="violet">System Role</Badge>}
        <div className="ml-auto flex gap-1.5">
          {canEdit && <button onClick={onEdit} className="flex items-center gap-1.5 rounded-md border border-slate-200 px-3 py-2 text-[10px] font-bold text-slate-600 hover:bg-slate-50"><Pencil size={12} /> Edit Role</button>}
          {canDelete && !role.is_system && <button onClick={() => onRequestAction('delete-role')} className="flex items-center gap-1.5 rounded-md border border-red-200 px-3 py-2 text-[10px] font-bold text-red-600 hover:bg-red-50"><Trash2 size={12} /> Delete Role</button>}
        </div>
      </div>
      <p className="text-[11px] text-slate-600">{role.description}</p>
      <Panel title="Permission Matrix" icon={ShieldCheck}>
        <RolePermissionsPanel role={role} canManage={canManagePermissions} onChanged={onChanged} />
      </Panel>
    </div>
  );
}
