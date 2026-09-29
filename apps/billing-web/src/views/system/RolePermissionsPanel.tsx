import { useEffect, useMemo, useState } from 'react';
import { CheckCircle, Loader2, ShieldCheck } from 'lucide-react';
import { api } from '@/lib/api';
import type { SystemRole } from '@/lib/types';

type Permission = { id: string; key: string; module: string; resource: string; action: string; description: string | null };
type Granted = Permission & { scope: string };

// Editing the matrix is gated on system.permissions.manage; the server enforces
// the same permission on PUT /api/roles/:id/permissions and additionally
// refuses to strip system.permissions.manage from the last role holding it.
export function RolePermissionsPanel({ role, canManage, onChanged }: { role: SystemRole; canManage: boolean; onChanged: () => void }) {
  const [all, setAll] = useState<Permission[]>([]);
  const [granted, setGranted] = useState<Granted[]>([]);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setLoadError(null);
    setErr(null);
    setNotice(null);
    Promise.all([api<Permission[]>('/api/permissions'), api<Granted[]>(`/api/roles/${role.id}/permissions`)])
      .then(([permissionRows, grantedRows]) => {
        if (cancelled) return;
        setAll(permissionRows);
        setGranted(grantedRows);
        setSelected(new Set(grantedRows.map((p) => p.id)));
      })
      .catch((error) => { if (!cancelled) setLoadError(error instanceof Error ? error.message : 'Unable to load permissions'); });
    return () => { cancelled = true; };
  }, [role.id]);

  const byModule = useMemo(() => {
    const grouped = new Map<string, Permission[]>();
    for (const permission of all) {
      const bucket = grouped.get(permission.module) ?? [];
      bucket.push(permission);
      grouped.set(permission.module, bucket);
    }
    return [...grouped.entries()].sort((a, b) => a[0].localeCompare(b[0]));
  }, [all]);

  function toggle(id: string) {
    setNotice(null);
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  function toggleModule(module: string, permissions: Permission[]) {
    setNotice(null);
    setSelected((prev) => {
      const next = new Set(prev);
      const allOn = permissions.every((p) => next.has(p.id));
      for (const p of permissions) { if (allOn) next.delete(p.id); else next.add(p.id); }
      return next;
    });
  }

  async function save() {
    setSaving(true);
    setErr(null);
    setNotice(null);
    try {
      await api(`/api/roles/${role.id}/permissions`, { method: 'PUT', body: JSON.stringify({ permissionIds: [...selected], scope: 'all' }) });
      setNotice('Permissions saved');
      const refreshed = await api<Granted[]>(`/api/roles/${role.id}/permissions`);
      setGranted(refreshed);
      onChanged();
    } catch (error) {
      setErr(error instanceof Error ? error.message : 'Unable to save permissions');
    } finally {
      setSaving(false);
    }
  }

  const dirty = useMemo(() => {
    const initial = new Set(granted.map((p) => p.id));
    if (initial.size !== selected.size) return true;
    return [...selected].some((id) => !initial.has(id));
  }, [selected, granted]);

  if (loadError) return <div className="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-[10px] font-semibold text-red-600">{loadError}</div>;

  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between">
        <p className="text-[10px] text-slate-500">{selected.size} of {all.length} permissions selected</p>
        {canManage && <button onClick={save} disabled={saving || !dirty} className="flex items-center gap-1.5 rounded-md bg-[#4714a1] px-3 py-2 text-[10px] font-bold text-white hover:bg-[#5419b5] disabled:opacity-50">{saving && <Loader2 size={12} className="animate-spin" />}{saving ? 'Saving...' : 'Save Permissions'}</button>}
      </div>
      {!canManage && <div className="flex items-center gap-2 rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-[10px] font-semibold text-amber-800"><ShieldCheck size={13} /> You need system.permissions.manage to change role permissions.</div>}
      {notice && <p className="flex items-center gap-1.5 text-[10px] font-semibold text-emerald-600"><CheckCircle size={13} /> {notice}</p>}
      {err && <p role="alert" className="text-[10px] font-semibold text-red-500">{err}</p>}
      {byModule.map(([module, permissions]) => (
        <div key={module} className="rounded-lg border border-slate-100 p-3">
          <div className="flex items-center justify-between">
            <p className="text-[11px] font-bold">{module}</p>
            {canManage && <button onClick={() => toggleModule(module, permissions)} className="text-[9px] font-bold text-[#6f39bd] hover:underline">Toggle all</button>}
          </div>
          <div className="mt-2 grid gap-1.5 sm:grid-cols-2 lg:grid-cols-3">
            {permissions.map((permission) => (
              <label key={permission.id} className={`flex items-start gap-2 rounded-md border px-2 py-1.5 text-[10px] ${selected.has(permission.id) ? 'border-purple-200 bg-purple-50' : 'border-slate-100'}`}>
                <input type="checkbox" checked={selected.has(permission.id)} disabled={!canManage} onChange={() => toggle(permission.id)} className="mt-0.5 accent-[#4714a1]" />
                <span className="min-w-0">
                  <span className="block font-semibold text-slate-700">{permission.resource} · {permission.action}</span>
                  {permission.description && <span className="block text-[9px] text-slate-400">{permission.description}</span>}
                </span>
              </label>
            ))}
          </div>
        </div>
      ))}
    </div>
  );
}
