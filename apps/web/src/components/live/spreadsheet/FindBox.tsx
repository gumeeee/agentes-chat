import { Button, SearchField } from "@agenteschat/ui";
import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import type { CellPos } from "./model";
import type { GridSource } from "./source";

/** The cells whose shown text holds `text`, row by row, whatever the case. */
function findCells(source: GridSource, text: string): CellPos[] {
  const wanted = text.trim().toLowerCase();
  const used = wanted ? source.used() : null;
  const found: CellPos[] = [];
  if (!used) return found;
  for (let r = 0; r <= used.r; r++) {
    for (let c = 0; c <= used.c; c++) {
      if (source.cell(r, c)?.text.toLowerCase().includes(wanted)) found.push({ r, c });
    }
  }
  return found;
}

/**
 * Finds text in the sheet shown, at the formula bar's end. The browser's own find can't: the grid is a canvas. Typing
 * goes to the first cell that holds it, Enter or the arrow to the next, and after the last comes the first again.
 */
export function FindBox({
  source,
  onGo,
  onLeave,
}: {
  source: GridSource;
  /** Selects the cell and brings it into view. */
  onGo(at: CellPos): void;
  /** Back to the grid (Esc). */
  onLeave(): void;
}) {
  const { t } = useTranslation();
  const [text, setText] = useState("");
  const [index, setIndex] = useState(0);
  const found = useMemo(() => findCells(source, text), [source, text]);
  // The sheet can change under the search: the place stays inside what is found now.
  const at = Math.min(index, Math.max(0, found.length - 1));
  const search = (next: string) => {
    setText(next);
    setIndex(0);
    const first = findCells(source, next)[0];
    if (first) onGo(first);
  };
  const goNext = () => {
    const next = found.length ? (at + 1) % found.length : 0;
    const cell = found[next];
    if (!cell) return;
    setIndex(next);
    onGo(cell);
  };
  const words = found.length
    ? t("live.sheet.find.place", { at: at + 1, total: found.length })
    : text.trim()
      ? t("live.sheet.find.none")
      : "";
  return (
    <div className="sheet-find">
      <span className="sheet-find__words" role="status">
        {words}
      </span>
      {found.length > 1 && (
        <Button
          size="sm"
          variant="ghost"
          icon="chevronDown"
          iconOnly
          aria-label={t("live.sheet.find.next")}
          title={t("live.sheet.find.next")}
          onClick={goNext}
        />
      )}
      <SearchField
        size="sm"
        className="sheet-find__field"
        aria-label={t("live.sheet.find.label")}
        placeholder={t("live.sheet.find.placeholder")}
        value={text}
        onChange={(e) => search(e.target.value)}
        onClear={() => search("")}
        clearLabel={t("live.sheet.find.clear")}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing) return;
          if (e.key === "Enter") {
            e.preventDefault();
            goNext();
          } else if (e.key === "Escape") {
            e.preventDefault();
            search("");
            onLeave();
          }
        }}
      />
    </div>
  );
}
