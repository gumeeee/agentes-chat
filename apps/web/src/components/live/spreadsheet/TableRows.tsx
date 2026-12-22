import { loadLiveState } from "@agenteschat/client";
import { KIND_ICON } from "@agenteschat/client/lib/artifacts";
import { SheetEngine, spreadsheetToData } from "@agenteschat/live";
import type { WorkbookData } from "@agenteschat/live/spreadsheet";
import { Button, Icon } from "@agenteschat/ui";
import { useQuery } from "@tanstack/react-query";
import { lazy, Suspense, useId, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import * as Y from "yjs";
import { useApi } from "@/api/context";
import { ErrorState, LoadingPage } from "@/components/Loading";
import { useOrg } from "@/components/org-context";

// The grid loads on the first tap, never with the conversation.
const Workbook = lazy(async () => ({
  default: (await import("./WorkbookView")).WorkbookView,
}));

/** A saved version's cells as a workbook to draw read-only. */
function workbookOf(state: Uint8Array): WorkbookData {
  const doc = new Y.Doc();
  Y.applyUpdate(doc, state);
  const engine = new SheetEngine(doc);
  try {
    return spreadsheetToData(doc, engine);
  } finally {
    engine.destroy();
    doc.destroy();
  }
}

/**
 * A table an agent saved from a server, under its card (ADR 0901 §8): "Ver as N linhas aqui" opens every row in the
 * conversation, read-only, from the version the message named. Nothing is read before the tap; closed and opened
 * again it draws what it read. A deleted file or one out of reach says why, with no row.
 */
export function TableRows({
  fileId,
  version,
  rows,
  title,
}: {
  fileId: string;
  version: number;
  rows: number;
  title: string;
}) {
  const { t, i18n } = useTranslation();
  const { org } = useOrg();
  const api = useApi();
  const [open, setOpen] = useState(false);
  const boxId = useId();
  // The same read as a version opened on its page: a version never changes.
  const query = useQuery({
    queryKey: ["org", org.id, "live", "version-state", fileId, version],
    queryFn: () => loadLiveState(api.live, org.id, fileId, version),
    enabled: open,
    staleTime: Number.POSITIVE_INFINITY,
    gcTime: 60_000,
  });
  const loaded = query.data;
  const workbook = useMemo(() => (loaded ? workbookOf(loaded.state) : null), [loaded]);
  return (
    <div className="table-rows">
      <Button size="sm" aria-expanded={open} aria-controls={boxId} onClick={() => setOpen((was) => !was)}>
        <Icon name={KIND_ICON.spreadsheet} />
        {open
          ? t("artifacts.hideRows")
          : t("artifacts.showRows", { count: rows, n: new Intl.NumberFormat(i18n.language).format(rows) })}
      </Button>
      {/* The wait shows in the box, not on the button: a loading button is disabled and drops the keyboard's focus. */}
      {open && (
        <section
          id={boxId}
          className="table-rows__box"
          aria-label={t("artifacts.rowsOf", { title })}
          aria-busy={(query.isFetching && !workbook) || undefined}
        >
          {query.isError ? (
            <ErrorState error={query.error} onRetry={() => void query.refetch()} />
          ) : workbook ? (
            <Suspense fallback={<LoadingPage rows={3} />}>
              <Workbook workbook={workbook} locale={i18n.language} className="table-rows__sheet" />
            </Suspense>
          ) : (
            <LoadingPage rows={3} />
          )}
        </section>
      )}
    </div>
  );
}
