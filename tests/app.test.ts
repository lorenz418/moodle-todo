import { afterEach, describe, expect, it, vi } from "vitest";
import { fakeBrowser } from "wxt/testing/fake-browser";
import { App } from "../src/app";
import { parsePage } from "../src/parse/page";
import type { DownloadJob } from "../src/download/plan";
import { getCourse, getDownloads, getGlobal, getSeen, removeCourse, setSeen, updateCourse, updateGlobal } from "../src/storage/store";
import { loadPage } from "./fixtures";

function stateResponse(cms: Array<{ id: number; module: string; sectionid: number }>, sections: Array<{ id: number; number: number }>) {
  return new Response(JSON.stringify([{ error: false, data: JSON.stringify({ cm: cms, section: sections }) }]), { status: 200 });
}

const flush = () => new Promise((r) => setTimeout(r, 0));

describe("App", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("renders checkboxes, stores the course name and the seen cache from the state service", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => stateResponse(
      [{ id: 3979856, module: "resource", sectionid: 11 }, { id: 3985853, module: "lti", sectionid: 11 }, { id: 777, module: "resource", sectionid: 12 }],
      [{ id: 11, number: 1 }, { id: 12, number: 9 }],
    )));
    const doc = loadPage("nano");
    const page = parsePage(doc)!;
    const app = new App(doc, page, { isCoursePage: true, origin: "https://www.moodle.tum.de" });
    await app.start();

    expect(doc.querySelectorAll(".mtd-checkbox")).toHaveLength(8);
    expect((await getCourse(120985)).name).toBe("Nanotechnologie");
    const seen = await getSeen(120985);
    // State entries are kept (777 is in a week not shown on the page) ...
    expect(seen["777"]).toEqual({ section: 9, type: "resource" });
    expect(seen["3979856"]).toEqual({ section: 1, type: "resource" });
    // ... and page items missing from the response are added, so every checkbox counts.
    expect(Object.keys(seen)).toHaveLength(11);
    expect(doc.querySelector(".mtd-progress-text")!.textContent).toBe("0 of 9 done");
    expect(doc.querySelector(".mtd-progress")!.textContent).not.toContain("unavailable");
  });

  it("treats a state response that shares no item with the page as a failure", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => stateResponse(
      [{ id: 1, module: "resource", sectionid: 11 }],
      [{ id: 11, number: 1 }],
    )));
    const doc = loadPage("nano");
    const app = new App(doc, parsePage(doc)!, { isCoursePage: true, origin: "https://x" });
    await app.start();

    expect(await getSeen(120985)).not.toHaveProperty("1");
    expect(doc.querySelector(".mtd-progress-text")!.textContent).toBe("0 of 8 done");
    expect(doc.querySelector(".mtd-progress")!.textContent).toContain("Course state unavailable");
  });

  it("falls back to page items when the state call fails", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("x", { status: 500 })));
    await setSeen(120985, { "555": { section: 15, type: "resource" } });
    const doc = loadPage("nano");
    const app = new App(doc, parsePage(doc)!, { isCoursePage: true, origin: "https://x" });
    await app.start();

    const seen = await getSeen(120985);
    expect(Object.keys(seen)).toHaveLength(10);
    expect(seen["555"]).toBeUndefined(); // section 15 is on the page (all weeks are), so it was replaced
    expect(doc.querySelector(".mtd-progress")!.textContent).toContain("Course state unavailable");
    expect(doc.querySelector(".mtd-progress-text")!.textContent).toBe("0 of 8 done");
  });

  it("does not store the course name from a section page", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("x", { status: 500 })));
    const doc = loadPage("nano");
    const app = new App(doc, parsePage(doc)!, { isCoursePage: false, origin: "https://x" });
    await app.start();
    expect((await getCourse(120985)).name).toBe("");
  });

  it("persists checkbox changes optimistically and reacts to external storage changes", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("x", { status: 500 })));
    const doc = loadPage("nano");
    const app = new App(doc, parsePage(doc)!, { isCoursePage: true, origin: "https://x" });
    await app.start();

    const li = doc.getElementById("module-3979856")!;
    const box = li.querySelector<HTMLInputElement>(".mtd-checkbox")!;
    box.checked = true;
    box.dispatchEvent(new Event("change", { bubbles: true }));
    expect(li.classList.contains("mtd-done")).toBe(true); // immediate
    await flush();
    expect((await getCourse(120985)).done).toEqual([3979856]);
    expect(doc.querySelector(".mtd-progress-text")!.textContent).toBe("1 of 8 done");

    // another tab marks a second item done
    await updateCourse(120985, (c) => ({ ...c, done: [...c.done, 3985853] }));
    await flush();
    expect(doc.getElementById("module-3985853")!.classList.contains("mtd-done")).toBe(true);
    expect(doc.querySelector(".mtd-progress-text")!.textContent).toBe("2 of 8 done");
  });

  it("reverts the optimistic change and shows a message when the write fails", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("x", { status: 500 })));
    const doc = loadPage("nano");
    const app = new App(doc, parsePage(doc)!, { isCoursePage: true, origin: "https://x" });
    await app.start();

    vi.spyOn(fakeBrowser.storage.sync, "set").mockRejectedValueOnce(new Error("QUOTA_BYTES_PER_ITEM exceeded"));
    const li = doc.getElementById("module-3979856")!;
    const box = li.querySelector<HTMLInputElement>(".mtd-checkbox")!;
    box.checked = true;
    box.dispatchEvent(new Event("change", { bubbles: true }));
    expect(li.classList.contains("mtd-done")).toBe(true);
    await flush();
    expect(li.classList.contains("mtd-done")).toBe(false);
    expect(box.checked).toBe(false);
    expect(doc.querySelector(".mtd-progress-message")!.textContent).toContain("Could not save");
    expect((await getCourse(120985)).done).toEqual([]);
  });

  it("applies menu actions to the right storage area", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("x", { status: 500 })));
    const doc = loadPage("nano");
    const app = new App(doc, parsePage(doc)!, { isCoursePage: true, origin: "https://x" });
    await app.start();

    const li = doc.getElementById("module-3979856")!;
    li.querySelector<HTMLButtonElement>(".mtd-menu-btn")!.click();
    const items = li.querySelectorAll<HTMLButtonElement>(".mtd-menu-item");
    items[2]!.click(); // Ignore all File everywhere
    await flush();
    expect((await getGlobal()).typeRules.resource).toBe("ignore");
    expect(li.classList.contains("mtd-ignored")).toBe(true);
    expect(doc.querySelectorAll(".mtd-checkbox")).toHaveLength(4); // the 4 lti recordings remain

    li.querySelector<HTMLButtonElement>(".mtd-menu-btn")!.click();
    li.querySelectorAll<HTMLButtonElement>(".mtd-menu-item")[1]!.click(); // Track all File in this course
    await flush();
    expect((await getCourse(120985)).typeRules.resource).toBe("track");
    expect(li.classList.contains("mtd-ignored")).toBe(false);
  });
});

describe("App robustness", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("persists two back-to-back toggles without a lost update", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("x", { status: 500 })));
    const doc = loadPage("nano");
    const app = new App(doc, parsePage(doc)!, { isCoursePage: true, origin: "https://x" });
    await app.start();
    for (const id of [3979856, 3985853]) {
      const box = doc.getElementById(`module-${id}`)!.querySelector<HTMLInputElement>(".mtd-checkbox")!;
      box.checked = true;
      box.dispatchEvent(new Event("change", { bubbles: true }));
    }
    await flush();
    expect((await getCourse(120985)).done.sort()).toEqual([3979856, 3985853]);
  });

  it("still renders when the course name write fails", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("x", { status: 500 })));
    vi.spyOn(fakeBrowser.storage.sync, "set").mockRejectedValueOnce(new Error("boom"));
    const doc = loadPage("nano");
    const app = new App(doc, parsePage(doc)!, { isCoursePage: true, origin: "https://x" });
    await app.start();
    expect(doc.querySelectorAll(".mtd-checkbox")).toHaveLength(8);
    expect(doc.querySelector(".mtd-progress-text")!.textContent).toBe("0 of 8 done");
  });

  it("stops saving and shows a message after invalidate()", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("x", { status: 500 })));
    const doc = loadPage("nano");
    const controller = new AbortController();
    const app = new App(doc, parsePage(doc)!, { isCoursePage: true, origin: "https://x", signal: controller.signal });
    await app.start();
    app.invalidate();
    controller.abort();
    const setSpy = vi.spyOn(fakeBrowser.storage.sync, "set");
    const box = doc.getElementById("module-3979856")!.querySelector<HTMLInputElement>(".mtd-checkbox")!;
    expect(box.disabled).toBe(true);
    expect(doc.querySelector<HTMLButtonElement>(".mtd-menu-btn")!.disabled).toBe(true);
    box.checked = true;
    box.dispatchEvent(new Event("change", { bubbles: true }));
    await flush();
    expect(setSpy).not.toHaveBeenCalled();
    expect(doc.querySelector(".mtd-progress-message")!.textContent).toContain("Extension was updated");
    expect((await getCourse(120985)).done).toEqual([]);
  });
});

describe("App review fixes", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  const failingFetch = () => vi.stubGlobal("fetch", vi.fn(async () => new Response("x", { status: 500 })));
  const check = (doc: Document, id: number) => {
    const box = doc.getElementById(`module-${id}`)!.querySelector<HTMLInputElement>(".mtd-checkbox")!;
    box.checked = true;
    box.dispatchEvent(new Event("change", { bubbles: true }));
    return box;
  };

  it("never unticks a later checkbox while an earlier write lands", async () => {
    failingFetch();
    const doc = loadPage("nano");
    const app = new App(doc, parsePage(doc)!, { isCoursePage: true, origin: "https://x" });
    await app.start();
    check(doc, 3979856);
    const second = check(doc, 3985853);
    for (let i = 0; i < 50; i++) {
      await Promise.resolve();
      expect(second.checked).toBe(true);
    }
    await flush();
    expect(second.checked).toBe(true);
    expect(doc.querySelector(".mtd-progress-text")!.textContent).toBe("2 of 8 done");
  });

  it("shows the cached counts before the state call returns", async () => {
    let respond!: (r: Response) => void;
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>((resolve) => { respond = resolve; })));
    await setSeen(120985, { "3979856": { section: 1, type: "resource" }, "777": { section: 9, type: "resource" } });
    const doc = loadPage("nano");
    const app = new App(doc, parsePage(doc)!, { isCoursePage: true, origin: "https://x" });
    const started = app.start();
    await flush();
    expect(doc.querySelector(".mtd-progress-text")!.textContent).toBe("0 of 9 done");
    expect(doc.querySelector(".mtd-progress")!.classList.contains("mtd-loading")).toBe(false);
    respond(new Response("x", { status: 500 }));
    await started;
  });

  it("stores the course name from a section page when the title confirms it", async () => {
    failingFetch();
    const doc = loadPage("thermoOct27");
    const page = parsePage(doc)!;
    const app = new App(doc, page, { isCoursePage: false, origin: "https://x" });
    await app.start();
    await flush();
    expect((await getCourse(page.courseId)).name).toBe("Engineering Thermodynamics (WiSe 26/27)");
  });

  it("restores the course name when the course entry is recreated", async () => {
    failingFetch();
    const doc = loadPage("nano");
    const app = new App(doc, parsePage(doc)!, { isCoursePage: true, origin: "https://x" });
    await app.start();
    await flush();
    await removeCourse(120985); // "Clear all" in the settings
    await flush();
    check(doc, 3979856);
    await flush();
    expect(await getCourse(120985)).toMatchObject({ name: "Nanotechnologie", done: [3979856] });
  });

  it("badges a page section whose items the state files under another section", async () => {
    // Like a subsection's own page: the page says section 1, the state says the parent is section 99.
    vi.stubGlobal("fetch", vi.fn(async () => stateResponse(
      [{ id: 3979856, module: "resource", sectionid: 50 }, { id: 3985853, module: "lti", sectionid: 50 }],
      [{ id: 50, number: 99 }],
    )));
    const doc = loadPage("nano");
    const page = parsePage(doc)!;
    const app = new App(doc, page, { isCoursePage: true, origin: "https://x" });
    await app.start();
    check(doc, 3979856);
    const badge = page.sections[1]!.headingEl!.closest("li.section")!.querySelector(".mtd-badge")!;
    expect(badge.textContent).toBe("1/2");
  });

  it("gives controls back to an activity Moodle re-rendered", async () => {
    failingFetch();
    const doc = loadPage("nano");
    const app = new App(doc, parsePage(doc)!, { isCoursePage: true, origin: "https://x" });
    await app.start();

    const old = doc.getElementById("module-3979856")!;
    const fresh = old.cloneNode(true) as HTMLElement;
    fresh.querySelectorAll(".mtd-check, .mtd-menu-wrap").forEach((n) => n.remove());
    old.replaceWith(fresh);
    expect(fresh.querySelector(".mtd-checkbox")).toBeNull();
    await new Promise((r) => setTimeout(r, 120));
    expect(fresh.querySelector(".mtd-checkbox")).not.toBeNull();
    expect(fresh.querySelector(".mtd-menu-btn")).not.toBeNull();

    check(doc, 3979856);
    await flush();
    expect(fresh.classList.contains("mtd-done")).toBe(true);
    expect((await getCourse(120985)).done).toEqual([3979856]);
  });

  describe("bulk download", () => {
    /** A Moodle with two files in the course state; `etags` can be changed between clicks. */
    function moodleWithFiles(etags: Record<number, string>, stateOk = true) {
      vi.stubGlobal("fetch", vi.fn(async (input: string, init?: RequestInit) => {
        const url = new URL(input);
        if (url.pathname === "/lib/ajax/service.php") {
          if (!stateOk) return new Response("x", { status: 500 });
          return new Response(JSON.stringify([{ error: false, data: JSON.stringify({
            cm: [
              { id: 3979856, module: "resource", sectionid: 11, name: "Slides", uservisible: true },
              { id: 777, module: "resource", sectionid: 12, name: "Sheet", uservisible: true },
              { id: 3985853, module: "lti", sectionid: 11, name: "Recording", uservisible: true },
            ],
            section: [{ id: 11, number: 1, title: "Week 1" }, { id: 12, number: 9, title: "Week 9" }],
          }) }]), { status: 200 });
        }
        const cmid = Number(url.searchParams.get("id"));
        if (url.pathname === "/mod/resource/view.php" && init?.method === "HEAD" && etags[cmid]) {
          const res = new Response(null, { status: 200, headers: { etag: etags[cmid]! } });
          Object.defineProperty(res, "url", { value: `https://x/pluginfile.php/${cmid}/mod_resource/content/1/file-${cmid}.pdf` });
          return res;
        }
        return new Response("x", { status: 404 });
      }));
    }

    async function clickDownload(doc: Document): Promise<string> {
      const button = doc.querySelector<HTMLButtonElement>(".mtd-download-btn")!;
      button.click();
      await vi.waitFor(() => expect(button.disabled).toBe(false));
      return doc.querySelector(".mtd-download-status")!.textContent!;
    }

    it("downloads every file once, then only new and changed ones", async () => {
      const etags: Record<number, string> = { 3979856: '"a"', 777: '"b"' };
      moodleWithFiles(etags);
      const save = vi.fn(async (_job: DownloadJob) => true);
      const doc = loadPage("nano");
      const app = new App(doc, parsePage(doc)!, { isCoursePage: true, origin: "https://x", save });
      await app.start();

      expect(await clickDownload(doc)).toBe("Downloaded 2 new files to Downloads/Moodle/Nanotechnologie.");
      expect(save.mock.calls.map(([job]) => job.path).sort()).toEqual([
        "Moodle/Nanotechnologie/file-3979856.pdf",
        "Moodle/Nanotechnologie/file-777.pdf",
      ]);
      expect(Object.keys((await getDownloads(120985)).files).sort()).toEqual(["3979856", "777"]);

      save.mockClear();
      expect(await clickDownload(doc)).toBe("Everything is up to date (2 files).");
      expect(save).not.toHaveBeenCalled();

      etags[777] = '"b2"';
      expect(await clickDownload(doc)).toBe("Downloaded 1 changed file to Downloads/Moodle/Nanotechnologie.");
      expect(save.mock.calls.map(([job]) => job.key)).toEqual(["777"]);
    });

    it("saves below the folder from the settings", async () => {
      moodleWithFiles({ 3979856: '"a"', 777: '"b"' });
      await updateGlobal((g) => ({ ...g, downloadDir: "Uni/WS 26" }));
      const save = vi.fn(async (_job: DownloadJob) => true);
      const doc = loadPage("nano");
      const app = new App(doc, parsePage(doc)!, { isCoursePage: true, origin: "https://x", save });
      await app.start();

      expect(await clickDownload(doc)).toBe("Downloaded 2 new files to Downloads/Uni/WS 26/Nanotechnologie.");
      expect(save.mock.calls.map(([job]) => job.path).sort()).toEqual([
        "Uni/WS 26/Nanotechnologie/file-3979856.pdf",
        "Uni/WS 26/Nanotechnologie/file-777.pdf",
      ]);
    });

    it("does not record a file that failed, so the next click retries it", async () => {
      moodleWithFiles({ 3979856: '"a"', 777: '"b"' });
      const save = vi.fn(async (job: DownloadJob) => job.key !== "777");
      const doc = loadPage("nano");
      const app = new App(doc, parsePage(doc)!, { isCoursePage: true, origin: "https://x", save });
      await app.start();

      expect(await clickDownload(doc)).toBe(
        "Downloaded 1 new file to Downloads/Moodle/Nanotechnologie. 1 file could not be downloaded. Click again to retry.",
      );
      expect(Object.keys((await getDownloads(120985)).files)).toEqual(["3979856"]);

      save.mockImplementation(async () => true);
      save.mockClear();
      await clickDownload(doc);
      expect(save.mock.calls.map(([job]) => job.key)).toEqual(["777"]);
    });

    it("uses the files on the page when the course state is unavailable", async () => {
      moodleWithFiles({ 3979856: '"a"' }, false);
      const save = vi.fn(async (_job: DownloadJob) => true);
      const doc = loadPage("nano");
      const page = parsePage(doc)!;
      const onPage = page.sections.flatMap((s) => s.items).filter((i) => i.type === "resource").length;
      const app = new App(doc, page, { isCoursePage: true, origin: "https://x", save });
      await app.start();

      const status = await clickDownload(doc);
      expect(save.mock.calls.map(([job]) => job.key)).toEqual(["3979856"]);
      expect(status).toContain("Downloaded 1 new file");
      expect(status).toContain(`${onPage - 1} items could not be checked.`);
    });
  });
});

