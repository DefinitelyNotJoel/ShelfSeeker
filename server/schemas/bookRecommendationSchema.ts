import { Type, type Schema } from "@google/genai";
import type { BookRecommendationItem } from "../types";

export const BOOK_RECOMMENDATION_RESPONSE_SCHEMA: Schema = {
  type: Type.OBJECT,
  description:
    "Personalized recommendations corresponding 1-to-1 with the supplied book detection inventory batch.",
  properties: {
    recommendations: {
      type: Type.ARRAY,
      description:
        "Recommendation records matching each input detectionId without omitting, merging, or adding items.",
      items: {
        type: Type.OBJECT,
        properties: {
          detectionId: {
            type: Type.STRING,
            description: "Exact detectionId from the input inventory item.",
          },
          genre: {
            type: Type.STRING,
            description: "Concise primary genre label (e.g., 'Science Fiction', 'Literary Fiction', 'History').",
          },
          synopsis: {
            type: Type.STRING,
            description: "Short 1-2 sentence factual summary of what the book is about.",
          },
          recommendationScore: {
            type: Type.INTEGER,
            description: "Integer score from 1 to 10 indicating fit with the user's preferences and reading history.",
          },
          recommendationReason: {
            type: Type.STRING,
            description: "Personalized 1-2 sentence explanation addressed directly to the user ('you').",
          },
          alreadyRead: {
            type: Type.BOOLEAN,
            description: "True if the user has already read this specific book; false otherwise.",
          },
        },
        required: [
          "detectionId",
          "genre",
          "synopsis",
          "recommendationScore",
          "recommendationReason",
          "alreadyRead",
        ],
      },
    },
  },
  required: ["recommendations"],
};

export function validateRecommendationResponse(
  raw: unknown
): BookRecommendationItem[] {
  if (!raw || typeof raw !== "object") {
    throw new Error("Recommendation response must be a JSON object.");
  }

  const obj = raw as Record<string, unknown>;
  if (!Array.isArray(obj.recommendations)) {
    throw new Error("Recommendation response is missing 'recommendations' array.");
  }

  const items: BookRecommendationItem[] = [];
  for (const entry of obj.recommendations) {
    if (!entry || typeof entry !== "object") continue;
    const rec = entry as Record<string, unknown>;

    const detectionId =
      typeof rec.detectionId === "string" ? rec.detectionId.trim() : "";
    if (!detectionId) continue;

    const genre =
      typeof rec.genre === "string" && rec.genre.trim()
        ? rec.genre.trim()
        : "General";
    const synopsis =
      typeof rec.synopsis === "string" && rec.synopsis.trim()
        ? rec.synopsis.trim()
        : "No synopsis available.";
    const recommendationReason =
      typeof rec.recommendationReason === "string" &&
      rec.recommendationReason.trim()
        ? rec.recommendationReason.trim()
        : "Matched against your reading preferences.";

    const rawScore = Number(rec.recommendationScore);
    const recommendationScore = Number.isFinite(rawScore)
      ? Math.max(1, Math.min(10, Math.round(rawScore)))
      : 5;

    const alreadyRead = Boolean(rec.alreadyRead);

    items.push({
      detectionId,
      genre,
      synopsis,
      recommendationScore,
      recommendationReason,
      alreadyRead,
    });
  }

  return items;
}
