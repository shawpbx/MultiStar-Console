// In-memory Bearer token session helper (never persists tokens to localStorage/sessionStorage)

let inMemoryToken: string | null = null;
let unauthorizedHandler: (() => void) | null = null;
let fetchInstalled = false;
let nativeFetch: typeof window.fetch | null = null;

export function getAuthToken(): string | null {
  return inMemoryToken;
}

export function setAuthToken(token: string | null): void {
  inMemoryToken = token ? token.trim() : null;
}

export function setOnUnauthorized(handler: (() => void) | null): void {
  unauthorizedHandler = handler;
}

function isSameOriginApiUrl(input: RequestInfo | URL): { isApi: boolean; pathname: string } {
  try {
    const raw =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
    const resolved = new URL(raw, window.location.origin);
    if (resolved.origin !== window.location.origin) {
      return { isApi: false, pathname: resolved.pathname };
    }
    return { isApi: resolved.pathname.startsWith('/api/'), pathname: resolved.pathname };
  } catch {
    return { isApi: false, pathname: '' };
  }
}

export function installAuthFetch(): void {
  if (fetchInstalled || typeof window === 'undefined') return;
  fetchInstalled = true;
  nativeFetch = window.fetch.bind(window);

  window.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const baseFetch = nativeFetch!;
    const { isApi, pathname } = isSameOriginApiUrl(input);

    if (!isApi) {
      return baseFetch(input, init);
    }

    const headers = new Headers(
      init?.headers ?? (input instanceof Request ? input.headers : undefined),
    );
    if (inMemoryToken && !headers.has('Authorization')) {
      headers.set('Authorization', `Bearer ${inMemoryToken}`);
    }

    const response = await baseFetch(input, { ...init, headers });

    const isPublicAuthPath =
      pathname === '/api/auth/status' ||
      pathname === '/api/auth/login' ||
      pathname === '/api/auth/setup' ||
      pathname === '/api/auth/logout';

    if (response.status === 401 && !isPublicAuthPath) {
      inMemoryToken = null;
      unauthorizedHandler?.();
    }

    return response;
  };
}

export interface SseStreamHandlers {
  onOpen?: () => void;
  onMessage: (data: string) => void;
  onError?: (status?: number) => void;
}

/**
 * Streams a Server-Sent Events endpoint using fetch() so Authorization: Bearer
 * headers are sent securely without placing tokens in URL query parameters.
 */
export async function streamSseWithAuth(
  url: string,
  handlers: SseStreamHandlers,
  signal: AbortSignal,
): Promise<void> {
  const headers = new Headers({ Accept: 'text/event-stream' });
  if (inMemoryToken) {
    headers.set('Authorization', `Bearer ${inMemoryToken}`);
  }

  const res = await fetch(url, {
    method: 'GET',
    headers,
    cache: 'no-store',
    signal,
  });

  if (!res.ok || !res.body) {
    handlers.onError?.(res.status);
    return;
  }

  handlers.onOpen?.();

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  try {
    while (!signal.aborted) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      const chunks = buffer.split(/\r?\n\r?\n/);
      buffer = chunks.pop() ?? '';

      for (const chunk of chunks) {
        const dataLines: string[] = [];
        for (const line of chunk.split(/\r?\n/)) {
          if (line.startsWith('data:')) {
            dataLines.push(line.slice(5).trimStart());
          }
        }
        if (dataLines.length > 0) {
          handlers.onMessage(dataLines.join('\n'));
        }
      }
    }
  } finally {
    try {
      await reader.cancel();
    } catch {
      // ignore cancellation error
    }
  }

  if (!signal.aborted) {
    handlers.onError?.();
  }
}
