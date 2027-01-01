"use client";

import { useState } from "react";
import { Check, Flag, Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { FLAG_REASONS, type FlagReason, type SentenceFlag } from "@/lib/review/types";

// The note is what makes a flag useful later, so each reason asks for the specific thing.
const NOTE_HINT: Record<FlagReason, string> = {
    name: "Which name, and how should it sound?",
    word: "Which word, and how should it sound?",
    sound: "Where in the sentence, and what do you hear?",
    other: "What's wrong?",
};

const REASONS = Object.entries(FLAG_REASONS) as [FlagReason, string][];

/** "Tried several times, a name still sounds wrong — Gaurav, should be Gow-rav" */
export const flagText = (flag: SentenceFlag) => `${FLAG_REASONS[flag.reason]}${flag.note ? ` — ${flag.note}` : ""}`;

export function FlagForm({ onSave, onCancel }: {
    onSave: (reason: FlagReason, note: string) => Promise<void>;
    onCancel: () => void;
}) {
    const [reason, setReason] = useState<FlagReason | null>(null);
    const [note, setNote] = useState("");
    const [busy, setBusy] = useState(false);

    const ready = !!reason && (reason !== "other" || note.trim() !== "");

    const save = async () => {
        if (!reason || !ready || busy) return;
        setBusy(true);
        try {
            await onSave(reason, note.trim());
        } finally {
            setBusy(false);
        }
    };

    return (
        <form
            onSubmit={e => { e.preventDefault(); void save(); }}
            className="mt-2 mb-3 ml-8 rounded-xl border border-orange-500/30 bg-slate-900 p-4 space-y-3"
        >
            <p className="text-sm text-slate-200">Why are you flagging this sentence?</p>
            <div className="flex flex-col items-start gap-1.5">
                {REASONS.map(([key, label]) => (
                    <button
                        key={key}
                        type="button"
                        onClick={() => setReason(key)}
                        aria-pressed={reason === key}
                        className={`text-left text-sm px-3 py-1.5 rounded-lg border transition-colors ${reason === key ? "border-orange-400 bg-orange-500/15 text-white" : "border-slate-700 text-slate-300 hover:border-orange-400"}`}
                    >
                        {label}
                    </button>
                ))}
            </div>
            <input
                value={note}
                onChange={e => setNote(e.target.value)}
                maxLength={500}
                placeholder={reason ? `${NOTE_HINT[reason]}${reason === "other" ? "" : " (optional)"}` : "Pick a reason first, then add a note"}
                aria-label="Note"
                className="w-full h-9 rounded-lg bg-slate-950 border border-slate-700 focus:border-orange-400 outline-none px-3 text-sm"
            />
            <div className="flex items-center gap-2">
                <Button type="submit" size="sm" disabled={!ready || busy} className="bg-orange-600 hover:bg-orange-700 text-white">
                    {busy ? <Loader2 className="animate-spin" /> : <Flag />}Flag sentence
                </Button>
                <Button type="button" size="sm" variant="ghost" onClick={onCancel} className="text-slate-400">Cancel</Button>
            </div>
        </form>
    );
}

export function FlagNote({ flag, onClear }: { flag: SentenceFlag; onClear: () => Promise<void> }) {
    const [busy, setBusy] = useState(false);
    return (
        <div className="mt-1 mb-2 ml-12 mr-2 flex items-start gap-2 rounded-lg border border-orange-500/30 bg-orange-500/5 px-3 py-2 text-sm">
            <Flag className="w-3.5 h-3.5 mt-1 shrink-0 text-orange-300" />
            <div className="min-w-0 flex-1">
                <p className="text-slate-200 break-words">{flagText(flag)}</p>
                <p className="text-xs text-slate-500">Flagged by {flag.by} · {flag.at.slice(0, 10)}</p>
            </div>
            <Button
                size="sm"
                variant="ghost"
                disabled={busy}
                onClick={async () => { setBusy(true); try { await onClear(); } finally { setBusy(false); } }}
                title="The sentence is fine as it is"
                className="text-slate-400 hover:text-white shrink-0"
            >
                {busy ? <Loader2 className="animate-spin" /> : <Check />}Clear flag
            </Button>
        </div>
    );
}
