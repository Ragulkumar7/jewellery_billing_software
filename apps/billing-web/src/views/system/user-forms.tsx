import { useState } from 'react';
import { X, ChevronDown, ChevronUp } from 'lucide-react';
import { api } from '@/lib/api';
import type { SystemRole, SystemUser } from '@/lib/types';

function Field({ label, htmlFor, children }: { label: string; htmlFor?: string; children: React.ReactNode }) {
  return (
    <div>
      <label htmlFor={htmlFor} className="text-[9px] font-bold uppercase text-slate-400">{label}</label>
      {children}
    </div>
  );
}

const inputClass = 'mt-1 h-9 w-full rounded-md border border-slate-200 px-3 text-[11px] outline-none focus:border-[#6f39bd] focus:ring-2 focus:ring-purple-100';

function RoleSelect({ id, roles, value, onChange }: { id: string; roles: SystemRole[]; value: string; onChange: (roleId: string) => void }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="relative">
      <button type="button" id={id} aria-haspopup="listbox" aria-expanded={open} onClick={() => setOpen((prev) => !prev)} className="mt-1 flex h-11 w-full items-center justify-between rounded-md border border-slate-200 bg-white px-3 text-left text-[11px] outline-none transition hover:border-[#b99be8] focus:border-[#6f39bd] focus:ring-2 focus:ring-purple-100">
        <span className={value ? 'font-medium text-slate-700' : 'text-slate-400'}>{roles.find((role) => role.id === value)?.name || 'Select Role'}</span>
        {open ? <ChevronUp size={15} className="text-slate-500" /> : <ChevronDown size={15} className="text-slate-500" />}
      </button>
      {open && (
        <div role="listbox" className="absolute bottom-full left-0 z-[70] mb-1 max-h-56 w-full overflow-y-auto rounded-md border border-slate-200 bg-white p-1 shadow-xl">
          {roles.length === 0
            ? <p className="px-3 py-3 text-center text-[10px] text-slate-400">No roles loaded. Refresh after signing in as Master Admin.</p>
            : roles.map((role) => (
              <button
                type="button"
                role="option"
                aria-selected={value === role.id}
                key={role.id}
                onClick={() => { onChange(role.id); setOpen(false); }}
                className={`block min-h-10 w-full rounded px-3 py-2 text-left text-[11px] transition ${value === role.id ? 'bg-purple-50 font-bold text-[#4714a1]' : 'text-slate-700 hover:bg-slate-50'}`}
              >
                {role.name}
              </button>
            ))}
        </div>
      )}
    </div>
  );
}

function Modal({ title, onClose, children }: { title: string; onClose: () => void; children: React.ReactNode }) {
  return (
    <div className="fixed inset-0 z-50 grid place-items-center bg-black/30 p-4" onClick={onClose}>
      <div role="dialog" aria-modal="true" aria-label={title} className="w-full max-w-md rounded-xl bg-white p-5 shadow-xl" onClick={(e) => e.stopPropagation()}>
        <div className="mb-4 flex items-center justify-between">
          <p className="text-sm font-bold">{title}</p>
          <button onClick={onClose} aria-label="Close"><X size={16} /></button>
        </div>
        {children}
      </div>
    </div>
  );
}

export function UserFormModal({ user, roles, onClose, onSaved }: { user?: SystemUser | null; roles: SystemRole[]; onClose: () => void; onSaved: () => void }) {
  const editing = Boolean(user);
  const [form, setForm] = useState({
    firstName: user?.first_name || user?.name?.split(' ')[0] || '',
    lastName: user?.last_name ?? (user?.name ? user.name.split(' ').slice(1).join(' ') : ''),
    username: user?.username || '',
    email: user?.email || '',
    password: '',
    roleId: user?.role_id || '',
    expiresOn: user?.account_expires_at ? user.account_expires_at.slice(0, 10) : '',
  });
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  async function save() {
    if (!form.firstName || !form.username || !form.email || !form.roleId) { setErr('First name, username, email and role are required'); return; }
    if (!editing && form.password.length < 12) { setErr('Password must contain at least 12 characters'); return; }
    setSaving(true);
    setErr(null);
    try {
      if (editing) {
        await api(`/api/users/${user!.id}`, {
          method: 'PUT',
          body: JSON.stringify({
            firstName: form.firstName,
            lastName: form.lastName,
            username: form.username,
            email: form.email,
            roleId: form.roleId,
            accountExpiresAt: form.expiresOn ? new Date(`${form.expiresOn}T23:59:59Z`).toISOString() : null,
          }),
        });
      } else {
        await api('/api/users', { method: 'POST', body: JSON.stringify({ ...form, lastName: form.lastName || undefined, password: form.password }) });
      }
      onSaved();
    } catch (error) {
      setErr(error instanceof Error ? error.message : 'Unable to save user');
    } finally {
      setSaving(false);
    }
  }

  return (
    <Modal title={editing ? 'Edit User' : 'Add New User'} onClose={onClose}>
      <div className="space-y-3">
        <div className="grid grid-cols-2 gap-3">
          <Field label="First Name" htmlFor="user-first-name"><input id="user-first-name" value={form.firstName} onChange={(e) => setForm({ ...form, firstName: e.target.value })} className={inputClass} /></Field>
          <Field label="Last Name" htmlFor="user-last-name"><input id="user-last-name" value={form.lastName} onChange={(e) => setForm({ ...form, lastName: e.target.value })} className={inputClass} /></Field>
        </div>
        <Field label="Username" htmlFor="user-username"><input id="user-username" value={form.username} onChange={(e) => setForm({ ...form, username: e.target.value })} className={inputClass} /></Field>
        <Field label="Email" htmlFor="user-email"><input id="user-email" type="email" value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} className={inputClass} /></Field>
        {!editing && <Field label="Temporary Password" htmlFor="user-password"><input id="user-password" type="password" value={form.password} onChange={(e) => setForm({ ...form, password: e.target.value })} className={inputClass} placeholder="At least 12 characters" /></Field>}
        {editing && <Field label="Account Expires On" htmlFor="user-expiry"><input id="user-expiry" type="date" value={form.expiresOn} onChange={(e) => setForm({ ...form, expiresOn: e.target.value })} className={inputClass} /><p className="mt-1 text-[9px] text-slate-400">Leave empty for no expiry. An expired account cannot sign in.</p></Field>}
        <Field label="Role" htmlFor="user-role"><RoleSelect id="user-role" roles={roles} value={form.roleId} onChange={(roleId) => setForm({ ...form, roleId })} /></Field>
        {editing && <p className="text-[9px] text-slate-400">Passwords are never changed here. Reset Access signs the user out everywhere but leaves their current password valid.</p>}
        {err && <p role="alert" className="text-[10px] font-semibold text-red-500">{err}</p>}
        <button onClick={save} disabled={saving} className="w-full rounded-md bg-[#4714a1] py-2.5 text-[11px] font-bold text-white hover:bg-[#5419b5] disabled:opacity-50">{saving ? 'Saving...' : editing ? 'Save Changes' : 'Add User'}</button>
      </div>
    </Modal>
  );
}

export function RoleFormModal({ role, onClose, onSaved }: { role?: SystemRole | null; onClose: () => void; onSaved: () => void }) {
  const editing = Boolean(role);
  const [form, setForm] = useState({ name: role?.name || '', description: role?.description || '' });
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  async function save() {
    if (!form.name.trim()) { setErr('Role name is required'); return; }
    setSaving(true);
    setErr(null);
    try {
      await api(editing ? `/api/roles/${role!.id}` : '/api/roles', { method: editing ? 'PUT' : 'POST', body: JSON.stringify({ name: form.name.trim(), description: form.description.trim() || null }) });
      onSaved();
    } catch (error) {
      setErr(error instanceof Error ? error.message : 'Unable to save role');
    } finally {
      setSaving(false);
    }
  }

  return (
    <Modal title={editing ? 'Edit Role' : 'Add New Role'} onClose={onClose}>
      <div className="space-y-3">
        <Field label="Role Name" htmlFor="role-name"><input id="role-name" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} className={inputClass} /></Field>
        <Field label="Description" htmlFor="role-description"><textarea id="role-description" rows={3} value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} className="mt-1 w-full rounded-md border border-slate-200 px-3 py-2 text-[11px] outline-none focus:border-[#6f39bd]" /></Field>
        <p className="text-[9px] text-slate-400">Permissions are assigned after the role is created.</p>
        {err && <p role="alert" className="text-[10px] font-semibold text-red-500">{err}</p>}
        <button onClick={save} disabled={saving} className="w-full rounded-md bg-[#4714a1] py-2.5 text-[11px] font-bold text-white hover:bg-[#5419b5] disabled:opacity-50">{saving ? 'Saving...' : editing ? 'Save Changes' : 'Create Role'}</button>
      </div>
    </Modal>
  );
}
