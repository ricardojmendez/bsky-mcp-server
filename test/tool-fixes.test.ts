import assert from "node:assert/strict";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Agent } from "@atproto/api";
// @atproto/api does not export XRPCError (only subclasses such as
// AppBskyFeedGetPostThread.NotFoundError), so this resolves through the
// hoisted copy its client depends on and throws. Not a declared dependency.
import { XRPCError } from "@atproto/xrpc";
import { registerTools, AgentProvider } from "../src/tools.js";
import { registerPrompts } from "../src/prompts.js";
import { parsePostUri } from "../src/utils.js";

// These tests assert on post URIs and pagination text, never on the exact
// markup preprocessPosts produces, so they keep holding when the feed
// renderer changes. Fixture posts are plain, non-reply posts unless a test
// needs the server to filter some out.

const AUTHOR_DID = "did:plc:author";
const URI_RE = /at:\/\/did:plc:author\/app\.bsky\.feed\.post\/p\d+/g;
const NOW = Date.now();
const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;

function postUri(i: number): string {
  return `at://${AUTHOR_DID}/app.bsky.feed.post/p${i}`;
}

type FeedItem = any;

function makePost(i: number, createdAt: string, extra: Record<string, unknown> = {}): FeedItem {
  return {
    post: {
      uri: postUri(i),
      cid: `cid${i}`,
      author: { did: AUTHOR_DID, handle: "author.test", displayName: "Author" },
      record: { $type: "app.bsky.feed.post", text: `post number ${i}`, createdAt, ...extra },
      indexedAt: createdAt,
      likeCount: 0,
      replyCount: 0,
      repostCount: 0,
    },
  };
}

/** n posts, newest first, `stepMs` apart. */
function makeItems(n: number, stepMs = MINUTE): FeedItem[] {
  return Array.from({ length: n }, (_, i) =>
    makePost(i, new Date(NOW - 30 * 1000 - i * stepMs).toISOString()));
}

interface PagerOptions {
  /** Server-side filter: items it rejects are dropped from the page, but the cursor still advances past them. */
  keep?: (item: FeedItem, index: number) => boolean;
  /** Return this many items beyond the requested limit. */
  overReturn?: number;
}

/**
 * Fake XRPC list endpoint. Cursor is the offset into `items`. Like the real
 * AppView, it rejects limit > 100 with an error.
 */
function makePager(items: FeedItem[], limits: number[], opts: PagerOptions = {}) {
  return async ({ limit, cursor }: { limit?: number; cursor?: string }) => {
    const effective = Math.trunc(limit ?? 50); // the client truncates integer params
    if (effective > 100 || effective < 1) {
      throw new XRPCError(400, "InvalidRequest", `limit ${effective} out of range`);
    }
    limits.push(effective);
    const start = cursor ? Number(cursor) : 0;
    const end = Math.min(items.length, start + effective + (opts.overReturn ?? 0));
    const window = items.slice(start, end).map((item, k) => ({ item, index: start + k }));
    const feed = window.filter(({ item, index }) => !opts.keep || opts.keep(item, index)).map(w => w.item);
    return { success: true, data: { feed, cursor: end < items.length ? String(end) : undefined } };
  };
}

type PostTool = "get-timeline-posts" | "get-feed-posts" | "get-list-posts" | "get-user-posts";
const POST_TOOLS: PostTool[] = ["get-timeline-posts", "get-feed-posts", "get-list-posts", "get-user-posts"];

function makeAgentFor(tool: PostTool, pager: ReturnType<typeof makePager>): Agent {
  const fake: any = {
    did: "did:plc:me",
    getProfile: async () => ({ success: true, data: { did: AUTHOR_DID, handle: "author.test" } }),
    getTimeline: pager,
    app: { bsky: {
      feed: {
        getFeed: pager,
        getListFeed: pager,
        getAuthorFeed: pager,
        getFeedGenerator: async () => ({ success: true, data: { view: {}, isOnline: true, isValid: true } }),
      },
      graph: { getList: async () => ({ success: true, data: { list: {}, items: [] } }) },
    } },
  };
  return fake as Agent;
}

function toolTarget(tool: PostTool): Record<string, unknown> {
  switch (tool) {
    case "get-feed-posts": return { feed: "at://did:plc:gen/app.bsky.feed.generator/x" };
    case "get-list-posts": return { list: "at://did:plc:owner/app.bsky.graph.list/x" };
    case "get-user-posts": return { user: "author.test" };
    default: return {};
  }
}

async function harness(provider: AgentProvider, withPrompts = false) {
  const server = new McpServer({ name: "test", version: "0.0.0" });
  registerTools(server, provider);
  if (withPrompts) registerPrompts(server);
  const client = new Client({ name: "test-client", version: "0.0.0" });
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverT), client.connect(clientT)]);
  return { client, close: async () => { await client.close(); await server.close(); } };
}

function textOf(result: any): string {
  assert.equal(result.isError, undefined, `tool returned an error: ${result.content?.[0]?.text}`);
  return result.content[0].text as string;
}

function nextCursorOf(text: string): string | undefined {
  const m = /Next Cursor: (.*)/.exec(text);
  assert.ok(m, `response has no pagination block:\n${text.slice(0, 400)}`);
  return m[1] === "none" ? undefined : m[1];
}

function hasMoreOf(text: string): boolean {
  const m = /Has More: (true|false)/.exec(text);
  assert.ok(m, `response has no Has More line:\n${text.slice(0, 400)}`);
  return m[1] === "true";
}

/**
 * Call the tool, then follow Next Cursor until Has More is false. Returns
 * every URI shown, in order, counting a URI once per response it appears in.
 */
async function walk(client: Client, name: string, args: Record<string, unknown>, maxCalls = 50) {
  const seen: string[] = [];
  const responses: string[] = [];
  let cursor: string | undefined;
  for (let call = 0; call < maxCalls; call++) {
    const result = await client.callTool({ name, arguments: cursor ? { ...args, cursor } : args });
    const text = textOf(result);
    responses.push(text);
    seen.push(...new Set(text.match(URI_RE) ?? []));
    const next = nextCursorOf(text);
    assert.equal(hasMoreOf(text), Boolean(next), "Has More must agree with Next Cursor");
    if (!next) return { seen, responses };
    assert.notEqual(next, cursor, "cursor must advance");
    cursor = next;
  }
  throw new Error(`${name} did not finish within ${maxCalls} calls`);
}

function assertEachOnce(seen: string[], expected: string[], label: string) {
  const dupes = seen.filter((u, i) => seen.indexOf(u) !== i);
  assert.deepEqual(dupes, [], `${label}: posts shown more than once`);
  const missing = expected.filter(u => !seen.includes(u));
  assert.deepEqual(missing.slice(0, 10), [], `${label}: ${missing.length} posts never shown`);
  const extra = seen.filter(u => !expected.includes(u));
  assert.deepEqual(extra, [], `${label}: unexpected posts shown`);
}

// ---------------------------------------------------------------------------
// Bug 1: paging

async function testCountModeWalkSeesEveryPost() {
  const items = makeItems(250);
  const expected = items.map(i => i.post.uri);
  for (const tool of POST_TOOLS) {
    for (const [count, maxPages] of [[20, 1], [150, 5], [250, 2], [500, 5]] as const) {
      const limits: number[] = [];
      const { client, close } = await harness(() => makeAgentFor(tool, makePager(items, limits)));
      try {
        const { seen } = await walk(client, tool, { ...toolTarget(tool), count, type: "posts", maxPages });
        assertEachOnce(seen, expected, `${tool} count=${count} maxPages=${maxPages}`);
        assert.ok(limits.every(l => l <= Math.min(100, count)),
          `${tool}: page limit must be min(100, remaining); got ${limits.join(",")}`);
      } finally {
        await close();
      }
    }
  }
}

async function testCountModeRequestsOnlyWhatRemains() {
  const items = makeItems(400);
  const limits: number[] = [];
  const { client, close } = await harness(() => makeAgentFor("get-timeline-posts", makePager(items, limits)));
  try {
    const text = textOf(await client.callTool({
      name: "get-timeline-posts", arguments: { count: 150, type: "posts", maxPages: 5 },
    }));
    assert.deepEqual(limits, [100, 50]);
    assert.equal(nextCursorOf(text), "150");
    assert.equal(new Set(text.match(URI_RE)).size, 150);
  } finally {
    await close();
  }
}

async function testFractionalCountNeverAsksForZero() {
  // 20 posts in, half a post is still wanted: the client would send limit=0,
  // which the API rejects.
  for (const tool of POST_TOOLS) {
    const limits: number[] = [];
    const agent = makeAgentFor(tool, makePager(makeItems(60), limits));
    const { client, close } = await harness(() => agent);
    try {
      const text = textOf(await client.callTool({
        name: tool,
        arguments: { ...toolTarget(tool), count: 20.5, type: "posts" },
      }));
      assert.doesNotMatch(text, /failed to load/, `${tool}: no page should fail`);
      assert.deepEqual(limits, [21], `${tool}: a fractional count rounds up`);
    } finally {
      await close();
    }
  }
}

async function testServerFilterShortPages() {
  // posts_no_replies is applied by the server: pages come back short, but
  // the cursor advances past the replies it dropped.
  const items = makeItems(330).map((item, i) => {
    if (i % 3 === 1) {
      item.post.record.reply = {
        root: { uri: postUri(0), cid: "cid0" },
        parent: { uri: postUri(i - 1), cid: `cid${i - 1}` },
      };
    }
    return item;
  });
  const expected = items.filter((_, i) => i % 3 !== 1).map(i => i.post.uri);
  for (const [count, maxPages] of [[20, 1], [50, 3], [200, 1]] as const) {
    const limits: number[] = [];
    const pager = makePager(items, limits, { keep: item => !item.post.record.reply });
    const { client, close } = await harness(() => makeAgentFor("get-user-posts", pager));
    try {
      const { seen } = await walk(client, "get-user-posts",
        { user: "author.test", count, type: "posts", maxPages, filter: "posts_no_replies" });
      assertEachOnce(seen, expected, `filtered count=${count} maxPages=${maxPages}`);
    } finally {
      await close();
    }
  }
}

async function testServerReturnsMoreThanAsked() {
  const items = makeItems(230);
  const expected = items.map(i => i.post.uri);
  const limits: number[] = [];
  const { client, close } = await harness(() =>
    makeAgentFor("get-feed-posts", makePager(items, limits, { overReturn: 7 })));
  try {
    const { seen } = await walk(client, "get-feed-posts",
      { ...toolTarget("get-feed-posts"), count: 20, type: "posts", maxPages: 1 });
    assertEachOnce(seen, expected, "over-returning server");
  } finally {
    await close();
  }
}

async function testEmptyPageWithCursorKeepsCursor() {
  // A page the server filtered down to nothing still carries a cursor; the
  // response must hand it back instead of saying the feed is empty.
  const items = makeItems(120);
  const keep = (_: FeedItem, i: number) => i < 20 || i >= 60;
  const expected = items.filter((it, i) => keep(it, i)).map(i => i.post.uri);
  const limits: number[] = [];
  const { client, close } = await harness(() =>
    makeAgentFor("get-feed-posts", makePager(items, limits, { keep })));
  try {
    const { seen, responses } = await walk(client, "get-feed-posts",
      { ...toolTarget("get-feed-posts"), count: 20, type: "posts", maxPages: 1 });
    assertEachOnce(seen, expected, "empty page with cursor");
    assert.ok(responses.some(r => (r.match(URI_RE) ?? []).length === 0),
      "fixture should produce at least one empty page");
  } finally {
    await close();
  }
}

async function testMissingCursorEndsWalk() {
  const items = makeItems(30);
  const limits: number[] = [];
  const { client, close } = await harness(() => makeAgentFor("get-list-posts", makePager(items, limits)));
  try {
    const text = textOf(await client.callTool({
      name: "get-list-posts", arguments: { ...toolTarget("get-list-posts"), count: 100, type: "posts", maxPages: 5 },
    }));
    assert.equal(limits.length, 1, "no request after a page without a cursor");
    assert.equal(nextCursorOf(text), undefined);
    assert.equal(hasMoreOf(text), false);
  } finally {
    await close();
  }
}

const STOP_TEXT = /last page fetched had no posts from the last 24 hours/;

async function testHoursModeStopsOnOldPageKeepsCursor() {
  // One post every 10 minutes; 24 hours covers posts 0..143. Page 3
  // (posts 200..299) is entirely older than the window, so auto-fetching
  // stops there, but the API's cursor is handed back, not dropped.
  const items = makeItems(450, 10 * MINUTE);
  const expected = items.slice(0, 144).map(i => i.post.uri);
  for (const tool of POST_TOOLS) {
    const limits: number[] = [];
    const { client, close } = await harness(() => makeAgentFor(tool, makePager(items, limits)));
    try {
      const text = textOf(await client.callTool({
        name: tool, arguments: { ...toolTarget(tool), count: 24, type: "hours", maxPages: 5 },
      }));
      assert.deepEqual(limits, [100, 100, 100], `${tool}: stops after the all-old page`);
      assert.deepEqual([...new Set(text.match(URI_RE))], expected, `${tool}: shows the window`);
      assert.equal(nextCursorOf(text), "300", `${tool}: keeps the API cursor`);
      assert.equal(hasMoreOf(text), true);
      assert.match(text, STOP_TEXT);
      assert.doesNotMatch(text, /are available/, "no 'more available' line after the stop");
      assert.doesNotMatch(text, /no more posts/i);
    } finally {
      await close();
    }
  }
}

async function testHoursModeWalkSeesWindowOnce() {
  const items = makeItems(450, 10 * MINUTE);
  const expected = items.slice(0, 144).map(i => i.post.uri);
  for (const tool of POST_TOOLS) {
    for (const maxPages of [1, 5]) {
      const limits: number[] = [];
      const { client, close } = await harness(() => makeAgentFor(tool, makePager(items, limits)));
      try {
        const { seen } = await walk(client, tool, { ...toolTarget(tool), count: 24, type: "hours", maxPages });
        assertEachOnce(seen, expected, `${tool} hours maxPages=${maxPages}`);
        assert.ok(limits.every(l => l === 100), `hours mode pages of 100; got ${limits.join(",")}`);
      } finally {
        await close();
      }
    }
  }
}

async function testHoursModeBackdatedLastItem() {
  // 99 recent posts, then one backdated 72 hours at the end of page 1,
  // then 50 more recent posts on page 2. One old item is not proof that
  // the window is over.
  const items = makeItems(150, MINUTE);
  items[99] = makePost(99, new Date(NOW - 72 * HOUR).toISOString());
  const expected = items.filter((_, i) => i !== 99).map(i => i.post.uri);
  for (const maxPages of [1, 5]) {
    const limits: number[] = [];
    const { client, close } = await harness(() => makeAgentFor("get-timeline-posts", makePager(items, limits)));
    try {
      const { seen, responses } = await walk(client, "get-timeline-posts", { count: 24, type: "hours", maxPages });
      assertEachOnce(seen, expected, `backdated last item maxPages=${maxPages}`);
      assert.ok(responses.every(r => !STOP_TEXT.test(r)), "a mixed page does not stop paging");
    } finally {
      await close();
    }
  }
}

async function testHoursModeNonChronologicalFeed() {
  // A custom feed mixes old and new posts; page 2 happens to be all old.
  const recent = (i: number) => new Date(NOW - ((i * 7919) % 600) * MINUTE).toISOString();
  const old = (i: number) => new Date(NOW - (72 + (i % 50)) * HOUR).toISOString();
  const items = Array.from({ length: 330 }, (_, i) =>
    makePost(i, (i >= 100 && i < 200) || i % 3 === 0 ? old(i) : recent(i)));
  const inWindow = items.filter((_, i) => !((i >= 100 && i < 200) || i % 3 === 0)).map(i => i.post.uri);

  const limits: number[] = [];
  const { client, close } = await harness(() => makeAgentFor("get-feed-posts", makePager(items, limits)));
  try {
    const text = textOf(await client.callTool({
      name: "get-feed-posts", arguments: { ...toolTarget("get-feed-posts"), count: 24, type: "hours", maxPages: 5 },
    }));
    assert.deepEqual(limits, [100, 100], "stops after the all-old page 2");
    assert.equal(nextCursorOf(text), "200", "and keeps the cursor past it");
    assert.match(text, STOP_TEXT);

    const { seen } = await walk(client, "get-feed-posts",
      { ...toolTarget("get-feed-posts"), count: 24, type: "hours", maxPages: 5 });
    assertEachOnce(seen, inWindow, "non-chronological feed walk");
  } finally {
    await close();
  }
}

async function testHoursModeUnknownTimesAndEmptyPagesAreNotProof() {
  // Page 2 has no readable times, page 3 is empty (server-filtered), page 4
  // has recent posts again: none of the first three is proof of the end.
  const items = makeItems(400, MINUTE);
  for (let i = 100; i < 200; i++) delete items[i].post.record.createdAt;
  const keep = (_: FeedItem, i: number) => i < 200 || i >= 300;
  const limits: number[] = [];
  const { client, close } = await harness(() =>
    makeAgentFor("get-timeline-posts", makePager(items, limits, { keep })));
  try {
    const text = textOf(await client.callTool({
      name: "get-timeline-posts", arguments: { count: 24, type: "hours", maxPages: 5 },
    }));
    assert.deepEqual(limits, [100, 100, 100, 100]);
    assert.ok(text.includes(postUri(399)), "page 4 was fetched and shown");
    assert.doesNotMatch(text, STOP_TEXT);
  } finally {
    await close();
  }
}

async function testHoursModeTotalCapResumes() {
  // 1000 posts a minute apart all fall inside 48 hours; the 500-post cap
  // must stop on a page boundary and hand back a cursor that resumes there.
  const items = makeItems(1000, MINUTE);
  const expected = items.map(i => i.post.uri);
  const limits: number[] = [];
  const { client, close } = await harness(() => makeAgentFor("get-timeline-posts", makePager(items, limits)));
  try {
    const { seen, responses } = await walk(client, "get-timeline-posts", { count: 48, type: "hours", maxPages: 20 });
    assertEachOnce(seen, expected, "hours mode total cap");
    assert.equal(nextCursorOf(responses[0]), "500");
  } finally {
    await close();
  }
}

async function testHoursModeRecentRepostOfOldPost() {
  // A repost made now of a post written years ago sits at the end of the
  // first page. Its age is the repost time, so it is shown and the window
  // does not end there.
  const items = makeItems(150, 10 * MINUTE);
  const old = makePost(99, "2020-01-01T00:00:00.000Z");
  old.reason = {
    $type: "app.bsky.feed.defs#reasonRepost",
    by: { did: "did:plc:friend", handle: "friend.test" },
    indexedAt: items[99].post.record.createdAt,
  };
  items[99] = old;
  const expected = items.slice(0, 144).map(i => i.post.uri);
  const limits: number[] = [];
  const { client, close } = await harness(() => makeAgentFor("get-timeline-posts", makePager(items, limits)));
  try {
    const { seen } = await walk(client, "get-timeline-posts", { count: 24, type: "hours", maxPages: 1 });
    assertEachOnce(seen, expected, "repost at page end");
  } finally {
    await close();
  }
}

async function testNotificationsWalk() {
  const notifs = Array.from({ length: 230 }, (_, i) => ({
    uri: postUri(i), cid: `cid${i}`, reason: "like", isRead: false,
    indexedAt: new Date(NOW - i * MINUTE).toISOString(),
    author: { did: `did:plc:u${i}`, handle: `u${i}.test` }, record: {},
  }));
  for (const overReturn of [0, 5]) {
    const limits: number[] = [];
    const pager = makePager(notifs as any, limits, { overReturn });
    const listNotifications = async (args: any) => {
      const r = await pager(args);
      return { success: true, data: { notifications: r.data.feed, cursor: r.data.cursor } };
    };
    const agent = { app: { bsky: { notification: { listNotifications } } } } as unknown as Agent;
    const { client, close } = await harness(() => agent);
    try {
      const { seen } = await walk(client, "get-notifications", { limit: 20, maxPages: 1 });
      assertEachOnce(seen, notifs.map(n => n.uri), `notifications overReturn=${overReturn}`);
    } finally {
      await close();
    }
  }
}

async function testFollowersEmptyPageKeepsCursor() {
  const limits: number[] = [];
  const subject = { did: AUTHOR_DID, handle: "author.test" };
  const agent = {
    getProfile: async () => ({ success: true, data: { did: AUTHOR_DID, handle: "author.test" } }),
    app: { bsky: { graph: { getFollowers: async ({ limit, cursor }: any) => {
      limits.push(limit);
      return cursor
        ? { success: true, data: { subject, followers: [{ did: "did:plc:f1", handle: "f1.test" }], cursor: undefined } }
        : { success: true, data: { subject, followers: [], cursor: "c1" } };
    } } } },
  } as unknown as Agent;
  const { client, close } = await harness(() => agent);
  try {
    const text = textOf(await client.callTool({
      name: "get-followers", arguments: { user: "author.test", maxPages: 1 },
    }));
    assert.equal(nextCursorOf(text), "c1", "empty page must still report its cursor");
    assert.equal(hasMoreOf(text), true);
  } finally {
    await close();
  }
}

// ---------------------------------------------------------------------------
// Page failures and empty-result wording, across every paginated tool.
//
// The real client (@atproto/xrpc) never returns success: false: it throws
// an XRPCError for any HTTP error or invalid response, and wraps network
// errors the same way. The fakes below throw accordingly.

type PageParams = { limit?: number; cursor?: string };
type ListPager = (params: PageParams) => Promise<{ success: true; data: any }>;

interface ListCase {
  name: string;
  args: Record<string, unknown>;
  /** Builds item i of this tool's list, and the URI-like marker shown for it. */
  item: (i: number) => any;
  marker: (i: number) => string;
  key: string;
  /** Other fields the lexicon requires in this endpoint's output. */
  extra?: Record<string, unknown>;
  agent: (page: ListPager) => any;
  absolute: RegExp;
}

const profileOk = async () => ({ success: true, data: { did: AUTHOR_DID, handle: "author.test" } });

const LIST_CASES: ListCase[] = [
  ...POST_TOOLS.map((tool): ListCase => ({
    name: tool,
    args: { ...toolTarget(tool), count: 150, type: "posts", maxPages: 5 },
    item: i => makePost(i, new Date(NOW - i * MINUTE).toISOString()),
    marker: postUri,
    key: "feed",
    agent: page => makeAgentFor(tool, page as any),
    absolute: {
      "get-timeline-posts": /No timeline posts found\./,
      "get-feed-posts": /No posts found in the feed/,
      "get-list-posts": /No posts found from the list/,
      "get-user-posts": /No posts found from @/,
    }[tool],
  })),
  {
    name: "get-notifications", args: { limit: 150, maxPages: 5 },
    item: i => ({ uri: postUri(i), cid: `c${i}`, reason: "like", isRead: false, indexedAt: new Date(NOW).toISOString(),
      author: { did: `did:plc:u${i}`, handle: `u${i}.test` }, record: {} }),
    marker: postUri, key: "notifications",
    agent: page => ({ app: { bsky: { notification: { listNotifications: page } } } }),
    absolute: /No notifications found/,
  },
  {
    name: "get-liked-posts", args: { limit: 100, maxPages: 5 },
    item: i => makePost(i, new Date(NOW - i * MINUTE).toISOString()),
    marker: postUri, key: "feed",
    agent: page => ({ did: "did:plc:me", app: { bsky: { feed: { getActorLikes: page } } } }),
    absolute: /You haven't liked any posts/,
  },
  {
    name: "get-follows", args: { user: "author.test", limit: 150, maxPages: 5 },
    item: i => ({ did: `did:plc:f${i}x`, handle: `f${i}.test` }),
    marker: i => `did:plc:f${i}x`, key: "follows", extra: { subject: { did: AUTHOR_DID, handle: "author.test" } },
    agent: page => ({ did: "did:plc:me", getProfile: profileOk, app: { bsky: { graph: { getFollows: page } } } }),
    absolute: /doesn't follow anyone/,
  },
  {
    name: "get-follows (self, PDS records)", args: { user: "author.test", limit: 150, maxPages: 5 },
    item: i => ({ uri: `at://${AUTHOR_DID}/app.bsky.graph.follow/r${i}x`, cid: `c${i}`, value: { subject: `did:plc:f${i}x` } }),
    marker: i => `did:plc:f${i}x`, key: "records",
    agent: page => ({
      did: AUTHOR_DID, getProfile: profileOk,
      com: { atproto: { repo: { listRecords: page } } },
      app: { bsky: { actor: { getProfiles: async () => ({ success: true, data: { profiles: [] } }) } } },
    }),
    absolute: /doesn't follow anyone/,
  },
  {
    name: "get-followers", args: { user: "author.test", limit: 150, maxPages: 5 },
    item: i => ({ did: `did:plc:f${i}x`, handle: `f${i}.test` }),
    marker: i => `did:plc:f${i}x`, key: "followers", extra: { subject: { did: AUTHOR_DID, handle: "author.test" } },
    agent: page => ({ getProfile: profileOk, app: { bsky: { graph: { getFollowers: page } } } }),
    absolute: /doesn't have any followers/,
  },
];

const POST_LIKES_CASE: ListCase = {
  name: "get-post-likes", args: { uri: postUri(1), limit: 100 },
  item: i => ({ actor: { did: `did:plc:f${i}x`, handle: `f${i}.test` }, createdAt: new Date(NOW).toISOString(), indexedAt: new Date(NOW).toISOString() }),
  marker: i => `did:plc:f${i}x`, key: "likes", extra: { uri: postUri(1) },
  agent: page => ({ app: { bsky: { feed: {
    getPostThread: async () => ({ success: true, data: { thread: {
      $type: "app.bsky.feed.defs#threadViewPost", post: makePost(1, new Date(NOW).toISOString()).post,
    } } }),
    getLikes: page,
  } } } }),
  absolute: /No likes found/,
};

const PARTIAL = /on (the pages fetched|this page)/;

/** A list endpoint over `items`; call n (0-based) throws failures[n] if set. */
function listPager(c: ListCase, items: any[], failures: Record<number, Error> = {}): ListPager {
  const pager = makePager(items, []);
  let call = 0;
  return async (params: PageParams) => {
    const n = call++;
    if (failures[n]) throw failures[n];
    // Pages of at most 60, so every tool asks for a second page.
    const r = await pager({ ...params, limit: Math.min(params.limit ?? 50, 60) });
    return { success: true, data: { ...c.extra, [c.key]: r.data.feed, cursor: r.data.cursor } };
  };
}

const rateLimited = () => new XRPCError(429, "RateLimitExceeded", "Rate Limit Exceeded");
// The client wraps network errors the same way: XRPCError with status 1
// (Unknown), which is not an HTTP status.
const networkDown = () => XRPCError.from(new TypeError("fetch failed: connection reset"));

async function testFirstPageThrowIsAnError() {
  for (const c of LIST_CASES) {
    for (const [err, message] of [[rateLimited(), /Rate Limit Exceeded \(HTTP 429\)/], [networkDown(), /connection reset(?! \(HTTP)/]] as const) {
      const items = Array.from({ length: 50 }, (_, i) => c.item(i));
      const { client, close } = await harness(() => c.agent(listPager(c, items, { 0: err })) as Agent);
      try {
        const result: any = await client.callTool({ name: c.name.split(" ")[0], arguments: c.args });
        assert.equal(result.isError, true, `${c.name}: failed first page must be an error`);
        assert.match(result.content[0].text, message, `${c.name}: error carries the cause`);
      } finally {
        await close();
      }
    }
  }
}

async function testLaterPageThrowKeepsWhatWasFetched() {
  for (const c of LIST_CASES) {
    for (const [err, message, status] of [[rateLimited(), /Rate Limit Exceeded/, true], [networkDown(), /connection reset/, false]] as const) {
      const items = Array.from({ length: 300 }, (_, i) => c.item(i));
      const { client, close } = await harness(() => c.agent(listPager(c, items, { 1: err })) as Agent);
      try {
        const text = textOf(await client.callTool({ name: c.name.split(" ")[0], arguments: c.args }));
        assert.ok(text.includes(c.marker(0)) && text.includes(c.marker(59)), `${c.name}: shows page 1`);
        assert.ok(!text.includes(c.marker(60)), `${c.name}: nothing from the failed page`);
        assert.equal(nextCursorOf(text), "60", `${c.name}: cursor retries the failed page`);
        assert.match(text, /page failed to load/i, `${c.name}: says a page failed`);
        assert.match(text, message, `${c.name}: note carries the cause`);
        if (status) {
          assert.match(text, /\(HTTP 429\)/, `${c.name}: note carries the HTTP status`);
        } else {
          assert.doesNotMatch(text, /\(HTTP /, `${c.name}: a network error has no HTTP status`);
        }
      } finally {
        await close();
      }
    }
  }
}

async function testEmptyResultWording() {
  for (const c of [...LIST_CASES, POST_LIKES_CASE]) {
    const tool = c.name.split(" ")[0];
    const items = Array.from({ length: 10 }, (_, i) => c.item(i));
    // [label, items, start cursor, server-side keep, failures, absolute?]
    const scenarios: Array<[string, any[], string | undefined, PagerOptions["keep"], Record<number, Error>, boolean]> = [
      ["whole list empty", [], undefined, undefined, {}, true],
      ["empty page, cursor left", items, undefined, () => false, {}, false],
      ["started from a cursor", [], "5", undefined, {}, false],
    ];
    if (c !== POST_LIKES_CASE) {
      scenarios.push(["empty page, then a failed page", items, undefined, () => false, { 1: rateLimited() }, false]);
    }
    for (const [label, list, start, keep, failures, absolute] of scenarios) {
      const pager = makePager(list, [], { keep, overReturn: 0 });
      // Empty page with a cursor: page size 5 out of 10 filtered items.
      let call = 0;
      const page: ListPager = async params => {
        const n = call++;
        if (failures[n]) throw failures[n];
        const r = await pager({ ...params, limit: Math.min(params.limit ?? 50, 5) });
        return { success: true, data: { ...c.extra, [c.key]: r.data.feed, cursor: r.data.cursor } };
      };
      const args = { ...c.args, ...(c.args.maxPages ? { maxPages: failures[1] ? 2 : 1 } : {}), ...(start ? { cursor: start } : {}) };
      const { client, close } = await harness(() => c.agent(page) as Agent);
      try {
        const text = textOf(await client.callTool({ name: tool, arguments: args }));
        if (absolute) {
          assert.match(text, c.absolute, `${c.name} / ${label}: absolute claim`);
          assert.equal(hasMoreOf(text), false);
        } else {
          assert.doesNotMatch(text, c.absolute, `${c.name} / ${label}: no absolute claim`);
          assert.match(text, PARTIAL, `${c.name} / ${label}: says only this page/these pages`);
        }
      } finally {
        await close();
      }
    }
  }
}

async function testHoursModeEmptyWording() {
  // All fetched posts are older than the window.
  const old = (n: number) => Array.from({ length: n }, (_, i) =>
    makePost(i, new Date(NOW - 72 * HOUR - i * MINUTE).toISOString()));
  for (const tool of POST_TOOLS) {
    // 20 posts, no cursor: the whole list was read.
    let h = await harness(() => makeAgentFor(tool, makePager(old(20), [])));
    try {
      const text = textOf(await h.client.callTool({
        name: tool, arguments: { ...toolTarget(tool), count: 24, type: "hours", maxPages: 5 },
      }));
      assert.match(text, /from the last 24 hours\./, `${tool}: says no posts from the last 24 hours`);
      assert.doesNotMatch(text, /No .*posts found/, `${tool}: no unqualified 'no posts' in hours mode`);
      assert.doesNotMatch(text, /on the pages fetched/, `${tool}: whole list read`);
      assert.doesNotMatch(text, /later pages/, `${tool}: no later pages without a cursor`);
    } finally {
      await h.close();
    }

    // 450 posts: stops after page 1 with a cursor left.
    h = await harness(() => makeAgentFor(tool, makePager(old(450), [])));
    try {
      const text = textOf(await h.client.callTool({
        name: tool, arguments: { ...toolTarget(tool), count: 24, type: "hours", maxPages: 5 },
      }));
      assert.match(text, /from the last 24 hours on the pages fetched\./, `${tool}: qualified`);
      assert.match(text, /later pages/, `${tool}: cursor left, later pages mentioned`);
      assert.equal(nextCursorOf(text), "100");
    } finally {
      await h.close();
    }
  }
}

async function testHoursModeShowsPostsWithUnknownTime() {
  const items = makeItems(30, MINUTE);
  delete items[10].post.record.createdAt;
  items[20].post.record.createdAt = "not a date";
  const { client, close } = await harness(() => makeAgentFor("get-timeline-posts", makePager(items, [])));
  try {
    const text = textOf(await client.callTool({
      name: "get-timeline-posts", arguments: { count: 24, type: "hours", maxPages: 5 },
    }));
    assert.ok(text.includes(postUri(10)), "post with no createdAt is shown");
    assert.ok(text.includes(postUri(20)), "post with an unreadable createdAt is shown");
  } finally {
    await close();
  }
}

// ---------------------------------------------------------------------------
// Bug 2: get-trends

function trendsAgent(data: any): Agent {
  return { api: { app: { bsky: { unspecced: {
    getTrendingTopics: async () => ({ success: true, data }),
  } } } } } as unknown as Agent;
}

async function testTrendsCurrentShape() {
  const { client, close } = await harness(() => trendsAgent({
    topics: [
      { topic: "raw-topic", displayName: "Nice Topic", description: "What it is about", link: "/profile/trending.bsky.app/feed/1" },
      { topic: "bare", link: "/profile/trending.bsky.app/feed/2" },
    ],
    suggested: [],
  }));
  try {
    const text = textOf(await client.callTool({ name: "get-trends", arguments: {} }));
    assert.doesNotMatch(text, /undefined|Invalid Date|NaN/);
    assert.doesNotMatch(text, /Post Count|Started Trending/);
    assert.match(text, /Nice Topic/);
    assert.doesNotMatch(text, /raw-topic/, "displayName is preferred over topic");
    assert.match(text, /What it is about/);
    assert.match(text, /bare/);
    assert.match(text, /https:\/\/bsky\.app\/profile\/trending\.bsky\.app\/feed\/1/);
  } finally {
    await close();
  }
}

async function testTrendsLegacyFieldsStillShown() {
  const { client, close } = await harness(() => trendsAgent({
    topics: [
      { topic: "t", postCount: 42, startTime: "2026-12-17T10:00:00.000Z", link: "/x" },
      { topic: "u", postCount: 3, startTime: "not a date", link: "/y" },
    ],
    suggested: [],
  }));
  try {
    const text = textOf(await client.callTool({ name: "get-trends", arguments: {} }));
    assert.match(text, /Post Count: 42/);
    assert.equal((text.match(/Started Trending/g) ?? []).length, 1, "invalid startTime is omitted");
    assert.doesNotMatch(text, /Invalid Date/);
  } finally {
    await close();
  }
}

async function testTrendsEmptyTrendingShowsSuggested() {
  for (const includeSuggested of [true, false]) {
    const { client, close } = await harness(() => trendsAgent({
      topics: [],
      suggested: [{ topic: "s", displayName: "Suggested One", link: "/s" }],
    }));
    try {
      const text = textOf(await client.callTool({ name: "get-trends", arguments: { includeSuggested } }));
      assert.match(text, /Suggested One/, `includeSuggested=${includeSuggested}`);
    } finally {
      await close();
    }
  }
}

// ---------------------------------------------------------------------------
// Bug 3: non-plc DIDs

async function testParsePostUri() {
  assert.deepEqual(parsePostUri("at://did:plc:abc/app.bsky.feed.post/3kxyz"), { did: "did:plc:abc", rkey: "3kxyz" });
  assert.deepEqual(parsePostUri("at://did:web:example.com/app.bsky.feed.post/3kxyz"), { did: "did:web:example.com", rkey: "3kxyz" });
  for (const bad of [
    "at://alice.test/app.bsky.feed.post/3k",
    "at://did:plc:abc/app.bsky.feed.like/3k",
    "at://did:plc:abc/app.bsky.feed.post/",
    "at://did:plc:abc/app.bsky.feed.post/3k/extra",
    "https://bsky.app/profile/alice.test/post/3k",
    "at://did:plc:abc/app.bsky.feed.post/3k?x=1",
    "",
  ]) {
    assert.equal(parsePostUri(bad), null, bad);
  }
}

async function testPostThreadAcceptsDidWeb() {
  const requested: string[] = [];
  const agent = { app: { bsky: { feed: { getPostThread: async ({ uri }: any) => {
    requested.push(uri);
    return { success: true, data: { thread: {
      $type: "app.bsky.feed.defs#threadViewPost",
      post: {
        uri, cid: "c", indexedAt: new Date(NOW).toISOString(),
        author: { did: "did:web:example.com", handle: "example.com" },
        record: { text: "hello", createdAt: new Date(NOW).toISOString() },
      },
      replies: [],
    } } };
  } } } } } as unknown as Agent;
  const { client, close } = await harness(() => agent);
  try {
    const uri = "at://did:web:example.com/app.bsky.feed.post/3kabc";
    textOf(await client.callTool({ name: "get-post-thread", arguments: { uri } }));
    assert.deepEqual(requested, [uri]);

    const bad: any = await client.callTool({ name: "get-post-thread", arguments: { uri: "at://example.com/app.bsky.feed.post/3kabc" } });
    assert.equal(bad.isError, true);
    assert.equal(requested.length, 1, "invalid URI is rejected before any request");
  } finally {
    await close();
  }
}

async function testConvertUrlWithDid() {
  const resolved: string[] = [];
  const agent = { resolveHandle: async ({ handle }: any) => {
    resolved.push(handle);
    return { success: true, data: { did: "did:plc:resolved" } };
  } } as unknown as Agent;
  const { client, close } = await harness(() => agent);
  try {
    const web = textOf(await client.callTool({ name: "convert-url-to-uri",
      arguments: { url: "https://bsky.app/profile/did:web:example.com/post/3kabc" } }));
    assert.match(web, /at:\/\/did:web:example\.com\/app\.bsky\.feed\.post\/3kabc/);
    const plc = textOf(await client.callTool({ name: "convert-url-to-uri",
      arguments: { url: "https://bsky.app/profile/did:plc:abc123/post/3kdef" } }));
    assert.match(plc, /at:\/\/did:plc:abc123\/app\.bsky\.feed\.post\/3kdef/);
    assert.deepEqual(resolved, [], "a DID in the URL is used as-is, not resolved as a handle");

    const handle = textOf(await client.callTool({ name: "convert-url-to-uri",
      arguments: { url: "https://bsky.app/profile/alice.test/post/3kghi" } }));
    assert.match(handle, /at:\/\/did:plc:resolved\/app\.bsky\.feed\.post\/3kghi/);
    assert.deepEqual(resolved, ["alice.test"]);
  } finally {
    await close();
  }
}

// ---------------------------------------------------------------------------
// Bug 4: the timeline prompt names a real tool with valid arguments

async function testTimelinePromptMatchesToolSchema() {
  const items = makeItems(80);
  const limits: number[] = [];
  const { client, close } = await harness(() => makeAgentFor("get-timeline-posts", makePager(items, limits)), true);
  try {
    const prompt = await client.getPrompt({ name: "summarize-timeline", arguments: {} });
    const text = (prompt.messages[0].content as any).text as string;
    const m = /Use the "([^"]+)" tool with arguments (\{[^}]*\})/.exec(text);
    assert.ok(m, `prompt should name a tool and its JSON arguments:\n${text}`);
    const [, toolName, argsJson] = m;
    const args = JSON.parse(argsJson);

    const { tools } = await client.listTools();
    const tool = tools.find(t => t.name === toolName);
    assert.ok(tool, `prompt names "${toolName}", which is not a registered tool`);
    const props = tool.inputSchema.properties ?? {};
    for (const key of Object.keys(args)) {
      assert.ok(key in props, `prompt passes "${key}", which ${toolName} does not accept`);
    }
    for (const key of tool.inputSchema.required ?? []) {
      assert.ok(key in args, `prompt omits required argument "${key}" of ${toolName}`);
    }
    // The server's own validation is the final word on the values.
    textOf(await client.callTool({ name: toolName, arguments: args }));
  } finally {
    await close();
  }
}

async function main() {
  const cases: Array<[string, () => Promise<void>]> = [
    ["count mode: walking cursors shows every post once (all four tools)", testCountModeWalkSeesEveryPost],
    ["count mode: requests min(100, remaining) per page", testCountModeRequestsOnlyWhatRemains],
    ["count mode: a fractional count never asks for zero posts", testFractionalCountNeverAsksForZero],
    ["count mode: server-side filter with short pages", testServerFilterShortPages],
    ["count mode: server returning more than asked", testServerReturnsMoreThanAsked],
    ["empty page with a cursor hands the cursor back", testEmptyPageWithCursorKeepsCursor],
    ["missing cursor ends the walk", testMissingCursorEndsWalk],
    ["hours mode: stops after an all-old page, keeps the cursor (all four tools)", testHoursModeStopsOnOldPageKeepsCursor],
    ["hours mode: walking cursors shows the window once (all four tools)", testHoursModeWalkSeesWindowOnce],
    ["hours mode: one backdated last item does not stop paging", testHoursModeBackdatedLastItem],
    ["hours mode: non-chronological feed with old items scattered", testHoursModeNonChronologicalFeed],
    ["hours mode: unknown times and empty pages do not stop paging", testHoursModeUnknownTimesAndEmptyPagesAreNotProof],
    ["hours mode: 500-post cap resumes at the cursor", testHoursModeTotalCapResumes],
    ["hours mode: recent repost of an old post", testHoursModeRecentRepostOfOldPost],
    ["get-notifications: walk sees every notification once", testNotificationsWalk],
    ["paginated tools: a thrown first page is an error with its cause", testFirstPageThrowIsAnError],
    ["paginated tools: a thrown later page keeps what was fetched", testLaterPageThrowKeepsWhatWasFetched],
    ["paginated tools: absolute 'none' only for a whole, empty list", testEmptyResultWording],
    ["hours mode: posts with no readable time are shown", testHoursModeShowsPostsWithUnknownTime],
    ["hours mode: empty result says 'from the last N hours'", testHoursModeEmptyWording],
    ["get-followers: empty page keeps its cursor", testFollowersEmptyPageKeepsCursor],
    ["get-trends: current API shape prints no undefined fields", testTrendsCurrentShape],
    ["get-trends: legacy fields shown only when valid", testTrendsLegacyFieldsStillShown],
    ["get-trends: empty trending list still shows suggested", testTrendsEmptyTrendingShowsSuggested],
    ["parsePostUri accepts any DID method, strictly", testParsePostUri],
    ["get-post-thread accepts did:web authors", testPostThreadAcceptsDidWeb],
    ["convert-url-to-uri accepts DIDs in the URL", testConvertUrlWithDid],
    ["timeline prompt names a real tool with valid arguments", testTimelinePromptMatchesToolSchema],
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
