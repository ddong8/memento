import { extractApiErrorMessage, isApiErrorEnvelope } from "@memento/core";

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

/**
 * React Native / Hermes compatible fetch timeout wrapper using AbortController
 * (AbortSignal.timeout is unavailable or inconsistent across Hermes/RN runtimes).
 */
export async function fetchWithTimeout(
  input: string,
  init: RequestInit = {},
  timeoutMs = 8_000,
  fetchImpl: FetchLike = fetch,
): Promise<Response> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  const externalSignal = init.signal;
  const onExternalAbort = () => ctrl.abort();
  if (externalSignal) {
    if (externalSignal.aborted) {
      clearTimeout(timer);
      ctrl.abort();
    } else {
      externalSignal.addEventListener("abort", onExternalAbort, { once: true });
    }
  }
  try {
    return await fetchImpl(input, { ...init, signal: ctrl.signal });
  } finally {
    clearTimeout(timer);
    externalSignal?.removeEventListener("abort", onExternalAbort);
  }
}

/** Parse a JSON/text HTTP error response using `@memento/core`'s shared `ApiErrorEnvelope` contract. */
export async function readApiErrorMessage(res: Response, fallback: string): Promise<string> {
  const data = await res.json().catch(() => null);
  return extractApiErrorMessage(data, fallback);
}

/** Plain-language message for a failed call. */
export function describeError(e: unknown): string {
  if (e instanceof ApiError) {
    if (e.status === 401) {
      if (e.message && e.message.includes("Invalid credentials")) return "账号或密码错误，请检查后再试";
      return "登录已过期或凭证无效，请重新登录";
    }
    if (e.status === 404) return "服务端版本太旧，没有这个功能";
    if (e.status >= 500) return `服务端出错（${e.status}），稍后再试`;
    return e.message;
  }
  if (e instanceof TypeError) return "连不上服务端，检查网络后再试";
  if (isApiErrorEnvelope(e)) return extractApiErrorMessage(e);
  return extractApiErrorMessage(e, String(e));
}
