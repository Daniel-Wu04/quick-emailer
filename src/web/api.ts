const apiBaseUrl = (import.meta.env.VITE_API_BASE_URL?.trim() || '/api').replace(/\/$/, '');

/** What the person is told when the Worker says their account is not on the list of people who may use the tool. */
export const ACCESS_ENDED_MESSAGE = 'This account no longer has access to Quick Emailer.';

/** The Worker refused a call because the account is not on the list; the page signs the person out when it sees one. */
export class AccessEndedError extends Error {}

export function apiUrl(path: string) {
  return `${apiBaseUrl}${path}`;
}

export async function responseError(response: Response, fallback: string) {
  const body = await response.json().catch(() => null) as { detail?: string; code?: string } | null;
  if (response.status === 403 && body?.code === 'not_listed') return new AccessEndedError(ACCESS_ENDED_MESSAGE);
  return new Error(body?.detail || fallback);
}
