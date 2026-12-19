export interface Book {
  title: string;
  author: string;
  confidence: number; // 0 to 1 indicating detection confidence
  alreadyRead: boolean;
  recommendationScore: number; // 1 to 10 scale
  recommendationReason: string;
  genre: string;
  synopsis: string;
  shelfLocation: string; // Physical location description (e.g. "Top shelf, 3rd book from the left")
}

export interface ReadingPreferences {
  goodreadsUserId: string;
  favoriteGenres: string[];
  readBooks: string[];
  notes: string;
}

export interface ScanHistoryItem {
  id: string;
  timestamp: number;
  books: Book[];
  notes?: string;
}

export interface PresetShelf {
  id: string;
  name: string;
  description: string;
  category: string;
  imageUrl: string;
}
