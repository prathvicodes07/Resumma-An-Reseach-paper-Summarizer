"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import {
  Button,
  Note,
  ProgressLine,
  buttonClassName,
} from "@/components/ui";
import type { ApiError, ApiResult, Depth, PaperSummary } from "@/lib/types";
import { getDepthOption } from "./depths";
import { describeApiError } from "./errors";
import { formatElapsedTime } from "./format";

export interface MissingDepthPanelProps {
  paperId: string;
  depth: Depth;
  hasPdf: boolean;
  onGenerated: (depth: Depth, summary: PaperSummary) => void;
}

const DEPTH_STAGES = ["Summarizing", "Checking quotes", "Done"];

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

/**
 * Empty state for a reading depth not yet generated on `/paper/[id]`,
 * allowing on-demand generation via `POST /api/summarize` with `ProgressLine`.
 */
export function MissingDepthPanel({
  paperId,
  depth,
  hasPdf,
  onGenerated,
}: MissingDepthPanelProps) {
  const option = getDepthOption(depth);
  const [stageIndex, setStageIndex] = useState<number | null>(null);
  const [elapsedSeconds, setElapsedSeconds] = useState(0);
  const [apiError, setApiError] = useState<ApiError | null>(null);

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

  const isRunning = stageIndex !== null;

  function stopTimer() {
    if (timerRef.current !== null) {
      window.clearInterval(timerRef.current);
      timerRef.current = null;
    }
  }

  async function handleGenerate() {
    if (!hasPdf || isRunning) return;

    setApiError(null);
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
          body: JSON.stringify({ paperId, depth }),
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
        setApiError(result.error);
        return;
      }

      // Advance CHECKING QUOTES only after the API returns.
      setStageIndex(1);
      const reduced = prefersReducedMotion();
      if (!reduced) {
        await waitMs(260);
        if (!mountedRef.current) return;
      }

      stopTimer();
      setStageIndex(2);
      if (!reduced) {
        await waitMs(160);
        if (!mountedRef.current) return;
      }

      setStageIndex(null);
      onGenerated(depth, result.data);
    } catch {
      if (!mountedRef.current) return;
      stopTimer();
      setStageIndex(null);
      setApiError({
        code: "AI_FAILED",
        message: "An unexpected error occurred while generating this summary.",
      });
    }
  }

  const errorDetails = apiError
    ? describeApiError(apiError, {
        alreadyUploaded: true,
        loginNext: `/paper/${paperId}?depth=${depth}`,
      })
    : null;

  return (
    <div className="flex max-w-[68ch] flex-col gap-6 border-t-[length:var(--rule-heavy)] border-t-oxblood bg-surface p-6">
      <div className="flex items-baseline justify-between gap-3">
        <span className="t-mono text-graphite">{option.roman}</span>
        <span className="t-label text-graphite">Not yet written</span>
      </div>

      <div className="flex flex-col gap-2">
        <h2 className="font-serif text-[1.5rem] font-semibold leading-[1.2] text-ink">
          {option.name}
        </h2>
        <p className="t-reading text-graphite">{option.description}</p>
      </div>

      <ul className="divide-y divide-rule border-y border-rule">
        {option.items.map((item) => (
          <li
            key={item}
            className="py-2.5 font-sans text-[0.875rem] leading-[1.45] text-ink"
          >
            {item}
          </li>
        ))}
      </ul>

      {!hasPdf ? (
        <Note variant="info" title="No PDF attached">
          This preview or record does not have an uploaded PDF in storage, so a
          new {option.name} summary cannot be generated from it.
        </Note>
      ) : (
        <div className="flex flex-wrap items-center gap-4">
          <Button
            variant="primary"
            size="md"
            arrow
            loading={isRunning}
            disabled={isRunning}
            onClick={handleGenerate}
          >
            {`Write the ${option.name} summary`}
          </Button>
        </div>
      )}

      {isRunning ? (
        <div
          aria-live="polite"
          className="flex flex-col gap-3 border-t border-rule pt-4"
        >
          <div className="flex items-baseline justify-between gap-4">
            <span className="t-label text-graphite">Writing summary</span>
            <span className="t-mono text-ink">
              {formatElapsedTime(elapsedSeconds)}
            </span>
          </div>
          <ProgressLine
            stages={DEPTH_STAGES}
            current={stageIndex}
            label={`${option.name} summary progress`}
          />
        </div>
      ) : null}

      {errorDetails ? (
        <Note variant="error" title={errorDetails.title}>
          <p>{errorDetails.message}</p>
          {errorDetails.actionHref && errorDetails.actionLabel ? (
            <div className="mt-3">
              <Link
                href={errorDetails.actionHref}
                className={buttonClassName({ variant: "secondary", size: "sm" })}
              >
                {errorDetails.actionLabel}
              </Link>
            </div>
          ) : (
            <div className="mt-3">
              <Button
                variant="secondary"
                size="sm"
                arrow
                onClick={handleGenerate}
              >
                Try again
              </Button>
            </div>
          )}
        </Note>
      ) : null}
    </div>
  );
}
