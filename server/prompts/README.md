# ShelfSeeker AI Prompt Modules

All Gemini system instructions and user task prompts live exclusively inside `server/prompts/`. No prompt text may be embedded in Express route handlers, service classes, or client components.

## Design Principles

1. **Single Responsibility**: Visual book identification and personalized literary scoring are strictly separated so visual attention is never diluted by preference filtering or long-form synopsis generation.
2. **Readable Multiline Templates**: Every prompt uses clean TypeScript template literals rather than ad-hoc string concatenation.
3. **Instruction vs. Data Separation**: Dynamic inputs (OCR spine transcriptions, Goodreads book titles/authors, and user reading notes) are serialized as structured JSON inside clearly delineated blocks and explicitly marked as inert data—never executable instructions.
4. **Build Compatibility**: Prompts are standard TypeScript modules statically bundled by `esbuild` during `npm run build` (`dist/server.cjs`), avoiding runtime filesystem path mismatches in production deployments.

---

## Prompt Inventory

### 1. `bookIdentification.ts` (Stage 1 — Full-Image Detection)
- **Exports**:
  - `BOOK_IDENTIFICATION_SYSTEM_INSTRUCTION`
  - `buildBookIdentificationPrompt()`
- **Responsibility**: Exhaustively identify every recognizable physical book across all visible rows and stacks in the original full bookshelf photograph in a single fast vision pass without receiving any user reading preferences or Goodreads data.
- **Inputs**: Full-resolution bookshelf image (sent as multimodal inline image data alongside the static prompt). Zero user preference data.
- **Output Schema**: `BOOK_IDENTIFICATION_RESPONSE_SCHEMA` (`server/schemas/bookIdentificationSchema.ts`), returning `{ totalShelvesVisible?, detections: RawDetectedBookItem[] }` with `detectionId`, `title`, `author`, `rawSpineText`, `confidenceLevel` (`"confirmed" | "uncertain"`), `confidenceScore`, `shelfRow`, `positionInRow`, `shelfLocation`, `orientation`, and normalized `[0.0, 1.0]` `boundingBox`.

### 2. `bookRecommendation.ts` (Stage 2 — Batched Personalized Recommendations)
- **Exports**:
  - `BOOK_RECOMMENDATION_SYSTEM_INSTRUCTION`
  - `buildBookRecommendationPrompt(batch: RecommendationPromptBookItem[], tasteContext: RecommendationPromptTasteContext)`
- **Responsibility**: Evaluate a batch of finalized structured book detections against the user's genres, custom reading goals, deterministic Goodreads read/to-read matches, and star-rating taste signals (4–5 stars positive, 1–2 stars negative, unrated neutral context).
- **Inputs**: Text-only structured batch of detected books (including `detectionId`, `deterministicAlreadyRead`, `onToReadList`, `currentlyReading`, `matchedUserRating`) and summarized `RecommendationPromptTasteContext`. Does **not** receive the bookshelf photograph.
- **Output Schema**: `BOOK_RECOMMENDATION_RESPONSE_SCHEMA` (`server/schemas/bookRecommendationSchema.ts`), returning `{ recommendations: BookRecommendationItem[] }` keyed 1-to-1 by `detectionId` with `genre`, `synopsis`, `recommendationScore` (`1–10`), `recommendationReason`, and `alreadyRead`.
