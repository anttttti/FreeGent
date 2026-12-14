// mime.ts — FreeGent: the one extension / MIME table. Pure data and string helpers (no DOM, no
// shiro imports) so the Pyodide worker bundle, the page and the chat attachment code share it.

const MIME_BY_EXT: Record<string, string> = {
    png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp',
    bmp: 'image/bmp', ico: 'image/x-icon', avif: 'image/avif', svg: 'image/svg+xml',
    heic: 'image/heic', heif: 'image/heif', tif: 'image/tiff', tiff: 'image/tiff',
    jfif: 'image/jpeg', jpe: 'image/jpeg', apng: 'image/apng',
    pdf: 'application/pdf',
    docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    xls: 'application/vnd.ms-excel', ods: 'application/vnd.oasis.opendocument.spreadsheet',
    doc: 'application/msword', ppt: 'application/vnd.ms-powerpoint',
    odt: 'application/vnd.oasis.opendocument.text', odp: 'application/vnd.oasis.opendocument.presentation',
    rtf: 'application/rtf',
    csv: 'text/csv', tsv: 'text/tab-separated-values', txt: 'text/plain', md: 'text/markdown',
    json: 'application/json', html: 'text/html', htm: 'text/html',
    mp3: 'audio/mpeg', wav: 'audio/wav', ogg: 'audio/ogg', m4a: 'audio/mp4',
    flac: 'audio/flac', aac: 'audio/aac', weba: 'audio/webm', oga: 'audio/ogg', opus: 'audio/ogg',
    aif: 'audio/aiff', aiff: 'audio/aiff',
    mp4: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime', m4v: 'video/x-m4v', ogv: 'video/ogg',
    avi: 'video/x-msvideo', mkv: 'video/x-matroska', mpeg: 'video/mpeg', mpg: 'video/mpeg', '3gp': 'video/3gpp',
    zip: 'application/zip', gz: 'application/gzip', tar: 'application/x-tar',
    wasm: 'application/wasm', bin: 'application/octet-stream',
};

const DOC_EXTS = new Set(['pdf', 'docx', 'doc', 'odt', 'xlsx', 'xls', 'ods', 'pptx', 'ppt', 'odp']);
const BINARY_EXTS = new Set([...DOC_EXTS, 'png', 'jpg', 'jpeg', 'gif', 'webp', 'ico', 'bmp',
    'avif', 'heic', 'heif', 'tif', 'tiff', 'jfif', 'jpe', 'apng', 'm4a', 'flac', 'aac', 'weba', 'webm', 'mov', 'avi', 'mkv',
    'mp3', 'mp4', 'wav', 'ogg', 'oga', 'opus', 'aif', 'aiff', 'm4v', 'ogv', 'mpeg', 'mpg', '3gp',
    'zip', 'gz', 'tar', 'wasm', 'bin']);

// MIME type → document kind that extractDocumentText understands.
const DOC_KIND_BY_MIME: Record<string, string> = {
    'application/pdf': 'pdf',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
    'application/vnd.ms-excel': 'xls',
    'application/vnd.oasis.opendocument.spreadsheet': 'ods',
    'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'pptx',
    'application/vnd.oasis.opendocument.text': 'odt',
    'application/vnd.oasis.opendocument.presentation': 'odp',
};

/** Lower-case extension of a file name or path, with the leading dot ('' if none). */
export function extOf(name: string): string {
    const i = name.lastIndexOf('.');
    return i >= 0 && !/[\/\\]/.test(name.slice(i)) ? name.slice(i).toLowerCase() : '';   // a dot in a folder name (archive.d/file) is not an extension
}
const bare = (ext: string): string => ext.replace(/^\./, '').toLowerCase();

/** MIME type for an extension ('png' or '.png'); 'application/octet-stream' when unknown. */
export function mimeOfExt(ext: string): string {
    const e = bare(ext);   // own keys only: `constructor` and `__proto__` named inherited members, not a MIME type (exploration D038)
    return Object.hasOwn(MIME_BY_EXT, e) ? MIME_BY_EXT[e] : 'application/octet-stream';
}
export function mimeOfName(name: string): string { return mimeOfExt(extOf(name)); }

export function isBinaryExt(name: string): boolean { return BINARY_EXTS.has(bare(extOf(name))); }
export function isDocExt(name: string): boolean { return DOC_EXTS.has(bare(extOf(name))); }

/** Document kind ('pdf', 'docx', …) for a MIME type, or undefined. */
export function docKindOfMime(mime: string): string | undefined { return Object.hasOwn(DOC_KIND_BY_MIME, mime) ? DOC_KIND_BY_MIME[mime] : undefined; }
/** Document kind for an extension of a kind extractDocumentText handles ('pdf', 'docx', …), or undefined. */
export function docKindOfExt(ext: string): string | undefined {
    const k = bare(ext);
    return Object.values(DOC_KIND_BY_MIME).includes(k) ? k : undefined;
}

type PreviewKind = 'image' | 'audio' | 'video' | 'pdf' | 'sheet' | 'docx' | 'odf' | 'pptx' | 'legacy-office';
const PREVIEW_EXTS: Record<PreviewKind, string> = {
    image: 'png|jpe?g|jfif|jpe|gif|webp|bmp|ico|avif|apng|heic|heif|tiff?',
    audio: 'mp3|wav|ogg|oga|opus|m4a|flac|aac|weba|aiff?',
    video: 'mp4|m4v|webm|ogv|mov|mkv|avi|mpe?g|3gp',
    pdf: 'pdf', sheet: 'xlsx|xls|ods', docx: 'docx', odf: 'odt|odp', pptx: 'pptx',
    'legacy-office': 'doc|ppt',
};
const PREVIEW_RES = (Object.entries(PREVIEW_EXTS) as [PreviewKind, string][]).map(([k, e]) => [k, new RegExp(`\\.(?:${e})$`, 'i')] as const);

/** How the file tab shows a binary / media file ('image', 'audio', 'video', 'pdf', …), or null for text and code files. */
export function previewKindOfName(name: string): PreviewKind | null {
    for (const [kind, re] of PREVIEW_RES) if (re.test(name)) return kind;
    return null;
}

/** Image formats every vision model API accepts; other rasters are converted to PNG before they are sent. */
export const MODEL_IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);

/** Image MIME type for a file name, or '' when the file is not an image. */
export function imageMimeOfName(name: string): string {
    const m = mimeOfName(name);
    return m.startsWith('image/') ? m : '';
}

/** Extensions read_file refuses to return as text (binary formats beyond the doc/media sets). */
export const UNREADABLE_BINARY_RE = /\.(so|pyc|pkl|bin|gz|zip|tar|jar|class|o|a|whl|pyd|dylib|dex|exe|dll|7z|rar|bz2|xz|zst|lz4|iso|img|ttf|otf|woff2?|eot|sqlite|db|pdb|lib|obj|ko)$/i;

/** Python imports of libraries that need a display and cannot run headless or in a Web Worker. */
export const DISPLAY_LIBS_RE = /^\s*(?:import|from)\s+(pygame|pygame_ce|turtle|tkinter|wx|gi\.repository|PyQt[456]|PySide[26])\b/m;
