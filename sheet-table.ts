// sheet-table.ts — FreeGent: an HTML table for a worksheet, built from cell values with DOM calls.
//
// SheetJS's sheet_to_html does not escape cell values inside its data-v attribute (xlsx 0.18.5), so a
// cell containing `"><img src=x onerror=...>` became live markup once the string went into innerHTML.
// Here every cell is set with textContent: no cell value is ever parsed as HTML.

export const SHEET_PREVIEW_MAX_ROWS = 5000;
// A 25 MB sheet that declares 16k columns by 5000 rows built 81.9M cells and exhausted memory; the row cap alone bounded one dimension.
export const SHEET_PREVIEW_MAX_COLS = 100;

/** rows: the sheet as an array of rows (XLSX.utils.sheet_to_json(ws, { header: 1, raw: false, defval: '' })). */
export function buildSheetTable(doc: Document, rows: unknown[][]): HTMLTableElement {
    const table = doc.createElement('table');
    table.className = 'fg-xl-tbl';
    const shown = rows.slice(0, SHEET_PREVIEW_MAX_ROWS);
    const body = doc.createElement('tbody');
    for (const row of shown) {
        const tr = doc.createElement('tr');
        for (const cell of Array.isArray(row) ? row.slice(0, SHEET_PREVIEW_MAX_COLS) : []) {
            const td = doc.createElement('td');
            td.textContent = cell == null ? '' : String(cell);
            tr.appendChild(td);
        }
        body.appendChild(tr);
    }
    table.appendChild(body);
    const cut = rows.length - shown.length, wide = shown.some(r => Array.isArray(r) && r.length > SHEET_PREVIEW_MAX_COLS);
    if (cut > 0 || wide) {
        const tr = doc.createElement('tr');
        const td = doc.createElement('td');
        td.textContent = '… ' + [cut > 0 && `${cut} more rows`, wide && `columns after ${SHEET_PREVIEW_MAX_COLS}`].filter(Boolean).join(' and ') + ' not shown';
        tr.appendChild(td);
        body.appendChild(tr);
    }
    return table;
}

export const SHEET_TABLE_CSS =
    '.fg-xl-tbl { border-collapse:collapse; font-size:12px; font-family:inherit; }' +
    '.fg-xl-tbl td { border:1px solid var(--border); padding:3px 8px; white-space:nowrap; }' +
    '.fg-xl-tbl tr:first-child td { background:var(--sidebar-bg); font-weight:600; }';
