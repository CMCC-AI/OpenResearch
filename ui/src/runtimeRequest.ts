function withActiveLocaleHeaders(headers?: HeadersInit): Headers {
  const merged = new Headers(headers);
  let locale = "en";
  try {
    const raw =
      (typeof localStorage !== "undefined" ? localStorage.getItem("orx:locale") : null) ||
      (typeof document !== "undefined" ? document.documentElement.lang : null);
    if (raw) {
      const cleaned = raw.trim().split(/[.@]/)[0].trim().toLowerCase();
      if (cleaned === "zh" || cleaned.startsWith("zh-") || cleaned.startsWith("zh_")) {
        locale = "zh-CN";
      }
    }
  } catch {
    // Ignore storage access errors in restricted contexts.
  }
  if (!merged.has("x-orx-locale")) merged.set("X-Orx-Locale", locale);
  if (!merged.has("accept-language")) merged.set("Accept-Language", locale);
  return merged;
}

let scope = new AbortController();
export function cancelRuntimeRequests() {
  scope.abort(new DOMException("Workspace changed", "AbortError"));
  scope = new AbortController();
}

const retryDelaysMs = [400, 700, 1000, 1500];

/** Only a gateway response issued BEFORE forwarding may be retried. Network
 * errors and responses from the executor are never automatically replayed. */
export async function runtimeFetch(url: string, init?: RequestInit): Promise<Response> {
  const write = !["GET", "HEAD"].includes(init?.method?.toUpperCase() || "GET");
  const deadline = write ? Date.now() + 180000 : Infinity;
  const signal = init?.signal ? AbortSignal.any([scope.signal, init.signal]) : scope.signal;
  const headers = withActiveLocaleHeaders(init?.headers);
  let attempt = 0;
  while (true) {
    signal.throwIfAborted();
    const response = await fetch(url, { ...init, headers });
    if (response.status !== 503 || response.headers.get("x-orx-runtime-pending") !== "1"
      || init?.body instanceof ReadableStream || init?.keepalive || Date.now() >= deadline) return response;
    await response.body?.cancel();
    const delay = retryDelaysMs[Math.min(attempt, retryDelaysMs.length - 1)];
    attempt++;
    await pause(delay, signal);
  }
}

function pause(ms: number, signal?: AbortSignal | null): Promise<void> {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const abort = () => { clearTimeout(timer); reject(signal?.reason); };
    const timer = setTimeout(() => { signal?.removeEventListener("abort", abort); resolve(); }, ms);
    signal?.addEventListener("abort", abort, { once: true });
  });
}
