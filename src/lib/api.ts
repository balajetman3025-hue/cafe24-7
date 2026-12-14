const TOKEN_STORAGE_KEY = 'zaplocal_token';

function resolveApiBaseUrl(): string {
  const configured = (import.meta.env.VITE_API_URL || import.meta.env.VITE_BACKEND_URL || '').trim();
  if (configured) {
    return configured.replace(/\/+$/, '');
  }
  if (typeof window !== 'undefined' && window.location.hostname.endsWith('vercel.app')) {
    return 'https://zaplocal.onrender.com';
  }
  return '';
}

export const API_BASE_URL = resolveApiBaseUrl();
export const OWNER_PORTAL_URL = (import.meta.env.VITE_OWNER_URL as string | undefined)?.trim() || 'https://zaplocalowner.vercel.app';
export const DRIVER_PORTAL_URL = (import.meta.env.VITE_DRIVER_URL as string | undefined)?.trim() || 'https://drivercafe24.vercel.app';

export function resolveAssetUrl(url?: string | null): string {
  if (!url) return '';
  if (url.startsWith('/uploads/') && API_BASE_URL) {
    return `${API_BASE_URL}${url}`;
  }
  return url;
}

let authToken: string | null = null;

function readStoredToken(): string | null {
  try {
    return typeof window !== 'undefined' ? window.localStorage.getItem(TOKEN_STORAGE_KEY) : null;
  } catch {
    return null;
  }
}

export function setApiToken(token: string | null) {
  authToken = token;
  try {
    if (typeof window !== 'undefined') {
      if (token) {
        window.localStorage.setItem(TOKEN_STORAGE_KEY, token);
      } else {
        window.localStorage.removeItem(TOKEN_STORAGE_KEY);
      }
    }
  } catch {
    // Ignore storage errors in private browsing
  }
}

export function getApiToken(): string | null {
  if (!authToken) {
    authToken = readStoredToken();
  }
  return authToken;
}

export async function apiRequest<T>(path: string, options: RequestInit = {}): Promise<T> {
  const headers = new Headers(options.headers || {});
  headers.set('X-Requested-With', 'ZapLocal');
  const token = getApiToken();
  if (token && !headers.has('Authorization')) {
    headers.set('Authorization', `Bearer ${token}`);
  }
  if (!(options.body instanceof FormData) && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }

  const res = await fetch(`${API_BASE_URL}/api${path}`, {
    ...options,
    headers,
    credentials: 'include',
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || `Request failed (${res.status})`);
  }
  return data as T;
}

export async function uploadImages(files: FileList | File[]): Promise<string[]> {
  const formData = new FormData();
  const fileArr = Array.from(files);
  for (const file of fileArr) {
    formData.append('files', file);
  }
  const result = await apiRequest<{ urls: string[] }>('/uploads', {
    method: 'POST',
    body: formData,
  });
  return result.urls;
}

export function parseJsonArray(raw: string | undefined | null, fallback: string[] = []): string[] {
  if (!raw) return fallback;
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : fallback;
  } catch {
    return fallback;
  }
}
