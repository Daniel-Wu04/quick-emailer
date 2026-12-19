// The sign-offs: labelled endings a person types once, kept in this browser, and one of which can be added to the end of an email.
// Emails are plain text, so a sign-off is plain lines.

/** The most characters a sign-off can hold. */
export const SIGN_OFF_MAX_LENGTH = 2000;

/** The most characters a sign-off label can hold. */
export const SIGN_OFF_LABEL_MAX_LENGTH = 40;

/** The most sign-offs one person can save. */
export const SIGN_OFF_MAX_COUNT = 20;

/** One saved sign-off. */
export type SavedSignOff = { id: string; label: string; text: string };

/** Every saved sign-off, and which one was chosen last (null for none). */
export type SignOffStore = { items: SavedSignOff[]; selectedId: string | null };

/** The outcome of saving a sign-off: the new store, or a message to show the person. */
export type SignOffSaveResult = { ok: true; store: SignOffStore } | { ok: false; error: string };

function listKey(userId: string | null): string {
  return `quick-emailer.sign-offs.${userId ?? 'demo'}`;
}

function oldKey(userId: string | null): string {
  return `quick-emailer.sign-off.${userId ?? 'demo'}`;
}

function emptyStore(): SignOffStore {
  return { items: [], selectedId: null };
}

/** Reads the saved sign-offs (carrying over the single sign-off of the earlier build), or an empty store when there are none or storage is blocked. */
export function loadSignOffs(userId: string | null): SignOffStore {
  try {
    const raw = window.localStorage.getItem(listKey(userId));
    if (raw !== null) {
      const parsed: unknown = JSON.parse(raw);
      if (typeof parsed !== 'object' || parsed === null || !Array.isArray((parsed as { items?: unknown }).items)) return emptyStore();
      const { items: rawItems, selectedId } = parsed as { items: unknown[]; selectedId?: unknown };
      const items: SavedSignOff[] = [];
      for (const entry of rawItems) {
        if (items.length >= SIGN_OFF_MAX_COUNT) break;
        if (typeof entry !== 'object' || entry === null) continue;
        const { id, label, text } = entry as { id?: unknown; label?: unknown; text?: unknown };
        if (typeof id !== 'string' || id === '' || typeof label !== 'string' || typeof text !== 'string') continue;
        items.push({ id, label: label.slice(0, SIGN_OFF_LABEL_MAX_LENGTH), text: text.slice(0, SIGN_OFF_MAX_LENGTH) });
      }
      return { items, selectedId: typeof selectedId === 'string' && items.some((item) => item.id === selectedId) ? selectedId : null };
    }
    const oldText = window.localStorage.getItem(oldKey(userId));
    if (oldText !== null && oldText.trim() !== '') {
      const id = crypto.randomUUID();
      const store: SignOffStore = { items: [{ id, label: 'My sign-off', text: oldText.slice(0, SIGN_OFF_MAX_LENGTH) }], selectedId: id };
      window.localStorage.setItem(listKey(userId), JSON.stringify(store));
      window.localStorage.removeItem(oldKey(userId));
      return store;
    }
    return emptyStore();
  } catch {
    return emptyStore();
  }
}

/** Saves every sign-off and the last choice. Storage errors are ignored. */
export function saveSignOffs(userId: string | null, store: SignOffStore): void {
  try {
    window.localStorage.setItem(listKey(userId), JSON.stringify(store));
  } catch {
    // Storage is blocked or full: the sign-offs just will not be remembered.
  }
}

/** Chooses which sign-off the email uses (null for none); an id that is not in the store counts as none. */
export function selectSignOff(store: SignOffStore, id: string | null): SignOffStore {
  return { items: store.items, selectedId: id !== null && store.items.some((item) => item.id === id) ? id : null };
}

/** Adds a sign-off titled "New sign-off" (numbered when that title is taken) with empty text and chooses it, or returns the reason it was refused. */
export function createSignOff(store: SignOffStore): SignOffSaveResult {
  if (store.items.length >= SIGN_OFF_MAX_COUNT) return { ok: false, error: 'You can save up to 20 sign-offs. Delete one first.' };
  const taken = new Set(store.items.map((item) => item.label.toLowerCase()));
  let label = 'New sign-off';
  for (let number = 2; taken.has(label.toLowerCase()); number += 1) label = `New sign-off ${number}`;
  const id = crypto.randomUUID();
  return { ok: true, store: { items: [...store.items, { id, label, text: '' }], selectedId: id } };
}

/** Gives a sign-off a new title, or returns the reason the title was refused (empty, or already used by another sign-off). */
export function renameSignOff(store: SignOffStore, id: string, label: string): SignOffSaveResult {
  const next = label.trim().slice(0, SIGN_OFF_LABEL_MAX_LENGTH);
  if (next === '') return { ok: false, error: 'A sign-off needs a title.' };
  if (store.items.some((item) => item.id !== id && item.label.toLowerCase() === next.toLowerCase())) {
    return { ok: false, error: 'Another sign-off already has this title.' };
  }
  return { ok: true, store: { items: store.items.map((item) => (item.id === id ? { id: item.id, label: next, text: item.text } : item)), selectedId: store.selectedId } };
}

/** Replaces the text of one sign-off, cut to the longest text allowed. */
export function setSignOffText(store: SignOffStore, id: string, text: string): SignOffStore {
  return { items: store.items.map((item) => (item.id === id ? { id: item.id, label: item.label, text: text.slice(0, SIGN_OFF_MAX_LENGTH) } : item)), selectedId: store.selectedId };
}

/** Removes a sign-off, and clears the last choice when it was that one. */
export function deleteSignOff(store: SignOffStore, id: string): SignOffStore {
  return { items: store.items.filter((item) => item.id !== id), selectedId: store.selectedId === id ? null : store.selectedId };
}

/** Puts the sign-off one blank line after the message, or returns the message untouched when the sign-off is empty. */
export function joinSignOff(message: string, signOff: string): string {
  if (signOff.trim() === '') return message;
  return message.trimEnd() + '\n\n' + signOff.trim();
}
