// office-text.ts — FreeGent: text of Word (.docx), PowerPoint (.pptx) and OpenDocument (.odt / .odp) files.
// Pure (no DOM): a minimal ZIP reader over the central directory plus regex text extraction, shared by
// the file-tab preview and the chat attachment reader.

import { inflateRaw } from './inflate.js';
import { escapeHtml } from './html-escape.js';

const u16 = (b: Uint8Array, o: number) => b[o] | (b[o + 1] << 8);
const u32 = (b: Uint8Array, o: number) => (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0;

/** The most any one entry inflates to, whatever its header declares (a 10 MB bomb declares gigabytes); also the xlsx rewrite's whole-archive limit. */
const ZIP_ENTRY_MAX_BYTES = 256 * 1024 * 1024;

/** An entry's inflater, with the uncompressed size the central directory declares for it (ZIP64's 0xFFFFFFFF: unknown). */
export type ZipEntry = (() => Uint8Array) & { size: number };
/** Entries of a ZIP archive by name; each value inflates on demand, to no more than its declared size and never past ZIP_ENTRY_MAX_BYTES (an unknown size, ZIP64's 0xFFFFFFFF, is that cap). Throws on a non-ZIP input. */
export function readZip(bytes: Uint8Array): Map<string, ZipEntry> {
    let eocd = -1;
    for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 22 - 65535); i--)
        if (u32(bytes, i) === 0x06054b50) { eocd = i; break; }
    if (eocd < 0) throw new Error('Not a ZIP-based document');
    const count = u16(bytes, eocd + 10);
    let p = u32(bytes, eocd + 16);
    const out = new Map<string, ZipEntry>();
    let inflated = 0;   // what this archive's entries have expanded to so far: many entries each declaring the cap are not allowed to add up past it
    for (let n = 0; n < count && u32(bytes, p) === 0x02014b50; n++) {
        const method = u16(bytes, p + 10), csize = u32(bytes, p + 20), usize = u32(bytes, p + 24);
        const nameLen = u16(bytes, p + 28), extraLen = u16(bytes, p + 30), commentLen = u16(bytes, p + 32);
        const local = u32(bytes, p + 42);
        const name = new TextDecoder().decode(bytes.subarray(p + 46, p + 46 + nameLen));
        if (out.has(name)) throw new Error(`ZIP rejected: duplicate entry ${name}`);   // a later entry must not silently replace the one that was checked (S5)
        let counted = false;   // an entry read twice (fixXlsxCharRefs) counts once against the archive's total
        out.set(name, Object.assign(() => {
            const start = local + 30 + u16(bytes, local + 26) + u16(bytes, local + 28);
            if (start > bytes.length || start + csize > bytes.length) throw new Error(`ZIP rejected: entry ${name} points outside the archive`);
            const data = bytes.subarray(start, start + csize);
            if (method === 0) return data;
            if (method === 8) {
                const room = ZIP_ENTRY_MAX_BYTES - (counted ? 0 : inflated);
                if (room <= 0) throw new Error(`The archive expands past ${ZIP_ENTRY_MAX_BYTES >> 20} MB in total`);
                const bytesOut = inflateRaw(data, 0, Math.min(usize, room));
                if (!counted) { inflated += bytesOut.length; counted = true; }
                return bytesOut;
            }
            throw new Error(`Unsupported ZIP compression (${method}) for ${name}`);
        }, { size: usize }));
        p += 46 + nameLen + extraLen + commentLen;
    }
    return out;
}

/** A relationship target as a part name: package-root relative when it starts with "/", otherwise relative to the source part's folder, with "." and ".." segments
 *  resolved (`../ppt/slides/slide2.xml` is `ppt/slides/slide2.xml`; it was looked up as written and the slide dropped: explorations U005). */
function _partPath(baseDir: string, target: string): string {
    const out: string[] = target.startsWith('/') ? [] : baseDir.split('/');
    for (const seg of target.split('/')) {
        if (!seg || seg === '.') continue;
        if (seg === '..') { out.pop(); continue; }
        out.push(seg);
    }
    return out.join('/');
}

/** The package's declared order of slides: presentation.xml lists slide ids, its .rels map each id to a part. */
function slideOrder(zip: Map<string, () => Uint8Array>): string[] | null {
    const pres = zip.get('ppt/presentation.xml'), rels = zip.get('ppt/_rels/presentation.xml.rels');
    if (!pres || !rels) return null;
    const target = new Map<string, string>();
    // Comments dropped (a commented-out entry is not one), either quote, and the element may be in the default namespace (`<sldId>`).
    const attr = (tag: string, name: string) => { const m = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`).exec(tag); return m ? m[1] ?? m[2] : undefined; };
    for (const m of plainXml(utf8(rels())).matchAll(/<Relationship\b[^>]*>/g)) {
        const id = attr(m[0], 'Id'), t = attr(m[0], 'Target');
        if (id && t) target.set(id, _partPath('ppt', t));
    }
    const ids = [...canonicalPrefixes(plainXml(utf8(pres()))).matchAll(/<(?:p:)?sldId\b[^>]*>/g)].map(m => target.get(attr(m[0], 'r:id') ?? ''));
    const parts = ids.filter((t): t is string => !!t && zip.has(t));
    return parts.length ? parts : null;
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
function decodeXml(s: string): string {
    return s.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (_, e: string) => {
        if (e[0] !== '#') return ENTITIES[e.toLowerCase()];
        const cp = e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
        try { return String.fromCodePoint(cp); } catch { return ''; }
    });
}
const utf8 = (b: Uint8Array) => new TextDecoder().decode(b);
/** The part's XML with comments dropped and CDATA turned into escaped text, so the tag-shaped scans below see only markup and the words
 *  (a commented-out paragraph used to be extracted, and `<![CDATA[x]]>` came out with its delimiters: explorations Y007). */
// One pass with indexOf: a regex with a lazy body tried every unterminated `<!--` against the whole rest of the part (48 s for 640 KB of them).
function plainXml(xml: string): string {
    let out = '', i = 0;
    for (;;) {
        const c = xml.indexOf('<!--', i), d = xml.indexOf('<![CDATA[', i);
        if (c < 0 && d < 0) return out + xml.slice(i);
        if (d < 0 || (c >= 0 && c < d)) {
            const end = xml.indexOf('-->', c + 4);
            if (end < 0) return out + xml.slice(i);   // an unterminated comment: nothing after it can end one either
            out += xml.slice(i, c); i = end + 3;
        } else {
            const end = xml.indexOf(']]>', d + 9);
            if (end < 0) { out += xml.slice(i, d + 9); i = d + 9; continue; }   // an unterminated CDATA stays as text; a comment after it still counts
            out += xml.slice(i, d) + escapeHtml(xml.slice(d + 9, end)); i = end + 3;
        }
    }
}

/** Rewrites a part's namespace prefixes to the ones the readers below match on. The same document can bind WordprocessingML,
 *  PresentationML, DrawingML or the relationships namespace to another prefix; the readers look for `w:`/`p:`/`a:`/`r:` literally,
 *  so such a file lost its soft breaks (Word) or its slide order (PowerPoint). */
const OOXML_NS: Record<string, string[]> = {
    w: ['http://schemas.openxmlformats.org/wordprocessingml/2006/main', 'http://purl.oclc.org/ooxml/wordprocessingml/main'],
    p: ['http://schemas.openxmlformats.org/presentationml/2006/main', 'http://purl.oclc.org/ooxml/presentationml/main'],
    a: ['http://schemas.openxmlformats.org/drawingml/2006/main', 'http://purl.oclc.org/ooxml/drawingml/main'],
    r: ['http://schemas.openxmlformats.org/officeDocument/2006/relationships', 'http://purl.oclc.org/ooxml/officeDocument/relationships'],
};
function canonicalPrefixes(xml: string): string {
    // Rename in two steps through a placeholder, so swapping prefixes (a file that binds w: to another namespace) cannot collide.
    const renames: [string, string][] = [];
    for (const m of xml.matchAll(/xmlns:([A-Za-z_][\w.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) {   // either quote, spaces around "=" (D021)
        for (const [canon, uris] of Object.entries(OOXML_NS)) if (uris.includes(m[2] ?? m[3]) && m[1] !== canon) renames.push([m[1], canon]);
    }
    // Only inside tags, and outside their quoted values: a literal "q:item" in the text (or an attribute value) is the document's own words.
    for (const [alias] of renames) {
        const name = new RegExp(`("[^"]*"|'[^']*')|(<\\/?|\\s)${alias.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}:(?=[\\w.-])`, 'g');
        xml = xml.replace(/<[^!?](?:[^<>"']|"[^"<]*"|'[^'<]*')*>/g, tag => tag.replace(name, (m, quoted, pre) => quoted ?? `${pre}\u0001${alias}\u0001:`));
    }
    for (const [alias, canon] of renames) xml = xml.split(`\u0001${alias}\u0001:`).join(`${canon}:`);
    return xml;
}

/** Each `<tag …>…</tag>` up to the first closing tag, as the lazy pattern /<tag[ >][\s\S]*?<\/tag>/g found them, without its cost: with no closing tag left, that
 *  pattern read to the end of the text from every opening one (132 s on an unclosed part, R120 OT-2). Here the search stops at the first missing close. */
function paragraphsOf(xml: string, tag: string): string[] {
    const out: string[] = [], open = new RegExp(`<${tag}[ >]`, 'g'), close = `</${tag}>`;
    let m: RegExpExecArray | null;
    while ((m = open.exec(xml))) {
        const end = xml.indexOf(close, m.index);
        if (end < 0) break;
        out.push(xml.slice(m.index, end + close.length));
        open.lastIndex = end + close.length;
    }
    return out;
}

/** Text of each slide of a .pptx, one string per slide (paragraphs separated by newlines), in the order the
 *  presentation shows them (which is not the numbering of the slide files once slides were moved). */
export function pptxSlides(bytes: Uint8Array): string[] {
    const zip = readZip(bytes);
    const slides = slideOrder(zip) ?? [...zip.keys()].filter(k => /^ppt\/slides\/slide\d+\.xml$/.test(k))
        .sort((a, b) => parseInt(a.match(/\d+/)![0], 10) - parseInt(b.match(/\d+/)![0], 10));
    return slides.map(k => {
        const xml = canonicalPrefixes(plainXml(utf8(zip.get(k)!())));
        const paras = paragraphsOf(xml, 'a:p');
        // A soft line break (<a:br/>, Shift+Enter) ends a line inside the paragraph.
        return paras.map(p => decodeXml([...p.replace(/<a:br\b[^>]*?(?:\/>|>[\s\S]*?<\/a:br>)/g, '<a:t>\n</a:t>').matchAll(/<a:t(?:\s[^>]*)?>([\s\S]*?)<\/a:t>/g)].map(m => m[1]).join('')))
            .filter(t => t.trim()).join('\n');
    });
}

/** Text of a .docx read from word/document.xml: paragraphs separated by a blank line, soft line breaks (<w:br/>) kept
 *  as newlines and tabs as tabs. mammoth's extractRawText drops line breaks ("Line one" + "Line two" ran together). */
export function docxText(bytes: Uint8Array): string {
    const entry = readZip(bytes).get('word/document.xml');
    if (!entry) throw new Error('No word/document.xml in this Word file');
    const xml = canonicalPrefixes(plainXml(utf8(entry())));
    const paras = paragraphsOf(xml, 'w:p');
    return paras.map(p => {
        let out = '';
        for (const m of p.matchAll(/<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>|<w:br\b([^>]*)\/?>|<w:cr\s*\/?>|<w:tab\s*\/>/g)) {
            if (m[1] !== undefined) out += decodeXml(m[1]);
            else if (m[0].startsWith('<w:br')) { if (!/w:type="page"/.test(m[2] ?? '')) out += '\n'; }
            else if (m[0].startsWith('<w:cr')) out += '\n';
            else out += '\t';
        }
        return out;
    }).filter(t => t.trim()).join('\n\n');
}

/** Text of an OpenDocument file (.odt / .odp): headings, paragraphs and list items, one per line. */
export function odfText(bytes: Uint8Array): string {
    const entry = readZip(bytes).get('content.xml');
    if (!entry) throw new Error('No content.xml in this OpenDocument file');
    const xml = plainXml(utf8(entry()));
    return xml.replace(/<text:(?:tab)\/>/g, '\t').replace(/<text:line-break\/>/g, '\n')
        .replace(/<text:s(?:\s+text:c="(\d+)")?\s*\/>/g, (_, c) => ' '.repeat(Math.min(+c || 1, 1024)))
        .replace(/<\/text:(?:p|h)>/g, '\n').replace(/<[^>]+>/g, '')
        .split('\n').map(decodeXml).map(l => l.trimEnd()).join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

/** A workbook whose XML writes characters above U+FFFF as numeric references (&#128578;, what openpyxl does) with those
 *  references written out as the characters themselves. SheetJS 0.18 turns &#128578; into U+F642, the low 16 bits.
 *  Returns the same bytes when there is nothing to change or the file cannot be rewritten; throws when the archive declares more than
 *  ZIP_ENTRY_MAX_BYTES once unzipped, because every caller hands the result to SheetJS, which inflates all of it (a 25 MB bomb froze the tab: pm examination 128). */
// Only the string and sheet parts are read; the other members are inflated only when the workbook is rewritten (codex R306: every member was
// inflated and held, a small file could expand without bound). A header that declares less than the archive really holds is not caught here.
// A size, expansion or structure refusal must reach the caller: handing the archive on to SheetJS would inflate it without a limit (S5).
const _zipRejected = (e: unknown) => /expands past|ZIP rejected|in total/.test(String((e as any)?.message ?? e));
export async function fixXlsxCharRefs(bytes: Uint8Array): Promise<Uint8Array> {
    let zip: Map<string, ZipEntry>;
    try { zip = readZip(bytes); } catch (e) { if (_zipRejected(e)) throw e; return bytes; }   // not a ZIP (an .xls) or unreadable: nothing to rewrite
    let total = 0;
    for (const get of zip.values()) total += get.size;
    if (total > ZIP_ENTRY_MAX_BYTES) throw new Error(`This workbook unzips to more than ${ZIP_ENTRY_MAX_BYTES >> 20} MB, too large to open here`);
    try {
        // Any spelling of a reference to a character past U+FFFF, leading zeros included (the pinned SheetJS reads it as a BMP character): the value decides,
        // not the number of digits; a part is rewritten only when a reference really changed (explorations U009).
        const astral = /&#(?:x([0-9a-fA-F]{1,24})|(\d{1,24}));/g;
        const fixed = new Map<string, Uint8Array>();
        for (const [name, get] of zip) {
            if (!/^xl\/(?:sharedStrings|worksheets\/[^/]+)\.xml$/.test(name)) continue;
            const xml = utf8(get());
            let changed = false;
            const out = xml.replace(astral, (m, hex, dec) => {
                const cp = hex ? parseInt(hex, 16) : parseInt(dec, 10);
                if (!(cp > 0xffff && cp <= 0x10ffff)) return m;
                changed = true;
                return String.fromCodePoint(cp);
            });
            if (changed) fixed.set(name, new TextEncoder().encode(out));
        }
        if (!fixed.size) return bytes;
        const { zipFiles } = await import('./workspace/workspace-zip.js');
        return await zipFiles([...zip].map(([name, get]) => ({ name, data: fixed.get(name) ?? get() })));
    } catch (e) { if (_zipRejected(e)) throw e; return bytes; }
}
