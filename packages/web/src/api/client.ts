export class ApiError extends Error {
  status: number;
  code: string;
  /** The server's explanation, when it sends one. */
  detail?: string;
  constructor(status: number, code: string, detail?: string) {
    super(code);
    this.detail = detail;
    this.name = "ApiError";
    this.status = status;
    this.code = code;
  }
}

let unauthorizedHandler: () => void = () => {};

/** The app registers the redirect to /login here. */
export function onUnauthorized(handler: () => void): void {
  unauthorizedHandler = handler;
}

/** Builds the ApiError for a non-2xx response and fires the 401 handler (except for /api/auth/ paths). */
export async function failure(path: string, res: Response): Promise<ApiError> {
  let code = `http_${res.status}`;
  let detail: string | undefined;
  try {
    const body = (await res.json()) as { error?: unknown; message?: unknown } | null;
    if (body && typeof body.message === "string" && body.message) detail = body.message;
    if (body && typeof body.error === "string" && body.error) code = body.error;
  } catch {
    // non-JSON body: keep http_<status>
  }
  if (res.status === 401 && !path.startsWith("/api/auth/")) unauthorizedHandler();
  return new ApiError(res.status, code, detail);
}

export async function request(path: string, init: RequestInit & { json?: unknown } = {}): Promise<Response> {
  const { json, headers: rawHeaders, ...rest } = init;
  const method = (rest.method ?? "GET").toUpperCase();
  const headers = new Headers(rawHeaders);
  if (method !== "GET") headers.set("X-Slopmail", "1");
  let body = rest.body;
  if (json !== undefined) {
    headers.set("Content-Type", "application/json");
    body = JSON.stringify(json);
  }
  const res = await fetch(path, { ...rest, method, headers, body, credentials: "same-origin" });
  if (!res.ok) throw await failure(path, res);
  return res;
}

export async function api<T>(path: string, init?: RequestInit & { json?: unknown }): Promise<T> {
  const res = await request(path, init);
  return (await res.json()) as T;
}
