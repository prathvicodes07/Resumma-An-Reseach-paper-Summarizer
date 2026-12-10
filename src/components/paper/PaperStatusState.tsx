"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import {
  Button,
  Note,
  ProgressLine,
  buttonClassName,
} from "@/components/ui";
import { getPaper, getSummaries } from "@/lib/data/papers";
import type { PaperRow, SummaryRow } from "@/lib/data/types";
import type { ApiError, ApiResult, Depth, PaperSummary } from "@/lib/types";
import { ReadingColumnSkeleton } from "./PaperSkeleton";
import { getDepthOption } from "./depths";
import { describeApiError } from "./errors";
import { formatElapsedTime } from "./format";

const POLL_INTERVAL_MS = 3000;
const SUMMARIZING_STAGES = [
  "Uploading",
  "Summarizing",
  "Checking quotes",
  "Done",
];
const RETRY_STAGES = ["Summarizing", "Checking quotes", "Done"];

function prefersReducedMotion(): boolean {
  if (typeof window === "undefined") return false;
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

function waitMs(ms: number): Promise<void> {
  return new Promise((resolve) => {
    window.setTimeout(resolve, ms);
  });
}

async function parseSummarizeResult(
  response: Response,
): Promise<ApiResult<PaperSummary>> {
  try {
    const json = (await response.json()) as ApiResult<PaperSummary>;
    if (json && typeof json.ok === "boolean") {
      return json;
    }
  } catch {
    // Fall through to structured error.
  }

  return {
    ok: false,
    error: {
      code: response.status === 429 ? "RATE_LIMITED" : "AI_FAILED",
      message:
        response.status === 429
          ? "Too many requests right now."
          : response.status === 504
            ? "The summary request timed out on the server. Please try again."
            : "The summary service returned an unexpected response.",
    },
  };
}

export interface SummarizingStatePanelProps {
  paper: PaperRow;
  onStatusChange: (nextPaper: PaperRow, nextSummaries: SummaryRow[]) => void;
}

/**
 * Displays live progress and a reading-column skeleton while a paper is summarizing,
 * polling Supabase until the summary finishes or fails.
 */
export function SummarizingStatePanel({
  paper,
  onStatusChange,
}: SummarizingStatePanelProps) {
  const [elapsedSeconds, setElapsedSeconds] = useState(0);
  const onStatusChangeRef = useRef(onStatusChange);

  useEffect(() => {
    onStatusChangeRef.current = onStatusChange;
  }, [onStatusChange]);

  useEffect(() => {
    const tickId = window.setInterval(() => {
      setElapsedSeconds((prev) => prev + 1);
    }, 1000);

    let cancelled = false;

    async function checkOnce() {
      const [paperRes, summariesRes] = await Promise.all([
        getPaper(paper.id),
        getSummaries(paper.id),
      ]);
      if (cancelled) return;

      if (paperRes.ok) {
        const nextSummaries = summariesRes.ok ? summariesRes.data : [];
        if (paperRes.data.status !== "summarizing" || nextSummaries.length > 0) {
          onStatusChangeRef.current(paperRes.data, nextSummaries);
        }
      }
    }

    const pollId = window.setInterval(() => {
      void checkOnce();
    }, POLL_INTERVAL_MS);

    return () => {
      cancelled = true;
      window.clearInterval(tickId);
      window.clearInterval(pollId);
    };
  }, [paper.id]);

  return (
    <div className="flex flex-col gap-8">
      <div
        aria-live="polite"
        className="flex max-w-[68ch] flex-col gap-4 rounded-[var(--radius-2)] border border-rule bg-surface p-6"
      >
        <div className="flex items-baseline justify-between gap-4">
          <span className="t-label text-graphite">
            Summarizing manuscript
          </span>
          <span className="t-mono text-ink">
            {formatElapsedTime(elapsedSeconds)}
          </span>
        </div>

        <ProgressLine
          stages={SUMMARIZING_STAGES}
          current={1}
          label="Summary progress"
        />

        <p className="t-ui text-[0.875rem] text-graphite">
          This page updates automatically as soon as verification completes.
        </p>
      </div>

      <ReadingColumnSkeleton />
    </div>
  );
}

export interface FailedStatePanelProps {
  paper: PaperRow;
  depth: Depth;
  onRecovered: (depth: Depth, summary: PaperSummary) => void;
}

/**
 * Calm failed-state panel displaying the stored error message and an inline retry
 * action without requiring the reader to re-upload the PDF.
 */
export function FailedStatePanel({
  paper,
  depth,
  onRecovered,
}: FailedStatePanelProps) {
  const depthOption = getDepthOption(depth);
  const [stageIndex, setStageIndex] = useState<number | null>(null);
  const [elapsedSeconds, setElapsedSeconds] = useState(0);
  const [retryError, setRetryError] = useState<ApiError | null>(null);

  const timerRef = useRef<number | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (timerRef.current !== null) {
        window.clearInterval(timerRef.current);
      }
    };
  }, []);

  const isRetrying = stageIndex !== null;
  const hasPdf = Boolean(paper.file_path);

  function stopTimer() {
    if (timerRef.current !== null) {
      window.clearInterval(timerRef.current);
      timerRef.current = null;
    }
  }

  async function handleRetry() {
    if (!hasPdf || isRetrying) return;

    setRetryError(null);
    setElapsedSeconds(0);
    setStageIndex(0);

    if (timerRef.current !== null) {
      window.clearInterval(timerRef.current);
    }
    timerRef.current = window.setInterval(() => {
      if (mountedRef.current) {
        setElapsedSeconds((prev) => prev + 1);
      }
    }, 1000);

    try {
      let result: ApiResult<PaperSummary>;
      try {
        const response = await fetch("/api/summarize", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ paperId: paper.id, depth }),
        });
        result = await parseSummarizeResult(response);
      } catch {
        result = {
          ok: false,
          error: {
            code: "AI_FAILED",
            message: "Network request failed while reaching the server.",
          },
        };
      }

      if (!mountedRef.current) return;

      if (!result.ok) {
        stopTimer();
        setStageIndex(null);
        setRetryError(result.error);
        return;
      }

      setStageIndex(1);
      const reduced = prefersReducedMotion();
      if (!reduced) {
        await waitMs(240);
        if (!mountedRef.current) return;
      }

      stopTimer();
      setStageIndex(2);
      if (!reduced) {
        await waitMs(150);
        if (!mountedRef.current) return;
      }

      setStageIndex(null);
      onRecovered(depth, result.data);
    } catch {
      if (!mountedRef.current) return;
      stopTimer();
      setStageIndex(null);
      setRetryError({
        code: "AI_FAILED",
        message: "An unexpected error occurred while retrying the summary.",
      });
    }
  }

  const displayedError = retryError
    ? describeApiError(retryError, {
        alreadyUploaded: hasPdf,
        loginNext: `/paper/${paper.id}?depth=${depth}`,
      })
    : {
        title: "Summary failed",
        message:
          paper.error?.trim() ||
          `The ${depthOption.name} summary could not be completed.`,
      };

  return (
    <div className="flex max-w-[68ch] flex-col gap-6">
      <Note variant="error" title={displayedError.title}>
        <p>{displayedError.message}</p>

        <div className="mt-4 flex flex-wrap items-center gap-3">
          {displayedError.actionHref && displayedError.actionLabel ? (
            <Link
              href={displayedError.actionHref}
              className={buttonClassName({ variant: "secondary", size: "sm" })}
            >
              {displayedError.actionLabel}
            </Link>
          ) : hasPdf ? (
            <Button
              variant="primary"
              size="sm"
              arrow
              loading={isRetrying}
              disabled={isRetrying}
              onClick={handleRetry}
            >
              {`Retry ${depthOption.name} summary`}
            </Button>
          ) : (
            <Link
              href="/new"
              className={buttonClassName({ variant: "primary", size: "sm" })}
            >
              <span>Upload a PDF</span>
              <span aria-hidden="true">→</span>
            </Link>
          )}
        </div>
      </Note>

      {isRetrying ? (
        <div
          aria-live="polite"
          className="flex flex-col gap-3 rounded-[var(--radius-2)] border border-rule bg-surface p-5"
        >
          <div className="flex items-baseline justify-between gap-4">
            <span className="t-label text-graphite">Retrying summary</span>
            <span className="t-mono text-ink">
              {formatElapsedTime(elapsedSeconds)}
            </span>
          </div>
          <ProgressLine
            stages={RETRY_STAGES}
            current={stageIndex}
            label="Retry summary progress"
          />
        </div>
      ) : null}
    </div>
  );
}
