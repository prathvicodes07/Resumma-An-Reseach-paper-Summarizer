"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import {
  Button,
  Eyebrow,
  Note,
  ProgressLine,
  Rule,
  buttonClassName,
} from "@/components/ui";
import { createPaper, uploadPaperPdf } from "@/lib/data/papers";
import type { ApiError, ApiResult, Depth, PaperSummary } from "@/lib/types";
import { DepthPicker } from "./DepthPicker";
import { PdfDropZone } from "./PdfDropZone";
import { describeApiError } from "./errors";
import { formatElapsedTime } from "./format";

const PROGRESS_STAGES = [
  "Uploading",
  "Summarizing",
  "Checking quotes",
  "Done",
];

interface UploadRecord {
  file: File;
  paperId: string;
  uploaded: boolean;
}

function prefersReducedMotion(): boolean {
  if (typeof window === "undefined") return false;
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

function waitMs(ms: number): Promise<void> {
  return new Promise((resolve) => {
    window.setTimeout(resolve, ms);
  });
}

async function parseSummarizeResponse(
  response: Response,
): Promise<ApiResult<PaperSummary>> {
  try {
    const json = (await response.json()) as ApiResult<PaperSummary>;
    if (json && typeof json.ok === "boolean") {
      return json;
    }
  } catch {
    // Fall through to structured fallback error.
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
 * Interactive workflow for `/new`: PDF selection, reading depth selection,
 * direct browser-to-Supabase Storage upload, `/api/summarize`, and calm error recovery.
 */
export function NewSummaryClient() {
  const router = useRouter();
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [depth, setDepth] = useState<Depth>("understand");
  const [uploadRecord, setUploadRecord] = useState<UploadRecord | null>(null);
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
  const hasUploadedCurrentFile =
    selectedFile !== null &&
    uploadRecord !== null &&
    uploadRecord.file === selectedFile &&
    uploadRecord.uploaded;

  function startTimer() {
    if (timerRef.current !== null) {
      window.clearInterval(timerRef.current);
    }
    setElapsedSeconds(0);
    timerRef.current = window.setInterval(() => {
      if (mountedRef.current) {
        setElapsedSeconds((prev) => prev + 1);
      }
    }, 1000);
  }

  function stopTimer() {
    if (timerRef.current !== null) {
      window.clearInterval(timerRef.current);
      timerRef.current = null;
    }
  }

  function handleFileSelect(nextFile: File) {
    setSelectedFile(nextFile);
    setApiError(null);
    setStageIndex(null);
    if (uploadRecord && uploadRecord.file !== nextFile) {
      setUploadRecord(null);
    }
  }

  async function handleSubmit() {
    if (!selectedFile || isRunning) return;

    setApiError(null);
    startTimer();

    try {
      let currentRecord =
        uploadRecord && uploadRecord.file === selectedFile
          ? uploadRecord
          : null;

      if (!currentRecord || !currentRecord.uploaded) {
        setStageIndex(0);

        let paperId = currentRecord?.paperId ?? null;
        if (!paperId) {
          const created = await createPaper({ fileSize: selectedFile.size });
          if (!mountedRef.current) return;
          if (!created.ok) {
            stopTimer();
            setStageIndex(null);
            setApiError(created.error);
            return;
          }
          paperId = created.data.id;
          currentRecord = { file: selectedFile, paperId, uploaded: false };
          setUploadRecord(currentRecord);
        }

        const uploaded = await uploadPaperPdf(paperId, selectedFile);
        if (!mountedRef.current) return;
        if (!uploaded.ok) {
          stopTimer();
          setStageIndex(null);
          setApiError(uploaded.error);
          return;
        }

        currentRecord = { file: selectedFile, paperId, uploaded: true };
        setUploadRecord(currentRecord);
      }

      setStageIndex(1);

      let result: ApiResult<PaperSummary>;
      try {
        const response = await fetch("/api/summarize", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            paperId: currentRecord.paperId,
            depth,
          }),
        });
        result = await parseSummarizeResponse(response);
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
        if (result.error.code === "NOT_FOUND") {
          setUploadRecord(null);
        }
        setApiError(result.error);
        return;
      }

      // Advance CHECKING QUOTES only after the API returns verified results.
      setStageIndex(2);
      const reducedMotion = prefersReducedMotion();
      if (!reducedMotion) {
        await waitMs(280);
        if (!mountedRef.current) return;
      }

      stopTimer();
      setStageIndex(3);
      if (!reducedMotion) {
        await waitMs(180);
        if (!mountedRef.current) return;
      }

      router.push(`/paper/${currentRecord.paperId}?depth=${depth}`);
    } catch {
      if (!mountedRef.current) return;
      stopTimer();
      setStageIndex(null);
      setApiError({
        code: "AI_FAILED",
        message: "An unexpected error occurred while starting the summary.",
      });
    }
  }

  const errorDetails = apiError
    ? describeApiError(apiError, {
        alreadyUploaded: hasUploadedCurrentFile,
        loginNext: "/new",
      })
    : null;

  const canRetryWithoutReupload =
    hasUploadedCurrentFile &&
    apiError !== null &&
    apiError.code !== "UNAUTHORIZED" &&
    apiError.code !== "NO_TEXT" &&
    apiError.code !== "TOO_LARGE" &&
    apiError.code !== "NOT_FOUND";

  return (
    <section className="mx-auto max-w-[1200px] px-4 py-10 sm:px-6 lg:px-8">
      <header className="flex flex-col gap-3">
        <Eyebrow index="§" label="NEW SUMMARY" />
        <h1 className="font-display text-[clamp(2.5rem,2.1rem+1.6vw,3.5rem)] leading-[1.06] tracking-[-0.01em] text-ink">
          Bring a paper.
        </h1>
      </header>

      <Rule className="my-8" />

      <div className="max-w-[760px]">
        <PdfDropZone
          file={selectedFile}
          disabled={isRunning}
          onFileSelect={handleFileSelect}
        />
      </div>

      <Rule className="my-10" />

      <DepthPicker value={depth} onChange={setDepth} disabled={isRunning} />

      <div className="mt-8 flex flex-col gap-6">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div className="flex flex-wrap items-center gap-4">
            <Button
              variant="primary"
              size="md"
              arrow
              loading={isRunning}
              disabled={!selectedFile || isRunning}
              onClick={handleSubmit}
            >
              {hasUploadedCurrentFile ? "Retry summary" : "Summarize paper"}
            </Button>

            {hasUploadedCurrentFile && !isRunning ? (
              <span className="t-mono text-graphite">
                PDF saved · retry skips upload
              </span>
            ) : null}
          </div>

          <Link
            href="/library"
            className={buttonClassName({ variant: "quiet", size: "sm" })}
          >
            Back to library
          </Link>
        </div>

        {isRunning ? (
          <div
            aria-live="polite"
            className="flex flex-col gap-4 rounded-[var(--radius-2)] border border-rule bg-surface p-6"
          >
            <div className="flex items-baseline justify-between gap-4">
              <span className="t-label text-graphite">
                Preparing summary
              </span>
              <span
                className="t-mono text-ink"
                aria-label={`Elapsed time ${formatElapsedTime(elapsedSeconds)}`}
              >
                {formatElapsedTime(elapsedSeconds)}
              </span>
            </div>

            <ProgressLine
              stages={PROGRESS_STAGES}
              current={stageIndex}
              label="Summary progress"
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
                  className={buttonClassName({
                    variant: "secondary",
                    size: "sm",
                  })}
                >
                  {errorDetails.actionLabel}
                </Link>
              </div>
            ) : canRetryWithoutReupload ? (
              <div className="mt-3">
                <Button
                  variant="secondary"
                  size="sm"
                  arrow
                  onClick={handleSubmit}
                >
                  Retry without re-uploading
                </Button>
              </div>
            ) : null}
          </Note>
        ) : null}
      </div>
    </section>
  );
}
