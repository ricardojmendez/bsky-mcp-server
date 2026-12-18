import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { Agent, RichText } from "@atproto/api";
import {
  cleanHandle,
  formatSummaryText,
  getFeedNameFromId,
  validateUri,
  convertBskyUrlToAtUri,
  parsePostUri,
  extractFirstUrl,
  mcpErrorResponse,
  mcpSuccessResponse,
  McpErrorResponse,
  McpSuccessResponse,
} from './utils.js';
import { preprocessPosts, formatPostThread, Detail } from "./llm-preprocessor.js";
import { resourcesList } from './resources.js';
import { fetchLinkMetadata, uploadThumbnail } from './link-preview.js';

function formatPaginationInfo(requestedCursor: string | undefined, nextCursor: string | undefined): string {
  const hasMore = Boolean(nextCursor);
  return `Pagination:\nRequested Cursor: ${requestedCursor || 'none'}\nNext Cursor: ${nextCursor || 'none'}\nHas More: ${hasMore ? 'true' : 'false'}`;
}

const MAX_PAGE_LIMIT = 100; // XRPC list endpoints reject limit > 100
const MAX_TOTAL_POSTS = 500; // Safety limit on the posts one call shows

const detailParam = z.enum(["full", "compact"]).default("full").describe(
  "Output detail. 'full' (default) is the complete format. 'compact' shows the same posts in the same places with less markup, for reading many posts: " +
  "engagement as likes/reposts/replies/quotes attributes, no reply_to on a reply nested under its parent, no image or video URLs (alt text is kept), " +
  "no link-card descriptions, no indentation, and no bsky_url: a post's web link is https://bsky.app/profile/<author_handle>/post/<last segment of its uri>."
);

const minEngagementParam = z.number().int().min(0).optional().describe(
  "Optional. Show only posts whose likes + reposts + replies + quotes is at least this; a repost counts the reposted post's engagement, and an item with no readable counts is still shown. " +
  "Paging is unaffected: hidden posts are skipped, and Next Cursor continues after them. In posts mode count is the number of posts examined, so fewer may be shown."
);

/**
 * The client (@atproto/xrpc) throws on any failed request (an XRPCError
 * for HTTP errors, wrapping network errors too) and returns only
 * successes, so a failed page is a thrown fetch.
 */
type PageFetchResult<T> = { ok: true; data: T } | { ok: false; error: string };

function describeFetchError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  const status = (error as { status?: unknown })?.status;
  return typeof status === 'number' && status >= 100 ? `${message} (HTTP ${status})` : message;
}

/** Run one page fetch, catching only its failure, never later rendering. */
async function tryFetchPage<T>(fetch: () => Promise<{ data: T }>): Promise<PageFetchResult<T>> {
  try {
    return { ok: true, data: (await fetch()).data };
  } catch (error) {
    return { ok: false, error: describeFetchError(error) };
  }
}

function failedPageNote(error: string, what = "what was fetched"): string {
  return `A page failed to load (${error}); showing ${what} before it. The next cursor retries that page.`;
}

/**
 * An absolute "there are none" is only true when the whole list was read:
 * started from the beginning, no cursor left and no page failed.
 */
function sawWholeList(requestedCursor: string | undefined, nextCursor: string | undefined, failedError: string | undefined): boolean {
  return !requestedCursor && !nextCursor && failedError === undefined;
}

type FeedPageFetcher = (limit: number, cursor: string | undefined) =>
  Promise<{ data: { feed: any[]; cursor?: string } }>;

interface FeedPagesResult {
  /** The posts to show: those examined that passed the engagement filter. */
  posts: any[];
  /** Posts fetched that count towards the request (in hours mode: inside the window), before the engagement filter. */
  examined: number;
  /** The engagement threshold applied, if any. */
  minEngagement: number | undefined;
  /** The API's cursor after the last page shown; undefined when the API gave none. */
  nextCursor: string | undefined;
  /** Hours mode only: auto-fetching stopped at a page with nothing in the window. */
  stoppedOutsideWindow: boolean;
  /** Why a page failed to load after `pagesFetched` good ones; nextCursor retries it. */
  failedError: string | undefined;
  pagesFetched: number;
}

/**
 * When a feed item entered the feed. For a repost that is when it was
 * reposted, not when the original post was written.
 */
function feedItemTime(item: any): number | undefined {
  const reason = item?.reason;
  const stamp = reason?.$type === 'app.bsky.feed.defs#reasonRepost' && typeof reason.indexedAt === 'string'
    ? reason.indexedAt
    : item?.post?.record?.createdAt;
  if (typeof stamp !== 'string') return undefined;
  const time = new Date(stamp).getTime();
  return Number.isNaN(time) ? undefined : time;
}

/**
 * A feed item's engagement: likes + reposts + replies + quotes of its post
 * (for a repost, the reposted post), with a missing count as 0. Undefined
 * when there is nothing to judge: no post, or none of the counts at all.
 */
function engagementOf(item: any): number | undefined {
  const post = item?.post;
  if (!post || typeof post !== 'object') return undefined;
  const counts = [post.likeCount, post.repostCount, post.replyCount, post.quoteCount]
    .filter((count): count is number => typeof count === 'number' && Number.isFinite(count));
  if (counts.length === 0) return undefined;
  return counts.reduce((sum, count) => sum + count, 0);
}

/** Whether an item is shown under the threshold; unreadable items always are. */
function meetsEngagement(item: any, minEngagement: number | undefined): boolean {
  if (minEngagement === undefined) return true;
  const engagement = engagementOf(item);
  return engagement === undefined || engagement >= minEngagement;
}

/**
 * Fetch feed pages for the post tools so that following the returned cursor
 * never skips a post that was fetched but not shown. Every page fetched is
 * shown whole: count mode asks for at most the posts still wanted, and if
 * the server returns more anyway they are shown rather than dropped.
 *
 * Hours mode drops posts known to be older than the window on purpose; a
 * post with no readable time is shown. Feeds are not reliably chronological
 * (backdated posts, custom feeds), so one old post proves nothing:
 * auto-fetching stops only after a non-empty page whose every item has a
 * known time older than the window. Even then the API's cursor is
 * returned, since later pages may still hold newer posts.
 *
 * A page that fails to load ends the loop with the cursor that retries it.
 *
 * `minEngagement` hides posts after their page is fetched, so it changes
 * neither the pages fetched nor the cursor. The window and the stop above
 * are judged on every item fetched, and count mode counts posts examined.
 * The MAX_TOTAL_POSTS cap counts posts kept; maxPages still bounds fetches.
 */
async function fetchFeedPages(
  fetchPage: FeedPageFetcher,
  opts: { count: number; type: "posts" | "hours"; cursor: string | undefined; maxPages: number; minEngagement?: number },
): Promise<FeedPagesResult> {
  const useHoursLimit = opts.type === "hours";
  const cutoff = Date.now() - opts.count * 60 * 60 * 1000;
  const posts: any[] = [];
  let examined = 0;
  let nextCursor = opts.cursor;
  let pagesFetched = 0;
  let stoppedOutsideWindow = false;
  let failedError: string | undefined;

  while (pagesFetched < opts.maxPages && posts.length < MAX_TOTAL_POSTS) {
    const limit = useHoursLimit
      ? MAX_PAGE_LIMIT
      : Math.min(MAX_PAGE_LIMIT, Math.ceil(opts.count - examined));
    const page = await tryFetchPage(() => fetchPage(limit, nextCursor));
    if (!page.ok) {
      failedError = page.error;
      break; // nextCursor still resumes after the last page shown
    }

    const feed = page.data.feed;
    nextCursor = page.data.cursor;
    pagesFetched++;

    let counted = feed;
    if (useHoursLimit) {
      const times = feed.map(feedItemTime);
      counted = feed.filter((_, i) => times[i] === undefined || times[i]! >= cutoff);
      stoppedOutsideWindow = feed.length > 0 &&
        times.every(time => time !== undefined && time < cutoff);
    }
    examined += counted.length;
    posts.push(...counted.filter(item => meetsEngagement(item, opts.minEngagement)));
    if (stoppedOutsideWindow) break;

    if (!nextCursor) break;
    if (!useHoursLimit && examined >= opts.count) break;
  }

  return { posts, examined, minEngagement: opts.minEngagement, nextCursor, stoppedOutsideWindow, failedError, pagesFetched };
}

/** Shared response for the post tools that use fetchFeedPages. */
function feedPagesResponse(
  result: FeedPagesResult,
  requestedCursor: string | undefined,
  labels: {
    entity: string;
    more: string;
    /** Posts mode: the whole list was read and was empty. */
    empty: string;
    /** Posts mode: nothing on the pages fetched, but the list was not read whole. */
    emptyPartial: string;
    /** Hours mode: what had no posts, e.g. "timeline posts" or "posts by @x". */
    hoursNoun: string;
    hours?: number;
  },
  detail: Detail = "full",
): McpErrorResponse | McpSuccessResponse {
  if (result.failedError !== undefined && result.pagesFetched === 0) {
    return mcpErrorResponse(`Error fetching ${labels.entity} posts: ${result.failedError}`);
  }

  const paginationText = formatPaginationInfo(requestedCursor, result.nextCursor);
  const notes: string[] = [];
  if (result.failedError !== undefined) {
    notes.push(failedPageNote(result.failedError, "the posts fetched"));
  }
  if (result.stoppedOutsideWindow && labels.hours !== undefined) {
    // Without a cursor there are no later pages to talk about.
    if (result.nextCursor) {
      notes.push(`Stopped paging: the last page fetched had no posts from the last ${labels.hours} hours, and later pages are usually older still.`);
    }
  } else if (result.nextCursor && result.examined > 0) {
    notes.push(labels.more);
  }
  const notesText = notes.map(note => `\n\n${note}`).join("");
  const filtered = result.minEngagement !== undefined;

  if (result.posts.length === 0 && filtered && result.examined > 0) {
    return mcpSuccessResponse(`All ${result.examined} posts examined from the ${labels.entity} were below minEngagement=${result.minEngagement}.${notesText}\n\n${paginationText}`);
  }

  if (result.posts.length === 0) {
    const whole = sawWholeList(requestedCursor, result.nextCursor, result.failedError);
    const empty = labels.hours !== undefined
      ? `No ${labels.hoursNoun} from the last ${labels.hours} hours${whole ? "" : " on the pages fetched"}.`
      : whole ? labels.empty : labels.emptyPartial;
    return mcpSuccessResponse(`${empty}${notesText}\n\n${paginationText}`);
  }

  const countText = filtered
    ? `Showing ${result.posts.length} of ${result.examined} posts examined from the ${labels.entity}; ${result.examined - result.posts.length} below minEngagement=${result.minEngagement}.`
    : formatSummaryText(result.posts.length, labels.entity);
  const summaryText = `${countText}${notesText}\n\n${paginationText}`;
  return mcpSuccessResponse(`${summaryText}\n\n${preprocessPosts(result.posts, { detail })}`);
}

export type AgentProvider = () => Agent | null;

/**
 * Register all Bluesky MCP tools on the provided server.
 * `getAgent` returns the currently authenticated AtpAgent for this session,
 * or null if the caller is not authenticated. It is evaluated per tool call
 * so OAuth-backed sessions can rotate credentials between invocations.
 */
export function registerTools(server: McpServer, getAgent: AgentProvider): void {
  server.tool(
    'get-my-handle-and-did',
    'Return the handle and did of the currently authenticated user for this blusesky session. Useful for when someone asks information about themselves using "me" or "my" on bluesky.',
    {},
    async () => {
      const agent = getAgent();
      if (!agent) {
        return mcpErrorResponse("Not connected to Bluesky. Check your environment variables.");
      }
      if (!agent.did) {
        return mcpErrorResponse("Not authenticated.");
      }
      try {
        const profile = await agent.getProfile({ actor: agent.did });
        return mcpSuccessResponse(`Your handle is: ${profile.data.handle}\nYour did is: ${agent.did}`);
      } catch (error) {
        return mcpErrorResponse(`Error fetching profile: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  );


  server.tool(
    "get-timeline-posts",
    "Fetch your home timeline from Bluesky, which includes posts from all of the people you follow in reverse chronological order. Supports explicit cursor pagination and automatic multi-page fetching. To read a long stretch (such as a day) of a busy timeline, use detail 'compact' and minEngagement to keep each response small.",
    {
      count: z.number().min(1).max(500).describe("Number of posts to fetch or hours to look back. With minEngagement, posts mode counts posts examined, so fewer may be shown."),
      type: z.enum(["posts", "hours"]).describe("Whether count represents number of posts or hours to look back."),
      cursor: z.string().optional().describe("Optional pagination cursor to start from a specific page. For page N+1, pass the prior response's 'Next Cursor'."),
      maxPages: z.number().min(1).max(20).default(5).describe("Maximum number of pages to fetch in this call. Set to 1 for strict page-by-page traversal with cursor chaining."),
      detail: detailParam,
      minEngagement: minEngagementParam,
    },
    async ({ count, type, cursor: paginationCursor, maxPages, detail, minEngagement }) => {
      const agent = getAgent();
      try {
        if (!agent) {
          return mcpErrorResponse("Not connected to Bluesky. Check your environment variables.");
        }

        const result = await fetchFeedPages(
          (limit, cursor) => agent.getTimeline({ limit, cursor }),
          { count, type, cursor: paginationCursor, maxPages, minEngagement },
        );

        return feedPagesResponse(result, paginationCursor, {
          entity: "timeline",
          more: "More timeline posts are available.",
          empty: "No timeline posts found.",
          emptyPartial: "No timeline posts on the pages fetched.",
          hoursNoun: "timeline posts",
          hours: type === "hours" ? count : undefined,
        }, detail);

      } catch (error) {
        return mcpErrorResponse(`Error fetching timeline: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  );

  server.tool(
    "get-notifications",
    "Fetch your notifications from Bluesky, optionally filtered by type (reply, mention, like, repost, follow, quote). Supports explicit cursor pagination and automatic multi-page fetching.",
    {
      limit: z.number().min(1).max(500).default(50).describe("Number of notifications to fetch (1-500)."),
      reasons: z.array(z.enum([
        "like",
        "repost",
        "follow",
        "mention",
        "reply",
        "quote",
        "starterpack-joined"
      ])).optional().describe("Filter by notification types (e.g., ['reply', 'mention']). If not provided, returns all types."),
      cursor: z.string().optional().describe("Optional pagination cursor to start from a specific page. For page N+1, pass the prior response's 'Next Cursor'."),
      maxPages: z.number().min(1).max(20).default(5).describe("Maximum number of pages to fetch in this call. Set to 1 for strict page-by-page traversal with cursor chaining.")
    },
    async ({ limit, reasons, cursor: paginationCursor, maxPages }) => {
      const agent = getAgent();
      if (!agent) {
        return mcpErrorResponse("Not connected to Bluesky. Check your environment variables.");
      }

      try {
        const MAX_NOTIFICATIONS = 500; // Safety limit
        let allNotifications: any[] = [];
        let nextCursor: string | undefined = paginationCursor;
        let shouldContinueFetching = true;
        let pagesFetched = 0;
        let failedError: string | undefined;

        while (shouldContinueFetching && allNotifications.length < MAX_NOTIFICATIONS && pagesFetched < maxPages) {
          const batchLimit = Math.min(100, limit - allNotifications.length);

          const page = await tryFetchPage(() => agent.app.bsky.notification.listNotifications({
            limit: batchLimit,
            cursor: nextCursor,
            reasons: reasons
          }));

          if (!page.ok) {
            if (pagesFetched === 0) {
              return mcpErrorResponse(`Error fetching notifications: ${page.error}`);
            }
            failedError = page.error;
            break; // nextCursor still resumes after the last page shown
          }

          const { notifications, cursor } = page.data;
          allNotifications = allNotifications.concat(notifications);
          nextCursor = cursor;
          pagesFetched++;

          // Stop if we have enough or no more results
          shouldContinueFetching = allNotifications.length < limit && !!cursor;
        }

        // Show every notification fetched, even if the server returned more
        // than asked: dropping any would make the next cursor skip them.
        const finalNotifications = allNotifications;
        const paginationText = formatPaginationInfo(paginationCursor, nextCursor);
        const failedText = failedError !== undefined ? `\n\n${failedPageNote(failedError)}` : '';

        if (finalNotifications.length === 0) {
          const filterDesc = reasons ? ` with filter: ${reasons.join(', ')}` : '';
          const message = sawWholeList(paginationCursor, nextCursor, failedError)
            ? `No notifications found${filterDesc}.`
            : `No notifications${filterDesc} on the pages fetched.`;
          return mcpSuccessResponse(`${message}${failedText}\n\n${paginationText}`);
        }

        // Format notifications output
        let output = `Retrieved ${finalNotifications.length} notification(s).${nextCursor ? ' More notifications are available.' : ''}${failedText}\n\n${paginationText}\n\n`;

        for (const notif of finalNotifications) {
          const displayName = notif.author.displayName || notif.author.handle;
          output += `[${notif.reason.toUpperCase()}] ${displayName} (@${notif.author.handle})\n`;
          output += `  URI: ${notif.uri}\n`;
          output += `  Time: ${notif.indexedAt}\n`;
          output += `  Read: ${notif.isRead}\n`;
          if (notif.reasonSubject) {
            output += `  Subject: ${notif.reasonSubject}\n`;
          }
          output += `\n`;
        }

        return mcpSuccessResponse(output);
      } catch (error) {
        return mcpErrorResponse(`Error fetching notifications: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  );

  server.tool(
    "create-post",
    "Create a new post on Bluesky",
    {
      text: z.string().max(300).describe("The content of your post"),
      replyTo: z.string().optional().describe("Optional URI of post to reply to"),
      previewUrl: z.string().url().optional().describe("Optional URL to generate preview card for. If not provided, uses first URL detected in text."),
      embedPreview: z.boolean().optional().default(true).describe("Whether to fetch and attach a link preview card. Defaults to true."),
    },
    async ({ text, replyTo, previewUrl, embedPreview = true }) => {
      const agent = getAgent();
      if (!agent) {
        return mcpErrorResponse("Not connected to Bluesky. Check your environment variables.");
      }

      try {
        // Detect facets (mentions, links, hashtags) from the post text.
        const rt = new RichText({ text });
        await rt.detectFacets(agent);

        const record: any = {
          text: rt.text,
          createdAt: new Date().toISOString(),
        };

        if (rt.facets && rt.facets.length > 0) {
          record.facets = rt.facets;
        }

        let replyRef;
        if (replyTo) {
          // Handle reply format
          try {
            const parts = replyTo.split('/');
            const did = parts[2];
            const rkey = parts[parts.length - 1];
            const collection = parts[parts.length - 2] === 'app.bsky.feed.post' ? 'app.bsky.feed.post' : parts[parts.length - 2];

            // Resolve the CID of the post we're replying to
            const cidResponse = await agent.app.bsky.feed.getPostThread({ uri: replyTo });
            if (!cidResponse.success) {
              throw new Error('Could not get post information');
            }

            const threadPost = cidResponse.data.thread as any;
            const parentPost = threadPost.post;
            const parentCid = parentPost.cid;
            const parentRecord = parentPost.record;

            // Determine the root — if parent is a reply, use its root;
            // otherwise the parent IS the root. Setting both to the parent
            // when replying to a nested reply breaks thread rendering in
            // the Bluesky web UI.
            let rootUri: string;
            let rootCid: string;
            if (parentRecord.reply) {
              rootUri = parentRecord.reply.root.uri;
              rootCid = parentRecord.reply.root.cid;
            } else {
              rootUri = replyTo;
              rootCid = parentCid;
            }

            record.reply = {
              parent: { uri: replyTo, cid: parentCid },
              root: { uri: rootUri, cid: rootCid }
            };

          } catch (error) {
            return mcpErrorResponse(`Error parsing reply URI: ${error instanceof Error ? error.message : String(error)}`);
          }
        }

        // Generate link preview embed if enabled.
        if (embedPreview) {
          const urlToPreview = previewUrl || extractFirstUrl(text);
          if (urlToPreview) {
            const metadata = await fetchLinkMetadata(urlToPreview);
            if (metadata) {
              const externalEmbed: any = {
                $type: 'app.bsky.embed.external',
                external: {
                  uri: metadata.url,
                  title: metadata.title,
                  description: metadata.description,
                },
              };

              if (metadata.imageUrl) {
                const thumbBlob = await uploadThumbnail(agent, metadata.imageUrl);
                if (thumbBlob) {
                  externalEmbed.external.thumb = thumbBlob;
                }
              }

              record.embed = externalEmbed;
            }
          }
        }

        const response = await agent.post(record);

        return mcpSuccessResponse(`Post created successfully! URI: ${response.uri}`);
      } catch (error) {
        return mcpErrorResponse(`Error creating post: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  );

  server.tool(
    "get-profile",
    "Get a user's profile from Bluesky",
    {
      handle: z.string().describe("The handle of the user (e.g., alice.bsky.social)"),
    },
    async ({ handle }) => {
      const agent = getAgent();
      if (!agent) {
        return mcpErrorResponse("Not logged in. Please check your environment variables.");
      }

      try {
        const response = await agent.getProfile({ actor: cleanHandle(handle) });

        if (!response.success) {
          return mcpErrorResponse(`Failed to get profile for ${handle}.`);
        }

        const profile = response.data;

        let profileText = `Profile for ${profile.displayName || handle} (@${profile.handle})
DID: ${profile.did}
${profile.description ? `Bio: ${profile.description}` : ''}
Followers: ${profile.followersCount || 0}
Following: ${profile.followsCount || 0}
Posts: ${profile.postsCount || 0}
${profile.labels?.length ? `Labels: ${profile.labels.map((l: any) => l.val).join(', ')}` : ''}`;

        return mcpSuccessResponse(profileText);
      } catch (error) {
        return mcpErrorResponse(`Error fetching profile: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  );

  server.tool(
    "search-posts",
    "Search for posts on Bluesky. Note: Bluesky uses strict AND matching - all search terms must be present in a post for it to match. This differs from web search engines which use loose/fuzzy matching. Searching for 'a b c' requires ALL of a, b, AND c to appear in matching posts. Supported operators: from:handle, to:handle, mentions:handle, url:domain, lang:code (e.g., lang:en), has:images, has:video, has:link.",
    {
      query: z.string().describe("Search query. Uses strict AND matching - all terms must match. Supported operators: from:, to:, mentions:, url:, lang:, has:images, has:video, has:link"),
      limit: z.number().min(1).max(100).default(50).describe("Number of results to fetch (1-100)"),
      sort: z.enum(["top", "latest"]).default("top").describe("Sort order for search results - 'top' for most relevant or 'latest' for most recent"),
      detail: detailParam,
    },
    async ({ query, limit, sort, detail }) => {
      const agent = getAgent();
      if (!agent) {
        return mcpErrorResponse("Not logged in. Please check your environment variables.");
      }

      try {
        const response = await agent.app.bsky.feed.searchPosts({ q: query, limit, sort });

        if (!response.success) {
          return mcpErrorResponse("Failed to search posts.");
        }

        const { posts } = response.data;

        if (posts.length === 0) {
          return mcpSuccessResponse(`No results found for query: "${query}"`);
        }

        // Transform search posts to FeedViewPost format
        const feedViewPosts = posts.map(post => ({
          post: post,
          reply: undefined,
          reason: undefined
        }));

        // Format the search results using preprocessPosts
        const formattedPosts = preprocessPosts(feedViewPosts, { detail });

        // Add summary information
        const summaryText = formatSummaryText(posts.length, "search results");

        return mcpSuccessResponse(`${summaryText}\n\n${formattedPosts}`);
      } catch (error) {
        return mcpErrorResponse(`Error searching posts: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  );

  server.tool(
    "get-post-thread",
    "Get a full conversation thread for a specific post, showing replies and context",
    {
      uri: z.string().describe("AT URI of the post to fetch the thread for: at://<did>/app.bsky.feed.post/<rkey>, with any DID method (e.g., at://did:plc:abcdef/app.bsky.feed.post/123). Use convert-url-to-uri for a bsky.app URL."),
    },
    async ({ uri }) => {
      const agent = getAgent();
      if (!agent) {
        return mcpErrorResponse("Not logged in. Please check your environment variables.");
      }

      try {
        // Validate the URI format. Authors may use any DID method.
        if (!parsePostUri(uri)) {
          return mcpErrorResponse("Invalid post URI format. Expected format: at://<did>/app.bsky.feed.post/<rkey>, with any DID method (e.g., at://did:plc:abcdef/app.bsky.feed.post/123 or at://did:web:example.com/app.bsky.feed.post/123)");
        }

        const response = await agent.app.bsky.feed.getPostThread({
          uri: uri.trim(),
          depth: 100,
          parentHeight: 100
        });

        if (!response.success) {
          return mcpErrorResponse("Failed to fetch post thread.");
        }

        // Process the thread structure and format it according to POST_FORMAT_SPEC
        const threadData = formatPostThread(response.data.thread);

        return mcpSuccessResponse(threadData);
      } catch (error) {
        return mcpErrorResponse(`Error fetching post thread: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  );

  server.tool(
    "convert-url-to-uri",
    "Convert a Bluesky web URL to an AT URI format that can be used with other tools",
    {
      url: z.string().describe("Bluesky post URL to convert (e.g., https://bsky.app/profile/username.bsky.social/post/postid). The profile part may be a handle or a DID.")
    },
    async ({ url }) => {
      const agent = getAgent();
      if (!agent) {
        return mcpErrorResponse("Not logged in. Please check your environment variables.");
      }

      try {
        const atUri = await convertBskyUrlToAtUri(url, agent);

        if (!atUri) {
          return mcpErrorResponse(`Failed to convert URL: ${url}. Make sure it's a valid Bluesky post URL.`);
        }

        return mcpSuccessResponse(`Successfully converted to AT URI: ${atUri}`);
      } catch (error) {
        return mcpErrorResponse(`Error converting URL: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  );

  server.tool(
    "search-people",
    "Search for users/actors on Bluesky",
    {
      query: z.string().describe("Search query for finding users"),
      limit: z.number().min(1).max(100).default(20).describe("Number of results to fetch (1-100)"),
    },
    async ({ query, limit }) => {
      const agent = getAgent();
      if (!agent) {
        return mcpErrorResponse("Not logged in. Please check your environment variables.");
      }

      try {
        const response = await agent.app.bsky.actor.searchActors({ q: query, limit });

        if (!response.success) {
          return mcpErrorResponse("Failed to search for users.");
        }

        const { actors } = response.data;

        if (actors.length === 0) {
          return mcpSuccessResponse(`No users found for query: "${query}"`);
        }

        const results = actors.map((actor: any, index: number) => {
          return `User #${index + 1}:
Display Name: ${actor.displayName || 'No display name'}
Handle: @${actor.handle}
DID: ${actor.did}
${actor.description ? `Bio: ${actor.description}` : 'Bio: No bio provided'}
${actor.followersCount !== undefined ? `Followers: ${actor.followersCount}` : ''}
${actor.followsCount !== undefined ? `Following: ${actor.followsCount}` : ''}
${actor.postsCount !== undefined ? `Posts: ${actor.postsCount}` : ''}
${actor.indexedAt ? `Indexed At: ${new Date(actor.indexedAt).toLocaleString()}` : ''}
---`;
        }).join("\n\n");

        return mcpSuccessResponse(results);
      } catch (error) {
        return mcpErrorResponse(`Error searching for users: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  );

  server.tool(
    "search-feeds",
    "Search for custom feeds on Bluesky",
    {
      query: z.string().describe("Search query for finding feeds"),
      limit: z.number().min(1).max(100).default(10).describe("Number of results to fetch (1-100)"),
    },
    async ({ query, limit }) => {
      const agent = getAgent();
      if (!agent) {
        return mcpErrorResponse("Not logged in. Please check your environment variables.");
      }

      try {
        const response = await agent.api.app.bsky.unspecced.getPopularFeedGenerators({
          query,
          limit
        });

        if (!response.success) {
          return mcpErrorResponse("Failed to search for feeds.");
        }

        const { feeds } = response.data;

        if (!feeds || feeds.length === 0) {
          return mcpSuccessResponse(`No feeds found for query: "${query}"`);
        }

        const results = feeds.map((feed: any, index: number) => {
          return `Feed #${index + 1}:
Name: ${feed.displayName || 'Unnamed Feed'}
URI: ${feed.uri}
${feed.description ? `Description: ${feed.description}` : ''}
Creator: @${feed.creator.handle} ${feed.creator.displayName ? `(${feed.creator.displayName})` : ''}
Likes: ${feed.likeCount || 0}
${feed.indexedAt ? `Indexed At: ${new Date(feed.indexedAt).toLocaleString()}` : ''}
---`;
        }).join("\n\n");

        return mcpSuccessResponse(results);
      } catch (error) {
        return mcpErrorResponse(`Error searching for feeds: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  );

  server.tool(
    "get-liked-posts",
    "Get a list of posts that the authenticated user has liked. Supports explicit cursor pagination and automatic multi-page fetching.",
    {
      limit: z.number().min(1).max(100).default(50).describe("Maximum number of liked posts to fetch (1-100)."),
      cursor: z.string().optional().describe("Optional pagination cursor to start from a specific page. For page N+1, pass the prior response's 'Next Cursor'."),
      maxPages: z.number().min(1).max(20).default(5).describe("Maximum number of pages to fetch in this call. Set to 1 for strict page-by-page traversal with cursor chaining."),
      detail: detailParam,
    },
    async ({ limit, cursor: paginationCursor, maxPages, detail }) => {
      const agent = getAgent();
      if (!agent) {
        return mcpErrorResponse("Not logged in. Please check your environment variables.");
      }

      const currentAgent = agent; // Assign to non-null variable to satisfy TypeScript

      try {
        // We can only get likes for the authenticated user
        if (!currentAgent.did) {
          return mcpErrorResponse("Not properly authenticated. Please check your credentials.");
        }

        const authenticatedUser = currentAgent.did;

        // Now fetch the authenticated user's likes with pagination
        const MAX_BATCH_SIZE = 100; // Maximum number of likes per API call
        const MAX_BATCHES = 5;      // Maximum number of API calls to make (100 x 5 = 500)
        let allLikes: any[] = [];
        let nextCursor: string | undefined = paginationCursor;
        let batchCount = 0;
        let failedError: string | undefined;
        const effectiveMaxPages = Math.min(MAX_BATCHES, maxPages);

        // Loop to fetch likes with pagination
        while (batchCount < effectiveMaxPages && allLikes.length < limit) {
          // Calculate how many likes to fetch in this batch
          const batchLimit = Math.min(MAX_BATCH_SIZE, limit - allLikes.length);

          // Make the API call with cursor if we have one
          const page = await tryFetchPage(() => currentAgent.app.bsky.feed.getActorLikes({
            actor: authenticatedUser,
            limit: batchLimit,
            cursor: nextCursor || undefined
          }));

          if (!page.ok) {
            if (batchCount === 0) {
              return mcpErrorResponse(`Error fetching likes: ${page.error}`);
            }
            // After a good page, show what was fetched; the cursor retries this one.
            failedError = page.error;
            break;
          }

          const { feed, cursor } = page.data;

          // Add the fetched likes to our collection
          allLikes = allLikes.concat(feed);

          // Update cursor for the next batch
          nextCursor = cursor;
          batchCount++;

          // If no cursor returned or we've reached our limit, stop paginating
          if (!cursor || allLikes.length >= limit) {
            break;
          }
        }

        const failedText = failedError !== undefined ? `\n\n${failedPageNote(failedError)}` : "";

        if (allLikes.length === 0) {
          const message = sawWholeList(paginationCursor, nextCursor, failedError)
            ? "You haven't liked any posts."
            : "No liked posts on the pages fetched.";
          return mcpSuccessResponse(`${message}${failedText}\n\n${formatPaginationInfo(paginationCursor, nextCursor)}`);
        }

        // Format the likes list using preprocessPosts
        const formattedLikes = preprocessPosts(allLikes, { detail });
        const hasMoreAvailable = Boolean(nextCursor);
        const paginationText = formatPaginationInfo(paginationCursor, nextCursor);

        // Create a summary
        const summaryText = `${formatSummaryText(allLikes.length, "liked posts")}${hasMoreAvailable ? "\n\nMore liked posts are available." : ""}${failedText}\n\n${paginationText}`;

        return mcpSuccessResponse(`${summaryText}\n\n${formattedLikes}`);

      } catch (error) {
        return mcpErrorResponse(`Error fetching likes: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  );

  server.tool(
    "get-trends",
    "Get current trending topics on Bluesky",
    {
      limit: z.number().min(1).max(50).default(10).describe("Number of trending topics to fetch (1-50)"),
      includeSuggested: z.boolean().default(false).describe("Whether to include suggested topics in addition to trending topics. Suggested topics are always shown when nothing is trending."),
    },
    async ({ limit, includeSuggested }) => {
      const agent = getAgent();
      if (!agent) {
        return mcpErrorResponse("Not connected to Bluesky. Check your environment variables.");
      }

      try {
        // Call the unspecced API endpoint for trending topics
        const response = await agent.api.app.bsky.unspecced.getTrendingTopics({
          limit: Math.min(50, limit) // API accepts up to 50 per call
        });

        if (!response.success) {
          return mcpErrorResponse("Failed to fetch trending topics.");
        }

        const trending: any[] = Array.isArray(response.data.topics) ? response.data.topics : [];
        const suggested: any[] = Array.isArray(response.data.suggested) ? response.data.suggested : [];

        if (trending.length === 0 && suggested.length === 0) {
          return mcpSuccessResponse("No trending topics found at this time.");
        }

        // This endpoint is unspecced and its fields change: postCount and
        // startTime are no longer returned. Print only what is present.
        const formatTopic = (topic: any, index: number): string => {
          const lines = [`#${index + 1}: ${topic.displayName || topic.topic}`];
          if (typeof topic.description === 'string' && topic.description) {
            lines.push(`Description: ${topic.description}`);
          }
          if (typeof topic.postCount === 'number') {
            lines.push(`Post Count: ${topic.postCount} posts`);
          }
          if (topic.startTime) {
            const started = new Date(topic.startTime);
            if (!Number.isNaN(started.getTime())) {
              lines.push(`Started Trending: ${started.toLocaleString()}`);
            }
          }
          if (typeof topic.link === 'string' && topic.link) {
            const link = /^https?:\/\//.test(topic.link) ? topic.link : `https://bsky.app${topic.link}`;
            lines.push(`Feed Link: ${link}`);
          }
          lines.push('---');
          return lines.join("\n");
        };

        const sections: string[] = [];
        if (trending.length > 0) {
          sections.push(`## Current Trending Topics on Bluesky\n\n${trending.map(formatTopic).join("\n\n")}`);
        }
        // Without trending topics, show the suggested ones rather than nothing.
        if (suggested.length > 0 && (includeSuggested || trending.length === 0)) {
          const heading = trending.length === 0
            ? "## Suggested Topics on Bluesky\n\nNo topics are trending right now; these are suggested instead."
            : "## Suggested Topics for Exploration";
          sections.push(`${heading}\n\n${suggested.map(formatTopic).join("\n\n")}`);
        }

        return mcpSuccessResponse(sections.join("\n\n"));
      } catch (error) {
        return mcpErrorResponse(`Error fetching trending topics: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  );

  server.tool(
    "like-post",
    "Like a post on Bluesky",
    {
      uri: z.string().describe("The URI of the post to like"),
    },
    async ({ uri }) => {
      const agent = getAgent();
      if (!agent) {
        return mcpErrorResponse("Not logged in. Please check your environment variables.");
      }

      try {
        // First, we need to get the CID of the post
        const parts = uri.split('/');
        const repo = parts[2]; // The DID
        const collection = parts[4]; // Usually app.bsky.feed.post
        const rkey = parts[5]; // The record key

        const response = await agent.app.bsky.feed.getPostThread({ uri });

        if (!response.success || response.data.thread.$type !== 'app.bsky.feed.defs#threadViewPost') {
          return mcpErrorResponse("Failed to get post information.");
        }

        // Type assertion to tell TypeScript this is a post
        const threadPost = response.data.thread as any;
        const post = threadPost.post;
        const cid = post.cid;

        await agent.like(uri, cid);

        return mcpSuccessResponse("Post liked successfully!");
      } catch (error) {
        return mcpErrorResponse(`Error liking post: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  );

  server.tool(
    "follow-user",
    "Follow a user on Bluesky",
    {
      handle: z.string().describe("The handle of the user to follow"),
    },
    async ({ handle }) => {
      const agent = getAgent();
      if (!agent) {
        return mcpErrorResponse("Not logged in. Please check your environment variables.");
      }

      try {
        // Resolve the handle to a DID
        const resolveResponse = await agent.resolveHandle({ handle: cleanHandle(handle) });

        if (!resolveResponse.success) {
          return mcpErrorResponse(`Failed to resolve handle: ${handle}`);
        }

        const did = resolveResponse.data.did;
        await agent.follow(did);

        return mcpSuccessResponse(`Successfully followed @${handle}`);
      } catch (error) {
        return mcpErrorResponse(`Error following user: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  );

  server.tool(
    "unfollow-user",
    "Remove an existing follow from the authenticated user's Bluesky account. Pass followUri (preferred — the at:// URI of your follow record, as returned by get-follows for self) for a direct delete with no extra round trips. If you only have a handle or DID, pass user instead and the tool will scan your follow records to find the matching rkey before deleting.",
    {
      followUri: z.string().optional().describe("The at:// URI of YOUR follow record to delete (e.g., at://did:plc:you/app.bsky.graph.follow/3kabc...). Returned by get-follows for the self path. Mutually exclusive with `user`."),
      user: z.string().optional().describe("The handle or DID of the followee. Used when you don't already have the follow record URI; the tool will list your follow records to find the matching rkey. Mutually exclusive with `followUri`."),
    },
    async ({ followUri, user }) => {
      const agent = getAgent();
      if (!agent) {
        return mcpErrorResponse("Not logged in. Please check your environment variables.");
      }
      if (!agent.did) {
        return mcpErrorResponse("Not authenticated.");
      }
      if (!followUri && !user) {
        return mcpErrorResponse("Provide either followUri or user.");
      }
      if (followUri && user) {
        return mcpErrorResponse("Provide only one of followUri or user, not both.");
      }

      try {
        let uriToDelete = followUri;
        let label = followUri ?? '';

        if (!uriToDelete) {
          // Look up the rkey by scanning the authenticated user's follow
          // records for one whose subject matches the requested followee.
          // Costs one listRecords page (100 records) per ~100 follows the
          // user has; if you already have the URI, prefer that path.
          const profileRes = await agent.getProfile({ actor: cleanHandle(user!) });
          if (!profileRes.success) {
            return mcpErrorResponse(`User not found: ${user}`);
          }
          const targetDid = profileRes.data.did;
          if (targetDid === agent.did) {
            return mcpErrorResponse("You can't unfollow yourself.");
          }

          let cursor: string | undefined;
          let foundUri: string | undefined;
          while (!foundUri) {
            const res = await agent.com.atproto.repo.listRecords({
              repo: agent.did,
              collection: 'app.bsky.graph.follow',
              limit: 100,
              cursor,
            });
            if (!res.success) break;
            for (const r of res.data.records) {
              const subject = (r.value as { subject?: unknown })?.subject;
              if (subject === targetDid) {
                foundUri = r.uri;
                break;
              }
            }
            cursor = res.data.cursor;
            if (!cursor || res.data.records.length === 0) break;
          }
          if (!foundUri) {
            return mcpSuccessResponse(`You are not currently following @${user} (${targetDid}); nothing to unfollow.`);
          }
          uriToDelete = foundUri;
          label = `@${profileRes.data.handle} (${targetDid})`;
        } else {
          // Sanity-check that the URI is one of the authenticated user's
          // own follow records. The server would reject foreign URIs, but
          // a clear local error is friendlier than a 4xx surface.
          const parts = uriToDelete.split('/');
          // at://{repo}/{collection}/{rkey} → ['at:', '', repo, collection, rkey]
          const repo = parts[2];
          const collection = parts[3];
          if (repo !== agent.did) {
            return mcpErrorResponse(`followUri belongs to ${repo}, not the authenticated user (${agent.did}). You can only delete your own follow records.`);
          }
          if (collection !== 'app.bsky.graph.follow') {
            return mcpErrorResponse(`followUri is a ${collection} record, not app.bsky.graph.follow.`);
          }
        }

        await agent.deleteFollow(uriToDelete);
        return mcpSuccessResponse(`Unfollowed ${label || uriToDelete}.`);
      } catch (error) {
        return mcpErrorResponse(`Error unfollowing user: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  );

  server.tool(
    "get-pinned-feeds",
    "Get the authenticated user's pinned feeds and lists.",
    {},
    async () => {
      const agent = getAgent();
      if (!agent) {
        return mcpErrorResponse("Not connected to Bluesky. Check your environment variables.");
      }

      try {
        // Get user preferences which include pinned feeds
        const response = await agent.app.bsky.actor.getPreferences();

        if (!response.success) {
          return mcpErrorResponse("Failed to get user preferences.");
        }

        // Find the savedFeedsPrefV2 in preferences
        const savedFeedsPref = response.data.preferences.find((pref: any) =>
          pref.$type === 'app.bsky.actor.defs#savedFeedsPrefV2'
        ) as { $type: string, items: Array<{ id: string, pinned: boolean, type: string, value: string }> } | undefined;

        if (!savedFeedsPref || !savedFeedsPref.items) {
          return mcpSuccessResponse("No saved feeds found in user preferences.");
        }

        // Get the pinned feeds
        const pinnedFeeds = savedFeedsPref.items.filter((item: any) => item.pinned);

        if (pinnedFeeds.length === 0) {
          return mcpSuccessResponse("You don't have any pinned feeds.");
        }

        // Get additional details for each feed
        const feedDetails = await Promise.all(
          pinnedFeeds.map(async (feed: any) => {
            try {
              // Custom feeds (regular feeds)
              if (feed.type === 'feed' && feed.value) {
                const feedInfo = await agent.app.bsky.feed.getFeedGenerator({
                  feed: feed.value
                });

                if (feedInfo?.success) {
                  return {
                    id: feed.id,
                    uri: feed.value,
                    name: feedInfo.data.view.displayName,
                    description: feedInfo.data.view.description || 'No description',
                    creator: `@${feedInfo.data.view.creator.handle}`,
                    type: 'Custom Feed'
                  };
                }
              }

              // Lists
              else if (feed.type === 'list' && feed.value) {
                const listInfo = await agent.app.bsky.graph.getList({
                  list: feed.value
                });

                if (listInfo?.success) {
                  const list = listInfo.data.list;
                  const memberCount = listInfo.data.items.length;

                  return {
                    id: feed.id,
                    uri: feed.value,
                    name: list.name,
                    description: list.description || 'No description',
                    creator: `@${list.creator.handle}`,
                    members: memberCount,
                    purpose: list.purpose === 'app.bsky.graph.defs#curatelist' ? 'Curated List' :
                            list.purpose === 'app.bsky.graph.defs#modlist' ? 'Moderation List' :
                            'Unknown Purpose',
                    type: 'List'
                  };
                }
              }

              // For built-in feeds or if feed generator info failed
              return {
                id: feed.id,
                uri: feed.value || 'N/A',
                name: getFeedNameFromId(feed.id),
                description: 'Built-in feed',
                creator: 'Bluesky',
                type: feed.type
              };
            } catch (error) {
              return {
                id: feed.id,
                uri: feed.value || 'N/A',
                name: getFeedNameFromId(feed.id),
                description: 'Error fetching details',
                type: feed.type
              };
            }
          })
        );

        const formattedFeeds = feedDetails.map((feed: any, index: number) => {
          // Common fields
          let output = `Feed #${index + 1}:
Name: ${feed.name}
Type: ${feed.type}
${feed.uri !== 'N/A' ? `URI: ${feed.uri}` : ''}
${feed.description ? `Description: ${feed.description}` : ''}
${feed.creator ? `Creator: ${feed.creator}` : ''}`;

          // List-specific fields
          if (feed.type === 'List') {
            output += `\n${feed.members !== undefined ? `Members: ${feed.members}` : ''}
${feed.purpose ? `Purpose: ${feed.purpose}` : ''}`;
          }

          output += '\n---';
          return output;
        }).join("\n\n");

        return mcpSuccessResponse(`Your Pinned Feeds:\n\n${formattedFeeds}`);
      } catch (error) {
        return mcpErrorResponse(`Error fetching pinned feeds: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  );

  server.tool(
    "get-feed-posts",
    "Fetch posts from a specified feed. Supports explicit cursor pagination and automatic multi-page fetching. Use detail 'compact' and minEngagement to keep responses over many posts small.",
    {
      feed: z.string().describe("The URI of the feed to fetch posts from (e.g., at://did:plc:abcdef/app.bsky.feed.generator/whats-hot)"),
      count: z.number().min(1).max(500).describe("Number of posts to fetch or hours to look back. With minEngagement, posts mode counts posts examined, so fewer may be shown."),
      type: z.enum(["posts", "hours"]).describe("Whether count represents number of posts or hours to look back."),
      cursor: z.string().optional().describe("Optional pagination cursor to start from a specific page. For page N+1, pass the prior response's 'Next Cursor'."),
      maxPages: z.number().min(1).max(20).default(5).describe("Maximum number of pages to fetch in this call. Set to 1 for strict page-by-page traversal with cursor chaining."),
      detail: detailParam,
      minEngagement: minEngagementParam,
    },
    async ({ feed, count, type, cursor: paginationCursor, maxPages, detail, minEngagement }) => {
      const agent = getAgent();
      if (!agent) {
        return mcpErrorResponse("Not connected to Bluesky. Check your environment variables.");
      }

      const currentAgent = agent; // Assign to non-null variable to satisfy TypeScript

      try {
        // First, validate the feed by getting its info
        const feedInfo = await validateUri(currentAgent, feed, 'feed');
        if (!feedInfo) {
          return mcpErrorResponse(`Invalid feed URI or feed not found: ${feed}.`);
        }

        const result = await fetchFeedPages(
          (limit, cursor) => currentAgent.app.bsky.feed.getFeed({ feed, limit, cursor }),
          { count, type, cursor: paginationCursor, maxPages, minEngagement },
        );

        return feedPagesResponse(result, paginationCursor, {
          entity: "feed",
          more: "More feed posts are available.",
          empty: `No posts found in the feed: ${feed}`,
          emptyPartial: `No posts on the pages fetched from the feed: ${feed}`,
          hoursNoun: `posts in the feed ${feed}`,
          hours: type === "hours" ? count : undefined,
        }, detail);
      } catch (error) {
        return mcpErrorResponse(`Error fetching posts: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  );

  server.tool(
    "get-list-posts",
    "Fetch posts from users in a specified list. Supports explicit cursor pagination and automatic multi-page fetching. Use detail 'compact' and minEngagement to keep responses over many posts small.",
    {
      list: z.string().describe("The URI of the list (e.g., at://did:plc:abcdef/app.bsky.graph.list/listname)"),
      count: z.number().min(1).max(500).describe("Number of posts to fetch or hours to look back. With minEngagement, posts mode counts posts examined, so fewer may be shown."),
      type: z.enum(["posts", "hours"]).describe("Whether count represents number of posts or hours to look back."),
      cursor: z.string().optional().describe("Optional pagination cursor to start from a specific page. For page N+1, pass the prior response's 'Next Cursor'."),
      maxPages: z.number().min(1).max(20).default(5).describe("Maximum number of pages to fetch in this call. Set to 1 for strict page-by-page traversal with cursor chaining."),
      detail: detailParam,
      minEngagement: minEngagementParam,
    },
    async ({ list, count, type, cursor: paginationCursor, maxPages, detail, minEngagement }) => {
      const agent = getAgent();
      if (!agent) {
        return mcpErrorResponse("Not connected to Bluesky. Check your environment variables.");
      }

      const currentAgent = agent; // Assign to non-null variable to satisfy TypeScript

      try {
        // Validate the list by getting its info
        const listInfo = await validateUri(currentAgent, list, 'list');
        if (!listInfo) {
          return mcpErrorResponse(`Invalid list URI or list not found: ${list}.`);
        }

        const result = await fetchFeedPages(
          (limit, cursor) => currentAgent.app.bsky.feed.getListFeed({ list, limit, cursor }),
          { count, type, cursor: paginationCursor, maxPages, minEngagement },
        );

        return feedPagesResponse(result, paginationCursor, {
          entity: "list",
          more: "More list posts are available.",
          empty: "No posts found from the list.",
          emptyPartial: "No posts on the pages fetched from the list.",
          hoursNoun: "posts in the list",
          hours: type === "hours" ? count : undefined,
        }, detail);
      } catch (error) {
        return mcpErrorResponse(`Error fetching list posts: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  );

  server.tool(
    "get-user-posts",
    "Fetch posts from a specific user. Supports explicit cursor pagination and automatic multi-page fetching. Use detail 'compact' and minEngagement to keep responses over many posts small.",
    {
      user: z.string().describe("The handle or DID of the user (e.g., alice.bsky.social)"),
      count: z.number().min(1).max(500).describe("Number of posts to fetch or hours to look back. With minEngagement, posts mode counts posts examined, so fewer may be shown."),
      type: z.enum(["posts", "hours"]).describe("Whether count represents number of posts or hours to look back."),
      cursor: z.string().optional().describe("Optional pagination cursor to start from a specific page. For page N+1, pass the prior response's 'Next Cursor'."),
      maxPages: z.number().min(1).max(20).default(5).describe("Maximum number of pages to fetch in this call. Set to 1 for strict page-by-page traversal with cursor chaining."),
      filter: z.enum([
        "posts_with_replies",
        "posts_no_replies",
        "posts_and_author_threads",
        "posts_with_media",
        "posts_with_video"
      ]).default("posts_with_replies").describe("Filter posts by type. Default includes replies. Options: posts_with_replies (all posts including replies), posts_no_replies (exclude replies), posts_and_author_threads (posts and self-reply threads), posts_with_media (only posts with media), posts_with_video (only posts with video)"),
      detail: detailParam,
      minEngagement: minEngagementParam,
    },
    async ({ user, count, type, cursor: paginationCursor, maxPages, filter, detail, minEngagement }) => {
      const agent = getAgent();
      if (!agent) {
        return mcpErrorResponse("Not connected to Bluesky. Check your environment variables.");
      }

      const currentAgent = agent; // Assign to non-null variable to satisfy TypeScript

      try {
        // Verify the user exists by trying to get their profile
        try {
          const profileResponse = await currentAgent.getProfile({ actor: cleanHandle(user) });
          if (!profileResponse.success) {
            return mcpErrorResponse(`User not found: ${user}`);
          }

          const result = await fetchFeedPages(
            (limit, cursor) => currentAgent.app.bsky.feed.getAuthorFeed({
              actor: profileResponse.data.did,
              limit,
              cursor,
              filter,
            }),
            { count, type, cursor: paginationCursor, maxPages, minEngagement },
          );

          return feedPagesResponse(result, paginationCursor, {
            entity: "user",
            more: "More posts are available.",
            empty: `No posts found from @${user}.`,
            emptyPartial: `No posts from @${user} on the pages fetched.`,
            hoursNoun: `posts by @${user}`,
            hours: type === "hours" ? count : undefined,
          }, detail);
        } catch (profileError) {
          return mcpErrorResponse(`Error retrieving user profile: ${profileError instanceof Error ? profileError.message : String(profileError)}`);
        }
      } catch (error) {
        return mcpErrorResponse(`Error fetching user posts: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  );

  server.tool(
    "get-follows",
    "Get one page of users that a person follows. For the authenticated user's own follows, reads records directly from their PDS (fast when colocated, surfaces the follow record URI needed for unfollow-user, and preserves deactivated/takedown follows that the AppView filters out); otherwise uses the AppView graph.getFollows endpoint. Returns a cursor that should be passed back in to fetch the next page.",
    {
      user: z.string().describe("The handle or DID of the user (e.g., alice.bsky.social)"),
      limit: z.number().min(1).max(500).default(100).describe("Maximum follows to return in this response (1-500). The tool loops the underlying PDS/AppView pagination (100/page) internally to fulfill larger requests. Raise this when you intend to dump the result to a file; keep it small when the output is meant to stay in the model's context."),
      cursor: z.string().optional().describe("Pagination cursor returned by a previous call. Omit on the first call."),
      maxPages: z.number().min(1).max(20).default(5).describe("Maximum number of underlying pages to fetch in this call."),
      detail: z.enum(["compact", "full"]).default("compact").describe("Output verbosity. 'compact' (default) returns one line per follow with handle, display name, and DID — ~80 bytes per entry. 'full' additionally includes bio and counts; note that at large limits the payload can exceed what some Claude clients will render."),
    },
    async ({ user, limit, cursor, maxPages, detail }) => {
      const agent = getAgent();
      if (!agent) {
        return mcpErrorResponse("Not connected to Bluesky. Check your environment variables.");
      }

      try {
        const profileResponse = await agent.getProfile({ actor: cleanHandle(user) });
        if (!profileResponse.success) {
          return mcpErrorResponse(`User not found: ${user}`);
        }
        const targetDid = profileResponse.data.did;
        const isSelf = agent.did === targetDid;

        const PAGE_SIZE = 100; // Both listRecords and graph.getFollows cap a single call at 100.
        type FollowEntry = { did: string; followUri?: string };
        const follows: FollowEntry[] = [];
        const profileByDid = new Map<string, any>();
        let nextCursor: string | undefined = cursor;
        let pagesFetched = 0;
        let failedError: string | undefined;

        while (follows.length < limit && pagesFetched < maxPages) {
          const batchLimit = Math.min(PAGE_SIZE, limit - follows.length);
          if (isSelf) {
            // Fast path: read app.bsky.graph.follow records directly from the
            // user's PDS. No AppView aggregation lag, returns the record URI
            // we need to call unfollow-user, and preserves follows of accounts
            // the AppView has filtered out (deactivated/takedown) — exactly
            // the cleanup candidates an unfollow pass wants surfaced.
            const page = await tryFetchPage(() => agent.com.atproto.repo.listRecords({
              repo: targetDid,
              collection: 'app.bsky.graph.follow',
              limit: batchLimit,
              cursor: nextCursor,
            }));
            if (!page.ok) {
              if (pagesFetched === 0) {
                return mcpErrorResponse(`Error listing follow records for ${user}: ${page.error}`);
              }
              failedError = page.error;
              break;
            }
            for (const r of page.data.records) {
              const subject = (r.value as { subject?: unknown })?.subject;
              if (typeof subject === 'string') {
                follows.push({ did: subject, followUri: r.uri });
              }
            }
            nextCursor = page.data.cursor;
          } else {
            // Other users' graphs go through AppView — we don't host their
            // records. graph.getFollows already returns ProfileView objects;
            // capture them inline so compact rendering needs no hydration.
            const page = await tryFetchPage(() => agent.app.bsky.graph.getFollows({
              actor: targetDid,
              limit: batchLimit,
              cursor: nextCursor,
            }));
            if (!page.ok) {
              if (pagesFetched === 0) {
                return mcpErrorResponse(`Error fetching follows for ${user}: ${page.error}`);
              }
              failedError = page.error;
              break;
            }
            for (const f of page.data.follows) {
              follows.push({ did: f.did });
              profileByDid.set(f.did, f);
            }
            nextCursor = page.data.cursor;
          }
          pagesFetched++;
          if (!nextCursor) break;
        }

        const failedText = failedError !== undefined ? `\n\n${failedPageNote(failedError)}` : "";

        if (follows.length === 0) {
          const message = sawWholeList(cursor, nextCursor, failedError)
            ? `@${user} doesn't follow anyone.`
            : `No follows of @${user} on the pages fetched.`;
          return mcpSuccessResponse(`${message}${failedText}\n\n${formatPaginationInfo(cursor, nextCursor)}`);
        }

        // Hydrate to ProfileViewDetailed via AppView for any DIDs we don't
        // already have. In full-detail mode hydrate everything regardless,
        // because followers/follows/posts counts only exist on the Detailed
        // view (graph.getFollows returns plain ProfileView, no counts).
        // getProfiles caps at 25 actors per call; fire chunks in parallel so
        // hydration cost is one round trip instead of N.
        const toHydrate = detail === "full"
          ? follows.map((f) => f.did)
          : follows.filter((f) => !profileByDid.has(f.did)).map((f) => f.did);
        if (toHydrate.length > 0) {
          const CHUNK = 25;
          const chunks: string[][] = [];
          for (let i = 0; i < toHydrate.length; i += CHUNK) {
            chunks.push(toHydrate.slice(i, i + CHUNK));
          }
          const chunkResults = await Promise.all(chunks.map(async (chunk) => {
            try {
              const res = await agent.app.bsky.actor.getProfiles({ actors: chunk });
              return res.success ? res.data.profiles : [];
            } catch {
              return []; // Any inline ProfileView already in the map survives as fallback.
            }
          }));
          for (const profiles of chunkResults) {
            for (const p of profiles) profileByDid.set(p.did, p);
          }
        }

        const formattedFollows = follows.map(({ did, followUri }, index) => {
          const p = profileByDid.get(did);
          const handle = p?.handle ? `@${p.handle}` : '(handle unresolved)';
          if (detail === "compact") {
            const name = p?.displayName ? ` (${p.displayName})` : "";
            const uri = followUri ? ` [${followUri}]` : "";
            return `${index + 1}. ${handle}${name} — ${did}${uri}`;
          }
          return `User #${index + 1}:
Display Name: ${p?.displayName || 'No display name'}
Handle: ${handle}
DID: ${did}
${followUri ? `Follow Record URI: ${followUri}` : ''}
${p?.description ? `Bio: ${p.description}` : 'Bio: No bio provided'}
${p?.followersCount !== undefined ? `Followers: ${p.followersCount}` : ''}
${p?.followsCount !== undefined ? `Following: ${p.followsCount}` : ''}
${p?.postsCount !== undefined ? `Posts: ${p.postsCount}` : ''}
${p?.indexedAt ? `Indexed at: ${new Date(p.indexedAt).toLocaleString()}` : ''}
---`;
        }).join(detail === "compact" ? "\n" : "\n\n");

        const source = isSelf ? "PDS-direct" : "AppView";
        const uriHint = isSelf ? " The bracketed at:// URI on each line is the follow record; pass it to unfollow-user as followUri to remove that follow without re-resolving the DID." : "";
        const summaryText = `Retrieved ${follows.length} users that @${user} follows (via ${source}).${uriHint}${nextCursor ? ` More pages available — pass cursor="${nextCursor}" to continue.` : ""}${failedText}`;

        return mcpSuccessResponse(`${summaryText}\n\n${formatPaginationInfo(cursor, nextCursor)}\n\n${formattedFollows}`);
      } catch (error) {
        return mcpErrorResponse(`Error fetching follows: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  );

  server.tool(
    "get-followers",
    "Get a list of users that follow a person. Supports explicit cursor pagination and automatic multi-page fetching.",
    {
      user: z.string().describe("The handle or DID of the user (e.g., alice.bsky.social)"),
      limit: z.number().min(1).max(500).default(500).describe("Maximum number of followers to fetch (1-500)."),
      cursor: z.string().optional().describe("Optional pagination cursor to start from a specific page. For page N+1, pass the prior response's 'Next Cursor'."),
      maxPages: z.number().min(1).max(20).default(5).describe("Maximum number of pages to fetch in this call. Set to 1 for strict page-by-page traversal with cursor chaining."),
    },
    async ({ user, limit, cursor: paginationCursor, maxPages }) => {
      const agent = getAgent();
      if (!agent) {
        return mcpErrorResponse("Not connected to Bluesky. Check your environment variables.");
      }

      const currentAgent = agent; // Assign to non-null variable to satisfy TypeScript

      try {
        // First, verify the user exists by trying to get their profile
        try {
          const profileResponse = await currentAgent.getProfile({ actor: cleanHandle(user) });
          if (!profileResponse.success) {
            return mcpErrorResponse(`User not found: ${user}`);
          }

          // Use the display name in the summary if available
          const displayName = profileResponse.data.displayName || user;

          // Now fetch who follows this user with pagination
          const MAX_BATCH_SIZE = 100; // Maximum number of followers per API call
          const MAX_BATCHES = 5;      // Maximum number of API calls to make (100 x 5 = 500)
          let allFollowers: any[] = [];
          let nextCursor: string | undefined = paginationCursor;
          let batchCount = 0;
          let failedError: string | undefined;
          const effectiveMaxPages = Math.min(MAX_BATCHES, maxPages);

          // Loop to fetch followers with pagination
          while (batchCount < effectiveMaxPages && allFollowers.length < limit) {
            // Calculate how many followers to fetch in this batch
            const batchLimit = Math.min(MAX_BATCH_SIZE, limit - allFollowers.length);

            // Make the API call with cursor if we have one
            const page = await tryFetchPage(() => currentAgent.app.bsky.graph.getFollowers({
              actor: cleanHandle(user),
              limit: batchLimit,
              cursor: nextCursor
            }));

            if (!page.ok) {
              if (batchCount === 0) {
                return mcpErrorResponse(`Error fetching followers for ${user}: ${page.error}`);
              }
              // After a good page, show what was fetched; the cursor retries this one.
              failedError = page.error;
              break;
            }

            const { followers, cursor } = page.data;

            // Add the fetched followers to our collection
            allFollowers = allFollowers.concat(followers);

            // Update cursor for the next batch
            nextCursor = cursor;
            batchCount++;

            // If no cursor returned or we've reached our limit, stop paginating
            if (!cursor || allFollowers.length >= limit) {
              break;
            }
          }

          const failedText = failedError !== undefined ? `\n\n${failedPageNote(failedError)}` : "";

          if (allFollowers.length === 0) {
            const message = !sawWholeList(paginationCursor, nextCursor, failedError)
              ? `No followers of @${user} on the pages fetched.`
              : `@${user} doesn't have any followers.`;
            return mcpSuccessResponse(`${message}${failedText}\n\n${formatPaginationInfo(paginationCursor, nextCursor)}`);
          }

          // Format the followers list
          const formattedFollowers = allFollowers.map((follower: any, index: number) => {
            return `User #${index + 1}:
  Display Name: ${follower.displayName || 'No display name'}
  Handle: @${follower.handle}
  DID: ${follower.did}
  ${follower.description ? `Bio: ${follower.description}` : 'Bio: No bio provided'}
  ${follower.followersCount !== undefined ? `Followers: ${follower.followersCount}` : ''}
  ${follower.followsCount !== undefined ? `Following: ${follower.followsCount}` : ''}
  ${follower.postsCount !== undefined ? `Posts: ${follower.postsCount}` : ''}
  ${follower.indexedAt ? `Following since: ${new Date(follower.indexedAt).toLocaleString()}` : ''}
  ---`;
          }).join("\n\n");

          // Create a summary
          const summaryText = `Retrieved ${allFollowers.length} followers of @${user}.${nextCursor ? ' More results are available.' : ''}${failedText}\n\n${formatPaginationInfo(paginationCursor, nextCursor)}`;

          return mcpSuccessResponse(`${summaryText}\n\n${formattedFollowers}`);

        } catch (profileError) {
          return mcpErrorResponse(`Error retrieving user profile: ${profileError instanceof Error ? profileError.message : String(profileError)}`);
        }
      } catch (error) {
        return mcpErrorResponse(`Error fetching followers: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  );

  server.tool(
    "get-post-likes",
    "Get information about users who have liked a specific post. Supports explicit cursor pagination.",
    {
      uri: z.string().describe("The URI of the post to get likes for (e.g., at://did:plc:abcdef/app.bsky.feed.post/123)"),
      limit: z.number().min(1).max(100).default(100).describe("Maximum number of likes to fetch per call (1-100)."),
      cursor: z.string().optional().describe("Optional pagination cursor to fetch a specific likes page. For page N+1, pass the prior response's 'Next Cursor'."),
    },
    async ({ uri, limit, cursor: paginationCursor }) => {
      const agent = getAgent();
      if (!agent) {
        return mcpErrorResponse("Not connected to Bluesky. Check your environment variables.");
      }

      const currentAgent = agent; // Assign to non-null variable to satisfy TypeScript

      try {
        // First, we need to get the post's CID
        const response = await currentAgent.app.bsky.feed.getPostThread({ uri });

        if (!response.success || response.data.thread.$type !== 'app.bsky.feed.defs#threadViewPost') {
          return mcpErrorResponse("Failed to get post information.");
        }

        // Get the post's CID
        const threadPost = response.data.thread as any;
        const post = threadPost.post;
        const cid = post.cid;

        // Now fetch the likes
        const likesResponse = await currentAgent.app.bsky.feed.getLikes({
          uri,
          cid,
          limit,
          cursor: paginationCursor
        });

        if (!likesResponse.success) {
          return mcpErrorResponse("Failed to fetch likes for the post.");
        }

        const { likes } = likesResponse.data;

        if (!likes || likes.length === 0) {
          const message = sawWholeList(paginationCursor, likesResponse.data.cursor, undefined)
            ? "No likes found for this post."
            : "No likes for this post on this page.";
          return mcpSuccessResponse(`${message}\n\n${formatPaginationInfo(paginationCursor, likesResponse.data.cursor)}`);
        }

        // Format the likes list
        const formattedLikes = likes.map((like: any, index: number) => {
          const actor = like.actor;
          return `User #${index + 1}:
  Display Name: ${actor.displayName || 'No display name'}
  Handle: @${actor.handle}
  DID: ${actor.did}
  ${actor.description ? `Bio: ${actor.description.substring(0, 100)}${actor.description.length > 100 ? '...' : ''}` : 'Bio: No bio provided'}
  ${actor.followersCount !== undefined ? `Followers: ${actor.followersCount}` : ''}
  ${actor.followsCount !== undefined ? `Following: ${actor.followsCount}` : ''}
  ${actor.postsCount !== undefined ? `Posts: ${actor.postsCount}` : ''}
  ${like.indexedAt ? `Liked at: ${new Date(like.indexedAt).toLocaleString()}` : ''}
  ---`;
        }).join("\n\n");

        // Create a summary
        const summaryText = `Retrieved ${likes.length} likes for the post.${likesResponse.data.cursor ? ' More likes are available.' : ''}\n\n${formatPaginationInfo(paginationCursor, likesResponse.data.cursor)}`;

        return mcpSuccessResponse(`${summaryText}\n\n${formattedLikes}`);

      } catch (error) {
        return mcpErrorResponse(`Error fetching post likes: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  );

  server.tool(
    "list-resources",
    "List all available MCP resources with their descriptions",
    {},
    async () => {
      const formattedResources = resourcesList.map((resource, index) => {
        return `Resource #${index + 1}:
Name: ${resource.name}
URI: ${resource.uri}
Description: ${resource.description}
---`;
      }).join("\n\n");

      return mcpSuccessResponse(`Available MCP Resources:\n\n${formattedResources}\n\nTo use these resources, reference them by URI in your prompts or queries.`);
    }
  );
}
