import { lookup as dnsLookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { Readable } from 'node:stream';
import { SourceConnector } from './source.mjs';
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function publicAddress(address) {
  if (isIP(address) === 4) {
    const [a, b, c] = address.split('.').map(Number);
    return !(
      a === 0 ||
      a === 10 ||
      a === 127 ||
      a >= 224 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && (b === 168 || (b === 0 && c === 0) || (b === 0 && c === 2))) ||
      (a === 198 && (b === 18 || b === 19 || b === 51)) ||
      (a === 203 && b === 0 && c === 113)
    );
  }
  if (isIP(address) === 6) {
    const value = address.toLowerCase();
    return !(
      value === '::' ||
      value === '::1' ||
      value.startsWith('fc') ||
      value.startsWith('fd') ||
      /^fe[89ab]/.test(value) ||
      value.startsWith('ff') ||
      value.startsWith('::ffff:')
    );
  }
  return false;
}

async function publicInternetFetch(input, options = {}) {
  const url = new URL(input);
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('unsupported source protocol');
  const hostname = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (
    hostname === 'localhost' ||
    hostname.endsWith('.localhost') ||
    hostname.endsWith('.local') ||
    hostname.endsWith('.internal')
  )
    throw new Error('local and private network sources are blocked');
  const literalFamily = isIP(hostname);
  const addresses = literalFamily
    ? [{ address: hostname, family: literalFamily }]
    : await dnsLookup(hostname, { all: true, verbatim: true });
  if (!addresses.length || addresses.some((item) => !publicAddress(item.address)))
    throw new Error('local and private network sources are blocked');
  const selected = addresses[0];
  const requestImpl = url.protocol === 'https:' ? httpsRequest : httpRequest;
  return new Promise((resolve, reject) => {
    const headers =
      options.headers instanceof Headers ? Object.fromEntries(options.headers) : options.headers;
    const request = requestImpl(
      url,
      {
        method: options.method ?? 'GET',
        headers,
        signal: options.signal,
        lookup: (_name, opts, callback) =>
          opts.all ? callback(null, [selected]) : callback(null, selected.address, selected.family),
      },
      (incoming) => {
        const responseHeaders = new Headers();
        for (const [name, value] of Object.entries(incoming.headers))
          if (value !== undefined) {
            try {
              responseHeaders.set(name, Array.isArray(value) ? value.join(', ') : value);
            } catch {}
          }
        const noBody = [204, 205, 304].includes(incoming.statusCode);
        const response = new Response(noBody ? null : Readable.toWeb(incoming), {
          status: incoming.statusCode,
          statusText: incoming.statusMessage,
          headers: responseHeaders,
        });
        Object.defineProperty(response, 'url', { value: url.href });
        resolve(response);
      },
    );
    request.once('error', reject);
    if (options.body !== undefined && options.body !== null) request.write(options.body);
    request.end();
  });
}

export class HttpSourceConnector extends SourceConnector {
  constructor(
    name,
    {
      fetchImpl = publicInternetFetch,
      minIntervalMs = 250,
      sleep = wait,
      requestTimeoutMs = 30000,
    } = {},
  ) {
    super(name);
    if (typeof fetchImpl !== 'function') throw new TypeError('fetchImpl must be a function');
    if (!Number.isFinite(minIntervalMs) || minIntervalMs < 0 || minIntervalMs > 60000)
      throw new RangeError('minIntervalMs must be between 0 and 60000');
    if (!Number.isInteger(requestTimeoutMs) || requestTimeoutMs < 1 || requestTimeoutMs > 120000)
      throw new RangeError('requestTimeoutMs must be between 1 and 120000');
    this.fetchImpl = fetchImpl;
    this.minIntervalMs = minIntervalMs;
    this.sleep = sleep;
    this.requestTimeoutMs = requestTimeoutMs;
    this.lastRequest = 0;
    this.requestQueue = Promise.resolve();
    this.cooldowns = new Map();
  }
  async request(url) {
    const headers = {
      accept: 'application/json',
      'user-agent':
        'UniversalDataForge/1.0 (+https://github.com/crosscrypto75/Universal-Data-Forge)',
    };
    if (this.fetchImpl === publicInternetFetch && this.lastRequest) await this.sleep(1500);
    const response = await this.rateLimitedFetch(url, { headers });
    if (!response.ok) {
      await response.body?.cancel?.().catch(() => {});
      throw new Error(this.name + ' request failed (' + response.status + ')');
    }
    return response.json();
  }
  async rateLimitedFetch(url, options = {}, beforeFetch) {
    const request = this.requestQueue.then(async () => {
      let currentUrl = new URL(url);
      const headers = Object.fromEntries(new Headers(options.headers));
      for (let redirects = 0; redirects <= 10; redirects++) {
        const remaining = (this.cooldowns.get(currentUrl.origin) ?? 0) - Date.now();
        if (remaining > 0)
          throw new Error(this.name + ' HTTP 429 · ' + Math.ceil(remaining / 1000) + ' s');
        const delay = this.minIntervalMs - (Date.now() - this.lastRequest);
        if (this.lastRequest && delay > 0) await this.sleep(delay);
        beforeFetch?.(currentUrl.href, { redirected: redirects > 0 });
        this.lastRequest = Date.now();
        const controller = new AbortController();
        const timer = options.signal
          ? null
          : setTimeout(() => controller.abort(), this.requestTimeoutMs);
        let response;
        try {
          response = await this.fetchImpl(currentUrl, {
            ...options,
            headers: {
              'user-agent':
                'UniversalDataForge/1.0 (+https://github.com/crosscrypto75/Universal-Data-Forge)',
              ...headers,
            },
            redirect: 'manual',
            signal: options.signal ?? controller.signal,
          });
        } catch (error) {
          if (timer) clearTimeout(timer);
          throw error;
        }
        if (response.status === 429) {
          const retry = response.headers?.get('retry-after');
          const until =
            retry && /^\d+$/.test(retry) ? Date.now() + Number(retry) * 1000 : Date.parse(retry);
          this.cooldowns.set(
            currentUrl.origin,
            Number.isFinite(until) && until > Date.now() ? until : Date.now() + 60000,
          );
        }
        if (
          [301, 302, 303, 307, 308].includes(response.status) &&
          response.headers.get('location')
        ) {
          if (timer) clearTimeout(timer);
          await response.body?.cancel().catch(() => {});
          if (redirects === 10) throw new Error('too many redirects');
          const nextUrl = new URL(response.headers.get('location'), currentUrl);
          if (nextUrl.origin !== currentUrl.origin) delete headers.authorization;
          currentUrl = nextUrl;
          if (!['http:', 'https:'].includes(currentUrl.protocol))
            throw new Error('unsupported redirect protocol');
          continue;
        }
        if (!timer || !response?.body?.getReader) {
          if (timer) clearTimeout(timer);
          return response;
        }
        const reader = response.body.getReader();
        const body = new ReadableStream({
          async pull(stream) {
            try {
              const { done, value } = await reader.read();
              if (done) {
                clearTimeout(timer);
                stream.close();
              } else stream.enqueue(value);
            } catch (error) {
              clearTimeout(timer);
              stream.error(error);
            }
          },
          async cancel(reason) {
            clearTimeout(timer);
            await reader.cancel(reason);
          },
        });
        const wrapped = new Response(body, {
          status: response.status,
          statusText: response.statusText,
          headers: response.headers,
        });
        Object.defineProperty(wrapped, 'url', { value: response.url || currentUrl.href });
        return wrapped;
      }
    });
    this.requestQueue = request.catch(() => {});
    return request;
  }
}
