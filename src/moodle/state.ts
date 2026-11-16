// Field names follow Moodle 4.x's core_courseformat state exporters; checked live against TUM Moodle.
import { NON_TASK_TYPES, type FileSource, type SeenCache } from "../types";

export const STATE_TIMEOUT_MS = 10_000;

/** Moodle's PHP exporters send ids as numbers or numeric strings depending on the version. */
type Id = number | string;

interface RawCm {
  id: Id;
  module: string;
  sectionid: Id;
  /** May contain HTML entities. */
  name?: string;
  uservisible?: boolean;
}

interface RawSection {
  id: Id;
  /** Section number. Newer Moodle sends `number`, older `section`. */
  number?: Id;
  section?: Id;
  /** Set on delegated sections (e.g. "mod_subsection"). */
  component?: string | null;
  /** For delegated sections: the cmid of the owning subsection activity. */
  itemid?: Id | null;
}

interface RawState {
  cm: RawCm[];
  section: RawSection[];
}

/** A non-negative integer from a number or numeric string, otherwise null. */
function toInt(value: unknown): number | null {
  if (typeof value === "number") return Number.isInteger(value) && value >= 0 ? value : null;
  if (typeof value === "string" && /^\d+$/.test(value)) return Number(value);
  return null;
}

interface StateIndex {
  cms: RawCm[];
  sectionById: Map<number, RawSection>;
  cmById: Map<number, RawCm>;
}

/** Unwraps a core_courseformat_get_state response. Returns null for error responses or anything that does not look like a state. */
function readState(body: unknown): StateIndex | null {
  try {
    const first = Array.isArray(body) ? body[0] : body;
    if (!first || typeof first !== "object" || (first as { error?: unknown }).error) return null;
    const raw = (first as { data?: unknown }).data;
    const state = (typeof raw === "string" ? JSON.parse(raw) : raw) as RawState | undefined;
    if (!state || !Array.isArray(state.cm) || !Array.isArray(state.section)) return null;

    const sectionById = new Map<number, RawSection>();
    for (const s of state.section) {
      const id = toInt(s.id);
      if (id !== null) sectionById.set(id, s);
    }
    const cmById = new Map<number, RawCm>();
    for (const c of state.cm) {
      const id = toInt(c.id);
      if (id !== null) cmById.set(id, c);
    }
    return { cms: state.cm, sectionById, cmById };
  } catch {
    return null;
  }
}

/**
 * The sections from `sectionId` up to its top-level section, innermost first.
 * A delegated section (subsection) hangs below the section of its owning activity.
 */
function sectionChain({ sectionById, cmById }: StateIndex, sectionId: number | null): RawSection[] {
  const chain: RawSection[] = [];
  let id = sectionId;
  while (id !== null && chain.length < 6) {
    const section = sectionById.get(id);
    if (!section) break;
    chain.push(section);
    const owner = section.component ? cmById.get(toInt(section.itemid) ?? -1) : undefined;
    id = owner ? toInt(owner.sectionid) : null;
  }
  return chain;
}

/**
 * Converts a core_courseformat_get_state response into the seen-cache shape.
 * Returns null for error responses or anything that does not look like a state.
 */
export function parseCourseState(body: unknown): SeenCache | null {
  const index = readState(body);
  if (!index) return null;
  const seen: SeenCache = {};
  for (const cm of index.cms) {
    const id = toInt(cm.id);
    if (id === null || typeof cm.module !== "string" || NON_TASK_TYPES.has(cm.module)) continue;
    const top = sectionChain(index, toInt(cm.sectionid)).at(-1);
    const section = top ? toInt(top.number ?? top.section) : null;
    if (section === null) continue;
    seen[String(id)] = { section, type: cm.module };
  }
  return seen;
}

/** Names arrive HTML-escaped ("A &amp; B"). */
function plainText(html: string): string {
  if (!/[&<]/.test(html)) return html;
  return new DOMParser().parseFromString(html, "text/html").body.textContent ?? html;
}

/** Lists the downloadable items (files and folders) of a state response. Returns null like parseCourseState. */
export function parseCourseFiles(body: unknown): FileSource[] | null {
  const index = readState(body);
  if (!index) return null;
  const files: FileSource[] = [];
  for (const cm of index.cms) {
    const id = toInt(cm.id);
    if (id === null || (cm.module !== "resource" && cm.module !== "folder") || cm.uservisible === false) continue;
    files.push({ cmid: id, kind: cm.module, name: plainText(String(cm.name ?? "")) });
  }
  return files;
}

/**
 * Calls Moodle's course state service and returns the raw response body, or
 * null on any failure. Never throws.
 */
export async function requestCourseState(
  courseId: number,
  sesskey: string | null,
  origin: string = location.origin,
): Promise<unknown> {
  if (!sesskey) return null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), STATE_TIMEOUT_MS);
  try {
    const url = `${origin}/lib/ajax/service.php?sesskey=${encodeURIComponent(sesskey)}&info=core_courseformat_get_state`;
    const res = await fetch(url, {
      method: "POST",
      credentials: "include",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify([{ index: 0, methodname: "core_courseformat_get_state", args: { courseid: courseId } }]),
      signal: controller.signal,
    });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** The seen cache from the state service, or null so the caller can fall back to page parsing. */
export async function fetchCourseState(
  courseId: number,
  sesskey: string | null,
  origin: string = location.origin,
): Promise<SeenCache | null> {
  return parseCourseState(await requestCourseState(courseId, sesskey, origin));
}
