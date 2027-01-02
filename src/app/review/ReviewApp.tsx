"use client";

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { AlertCircle, ArrowRight, Check, CheckCircle2, ChevronDown, ChevronUp, CircleDot, CircleHelp, Download, FileAudio, Flag, Headphones, Loader2, MessageSquare, Pause, Pencil, Play, RotateCcw, Trash2, Type, Undo2, Wand2, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import type { ChangeLogEntry, FlagReason, LibraryEntry, ReviewScript, ReviewSet, ScriptStatus, Sentence } from "@/lib/review/types";
import { approvedClips, confirmFullListen, flagSentence, logChanges, markInReview, saveLibraryEntry, savePatch, saveSentences, setScriptStatus, setStoredClips } from "./actions";
import { audioFromDelivered, AuthError, cachedClips, fitToOriginal, hasStoredAudio, isLoaded, loadScriptAudio, loadStoredAudio, matchesUploaded, parseWav, requestsFor, storeClips, TRIM_VERSION, withFreshUrl, type ScriptAudio } from "./audio";
import FixPanel, { type TakeInfo } from "./FixPanel";
import Guide, { guideSeen } from "./Guide";
import { FlagForm, FlagNote, flagText } from "./SentenceFlag";
import TryPronunciation from "./TryPronunciation";

const SPEEDS = [1, 1.25, 1.5];
// A newly opened script starts playing after this beat (player only — the WAV is unchanged), so the
// first words — usually the student's name — aren't missed while the reviewer's attention moves.
const AUTOPLAY_DELAY_MS = 1000;
// Full-listen rule: a sentence counts as heard once this share of it has played without skipping.
const HEARD_SHARE = 0.9;
// The script "Next script" opens is prepared once this share of the current one's sentences has been
// heard, so it is ready by the time the reviewer approves. Listening, not opening or jumping to a sentence,
// is the sign that they'll carry on, so looking through scripts or checking a flag spends no credits.
const PREPARE_NEXT_AT = 0.5;

const STATUS_STYLE: Record<ScriptStatus, { label: string; className: string }> = {
    pending: { label: "Pending", className: "bg-slate-800 text-slate-400 border-slate-700" },
    in_review: { label: "In review", className: "bg-amber-500/10 text-amber-400 border-amber-500/30" },
    approved: { label: "Approved", className: "bg-emerald-500/10 text-emerald-400 border-emerald-500/30" },
};

function StatusBadge({ status }: { status: ScriptStatus }) {
    const s = STATUS_STYLE[status];
    return <span className={`text-[11px] font-medium px-2 py-0.5 rounded-full border ${s.className}`}>{s.label}</span>;
}

// open = client feedback still to patch; no_regen = QC'd, not fixing; done = patched since the import
function feedbackState(script: ReviewScript): "open" | "no_regen" | "done" | null {
    const f = script.feedback;
    if (!f) return null;
    if (f.no_regen) return "no_regen";
    return (script.patches ?? []).some(p => p.at > f.imported_at) ? "done" : "open";
}

// Sentences flagged and not yet sorted, as [index, flag] pairs.
const openFlags = (script: ReviewScript) =>
    script.sentences.flatMap((s, i) => (s.flag && !s.flag.resolved ? [{ index: i, flag: s.flag }] : []));

function ScriptTags({ script }: { script: ReviewScript }) {
    const feedback = feedbackState(script);
    const patches = script.patches?.length ?? 0;
    const flags = openFlags(script).length;
    return (
        <>
            {flags > 0 && <span className="text-[11px] px-2 py-0.5 rounded-full border bg-orange-500/10 text-orange-300 border-orange-500/30 inline-flex items-center gap-1"><Flag className="w-3 h-3" />{flags} flagged</span>}
            {feedback === "open" && <span className="text-[11px] px-2 py-0.5 rounded-full border bg-amber-500/10 text-amber-300 border-amber-500/30">Client feedback</span>}
            {feedback === "no_regen" && <span className="text-[11px] px-2 py-0.5 rounded-full border bg-slate-800 text-slate-400 border-slate-700">Feedback · no regen</span>}
            {patches > 0 && <span className="text-[11px] px-2 py-0.5 rounded-full border bg-indigo-500/10 text-indigo-300 border-indigo-500/30">Patched v{patches + 1}</span>}
        </>
    );
}

interface SetTab { key: string; label: string; sets: { set: ReviewSet; label: string }[] }

// One top tab per person: "R2 SH 1 of 5" … "R2 SH 5 of 5" share the tab "SH", with Set 1 … Set 5 in a
// second row. A set with any other name is a tab of its own.
function groupSets(sets: ReviewSet[]): SetTab[] {
    const tabs = new Map<string, SetTab>();
    for (const set of sets) {
        const part = set.name.match(/^(.*\S)\s+(\d+) of \d+$/);
        const key = part ? part[1] : set.id;
        const tab = tabs.get(key) ?? { key, label: part ? part[1].replace(/^R\d+\s+/, "") : set.name, sets: [] };
        tab.sets.push({ set, label: part ? `Set ${part[2]}` : set.name });
        tabs.set(key, tab);
    }
    return [...tabs.values()];
}

// e.g. "C8-R1-Set1_MUSB-C8-71478_Utkarsh-Verma.wav", patched: "…_Utkarsh-Verma_v2.wav"
function downloadName(set: ReviewSet | undefined, script: ReviewScript, version?: number): string {
    const slug = (s: string) => s.normalize("NFKD").replace(/[^\w]+/g, "-").replace(/^-+|-+$/g, "");
    const name = script.student_name.split(/\s+/).map(w => w.charAt(0).toUpperCase() + w.slice(1)).join(" ");
    return `${[set?.file_prefix, script.application_number, name].filter(Boolean).map(p => slug(p!)).join("_")}${version ? `_v${version}` : ""}.wav`;
}

// Patching an approved (delivered) script: fixes replace single sentences in `base`, the audio the
// client has. Nothing is saved until the patched WAV is downloaded.
interface PatchState {
    scriptId: string;
    base: ScriptAudio;
    sentences: Sentence[];
    changed: number[]; // sentence indexes replaced since `base`
}

function saveFile(url: string, filename: string) {
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
}

// Reviewer name: asked once per browser, attached to every change-log row. Kept in localStorage,
// with an in-memory fallback when storage is blocked.
const REVIEWER_KEY = "review-reviewer-name";
let reviewerFallback = "";
const reviewerListeners = new Set<() => void>();
function readReviewer(): string {
    try {
        return localStorage.getItem(REVIEWER_KEY) ?? reviewerFallback;
    } catch {
        return reviewerFallback;
    }
}
function writeReviewer(name: string) {
    reviewerFallback = name;
    try {
        localStorage.setItem(REVIEWER_KEY, name);
    } catch {
        // storage blocked — the in-memory value lasts for this tab
    }
    reviewerListeners.forEach(l => l());
}
function subscribeReviewer(listener: () => void) {
    reviewerListeners.add(listener);
    return () => { reviewerListeners.delete(listener); };
}

// Scripts approved in this browser whose audio isn't fully saved on the server yet. Kept across reloads, so
// an upload cut off by closing the tab is finished the next time this browser opens the page.
const UNSAVED_KEY = "review-unsaved-approvals";
function readUnsaved(): string[] {
    try {
        const ids = JSON.parse(localStorage.getItem(UNSAVED_KEY) ?? "[]");
        return Array.isArray(ids) ? ids : [];
    } catch {
        return [];
    }
}
function markUnsaved(id: string, unsaved: boolean) {
    try {
        const others = readUnsaved().filter(x => x !== id);
        localStorage.setItem(UNSAVED_KEY, JSON.stringify(unsaved ? [...others, id] : others));
    } catch {
        // storage blocked — the clips already on the server still identify this browser's copy
    }
}

const formatTime = (t: number) => `${Math.floor(t / 60)}:${Math.floor(t % 60).toString().padStart(2, "0")}`;

export default function ReviewApp({
    sets,
    scripts,
    library: initialLibrary,
    initialSetId,
    initialScriptId,
}: {
    sets: ReviewSet[];
    scripts: ReviewScript[];
    library: LibraryEntry[];
    initialSetId?: string;
    initialScriptId?: string;
}) {
    const router = useRouter();
    const initialScript = scripts.find(s => s.id === initialScriptId);

    const [activeSetId, setActiveSetId] = useState(initialScript?.set_id ?? (sets.some(s => s.id === initialSetId) ? initialSetId : sets[0]?.id));
    const [activeScriptId, setActiveScriptId] = useState(initialScript?.id);
    const [statuses, setStatuses] = useState<Record<string, ScriptStatus>>(() => Object.fromEntries(scripts.map(s => [s.id, s.status])));
    const [ready, setReady] = useState<Set<string>>(() => new Set());
    const [overrides, setOverrides] = useState<Record<string, Partial<ReviewScript>>>({}); // changes saved this session
    const [library, setLibrary] = useState(initialLibrary);
    const [fixIndex, setFixIndex] = useState<number | null>(null);
    const [fixMode, setFixMode] = useState<"fix" | "edit">("fix");
    const [fixPrefill, setFixPrefill] = useState<{ original: string; spoken: string } | null>(null);
    const [flagIndex, setFlagIndex] = useState<number | null>(null); // sentence whose flag form is open
    const [onlyFlagged, setOnlyFlagged] = useState(false);
    const [guideOpen, setGuideOpen] = useState(false);
    const [patch, setPatch] = useState<PatchState | null>(null);
    const [keepLength, setKeepLength] = useState(false);
    const [patchBusy, setPatchBusy] = useState(false);
    const [storedFailed, setStoredFailed] = useState<Set<string>>(() => new Set());
    const [uploadError, setUploadError] = useState<string | null>(null);
    const patchUrls = useRef<string[]>([]); // blob URLs made for patching (not in the audio LRU) — freed on leave
    // Full-listen rule (scripts regenerated after delivery): which sentences have really been heard, and
    // how far playback has got without skipping — nothing past `reached` can be jumped to.
    const [heard, setHeard] = useState<Set<number>>(() => new Set());
    const [reached, setReached] = useState<{ index: number; offset: number }>({ index: 0, offset: 0 });
    const heardTimeRef = useRef<number[]>([]);
    const lastTickRef = useRef<number | null>(null);
    const [audioUnlocked, setAudioUnlocked] = useState<string | null>(null); // approved script allowed to load audio
    const mainRef = useRef<HTMLElement>(null);
    const pendingDownloadRef = useRef<string | null>(null);
    // Scripts approved in this tab: their delivered audio is still in memory, so reopening reuses it even
    // while the clips are uploading (that takes a while, and reopening seconds after approving is common).
    const approvedHereRef = useRef<Set<string>>(new Set());
    const storingRef = useRef<Map<string, Promise<string[] | null>>>(new Map()); // clip uploads in progress, per script → stored keys
    const [storingCount, setStoringCount] = useState(0);
    const findingRef = useRef<Map<string, Promise<void>>>(new Map()); // approved audio being looked for, per script
    const [looked, setLooked] = useState<Set<string>>(() => new Set()); // approved scripts already looked up
    const reviewer = useSyncExternalStore(subscribeReviewer, readReviewer, () => null); // null until hydrated
    const [nameDraft, setNameDraft] = useState("");

    const [audio, setAudio] = useState<ScriptAudio | null>(null);
    const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
    const [error, setError] = useState<string | null>(null);
    const [retryKey, setRetryKey] = useState(0);

    const [playing, setPlaying] = useState(false);
    const [currentTime, setCurrentTime] = useState(0);
    const [rate, setRate] = useState(1);

    const audioRef = useRef<HTMLAudioElement>(null);
    const sentenceRefs = useRef<(HTMLButtonElement | null)[]>([]);
    const autoplayRef = useRef(false);
    const autoplayTimerRef = useRef<number | null>(null);
    const [startingSoon, setStartingSoon] = useState(false);
    const resumeAtRef = useRef<number | null>(null); // sentence to seek to once rebuilt audio loads
    const focusRef = useRef<number | null>(null); // sentence to scroll to once the opened script is shown

    const allScripts = useMemo(
        () => scripts.map(s => (overrides[s.id] ? { ...s, ...overrides[s.id] } : s)),
        [scripts, overrides]
    );
    const setScripts = useMemo(() => allScripts.filter(s => s.set_id === activeSetId), [allScripts, activeSetId]);
    const setTabs = useMemo(() => groupSets(sets), [sets]);
    const activeTab = setTabs.find(tab => tab.sets.some(({ set }) => set.id === activeSetId));
    const activeScript = allScripts.find(s => s.id === activeScriptId);
    const override = (id: string, values: Partial<ReviewScript>) =>
        setOverrides(prev => ({ ...prev, [id]: { ...prev[id], ...values } }));

    const approved = !!activeScript && statuses[activeScript.id] === "approved";
    const patching = approved && !!audio && patch?.scriptId === activeScript?.id;
    const unsavedPatch = patching && patch!.changed.length > 0;
    const shownSentences = (patching ? patch!.sentences : activeScript?.sentences) ?? [];
    const storedLoading = approved && !audio && !!activeScript?.stored_clips?.length
        && !storedFailed.has(activeScript.id) && audioUnlocked !== activeScript.id;

    // Approved, but this page doesn't know of saved audio: look before asking for the WAV.
    const looking = approved && !audio && !activeScript?.stored_clips?.length
        && !looked.has(activeScript.id) && audioUnlocked !== activeScript.id;

    const listenRequired = !!activeScript?.full_listen && !!audio;
    const heardCount = shownSentences.filter((_, i) => heard.has(i)).length;
    const allHeard = heardCount === shownSentences.length;
    // First sentence that can't be jumped to yet (null = nothing locked).
    const lockedFrom = useMemo(() => {
        if (!listenRequired || !audio) return null;
        const index = Math.min(reached.index, audio.starts.length - 1);
        const reachedTime = audio.starts[index] + reached.offset;
        const i = audio.starts.findIndex((start, k) => k > index && start > reachedTime + 0.05);
        return i < 0 ? null : i;
    }, [listenRequired, audio, reached]);
    const isLocked = (i: number) => lockedFrom !== null && i >= lockedFrom;

    const currentIdx = useMemo(() => {
        if (!audio) return null;
        let idx = 0;
        audio.starts.forEach((start, i) => { if (currentTime + 0.01 >= start) idx = i; });
        return idx;
    }, [audio, currentTime]);

    // Keep the URL shareable: /review?set=…&script=…
    useEffect(() => {
        const params = new URLSearchParams();
        if (activeSetId) params.set("set", activeSetId);
        if (activeScriptId) params.set("script", activeScriptId);
        window.history.replaceState(null, "", `/review?${params}`);
    }, [activeSetId, activeScriptId]);

    const handleAuthError = useCallback(() => {
        toast.error("Session expired — enter the passcode again.");
        router.refresh();
    }, [router]);

    // Approved scripts don't generate audio unless the reviewer asks (Download again / Reopen).
    const shouldLoad = !!activeScript && (statuses[activeScript.id] !== "approved" || audioUnlocked === activeScript.id);

    // Generate (or fetch from cache) the active script's audio.
    useEffect(() => {
        if (!activeScript || !shouldLoad) return;
        let cancelled = false;
        loadScriptAudio(activeScript, (done, total) => { if (!cancelled) setProgress({ done, total }); })
            .then(result => {
                if (cancelled) return;
                setAudio(result);
                setReady(prev => new Set(prev).add(activeScript.id));
                if (statuses[activeScript.id] === "approved") {
                    setPatch({ scriptId: activeScript.id, base: result, sentences: activeScript.sentences, changed: [] });
                }
                if (pendingDownloadRef.current === activeScript.id) {
                    pendingDownloadRef.current = null;
                    saveFile(result.url, downloadName(sets.find(s => s.id === activeScript.set_id), activeScript));
                }
            })
            .catch(err => {
                if (cancelled) return;
                if (err instanceof AuthError) handleAuthError();
                else setError(err instanceof Error ? err.message : "Audio generation failed.");
            });
        return () => { cancelled = true; };
        // statuses is only read once the audio is there; re-running on status changes would reset playback.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [activeScript, shouldLoad, retryKey, allScripts, handleAuthError]);

    // Approved scripts with stored clips load the approved audio straight from storage (no generation).
    const activeId = activeScript?.id;
    const hasAudio = audio !== null;
    useEffect(() => {
        if (!activeScript || !storedLoading) return;
        let cancelled = false;
        setProgress(null);
        loadStoredAudio(activeScript, (done, total) => { if (!cancelled) setProgress({ done, total }); })
            .then(result => {
                if (cancelled) return URL.revokeObjectURL(result.url);
                patchUrls.current.push(result.url);
                setAudio(result);
                setPatch({ scriptId: activeScript.id, base: result, sentences: activeScript.sentences, changed: [] });
            })
            .catch(err => {
                if (cancelled) return;
                if (err instanceof AuthError) return handleAuthError();
                setStoredFailed(prev => new Set(prev).add(activeScript.id));
                setUploadError(`Couldn't load the stored audio (${err instanceof Error ? err.message : "error"}) — upload the approved WAV instead.`);
            });
        return () => { cancelled = true; };
        // Keyed on the script, not its object identity, so saving a patch doesn't reload it.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [activeId, storedLoading, hasAudio, handleAuthError]);

    // Uploads a script's approved clips, then records them. Resolves to their keys, or null if it failed.
    const storeApproved = useCallback((script: ReviewScript, clips: (Int16Array | null)[]): Promise<string[] | null> => {
        // After a quick reopen and second approval, wait for the first upload, or it would finish last and win.
        const previous = storingRef.current.get(script.id) ?? Promise.resolve(null);
        setStoringCount(n => n + 1);
        const storing = previous
            .then(latest => storeClips(script.id, script.sentences, clips, latest ?? script.stored_clips ?? []))
            .then(async keys => {
                const sentences = await setStoredClips(script.id, keys, TRIM_VERSION);
                setOverrides(prev => ({ ...prev, [script.id]: { ...prev[script.id], stored_clips: keys, sentences } }));
                markUnsaved(script.id, false);
                return keys;
            })
            .catch(err => {
                if (err instanceof AuthError) handleAuthError();
                else toast.warning(`${script.student_name}'s approved audio isn't saved yet — reload this page to try again, and keep the downloaded WAV.`);
                return null;
            })
            .finally(() => {
                setStoringCount(n => n - 1);
                if (storingRef.current.get(script.id) === storing) storingRef.current.delete(script.id);
            });
        storingRef.current.set(script.id, storing);
        return storing;
    }, [handleAuthError]);

    // Approved audio this page doesn't have: saved after the page loaded, or an upload that was cut off and
    // can be finished from this browser's copy. Never generates.
    const findApproved = useCallback((script: ReviewScript): Promise<void> => {
        const running = findingRef.current.get(script.id);
        if (running) return running;
        const finding = (async () => {
            if (await storingRef.current.get(script.id)) return; // saved by this tab a moment ago
            const saved = await approvedClips(script.id);
            if (!saved) return;
            const { stored_clips, sentences, uploaded } = saved;
            if (stored_clips.length) {
                setOverrides(prev => ({ ...prev, [script.id]: { ...prev[script.id], stored_clips, sentences } }));
                return;
            }
            const clips = await cachedClips(sentences);
            if (!clips) return;
            if (!readUnsaved().includes(script.id) && !(await matchesUploaded(script.id, sentences, clips, uploaded))) return;
            await storeApproved({ ...script, sentences, stored_clips: [] }, clips);
        })().finally(() => findingRef.current.delete(script.id));
        findingRef.current.set(script.id, finding);
        return finding;
    }, [storeApproved]);

    useEffect(() => {
        if (!activeScript || !looking) return;
        let cancelled = false;
        const script = activeScript;
        (async () => {
            // Approved in this tab: the audio is still in memory, even while it uploads.
            if (approvedHereRef.current.has(script.id) && isLoaded(script)) {
                const result = await loadScriptAudio(script);
                if (cancelled) return;
                setAudio(result);
                setPatch({ scriptId: script.id, base: result, sentences: script.sentences, changed: [] });
                return;
            }
            await findApproved(script);
        })()
            .catch(err => { if (err instanceof AuthError) handleAuthError(); })
            .finally(() => { if (!cancelled) setLooked(prev => new Set(prev).add(script.id)); });
        return () => { cancelled = true; };
        // Keyed on the script, not its object identity: one look per opening is enough.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [activeId, looking, findApproved, handleAuthError]);

    // Once per page load: finish uploads this browser didn't complete. Only the browser that holds every clip
    // gets past the first check, so nobody else's page does any work.
    const resumedRef = useRef(false);
    useEffect(() => {
        if (resumedRef.current) return;
        resumedRef.current = true;
        (async () => {
            for (const script of scripts) {
                if (script.status !== "approved" || script.stored_clips?.length) continue;
                if (await cachedClips(script.sentences)) await findApproved(script);
            }
        })().catch(err => { if (err instanceof AuthError) handleAuthError(); });
    }, [scripts, findApproved, handleAuthError]);

    // An unsaved patch, and approved clips still uploading, exist only in this tab.
    const leavingLosesWork = unsavedPatch || storingCount > 0;
    useEffect(() => {
        if (!leavingLosesWork) return;
        const warn = (e: BeforeUnloadEvent) => e.preventDefault();
        window.addEventListener("beforeunload", warn);
        return () => window.removeEventListener("beforeunload", warn);
    }, [leavingLosesWork]);

    // Counts only continuous playback: pauses and jumps (any step over 0.5 s) aren't listening.
    const trackListening = useCallback((a: ScriptAudio, t: number) => {
        const last = lastTickRef.current;
        lastTickRef.current = t;
        if (last === null) return;
        const dt = t - last;
        if (dt <= 0 || dt > 0.5) return;
        let i = 0;
        a.starts.forEach((start, k) => { if (last + 1e-3 >= start) i = k; });
        const offset = t - a.starts[i];
        setReached(r => (i > r.index || (i === r.index && offset > r.offset) ? { index: i, offset } : r));
        if (last >= a.ends[i]) return; // the pause after sentence i
        const time = (heardTimeRef.current[i] ?? 0) + dt;
        heardTimeRef.current[i] = time;
        if (time >= HEARD_SHARE * (a.ends[i] - a.starts[i])) setHeard(prev => (prev.has(i) ? prev : new Set(prev).add(i)));
    }, []);

    // Smooth highlight while playing, and listening progress.
    useEffect(() => {
        if (!playing) return;
        let raf = 0;
        lastTickRef.current = null;
        const tick = () => {
            const el = audioRef.current;
            if (el) {
                setCurrentTime(el.currentTime);
                if (audio) trackListening(audio, el.currentTime);
            }
            raf = requestAnimationFrame(tick);
        };
        raf = requestAnimationFrame(tick);
        return () => cancelAnimationFrame(raf);
    }, [playing, audio, trackListening]);

    const resetListening = () => {
        heardTimeRef.current = [];
        lastTickRef.current = null;
        setHeard(new Set());
        setReached({ index: 0, offset: 0 });
    };

    // Replaced sentences must be heard again (the reviewer can always go back to them).
    const forgetSentences = (indexes: number[]) => {
        if (!indexes.length) return;
        indexes.forEach(i => { heardTimeRef.current[i] = 0; });
        setHeard(prev => new Set([...prev].filter(i => !indexes.includes(i))));
        setReached(r => (indexes.includes(r.index) ? { index: r.index, offset: 0 } : r));
    };

    // Sentence `at` removed (shift = -1) or put back (shift = +1): keep progress on the others.
    const shiftListening = (at: number, shift: 1 | -1) => {
        if (shift < 0) heardTimeRef.current.splice(at, 1);
        else heardTimeRef.current.splice(at, 0, 0);
        setHeard(prev => new Set([...prev].filter(i => shift > 0 || i !== at).map(i => (i > at || (shift > 0 && i === at) ? i + shift : i))));
        setReached(r => (r.index > at || (shift > 0 && r.index === at) ? { index: r.index + shift, offset: r.offset } : r.index === at ? { index: at, offset: 0 } : r));
    };

    const lockedMessage = () => toast.info(`Listen in order — no skipping ahead. Carry on from sentence ${reached.index + 1}.`);

    useEffect(() => {
        if (playing && currentIdx !== null) sentenceRefs.current[currentIdx]?.scrollIntoView({ block: "nearest", behavior: "smooth" });
    }, [currentIdx, playing]);

    const confirmLeavePatch = () =>
        !unsavedPatch || window.confirm("Discard the patch? The patched WAV hasn't been downloaded, so nothing was saved.");

    const leavePatch = () => {
        patchUrls.current.forEach(url => URL.revokeObjectURL(url));
        patchUrls.current = [];
        setPatch(null);
        setUploadError(null);
        setFixPrefill(null);
        resetListening();
    };

    // Stops a pending delayed start (the reviewer moved on, or started playback themselves).
    const cancelAutoplay = useCallback(() => {
        if (autoplayTimerRef.current !== null) window.clearTimeout(autoplayTimerRef.current);
        autoplayTimerRef.current = null;
        setStartingSoon(false);
    }, []);
    useEffect(() => cancelAutoplay, [cancelAutoplay]);

    // `focus`: go straight to this sentence (a flagged one) instead of the start.
    const openScript = (script: ReviewScript, focus: number | null = null) => {
        if (script.id === activeScriptId || !confirmLeavePatch()) return;
        cancelAutoplay();
        leavePatch();
        audioRef.current?.pause();
        setActiveScriptId(script.id);
        mainRef.current?.scrollTo({ top: 0 }); // "Next script" can be clicked at the bottom
        focusRef.current = focus;
        resumeAtRef.current = script.full_listen ? null : focus; // a full listen always starts at the beginning
        setFlagIndex(null);
        setFixIndex(null);
        setAudio(null);
        setError(null);
        setProgress(null);
        setCurrentTime(0);
        setAudioUnlocked(null);
        autoplayRef.current = statuses[script.id] !== "approved";
        if (statuses[script.id] === "pending") {
            markInReview(script.id)
                .then(status => setStatuses(prev => ({ ...prev, [script.id]: status })))
                .catch(() => toast.error("Couldn't update the script status."));
        }
    };

    useEffect(() => {
        if (focusRef.current === null) return;
        sentenceRefs.current[focusRef.current]?.scrollIntoView({ block: "center" });
        focusRef.current = null;
    }, [activeScriptId]);

    const openSet = (setId: string) => {
        if (setId === activeSetId || !confirmLeavePatch()) return;
        cancelAutoplay();
        leavePatch();
        audioRef.current?.pause();
        setActiveSetId(setId);
        setFlagIndex(null);
        setActiveScriptId(undefined);
        setAudioUnlocked(null);
        setFixIndex(null);
        setAudio(null);
        setError(null);
        setProgress(null);
    };

    const retry = () => {
        setError(null);
        setProgress(null);
        setRetryKey(k => k + 1);
    };

    const togglePlay = useCallback(() => {
        const el = audioRef.current;
        if (!el || !audio) return;
        cancelAutoplay();
        if (el.paused) el.play().catch(() => {});
        else el.pause();
    }, [audio, cancelAutoplay]);

    const playSentence = useCallback((i: number) => {
        const el = audioRef.current;
        if (!el || !audio) return;
        const idx = Math.max(0, Math.min(i, audio.starts.length - 1));
        if (lockedFrom !== null && idx >= lockedFrom) {
            toast.info(`Listen in order — no skipping ahead. Carry on from sentence ${reached.index + 1}.`);
            return;
        }
        cancelAutoplay();
        el.currentTime = audio.starts[idx];
        setCurrentTime(audio.starts[idx]);
        el.play().catch(() => {});
    }, [audio, lockedFrom, reached.index, cancelAutoplay]);

    const changeRate = (r: number) => {
        setRate(r);
        if (audioRef.current) audioRef.current.playbackRate = r;
    };

    const openFix = useCallback((i: number, mode: "fix" | "edit" = "fix", prefill: { original: string; spoken: string } | null = null) => {
        if (lockedFrom !== null && i >= lockedFrom) {
            toast.info(`Listen in order — no skipping ahead. Carry on from sentence ${reached.index + 1}.`);
            return;
        }
        audioRef.current?.pause();
        setFlagIndex(null);
        setFixIndex(i);
        setFixMode(mode);
        setFixPrefill(prefill);
    }, [lockedFrom, reached.index]);

    // Saves a script's new sentence list. The audio effect then rebuilds it from cache — only a
    // changed sentence is ever new; neighbours keep their exact takes via frozen context.
    const commitSentences = async (
        script: ReviewScript,
        sentences: Sentence[],
        opts: { message: string; resumeAt: number; undo?: Sentence[]; onUndone?: () => void }
    ): Promise<boolean> => {
        try {
            await saveSentences(script.id, sentences);
        } catch {
            toast.error("Couldn't save the change — try again.");
            return false;
        }
        resumeAtRef.current = opts.resumeAt;
        override(script.id, { sentences });
        setFlagIndex(null);
        setFixIndex(null);
        const undo = opts.undo;
        toast.success(opts.message, undo && {
            duration: 10_000,
            action: {
                label: "Undo",
                onClick: () => {
                    void commitSentences(script, undo, { message: "Restored", resumeAt: opts.resumeAt })
                        .then(ok => { if (ok) opts.onUndone?.(); });
                },
            },
        });
        if (statuses[script.id] === "approved") {
            // The downloaded file no longer matches — require a fresh approval.
            setScriptStatus(script.id, "in_review")
                .then(() => {
                    setStatuses(prev => ({ ...prev, [script.id]: "in_review" }));
                    toast.info("Script reopened — approve again to download the updated file.");
                })
                .catch(() => toast.error("Couldn't reopen the script."));
        }
        return true;
    };

    // Fire-and-forget: logging must never get in the reviewer's way.
    const logChange = (script: ReviewScript, entries: Omit<ChangeLogEntry, "set_id" | "set_name" | "script_id" | "application_number" | "reviewer">[]) => {
        const set = sets.find(s => s.id === script.set_id);
        logChanges(entries.map(e => ({
            set_id: script.set_id,
            set_name: set?.name ?? "",
            script_id: script.id,
            application_number: script.application_number,
            reviewer: reviewer || "unknown",
            ...e,
        }))).catch(err => console.warn("Change log failed:", err));
    };

    const logTake = (take: TakeInfo) => {
        if (!activeScript || fixIndex === null) return;
        logChange(activeScript, [{
            action: "take",
            sentence_index: fixIndex,
            before_original: take.before.original,
            before_spoken: take.before.spoken,
            after_original: take.after.original,
            after_spoken: take.after.spoken,
            take_id: take.takeId,
            seed: take.seed,
        }]);
    };

    const keepFix = async (fixed: Sentence[], entry: LibraryEntry | null, take: TakeInfo, preview: ScriptAudio) => {
        if (!activeScript || fixIndex === null) return;
        const message = fixMode === "edit" ? "Sentence updated" : "Fix saved";
        const index = fixIndex;
        // Keeping a fix settles the sentence's flag; the flag stays on record.
        const flag = shownSentences[index]?.flag;
        const sentences = flag ? fixed.map((s, i) => (i === index
            ? { ...s, flag: { ...flag, resolved: flag.resolved ?? { at: new Date().toISOString(), by: reviewer || "unknown", how: "fixed" as const } } }
            : s)) : fixed;
        let saved: boolean;
        if (patching && patch) {
            // Patch: replace just this sentence in the delivered audio; saved when the patched WAV is downloaded.
            const next = withFreshUrl(preview); // the panel frees its preview URL when it closes
            patchUrls.current.push(next.url);
            resumeAtRef.current = Math.max(0, index - 1);
            setAudio(next);
            setPatch({ ...patch, sentences, changed: [...new Set([...patch.changed, index])].sort((a, b) => a - b) });
            forgetSentences([index]);
            setFixIndex(null);
            setFixPrefill(null);
            toast.success(`Sentence ${index + 1} replaced — download the patched WAV to save it`);
            saved = true;
        } else {
            saved = await commitSentences(activeScript, sentences, {
                message: entry ? `${message} · “${entry.term}” added to library` : message,
                resumeAt: Math.max(0, index - 1),
            });
            if (saved) forgetSentences([index]);
        }
        if (saved) {
            logChange(activeScript, [{
                action: fixMode,
                sentence_index: index,
                before_original: take.before.original,
                before_spoken: take.before.spoken,
                after_original: take.after.original,
                after_spoken: take.after.spoken,
                take_id: take.takeId,
                seed: take.seed,
                library_term: entry?.term ?? null,
                library_spoken: entry?.spoken ?? null,
            }]);
        }
        if (saved && entry) {
            try {
                await saveLibraryEntry({ ...entry, scriptId: activeScript.id });
                setLibrary(prev => [...prev.filter(e => e.term !== entry.term), entry]);
            } catch {
                toast.error("Change saved, but the library entry couldn't be saved.");
            }
        }
    };

    const setFlag = async (i: number, input: { reason: FlagReason; note: string } | null) => {
        if (!activeScript) return;
        const script = activeScript;
        try {
            const result = await flagSentence(script.id, i, script.sentences[i].original, reviewer || "unknown", input);
            if ("error" in result) {
                toast.error(result.error);
                return;
            }
            // The audio is keyed on the spoken text, so this doesn't regenerate or restart anything.
            const apply = (list: Sentence[]) => list.map((s, k) => (k === i ? { ...s, flag: result.flag } : s));
            override(script.id, { sentences: apply(script.sentences) });
            setPatch(p => (p?.scriptId === script.id ? { ...p, sentences: apply(p.sentences) } : p));
            setFlagIndex(null);
            toast.success(input ? `Sentence ${i + 1} flagged — carry on with the rest` : `Flag cleared on sentence ${i + 1}`);
        } catch {
            toast.error("Couldn't save the flag — try again.");
        }
    };

    const openFlagged = (script: ReviewScript, i: number) => {
        if (script.id !== activeScriptId) return openScript(script, i);
        sentenceRefs.current[i]?.scrollIntoView({ block: "center", behavior: "smooth" });
        playSentence(i);
    };

    const startGuide = () => {
        cancelAutoplay();
        autoplayRef.current = false;
        audioRef.current?.pause();
        setGuideOpen(true);
    };
    const closeGuide = useCallback(() => setGuideOpen(false), []);

    // Neighbours keep the context their audio was generated with, so nothing is regenerated.
    const deleteSentence = async (i: number) => {
        if (!activeScript) return;
        const before = activeScript.sentences;
        if (before.length <= 1) {
            toast.error("A script needs at least one sentence.");
            return;
        }
        audioRef.current?.pause();
        const old = requestsFor(before);
        const after = before.flatMap((s, k) => {
            if (k === i) return [];
            if (k === i - 1) return [{ ...s, next_context: old[k].nextText }];
            if (k === i + 1) return [{ ...s, prev_context: old[k].previousText }];
            return [s];
        });
        const script = activeScript;
        const removed = before[i];
        const saved = await commitSentences(script, after, {
            message: `Sentence ${i + 1} deleted`,
            resumeAt: Math.max(0, i - 1),
            undo: before,
            onUndone: () => {
                shiftListening(i, 1);
                logChange(script, [{
                    action: "undo",
                    sentence_index: i,
                    after_original: removed.original,
                    after_spoken: removed.spoken,
                }]);
            },
        });
        if (saved) {
            shiftListening(i, -1);
            logChange(script, [{
                action: "delete",
                sentence_index: i,
                before_original: removed.original,
                before_spoken: removed.spoken,
            }]);
        }
    };

    const [statusBusy, setStatusBusy] = useState(false);

    // Flagged scripts come last: they wait for someone to check them.
    const upcoming = activeScript
        ? setScripts.slice(setScripts.indexOf(activeScript) + 1).concat(setScripts.slice(0, setScripts.indexOf(activeScript)))
            .filter(s => statuses[s.id] !== "approved")
        : [];
    const nextUnapproved = upcoming.find(s => !openFlags(s).length) ?? upcoming[0];
    // Not a flagged one: that waits for a check, perhaps by someone else.
    const scriptToPrepare = nextUnapproved && !openFlags(nextUnapproved).length ? nextUnapproved : undefined;
    const activeFlags = activeScript ? openFlags(activeScript) : [];
    const flaggedScripts = setScripts.filter(s => openFlags(s).length > 0);

    const prepareScript = (script: ReviewScript) => {
        if (isLoaded(script)) return; // ready, or on its way
        loadScriptAudio(script, undefined, true)
            .then(() => setReady(prev => new Set(prev).add(script.id)))
            .catch(() => {}); // opening it retries and shows any error
    };

    const prepareNow = !!audio && !approved && heardCount > 0 && heardCount >= PREPARE_NEXT_AT * shownSentences.length;
    useEffect(() => {
        if (prepareNow && scriptToPrepare) prepareScript(scriptToPrepare);
        // Keyed on the script, not its object identity: once per script is enough, and approve() is the backstop.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [prepareNow, scriptToPrepare?.id]);

    const approve = async () => {
        if (!activeScript || !audio) return;
        const script = activeScript;
        const approvedAudio = audio;
        saveFile(audio.url, downloadName(sets.find(s => s.id === script.set_id), script));
        setStatusBusy(true);
        try {
            await setScriptStatus(script.id, "approved");
            setStatuses(prev => ({ ...prev, [script.id]: "approved" }));
            override(script.id, { full_listen: null });
            logChange(script, [{ action: "approve", sentence_index: null }]);
            setPatch({ scriptId: script.id, base: approvedAudio, sentences: script.sentences, changed: [] });
            // Usually prepared already, halfway through this script; this covers approving before that.
            const next = scriptToPrepare;
            if (next) prepareScript(next);
            toast.success(`${script.student_name} approved and downloaded${next ? (ready.has(next.id) ? ` · ${next.student_name} is ready` : ` · preparing ${next.student_name}`) : ""}`);
            approvedHereRef.current.add(script.id);
            // Keep the exact clips, so anyone can play this version and a later fix regenerates only its sentence.
            markUnsaved(script.id, true);
            void storeApproved(script, approvedAudio.clips);
        } catch {
            toast.error("Downloaded, but couldn't mark the script approved — try again.");
        } finally {
            setStatusBusy(false);
        }
    };

    const reopen = async () => {
        if (!activeScript || !confirmLeavePatch()) return;
        const script = activeScript, id = script.id;
        setPatch(null);
        setFixPrefill(null);
        setStatusBusy(true);
        try {
            // With neither the audio approved in this tab nor stored clips, every sentence is regenerated
            // and may differ from the delivered file.
            const inMemory = approvedHereRef.current.has(id) && isLoaded(script);
            const regenerated = !inMemory && !(await hasStoredAudio(script).catch(() => false));
            const listen = await setScriptStatus(id, "in_review", regenerated
                ? { reason: "Reopened after approval — every sentence was regenerated.", by: reviewer || "unknown" }
                : undefined);
            if (listen !== undefined) override(id, { full_listen: listen });
            logChange(script, [{ action: "reopen", sentence_index: null }]);
            resetListening();
            if (!audio) autoplayRef.current = true; // audio starts generating now that it's back in review
            setStatuses(prev => ({ ...prev, [id]: "in_review" }));
        } catch {
            toast.error("Couldn't reopen the script.");
        } finally {
            setStatusBusy(false);
        }
    };

    // Delivered WAV → sentences, without generating anything.
    const uploadDelivered = async (file: File) => {
        if (!activeScript) return;
        setUploadError(null);
        if (!file.name.includes(activeScript.application_number)
            && !window.confirm(`“${file.name}” doesn't mention ${activeScript.application_number}. Use it for ${activeScript.student_name} anyway?`)) {
            return;
        }
        try {
            const result = audioFromDelivered(parseWav(await file.arrayBuffer()), activeScript.sentences);
            patchUrls.current.push(result.url);
            autoplayRef.current = false;
            setAudio(result);
            setPatch({ scriptId: activeScript.id, base: result, sentences: activeScript.sentences, changed: [] });
            toast.success("Approved audio loaded — fix any sentence; only that sentence is regenerated.");
        } catch (err) {
            setUploadError(err instanceof Error ? err.message : "Couldn't read that file.");
        }
    };

    const confirmListen = async () => {
        if (!activeScript) return;
        const script = activeScript;
        setStatusBusy(true);
        try {
            await confirmFullListen(script.id);
            override(script.id, { full_listen: null });
            logChange(script, [{ action: "listen", sentence_index: null }]);
            toast.success("Full listen confirmed");
        } catch {
            toast.error("Couldn't save the confirmation — try again.");
        } finally {
            setStatusBusy(false);
        }
    };

    const discardPatch = () => {
        if (!patch || !window.confirm("Discard the replaced sentences and go back to the delivered audio?")) return;
        audioRef.current?.pause();
        forgetSentences(patch.changed);
        setFixIndex(null);
        setAudio(patch.base);
        setPatch({ ...patch, sentences: activeScript?.sentences ?? patch.sentences, changed: [] });
    };

    // Downloads <name>_vN.wav and saves the patch; the script stays approved.
    const downloadPatched = async () => {
        if (!activeScript || !audio || !patch || !patch.changed.length) return;
        const script = activeScript, current = audio, p = patch;
        let out = current;
        if (keepLength) {
            const fitted = fitToOriginal(p.base, current, p.changed);
            if ("error" in fitted) {
                toast.error(fitted.error);
                return;
            }
            out = fitted.audio;
            patchUrls.current.push(out.url);
        }
        const file = downloadName(sets.find(s => s.id === script.set_id), script, (script.patches?.length ?? 0) + 2);
        saveFile(out.url, file);
        // Generated audio is trimmed the current way throughout; stored clips keep each sentence's own trim.
        const sentences = p.base.source === "generated" ? p.sentences.map(s => ({ ...s, trim_version: TRIM_VERSION })) : p.sentences;
        setPatchBusy(true);
        try {
            // Stored-clip scripts get the new clips stored too; for an uploaded WAV only the text is saved.
            let stored: string[] | null = null;
            if (current.clips.every(c => c !== null)) {
                stored = await storeClips(script.id, sentences, current.clips, script.stored_clips ?? [])
                    .catch(err => {
                        if (err instanceof AuthError) throw err;
                        toast.warning("Patched audio couldn't be stored — patching again later will need this WAV.");
                        return null;
                    });
            }
            const patches = await savePatch(script.id, sentences, {
                sentences: p.changed,
                length: keepLength ? "original" : "natural",
                source: p.base.source,
                file,
                by: reviewer || "unknown",
            }, stored);
            override(script.id, { sentences, patches, ...(stored ? { stored_clips: stored } : {}) });
            setAudioUnlocked(null); // keep this audio; don't rebuild it from the saved text
            setPatch({ scriptId: script.id, base: current, sentences, changed: [] });
            const changedSentences = p.changed.map(i => i + 1).join(", ");
            const delta = out.duration - p.base.duration;
            toast.success(`Saved ${file} · sentence${p.changed.length > 1 ? "s" : ""} ${changedSentences} replaced · ${Math.abs(delta) < 0.005 ? "same length" : `${delta > 0 ? "+" : "−"}${Math.abs(delta).toFixed(2)} s`}`);
        } catch (err) {
            if (err instanceof AuthError) handleAuthError();
            else toast.error("Downloaded, but the patch couldn't be saved — download it again before leaving.");
        } finally {
            setPatchBusy(false);
        }
    };

    // Keyboard: space = play/pause, ↑/↓ = previous/next sentence, F = fix current sentence.
    useEffect(() => {
        const onKey = (e: KeyboardEvent) => {
            const target = e.target as HTMLElement;
            if (target.closest("input, textarea, [contenteditable=true]")) return;
            if (e.code === "Space") { e.preventDefault(); togglePlay(); }
            else if (e.key === "ArrowDown" && currentIdx !== null) { e.preventDefault(); playSentence(currentIdx + 1); }
            else if (e.key === "ArrowUp" && currentIdx !== null) { e.preventDefault(); playSentence(currentIdx - 1); }
            else if ((e.key === "f" || e.key === "F") && currentIdx !== null && !e.metaKey && !e.ctrlKey) { e.preventDefault(); openFix(currentIdx, "fix"); }
            else if ((e.key === "e" || e.key === "E") && currentIdx !== null && !e.metaKey && !e.ctrlKey) { e.preventDefault(); openFix(currentIdx, "edit"); }
        };
        window.addEventListener("keydown", onKey);
        return () => window.removeEventListener("keydown", onKey);
    }, [togglePlay, playSentence, openFix, currentIdx]);

    const setProgressOf = (items: SetTab["sets"]) => {
        const ids = new Set(items.map(({ set }) => set.id));
        const inSets = allScripts.filter(s => ids.has(s.set_id));
        return { done: inSets.filter(s => statuses[s.id] === "approved").length, total: inSets.length };
    };
    const isFinished = ({ done, total }: { done: number; total: number }) => total > 0 && done === total;
    // A person's tab opens on their first unfinished set.
    const openTab = (tab: SetTab) => {
        if (tab.key === activeTab?.key) return;
        openSet((tab.sets.find(item => !isFinished(setProgressOf([item]))) ?? tab.sets[0]).set.id);
    };

    const nextButton = nextUnapproved && (
        <Button
            size="sm"
            onClick={() => openScript(nextUnapproved, openFlags(nextUnapproved)[0]?.index ?? null)}
            className="bg-indigo-600 hover:bg-indigo-700 text-white"
        >
            {openFlags(nextUnapproved).length ? "Next flagged script" : "Next script"}<ArrowRight />
        </Button>
    );

    // Approve / download / next — shown above and below the sentences, so a reviewer who has just listened
    // to the end doesn't have to scroll back up.
    const scriptActions = activeScript && (
        statuses[activeScript.id] === "approved" && unsavedPatch ? (
            <>
                <label
                    className="flex items-center gap-1.5 text-xs text-slate-400 cursor-pointer"
                    title="The pauses around the new sentences give or take, then the new take is time-stretched (at most 6%), so the file is exactly as long as the delivered one and nothing after the patch moves."
                >
                    <input type="checkbox" checked={keepLength} onChange={e => setKeepLength(e.target.checked)} className="accent-indigo-500" />
                    Keep original length
                </label>
                <Button size="sm" variant="ghost" disabled={patchBusy} onClick={discardPatch} className="text-slate-400">
                    <X />Discard
                </Button>
                <Button
                    size="sm"
                    disabled={patchBusy || fixIndex !== null}
                    onClick={downloadPatched}
                    title={fixIndex !== null ? "Close the open panel first" : undefined}
                    className="bg-emerald-600 hover:bg-emerald-700 text-white"
                >
                    {patchBusy ? <Loader2 className="animate-spin" /> : <Download />}Download patched (v{(activeScript.patches?.length ?? 0) + 2})
                </Button>
            </>
        ) : statuses[activeScript.id] === "approved" ? (
            <>
                <Button
                    size="sm"
                    variant="outline"
                    disabled={(!audio && shouldLoad && !error) || storedLoading || looking}
                    title={audio ? undefined : "Regenerates every sentence (uses ElevenLabs credits)"}
                    onClick={() => {
                        if (audio) {
                            const version = activeScript.patches?.length ? activeScript.patches.length + 1 : undefined;
                            saveFile(audio.url, downloadName(sets.find(s => s.id === activeScript.set_id), activeScript, version));
                        } else {
                            pendingDownloadRef.current = activeScript.id;
                            setAudioUnlocked(activeScript.id);
                        }
                    }}
                >
                    {!audio && shouldLoad && !error ? <Loader2 className="animate-spin" /> : <Download />}Download again
                </Button>
                <Button size="sm" variant="ghost" disabled={statusBusy} onClick={reopen} className="text-slate-400">
                    <Undo2 />Reopen
                </Button>
                {activeScript.full_listen && (
                    <Button
                        size="sm"
                        disabled={!audio || !allHeard || statusBusy}
                        onClick={confirmListen}
                        title={audio && !allHeard ? "Listen to every sentence first" : undefined}
                        className="bg-emerald-600 hover:bg-emerald-700 text-white"
                    >
                        <Headphones />Confirm full listen{audio ? ` (${heardCount}/${shownSentences.length})` : ""}
                    </Button>
                )}
                {!activeScript.full_listen && nextButton}
            </>
        ) : activeFlags.length > 0 ? (
            <>
                <span className="text-xs text-orange-300">Sort the flagged sentence{activeFlags.length > 1 ? "s" : ""} to approve</span>
                {nextButton}
            </>
        ) : (
            <Button
                size="sm"
                disabled={!audio || statusBusy || fixIndex !== null || (listenRequired && !allHeard)}
                onClick={approve}
                title={fixIndex !== null ? "Close the open panel first" : listenRequired && !allHeard ? "Listen to every sentence first" : undefined}
                className="bg-emerald-600 hover:bg-emerald-700 text-white"
            >
                {statusBusy ? <Loader2 className="animate-spin" /> : <Check />}Approve &amp; download
                {listenRequired && !allHeard && ` (${heardCount}/${shownSentences.length} heard)`}
            </Button>
        )
    );

    return (
        <div className="h-screen flex flex-col bg-slate-950 text-slate-50">
            <header className="shrink-0 border-b border-slate-800">
                <div className="px-4 lg:px-6 pt-4 flex items-baseline gap-3">
                    <h1 className="text-lg font-semibold">Script Review</h1>
                    <span className="text-sm text-slate-500">Founder-message audio · ElevenLabs Multilingual v2</span>
                    <Button data-guide="guide-button" size="sm" variant="outline" onClick={startGuide} className="ml-auto self-center">
                        <CircleHelp />Guide
                    </Button>
                    {reviewer && (
                        <span className="text-sm text-slate-500">
                            Reviewing as <span className="text-slate-300">{reviewer}</span>
                            <button onClick={() => { setNameDraft(reviewer); writeReviewer(""); }} className="ml-2 text-indigo-400 hover:text-indigo-300">change</button>
                        </span>
                    )}
                </div>
                <div data-guide="try" className="px-4 lg:px-6 mt-3 w-fit max-w-full">
                    <TryPronunciation pauseMain={() => audioRef.current?.pause()} onAuthError={handleAuthError} />
                </div>
                <nav data-guide="sets" className="mt-3" aria-label="Sets">
                    <div className="px-4 lg:px-6 flex gap-1 overflow-x-auto">
                        {setTabs.map(tab => {
                            const active = tab.key === activeTab?.key;
                            const progress = setProgressOf(tab.sets);
                            return (
                                <button
                                    key={tab.key}
                                    onClick={() => openTab(tab)}
                                    aria-current={active || undefined}
                                    className={`shrink-0 px-4 py-2.5 text-sm border-b-2 transition-colors ${active ? "border-indigo-400 text-white" : "border-transparent text-slate-400 hover:text-slate-200"}`}
                                >
                                    {tab.label}
                                    <span className="ml-2 text-xs text-slate-500">{progress.done}/{progress.total}</span>
                                </button>
                            );
                        })}
                        {sets.length === 0 && <span className="py-2.5 text-sm text-slate-500">No sets uploaded yet.</span>}
                    </div>
                    {activeTab && activeTab.sets.length > 1 && (
                        <div className="px-4 lg:px-6 py-2 flex gap-1.5 overflow-x-auto border-t border-slate-800" role="group" aria-label={`${activeTab.label} sets`}>
                            {activeTab.sets.map(item => {
                                const active = item.set.id === activeSetId;
                                const progress = setProgressOf([item]);
                                const finished = isFinished(progress);
                                return (
                                    <button
                                        key={item.set.id}
                                        onClick={() => openSet(item.set.id)}
                                        aria-current={active || undefined}
                                        className={`shrink-0 inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-sm transition-colors ${active ? "bg-indigo-500/15 ring-1 ring-inset ring-indigo-500/40 text-white" : "text-slate-400 hover:bg-slate-900 hover:text-slate-200"}`}
                                    >
                                        {finished && <Check className="w-3.5 h-3.5 text-emerald-400" aria-label="Finished" />}
                                        {item.label}
                                        <span className={`text-xs ${finished ? "text-emerald-400" : "text-slate-500"}`}>{progress.done}/{progress.total}</span>
                                    </button>
                                );
                            })}
                        </div>
                    )}
                </nav>
            </header>

            <div className="flex-1 min-h-0 flex flex-col lg:flex-row">
                <aside data-guide="scripts" className="shrink-0 max-h-56 lg:max-h-none lg:w-[300px] overflow-y-auto custom-scrollbar border-b lg:border-b-0 lg:border-r border-slate-800">
                    <div data-guide="flag-filter" className="flex gap-1 m-2 mb-0 p-1 rounded-lg bg-slate-900 text-xs" role="group" aria-label="Show">
                        {([[false, "All", setScripts.length], [true, "Flagged", flaggedScripts.length]] as const).map(([value, label, count]) => (
                            <button
                                key={label}
                                onClick={() => setOnlyFlagged(value)}
                                aria-pressed={onlyFlagged === value}
                                className={`flex-1 flex items-center justify-center gap-1.5 rounded-md py-1.5 ${onlyFlagged === value ? "bg-slate-700 text-white" : "text-slate-400 hover:text-slate-200"}`}
                            >
                                {value && <Flag className={`w-3 h-3 ${count ? "text-orange-300" : ""}`} />}{label} <span className="text-slate-500">{count}</span>
                            </button>
                        ))}
                    </div>
                    {onlyFlagged && flaggedScripts.length === 0 && (
                        <p className="p-4 text-sm text-slate-500 text-center">Nothing is flagged in this set.</p>
                    )}
                    <ul className="p-2 space-y-1">
                        {(onlyFlagged ? flaggedScripts : setScripts).map(script => {
                            const active = script.id === activeScriptId;
                            return (
                                <li key={script.id}>
                                    <button
                                        onClick={() => openScript(script, onlyFlagged ? openFlags(script)[0]?.index ?? null : null)}
                                        className={`w-full text-left rounded-lg px-3 py-2.5 transition-colors ${active ? "bg-indigo-500/15 ring-1 ring-indigo-500/40" : "hover:bg-slate-900"}`}
                                    >
                                        <div className="flex items-center justify-between gap-2">
                                            <span className="font-medium truncate">{script.student_name}</span>
                                            <StatusBadge status={statuses[script.id]} />
                                        </div>
                                        {(script.feedback || (script.patches?.length ?? 0) > 0 || openFlags(script).length > 0) && (
                                            <div className="flex flex-wrap justify-end gap-1 mt-1"><ScriptTags script={script} /></div>
                                        )}
                                        <div className="flex items-center justify-between text-xs text-slate-500 mt-0.5">
                                            <span>{script.application_number}</span>
                                            {ready.has(script.id) && !active && (
                                                <span className="flex items-center gap-1 text-indigo-300/80"><CircleDot className="w-3 h-3" />audio ready</span>
                                            )}
                                        </div>
                                    </button>
                                    {onlyFlagged && openFlags(script).map(({ index, flag }) => (
                                        <button
                                            key={index}
                                            onClick={() => openFlagged(script, index)}
                                            className="w-full text-left text-xs text-slate-400 hover:text-slate-200 hover:bg-slate-900 rounded-md pl-4 pr-3 py-1.5"
                                        >
                                            <span className="text-orange-300 mr-1.5">#{index + 1}</span>{flagText(flag)}
                                            <span className="text-slate-600"> · {flag.by}</span>
                                        </button>
                                    ))}
                                </li>
                            );
                        })}
                    </ul>
                </aside>

                <main ref={mainRef} className="flex-1 min-h-0 min-w-0 overflow-y-auto custom-scrollbar">
                    {!activeScript ? (
                        <div className="h-[60vh] flex items-center justify-center text-slate-500 text-sm px-4 text-center">
                            Pick a script on the left — its audio is generated when you open it.
                        </div>
                    ) : (
                        <div className="max-w-3xl mx-auto px-4 lg:px-8 py-6">
                            <div className="flex flex-wrap items-center gap-3 mb-5">
                                <h2 className="text-2xl font-semibold">{activeScript.student_name}</h2>
                                <StatusBadge status={statuses[activeScript.id]} />
                                <ScriptTags script={activeScript} />
                                <span className="text-sm text-slate-500">{activeScript.application_number}</span>
                                <div data-guide="script-actions" className="flex flex-wrap items-center gap-2 ml-auto">{scriptActions}</div>
                            </div>

                            {activeScript.full_listen && (
                                <div className="mb-5 rounded-xl border border-red-500/30 bg-red-500/5 p-4 text-sm flex items-start gap-2.5">
                                    <Headphones className="w-4 h-4 mt-0.5 shrink-0 text-red-300" />
                                    <div className="min-w-0 flex-1 space-y-1">
                                        <p className="text-slate-100 font-medium">Listen to the whole script before {approved ? "confirming" : "approving"}</p>
                                        <p className="text-slate-300">
                                            {activeScript.full_listen.reason} Any sentence may now sound different from the delivered file — not only
                                            the one you&apos;re fixing. Play it from the start: you can go back, but not skip ahead, and{" "}
                                            {approved ? "Confirm full listen" : "Approve"} unlocks once every sentence has been heard.
                                        </p>
                                        <p className="text-xs text-slate-500">
                                            {audio ? `${heardCount} of ${shownSentences.length} sentences heard` : "Load the audio to start"} · flagged {activeScript.full_listen.at.slice(0, 10)} by {activeScript.full_listen.by}
                                        </p>
                                    </div>
                                </div>
                            )}

                            {activeScript.feedback && (() => {
                                const f = activeScript.feedback;
                                const state = feedbackState(activeScript);
                                const suggestions = f.suggestions.filter(sg => sg.index < shownSentences.length);
                                const replaced = (i: number) => (patching && patch!.changed.includes(i))
                                    || (activeScript.patches ?? []).some(p => p.at > f.imported_at && p.sentences.includes(i));
                                return (
                                    <div className={`mb-5 rounded-xl border p-4 text-sm ${state === "open" ? "border-amber-500/30 bg-amber-500/5" : "border-slate-800 bg-slate-900/60"}`}>
                                        <div className="flex items-start gap-2.5">
                                            <MessageSquare className={`w-4 h-4 mt-0.5 shrink-0 ${state === "open" ? "text-amber-300" : "text-slate-500"}`} />
                                            <div className="min-w-0 flex-1 space-y-2">
                                                <p className="text-slate-200 whitespace-pre-line">{f.comment}</p>
                                                <p className="text-xs text-slate-500">
                                                    Client feedback · {f.source}
                                                    {f.no_regen ? " · QC'd: no regen — leave as is" : state === "done" ? " · patched" : ""}
                                                </p>
                                                {!f.no_regen && suggestions.map(sg => {
                                                    const current = shownSentences[sg.index];
                                                    const wordingChanges = sg.original !== current.original;
                                                    return (
                                                        <div key={sg.index} className="flex items-start gap-3 rounded-lg bg-slate-950/50 border border-slate-800 px-3 py-2">
                                                            <span className="text-xs tabular-nums text-slate-500 pt-0.5 w-8 shrink-0">#{sg.index + 1}</span>
                                                            <div className="min-w-0 flex-1 space-y-1">
                                                                {wordingChanges && <p className="text-slate-300">{sg.original}</p>}
                                                                <p className="text-xs text-slate-500"><span className="uppercase tracking-wide mr-1.5">Send as</span>{sg.spoken}</p>
                                                                {sg.note && <p className="text-xs text-amber-200/80">{sg.note}</p>}
                                                            </div>
                                                            {replaced(sg.index) ? (
                                                                <span className="text-xs text-emerald-400 flex items-center gap-1 shrink-0 pt-0.5"><Check className="w-3.5 h-3.5" />Replaced</span>
                                                            ) : (
                                                                <Button
                                                                    size="sm"
                                                                    variant="outline"
                                                                    disabled={!audio}
                                                                    title={audio ? undefined : "Load the approved audio first"}
                                                                    onClick={() => {
                                                                        openFix(sg.index, wordingChanges ? "edit" : "fix", { original: sg.original, spoken: sg.spoken });
                                                                        sentenceRefs.current[sg.index]?.scrollIntoView({ block: "center", behavior: "smooth" });
                                                                    }}
                                                                    className="shrink-0"
                                                                >
                                                                    <Wand2 />Use suggestion
                                                                </Button>
                                                            )}
                                                        </div>
                                                    );
                                                })}
                                            </div>
                                        </div>
                                    </div>
                                );
                            })()}

                            {/* Player */}
                            <div data-guide="player" className="sticky top-3 z-10 bg-slate-900/95 backdrop-blur border border-slate-800 rounded-2xl p-4 mb-6">
                                {error ? (
                                    <div className="flex items-center gap-3 text-red-400 text-sm">
                                        <AlertCircle className="w-5 h-5 shrink-0" />
                                        <span className="flex-1">{error}</span>
                                        <Button size="sm" variant="outline" onClick={retry}><RotateCcw className="w-4 h-4" />Retry</Button>
                                    </div>
                                ) : looking ? (
                                    <div className="flex items-center gap-2 text-sm text-slate-400">
                                        <Loader2 className="w-4 h-4 animate-spin text-indigo-400" />
                                        Looking for the approved audio…
                                    </div>
                                ) : !audio && storedLoading ? (
                                    <div className="space-y-2">
                                        <div className="flex items-center gap-2 text-sm text-slate-400">
                                            <Loader2 className="w-4 h-4 animate-spin text-indigo-400" />
                                            Loading the approved audio… {progress ? `${progress.done}/${progress.total} sentences` : ""}
                                        </div>
                                        <div className="h-1.5 bg-slate-800 rounded-full overflow-hidden">
                                            <div className="h-full bg-emerald-500 transition-all" style={{ width: `${progress ? (100 * progress.done) / progress.total : 0}%` }} />
                                        </div>
                                    </div>
                                ) : !audio && !shouldLoad ? (
                                    <div className="space-y-3 text-sm">
                                        <div className="flex items-start gap-3">
                                            <CheckCircle2 className="w-5 h-5 text-emerald-400 shrink-0 mt-0.5" />
                                            <p className="flex-1 text-slate-300">
                                                Approved, but its audio wasn’t fully saved, so it can’t play here yet. It saves itself when the
                                                person who approved it opens this page in the same browser. Or upload the WAV they downloaded.
                                            </p>
                                        </div>
                                        <label
                                            onDragOver={e => e.preventDefault()}
                                            onDrop={e => {
                                                e.preventDefault();
                                                const file = e.dataTransfer.files[0];
                                                if (file) void uploadDelivered(file);
                                            }}
                                            className="flex flex-wrap items-center justify-center gap-2 rounded-xl border border-dashed border-slate-700 hover:border-indigo-400 hover:bg-indigo-500/5 px-4 py-5 cursor-pointer text-slate-300"
                                        >
                                            <FileAudio className="w-5 h-5 text-indigo-300" />
                                            Drop the approved WAV here or <span className="text-indigo-300">choose a file</span>
                                            <input
                                                type="file"
                                                accept=".wav,audio/wav,audio/x-wav"
                                                className="hidden"
                                                onChange={e => {
                                                    const file = e.target.files?.[0];
                                                    e.target.value = "";
                                                    if (file) void uploadDelivered(file);
                                                }}
                                            />
                                        </label>
                                        {uploadError && (
                                            <p className="flex items-start gap-2 text-red-400"><AlertCircle className="w-4 h-4 mt-0.5 shrink-0" />{uploadError}</p>
                                        )}
                                        <p className="text-xs text-slate-500">
                                            The file stays in this browser. No WAV? <span className="text-slate-300">Download again</span> regenerates
                                            every sentence (uses credits), or{" "}
                                            <button onClick={reopen} disabled={statusBusy} className="text-indigo-400 hover:text-indigo-300">reopen</button> to review from scratch.
                                        </p>
                                    </div>
                                ) : !audio ? (
                                    <div className="space-y-2">
                                        <div className="flex items-center gap-2 text-sm text-slate-400">
                                            <Loader2 className="w-4 h-4 animate-spin text-indigo-400" />
                                            Preparing audio… {progress ? `${progress.done}/${progress.total} sentences` : ""}
                                        </div>
                                        <div className="h-1.5 bg-slate-800 rounded-full overflow-hidden">
                                            <div
                                                className="h-full bg-indigo-500 transition-all"
                                                style={{ width: `${progress ? (100 * progress.done) / progress.total : 0}%` }}
                                            />
                                        </div>
                                    </div>
                                ) : (
                                    <div className="flex items-center gap-3">
                                        <Button size="icon-lg" onClick={togglePlay} className="rounded-full bg-indigo-600 hover:bg-indigo-700 text-white shrink-0" aria-label={playing ? "Pause" : "Play"}>
                                            {playing ? <Pause className="w-5 h-5" /> : <Play className="w-5 h-5 ml-0.5" />}
                                        </Button>
                                        <Button size="icon-sm" variant="ghost" onClick={() => playSentence((currentIdx ?? 0) - 1)} aria-label="Previous sentence"><ChevronUp /></Button>
                                        <Button size="icon-sm" variant="ghost" onClick={() => playSentence((currentIdx ?? 0) + 1)} aria-label="Next sentence"><ChevronDown /></Button>
                                        <span className="text-xs tabular-nums text-slate-400 w-20 text-center shrink-0">
                                            {startingSoon ? "Starting…" : `${formatTime(currentTime)} / ${formatTime(audio.duration)}`}
                                        </span>
                                        <input
                                            type="range"
                                            min={0}
                                            max={audio.duration}
                                            step={0.01}
                                            value={currentTime}
                                            onChange={e => {
                                                let t = Number(e.target.value);
                                                if (lockedFrom !== null) {
                                                    const index = Math.min(reached.index, audio.starts.length - 1);
                                                    const limit = audio.starts[index] + reached.offset;
                                                    if (t > limit) {
                                                        t = limit;
                                                        lockedMessage();
                                                    }
                                                }
                                                if (audioRef.current) audioRef.current.currentTime = t;
                                                setCurrentTime(t);
                                            }}
                                            className="flex-1 min-w-0 accent-indigo-500"
                                            aria-label="Seek"
                                        />
                                        <div className="hidden sm:flex gap-1 shrink-0">
                                            {SPEEDS.map(s => (
                                                <button
                                                    key={s}
                                                    onClick={() => changeRate(s)}
                                                    className={`text-xs px-2 py-1 rounded-md border ${rate === s ? "border-indigo-500 bg-indigo-500/15 text-indigo-300" : "border-slate-700 text-slate-400 hover:text-slate-200"}`}
                                                >
                                                    {s}×
                                                </button>
                                            ))}
                                        </div>
                                    </div>
                                )}
                            </div>

                            {patching && (
                                <p className="text-xs text-slate-500 -mt-3 mb-5">
                                    Patch mode · playing {audio!.source === "upload" ? "the WAV you uploaded" : audio!.source === "stored" ? "the stored approved audio" : "regenerated audio"}.
                                    {" "}Fix or edit a sentence to replace just that sentence — the script stays approved.
                                    {unsavedPatch && <span className="text-emerald-400"> {patch!.changed.length} replaced — download the patched WAV to save.</span>}
                                </p>
                            )}

                            {/* Sentences */}
                            <ol className="space-y-1">
                                {shownSentences.map((sentence, i) => {
                                    const current = audio !== null && currentIdx === i;
                                    const newParagraph = i > 0 && sentence.paragraph !== shownSentences[i - 1].paragraph;
                                    const replaced = patching && patch!.changed.includes(i);
                                    const flagged = feedbackState(activeScript) === "open" && activeScript.feedback!.suggestions.some(sg => sg.index === i);
                                    const locked = isLocked(i);
                                    const wasHeard = listenRequired && heard.has(i);
                                    return (
                                        <li key={i} className={newParagraph ? "pt-4" : ""}>
                                            <div data-guide={i === 0 ? "sentence" : undefined} className={`group flex items-start rounded-xl border-l-2 transition-colors ${current ? "bg-indigo-500/10 border-indigo-400" : "border-transparent hover:bg-slate-900"}`}>
                                                <button
                                                    ref={el => { sentenceRefs.current[i] = el; }}
                                                    onClick={() => playSentence(i)}
                                                    disabled={!audio}
                                                    title={locked ? "Not heard yet — listen in order" : undefined}
                                                    className={`flex-1 min-w-0 text-left px-4 py-3 disabled:cursor-default ${locked ? "opacity-50 cursor-not-allowed" : ""}`}
                                                >
                                                    <div className="flex gap-3">
                                                        <span className={`text-xs tabular-nums pt-1 w-5 shrink-0 ${current ? "text-indigo-300" : flagged ? "text-amber-300" : wasHeard ? "text-emerald-400" : "text-slate-600"}`} title={wasHeard ? "Heard" : undefined}>{i + 1}</span>
                                                        <div className="min-w-0">
                                                            <p className={`leading-relaxed ${current ? "text-white" : "text-slate-300"}`}>
                                                                {sentence.original}
                                                                {replaced && <span className="ml-2 text-[10px] uppercase tracking-wide text-emerald-400">replaced</span>}
                                                            </p>
                                                            {sentence.spoken !== sentence.original && (
                                                                <p className="text-xs text-slate-500 mt-1">
                                                                    <span className="uppercase tracking-wide mr-1.5">Sent as</span>{sentence.spoken}
                                                                </p>
                                                            )}
                                                        </div>
                                                    </div>
                                                </button>
                                                <div data-guide={i === 0 ? "sentence-actions" : undefined} className={`flex items-center gap-0.5 mt-2 mr-2 shrink-0 ${fixIndex === i || flagIndex === i || current || (guideOpen && i === 0) ? "opacity-100" : "opacity-0 group-hover:opacity-100 focus-within:opacity-100"}`}>
                                                    <Button
                                                        size="sm"
                                                        variant="ghost"
                                                        disabled={!audio || locked}
                                                        onClick={() => (fixIndex === i && fixMode === "fix" ? setFixIndex(null) : openFix(i, "fix"))}
                                                        className="text-slate-400 hover:text-white"
                                                        title="Fix pronunciation (F)"
                                                    >
                                                        <Pencil />Fix
                                                    </Button>
                                                    <Button
                                                        size="icon-sm"
                                                        variant="ghost"
                                                        disabled={!audio || locked}
                                                        onClick={() => (fixIndex === i && fixMode === "edit" ? setFixIndex(null) : openFix(i, "edit"))}
                                                        className="text-slate-400 hover:text-white"
                                                        title="Edit sentence text (E)"
                                                        aria-label="Edit sentence text"
                                                    >
                                                        <Type />
                                                    </Button>
                                                    <Button
                                                        size="icon-sm"
                                                        variant="ghost"
                                                        disabled={!audio || patching || shownSentences.length <= 1}
                                                        onClick={() => deleteSentence(i)}
                                                        className="text-slate-400 hover:text-red-400"
                                                        title={patching ? "Deleting isn't available when patching delivered audio" : "Delete sentence"}
                                                        aria-label="Delete sentence"
                                                    >
                                                        <Trash2 />
                                                    </Button>
                                                    {!approved && !(sentence.flag && !sentence.flag.resolved) && (
                                                        <Button
                                                            size="sm"
                                                            variant="ghost"
                                                            disabled={locked}
                                                            onClick={() => {
                                                                audioRef.current?.pause();
                                                                setFixIndex(null);
                                                                setFlagIndex(flagIndex === i ? null : i);
                                                            }}
                                                            className="text-slate-400 hover:text-orange-300"
                                                            title="Can't fix it? Flag it for someone to check"
                                                        >
                                                            <Flag />Flag
                                                        </Button>
                                                    )}
                                                </div>
                                            </div>
                                            {sentence.flag && !sentence.flag.resolved && (
                                                <FlagNote flag={sentence.flag} onClear={() => setFlag(i, null)} />
                                            )}
                                            {flagIndex === i && (
                                                <FlagForm
                                                    key={`${activeScript.id}-${i}`}
                                                    onSave={(reason, note) => setFlag(i, { reason, note })}
                                                    onCancel={() => setFlagIndex(null)}
                                                />
                                            )}
                                            {fixIndex === i && audio && (
                                                <FixPanel
                                                    key={`${activeScript.id}-${i}-${fixMode}-${fixPrefill?.spoken ?? ""}`}
                                                    mode={fixMode}
                                                    script={patching ? { ...activeScript, sentences: shownSentences } : activeScript}
                                                    index={i}
                                                    audio={audio}
                                                    library={library}
                                                    initial={fixPrefill}
                                                    pauseMain={() => audioRef.current?.pause()}
                                                    onTake={logTake}
                                                    onKeep={keepFix}
                                                    onClose={() => { setFixIndex(null); setFixPrefill(null); }}
                                                    onAuthError={handleAuthError}
                                                />
                                            )}
                                        </li>
                                    );
                                })}
                            </ol>

                            <div className="mt-6 pt-5 border-t border-slate-800 flex flex-wrap items-center justify-end gap-2">{scriptActions}</div>

                            <p className="text-xs text-slate-600 mt-6 flex items-center gap-1.5">
                                <CheckCircle2 className="w-3.5 h-3.5" />
                                Space play/pause · ↑ ↓ previous/next sentence · F fix · E edit the current sentence · click a sentence to play from there
                            </p>
                        </div>
                    )}
                </main>
            </div>

            {reviewer === "" && (
                <div className="fixed inset-0 z-50 bg-slate-950/80 backdrop-blur-sm flex items-center justify-center p-4">
                    <form
                        onSubmit={e => { e.preventDefault(); if (!nameDraft.trim()) return; writeReviewer(nameDraft.trim()); if (!guideSeen()) startGuide(); }}
                        className="w-full max-w-sm bg-slate-900 border border-slate-800 rounded-2xl p-6 space-y-4"
                    >
                        <div>
                            <h2 className="text-lg font-semibold">What&apos;s your name?</h2>
                            <p className="text-sm text-slate-400 mt-1">It&apos;s saved with your fixes and edits so we can learn from them. Asked once per browser.</p>
                        </div>
                        <input
                            autoFocus
                            value={nameDraft}
                            onChange={e => setNameDraft(e.target.value)}
                            placeholder="e.g. Priya"
                            maxLength={100}
                            className="w-full h-11 rounded-lg bg-slate-950 border border-slate-700 focus:border-indigo-500 outline-none px-3"
                        />
                        <Button type="submit" disabled={!nameDraft.trim()} className="w-full h-11 bg-indigo-600 hover:bg-indigo-700 text-white">
                            Continue
                        </Button>
                    </form>
                </div>
            )}

            {guideOpen && <Guide onClose={closeGuide} />}

            <audio
                ref={audioRef}
                src={audio?.url}
                preload="auto"
                onLoadedMetadata={e => { e.currentTarget.playbackRate = rate; }}
                onCanPlay={e => {
                    if (resumeAtRef.current !== null && audio) {
                        e.currentTarget.currentTime = audio.starts[Math.min(resumeAtRef.current, audio.starts.length - 1)];
                        setCurrentTime(e.currentTarget.currentTime);
                        resumeAtRef.current = null;
                    }
                    if (!autoplayRef.current) return;
                    autoplayRef.current = false;
                    const el = e.currentTarget;
                    cancelAutoplay();
                    setStartingSoon(true);
                    autoplayTimerRef.current = window.setTimeout(() => {
                        autoplayTimerRef.current = null;
                        setStartingSoon(false);
                        el.play().catch(() => {});
                    }, AUTOPLAY_DELAY_MS);
                }}
                onPlay={() => setPlaying(true)}
                onPause={() => { setPlaying(false); if (audioRef.current) setCurrentTime(audioRef.current.currentTime); }}
                onEnded={() => setPlaying(false)}
                onSeeked={e => setCurrentTime(e.currentTarget.currentTime)}
                className="hidden"
            />
        </div>
    );
}
