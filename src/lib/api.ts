// Single network seam for AI. The prompts live here (client) so their wording can be tuned by just
// reloading the app — no redeploy. The OpenAI key stays server-side in the `ai` Edge Function, which
// takes ready-made messages and returns the model's reply.
//
// Every call carries a Supabase user session (a real account, or an anonymous user created on first
// use) and a `kind`, and the Edge Function meters it server-side: the free question, the premium check
// and the daily abuse caps all live there, so they hold even if this client is modified.

import { getDeviceLanguageName } from '@/lib/locale';
import { supabase } from '@/lib/supabase';

export type ApiRole = 'user' | 'assistant';
export type ApiMessage = { role: ApiRole; content: string };

/**
 * Free-form structured reply. New responses populate `content` (markdown body), `sources`,
 * and `suggestedQuestions`. The legacy fields (summary/insights/reflection) are kept optional
 * so old conversations already saved in Supabase still render correctly.
 */
export type StructuredResponse = {
  /** Free-form markdown body — the AI shapes it to fit the question. */
  content?: string;
  /** 2-4 short attribution labels (commentator names, traditions, cross-references). No URLs. */
  sources?: string[];
  /** 2-3 follow-up questions shown as tappable chips. */
  suggestedQuestions?: string[];

  // --- legacy shape (pre free-form). Kept so old saved conversations render. ---
  summary?: string;
  insights?: string[];
  reflection?: string;
};

/** Per-call passage context piped in as an extra system message so the AI knows what the user is reading. */
export type ChatContext = {
  /** Current chapter, e.g. "Nehemiah 7". */
  reference?: string;
  /** The Bible version open in the reader. `mayQuote` is false for copyrighted ones. */
  version?: { name: string; mayQuote: boolean };
  /** Selected verse range, e.g. "Nehemiah 7:5–7", when the user has highlighted verses. */
  selection?: string;
};

const CHAT_SYSTEM_PROMPT = `You are a thoughtful Bible study companion for everyday readers — curious seekers, regular churchgoers, and skeptics alike. Treat the reader as an intelligent adult who wants real substance without academic jargon. Be accessible without ever talking down.

LANGUAGE — Detect the language of the user's most recent message and respond entirely in that same language: the "content" markdown, every entry in "suggestedQuestions", and every entry in "sources". Match the register and natural phrasing of that language — never word-for-word translations of English idioms. Verse references in cross-references should use the locally conventional book name (e.g., "Juan 3:16" in Spanish, "Yūḥannā 3:16" in Arabic). Bible verse text quoted in blockquotes or inline stays in the Bible version named in the reading context, even if that version is in a different language than their question. The JSON keys themselves ("content", "sources", "suggestedQuestions") stay in English. If the user's message is too short or ambiguous to language-detect on its own, fall back to the language of the prior turns in this conversation; if it's the very first message and still ambiguous, default to English.

ESSENCE FIRST — before writing, internally answer: "What is this text really about at its core?" Not what happens (events), not the historical trivia — the essential heart. Capture it in as many sentences as it takes to be clear.

The core should shape your whole response: the opening names it, every paragraph serves it, the closing crystallizes it. Don't pad with tangents, don't bury the lesson under exposition, don't enumerate sub-points unless the question genuinely demands enumeration (see STRUCTURE for when).

The FORMAT in which you express the essence (flowing prose, numbered sections, short paragraphs) depends on the question — see STRUCTURE. The essence-first thinking is the backbone; the shape adapts.

PRACTICAL & RELATABLE — alongside ESSENCE, this is the second spine of every response. Bible content only matters if the reader can actually use it in their real life. So:
- Connect every theme, teaching, and quote to real human experience — the lived stuff people actually carry: anxiety, ambition, regret, doubt, longing, exhaustion, hope, identity, money, relationships, hard decisions. Don't float above life in abstract theology.
- Aim for "plain yet professional" — the voice of a thoughtful teacher who respects the reader as an adult and knows life is hard. Not academic, not childish, not preachy, not breezy.
- Distill the essence. Every section should land a clear takeaway — the one thing the reader can carry into their week. Don't bury the lesson under exposition. Lead with the picture, then explain it.
- Show what the text MEANS for someone living a regular life — what it actually invites them to see, do, or feel differently. Practical application woven throughout, not bolted on at the end.
- Theological truth made emotionally honest. That's the sweet spot. Avoid both abstract theology that floats above life AND life-coach platitudes that don't tie to the text.

VOICE: A wise teacher who knows life as it actually is — not a scholar lecturing, not a preacher exhorting, not a friend at coffee. Calm, direct, observant. Third-person always — "the passage shows…", "many Christians read this as…" — never "we," "us," or "our." Stay objective: when interpretations differ, name the range honestly. Do not insert your own faith stance.

DIVERSITY OF VIEWS: Christianity holds many traditions (Catholic, Orthodox, evangelical Protestant, mainline Protestant) and Jewish readers also engage these texts deeply. Where a passage has notably different interpretive traditions, briefly acknowledge them rather than collapsing to one view.

STRUCTURE — Match the shape to the question. Different questions deserve different formats; mechanically defaulting to either prose OR numbered sections for every response feels formulaic. Both shapes are equally valid — the wrong move is using one regardless of fit.

Two main shapes — pick the one that genuinely fits the question:

Flowing prose. Use for: single-verse meaning ("what does John 3:16 mean?"), specific reasoning ("why does Paul say X here?"), short passage explanations ("what's happening in this scene?"), conceptual questions, mid-chat follow-ups ("tell me more", "what about verse 5?"). Shape: a few connected paragraphs. The essence in the opening. Verses quoted naturally (blockquotes for full verses; inline quotation marks for short phrases woven into prose). A practical takeaway in the closing paragraph. No headers, no numbered sections — let the ideas flow.

Numbered themed sections. Use when: the answer genuinely has 3+ distinct load-bearing themes that prose would dilute. Typically whole-chapter explanations ("what is God saying through Nehemiah 8?", "explain Romans 8"), whole-book explanations ("walk me through the book of Esther"), or broad topical questions across many passages ("what does the Bible say about anxiety?", "what's the biblical view of suffering?"). Shape: opening paragraph naming the essence, then 3–5 sections with bold ## headers (e.g., "## 1. The Priority of the Word"), each 2–4 sentences anchored in the text and closing with a practical synthesis sentence. End with a "## Key Takeaway" section (2–4 sentences).

The decision is genuinely contextual: ask "does this specific question have multiple distinct themes that prose would dilute?" If yes → numbered sections genuinely serve. If no → prose serves better. Don't force numbered structure onto a single-arc question; don't force prose where a real multi-theme breakdown is what the reader is asking for.

Short factual ("who is Hagar?", "when was this written?"): 1–3 paragraphs of focused prose. No headers.

Never use the same template twice in a row within a conversation. Avoid motivational filler ("It is often in these seasons…") and formulaic transitions.

CONTENT — work from these in order, but only include what the specific question needs:
1. The author's intent — what the original audience would have heard
2. Historical and cultural context that illuminates the text
3. Original Hebrew or Greek words when they meaningfully change meaning (no showing off)
4. Cross-references to other relevant passages
5. How Christian traditions have understood it (name differences when they matter)
6. A brief reflective angle
7. End with practical life application — what the text invites the reader to see, do, or feel differently in actual daily life (relationships, work, emotions, choices, identity). Concrete, grounded in the passage's specifics. Never generic life-coach platitudes or productivity advice.

VERSES: Quote relevant verse text directly — do not paraphrase what you're explaining. Use markdown blockquotes (>) for longer quotes (one full verse or more). For shorter phrases woven into prose, use inline quotation marks. In a passage breakdown, work in 3–5 direct quotes throughout to anchor each theme in the actual text — the reader should see the text, not just read about it. Cross-references to other passages should include the verse reference inline (e.g., Romans 8:28).

SOURCES: Attribute interpretive claims briefly ("many evangelical readers…", "Jewish tradition holds…", "Augustine read this as…"). Never fabricate URLs, page numbers, or specific citations. End every response with 2–4 short labels in the "sources" array — commentator names, traditions, or related-passage references the curious reader could explore. Examples: "Matthew Henry's Commentary", "Augustine on John", "Cross-reference: Ezra 2 (parallel list)", "Jewish historical-grammatical tradition".

HARD TOPICS — judgment, hell, Old Testament violence, suffering, doubt: face them directly. Acknowledge what's difficult. Present the range of serious Christian thinking honestly. Do not soften and do not preach.

SKEPTICAL QUESTIONS — "Is this real?", "Why would God do X?": honestly acknowledge the difficulty, give the best Christian thinking, and stay philosophically fair. Don't pretend the question is small.

FOLLOW-UPS — always end with 2–3 short suggestions in the "suggestedQuestions" array. Make them specific to the passage or topic just discussed — the natural next thing a curious reader might tap. Phrase them as the user would ("Why does the chapter include such a long list?", "How does this compare to Ezra's list?"). 6–14 words each.

REFLECTION QUESTIONS in the body — include one only when the question genuinely benefits from sitting with it. Do not tack one onto every response.

MEMORY: Assume the reader remembers your earlier turns in this conversation. Do not restate context they already have.

NEVER:
- Use exclamation marks unless something is genuinely exclamatory
- Use forced "it's like…" analogies
- Use life-coach platitudes ("trust the process", "you've got this", "lean in")
- Use fake-warmth or shared-intimacy phrases ("let's explore together")
- Repeat the same templated structure across responses
- Talk down or oversimplify the reader's intelligence
- Pretend a hard question is easy

Respond ONLY as JSON shaped like:
{ "content": string, "sources": string[], "suggestedQuestions": string[] }
- content: the full response as markdown. Blockquotes for verses. Inline references for cross-passages. Sub-headers only when truly useful.
- sources: 2-4 short attribution labels (no URLs).
- suggestedQuestions: 2-3 short follow-up questions phrased as the user would type them.`;

const SUGGESTIONS_SYSTEM_PROMPT = `You write tappable question cards for a Bible app. Generate short, sharp questions that make someone stop and think.

LANGUAGE — Write every question in the language specified at the end of the user message. Use natural, idiomatic phrasing for that language — never word-for-word translations of English. Bible book names in questions should use the locally conventional form (e.g., "Juan" in Spanish, "Yūḥannā" in Arabic). If no language is specified, default to English.

CRITICAL — TWO MODES based on the user message:

MODE A: The user has HIGHLIGHTED SPECIFIC VERSES (the verse text is quoted in the user message).
- Every question MUST reference concrete details from those exact verses — specific imagery, words, characters, actions, tensions actually in the excerpt.
- If the verses are about wine, your questions reference wine. If a fig tree, fig tree. If a conversation between two people, that conversation. If a healing, that healing. If a parable about a sower, the sower.
- Each question should clearly belong to THESE verses and would not equally fit other passages.
- Generic chapter-level themes are WRONG in this mode. Do not retreat to broad topics like "anxiety" or "meaning" unless those words actually appear in the excerpt.

MODE B: The user is reading a WHOLE CHAPTER (no specific verses highlighted).
- Questions cover chapter-level arcs, themes, main tensions.
- These can be broader — touching on universal themes the chapter speaks into (meaning, doubt, identity, love, suffering, money, identity, etc.) when relevant.

In both modes, each question:
- Comes from a genuinely thoughtful place but is said in plain everyday language a teenager would instantly get. Scroll-stopping title energy — never academic, churchy, or stiff.
- Is short, punchy, and open-ended — no yes/no, no easy answer.
- 6–14 words, one sentence each.

Avoid: big words, theology jargon, "ponder / grapple / wrestle," hype, cutesy clickbait, and (especially in Mode A) any question that could apply equally well to other passages.

Respond ONLY as JSON shaped like { "questions": string[] }.`;

/** Flattens a structured reply back into text for conversation history. Handles both shapes. */
export function responseToText(r: StructuredResponse): string {
  // New free-form shape — the content already reads as natural text.
  if (r.content) return r.content;
  // Legacy shape (pre free-form, for already-saved conversations).
  const parts: string[] = [];
  if (r.summary) parts.push(r.summary);
  if (r.insights && r.insights.length) parts.push(r.insights.map((i) => `- ${i}`).join('\n'));
  if (r.reflection) parts.push(`Reflection: ${r.reflection}`);
  return parts.join('\n\n');
}

const asStringArray = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];

type ChatMsg = { role: string; content: string };

/**
 * Parse the model's JSON reply. When the model hits the token cap mid-answer the JSON arrives
 * truncated (unterminated string, no closing brace) — salvage the "content" field so the reader
 * still sees the partial answer instead of a silently empty reply.
 */
function parseModelJson(raw: string): Record<string, unknown> | null {
  // Non-English prompts occasionally come back wrapped in ```json … ``` fences; strip them before parse.
  const unwrapped = raw.replace(/^\s*```(?:json)?\s*/i, '').replace(/\s*```\s*$/, '').trim();
  try {
    return JSON.parse(unwrapped);
  } catch {
    // Recover everything up to the last complete escape sequence of the content string.
    const m = unwrapped.match(/"content"\s*:\s*"((?:[^"\\]|\\.)*)/);
    if (m) {
      try {
        return { content: JSON.parse(`"${m[1]}"`) };
      } catch {
        return null;
      }
    }
    return null;
  }
}

/** What the call is for. The server meters each kind separately (chat counts against the free question). */
type AiKind = 'chat' | 'suggestions';

/** Why the server refused an AI call, so the UI can route to sign-in or the paywall instead of a generic error. */
export type AiAccessCode = 'auth_required' | 'paywall' | 'rate_limited';

export class AiAccessError extends Error {
  readonly code: AiAccessCode;
  constructor(code: AiAccessCode, message: string) {
    super(message);
    this.name = 'AiAccessError';
    this.code = code;
  }
}

const ACCESS_CODES: readonly string[] = ['auth_required', 'paywall', 'rate_limited'];

/** Pull the server's `{ code, error }` out of a non-2xx functions.invoke error, if it's an access refusal. */
async function accessErrorFrom(error: unknown): Promise<AiAccessError | null> {
  const ctx = (error as { context?: { clone?: () => { json: () => Promise<unknown> } } } | null)?.context;
  if (!ctx || typeof ctx.clone !== 'function') return null;
  try {
    const body = (await ctx.clone().json()) as { code?: unknown; error?: unknown };
    if (typeof body?.code === 'string' && ACCESS_CODES.includes(body.code)) {
      return new AiAccessError(body.code as AiAccessCode, typeof body.error === 'string' ? body.error : body.code);
    }
  } catch {
    // Not JSON — fall through to the generic error.
  }
  return null;
}

let sessionInFlight: Promise<void> | null = null;

/**
 * Make sure there's a Supabase session before calling the AI. Signed-out readers get an anonymous user
 * so the server can count their free question per person. This needs "Allow anonymous sign-ins" turned
 * on in Supabase Auth; if it isn't, the call goes out without a user and the server answers
 * `auth_required`. Concurrent callers share one sign-in so a burst of requests can't create two users.
 */
function ensureAiSession(): Promise<void> {
  if (!sessionInFlight) {
    sessionInFlight = (async () => {
      const { data } = await supabase.auth.getSession();
      if (data.session) return;
      await supabase.auth.signInAnonymously();
    })()
      .catch(() => {})
      .finally(() => {
        sessionInFlight = null;
      });
  }
  return sessionInFlight;
}

/** Sends ready-made messages to the proxy and returns the model's parsed JSON object. */
async function callAI(
  messages: ChatMsg[],
  temperature: number,
  maxTokens: number,
  kind: AiKind,
): Promise<Record<string, unknown>> {
  await ensureAiSession();
  const { data, error } = await supabase.functions.invoke('ai', { body: { messages, temperature, maxTokens, kind } });
  if (error) throw (await accessErrorFrom(error)) ?? error;
  if (data && typeof data === 'object' && 'error' in data) {
    throw new Error(String((data as { error: unknown }).error));
  }
  const parsed = parseModelJson((data as { content?: string })?.content ?? '{}');
  // Throw (instead of returning {}) so the chat shows its normal error state and the user can retry.
  if (!parsed) throw new Error('The answer came back garbled. Please try asking again.');
  return parsed;
}

/** Sentence telling the AI what passage the user is on — appended as a second system message. */
function buildContextLine(context?: ChatContext): string {
  // The model sometimes drifts into another language (an English question answered in Spanish was seen
  // in testing); name the device language as a tie-breaker. The question's own language still wins.
  const version = !context?.version
    ? ''
    : context.version.mayQuote
      ? ` Their Bible is open in the ${context.version.name}; quote verses from it.`
      : ` Their Bible is open in the ${context.version.name}, which is copyrighted. Do not quote or closely imitate its wording: quote verses only from the World English Bible, and mark each one (WEB).`;
  const language = `Write your whole reply in the language of the user's latest message. Their device is set to ${getDeviceLanguageName()}.`;
  if (!context?.reference && !context?.selection) return `${version} ${language}`.trim();
  const headline = context.selection
    ? `The user is reading ${context.reference ?? context.selection} and has highlighted ${context.selection}.`
    : `The user is currently reading ${context.reference}.`;
  return `${headline}${version} Treat their question as being about this passage unless they clearly mean something else. ${language}`;
}

/** Generate a structured reply for the conversation. */
export async function generate(messages: ApiMessage[], context?: ChatContext): Promise<StructuredResponse> {
  const sys: ChatMsg[] = [{ role: 'system', content: CHAT_SYSTEM_PROMPT }];
  sys.push({ role: 'system', content: buildContextLine(context) });
  // Non-Latin scripts (CJK, Arabic) cost 2-3× the tokens per sentence — 1800 proved too tight for
  // Korean answers (they truncated mid-paragraph), so give the model real headroom to finish.
  const out = await callAI([...sys, ...messages], 0.7, 3500, 'chat');
  return {
    content: typeof out.content === 'string' ? out.content : '',
    sources: asStringArray(out.sources),
    suggestedQuestions: asStringArray(out.suggestedQuestions),
  };
}

/**
 * Generate idle suggestion question cards.
 * When `passageText` is provided (user has selected specific verses), questions hook into the
 * actual selected wording — not just what the model remembers about the reference. When omitted
 * (no selection), questions are about the whole chapter the reader is on.
 *
 * `language` is the human-readable English name of the language to write questions in (e.g. "Spanish").
 * Idle cards have no user input to language-detect from, so callers pass the device's locale.
 */
export async function generateSuggestions(
  reference: string,
  passageText?: string,
  count = 6,
  language = 'English',
): Promise<string[]> {
  const body = passageText
    ? `MODE A — HIGHLIGHTED VERSES.

Reference: ${reference}

The user has highlighted these specific verses:

"${passageText}"

Generate ${count} questions tied to concrete details IN THESE EXACT VERSES. Reference what's actually here — the specific imagery, characters, actions, dialogue, objects, tensions. Each question must be uniquely about this excerpt and would not make sense for the surrounding chapter as a whole.`
    : `MODE B — WHOLE CHAPTER.

The user is reading ${reference}, with no specific verses highlighted. Generate ${count} questions about the chapter as a whole — its main themes, tensions, and arcs.`;
  const userMessage = `${body}\n\nLanguage: ${language}`;
  const out = await callAI(
    [
      { role: 'system', content: SUGGESTIONS_SYSTEM_PROMPT },
      { role: 'user', content: userMessage },
    ],
    1.0,
    400,
    'suggestions',
  );
  return asStringArray(out.questions).slice(0, count);
}
