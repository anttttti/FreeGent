import { describe, it, expect } from 'vitest';
import { extOf, mimeOfExt, mimeOfName, isBinaryExt, isDocExt, docKindOfExt, docKindOfMime, imageMimeOfName,
    UNREADABLE_BINARY_RE, DISPLAY_LIBS_RE, previewKindOfName, MODEL_IMAGE_MIMES } from '../mime.js';

describe('mime', () => {
    it('keeps every mapping the old workspace/chat-attachments/downloadFile tables had', () => {
        const old: Record<string, string> = {
            '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp',
            '.bmp': 'image/bmp', '.ico': 'image/x-icon', '.avif': 'image/avif', '.svg': 'image/svg+xml',
            '.pdf': 'application/pdf', '.mp3': 'audio/mpeg', '.mp4': 'video/mp4', '.wav': 'audio/wav', '.ogg': 'audio/ogg',
            '.zip': 'application/zip', '.gz': 'application/gzip', '.tar': 'application/x-tar', '.wasm': 'application/wasm',
            '.m4a': 'audio/mp4', '.flac': 'audio/flac', '.webm': 'video/webm', '.mov': 'video/quicktime',
            '.xls': 'application/vnd.ms-excel',
        };
        for (const [e, m] of Object.entries(old)) { expect(mimeOfExt(e)).toBe(m); expect(mimeOfExt(e.slice(1))).toBe(m); }
        expect(mimeOfName('Report.PPTX')).toContain('presentationml');
        expect(mimeOfName('x.unknown')).toBe('application/octet-stream');
    });
    it('classifies binary and document extensions like the old sets', () => {
        for (const n of ['a.pdf', 'a.docx', 'a.odp', 'a.png', 'a.wasm', 'a.bin', 'A.ZIP']) expect(isBinaryExt(n)).toBe(true);
        for (const n of ['a.txt', 'a.ts', 'a.svg', 'noext']) expect(isBinaryExt(n)).toBe(false);
        expect(isDocExt('a.xlsx')).toBe(true); expect(isDocExt('a.png')).toBe(false);
        expect(extOf('dir/file.Tar.GZ')).toBe('.gz');
    });
    it('maps documents to extraction kinds', () => {
        expect(docKindOfExt('pdf')).toBe('pdf'); expect(docKindOfExt('.docx')).toBe('docx'); expect(docKindOfExt('pptx')).toBe('pptx'); expect(docKindOfExt('ppt')).toBeUndefined();
        expect(docKindOfMime('application/vnd.ms-excel')).toBe('xls'); expect(docKindOfMime('text/plain')).toBeUndefined();
    });
    it('imageMimeOfName only returns image types', () => {
        expect(imageMimeOfName('plot.PNG')).toBe('image/png'); expect(imageMimeOfName('a.pdf')).toBe(''); expect(imageMimeOfName('a')).toBe('');
    });
    it('exposes the read guard and display-library patterns', () => {
        expect(UNREADABLE_BINARY_RE.test('lib/x.so')).toBe(true); expect(UNREADABLE_BINARY_RE.test('x.ts')).toBe(false);
        expect(DISPLAY_LIBS_RE.test('import pygame\n')).toBe(true); expect(DISPLAY_LIBS_RE.test('import numpy')).toBe(false);
    });
    it('classifies preview kinds for the main media and document types', () => {
        const cases: Record<string, string | null> = {
            'a.PNG': 'image', 'p.heic': 'image', 'x.tiff': 'image', 'a.jfif': 'image', 'logo.svg': null,
            'a.mp3': 'audio', 'v.opus': 'audio', 'v.m4a': 'audio', 'm.aiff': 'audio',
            'a.mp4': 'video', 'a.MOV': 'video', 'a.webm': 'video', 'a.mkv': 'video',
            'a.pdf': 'pdf', 'a.xlsx': 'sheet', 'a.ods': 'sheet', 'a.docx': 'docx', 'a.odt': 'odf', 'a.odp': 'odf',
            'a.pptx': 'pptx', 'a.doc': 'legacy-office', 'a.ppt': 'legacy-office',
            'a.ts': null, 'a.csv': null, 'notes': null, 'pdf': null, 'a.png.txt': null,
        };
        for (const [n, k] of Object.entries(cases)) expect(previewKindOfName(n), n).toBe(k);
    });
    it('treats every previewable media extension as binary and knows its MIME type', () => {
        for (const n of ['a.opus', 'a.m4v', 'a.ogv', 'a.aiff', 'a.jfif', 'a.mpg', 'a.3gp']) {
            expect(isBinaryExt(n), n).toBe(true);
            expect(mimeOfName(n), n).not.toBe('application/octet-stream');
        }
        expect(mimeOfName('a.csv')).toBe('text/csv');
        expect(MODEL_IMAGE_MIMES.has(mimeOfName('a.heic'))).toBe(false);
        expect(MODEL_IMAGE_MIMES.has(mimeOfName('a.jpg'))).toBe(true);
    });

    it('a name that is also an Object member is an unknown type, not an inherited value (D038)', () => {
        for (const n of ['constructor', '__proto__', 'toString', 'hasOwnProperty']) {
            expect(mimeOfExt(n)).toBe('application/octet-stream');
            expect(docKindOfMime(n)).toBeUndefined();
            expect(imageMimeOfName('file.' + n)).toBeFalsy();
        }
    });
});

describe('mime edge cases', () => {
    it('a dot in a folder name is not an extension, and archive formats are unreadable as text', () => {
        expect(extOf('archive.d/file')).toBe('');
        expect(extOf('archive.d/file.TXT')).toBe('.txt');
        for (const n of ['a.7z', 'a.rar', 'a.xz', 'a.zst', 'a.sqlite', 'a.woff2', 'a.ttf']) expect(UNREADABLE_BINARY_RE.test(n), n).toBe(true);
        expect(UNREADABLE_BINARY_RE.test('notes.txt')).toBe(false);
    });
});
