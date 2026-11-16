import { browser } from "wxt/browser";
import { courseDownloadDir, planDownloads, pool, type DownloadJob, type DownloadPlan } from "./download/plan";
import type { SaveRequest, SaveResponse } from "./download/save";
import { fetchCourseState, parseCourseFiles, requestCourseState } from "./moodle/state";
import { computeProgress, itemsProgress, type CourseProgress } from "./model/progress";
import { applyMenuAction, setGlobalTypeRule, toggleDone } from "./model/rules";
import { courseNameFromTitle, parsePage } from "./parse/page";
import {
  getCourse, getDownloads, getGlobal, getSeen, mergeSeenSections, setSeen, updateCourse, updateCourseWithGlobal, updateDownloads, updateGlobal,
  watchCourse, watchGlobal,
} from "./storage/store";
import type { CourseData, FileSource, GlobalData, Layer, ParsedPage, Rule, RuleItem, SeenCache } from "./types";
import { DEFAULT_GLOBAL, emptyCourse } from "./types";
import { countUncontrolled, installHandlers, render } from "./ui/render";

export interface AppOptions {
  /** True on course/view.php, where the h1 is the course name. */
  isCoursePage: boolean;
  origin: string;
  /** Aborted when the extension context is invalidated; removes the DOM handlers. */
  signal?: AbortSignal;
  /** Saves one file to disk and tells whether it worked. Defaults to asking the background script. */
  save?: (job: DownloadJob) => Promise<boolean>;
}

/** Files are small; a few at a time keeps a large course quick without flooding Moodle. */
const PARALLEL_DOWNLOADS = 3;

async function saveViaBackground(job: DownloadJob): Promise<boolean> {
  const request: SaveRequest = { type: "mtd-save", url: job.url, path: job.path };
  const response = (await browser.runtime.sendMessage(request)) as SaveResponse | undefined;
  return response?.ok === true;
}

const files = (n: number): string => (n === 1 ? "1 file" : `${n} files`);

/** The line shown after a run. */
function downloadSummary(plan: DownloadPlan, saved: DownloadJob[], dir: string): string {
  const parts: string[] = [];
  const fresh = saved.filter((j) => j.status === "new").length;
  const changed = saved.length - fresh;
  if (saved.length > 0) {
    const what = [fresh > 0 ? `${fresh} new` : "", changed > 0 ? `${changed} changed` : ""].filter(Boolean).join(" and ");
    parts.push(`Downloaded ${what} ${saved.length === 1 ? "file" : "files"} to Downloads/${dir}.`);
  } else if (plan.jobs.length === 0 && plan.current > 0) {
    parts.push(`Everything is up to date (${files(plan.current)}).`);
  } else if (plan.jobs.length === 0 && plan.unchecked === 0) {
    parts.push("This course has no files to download.");
  }
  const failed = plan.jobs.length - saved.length;
  if (failed > 0) parts.push(`${files(failed)} could not be downloaded.`);
  if (plan.unchecked > 0) parts.push(`${plan.unchecked === 1 ? "1 item" : `${plan.unchecked} items`} could not be checked.`);
  if (failed > 0 || plan.unchecked > 0) parts.push("Click again to retry.");
  return parts.join(" ");
}

const TAG = "[moodle-todo]";
/** Moodle re-renders in bursts; wait for the burst to end before repairing. */
const REPAIR_DELAY_MS = 50;

type Sections = ParsedPage["sections"];

/** Adds page items the cache is missing, so every visible checkbox counts. */
function addPageItems(seen: SeenCache, sections: Sections): SeenCache {
  const merged: SeenCache = { ...seen };
  for (const s of sections) for (const i of s.items) merged[String(i.cmid)] ??= { section: s.num, type: i.type };
  return merged;
}

/**
 * Validates a state response against the page. A response that shares no item
 * with a non-empty page is treated as unusable (most likely a field-name
 * mismatch) and returns null.
 */
function withPageItems(state: SeenCache | null, sections: Sections): SeenCache | null {
  if (!state) return null;
  const keys = sections.flatMap((s) => s.items.map((i) => String(i.cmid)));
  if (keys.length > 0 && !keys.some((key) => key in state)) {
    console.warn(`${TAG} course state does not match the page, ignoring it`);
    return null;
  }
  return addPageItems(state, sections);
}

export class App {
  private page: ParsedPage;
  private course: CourseData = emptyCourse();
  private global: GlobalData = DEFAULT_GLOBAL;
  private seen: SeenCache | null = null;
  private fallback = false;
  private message: string | null = null;
  private invalidated = false;
  private unwatchers: Array<() => void> = [];
  /** Writes that have not settled yet. While one is open, the optimistic state wins over storage events. */
  private pending = { course: 0, global: 0 };
  private courseName = "";
  /** Activities without controls that a re-parse could not fix; avoids repairing them forever. */
  private unfixable = 0;
  private download: { busy: boolean; status: string | null } = { busy: false, status: null };

  constructor(
    private readonly doc: Document,
    page: ParsedPage,
    private readonly options: AppOptions,
  ) {
    this.page = page;
  }

  async start(): Promise<void> {
    const { courseId } = this.page;
    installHandlers(this.doc, {
      onToggleDone: (cmid, done) => this.handleToggleDone(cmid, done),
      onMenuAction: (layer, value, item) => this.handleMenuAction(layer, value, item),
      onDownload: () => void this.handleDownload(),
    }, this.options.signal);

    // Register watchers first so changes made during the initial load are not missed.
    this.unwatchers.push(
      watchGlobal((g) => {
        if (this.pending.global > 0) return;
        this.global = g;
        this.render();
      }),
      watchCourse(courseId, (c) => {
        if (this.pending.course > 0) return;
        this.course = c;
        this.render();
      }),
    );

    const [global, course, cached] = await Promise.all([
      getGlobal(),
      getCourse(courseId),
      getSeen(courseId).catch((): SeenCache => ({})),
    ]);
    this.global = global;
    this.course = course;
    this.courseName = this.options.isCoursePage ? this.page.courseName : courseNameFromTitle(this.doc);
    if (this.courseName && this.course.name !== this.courseName) {
      const name = this.courseName;
      this.course = { ...this.course, name };
      updateCourse(courseId, (c) => ({ ...c, name })).catch((err: unknown) => {
        console.warn(`${TAG} could not store course name`, err);
      });
    }
    // Show the counts from the last visit right away; the state call below refreshes them.
    if (Object.keys(cached).length > 0) this.seen = addPageItems(cached, this.page.sections);
    this.render();
    this.unfixable = countUncontrolled(this.doc);
    this.watchDom();

    await this.loadSeen();
    this.render();
  }

  /** Called when the extension context is gone: stop listening and tell the user. */
  invalidate(): void {
    this.invalidated = true;
    for (const unwatch of this.unwatchers) {
      try { unwatch(); } catch { /* context already gone */ }
    }
    this.unwatchers = [];
    this.message = "Extension was updated, reload the page to keep saving";
    this.render();
  }

  private async loadSeen(): Promise<void> {
    const { courseId, sesskey } = this.page;
    const state = withPageItems(await fetchCourseState(courseId, sesskey, this.options.origin), this.page.sections);
    if (state) {
      this.seen = state;
      this.fallback = false;
      this.render(); // do not hold the UI back on the best-effort write
      try {
        await setSeen(courseId, state);
      } catch (err) {
        console.warn(`${TAG} could not store seen cache`, err);
      }
      return;
    }
    console.warn(`${TAG} course state unavailable, using page items only`);
    this.fallback = true;
    const { sections } = this.page;
    const items = sections.flatMap((s) => s.items.map((i) => ({ cmid: i.cmid, type: i.type, section: s.num })));
    try {
      this.seen = await mergeSeenSections(courseId, sections.map((s) => s.num), items);
    } catch (err) {
      console.warn(`${TAG} could not store seen cache`, err);
      this.seen = addPageItems(this.seen ?? {}, sections);
    }
  }

  /**
   * Moodle replaces activity and section nodes without a page load (edit mode,
   * AJAX refreshes). When controls went missing, parse the page again and render.
   */
  private watchDom(): void {
    if (typeof MutationObserver === "undefined") return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const observer = new MutationObserver(() => {
      if (timer !== null) return;
      timer = setTimeout(() => {
        timer = null;
        if (!this.invalidated) this.repair();
      }, REPAIR_DELAY_MS);
    });
    observer.observe(this.doc.querySelector(".course-content") ?? this.doc.body, { childList: true, subtree: true });
    this.unwatchers.push(() => observer.disconnect());
    this.options.signal?.addEventListener("abort", () => observer.disconnect());
  }

  private repair(): void {
    const stale = this.page.sections.some(
      (s) => (s.headingEl !== null && !s.headingEl.isConnected) || s.items.some((i) => !i.el.isConnected),
    );
    if (!stale && countUncontrolled(this.doc) === this.unfixable) return;
    const page = parsePage(this.doc);
    if (!page) return;
    this.page = page;
    if (this.seen) this.seen = addPageItems(this.seen, page.sections);
    this.render();
    this.unfixable = countUncontrolled(this.doc);
  }

  private render(): void {
    render(this.doc, {
      page: this.page,
      course: this.course,
      global: this.global,
      progress: this.progress(),
      fallback: this.fallback,
      message: this.message,
      disabled: this.invalidated,
      download: this.download,
    });
  }

  private progress(): CourseProgress | null {
    if (!this.seen) return null;
    const progress = computeProgress(this.seen, this.course, this.global);
    // On a subsection's own page the cache files its items under the parent
    // section, so the heading would get no badge. Count such a section from the page.
    for (const section of this.page.sections) {
      if (section.items.length === 0 || progress.sections.has(section.num)) continue;
      const own = itemsProgress(section.items, this.course, this.global);
      if (own.total > 0) progress.sections.set(section.num, own);
    }
    return progress;
  }

  /** A course entry recreated after "Clear all", or first written from a section page, still gets its name. */
  private named(course: CourseData): CourseData {
    return course.name || !this.courseName ? course : { ...course, name: this.courseName };
  }

  /**
   * Follows a write through. The optimistic state stays on screen until the
   * last open write of its kind settles, then the stored value replaces it.
   * `revert` is only used when storage cannot be read after a failure.
   */
  private track(kind: "course" | "global", write: Promise<CourseData | GlobalData>, revert: () => void): void {
    this.pending[kind]++;
    write.then(
      (stored) => {
        if (--this.pending[kind] > 0) return;
        if (kind === "course") this.course = stored as CourseData;
        else this.global = stored as GlobalData;
        this.render();
      },
      async (err: unknown) => {
        this.pending[kind]--;
        console.warn(`${TAG} could not save`, err);
        // Keep the "reload the page" message if the context was invalidated meanwhile.
        if (!this.invalidated) this.message = "Could not save, please try again";
        try {
          const [global, course] = await Promise.all([getGlobal(), getCourse(this.page.courseId)]);
          if (this.pending.global === 0) this.global = global;
          if (this.pending.course === 0) this.course = course;
        } catch {
          revert();
        }
        this.render();
      },
    );
  }

  private handleToggleDone(cmid: number, done: boolean): void {
    if (this.invalidated) return;
    this.course = toggleDone(this.course, cmid, done);
    this.message = null;
    this.render();
    this.track(
      "course",
      updateCourse(this.page.courseId, (c) => this.named(toggleDone(c, cmid, done))),
      () => { this.course = toggleDone(this.course, cmid, !done); },
    );
  }

  private handleMenuAction(layer: Layer, value: Rule, item: RuleItem): void {
    if (this.invalidated) return;
    const previous = { course: this.course, global: this.global };
    const optimistic = applyMenuAction(layer, value, item, this.course, this.global);
    this.course = optimistic.course;
    this.global = optimistic.global;
    this.message = null;
    this.render();

    const revert = (): void => {
      this.course = previous.course;
      this.global = previous.global;
    };
    if (layer === "global") {
      this.track("global", updateGlobal((g) => setGlobalTypeRule(g, item.type, value)), revert);
    } else {
      this.track(
        "course",
        updateCourseWithGlobal(this.page.courseId, (c, g) => this.named(applyMenuAction(layer, value, item, c, g).course)),
        revert,
      );
    }
  }

  private setDownload(busy: boolean, status: string): void {
    this.download = { busy, status };
    this.render();
  }

  /** Files and folders on this page; used when the state service cannot list the whole course. */
  private pageFiles(): FileSource[] {
    return this.page.sections.flatMap((section) =>
      section.items
        .filter((item) => item.type === "resource" || item.type === "folder")
        .map((item) => ({ cmid: item.cmid, kind: item.type as FileSource["kind"], name: item.name })),
    );
  }

  /**
   * Downloads the course's files that are new or have changed since the last
   * run on this computer. Only runs on a click: Moodle logs each check as a view.
   */
  private async handleDownload(): Promise<void> {
    if (this.invalidated || this.download.busy) return;
    const { courseId, sesskey } = this.page;
    const { origin } = this.options;
    const save = this.options.save ?? saveViaBackground;
    this.setDownload(true, "Looking for files…");
    try {
      const sources = parseCourseFiles(await requestCourseState(courseId, sesskey, origin)) ?? this.pageFiles();
      const record = await getDownloads(courseId);
      const dir = courseDownloadDir(this.global.downloadDir, this.courseName || this.course.name, courseId);
      const plan = await planDownloads(sources, record, dir, origin, (checked, total) => {
        this.setDownload(true, `Checking ${checked} of ${total}…`);
      });

      const saved: DownloadJob[] = [];
      let finished = 0;
      if (plan.jobs.length > 0) this.setDownload(true, `Downloading 0 of ${plan.jobs.length}…`);
      await pool(plan.jobs, PARALLEL_DOWNLOADS, async (job) => {
        const ok = await save(job).catch(() => false);
        if (ok) {
          saved.push(job);
          // Recorded per file, so closing the page mid-run does not download everything again.
          await updateDownloads(courseId, (r) => ({
            ...r,
            files: { ...r.files, [job.key]: { fingerprint: job.fingerprint, path: job.path } },
          }));
        }
        this.setDownload(true, `Downloading ${++finished} of ${plan.jobs.length}…`);
      });

      // A folder's revision is only trusted once all of its files are on disk.
      const incomplete = new Set(plan.jobs.filter((j) => j.folder && !saved.includes(j)).map((j) => j.folder));
      const revisions = Object.entries(plan.folderRevisions).filter(([folder]) => !incomplete.has(folder));
      if (revisions.length > 0) {
        await updateDownloads(courseId, (r) => ({ ...r, folders: { ...r.folders, ...Object.fromEntries(revisions) } }));
      }
      this.setDownload(false, downloadSummary(plan, saved, dir));
    } catch (err) {
      console.warn(`${TAG} download failed`, err);
      this.setDownload(false, "The download did not finish. Click again to retry.");
    }
  }
}
