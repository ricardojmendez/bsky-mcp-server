import assert from "node:assert/strict";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { AtpAgent } from "@atproto/api";
import { registerTools } from "../src/tools.js";
import { acceptUnvalidatedResponses } from "../src/lenient-agent.js";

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

function agentReturning(status: number, body: unknown, calls: string[] = []): AtpAgent {
  const fetch = async (input: any, init?: any) => {
    const req = new Request(input, init);
    calls.push(new URL(req.url).pathname);
    return new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    });
  };
  return new AtpAgent({ service: "https://pds.invalid", fetch: fetch as any });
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
  assert.equal(typeof value.headers, "object");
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

async function testNonObjectBodyStillThrows() {
  // A body that is not even an object gives the tools nothing to render.
  const agent = acceptUnvalidatedResponses(agentReturning(200, ["not", "an", "object"]));
  await assert.rejects(() => agent.getTimeline({ limit: 100 }), /invalid response/i);
}

async function testTimelineToolShowsEveryPostOnAnInvalidPage() {
  const agent = acceptUnvalidatedResponses(agentReturning(200, pageWithOneBadPost()));
  const server = new McpServer({ name: "test", version: "0.0.0" });
  registerTools(server, () => agent);
  const client = new Client({ name: "test-client", version: "0.0.0" });
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverT), client.connect(clientT)]);
  try {
    const { value: result } = await quietly(() => client.callTool({
      name: "get-timeline-posts",
      arguments: { count: 100, type: "posts", maxPages: 1 },
    }));
    const text = (result as any).content[0].text as string;
    assert.equal((result as any).isError, undefined, text);
    for (const i of [0, 1, 2]) {
      assert.ok(text.includes(`app.bsky.feed.post/p${i}`), `post ${i} is missing:\n${text}`);
    }
    assert.match(text, /Next Cursor: next-page/);
    assert.doesNotMatch(text, /failed to load/);
  } finally {
    await client.close();
    await server.close();
  }
}

async function main() {
  const cases: Array<[string, () => Promise<void>]> = [
    ["fixture: the plain client rejects the page", testFixtureIsRejectedByThePlainClient],
    ["a page the client finds invalid is returned whole", testInvalidPageIsReturnedWhole],
    ["calls through agent.app.* are covered", testNamespacedCallsAreCoveredToo],
    ["a valid page is untouched and not logged", testValidPageIsUntouched],
    ["HTTP errors still throw", testHttpErrorsStillThrow],
    ["a non-object body still throws", testNonObjectBodyStillThrows],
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
