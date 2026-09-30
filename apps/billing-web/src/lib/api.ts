export const API_URL = import.meta.env.VITE_API_URL || 'http://localhost:4000';
const TOKEN_KEY = 'opal_line_session_token';

export type ApiUser = {
  id: string;
  name: string;
  username: string;
  email: string;
  roles?: { id: string; name: string }[];
  permissions: string[];
};

// Carries the HTTP status so callers can branch on "no such record" (404)
// instead of pattern-matching the human-readable message.
export class ApiError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
  }
}

export function getToken() { return localStorage.getItem(TOKEN_KEY); }
export function clearToken() { localStorage.removeItem(TOKEN_KEY); }

export async function api<T>(path: string, options?: RequestInit): Promise<T> {
  const token = getToken();
  const response = await fetch(`${API_URL}${path}`, {
    ...options,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...options?.headers },
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new ApiError(response.status, body.message || 'Request failed');
  return body.data as T;
}

// Fetches a non-JSON (HTML) endpoint with the same bearer session as `api`.
// Do NOT replace this with window.open(API_URL + path): a browser navigation
// carries no Authorization header, which is how invoice printing broke.
export async function apiText(path: string): Promise<string> {
  const token = getToken();
  const response = await fetch(`${API_URL}${path}`, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  });
  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw new ApiError(response.status, (body as { message?: string }).message || 'Request failed');
  }
  return response.text();
}

export async function login(identity: string, password: string) {
  const response = await fetch(`${API_URL}/api/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ identity, password }) });
  const body = await response.json();
  if (!response.ok) throw new Error(body.message || 'Unable to sign in');
  localStorage.setItem(TOKEN_KEY, body.data.token);
  return api<ApiUser>('/api/auth/me');
}

export async function logout() {
  try { if (getToken()) await api('/api/auth/logout', { method: 'POST' }); } finally { clearToken(); }
}

// Multipart upload (product media). Uses XMLHttpRequest so per-file progress is
// observable; Content-Type is left unset so the browser adds the multipart
// boundary — setting it manually would break the request.
export function apiUpload<T>(path: string, formData: FormData, onProgress?: (percent: number) => void): Promise<T> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', `${API_URL}${path}`);
    const token = getToken();
    if (token) xhr.setRequestHeader('Authorization', `Bearer ${token}`);
    if (onProgress) {
      xhr.upload.onprogress = (event) => {
        if (event.lengthComputable) onProgress(Math.round((event.loaded / event.total) * 100));
      };
    }
    xhr.onload = () => {
      let body: { message?: string; data?: T } = {};
      try { body = JSON.parse(xhr.responseText); } catch { /* non-JSON error body */ }
      if (xhr.status >= 200 && xhr.status < 300) resolve(body.data as T);
      else reject(new Error(body.message || 'Upload failed'));
    };
    xhr.onerror = () => reject(new Error('Upload failed'));
    xhr.send(formData);
  });
}
