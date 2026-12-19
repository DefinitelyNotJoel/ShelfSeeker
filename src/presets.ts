import { PresetShelf } from "./types";

// Helper to create a stylized SVG bookshelf
export function generateBookshelfSVG(shelfType: "scifi" | "humanities" | "classics"): string {
  let books = [];
  if (shelfType === "scifi") {
    books = [
      { title: "DUNE", author: "F. Herbert", bg: "#d97706", text: "#ffffff", height: 160, width: 34 },
      { title: "NEUROMANCER", author: "W. Gibson", bg: "#1e1b4b", text: "#22d3ee", height: 150, width: 32 },
      { title: "FOUNDATION", author: "I. Asimov", bg: "#065f46", text: "#fef08a", height: 155, width: 30 },
      { title: "ZERO TO ONE", author: "P. Thiel", bg: "#1e3a8a", text: "#ffffff", height: 145, width: 28 },
      { title: "SNOW CRASH", author: "N. Stephenson", bg: "#7f1d1d", text: "#fca5a5", height: 165, width: 36 },
      { title: "GÖDEL, ESCHER, BACH", author: "D. Hofstadter", bg: "#4c1d95", text: "#f472b6", height: 170, width: 44 },
    ];
  } else if (shelfType === "humanities") {
    books = [
      { title: "SAPIENS", author: "Y. N. Harari", bg: "#78350f", text: "#fef3c7", height: 160, width: 38 },
      { title: "THINKING, FAST & SLOW", author: "D. Kahneman", bg: "#0f172a", text: "#38bdf8", height: 165, width: 42 },
      { title: "SIDDHARTHA", author: "H. Hesse", bg: "#65a30d", text: "#ffffff", height: 140, width: 24 },
      { title: "MEDITATIONS", author: "M. Aurelius", bg: "#b45309", text: "#fef08a", height: 145, width: 26 },
      { title: "MAN'S SEARCH FOR MEANING", author: "V. Frankl", bg: "#475569", text: "#ffffff", height: 135, width: 28 },
      { title: "ATOMIC HABITS", bg: "#1e3a8a", author: "J. Clear", text: "#34d399", height: 150, width: 30 },
    ];
  } else {
    books = [
      { title: "1984", author: "G. Orwell", bg: "#991b1b", text: "#ffffff", height: 155, width: 30 },
      { title: "TO KILL A MOCKINGBIRD", author: "H. Lee", bg: "#065f46", text: "#e9d5ff", height: 150, width: 32 },
      { title: "THE GREAT GATSBY", author: "F. S. Fitzgerald", bg: "#111827", text: "#fbbf24", height: 145, width: 28 },
      { title: "CRIME AND PUNISHMENT", author: "F. Dostoevsky", bg: "#451a03", text: "#fed7aa", height: 165, width: 38 },
      { title: "THE HOBBIT", author: "J.R.R. Tolkien", bg: "#047857", text: "#ffffff", height: 135, width: 34 },
      { title: "FRANKENSTEIN", author: "M. Shelley", bg: "#581c87", text: "#ccfbf1", height: 150, width: 30 },
    ];
  }

  const shelfWidth = 400;
  const shelfHeight = 220;
  
  // Build dynamic books SVG contents
  let xOffset = 30;
  const booksMarkup = books
    .map((b) => {
      const x = xOffset;
      const y = shelfHeight - b.height - 25; // 25px for shelf thickness and bottom spacing
      xOffset += b.width + 4; // Add gap
      
      // Let's create spine rotation so it looks organic
      const rot = (Math.random() * 2 - 1).toFixed(1); // Small organic lean (-1 to 1 deg)
      
      return `
        <g transform="rotate(${rot}, ${x + b.width/2}, ${y + b.height})" id="book-${b.title.replace(/\s+/g, '-')}">
          <!-- Book Spine Backing -->
          <rect x="${x}" y="${y}" width="${b.width}" height="${b.height}" fill="${b.bg}" rx="3" filter="url(#shadow)" />
          
          <!-- Decorative Book Accent Lines -->
          <line x1="${x + 2}" y1="${y + 10}" x2="${x + b.width - 2}" y2="${y + 10}" stroke="${b.text}" stroke-width="1.5" stroke-opacity="0.4" />
          <line x1="${x + 2}" y1="${y + b.height - 15}" x2="${x + b.width - 2}" y2="${y + b.height - 15}" stroke="${b.text}" stroke-width="1.5" stroke-opacity="0.4" />
          
          <!-- Title text (rotated vertically) -->
          <g transform="translate(${x + b.width / 2 + 3}, ${y + 25}) rotate(90)">
            <text font-family="'Space Grotesk', 'Inter', sans-serif" font-weight="bold" font-size="9" fill="${b.text}" letter-spacing="0.5">${b.title}</text>
          </g>
          
          <!-- Author text at bottom -->
          <g transform="translate(${x + b.width / 2 + 3}, ${y + b.height - 35}) rotate(90)">
            <text font-family="'Inter', sans-serif" font-size="7" fill="${b.text}" fill-opacity="0.8">${b.author}</text>
          </g>
        </g>
      `;
    })
    .join("");

  return `
    <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${shelfWidth} ${shelfHeight}" width="100%" height="100%" style="background-color: #0f172a;">
      <defs>
        <!-- Soft Drop Shadow Filter for Realistic depth -->
        <filter id="shadow" x="-10%" y="-10%" width="120%" height="120%">
          <feDropShadow dx="2" dy="2" stdDeviation="2" flood-color="#000000" flood-opacity="0.6"/>
        </filter>
        <!-- Wooden Shelf Shading Gradient -->
        <linearGradient id="shelfGrad" x1="0%" y1="0%" x2="0%" y2="100%">
          <stop offset="0%" stop-color="#78350f" />
          <stop offset="40%" stop-color="#451a03" />
          <stop offset="100%" stop-color="#1c1917" />
        </linearGradient>
      </defs>
      
      <!-- Background wall texture -->
      <rect width="100%" height="100%" fill="#1e293b" />
      <path d="M 0,40 Q 100,50 200,40 T 400,40" fill="none" stroke="#334155" stroke-width="1" opacity="0.3" />
      <path d="M 0,120 Q 100,110 200,120 T 400,120" fill="none" stroke="#334155" stroke-width="1" opacity="0.3" />
      
      <!-- Ambient light overlay -->
      <radialGradient id="light" cx="50%" cy="10%" r="80%">
        <stop offset="0%" stop-color="#fef08a" stop-opacity="0.1" />
        <stop offset="100%" stop-color="#0f172a" stop-opacity="0" />
      </radialGradient>
      <rect width="100%" height="100%" fill="url(#light)" pointer-events="none" />
      
      <!-- Rendered Books -->
      ${booksMarkup}
      
      <!-- Wooden Shelf Board at Bottom -->
      <rect x="0" y="${shelfHeight - 25}" width="${shelfWidth}" height="18" fill="url(#shelfGrad)" filter="url(#shadow)" />
      <rect x="0" y="${shelfHeight - 7}" width="${shelfWidth}" height="7" fill="#1c1917" />
      
      <!-- Bookstore Tag -->
      <rect x="300" y="${shelfHeight - 21}" width="70" height="10" rx="2" fill="#3b82f6" opacity="0.8" />
      <text x="335" y="${shelfHeight - 13}" font-family="'Inter', sans-serif" font-weight="bold" font-size="6" fill="#ffffff" text-anchor="middle" letter-spacing="0.5">MATCH SELECTION</text>
    </svg>
  `;
}

export const PRESET_SHELVES: PresetShelf[] = [
  {
    id: "scifi",
    name: "Sci-Fi & Innovation Shelf",
    description: "Classic science fiction, cyberpunk, and entrepreneurial ideas.",
    category: "Sci-Fi / Tech",
    imageUrl: "scifi"
  },
  {
    id: "humanities",
    name: "Mind & Humanities Shelf",
    description: "Deep thinking, human history, philosophy, and personal growth.",
    category: "Humanities / Philosophy",
    imageUrl: "humanities"
  },
  {
    id: "classics",
    name: "Literature & Classics Shelf",
    description: "Immortal masterpieces of fiction, dystopian warnings, and fantasy.",
    category: "Classics",
    imageUrl: "classics"
  }
];
