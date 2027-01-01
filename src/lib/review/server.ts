import { createHash, timingSafeEqual } from "crypto";
import { cookies } from "next/headers";
import { createClient, SupabaseClient } from "@supabase/supabase-js";
import type { LibraryEntry, ReviewScript, ReviewSet } from "./types";
import { localClient } from "./local-db.mjs";

// Server-only helpers for the /review tool. Never import from client components.

export const SESSION_COOKIE = "review_session";

// Private bucket for approved sentence clips: <script_id>/<clip key>.pcm (raw 16-bit 44.1 kHz mono).
export const AUDIO_BUCKET = "review-audio";
export const CLIP_KEY = /^[0-9a-f]{64}$/;
export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const clipPath = (scriptId: string, key: string) => `${scriptId}/${key}.pcm`;

let client: SupabaseClient | null = null;

// Local mode (npm run dev:local): data in review-local/ instead of Supabase, no passcode. Never in production.
export const LOCAL_MODE = process.env.REVIEW_LOCAL === "1" && process.env.NODE_ENV !== "production";

export function db(): SupabaseClient {
    if (LOCAL_MODE) return localClient() as unknown as SupabaseClient;
    if (!client) {
        const url = process.env.SUPABASE_URL;
        const key = process.env.SUPABASE_SECRET_KEY;
        if (!url || !key) throw new Error("SUPABASE_URL and SUPABASE_SECRET_KEY must be set.");
        client = createClient(url, key, { auth: { persistSession: false } });
    }
    return client;
}

// The cookie holds a hash of the passcode, so changing REVIEW_PASSCODE logs everyone out.
export function sessionToken(passcode: string): string {
    return createHash("sha256").update(`review:${passcode}`).digest("hex");
}

export function passcodeMatches(input: string): boolean {
    const expected = process.env.REVIEW_PASSCODE;
    if (!expected) return false;
    const a = Buffer.from(sessionToken(input));
    const b = Buffer.from(sessionToken(expected));
    return timingSafeEqual(a, b);
}

export async function isAuthed(): Promise<boolean> {
    if (LOCAL_MODE) return true;
    const expected = process.env.REVIEW_PASSCODE;
    const token = (await cookies()).get(SESSION_COOKIE)?.value;
    if (!expected || !token) return false;
    const a = Buffer.from(token);
    const b = Buffer.from(sessionToken(expected));
    return a.length === b.length && timingSafeEqual(a, b);
}

export async function loadReviewData(): Promise<{ sets: ReviewSet[]; scripts: ReviewScript[]; library: LibraryEntry[] }> {
    const [sets, scripts, library] = await Promise.all([
        db().from("sets").select("id, name, file_prefix").order("created_at"),
        db().from("scripts")
            .select("id, set_id, position, application_number, student_name, status, approved_at, sentences, nouns, stored_clips, feedback, patches, full_listen")
            .order("position"),
        db().from("pronunciation_library").select("term, spoken").order("term"),
    ]);
    if (sets.error) throw sets.error;
    if (scripts.error) throw scripts.error;
    if (library.error) throw library.error;
    return { sets: sets.data, scripts: scripts.data as ReviewScript[], library: library.data };
}
