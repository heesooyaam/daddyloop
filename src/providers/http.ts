import { AppError } from '../core/types.js';
import type { GitHubQuota } from './github-quota.js';
import { redact } from '../core/security.js';
export type Fetch = typeof fetch;
export class ProviderHttp {
  constructor(
    readonly baseUrl: string,
    readonly headers: Record<string, string>,
    readonly fetcher: Fetch = fetch,
    readonly quota?: GitHubQuota,
  ) {}
  async request<T>(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
    if (!path.startsWith('/') || path.startsWith('//'))
      throw new AppError('invalid_path', 'Invalid provider API path', 400);
    this.quota?.check(method);
    let response: Response;
    try {
      response = await this.fetcher(this.baseUrl + path, {
        method,
        headers: { ...this.headers, 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: signal ?? AbortSignal.timeout(30000),
        redirect: 'error',
      });
    } catch (error) {
      if (!signal?.aborted) this.quota?.unavailable(method);
      throw new AppError(
        'provider_unreachable',
        `Provider request did not finish: ${redact(String(error))}`,
        502,
      );
    }
    if (response.status === 204) return undefined as T;
    const bodyText = await response.text().catch((error) => {
      if (!signal?.aborted) this.quota?.unavailable(method);
      throw new AppError(
        'provider_unreachable',
        `Provider response did not finish: ${redact(String(error))}`,
        502,
      );
    });
    if (!response.ok) {
      const text = redact(bodyText.slice(0, 1200));
      this.quota?.observe(response, method, text);
      throw new AppError(
        `provider_${response.status}`,
        `${method} ${path.split('?')[0]}: HTTP ${response.status} ${text}`,
        response.status === 404 ? 404 : 502,
      );
    }
    try {
      return bodyText ? (JSON.parse(bodyText) as T) : (undefined as T);
    } catch {
      throw new AppError('provider_shape', 'Provider returned invalid JSON', 502);
    }
  }
  async pages<T>(path: string, onPage?: (items: T[]) => void | Promise<void>): Promise<T[]> {
    const all: T[] = [];
    for (let page = 1; page <= 100; page++) {
      const part = await this.request<T[]>(
        'GET',
        `${path}${path.includes('?') ? '&' : '?'}per_page=100&page=${page}`,
      );
      if (!Array.isArray(part))
        throw new AppError('provider_shape', 'Provider returned an unexpected list response', 502);
      if (onPage) await onPage(part);
      all.push(...part);
      if (part.length < 100) return all;
    }
    throw new AppError(
      'pagination_limit',
      'Provider response exceeds 10,000 items; refusing a partial snapshot',
      502,
    );
  }
}
