// Did our defaults work? Compares what was prepared with what reviewers finally approved.
// Run this BEFORE changes.mjs when preparing a new set.
//
//   node review-tool/cli/outcomes.mjs
//
// Why not just count fixes (changes.mjs)? In Round 1 that went wrong in three ways:
//   1. It had no denominator: 18 fixes looked like a rule, without the 100+ sentences left alone.
//   2. One reviewer who rewrites everything produced most of the "patterns".
//   3. In-between attempts were read as preferences. Only the approved text is a preference; the
//      attempts on the way there are re-rolls until a take sounded right.
// So: a default is judged by how often it SURVIVED approval and how often its sentence was RETRIED,
// per reviewer, and a reviewer who changes far more than the others is shown but not counted.
//
// Needs review-tool/sets/*.prepared.json (git-ignored) — the record of what was uploaded.

import fs from "fs";
import path from "path";
import { REPO, supabase } from "./common.mjs";

const db = supabase();
const SETS = path.join(REPO, "review-tool/sets");
const DEV = /[ऀ-ॿ]/;
const devWords = s => (s.match(/[ऀ-ॿ]+/g) ?? []).length;
const OUTLIER = 1.5; // changes more than this × the average of the other reviewers' rates
const pct = (a, b) => (b ? `${Math.round((100 * a) / b)}%` : "–");

async function all(table, columns, order) {
    const rows = [];
    for (let from = 0; ; from += 1000) {
        const { data, error } = await db.from(table).select(columns).order(order).range(from, from + 999);
        if (error) throw error;
        rows.push(...data);
        if (data.length < 1000) return rows;
    }
}

const [sets, scripts, log] = await Promise.all([
    all("sets", "id, name", "created_at"),
    all("scripts", "id, set_id, application_number, status, sentences", "id"),
    all("sentence_changes", "id, set_name, application_number, action, before_original, reviewer", "id"),
]);
const setName = new Map(sets.map(s => [s.id, s.name]));
const approved = new Map(scripts.filter(s => s.status === "approved")
    .map(s => [`${setName.get(s.set_id)}|${s.application_number}`, s]));

const takes = new Map(), people = new Map();
for (const r of log) {
    const script = `${r.set_name}|${r.application_number}`;
    if (r.action === "take") takes.set(`${script}|${r.before_original}`, (takes.get(`${script}|${r.before_original}`) ?? 0) + 1);
    if (r.reviewer) {
        const c = people.get(script) ?? new Map();
        people.set(script, c.set(r.reviewer, (c.get(r.reviewer) ?? 0) + 1));
    }
}
const reviewerOf = script => [...(people.get(script) ?? [])].sort((a, b) => b[1] - a[1])[0]?.[0] ?? "unlogged";

// ---- flags ---- (in the app: a reviewer couldn't fix the sentence). Read these first: they are the words
// our defaults can't handle. The note says what it should sound like; takes = how hard they tried.
const flags = scripts.flatMap(s => s.sentences.flatMap((x, i) => (x.flag ? [{ set: setName.get(s.set_id), app: s.application_number, i, x }] : [])));
if (flags.length) {
    console.log(`\n== Flagged sentences (${flags.filter(f => !f.x.flag.resolved).length} open, ${flags.filter(f => f.x.flag.resolved).length} sorted) ==`);
    for (const { set, app, i, x } of flags) {
        const f = x.flag, n = takes.get(`${set}|${app}|${x.original}`) ?? 0;
        console.log(`\n  ${set} · ${app} · #${i + 1} · ${f.reason}${f.note ? ` — ${f.note}` : ""}   [${f.by}, ${n} takes, ${f.resolved ? `${f.resolved.how} by ${f.resolved.by}` : "OPEN"}]`);
        console.log(`     flagged as: ${f.spoken}${x.spoken !== f.spoken ? `\n     now:        ${x.spoken}` : ""}`);
    }
}

// One record per approved sentence: prepared text, approved text (null = deleted or reworded), takes.
const sentences = [];
for (const file of fs.readdirSync(SETS).filter(f => f.endsWith(".prepared.json"))) {
    const set = JSON.parse(fs.readFileSync(path.join(SETS, file), "utf-8"));
    for (const s of set.scripts) {
        const key = `${set.name}|${s.application_number}`, final = approved.get(key);
        if (!final) continue;
        const byOriginal = new Map(final.sentences.map(x => [x.original, x.spoken]));
        for (const x of s.sentences) sentences.push({
            reviewer: reviewerOf(key), original: x.original, prepared: x.spoken, final: byOriginal.get(x.original) ?? null,
            takes: takes.get(`${key}|${x.original}`) ?? 0, nouns: s.nouns.filter(n => n.kind !== "lead-in"),
        });
    }
}
if (!sentences.length) {
    console.log("No approved sets with a .prepared.json on this machine.");
    process.exit(0);
}

// ---- reviewers ----
const reviewers = new Map();
for (const s of sentences) {
    const r = reviewers.get(s.reviewer) ?? { seen: 0, changed: 0, retried: 0, takes: 0, devAdded: 0 };
    r.seen++;
    if (s.final !== s.prepared) r.changed++;
    if (s.takes) r.retried++;
    r.takes += s.takes;
    if (s.final) r.devAdded += Math.max(0, devWords(s.final) - devWords(s.prepared));
    reviewers.set(s.reviewer, r);
}
const logged = [...reviewers].filter(([name]) => name !== "unlogged");
const outliers = new Set(logged.filter(([name, r]) => {
    const others = logged.filter(([n]) => n !== name).map(([, o]) => o.changed / o.seen);
    return others.length > 1 && r.changed / r.seen > OUTLIER * (others.reduce((a, b) => a + b, 0) / others.length) && r.changed / r.seen > 0.12;
}).map(([name]) => name));

console.log(`\n== Reviewers (${sentences.length} approved sentences) ==`);
for (const [name, r] of [...reviewers].sort((a, b) => b[1].seen - a[1].seen)) {
    console.log(`  ${name.padEnd(10)} ${String(r.seen).padStart(4)} sentences · changed ${pct(r.changed, r.seen).padStart(3)} · retried ${pct(r.retried, r.seen).padStart(3)} · ${r.takes} takes · ${r.devAdded} Devanagari words added${outliers.has(name) ? "   ← outlier: shown, not counted in verdicts" : ""}`);
}

// ---- defaults ----
const form = (spoken, term) => DEV.test(spoken) ? "Devanagari" : /^(?:[A-Z] )+[A-Z]$/.test(spoken) ? "letters" : spoken === term ? "as written" : "respelled";
const defaults = new Map(); // label → { byReviewer, lost }
const add = (label, s, survived, note) => {
    const d = defaults.get(label) ?? { by: new Map(), lost: [] };
    const r = d.by.get(s.reviewer) ?? { seen: 0, kept: 0, retried: 0 };
    r.seen++;
    if (survived) r.kept++;
    else if (!outliers.has(s.reviewer)) d.lost.push(`${note} (${s.reviewer})`);
    if (s.takes) r.retried++;
    d.by.set(s.reviewer, r);
    defaults.set(label, d);
};
for (const s of sentences) {
    const keeps = text => s.final?.includes(text) ?? false;
    if (/^हे /.test(s.prepared)) add("greeting: हे + Devanagari name", s, keeps("हे "), "हे → Hey");
    if (s.original.includes("When you spoke with")) {
        const dev = s.prepared.includes("वेन यू स्पोक विद");
        add(`lead-in: ${dev ? "वेन यू स्पोक विद" : "When you spoke with"}`, s, keeps(dev ? "वेन यू स्पोक विद" : "When you spoke with"), dev ? "→ English" : "→ Devanagari");
    }
    if (/School|College|University|Institute/.test(s.original) && !s.original.includes("spoke with") && !/Masters. Union/.test(s.original)) {
        const n = devWords(s.prepared);
        add(`school sentence with ${n === 0 ? "no Devanagari" : "Devanagari"}${/\d/.test(s.original) ? " + numbers" : ""}`, s, s.final === s.prepared, "changed");
    }
    for (const n of s.nouns) {
        if (!new RegExp(`(?<![\\p{L}\\p{N}])${n.term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\p{L}\\p{N}])`, "u").test(s.original)) continue;
        const spoken = n.options.map(o => o.text).sort((a, b) => b.length - a.length).find(t => s.prepared.includes(t));
        if (spoken) add(`${n.kind ?? "other"}: ${form(spoken, n.term)}`, s, keeps(spoken), spoken);
    }
}

console.log(`\n== Our defaults: kept = survived approval · retried = the sentence needed another take ==`);
console.log(`   ok ≥ 90% kept · watch 75–90% · rethink < 75% by ≥ 2 reviewers (outliers not counted; < 15 seen = too few)`);
for (const [label, d] of [...defaults].sort((a, b) => a[0].localeCompare(b[0]))) {
    const counted = [...d.by].filter(([r]) => !outliers.has(r));
    const sum = k => counted.reduce((n, [, r]) => n + r[k], 0);
    const seen = sum("seen"), rate = sum("kept") / seen;
    const losers = counted.filter(([, r]) => r.kept < r.seen).length;
    const verdict = seen < 15 ? "too few" : rate >= 0.9 ? "ok" : rate >= 0.75 || losers < 2 ? "watch" : "RETHINK";
    console.log(`\n  ${label}\n     ${verdict} — kept ${sum("kept")}/${seen} (${pct(sum("kept"), seen)}), retried ${pct(sum("retried"), seen)}   [${[...d.by].map(([r, v]) => `${r} ${v.kept}/${v.seen}${outliers.has(r) ? "*" : ""}`).join(" · ")}]`);
    if (d.lost.length && !label.startsWith("school")) console.log(`     lost: ${d.lost.slice(0, 12).join(", ")}${d.lost.length > 12 ? ", …" : ""}`);
}
console.log("\n(* = outlier, not counted)");
