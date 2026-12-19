import express from "express";
import path from "path";
import { GoogleGenAI, Type } from "@google/genai";
import dotenv from "dotenv";

dotenv.config();

const app = express();
const PORT = 3000;

// Set body size limit to 50mb to allow high-resolution bookshelf images
app.use(express.json({ limit: "50mb" }));
app.use(express.urlencoded({ limit: "50mb", extended: true }));

let aiClient: GoogleGenAI | null = null;
function getGeminiClient() {
  if (!aiClient) {
    const key = process.env.GEMINI_API_KEY;
    if (!key) {
      throw new Error("GEMINI_API_KEY environment variable is missing. Please set it in Settings > Secrets.");
    }
    aiClient = new GoogleGenAI({
      apiKey: key,
      httpOptions: {
        headers: {
          "User-Agent": "aistudio-build",
        },
      },
    });
  }
  return aiClient;
}

// API Health Check
app.get("/api/health", (req, res) => {
  res.json({ status: "ok", geminiConfigured: !!process.env.GEMINI_API_KEY });
});

// Fetch/Scrape Goodreads Read Books list
app.get("/api/goodreads-books", async (req, res) => {
  try {
    const rawUserId = (req.query.userId as string) || "81796531-joel-sinofsky";
    const url = `https://www.goodreads.com/review/list/${rawUserId}?shelf=read&per_page=100`;
    
    console.log(`Scraping Goodreads books from URL: ${url}`);
    
    const response = await fetch(url, {
      headers: {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/115.0.0.0 Safari/537.36",
        "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,image/webp,*/*;q=0.8",
        "Accept-Language": "en-US,en;q=0.5"
      }
    });

    if (!response.ok) {
      throw new Error(`Goodreads returned status ${response.status}`);
    }

    const html = await response.text();
    const books: string[] = [];

    // Goodreads HTML parses titles inside class="field title" columns
    const titleRegex = /class="field title"[\s\S]*?<a[^>]+title="([^"]+)"/g;
    let match;
    while ((match = titleRegex.exec(html)) !== null) {
      let title = match[1].trim();
      // Clean up title (remove trailing brackets and editions)
      title = title.replace(/\s\([^)]+\)$/, "").trim();
      if (title && !books.includes(title)) {
        books.push(title);
      }
    }

    if (books.length === 0) {
      console.log(`No books parsed for user ${rawUserId}, returning fallback defaults.`);
      const defaults = [
        "Dune", 
        "Neuromancer", 
        "Sapiens", 
        "The Hobbit", 
        "Meditations", 
        "1984", 
        "Zero to One", 
        "Thinking, Fast and Slow"
      ];
      return res.json({ books: defaults, source: "fallback" });
    }

    console.log(`Successfully scraped ${books.length} books for Goodreads user ${rawUserId}`);
    res.json({ books, source: "scraped" });
  } catch (error: any) {
    console.error("Goodreads scraping failed:", error);
    const defaults = [
      "Dune", 
      "Neuromancer", 
      "Sapiens", 
      "The Hobbit", 
      "Meditations", 
      "1984", 
      "Zero to One", 
      "Thinking, Fast and Slow"
    ];
    res.json({ books: defaults, error: error.message, source: "fallback" });
  }
});

// Bookshelf OCR and matching recommendation endpoint
app.post("/api/scan-bookshelf", async (req, res) => {
  try {
    const { image, preferences } = req.body;

    if (!image) {
      return res.status(400).json({ error: "Missing image data" });
    }

    const ai = getGeminiClient();

    // Extract mime type and base64 data from standard Data URL
    const matches = image.match(/^data:([a-zA-Z0-9]+\/[a-zA-Z0-9-.+]+);base64,(.+)$/);
    if (!matches) {
      return res.status(400).json({ error: "Invalid image format. Must be a base64-encoded Data URL." });
    }

    const mimeType = matches[1];
    const base64Data = matches[2];

    const imagePart = {
      inlineData: {
        mimeType,
        data: base64Data,
      },
    };

    const favGenres = preferences?.favoriteGenres?.join(", ") || "None specified";
    const readBooks = preferences?.readBooks?.join(", ") || "None specified";
    const customNotes = preferences?.notes || "None specified";

    const promptText = `
You are an expert bookstore assistant and bibliophile. Analyze the uploaded image of a bookstore bookshelf. 
Detect and identify as many individual books as possible by reading the spine titles and authors.

After detecting the books, cross-reference them with the user's personal reading profile:
- Favorite Genres: ${favGenres}
- Already Read Books (User's Goodreads read shelf): ${readBooks}
- Special Notes / Today's Mood: ${customNotes}

For each identified book, provide:
1. "title": The correct book title.
2. "author": The author's name.
3. "confidence": A float from 0.0 to 1.0 indicating how clearly the book's spine is readable/detected in the picture.
4. "alreadyRead": A boolean. True if this book or author is explicitly mentioned/highly matches the user's Already Read list or read books.
5. "recommendationScore": An integer from 1 to 10 (10 being perfect match, 1 being completely irrelevant) rating how well this book fits the user's favorite genres and special notes, while taking into account that if they have already read it, the score should still reflect how much they liked it but please set "alreadyRead" to true.
6. "recommendationReason": A personalized explanation (1-2 sentences) directed at the user (using "you"). E.g., "Since you enjoy high-concept sci-fi, this space opera will definitely captivate you." or "You have already read this classic, but it remains one of your favorite examples of hard science fiction."
7. "genre": The most suitable single-word or short genre category.
8. "synopsis": A short 1-2 sentence description of what the book is about.
9. "shelfLocation": Describe the exact physical location of the book spine in the image, so the user can easily look for it and spot it on the shelf. Be very specific (e.g., "Top shelf, 2nd book from the left", "Middle shelf, near the far right side", "Bottom row, right of the green book").

Return the result strictly as a JSON object containing a "books" array. Be extremely thorough in detecting all clearly visible books. Do not include books that are completely blurry or cut off beyond recognition.
`;

    const response = await ai.models.generateContent({
      model: "gemini-3.5-flash",
      contents: [imagePart, { text: promptText }],
      config: {
        responseMimeType: "application/json",
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            books: {
              type: Type.ARRAY,
              description: "List of books identified from the bookshelf image with personalized recommendations.",
              items: {
                type: Type.OBJECT,
                properties: {
                  title: { type: Type.STRING },
                  author: { type: Type.STRING },
                  confidence: { type: Type.NUMBER },
                  alreadyRead: { type: Type.BOOLEAN },
                  recommendationScore: { type: Type.INTEGER },
                  recommendationReason: { type: Type.STRING },
                  genre: { type: Type.STRING },
                  synopsis: { type: Type.STRING },
                  shelfLocation: { type: Type.STRING },
                },
                required: [
                  "title",
                  "author",
                  "confidence",
                  "alreadyRead",
                  "recommendationScore",
                  "recommendationReason",
                  "genre",
                  "synopsis",
                  "shelfLocation",
                ],
              },
            },
          },
          required: ["books"],
        },
      },
    });

    const jsonText = response.text;
    if (!jsonText) {
      throw new Error("No response text generated from Gemini API.");
    }

    const data = JSON.parse(jsonText);
    res.json(data);
  } catch (error: any) {
    console.error("Bookshelf scan error:", error);
    res.status(500).json({ error: error.message || "An error occurred during scanning." });
  }
});

// Configure Vite or Static Middleware
async function initializeApp() {
  if (process.env.NODE_ENV !== "production") {
    const { createServer: createViteServer } = await import("vite");
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    // CHANGE THIS: point to the new isolated client directory
    const distPath = path.join(process.cwd(), "dist", "client");
    
    app.use(express.static(distPath));
    app.get("*", (req, res) => {
      res.sendFile(path.join(distPath, "index.html"));
    });
  }

  app.listen(PORT, "0.0.0.0", () => {
    console.log(`Server running on http://0.0.0.0:${PORT}`);
  });
}

initializeApp().catch((err) => {
  console.error("Failed to start server:", err);
});
