# Agent handoff — MU founder-message audio

You are maintaining the **Script Review** tool (`/review`): personalised Masters' Union welcome messages, voiced by ElevenLabs, reviewed by 2–3 people who fix mispronounced Indian names and download a WAV per student. The human overview is in [README.md](README.md). This file is what you need to **run the process** — most often: *"New set: `c8-scripts/<file>.csv`"*, sometimes *"Client feedback: `c8-scripts/Comments-added/<file>.csv`"*.

## Hard rules

1. **Never test automatically.** Don't start the dev server, drive a browser against the app, or call ElevenLabs/Claude to "check" things — they cost credits. Finish every change with **manual test steps** for the user. (Static checks are fine: `npx tsc --noEmit -p .`, `npx eslint src/app/review src/lib/review`, `npm run build`, and running the `review-tool/cli` scripts, which only read/write Supabase.)
2. **Ask before anything outward-facing:** deploying, uploading a set that replaces another, changing Vercel env vars, running SQL in Supabase, purging stored audio. Uploading a *new* set is the expected outcome of "New set: …" and importing feedback the expected outcome of "Client feedback: …" — neither needs extra confirmation.
3. **Don't touch the legacy tool** (`src/app/page.tsx`, `src/actions/*`, `/scrub`, `/stitch-test`) unless asked.
4. **Never print or commit secrets.** Values live in `.env.local` (git-ignored). Read them in scripts; don't echo them.
5. **Record schema changes** in `review-tool/schema.sql` (as a dated migration block) whenever you run SQL in Supabase.
6. **Keep the voice and model:** `eleven_multilingual_v2` with `ELEVEN_LABS_VOICE_ID`. v4 was tested and changes the voice — don't switch.

## New set — the procedure

Input: a CSV in `c8-scripts/` with columns `Application Number`, `Name`, `Founder Message` (or `Corrected Founder Message`).

1. **Learn from the last reviews first.**
   ```bash
   node review-tool/cli/outcomes.mjs         # START HERE: how often each default survived approval / needed a retry, per reviewer
   node review-tool/cli/changes.mjs          # detail: what reviewers changed, failed takes, deletions
   node review-tool/cli/library.mjs list     # approved spellings (applied automatically by prepare-set)
   ```
   Turn repeated patterns into rules **only when they pass the Rule-change policy below** (`✓ rule-ready` in the output): a recurring text pattern → a rule in `src/lib/review/spoken-rules.mjs` (shared by set prep and the app's Edit mode — Edit mode only picks it up after a redeploy); a recurring name/acronym spelling → it's already in the library, or add options to the spec. Note new rules in **Learned rules** below. Look at kept fixes *and* the failed takes — many takes per fix means reviewers are struggling with something systematic.

2. **Read every script in the CSV** (`python3` + `csv.DictReader`, encoding `utf-8-sig`). List every person name (student first name after "Hey", interviewer after "spoke with"), institution, company, place and acronym.

3. **Write the spec** `review-tool/sets/<slug>.json` (copy `c8-r1-set-2.json`; slug like `c8-r1-set-3`; comments below are explanation only — the real file is plain JSON):
   ```jsonc
   {
     "name": "C8 R1 – Set 3",            // tab name; must be unique. "R2 SH 1 of 5" … "R2 SH 5 of 5" are grouped under one tab, "SH"
     "filePrefix": "C8-R1-Set3",         // download file prefix
     "csv": "c8-scripts/AI AVATAR__C8 R1 - SET 3.csv",
     "rows": [1, 30],                    // optional: only these CSV rows (1-based, inclusive) — splits a large sheet
     // "pick": [34, 51],                // or: exactly these rows, in this order
     // "nounsFrom": "c8-r2-nouns.json", // or: a nouns file shared by several sets (same folder)
     "nouns": {
       "Raushan": { "kind": "person", "spoken": "रौशन", "options": ["Rau-shun", "Row-shun"] },
       "KIIT":    { "kind": "acronym", "options": ["K I I T", "Kit"] }
     }
   }
   ```
   - `spoken` = what's sent by default (omit → keep as written). The **library overrides** `spoken`, unless the noun has `"override": true` (only when `outcomes.mjs` contradicts one reviewer's save). Broken library entries are skipped with a warning.
   - `options` = Fix-panel chips (default + original spelling are added automatically). Give 1–3 per noun.
   - Keys are matched **exactly and case-sensitively** as whole words — copy them from the text (`B.Com` ≠ `B.com`, `Masters’ Union` uses a curly apostrophe). Longer keys win over shorter ones.
   - Include names already in the library only if you want to add options.

4. **Preview** (no upload) and fix anything odd:
   ```bash
   node review-tool/cli/prepare-set.mjs review-tool/sets/<slug>.json
   ```
   Check: no `⚠️ Nouns not found` warning (fix the key's spelling), every script's `changed:` list contains its student name, and spot-check `<slug>.preview.json` (previews never overwrite `<slug>.prepared.json`, which records what was actually uploaded) — especially every `✂` line (a client-agreed wording clean-up: before → after; add a missing city to `clean-wording.mjs`), and sentences with numbers, `%`, abbreviations (`St.`, `Dr.`, initials) and Devanagari. Look for bad sentence splits (very short sentences, sentences starting lowercase).

5. **Upload:**
   ```bash
   node review-tool/cli/prepare-set.mjs review-tool/sets/<slug>.json --upload
   ```
   - `--replace` re-uploads a set **only if no script has been opened yet** (it refuses otherwise).
   - `--update-nouns` refreshes only the Fix-panel options of an existing set — safe at any time (sentences, fixes, statuses untouched).

6. **Report to the user:** script count, which names went to Devanagari, which stayed English, rules applied (with any new learned rule), anything you were unsure about (ambiguous name pronunciations — e.g. Shristi vs Srishti), and the URL. **No redeploy is needed** for a new set — `/review` reads Supabase on load.

## Client feedback on a delivered set — the procedure

Input: the set's CSV with a `comment` column (client QC on the videos) and "No regen" written in another column for comments the user decided not to fix. Respect "No regen" — never suggest fixes for those.

1. **Read every comment and the script it's about** (`python3` + `csv.DictReader`, `utf-8-sig`). Compare the sheet's `Founder Message` with what was voiced — clients sometimes edit the wording *after* delivery (Set 2: `Delhi Public School` → `DPS`); the import preview prints these as `✎ client's sheet now says`.
2. **Write the spec** `review-tool/feedback/<slug>.json` (copy `c8-r1-set-2.json`; the folder is git-ignored — it names students' application numbers): per application number, the 1-based sentence(s) to redo with an optional new `original` wording and a `note` for the reviewer. Spoken text is computed with today's rules (keep the name spellings the sentence already uses); put round-specific spellings in `spellings`.
3. **Preview, then import:**
   ```bash
   node review-tool/cli/import-feedback.mjs review-tool/feedback/<slug>.json            # shows now → send for each sentence
   node review-tool/cli/import-feedback.mjs review-tool/feedback/<slug>.json --upload   # attaches it in /review; statuses untouched
   ```
4. **Report:** per comment — what's wrong, root cause, the suggested text, and that the **video needs that sentence redone** (lip-sync / re-render is outside this repo). Reviewers then open the script: an approved script loads its stored clips (or they drop in the delivered WAV), *Use suggestion* → generate → keep → **Download patched (vN)**. Only the flagged sentences are regenerated; the script stays approved and gets a *Patched* tag.
5. Add what you learned to **Learned rules** below.

## The goal and the main rule (user, 1 Jan 2027)

**Goal: as few retries as possible, with proper nouns right the first time.**

**Devanagari only for the word the voice gets wrong; everything around it stays English.** In Round 1 one reviewer's habit of rewriting whole sentences in Devanagari (ABHAY: 243 Devanagari words added; the other three together: 21) leaked into the defaults. Don't let it back in.

1. **Indian person names → Devanagari.** From the listening test (`candidate-grid/`), not from that habit; 95% kept.
2. **Schools, companies, places → as written if familiar** (Delhi, Jai Hind, Christ, Amity, Symbiosis). Devanagari only for an Indian word an English voice would really misread (`शहीद भगत सिंह College`), and only that word. School names in Devanagari needed a retry 41% of the time, as written 19% (partly because the hard names are the ones in Devanagari).
3. **Be strictest in sentences with numbers:** school sentences with numbers were retried 47% with Devanagari, 24% without.
4. **Never** put ordinary English words in Devanagari ("When you spoke with", "Your", "Scoring").
5. **Few hyphenated respellings** — they scored 5/21 in the listening test. When a reading is ambiguous (Sidhi, Adya), offer a second Devanagari spelling instead.

### How to read reviewer fixes
- **Only the approved text is a preference.** Attempts on the way there are re-rolls; 127 of 376 kept fixes had identical text.
- **Count what was left alone.** "18 fixes" means nothing without the sentences where the default survived. `outcomes.mjs` gives kept/seen.
- **Judge per reviewer, and set outliers aside.** `outcomes.mjs` marks them `*`; their edits never make or break a rule.
- **Read the flags first.** A flagged sentence is one a reviewer gave up on, with a reason and often a note on how it should sound. `outcomes.mjs` lists them at the top with the number of takes tried.
- **Retries matter as much as edits:** a default that is kept but retried often is still a bad default.
- **Never copy workarounds:** glued words (`वेनयूस्पोकविद`, `LawUniversity`), a space before a comma, half-Latin words (`jinदल`).
- **A library save is one person's click, not a rule.** Round 1 saved 7 entries that delete or swap words (`BMS → जै`, `Jindal Global → जिन्दल`); `isBrokenEntry()` now blocks them.

## Rule-change policy — change defaults only on consistent evidence

The user's instruction (18 Oct 2026): *see a pattern first; change a rule only if the data shows many consistent changes, otherwise be smart.* Rules made from one reviewer's edits in one set have had to be walked back (the Devanagari lead-in).

1. **The bar for a new or changed default rule:** the same kept change **≥ 5×, by ≥ 2 reviewers, in ≥ 2 sets, reversed at most ⅓ as often** — not counting reviewers `outcomes.mjs` marks as outliers, and only if `outcomes.mjs` shows the current default is failing (kept < 90% or retried clearly more than the alternative). `node review-tool/cli/changes.mjs` prints the evidence per pattern (`[reviewers · sets · reversed N×]`) and marks those that pass `✓ rule-ready`. Client QC comments count as an extra reviewer.
2. **Below the bar → don't change the default.** Use the smallest fix that helps: a library entry for that specific word (reviewers' own saves already do this), or an extra Fix-panel option in the next spec. Add it to **Watch list** below with its counts and re-check after the next set.
3. **Contested (reviewers reverse each other) = taste, not a rule:** keep the default and offer both as one-click chips (see the lead-in chip row).
4. **Re-takes of the same text are take variance, not a signal.** Check takes per script per reviewer first (`changes.mjs` prints it — Utsav 0.9, Kv 3.2, Shashwat 4.9, ABHAY 12.7): reviewer differences dwarf most rule effects.
5. **Library entries for common words apply to every script** (e.g. `campus` → `कैम्पस` from one fix). Point them out to the user rather than relying on them silently.
6. **After a rule ships, measure the next reviewed set** (takes per script, fixes touching that pattern, reversals). If it got worse or keeps being reversed, roll it back.
7. **Record the evidence** (count, reviewers, sets, reversals) with every entry in Learned rules.

### Watch list (below the bar — not rules yet)
| Pattern | Evidence so far | Current handling |
|---|---|---|
| Indian city names → Devanagari | Kv 4× in Set 8; Utsav reversed 3 of 6 in Set 10 (Mumbai 2×, Kolkata) | **Contested → reverted 2027-01-01:** as written, Devanagari as an option |
| `Hey` → `हे` before a Devanagari name | Kept 110/111 without the outlier, retried 5% | Settled — stays automatic |
| Name at the end of a line | Settled 1 Jan 2027: agreed with the client to drop it | Removed automatically in set prep (`clean-wording.mjs`) |
| Saad: `साद` vs `साअद` | `साअद` kept 8×, changed to `साद` 3× (Kv, Utsav); a client found the `saaad` version unclear | Library has `साद`; `साअद` is a chip — watch in Round 2 |
| Symbiosis: `Sim-bio-sis` vs `सिम्बायोसिस` vs as written | contested: Shashwat `Sim-bio-sis`, then 2× `Sim-bio-sis` → `सिम्बायोसिस`, Kv saved it as written | Library has the last save; leave — chips cover it |

## Pronunciation rules (current)

Evidence: `candidate-grid/` (v2: Devanagari 9/9, respellings 5/21) and reviewer changes.

| Case | Rule | Example |
|---|---|---|
| Indian person name | Devanagari | `Vidhi` → `विधि`, `Sudhanshu` → `सुधांशु` |
| Indian institution / Hindi-Sanskrit words | **Familiar → as written.** Obscure Indian word → Devanagari for that word only, English for the rest; the other form is a chip | `शहीद भगत सिंह College`, `रामानुजन College`; `Jai Hind College` kept |
| English brands, international names, well-known places | Keep as written; give respelling options (reviewers fixed Himalaya → `Him-aa-la-ya`, Symbiosis → `Sim-bio-sis`) | `Marsh McLennan`, `Delhi` |
| ALL-CAPS brand names | Keep as written; normal case as an option (a reviewer reverted `Alten` → `ALTEN`) | `ALTEN`, option `Alten` |
| **All numbers** | **English words (automatic)** — in Devanagari-containing sentences the voice reads digits in Hindi | `94.4%` → `ninety-four point four percent`, `10th` → `tenth`, `Class 12th` → `Class twelve`, `Rs. 1000` / `₹50 lakh` → `one thousand rupees` / `fifty lakh rupees`, `3.6x` → `three point six times`, `20+` → `twenty plus` |
| **Em dash / ellipsis** | **Comma (automatic)**; trailing ellipsis → full stop. They caused 1-second pauses and odd closing tone | `family — see you` → `family, see you`, `soon…` → `soon.` |
| **Name addressed at the end of a sentence** | **Same spelling as in the greeting** (since 1 Jan 2027), English as a chip. The Round 1 "English when addressed" rule came from 3 cases (below the bar) and did no better: changed or removed 3 of 7 in English, 3 of 17 in Devanagari. It also made one name sound two ways in one message | `हे अनन्या … Welcome aboard, अनन्या!` |
| Emoji, spaced en dash | Emoji removed; ` – ` → comma (automatic) | `✨ Welcome…` → `Welcome…` |
| **Lead-in before a Devanagari name** | "Hey" → `हे` (automatic). **"When you spoke with" stays English** since Round 2, with a Devanagari chip (`kind: "lead-in"`). The Devanagari version was one reviewer's habit, was retried 24% vs 6%, and Kv reverted it 11× | `हे विधि`, `When you spoke with गौरव` |
| Unusual acronyms | Spaced letters | `KIIT` → `K I I T`, `PSG` → `P S G` |
| Common acronyms | Keep, with letter options | `CGPA`, `CFA`, `B.Com` |
| Indian city names | As written, Devanagari as an option (contested, see Watch list) | `Jaipur`, option `जयपुर` |
| "St." / abbreviations | Expand | `St. Xavier's` → `Saint Xavier's` |
| "Masters’ Union" | `Masters Union` (library) | |
| "Jain" | Keep English (reviewer preference) | `Shri Jain Public School` |

When unsure, keep the original as `spoken` and put alternatives in `options` — reviewers will pick, and the pick is saved to the library.

### Learned rules (append after each set)
- Set 1 → `KIIT`, `NMIMS` spaced letters; "Jain" in English; space before `%`.
- Set 2 → sentence splitter must ignore abbreviations (`St.`); fixed in `prepare-set.mjs`.
- Set 2 reviews → person names in Devanagari: no complaints. Places/institutions mixed: Lilavatibai Podar and Rohini moved *from* Devanagari to respellings, Ahmedabad *to* Devanagari (all now in the library). **12 of 17 kept fixes were just another take of the same text** — 6 of them the closing "Welcome to the Masters' Union family…" sentence.
- Set 3 → splitter also ignores `Rs.` and chained initials (`O.P.`); `Rs. N` → `N rupees`; ALL-CAPS brands to normal case.
- Set 3 reviews (ABHAY: 191 takes for 47 kept fixes) → **root cause: Devanagari in a sentence pulls nearby English words and digits into Hindi.** Reviewers wrote lead-ins in Devanagari (`वेन यू स्पोक विद`, `हे`) and numbers as English words. Both are now automatic rules in `src/lib/review/spoken-rules.mjs` (replacing the digit-by-digit and space-before-`%` rules). Rishika and Nikunj approved in English; Tanmay, Saaransh, Thane confirmed Devanagari; Saad → `साअद`; ALTEN kept in caps. Reviewers also saved number fixes to the library — `isNumberEntry()` ignores those.
- Set 4 → CSV message column was `Corrected Founder Message` (prepare-set accepts either); splitter joins a part that starts lowercase (`family... we can't wait`).
- Set 4 reviews (Shashwat) → the new number words and Devanagari lead-ins drew **no** edits. 23 of 33 fixes were re-takes; the closing "Welcome to the Masters' Union family — …" line again (5 of 6 had an em dash; a reviewer deleted one by hand; a Set 2 client comment: "video pauses for a second before the welcome line") → **em dashes / ellipses → commas** (new rule). Library: Jai Hind College back to English; Thakor → `Thaa-kor`; Maruti Suzuki → `Maa-ru-ti Su-zu-ki`. Reviewers sometimes glue words (`LawUniversity`) to stop a pause — not generalised.
- Set 5 → added `₹N lakh/crore`, `Nx` → "times", `Class Nth` → "Class N"; key longer names that contain a first name (`Manav Rachna International School` vs `Manav`).
- Set 6 → no new rule needed (Set 5 not reviewed yet when Set 6 was prepared, so the dash/ellipsis rule is still unconfirmed by reviewers). Client-written acronyms kept as letters (`B2B` → `B to B`, `R&D` → `R and D`, `KU Leuven` → `K U Leuven`, `O9` → `O nine`).
- Set 5/6 reviews → the dash/ellipsis rule works: Set 6 needed **21 takes for 20 scripts** (vs 191 takes on Set 3); closing-line re-rolls 6 → 2 per set. Lead-ins `हे` / `वेन यू स्पोक विद` were kept unchanged in Sets 4 and 6. Set 5 (ABHAY, 540 takes / 118 fixes) shows ~20 variants of the lead-in (`वेन यू spoke with`, `वेनयूस्पोकविद`, …) — re-rolling text until a take sounded right, not a consistent preference → rule kept. **Takes per script varies far more by reviewer than by rule** — compare `changes.mjs` per reviewer before changing a rule. Two reviewers dropped a Devanagari name at the end of a closing line (`…community, चिरंथ!`) — watch, not yet a rule.
- Set 7 → CSV exported with a blank header row (`,,`); `common.mjs` now assumes the standard 3 columns. Unusual first names (`Vivean`) kept in English with a Devanagari option.
- Set 7 reviews (Shashwat, 68 takes / 30 fixes, 23 of them re-takes) → third case of a Devanagari name addressed at the end of a closing line being removed/anglicised (`family, जय!` → `Jay`) → **new rule: addressed names stay English** (`toSpoken`, single-word names after a comma before `!`/`.`/`—`). Library: Jai → English, Thapar Institute → English, Chinmaya Vidyalaya → Devanagari.
- Sets 8–9 → CSV header `,,,correct` (blank first three + a QC column) — `common.mjs` now names any blank first three header cells; `⸻` divider lines and `✨` emoji appear in sheets (dropped / removed). Spaced en dashes ` – ` used like em dashes → comma. Client typos read as intended in the spec (`IIIIT` → I I I T, `B.Come`, `DPSl`, `O.P Jindal`). Library entries approved by one reviewer apply everywhere (e.g. `Aditya` approved in English by ABHAY) — that's intended; remove with `library.mjs remove` only if the user disagrees.
- Set 8 reviews ("Scoring…" heard as "coring") → **not ElevenLabs: `trim()` in `audio.ts` cut the "S".** The "s" of "Sc-" is a 60–100 ms hiss at −36…−47 dB (below `SPEECH_DB`), parted from the vowel by the "k" closure (< −55 dB), so the soft-onset walk stopped at the gap — 28 of 32 stored "Scoring" clips lost all of it (even reviewers' `स्कोरिंग` workaround). Same at sentence ends: final "-s" lost/shortened in ~⅓ of sentences ending in s/ce (`experiences.` → "experience"). Fix (`TRIM_VERSION = 2`): hiss (≥ 30 ms above −50 dB, zero-crossing rate > 0.2) within 0.3 s of the speech counts as speech; pauses unchanged (audible gaps 320–490 → 370–500 ms). **Delivered files keep the old trim**: sentences carry `trim_version` (stamped at approval / on a patched sentence); unstamped stored clips rebuild with the old trim, so patches still keep every other sample (verified byte-identical on 6 scripts). Before blaming the voice, check the trim offline on stored clips (`review-audio` bucket) — free.
- Set 8 reviews (Kv, 196 actions) → Indian cities to Devanagari (4×) → **new default for Set 10+**. Kv reverted the Devanagari lead-in `वेन यू स्पोक विद` → "When you spoke with" ~13× across 32 scripts, while ABHAY (Set 3) added it by hand and Shashwat kept it (Sets 4, 6, 7) — **reviewers disagree; rule kept, user to decide.** Kv also fixed Gurneesh's pronoun (she/they → he) in 2 scripts — the CSV itself was inconsistent → `prepare-set.mjs` preview now **warns when an interviewer's pronoun differs across the set**. Library now has `campus` → `कैम्पस` (one reviewer, applies to every "campus"), Gurneesh → गुरनीश, Mayank / Malthi / Kanika English.
- Set 10 → applied the city rule; interviewer pronouns consistent; no new text rule.
- Round 2 re-read of all Round 1 data (1 Jan 2027, 2,006 approved sentences) → the main rule above; lead-in back to English; cities back to as-written; 7 broken library entries ignored. No delivered Round 1 script was hit by them (they were saved after those sets were prepared).
- R2 Set 1 (rows 1–30) → new interviewers Arjun, Harsh, Sainath, Mehjabeen (also Jit, Satish, Raghavshyam later in the sheet). Overrides: Aditya → आदित्य, Nikunj as written. The sheet's "Founder's Message" column works as is.
- R2 Set 1, first day → the user heard the same name two ways (`हे अनन्या` … `aboard, Ananya!`) → **one spelling per name throughout a script**; the "English when addressed" rule is gone. Ayush, Kritisha and Sidhi were updated in place; Sanskar (approved) and Ananya Gupta (in review) had already been opened.
- Wording agreed with the client (Samarth, 1 Jan 2027) → **no city after a school name** (`Somerville School Noida` → `Somerville School`; a city inside the name stays, and so does one after a college/university, where it says which one) and **the student's name only in the greeting** (`Welcome aboard, Asha!` → `Welcome aboard!`). Automatic in `clean-wording.mjs` for every set. In R2 Set 1 the four affected unopened scripts were updated in place; three already-approved scripts keep the name in their closing line (user, 1 Jan 2027: leave them).
- R2 rows 31–180 (1 Jan 2027) → 15 sets of 10, `R2 SH|KV|HM n of 5` (Shashwat, Kv, Himanshu), all uploaded at once. Each person keeps the same interviewers; difficulty is balanced (schools + numbers), easiest scripts first and last in a set, hardest in the middle. Spellings shared in `c8-r2-nouns.json`. Third client rule automated in `clean-wording.mjs`: `95.5%` → `over 95%` (CGPAs keep their decimal). The sheet's "he were / she were", "HIM/HER/HE" are sent as "he was", "him"…; a line break in the middle of a sentence is joined; a blank Name falls back to the greeting. Familiar school names stay English (44 of 157 lines with marks carry Devanagari).
- KV Sets 1–2 reviews (2 Jan 2027) → **Kv's sets only, not a rule:** 24 lines in the unopened KV Sets 3–5 updated in place at the user's request. Alka `When you spoke विद अल्का, शी` (Kv changed 7 of 8), Subodh `विद सुबोध, ही` (3 of 3), Mehjabeen `मेहजबीन` with the line left in English (5 of 5), `श्री चैतन्या` (1×). The short form was kept on the first take 4/4; the full `वेन यू स्पोक विद …` needed 13 takes for 6 lines. Vivek and Satish left alone. Utsav and Shashwat keep this line in English, so the lead-in default, the library and `c8-r2-nouns.json` are unchanged. **Measure:** takes on Kv's interviewer lines in Sets 3–5. Don't re-upload these sets from their specs: that would undo it.
- R2 Set 2 (2 Jan 2027, sheet tab "SET 2 (Finance)", 54 scripts) → uploaded as one unassigned tab, `C8 R2 – Set 2`; to be split among reviewers later (possible only while no script has been opened). The sheet's columns are `App no`, `Name`, `Email`, `Founder's Message`: the CSV needs the header `Application Number`, and emails are left out. No new text rule. New interviewers: Shahrukh, Tarun (Kehair), Pranav, Nitesh (Kumar).
- Set 2 client QC on the videos (11 scripts, 7 comments, 2 "No regen") → 3 comments were digits next to Devanagari (`94.6 %` heard as "parent", `97.4 %`, `96.5 %`) — the number-words rule already prevents this. 1 was the em-dash pause. Saad still unclear as `साद` → `साअद`. 3 were the client's own later edits (`DPS`, `BBA`, `IP University`): **acronyms the client writes are read as letters, never expanded**, and confirm the CSV is final before preparing a set. Reviewers had fixed these by hand with respellings (`saaad`, `Anand Nii ke tun`) and glued words (`MatriculationHigher`) — prefer the suggested rule-based text. Reopening those approved scripts regenerated **every** sentence while reviewers only re-checked the fixed one → the full-listen rule; Harsh, Surya, Anshika (re-approved) and Utkarsh, Manaavi, Paavni (in review) were flagged for a full listen.

## How the app works (where to change things)

| Concern | Where |
|---|---|
| Sentence audio generation, browser cache, silence trimming, pauses | `src/app/review/audio.ts` — `PAUSE_SENTENCE = 0.5`, `PAUSE_PARAGRAPH = 0.6`, `MIN_SILENCE = 0.3`, `MAX_CONCURRENT = 5`; hiss-aware trim `TRIM_VERSION = 2` (a change to `trim()` must bump it and keep the old one for unstamped stored clips) |
| ElevenLabs call (model, voice settings, neighbour context) | `src/app/review/api/tts/route.ts` |
| Fix / Edit panel, prepared chips, "Ask Claude", Edit-mode `toSpoken` | `src/app/review/FixPanel.tsx` |
| Screen, approve/download/reopen, delete+undo, change logging, reviewer name | `src/app/review/ReviewApp.tsx` — the script "Next script" opens is prepared once half of the current one's sentences have been **heard** (`PREPARE_NEXT_AT`; Approve is the backstop). Never on open or on a jump: looking through scripts must not spend credits. Preparing runs in the background (`MAX_BACKGROUND` in `audio.ts`) and gives way to fixes |
| Server actions (save sentences, library, status, suggestions, logs) | `src/app/review/actions.ts` — "Ask Claude" uses `claude-opus-5-5`, low effort, `CLAUDEAPI_KEY` |
| Flag form / note · guided tour for new reviewers (steps point at `data-guide="…"` elements; it never opens a script, which would cost credits) | `src/app/review/SentenceFlag.tsx` · `src/app/review/Guide.tsx` — update the guide's text when a button changes |
| Passcode + Supabase client | `src/lib/review/server.ts` |
| **Local mode** — one-off scripts (promos) without Supabase: data in `review-local/` (git/vercel-ignored), no passcode, never in production | `src/lib/review/local-db.mjs`; `REVIEW_LOCAL=1 node review-tool/cli/prepare-set.mjs <spec> --upload`, then `npm run dev:local -- -p 3100` → `/review` |
| Text rules — names, numbers → words, Devanagari lead-ins (**one file, used by set prep and Edit mode**) | `src/lib/review/spoken-rules.mjs` |
| Sentence splitting, library merge, upload | `review-tool/cli/prepare-set.mjs` |
| Client-agreed wording clean-ups (city after a school, student's name at the end) — set prep only, not Edit mode | `review-tool/cli/clean-wording.mjs` |
| Did our defaults work (kept / retried, per reviewer, outliers set aside) | `review-tool/cli/outcomes.mjs` |
| Patching delivered audio — split an uploaded WAV at its digital-silence pauses, splice one sentence, keep-original-length fit (WSOLA ≤ 6%) | `src/app/review/audio.ts` (`audioFromDelivered`, `spliceSentence`, `fitToOriginal`); UI in `ReviewApp.tsx` |
| Stored approved clips (private bucket `review-audio`) | `src/app/review/api/clips/route.ts` (GET/PUT through the server), `setStoredClips` / `savePatch` in `actions.ts` |
| Client feedback import · stored-audio usage/purge · full-listen flags | `review-tool/cli/import-feedback.mjs` · `review-tool/cli/audio.mjs` · `review-tool/cli/full-listen.mjs` |
| Full-listen tracking, no-skip lock (`HEARD_SHARE = 0.9`) | `ReviewApp.tsx` (`trackListening`, `lockedFrom`) |

Design invariants — keep them:
- **Text in the database; audio only as approved clips.** Audio is generated per sentence on demand and cached in the browser (IndexedDB). On approval the exact clips go to the private bucket `review-audio` (`<script_id>/<clip key>.pcm`, key = the cache key: exact text, neighbour context, seed) so a later fix regenerates only the changed sentence. Purge a set's clips when its videos are done.
- When a sentence changes, its neighbours get `prev_context` / `next_context` frozen to what their audio was generated with, so they're reused unchanged. Preserve this in any new editing feature.
- A fix to an **approved** script is a **patch**: only that sentence is regenerated and spliced into the delivered audio (stored clips or the uploaded WAV — every other sample stays identical), nothing is saved until *Download patched (vN)*, then the script stays `approved` with a `patches` record. *Reopen* still moves it back to `in_review`.
- Approved scripts never generate audio on open — they load stored clips, or the reviewer uploads the delivered WAV.
- **Reopening (user, 2 Jan 2027):** all clips saved → the same audio, no full listen; anything missing → every sentence is regenerated and the full listen applies. A saved clip that won't load is an error with Retry, never a quiet new take of that one sentence.
- **An approval's upload can be cut off** (2 Jan 2027: 6 of 95 approved scripts had only some clips in the bucket and an empty `stored_clips`, so nobody else could play them). Uploads retry; the approver's browser remembers unfinished ones (`review-unsaved-approvals`) and finishes them on its next page load (`findApproved` in `ReviewApp.tsx`). Without that note, a browser's cached clips are accepted only if they match the already uploaded ones byte for byte: the same text generated in another browser can be a different take.
- **Full-listen rule:** reopening an approved script *without* stored clips (and not approved in the same tab, where the audio is still in memory) regenerates every sentence, so any of them may now differ from what was delivered (reviewers in Set 2 assumed only the fixed sentence changes). Such scripts carry `scripts.full_listen`: a red box, no jumping or seeking past the furthest point actually played, and Approve (or *Confirm full listen* on an approved script) unlocks only when every sentence has been heard (≥ 90 % played; a replaced sentence must be heard again). Set automatically on reopen; for older cases use `review-tool/cli/full-listen.mjs`. Patch mode doesn't need it — untouched sentences are byte-identical.
- **Flags** live on the sentence (`sentences[i].flag`, no schema change): reason, note, who, when, the text being sent, and how it was resolved (`fixed` = a new take was kept, `cleared` = fine as is). Resolved flags stay as a record. An open flag blocks Approve; *Next script* skips flagged scripts until only those are left. Flagging goes through `flagSentence()`, which edits the saved sentences, never the page's copy, and doesn't touch audio keys. Flags are not in `sentence_changes`.
- Every reviewer action except flags is appended to `sentence_changes` (never updated).
- A server action's thrown message is hidden in production — **return** `{ error }` when reviewers need to read it (see `suggestSpellings`).

## Deploying app changes

**Several sessions work on this repo at once** (the main folder plus `.claude/worktrees/*`), and each can push and deploy. `vercel deploy` uploads *your* working tree, so deploying from a copy that is missing someone else's pushed commits silently removes their fixes from production. On 17 Oct 2026 that happened: a deploy from a stale `v5` dropped "Approve & download prepares the next script" and the one-second start beat until they were merged back.

**Before every deploy, sync with GitHub — and never deploy from a branch that is behind `origin/v5`:**

```bash
git fetch origin
git status -sb                      # must NOT say "behind"; if it does:
git merge origin/v5                 # (commit your own work first) — resolve, re-check, then continue
git log --oneline origin/v5..HEAD   # your commits that are not on GitHub yet
git log --oneline HEAD..origin/v5   # must print nothing
```

Then:

```bash
npx tsc --noEmit -p . && npx eslint src/app/review src/lib/review
npm run build
vercel deploy --prod --yes          # ask the user first
vercel inspect <deployment-url>     # confirm "Ready" and aliased to mu-avatar-automation.vercel.app
git push origin v5                  # push what you deployed, so the next session starts from it
```

- Commit before deploying, and push right after — what is live should always be on `origin/v5`.
- Working in a worktree (`claude/*` branch)? Merge `origin/v5` in first, deploy, then push to `v5` (`git push origin HEAD:v5`) so the main folder and other sessions pick it up.
- The deploy uploads the working tree (minus `.vercelignore`), so any uncommitted change — including to the legacy tool — goes live too. Mention it.
The first `vercel deploy` often returns `"status": "error"` with no build error — just run it again; the retry has succeeded every time.

## Data & environment

- Supabase project **mu-script**; tables `sets`, `scripts`, `pronunciation_library`, `sentence_changes` (see `review-tool/schema.sql`) and the private Storage bucket `review-audio`. RLS on, no policies — only the server's secret key can access them. Free plan: pauses after 7 days idle; **1 GB storage** (≈ 6 MB of clips per approved script) — check with `node review-tool/cli/audio.mjs usage`, and once a set's videos are signed off, purge it (ask first): `node review-tool/cli/audio.mjs purge "<set name>" --yes`.
- `.env.local` keys: see `.env.example`.
- `c8-scripts/*.csv`, `c8-R2-scripts/*.csv` and `review-tool/sets/*.prepared.json` contain student data — **the GitHub repo is public, so they are git-ignored** (also `.vercelignore`d). A fresh clone won't have them: get the CSVs from the user, and treat Supabase as the source of truth for what was uploaded. Never commit or push them.
