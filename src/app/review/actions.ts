"use server";

import { cookies } from "next/headers";
import Anthropic from "@anthropic-ai/sdk";
import { AUDIO_BUCKET, CLIP_KEY, db, isAuthed, passcodeMatches, sessionToken, SESSION_COOKIE } from "@/lib/review/server";
import { FLAG_REASONS, type ChangeLogEntry, type FlagReason, type FullListen, type PatchRecord, type ScriptStatus, type Sentence, type SentenceFlag, type SpellingOption } from "@/lib/review/types";

async function requireAuth() {
    if (!(await isAuthed())) throw new Error("Not signed in.");
}

export type LoginState = { ok: boolean; error?: string } | null;

export async function login(_prev: LoginState, formData: FormData): Promise<LoginState> {
    const passcode = String(formData.get("passcode") ?? "");
    if (!passcodeMatches(passcode)) return { ok: false, error: "Wrong passcode." };
    (await cookies()).set(SESSION_COOKIE, sessionToken(passcode), {
        httpOnly: true,
        sameSite: "lax",
        secure: process.env.NODE_ENV === "production",
        path: "/review",
        maxAge: 60 * 60 * 24 * 30,
    });
    return { ok: true };
}

// Opening a pending script moves it to "in_review". Returns the script's current status.
export async function markInReview(scriptId: string): Promise<ScriptStatus> {
    await requireAuth();
    const { data, error } = await db()
        .from("scripts")
        .update({ status: "in_review", updated_at: new Date().toISOString() })
        .eq("id", scriptId)
        .eq("status", "pending")
        .select("status");
    if (error) throw error;
    if (data.length) return "in_review";
    const { data: current, error: readError } = await db().from("scripts").select("status").eq("id", scriptId).single();
    if (readError) throw readError;
    return current.status as ScriptStatus;
}

const isFlag = (f: unknown): f is SentenceFlag => {
    const x = f as SentenceFlag;
    return !!x && Object.hasOwn(FLAG_REASONS, x.reason) && [x.note, x.by, x.at, x.spoken].every(v => typeof v === "string" && v.length <= 5000)
        && (x.resolved === undefined || (["fixed", "cleared"].includes(x.resolved?.how) && typeof x.resolved.at === "string" && typeof x.resolved.by === "string"));
};

const isSentence = (s: unknown): s is Sentence => {
    const x = s as Sentence;
    return typeof x?.original === "string" && typeof x.spoken === "string" && x.spoken.trim() !== ""
        && Number.isInteger(x.paragraph) && Number.isInteger(x.seed)
        && (x.prev_context === undefined || typeof x.prev_context === "string")
        && (x.next_context === undefined || typeof x.next_context === "string")
        && (x.trim_version === undefined || Number.isInteger(x.trim_version))
        && (x.flag === undefined || isFlag(x.flag));
};

export async function saveSentences(scriptId: string, sentences: Sentence[]): Promise<void> {
    await requireAuth();
    if (!Array.isArray(sentences) || !sentences.length || !sentences.every(isSentence)) {
        throw new Error("Invalid sentences.");
    }
    const { error } = await db()
        .from("scripts")
        .update({ sentences, updated_at: new Date().toISOString() })
        .eq("id", scriptId);
    if (error) throw error;
}

// Flags (or un-flags) one sentence. Works on the saved sentences, not the page's copy, so it can't undo
// another reviewer's fix; `original` guards against the list having shifted since the page was loaded.
export async function flagSentence(
    scriptId: string,
    index: number,
    original: string,
    by: string,
    input: { reason: FlagReason; note: string } | null // null = clear the open flag
): Promise<{ flag: SentenceFlag | undefined } | { error: string }> {
    await requireAuth();
    if (input && (!Object.hasOwn(FLAG_REASONS, input.reason) || typeof input.note !== "string")) return { error: "Choose a reason first." };
    if (input?.reason === "other" && !input.note.trim()) return { error: "Add a note saying what's wrong." };
    const { data, error: readError } = await db().from("scripts").select("sentences").eq("id", scriptId).single();
    if (readError) throw readError;
    const sentences = data.sentences as Sentence[];
    const sentence = Number.isInteger(index) ? sentences[index] : undefined;
    if (!sentence || sentence.original !== original) return { error: "This script was changed by someone else. Refresh the page and try again." };

    const at = new Date().toISOString(), who = String(by ?? "").slice(0, 100) || "unknown";
    const flag: SentenceFlag | undefined = input
        ? { reason: input.reason, note: input.note.trim().slice(0, 500), by: who, at, spoken: sentence.spoken }
        : sentence.flag && { ...sentence.flag, resolved: sentence.flag.resolved ?? { at, by: who, how: "cleared" } };
    const { error } = await db().from("scripts")
        .update({ sentences: sentences.map((s, i) => (i === index ? { ...s, flag } : s)), updated_at: at })
        .eq("id", scriptId);
    if (error) throw error;
    return { flag };
}

export async function saveLibraryEntry(entry: { term: string; spoken: string; scriptId: string }): Promise<void> {
    await requireAuth();
    const term = entry.term.trim(), spoken = entry.spoken.trim();
    if (!term || !spoken) throw new Error("Term and spelling are required.");
    const { error } = await db().from("pronunciation_library").upsert(
        { term, spoken, source_script_id: entry.scriptId, updated_at: new Date().toISOString() },
        { onConflict: "term" }
    );
    if (error) throw error;
}

// Fallback for words without prepared options (names/acronyms get theirs offline with the set).
// Claude Opus 5.5 at low effort: best transliteration quality, and at a few calls per set the
// cost is a fraction of a cent per call. Options follow what worked best on multilingual_v2 in
// candidate-grid/: Devanagari first, then the original spelling, letters for acronyms, respellings.
const SUGGEST_MODEL = "claude-opus-5-5";

const SPELLING_SCHEMA = {
    type: "object",
    properties: {
        options: {
            type: "array",
            items: {
                type: "object",
                properties: {
                    text: { type: "string" },
                    label: { type: "string", enum: ["Devanagari", "Original", "Letters", "Number", "Respelling"] },
                },
                required: ["text", "label"],
                additionalProperties: false,
            },
        },
    },
    required: ["options"],
    additionalProperties: false,
};

// Problems are returned, not thrown: in production Next.js hides the message of an error thrown by a
// server action, so reviewers only saw "An error occurred in the Server Components render".
export async function suggestSpellings(selected: string, originalSentence: string): Promise<{ options: SpellingOption[] } | { error: string }> {
    await requireAuth();
    const apiKey = process.env.CLAUDEAPI_KEY;
    if (!apiKey) return { error: "Ask Claude isn't set up — CLAUDEAPI_KEY is missing. Type the spelling yourself for now." };
    if (!selected.trim() || selected.length > 200) return { error: "Select a word or name first." };

    const client = new Anthropic({ apiKey });
    let response: Anthropic.Beta.BetaMessage;
    try {
        response = await client.beta.messages.create({
            model: SUGGEST_MODEL,
            max_tokens: 4096,
            betas: ["server-side-fallback-2026-07-01"],
            fallbacks: "default", // a declined request is retried on Anthropic's recommended model
            output_config: {
                effort: "low",
                format: { type: "json_schema", schema: SPELLING_SCHEMA },
            },
            system: "You help fix how an ElevenLabs multilingual v2 text-to-speech voice pronounces words in personalised admission messages for an Indian business school. Suggest spellings that make the voice say the word the way an Indian speaker would.",
            messages: [{
                role: "user",
                content: `The voice mispronounces "${selected}" in this sentence:
"${originalSentence}"

Give 3–5 distinct spellings to try, best first:
- Indian name, place or institution: first a Devanagari spelling (e.g. "Vidhi" → "विधि"); this works best with this voice.
- Acronym read letter by letter: letters separated by spaces (e.g. "KIIT" → "K I I T"), plus the spoken-word form if that is common.
- Number: how it should be read aloud (e.g. "94.67" → "94 point 6 7").
- The plain English spelling, if "${selected}" is not already in Latin script.
- 1–2 simple English respellings (e.g. "Utkarsh" → "Ut-kursh").
Never repeat "${selected}" itself.`,
            }],
        });
    } catch (err) {
        if (err instanceof Anthropic.APIError) console.error("Ask Claude failed:", err.status ?? "network", err.message);
        if (err instanceof Anthropic.AuthenticationError) return { error: "Ask Claude isn't working — its API key was rejected and needs replacing (CLAUDEAPI_KEY). Type the spelling yourself for now." };
        if (err instanceof Anthropic.RateLimitError) return { error: "Claude is busy — try again in a moment." };
        if (err instanceof Anthropic.APIError) return { error: `Claude request failed (${err.status ?? "network"}).` };
        throw err;
    }

    if (response.stop_reason === "refusal") return { error: "Claude declined this request — edit the text directly." };
    const text = response.content.find(b => b.type === "text")?.text ?? "{}";
    const parsed = JSON.parse(text) as { options?: SpellingOption[] };
    const options = (parsed.options ?? [])
        .filter(o => o.text.trim() && o.text.trim() !== selected.trim())
        .map(o => ({ text: o.text.trim(), label: o.label }))
        .slice(0, 5);
    return { options };
}

// Approve (or reopen) a script. Approving records the time and ends any full-listen requirement;
// reopening clears the time and — when the audio will be regenerated — requires a full listen.
export async function setScriptStatus(
    scriptId: string,
    status: "approved" | "in_review",
    fullListen?: { reason: string; by: string }
): Promise<FullListen | null | undefined> {
    await requireAuth();
    if (status !== "approved" && status !== "in_review") throw new Error("Invalid status.");
    const now = new Date().toISOString();
    const listen: FullListen | null | undefined = status === "approved" ? null
        : fullListen ? { reason: String(fullListen.reason).slice(0, 300), at: now, by: String(fullListen.by ?? "").slice(0, 100) || "unknown" }
        : undefined; // unchanged
    const { error } = await db()
        .from("scripts")
        .update({ status, approved_at: status === "approved" ? now : null, updated_at: now, ...(listen !== undefined ? { full_listen: listen } : {}) })
        .eq("id", scriptId);
    if (error) throw error;
    return listen;
}

// An approved script flagged for a full listen: a reviewer has now heard every sentence.
export async function confirmFullListen(scriptId: string): Promise<void> {
    await requireAuth();
    const { error } = await db().from("scripts")
        .update({ full_listen: null, updated_at: new Date().toISOString() })
        .eq("id", scriptId).eq("status", "approved");
    if (error) throw error;
}

const CHANGE_ACTIONS = new Set(["take", "fix", "edit", "delete", "undo", "approve", "reopen", "listen"]);
const TEXT_FIELDS = ["before_original", "before_spoken", "after_original", "after_spoken", "library_term", "library_spoken"] as const;

// Append reviewer actions to the change log. Never blocks the reviewer: callers fire and forget.
export async function logChanges(entries: ChangeLogEntry[]): Promise<void> {
    await requireAuth();
    if (!Array.isArray(entries) || entries.length === 0 || entries.length > 50) throw new Error("Invalid log entries.");
    const rows = entries.map(e => {
        if (!CHANGE_ACTIONS.has(e.action) || typeof e.script_id !== "string" || typeof e.application_number !== "string") {
            throw new Error("Invalid log entry.");
        }
        const row: Record<string, unknown> = {
            set_id: e.set_id,
            set_name: String(e.set_name ?? "").slice(0, 200),
            script_id: e.script_id,
            application_number: e.application_number.slice(0, 100),
            sentence_index: Number.isInteger(e.sentence_index) ? e.sentence_index : null,
            action: e.action,
            take_id: typeof e.take_id === "string" ? e.take_id : null,
            seed: Number.isInteger(e.seed) ? e.seed : null,
            reviewer: String(e.reviewer ?? "").slice(0, 100) || "unknown",
        };
        for (const f of TEXT_FIELDS) row[f] = typeof e[f] === "string" ? (e[f] as string).slice(0, 5000) : null;
        return row;
    });
    const { error } = await db().from("sentence_changes").insert(rows);
    if (error) throw error;
}

// ---------- stored clips & patches ----------

const isClipKeys = (keys: unknown): keys is string[] =>
    Array.isArray(keys) && keys.length <= 200 && keys.every(k => typeof k === "string" && CLIP_KEY.test(k));

// Records which clips in storage make up the approved version, then deletes the script's other clips
// (older takes of patched sentences) so the bucket only holds what can still be downloaded.
async function replaceStoredClips(scriptId: string, keys: string[]): Promise<void> {
    const bucket = db().storage.from(AUDIO_BUCKET);
    const { data: objects, error: listError } = await bucket.list(scriptId, { limit: 1000 });
    if (listError) throw listError;
    const keep = new Set(keys.map(k => `${k}.pcm`));
    const stale = objects.filter(o => !keep.has(o.name)).map(o => `${scriptId}/${o.name}`);
    if (stale.length) {
        const { error } = await bucket.remove(stale);
        if (error) console.warn(`Couldn't remove stale clips of ${scriptId}: ${error.message}`);
    }
}

// What is saved of an approved script right now: the page's copy can be older than the upload, and an
// upload that stopped halfway leaves files in the bucket that stored_clips doesn't list.
export async function approvedClips(scriptId: string): Promise<{ stored_clips: string[]; sentences: Sentence[]; uploaded: string[] } | null> {
    await requireAuth();
    const { data, error } = await db().from("scripts").select("status, stored_clips, sentences").eq("id", scriptId).single();
    if (error) throw error;
    if (data.status !== "approved") return null;
    const { data: objects, error: listError } = await db().storage.from(AUDIO_BUCKET).list(scriptId, { limit: 1000 });
    if (listError) throw listError;
    return {
        stored_clips: (data.stored_clips as string[] | null) ?? [],
        sentences: data.sentences as Sentence[],
        uploaded: objects.map(o => o.name.replace(/\.pcm$/, "")),
    };
}

// Called after an approval's clips are uploaded: the script can now be patched without regenerating.
// Also stamps every sentence with the trim the approved file was made with (none from a client older
// than hiss detection), so the stored clips rebuild that file exactly. Returns the stamped sentences.
export async function setStoredClips(scriptId: string, keys: string[], trimVersion?: number): Promise<Sentence[]> {
    await requireAuth();
    if (!isClipKeys(keys)) throw new Error("Invalid clip keys.");
    if (trimVersion !== undefined && !Number.isInteger(trimVersion)) throw new Error("Invalid trim version.");
    const { data: current, error: readError } = await db().from("scripts").select("sentences").eq("id", scriptId).single();
    if (readError) throw readError;
    const sentences = (current.sentences as Sentence[]).map(s => {
        const stamped: Sentence = { ...s, trim_version: trimVersion };
        if (trimVersion === undefined) delete stamped.trim_version;
        return stamped;
    });
    const { error } = await db().from("scripts").update({ stored_clips: keys, sentences }).eq("id", scriptId);
    if (error) throw error;
    await replaceStoredClips(scriptId, keys);
    return sentences;
}

export interface PatchInput {
    sentences: number[];
    length: PatchRecord["length"];
    source: PatchRecord["source"];
    file: string;
    by: string;
}

// Saves a patched download of an approved script: the new sentence text, a patch record, and — when the
// new clips were uploaded — the stored clip list. The script stays approved.
export async function savePatch(scriptId: string, sentences: Sentence[], input: PatchInput, storedClips: string[] | null): Promise<PatchRecord[]> {
    await requireAuth();
    if (!Array.isArray(sentences) || !sentences.length || !sentences.every(isSentence)) throw new Error("Invalid sentences.");
    if (!Array.isArray(input.sentences) || !input.sentences.every(i => Number.isInteger(i) && i >= 0 && i < sentences.length)
        || !["natural", "original"].includes(input.length) || !["generated", "stored", "upload"].includes(input.source)) {
        throw new Error("Invalid patch.");
    }
    if (storedClips !== null && (!isClipKeys(storedClips) || storedClips.length !== sentences.length)) throw new Error("Invalid clip keys.");

    const { data: current, error: readError } = await db().from("scripts").select("status, patches").eq("id", scriptId).single();
    if (readError) throw readError;
    if (current.status !== "approved") throw new Error("Only approved scripts can be patched.");
    const record: PatchRecord = {
        at: new Date().toISOString(),
        by: String(input.by ?? "").slice(0, 100) || "unknown",
        sentences: input.sentences,
        length: input.length,
        source: input.source,
        file: String(input.file ?? "").slice(0, 300),
    };
    const patches = [...((current.patches as PatchRecord[] | null) ?? []), record];
    const { error } = await db().from("scripts")
        .update({ sentences, patches, ...(storedClips ? { stored_clips: storedClips } : {}), updated_at: record.at })
        .eq("id", scriptId);
    if (error) throw error;
    if (storedClips) await replaceStoredClips(scriptId, storedClips).catch(err => console.warn(err));
    return patches;
}
