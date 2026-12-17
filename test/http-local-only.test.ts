import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";

import {
  checkLocalRequest,
  formatHostForUrl,
  ignoredEnvWarnings,
  isAllowedHost,
  isAllowedOrigin,
  isLoopbackBindHost,
  isLoopbackPeer,
  parseAllowList,
} from "../src/local-only.js";

const NO_EXTRAS = { allowedHosts: [], allowedOrigins: [] };

// ---------------------------------------------------------------------------
// Pure decision logic
// ---------------------------------------------------------------------------

async function testLoopbackPeer() {
  for (const address of ["127.0.0.1", "127.1.2.3", "127.255.255.255", "::1", "::ffff:127.0.0.1", "::FFFF:127.0.0.9"]) {
    assert.equal(isLoopbackPeer(address), true, `${address} is loopback`);
  }

  for (const address of [
    undefined,
    "",
    "10.0.0.5",
    "192.168.1.10",
    "128.0.0.1",
    "0.0.0.0",
    "::",
    "::2",
    "fe80::1",
    "::ffff:10.0.0.1",
    "::ffff:7f00:1",
    "127.0.0.256",
    "127.0.0.1.evil.com",
    "localhost",
  ]) {
    assert.equal(isLoopbackPeer(address), false, `${String(address)} is not loopback`);
  }
}

async function testHostHeader() {
  for (const host of [
    "localhost",
    "localhost:3333",
    "LOCALHOST:3333",
    "127.0.0.1",
    "127.0.0.1:3333",
    "127.8.9.10:1",
    "[::1]",
    "[::1]:3333",
  ]) {
    assert.equal(isAllowedHost(host, []), true, `${host} is accepted`);
  }

  for (const host of [
    undefined,
    "",
    " ",
    "evil.com",
    "evil.com:3333",
    "127.0.0.1.evil.com",
    "127.0.0.1.evil.com:3333",
    "localhost.evil.com",
    "localhost.evil.com:3333",
    "evil.localhost.com",
    "localhost@evil.com",
    "evil.com@localhost",
    "localhost:3333@evil.com",
    "localhost/evil.com",
    "localhost:3333/x",
    "localhost:abc",
    "localhost:99999",
    "localhost:",
    "localhost ",
    "localhost:3333, evil.com",
    "[::1].evil.com",
    "[::2]:3333",
    "0.0.0.0:3333",
    "10.0.0.1:3333",
    "192.168.1.1",
    "*",
    ["localhost:3333"],
  ]) {
    assert.equal(isAllowedHost(host as string | string[] | undefined, []), false, `${JSON.stringify(host)} is rejected`);
  }
}

async function testHostAllowList() {
  assert.equal(isAllowedHost("mybox.lan:3333", ["mybox.lan"]), true, "listed hostname matches any port");
  assert.equal(isAllowedHost("MyBox.LAN", ["mybox.lan"]), true, "matching is case-insensitive");
  assert.equal(isAllowedHost("mybox.lan:3333", ["mybox.lan:3333"]), true, "listed host:port matches");
  assert.equal(isAllowedHost("mybox.lan:4444", ["mybox.lan:3333"]), false, "host:port entry pins the port");
  assert.equal(isAllowedHost("mybox.lan.evil.com", ["mybox.lan"]), false, "no suffix matching");
  assert.equal(isAllowedHost("evil.mybox.lan", ["mybox.lan"]), false, "no subdomain matching");
  assert.equal(isAllowedHost("evil.com", ["*"]), false, "* is not a wildcard");
  assert.equal(isAllowedHost("*", ["*"]), false, "* never matches a Host");
}

async function testOrigin() {
  assert.equal(isAllowedOrigin(undefined, []), true, "absent Origin is fine");

  for (const origin of [
    "http://localhost",
    "http://localhost:6274",
    "https://localhost:8443",
    "http://127.0.0.1:3333",
    "http://127.5.5.5",
    "http://[::1]:6274",
  ]) {
    assert.equal(isAllowedOrigin(origin, []), true, `${origin} is accepted`);
  }

  for (const origin of [
    "",
    "null",
    "https://evil.com",
    "http://127.0.0.1.evil.com",
    "http://localhost.evil.com",
    "http://localhost@evil.com",
    "http://evil.com@localhost",
    "http://localhost/",
    "http://localhost:6274/path",
    "file://localhost",
    "chrome-extension://abcdef",
    "ws://localhost:3333",
    "localhost",
    "not a url",
    "*",
    "http://localhost, https://evil.com",
    ["http://localhost"],
  ]) {
    assert.equal(isAllowedOrigin(origin as string | string[], []), false, `${JSON.stringify(origin)} is rejected`);
  }

  assert.equal(isAllowedOrigin("https://app.example", ["https://app.example"]), true, "listed origin matches exactly");
  assert.equal(isAllowedOrigin("https://app.example:8443", ["https://app.example"]), false, "different port does not match");
  assert.equal(isAllowedOrigin("https://evil.app.example", ["https://app.example"]), false, "no subdomain matching");
  assert.equal(isAllowedOrigin("https://evil.com", ["*"]), false, "* is not a wildcard");
  assert.equal(isAllowedOrigin("null", ["null"]), false, "null stays rejected even when listed");
}

async function testCheckLocalRequestCombines() {
  const ok = checkLocalRequest({ remoteAddress: "127.0.0.1", host: "localhost:3333", origin: undefined }, NO_EXTRAS);
  assert.deepEqual(ok, { allowed: true, origin: undefined });

  const withOrigin = checkLocalRequest(
    { remoteAddress: "::1", host: "[::1]:3333", origin: "http://localhost:6274" },
    NO_EXTRAS,
  );
  assert.deepEqual(withOrigin, { allowed: true, origin: "http://localhost:6274" });

  const foreignPeer = checkLocalRequest(
    { remoteAddress: "192.168.1.20", host: "mybox.lan:3333", origin: undefined },
    { allowedHosts: ["mybox.lan"], allowedOrigins: [] },
  );
  assert.equal(foreignPeer.allowed, false, "allow-listed Host does not relax the peer check");

  const noPeer = checkLocalRequest({ remoteAddress: undefined, host: "localhost", origin: undefined }, NO_EXTRAS);
  assert.equal(noPeer.allowed, false, "missing peer address is rejected");

  const badHost = checkLocalRequest({ remoteAddress: "127.0.0.1", host: "evil.com", origin: undefined }, NO_EXTRAS);
  assert.equal(badHost.allowed, false, "foreign Host is rejected from a loopback peer");

  const badOrigin = checkLocalRequest(
    { remoteAddress: "127.0.0.1", host: "localhost:3333", origin: "https://evil.com" },
    NO_EXTRAS,
  );
  assert.equal(badOrigin.allowed, false, "foreign Origin is rejected");

  const listed = checkLocalRequest(
    { remoteAddress: "127.0.0.1", host: "mybox.lan:3333", origin: "https://app.example" },
    { allowedHosts: ["mybox.lan"], allowedOrigins: ["https://app.example"] },
  );
  assert.deepEqual(listed, { allowed: true, origin: "https://app.example" });
}

async function testBindHost() {
  for (const host of ["127.0.0.1", "127.0.0.2", "localhost", "::1"]) {
    assert.equal(isLoopbackBindHost(host), true, `${host} is a loopback bind host`);
  }
  for (const host of ["0.0.0.0", "::", "", "192.168.1.5", "mybox.lan", "127.0.0.1.evil.com", "localhost.evil.com"]) {
    assert.equal(isLoopbackBindHost(host), false, `${JSON.stringify(host)} is not a loopback bind host`);
  }

  assert.equal(formatHostForUrl("::1"), "[::1]");
  assert.equal(formatHostForUrl("127.0.0.1"), "127.0.0.1");
  assert.equal(formatHostForUrl("localhost"), "localhost");
}

async function testAllowListParsingAndWarnings() {
  assert.deepEqual(parseAllowList(undefined), { entries: [], ignored: [] });
  assert.deepEqual(parseAllowList(" a.lan , ,B.lan:1 "), { entries: ["a.lan", "b.lan:1"], ignored: [] });
  assert.deepEqual(parseAllowList("*,a.lan,*.lan"), { entries: ["a.lan"], ignored: ["*", "*.lan"] });

  assert.deepEqual(ignoredEnvWarnings({}), []);
  const warnings = ignoredEnvWarnings({ MCP_CORS_ORIGIN: "*", MCP_ENABLE_DNS_REBINDING_PROTECTION: "false" });
  assert.equal(warnings.length, 2);
  assert.match(warnings[0], /MCP_CORS_ORIGIN.*ignored.*MCP_ALLOWED_ORIGINS/);
  assert.match(warnings[1], /MCP_ENABLE_DNS_REBINDING_PROTECTION.*ignored.*MCP_ALLOWED_HOSTS/);
}

// ---------------------------------------------------------------------------
// Integration: the built server as a child process
// ---------------------------------------------------------------------------

const SERVER_ENTRY = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../src/http-server.js");

const tempDirs: string[] = [];

// An empty cwd, so the child's dotenv finds no .env file.
function makeTempCwd(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bsky-http-local-only-"));
  tempDirs.push(dir);
  return dir;
}

async function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const port = (probe.address() as net.AddressInfo).port;
      probe.close(() => resolve(port));
    });
  });
}

function childEnv(overrides: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (key.startsWith("MCP_") || key.startsWith("BLUESKY_")) {
      continue;
    }
    env[key] = value;
  }
  return { ...env, ...overrides };
}

type RunningServer = {
  child: ChildProcess;
  port: number;
  stderr: () => string;
};

async function startServer(extraEnv: Record<string, string> = {}): Promise<RunningServer> {
  const port = await getFreePort();
  // A loopback port nothing listens on, so any login attempt fails locally.
  const deadPort = await getFreePort();
  const cwd = makeTempCwd();

  const child = spawn(process.execPath, [SERVER_ENTRY], {
    cwd,
    env: childEnv({
      MCP_HOST: "127.0.0.1",
      MCP_PORT: String(port),
      BLUESKY_IDENTIFIER: "fake.test",
      BLUESKY_APP_PASSWORD: "fake-password",
      BLUESKY_SERVICE_URL: `http://127.0.0.1:${deadPort}`,
      ...extraEnv,
    }),
    stdio: ["ignore", "ignore", "pipe"],
  });

  let output = "";
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`server did not become ready:\n${output}`));
    }, 15000);
    const onData = (chunk: Buffer) => {
      output += chunk.toString("utf-8");
      if (output.includes("running on streamable HTTP")) {
        cleanup();
        resolve();
      }
    };
    const onExit = (code: number | null) => {
      cleanup();
      reject(new Error(`server exited early with code ${code}:\n${output}`));
    };
    const cleanup = () => {
      clearTimeout(timer);
      child.stderr!.off("data", onData);
      child.off("exit", onExit);
    };
    child.stderr!.on("data", onData);
    child.once("exit", onExit);
  }).catch(async (error) => {
    await stopServer(child);
    throw error;
  });

  child.stderr!.on("data", (chunk: Buffer) => {
    output += chunk.toString("utf-8");
  });

  return { child, port, stderr: () => output };
}

async function stopServer(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return;
  }
  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
    }, 5000);
    child.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
    child.kill("SIGTERM");
  });
}

type RawResponse = {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
};

function send(
  port: number,
  options: { method: string; path: string; headers?: Record<string, string>; body?: string },
): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        method: options.method,
        path: options.path,
        headers: { Host: `127.0.0.1:${port}`, ...options.headers },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () =>
          resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString("utf-8") }),
        );
        res.on("error", reject);
      },
    );
    req.setTimeout(10000, () => req.destroy(new Error(`request ${options.method} ${options.path} timed out`)));
    req.on("error", reject);
    if (options.body !== undefined) {
      req.write(options.body);
    }
    req.end();
  });
}

const INITIALIZE_BODY = JSON.stringify({
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: {
    protocolVersion: "2025-03-26",
    capabilities: {},
    clientInfo: { name: "local-only-test", version: "0.0.0" },
  },
});

const JSON_HEADERS = {
  "Content-Type": "application/json",
  Accept: "application/json, text/event-stream",
};

function endpointRequests(): Array<{ label: string; method: string; path: string; headers?: Record<string, string>; body?: string }> {
  return [
    { label: "POST /mcp initialize", method: "POST", path: "/mcp", headers: JSON_HEADERS, body: INITIALIZE_BODY },
    { label: "GET /sse", method: "GET", path: "/sse", headers: { Accept: "text/event-stream" } },
    { label: "POST /messages", method: "POST", path: "/messages?sessionId=x", headers: JSON_HEADERS, body: "{}" },
    { label: "GET /health", method: "GET", path: "/health" },
    { label: "OPTIONS /mcp", method: "OPTIONS", path: "/mcp" },
    { label: "GET /unknown", method: "GET", path: "/unknown" },
  ];
}

function assertForbidden(response: RawResponse, label: string) {
  assert.equal(response.status, 403, `${label}: expected 403, got ${response.status} ${response.body}`);
  assert.equal(response.headers["access-control-allow-origin"], undefined, `${label}: no CORS on rejection`);
  const parsed = JSON.parse(response.body) as { error?: string };
  assert.ok(parsed.error, `${label}: JSON error body`);
}

async function withServer(fn: (server: RunningServer) => Promise<void>, extraEnv?: Record<string, string>) {
  const server = await startServer(extraEnv);
  try {
    await fn(server);
  } catch (error) {
    console.error(`server stderr:\n${server.stderr()}`);
    throw error;
  } finally {
    await stopServer(server.child);
  }
}

async function testForeignRequestsRejected() {
  await withServer(async ({ port }) => {
    const hostile: Array<[string, Record<string, string>]> = [
      ["foreign Origin", { Origin: "https://evil.com" }],
      ["Origin: null", { Origin: "null" }],
      ["foreign Host", { Host: `evil.com:${port}` }],
      ["rebinding lookalike Host", { Host: `127.0.0.1.evil.com:${port}` }],
      ["localhost lookalike Host", { Host: `localhost.evil.com:${port}` }],
    ];
    for (const [what, headers] of hostile) {
      for (const request of endpointRequests()) {
        const response = await send(port, { ...request, headers: { ...request.headers, ...headers } });
        assertForbidden(response, `${what} on ${request.label}`);
      }
    }
  });
}

async function testLocalRequestsPassGuard() {
  await withServer(async ({ port }) => {
    const health = await send(port, { method: "GET", path: "/health" });
    assert.equal(health.status, 200, `no-Origin /health: ${health.body}`);
    assert.equal(health.headers["access-control-allow-origin"], undefined, "no Allow-Origin without Origin");

    const localhostHost = await send(port, { method: "GET", path: "/health", headers: { Host: `localhost:${port}` } });
    assert.equal(localhostHost.status, 200, "Host: localhost is accepted");

    const inspectorOrigin = "http://localhost:6274";
    const preflight = await send(port, { method: "OPTIONS", path: "/mcp", headers: { Origin: inspectorOrigin } });
    assert.equal(preflight.status, 204, `localhost-Origin preflight: ${preflight.body}`);
    assert.equal(preflight.headers["access-control-allow-origin"], inspectorOrigin, "accepted Origin is echoed");
    assert.match(String(preflight.headers.vary), /Origin/i, "Vary: Origin is sent");

    const healthWithOrigin = await send(port, { method: "GET", path: "/health", headers: { Origin: inspectorOrigin } });
    assert.equal(healthWithOrigin.status, 200);
    assert.equal(healthWithOrigin.headers["access-control-allow-origin"], inspectorOrigin);

    // Past the guard, initialize reaches the credential step. The fake
    // credentials point at a dead loopback port, so login fails with 401.
    const originVariants: Array<Record<string, string>> = [{}, { Origin: inspectorOrigin }];
    for (const headers of originVariants) {
      const init = await send(port, {
        method: "POST",
        path: "/mcp",
        headers: { ...JSON_HEADERS, ...headers },
        body: INITIALIZE_BODY,
      });
      assert.equal(init.status, 401, `local initialize passes the guard: ${init.status} ${init.body}`);

      const sse = await send(port, { method: "GET", path: "/sse", headers: { Accept: "text/event-stream", ...headers } });
      assert.equal(sse.status, 401, `local /sse passes the guard: ${sse.status} ${sse.body}`);

      const messages = await send(port, {
        method: "POST",
        path: "/messages?sessionId=missing",
        headers: { ...JSON_HEADERS, ...headers },
        body: "{}",
      });
      assert.equal(messages.status, 404, `local /messages passes the guard: ${messages.status} ${messages.body}`);
    }
  });
}

async function testAllowListedHostAndOrigin() {
  await withServer(
    async ({ port }) => {
      const response = await send(port, {
        method: "OPTIONS",
        path: "/mcp",
        headers: { Host: `mybox.lan:${port}`, Origin: "https://app.example" },
      });
      assert.equal(response.status, 204, `allow-listed Host and Origin: ${response.body}`);
      assert.equal(response.headers["access-control-allow-origin"], "https://app.example");

      const wildcard = await send(port, { method: "GET", path: "/health", headers: { Origin: "https://evil.com" } });
      assertForbidden(wildcard, "* in MCP_ALLOWED_ORIGINS");
    },
    { MCP_ALLOWED_HOSTS: "mybox.lan", MCP_ALLOWED_ORIGINS: "https://app.example,*" },
  );
}

async function testIgnoredEnvWarned() {
  await withServer(
    async ({ port, stderr }) => {
      const response = await send(port, { method: "GET", path: "/health", headers: { Origin: "https://evil.com" } });
      assertForbidden(response, "MCP_CORS_ORIGIN=* does not open CORS");
      assert.match(stderr(), /MCP_CORS_ORIGIN.*ignored/);
      assert.match(stderr(), /MCP_ENABLE_DNS_REBINDING_PROTECTION.*ignored/);
    },
    { MCP_CORS_ORIGIN: "*", MCP_ENABLE_DNS_REBINDING_PROTECTION: "false" },
  );
}

async function testRefusesNonLoopbackBind() {
  const port = await getFreePort();
  const cwd = makeTempCwd();
  const child = spawn(process.execPath, [SERVER_ENTRY], {
    cwd,
    env: childEnv({
      MCP_HOST: "0.0.0.0",
      MCP_PORT: String(port),
      BLUESKY_IDENTIFIER: "fake.test",
      BLUESKY_APP_PASSWORD: "fake-password",
      BLUESKY_SERVICE_URL: "http://127.0.0.1:9",
    }),
    stdio: ["ignore", "ignore", "pipe"],
  });

  let output = "";
  child.stderr!.on("data", (chunk: Buffer) => {
    output += chunk.toString("utf-8");
  });

  try {
    const code = await new Promise<number | null>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`server kept running with MCP_HOST=0.0.0.0:\n${output}`)), 15000);
      child.once("exit", (exitCode) => {
        clearTimeout(timer);
        resolve(exitCode);
      });
    });
    assert.notEqual(code, 0, "exits with a failure code");
    assert.match(output, /MCP_HOST/, "names MCP_HOST in the refusal");
    assert.doesNotMatch(output, /running on streamable HTTP/, "never starts listening");
  } finally {
    await stopServer(child);
  }
}

async function testServerSurvivesSseDisconnect() {
  // Just enough of a Bluesky service for the login to succeed.
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const jwt = `${encode({ alg: "none" })}.${encode({ sub: "did:plc:fake", exp: 4102444800 })}.sig`;
  const service = http.createServer((req, res) => {
    req.resume();
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ accessJwt: jwt, refreshJwt: jwt, handle: "fake.test", did: "did:plc:fake", active: true }));
  });
  await new Promise<void>((resolve) => service.listen(0, "127.0.0.1", resolve));
  const servicePort = (service.address() as net.AddressInfo).port;

  try {
    await withServer(async (server) => {
      const exited = new Promise<string>((resolve) => server.child.once("exit", () => resolve("exited")));

      // Connect, wait for the session to be announced, then drop the socket.
      await new Promise<void>((resolve, reject) => {
        const req = http.get({ host: "127.0.0.1", port: server.port, path: "/sse" }, (res) => {
          res.on("error", () => {}); // our own destroy() below
          res.on("data", (chunk: Buffer) => {
            if (chunk.toString("utf-8").includes("sessionId=")) {
              req.destroy();
              resolve();
            }
          });
          if (res.statusCode !== 200) reject(new Error(`/sse answered ${res.statusCode}`));
        });
        req.on("error", reject);
      });

      const closed = (async () => {
        while (!server.stderr().includes("Closed SSE session")) {
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
        return "closed";
      })();
      const timeout = new Promise<string>((resolve) => setTimeout(() => resolve("timeout"), 5000).unref());
      const outcome = await Promise.race([exited, closed, timeout]);
      assert.equal(outcome, "closed", `server should close the session and keep running:\n${server.stderr().slice(0, 1500)}`);

      const health = await send(server.port, { method: "GET", path: "/health" });
      assert.equal(health.status, 200, "server still answers after an SSE client disconnects");
      assert.equal(server.stderr().split("Closed SSE session").length - 1, 1, "the session is closed once");
    }, { BLUESKY_SERVICE_URL: `http://127.0.0.1:${servicePort}`, MCP_DEBUG: "true" });
  } finally {
    service.closeAllConnections();
    service.close();
  }
}

async function main() {
  const cases: Array<[string, () => Promise<void>]> = [
    ["peer address must be loopback", testLoopbackPeer],
    ["Host header must name loopback", testHostHeader],
    ["MCP_ALLOWED_HOSTS adds exact hosts, no wildcard", testHostAllowList],
    ["Origin must be absent, loopback, or listed", testOrigin],
    ["checkLocalRequest combines peer, Host and Origin", testCheckLocalRequestCombines],
    ["MCP_HOST must be loopback; IPv6 URLs are bracketed", testBindHost],
    ["allow lists drop wildcards; removed env vars warn", testAllowListParsingAndWarnings],
    ["server rejects foreign Origin/Host on every path", testForeignRequestsRejected],
    ["server lets local requests through the guard", testLocalRequestsPassGuard],
    ["server honours MCP_ALLOWED_HOSTS/ORIGINS", testAllowListedHostAndOrigin],
    ["server warns about ignored env vars", testIgnoredEnvWarned],
    ["server refuses a non-loopback MCP_HOST", testRefusesNonLoopbackBind],
    ["server survives an SSE client disconnecting", testServerSurvivesSseDisconnect],
  ];

  let failed = 0;
  for (const [name, fn] of cases) {
    try {
      await fn();
      console.log(`ok - ${name}`);
    } catch (err) {
      failed += 1;
      console.error(`FAIL - ${name}`);
      console.error(err);
    }
  }

  for (const dir of tempDirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }

  if (failed > 0) {
    console.error(`\n${failed} / ${cases.length} test(s) failed`);
    process.exit(1);
  }
  console.log(`\n${cases.length} / ${cases.length} test(s) passed`);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
