export type Rule = "ignore" | "track";
export type ItemState = "open" | "done" | "ignored";
export type Layer = "item" | "course" | "global";

export interface GlobalData {
  typeRules: Record<string, Rule>;
  /** Folder inside Chrome's download folder that holds the course folders. Absent means DEFAULT_DOWNLOAD_DIR. */
  downloadDir?: string;
}

export const DEFAULT_DOWNLOAD_DIR = "Moodle";

export interface CourseData {
  name: string;
  done: number[];
  /** Keyed by String(cmid). */
  itemOverrides: Record<string, Rule>;
  typeRules: Record<string, Rule>;
}

/** Keyed by String(cmid). */
export type SeenCache = Record<string, { section: number; type: string }>;

/** A course item that holds downloadable files. */
export interface FileSource {
  cmid: number;
  kind: "resource" | "folder";
  name: string;
}

/**
 * What was downloaded from a course on this computer. `files` is keyed by
 * String(cmid) for a file item and by `<cmid>/<path in folder>` for a file in a folder.
 */
export interface DownloadRecord {
  files: Record<string, { fingerprint: string; path: string }>;
  /** Keyed by String(cmid): the folder revision whose files are all downloaded. */
  folders: Record<string, string>;
}

export interface RuleItem {
  cmid: number;
  type: string;
}

export interface ParsedItem extends RuleItem {
  name: string;
  el: HTMLElement;
}

export interface ParsedSection {
  num: number;
  name: string;
  headingEl: HTMLElement | null;
  items: ParsedItem[];
}

export interface ParsedTab {
  num: number;
  el: HTMLAnchorElement;
}

export interface ParsedPage {
  courseId: number;
  courseName: string;
  format: string;
  sesskey: string | null;
  sections: ParsedSection[];
  /** Present on onetopic (tab) courses, otherwise null. */
  tabs: ParsedTab[] | null;
}

/** Module types that are page furniture, never tasks. Used by the page parser and the state parser alike. */
export const NON_TASK_TYPES: ReadonlySet<string> = new Set(["label", "subsection"]);

export const DEFAULT_GLOBAL: GlobalData = {
  typeRules: { forum: "ignore", choice: "ignore" },
};

export function emptyDownloads(): DownloadRecord {
  return { files: {}, folders: {} };
}

export function emptyCourse(): CourseData {
  return { name: "", done: [], itemOverrides: {}, typeRules: {} };
}
