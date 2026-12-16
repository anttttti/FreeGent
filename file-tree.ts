// file-tree.ts — the folder tree the workspace panel draws, built from a flat list of files. Pure: no DOM, no storage.
//
// A node is { dirs: Map<name, node>, files: file[] }. A name ending in "/" is an empty-folder marker: the folders on its path exist, with no file in them.

export interface FileTreeNode { dirs: Map<string, FileTreeNode>; files: any[] }

const _node = (): FileTreeNode => ({ dirs: new Map(), files: [] });
function _dir(node: FileTreeNode, part: string): FileTreeNode {
    let d = node.dirs.get(part);
    if (!d) { d = _node(); node.dirs.set(part, d); }
    return d;
}

/** `files` are { name, … }; `strip` is a prefix every name starts with that is not part of the tree (the Local list's "local/"). */
export function buildFileTreeFrom(files: Array<{ name: string; [k: string]: any }>, strip = ''): FileTreeNode {
    const root = _node();
    for (const f of files) {
        const rel = strip && f.name.startsWith(strip) ? f.name.slice(strip.length) : f.name;
        if (rel.endsWith('/')) {
            let node = root;
            for (const p of rel.slice(0, -1).split('/')) node = _dir(node, p);
        } else {
            const parts = rel.split('/');
            let node = root;
            for (let i = 0; i < parts.length - 1; i++) node = _dir(node, parts[i] as string);
            node.files.push(f);
        }
    }
    return root;
}
