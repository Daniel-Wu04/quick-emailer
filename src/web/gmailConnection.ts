// Talks to the Worker about the Gmail connection: whether it exists, starting it at Google, and ending it.
import { apiUrl, responseError } from './api';

/** Whether the signed-in person has connected Gmail, and which address. */
export type GmailStatus = { connected: boolean; email: string | null };
/** How a trip to Google's permission page ended, as the Worker reports it in the page address. */
export type GmailReturn = 'connected' | 'cancelled' | 'invalid' | 'no_permission' | 'failed';

const RETURN_VALUES: readonly GmailReturn[] = ['connected', 'cancelled', 'invalid', 'no_permission', 'failed'];

/** What to tell the person for each way the trip to Google can end. */
export const GMAIL_RETURN_MESSAGES: Record<GmailReturn, string> = {
  connected: 'Gmail connected.',
  cancelled: 'Connecting was cancelled at Google. Nothing changed.',
  invalid: 'That connection attempt expired. Try again.',
  no_permission: 'Google did not give permission to send email. Connect again and leave “Send email on your behalf” ticked.',
  failed: 'Gmail could not be connected. Try again.',
};

function authHeaders(accessToken: string) {
  return { Authorization: `Bearer ${accessToken}` };
}

/** Reads `?gmail=<result>` from the page address and removes it, so a reload does not repeat the message. */
export function readGmailReturn(): GmailReturn | null {
  const url = new URL(window.location.href);
  const value = url.searchParams.get('gmail');
  if (value === null) return null;
  url.searchParams.delete('gmail');
  window.history.replaceState(null, '', `${url.pathname}${url.search}${url.hash}`);
  return RETURN_VALUES.find((item) => item === value) ?? null;
}

/** Asks the Worker whether Gmail is connected for this person. */
export async function fetchGmailStatus(accessToken: string): Promise<GmailStatus> {
  const response = await fetch(apiUrl('/google/status'), { headers: authHeaders(accessToken) });
  if (!response.ok) throw await responseError(response, 'Could not check the Gmail connection.');
  const body = await response.json() as { connected?: unknown; email?: unknown };
  return { connected: body.connected === true, email: typeof body.email === 'string' ? body.email : null };
}

/**
 * Opens Google's permission page. The tab is opened before the request, while the click still counts as the
 * person's own action, so the browser does not block it; if it is blocked anyway, this tab goes to Google instead.
 * Returns true when Google opened in a new tab, false when this tab is leaving.
 */
export async function startGmailConnect(accessToken: string): Promise<boolean> {
  const tab = window.open('', '_blank');
  try {
    const response = await fetch(apiUrl('/google/connect'), { method: 'POST', headers: authHeaders(accessToken) });
    if (!response.ok) throw await responseError(response, 'Could not start connecting Gmail.');
    const body = await response.json() as { url?: unknown };
    if (typeof body.url !== 'string' || !body.url.startsWith('https://accounts.google.com/')) {
      throw new Error('Could not start connecting Gmail.');
    }
    if (tab) {
      tab.opener = null;
      tab.location.href = body.url;
      return true;
    }
    window.location.assign(body.url);
    return false;
  } catch (error) {
    tab?.close();
    throw error;
  }
}

/** Removes the stored Gmail permission. `revoked` says whether Google confirmed withdrawing it too. */
export async function disconnectGmail(accessToken: string): Promise<{ revoked: boolean }> {
  const response = await fetch(apiUrl('/google/disconnect'), { method: 'POST', headers: authHeaders(accessToken) });
  if (!response.ok) throw await responseError(response, 'Could not disconnect Gmail.');
  const body = await response.json() as { revoked?: unknown };
  return { revoked: body.revoked === true };
}
