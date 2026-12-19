/** What the person is told when the Worker says their account is not on the list of people who may use the tool. */
export const ACCESS_ENDED_MESSAGE = 'This account no longer has access to Quick Emailer.';

/** The Worker refused a call because the account is not on the list; the page signs the person out when it sees one. */
export class AccessEndedError extends Error {}

/** The Worker answers under /api on the same address the pages are served from. */
export function apiUrl(path: string) {
  return `/api${path}`;
}

export async function responseError(response: Response, fallback: string) {
  const body = await response.json().catch(() => null) as { detail?: string; code?: string } | null;
  if (response.status === 403 && body?.code === 'not_listed') return new AccessEndedError(ACCESS_ENDED_MESSAGE);
  return new Error(body?.detail || fallback);
}
