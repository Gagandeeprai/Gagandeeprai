import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  aggregateRepositoryStats,
  fetchProfileAndRepositories,
  mergeContributions,
  readCachedContributions,
} from "./fetch.js";

test("rebuild preserves cached contribution history older than returned window while reconciling returned window", () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "analytics-cache-"));
  const cacheFile = path.join(tempDir, "analytics.json");

  try {
    fs.writeFileSync(
      cacheFile,
      JSON.stringify({
        contributions: {
          "2024-11-10": 4,
          "2025-07-05": 2,
          "2025-07-06": 5,
          "2025-07-07": 6, // force-pushed to 0 in GitHub response
          "2025-07-08": 9, // stale entry in returned window omitted by GitHub
        },
      }),
      "utf-8"
    );

    const existing = readCachedContributions(cacheFile);
    const merged = mergeContributions(
      existing,
      [
        {
          contributionDays: [
            { date: "2025-07-06", contributionCount: 5 },
            { date: "2025-07-07", contributionCount: 0 },
            { date: "2025-07-09", contributionCount: 3 },
          ],
        },
      ],
      true
    );

    assert.deepEqual(merged, {
      "2024-11-10": 4,
      "2025-07-05": 2,
      "2025-07-06": 5,
      "2025-07-07": 0,
      "2025-07-09": 3,
    });
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test("incremental merge refreshes recent dates including decreased counts while keeping history", () => {
  const merged = mergeContributions(
    {
      "2025-01-01": 8,
      "2026-07-01": 5,
      "2026-07-02": 4,
    },
    [
      {
        contributionDays: [
          { date: "2026-07-01", contributionCount: 2 },
          { date: "2026-07-02", contributionCount: 0 },
          { date: "2026-07-03", contributionCount: 7 },
        ],
      },
    ],
    false
  );

  assert.deepEqual(merged, {
    "2025-01-01": 8,
    "2026-07-01": 2,
    "2026-07-02": 0,
    "2026-07-03": 7,
  });
});

test("rebuild preserves existing cached history if returned calendar is empty", () => {
  const merged = mergeContributions(
    {
      "2025-01-01": 8,
      "2025-01-02": 3,
    },
    [],
    true
  );

  assert.deepEqual(merged, {
    "2025-01-01": 8,
    "2025-01-02": 3,
  });
});

test("repository and language pagination aggregate all languages and exclude private repos from publicRepos", async () => {
  const queries: Array<{ query: string; variables?: Record<string, unknown> }> = [];

  const firstElevenLanguages = Array.from({ length: 11 }, (_, idx) => ({
    size: (12 - idx) * 100,
    node: { name: `Lang${idx + 1}`, color: `#00000${idx % 10}` },
  }));

  const mockGraphql = async (query: string, variables?: Record<string, unknown>) => {
    queries.push({ query, variables });

    if (!variables?.repoCursor && !variables?.langCursor) {
      assert.match(query, /\bisPrivate\b/);
      assert.match(query, /languages\(first:\s*100\b/);

      return {
        user: {
          name: "Test User",
          login: "testuser",
          followers: { totalCount: 10 },
          following: { totalCount: 5 },
          starredRepositories: { totalCount: 20 },
          repositories: {
            pageInfo: { hasNextPage: true, endCursor: "repo-cursor-1" },
            nodes: [
              {
                name: "polyglot-public",
                isFork: false,
                isArchived: false,
                isPrivate: false,
                stargazerCount: 12,
                forkCount: 2,
                languages: {
                  pageInfo: { hasNextPage: true, endCursor: "lang-cursor-1" },
                  edges: firstElevenLanguages,
                },
              },
              {
                name: "secret-repo",
                isFork: false,
                isArchived: false,
                isPrivate: true,
                stargazerCount: 10,
                forkCount: 0,
                languages: {
                  pageInfo: { hasNextPage: false, endCursor: null },
                  edges: [{ size: 500, node: { name: "Rust", color: "#dea584" } }],
                },
              },
            ],
          },
          contributionsCollection: {
            contributionCalendar: { totalContributions: 0, weeks: [], months: [] },
          },
        },
      };
    }

    if (variables?.repoCursor === "repo-cursor-1") {
      return {
        user: {
          repositories: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: [
              {
                name: "forked-repo",
                isFork: true,
                isArchived: false,
                isPrivate: false,
                stargazerCount: 99,
                forkCount: 0,
                languages: {
                  pageInfo: { hasNextPage: false, endCursor: null },
                  edges: [{ size: 10000, node: { name: "IgnoredForkLang", color: "#111111" } }],
                },
              },
              {
                name: "archived-public-repo",
                isFork: false,
                isArchived: true,
                isPrivate: false,
                stargazerCount: 5,
                forkCount: 0,
                languages: {
                  pageInfo: { hasNextPage: false, endCursor: null },
                  edges: [{ size: 10000, node: { name: "IgnoredArchivedLang", color: "#222222" } }],
                },
              },
              {
                name: "second-page-public",
                isFork: false,
                isArchived: false,
                isPrivate: false,
                stargazerCount: 8,
                forkCount: 1,
                languages: {
                  pageInfo: { hasNextPage: false, endCursor: null },
                  edges: [{ size: 1000, node: { name: "Rust", color: "#dea584" } }],
                },
              },
            ],
          },
        },
      };
    }

    if (variables?.langCursor === "lang-cursor-1") {
      assert.equal(variables.owner, "testuser");
      assert.equal(variables.name, "polyglot-public");
      return {
        repository: {
          languages: {
            pageInfo: { hasNextPage: false, endCursor: null },
            edges: [{ size: 100, node: { name: "Lang12", color: "#abcdef" } }],
          },
        },
      };
    }

    throw new Error(`Unexpected GraphQL call: ${JSON.stringify(variables)}`);
  };

  const { repoNodes } = await fetchProfileAndRepositories(mockGraphql, "testuser");
  const stats = aggregateRepositoryStats(repoNodes);

  assert.equal(queries.length, 3);
  assert.equal(repoNodes.length, 5);
  // public non-fork repos: polyglot-public, archived-public-repo, second-page-public
  assert.equal(stats.publicRepos, 3);
  // starsReceived keeps existing visibility scope (all non-fork repos: 12 + 10 + 5 + 8)
  assert.equal(stats.starsReceived, 35);

  const langMap = new Map(stats.languages.map((l) => [l.name, l.bytes]));
  assert.equal(langMap.get("Lang1"), 1200);
  assert.equal(langMap.get("Lang11"), 200);
  assert.equal(langMap.get("Lang12"), 100);
  assert.equal(langMap.get("Rust"), 1500);
  assert.equal(langMap.has("IgnoredForkLang"), false);
  assert.equal(langMap.has("IgnoredArchivedLang"), false);
});
