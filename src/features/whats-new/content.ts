/** The latest news. Changing `version` makes the sheet come up once more for everyone (useWhatsNew). */
export const WHATS_NEW = {
  /** Version code, as in lib/bible/licensed.ts. Announcements name it to open this sheet (announce.ts --open). */
  version: 'nlt',
  name: 'New Living Translation',
  title: 'New: the New Living Translation',
  body: 'Read the Bible in clear, everyday English. The NLT is part of Easy Bible Premium.',
  premiumBody: 'Read the Bible in clear, everyday English. The NLT is included in your Premium.',
  also: 'Also new, and free for everyone: the Berean Standard Bible.',
} as const;
