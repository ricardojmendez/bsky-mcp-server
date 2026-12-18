import assert from "node:assert/strict";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { AtpAgent } from "@atproto/api";
import { registerTools } from "../src/tools.js";
import { acceptUnvalidatedResponses } from "../src/lenient-agent.js";
import { createSessionAgent } from "../src/remote/server.js";
import { initializeBlueskyConnection, server as stdioServer } from "../src/index.js";

// These tests drive a real AtpAgent over a fake fetch, so the client's own
// lexicon check is what rejects the page. One post the client's lexicon
// does not accept used to fail the whole page, on every retry.

const NOW = Date.now();

function post(i: number, extra: Record<string, unknown> = {}) {
  const createdAt = new Date(NOW - i * 60_000).toISOString();
  return {
    post: {
      uri: `at://did:plc:author/app.bsky.feed.post/p${i}`,
      cid: "bafyreidfayvfuwqa7qlnopdjiqrxzs6blmoeu4rujcjtnci5beludirz2a",
      author: { did: "did:plc:author", handle: "author.test", displayName: "Author" },
      record: { $type: "app.bsky.feed.post", text: `post number ${i}`, createdAt },
      indexedAt: createdAt,
      ...extra,
    },
  };
}

/** Three posts; the middle one has no indexedAt, which the lexicon requires. */
function pageWithOneBadPost() {
  const bad = post(1);
  delete (bad.post as any).indexedAt;
  return { feed: [post(0), bad, post(2)], cursor: "next-page" };
}

function fetchReturning(status: number, body: unknown, contentType = "application/json") {
  return async (_input: any, _init?: any) => new Response(
    typeof body === "string" ? body : JSON.stringify(body),
    { status, headers: { "content-type": contentType } },
  );
}

function agentReturning(status: number, body: unknown, contentType?: string): AtpAgent {
  return new AtpAgent({ service: "https://pds.invalid", fetch: fetchReturning(status, body, contentType) as any });
}

function callTimelineTool(server: McpServer) {
  return callTool(server, "get-timeline-posts", { count: 100, type: "posts", maxPages: 1 });
}

async function callTool(server: McpServer, name: string, args: Record<string, unknown>) {
  const client = new Client({ name: "test-client", version: "0.0.0" });
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverT), client.connect(clientT)]);
  try {
    const { value } = await quietly(() => client.callTool({ name, arguments: args }));
    return value as any;
  } finally {
    await client.close();
    await server.close();
  }
}

function assertShowsAllThreePosts(result: any) {
  const text = result.content[0].text as string;
  assert.equal(result.isError, undefined, text);
  for (const i of [0, 1, 2]) {
    assert.ok(text.includes(`app.bsky.feed.post/p${i}`), `post ${i} is missing:\n${text}`);
  }
  assert.match(text, /Next Cursor: next-page/);
  assert.doesNotMatch(text, /failed to load/);
}

async function quietly<T>(fn: () => Promise<T>): Promise<{ value: T; logged: string[] }> {
  const logged: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => { logged.push(args.map(String).join(" ")); };
  try {
    return { value: await fn(), logged };
  } finally {
    console.error = original;
  }
}

async function testFixtureIsRejectedByThePlainClient() {
  const agent = agentReturning(200, pageWithOneBadPost());
  await assert.rejects(
    () => agent.getTimeline({ limit: 100 }),
    (err: any) => /invalid response/i.test(err.message) && Array.isArray(err.responseBody?.feed),
  );
}

async function testInvalidPageIsReturnedWhole() {
  const agent = acceptUnvalidatedResponses(agentReturning(200, pageWithOneBadPost()));
  const { value, logged } = await quietly(() => agent.getTimeline({ limit: 100 }));
  assert.equal(value.success, true);
  assert.equal(value.data.feed.length, 3);
  assert.equal(value.data.cursor, "next-page");
  assert.equal(logged.length, 1, "the validation failure is logged once");
  assert.match(logged[0], /app\.bsky\.feed\.getTimeline/);
  assert.match(logged[0], /indexedAt/, "the log says what the client rejected");
}

async function testNamespacedCallsAreCoveredToo() {
  const agent = acceptUnvalidatedResponses(agentReturning(200, pageWithOneBadPost()));
  const { value } = await quietly(() => agent.app.bsky.feed.getAuthorFeed({ actor: "author.test" }));
  assert.equal(value.data.feed.length, 3);
}

async function testValidPageIsUntouched() {
  const body = { feed: [post(0), post(1)], cursor: "c" };
  const agent = acceptUnvalidatedResponses(agentReturning(200, body));
  const { value, logged } = await quietly(() => agent.getTimeline({ limit: 100 }));
  assert.equal(value.data.feed.length, 2);
  assert.equal(value.headers["content-type"], "application/json", "a real response keeps its headers");
  assert.deepEqual(logged, []);
}

async function testHttpErrorsStillThrow() {
  const agent = acceptUnvalidatedResponses(
    agentReturning(502, { error: "UpstreamFailure", message: "upstream is down" }));
  await assert.rejects(
    () => agent.getTimeline({ limit: 100 }),
    (err: any) => err.status === 502 && /upstream is down/.test(err.message),
  );
}

/** Bodies with status 200 that are not a timeline at all must keep failing. */
async function testBodiesWithoutTheExpectedOutlineStillThrow() {
  const bodies: Array<[string, unknown, string?]> = [
    ["an array", ["not", "an", "object"]],
    ["an empty object", {}],
    ["an error body", { error: "UpstreamFailure", message: "upstream is down" }],
    ["a feed that is not a list", { feed: "nope" }],
    ["a null feed", { feed: null }],
    ["a cursor only", { cursor: "c" }],
    ["a cursor that is not text", { feed: [], cursor: { a: 1 } }],
    ["binary", "<html>captive portal</html>", "application/octet-stream"],
  ];
  for (const [label, body, contentType] of bodies) {
    const agent = acceptUnvalidatedResponses(agentReturning(200, body, contentType));
    const { logged } = await quietly(() => assert.rejects(
      () => agent.getTimeline({ limit: 100 }), /invalid response/i, `${label} was accepted`));
    assert.deepEqual(logged, [], `${label} was logged as accepted`);
  }
}

async function testRejectedWriteResponsesStillThrow() {
  // Both required fields are there; only their format is wrong.
  const agent = acceptUnvalidatedResponses(agentReturning(200, { uri: "not-a-uri", cid: "x" }));
  await assert.rejects(
    () => agent.com.atproto.repo.createRecord({
      repo: "did:plc:me", collection: "app.bsky.feed.post", record: { text: "hi" },
    }),
    /invalid response/i,
  );
}

/** Tools outside the feed renderer read item fields unguarded, so they stay strict. */
async function testOtherReadsStayStrict() {
  const notifications = acceptUnvalidatedResponses(
    agentReturning(200, { notifications: [{ uri: "at://did:plc:a/app.bsky.feed.like/1" }] }));
  await assert.rejects(
    () => notifications.app.bsky.notification.listNotifications({ limit: 10 }), /invalid response/i);

  const thread = acceptUnvalidatedResponses(agentReturning(200, { thread: null }));
  await assert.rejects(
    () => thread.app.bsky.feed.getPostThread({ uri: "at://did:plc:a/app.bsky.feed.post/1" }),
    /invalid response/i);
}

/** A failed notifications page must still keep the pages before it. */
async function testNotificationsKeepEarlierPagesWhenALaterOneIsInvalid() {
  const good = (i: number) => ({
    uri: `at://did:plc:author/app.bsky.feed.like/n${i}`,
    cid: "bafyreidfayvfuwqa7qlnopdjiqrxzs6blmoeu4rujcjtnci5beludirz2a",
    author: { did: "did:plc:author", handle: "author.test" },
    reason: "like",
    record: {},
    isRead: false,
    indexedAt: new Date(NOW - i * 60_000).toISOString(),
  });
  const { author: _dropped, ...noAuthor } = good(3);
  const fetch = async (input: any, init?: any) => {
    const cursor = new URL(new Request(input, init).url).searchParams.get("cursor");
    return fetchReturning(200, cursor
      ? { notifications: [good(2), noAuthor] }
      : { notifications: [good(0), good(1)], cursor: "c1" })(input, init);
  };
  const agent = acceptUnvalidatedResponses(new AtpAgent({ service: "https://pds.invalid", fetch: fetch as any }));
  const server = new McpServer({ name: "test", version: "0.0.0" });
  registerTools(server, () => agent);
  const result = await callTool(server, "get-notifications", { limit: 100, maxPages: 2 });
  const text = result.content[0].text as string;
  assert.equal(result.isError, undefined, text);
  assert.match(text, /failed to load/);
  assert.match(text, /Next Cursor: c1/);
}

/** An item the renderer cannot read becomes a placeholder; its neighbours still show. */
async function testFeedWithAnUnreadableItemStillRenders() {
  const agent = acceptUnvalidatedResponses(
    agentReturning(200, { feed: [post(0), null, {}, post(2)], cursor: "next-page" }));
  const server = new McpServer({ name: "test", version: "0.0.0" });
  registerTools(server, () => agent);
  const result = await callTimelineTool(server);
  const text = result.content[0].text as string;
  assert.equal(result.isError, undefined, text);
  for (const i of [0, 2]) assert.ok(text.includes(`app.bsky.feed.post/p${i}`), text);
  assert.equal((text.match(/<unrendered_post/g) ?? []).length, 2, "one placeholder per unreadable item");
  assert.match(text, /Next Cursor: next-page/);
}

async function testOAuthSessionAgentIsLenient() {
  const fetchPage = fetchReturning(200, pageWithOneBadPost());
  const session = {
    did: "did:plc:me",
    fetchHandler: (path: string, init?: RequestInit) => fetchPage(new URL(path, "https://pds.invalid"), init),
  };
  const agent = createSessionAgent(session as any);
  const { value } = await quietly(() => agent.getTimeline({ limit: 100 }));
  assert.equal(value.data.feed.length, 3);
}

async function testTimelineToolShowsEveryPostOnAnInvalidPage() {
  const agent = acceptUnvalidatedResponses(agentReturning(200, pageWithOneBadPost()));
  const server = new McpServer({ name: "test", version: "0.0.0" });
  registerTools(server, () => agent);
  assertShowsAllThreePosts(await callTimelineTool(server));
}

/** The stdio/HTTP entry point: log in with a password, then read the timeline. */
async function testPasswordLoginAgentIsLenient() {
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: any, init?: any) => {
    const path = new URL(new Request(input, init).url).pathname;
    if (path.endsWith("com.atproto.server.createSession")) {
      return fetchReturning(200, {
        accessJwt: "access", refreshJwt: "refresh", handle: "me.test", did: "did:plc:me",
      })(input, init);
    }
    assert.ok(path.endsWith("app.bsky.feed.getTimeline"), `unexpected request to ${path}`);
    return fetchReturning(200, pageWithOneBadPost())(input, init);
  }) as typeof fetch;
  try {
    const { value: loggedIn } = await quietly(() => initializeBlueskyConnection({
      identifier: "me.test", password: "app-password", service: "https://pds.invalid",
    }));
    assert.equal(loggedIn, true, "login against the fake server failed");
    assertShowsAllThreePosts(await callTimelineTool(stdioServer));
  } finally {
    globalThis.fetch = realFetch;
  }
}

async function main() {
  const cases: Array<[string, () => Promise<void>]> = [
    ["fixture: the plain client rejects the page", testFixtureIsRejectedByThePlainClient],
    ["a page the client finds invalid is returned whole", testInvalidPageIsReturnedWhole],
    ["calls through agent.app.* are covered", testNamespacedCallsAreCoveredToo],
    ["a valid page is untouched and not logged", testValidPageIsUntouched],
    ["HTTP errors still throw", testHttpErrorsStillThrow],
    ["bodies without the expected outline still throw", testBodiesWithoutTheExpectedOutlineStillThrow],
    ["a rejected response to a write still throws", testRejectedWriteResponsesStillThrow],
    ["notifications and threads stay strict", testOtherReadsStayStrict],
    ["get-notifications keeps earlier pages when a later one is invalid", testNotificationsKeepEarlierPagesWhenALaterOneIsInvalid],
    ["a feed with an unreadable item still renders", testFeedWithAnUnreadableItemStillRenders],
    ["the OAuth session agent is lenient", testOAuthSessionAgentIsLenient],
    ["the password-login agent is lenient", testPasswordLoginAgentIsLenient],
    ["get-timeline-posts shows every post on such a page", testTimelineToolShowsEveryPostOnAnInvalidPage],
  ];

  let failed = 0;
  for (const [name, fn] of cases) {
    try {
      await fn();
      console.log(`ok - ${name}`);
    } catch (err) {
      failed += 1;
      console.error(`FAIL - ${name}`);
      console.error(err instanceof Error ? err.message : err);
    }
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
