// Decides whether an HTTP request to the local MCP server comes from this
// machine. The HTTP server falls back to the Bluesky credentials in its
// environment, so anything that reaches it can act as the owner: a web page
// in the owner's browser (foreign Origin), a DNS rebinding page (foreign Host)
// or another machine (non-loopback peer). Every request must pass all three.

export type LocalOnlyConfig = {
  // Extra Host values, as `hostname` (any port) or `hostname:port`.
  allowedHosts: string[];
  // Extra Origins, matched exactly (`scheme://host[:port]`).
  allowedOrigins: string[];
};

export type LocalRequestInfo = {
  remoteAddress: string | undefined;
  host: string | string[] | undefined;
  origin: string | string[] | undefined;
};

export type LocalOnlyDecision =
  | { allowed: true; origin: string | undefined }
  | { allowed: false; reason: string };

const IPV4_LOOPBACK = /^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

function isIpv4Loopback(value: string): boolean {
  const match = IPV4_LOOPBACK.exec(value);
  return match !== null && match.slice(1).every((octet) => Number(octet) <= 255);
}

// Socket remote address: 127.0.0.0/8, ::1, or IPv4-mapped ::ffff:127.x.
export function isLoopbackPeer(remoteAddress: string | undefined): boolean {
  if (!remoteAddress) {
    return false;
  }

  const address = remoteAddress.toLowerCase();
  if (address === "::1") {
    return true;
  }

  const ipv4 = address.startsWith("::ffff:") ? address.slice("::ffff:".length) : address;
  return isIpv4Loopback(ipv4);
}

// A hostname as `URL.hostname` serializes it (lowercase, IPv6 bracketed).
export function isLoopbackHostname(hostname: string): boolean {
  return hostname === "localhost" || hostname === "[::1]" || isIpv4Loopback(hostname);
}

// RFC 9110 Host: uri-host [ ":" port ]. Deliberately narrower than what URL
// would accept, so userinfo, paths, lists and whitespace never get parsed.
const HOST_HEADER = /^(\[[0-9a-f:.]+\]|[a-z0-9.-]+)(?::(\d{1,5}))?$/i;

function parseHostHeader(host: string | string[] | undefined): { hostname: string; host: string } | undefined {
  if (typeof host !== "string" || !HOST_HEADER.test(host)) {
    return undefined;
  }

  try {
    const url = new URL(`http://${host}`);
    // URL canonicalizes the hostname (case, IPv6 form); keep the port as sent.
    return { hostname: url.hostname, host: host.toLowerCase() };
  } catch {
    return undefined;
  }
}

export function isAllowedHost(host: string | string[] | undefined, allowedHosts: string[]): boolean {
  const parsed = parseHostHeader(host);
  if (!parsed) {
    return false;
  }

  if (isLoopbackHostname(parsed.hostname)) {
    return true;
  }

  return allowedHosts.some((entry) => entry === parsed.hostname || entry === parsed.host);
}

export function isAllowedOrigin(origin: string | string[] | undefined, allowedOrigins: string[]): boolean {
  if (origin === undefined) {
    return true;
  }

  if (typeof origin !== "string" || origin === "null") {
    return false;
  }

  if (allowedOrigins.includes(origin)) {
    return true;
  }

  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    return false;
  }

  // A browser Origin is exactly the serialized origin: no path, no userinfo.
  if ((url.protocol !== "http:" && url.protocol !== "https:") || url.origin !== origin) {
    return false;
  }

  return isLoopbackHostname(url.hostname);
}

export function checkLocalRequest(request: LocalRequestInfo, config: LocalOnlyConfig): LocalOnlyDecision {
  if (!isLoopbackPeer(request.remoteAddress)) {
    return { allowed: false, reason: "Requests are only accepted from this machine" };
  }

  if (!isAllowedHost(request.host, config.allowedHosts)) {
    return { allowed: false, reason: "Host header is not allowed" };
  }

  if (!isAllowedOrigin(request.origin, config.allowedOrigins)) {
    return { allowed: false, reason: "Origin is not allowed" };
  }

  return { allowed: true, origin: typeof request.origin === "string" ? request.origin : undefined };
}

// MCP_HOST values that only listen on loopback.
export function isLoopbackBindHost(host: string): boolean {
  return host === "localhost" || host === "::1" || isIpv4Loopback(host);
}

export function formatHostForUrl(host: string): string {
  return host.includes(":") ? `[${host}]` : host;
}

// Comma-separated allow list, lowercased (browsers send Origin lowercase too).
// Entries containing `*` are dropped: there is no wildcard.
export function parseAllowList(value: string | undefined): { entries: string[]; ignored: string[] } {
  const entries: string[] = [];
  const ignored: string[] = [];

  for (const item of (value ?? "").split(",")) {
    const entry = item.trim().toLowerCase();
    if (!entry) {
      continue;
    }

    if (entry.includes("*")) {
      ignored.push(entry);
    } else {
      entries.push(entry);
    }
  }

  return { entries, ignored };
}

const REMOVED_ENV_VARS: Array<[string, string]> = [
  [
    "MCP_CORS_ORIGIN",
    "only loopback origins are allowed; add others to MCP_ALLOWED_ORIGINS",
  ],
  [
    "MCP_ENABLE_DNS_REBINDING_PROTECTION",
    "Host checks are always on; add extra hosts to MCP_ALLOWED_HOSTS",
  ],
];

export function ignoredEnvWarnings(env: Record<string, string | undefined>): string[] {
  return REMOVED_ENV_VARS
    .filter(([name]) => env[name] !== undefined)
    .map(([name, replacement]) => `Warning: ${name} is ignored: ${replacement}.`);
}
