import { Type, type Schema } from "@google/genai";
import {
  BOUNDING_BOX_SCHEMA,
  validateIdentificationResponse,
} from "./bookIdentificationSchema";
import type { RawDetectedBookItem } from "../types";

export const BOOK_VERIFICATION_RESPONSE_SCHEMA: Schema = {
  type: Type.OBJECT,
  description:
    "Regional high-resolution verification detections for a cropped section of a bookshelf image.",
  properties: {
    detections: {
      type: Type.ARRAY,
      description:
        "Every recognizable book visible inside this cropped region, with bounding boxes normalized [0.0, 1.0] relative to THIS cropped region.",
      items: {
        type: Type.OBJECT,
        properties: {
          detectionId: {
            type: Type.STRING,
            description: "Unique regional detection ID.",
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
            description: "Exact visible text transcribed from the spine in this high-resolution crop.",
          },
          confidenceLevel: {
            type: Type.STRING,
            enum: ["confirmed", "uncertain"],
            description: "'confirmed' when clearly readable; 'uncertain' when partially visible or low contrast.",
          },
          confidenceScore: {
            type: Type.NUMBER,
            description: "Numeric confidence between 0.0 and 1.0.",
          },
          shelfRow: {
            type: Type.INTEGER,
            description: "1-indexed shelf row visible inside this crop from top to bottom.",
          },
          positionInRow: {
            type: Type.INTEGER,
            description: "1-indexed position from left to right inside this crop.",
          },
          shelfLocation: {
            type: Type.STRING,
            description: "Physical shelf position description within this section.",
          },
          orientation: {
            type: Type.STRING,
            enum: ["vertical", "horizontal", "angled"],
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
          "boundingBox",
        ],
      },
    },
  },
  required: ["detections"],
};

export function validateVerificationResponse(
  raw: unknown,
  regionId: string
): RawDetectedBookItem[] {
  return validateIdentificationResponse(raw, `s2-${regionId}`);
}
