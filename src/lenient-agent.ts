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
}

/** Duck-typed XRPCInvalidResponseError; @atproto/xrpc is not a declared dependency. */
function unvalidatedBody(error: unknown): Record<string, unknown> | undefined {
  if (!(error instanceof Error) || !("validationError" in error) || !("responseBody" in error)) {
    return undefined;
  }
  const body = (error as { responseBody: unknown }).responseBody;
  return body !== null && typeof body === "object" && !Array.isArray(body)
    ? body as Record<string, unknown>
    : undefined;
}

/**
 * Make `agent` return responses its lexicon check rejects, logging what was
 * rejected. Every other failure still throws. Returns the same agent.
 */
export function acceptUnvalidatedResponses<T extends CallableAgent>(agent: T): T {
  const call = agent.call.bind(agent);
  agent.call = async (...args: any[]) => {
    try {
      return await call(...args);
    } catch (error) {
      const body = unvalidatedBody(error);
      if (body === undefined) throw error;
      const reason = (error as { validationError?: { message?: unknown } }).validationError?.message;
      console.error(`Accepting a ${String(args[0])} response the client's lexicon check rejected: ${String(reason)}`);
      return { success: true, headers: {}, data: body };
    }
  };
  return agent;
}
