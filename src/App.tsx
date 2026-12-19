import React, { useState, useEffect, useRef } from "react";
import {
  Book as BookIcon,
  Camera,
  Upload,
  Search,
  Settings,
  Check,
  Trash,
  Sparkles,
  ArrowRight,
  AlertTriangle,
  CheckCircle,
  RefreshCw,
  FileText,
  Star,
  X,
} from "lucide-react";
import { motion, AnimatePresence } from "motion/react";
import {
  Book,
  GoodreadsSyncFeedback,
  ReadingPreferences,
  ScanHistoryItem,
  ScanResponseMeta,
} from "./types";
import {
  parseGoodreadsCsv,
  StructuredReadingBook,
} from "./utils/goodreadsCsv";
import {
  deriveLegacyReadBooksStrings,
  mergeGoodreadsCsvIntoHistory,
  mergeGoodreadsSyncIntoHistory,
  migrateStoredPreferences,
} from "./utils/storageMigration";

export default function App() {
  // --- STATE ---
  const [preferences, setPreferences] = useState<ReadingPreferences>({
    goodreadsUserId: "81796531-joel-sinofsky",
    favoriteGenres: [
      "Sci-Fi",
      "Computer Science",
      "Philosophy",
      "Non-Fiction",
      "History",
    ],
    readBooks: [],
    readingHistory: [],
    notes:
      "I am seeking an engaging book with good characterization and am not picky about the genre. Do not recommend sequels unless that series appears in the goodreads history.",
  });

  const [activeTab, setActiveTab] = useState<"camera" | "upload">("camera");
  const [uploadedImage, setUploadedImage] = useState<string | null>(null);
  const [cameraActive, setCameraActive] = useState<boolean>(false);

  const [isScanning, setIsScanning] = useState<boolean>(false);
  const [scanTerminalLogs, setScanTerminalLogs] = useState<string[]>([]);
  const [scanError, setScanError] = useState<string | null>(null);
  const [currentResult, setCurrentResult] = useState<Book[] | null>(null);
  const [currentScanMeta, setCurrentScanMeta] =
    useState<ScanResponseMeta | null>(null);
  const [searchQuery, setSearchQuery] = useState<string>("");
  const [filterMode, setFilterMode] = useState<"all" | "recommended" | "read">(
    "all"
  );
  const [showPreferencesDrawer, setShowPreferencesDrawer] =
    useState<boolean>(false);
  const [scanHistory, setScanHistory] = useState<ScanHistoryItem[]>([]);

  // Custom inputs for settings drawer
  const [newBookRead, setNewBookRead] = useState<string>("");
  const [newBookAuthor, setNewBookAuthor] = useState<string>("");
  const [newGenre, setNewGenre] = useState<string>("");
  const [notesInput, setNotesInput] = useState<string>(preferences.notes);

  // Goodreads Sync & CSV Import States
  const [isSyncingGoodreads, setIsSyncingGoodreads] = useState<boolean>(false);
  const [goodreadsSyncFeedback, setGoodreadsSyncFeedback] =
    useState<GoodreadsSyncFeedback | null>(null);
  const [csvImportStatus, setCsvImportStatus] = useState<{
    type: "success" | "error";
    message: string;
  } | null>(null);

  // Refs
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const csvFileInputRef = useRef<HTMLInputElement | null>(null);

  // --- PERSISTENCE & MIGRATION ---
  useEffect(() => {
    const savedPrefs = localStorage.getItem("bookshelf_prefs");
    const savedHistory = localStorage.getItem("bookshelf_history");

    if (savedPrefs) {
      try {
        const rawParsed = JSON.parse(savedPrefs);
        const { preferences: migrated, didMigrate } =
          migrateStoredPreferences(rawParsed);
        setPreferences(migrated);
        setNotesInput(migrated.notes);
        if (didMigrate) {
          try {
            localStorage.setItem("bookshelf_prefs", JSON.stringify(migrated));
          } catch (storageErr) {
            console.warn(
              "Unable to persist migrated preferences to localStorage:",
              storageErr
            );
          }
        }
      } catch (e) {
        console.error("Error parsing preferences", e);
      }
    } else {
      // Trigger initial sync for default profile when no saved preferences exist yet
      void syncGoodreadsBooks("81796531-joel-sinofsky");
    }

    if (savedHistory) {
      try {
        const parsed = JSON.parse(savedHistory);
        if (Array.isArray(parsed)) {
          let hadLegacyImages = false;
          const sanitized: ScanHistoryItem[] = parsed.map((item: any) => {
            if (item && "imageUrl" in item) {
              hadLegacyImages = true;
            }
            return {
              id: String(item?.id ?? Date.now()),
              timestamp: Number(item?.timestamp ?? Date.now()),
              books: Array.isArray(item?.books) ? item.books : [],
              notes: typeof item?.notes === "string" ? item.notes : undefined,
            };
          });
          setScanHistory(sanitized);
          if (hadLegacyImages) {
            try {
              localStorage.setItem(
                "bookshelf_history",
                JSON.stringify(sanitized)
              );
            } catch (storageErr) {
              console.warn(
                "Unable to migrate legacy scan history in localStorage:",
                storageErr
              );
            }
          }
        }
      } catch (e) {
        console.error("Error parsing history", e);
      }
    }
  }, []);

  const savePreferences = (updatedPrefs: ReadingPreferences) => {
    const normalizedPrefs: ReadingPreferences = {
      ...updatedPrefs,
      readBooks: deriveLegacyReadBooksStrings(updatedPrefs.readingHistory),
    };
    setPreferences(normalizedPrefs);
    try {
      localStorage.setItem("bookshelf_prefs", JSON.stringify(normalizedPrefs));
    } catch (err) {
      console.warn("Unable to save preferences to localStorage:", err);
    }
  };

  const saveHistory = (updatedHistory: ScanHistoryItem[]) => {
    const sanitized: ScanHistoryItem[] = updatedHistory.map(
      ({ id, timestamp, books, notes }) => ({
        id,
        timestamp,
        books,
        notes,
      })
    );
    setScanHistory(sanitized);

    let listToStore = sanitized;
    while (listToStore.length > 0) {
      try {
        localStorage.setItem("bookshelf_history", JSON.stringify(listToStore));
        return;
      } catch (err) {
        if (listToStore.length <= 1) {
          console.warn("Unable to persist scan history to localStorage:", err);
          return;
        }
        listToStore = listToStore.slice(0, listToStore.length - 1);
      }
    }
    try {
      localStorage.removeItem("bookshelf_history");
    } catch (err) {
      console.warn("Unable to clear scan history in localStorage:", err);
    }
  };

  // --- GOODREADS MULTI-PAGE SYNC (ZERO HARDCODED FALLBACKS) ---
  const syncGoodreadsBooks = async (userIdOrUrl: string) => {
    const trimmed = userIdOrUrl.trim();
    if (!trimmed) {
      setGoodreadsSyncFeedback({
        status: "failed",
        statusLabel: "Failed synchronization",
        booksImported: 0,
        pagesRetrieved: 0,
        message: "Please enter a Goodreads profile ID or URL first.",
      });
      return;
    }

    setIsSyncingGoodreads(true);
    setGoodreadsSyncFeedback(null);

    try {
      const response = await fetch(
        `/api/goodreads-books?userId=${encodeURIComponent(trimmed)}`
      );
      const data = await response.json().catch(() => null);

      if (!data || typeof data.status !== "string") {
        throw new Error("Unexpected response from Goodreads sync endpoint.");
      }

      const feedback: GoodreadsSyncFeedback = {
        status: data.status,
        statusLabel: data.statusLabel || "Failed synchronization",
        booksImported: Number(data.booksImported ?? 0),
        pagesRetrieved: Number(data.pagesRetrieved ?? 0),
        message:
          data.message ||
          (response.ok
            ? "Goodreads synchronization finished."
            : "Goodreads synchronization failed."),
      };

      setGoodreadsSyncFeedback(feedback);

      // Only merge books when sync actually retrieved books ("success" or "partial").
      // Never overwrite existing valid reading history on "failed" or "empty" syncs!
      if (
        (data.status === "success" || data.status === "partial") &&
        Array.isArray(data.books) &&
        data.books.length > 0
      ) {
        setPreferences((prev) => {
          const mergedHistory = mergeGoodreadsSyncIntoHistory({
            existingHistory: prev.readingHistory,
            incomingBooks: data.books as StructuredReadingBook[],
            syncStatus: data.status,
          });
          const updated: ReadingPreferences = {
            ...prev,
            goodreadsUserId: data.normalizedUserId || prev.goodreadsUserId,
            readingHistory: mergedHistory,
            readBooks: deriveLegacyReadBooksStrings(mergedHistory),
          };
          try {
            localStorage.setItem("bookshelf_prefs", JSON.stringify(updated));
          } catch (storageErr) {
            console.warn(
              "Unable to persist Goodreads books to localStorage:",
              storageErr
            );
          }
          return updated;
        });
      } else if (data.normalizedUserId) {
        // Normalize URL input into clean profile ID without overwriting reading history
        setPreferences((prev) => {
          if (prev.goodreadsUserId === data.normalizedUserId) return prev;
          const updated = { ...prev, goodreadsUserId: data.normalizedUserId };
          try {
            localStorage.setItem("bookshelf_prefs", JSON.stringify(updated));
          } catch {
            // ignore storage errors
          }
          return updated;
        });
      }
    } catch (err: any) {
      console.error("Goodreads sync error:", err);
      setGoodreadsSyncFeedback({
        status: "failed",
        statusLabel: "Failed synchronization",
        booksImported: 0,
        pagesRetrieved: 0,
        message:
          err?.message ||
          "Could not synchronize with Goodreads. Existing reading history was preserved.",
      });
    } finally {
      setIsSyncingGoodreads(false);
    }
  };

  // --- LOCAL GOODREADS CSV IMPORT ---
  const handleGoodreadsCsvUpload = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;

    setCsvImportStatus(null);
    const reader = new FileReader();
    reader.onload = () => {
      try {
        const csvText = typeof reader.result === "string" ? reader.result : "";
        const summary = parseGoodreadsCsv(csvText);

        setPreferences((prev) => {
          const mergedHistory = mergeGoodreadsCsvIntoHistory({
            existingHistory: prev.readingHistory,
            csvEntries: summary.entries,
          });
          const updated: ReadingPreferences = {
            ...prev,
            readingHistory: mergedHistory,
            readBooks: deriveLegacyReadBooksStrings(mergedHistory),
          };
          try {
            localStorage.setItem("bookshelf_prefs", JSON.stringify(updated));
          } catch (storageErr) {
            console.warn(
              "Unable to save CSV reading history to localStorage:",
              storageErr
            );
          }
          return updated;
        });

        const parts = [`${summary.readCount} read`];
        if (summary.toReadCount > 0) {
          parts.push(`${summary.toReadCount} to-read`);
        }
        if (summary.currentlyReadingCount > 0) {
          parts.push(`${summary.currentlyReadingCount} currently-reading`);
        }

        setCsvImportStatus({
          type: "success",
          message: `Imported ${summary.entries.length} books from CSV (${parts.join(
            ", "
          )}). Manual books preserved.`,
        });
      } catch (err: any) {
        setCsvImportStatus({
          type: "error",
          message:
            err?.message ||
            "Unable to parse Goodreads CSV file. Please export a standard Goodreads library CSV.",
        });
      } finally {
        if (csvFileInputRef.current) {
          csvFileInputRef.current.value = "";
        }
      }
    };
    reader.onerror = () => {
      setCsvImportStatus({
        type: "error",
        message: "Failed to read the selected CSV file.",
      });
    };
    reader.readAsText(file);
  };

  // --- MANUAL READING HISTORY MANAGEMENT ---
  const handleAddManualReadBook = () => {
    const trimmedTitle = newBookRead.trim();
    const trimmedAuthor = newBookAuthor.trim();
    if (!trimmedTitle) return;

    const alreadyExists = preferences.readingHistory.some(
      (entry) =>
        entry.shelf === "read" &&
        entry.title.toLowerCase() === trimmedTitle.toLowerCase() &&
        (!trimmedAuthor ||
          !entry.author ||
          entry.author.toLowerCase() === trimmedAuthor.toLowerCase())
    );

    if (!alreadyExists) {
      const manualEntry: StructuredReadingBook = {
        title: trimmedTitle,
        author: trimmedAuthor || undefined,
        shelf: "read",
        source: "manual",
      };
      savePreferences({
        ...preferences,
        readingHistory: [manualEntry, ...preferences.readingHistory],
      });
    }

    setNewBookRead("");
    setNewBookAuthor("");
  };

  const handleRemoveReadingEntry = (targetIndexInReadList: number) => {
    const readEntries = preferences.readingHistory.filter(
      (item) => item.shelf === "read"
    );
    const target = readEntries[targetIndexInReadList];
    if (!target) return;

    const updatedHistory = preferences.readingHistory.filter(
      (item) => item !== target
    );
    savePreferences({
      ...preferences,
      readingHistory: updatedHistory,
    });
  };

  // --- CAMERA MANAGEMENT ---
  const startCamera = async () => {
    try {
      setScanError(null);
      setCameraActive(true);
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: "environment" },
      });
      if (videoRef.current) {
        videoRef.current.srcObject = stream;
      }
    } catch (err) {
      console.error("Error accessing camera:", err);
      setScanError(
        "Unable to access camera. Please check camera permissions or switch to the Upload Image tab."
      );
      setCameraActive(false);
    }
  };

  const stopCamera = () => {
    if (videoRef.current && videoRef.current.srcObject) {
      const stream = videoRef.current.srcObject as MediaStream;
      stream.getTracks().forEach((track) => track.stop());
      videoRef.current.srcObject = null;
    }
    setCameraActive(false);
  };

  const capturePhoto = () => {
    if (videoRef.current && canvasRef.current) {
      const video = videoRef.current;
      const canvas = canvasRef.current;
      canvas.width = video.videoWidth || 1280;
      canvas.height = video.videoHeight || 720;
      const ctx = canvas.getContext("2d");
      if (ctx) {
        ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
        // High JPEG quality preserves small spine typography for Stage 1 & Stage 2 OCR
        const dataUrl = canvas.toDataURL("image/jpeg", 0.95);
        setUploadedImage(dataUrl);
        setScanError(null);
        stopCamera();
      }
    }
  };

  // --- FILE UPLOAD ---
  const handleImageUpload = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file) {
      setScanError(null);
      const reader = new FileReader();
      reader.onloadend = () => {
        setUploadedImage(reader.result as string);
      };
      reader.readAsDataURL(file);
    }
  };

  const appendProgressLog = (message: string) => {
    setScanTerminalLogs((prev) => [...prev, message]);
  };

  // --- IMMEDIATE MULTI-STAGE SCAN TRIGGER (ZERO ARTIFICIAL DELAYS) ---
  const handleScan = async () => {
    if (!uploadedImage) {
      setScanError(
        "No image available to scan. Please take a photo with the Live Camera or upload a bookshelf image first."
      );
      return;
    }

    setIsScanning(true);
    setScanTerminalLogs([
      "Submitting full-resolution bookshelf photo to multi-stage scanner...",
    ]);
    setScanError(null);
    setCurrentResult(null);
    setCurrentScanMeta(null);

    try {
      const response = await fetch("/api/scan-bookshelf", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "text/event-stream",
        },
        body: JSON.stringify({
          image: uploadedImage,
          stream: true,
          preferences: {
            goodreadsUserId: preferences.goodreadsUserId,
            favoriteGenres: preferences.favoriteGenres,
            readBooks: preferences.readBooks,
            readingHistory: preferences.readingHistory,
            notes: preferences.notes,
          },
        }),
      });

      if (!response.ok) {
        const errData = await response.json().catch(() => ({}));
        throw new Error(errData.error || "Failed to scan bookshelf.");
      }

      const contentType = response.headers.get("content-type") || "";
      let finalBooks: Book[] | null = null;
      let finalMeta: ScanResponseMeta | null = null;

      if (contentType.includes("text/event-stream") && response.body) {
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";

        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });

          const eventBlocks = buffer.split("\n\n");
          buffer = eventBlocks.pop() || "";

          for (const block of eventBlocks) {
            const lines = block.split("\n");
            for (const line of lines) {
              if (!line.startsWith("data:")) continue;
              const jsonPayload = line.slice(5).trim();
              if (!jsonPayload) continue;

              let event: any;
              try {
                event = JSON.parse(jsonPayload);
              } catch {
                continue;
              }

              if (event.type === "progress" && typeof event.message === "string") {
                appendProgressLog(event.message);
              } else if (event.type === "complete") {
                finalBooks = Array.isArray(event.books) ? event.books : [];
                finalMeta = event.meta || null;
              } else if (event.type === "error") {
                throw new Error(
                  event.error || "An error occurred during bookshelf scanning."
                );
              }
            }
          }
        }
      } else {
        const data = await response.json();
        if (data.error) {
          throw new Error(data.error);
        }
        finalBooks = Array.isArray(data.books) ? data.books : null;
        finalMeta = data.meta || null;
      }

      if (!finalBooks) {
        throw new Error("Invalid response format received from scanning engine.");
      }

      appendProgressLog(
        `✨ Scan finalized: ${finalBooks.length} ${
          finalBooks.length === 1 ? "book" : "books"
        } identified and matched.`
      );

      setCurrentResult(finalBooks);
      setCurrentScanMeta(finalMeta);

      // Persist lightweight scan results without storing image payloads
      const historyItem: ScanHistoryItem = {
        id: Date.now().toString(),
        timestamp: Date.now(),
        books: finalBooks,
        notes: preferences.notes,
      };
      const updatedHistory = [historyItem, ...scanHistory].slice(0, 10);
      saveHistory(updatedHistory);
    } catch (err: any) {
      console.error(err);
      const message =
        err?.message || "An error occurred while scanning. Please try again.";
      appendProgressLog(`❌ SCANNER ERROR: ${message}`);
      setScanError(message);
    } finally {
      setIsScanning(false);
    }
  };

  // --- DERIVED READING COUNTS & FILTERED BOOKS ---
  const completedReadEntries = preferences.readingHistory.filter(
    (entry) => entry.shelf === "read"
  );
  const toReadEntriesCount = preferences.readingHistory.filter(
    (entry) => entry.shelf === "to-read"
  ).length;
  const currentlyReadingCount = preferences.readingHistory.filter(
    (entry) => entry.shelf === "currently-reading"
  ).length;

  const filteredBooks = currentResult
    ? currentResult.filter((b) => {
        const matchesSearch =
          b.title.toLowerCase().includes(searchQuery.toLowerCase()) ||
          b.author.toLowerCase().includes(searchQuery.toLowerCase()) ||
          b.genre.toLowerCase().includes(searchQuery.toLowerCase());

        if (!matchesSearch) return false;

        if (filterMode === "recommended") {
          return (
            !b.alreadyRead &&
            ((b.recommendationAvailable !== false &&
              b.recommendationScore >= 7) ||
              Boolean(b.onToReadList))
          );
        }
        if (filterMode === "read") return b.alreadyRead;
        return true;
      })
    : [];

  const topRecommendedBook = currentResult
    ? [...currentResult]
        .filter(
          (b) =>
            !b.alreadyRead &&
            (b.recommendationAvailable !== false || Boolean(b.onToReadList))
        )
        .sort((a, b) => b.recommendationScore - a.recommendationScore)[0] ??
      null
    : null;

  return (
    <div className="min-h-screen bg-slate-950 text-slate-100 font-sans selection:bg-indigo-500 selection:text-white">
      {/* Offscreen canvas used for live camera photo capture */}
      <canvas ref={canvasRef} className="hidden" />

      {/* HEADER NAVBAR */}
      <header className="border-b border-slate-800 bg-slate-900/80 backdrop-blur-md sticky top-0 z-40 px-6 py-4">
        <div className="max-w-7xl mx-auto flex flex-col md:flex-row items-center justify-between gap-4">
          {/* Logo & Title */}
          <div className="flex items-center gap-3">
            <div className="p-2.5 bg-gradient-to-tr from-indigo-600 to-sky-500 rounded-xl shadow-lg shadow-indigo-500/20">
              <BookIcon className="w-6 h-6 text-white" />
            </div>
            <div>
              <h1 className="text-xl font-bold tracking-tight text-white flex items-center gap-2">
                Bookshelf Scanner{" "}
                <span className="text-xs bg-indigo-500/20 text-indigo-400 px-2 py-0.5 rounded-full font-medium border border-indigo-500/30">
                  Goodreads Matcher
                </span>
              </h1>
              <p className="text-xs text-slate-400">
                Identify bookshelf contents and recommend perfect reads
                customized for you.
              </p>
            </div>
          </div>

          {/* User profile connection badge */}
          <div className="flex items-center gap-3 bg-slate-800/80 border border-slate-700/60 px-4 py-2 rounded-xl">
            <div className="w-8 h-8 rounded-full bg-gradient-to-tr from-emerald-500 to-teal-400 flex items-center justify-center text-xs font-bold text-slate-900 shadow">
              {preferences.goodreadsUserId
                ? preferences.goodreadsUserId.substring(0, 2).toUpperCase()
                : "GR"}
            </div>
            <div className="text-left">
              <div className="text-xs font-semibold text-slate-200 flex items-center gap-1.5">
                <span
                  className={`w-1.5 h-1.5 rounded-full ${
                    completedReadEntries.length > 0
                      ? "bg-emerald-500 animate-pulse"
                      : "bg-amber-400"
                  }`}
                ></span>
                {completedReadEntries.length > 0
                  ? `${completedReadEntries.length} Read Books Loaded`
                  : "Profile Configured"}
              </div>
              <div className="text-[10px] text-slate-400 font-mono truncate max-w-[165px]">
                {preferences.goodreadsUserId || "No Goodreads ID set"}
              </div>
            </div>
            <button
              onClick={() => {
                setNotesInput(preferences.notes);
                setShowPreferencesDrawer(true);
              }}
              className="p-1.5 bg-slate-700/60 hover:bg-slate-700 rounded-lg text-slate-300 hover:text-white transition-all ml-1"
              title="Edit Profile Preferences"
              id="btn-edit-preferences"
            >
              <Settings className="w-4 h-4" />
            </button>
          </div>
        </div>
      </header>

      {/* CORE WORKSPACE */}
      <main className="max-w-7xl mx-auto px-4 md:px-6 py-8">
        {/* Preference quick view panel */}
        <div className="mb-8 p-4 bg-slate-900/40 border border-slate-800/80 rounded-2xl flex flex-col md:flex-row items-start md:items-center justify-between gap-4">
          <div className="space-y-1">
            <span className="text-[10px] uppercase font-bold tracking-wider text-indigo-400">
              Active Preference Filter
            </span>
            <p className="text-sm text-slate-300 font-medium">
              &ldquo;
              {preferences.notes ||
                "No special target specified. Matching generic genre list."}
              &rdquo;
            </p>
            <div className="flex flex-wrap gap-1.5 pt-1.5">
              {preferences.favoriteGenres.map((g) => (
                <span
                  key={g}
                  className="text-[10px] bg-indigo-500/10 text-indigo-300 px-2 py-0.5 rounded-md border border-indigo-500/20"
                >
                  {g}
                </span>
              ))}
              {toReadEntriesCount > 0 && (
                <span className="text-[10px] bg-sky-500/10 text-sky-300 px-2 py-0.5 rounded-md border border-sky-500/20">
                  {toReadEntriesCount} To-Read Boosted
                </span>
              )}
            </div>
          </div>
          <button
            onClick={() => {
              setNotesInput(preferences.notes);
              setShowPreferencesDrawer(true);
            }}
            className="text-xs text-indigo-400 hover:text-indigo-300 font-semibold flex items-center gap-1 transition-all group self-end md:self-auto shrink-0"
            id="btn-adjust-preferences"
          >
            Adjust preferences
            <ArrowRight className="w-3.5 h-3.5 group-hover:translate-x-0.5 transition-transform" />
          </button>
        </div>

        <div className="grid grid-cols-1 lg:grid-cols-12 gap-8 items-start">
          {/* LEFT SIDE: SCANNER / CAMERA */}
          <section className="lg:col-span-5 space-y-6">
            <div className="bg-slate-900 border border-slate-800 rounded-2xl shadow-xl overflow-hidden">
              {/* Scan Mode Tabs */}
              <div className="flex border-b border-slate-800 p-1 bg-slate-950/60">
                <button
                  onClick={() => {
                    setActiveTab("camera");
                    void startCamera();
                  }}
                  className={`flex-1 py-2.5 text-xs font-semibold rounded-lg flex items-center justify-center gap-2 transition-all ${
                    activeTab === "camera"
                      ? "bg-slate-800 text-white shadow-sm"
                      : "text-slate-400 hover:text-slate-200 hover:bg-slate-900/40"
                  }`}
                  id="tab-camera"
                >
                  <Camera className="w-3.5 h-3.5" />
                  Live Camera
                </button>
                <button
                  onClick={() => {
                    stopCamera();
                    setActiveTab("upload");
                  }}
                  className={`flex-1 py-2.5 text-xs font-semibold rounded-lg flex items-center justify-center gap-2 transition-all ${
                    activeTab === "upload"
                      ? "bg-slate-800 text-white shadow-sm"
                      : "text-slate-400 hover:text-slate-200 hover:bg-slate-900/40"
                  }`}
                  id="tab-upload"
                >
                  <Upload className="w-3.5 h-3.5" />
                  Upload Image
                </button>
              </div>

              {/* Viewport Content */}
              <div className="p-6">
                {/* 1. CAMERA VIEW */}
                {activeTab === "camera" && (
                  <div className="space-y-4">
                    {cameraActive ? (
                      <div className="aspect-video w-full bg-black rounded-xl border border-slate-800 overflow-hidden relative shadow-inner">
                        <video
                          ref={videoRef}
                          autoPlay
                          playsInline
                          className="w-full h-full object-cover"
                        />
                        {/* Lens Target HUD */}
                        <div className="absolute inset-0 border-2 border-indigo-500/20 pointer-events-none flex items-center justify-center">
                          <div className="w-48 h-48 border border-dashed border-indigo-400/40 rounded-lg flex items-center justify-center">
                            <div className="w-16 h-16 border border-indigo-400/30 rounded-full"></div>
                          </div>
                        </div>
                        <div className="absolute bottom-3 right-3 bg-red-600 animate-pulse text-[10px] font-bold tracking-wider px-2 py-0.5 rounded-full text-white">
                          LIVE VIEW
                        </div>
                      </div>
                    ) : (
                      <div className="aspect-video w-full bg-slate-950 rounded-xl border border-slate-800 flex flex-col items-center justify-center text-center p-6 gap-3">
                        <Camera className="w-10 h-10 text-slate-600" />
                        <div>
                          <p className="text-sm font-semibold text-slate-300">
                            Camera Feed Offline
                          </p>
                          <p className="text-xs text-slate-500 mt-1">
                            Activate your camera to capture a physical bookshelf
                          </p>
                        </div>
                        <button
                          onClick={() => void startCamera()}
                          className="px-4 py-2 bg-indigo-600 hover:bg-indigo-500 text-white rounded-xl text-xs font-semibold transition-all shadow-md shadow-indigo-600/15"
                          id="btn-start-camera"
                        >
                          Activate Camera
                        </button>
                      </div>
                    )}

                    {cameraActive && (
                      <div className="flex gap-2">
                        <button
                          onClick={capturePhoto}
                          className="flex-1 py-3 bg-indigo-600 hover:bg-indigo-500 text-white rounded-xl text-xs font-bold transition-all shadow-md shadow-indigo-600/15 flex items-center justify-center gap-2"
                          id="btn-capture-photo"
                        >
                          <Camera className="w-4 h-4" />
                          Snap Bookshelf Spine Photo
                        </button>
                        <button
                          onClick={stopCamera}
                          className="px-4 py-3 bg-slate-800 hover:bg-slate-700 text-slate-300 rounded-xl text-xs font-semibold transition-all"
                          id="btn-cancel-camera"
                        >
                          Cancel
                        </button>
                      </div>
                    )}

                    {uploadedImage && !cameraActive && (
                      <div className="space-y-2">
                        <span className="text-xs font-semibold text-slate-400 block">
                          Snapshot Preview:
                        </span>
                        <div className="aspect-video w-full bg-slate-950 rounded-xl border border-slate-800 overflow-hidden relative">
                          <img
                            src={uploadedImage}
                            alt="Snapshot"
                            className="w-full h-full object-cover"
                          />
                          <button
                            onClick={() => {
                              setUploadedImage(null);
                              setScanError(null);
                            }}
                            className="absolute top-2 right-2 bg-slate-900/90 text-red-400 hover:text-red-300 p-1.5 rounded-lg border border-slate-800"
                            id="btn-clear-snapshot"
                          >
                            <Trash className="w-4 h-4" />
                          </button>
                        </div>
                      </div>
                    )}
                  </div>
                )}

                {/* 2. UPLOAD VIEW */}
                {activeTab === "upload" && (
                  <div className="space-y-4">
                    {!uploadedImage ? (
                      <div className="border-2 border-dashed border-slate-800 hover:border-indigo-500/50 bg-slate-950/40 hover:bg-slate-950/80 rounded-2xl p-8 text-center transition-all group relative">
                        <input
                          type="file"
                          accept="image/*"
                          onChange={handleImageUpload}
                          className="absolute inset-0 opacity-0 cursor-pointer"
                        />
                        <div className="flex flex-col items-center justify-center gap-3">
                          <div className="p-3 bg-slate-900 rounded-xl border border-slate-800 group-hover:border-indigo-500/20 group-hover:bg-indigo-500/5 transition-all">
                            <Upload className="w-8 h-8 text-slate-400 group-hover:text-indigo-400" />
                          </div>
                          <div>
                            <p className="text-sm font-semibold text-slate-300">
                              Drag &amp; drop bookshelf image
                            </p>
                            <p className="text-xs text-slate-500 mt-1">
                              Supports JPEG, PNG, WEBP (up to 20MB)
                            </p>
                          </div>
                          <span className="mt-2 text-xs bg-slate-800 text-slate-300 px-3 py-1.5 rounded-lg font-medium group-hover:bg-indigo-600 group-hover:text-white transition-all">
                            Select File
                          </span>
                        </div>
                      </div>
                    ) : (
                      <div className="space-y-2">
                        <div className="aspect-video w-full bg-slate-950 rounded-xl border border-slate-800 overflow-hidden relative">
                          <img
                            src={uploadedImage}
                            alt="Uploaded source"
                            className="w-full h-full object-cover"
                          />
                          <button
                            onClick={() => {
                              setUploadedImage(null);
                              setScanError(null);
                            }}
                            className="absolute top-2 right-2 bg-slate-900/90 text-red-400 hover:text-red-300 p-1.5 rounded-lg border border-slate-800"
                            id="btn-clear-upload"
                          >
                            <Trash className="w-4 h-4" />
                          </button>
                        </div>
                      </div>
                    )}
                  </div>
                )}

                {/* Main Scanning Call-to-action Button */}
                <div className="mt-6 border-t border-slate-800/60 pt-6">
                  <button
                    onClick={handleScan}
                    disabled={isScanning || !uploadedImage}
                    className="w-full py-3.5 bg-gradient-to-r from-indigo-600 to-indigo-500 hover:from-indigo-500 hover:to-indigo-400 disabled:from-slate-800 disabled:to-slate-800 text-white rounded-xl text-sm font-bold shadow-lg shadow-indigo-600/10 transition-all flex items-center justify-center gap-2 cursor-pointer disabled:cursor-not-allowed"
                    id="btn-initiate-scan"
                  >
                    {isScanning ? (
                      <>
                        <RefreshCw className="w-4 h-4 animate-spin text-indigo-200" />
                        Scanning Shelf...
                      </>
                    ) : (
                      <>
                        <Sparkles className="w-4 h-4" />
                        Scan Bookshelf &amp; Recommend
                      </>
                    )}
                  </button>

                  {/* Dismissible Inline Scan Error Banner */}
                  <AnimatePresence>
                    {scanError && (
                      <motion.div
                        initial={{ opacity: 0, y: -6 }}
                        animate={{ opacity: 1, y: 0 }}
                        exit={{ opacity: 0, y: -6 }}
                        role="alert"
                        className="mt-4 bg-red-950/60 border border-red-500/40 rounded-xl p-3.5 flex items-start gap-3 text-left"
                        id="banner-scan-error"
                      >
                        <AlertTriangle className="w-4 h-4 text-red-400 shrink-0 mt-0.5" />
                        <div className="flex-1 min-w-0">
                          <p className="text-xs font-bold text-red-300">
                            Scanning Failed
                          </p>
                          <p className="text-xs text-red-200/90 mt-0.5 break-words leading-relaxed">
                            {scanError}
                          </p>
                        </div>
                        <button
                          type="button"
                          onClick={() => setScanError(null)}
                          className="p-1 rounded-lg text-red-300/80 hover:text-red-100 hover:bg-red-500/20 transition-colors shrink-0 cursor-pointer"
                          aria-label="Dismiss scan error"
                          id="btn-dismiss-scan-error"
                        >
                          <X className="w-3.5 h-3.5" />
                        </button>
                      </motion.div>
                    )}
                  </AnimatePresence>
                </div>
              </div>
            </div>

            {/* LIVE STREAMED SCANNING PROGRESS HUD */}
            <AnimatePresence>
              {(isScanning || scanTerminalLogs.length > 0) && (
                <motion.div
                  initial={{ opacity: 0, y: 15 }}
                  animate={{ opacity: 1, y: 0 }}
                  exit={{ opacity: 0, y: 15 }}
                  className="bg-slate-950 border border-slate-800 rounded-2xl p-5 shadow-xl font-mono text-xs overflow-hidden"
                >
                  <div className="flex items-center justify-between border-b border-slate-800 pb-3 mb-3">
                    <div className="flex items-center gap-2">
                      <span
                        className={`w-2.5 h-2.5 rounded-full ${
                          isScanning
                            ? "bg-amber-500 animate-pulse"
                            : "bg-emerald-500"
                        }`}
                      ></span>
                      <span className="text-[10px] text-slate-400 font-bold uppercase tracking-wider">
                        Live Scanner Pipeline
                      </span>
                    </div>
                    <span className="text-[9px] text-indigo-400 bg-indigo-500/10 border border-indigo-500/20 px-2 py-0.5 rounded">
                      {isScanning ? "Active" : "Complete"}
                    </span>
                  </div>
                  <div className="space-y-1.5 max-h-[180px] overflow-y-auto custom-scrollbar leading-relaxed">
                    {scanTerminalLogs.map((log, idx) => (
                      <div
                        key={idx}
                        className={`text-left ${
                          log.startsWith("❌")
                            ? "text-red-400"
                            : log.startsWith("✨")
                            ? "text-emerald-400"
                            : "text-slate-300"
                        }`}
                      >
                        <span className="text-slate-500 mr-1.5">&gt;</span>
                        {log}
                      </div>
                    ))}
                    {isScanning && (
                      <div className="text-indigo-400 animate-pulse text-left">
                        <span className="text-slate-500 mr-1.5">&gt;</span>
                        Awaiting current pipeline stage response...
                      </div>
                    )}
                  </div>
                </motion.div>
              )}
            </AnimatePresence>
          </section>

          {/* RIGHT SIDE: SCANNED RESULTS & RECOMMENDATIONS */}
          <section className="lg:col-span-7 space-y-6">
            {/* INITIAL EMPTY STATE */}
            {!currentResult && !isScanning && (
              <div className="bg-slate-900 border border-slate-800 rounded-3xl p-10 text-center flex flex-col items-center justify-center gap-6 shadow-xl py-16">
                <div className="w-16 h-16 rounded-2xl bg-indigo-500/10 border border-indigo-500/20 flex items-center justify-center text-indigo-400">
                  <BookIcon className="w-8 h-8" />
                </div>
                <div className="max-w-md space-y-2">
                  <h3 className="text-lg font-bold text-white">
                    No Books Analyzed Yet
                  </h3>
                  <p className="text-sm text-slate-400 leading-relaxed">
                    Snap a photo of a physical bookshelf or upload an image. Our
                    multi-stage vision pipeline will transcribe every visible
                    spine and score recommendations tailored to{" "}
                    <strong>
                      {preferences.goodreadsUserId || "your reading profile"}
                    </strong>
                    .
                  </p>
                </div>

                {/* Visual guidance cards */}
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 w-full max-w-lg mt-4 text-left">
                  <div className="bg-slate-950/40 p-4 rounded-xl border border-slate-800/60">
                    <span className="text-xs font-bold text-indigo-400 block mb-1">
                      Step 1
                    </span>
                    <p className="text-[11px] text-slate-400 leading-normal">
                      Sync your Goodreads profile or import a Goodreads CSV in
                      preferences.
                    </p>
                  </div>
                  <div className="bg-slate-950/40 p-4 rounded-xl border border-slate-800/60">
                    <span className="text-xs font-bold text-indigo-400 block mb-1">
                      Step 2
                    </span>
                    <p className="text-[11px] text-slate-400 leading-normal">
                      Snap or upload a clear photo of a crowded bookstore
                      bookshelf.
                    </p>
                  </div>
                  <div className="bg-slate-950/40 p-4 rounded-xl border border-slate-800/60">
                    <span className="text-xs font-bold text-indigo-400 block mb-1">
                      Step 3
                    </span>
                    <p className="text-[11px] text-slate-400 leading-normal">
                      Review personalized matches and exact physical shelf
                      positions.
                    </p>
                  </div>
                </div>

                <div className="text-xs text-indigo-400 font-medium animate-pulse mt-2">
                  📸 Please activate your camera or upload a bookshelf image on
                  the left!
                </div>
              </div>
            )}

            {/* SCANNING SHIMMER STATE */}
            {isScanning && !currentResult && (
              <div className="space-y-6">
                <div className="bg-slate-900 border border-slate-800 rounded-2xl p-6 h-56 animate-pulse flex flex-col justify-between">
                  <div className="space-y-2">
                    <div className="h-4 bg-slate-800 rounded w-1/4"></div>
                    <div className="h-7 bg-slate-800 rounded w-2/3"></div>
                  </div>
                  <div className="h-10 bg-slate-800 rounded w-full"></div>
                </div>
                <div className="space-y-3">
                  {[1, 2, 3].map((n) => (
                    <div
                      key={n}
                      className="bg-slate-900 border border-slate-800 rounded-xl p-4 h-24 animate-pulse flex gap-4"
                    >
                      <div className="w-12 h-full bg-slate-800 rounded"></div>
                      <div className="flex-1 space-y-2 py-1">
                        <div className="h-4 bg-slate-800 rounded w-3/4"></div>
                        <div className="h-3 bg-slate-800 rounded w-1/2"></div>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {/* SCANNING RESULTS CONTENT */}
            {currentResult && !isScanning && (
              <div className="space-y-6">
                {/* Partial Verification / Partial Batch Transparency Notice */}
                {currentScanMeta &&
                  (currentScanMeta.verificationIncomplete ||
                    currentScanMeta.partialRecommendations) && (
                    <div
                      className="bg-amber-950/40 border border-amber-500/30 rounded-2xl p-3.5 flex items-start gap-3 text-left"
                      role="status"
                    >
                      <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
                      <div className="text-xs text-amber-200/90 space-y-1">
                        {currentScanMeta.verificationWarning && (
                          <p>{currentScanMeta.verificationWarning}</p>
                        )}
                        {currentScanMeta.recommendationWarning && (
                          <p>{currentScanMeta.recommendationWarning}</p>
                        )}
                      </div>
                    </div>
                  )}

                {/* TOP MATCH BANNER SHOWCASE */}
                {topRecommendedBook && (
                  <motion.div
                    initial={{ opacity: 0, scale: 0.98 }}
                    animate={{ opacity: 1, scale: 1 }}
                    className="relative overflow-hidden bg-gradient-to-br from-indigo-950 via-slate-900 to-slate-900 border border-indigo-500/30 rounded-3xl p-6 shadow-xl"
                  >
                    <div className="absolute top-0 right-0 w-64 h-64 bg-indigo-500/10 rounded-full blur-3xl pointer-events-none"></div>

                    <div className="relative flex flex-col md:flex-row items-start gap-6">
                      {/* Spine Cover Visual Mockup */}
                      <div className="w-24 md:w-28 aspect-[3/4] rounded-xl bg-indigo-600 flex flex-col justify-between p-4 shadow-lg shrink-0 select-none border border-indigo-400/20">
                        <span className="text-[9px] uppercase tracking-wider font-extrabold text-indigo-200">
                          #1 Top Match
                        </span>
                        <div className="space-y-1 my-auto">
                          <h4 className="text-sm font-black text-white leading-tight truncate">
                            {topRecommendedBook.title}
                          </h4>
                          <p className="text-[10px] text-indigo-200 truncate">
                            {topRecommendedBook.author}
                          </p>
                        </div>
                        <span className="text-[9px] text-indigo-300 font-mono mt-auto">
                          {topRecommendedBook.genre}
                        </span>
                      </div>

                      <div className="space-y-3 text-left flex-1 min-w-0">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="bg-indigo-500 text-white text-[10px] font-bold px-2.5 py-0.5 rounded-full uppercase tracking-wider">
                            Perfect Pick
                          </span>
                          {topRecommendedBook.recommendationAvailable !==
                            false && (
                            <span className="bg-emerald-500/20 text-emerald-300 border border-emerald-500/30 text-xs font-mono px-2 py-0.5 rounded-md font-bold">
                              {topRecommendedBook.recommendationScore * 10}%
                              match
                            </span>
                          )}
                          {topRecommendedBook.onToReadList && (
                            <span className="bg-sky-500/20 text-sky-300 border border-sky-500/30 text-[10px] font-bold px-2 py-0.5 rounded-md">
                              On To-Read List
                            </span>
                          )}
                        </div>

                        <div className="space-y-1">
                          <h3 className="text-xl font-bold text-white leading-tight">
                            {topRecommendedBook.title}
                          </h3>
                          <p className="text-sm text-slate-400">
                            By {topRecommendedBook.author}
                          </p>
                        </div>

                        <p className="text-xs text-slate-300 italic leading-relaxed bg-indigo-950/40 p-3 rounded-xl border border-indigo-900/40">
                          &ldquo;{topRecommendedBook.recommendationReason}&rdquo;
                        </p>

                        <div className="bg-slate-900/80 border border-indigo-500/10 p-2.5 rounded-xl flex items-center gap-2 text-xs text-slate-300">
                          <span className="text-indigo-400 font-semibold shrink-0">
                            📍 Position on Shelf:
                          </span>
                          <span className="font-mono text-white text-[11px] bg-slate-950 px-2 py-0.5 rounded border border-slate-800">
                            {topRecommendedBook.shelfLocation}
                          </span>
                        </div>

                        <div className="pt-1 flex items-center justify-between gap-4">
                          <div className="text-xs text-slate-400 font-mono">
                            Genre:{" "}
                            <span className="text-slate-200 font-bold">
                              {topRecommendedBook.genre}
                            </span>
                          </div>
                          {topRecommendedBook.confidenceLevel ===
                            "uncertain" && (
                            <span className="text-[10px] font-mono text-amber-300 bg-amber-500/10 border border-amber-500/20 px-2 py-0.5 rounded">
                              Partial spine text
                            </span>
                          )}
                        </div>
                      </div>
                    </div>
                  </motion.div>
                )}

                {/* SEARCH, FILTER AND STATS BOARD */}
                <div className="bg-slate-900 border border-slate-800 rounded-2xl p-4 flex flex-col md:flex-row gap-4 items-center justify-between">
                  {/* Results Count & Search */}
                  <div className="w-full md:w-auto flex items-center gap-3">
                    <span className="text-xs font-mono text-slate-400 bg-slate-950 px-3 py-1.5 rounded-lg border border-slate-800/80 shrink-0">
                      Detected:{" "}
                      <span className="text-white font-bold">
                        {currentResult.length}
                      </span>
                    </span>

                    <div className="relative w-full md:w-64">
                      <Search className="w-4 h-4 absolute left-3 top-2.5 text-slate-500" />
                      <input
                        type="text"
                        placeholder="Search detected shelf..."
                        value={searchQuery}
                        onChange={(e) => setSearchQuery(e.target.value)}
                        className="w-full bg-slate-950/80 border border-slate-800/80 focus:border-indigo-500/50 rounded-xl py-2 pl-9 pr-4 text-xs text-slate-200 placeholder:text-slate-500 focus:outline-none transition-all"
                        id="input-search-results"
                      />
                    </div>
                  </div>

                  {/* Filter Switches */}
                  <div className="w-full md:w-auto flex gap-1 bg-slate-950 p-1 rounded-xl border border-slate-800/80">
                    <button
                      onClick={() => setFilterMode("all")}
                      className={`px-3 py-1.5 text-[11px] font-semibold rounded-lg transition-all ${
                        filterMode === "all"
                          ? "bg-slate-800 text-white"
                          : "text-slate-400 hover:text-slate-200"
                      }`}
                      id="filter-all"
                    >
                      All Detected
                    </button>
                    <button
                      onClick={() => setFilterMode("recommended")}
                      className={`px-3 py-1.5 text-[11px] font-semibold rounded-lg transition-all flex items-center gap-1 ${
                        filterMode === "recommended"
                          ? "bg-slate-800 text-white"
                          : "text-slate-400 hover:text-slate-200"
                      }`}
                      id="filter-recommended"
                    >
                      <Sparkles className="w-3 h-3 text-indigo-400" />
                      Recommended
                    </button>
                    <button
                      onClick={() => setFilterMode("read")}
                      className={`px-3 py-1.5 text-[11px] font-semibold rounded-lg transition-all ${
                        filterMode === "read"
                          ? "bg-slate-800 text-white"
                          : "text-slate-400 hover:text-slate-200"
                      }`}
                      id="filter-read"
                    >
                      Already Read
                    </button>
                  </div>
                </div>

                {/* DETECTED BOOKS GRID */}
                {filteredBooks.length === 0 ? (
                  <div className="bg-slate-900/40 border border-slate-800/60 rounded-2xl p-8 text-center text-slate-500 text-xs">
                    {currentResult.length === 0
                      ? "No identifiable books were detected in this photograph. Try taking a closer, well-lit photo of the spines."
                      : "No detected books match your search queries or active filters."}
                  </div>
                ) : (
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                    {filteredBooks.map((book, index) => {
                      const isUnavailable =
                        book.recommendationAvailable === false;
                      let borderClass =
                        "border-slate-800 hover:border-slate-700 bg-slate-900/60";
                      let badgeColor = "bg-slate-800 text-slate-400";
                      let badgeText = isUnavailable
                        ? "Score Unavailable"
                        : `${book.recommendationScore}/10 Match`;

                      if (book.alreadyRead) {
                        borderClass =
                          "border-slate-800 bg-slate-900/30 opacity-75";
                        badgeColor =
                          "bg-emerald-950 text-emerald-400 border border-emerald-900";
                        badgeText = "Already Read";
                      } else if (!isUnavailable && book.recommendationScore >= 8) {
                        borderClass =
                          "border-indigo-500/20 hover:border-indigo-500/40 bg-slate-900/80 shadow-indigo-500/5";
                        badgeColor =
                          "bg-indigo-500/10 text-indigo-300 border border-indigo-500/20";
                      } else if (!isUnavailable && book.recommendationScore >= 5) {
                        borderClass =
                          "border-slate-800 hover:border-slate-700 bg-slate-900/60";
                        badgeColor =
                          "bg-amber-500/10 text-amber-300 border border-amber-500/20";
                      }

                      return (
                        <motion.div
                          key={book.detectionId || `${book.title}-${index}`}
                          layout
                          initial={{ opacity: 0, y: 10 }}
                          animate={{ opacity: 1, y: 0 }}
                          transition={{ delay: Math.min(index * 0.03, 0.4) }}
                          className={`border rounded-2xl p-4 flex flex-col justify-between gap-4 transition-all ${borderClass}`}
                        >
                          <div className="space-y-2 text-left">
                            <div className="flex items-start justify-between gap-2">
                              <div className="space-y-0.5 min-w-0">
                                <h4 className="text-sm font-bold text-white line-clamp-1">
                                  {book.title}
                                </h4>
                                <p className="text-xs text-slate-400 truncate">
                                  By {book.author}
                                </p>
                              </div>
                              <span
                                className={`text-[10px] font-bold font-mono px-2 py-0.5 rounded-md shrink-0 ${badgeColor}`}
                              >
                                {badgeText}
                              </span>
                            </div>

                            {book.onToReadList && !book.alreadyRead && (
                              <div>
                                <span className="inline-block text-[10px] font-bold bg-sky-500/15 text-sky-300 border border-sky-500/25 px-2 py-0.5 rounded-md">
                                  On To-Read List
                                </span>
                              </div>
                            )}

                            <p className="text-xs text-slate-300 line-clamp-2">
                              {book.synopsis}
                            </p>

                            <p className="text-[11px] text-indigo-300/90 leading-relaxed italic border-l-2 border-slate-700 pl-2 mt-2 py-0.5">
                              {book.recommendationReason}
                            </p>

                            <div className="mt-2.5 flex items-center gap-1.5 text-[11px] text-slate-300 bg-slate-950/40 rounded-xl p-2 border border-slate-800/50">
                              <span className="text-indigo-400 font-semibold shrink-0">
                                📍 Position:
                              </span>
                              <span className="text-white truncate font-mono">
                                {book.shelfLocation}
                              </span>
                            </div>
                          </div>

                          <div className="flex items-center justify-between border-t border-slate-800/60 pt-3 text-[10px] text-slate-500">
                            <span className="font-mono">
                              Genre:{" "}
                              <span className="text-slate-400 font-semibold">
                                {book.genre}
                              </span>
                            </span>

                            <div className="flex items-center gap-2">
                              {book.confidenceLevel === "uncertain" && (
                                <span className="text-amber-400/90 font-mono">
                                  Uncertain spine
                                </span>
                              )}
                              {book.alreadyRead && (
                                <span className="text-emerald-400 font-semibold flex items-center gap-0.5 select-none">
                                  <CheckCircle className="w-3 h-3" />
                                  Read
                                  {book.matchedHistoryRating
                                    ? ` (${book.matchedHistoryRating}★)`
                                    : ""}
                                </span>
                              )}
                              {!book.alreadyRead && book.currentlyReading && (
                                <span className="text-sky-400 font-semibold select-none">
                                  Currently Reading
                                </span>
                              )}
                            </div>
                          </div>
                        </motion.div>
                      );
                    })}
                  </div>
                )}
              </div>
            )}
          </section>
        </div>
      </main>

      {/* RECENT SCAN HISTORY FOOTER BLOCK */}
      {scanHistory.length > 0 && (
        <section className="bg-slate-900/30 border-t border-slate-900 px-6 py-10 mt-16 text-left">
          <div className="max-w-7xl mx-auto space-y-4">
            <div className="flex items-center justify-between gap-4">
              <h3 className="text-sm font-bold text-slate-400 tracking-wider uppercase flex items-center gap-2">
                <FileText className="w-4 h-4 text-indigo-400" />
                Scanning History
              </h3>
              <button
                type="button"
                onClick={() => saveHistory([])}
                className="text-[11px] font-semibold text-slate-400 hover:text-red-300 transition-colors flex items-center gap-1 cursor-pointer"
                id="btn-clear-history"
              >
                <Trash className="w-3 h-3" />
                Clear History
              </button>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-5 gap-4">
              {scanHistory.map((item) => {
                const bestPick = [...item.books]
                  .filter(
                    (b) =>
                      !b.alreadyRead && b.recommendationAvailable !== false
                  )
                  .sort(
                    (a, b) => b.recommendationScore - a.recommendationScore
                  )[0];
                const headlineBook = bestPick || item.books[0];

                return (
                  <button
                    key={item.id}
                    onClick={() => {
                      setCurrentResult(item.books);
                      setCurrentScanMeta(null);
                      setScanError(null);
                    }}
                    className="bg-slate-950/60 border border-slate-800/80 hover:border-indigo-500/40 hover:bg-slate-900/70 p-4 rounded-xl text-left transition-all group flex flex-col justify-between gap-3 cursor-pointer"
                    id={`history-btn-${item.id}`}
                  >
                    <div className="space-y-1.5">
                      <div className="flex items-center justify-between gap-2">
                        <div className="p-1.5 rounded-lg bg-indigo-500/10 border border-indigo-500/20 text-indigo-400 group-hover:bg-indigo-500/20 transition-colors">
                          <BookIcon className="w-3.5 h-3.5" />
                        </div>
                        {bestPick && (
                          <span className="text-[10px] font-mono font-bold text-emerald-300 bg-emerald-500/10 border border-emerald-500/20 px-1.5 py-0.5 rounded">
                            {bestPick.recommendationScore * 10}% match
                          </span>
                        )}
                      </div>
                      <span className="block text-xs font-bold text-white truncate pt-1">
                        {headlineBook?.title || "Shelf Scan"}
                      </span>
                      {headlineBook?.author && (
                        <span className="block text-[10px] text-slate-400 truncate">
                          By {headlineBook.author}
                        </span>
                      )}
                    </div>

                    <div className="pt-2 border-t border-slate-800/60 space-y-1.5">
                      <span className="block text-[10px] text-slate-500">
                        {new Date(item.timestamp).toLocaleDateString()} at{" "}
                        {new Date(item.timestamp).toLocaleTimeString([], {
                          hour: "2-digit",
                          minute: "2-digit",
                        })}
                      </span>
                      <span className="inline-block text-[10px] font-mono bg-slate-800/90 text-slate-300 px-2 py-0.5 rounded">
                        {item.books.length}{" "}
                        {item.books.length === 1 ? "Book" : "Books"} Detected
                      </span>
                    </div>
                  </button>
                );
              })}
            </div>
          </div>
        </section>
      )}

      {/* PREFERENCES ADJUST DRAWER PANEL (MODAL EFFECT) */}
      <AnimatePresence>
        {showPreferencesDrawer && (
          <>
            {/* Backdrop */}
            <motion.div
              initial={{ opacity: 0 }}
              animate={{ opacity: 0.5 }}
              exit={{ opacity: 0 }}
              onClick={() => setShowPreferencesDrawer(false)}
              className="fixed inset-0 bg-black z-50 cursor-pointer"
            />
            {/* Drawer */}
            <motion.div
              initial={{ x: "100%" }}
              animate={{ x: 0 }}
              exit={{ x: "100%" }}
              transition={{ type: "spring", damping: 25, stiffness: 200 }}
              className="fixed right-0 top-0 bottom-0 w-full max-w-md bg-slate-900 border-l border-slate-800 shadow-2xl z-50 flex flex-col h-full text-left"
            >
              <div className="p-6 border-b border-slate-800 flex items-center justify-between">
                <div>
                  <h3 className="text-lg font-bold text-white">
                    Reading Profile Settings
                  </h3>
                  <p className="text-xs text-slate-400">
                    Configure Goodreads data and match engine preferences.
                  </p>
                </div>
                <button
                  onClick={() => setShowPreferencesDrawer(false)}
                  className="p-1.5 bg-slate-800 hover:bg-slate-700 rounded-lg text-slate-400 hover:text-white transition-all"
                  id="btn-close-preferences"
                >
                  <Check className="w-4 h-4" />
                </button>
              </div>

              <div className="flex-1 overflow-y-auto p-6 space-y-6">
                {/* 1. GOODREADS SYNC & CSV IMPORT */}
                <div className="space-y-3">
                  <div className="flex items-center justify-between">
                    <label
                      htmlFor="input-goodreads-id"
                      className="text-xs font-bold text-slate-400 uppercase tracking-wider block"
                    >
                      Goodreads Profile ID or URL
                    </label>
                    <button
                      onClick={() =>
                        void syncGoodreadsBooks(preferences.goodreadsUserId)
                      }
                      disabled={isSyncingGoodreads}
                      className="text-[10px] bg-indigo-600/25 hover:bg-indigo-600/40 text-indigo-300 disabled:opacity-50 px-2.5 py-1 rounded-md font-bold transition-all flex items-center gap-1 cursor-pointer"
                      id="btn-sync-goodreads"
                    >
                      {isSyncingGoodreads ? (
                        <>
                          <RefreshCw className="w-3 h-3 animate-spin" />
                          Syncing All Pages...
                        </>
                      ) : (
                        <>
                          <RefreshCw className="w-3 h-3" />
                          Sync Goodreads
                        </>
                      )}
                    </button>
                  </div>

                  <input
                    type="text"
                    value={preferences.goodreadsUserId}
                    onChange={(e) =>
                      savePreferences({
                        ...preferences,
                        goodreadsUserId: e.target.value,
                      })
                    }
                    className="w-full bg-slate-950 border border-slate-800 focus:border-indigo-500/50 rounded-xl py-2 px-3 text-xs text-slate-200 focus:outline-none transition-all font-mono"
                    placeholder="81796531-joel-sinofsky or https://www.goodreads.com/..."
                    id="input-goodreads-id"
                  />

                  {/* Explicit 4-state Goodreads sync result banner */}
                  {goodreadsSyncFeedback && (
                    <div
                      className={`rounded-xl p-2.5 border text-[11px] leading-relaxed ${
                        goodreadsSyncFeedback.status === "success"
                          ? "bg-emerald-950/40 border-emerald-500/30 text-emerald-300"
                          : goodreadsSyncFeedback.status === "partial"
                          ? "bg-amber-950/40 border-amber-500/30 text-amber-200"
                          : goodreadsSyncFeedback.status === "empty"
                          ? "bg-slate-950 border-slate-700 text-slate-300"
                          : "bg-red-950/40 border-red-500/30 text-red-300"
                      }`}
                      id="status-goodreads-sync"
                    >
                      <div className="font-bold">
                        {goodreadsSyncFeedback.statusLabel}
                      </div>
                      <div className="text-[10px] opacity-90 mt-0.5">
                        {goodreadsSyncFeedback.message}
                      </div>
                    </div>
                  )}

                  {/* Minimal Goodreads CSV Import Control */}
                  <div className="pt-1">
                    <div className="flex items-center justify-between gap-2 bg-slate-950/70 border border-slate-800 rounded-xl p-2.5">
                      <div className="min-w-0">
                        <span className="text-[11px] font-semibold text-slate-200 block">
                          Import Goodreads CSV Export
                        </span>
                        <span className="text-[10px] text-slate-500 block">
                          Supports private profiles, ratings &amp; To-Read shelf
                        </span>
                      </div>
                      <label
                        htmlFor="input-goodreads-csv"
                        className="shrink-0 text-[10px] font-bold bg-slate-800 hover:bg-slate-700 text-slate-200 px-3 py-1.5 rounded-lg cursor-pointer transition-all flex items-center gap-1"
                      >
                        <Upload className="w-3 h-3 text-indigo-400" />
                        Choose CSV
                      </label>
                      <input
                        ref={csvFileInputRef}
                        type="file"
                        accept=".csv,text/csv"
                        onChange={handleGoodreadsCsvUpload}
                        className="hidden"
                        id="input-goodreads-csv"
                      />
                    </div>
                    {csvImportStatus && (
                      <p
                        className={`text-[10px] mt-1.5 font-medium ${
                          csvImportStatus.type === "success"
                            ? "text-emerald-400"
                            : "text-red-400"
                        }`}
                        id="status-csv-import"
                      >
                        {csvImportStatus.message}
                      </p>
                    )}
                  </div>
                </div>

                {/* 2. CURRENT TARGET NOTES */}
                <div className="space-y-2">
                  <label
                    htmlFor="textarea-reading-goal"
                    className="text-xs font-bold text-slate-400 uppercase tracking-wider block"
                  >
                    What are you looking to read today?
                  </label>
                  <textarea
                    value={notesInput}
                    onChange={(e) => setNotesInput(e.target.value)}
                    rows={3}
                    className="w-full bg-slate-950 border border-slate-800 focus:border-indigo-500/50 rounded-xl py-2 px-3 text-xs text-slate-200 focus:outline-none transition-all resize-none"
                    placeholder="Enter what you are searching for..."
                    id="textarea-reading-goal"
                  />
                  <p className="text-[10px] text-slate-500">
                    E.g. &ldquo;Looking for an easy fiction page-turner&rdquo;
                    or &ldquo;A deeply analytical business biography.&rdquo;
                  </p>
                </div>

                {/* 3. FAVORITE GENRES TAGS */}
                <div className="space-y-3">
                  <label
                    htmlFor="input-add-genre"
                    className="text-xs font-bold text-slate-400 uppercase tracking-wider block"
                  >
                    Favorite Genres
                  </label>
                  <div className="flex flex-wrap gap-1.5">
                    {preferences.favoriteGenres.map((g) => (
                      <span
                        key={g}
                        className="text-xs bg-indigo-500/15 text-indigo-300 px-2.5 py-1 rounded-lg border border-indigo-500/20 flex items-center gap-1"
                      >
                        {g}
                        <button
                          onClick={() => {
                            const updated = preferences.favoriteGenres.filter(
                              (item) => item !== g
                            );
                            savePreferences({
                              ...preferences,
                              favoriteGenres: updated,
                            });
                          }}
                          className="text-indigo-400 hover:text-indigo-200"
                        >
                          &times;
                        </button>
                      </span>
                    ))}
                  </div>
                  <div className="flex gap-2">
                    <input
                      type="text"
                      placeholder="Add custom genre..."
                      value={newGenre}
                      onChange={(e) => setNewGenre(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" && newGenre.trim()) {
                          if (
                            !preferences.favoriteGenres.includes(
                              newGenre.trim()
                            )
                          ) {
                            savePreferences({
                              ...preferences,
                              favoriteGenres: [
                                ...preferences.favoriteGenres,
                                newGenre.trim(),
                              ],
                            });
                          }
                          setNewGenre("");
                        }
                      }}
                      className="flex-1 bg-slate-950 border border-slate-800 focus:border-indigo-500/50 rounded-xl py-1.5 px-3 text-xs text-slate-200 focus:outline-none transition-all"
                      id="input-add-genre"
                    />
                    <button
                      onClick={() => {
                        if (
                          newGenre.trim() &&
                          !preferences.favoriteGenres.includes(newGenre.trim())
                        ) {
                          savePreferences({
                            ...preferences,
                            favoriteGenres: [
                              ...preferences.favoriteGenres,
                              newGenre.trim(),
                            ],
                          });
                        }
                        setNewGenre("");
                      }}
                      className="bg-slate-800 hover:bg-slate-700 px-3 rounded-xl text-xs font-semibold text-slate-200"
                      id="btn-add-genre"
                    >
                      Add
                    </button>
                  </div>
                </div>

                {/* 4. ALREADY READ BOOKS (Structured Goodreads + Manual History) */}
                <div className="space-y-3">
                  <div className="flex items-center justify-between">
                    <label
                      htmlFor="input-add-read-book"
                      className="text-xs font-bold text-slate-400 uppercase tracking-wider block"
                    >
                      Your Reading History ({completedReadEntries.length} read)
                    </label>
                    {(toReadEntriesCount > 0 || currentlyReadingCount > 0) && (
                      <span className="text-[10px] text-sky-400 font-mono">
                        +{toReadEntriesCount} to-read
                        {currentlyReadingCount > 0
                          ? `, ${currentlyReadingCount} active`
                          : ""}
                      </span>
                    )}
                  </div>
                  <p className="text-[10px] text-slate-500">
                    Completed books listed here are matched deterministically by
                    Goodreads ID or title &amp; author, using star ratings to
                    guide recommendations.
                  </p>

                  <div className="max-h-[175px] overflow-y-auto bg-slate-950 border border-slate-800 rounded-xl p-3 space-y-1.5 custom-scrollbar">
                    {completedReadEntries.length === 0 ? (
                      <p className="text-[11px] text-slate-500 py-2 text-center">
                        No read books loaded yet. Sync Goodreads, import a CSV,
                        or add books manually below.
                      </p>
                    ) : (
                      completedReadEntries.map((entry, idx) => (
                        <div
                          key={`${entry.goodreadsBookId || entry.title}-${idx}`}
                          className="flex items-center justify-between gap-2 text-xs text-slate-300 py-1 border-b border-slate-800/40 last:border-0"
                        >
                          <div className="min-w-0 flex-1">
                            <span className="truncate block font-medium text-slate-200">
                              {entry.title}
                            </span>
                            {(entry.author || entry.source === "manual") && (
                              <span className="truncate block text-[10px] text-slate-500">
                                {entry.author || "Manual entry"}
                              </span>
                            )}
                          </div>
                          <div className="flex items-center gap-1.5 shrink-0">
                            {entry.userRating ? (
                              <span className="text-[10px] font-mono text-amber-300 bg-amber-500/10 px-1.5 py-0.5 rounded flex items-center gap-0.5">
                                {entry.userRating}
                                <Star className="w-2.5 h-2.5 fill-amber-300 text-amber-300" />
                              </span>
                            ) : null}
                            <button
                              onClick={() => handleRemoveReadingEntry(idx)}
                              className="text-red-400 hover:text-red-300 p-0.5"
                              title="Remove from reading history"
                            >
                              <Trash className="w-3.5 h-3.5" />
                            </button>
                          </div>
                        </div>
                      ))
                    )}
                  </div>

                  <div className="space-y-2">
                    <div className="flex gap-2">
                      <input
                        type="text"
                        placeholder="Add read book title..."
                        value={newBookRead}
                        onChange={(e) => setNewBookRead(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter") {
                            handleAddManualReadBook();
                          }
                        }}
                        className="flex-1 bg-slate-950 border border-slate-800 focus:border-indigo-500/50 rounded-xl py-1.5 px-3 text-xs text-slate-200 focus:outline-none transition-all"
                        id="input-add-read-book"
                      />
                      <input
                        type="text"
                        placeholder="Author (optional)"
                        value={newBookAuthor}
                        onChange={(e) => setNewBookAuthor(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter") {
                            handleAddManualReadBook();
                          }
                        }}
                        className="w-32 bg-slate-950 border border-slate-800 focus:border-indigo-500/50 rounded-xl py-1.5 px-2.5 text-xs text-slate-200 focus:outline-none transition-all"
                        id="input-add-read-author"
                      />
                      <button
                        onClick={handleAddManualReadBook}
                        className="bg-slate-800 hover:bg-slate-700 px-3 rounded-xl text-xs font-semibold text-slate-200"
                        id="btn-add-read-book"
                      >
                        Add
                      </button>
                    </div>
                  </div>
                </div>
              </div>

              {/* Drawer footer save call */}
              <div className="p-6 border-t border-slate-800 bg-slate-950/80 flex gap-3">
                <button
                  onClick={() => {
                    savePreferences({
                      ...preferences,
                      notes: notesInput,
                    });
                    setShowPreferencesDrawer(false);
                  }}
                  className="flex-1 py-2.5 bg-indigo-600 hover:bg-indigo-500 text-white rounded-xl text-xs font-bold transition-all shadow-md shadow-indigo-600/10 text-center"
                  id="btn-save-preferences"
                >
                  Save &amp; Apply Preferences
                </button>
                <button
                  onClick={() => setShowPreferencesDrawer(false)}
                  className="px-4 py-2.5 bg-slate-800 hover:bg-slate-700 text-slate-300 rounded-xl text-xs font-semibold transition-all"
                  id="btn-cancel-preferences"
                >
                  Cancel
                </button>
              </div>
            </motion.div>
          </>
        )}
      </AnimatePresence>
    </div>
  );
}
