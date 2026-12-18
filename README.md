# Bluesky MCP Server

[![smithery badge](https://smithery.ai/badge/@brianellin/bsky-mcp-server)](https://smithery.ai/server/@brianellin/bsky-mcp-server)

A [Model Context Protocol](https://modelcontextprotocol.io/) server that connects to [Bluesky](https://bsky.app/) and provides tools to interact with the ATProtocol.

You can use this MCP server to bring context from various Bluesky / ATProtocol API endpoints directly into the context window of your LLM based application. For example, you can add this server to Claude Desktop and then use it as a natural language Bluesky client. 

## Features & Tools

- Interact with common Bluesky features via natural language (e.g. "Get recent posts from David Roberts")
- Fetch and analyze feeds ("Find me a feed about Seattle and tell me what people are talking about")
- Fetch and analyze lists of followers ("What types of accounts does Mark Cuban follow? Give me a detailed report")
- Use an LLM to write a post and then post it for you 😱 ("Write a haiku about today's weather in my area and post it to bluesky")
- Search for feeds, posts, and people ("Find posts about the #teslatakedown and give me a summary of recent events")
- Analyze who follows you? ("Who follows me on Bluesky? Give me a report")

Here's the current list of tools provided:

- **get-pinned-feeds**: returns the set of all "pinned" items from the authenticated user's preferences.
- **get-timeline-posts**: returns posts from the authenticated user's home timeline
- **get-feed-posts**: returns posts from the specified feed
- **get-list-posts**: returns posts from the specified list
- **get-user-posts**: returns the specified user's posts
- **get-profile**: returns the profile details of the specified user
- **get-follows**: returns the set of users an account follows
- **get-followers**: returns the set of users who follow an account
- **get-liked-posts**: returns recent posts liked by the authenticated user
- **get-trends**: returns current trending topics on Bluesky, with descriptions and feed links
- **get-post-thread**: returns a full conversation thread for a specific post, showing all replies and context
- **convert-url-to-uri**: converts a Bluesky web URL to an AT URI format that can be used with other tools
- **search-posts**: returns posts for a given query. can specify top or latest
- **search-people**: returns people for a given search query
- **search-feeds**: returns feeds for a given query
- **like-post**: like a post with a specific URI
- **create-post**: publish a post 
- **follow-user**: follow a specific user

## Pagination (Explicit + Automatic)

Paginated tools now expose explicit pagination controls in the MCP schema:

- `cursor` (optional): start from a specific Bluesky page cursor
- `maxPages` (optional): maximum pages to fetch in a single call (set `1` for strict page-by-page traversal)

Each paginated tool response also includes a `Pagination` block with:

- `Requested Cursor`
- `Next Cursor`
- `Has More`

For LLM clients (including Claude), prefer deterministic paging by setting `maxPages: 1` and repeatedly passing `cursor: <previous Next Cursor>`.

This works in both stdio and remote MCP modes because they use the same tool definitions from the same server code.

The OAuth transport also registers these tools through the same module. Run it with `bun run start:oauth` after building. OAuth uses Node for its SQLite native module; the stdio and Osaurus endpoints continue to run with Bun. See [deployment instructions](deploy/README.md) for OAuth configuration.

Example flow for page-by-page traversal with an MCP client:

1. Call `get-user-posts` with `count`, `type`, and `maxPages: 1` (no cursor on first call).
2. Read `Next Cursor` from the response.
3. Call `get-user-posts` again with `cursor: <Next Cursor>` and `maxPages: 1`.
4. Repeat while `Has More` is `true`.

### Reading many posts: `detail` and `minEngagement`

A busy home timeline can hold thousands of posts a day. Two optional parameters keep a long read small; leaving both out gives the same output as before.

- `detail` (`"full"` or `"compact"`, default `"full"`), on `get-timeline-posts`, `get-feed-posts`, `get-list-posts`, `get-user-posts`, `get-liked-posts` and `search-posts`: `"compact"` renders the same posts with much less markup (no `bsky_url`, engagement as attributes, no media URLs, no indentation). See the Compact Format section of [POST_FORMAT_SPEC.md](POST_FORMAT_SPEC.md).
- `minEngagement` (integer, 0 or more), on `get-timeline-posts`, `get-feed-posts`, `get-list-posts` and `get-user-posts`: shows only posts whose likes + reposts + replies + quotes is at least this; a repost counts the reposted post's engagement. Items without readable counts are still shown. Posts are hidden after their page is fetched, so paging and `Next Cursor` behave exactly as without the filter, and hours mode still decides when to stop on every post fetched. In posts mode `count` is the number of posts examined, so fewer may be shown. The summary says how many were examined and how many were hidden, for example `Showing 37 of 412 posts examined from the timeline; 375 below minEngagement=5.`

Tips:
- You can ask for post from search, timelines, lists, feeds, or profiles by time range. For example: Summarize posts from my timeline for the last three days" or "Find me the most interesting article people have been talking about this week"
- Get weird: "What the funniest/most unhinged/weirdest/goofiest post you've seen on my timeline in the last 24 hours?"
- Learn about yourself: "Analyze my liked posts and tell me what I'm into. Give me 3 interesting facts about what you've found and how it relates to my personality on bluesky" or "Who follows me on bluesky? Give me a comprehensive report."


## Installation

### Installing via Smithery

To install Bluesky MCP Server for Claude Desktop automatically via [Smithery](https://smithery.ai/server/@brianellin/bsky-mcp-server):

```bash
bunx -y @smithery/cli install @brianellin/bsky-mcp-server --client claude
```

### Installing Manually
First clone this repo, then install dependencies and build the server:

```bash
# Install dependencies
bun install

# Build the project
bun run build
```

### Testing with MCP Inspector

You can test the bluesky tools directly without connecting to an LLM via the amazing [MCP Inspector](https://modelcontextprotocol.io/docs/tools/inspector). First make sure you have built the server and then run:

```bash
bunx @modelcontextprotocol/inspector bun src/index.ts
```

Navigate to the local URL provided in your terminal, and then set your BLUESKY_IDENTIFIER, BLUESKY_APP_PASSWORD, and BLUESKY_SERVICE_URL environment variables from the panel on the left. Try the get-timeline-posts tool to see the most recent posts from your home timeline. 

## MCP Client Configuration 

Follow the steps to set up MCP with your client of choice. For example, to set up Claude for desktop to connect to Bluesky, add the following to bluesky section to your claude_desktop_config.json:

```json
{
    "mcpServers": {
      "bluesky": {
        "command": "/Users/your-username/.bun/bin/bun",
        "args": ["/absolute/path/to/bsky-mcp-server/build/src/index.js"],
        "env": {
            "BLUESKY_IDENTIFIER": "your-bluesky-handle",
            "BLUESKY_APP_PASSWORD": "your-app-password",
            "BLUESKY_SERVICE_URL": "https://bsky.social"
          }
      }
    }
  }
```

**Important:** Use the absolute path to your Bun binary (typically `~/.bun/bin/bun` on macOS/Linux) and the absolute path to `build/src/index.js` after running `bun run build`.

For more details about running MCP servers in Claude for desktop, see https://modelcontextprotocol.io/quickstart/user

## Remote MCP Mode (Osaurus)

If your MCP client only supports remote MCP URLs (for example Osaurus), run the server in Streamable HTTP mode:

```bash
# Start remote endpoint (defaults to http://127.0.0.1:3333/mcp)
bun run start:remote
```

Environment variables for remote mode:

- `MCP_HOST` (default `127.0.0.1`; must be a loopback address: `127.0.0.1` or another `127.x.x.x`, `::1`, or `localhost`. The server refuses to start otherwise)
- `MCP_PORT` (default `3333`)
- `MCP_PATH` (default `/mcp`)
- `MCP_ALLOWED_HOSTS` (comma-separated extra `Host` header values to accept, as `hostname` for any port or `hostname:port`; loopback hosts are always accepted. No wildcards)
- `MCP_ALLOWED_ORIGINS` (comma-separated extra browser origins to accept, matched exactly, e.g. `https://app.example`; loopback origins on any port are always accepted. No wildcards)
- `MCP_DISABLE_OUTPUT_SANITIZATION` (`true` to disable HTTP output sanitization; by default remote mode removes `$schema`, `$id`, `$comment`, and `additionalProperties` from JSON responses)
- `MCP_DEBUG` (`true` to enable verbose debug logging to stderr)

`MCP_CORS_ORIGIN` and `MCP_ENABLE_DNS_REBINDING_PROTECTION` are no longer used: the checks below are always on. If either is still set, the server prints a warning at startup and ignores it.

Remote mode only accepts requests from the machine it runs on. Every request, on every path, gets `403` unless all of these hold:

- the connection comes from a loopback address;
- the `Host` header names a loopback host (`localhost`, `127.x.x.x`, `[::1]`, any port) or an entry in `MCP_ALLOWED_HOSTS`;
- there is no `Origin` header (non-browser clients such as Osaurus send none), or it is an `http`/`https` loopback origin on any port (such as the MCP Inspector), or an entry in `MCP_ALLOWED_ORIGINS`.

CORS responses echo the accepted `Origin`; there is no `*`. To serve the tools to other machines, use the OAuth server instead (`bun run start:oauth`).

You can also send Bluesky auth values in request headers for remote mode:

- `BLUESKY_IDENTIFIER`
- `BLUESKY_APP_PASSWORD`
- `BLUESKY_SERVICE_URL`

Supported header aliases include dashed and `X-` prefixed forms (`bluesky-identifier`, `x-bluesky-identifier`, etc.).

Header-provided values are used first, and any missing value falls back to environment variables.

Use this URL in Osaurus:

- `http://127.0.0.1:3333/mcp`

Compatibility endpoints (for older HTTP+SSE clients):

- `GET http://127.0.0.1:3333/sse`
- `POST http://127.0.0.1:3333/messages?sessionId=<id>`


## Creating App Passwords

To use this MCP server, you need to create an app password for your Bluesky account:

1. Log in to Bluesky
2. Go to Settings > App Passwords
3. Create a new app password specifically for this integration
4. Set the app password using the BLUESKY_APP_PASSWORD environment variable

## Security Notes

- This server stores your session information in memory only and does not share it with the MCP client.
- The MCP client only has access to the tools, not to your authentication or app password
- Remote (HTTP) mode falls back to the Bluesky credentials in its environment when a request sends none, so it only accepts requests from this machine: a loopback peer, a loopback `Host` header (against DNS rebinding) and either no `Origin` or a loopback one (against web sites open in your browser; pages served from your own machine, such as a dev server, are accepted). `MCP_ALLOWED_HOSTS` and `MCP_ALLOWED_ORIGINS` add exact entries. Don't put it behind a reverse proxy, tunnel or port forward: those connect from loopback, so they can let other machines in. It will not start on a non-loopback `MCP_HOST`; use the OAuth server to serve remotely.
- Any process on the same machine can still use remote mode as you, so run it only on a machine you trust.

## License

MIT
