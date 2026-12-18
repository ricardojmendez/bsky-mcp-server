#!/usr/bin/env node
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { AtpAgent } from "@atproto/api";
import * as dotenv from "dotenv";
import { registerResources } from './resources.js';
import { registerPrompts } from './prompts.js';
import { registerTools } from './tools.js';
import { acceptUnvalidatedResponses } from './lenient-agent.js';
export { mcpLog, mcpErrorResponse, mcpSuccessResponse } from './utils.js';

// Load environment variables
dotenv.config({ path: '.env' });
dotenv.config({ path: '.env.local', override: true });

function isDebugEnabled(): boolean {
  return process.env.MCP_DEBUG === 'true';
}

export function debugLog(message: string, details?: Record<string, unknown>): void {
  if (!isDebugEnabled()) {
    return;
  }

  if (details) {
    console.error(`[debug] ${message}`, details);
    return;
  }

  console.error(`[debug] ${message}`);
}

// Create server instance
const server = new McpServer({
  name: "bluesky",
  version: "1.0.0",
});

// Register resources from the resources.ts file
registerResources(server);

// Register prompts from the prompts.ts file
registerPrompts(server);

// Initialize ATP agent and session
let agent: AtpAgent | null = null;
registerTools(server, () => agent);

type BlueskyCredentials = {
  identifier: string;
  password: string;
  service: string;
};

let activeCredentialsFingerprint: string | null = null;

function resolveBlueskyCredentials(overrides?: Partial<BlueskyCredentials>): BlueskyCredentials | null {
  const identifier = overrides?.identifier || process.env.BLUESKY_IDENTIFIER;
  const password = overrides?.password || process.env.BLUESKY_APP_PASSWORD;
  const service = overrides?.service || process.env.BLUESKY_SERVICE_URL || "https://bsky.social";

  if (!identifier || !password) {
    debugLog("Could not resolve Bluesky credentials", {
      hasIdentifier: Boolean(identifier),
      hasPassword: Boolean(password),
      hasOverrideIdentifier: Boolean(overrides?.identifier),
      hasOverridePassword: Boolean(overrides?.password),
      hasEnvIdentifier: Boolean(process.env.BLUESKY_IDENTIFIER),
      hasEnvPassword: Boolean(process.env.BLUESKY_APP_PASSWORD),
      service,
    });
    return null;
  }

  return {
    identifier,
    password,
    service,
  };
}

function getCredentialsFingerprint(credentials: BlueskyCredentials): string {
  return `${credentials.identifier}::${credentials.password}::${credentials.service}`;
}

// Connect to Bluesky using environment variables
export async function initializeBlueskyConnection(overrides?: Partial<BlueskyCredentials>) {
  debugLog("initializeBlueskyConnection called", {
    hasOverrideIdentifier: Boolean(overrides?.identifier),
    hasOverridePassword: Boolean(overrides?.password),
    hasOverrideService: Boolean(overrides?.service),
  });

  const credentials = resolveBlueskyCredentials(overrides);

  if (!credentials) {
    console.error("Error: BLUESKY_IDENTIFIER and BLUESKY_APP_PASSWORD environment variables must be set");
    return false;
  }

  const credentialsFingerprint = getCredentialsFingerprint(credentials);

  if (agent && activeCredentialsFingerprint === credentialsFingerprint) {
    debugLog("Reusing existing authenticated Bluesky session", {
      identifier: credentials.identifier,
      service: credentials.service,
    });
    return true;
  }

  try {
    debugLog("Attempting Bluesky login", {
      identifier: credentials.identifier,
      service: credentials.service,
    });

    const nextAgent = acceptUnvalidatedResponses(new AtpAgent({ service: credentials.service }));
    const result = await nextAgent.login({ identifier: credentials.identifier, password: credentials.password });

    if (result.success) {
      agent = nextAgent;
      activeCredentialsFingerprint = credentialsFingerprint;
      console.error(`Successfully logged in as ${result.data.handle} (${result.data.did})`);
      debugLog("Bluesky login successful", {
        handle: result.data.handle,
        did: result.data.did,
      });
      return true;
    } else {
      console.error("Login failed: Invalid credentials.");
      debugLog("Bluesky login failed with unsuccessful response");
      return false;
    }
  } catch (error) {
    console.error(`Login failed: ${error instanceof Error ? error.message : String(error)}`);
    debugLog("Bluesky login threw exception", {
      error: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
}

export { server };

export async function startStdioServer() {
  try {
    debugLog("Starting stdio MCP server", {
      directExecutionArg: process.argv[1],
    });

    // Initialize Bluesky connection
    await initializeBlueskyConnection();
    
    const transport = new StdioServerTransport();
    await server.connect(transport);
    console.error("Bluesky MCP Server running on stdio");
    debugLog("stdio transport connected");
  } catch (error) {
    console.error("Failed to start server:", error);
    debugLog("Failed to start stdio server", {
      error: error instanceof Error ? error.message : String(error),
    });
    process.exit(1);
  }
}

const isDirectExecution = process.argv[1] !== undefined
  && resolve(fileURLToPath(import.meta.url)) === resolve(process.argv[1]);

if (isDirectExecution) {
  void startStdioServer();
}