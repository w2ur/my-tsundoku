"use client";

import { useEffect, useState } from "react";
import type { Book } from "@/lib/types";
import { useAuth } from "@/lib/auth";
import { useTranslation } from "@/lib/preferences";
import { isReadingOrderEnabled, resetReadingOrderEnabled } from "@/lib/reading-order/client";
import ReadingOrderDialog from "./ReadingOrderDialog";

interface ReadingOrderButtonProps {
  /** The unread pile, the library and the books to part with. */
  books: Book[];
  className?: string;
}

/** Secondary entry to the reading-order dialog; renders nothing unless the account is enabled. */
export default function ReadingOrderButton({ books, className = "" }: ReadingOrderButtonProps) {
  const { t } = useTranslation();
  const { user } = useAuth();
  const userId = user?.id ?? null;
  // The id the route said yes to, not a boolean: a sign-out or an account switch needs no reset.
  const [enabledFor, setEnabledFor] = useState<string | null>(null);
  const [open, setOpen] = useState(false);

  useEffect(() => {
    if (!userId) {
      resetReadingOrderEnabled();
      return;
    }
    let live = true;
    isReadingOrderEnabled().then((enabled) => {
      if (live && enabled) setEnabledFor(userId);
    });
    return () => {
      live = false;
    };
  }, [userId]);

  if (!userId || enabledFor !== userId) return null;

  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        className={`min-h-11 sm:min-h-0 px-3 py-1.5 rounded-lg border border-border-strong text-xs font-medium text-ink whitespace-nowrap truncate hover:bg-cream transition-colors ${className}`}
      >
        {t("readingOrder_title")}
      </button>
      {open && <ReadingOrderDialog books={books} onClose={() => setOpen(false)} />}
    </>
  );
}
