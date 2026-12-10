import "server-only";

import { ApiError as GenAiApiError, GoogleGenAI } from "@google/genai";
import type { ApiError } from "@/lib/types";

export const DEFAULT_GEMINI_MODEL = "gemini-3.5-flash-lite";

export const RATE_LIMIT_MESSAGE =
  "The free Gemini quota is used up for now. Wait a minute and try again.";

export class GeminiClientError extends Error {
  readonly apiError: ApiError;

  constructor(apiError: ApiError, options?: ErrorOptions) {
    super(apiError.message, options);
    this.name = "GeminiClientError";
    this.apiError = apiError;
  }
}

export type GenerateJsonParams = {
  pdfBytes: Uint8Array | ArrayBuffer;
  prompt: string;
  schema: Record<string, unknown>;
  systemInstruction?: string;
};

/** Returns the configured Gemini model ID, defaulting to the current Flash-Lite model. */
export function getGeminiModel(): string {
  const configured = process.env.GEMINI_MODEL?.trim();
  if (!configured) {
    return DEFAULT_GEMINI_MODEL;
  }
  return configured.replace(/^models\//i, "").toLowerCase().replace(/\s+/g, "-");
}

function toBase64(bytes: Uint8Array | ArrayBuffer): string {
  if (bytes instanceof ArrayBuffer) {
    return Buffer.from(new Uint8Array(bytes)).toString("base64");
  }
  return Buffer.from(bytes).toString("base64");
}

function isRateLimitError(err: unknown): boolean {
  if (err instanceof GenAiApiError) {
    if (err.status === 429) return true;
    const msg = err.message.toUpperCase();
    return msg.includes("RESOURCE_EXHAUSTED") || msg.includes("429");
  }
  if (err && typeof err === "object") {
    const record = err as { status?: unknown; code?: unknown; message?: unknown };
    if (record.status === 429 || record.code === 429) return true;
    if (typeof record.message === "string") {
      const upper = record.message.toUpperCase();
      if (upper.includes("RESOURCE_EXHAUSTED") || upper.includes("429")) {
        return true;
      }
    }
  }
  return false;
}

/** Maps any error thrown during a Gemini request to the shared ApiError shape. */
export function toGeminiApiError(err: unknown): ApiError {
  if (err instanceof GeminiClientError) {
    return err.apiError;
  }
  if (isRateLimitError(err)) {
    return {
      code: "RATE_LIMITED",
      message: RATE_LIMIT_MESSAGE,
    };
  }
  console.error("[gemini] Unexpected error:", err);
  return {
    code: "AI_FAILED",
    message: "The AI service could not process this paper. Please try again.",
  };
}

/**
 * Sends a PDF as inline `application/pdf` data with a prompt and JSON Schema,
 * returning the parsed JSON response. Inline data supports up to 100 MB per the
 * Gemini API docs, which covers Folio's 10 MB upload limit without the Files API.
 */
export async function generateJson<T = unknown>({
  pdfBytes,
  prompt,
  schema,
  systemInstruction,
}: GenerateJsonParams): Promise<T> {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey) {
    throw new GeminiClientError({
      code: "AI_FAILED",
      message: "Gemini API key is not configured on the server.",
    });
  }

  const ai = new GoogleGenAI({ apiKey });
  const pdfBase64 = toBase64(pdfBytes);

  try {
    const response = await ai.models.generateContent({
      model: getGeminiModel(),
      contents: [
        {
          inlineData: {
            mimeType: "application/pdf",
            data: pdfBase64,
          },
        },
        { text: prompt },
      ],
      config: {
        responseMimeType: "application/json",
        responseJsonSchema: schema,
        ...(systemInstruction ? { systemInstruction } : {}),
      },
    });

    const text = response.text?.trim();
    if (!text) {
      throw new GeminiClientError({
        code: "AI_FAILED",
        message: "The AI returned an empty response.",
      });
    }

    try {
      return JSON.parse(text) as T;
    } catch (parseErr) {
      throw new GeminiClientError(
        {
          code: "AI_FAILED",
          message: "The AI returned invalid JSON.",
        },
        { cause: parseErr }
      );
    }
  } catch (err) {
    if (err instanceof GeminiClientError) {
      throw err;
    }
    throw new GeminiClientError(toGeminiApiError(err), { cause: err });
  }
}
