import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  normalizeGoodreadsIdentifier,
  syncGoodreadsReadShelf,
} from "../server/services/goodreadsService";
import { matchDetectedBookToHistory } from "../server/services/readingHistoryMatcher";
import type { ReadingHistoryEntry } from "../server/types";
import { parseGoodreadsCsv } from "../src/utils/goodreadsCsv";
import {
  mergeGoodreadsCsvIntoHistory,
  mergeGoodreadsSyncIntoHistory,
  migrateStoredPreferences,
} from "../src/utils/storageMigration";
import { createApp } from "../server";

describe("Deterministic Reading History Matching", () => {
  const history: ReadingHistoryEntry[] = [
    {
      title: "Dune (Dune, #1)",
      author: "Frank Herbert",
      goodreadsBookId: "44767458",
      userRating: 5,
      shelf: "read",
      source: "goodreads-sync",
    },
    {
      title: "Sapiens: A Brief History of Humankind",
      author: "Yuval Noah Harari",
      goodreadsBookId: "23692271",
      userRating: 4,
      shelf: "read",
      source: "goodreads-sync",
    },
    {
      title: "Kill Bill, Vol. 1",
      author: "Quentin Tarantino",
      shelf: "read",
      source: "manual",
    },
    {
      title: "Project Hail Mary",
      author: "Andy Weir",
      goodreadsBookId: "54493401",
      shelf: "to-read",
      source: "goodreads-csv",
    },
    {
      title: "The Left Hand of Darkness",
      author: "Ursula K. Le Guin",
      shelf: "currently-reading",
      source: "goodreads-csv",
    },
  ];

  it("never marks different books or sequels by the same author as already read", () => {
    const duneMessiah = matchDetectedBookToHistory(
      { title: "Dune Messiah", author: "Frank Herbert" },
      history
    );
    assert.equal(duneMessiah.alreadyRead, false);

    const childrenOfDune = matchDetectedBookToHistory(
      { title: "Children of Dune", author: "Frank Herbert" },
      history
    );
    assert.equal(childrenOfDune.alreadyRead, false);

    const whippingStar = matchDetectedBookToHistory(
      { title: "Whipping Star", author: "Frank Herbert" },
      history
    );
    assert.equal(whippingStar.alreadyRead, false);

    const homoDeus = matchDetectedBookToHistory(
      { title: "Homo Deus: A Brief History of Tomorrow", author: "Yuval Noah Harari" },
      history
    );
    assert.equal(homoDeus.alreadyRead, false);

    const vol2 = matchDetectedBookToHistory(
      { title: "Kill Bill, Vol. 2", author: "Quentin Tarantino" },
      history
    );
    assert.equal(vol2.alreadyRead, false);
  });

  it("matches exact title+author and high-confidence alternate editions of the same work", () => {
    const duneExact = matchDetectedBookToHistory(
      { title: "Dune", author: "F. Herbert" },
      history
    );
    assert.equal(duneExact.alreadyRead, true);
    assert.equal(duneExact.matchedEntry?.userRating, 5);

    const sapiensSpineShort = matchDetectedBookToHistory(
      { title: "Sapiens", author: "Yuval Noah Harari" },
      history
    );
    assert.equal(sapiensSpineShort.alreadyRead, true);
    assert.equal(sapiensSpineShort.matchBasis, "alternate_edition");
  });

  it("keeps to-read and currently-reading shelves distinct from completed already-read books", () => {
    const toReadBook = matchDetectedBookToHistory(
      { title: "Project Hail Mary", author: "Andy Weir" },
      history
    );
    assert.equal(toReadBook.alreadyRead, false);
    assert.equal(toReadBook.onToReadList, true);

    const activeBook = matchDetectedBookToHistory(
      { title: "The Left Hand of Darkness", author: "Ursula K. Le Guin" },
      history
    );
    assert.equal(activeBook.alreadyRead, false);
    assert.equal(activeBook.currentlyReading, true);
  });
});

describe("Goodreads Multi-Page Sync, Validation & Non-Destructive Error Handling", () => {
  it("normalizes Goodreads IDs and URLs while rejecting non-Goodreads hosts", () => {
    assert.equal(
      normalizeGoodreadsIdentifier("81796531-joel-sinofsky"),
      "81796531-joel-sinofsky"
    );
    assert.equal(
      normalizeGoodreadsIdentifier(
        "https://www.goodreads.com/review/list/81796531-joel-sinofsky?ref=nav_mybooks&shelf=read"
      ),
      "81796531-joel-sinofsky"
    );
    assert.equal(
      normalizeGoodreadsIdentifier("https://goodreads.com/user/show/123456-reader"),
      "123456-reader"
    );

    assert.throws(() =>
      normalizeGoodreadsIdentifier("http://127.0.0.1:8080/review/list/12345")
    );
    assert.throws(() =>
      normalizeGoodreadsIdentifier("https://evil.example.com/review/list/12345")
    );
  });

  it("paginates multiple Goodreads HTML pages, extracts ratings/IDs/entities, and stops on repeated-page loops", async () => {
    const page1Html = `
      <html><body>
        <table id="books">
          <tbody>
            <tr class="bookalike review">
              <td class="field title"><div class="value">
                <a href="/book/show/44767458-dune" title="Dune">
                  Dune <span class="darkGreyText">(Dune, #1)</span>
                </a>
              </div></td>
              <td class="field author"><div class="value">
                <a href="/author/show/58.Frank_Herbert">Herbert, Frank</a> *
              </div></td>
              <td class="field rating"><div class="value">
                <span class="staticStars notranslate" title="it was amazing">
                  <span class="staticStar p10"></span>
                  <span class="staticStar p10"></span>
                  <span class="staticStar p10"></span>
                  <span class="staticStar p10"></span>
                  <span class="staticStar p10"></span>
                </span>
              </div></td>
            </tr>
            <tr class="bookalike review">
              <td class="field title"><div class="value">
                <a href="/book/show/28257707-the-subtle-art">
                  Zen &amp; the Art of Motorcycle Maintenance: An Inquiry Into Values
                </a>
              </div></td>
              <td class="field author"><div class="value">
                <a href="/author/show/1">Pirsig, Robert M.</a>
              </div></td>
              <td class="field rating"><div class="value">
                <span class="staticStars notranslate" title="did not like it">
                  <span class="staticStar p10"></span>
                  <span class="staticStar p0"></span>
                </span>
              </div></td>
            </tr>
          </tbody>
        </table>
        <a class="next_page" rel="next" href="/review/list/81796531?page=2&shelf=read">next »</a>
      </body></html>
    `;

    const page2Html = `
      <html><body>
        <table id="books">
          <tbody>
            <tr class="bookalike review">
              <td class="field title"><div class="value">
                <a href="/book/show/999111-ender-s-game">Ender&#39;s Game</a>
              </div></td>
              <td class="field author"><div class="value">
                <a href="/author/show/2">Card, Orson Scott</a>
              </div></td>
              <td class="field rating"><div class="value">
                <span class="staticStars notranslate"></span>
              </div></td>
            </tr>
          </tbody>
        </table>
        <!-- Simulate buggy Goodreads next_page link pointing to a repeated page 3 -->
        <a class="next_page" rel="next" href="/review/list/81796531?page=3&shelf=read">next »</a>
      </body></html>
    `;

    let requestedUrls: string[] = [];
    const result = await syncGoodreadsReadShelf({
      userIdOrUrl:
        "https://www.goodreads.com/review/list/81796531-joel-sinofsky?shelf=read",
      configOverride: { pageDelayMs: 0, maxPages: 10 },
      fetcher: async (url) => {
        requestedUrls.push(url);
        const pageParam = new URL(url).searchParams.get("page");
        if (pageParam === "1") {
          return { ok: true, status: 200, url, html: page1Html };
        }
        // Page 2 and Page 3 return the exact same content -> loop detector must halt after page 3 check!
        return { ok: true, status: 200, url, html: page2Html };
      },
    });

    assert.equal(result.status, "success");
    assert.equal(result.statusLabel, "Successful synchronization");
    assert.equal(result.normalizedUserId, "81796531-joel-sinofsky");
    assert.equal(result.books.length, 3);
    assert.equal(requestedUrls.length, 3, "Loop guard should stop immediately on repeated page");

    assert.equal(result.books[0].title, "Dune");
    assert.equal(result.books[0].author, "Frank Herbert");
    assert.equal(result.books[0].goodreadsBookId, "44767458");
    assert.equal(result.books[0].userRating, 5);

    assert.equal(
      result.books[1].title,
      "Zen & the Art of Motorcycle Maintenance: An Inquiry Into Values"
    );
    assert.equal(result.books[1].userRating, 1);

    assert.equal(result.books[2].title, "Ender's Game");
    assert.equal(result.books[2].userRating, undefined);
  });

  it("reports Partial synchronization when later pagination pages fail and Empty status when a public shelf has zero books", async () => {
    const page1WithNext = `
      <html><body>
        <table id="books"><tbody>
          <tr class="bookalike review">
            <td class="field title"><div class="value"><a href="/book/show/101-foundation">Foundation</a></div></td>
            <td class="field author"><div class="value"><a href="/author/show/9">Asimov, Isaac</a></div></td>
          </tr>
        </tbody></table>
        <a class="next_page" rel="next" href="/review/list/123?page=2&shelf=read">next »</a>
      </body></html>
    `;

    const partialRes = await syncGoodreadsReadShelf({
      userIdOrUrl: "123-isaac",
      configOverride: { pageDelayMs: 0 },
      fetcher: async (url) => {
        const pageParam = new URL(url).searchParams.get("page");
        if (pageParam === "1") {
          return { ok: true, status: 200, url, html: page1WithNext };
        }
        return { ok: false, status: 429, url, html: "Rate limited" };
      },
    });

    assert.equal(partialRes.status, "partial");
    assert.equal(partialRes.statusLabel, "Partial synchronization");
    assert.equal(partialRes.books.length, 1);

    const emptyRes = await syncGoodreadsReadShelf({
      userIdOrUrl: "456-newuser",
      configOverride: { pageDelayMs: 0 },
      fetcher: async (url) => ({
        ok: true,
        status: 200,
        url,
        html: `<html><body><table id="books"><tbody></tbody></table><div id="noBooksMessage">No matching items!</div></body></html>`,
      }),
    });

    assert.equal(emptyRes.status, "empty");
    assert.equal(emptyRes.statusLabel, "No reading history available");
    assert.equal(emptyRes.books.length, 0);
  });

  it("falls back to Goodreads official public shelf widget when review/list returns HTTP 202 WAF challenge", async () => {
    const widgetJs = `  var widget_code = '  <div class=\\"gr_custom_container_ss_date_d\\">\\n    <div class=\\"gr_custom_each_container_ss_date_d\\">\\n      <div class=\\"gr_custom_book_container_ss_date_d\\"><a title=\\"Before They Are Hanged\\" href=\\"https://www.goodreads.com/review/show/1\\"><img src=\\"https://i.gr-assets.com/images/S/compressed.photo.goodreads.com/books/1737810948l/902715._SY75_.jpg\\" /><\\/a><\\/div>\\n      <div class=\\"gr_custom_rating_ss_date_d\\"><span class=\\"staticStars\\"><img src=\\"https://s.gr-assets.com/images/layout/gr_flat_red_star_active.png\\" /><img src=\\"https://s.gr-assets.com/images/layout/gr_flat_red_star_active.png\\" /><img src=\\"https://s.gr-assets.com/images/layout/gr_flat_red_star_active.png\\" /><img src=\\"https://s.gr-assets.com/images/layout/gr_flat_red_star_active.png\\" /><img src=\\"https://s.gr-assets.com/images/layout/gr_flat_red_star_inactive.png\\" /><\\/span><\\/div>\\n      <div class=\\"gr_custom_title_ss_date_d\\"><a href=\\"https://www.goodreads.com/review/show/1\\">Before They Are Hanged<\\/a><\\/div>\\n      <div class=\\"gr_custom_author_ss_date_d\\">by <a href=\\"https://www.goodreads.com/author/show/276660\\">Joe  Abercrombie<\\/a><\\/div>\\n    <\\/div>\\n    <div class=\\"gr_custom_each_container_ss_date_d\\">\\n      <div class=\\"gr_custom_book_container_ss_date_d\\"><a title=\\"Last Argument of Kings\\" href=\\"https://www.goodreads.com/review/show/2\\"><img src=\\"https://i.gr-assets.com/images/S/compressed.photo.goodreads.com/books/1737810948l/944076._SY75_.jpg\\" /><\\/a><\\/div>\\n      <div class=\\"gr_custom_rating_ss_date_d\\"><span class=\\"staticStars\\"><img src=\\"https://s.gr-assets.com/images/layout/gr_flat_red_star_active.png\\" /><img src=\\"https://s.gr-assets.com/images/layout/gr_flat_red_star_active.png\\" /><img src=\\"https://s.gr-assets.com/images/layout/gr_flat_red_star_active.png\\" /><img src=\\"https://s.gr-assets.com/images/layout/gr_flat_red_star_active.png\\" /><img src=\\"https://s.gr-assets.com/images/layout/gr_flat_red_star_50pct.png\\" /><\\/span><\\/div>\\n      <div class=\\"gr_custom_title_ss_date_d\\"><a href=\\"https://www.goodreads.com/review/show/2\\">Last Argument of Kings<\\/a><\\/div>\\n      <div class=\\"gr_custom_author_ss_date_d\\">by <a href=\\"https://www.goodreads.com/author/show/276660\\">Joe Abercrombie<\\/a><\\/div>\\n    <\\/div>\\n  <\\/div>\\n'\n  var widget_div = document.getElementById('gr_custom_widget_ss_date_d')`;

    const res = await syncGoodreadsReadShelf({
      userIdOrUrl: "81796531-joel-sinofsky",
      configOverride: { pageDelayMs: 0 },
      fetcher: async (url) => {
        if (url.includes("/review/list/")) {
          return {
            ok: true,
            status: 202,
            url,
            html: "<script>window.awsWafCookieDomainList = [];</script>",
          };
        }
        return { ok: true, status: 200, url, html: widgetJs };
      },
    });

    assert.equal(res.status, "success");
    assert.equal(res.books.length, 2);
    assert.equal(res.books[0].title, "Before They Are Hanged");
    assert.equal(res.books[0].author, "Joe Abercrombie");
    assert.equal(res.books[0].goodreadsBookId, "902715");
    assert.equal(res.books[0].userRating, 4);
    assert.equal(res.books[1].title, "Last Argument of Kings");
    assert.equal(res.books[1].goodreadsBookId, "944076");
    assert.equal(res.books[1].userRating, undefined, "Half-star average fallback must remain unrated");
  });

  it("never returns hardcoded fallback books on failure and preserves existing saved history", async () => {
    const failedResult = await syncGoodreadsReadShelf({
      userIdOrUrl: "81796531-joel-sinofsky",
      configOverride: { pageDelayMs: 0 },
      fetcher: async (url) => ({
        ok: false,
        status: 503,
        url,
        html: "Service Unavailable",
      }),
    });

    assert.equal(failedResult.status, "failed");
    assert.equal(failedResult.statusLabel, "Failed synchronization");
    assert.equal(
      failedResult.books.length,
      0,
      "Failed sync must return 0 fabricated fallback books"
    );

    const existingHistory: ReadingHistoryEntry[] = [
      {
        title: "My Custom Saved Book",
        author: "Jane Doe",
        shelf: "read",
        source: "manual",
      },
      {
        title: "Previously Synced Book",
        author: "John Smith",
        shelf: "read",
        source: "goodreads-sync",
      },
    ];

    const afterFailedMerge = mergeGoodreadsSyncIntoHistory({
      existingHistory,
      incomingBooks: failedResult.books,
      syncStatus: failedResult.status,
    });

    assert.deepEqual(
      afterFailedMerge,
      existingHistory,
      "Existing reading history must remain completely intact after a failed sync"
    );
  });
});

describe("Goodreads CSV Import & Legacy LocalStorage Migration", () => {
  it("parses Goodreads CSV exports with quoted commas, ratings, and distinct shelves while preserving manual books", () => {
    const sampleCsv = [
      "Book Id,Title,Author,Additional Authors,ISBN,My Rating,Exclusive Shelf,Private Notes,My Review",
      '44767458,"Dune (Dune, #1)",Frank Herbert,,"=""0441172717""",5,read,"Secret personal note","Loved ""Dune"", especially on reread!"',
      '54493401,"Project Hail Mary",Andy Weir,,"=""0593135202""",0,to-read,"",""',
      '1885,"Pride &amp; Prejudice",Jane Austen,,"=""0141439518""",2,read,"",""',
      '9912,"Hyperion",Dan Simmons,,"",0,currently-reading,"",""',
    ].join("\r\n");

    const parsed = parseGoodreadsCsv(sampleCsv);
    assert.equal(parsed.entries.length, 4);
    assert.equal(parsed.readCount, 2);
    assert.equal(parsed.toReadCount, 1);
    assert.equal(parsed.currentlyReadingCount, 1);

    const pride = parsed.entries.find((e) => e.goodreadsBookId === "1885")!;
    assert.equal(pride.title, "Pride & Prejudice");
    assert.equal(pride.userRating, 2);
    assert.equal(pride.shelf, "read");

    const existingManual: ReadingHistoryEntry[] = [
      {
        title: "Gödel, Escher, Bach",
        author: "Douglas Hofstadter",
        shelf: "read",
        source: "manual",
      },
    ];

    const merged = mergeGoodreadsCsvIntoHistory({
      existingHistory: existingManual,
      csvEntries: parsed.entries,
    });

    assert.equal(merged.length, 5);
    assert.ok(
      merged.some((b) => b.title === "Gödel, Escher, Bach" && b.source === "manual"),
      "Manual entries must be preserved during CSV import"
    );
  });

  it("migrates legacy string[] readBooks in localStorage preferences without data loss", () => {
    const legacyStored = {
      goodreadsUserId: "81796531-joel-sinofsky",
      favoriteGenres: ["Sci-Fi", "History"],
      readBooks: ["The Dispossessed", "A Fire Upon the Deep"],
      notes: "Character-driven stories",
    };

    const { preferences, didMigrate } = migrateStoredPreferences(legacyStored);
    assert.equal(didMigrate, true);
    assert.equal(preferences.readingHistory.length, 2);
    assert.equal(preferences.readingHistory[0].title, "The Dispossessed");
    assert.equal(preferences.readingHistory[0].shelf, "read");
    assert.deepEqual(preferences.readBooks, [
      "The Dispossessed",
      "A Fire Upon the Deep",
    ]);
  });
});

describe("Codebase Integrity: Purchasing Removal, Delay Removal & API Endpoints", () => {
  it("verifies purchasing UI, simulated cart alerts, and artificial scan delays are completely removed from frontend code", () => {
    const appSource = fs.readFileSync(
      path.join(process.cwd(), "src", "App.tsx"),
      "utf8"
    );

    assert.equal(/Buy This Book/i.test(appSource), false);
    assert.equal(/Buy Book/i.test(appSource), false);
    assert.equal(/simulated purchase/i.test(appSource), false);
    assert.equal(/bookstore cart/i.test(appSource), false);
    assert.equal(/btn-buy-top/.test(appSource), false);
    assert.equal(/btn-purchase-/.test(appSource), false);
    assert.equal(/\balert\s*\(/.test(appSource), false);
    assert.equal(/addTerminalLog\s*\(/.test(appSource), false);
  });

  it("verifies API health and input validation routes respond cleanly", async () => {
    const app = createApp();
    const server = app.listen(0);
    try {
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      const baseUrl = `http://127.0.0.1:${port}`;

      const healthRes = await fetch(`${baseUrl}/api/health`);
      assert.equal(healthRes.status, 200);
      const healthJson = await healthRes.json();
      assert.equal(healthJson.status, "ok");

      const badGoodreadsRes = await fetch(
        `${baseUrl}/api/goodreads-books?userId=${encodeURIComponent(
          "https://evil.example.com/123"
        )}`
      );
      assert.equal(badGoodreadsRes.status, 400);
      const badGoodreadsJson = await badGoodreadsRes.json();
      assert.equal(badGoodreadsJson.status, "failed");
      assert.deepEqual(badGoodreadsJson.books, []);

      const badScanRes = await fetch(`${baseUrl}/api/scan-bookshelf`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
      assert.equal(badScanRes.status, 400);
    } finally {
      server.close();
    }
  });
});
