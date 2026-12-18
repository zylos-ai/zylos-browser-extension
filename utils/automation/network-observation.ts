const MAX_REQUESTS = 100;
const MAX_BODY_BYTES = 256 * 1024;
const MAX_AGE_MS = 5 * 60 * 1000;
const MAX_VISITED = 24_000;
const MAX_OUTPUT_CHARS = 16_000;

export const NETWORK_TIMING_BUFFERS = { maxTotalBufferSize: 0, maxResourceBufferSize: 0 };
export const NETWORK_BODY_BUFFERS = {
  maxTotalBufferSize: 2 * 1024 * 1024,
  maxResourceBufferSize: MAX_BODY_BYTES,
};

type Request = {
  id: string;
  requestId: string;
  origin: string;
  path: string;
  method: string;
  startedAt: number;
  status?: number;
  mimeType?: string;
  state: 'pending' | 'ready' | 'unavailable';
};
type Leaf = {
  path: string;
  pattern: string;
  field: string;
  value: string | number | boolean | null;
};
type Body = { body?: unknown; base64Encoded?: boolean };
type ReadBody = (id: string) => Promise<Body>;
const secretKey =
  /authorization|cookie|token|password|passwd|passphrase|secret|credential|apikey|privatekey|verificationcode|verifycode|smscode|otpcode|authcode|securitycode|pincode|cardnumber|^auth$|^signature$|^otp$|^sid$|^session$|^sessionid$|sessionkey|^cvv2?$|^cvc2?$|^csc$|^pin$|^csrf$|^xsrf$/i;
const scalarSecret =
  /(?:^|[?&#;\s])(?:access[_-]?token|refresh[_-]?token|token|api[_-]?key|signature|password|session[_-]?id|code|xsec_token|x-s|x-t)=|\bBearer\s+|eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\./i;

// Well-known credential prefixes: OpenAI/Anthropic-style keys, GitHub and
// GitLab tokens, AWS access key IDs, Slack tokens, Google API keys, PEM blocks.
const knownSecret =
  /\b(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{16,}|(?:AKIA|ASIA)[A-Z0-9]{16}|xox[abposr]-[A-Za-z0-9-]{10,}|AIza[A-Za-z0-9_-]{30,})|-----BEGIN [A-Z ]*PRIVATE KEY-----/;

/** True when text looks like a credential that must not reach the Agent. */
export function looksLikeSecret(text: string) {
  return scalarSecret.test(text) || knownSecret.test(text);
}

// Binary content: the key=value and Bearer forms count only with a real
// token after them. Bare short forms ("&X-T=") occur by chance in large
// structured binary files; a 16+ character token after the key does not.
const binaryScalarSecret =
  /(?:^|[?&#;\s])(?:access[_-]?token|refresh[_-]?token|token|api[_-]?key|signature|password|session[_-]?id|code|xsec_token|x-s|x-t)=[A-Za-z0-9._~+/%-]{16,}|\bBearer\s+[A-Za-z0-9._~+/=-]{20,}|eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\./i;

/**
 * Credential check for binary file content: JWTs and known formats as for
 * text; key=value and Bearer only when followed by a token-length value.
 */
export function looksLikeBinarySecret(text: string) {
  return binaryScalarSecret.test(text) || knownSecret.test(text);
}

function safeKey(key: string) {
  return (
    key.length <= 100 &&
    !/[\u0000-\u001f]/.test(key) &&
    !secretKey.test(key.replace(/[^a-z0-9]/gi, '')) &&
    !scalarSecret.test(key)
  );
}

function walk(value: unknown) {
  const leaves: Leaf[] = [];
  let visited = 0;
  let limited = false;
  function visit(item: unknown, path: string, pattern: string, field: string, depth: number) {
    if (++visited > MAX_VISITED || depth > 16) {
      limited = true;
      return;
    }
    if (typeof item === 'string') {
      if (item.length > 2048 || looksLikeSecret(item) || /^https?:\/\/[^/]+@/i.test(item)) {
        limited = true;
        return;
      }
      leaves.push({ path, pattern, field, value: item });
    } else if (typeof item === 'number' || typeof item === 'boolean' || item === null) {
      leaves.push({ path, pattern, field, value: item });
    } else if (Array.isArray(item)) {
      item.forEach((child, index) =>
        visit(child, `${path}/${index}`, `${pattern}/*`, field, depth + 1),
      );
    } else if (item && typeof item === 'object') {
      for (const [key, child] of Object.entries(item)) {
        if (!safeKey(key)) continue;
        const segment = key.replace(/~/g, '~0').replace(/\//g, '~1');
        visit(child, `${path}/${segment}`, `${pattern}/${segment}`, key, depth + 1);
      }
    }
  }
  visit(value, '', '', '', 0);
  return { leaves, limited };
}

export function pageOrigin(url: unknown): string | undefined {
  if (typeof url !== 'string') return;
  try {
    const parsed = new URL(url);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') return parsed.origin;
  } catch {}
}

function fail(code: string, message: string): never {
  throw Object.assign(new Error(message), { code });
}

export class NetworkObservation {
  private requests = new Map<string, Request>();
  readonly expiresAt = Date.now() + MAX_AGE_MS;
  private limited = false;

  constructor(
    readonly tabId: number,
    readonly origin: string,
    readonly frameId: string,
    readonly siteRevision: number,
    private readonly permitted: (url: string) => boolean,
  ) {}

  // Capture only new top-frame same-origin requests. Never store headers,
  // query strings, request bodies or decoded response bodies.
  event(method: string, params: any) {
    if (typeof params?.requestId !== 'string') return;
    const key = params.requestId;
    if (method === 'Network.requestWillBeSent') {
      this.requests.delete(key); // Redirect hops reuse a Chrome request ID.
      if (
        !['Fetch', 'XHR'].includes(params.type) ||
        params.frameId !== this.frameId ||
        pageOrigin(params.documentURL) !== this.origin ||
        pageOrigin(params.request?.url) !== this.origin ||
        !this.permitted(params.request.url)
      )
        return;
      const url = new URL(params.request.url);
      if (
        url.username ||
        url.password ||
        url.pathname.length > 240 ||
        scalarSecret.test(url.pathname)
      )
        return;
      if (this.requests.size >= MAX_REQUESTS) {
        this.requests.delete(this.requests.keys().next().value!);
        this.limited = true;
      }
      this.requests.set(key, {
        id: crypto.randomUUID(),
        requestId: key,
        origin: this.origin,
        path: url.pathname,
        method: String(params.request.method).slice(0, 12),
        startedAt: Date.now(),
        state: 'pending',
      });
      return;
    }
    const item = this.requests.get(key);
    if (!item) return;
    if (method === 'Network.responseReceived') {
      const response = params.response;
      if (pageOrigin(response?.url) !== this.origin || !this.permitted(response.url)) {
        this.requests.delete(key);
        return;
      }
      item.status = response.status;
      item.mimeType = String(response.mimeType ?? '')
        .split(';', 1)[0]
        ?.slice(0, 80);
    } else if (method === 'Network.loadingFinished') {
      item.state = item.mimeType && /[/+]json$/i.test(item.mimeType) ? 'ready' : 'unavailable';
    } else if (method === 'Network.loadingFailed') {
      item.state = 'unavailable';
    }
  }

  private async body(request: Request, getBody: ReadBody) {
    let response: Body;
    try {
      response = await getBody(request.requestId);
    } catch {
      return;
    }
    if (this.requests.get(request.requestId) !== request) return;
    if (
      response.base64Encoded ||
      typeof response.body !== 'string' ||
      new TextEncoder().encode(response.body).length > MAX_BODY_BYTES
    )
      return;
    try {
      return walk(JSON.parse(response.body));
    } catch {
      return;
    }
  }

  async list(path: string | undefined, contains: string | undefined, getBody: ReadBody) {
    const matches = [...this.requests.values()]
      .reverse()
      .filter((item) => !path || item.path.includes(path));
    let limited = this.limited || matches.length > (contains ? 10 : 30);
    const requests = [];
    for (const item of matches.slice(0, contains ? 10 : 30)) {
      if (contains) {
        if (item.state !== 'ready') {
          limited = true;
          continue;
        }
        const result = await this.body(item, getBody);
        if (!result || result.limited) limited = true;
        if (
          !result?.leaves.some(
            ({ value }) =>
              typeof value === 'string' && value.toLowerCase().includes(contains.toLowerCase()),
          )
        )
          continue;
      }
      const { requestId: _requestId, ...summary } = item;
      requests.push(summary);
    }
    return { requests, limited };
  }

  async read(id: string, fields: string[] | undefined, offset: number, getBody: ReadBody) {
    const item = [...this.requests.values()].find((request) => request.id === id);
    if (!item) fail('NETWORK_REQUEST_UNKNOWN', 'Use a request ID from the current observation');
    if (item.state === 'pending') fail('NETWORK_PENDING', 'The response has not finished');
    const result = item.state === 'ready' ? await this.body(item, getBody) : undefined;
    if (!result) fail('NETWORK_BODY_UNAVAILABLE', 'No bounded JSON response body is available');
    if (!fields) {
      const paths = [...new Set(result.leaves.map(({ pattern }) => pattern))];
      const shortPaths = paths.filter((path) => path.length > 0 && path.length <= 160);
      return {
        path: item.path,
        fields: shortPaths.slice(0, 60),
        limited: result.limited || paths.length !== shortPaths.length || shortPaths.length > 60,
      };
    }
    const matches = result.leaves.filter(
      ({ field, pattern }) => fields.includes(field) || fields.includes(pattern),
    );
    const values: Pick<Leaf, 'path' | 'value'>[] = [];
    let chars = 0;
    for (const { path, value } of matches.slice(offset, offset + 50)) {
      chars += path.length + JSON.stringify(value).length;
      if (chars > MAX_OUTPUT_CHARS && values.length) break;
      values.push({ path, value });
    }
    const next = offset + values.length;
    return {
      path: item.path,
      values,
      nextOffset: next < matches.length ? next : null,
      limited: result.limited,
    };
  }
}
