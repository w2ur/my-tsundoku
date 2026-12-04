"use client";

import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import Image from "next/image";
import { motion } from "motion/react";
import type { Book } from "@/lib/types";
import type { Basis } from "@/lib/reading-order/types";
import type { TranslationKeys } from "@/lib/i18n";
import {
  ReadingOrderError,
  currentUserId,
  getLast,
  giveConsent,
  hasConsent,
  requestReadingOrder,
  setLast,
  type ReadingOrderErrorKind,
  type StoredReadingOrder,
} from "@/lib/reading-order/client";
import { useTranslation } from "@/lib/preferences";
import GeneratedCover from "@/components/GeneratedCover";

interface ReadingOrderDialogProps {
  /** The books the request may carry: the unread pile, the library and the books to part with. */
  books: Book[];
  onClose: () => void;
}

// `autre` has no label on purpose: it would tell the reader nothing.
const BASIS_KEY: Record<Exclude<Basis, "autre">, TranslationKeys> = {
  cycle: "readingOrder_basis_cycle",
  prerequis: "readingOrder_basis_prerequis",
  dialogue: "readingOrder_basis_dialogue",
  respiration: "readingOrder_basis_respiration",
  suite_lecture_en_cours: "readingOrder_basis_suite_lecture_en_cours",
};

const ERROR_KEY: Record<ReadingOrderErrorKind, TranslationKeys> = {
  pile_too_small: "readingOrder_error_pile_too_small",
  offline: "readingOrder_error_offline",
  failed: "readingOrder_error_failed",
  quota_user: "readingOrder_error_quota_user",
  quota_global: "readingOrder_error_quota_global",
};

/** Both quota errors mean "not today": asking again would be refused. */
const NO_RETRY: ReadonlySet<ReadingOrderErrorKind> = new Set(["pile_too_small", "quota_user", "quota_global"]);

function remainingKey(n: number): TranslationKeys {
  if (n <= 0) return "readingOrder_remaining_none";
  return n === 1 ? "readingOrder_remaining_one" : "readingOrder_remaining_other";
}

// aria-disabled buttons stay in the list: they are still focusable, and the trap must know them.
const FOCUSABLE = 'button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])';

type Status =
  | { kind: "idle" }
  | { kind: "loading" }
  | { kind: "error"; error: ReadingOrderErrorKind; remaining?: number };

function SmallCover({ book }: { book: Book }) {
  return (
    <div className="relative w-10 h-14 flex-shrink-0 rounded-md overflow-hidden bg-cream">
      {book.coverUrl ? (
        <Image src={book.coverUrl} alt="" fill className="object-cover" sizes="40px" unoptimized />
      ) : (
        <GeneratedCover title={book.title} author={book.author} width={40} height={56} />
      )}
    </div>
  );
}

export default function ReadingOrderDialog({ books, onClose }: ReadingOrderDialogProps) {
  const { t, locale } = useTranslation();
  const titleId = useId();
  const panelRef = useRef<HTMLDivElement>(null);
  const controllerRef = useRef<AbortController | null>(null);
  const closedRef = useRef(false);
  // Counts accept presses and cancels: an accept that finds the number changed was cancelled meanwhile.
  const consentRunRef = useRef(0);
  const onCloseRef = useRef(onClose);
  useEffect(() => {
    onCloseRef.current = onClose;
  }, [onClose]);

  // undefined while the stored answer is being read, null when there is none.
  const [last, setLastState] = useState<StoredReadingOrder | null | undefined>(undefined);
  const [status, setStatus] = useState<Status>({ kind: "idle" });
  // Requests left today, for the answer received in this session only: a reopened answer shows none.
  const [remaining, setRemaining] = useState<number | null>(null);
  // The send notice as a step: shown before the first call for this account on this device.
  const [consenting, setConsenting] = useState(false);

  // The books are resolved at render time, so a title edited or a book moved since the
  // answer was stored shows as it is now, and a book that left the pile disappears.
  const pile = useMemo(() => new Map(books.filter((b) => b.stage === "tsundoku").map((b) => [b.id, b])), [books]);
  // A book the reader has started is no longer "read next": it is left out of the order and the threads.
  const unread = useMemo(() => new Map([...pile].filter(([, b]) => !b.isReading)), [pile]);

  useEffect(() => {
    let live = true;
    getLast().then((stored) => {
      if (live) setLastState(stored);
    });
    return () => {
      live = false;
    };
  }, []);

  // Modal behaviour: focus in, focus back, Escape, Tab kept inside, page behind frozen.
  useEffect(() => {
    closedRef.current = false; // strict mode runs the cleanup once before the real mount
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const panel = panelRef.current;
    panel?.focus();
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";

    function onKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") {
        event.preventDefault();
        onCloseRef.current();
        return;
      }
      if (event.key !== "Tab" || !panel) return;
      const items = Array.from(panel.querySelectorAll<HTMLElement>(FOCUSABLE));
      const first = items[0];
      const lastItem = items[items.length - 1];
      const active = document.activeElement;
      if (!panel.contains(active) || active === panel) {
        event.preventDefault();
        (event.shiftKey ? lastItem : first)?.focus();
      } else if (event.shiftKey && active === first) {
        event.preventDefault();
        lastItem?.focus();
      } else if (!event.shiftKey && active === lastItem) {
        event.preventDefault();
        first?.focus();
      }
    }
    document.addEventListener("keydown", onKeyDown);

    return () => {
      document.removeEventListener("keydown", onKeyDown);
      document.body.style.overflow = previousOverflow;
      closedRef.current = true;
      controllerRef.current?.abort();
      opener?.focus();
    };
  }, []);

  // `consented`: the reader just accepted, so the stored row is not consulted (it may not be writable).
  const ask = useCallback(async (consented = false) => {
    if (controllerRef.current) return; // one request at a time, whatever the taps
    const controller = new AbortController();
    controllerRef.current = controller;
    setStatus({ kind: "loading" });
    try {
      const userId = await currentUserId();
      if (controller.signal.aborted) return;
      if (!userId) throw new ReadingOrderError("failed");
      if (!consented && !(await hasConsent(userId))) {
        if (controller.signal.aborted) return;
        setStatus({ kind: "idle" });
        setConsenting(true);
        return; // nothing is sent until the reader accepts
      }
      const { remaining: left, ...answer } = await requestReadingOrder(books, controller.signal);
      if (controller.signal.aborted) return;
      const stored = { at: Date.now(), ...answer };
      await setLast(stored).catch(() => undefined); // a full disk must not hide the answer
      if (controller.signal.aborted) return; // closed meanwhile: the answer is stored, the state is gone
      setLastState(stored);
      setRemaining(left);
      setStatus({ kind: "idle" });
    } catch (error) {
      if (controller.signal.aborted) return;
      // The count only changes when the error carries one: an offline error says nothing about the quota.
      if (error instanceof ReadingOrderError) {
        if (error.remaining !== undefined) setRemaining(error.remaining);
        else if (error.kind === "quota_user" || error.kind === "quota_global") setRemaining(0);
      }
      setStatus(
        error instanceof ReadingOrderError
          ? { kind: "error", error: error.kind, remaining: error.remaining }
          : { kind: "error", error: "failed" },
      );
    } finally {
      if (controllerRef.current === controller) controllerRef.current = null;
    }
  }, [books]);

  const accept = useCallback(async () => {
    const run = ++consentRunRef.current;
    const cancelled = () => closedRef.current || consentRunRef.current !== run;
    try {
      const userId = await currentUserId();
      if (cancelled()) return;
      if (!userId) throw new ReadingOrderError("failed");
      try {
        await giveConsent(userId);
      } catch {
        // Not stored (private mode, full disk): this request goes ahead and the step comes back next time.
      }
      if (cancelled()) return; // closed or cancelled while the choice was being stored: nothing is sent
      setConsenting(false);
      void ask(true);
    } catch {
      if (cancelled()) return;
      setConsenting(false);
      setStatus({ kind: "error", error: "failed" });
    }
  }, [ask]);

  const cancelConsent = useCallback(() => {
    consentRunRef.current++;
    setConsenting(false);
  }, []);

  const loading = status.kind === "loading";
  const hasAnswered = Boolean(last) || status.kind === "error";
  // The latest known count of this dialog session: from the answer just received, or from a failed 502.
  const noneLeft = (status.kind === "error" && status.remaining !== undefined ? status.remaining : remaining) === 0;
  const canRetry = (status.kind !== "error" || !NO_RETRY.has(status.error)) && !noneLeft;

  const next = (last?.result.next ?? []).flatMap((item) => {
    const book = unread.get(item.bookId);
    return book ? [{ book, item }] : [];
  });
  const threads = (last?.result.threads ?? []).flatMap((thread) => {
    const members = thread.bookIds.flatMap((id) => unread.get(id) ?? []);
    return members.length >= 2 ? [{ thread, members }] : [];
  });
  const unknown = (last?.result.unknown ?? []).flatMap((id) => pile.get(id) ?? []);

  const date = last
    ? new Intl.DateTimeFormat(locale, { dateStyle: "long" }).format(new Date(last.at))
    : "";

  const remainingLine = (n: number) => t(remainingKey(n)).replace("{n}", String(n));

  const askLabel = hasAnswered ? t("readingOrder_askAgain") : t("readingOrder_ask");
  const askStyle = hasAnswered
    ? "border border-border-strong text-ink hover:bg-cream"
    : "bg-forest text-paper hover:opacity-90";

  return createPortal(
    <motion.div
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      transition={{ duration: 0.2, ease: "easeOut" }}
      className="fixed inset-0 z-50 flex items-end sm:items-center justify-center p-0 sm:p-4 bg-ink/30"
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <motion.div
        ref={panelRef}
        initial={{ opacity: 0, y: 16 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ type: "spring", stiffness: 300, damping: 30 }}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        className="flex flex-col w-full max-w-xl max-h-[90dvh] bg-surface border border-border-subtle rounded-t-2xl sm:rounded-2xl shadow-xl outline-none"
      >
        <div className="flex items-start justify-between gap-4 p-5 pb-3">
          <h2 id={titleId} className="font-serif text-xl text-forest">
            {t("readingOrder_title")}
          </h2>
          <button
            type="button"
            onClick={onClose}
            aria-label={t("readingOrder_close")}
            className="-m-2 p-2 min-h-11 min-w-11 sm:min-h-0 sm:min-w-0 inline-flex items-center justify-center rounded-lg text-muted hover:text-ink hover:bg-cream transition-colors"
          >
            <svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M18 6 6 18" />
              <path d="m6 6 12 12" />
            </svg>
          </button>
        </div>

        <div className="flex-1 overflow-y-auto px-5 pb-5 space-y-4">
          {last === undefined ? null : (
            <>
              {last ? (
                <p className="text-xs text-subtle">{t("readingOrder_proposedOn").replace("{date}", date)}</p>
              ) : (
                <p className="text-sm text-muted">{t("readingOrder_lede")}</p>
              )}
              {(!last || consenting) && <p className="text-xs text-subtle">{t("readingOrder_sendNotice")}</p>}

              <div aria-live="polite" className="text-sm text-muted">
                {loading && <p>{t("readingOrder_loading")}</p>}
                {status.kind === "error" && (
                  <p className="text-danger">
                    {status.error === "failed" && status.remaining === 0
                      ? t("readingOrder_error_failed_noneLeft")
                      : t(ERROR_KEY[status.error])}
                    {status.remaining !== undefined && status.remaining > 0 && ` ${remainingLine(status.remaining)}`}
                  </p>
                )}
              </div>

              {consenting && (
                <div className="flex flex-wrap gap-2">
                  <button
                    type="button"
                    onClick={() => void accept()}
                    className="min-h-11 sm:min-h-0 px-4 py-2 rounded-lg text-sm font-medium transition-colors bg-forest text-paper hover:opacity-90"
                  >
                    {t("readingOrder_consentAccept")}
                  </button>
                  <button
                    type="button"
                    onClick={cancelConsent}
                    className="min-h-11 sm:min-h-0 px-4 py-2 rounded-lg text-sm font-medium transition-colors border border-border-strong text-ink hover:bg-cream"
                  >
                    {t("readingOrder_consentCancel")}
                  </button>
                </div>
              )}

              {canRetry && !consenting && (
                <button
                  type="button"
                  aria-disabled={loading}
                  onClick={() => {
                    if (!loading) void ask();
                  }}
                  className={`min-h-11 sm:min-h-0 px-4 py-2 rounded-lg text-sm font-medium transition-colors aria-disabled:opacity-60 aria-disabled:cursor-default ${askStyle}`}
                >
                  {askLabel}
                </button>
              )}

              {last && (
                <>
                  {remaining !== null && !(status.kind === "error" && (status.error === "quota_user" || status.error === "quota_global")) && <p className="text-xs text-subtle">{remainingLine(remaining)}</p>}
                  {last.truncated && <p className="text-sm text-muted">{t("readingOrder_truncated")}</p>}

                  {next.length === 0 && threads.length === 0 ? (
                    <p className="text-sm text-muted">{t("readingOrder_emptyResult")}</p>
                  ) : (
                  <ol role="list" className="space-y-2 list-none p-0">
                    {next.map(({ book, item }, index) => (
                      <li
                        key={book.id}
                        className="grid grid-cols-[20px_40px_1fr] gap-3 items-start p-3 rounded-xl bg-surface border border-border-subtle"
                      >
                        <span aria-hidden="true" className="text-sm text-subtle text-right tabular-nums pt-0.5">
                          {index + 1}
                        </span>
                        <SmallCover book={book} />
                        <div className="min-w-0">
                          <p className="font-serif text-sm font-semibold text-ink leading-tight">{book.title}</p>
                          <p className="text-xs text-subtle mt-0.5">{book.author}</p>
                          <p className="text-sm text-muted mt-1">{item.reason}</p>
                          {item.basis !== "autre" && (
                            <p className="text-xs text-subtle mt-1">{t(BASIS_KEY[item.basis])}</p>
                          )}
                        </div>
                      </li>
                    ))}
                  </ol>
                  )}

                  {threads.length > 0 && (
                    <section aria-labelledby={`${titleId}-threads`} className="space-y-2">
                      <h3 id={`${titleId}-threads`} className="text-xs font-semibold tracking-widest uppercase text-muted">
                        {t("readingOrder_threads")}
                      </h3>
                      {threads.map(({ thread, members }, index) => (
                        <div key={`${index}-${thread.title}`} className="text-sm text-muted">
                          <p className="font-medium text-ink">{thread.title}</p>
                          <p className="text-xs text-subtle">{members.map((b) => b.title).join(" → ")}</p>
                          <p>{thread.why}</p>
                        </div>
                      ))}
                    </section>
                  )}

                  {unknown.length > 0 && (
                    <section aria-labelledby={`${titleId}-unknown`} className="space-y-1">
                      <h3 id={`${titleId}-unknown`} className="text-xs font-semibold tracking-widest uppercase text-muted">
                        {t("readingOrder_unknown")}
                      </h3>
                      <p className="text-sm text-muted">
                        {unknown.map((b) => b.title).join(" · ")}. {t("readingOrder_unknownNote")}
                      </p>
                    </section>
                  )}

                  <p className="text-xs text-subtle">{t("readingOrder_aiNotice")}</p>
                </>
              )}
            </>
          )}
        </div>
      </motion.div>
    </motion.div>,
    document.body
  );
}
