const TEAMS_HOST = /(^|\.)teams\.(microsoft\.com|live\.com|cloud\.microsoft)$/i;

/**
 * Validates a Teams join link pasted into the dashboard. Accepts the classic
 * /l/meetup-join/... links and the short /meet/<id>?p=<passcode> links. Returns the trimmed
 * link or throws with a message suitable for the dashboard.
 */
export function parseMeetingLink(input) {
  const text = String(input ?? '').trim();
  if (!text) throw new Error('Paste a Teams meeting join link.');
  let url;
  try {
    url = new URL(text);
  } catch {
    throw new Error('That is not a valid URL. Paste the full Teams meeting join link.');
  }
  if (url.protocol !== 'https:' || !TEAMS_HOST.test(url.hostname)) {
    throw new Error('Use a Teams meeting link (https://teams.microsoft.com/...).');
  }
  if (url.pathname.startsWith('/l/meetup-join/')) return text;
  if (/^\/meet\/\d+\/?$/.test(url.pathname)) {
    if (!url.searchParams.get('p')) throw new Error('This /meet/ link is missing its passcode (?p=...). Copy the full join link.');
    return text;
  }
  throw new Error('This is not a Teams meeting join link. Use "Copy join link" from the meeting.');
}
