"use client";

import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { ArrowRight, Check, Flag, Pencil, Play, Trash2, Type, Wand2, X } from "lucide-react";
import { Button } from "@/components/ui/button";

// Step-by-step tour for new reviewers. Each step points at the real control (data-guide="…" in
// ReviewApp). When it isn't on screen — no script is open yet — the card shows a small example instead,
// so the tour never has to open a script, which would generate audio and spend credits.

const SEEN_KEY = "review-guide-seen";

export function guideSeen(): boolean {
    try {
        return localStorage.getItem(SEEN_KEY) === "1";
    } catch {
        return true; // storage blocked: don't show it on every visit
    }
}

function markSeen() {
    try {
        localStorage.setItem(SEEN_KEY, "1");
    } catch {
        // storage blocked — the Guide button still opens it
    }
}

const Chip = ({ children, className = "border-slate-700 text-slate-300" }: { children: ReactNode; className?: string }) => (
    <span className={`inline-flex items-center gap-1.5 rounded-md border px-2 py-1 text-xs [&>svg]:w-3.5 [&>svg]:h-3.5 ${className}`}>{children}</span>
);
const GREEN = "border-emerald-600 bg-emerald-600 text-white";
const INDIGO = "border-indigo-600 bg-indigo-600 text-white";

const ExampleSentence = () => (
    <div>
        <p className="text-slate-200">When you spoke with Gaurav, he was impressed.</p>
        <p className="text-xs text-slate-500 mt-1"><span className="uppercase tracking-wide mr-1.5">Sent as</span>When you spoke with गौरव, he was impressed.</p>
    </div>
);

interface Step {
    target?: string;
    title: string;
    body: ReactNode;
    example?: ReactNode;
}

const STEPS: Step[] = [
    {
        title: "Welcome to Script Review",
        body: "Every student gets a personal welcome message, read out by a computer voice. The voice sometimes gets names wrong, especially Indian ones. Your job is to listen to each message, fix what sounds wrong, and approve it.",
    },
    {
        target: "sets",
        title: "Your sets",
        body: "Click the tab with your initials to see your sets, then work through them one at a time. The numbers show how many scripts are approved out of the total, and a finished set gets a green tick.",
    },
    {
        target: "scripts",
        title: "Pick a script",
        body: "Each row is one student. Pending means nobody has opened it, In review means someone has started, and Approved means it's done. Opening a script creates its audio, which costs money, so only open the ones you're going to review.",
    },
    {
        target: "player",
        title: "Listen",
        body: "The audio is made when you open the script, then starts by itself. Play or pause here, jump between sentences, or speed it up.",
        example: (
            <div className="flex items-center gap-3">
                <span className="w-8 h-8 rounded-full bg-indigo-600 text-white inline-flex items-center justify-center"><Play className="w-4 h-4 ml-0.5" /></span>
                <span className="text-xs tabular-nums text-slate-400">0:04 / 0:52</span>
                <span className="h-1.5 flex-1 rounded-full bg-slate-800 overflow-hidden"><span className="block h-full w-1/12 bg-indigo-500" /></span>
            </div>
        ),
    },
    {
        target: "sentence",
        title: "Follow the sentences",
        body: "The sentence being read is highlighted. Click any sentence to play from there. The grey “Sent as” line is what the voice was given. Names are often in Hindi script there, because that makes the voice say them properly.",
        example: <ExampleSentence />,
    },
    {
        target: "sentence-actions",
        title: "Fix a word that sounds wrong",
        body: (
            <ol className="list-decimal pl-5 space-y-1">
                <li>Click <b>Fix</b> and choose another spelling for the name, or type your own.</li>
                <li>Click <b>Generate new take</b> and listen.</li>
                <li>Click <b>Keep new</b> if it&apos;s better. If not, try another take.</li>
            </ol>
        ),
        example: (
            <div className="flex flex-wrap gap-1.5">
                <Chip><Pencil />Fix</Chip><Chip className={INDIGO}><Wand2 />Generate new take</Chip><Chip className={GREEN}><Check />Keep new</Chip>
            </div>
        ),
    },
    {
        target: "sentence-actions",
        title: "Change or remove a sentence",
        body: "Next to Fix, the T button changes the wording and the bin removes the sentence. Use Fix for how something sounds, and T only when the words themselves are wrong.",
        example: <div className="flex gap-1.5"><Chip><Type />Edit text</Chip><Chip><Trash2 />Delete</Chip></div>,
    },
    {
        target: "sentence-actions",
        title: "Can't fix it? Flag it",
        body: "If a sentence still sounds wrong after a few tries, click Flag, pick the reason and move on. A short note, such as which name and how it should sound, helps whoever checks it. Someone else will look at it. The script can't be approved until the flag is sorted, so go to the next script.",
        example: <Chip className="border-orange-500/50 text-orange-300"><Flag />Flag</Chip>,
    },
    {
        target: "script-actions",
        title: "Approve and move on",
        body: "When everything sounds right, click Approve & download. The audio file is saved to your computer, and a Next script button appears. The same buttons are below the last sentence.",
        example: <div className="flex gap-1.5"><Chip className={GREEN}><Check />Approve &amp; download</Chip><Chip className={INDIGO}>Next script<ArrowRight /></Chip></div>,
    },
    {
        target: "flag-filter",
        title: "See what's flagged",
        body: "Choose Flagged to list only the scripts with a flagged sentence, and click one to go straight to it. Keeping a fix clears the flag. If the sentence is fine as it is, click Clear flag.",
    },
    {
        target: "try",
        title: "Test a spelling",
        body: "Not sure how a spelling will sound? Type it here and click Hear. It doesn't change any script.",
    },
    {
        target: "guide-button",
        title: "That's it",
        body: "Pick a script on the left to start. You can open this guide again from here at any time.",
    },
];

const CARD_WIDTH = 380;
const MARGIN = 12;

interface Box { top: number; left: number; width: number; height: number }

export default function Guide({ onClose }: { onClose: () => void }) {
    const [index, setIndex] = useState(0);
    const [box, setBox] = useState<Box | null>(null); // the highlighted control; null = not on screen
    const [position, setPosition] = useState<{ top: number; left: number } | null>(null);
    const cardRef = useRef<HTMLDivElement>(null);
    const step = STEPS[index];
    const last = index === STEPS.length - 1;

    const close = useCallback(() => {
        markSeen();
        onClose();
    }, [onClose]);

    const measure = useCallback(() => {
        const card = cardRef.current;
        if (!card) return;
        const vw = window.innerWidth, vh = window.innerHeight;
        const width = card.offsetWidth, height = card.offsetHeight;
        const clamp = (v: number, max: number) => Math.max(MARGIN, Math.min(v, max - MARGIN));
        const r = step.target ? document.querySelector(`[data-guide="${step.target}"]`)?.getBoundingClientRect() : undefined;
        // The part of the control that is on screen, with a little room around it.
        const top = r ? Math.max(4, r.top - 6) : 0, bottom = r ? Math.min(vh - 4, r.bottom + 6) : 0;
        const left = r ? Math.max(4, r.left - 6) : 0, right = r ? Math.min(vw - 4, r.right + 6) : 0;
        if (!r || !r.width || !r.height || bottom <= top || right <= left) {
            setBox(null);
            setPosition({ top: clamp((vh - height) / 2, vh - height), left: clamp((vw - width) / 2, vw - width) });
            return;
        }
        setBox({ top, left, width: right - left, height: bottom - top });
        const x = clamp(left, vw - width);
        if (bottom + MARGIN + height <= vh - MARGIN) setPosition({ top: bottom + MARGIN, left: x });
        else if (top - MARGIN - height >= MARGIN) setPosition({ top: top - MARGIN - height, left: x });
        else setPosition({ top: clamp(top, vh - height), left: clamp(right + MARGIN, vw - width) });
    }, [step.target]);

    useLayoutEffect(() => {
        if (step.target) document.querySelector(`[data-guide="${step.target}"]`)?.scrollIntoView({ block: "nearest" });
        // Fires once on observe (before paint), and again when the card's height changes with the example.
        const observer = new ResizeObserver(measure);
        if (cardRef.current) observer.observe(cardRef.current);
        window.addEventListener("resize", measure);
        window.addEventListener("scroll", measure, true);
        return () => {
            observer.disconnect();
            window.removeEventListener("resize", measure);
            window.removeEventListener("scroll", measure, true);
        };
    }, [step, measure]);

    // While the guide is open the page's own shortcuts (space, arrows, F, E) stay off.
    useEffect(() => {
        const onKey = (e: KeyboardEvent) => {
            if (e.metaKey || e.ctrlKey || e.key === "Tab" || e.key === "Enter") return;
            e.stopPropagation();
            if (e.key === "Escape") close();
            else if (e.key === "ArrowRight") setIndex(i => Math.min(i + 1, STEPS.length - 1));
            else if (e.key === "ArrowLeft") setIndex(i => Math.max(i - 1, 0));
        };
        window.addEventListener("keydown", onKey, true);
        return () => window.removeEventListener("keydown", onKey, true);
    }, [close]);

    return (
        <div className="fixed inset-0 z-50" role="dialog" aria-modal="true" aria-label="Guide">
            {box ? (
                <div
                    className="absolute rounded-xl pointer-events-none"
                    style={{ ...box, boxShadow: "0 0 0 2px rgb(129 140 248), 0 0 0 9999px rgb(2 6 23 / 0.75)" }}
                />
            ) : (
                <div className="absolute inset-0 bg-slate-950/75" />
            )}
            <div
                ref={cardRef}
                className="absolute max-w-[calc(100vw-24px)] max-h-[calc(100vh-24px)] overflow-y-auto rounded-2xl border border-slate-700 bg-slate-900 p-5 text-sm text-slate-300 shadow-xl"
                style={{ width: CARD_WIDTH, top: position?.top ?? 0, left: position?.left ?? 0, visibility: position ? "visible" : "hidden" }}
            >
                <div className="flex items-start justify-between gap-3">
                    <h2 className="text-base font-semibold text-white">{step.title}</h2>
                    <button onClick={close} aria-label="Close guide" className="text-slate-500 hover:text-white"><X className="w-4 h-4" /></button>
                </div>
                <div className="mt-2 leading-relaxed" aria-live="polite">{step.body}</div>
                {!box && step.example && (
                    <div className="mt-3 rounded-lg border border-slate-800 bg-slate-950/60 p-3">{step.example}</div>
                )}
                <div className="mt-4 flex items-center gap-2">
                    <span className="text-xs text-slate-500 mr-auto">{index + 1} of {STEPS.length}</span>
                    {index > 0 && <Button size="sm" variant="ghost" onClick={() => setIndex(index - 1)} className="text-slate-400">Back</Button>}
                    <Button size="sm" autoFocus onClick={() => (last ? close() : setIndex(index + 1))} className="bg-indigo-600 hover:bg-indigo-700 text-white">
                        {last ? "Start reviewing" : "Next"}
                    </Button>
                </div>
            </div>
        </div>
    );
}
