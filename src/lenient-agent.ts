/**
 * The Bluesky client checks every response against the lexicons it was
 * built with and throws "The server gave an invalid response and may be
 * out of date." when one item does not fit. For a feed that turns a single
 * odd post into a lost page of up to 100, and retrying cannot help because
 * the same page fails the same way.
 *
 * The response itself arrived intact and the error carries it, so for the
 * feed reads below it is handed back instead. Their renderer shows a
 * placeholder for an item it cannot read. Other methods stay strict: their
 * tools read item fields unguarded.
 */

interface CallableAgent {
  call: (...args: any[]) => Promise<any>;
}

/** Reads that return `{ feed, cursor? }` and are rendered by the feed renderer. */
const LENIENT_FEED_METHODS = new Set([
  "app.bsky.feed.getTimeline",
  "app.bsky.feed.getFeed",
  "app.bsky.feed.getListFeed",
  "app.bsky.feed.getAuthorFeed",
  "app.bsky.feed.getActorLikes",
]);

/** A feed page in outline: a plain object with a `feed` list and, if any, a string cursor. */
function isFeedPage(body: unknown): body is { feed: unknown[]; cursor?: string } {
  if (body === null || typeof body !== "object" || Object.getPrototypeOf(body) !== Object.prototype) {
    return false;
  }
  const { feed, cursor } = body as { feed?: unknown; cursor?: unknown };
  return Array.isArray(feed) && (cursor === undefined || typeof cursor === "string");
}

/** Duck-typed XRPCInvalidResponseError; @atproto/xrpc is not a declared dependency. */
function isInvalidResponseError(error: unknown): error is Error & { responseBody: unknown; validationError?: { message?: unknown } } {
  return error instanceof Error && "validationError" in error && "responseBody" in error;
}

/**
 * Make this one `agent` return feed pages its lexicon check rejects and log
 * what was rejected. Everything else still throws. Returns the same agent;
 * an agent derived from it later (`clone`, `withProxy`) is not covered.
 */
export function acceptUnvalidatedResponses<T extends CallableAgent>(agent: T): T {
  const call = agent.call.bind(agent);
  agent.call = async (...args: any[]) => {
    try {
      return await call(...args);
    } catch (error) {
      if (!isInvalidResponseError(error) || !LENIENT_FEED_METHODS.has(args[0]) || !isFeedPage(error.responseBody)) {
        throw error;
      }
      console.error(`Accepting a ${args[0]} response the client's lexicon check rejected: ${String(error.validationError?.message)}`);
      return { success: true, headers: {}, data: error.responseBody };
    }
  };
  return agent;
}
