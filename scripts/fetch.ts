import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { Octokit } from "@octokit/rest";
import { graphql } from "@octokit/graphql";

// Load configuration
const USERNAME = "Gagandeeprai";
const TZ_OFFSET = parseFloat(process.env.TIMEZONE_OFFSET || "5.5"); // IST Default
const CACHE_DIR = path.join(process.cwd(), "cache");
const CACHE_FILE = path.join(CACHE_DIR, "analytics.json");

interface UserProfile {
  name: string;
  login: string;
  followers: number;
  following: number;
  starsGiven: number;
  starsReceived: number;
  publicRepos: number;
  totalCommits: number;
  totalIssues: number;
  totalPRs: number;
}

interface LanguageInfo {
  name: string;
  color: string;
  bytes: number;
  percentage: number;
}

interface AnalyticsDatabase {
  lastUpdated: string;
  user: UserProfile;
  languages: LanguageInfo[];
  contributions: Record<string, number>; // date YYYY-MM-DD -> count
  calendar: {
    weeks: Array<{
      contributionDays: Array<{
        date: string;
        contributionCount: number;
        contributionLevel: number;
      }>;
    }>;
    months: Array<{
      name: string;
      year: number;
      firstDay: string;
      totalWeeks: number;
    }>;
  };
  productiveTime: Record<number, number>; // hour 0-23 -> count
}


export interface CalendarDayInput {
  date: string;
  contributionCount: number;
  contributionLevel?: string | number;
}

export interface CalendarWeekInput {
  contributionDays?: CalendarDayInput[];
}

export type GraphqlClient = (query: string, variables?: Record<string, unknown>) => Promise<any>;

const REPOSITORY_FIELDS = `
  name
  isFork
  isArchived
  isPrivate
  stargazerCount
  forkCount
  languages(first: 100, orderBy: {field: SIZE, direction: DESC}) {
    pageInfo {
      hasNextPage
      endCursor
    }
    edges {
      size
      node {
        name
        color
      }
    }
  }
`;

const INITIAL_PROFILE_QUERY = `
  query($username: String!) {
    user(login: $username) {
      name
      login
      followers { totalCount }
      following { totalCount }
      starredRepositories { totalCount }
      repositories(first: 100, ownerAffiliations: OWNER, orderBy: {field: CREATED_AT, direction: DESC}) {
        pageInfo {
          hasNextPage
          endCursor
        }
        nodes {
          ${REPOSITORY_FIELDS}
        }
      }
      contributionsCollection {
        contributionCalendar {
          totalContributions
          weeks {
            contributionDays {
              date
              contributionCount
              contributionLevel
            }
          }
          months {
            name
            year
            firstDay
            totalWeeks
          }
        }
      }
    }
  }
`;

const REPOS_PAGE_QUERY = `
  query($username: String!, $repoCursor: String!) {
    user(login: $username) {
      repositories(first: 100, after: $repoCursor, ownerAffiliations: OWNER, orderBy: {field: CREATED_AT, direction: DESC}) {
        pageInfo {
          hasNextPage
          endCursor
        }
        nodes {
          ${REPOSITORY_FIELDS}
        }
      }
    }
  }
`;

const REPO_LANGUAGES_PAGE_QUERY = `
  query($owner: String!, $name: String!, $langCursor: String!) {
    repository(owner: $owner, name: $name) {
      languages(first: 100, after: $langCursor, orderBy: {field: SIZE, direction: DESC}) {
        pageInfo {
          hasNextPage
          endCursor
        }
        edges {
          size
          node {
            name
            color
          }
        }
      }
    }
  }
`;

/**
 * Fetch user profile, contribution calendar, all owned repositories (paginated),
 * and all language edges for active non-fork repositories.
 */
export async function fetchProfileAndRepositories(
  graphqlClient: GraphqlClient,
  username: string
): Promise<{ userNode: any; repoNodes: any[] }> {
  const initialResponse: any = await graphqlClient(INITIAL_PROFILE_QUERY, { username });
  const userNode = initialResponse.user;
  const repoNodes: any[] = [...(userNode.repositories?.nodes || [])];
  let repoPageInfo = userNode.repositories?.pageInfo;

  while (repoPageInfo?.hasNextPage && repoPageInfo?.endCursor) {
    const nextPage: any = await graphqlClient(REPOS_PAGE_QUERY, {
      username,
      repoCursor: repoPageInfo.endCursor,
    });
    const nextRepos = nextPage?.user?.repositories;
    repoNodes.push(...(nextRepos?.nodes || []));
    repoPageInfo = nextRepos?.pageInfo;
  }

  for (const repo of repoNodes) {
    if (repo.isFork || repo.isArchived) continue;
    let langPageInfo = repo.languages?.pageInfo;
    const langEdges = [...(repo.languages?.edges || [])];

    while (langPageInfo?.hasNextPage && langPageInfo?.endCursor) {
      const nextLangPage: any = await graphqlClient(REPO_LANGUAGES_PAGE_QUERY, {
        owner: username,
        name: repo.name,
        langCursor: langPageInfo.endCursor,
      });
      const nextLangs = nextLangPage?.repository?.languages;
      langEdges.push(...(nextLangs?.edges || []));
      langPageInfo = nextLangs?.pageInfo;
    }

    repo.languages = {
      ...(repo.languages || {}),
      edges: langEdges,
    };
  }

  return { userNode, repoNodes };
}

/**
 * Aggregate stars received, public repository count, and language byte percentages.
 */
export function aggregateRepositoryStats(repoNodes: any[]): {
  languages: LanguageInfo[];
  starsReceived: number;
  publicRepos: number;
} {
  const languageBytes: Record<string, { color: string; bytes: number }> = {};
  let totalLanguageBytes = 0;
  let starsReceived = 0;
  let publicRepos = 0;

  for (const repo of repoNodes) {
    if (!repo.isFork) {
      starsReceived += repo.stargazerCount || 0;
      if (!repo.isPrivate) {
        publicRepos += 1;
      }
    }

    // Aggregate languages only for active, owned repositories
    if (repo.isFork || repo.isArchived) continue;

    const langEdges = repo.languages?.edges || [];
    for (const edge of langEdges) {
      const name = edge.node.name;
      const color = edge.node.color || "#cccccc";
      const size = edge.size || 0;

      if (!languageBytes[name]) {
        languageBytes[name] = { color, bytes: 0 };
      }
      languageBytes[name].bytes += size;
      totalLanguageBytes += size;
    }
  }

  const languages: LanguageInfo[] = Object.keys(languageBytes)
    .map((name) => {
      const info = languageBytes[name];
      return {
        name,
        color: info.color,
        bytes: info.bytes,
        percentage: totalLanguageBytes > 0 ? (info.bytes / totalLanguageBytes) * 100 : 0,
      };
    })
    .sort((a, b) => b.bytes - a.bytes);

  return { languages, starsReceived, publicRepos };
}

/**
 * Read existing cached daily contributions without failing on missing or corrupt files.
 */
export function readCachedContributions(cacheFile: string): Record<string, number> {
  if (!fs.existsSync(cacheFile)) {
    return {};
  }

  try {
    const cachedDb: Partial<AnalyticsDatabase> = JSON.parse(fs.readFileSync(cacheFile, "utf-8"));
    return cachedDb.contributions || {};
  } catch {
    console.warn("Could not read analytics cache database, starting fresh.");
    return {};
  }
}

/**
 * Merge returned calendar days into existing contributions.
 * On rebuild, preserves cached dates strictly older than the returned window
 * while reconciling dates from the start of the returned window onward.
 */
export function mergeContributions(
  existingContributions: Record<string, number>,
  calendarWeeks: CalendarWeekInput[],
  isRebuild: boolean
): Record<string, number> {
  const returnedDays: CalendarDayInput[] = [];
  for (const week of calendarWeeks) {
    for (const day of week.contributionDays || []) {
      returnedDays.push(day);
    }
  }

  let earliestReturnedDate: string | null = null;
  for (const day of returnedDays) {
    if (earliestReturnedDate === null || day.date < earliestReturnedDate) {
      earliestReturnedDate = day.date;
    }
  }

  const merged: Record<string, number> = {};

  for (const [date, count] of Object.entries(existingContributions)) {
    if (earliestReturnedDate === null || !isRebuild || date < earliestReturnedDate) {
      merged[date] = count;
    }
  }

  for (const day of returnedDays) {
    merged[day.date] = day.contributionCount;
  }

  return Object.fromEntries(
    Object.entries(merged).sort(([a], [b]) => a.localeCompare(b))
  );
}

async function run() {
  if (!fs.existsSync(CACHE_DIR)) {
    fs.mkdirSync(CACHE_DIR, { recursive: true });
  }

  const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
  if (!token) {
    console.error("Error: GITHUB_TOKEN or GH_TOKEN environment variable is required.");
    process.exit(1);
  }

  const octokit = new Octokit({ auth: token });
  const graphqlWithAuth = graphql.defaults({
    headers: {
      authorization: `token ${token}`,
    },
  });

  console.log(`Starting fetch pipeline for user: ${USERNAME} (TZ Offset: ${TZ_OFFSET})`);

  try {
    // 1. Fetch main GraphQL bundle (user profile, paginated repos, and recent contributions calendar)
    console.log("Fetching profile, repository, and calendar details via GraphQL...");
    const { userNode, repoNodes } = await fetchProfileAndRepositories(graphqlWithAuth, USERNAME);

    // 2. Fetch all-time issues and PRs via GraphQL search (exceeds individual collection limits)
    console.log("Fetching all-time PR and Issue counts via Search API...");
    const prSearch: any = await graphqlWithAuth(`
      query($query: String!) {
        search(query: $query, type: ISSUE, first: 1) {
          issueCount
        }
      }
    `, { query: `author:${USERNAME} type:pr` });

    const issueSearch: any = await graphqlWithAuth(`
      query($query: String!) {
        search(query: $query, type: ISSUE, first: 1) {
          issueCount
        }
      }
    `, { query: `author:${USERNAME} type:issue` });

    // 3. Fetch all-time commit counts using REST search API (most robust and reliable method)
    console.log("Fetching all-time Commits via REST Search API...");
    let totalCommits = 0;
    try {
      const commitSearchRes = await octokit.rest.search.commits({
        q: `author:${USERNAME}`,
      });
      totalCommits = commitSearchRes.data.total_count;
    } catch (err) {
      console.warn("Failed to fetch all-time commits count via Search API. Falling back to contribution calendar total.", err);
      totalCommits = userNode.contributionsCollection.contributionCalendar.totalContributions;
    }

    // 4. Parse Repository Languages & Stars (calculate total bytes, exclude forks and archived repositories)
    console.log("Analyzing language sizes across non-fork, non-archived repositories...");
    const { languages, starsReceived, publicRepos } = aggregateRepositoryStats(repoNodes);

    // 5. Consolidate and Merge Contributions Calendar with existing local cache database
    console.log("Processing and caching daily contributions calendar...");
    const isRebuild = process.argv.includes("--rebuild");
    const existingContributions = readCachedContributions(CACHE_FILE);

    if (isRebuild) {
      console.log("Rebuild flag active. Refreshing returned calendar window while preserving older cached history.");
    }

    const calendarWeeks = userNode.contributionsCollection.contributionCalendar.weeks || [];
    const contributionsCache = mergeContributions(existingContributions, calendarWeeks, isRebuild);

    // 6. Approximate Productive Time (commit/event distribution by hour)
    console.log("Approximating productive hours from user event timeline...");
    const productiveTime: Record<number, number> = {};
    for (let i = 0; i < 24; i++) productiveTime[i] = 0;

    try {
      const eventsRes = await octokit.rest.activity.listPublicEventsForUser({
        username: USERNAME,
        per_page: 100,
      });

      eventsRes.data.forEach((evt) => {
        if (evt.type === "PushEvent" && evt.created_at) {
          const dt = new Date(evt.created_at);
          // Convert to local time based on offset
          const utcTime = dt.getTime() + dt.getTimezoneOffset() * 60000;
          const localTime = new Date(utcTime + 3600000 * TZ_OFFSET);
          const hour = localTime.getHours();
          // Count commits inside push event or default to 1
          const commitCount = (evt.payload as any)?.commits?.length || 1;
          productiveTime[hour] = (productiveTime[hour] || 0) + commitCount;
        }
      });
    } catch (err) {
      console.warn("Could not retrieve user events for productive time calculation, writing zero counts.", err);
    }

    // Construct profile database object
    const userProfile: UserProfile = {
      name: userNode.name || USERNAME,
      login: userNode.login,
      followers: userNode.followers.totalCount,
      following: userNode.following.totalCount,
      starsGiven: userNode.starredRepositories.totalCount,
      starsReceived,
      publicRepos,
      totalCommits,
      totalIssues: issueSearch.search.issueCount,
      totalPRs: prSearch.search.issueCount,
    };

    const finalDatabase: AnalyticsDatabase = {
      lastUpdated: new Date().toISOString(),
      user: userProfile,
      languages,
      contributions: contributionsCache,
      calendar: {
        weeks: calendarWeeks.map((week: any) => ({
          contributionDays: (week.contributionDays || []).map((day: any) => ({
            date: day.date,
            contributionCount: day.contributionCount,
            contributionLevel: day.contributionLevel === "NONE" ? 0 :
                               day.contributionLevel === "FIRST_QUARTILE" ? 1 :
                               day.contributionLevel === "SECOND_QUARTILE" ? 2 :
                               day.contributionLevel === "THIRD_QUARTILE" ? 3 : 4
          }))
        })),
        months: (userNode.contributionsCollection.contributionCalendar.months || []).map((m: any) => ({
          name: m.name,
          year: m.year,
          firstDay: m.firstDay,
          totalWeeks: m.totalWeeks
        }))
      },
      productiveTime,
    };

    // Save database
    fs.writeFileSync(CACHE_FILE, JSON.stringify(finalDatabase, null, 2), "utf-8");
    console.log(`Successfully harvested profile analytics database. Saved to ${CACHE_FILE}`);
  } catch (error) {
    console.error("Execution failed during data fetching workflow:", error);
    process.exit(1);
  }
}

function isMainModule(): boolean {
  const entryPath = process.argv[1];
  if (!entryPath) return false;
  try {
    return fs.realpathSync(entryPath) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMainModule()) {
  run();
}
