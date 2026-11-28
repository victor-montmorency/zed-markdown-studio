/**
 * Cross-table row & column dragging, plus single-cell dragging (within or
 * across tables) for Milkdown Crepe tables. Works in both Chromium and Firefox.
 */
import type { Fragment, Node as ProseNode, Schema } from "@milkdown/kit/prose/model";
import { TextSelection } from "@milkdown/kit/prose/state";
import type { EditorView } from "@milkdown/kit/prose/view";

export const TABLE_DRAG_TYPE = "application/x-milkdown-table";

function emptyCell(schema: Schema, isHeader: boolean, alignment: string | null = null): ProseNode {
  const type = isHeader ? schema.nodes.table_header! : schema.nodes.table_cell!;
  return type.create(alignment ? { alignment } : null, schema.nodes.paragraph!.create());
}

function makeCell(schema: Schema, isHeader: boolean, content: Fragment, alignment: string | null = null): ProseNode {
  const type = isHeader ? schema.nodes.table_header! : schema.nodes.table_cell!;
  return type.create(alignment ? { alignment } : null, content);
}

function buildRow(schema: Schema, isHeader: boolean, cells: ProseNode[]): ProseNode {
  const rowType = isHeader ? schema.nodes.table_header_row! : schema.nodes.table_row!;
  const normalized = cells.map((cell) =>
    makeCell(schema, isHeader, cell.content, (cell.attrs.alignment as string | null) ?? null),
  );
  return rowType.create(null, normalized);
}

function tableToRows(table: ProseNode): ProseNode[][] {
  const rows: ProseNode[][] = [];
  table.forEach((row) => {
    const cells: ProseNode[] = [];
    row.forEach((cell) => cells.push(cell));
    rows.push(cells);
  });
  return rows;
}

function rowsToTable(schema: Schema, rows: ProseNode[][]): ProseNode {
  const width = Math.max(1, ...rows.map((r) => r.length));
  const padded = rows.map((row, rIdx) => {
    const isHeader = rIdx === 0;
    const cells = [...row];
    while (cells.length < width) cells.push(emptyCell(schema, isHeader));
    return buildRow(schema, isHeader, cells);
  });
  // Milkdown's table schema requires `table_header_row table_row+` (at least 2 rows).
  if (padded.length === 1) {
    padded.push(
      buildRow(
        schema,
        false,
        Array.from({ length: width }, (_, c) =>
          emptyCell(schema, false, (rows[0]?.[c]?.attrs.alignment as string | null) ?? null),
        ),
      ),
    );
  }
  return schema.nodes.table!.create(null, padded);
}

function cellIsEmpty(cell: ProseNode): boolean {
  if (cell.textContent.trim().length > 0) return false;
  let hasAtom = false;
  cell.descendants((n) => {
    if (n.isAtom && !n.isText) hasAtom = true;
  });
  return !hasAtom;
}

/** Applies two table replacements (or deletions) in one atomic transaction, highest offset first. */
function applyTableOps(
  view: EditorView,
  ops: { pos: number; size: number; next: ProseNode | null }[],
): boolean {
  const { state } = view;
  const sorted = [...ops].sort((a, b) => b.pos - a.pos);
  const tr = state.tr;
  for (const op of sorted) {
    if (op.next) {
      tr.replaceWith(op.pos, op.pos + op.size, op.next);
    } else if (tr.doc.childCount === 1) {
      tr.replaceWith(0, tr.doc.content.size, state.schema.nodes.paragraph!.create());
    } else {
      tr.delete(op.pos, op.pos + op.size);
    }
  }
  const dstOrigPos = ops[ops.length - 1]!.pos;
  const mappedDstPos = tr.mapping.map(dstOrigPos, -1);
  const focusPos = Math.max(0, Math.min(mappedDstPos + 2, tr.doc.content.size - 1));
  if (focusPos >= 0 && tr.doc.content.size > 0) {
    tr.setSelection(TextSelection.near(tr.doc.resolve(focusPos)));
  }
  view.dispatch(tr.scrollIntoView());
  return true;
}

/** Moves a row from one table into another at `dstInsertIndex` (`0..dstRows`). */
export function moveRowAcrossTables(
  view: EditorView,
  srcTablePos: number,
  srcRowIndex: number,
  dstTablePos: number,
  dstInsertIndex: number,
): boolean {
  if (srcTablePos === dstTablePos) return false;
  const { doc, schema } = view.state;
  const srcTable = doc.nodeAt(srcTablePos);
  const dstTable = doc.nodeAt(dstTablePos);
  if (!srcTable || !dstTable || srcTable.type.name !== "table" || dstTable.type.name !== "table") return false;

  const srcRows = tableToRows(srcTable);
  const dstRows = tableToRows(dstTable);
  if (srcRowIndex < 0 || srcRowIndex >= srcRows.length) return false;

  const movedRow = srcRows[srcRowIndex]!;
  const nextSrcRows = srcRows.filter((_, i) => i !== srcRowIndex);
  const insertAt = Math.max(0, Math.min(dstInsertIndex, dstRows.length));
  const nextDstRows = [...dstRows.slice(0, insertAt), movedRow, ...dstRows.slice(insertAt)];

  const nextSrcTable = nextSrcRows.length > 0 ? rowsToTable(schema, nextSrcRows) : null;
  const nextDstTable = rowsToTable(schema, nextDstRows);

  return applyTableOps(view, [
    { pos: srcTablePos, size: srcTable.nodeSize, next: nextSrcTable },
    { pos: dstTablePos, size: dstTable.nodeSize, next: nextDstTable },
  ]);
}

/** Moves a column from one table into another at `dstInsertIndex` (`0..dstCols`). */
export function moveColAcrossTables(
  view: EditorView,
  srcTablePos: number,
  srcColIndex: number,
  dstTablePos: number,
  dstInsertIndex: number,
): boolean {
  if (srcTablePos === dstTablePos) return false;
  const { doc, schema } = view.state;
  const srcTable = doc.nodeAt(srcTablePos);
  const dstTable = doc.nodeAt(dstTablePos);
  if (!srcTable || !dstTable || srcTable.type.name !== "table" || dstTable.type.name !== "table") return false;

  const srcRows = tableToRows(srcTable);
  const dstRows = tableToRows(dstTable);
  const srcWidth = srcRows[0]?.length ?? 0;
  const dstWidth = dstRows[0]?.length ?? 0;
  if (srcColIndex < 0 || srcColIndex >= srcWidth) return false;

  const movedCol = srcRows.map((row) => row[srcColIndex] ?? emptyCell(schema, false));
  const nextSrcTable =
    srcWidth > 1 ? rowsToTable(schema, srcRows.map((row) => row.filter((_, c) => c !== srcColIndex))) : null;

  const insertAt = Math.max(0, Math.min(dstInsertIndex, dstWidth));
  const targetHeight = Math.max(dstRows.length, movedCol.length);
  const nextDstRows: ProseNode[][] = [];
  for (let r = 0; r < targetHeight; r++) {
    const existing =
      dstRows[r] ?? Array.from({ length: dstWidth }, () => emptyCell(schema, r === 0));
    const cell = movedCol[r] ?? emptyCell(schema, r === 0);
    nextDstRows.push([...existing.slice(0, insertAt), cell, ...existing.slice(insertAt)]);
  }
  const nextDstTable = rowsToTable(schema, nextDstRows);

  return applyTableOps(view, [
    { pos: srcTablePos, size: srcTable.nodeSize, next: nextSrcTable },
    { pos: dstTablePos, size: dstTable.nodeSize, next: nextDstTable },
  ]);
}

/**
 * Moves a cell's content into an empty destination cell, or swaps contents if
 * the destination cell is non-empty. Works within a table and across tables.
 */
export function transferCell(
  view: EditorView,
  srcTablePos: number,
  srcRow: number,
  srcCol: number,
  dstTablePos: number,
  dstRow: number,
  dstCol: number,
): boolean {
  if (srcTablePos === dstTablePos && srcRow === dstRow && srcCol === dstCol) return false;
  const { doc, schema } = view.state;
  const srcTable = doc.nodeAt(srcTablePos);
  const dstTable = doc.nodeAt(dstTablePos);
  if (!srcTable || !dstTable || srcTable.type.name !== "table" || dstTable.type.name !== "table") return false;

  const srcRows = tableToRows(srcTable);
  const dstRows = srcTablePos === dstTablePos ? srcRows : tableToRows(dstTable);
  const srcCell = srcRows[srcRow]?.[srcCol];
  const dstCell = dstRows[dstRow]?.[dstCol];
  if (!srcCell || !dstCell) return false;

  const srcAlign = (srcCell.attrs.alignment as string | null) ?? null;
  const dstAlign = (dstCell.attrs.alignment as string | null) ?? null;
  const nextSrcCell = cellIsEmpty(dstCell)
    ? emptyCell(schema, srcRow === 0, srcAlign)
    : makeCell(schema, srcRow === 0, dstCell.content, srcAlign);
  const nextDstCell = makeCell(schema, dstRow === 0, srcCell.content, dstAlign);

  if (srcTablePos === dstTablePos) {
    srcRows[srcRow]![srcCol] = nextSrcCell;
    srcRows[dstRow]![dstCol] = nextDstCell;
    return applyTableOps(view, [{ pos: srcTablePos, size: srcTable.nodeSize, next: rowsToTable(schema, srcRows) }]);
  }

  srcRows[srcRow]![srcCol] = nextSrcCell;
  dstRows[dstRow]![dstCol] = nextDstCell;
  return applyTableOps(view, [
    { pos: srcTablePos, size: srcTable.nodeSize, next: rowsToTable(schema, srcRows) },
    { pos: dstTablePos, size: dstTable.nodeSize, next: rowsToTable(schema, dstRows) },
  ]);
}

function tablePosFromDom(view: EditorView, tableBlock: Element): number | null {
  const tbody = tableBlock.querySelector("tbody.content-dom");
  if (!tbody) return null;
  try {
    const pos = view.posAtDOM(tbody, 0);
    const $pos = view.state.doc.resolve(pos);
    for (let d = $pos.depth; d >= 0; d--) {
      if ($pos.node(d).type.name === "table") return $pos.before(d);
    }
  } catch {
    return null;
  }
  return null;
}

function cellCoords(cell: HTMLTableCellElement): { tableBlock: Element; row: number; col: number } | null {
  const tr = cell.closest("tr");
  const tbody = tr?.closest("tbody.content-dom");
  const tableBlock = tbody?.closest(".milkdown-table-block");
  if (!tr || !tbody || !tableBlock) return null;
  const rows = [...tbody.children];
  const row = rows.indexOf(tr);
  const col = [...tr.children].indexOf(cell);
  return row >= 0 && col >= 0 ? { tableBlock, row, col } : null;
}

function closestRowIndex(tableBlock: Element, clientY: number): number {
  const rows = [...tableBlock.querySelectorAll("tbody.content-dom > tr")];
  let best = 0;
  let bestDist = Infinity;
  rows.forEach((row, i) => {
    const r = row.getBoundingClientRect();
    const dist = Math.abs(clientY - (r.top + r.height / 2));
    if (dist < bestDist) {
      bestDist = dist;
      best = i;
    }
  });
  return best;
}

function closestColIndex(tableBlock: Element, clientX: number): number {
  const firstRow = tableBlock.querySelector("tbody.content-dom > tr");
  if (!firstRow) return 0;
  const cells = [...firstRow.children];
  let best = 0;
  let bestDist = Infinity;
  cells.forEach((cell, i) => {
    const r = cell.getBoundingClientRect();
    const dist = Math.abs(clientX - (r.left + r.width / 2));
    if (dist < bestDist) {
      bestDist = dist;
      best = i;
    }
  });
  return best;
}

function rowInsertionPoint(tableBlock: Element, clientY: number): { index: number; y: number; left: number; width: number } | null {
  const tbody = tableBlock.querySelector("tbody.content-dom");
  if (!tbody) return null;
  const rows = [...tbody.children];
  if (!rows.length) return null;
  const tbRect = tbody.getBoundingClientRect();
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i]!.getBoundingClientRect();
    if (clientY < r.top + r.height / 2) {
      return { index: i, y: r.top, left: tbRect.left, width: tbRect.width };
    }
  }
  return { index: rows.length, y: tbRect.bottom, left: tbRect.left, width: tbRect.width };
}

function colInsertionPoint(tableBlock: Element, clientX: number): { index: number; x: number; top: number; height: number } | null {
  const tbody = tableBlock.querySelector("tbody.content-dom");
  const firstRow = tbody?.querySelector("tr");
  if (!tbody || !firstRow) return null;
  const cells = [...firstRow.children];
  if (!cells.length) return null;
  const tbRect = tbody.getBoundingClientRect();
  for (let i = 0; i < cells.length; i++) {
    const r = cells[i]!.getBoundingClientRect();
    if (clientX < r.left + r.width / 2) {
      return { index: i, x: r.left, top: tbRect.top, height: tbRect.height };
    }
  }
  return { index: cells.length, x: tbRect.right, top: tbRect.top, height: tbRect.height };
}

function hideSourcePreview(tableBlock: Element) {
  const preview = tableBlock.querySelector<HTMLElement>(".drag-preview");
  if (preview) {
    preview.dataset.show = "false";
    preview.style.visibility = "";
    const tbody = preview.querySelector("tbody");
    if (tbody) tbody.replaceChildren();
  }
  for (const role of ["x-line-drag-handle", "y-line-drag-handle"]) {
    const line = tableBlock.querySelector<HTMLElement>(`[data-role="${role}"]`);
    if (line) line.dataset.show = "false";
  }
}

interface ActiveDrag {
  kind: "row" | "col" | "cell";
  srcTableEl: Element;
  srcCellEl?: HTMLTableCellElement;
  srcTablePos: number;
  srcRow: number;
  srcCol: number;
}

const CELL_GRIP_SVG =
  '<svg viewBox="0 0 12 12" width="10" height="10" aria-hidden="true"><circle cx="3.5" cy="3" r="1.2" fill="currentColor"/><circle cx="8.5" cy="3" r="1.2" fill="currentColor"/><circle cx="3.5" cy="6" r="1.2" fill="currentColor"/><circle cx="8.5" cy="6" r="1.2" fill="currentColor"/><circle cx="3.5" cy="9" r="1.2" fill="currentColor"/><circle cx="8.5" cy="9" r="1.2" fill="currentColor"/></svg>';

function elementUnderPointer(event: DragEvent): Element | null {
  const stack = document.elementsFromPoint?.(event.clientX, event.clientY) ?? [];
  for (const el of stack) {
    if (el.closest(".drag-preview, .table-cross-indicator, .cell-drag-handle")) continue;
    return el;
  }
  return event.target instanceof Element ? event.target : null;
}

/** Finds the cell under the pointer, falling back to the nearest cell inside a hovered table block. */
function cellUnderPointer(event: DragEvent, element: Element | null): HTMLTableCellElement | null {
  const direct = element?.closest("tbody.content-dom td, tbody.content-dom th");
  if (direct instanceof HTMLTableCellElement) return direct;
  const tableBlock = element?.closest(".milkdown-table-block");
  if (!tableBlock) return null;
  let best: HTMLTableCellElement | null = null;
  let bestDist = Infinity;
  for (const cell of tableBlock.querySelectorAll<HTMLTableCellElement>("tbody.content-dom td, tbody.content-dom th")) {
    const r = cell.getBoundingClientRect();
    const dx = Math.max(r.left - event.clientX, 0, event.clientX - r.right);
    const dy = Math.max(r.top - event.clientY, 0, event.clientY - r.bottom);
    const dist = Math.hypot(dx, dy);
    if (dist < bestDist) {
      bestDist = dist;
      best = cell;
    }
  }
  return bestDist <= 16 ? best : null;
}

/**
 * Enables table row & column dragging (including Firefox dataTransfer support
 * and cross-table moves) plus single-cell drag-and-drop within or across tables.
 */
export function enableTableDrag(root: HTMLElement, view: EditorView) {
  const host = view.dom.parentElement ?? root;

  // Floating single-cell drag grip (mounted outside .ProseMirror so it never triggers ProseMirror mutations).
  const cellHandle = document.createElement("div");
  cellHandle.className = "cell-drag-handle";
  cellHandle.draggable = true;
  cellHandle.dataset.role = "cell-drag-handle";
  cellHandle.dataset.show = "false";
  cellHandle.title = "Drag cell to move or swap (works across tables)";
  cellHandle.setAttribute("aria-label", "Drag cell");
  cellHandle.innerHTML = CELL_GRIP_SVG;
  host.append(cellHandle);

  // Floating cross-table insertion line indicator.
  const indicator = document.createElement("div");
  indicator.className = "table-cross-indicator";
  indicator.dataset.show = "false";
  host.append(indicator);

  let hoveredCell: HTMLTableCellElement | null = null;
  let pressedCell: HTMLTableCellElement | null = null;
  let activeDrag: ActiveDrag | null = null;
  let crossTarget: { tableEl: Element; insertIndex: number } | null = null;
  let cellTarget: HTMLTableCellElement | null = null;
  let hideCellTimer = 0;

  const hideCellHandle = () => {
    hoveredCell = null;
    cellHandle.dataset.show = "false";
  };

  const clearDropFeedback = () => {
    indicator.dataset.show = "false";
    crossTarget = null;
    cellTarget = null;
    if (activeDrag && activeDrag.kind !== "cell") {
      const preview = activeDrag.srcTableEl.querySelector<HTMLElement>(".drag-preview");
      if (preview) preview.style.visibility = "";
    }
  };

  const showCellHandleFor = (cell: HTMLTableCellElement) => {
    hoveredCell = cell;
    const base = (cellHandle.offsetParent as HTMLElement | null)?.getBoundingClientRect() ?? { left: 0, top: 0 };
    const rect = cell.getBoundingClientRect();
    const left = Math.max(rect.left - base.left + 2, rect.right - base.left - 20);
    cellHandle.style.left = `${Math.round(left)}px`;
    cellHandle.style.top = `${Math.round(rect.top - base.top + 3)}px`;
    cellHandle.dataset.show = "true";
  };

  let moveFrame = 0;
  root.addEventListener("mousemove", (event) => {
    if (event.buttons !== 0) return;
    if (activeDrag || !view.editable || view.dom.dataset.dragging === "true") {
      hideCellHandle();
      return;
    }
    if (event.target instanceof Element && cellHandle.contains(event.target)) {
      clearTimeout(hideCellTimer);
      return;
    }
    const target = event.target instanceof Element ? event.target.closest("tbody.content-dom td, tbody.content-dom th") : null;
    cancelAnimationFrame(moveFrame);
    moveFrame = requestAnimationFrame(() => {
      clearTimeout(hideCellTimer);
      if (target instanceof HTMLTableCellElement) {
        showCellHandleFor(target);
      } else {
        hideCellHandle();
      }
    });
  });

  root.addEventListener("mouseleave", () => {
    clearTimeout(hideCellTimer);
    hideCellTimer = window.setTimeout(hideCellHandle, 120);
  });
  cellHandle.addEventListener("mouseenter", () => clearTimeout(hideCellTimer));
  cellHandle.addEventListener("mousedown", () => {
    pressedCell = hoveredCell;
  });
  addEventListener("mouseup", () => {
    pressedCell = null;
  });
  view.dom.addEventListener("keydown", hideCellHandle);
  addEventListener("scroll", hideCellHandle, { passive: true, capture: true });

  // Capture-phase dragstart: supply Firefox drag data and record source table/index for row, col, or cell drags.
  root.addEventListener(
    "dragstart",
    (event) => {
      if (!(event.target instanceof Element) || !event.dataTransfer) return;

      if (event.target.closest('[data-role="cell-drag-handle"]')) {
        const srcCell = pressedCell ?? hoveredCell;
        if (!srcCell || !view.editable) {
          event.preventDefault();
          return;
        }
        const info = cellCoords(srcCell);
        const srcTablePos = info ? tablePosFromDom(view, info.tableBlock) : null;
        if (!info || srcTablePos === null) {
          event.preventDefault();
          return;
        }
        event.stopPropagation();
        event.dataTransfer.effectAllowed = "move";
        event.dataTransfer.setData(TABLE_DRAG_TYPE, "cell-drag-handle");
        try {
          event.dataTransfer.setDragImage?.(srcCell, 12, 12);
        } catch {
          // Ignore browsers that reject table cells as custom drag images.
        }
        activeDrag = {
          kind: "cell",
          srcTableEl: info.tableBlock,
          srcCellEl: srcCell,
          srcTablePos,
          srcRow: info.row,
          srcCol: info.col,
        };
        return;
      }

      const handle = event.target.closest(".milkdown-table-block .cell-handle");
      if (!handle) return;
      const role = handle.getAttribute("data-role") ?? "";
      // Firefox cancels a drag whose `dragstart` sets no data on `dataTransfer`.
      event.dataTransfer.effectAllowed = "move";
      event.dataTransfer.setData(TABLE_DRAG_TYPE, role);

      const tableBlock = handle.closest(".milkdown-table-block");
      const srcTablePos = tableBlock ? tablePosFromDom(view, tableBlock) : null;
      if (!tableBlock || srcTablePos === null) return;
      const rect = handle.getBoundingClientRect();
      if (role === "row-drag-handle") {
        activeDrag = {
          kind: "row",
          srcTableEl: tableBlock,
          srcTablePos,
          srcRow: closestRowIndex(tableBlock, rect.top + rect.height / 2),
          srcCol: 0,
        };
      } else if (role === "col-drag-handle") {
        activeDrag = {
          kind: "col",
          srcTableEl: tableBlock,
          srcTablePos,
          srcRow: 0,
          srcCol: closestColIndex(tableBlock, rect.left + rect.width / 2),
        };
      }
    },
    true,
  );

  // Capture-phase dragenter: Crepe's TableBlock doesn't cancel dragenter, which Firefox needs for a valid move target.
  addEventListener(
    "dragenter",
    (event) => {
      if (!activeDrag) return;
      event.preventDefault();
      if (event.dataTransfer) event.dataTransfer.dropEffect = "move";
    },
    true,
  );

  // Capture-phase dragover: handle cell drags (same or cross-table) and cross-table row/col drags.
  addEventListener(
    "dragover",
    (event) => {
      if (!activeDrag) return;
      const element = elementUnderPointer(event);

      if (activeDrag.kind === "cell") {
        event.preventDefault();
        event.stopImmediatePropagation();
        if (event.dataTransfer) event.dataTransfer.dropEffect = "move";
        const cell = cellUnderPointer(event, element);
        if (cell && cell !== activeDrag.srcCellEl) {
          cellTarget = cell;
          // Highlight with the external overlay so we never mutate ProseMirror's DOM.
          const base = (indicator.offsetParent as HTMLElement | null)?.getBoundingClientRect() ?? { left: 0, top: 0 };
          const r = cell.getBoundingClientRect();
          indicator.dataset.axis = "cell";
          indicator.style.left = `${Math.round(r.left - base.left)}px`;
          indicator.style.top = `${Math.round(r.top - base.top)}px`;
          indicator.style.width = `${Math.round(r.width)}px`;
          indicator.style.height = `${Math.round(r.height)}px`;
          indicator.dataset.show = "true";
        } else {
          clearDropFeedback();
        }
        return;
      }

      // Row or column drag: check if hovering a *different* table.
      const dstTableEl = element?.closest(".milkdown-table-block") ?? null;
      if (!dstTableEl || dstTableEl === activeDrag.srcTableEl) {
        clearDropFeedback();
        return;
      }
      event.preventDefault();
      // Keep the source table's own dragover handler from drawing a stale indicator on Table A.
      event.stopImmediatePropagation();
      const srcPreview = activeDrag.srcTableEl.querySelector<HTMLElement>(".drag-preview");
      if (srcPreview) srcPreview.style.visibility = "hidden";
      for (const role of ["x-line-drag-handle", "y-line-drag-handle"]) {
        const line = activeDrag.srcTableEl.querySelector<HTMLElement>(`[data-role="${role}"]`);
        if (line) line.dataset.show = "false";
      }
      if (event.dataTransfer) event.dataTransfer.dropEffect = "move";
      const base = (indicator.offsetParent as HTMLElement | null)?.getBoundingClientRect() ?? { left: 0, top: 0 };

      if (activeDrag.kind === "row") {
        const pt = rowInsertionPoint(dstTableEl, event.clientY);
        if (!pt) return clearDropFeedback();
        crossTarget = { tableEl: dstTableEl, insertIndex: pt.index };
        indicator.dataset.axis = "row";
        indicator.style.left = `${Math.round(pt.left - base.left)}px`;
        indicator.style.top = `${Math.round(pt.y - base.top - 1)}px`;
        indicator.style.width = `${Math.round(pt.width)}px`;
        indicator.style.height = "3px";
        indicator.dataset.show = "true";
      } else {
        const pt = colInsertionPoint(dstTableEl, event.clientX);
        if (!pt) return clearDropFeedback();
        crossTarget = { tableEl: dstTableEl, insertIndex: pt.index };
        indicator.dataset.axis = "col";
        indicator.style.left = `${Math.round(pt.x - base.left - 1)}px`;
        indicator.style.top = `${Math.round(pt.top - base.top)}px`;
        indicator.style.width = "3px";
        indicator.style.height = `${Math.round(pt.height)}px`;
        indicator.dataset.show = "true";
      }
    },
    true,
  );

  // Capture-phase drop: execute cell moves/swaps and cross-table row/col moves.
  addEventListener(
    "drop",
    (event) => {
      const isTableDrag = !!activeDrag || !!event.dataTransfer?.types.includes(TABLE_DRAG_TYPE);
      if (!isTableDrag) return;
      event.preventDefault();

      const drag = activeDrag;
      if (!drag) return;

      const element = elementUnderPointer(event);

      if (drag.kind === "cell") {
        event.stopImmediatePropagation();
        const target = cellUnderPointer(event, element) ?? (cellTarget?.isConnected ? cellTarget : null);
        clearDropFeedback();
        activeDrag = null;
        if (target && target !== drag.srcCellEl) {
          const dst = cellCoords(target);
          const dstTablePos = dst ? tablePosFromDom(view, dst.tableBlock) : null;
          if (dst && dstTablePos !== null) {
            transferCell(view, drag.srcTablePos, drag.srcRow, drag.srcCol, dstTablePos, dst.row, dst.col);
          }
        }
        return;
      }

      const dstTableEl = crossTarget?.tableEl ?? element?.closest(".milkdown-table-block") ?? null;
      if (dstTableEl && dstTableEl !== drag.srcTableEl) {
        // Intercept before Crepe's window drop handler runs a same-table move on the source table.
        event.stopImmediatePropagation();
        const dstTablePos = tablePosFromDom(view, dstTableEl);
        const insertIndex =
          crossTarget?.tableEl === dstTableEl
            ? crossTarget.insertIndex
            : drag.kind === "row"
              ? (rowInsertionPoint(dstTableEl, event.clientY)?.index ?? 1)
              : (colInsertionPoint(dstTableEl, event.clientX)?.index ?? 0);
        const srcTableEl = drag.srcTableEl;
        hideSourcePreview(srcTableEl);
        requestAnimationFrame(() => hideSourcePreview(srcTableEl));
        clearDropFeedback();
        activeDrag = null;
        if (dstTablePos !== null) {
          if (drag.kind === "row") {
            moveRowAcrossTables(view, drag.srcTablePos, drag.srcRow, dstTablePos, insertIndex);
          } else {
            moveColAcrossTables(view, drag.srcTablePos, drag.srcCol, dstTablePos, insertIndex);
          }
        }
        return;
      }

      // Same-table row/column drop: clear our cross-table state and let Crepe handle it.
      clearDropFeedback();
      activeDrag = null;
    },
    true,
  );

  addEventListener(
    "dragend",
    () => {
      const ended = activeDrag;
      if (!ended) return;
      // Defer clearing activeDrag briefly to guard against platforms firing dragend before drop.
      setTimeout(() => {
        if (activeDrag !== ended) return;
        hideSourcePreview(ended.srcTableEl);
        clearDropFeedback();
        activeDrag = null;
      }, 50);
    },
    true,
  );
}
