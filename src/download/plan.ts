import { DEFAULT_DOWNLOAD_DIR, type DownloadRecord, type FileSource } from "../types";

/** Moodle logs every check of a file item as a view, so do not hammer it. */
const PARALLEL_CHECKS = 4;
const CHECK_TIMEOUT_MS = 20_000;
const MAX_SEGMENT_LENGTH = 100;

export interface DownloadJob {
  /** Key in DownloadRecord.files. */
  key: string;
  url: string;
  /** Path relative to the download folder. */
  path: string;
  fingerprint: string;
  status: "new" | "changed";
  /** Set for a file inside a folder item. */
  folder?: string;
}

export interface DownloadPlan {
  jobs: DownloadJob[];
  /** Files on Moodle that are already downloaded and unchanged. */
  current: number;
  /** Items that could not be checked. */
  unchecked: number;
  /** Folder cmid to the revision seen during the check; only folders whose files could all be checked. */
  folderRevisions: Record<string, string>;
}

/** Makes a name safe as one path segment on Windows, macOS and Linux. */
export function safeSegment(name: string, fallback = "untitled"): string {
  const cleaned = name
    .replace(/[<>:"/\\|?*~\u0000-\u001f\u007f]/g, "_")
    .replace(/\s+/g, " ")
    .replace(/^[. ]+|[. ]+$/g, "");
  if (cleaned.length <= MAX_SEGMENT_LENGTH) return cleaned || fallback;
  const dot = cleaned.lastIndexOf(".");
  const ext = dot > 0 && cleaned.length - dot <= 10 ? cleaned.slice(dot) : "";
  return cleaned.slice(0, MAX_SEGMENT_LENGTH - ext.length).trimEnd() + ext;
}

/**
 * Cleans a folder the user typed ("Uni\\WS 26/Moodle/") into a path relative to
 * the download folder. May be empty: course folders then sit directly in it.
 */
export function cleanDownloadDir(input: string): string {
  return input.split(/[/\\]/).map((s) => safeSegment(s, "")).filter(Boolean).join("/");
}

/** The folder a course's files go to, relative to the download folder. */
export function courseDownloadDir(setting: string | undefined, courseName: string, courseId: number): string {
  const course = safeSegment(courseName, `course-${courseId}`);
  const base = cleanDownloadDir(setting ?? DEFAULT_DOWNLOAD_DIR);
  return base ? `${base}/${course}` : course;
}

function decode(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

async function request(url: string, method: "HEAD" | "GET"): Promise<Response | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), CHECK_TIMEOUT_MS);
  try {
    const res = await fetch(url, { method, credentials: "include", signal: controller.signal });
    return res.ok ? res : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** Changes whenever the file's content does: Moodle's ETag is a hash of the content. */
function fingerprintOf(res: Response): string {
  return res.headers.get("etag") || res.headers.get("last-modified") || new URL(res.url).pathname;
}

interface RemoteFile {
  key: string;
  url: string;
  fingerprint: string;
  /** File name as Moodle has it, not yet sanitized. */
  filename: string;
  folder?: string;
}

/** Follows a file item to the file behind it without downloading it. */
async function checkResource(origin: string, source: FileSource): Promise<RemoteFile | null> {
  const res = await request(`${origin}/mod/resource/view.php?id=${source.cmid}&redirect=1`, "HEAD");
  if (!res) return null;
  const url = new URL(res.url);
  // Anything else is a page about the file (restricted, missing, login), not the file.
  if (!url.pathname.includes("/pluginfile.php/")) return null;
  const filename = decode(url.pathname.split("/").pop() ?? "") || source.name;
  return { key: String(source.cmid), url: res.url, fingerprint: fingerprintOf(res), filename };
}

interface FolderListing {
  revision: string;
  files: Array<{ key: string; url: string; filename: string }>;
}

/** Reads a folder item's page for its file links: .../mod_folder/content/<revision>/<path>. */
async function listFolder(origin: string, source: FileSource): Promise<FolderListing | null> {
  const res = await request(`${origin}/mod/folder/view.php?id=${source.cmid}`, "GET");
  if (!res) return null;
  const doc = new DOMParser().parseFromString(await res.text(), "text/html");
  // A folder shown inline redirects to the course page, which may hold several folders.
  const scope = doc.querySelector(`li.activity[data-id="${source.cmid}"]`) ?? doc;
  const listing: FolderListing = { revision: "", files: [] };
  const seen = new Set<string>();
  for (const a of scope.querySelectorAll<HTMLAnchorElement>('a[href*="/mod_folder/content/"]')) {
    let url: URL;
    try {
      url = new URL(a.getAttribute("href") ?? "", origin);
    } catch {
      continue;
    }
    const match = /\/pluginfile\.php\/\d+\/mod_folder\/content\/(\d+)\/(.+)$/.exec(url.pathname);
    if (url.origin !== origin || !match || seen.has(url.pathname)) continue;
    seen.add(url.pathname);
    listing.revision = match[1]!;
    const inner = match[2]!.split("/").map(decode);
    listing.files.push({ key: `${source.cmid}/${inner.join("/")}`, url: url.href, filename: inner.at(-1)! });
  }
  return listing;
}

async function checkFolder(
  origin: string,
  source: FileSource,
  record: DownloadRecord,
): Promise<{ revision: string; files: RemoteFile[]; current: number; unchecked: number } | null> {
  const listing = await listFolder(origin, source);
  if (!listing) return null;
  const folder = String(source.cmid);
  // Moodle bumps the revision on every change to the folder, so an unchanged
  // revision with every file on record needs no per-file check.
  if (record.folders[folder] === listing.revision && listing.files.every((f) => f.key in record.files)) {
    return { revision: listing.revision, files: [], current: listing.files.length, unchecked: 0 };
  }
  const files: RemoteFile[] = [];
  let unchecked = 0;
  await pool(listing.files, PARALLEL_CHECKS, async (file) => {
    const res = await request(file.url, "HEAD");
    if (res) files.push({ ...file, fingerprint: fingerprintOf(res), folder });
    else unchecked++;
  });
  return { revision: listing.revision, files, current: 0, unchecked };
}

/** Runs `work` over `items`, at most `limit` at a time. */
export async function pool<T>(items: readonly T[], limit: number, work: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) await work(items[next++]!);
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}

/**
 * Checks every source against Moodle and returns the files that are new or
 * changed compared to `record`. Downloads nothing.
 */
export async function planDownloads(
  sources: readonly FileSource[],
  recorded: DownloadRecord,
  /** From courseDownloadDir. */
  dir: string,
  origin: string,
  onProgress: (checked: number, total: number) => void = () => {},
): Promise<DownloadPlan> {
  const plan: DownloadPlan = { jobs: [], current: 0, unchecked: 0, folderRevisions: {} };
  // All files of a course share one folder. Files recorded elsewhere (the folder
  // setting changed, or an older layout sorted them by section) count as not downloaded.
  const here = Object.entries(recorded.files).filter(([, entry]) => entry.path.slice(0, entry.path.lastIndexOf("/")) === dir);
  const record: DownloadRecord = { files: Object.fromEntries(here), folders: recorded.folders };
  const remote: RemoteFile[] = [];
  let checked = 0;
  await pool(sources, PARALLEL_CHECKS, async (source) => {
    if (source.kind === "resource") {
      const file = await checkResource(origin, source);
      if (file) remote.push(file);
      else plan.unchecked++;
    } else {
      const folder = await checkFolder(origin, source, record);
      if (folder) {
        remote.push(...folder.files);
        plan.current += folder.current;
        plan.unchecked += folder.unchecked;
        if (folder.unchecked === 0) plan.folderRevisions[String(source.cmid)] = folder.revision;
      } else {
        plan.unchecked++;
      }
    }
    onProgress(++checked, sources.length);
  });

  // Paths already taken by other files, so two files with the same name do not overwrite each other.
  const taken = new Map<string, string>();
  for (const [key, entry] of Object.entries(record.files)) taken.set(entry.path.toLowerCase(), key);
  // Checks finish in any order; sort so the result does not depend on it.
  remote.sort((a, b) => a.key.localeCompare(b.key, "en", { numeric: true }));
  for (const file of remote) {
    const known = record.files[file.key];
    if (known?.fingerprint === file.fingerprint) {
      plan.current++;
      continue;
    }
    const name = safeSegment(file.filename);
    const dot = name.lastIndexOf(".");
    const cut = dot > 0 ? dot : name.length;
    let path = `${dir}/${name}`;
    // A changed file finds its own old path here and replaces it.
    for (let n = 2; (taken.get(path.toLowerCase()) ?? file.key) !== file.key; n++) {
      path = `${dir}/${name.slice(0, cut)} (${n})${name.slice(cut)}`;
    }
    taken.set(path.toLowerCase(), file.key);
    plan.jobs.push({
      key: file.key,
      url: file.url,
      path,
      fingerprint: file.fingerprint,
      status: known ? "changed" : "new",
      ...(file.folder ? { folder: file.folder } : {}),
    });
  }
  return plan;
}
