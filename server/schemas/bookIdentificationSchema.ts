import { Type, type Schema } from "@google/genai";
import type { BoundingBox, IdentificationConfidenceLevel, RawDetectedBookItem } from "../types";

export const BOUNDING_BOX_SCHEMA: Schema = {
  type: Type.OBJECT,
  description:
    "Approximate bounding box of the book spine in normalized [0.0, 1.0] coordinates relative to the supplied image.",
  properties: {
    ymin: {
      type: Type.NUMBER,
      description: "Top edge normalized coordinate between 0.0 and 1.0.",
    },
    xmin: {
      type: Type.NUMBER,
      description: "Left edge normalized coordinate between 0.0 and 1.0.",
    },
    ymax: {
      type: Type.NUMBER,
      description: "Bottom edge normalized coordinate between 0.0 and 1.0.",
    },
    xmax: {
      type: Type.NUMBER,
      description: "Right edge normalized coordinate between 0.0 and 1.0.",
    },
  },
  required: ["ymin", "xmin", "ymax", "xmax"],
};

export const BOOK_IDENTIFICATION_RESPONSE_SCHEMA: Schema = {
  type: Type.OBJECT,
  description: "Complete visual book detection inventory from a bookshelf image.",
  properties: {
    totalShelvesVisible: {
      type: Type.INTEGER,
      description: "Number of distinct shelf rows or horizontal book groupings visible in the image.",
    },
    detections: {
      type: Type.ARRAY,
      description:
        "Every recognizable book visible in the image, ordered systematically shelf-by-shelf from top to bottom and left to right.",
      items: {
        type: Type.OBJECT,
        properties: {
          detectionId: {
            type: Type.STRING,
            description: "Unique identifier for this detection (e.g., 's1-r1-p1').",
          },
          title: {
            type: Type.STRING,
            description: "Identified book title.",
          },
          author: {
            type: Type.STRING,
            description: "Identified author name if legible or reliably attributable; empty string if unreadable.",
          },
          rawSpineText: {
            type: Type.STRING,
            description: "Exact visible lettering transcribed from the spine or cover.",
          },
          confidenceLevel: {
            type: Type.STRING,
            enum: ["confirmed", "uncertain"],
            description: "'confirmed' when title is clearly legible; 'uncertain' when partially obscured or inferred from partial spine text.",
          },
          confidenceScore: {
            type: Type.NUMBER,
            description: "Numeric confidence between 0.0 and 1.0.",
          },
          shelfRow: {
            type: Type.INTEGER,
            description: "1-indexed shelf row counted from top (1 = highest visible row) to bottom.",
          },
          positionInRow: {
            type: Type.INTEGER,
            description: "1-indexed physical position within that shelf row counted from left to right.",
          },
          shelfLocation: {
            type: Type.STRING,
            description: "Clear human-readable physical location on the shelf (e.g., 'Top shelf, 3rd book from the left').",
          },
          orientation: {
            type: Type.STRING,
            enum: ["vertical", "horizontal", "angled"],
            description: "Physical orientation of the book spine.",
          },
          boundingBox: BOUNDING_BOX_SCHEMA,
        },
        required: [
          "detectionId",
          "title",
          "author",
          "rawSpineText",
          "confidenceLevel",
          "confidenceScore",
          "shelfRow",
          "positionInRow",
          "shelfLocation",
        ],
      },
    },
  },
  required: ["detections"],
};

export function normalizeBoundingBox(box: unknown): BoundingBox | undefined {
  if (!box || typeof box !== "object") return undefined;
  const candidate = box as Record<string, unknown>;
  let ymin = Number(candidate.ymin);
  let xmin = Number(candidate.xmin);
  let ymax = Number(candidate.ymax);
  let xmax = Number(candidate.xmax);

  if (
    !Number.isFinite(ymin) ||
    !Number.isFinite(xmin) ||
    !Number.isFinite(ymax) ||
    !Number.isFinite(xmax)
  ) {
    return undefined;
  }

  // Some Gemini vision responses emit 0..1000 scale even when 0..1 is requested; normalize safely.
  if (ymin > 1.05 || xmin > 1.05 || ymax > 1.05 || xmax > 1.05) {
    if (ymin <= 1000 && xmin <= 1000 && ymax <= 1000 && xmax <= 1000) {
      ymin /= 1000;
      xmin /= 1000;
      ymax /= 1000;
      xmax /= 1000;
    } else {
      return undefined;
    }
  }

  const clampedYMin = Math.max(0, Math.min(1, Math.min(ymin, ymax)));
  const clampedYMax = Math.max(0, Math.min(1, Math.max(ymin, ymax)));
  const clampedXMin = Math.max(0, Math.min(1, Math.min(xmin, xmax)));
  const clampedXMax = Math.max(0, Math.min(1, Math.max(xmin, xmax)));

  if (clampedYMax - clampedYMin < 0.002 || clampedXMax - clampedXMin < 0.001) {
    return undefined;
  }

  return {
    ymin: Number(clampedYMin.toFixed(4)),
    xmin: Number(clampedXMin.toFixed(4)),
    ymax: Number(clampedYMax.toFixed(4)),
    xmax: Number(clampedXMax.toFixed(4)),
  };
}

export function validateIdentificationResponse(
  raw: unknown,
  idPrefix = "s1"
): RawDetectedBookItem[] {
  if (!raw || typeof raw !== "object") {
    throw new Error("Identification response must be a JSON object.");
  }

  const obj = raw as Record<string, unknown>;
  if (!Array.isArray(obj.detections)) {
    throw new Error("Identification response is missing 'detections' array.");
  }

  const seenIds = new Set<string>();
  const validated: RawDetectedBookItem[] = [];

  obj.detections.forEach((item, idx) => {
    if (!item || typeof item !== "object") return;
    const rec = item as Record<string, unknown>;

    const title = typeof rec.title === "string" ? rec.title.trim() : "";
    const rawSpineText =
      typeof rec.rawSpineText === "string" ? rec.rawSpineText.trim() : title;

    // Skip completely empty records without title
    if (!title) return;

    const author = typeof rec.author === "string" ? rec.author.trim() : "";
    const shelfRowRaw = Number(rec.shelfRow);
    const shelfRow =
      Number.isFinite(shelfRowRaw) && shelfRowRaw >= 1
        ? Math.round(shelfRowRaw)
        : 1;
    const posRaw = Number(rec.positionInRow);
    const positionInRow =
      Number.isFinite(posRaw) && posRaw >= 1 ? Math.round(posRaw) : idx + 1;

    let detectionId =
      typeof rec.detectionId === "string" && rec.detectionId.trim()
        ? rec.detectionId.trim()
        : `${idPrefix}-r${shelfRow}-p${positionInRow}-${idx + 1}`;
    if (seenIds.has(detectionId)) {
      detectionId = `${detectionId}-${idx + 1}`;
    }
    seenIds.add(detectionId);

    const rawLevel =
      typeof rec.confidenceLevel === "string"
        ? rec.confidenceLevel.toLowerCase().trim()
        : "";
    let confidenceScore = Number(rec.confidenceScore);
    if (!Number.isFinite(confidenceScore)) {
      confidenceScore = rawLevel === "uncertain" ? 0.55 : 0.88;
    }
    confidenceScore = Math.max(0.05, Math.min(1, confidenceScore));

    const confidenceLevel: IdentificationConfidenceLevel =
      rawLevel === "uncertain" || confidenceScore < 0.65
        ? "uncertain"
        : "confirmed";

    const shelfLocation =
      typeof rec.shelfLocation === "string" && rec.shelfLocation.trim()
        ? rec.shelfLocation.trim()
        : `Shelf row ${shelfRow}, position ${positionInRow} from left`;

    const orientationRaw =
      typeof rec.orientation === "string" ? rec.orientation.toLowerCase() : "";
    const orientation: "vertical" | "horizontal" | "angled" =
      orientationRaw === "horizontal" || orientationRaw === "angled"
        ? orientationRaw
        : "vertical";

    validated.push({
      detectionId,
      title,
      author,
      rawSpineText,
      confidenceLevel,
      confidenceScore: Number(confidenceScore.toFixed(3)),
      shelfRow,
      positionInRow,
      shelfLocation,
      orientation,
      boundingBox: normalizeBoundingBox(rec.boundingBox),
    });
  });

  return validated;
}
