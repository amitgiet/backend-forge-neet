const BIG_SUBTOPIC_MIN = 12;   // >= this many Qs: stays a standalone card with its original name
const TARGET_SET_SIZE = 20;    // close a pack once it reaches this
const MAX_SET_SIZE = 28;       // never grow a pack past this by adding another micro-topic
const MIN_TAIL_SIZE = 8;       // a leftover tail smaller than this is merged into the previous pack
const MAX_MERGED_TAIL = 32;    // ...as long as the merged pack stays <= this
const PYQ_YEAR_SHARE = 0.8;    // topic counts as "PYQ-style" if >=80% of sub-topic names start with a year

const YEAR_PREFIX = /^\s*((?:19|20)\d{2})\b/;

const sumUids = (subs) => subs.reduce((n, s) => n + s.uids.length, 0);
const yearOf = (s) => {
    const m = String(s.subTopic || '').match(YEAR_PREFIX);
    return m ? Number(m[1]) : null;
};

const chunkRun = (run) => {
    const chunks = [];
    let cur = [];
    let n = 0;
    for (const s of run) {
        const c = s.uids.length;
        if (cur.length && n + c > MAX_SET_SIZE) {
            chunks.push(cur);
            cur = [];
            n = 0;
        }
        cur.push(s);
        n += c;
        if (n >= TARGET_SET_SIZE) {
            chunks.push(cur);
            cur = [];
            n = 0;
        }
    }
    if (cur.length) {
        const last = chunks[chunks.length - 1];
        if (last && n < MIN_TAIL_SIZE && sumUids(last) + n <= MAX_MERGED_TAIL) last.push(...cur);
        else chunks.push(cur);
    }
    return chunks;
};

const toSingle = (s) => ({
    ...s,
    kind: 'single',
    micro_topics: [s.subTopic],
});

const toPack = (chunk, packNo, pyqStyle) => {
    const years = pyqStyle ? chunk.map(yearOf).filter((y) => y !== null) : [];
    let title = `Practice Set ${packNo}`;
    if (years.length) {
        const hi = Math.max(...years);
        const lo = Math.min(...years);
        title = `PYQ Set ${packNo} (${hi === lo ? hi : `${hi}–${lo}`})`;
    }
    return {
        subTopic: title,
        uids: chunk.flatMap((s) => s.uids),
        hidden_uids: [],
        video: null,
        notes: null,
        kind: 'pack',
        micro_topics: chunk.map((s) => s.subTopic),
    };
};

/**
 * @param {Array<{subTopic:string, uids:number[], hidden_uids?:number[], video?:string, notes?:string}>} subTopics
 * @returns same shape + { kind: 'single'|'pack', micro_topics: string[] }, empty sub-topics dropped.
 */
const buildPracticeSets = (subTopics = []) => {
    const live = (subTopics || []).filter((s) => Array.isArray(s.uids) && s.uids.length > 0);
    if (live.length === 0) return [];

    const pyqStyle = live.filter((s) => yearOf(s) !== null).length / live.length >= PYQ_YEAR_SHARE;
    // PYQ topics: newest exam year first (stable for equal years) so sets read "2024–2019", not random years.
    const ordered = pyqStyle
        ? live
            .map((s, i) => ({ s, i }))
            .sort((a, b) => (yearOf(b.s) ?? 0) - (yearOf(a.s) ?? 0) || a.i - b.i)
            .map((x) => x.s)
        : live;

    const out = [];
    let run = [];
    let packNo = 0;
    const flush = () => {
        chunkRun(run).forEach((chunk) => {
            if (chunk.length === 1) {
                out.push(toSingle(chunk[0])); // lone micro-topic keeps its own name/progress
            } else {
                packNo += 1;
                out.push(toPack(chunk, packNo, pyqStyle));
            }
        });
        run = [];
    };
    for (const s of ordered) {
        if (s.uids.length >= BIG_SUBTOPIC_MIN) {
            flush();
            out.push(toSingle(s));
        } else {
            run.push(s);
        }
    }
    flush();
    return out;
};

module.exports = { buildPracticeSets };
