#!/usr/bin/env node
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import type { IncomingMessage } from "node:http";
import type { ServerResponse } from "node:http";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { SSEServerTransport } from "@modelcontextprotocol/sdk/server/sse.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { debugLog } from "./index.js";
import {
  checkLocalRequest,
  formatHostForUrl,
  ignoredEnvWarnings,
  isLoopbackBindHost,
  parseAllowList,
} from "./local-only.js";

type HeaderBlueskyCredentials = {
  identifier?: string;
  password?: string;
  service?: string;
};

type ServerModule = {
  server: McpServer;
  initializeBlueskyConnection: (overrides?: {
    identifier?: string;
    password?: string;
    service?: string;
  }) => Promise<boolean>;
};

type StreamableSession = {
  transport: StreamableHTTPServerTransport;
  server: McpServer;
};

type SseSession = {
  transport: SSEServerTransport;
  server: McpServer;
};

const METADATA_KEYS_TO_STRIP = new Set(["$schema", "$id", "$comment", "additionalProperties"]);

function stripMetadataFields(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => stripMetadataFields(item));
  }

  if (value && typeof value === "object") {
    const source = value as Record<string, unknown>;
    const sanitized: Record<string, unknown> = {};

    for (const [key, entry] of Object.entries(source)) {
      if (METADATA_KEYS_TO_STRIP.has(key)) {
        continue;
      }

      sanitized[key] = stripMetadataFields(entry);
    }

    return sanitized;
  }

  return value;
}

function sanitizeJsonText(value: string): string {
  const parsed = JSON.parse(value) as unknown;
  const sanitized = stripMetadataFields(parsed);
  return JSON.stringify(sanitized);
}

function sanitizeEventStreamChunk(chunkText: string, pendingLine: string): { chunkText: string; pendingLine: string } {
  const combined = `${pendingLine}${chunkText}`;
  const lines = combined.split("\n");
  const nextPendingLine = lines.pop() ?? "";

  const sanitizedLines = lines.map((line) => {
    if (!line.startsWith("data:")) {
      return line;
    }

    const rawPayload = line.slice(5).trim();
    if (!rawPayload || rawPayload === "[DONE]") {
      return line;
    }

    try {
      const sanitizedPayload = sanitizeJsonText(rawPayload);
      return `data: ${sanitizedPayload}`;
    } catch {
      return line;
    }
  });

  return {
    chunkText: `${sanitizedLines.join("\n")}\n`,
    pendingLine: nextPendingLine,
  };
}

function sanitizeOutgoingChunk(chunk: Buffer | string | Uint8Array, contentType: string | undefined, pendingSseLine: string): {
  chunk: Buffer | string | Uint8Array;
  pendingSseLine: string;
  didSanitize: boolean;
} {
  const isBufferLike = Buffer.isBuffer(chunk) || chunk instanceof Uint8Array;
  const originalText = isBufferLike ? Buffer.from(chunk).toString("utf-8") : chunk;

  if (typeof originalText !== "string") {
    return {
      chunk,
      pendingSseLine,
      didSanitize: false,
    };
  }

  const normalizedContentType = contentType?.toLowerCase() ?? "";

  try {
    if (normalizedContentType.includes("application/json") || normalizedContentType.includes("+json")) {
      const sanitizedText = sanitizeJsonText(originalText);
      return {
        chunk: isBufferLike ? Buffer.from(sanitizedText, "utf-8") : sanitizedText,
        pendingSseLine,
        didSanitize: sanitizedText !== originalText,
      };
    }

    if (normalizedContentType.includes("text/event-stream")) {
      const sanitized = sanitizeEventStreamChunk(originalText, pendingSseLine);
      return {
        chunk: isBufferLike ? Buffer.from(sanitized.chunkText, "utf-8") : sanitized.chunkText,
        pendingSseLine: sanitized.pendingLine,
        didSanitize: sanitized.chunkText !== originalText,
      };
    }
  } catch {
    return {
      chunk,
      pendingSseLine,
      didSanitize: false,
    };
  }

  return {
    chunk,
    pendingSseLine,
    didSanitize: false,
  };
}

function patchResponseSanitizer(res: ServerResponse): void {
  const originalWrite = res.write.bind(res);
  const originalEnd = res.end.bind(res);
  let pendingSseLine = "";

  const getContentType = (): string | undefined => {
    const header = res.getHeader("content-type");
    return typeof header === "string" ? header : undefined;
  };

  res.write = function writePatched(chunk: any, encoding?: any, callback?: any): boolean {
    if (chunk === undefined || chunk === null) {
      return originalWrite(chunk, encoding, callback);
    }

    const sanitized = sanitizeOutgoingChunk(chunk, getContentType(), pendingSseLine);
    pendingSseLine = sanitized.pendingSseLine;

    if (sanitized.didSanitize && !res.headersSent) {
      res.removeHeader("content-length");
    }

    return originalWrite(sanitized.chunk as any, encoding, callback);
  };

  res.end = function endPatched(chunk?: any, encoding?: any, callback?: any): ServerResponse {
    let nextChunk = chunk;

    if (nextChunk !== undefined && nextChunk !== null) {
      const sanitized = sanitizeOutgoingChunk(nextChunk, getContentType(), pendingSseLine);
      pendingSseLine = sanitized.pendingSseLine;
      nextChunk = sanitized.chunk;

      if (sanitized.didSanitize && !res.headersSent) {
        res.removeHeader("content-length");
      }
    }

    if (pendingSseLine) {
      const flushedLine = `${pendingSseLine}\n`;
      pendingSseLine = "";
      originalWrite(flushedLine, encoding);
    }

    return originalEnd(nextChunk, encoding, callback);
  };
}

// `origin` is the request's Origin after the local-only guard accepted it.
function addCorsHeaders(res: ServerResponse, origin: string | undefined): void {
  res.setHeader("Vary", "Origin");
  if (!origin) {
    return;
  }

  res.setHeader("Access-Control-Allow-Origin", origin);
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Accept, Mcp-Session-Id, MCP-Protocol-Version, Last-Event-ID, BLUESKY_IDENTIFIER, BLUESKY_APP_PASSWORD, BLUESKY_SERVICE_URL, X-BLUESKY-IDENTIFIER, X-BLUESKY-APP-PASSWORD, X-BLUESKY-SERVICE-URL");
  res.setHeader("Access-Control-Expose-Headers", "Mcp-Session-Id, MCP-Protocol-Version");
}

function readHeaderValue(headers: Record<string, string | string[] | undefined>, names: string[]): string | undefined {
  for (const name of names) {
    const value = headers[name.toLowerCase()];
    if (Array.isArray(value)) {
      if (value[0]) {
        return value[0];
      }
      continue;
    }

    if (typeof value === "string" && value.trim().length > 0) {
      return value.trim();
    }
  }

  return undefined;
}

function getBlueskyCredentialsFromHeaders(headers: Record<string, string | string[] | undefined>): HeaderBlueskyCredentials {
  return {
    identifier: readHeaderValue(headers, ["bluesky_identifier", "bluesky-identifier", "x-bluesky-identifier"]),
    password: readHeaderValue(headers, ["bluesky_app_password", "bluesky-app-password", "x-bluesky-app-password"]),
    service: readHeaderValue(headers, ["bluesky_service_url", "bluesky-service-url", "x-bluesky-service-url"]),
  };
}

function credentialPresenceLog(credentials: HeaderBlueskyCredentials): Record<string, boolean> {
  return {
    hasHeaderIdentifier: Boolean(credentials.identifier),
    hasHeaderPassword: Boolean(credentials.password),
    hasHeaderService: Boolean(credentials.service),
    hasEnvIdentifier: Boolean(process.env.BLUESKY_IDENTIFIER),
    hasEnvPassword: Boolean(process.env.BLUESKY_APP_PASSWORD),
    hasEnvService: Boolean(process.env.BLUESKY_SERVICE_URL),
  };
}

async function readJsonBody(req: IncomingMessage): Promise<unknown | undefined> {
  if (req.method !== "POST" && req.method !== "DELETE") {
    return undefined;
  }

  const contentType = req.headers["content-type"];
  if (!contentType || !contentType.toLowerCase().includes("application/json")) {
    return undefined;
  }

  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }

  if (chunks.length === 0) {
    return undefined;
  }

  const raw = Buffer.concat(chunks).toString("utf-8").trim();
  if (!raw) {
    return undefined;
  }

  return JSON.parse(raw);
}

function getSessionHeader(req: IncomingMessage): string | undefined {
  const rawHeader = req.headers["mcp-session-id"];
  if (Array.isArray(rawHeader)) {
    return rawHeader[0];
  }

  if (typeof rawHeader === "string" && rawHeader.trim().length > 0) {
    return rawHeader.trim();
  }

  return undefined;
}

async function createServerModuleWithAuth(credentials: HeaderBlueskyCredentials): Promise<ServerModule | null> {
  const modulePath = `./index.js?instance=${randomUUID()}`;
  const serverModule = (await import(modulePath)) as ServerModule;
  const didInitialize = await serverModule.initializeBlueskyConnection(credentials);
  if (!didInitialize) {
    return null;
  }

  return serverModule;
}

async function startRemoteServer(): Promise<void> {
  const host = process.env.MCP_HOST || "127.0.0.1";
  const port = Number(process.env.MCP_PORT || "3333");
  const mcpPath = process.env.MCP_PATH || "/mcp";
  const sanitizeOutput = process.env.MCP_DISABLE_OUTPUT_SANITIZATION !== "true";

  if (!isLoopbackBindHost(host)) {
    console.error(
      `Refusing to start: MCP_HOST=${host} is not a loopback address. This server only accepts requests from this machine; ` +
        "use 127.0.0.1, ::1 or localhost. To serve other machines, use the OAuth server instead (bun run start:oauth).",
    );
    process.exit(1);
  }

  for (const warning of ignoredEnvWarnings(process.env)) {
    console.error(warning);
  }

  const allowedHosts = parseAllowList(process.env.MCP_ALLOWED_HOSTS);
  const allowedOrigins = parseAllowList(process.env.MCP_ALLOWED_ORIGINS);
  for (const [name, list] of [["MCP_ALLOWED_HOSTS", allowedHosts], ["MCP_ALLOWED_ORIGINS", allowedOrigins]] as const) {
    if (list.ignored.length > 0) {
      console.error(`Warning: ${name} entries with "*" are ignored (no wildcards): ${list.ignored.join(", ")}`);
    }
  }
  const localOnlyConfig = { allowedHosts: allowedHosts.entries, allowedOrigins: allowedOrigins.entries };
  const urlHost = `${formatHostForUrl(host)}:${port}`;

  const streamableSessions = new Map<string, StreamableSession>();
  const sseSessions = new Map<string, SseSession>();

  debugLog("Starting remote MCP server", {
    host,
    port,
    mcpPath,
    outputSanitization: sanitizeOutput,
    allowedHosts: allowedHosts.entries,
    allowedOrigins: allowedOrigins.entries,
  });

  const httpServer = createServer(async (req, res) => {
    try {
      // Runs before anything reads credentials or builds a URL from Host.
      const decision = checkLocalRequest(
        {
          remoteAddress: req.socket.remoteAddress,
          host: req.headers.host,
          origin: req.headers.origin,
        },
        localOnlyConfig,
      );
      if (!decision.allowed) {
        res.writeHead(403, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Forbidden", reason: decision.reason }));
        debugLog("Rejected non-local request", {
          reason: decision.reason,
          method: req.method,
          remoteAddress: req.socket.remoteAddress,
          host: req.headers.host,
          origin: req.headers.origin,
        });
        return;
      }
      const corsOrigin = decision.origin;

      if (sanitizeOutput) {
        patchResponseSanitizer(res);
      }

      const baseUrl = `http://${req.headers.host || urlHost}`;
      const url = new URL(req.url || "/", baseUrl);
      debugLog("Incoming HTTP request", {
        method: req.method,
        path: url.pathname,
        host: req.headers.host,
      });

      if (url.pathname === "/health") {
        addCorsHeaders(res, corsOrigin);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ status: "ok", transport: "streamable-http", endpoint: mcpPath }));
        debugLog("Responded to health request");
        return;
      }

      if (url.pathname !== mcpPath && url.pathname !== "/sse" && url.pathname !== "/messages") {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Not found" }));
        debugLog("Rejected request with unknown path", {
          path: url.pathname,
          expectedPath: `${mcpPath} | /sse | /messages`,
        });
        return;
      }

      addCorsHeaders(res, corsOrigin);

      const headerCredentials = getBlueskyCredentialsFromHeaders(req.headers);
      debugLog("Resolved header credential presence", credentialPresenceLog(headerCredentials));

      if (req.method === "OPTIONS") {
        res.writeHead(204);
        res.end();
        debugLog("Handled OPTIONS preflight request");
        return;
      }

      if (url.pathname === mcpPath) {
        const parsedBody = await readJsonBody(req);
        const sessionId = getSessionHeader(req);

        if (sessionId) {
          const session = streamableSessions.get(sessionId);
          if (!session) {
            res.writeHead(404, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({
                jsonrpc: "2.0",
                error: {
                  code: -32000,
                  message: "Session not found",
                },
                id: null,
              }),
            );
            debugLog("Streamable session not found", { sessionId });
            return;
          }

          await session.transport.handleRequest(req, res, parsedBody);
          debugLog("Streamable transport request handled using existing session", {
            sessionId,
            method: req.method,
          });
          return;
        }

        const isInit = req.method === "POST" && parsedBody !== undefined && isInitializeRequest(parsedBody);
        if (!isInit) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              error: {
                code: -32000,
                message: "No valid session ID provided",
              },
              id: null,
            }),
          );
          debugLog("Rejected /mcp request without session that was not initialize", {
            method: req.method,
          });
          return;
        }

        const serverModule = await createServerModuleWithAuth(headerCredentials);
        if (!serverModule) {
          res.writeHead(401, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              error: {
                code: -32001,
                message: "Missing or invalid Bluesky credentials. Provide BLUESKY_IDENTIFIER and BLUESKY_APP_PASSWORD via headers or environment.",
              },
              id: null,
            }),
          );
          debugLog("Rejected /mcp initialize due to missing/invalid credentials", credentialPresenceLog(headerCredentials));
          return;
        }

        const transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: () => randomUUID(),
          onsessioninitialized: (newSessionId) => {
            streamableSessions.set(newSessionId, {
              transport,
              server: serverModule.server,
            });
            debugLog("Created streamable session", { sessionId: newSessionId });
          },
          onsessionclosed: (closedSessionId) => {
            streamableSessions.delete(closedSessionId);
            void serverModule.server.close();
            debugLog("Closed streamable session", { sessionId: closedSessionId });
          },
        });

        await serverModule.server.connect(transport);
        await transport.handleRequest(req, res, parsedBody);
        debugLog("Handled streamable initialize request", {
          method: req.method,
        });
        return;
      }

      if (url.pathname === "/sse") {
        if (req.method !== "GET") {
          res.writeHead(405, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Method not allowed" }));
          return;
        }

        const serverModule = await createServerModuleWithAuth(headerCredentials);
        if (!serverModule) {
          res.writeHead(401, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Missing or invalid Bluesky credentials" }));
          debugLog("Rejected /sse request due to missing/invalid credentials", credentialPresenceLog(headerCredentials));
          return;
        }

        const transport = new SSEServerTransport("/messages", res);

        const sessionId = transport.sessionId;
        sseSessions.set(sessionId, {
          transport,
          server: serverModule.server,
        });

        transport.onclose = () => {
          // Closing the server closes the transport, which calls this again.
          if (!sseSessions.delete(sessionId)) {
            return;
          }
          void serverModule.server.close();
          debugLog("Closed SSE session", { sessionId });
        };

        await serverModule.server.connect(transport);
        debugLog("Established SSE session", { sessionId });
        return;
      }

      if (url.pathname === "/messages") {
        if (req.method !== "POST") {
          res.writeHead(405, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Method not allowed" }));
          return;
        }

        const sessionId = url.searchParams.get("sessionId") || "";
        const sseSession = sseSessions.get(sessionId);
        if (!sseSession) {
          res.writeHead(404, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Session not found" }));
          debugLog("Rejected /messages request: SSE session not found", { sessionId });
          return;
        }

        const parsedBody = await readJsonBody(req);
        await sseSession.transport.handlePostMessage(req, res, parsedBody);
        debugLog("Handled SSE /messages request", { sessionId });
        return;
      }
    } catch (error) {
      console.error("Failed to handle HTTP MCP request:", error);
      debugLog("HTTP MCP request handler threw exception", {
        error: error instanceof Error ? error.message : String(error),
      });
      if (!res.headersSent) {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            error: {
              code: -32603,
              message: "Internal server error",
            },
            id: null,
          }),
        );
      }
    }
  });

  httpServer.listen(port, host, () => {
    console.error(`Bluesky MCP Server running on streamable HTTP at http://${urlHost}${mcpPath}`);
    console.error(`Health endpoint: http://${urlHost}/health`);
    console.error(`Legacy SSE endpoint: http://${urlHost}/sse (POST messages to /messages?sessionId=...)`);
    debugLog("Remote HTTP server is listening", {
      endpoint: `http://${urlHost}${mcpPath}`,
      health: `http://${urlHost}/health`,
      sse: `http://${urlHost}/sse`,
    });
  });

  const shutdown = async () => {
    console.error("Shutting down remote MCP server...");
    debugLog("Shutdown signal received for remote MCP server");

    for (const [sessionId, session] of streamableSessions.entries()) {
      await session.transport.close();
      await session.server.close();
      streamableSessions.delete(sessionId);
    }

    for (const [sessionId, session] of sseSessions.entries()) {
      await session.transport.close();
      await session.server.close();
      sseSessions.delete(sessionId);
    }

    httpServer.close();
    process.exit(0);
  };

  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
}

void startRemoteServer().catch((error) => {
  console.error("Failed to start remote MCP server:", error);
  process.exit(1);
});
