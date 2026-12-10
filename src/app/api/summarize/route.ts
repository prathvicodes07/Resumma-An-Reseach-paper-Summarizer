import { z } from "zod";
import {
  GeminiClientError,
  generateJson,
  getGeminiModel,
  toGeminiApiError,
} from "@/lib/ai/gemini";
import { apiFail, apiOk } from "@/lib/ai/http";
import {
  getSummaryPrompt,
  PROMPT_VERSION,
  SUMMARY_SYSTEM_INSTRUCTION,
} from "@/lib/ai/prompts";
import {
  DepthSchema,
  RAW_PAPER_SUMMARY_JSON_SCHEMA,
  RawPaperSummarySchema,
  type RawPaperSummary,
} from "@/lib/ai/schema";
import { extractPdfPages, verifySummary } from "@/lib/ai/verify";
import {
  getPaperWithClient,
  getSummariesWithClient,
  updatePaperStatusWithClient,
} from "@/lib/data/core";
import { MAX_PDF_BYTES, PAPERS_BUCKET, type UpdatePaperStatusPatch } from "@/lib/data/types";
import { createClient } from "@/lib/supabase/server";
import type { ApiError, Depth, PaperSummary } from "@/lib/types";

// Next.js 16 with cacheComponents runs Route Handlers on Node.js by default; `export const runtime` is disallowed.
export const maxDuration = 60;

const SummarizeBodySchema = z.object({
  paperId: z.string().uuid("paperId must be a valid UUID."),
  depth: DepthSchema,
});

async function generateAndParseSummary(
  pdfBytes: Uint8Array,
  depth: Depth
): Promise<RawPaperSummary> {
  const prompt = getSummaryPrompt(depth);

  for (let attempt = 0; attempt < 2; attempt++) {
    let rawJson: unknown;
    try {
      rawJson = await generateJson({
        pdfBytes,
        prompt,
        schema: RAW_PAPER_SUMMARY_JSON_SCHEMA,
        systemInstruction: SUMMARY_SYSTEM_INSTRUCTION,
      });
    } catch (err) {
      if (
        attempt === 0 &&
        err instanceof GeminiClientError &&
        err.apiError.code === "AI_FAILED" &&
        err.apiError.message === "The AI returned invalid JSON."
      ) {
        continue;
      }
      throw err;
    }

    const parsed = RawPaperSummarySchema.safeParse(rawJson);
    if (parsed.success) {
      return parsed.data;
    }

    if (attempt === 1) {
      throw new GeminiClientError({
        code: "AI_FAILED",
        message: "The AI returned a summary that did not match the expected format.",
      });
    }
  }

  throw new GeminiClientError({
    code: "AI_FAILED",
    message: "Summary generation failed.",
  });
}

export async function POST(request: Request) {
  try {
    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return apiFail<PaperSummary>({
        code: "BAD_INPUT",
        message: "Request body must be valid JSON.",
      });
    }

    const input = SummarizeBodySchema.safeParse(body);
    if (!input.success) {
      return apiFail<PaperSummary>({
        code: "BAD_INPUT",
        message: input.error.issues[0]?.message ?? "Invalid paperId or depth.",
      });
    }

    const { paperId, depth } = input.data;
    const supabase = await createClient();

    const {
      data: { user },
      error: authError,
    } = await supabase.auth.getUser();
    if (authError || !user) {
      return apiFail<PaperSummary>({
        code: "UNAUTHORIZED",
        message: "Please sign in to summarize papers.",
      });
    }

    const paperResult = await getPaperWithClient(supabase, paperId);
    if (!paperResult.ok) {
      return apiFail<PaperSummary>(paperResult.error);
    }
    const paper = paperResult.data;

    // Return cached summary for (paperId, depth, PROMPT_VERSION) if it already exists.
    const summariesResult = await getSummariesWithClient(supabase, paperId);
    if (summariesResult.ok) {
      const cached = summariesResult.data.find(
        (row) => row.depth === depth && row.prompt_version === PROMPT_VERSION
      );
      if (cached) {
        return apiOk(cached.content);
      }
    }

    const failAndUpdate = async (error: ApiError) => {
      await updatePaperStatusWithClient(supabase, paperId, "failed", {
        error: error.message,
      });
      return apiFail<PaperSummary>(error);
    };

    if (!paper.file_path) {
      return failAndUpdate({
        code: "NOT_FOUND",
        message: "No PDF file has been uploaded for this paper.",
      });
    }

    if (paper.file_size !== null && paper.file_size > MAX_PDF_BYTES) {
      return failAndUpdate({
        code: "TOO_LARGE",
        message: "PDF files must be 10 MB or smaller.",
      });
    }

    await updatePaperStatusWithClient(supabase, paperId, "summarizing");

    try {
      const { data: blob, error: downloadError } = await supabase.storage
        .from(PAPERS_BUCKET)
        .download(paper.file_path);

      if (downloadError || !blob) {
        return failAndUpdate({
          code: "NOT_FOUND",
          message: "Could not download the PDF from storage.",
        });
      }

      const pdfBytes = new Uint8Array(await blob.arrayBuffer());
      if (pdfBytes.byteLength > MAX_PDF_BYTES) {
        return failAndUpdate({
          code: "TOO_LARGE",
          message: "PDF files must be 10 MB or smaller.",
        });
      }

      const [rawSummary, { pages, totalPages }] = await Promise.all([
        generateAndParseSummary(pdfBytes, depth),
        extractPdfPages(pdfBytes),
      ]);
      const { summary } = verifySummary(rawSummary, pages);

      const model = getGeminiModel();
      const { error: insertError } = await supabase.from("summaries").insert({
        paper_id: paperId,
        user_id: user.id,
        depth,
        content: summary,
        model,
        prompt_version: PROMPT_VERSION,
      });

      if (insertError) {
        return failAndUpdate({
          code: "AI_FAILED",
          message: "Generated the summary, but could not save it to the database.",
        });
      }

      const patch: UpdatePaperStatusPatch = {};
      if (!paper.title && summary.title) {
        patch.title = summary.title;
      }
      if (paper.authors.length === 0 && summary.authors.length > 0) {
        patch.authors = summary.authors;
      }
      if (!paper.year && summary.year) {
        patch.year = summary.year;
      }
      if (paper.page_count === null && totalPages > 0) {
        patch.pageCount = totalPages;
      }

      await updatePaperStatusWithClient(supabase, paperId, "ready", patch);
      return apiOk(summary);
    } catch (err) {
      console.error("[/api/summarize] Processing error:", err);
      const apiError = toGeminiApiError(err);
      return failAndUpdate(apiError);
    }
  } catch (err) {
    console.error("[/api/summarize] Unhandled error:", err);
    return apiFail<PaperSummary>(toGeminiApiError(err));
  }
}
