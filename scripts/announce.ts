// Send an announcement to every phone that asked for notifications.
//
//   deno run -A scripts/announce.ts --title "..." --body "..."            preview only: nothing is sent
//   deno run -A scripts/announce.ts --title "..." --body "..." --test     our own phones (push_tokens.is_test)
//   deno run -A scripts/announce.ts --title "..." --body "..." --send     everyone, once
//   deno run -A scripts/announce.ts --check                               15 minutes to 24 hours later: did it arrive?
//   add --open nlt                                                        a tap opens the news about that version
//
// If --send stops halfway (no internet, Expo down), run the same command again: only the phones it missed are
// tried. A phone that got it but wasn't written down in time shows the second one in place of the first.
//
// Runs on the owner's Mac with the Supabase CLI login, so no web address can send notifications.
// SUPABASE_BIN names the CLI. App Review 4.5.4: only people who agreed in the app are in push_tokens.

const EXPO = 'https://exp.host/--/api/v2/push';
/** Our app at Expo. Tokens of any other app don't belong in the list. */
const EXPERIENCE = '@shuttlementor/bible-friend';
/** Versions the app has news for (WHATS_NEW in the app's features/whats-new/content.ts). */
const NEWS = ['nlt'];

export type Message = {
  to: string;
  title: string;
  body: string;
  sound: 'default';
  ttl: number;
  collapseId?: string;
  data: Record<string, string>;
};
export type Ticket = { status: 'ok' | 'error'; id?: string; message?: string; details?: { error?: string } };

export type Command =
  | { do: 'check' }
  | { do: 'preview' | 'test' | 'send'; title: string; body: string; open: string | null };

/** What was asked for, or what's wrong with it. iOS cuts long notifications short on the lock screen. */
export function parse(args: string[]): Command | string {
  const values: Record<string, string> = {};
  const flags = new Set<string>();
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (['--title', '--body', '--open'].includes(a)) {
      const v = args[++i];
      if (v === undefined || v.startsWith('--') || !v.trim()) return `${a} needs a text after it.`;
      values[a] = v.trim();
    } else if (['--test', '--send', '--check'].includes(a)) flags.add(a);
    else return `I don't know "${a}".`;
  }
  if (flags.size > 1) return 'Choose one of --test, --send and --check.';
  if (flags.has('--check')) return { do: 'check' };
  const title = values['--title'];
  const body = values['--body'];
  if (!title || !body) return 'Both --title and --body are needed.';
  if (title.length > 50) return `The title is ${title.length} characters; keep it to 50.`;
  if (body.length > 170) return `The body is ${body.length} characters; keep it to 170.`;
  const open = values['--open']?.toLowerCase() ?? null;
  if (open && !NEWS.includes(open)) return `The app has no news about "${open}". Known: ${NEWS.join(', ')}.`;
  return { do: flags.has('--send') ? 'send' : flags.has('--test') ? 'test' : 'preview', title, body, open };
}

/** One message per phone, in groups of 100 (Expo's limit). */
export function batches(tokens: string[], message: Omit<Message, 'to' | 'sound' | 'ttl'>): Message[][] {
  const messages = [...new Set(tokens)].map((to): Message => ({ to, sound: 'default', ttl: 3 * 86400, ...message }));
  return Array.from({ length: Math.ceil(messages.length / 100) }, (_, i) => messages.slice(i * 100, i * 100 + 100));
}

/** Tickets come back in the order of the messages. `gone` = phones that no longer have the app. */
export function readTickets(tokens: string[], tickets: Ticket[]) {
  if (tickets.length !== tokens.length) throw new Error(`Expo answered ${tickets.length} of ${tokens.length} messages`);
  const accepted: { id: string; token: string }[] = [];
  const gone: string[] = [];
  const errors: string[] = [];
  tickets.forEach((t, i) => {
    if (t.status === 'ok' && t.id) accepted.push({ id: t.id, token: tokens[i] });
    else if (t.details?.error === 'DeviceNotRegistered') gone.push(tokens[i]);
    else errors.push(t.message ?? 'unknown error');
  });
  return { accepted, gone, errors };
}

/** Someone can sign up another app's token; Expo then refuses the whole group and says which are whose. */
export function strangers(answer: unknown): string[] {
  const errors = (answer as { errors?: { code?: string; details?: Record<string, string[]> }[] } | null)?.errors ?? [];
  const details = errors.find((e) => e.code === 'PUSH_TOO_MANY_EXPERIENCE_IDS')?.details ?? {};
  // Without ours in the answer we can't tell which ones are strangers.
  if (!details[EXPERIENCE]) return [];
  return Object.entries(details).flatMap(([app, tokens]) => (app === EXPERIENCE ? [] : tokens));
}

/** A Postgres text literal for any string. */
export const literal = (s: string): string => `'${s.replaceAll("'", "''")}'`;
const list = (tokens: string[]) => tokens.map(literal).join(', ');

async function sql<T>(query: string): Promise<T[]> {
  const file = await Deno.makeTempFile({ suffix: '.sql' });
  try {
    await Deno.writeTextFile(file, query);
    const { code, stdout, stderr } = await new Deno.Command(Deno.env.get('SUPABASE_BIN') ?? 'supabase', {
      args: ['db', 'query', '--linked', '--file', file, '--output', 'json'],
      cwd: new URL('..', import.meta.url).pathname, // the CLI knows which project this folder is linked to
      stdin: 'null',
    }).output();
    const out = new TextDecoder().decode(stdout);
    if (code !== 0) throw new Error(`database: ${new TextDecoder().decode(stderr).trim() || out}`);
    const start = out.search(/[[{]/);
    const parsed = start < 0 ? [] : JSON.parse(out.slice(start));
    return (Array.isArray(parsed) ? parsed : (parsed.rows ?? [])) as T[];
  } finally {
    await Deno.remove(file);
  }
}

class Refused extends Error {
  constructor(status: number, readonly answer: unknown) {
    super(`Expo ${status}: ${JSON.stringify(answer)}`);
  }
}

/** Busy (429) and broken (5xx) answers are tried again after 2, 8 and 32 seconds. */
async function expo<T>(path: string, body: unknown): Promise<T> {
  for (let wait = 2; ; wait *= 4) {
    const res = await fetch(`${EXPO}/${path}`, {
      method: 'POST',
      headers: { accept: 'application/json', 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    const answer = await res.json().catch(() => null);
    if (res.ok && answer?.data) return answer.data as T;
    if ((res.status !== 429 && res.status < 500) || wait > 32) throw new Refused(res.status, answer);
    await new Promise((r) => setTimeout(r, wait * 1000));
  }
}

const forget = async (tokens: string[]) => {
  if (tokens.length) await sql(`delete from public.push_tokens where token in (${list(tokens)})`);
};

async function deliver(messages: Message[]): Promise<ReturnType<typeof readTickets>> {
  try {
    return readTickets(messages.map((m) => m.to), await expo<Ticket[]>('send', messages));
  } catch (e) {
    const others = e instanceof Refused ? strangers(e.answer) : [];
    if (!others.length) throw e;
    await forget(others);
    console.log(`  removed ${others.length} sign-ups that belong to another app`);
    const ours = messages.filter((m) => !others.includes(m.to));
    return ours.length ? deliver(ours) : { accepted: [], gone: [], errors: [] };
  }
}

async function check() {
  const waiting = await sql<{ id: number; title: string; accepted: number; delivered: number; old: boolean }>(
    `select id, title, accepted, delivered, sent_at < now() - interval '24 hours' as old from public.announcements a
      where exists (select 1 from public.push_tokens p where p.announced = a.id and p.ticket is not null) order by id`,
  );
  if (!waiting.length) return console.log('Nothing left to check.');
  for (const a of waiting) {
    const phones = await sql<{ token: string; ticket: string }>(
      `select token, ticket from public.push_tokens where announced = ${a.id} and ticket is not null`,
    );
    const gone: string[] = [];
    const errors: string[] = [];
    const settled: string[] = [];
    let arrived = 0;
    for (let i = 0; i < phones.length; i += 1000) {
      const part = phones.slice(i, i + 1000);
      const receipts = await expo<Record<string, Ticket>>('getReceipts', { ids: part.map((p) => p.ticket) });
      for (const p of part) {
        const r = receipts[p.ticket];
        // Expo keeps its answers for 24 hours; after that there is nothing left to wait for.
        if (r || a.old) settled.push(p.token);
        if (!r) continue;
        if (r.status === 'ok') arrived++;
        else if (r.details?.error === 'DeviceNotRegistered') gone.push(p.token);
        else errors.push(r.message ?? 'unknown error');
      }
    }
    if (settled.length) {
      await sql(
        `update public.announcements set delivered = delivered + ${arrived} where id = ${a.id};
         update public.push_tokens set ticket = null where announced = ${a.id} and token in (${list(settled)});`,
      );
    }
    await forget(gone);
    console.log(
      `"${a.title}": sent to ${a.accepted}, delivered ${a.delivered + arrived}. In this check: app removed ${gone.length}, ` +
        `failed ${errors.length}, no answer yet ${phones.length - settled.length}`,
    );
    for (const e of new Set(errors)) console.log(`  ${e}`);
  }
}

async function main(args: string[]) {
  const command = parse(args);
  if (typeof command === 'string') {
    console.error(command);
    Deno.exit(1);
  }
  if (command.do === 'check') return check();
  const { title, body, open } = command;
  const data: Record<string, string> = open ? { version: open } : {};
  const send = command.do === 'send';
  const test = command.do === 'test';

  console.log(`Title: ${title}\nBody:  ${body}\nTap:   ${open ? `opens the news about "${open}"` : 'opens the app'}`);
  const [count] = await sql<{ phones: number; ours: number; sent: string | null }>(
    `select count(*)::int as phones, (count(*) filter (where is_test))::int as ours,
            (select sent_at::text from public.announcements where title = ${literal(title)} and body = ${literal(body)}) as sent
       from public.push_tokens`,
  );
  console.log(`Phones: ${count.phones}, ${count.ours} of them ours`);
  if (count.sent) console.log(`This text already went out on ${count.sent}. --send only reaches phones it missed then.`);
  if (command.do === 'preview') return console.log('Preview only. Nothing was sent.');

  let id = 0;
  if (send) {
    // The row comes first, and each phone is marked with it, so running this again can't reach a phone twice.
    await sql(
      `insert into public.announcements (title, body, data)
       values (${literal(title)}, ${literal(body)}, ${literal(JSON.stringify(data))}::jsonb)
       on conflict (title, body) do nothing`,
    );
    const [row] = await sql<{ id: number }>(
      `select id from public.announcements where title = ${literal(title)} and body = ${literal(body)}`,
    );
    id = row.id;
  }
  const phones = await sql<{ token: string }>(
    test
      ? `select token from public.push_tokens where is_test`
      : `select p.token from public.push_tokens p join public.announcements a on a.id = ${id}
          where p.created_at <= a.sent_at and (p.announced is null or p.announced < a.id)`,
  );
  if (!phones.length) return console.log('No phones to send to.');

  let sent = 0;
  try {
    const message = { title, body, data, ...(send ? { collapseId: `announcement-${id}` } : {}) };
    for (const batch of batches(phones.map((p) => p.token), message)) {
      const got = await deliver(batch);
      sent += got.accepted.length;
      await forget(got.gone);
      if (send && got.accepted.length) {
        const rows = got.accepted.map((t) => `(${literal(t.token)}, ${literal(t.id)})`).join(', ');
        await sql(
          `update public.push_tokens p set announced = ${id}, ticket = t.ticket from (values ${rows}) as t (token, ticket)
            where p.token = t.token;
           update public.announcements set accepted = accepted + ${got.accepted.length} where id = ${id};`,
        );
      }
      for (const e of new Set(got.errors)) console.log(`  refused: ${e}`);
    }
  } catch (e) {
    console.error(`Stopped after ${sent} of ${phones.length}: ${e instanceof Error ? e.message : e}`);
    console.error('Run the same command again to reach the rest.');
    Deno.exit(1);
  }
  console.log(`Handed over for ${sent} of ${phones.length} phones.`);
  if (send) console.log('Run with --check in 15 minutes to see how many arrived.');
}

if (import.meta.main) await main(Deno.args);
