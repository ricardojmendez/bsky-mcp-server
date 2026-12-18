/**
 * The Bluesky client checks every response against the lexicons it was
 * built with and throws "The server gave an invalid response and may be
 * out of date." when one item does not fit. For a feed that turns a single
 * odd post into a lost page of up to 100, and retrying cannot help because
 * the same page fails the same way.
 *
 * The response itself arrived intact and the error carries it, so hand it
 * back instead. The renderers already cope with items they cannot read.
 */

interface CallableAgent {
  call: (...args: any[]) => Promise<any>;
  /** The client's lexicons; used to tell what a response must contain. */
  lex?: { getDef?: (nsid: string) => unknown };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object"
    && Object.getPrototypeOf(value) === Object.prototype;
}

/**
 * Whether `body` still has the outline `nsid` promises: a read-only query
 * whose output is an object, with every required top-level field present
 * and every top-level array really an array. Anything else (a write, an
 * unknown method, an error body or an HTML page served with status 200)
 * keeps failing as before.
 */
function hasExpectedOutline(agent: CallableAgent, nsid: unknown, body: unknown): body is Record<string, unknown> {
  if (typeof nsid !== "string" || !isPlainObject(body)) return false;
  let def: any;
  try {
    def = agent.lex?.getDef?.(nsid);
  } catch {
    return false;
  }
  const schema = def?.type === "query" ? def.output?.schema : undefined;
  if (schema?.type !== "object" || !isPlainObject(schema.properties)) return false;
  const required: unknown[] = Array.isArray(schema.required) ? schema.required : [];
  if (!required.every(key => typeof key === "string" && body[key] !== undefined)) return false;
  return Object.entries(schema.properties).every(([key, prop]) =>
    (prop as { type?: unknown })?.type !== "array" || body[key] === undefined || Array.isArray(body[key]));
}

/** Duck-typed XRPCInvalidResponseError; @atproto/xrpc is not a declared dependency. */
function isInvalidResponseError(error: unknown): error is Error & { responseBody: unknown; validationError?: { message?: unknown } } {
  return error instanceof Error && "validationError" in error && "responseBody" in error;
}

/**
 * Make this one `agent` return query responses its lexicon check rejects,
 * as long as they keep the expected outline, and log what was rejected.
 * Every other failure still throws, and so does a rejected response to a
 * write. Returns the same agent; an agent derived from it later (`clone`,
 * `withProxy`) is not covered.
 */
export function acceptUnvalidatedResponses<T extends CallableAgent>(agent: T): T {
  const call = agent.call.bind(agent);
  agent.call = async (...args: any[]) => {
    try {
      return await call(...args);
    } catch (error) {
      if (!isInvalidResponseError(error) || !hasExpectedOutline(agent, args[0], error.responseBody)) {
        throw error;
      }
      console.error(`Accepting a ${args[0]} response the client's lexicon check rejected: ${String(error.validationError?.message)}`);
      return { success: true, headers: {}, data: error.responseBody };
    }
  };
  return agent;
}
