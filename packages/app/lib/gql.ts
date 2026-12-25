/**
 * Lightweight client-side GraphQL fetch helper.
 */
import { setApiOnline } from './apiStatus';
import { apiUrl } from './apiUrl';

/** Timeout in ms for GraphQL fetches. The server is on localhost/LAN so it
 * responds in <100ms when reachable. 4s is generous for cold starts but fast
 * enough to avoid hanging on mobile networks when the home server is
 * unreachable (TCP timeouts on 5G can exceed 60s). */
const GQL_TIMEOUT = 4000;
const GQL_TIMEOUT_LONG = 60000;

export interface GqlOptions {
  /** Timeout in ms, for the few queries that are heavy by design (one that
   * reads every recipe's ingredient lines takes seconds on a Pi Zero). The
   * default stays short so an unreachable server is noticed quickly. */
  timeout?: number;
}

export async function gql<T = unknown>(
  query: string,
  variables?: Record<string, unknown>,
  options?: GqlOptions,
): Promise<T> {
  let res: Response;
  const isMutation = query.trimStart().startsWith('mutation');
  const controller = new AbortController();
  const timeout = options && options.timeout ? options.timeout : isMutation ? GQL_TIMEOUT_LONG : GQL_TIMEOUT;
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    res = await fetch(apiUrl('/graphql'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query, variables }),
      signal: controller.signal,
    });
  } catch (err) {
    // Network failure or timeout — API is unreachable (e.g. phone at grocery store, Mac Mini at home)
    setApiOnline(false);
    throw err;
  } finally {
    clearTimeout(timer);
  }

  // Fetch succeeded — API is reachable regardless of GraphQL errors
  setApiOnline(true);

  const json = await res.json() as { data?: T; errors?: { message: string }[] };

  if (json.errors?.length) {
    throw new Error(json.errors.map((e) => e.message).join('; '));
  }

  return json.data as T;
}
