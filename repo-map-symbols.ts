// repo-map-symbols.ts — the symbol extractor behind the repo_map tool: file extension to language, comment stripping, and the declarations of a source file as text lines.
// Moved out of tools.ts (2026-12-15 deep review §1.2). Pure functions, no imports.

export const REPO_MAP_EXT: Record<string, string> = {
    js:'javascript', jsx:'javascript', mjs:'javascript', cjs:'javascript',
    ts:'typescript', tsx:'typescript',
    py:'python', pyw:'python',
    go:'go', rs:'rust', java:'java',
    c:'c', h:'c', cpp:'cpp', cc:'cpp', cxx:'cpp', hpp:'cpp',
    rb:'ruby', php:'php', swift:'swift', kt:'kotlin', kts:'kotlin',
    cs:'csharp', sh:'bash', bash:'bash', sql:'sql',
};

export function rmLang(filename: string): string | null {
    return REPO_MAP_EXT[filename.split('.').pop()?.toLowerCase() || ''] || null;
}

export function rmStripComments(content: string, lang: string | null): string {
    if (lang === 'javascript' || lang === 'typescript') {
        content = content.replace(/\/\*[\s\S]*?\*\//g, ' ');
        content = content.replace(/\/\/[^\n]*/g, '');
    } else if (lang === 'python' || lang === 'ruby' || lang === 'bash') {
        content = content.replace(/#[^\n]*/g, '');   // (a "#" inside a string is rare in the declarations read here)
    } else if (lang === 'c' || lang === 'cpp' || lang === 'php') {
        content = content.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/\/\/[^\n]*/g, '');
    } else if (lang === 'sql') {
        content = content.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/--[^\n]*/g, '');
    }
    return content;
}

export function rmSymbols(content: string, lang: string | null): Array<{ label: string; type: string }> {
    content = rmStripComments(content, lang);
    const nodes: Array<{ label: string; type: string }> = [];
    const add = (name: string, type: string) => nodes.push({ label: name, type });
    if (lang === 'javascript' || lang === 'typescript') {
        let m;
        const fnDecl = /(?:^|[\s;{}(,])\bfunction\s+(\w+)\s*[\w<(]/gm;
        while ((m = fnDecl.exec(content)) !== null) add(m[1], 'function');
        const arrow = /(?:^|[\s;{}])(?:export\s+)?(?:async\s+)?const\s+(\w+)\s*=\s*(?:async\s+)?(?:\([^)]*\)|[\w$_]+)\s*=>/gm;
        while ((m = arrow.exec(content)) !== null) add(m[1], 'function');
        const cls = /(?:^|[\s;{}])(?:export\s+)?(?:abstract\s+)?class\s+(\w+)/gm;
        while ((m = cls.exec(content)) !== null) add(m[1], 'class');
        const iface = /(?:^|[\s;{}])(?:export\s+)?interface\s+(\w+)/gm;
        while ((m = iface.exec(content)) !== null) add(m[1], 'class');
    } else if (lang === 'python') {
        let m;
        const fn = /^(?:async\s+)?def\s+(\w+)\s*\(/gm;
        while ((m = fn.exec(content)) !== null) add(m[1], 'function');
        const cls = /^class\s+(\w+)/gm;
        while ((m = cls.exec(content)) !== null) add(m[1], 'class');
    } else if (lang === 'go') {
        let m;
        const fn = /^func\s+(?:\([^)]+\)\s+)?(\w+)\s*[(<]/gm;
        while ((m = fn.exec(content)) !== null) add(m[1], 'function');
        const typ = /^type\s+(\w+)\s+(?:struct|interface)/gm;
        while ((m = typ.exec(content)) !== null) add(m[1], 'class');
    } else if (lang === 'rust') {
        let m;
        const fn = /(?:^|\s)(?:pub\s+)?(?:async\s+)?fn\s+(\w+)\s*[<(]/gm;
        while ((m = fn.exec(content)) !== null) add(m[1], 'function');
        const st = /(?:^|\s)(?:pub\s+)?(?:struct|enum|trait)\s+(\w+)/gm;
        while ((m = st.exec(content)) !== null) add(m[1], 'class');
    } else if (lang === 'java') {
        let m;
        const fn = /(?:public|private|protected|static|final|native|synchronized|abstract)\s+(?:[\w<>\[\]]+\s+)+(\w+)\s*\([^)]*\)\s*(?:throws[^{]+)?\{/g;
        while ((m = fn.exec(content)) !== null) { if (!['if','while','for','switch'].includes(m[1])) add(m[1], 'function'); }
        const cls = /(?:public|private|protected)?\s+(?:abstract\s+)?(?:class|interface)\s+(\w+)/g;
        while ((m = cls.exec(content)) !== null) add(m[1], 'class');
    } else if (lang === 'csharp') {
        let m;
        const fn = /(?:public|private|protected|internal|static|virtual|override|abstract)\s+(?:async\s+)?[\w<>\[\]?]+\s+(\w+)\s*\([^)]*\)\s*(?:where[^{]+)?\{/g;
        while ((m = fn.exec(content)) !== null) { if (!['if','while','for','switch','using','lock'].includes(m[1])) add(m[1], 'function'); }
        const cls = /(?:public|private|protected|internal)?\s+(?:abstract\s+|sealed\s+)?class\s+(\w+)/g;
        while ((m = cls.exec(content)) !== null) add(m[1], 'class');
    } else if (lang === 'ruby') {
        let m;
        const fn = /^\s*def\s+(\w+[?!]?)/gm;
        while ((m = fn.exec(content)) !== null) add(m[1], 'function');
        const cls = /^class\s+(\w+)/gm;
        while ((m = cls.exec(content)) !== null) add(m[1], 'class');
    } else if (lang === 'swift') {
        let m;
        const fn = /\bfunc\s+(\w+)\s*[<(]/g;
        while ((m = fn.exec(content)) !== null) add(m[1], 'function');
        const cls = /(?:class|struct|enum|protocol)\s+(\w+)/g;
        while ((m = cls.exec(content)) !== null) add(m[1], 'class');
    } else if (lang === 'kotlin') {
        let m;
        const fn = /(?:fun|suspend fun)\s+(\w+)\s*[<(]/g;
        while ((m = fn.exec(content)) !== null) add(m[1], 'function');
        const cls = /(?:class|object|interface|data class|sealed class)\s+(\w+)/g;
        while ((m = cls.exec(content)) !== null) add(m[1], 'class');
    } else if (lang === 'c' || lang === 'cpp') {
        // Definitions start in column 0 and open their body on the same or the next line; a call or a prototype ends in `;`, so it does not match (R110-3).
        let m;
        const fn = /^[A-Za-z_][\w\s:<>,*&~]*?[\s*&:](\w+)\s*\([^;(){}]*\)\s*(?:const\s*)?(?:noexcept\s*)?\{/gm;
        while ((m = fn.exec(content)) !== null) { if (!['if','while','for','switch','sizeof','return'].includes(m[1])) add(m[1], 'function'); }
        const st = /^\s*(?:typedef\s+)?(?:struct|class|enum|union)\s+(\w+)\s*(?::[^{;]*)?\{/gm;
        while ((m = st.exec(content)) !== null) add(m[1], 'class');
    } else if (lang === 'php') {
        let m;
        const fn = /\bfunction\s+&?(\w+)\s*\(/g;
        while ((m = fn.exec(content)) !== null) add(m[1], 'function');
        const cls = /\b(?:abstract\s+|final\s+)?(?:class|interface|trait)\s+(\w+)/g;
        while ((m = cls.exec(content)) !== null) add(m[1], 'class');
    } else if (lang === 'bash') {
        let m;
        const fn = /^[ \t]*(?:function\s+(\w[\w-]*)|(\w[\w-]*)\s*\(\s*\))\s*\{?/gm;
        while ((m = fn.exec(content)) !== null) add(m[1] ?? m[2], 'function');
    } else if (lang === 'sql') {
        let m;
        const obj = /\bCREATE\s+(?:OR\s+REPLACE\s+)?(?:TEMP(?:ORARY)?\s+)?(TABLE|VIEW|FUNCTION|PROCEDURE|TRIGGER)\s+(?:IF\s+NOT\s+EXISTS\s+)?([\w."]+)/gi;
        while ((m = obj.exec(content)) !== null) add(m[2].replace(/"/g, ''), /^(?:TABLE|VIEW)$/i.test(m[1]) ? 'class' : 'function');
    }
    return nodes;
}
