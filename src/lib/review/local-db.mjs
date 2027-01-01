// Local mode for /review: a stand-in for the few Supabase calls the tool makes, kept in files under
// review-local/ (git- and vercel-ignored) — for one-off scripts that shouldn't go into the shared database.
//
//   REVIEW_LOCAL=1 node review-tool/cli/prepare-set.mjs <spec.json> --upload   # create a local set
//   npm run dev:local                                                         # → http://localhost:3000/review
//
// Never active in production (server.ts checks NODE_ENV). Same tables and defaults as review-tool/schema.sql;
// select() returns whole rows, which the callers accept.

import fs from "fs";
import path from "path";
import { randomUUID } from "crypto";

// The CLI passes the repo's folder; the dev server runs from the repo root.
let DIR = path.join(process.cwd(), "review-local");
const dbFile = () => path.join(DIR, "db.json");
const clipsDir = () => path.join(DIR, "clips");
const TABLES = ["sets", "scripts", "pronunciation_library", "sentence_changes"];

const DEFAULTS = {
    sets: () => ({ id: randomUUID(), created_at: new Date().toISOString() }),
    scripts: () => ({
        id: randomUUID(), status: "pending", approved_at: null, nouns: [], stored_clips: [], feedback: null,
        patches: [], full_listen: null, updated_at: new Date().toISOString(),
    }),
    pronunciation_library: () => ({ id: randomUUID(), kind: null, source_script_id: null, created_at: new Date().toISOString(), updated_at: new Date().toISOString() }),
    sentence_changes: () => ({ id: randomUUID(), created_at: new Date().toISOString() }),
};

function load() {
    const file = dbFile();
    const data = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf-8")) : {};
    for (const t of TABLES) data[t] ??= [];
    return data;
}
function save(data) {
    fs.mkdirSync(DIR, { recursive: true });
    fs.writeFileSync(dbFile() + ".tmp", JSON.stringify(data, null, 2));
    fs.renameSync(dbFile() + ".tmp", dbFile());
}

class Query {
    constructor(table) {
        this.table = table;
        this.filters = [];
        this.op = "select";
        this.returning = false;
    }
    select(_cols, opts) {
        if (this.op === "select") this.opts = opts ?? {};
        else this.returning = true;
        return this;
    }
    insert(rows) { this.op = "insert"; this.rows = Array.isArray(rows) ? rows : [rows]; return this; }
    update(patch) { this.op = "update"; this.patch = patch; return this; }
    upsert(row, opts) { this.op = "upsert"; this.rows = Array.isArray(row) ? row : [row]; this.conflict = opts?.onConflict ?? "id"; return this; }
    delete() { this.op = "delete"; return this; }
    eq(col, val) { this.filters.push(r => r[col] === val); return this; }
    neq(col, val) { this.filters.push(r => r[col] !== val); return this; }
    in(col, vals) { this.filters.push(r => vals.includes(r[col])); return this; }
    gte(col, val) { this.filters.push(r => r[col] >= val); return this; }
    order(col, opts) { this.sort = { col, asc: opts?.ascending !== false }; return this; }
    range(from, to) { this.slice = [from, to + 1]; return this; }
    limit(n) { this.slice = [0, n]; return this; }
    single() { this.one = "single"; return this; }
    maybeSingle() { this.one = "maybe"; return this; }

    run() {
        const data = load();
        const rows = data[this.table];
        const match = r => this.filters.every(f => f(r));
        let out;
        if (this.op === "select") {
            out = rows.filter(match);
            if (this.opts.count) return { data: this.opts.head ? null : out, count: out.length, error: null };
        } else if (this.op === "insert") {
            out = this.rows.map(r => ({ ...DEFAULTS[this.table](), ...r }));
            rows.push(...out);
        } else if (this.op === "update") {
            out = rows.filter(match);
            for (const r of out) Object.assign(r, this.patch);
        } else if (this.op === "upsert") {
            out = this.rows.map(row => {
                const found = rows.find(r => r[this.conflict] === row[this.conflict]);
                if (found) return Object.assign(found, row);
                const created = { ...DEFAULTS[this.table](), ...row };
                rows.push(created);
                return created;
            });
        } else {
            out = rows.filter(match);
            data[this.table] = rows.filter(r => !match(r));
            if (this.table === "sets") data.scripts = data.scripts.filter(s => !out.some(set => set.id === s.set_id));
        }
        if (this.op !== "select") save(data);
        if (this.sort) {
            const { col, asc } = this.sort;
            out = [...out].sort((a, b) => (a[col] < b[col] ? -1 : a[col] > b[col] ? 1 : 0) * (asc ? 1 : -1));
        }
        if (this.slice) out = out.slice(...this.slice);
        out = structuredClone(out);
        if (this.one) {
            if (out.length > 1 || (this.one === "single" && !out.length)) return { data: null, error: { message: `Expected one ${this.table} row, found ${out.length}.` } };
            return { data: out[0] ?? null, error: null };
        }
        return { data: this.op === "select" || this.returning ? out : null, error: null };
    }
    then(resolve, reject) {
        try { resolve(this.run()); } catch (err) { reject(err); }
    }
}

const clipFile = p => path.join(clipsDir(), ...p.split("/"));

function bucket() {
    return {
        async list(prefix) {
            const dir = clipFile(prefix);
            if (!fs.existsSync(dir)) return { data: [], error: null };
            return { data: fs.readdirSync(dir).map(name => ({ name, metadata: { size: fs.statSync(path.join(dir, name)).size } })), error: null };
        },
        async download(p) {
            const file = clipFile(p);
            if (!fs.existsSync(file)) return { data: null, error: { message: "Not found" } };
            return { data: new Blob([fs.readFileSync(file)]), error: null };
        },
        async upload(p, body) {
            const file = clipFile(p);
            fs.mkdirSync(path.dirname(file), { recursive: true });
            fs.writeFileSync(file, Buffer.from(body));
            return { error: null };
        },
        async remove(paths) {
            for (const p of paths) fs.rmSync(clipFile(p), { force: true });
            return { error: null };
        },
    };
}

export function localClient(dir) {
    if (dir) DIR = dir;
    return { from: table => new Query(table), storage: { from: () => bucket() } };
}
