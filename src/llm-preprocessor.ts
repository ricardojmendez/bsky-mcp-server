// Implements the spec described in /POST_FORMAT_SPEC.md
import { formatISO9075 } from 'date-fns';
import type { 
  AppBskyFeedDefs,
  AppBskyEmbedImages,
  AppBskyEmbedVideo,
  AppBskyEmbedExternal,
  AppBskyEmbedRecord,
  AppBskyActorDefs,
  AppBskyFeedPost
} from '@atproto/api';
import { RichText } from '@atproto/api';
import { escapeXml } from './utils.js';

/**
 * Convert Bluesky post text + facets into Markdown
 * @param text The post text content
 * @param facets Optional array of facets from the post
 * @returns Markdown formatted text with proper links and mentions
 */
export function facetsToMarkdown(text: string, facets?: any[]): string {
  return renderFacets(text, facets, value => value);
}

/**
 * The same Markdown as `facetsToMarkdown`, made safe to place inside an
 * element: every piece that comes from the post (text, link targets, mention
 * DIDs, tags) goes through `escapeText`, while the autolink brackets this
 * function adds itself stay literal.
 */
function facetsToContent(text: string, facets?: any[]): string {
  return renderFacets(text, facets, escapeText);
}

function renderFacets(text: string, facets: any[] | undefined, esc: (value: string) => string): string {
  if (!text) return '';
  
  // Initialize RichText with the text and facets
  const rt = new RichText({ text, facets: facets ?? [] });
  
  // Transform segments into Markdown
  let markdown = '';
  for (const segment of rt.segments()) {
    if (segment.isLink()) {
      //markdown += `[${segment.text}](${segment.link?.uri})`;
      markdown += `<${esc(segment.link?.uri ?? '')}>`; // use the markdown auto-link syntax for simplicity for the LLM instead of linking the text fragment
    } else if (segment.isMention()) {
      markdown += `[${esc(segment.text)}](https://bsky.app/profile/${esc(segment.mention?.did ?? '')})`;
    } else if (segment.isTag()) {
      markdown += `#${esc(segment.tag?.tag ?? '')}`;
    } else {
      markdown += esc(segment.text);
    }
  }
  
  return markdown;
}

/**
 * Formats a date to a human-readable format
 */
function formatDate(dateString: string): string {
  try {
    const date = new Date(dateString);
    return formatISO9075(date).replace('T', ', ');
  } catch (e) {
    return dateString;
  }
}

/**
 * Creates a Bluesky URL from a URI
 */
function createBskyUrl(uri: string, handle?: string): string {
  try {
    const parts = uri.split('/');
    const did = parts[2];
    const rkey = parts[parts.length - 1];
    return `https://bsky.app/profile/${handle || did}/post/${rkey}`;
  } catch (e) {
    return '';
  }
}

/**
 * Escape a value for element text content. Only `&`, `<` and `>` are
 * escaped: that is enough to stop text from opening or closing an element,
 * and quotes stay readable.
 */
function escapeText(value: unknown): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

/**
 * Escape a value for a double-quoted attribute. On top of `escapeXml`, line
 * breaks and tabs become character references, so an attribute value always
 * stays on its tag's line and keeps its exact content.
 */
function escapeAttr(value: unknown): string {
  return escapeXml(String(value ?? ''))
    .replace(/\n/g, '&#10;')
    .replace(/\r/g, '&#13;')
    .replace(/\t/g, '&#9;');
}

/**
 * Build a space-separated attribute string from ordered [key, value] pairs.
 * Every value is escaped here and nowhere else, so an untrusted string (a
 * display name, a handle, a URI from a record) can neither end its attribute
 * early nor be escaped twice.
 */
function xmlAttrs(entries: Array<readonly [string, unknown]>): string {
  return entries.map(([key, value]) => `${key}="${escapeAttr(value)}"`).join(' ');
}

/**
 * Determines the post type based on its properties
 */
function determinePostType(post: AppBskyFeedDefs.PostView, reason?: AppBskyFeedDefs.ReasonRepost): string[] {
  const types: string[] = [];
  
  // Base type
  const record = post.record as AppBskyFeedPost.Record;
  if (record.reply) {
    types.push('reply');
  } else {
    types.push('standalone');
  }
  
  // Note: repost is no longer a post type since we're using a dedicated repost structure
  
  // Check if it has a quoted post
  if (post.embed && post.embed.$type === 'app.bsky.embed.record#view') {
    types.push('quote');
  }
  
  // We're no longer tracking reply limitations
  
  return types;
}

/**
 * The URI of the post a feed item replies to, or undefined when it is not a
 * reply. The record is the source: it is there even when the hydrated
 * `reply.parent` view is a blocked or deleted post, and in search results,
 * which carry no `reply` view at all.
 */
function parentUriOf(feedItem: AppBskyFeedDefs.FeedViewPost): string | undefined {
  // Read defensively: a malformed item must not break the arrangement of the
  // rest of the page.
  const item = feedItem as any;
  if (!item?.post?.record?.reply) return undefined;
  const recordUri = item.post.record.reply.parent?.uri;
  if (typeof recordUri === 'string' && recordUri) return recordUri;
  const parent = item.reply?.parent;
  if (parent?.$type === 'app.bsky.feed.defs#postView' && typeof parent.uri === 'string' && parent.uri) {
    return parent.uri;
  }
  return undefined;
}

/**
 * The URI of a feed item's post, or undefined when the item has none that
 * can be read (malformed data).
 */
function itemUri(feedItem: AppBskyFeedDefs.FeedViewPost): string | undefined {
  const uri = (feedItem as any)?.post?.uri;
  return typeof uri === 'string' && uri ? uri : undefined;
}

/**
 * Stand-in for an item that could not be rendered, at the item's own place.
 * It says so, names the post when its URI is readable, and still carries the
 * replies that nest under it, so a malformed post hides nothing but itself.
 */
function formatUnrenderable(feedItem: AppBskyFeedDefs.FeedViewPost, replies: string[] | undefined, detail: Detail): string {
  const uri = itemUri(feedItem);
  const attrs = uri ? ` ${xmlAttrs([['uri', uri]])}` : '';
  if (detail === 'compact') {
    return `<unrendered_post${attrs}>\nThis post could not be rendered.\n${formatRepliesSection(replies, '', detail)}</unrendered_post>`;
  }
  return `  <unrendered_post${attrs}>\n    This post could not be rendered.\n${formatRepliesSection(replies, '    ', detail)}  </unrendered_post>`;
}

/**
 * `formatPost`, with any failure on malformed data turned into the
 * `formatUnrenderable` placeholder instead of an exception.
 */
function formatPostOrPlaceholder(feedItem: AppBskyFeedDefs.FeedViewPost, context: FeedPostContext = {}): string {
  try {
    return formatPost(feedItem, context);
  } catch (error) {
    console.error(`Could not render feed item ${itemUri(feedItem) ?? '(no uri)'}: ${error instanceof Error ? error.message : String(error)}`);
    return formatUnrenderable(feedItem, context.replies, context.detail ?? 'full');
  }
}

/**
 * How a post sits in the rendered page.
 * - `parentShown`: whether the post it replies to appears anywhere in the
 *   same output. When it does not, a reply says so with
 *   `parent_shown="false"`, since it is shown without its context.
 * - `replies`: rendered replies (each a top-level block, as `formatPost`
 *   returns it) to nest inside this post.
 * - `nested`: whether the post is rendered inside its parent's `<replies>`.
 * - `detail`: which rendering to produce; see `RenderOptions`.
 */
interface FeedPostContext {
  parentShown?: boolean;
  replies?: string[];
  nested?: boolean;
  detail?: Detail;
}

/** An engagement count as a number; a missing or unreadable count is 0. */
function countOf(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

/**
 * Compact rendering: engagement as attributes. `quotes` appears only when
 * it is not zero.
 */
function engagementAttrs(view: { likeCount?: unknown; repostCount?: unknown; replyCount?: unknown; quoteCount?: unknown }): Array<readonly [string, unknown]> {
  const entries: Array<readonly [string, unknown]> = [
    ['likes', countOf(view.likeCount)],
    ['reposts', countOf(view.repostCount)],
    ['replies', countOf(view.replyCount)],
  ];
  const quotes = countOf(view.quoteCount);
  if (quotes) entries.push(['quotes', quotes]);
  return entries;
}

/**
 * Attributes of a feed `<post>` element, escaped.
 */
function feedPostAttrs(feedItem: AppBskyFeedDefs.FeedViewPost, parentShown: boolean, context: FeedPostContext): string {
  const { post } = feedItem;
  const compact = context.detail === 'compact';
  const types = determinePostType(post);
  const record = post.record as AppBskyFeedPost.Record;
  const entries: Array<readonly [string, unknown]> = [
    ['type', types.join(',')],
    ['uri', post.uri],
  ];
  if (!compact) entries.push(['bsky_url', createBskyUrl(post.uri, post.author.handle)]);
  entries.push(
    ['author_name', post.author.displayName || ''],
    ['author_handle', post.author.handle],
    ['posted_at', formatDate(record.createdAt)],
  );
  if (types.includes('reply')) {
    const parentUri = parentUriOf(feedItem);
    // A nested reply's parent is the post it sits in, so compact output
    // leaves reply_to out there.
    if (parentUri && !(compact && context.nested)) entries.push(['reply_to', parentUri]);
    if (!parentShown) entries.push(['parent_shown', 'false']);
  }
  if (compact) entries.push(...engagementAttrs(post));
  return xmlAttrs(entries);
}

/**
 * Shift every line of a rendered block in by `prefix`. Whitespace-only lines
 * are emptied rather than grown, so nesting adds no trailing whitespace.
 */
function indentBlock(block: string, prefix: string): string {
  return block.split('\n').map(line => (line.trim() ? `${prefix}${line}` : '')).join('\n');
}

/**
 * The `<replies>` section of a post whose content sits at `indentation`.
 * Each reply block comes in at top-level depth and is shifted under the post.
 */
function formatRepliesSection(replies: string[] | undefined, indentation: string, detail: Detail): string {
  if (!replies || replies.length === 0) return '';
  if (detail === 'compact') return `<replies>\n${replies.join('\n')}\n</replies>\n`;
  const blocks = replies.map(block => indentBlock(block, indentation));
  return `\n${indentation}<replies>\n${blocks.join('\n')}\n${indentation}</replies>\n`;
}

/**
 * Format a single post according to the spec. The full rendering indents
 * every level by two spaces and keeps the engagement line; the compact one
 * has no indentation or blank lines and puts engagement in attributes.
 */
function formatPost(feedItem: AppBskyFeedDefs.FeedViewPost, context: FeedPostContext = {}): string {
  const { post, reason } = feedItem;
  const parentShown = context.parentShown ?? false;
  const detail = context.detail ?? 'full';
  const compact = detail === 'compact';
  const ind = (level: number) => (compact ? '' : '  '.repeat(level));
  const isRepost = Boolean(reason && reason.$type === 'app.bsky.feed.defs#reasonRepost');
  // Nesting level of the <post> element: inside the <repost> for a repost.
  const level = isRepost ? 2 : 1;
  
  let result = '';
  if (isRepost) {
    // A repost element with the reposter's info, holding the original post
    const reasonRepost = reason as AppBskyFeedDefs.ReasonRepost;
    const formattedDate = formatDate(reasonRepost.indexedAt || '');
    result += `${ind(1)}<repost ${xmlAttrs([
      ['author_name', reasonRepost.by.displayName || ''],
      ['author_handle', reasonRepost.by.handle],
      ['reposted_at', formattedDate],
    ])}>\n`;
  }
  
  const record = post.record as AppBskyFeedPost.Record;
  result += `${ind(level)}<post ${feedPostAttrs(feedItem, parentShown, context)}>\n`;
  result += formatContent(facetsToContent(record.text, record.facets), ind(level + 1), compact);
  
  // Quoted posts (not shown for reposts)
  if (!isRepost && post.embed && post.embed.$type === 'app.bsky.embed.record#view') {
    const embedRecord = post.embed as AppBskyEmbedRecord.View;
    if (embedRecord.record && embedRecord.record.$type === 'app.bsky.embed.record#viewRecord') {
      const recordView = embedRecord.record as AppBskyEmbedRecord.ViewRecord;
      const quotedUrl = createBskyUrl(recordView.uri, recordView.author.handle);
      const quotedRecord = recordView.value as { text: string; createdAt: string };
      const quotedPostDate = formatDate(quotedRecord.createdAt);
      const inner = ind(level + 1);
      const quotedAttrs: Array<readonly [string, unknown]> = [['uri', recordView.uri]];
      if (!compact) quotedAttrs.push(['bsky_url', quotedUrl]);
      quotedAttrs.push(
        ['author_name', recordView.author.displayName || ''],
        ['author_handle', recordView.author.handle],
        ['posted_at', quotedPostDate],
      );
      if (compact) quotedAttrs.push(...engagementAttrs(recordView));
      result += compact ? '' : `${inner}\n`;
      result += `${inner}<quoted_post ${xmlAttrs(quotedAttrs)}>\n`;
      result += formatContent(facetsToContent(quotedRecord.text, (quotedRecord as any).facets), ind(level + 2), compact);
      if (!compact) {
        result += `${ind(level + 2)}\n${ind(level + 2)}Engagement: ${recordView.likeCount || 0} likes, ${recordView.repostCount || 0} reposts, ${recordView.replyCount || 0} replies\n`;
      }
      result += `${inner}</quoted_post>\n`;
    }
  }
  
  result += formatEmbeds(post, ind(level + 1), detail);
  
  // Engagement metrics (compact output has them as attributes)
  if (!compact) {
    const inner = ind(level + 1);
    result += `${inner}\n${inner}Engagement: ${post.likeCount} likes, ${post.repostCount} reposts, ${post.replyCount} replies${post.quoteCount ? ', ' + post.quoteCount + ' quotes' : ''}\n`;
  }
  
  // Nest replies that are in the same page
  result += formatRepliesSection(context.replies, ind(level + 1), detail);
  
  result += `${ind(level)}</post>`;
  if (isRepost) result += `\n${ind(1)}</repost>`;
  
  return result;
}

/**
 * A `<content>` element holding already-escaped text. In the full rendering
 * the element sits at `indentation` and its text one level deeper.
 */
function formatContent(text: string, indentation: string, compact: boolean): string {
  if (compact) return `<content>${text}</content>\n`;
  return `${indentation}<content>\n${indentation}  ${text}\n${indentation}</content>\n`;
}

/**
 * Format embeds for a post (extracted to a helper function)
 */
function formatEmbeds(post: AppBskyFeedDefs.PostView, indentation: string = '', detail: Detail = 'full'): string {
  let result = '';
  const compact = detail === 'compact';
  
  // An embed without a $type, or of a type not handled below, renders as
  // nothing; the rest of the post is unaffected.
  if (post.embed && typeof post.embed.$type === 'string') {
    // Images
    if (post.embed.$type === 'app.bsky.embed.images#view') {
      const imagesEmbed = post.embed as AppBskyEmbedImages.View;
      if (imagesEmbed.images) {
        imagesEmbed.images.forEach((image) => {
          if (compact) {
            // The alt text alone: the CDN URLs are long and rarely useful to read.
            result += `<embed type="image">${escapeText(image.alt || '')}</embed>\n`;
            return;
          }
          result += `${indentation}\n${indentation}<embed type="image">\n`;
          result += `${indentation}  Image description: "${escapeText(image.alt || 'No description provided')}"\n`;
          result += `${indentation}  Image URL: ${escapeText(image.fullsize || image.thumb || '')}\n`;
          result += `${indentation}</embed>\n`;
        });
      }
    } 
    // External links
    else if (post.embed.$type === 'app.bsky.embed.external#view') {
      const externalEmbed = post.embed as AppBskyEmbedExternal.View;
      if (externalEmbed.external && compact) {
        result += `<embed type="link">\nTitle: "${escapeText(externalEmbed.external.title)}"\nURL: ${escapeText(externalEmbed.external.uri)}\n</embed>\n`;
      } else if (externalEmbed.external) {
        result += `${indentation}\n${indentation}<embed type="link">\n`;
        result += `${indentation}  Title: "${escapeText(externalEmbed.external.title)}"\n`;
        result += `${indentation}  URL: ${escapeText(externalEmbed.external.uri)}\n`;
        result += `${indentation}  Description: "${escapeText(externalEmbed.external.description)}"\n`;
        result += `${indentation}</embed>\n`;
      }
    }
    // Videos
    else if (post.embed.$type.includes('video')) {
      const videoEmbed = post.embed as AppBskyEmbedVideo.View;
      if (compact) {
        result += `<embed type="video">${escapeText(videoEmbed.alt || '')}</embed>\n`;
        return result;
      }
      result += `${indentation}\n${indentation}<embed type="video">\n`;
      if (videoEmbed.thumbnail) {
        result += `${indentation}  Thumbnail: ${escapeText(videoEmbed.thumbnail)}\n`;
      }
      if (videoEmbed.playlist) {
        result += `${indentation}  Playlist: ${escapeText(videoEmbed.playlist)}\n`;
      }
      result += `${indentation}</embed>\n`;
    }
  }
  
  return result;
}

/**
 * Arrange a page of feed items into trees, by item position.
 *
 * A reply nests under its parent when the parent is in the page; anything
 * else is a root. Every item gets exactly one place, whatever the page
 * holds:
 * - A post can appear more than once (as the original and as one or more
 *   reposts). Each appearance is its own item and keeps its own place;
 *   replies to that post nest under its first appearance only, so they are
 *   not repeated.
 * - A reply whose parent, root or any link of the chain in between is not in
 *   the page is a root, rendered at its own position.
 * - A record that replies to itself is a root.
 * - Malformed data can make replies point at each other in a loop. The loop
 *   is cut at its earliest item in feed order, which becomes a root carrying
 *   the rest.
 *
 * Roots and each post's replies keep feed order.
 */
function arrangeFeed(feedItems: AppBskyFeedDefs.FeedViewPost[]): { roots: number[]; children: number[][] } {
  const count = feedItems.length;
  const firstIndexByUri = new Map<string, number>();
  feedItems.forEach((feedItem, index) => {
    const uri = itemUri(feedItem);
    if (uri && !firstIndexByUri.has(uri)) firstIndexByUri.set(uri, index);
  });

  const parentOf = feedItems.map(feedItem => {
    const parentUri = parentUriOf(feedItem);
    if (!parentUri || parentUri === itemUri(feedItem)) return -1;
    return firstIndexByUri.get(parentUri) ?? -1;
  });

  // Cut loops: walk up from each item; reaching an item already on the
  // current path means the path closed into a loop.
  const ON_PATH = 1;
  const DONE = 2;
  const state = new Uint8Array(count);
  for (let start = 0; start < count; start++) {
    const path: number[] = [];
    let current = start;
    while (current !== -1 && state[current] === 0) {
      state[current] = ON_PATH;
      path.push(current);
      current = parentOf[current];
    }
    if (current !== -1 && state[current] === ON_PATH) {
      const loop = path.slice(path.indexOf(current));
      parentOf[Math.min(...loop)] = -1;
    }
    for (const index of path) state[index] = DONE;
  }

  const roots: number[] = [];
  const children: number[][] = feedItems.map(() => []);
  for (let index = 0; index < count; index++) {
    if (parentOf[index] === -1) roots.push(index);
    else children[parentOf[index]].push(index);
  }
  return { roots, children };
}

export type Detail = 'full' | 'compact';

/**
 * - `detail`: `full` (the default) is the format described in
 *   POST_FORMAT_SPEC.md. `compact` shows the same posts in the same places
 *   with less markup: no `bsky_url`, engagement as attributes, no
 *   `reply_to` on a reply nested in its parent, no media URLs, and no
 *   indentation or blank lines.
 */
export interface RenderOptions {
  detail?: Detail;
}

/**
 * Preprocess multiple posts into the XML format defined in the spec.
 *
 * Every item passed in is rendered exactly once. A reply whose parent is in
 * the page is nested in that post's `<replies>`; any other item is a
 * top-level entry at its own position in the feed, and a reply among them
 * whose parent is nowhere in the output carries `parent_shown="false"`. An
 * item that cannot be rendered becomes an `<unrendered_post>` placeholder.
 */
export function preprocessPosts(feedItems: AppBskyFeedDefs.FeedViewPost[], options: RenderOptions = {}): string {
  const detail = options.detail ?? 'full';
  
  const { roots, children } = arrangeFeed(feedItems);
  const presentUris = new Set(feedItems.map(itemUri).filter(uri => uri !== undefined));
  
  // An item that cannot be rendered becomes a placeholder in its own place;
  // its replies, rendered first, still nest inside that placeholder.
  const render = (index: number, nested: boolean): string => {
    const feedItem = feedItems[index];
    const parentUri = parentUriOf(feedItem);
    return formatPostOrPlaceholder(feedItem, {
      parentShown: parentUri !== undefined && presentUris.has(parentUri),
      replies: children[index].map(child => render(child, true)),
      nested,
      detail,
    });
  };
  
  if (detail === 'compact') {
    return ['<posts>', ...roots.map(index => render(index, false)), '</posts>'].join('\n');
  }
  
  let result = '<posts>\n';
  for (const index of roots) {
    result += render(index, false) + '\n\n';
  }
  
  // Remove trailing newlines and add closing tag
  result = result.trimEnd() + '\n</posts>';
  
  return result;
}

// For backward compatibility
export function preprocessPost(feedItem: AppBskyFeedDefs.FeedViewPost): string {
  return formatPostOrPlaceholder(feedItem);
}

// For backward compatibility
export function formatFeed(feed: { items: AppBskyFeedDefs.FeedViewPost[] }): string {
  return preprocessPosts(feed.items);
}

/**
 * Format a post thread according to our format spec
 */
export function formatPostThread(threadView: any): string {
  // Start building the posts XML container
  let output = "<posts>\n";
  
  // Check if this post has parents that we need to process first
  if (threadView.parent) {
    // We need to find the root of the conversation by traversing parent references
    let currentThreadView = threadView;
    const parentChain = [];
    
    // Collect all parents in the chain (including the original post)
    parentChain.push(threadView);
    while (currentThreadView.parent) {
      parentChain.unshift(currentThreadView.parent); // Add parents to the front to maintain hierarchy
      currentThreadView = currentThreadView.parent;
    }
    
    // Mark the originally requested post
    threadView.isRequestedPost = true;
    
    // Since we've collected the entire chain, process the root which is the first element
    output += processThreadViewPostChain(parentChain, 0);
  } else {
    // No parents, just process the given thread
    // Mark this as the requested post
    threadView.isRequestedPost = true;
    output += processThreadViewPost(threadView, 0);
  }
  
  // Close the posts container
  output += "</posts>";
  
  return output;
}

/**
 * Process a chain of posts with parent-child relationships
 * This is used for the parent chain in getPostThread response
 */
function processThreadViewPostChain(postChain: any[], indentLevel: number): string {
  if (!postChain || !postChain.length) {
    return '';
  }
  
  // Start with the root post
  const rootPost = postChain[0];
  const indent = '  '.repeat(indentLevel);
  let output = '';
  
  try {
    const post = rootPost.post;
    if (!post) return '';
    
    // Determine post type (standalone, reply, quote)
    const record = post.record;
    if (!record) {
      console.error('Record missing for post:', post.uri);
      return '';
    }
    
    const isReply = record.reply != null;
    const isQuote = post.embed?.$type === 'app.bsky.embed.record#view';
    
    let postType = 'standalone';
    if (isReply) postType = 'reply';
    if (isQuote) {
      postType = isReply ? 'reply,quote' : 'quote';
    }
    
    // Check for required fields
    if (!post.uri) {
      console.error('URI missing for post');
      return '';
    }
    
    if (!post.author || !post.author.handle) {
      console.error('Author or handle missing for post:', post.uri);
      return '';
    }
    
    // Start building post tag attributes
    let postAttrs = xmlAttrs([
      ['type', postType],
      ['uri', post.uri],
      ['bsky_url', `https://bsky.app/profile/${post.author.handle}/post/${post.uri.split('/').pop()}`],
      ['author_name', post.author.displayName || post.author.handle],
      ['author_handle', post.author.handle],
      ['posted_at', new Date(post.indexedAt || record.createdAt).toLocaleString()],
    ]);
    
    // Add reply_to attribute if it's a reply
    if (isReply && record.reply && record.reply.parent && record.reply.parent.uri) {
      postAttrs += ` ${xmlAttrs([['reply_to', record.reply.parent.uri]])}`;
    }
    
    // If this is the originally requested post, mark it
    if (rootPost.isRequestedPost) {
      postAttrs += ` requested="true"`;
    }
    
    // Format the post opening tag with all attributes
    output += `${indent}<post ${postAttrs}>\n`;
    
    // Add content, using facetsToMarkdown to properly handle links, mentions, hashtags
    output += `${indent}  <content>\n${indent}    ${facetsToContent(record.text || '', record.facets)}\n${indent}  </content>\n`;
    
    // Add quoted post if present
    if (isQuote && post.embed && post.embed.record) {
      const quoted = post.embed.record;
      if (quoted.uri && quoted.author && quoted.author.handle) {
        output += `${indent}  <quoted_post ${xmlAttrs([
          ['uri', quoted.uri],
          ['bsky_url', `https://bsky.app/profile/${quoted.author.handle}/post/${quoted.uri.split('/').pop()}`],
          ['author_name', quoted.author.displayName || quoted.author.handle],
          ['author_handle', quoted.author.handle],
          ['posted_at', new Date(quoted.indexedAt || Date.now()).toLocaleString()],
        ])}>\n`;
        
        // Use facetsToMarkdown for quoted content as well
        output += `${indent}    <content>\n${indent}      ${facetsToContent((quoted.value && quoted.value.text) || '', (quoted.value && quoted.value.facets) || [])}\n${indent}    </content>\n`;
        
        // Add engagement metrics for quoted post
        if (quoted.likeCount || quoted.repostCount || quoted.replyCount) {
          output += `${indent}    Engagement: ${quoted.likeCount || 0} likes, ${quoted.repostCount || 0} reposts, ${quoted.replyCount || 0} replies`;
          if (quoted.quoteCount) output += `, ${quoted.quoteCount} quotes`;
          output += '\n';
        }
        
        output += `${indent}  </quoted_post>\n`;
      }
    }
    
    // Add embeds if present
    if (post.embed && post.embed.$type !== 'app.bsky.embed.record#view') {
      // Handle images
      if (post.embed.$type === 'app.bsky.embed.images#view') {
        const images = post.embed.images || [];
        for (const image of images) {
          if (!image) continue;
          output += `${indent}  <embed type="image">\n`;
          if (image.alt) {
            output += `${indent}    Image description: "${escapeText(image.alt)}"\n`;
          }
          if (image.fullsize || image.thumb) {
            output += `${indent}    URL: ${escapeText(image.fullsize || image.thumb)}\n`;
          }
          output += `${indent}  </embed>\n`;
        }
      }
      // Handle external links
      else if (post.embed.$type === 'app.bsky.embed.external#view' && post.embed.external) {
        output += `${indent}  <embed type="link">\n`;
        if (post.embed.external.title) {
          output += `${indent}    Title: "${escapeText(post.embed.external.title)}"\n`;
        }
        if (post.embed.external.uri) {
          output += `${indent}    URL: ${escapeText(post.embed.external.uri)}\n`;
        }
        if (post.embed.external.description) {
          output += `${indent}    Description: "${escapeText(post.embed.external.description)}"\n`;
        }
        if (post.embed.external.thumb) {
          output += `${indent}    Thumbnail: ${escapeText(post.embed.external.thumb)}\n`;
        }
        output += `${indent}  </embed>\n`;
      }
      // Handle videos
      else if (post.embed.$type === 'app.bsky.embed.video#view' && post.embed.video) {
        output += `${indent}  <embed type="video">\n`;
        if (post.embed.video.alt) {
          output += `${indent}    Video description: ${escapeText(post.embed.video.alt)}\n`;
        }
        if (post.embed.video.thumb) {
          output += `${indent}    Thumbnail: ${escapeText(post.embed.video.thumb)}\n`;
        }
        if (post.embed.video.url) {
          output += `${indent}    URL: ${escapeText(post.embed.video.url)}\n`;
        }
        output += `${indent}  </embed>\n`;
      }
    }
    
    // Add engagement metrics
    if (post.likeCount || post.repostCount || post.replyCount) {
      output += `${indent}  Engagement: ${post.likeCount || 0} likes, ${post.repostCount || 0} reposts, ${post.replyCount || 0} replies`;
      if (post.quoteCount) output += `, ${post.quoteCount} quotes`;
      output += '\n';
    }
    
    // Handle replies: first check normal replies array
    if (rootPost.replies && Array.isArray(rootPost.replies) && rootPost.replies.length > 0) {
      output += `${indent}  <replies>\n`;
      for (const reply of rootPost.replies) {
        output += processThreadViewPost(reply, indentLevel + 2);
      }
      output += `${indent}  </replies>\n`;
    } 
    // If this is not the last post in the chain, add the next post as a reply
    else if (postChain.length > 1) {
      output += `${indent}  <replies>\n`;
      const remainingChain = postChain.slice(1);
      output += processThreadViewPostChain(remainingChain, indentLevel + 2);
      output += `${indent}  </replies>\n`;
    }
    
    output += `${indent}</post>\n`;
  } catch (error) {
    console.error(`Error processing post chain: ${error instanceof Error ? error.message : String(error)}`);
    return ''; // Skip this post if there's an error
  }
  
  return output;
}

/**
 * Process a single post and all of its replies in the thread
 */
export function processThreadViewPost(threadViewPost: any, indentLevel: number): string {
  if (!threadViewPost || threadViewPost.$type !== 'app.bsky.feed.defs#threadViewPost') {
    return '';
  }
  
  const post = threadViewPost.post;
  if (!post) return '';
  
  const indent = '  '.repeat(indentLevel);
  let output = '';
  
  try {
    // Determine post type (standalone, reply, quote)
    const record = post.record;
    if (!record) {
      console.error('Record missing for post:', post.uri);
      return '';
    }
    
    const isReply = record.reply != null;
    const isQuote = post.embed?.$type === 'app.bsky.embed.record#view';
    
    let postType = 'standalone';
    if (isReply) postType = 'reply';
    if (isQuote) {
      postType = isReply ? 'reply,quote' : 'quote';
    }
    
    // Check for required fields
    if (!post.uri) {
      console.error('URI missing for post');
      return '';
    }
    
    if (!post.author || !post.author.handle) {
      console.error('Author or handle missing for post:', post.uri);
      return '';
    }
    
    // Start building post tag attributes
    let postAttrs = xmlAttrs([
      ['type', postType],
      ['uri', post.uri],
      ['bsky_url', `https://bsky.app/profile/${post.author.handle}/post/${post.uri.split('/').pop()}`],
      ['author_name', post.author.displayName || post.author.handle],
      ['author_handle', post.author.handle],
      ['posted_at', new Date(post.indexedAt || record.createdAt).toLocaleString()],
    ]);
    
    // Add reply_to attribute if it's a reply
    if (isReply && record.reply && record.reply.parent && record.reply.parent.uri) {
      postAttrs += ` ${xmlAttrs([['reply_to', record.reply.parent.uri]])}`;
    }
    
    // If this is the originally requested post, mark it
    if (threadViewPost.isRequestedPost) {
      postAttrs += ` requested="true"`;
    }
    
    // Format the post opening tag with all attributes
    output += `${indent}<post ${postAttrs}>\n`;
    
    // Add content, using facetsToMarkdown to properly handle links, mentions, hashtags
    output += `${indent}  <content>\n${indent}    ${facetsToContent(record.text || '', record.facets)}\n${indent}  </content>\n`;
    
    // Add quoted post if present
    if (isQuote && post.embed && post.embed.record) {
      const quoted = post.embed.record;
      if (quoted.uri && quoted.author && quoted.author.handle) {
        output += `${indent}  <quoted_post ${xmlAttrs([
          ['uri', quoted.uri],
          ['bsky_url', `https://bsky.app/profile/${quoted.author.handle}/post/${quoted.uri.split('/').pop()}`],
          ['author_name', quoted.author.displayName || quoted.author.handle],
          ['author_handle', quoted.author.handle],
          ['posted_at', new Date(quoted.indexedAt || Date.now()).toLocaleString()],
        ])}>\n`;
        
        // Use facetsToMarkdown for quoted content as well
        output += `${indent}    <content>\n${indent}      ${facetsToContent((quoted.value && quoted.value.text) || '', (quoted.value && quoted.value.facets) || [])}\n${indent}    </content>\n`;
        
        // Add engagement metrics for quoted post
        if (quoted.likeCount || quoted.repostCount || quoted.replyCount) {
          output += `${indent}    Engagement: ${quoted.likeCount || 0} likes, ${quoted.repostCount || 0} reposts, ${quoted.replyCount || 0} replies`;
          if (quoted.quoteCount) output += `, ${quoted.quoteCount} quotes`;
          output += '\n';
        }
        
        output += `${indent}  </quoted_post>\n`;
      }
    }
    
    // Add embeds if present
    if (post.embed && post.embed.$type !== 'app.bsky.embed.record#view') {
      // Handle images
      if (post.embed.$type === 'app.bsky.embed.images#view') {
        const images = post.embed.images || [];
        for (const image of images) {
          if (!image) continue;
          output += `${indent}  <embed type="image">\n`;
          if (image.alt) {
            output += `${indent}    Image description: "${escapeText(image.alt)}"\n`;
          }
          if (image.fullsize || image.thumb) {
            output += `${indent}    URL: ${escapeText(image.fullsize || image.thumb)}\n`;
          }
          output += `${indent}  </embed>\n`;
        }
      }
      // Handle external links
      else if (post.embed.$type === 'app.bsky.embed.external#view' && post.embed.external) {
        output += `${indent}  <embed type="link">\n`;
        if (post.embed.external.title) {
          output += `${indent}    Title: "${escapeText(post.embed.external.title)}"\n`;
        }
        if (post.embed.external.uri) {
          output += `${indent}    URL: ${escapeText(post.embed.external.uri)}\n`;
        }
        if (post.embed.external.description) {
          output += `${indent}    Description: "${escapeText(post.embed.external.description)}"\n`;
        }
        if (post.embed.external.thumb) {
          output += `${indent}    Thumbnail: ${escapeText(post.embed.external.thumb)}\n`;
        }
        output += `${indent}  </embed>\n`;
      }
      // Handle videos
      else if (post.embed.$type === 'app.bsky.embed.video#view' && post.embed.video) {
        output += `${indent}  <embed type="video">\n`;
        if (post.embed.video.alt) {
          output += `${indent}    Video description: ${escapeText(post.embed.video.alt)}\n`;
        }
        if (post.embed.video.thumb) {
          output += `${indent}    Thumbnail: ${escapeText(post.embed.video.thumb)}\n`;
        }
        if (post.embed.video.url) {
          output += `${indent}    URL: ${escapeText(post.embed.video.url)}\n`;
        }
        output += `${indent}  </embed>\n`;
      }
    }
    
    // Add engagement metrics
    if (post.likeCount || post.repostCount || post.replyCount) {
      output += `${indent}  Engagement: ${post.likeCount || 0} likes, ${post.repostCount || 0} reposts, ${post.replyCount || 0} replies`;
      if (post.quoteCount) output += `, ${post.quoteCount} quotes`;
      output += '\n';
    }
    
    // Process replies recursively if present
    if (threadViewPost.replies && Array.isArray(threadViewPost.replies) && threadViewPost.replies.length > 0) {
      output += `${indent}  <replies>\n`;
      for (const reply of threadViewPost.replies) {
        output += processThreadViewPost(reply, indentLevel + 2);
      }
      output += `${indent}  </replies>\n`;
    }
    
    output += `${indent}</post>\n`;
  } catch (error) {
    console.error(`Error processing post: ${error instanceof Error ? error.message : String(error)}`);
    return ''; // Skip this post if there's an error
  }
  
  return output;
}


