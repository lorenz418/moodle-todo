import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanDownloadDir, courseDownloadDir, planDownloads, safeSegment } from "../../src/download/plan";
import { emptyDownloads, type DownloadRecord, type FileSource } from "../../src/types";

const ORIGIN = "https://moodle.example";

interface FakeFile {
  /** Path the file item redirects to, or the file's own path inside a folder. */
  path: string;
  etag: string;
}

/** A Moodle that serves file items (by cmid) and folder pages (by cmid). */
function fakeMoodle(resources: Record<number, FakeFile | null>, folders: Record<number, { revision: number; files: Record<string, string> }> = {}) {
  const respond = (url: string, init: ResponseInit & { body?: string } = {}): Response => {
    const res = new Response(init.body ?? null, init);
    Object.defineProperty(res, "url", { value: url });
    return res;
  };
  const calls: Array<{ method: string; url: string }> = [];
  const fetchMock = vi.fn(async (input: string, init?: RequestInit) => {
    const url = new URL(input);
    const method = init?.method ?? "GET";
    calls.push({ method, url: url.pathname + url.search });
    const cmid = Number(url.searchParams.get("id"));
    if (url.pathname === "/mod/resource/view.php") {
      const file = resources[cmid];
      if (file === undefined) return respond(input, { status: 404 });
      if (file === null) return respond(`${ORIGIN}/login/index.php`, { status: 200 });
      return respond(`${ORIGIN}${file.path}`, { status: 200, headers: { etag: file.etag } });
    }
    if (url.pathname === "/mod/folder/view.php") {
      const folder = folders[cmid];
      if (!folder) return respond(input, { status: 404 });
      const links = Object.keys(folder.files)
        .map((p) => `/pluginfile.php/55/mod_folder/content/${folder.revision}/${p}?forcedownload=1`)
        // Moodle links the icon and the name, so every file shows up twice.
        .map((href) => `<a href="${ORIGIN}${href}"><img></a><a href="${ORIGIN}${href}">x</a>`);
      return respond(input, { status: 200, body: `<html><body>${links.join("")}</body></html>` });
    }
    for (const folder of Object.values(folders)) {
      for (const [p, etag] of Object.entries(folder.files)) {
        if (url.pathname === `/pluginfile.php/55/mod_folder/content/${folder.revision}/${p}`) {
          return respond(input, { status: 200, headers: { etag } });
        }
      }
    }
    return respond(input, { status: 404 });
  });
  vi.stubGlobal("fetch", fetchMock);
  return calls;
}

const file = (cmid: number): FileSource => ({ cmid, kind: "resource", name: `Item ${cmid}` });
const folder = (cmid: number): FileSource => ({ cmid, kind: "folder", name: "Exams" });

function recordOf(plan: Awaited<ReturnType<typeof planDownloads>>, base: DownloadRecord = emptyDownloads()): DownloadRecord {
  const files = { ...base.files };
  for (const job of plan.jobs) files[job.key] = { fingerprint: job.fingerprint, path: job.path };
  return { files, folders: { ...base.folders, ...plan.folderRevisions } };
}

describe("safeSegment", () => {
  it("replaces characters that are not allowed in file names", () => {
    expect(safeSegment('WiSe 26/27: "Intro"?')).toBe("WiSe 26_27_ _Intro__");
    expect(safeSegment("  ..hidden. ")).toBe("hidden");
    expect(safeSegment("...", "course-7")).toBe("course-7");
  });

  it("shortens long names but keeps the extension", () => {
    const name = safeSegment(`${"a".repeat(300)}.pdf`);
    expect(name).toHaveLength(100);
    expect(name.endsWith(".pdf")).toBe(true);
  });
});

describe("download folder", () => {
  it("cleans what the user typed into a path inside the download folder", () => {
    expect(cleanDownloadDir("Moodle")).toBe("Moodle");
    expect(cleanDownloadDir(" /Uni\\WS 26//Moodle/ ")).toBe("Uni/WS 26/Moodle");
    expect(cleanDownloadDir("../../Documents")).toBe("Documents");
    expect(cleanDownloadDir("~/Desktop")).toBe("_/Desktop");
    expect(cleanDownloadDir("  ")).toBe("");
  });

  it("puts each course into its own folder below it", () => {
    expect(courseDownloadDir(undefined, "Thermo (WiSe 26/27)", 7)).toBe("Moodle/Thermo (WiSe 26_27)");
    expect(courseDownloadDir("Uni/Moodle", "Nano", 7)).toBe("Uni/Moodle/Nano");
    expect(courseDownloadDir("", "Nano", 7)).toBe("Nano");
    expect(courseDownloadDir(undefined, "", 7)).toBe("Moodle/course-7");
  });
});

describe("planDownloads", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("plans every file on the first run, all in the course folder", async () => {
    fakeMoodle({
      1: { path: "/pluginfile.php/10/mod_resource/content/3/Lecture%2001.pdf", etag: '"aaa"' },
      2: { path: "/pluginfile.php/11/mod_resource/content/1/sheet.pdf", etag: '"bbb"' },
    });
    const progress = vi.fn();
    const plan = await planDownloads([file(1), file(2)], emptyDownloads(), "Moodle/Thermo (WiSe 26_27)", ORIGIN, progress);

    expect(plan.jobs).toEqual([
      { key: "1", url: `${ORIGIN}/pluginfile.php/10/mod_resource/content/3/Lecture%2001.pdf`, path: "Moodle/Thermo (WiSe 26_27)/Lecture 01.pdf", fingerprint: '"aaa"', status: "new" },
      { key: "2", url: `${ORIGIN}/pluginfile.php/11/mod_resource/content/1/sheet.pdf`, path: "Moodle/Thermo (WiSe 26_27)/sheet.pdf", fingerprint: '"bbb"', status: "new" },
    ]);
    expect(plan).toMatchObject({ current: 0, unchecked: 0 });
    expect(progress).toHaveBeenLastCalledWith(2, 2);
  });

  it("only uses HEAD requests for file items", async () => {
    const calls = fakeMoodle({ 1: { path: "/pluginfile.php/10/mod_resource/content/3/a.pdf", etag: '"aaa"' } });
    await planDownloads([file(1)], emptyDownloads(), "Moodle/C", ORIGIN);
    expect(calls).toEqual([{ method: "HEAD", url: "/mod/resource/view.php?id=1&redirect=1" }]);
  });

  it("skips unchanged files and reports changed ones at their old path", async () => {
    const resources = {
      1: { path: "/pluginfile.php/10/mod_resource/content/3/a.pdf", etag: '"aaa"' },
      2: { path: "/pluginfile.php/11/mod_resource/content/1/b.pdf", etag: '"bbb"' },
    };
    fakeMoodle(resources);
    const record = recordOf(await planDownloads([file(1), file(2)], emptyDownloads(), "Moodle/C", ORIGIN));

    fakeMoodle(resources);
    expect(await planDownloads([file(1), file(2)], record, "Moodle/C", ORIGIN)).toMatchObject({ jobs: [], current: 2 });

    fakeMoodle({ ...resources, 2: { path: "/pluginfile.php/11/mod_resource/content/2/b.pdf", etag: '"ccc"' }, 3: { path: "/pluginfile.php/12/mod_resource/content/1/c.pdf", etag: '"ddd"' } });
    const plan = await planDownloads([file(1), file(2), file(3)], record, "Moodle/C", ORIGIN);
    expect(plan.current).toBe(1);
    expect(plan.jobs.map((j) => [j.key, j.status, j.path])).toEqual([
      ["2", "changed", "Moodle/C/b.pdf"],
      ["3", "new", "Moodle/C/c.pdf"],
    ]);
  });

  it("keeps two files with the same name apart", async () => {
    const resources = {
      1: { path: "/pluginfile.php/10/mod_resource/content/1/slides.pdf", etag: '"aaa"' },
      2: { path: "/pluginfile.php/11/mod_resource/content/1/Slides.pdf", etag: '"bbb"' },
    };
    fakeMoodle(resources);
    const first = await planDownloads([file(1), file(2)], emptyDownloads(), "Moodle/C", ORIGIN);
    expect(first.jobs.map((j) => j.path)).toEqual(["Moodle/C/slides.pdf", "Moodle/C/Slides (2).pdf"]);

    // The second file changes later: it must not take over the first one's path.
    fakeMoodle({ ...resources, 2: { ...resources[2], etag: '"ccc"' } });
    const second = await planDownloads([file(1), file(2)], recordOf(first), "Moodle/C", ORIGIN);
    expect(second.jobs.map((j) => j.path)).toEqual(["Moodle/C/Slides (2).pdf"]);
  });

  it("counts items that do not lead to a file as unchecked", async () => {
    fakeMoodle({ 1: null });
    const plan = await planDownloads([file(1), file(404)], emptyDownloads(), "Moodle/C", ORIGIN);
    expect(plan).toMatchObject({ jobs: [], current: 0, unchecked: 2 });
  });

  it("puts the files of a folder into the course folder too, whatever their subfolder", async () => {
    fakeMoodle({}, { 9: { revision: 4, files: { "2024.pdf": '"a"', "old/2019%20exam.pdf": '"b"', "old/2024.pdf": '"c"', "older/2024.pdf": '"d"' } } });
    const plan = await planDownloads([folder(9)], emptyDownloads(), "Moodle/C", ORIGIN);
    expect(plan.jobs.map((j) => [j.key, j.path, j.folder])).toEqual([
      ["9/2024.pdf", "Moodle/C/2024.pdf", "9"],
      ["9/old/2019 exam.pdf", "Moodle/C/2019 exam.pdf", "9"],
      ["9/old/2024.pdf", "Moodle/C/2024 (2).pdf", "9"],
      ["9/older/2024.pdf", "Moodle/C/2024 (3).pdf", "9"],
    ]);
    expect(plan.jobs[0]!.url).toBe(`${ORIGIN}/pluginfile.php/55/mod_folder/content/4/2024.pdf?forcedownload=1`);
    expect(plan.folderRevisions).toEqual({ "9": "4" });
  });

  it("does not check the files of a folder whose revision is unchanged", async () => {
    const folders = { 9: { revision: 4, files: { "a.pdf": '"a"', "b.pdf": '"b"' } } };
    fakeMoodle({}, folders);
    const record = recordOf(await planDownloads([folder(9)], emptyDownloads(), "Moodle/C", ORIGIN));

    const calls = fakeMoodle({}, folders);
    expect(await planDownloads([folder(9)], record, "Moodle/C", ORIGIN)).toMatchObject({ jobs: [], current: 2 });
    expect(calls).toEqual([{ method: "GET", url: "/mod/folder/view.php?id=9" }]);
  });

  it("finds the changed and the added file after a folder's revision moved on", async () => {
    fakeMoodle({}, { 9: { revision: 4, files: { "a.pdf": '"a"', "b.pdf": '"b"' } } });
    const record = recordOf(await planDownloads([folder(9)], emptyDownloads(), "Moodle/C", ORIGIN));

    fakeMoodle({}, { 9: { revision: 5, files: { "a.pdf": '"a"', "b.pdf": '"b2"', "c.pdf": '"c"' } } });
    const plan = await planDownloads([folder(9)], record, "Moodle/C", ORIGIN);
    expect(plan.current).toBe(1);
    expect(plan.jobs.map((j) => [j.key, j.status])).toEqual([["9/b.pdf", "changed"], ["9/c.pdf", "new"]]);
    expect(plan.folderRevisions).toEqual({ "9": "5" });
  });

  it("downloads files again that an older version sorted into section folders", async () => {
    fakeMoodle({ 1: { path: "/pluginfile.php/10/mod_resource/content/3/a.pdf", etag: '"aaa"' } }, { 9: { revision: 4, files: { "b.pdf": '"b"' } } });
    const old: DownloadRecord = {
      files: { "1": { fingerprint: '"aaa"', path: "Moodle/C/Week 1/a.pdf" }, "9/b.pdf": { fingerprint: '"b"', path: "Moodle/C/Week 1/Exams/b.pdf" } },
      folders: { "9": "4" },
    };
    const plan = await planDownloads([file(1), folder(9)], old, "Moodle/C", ORIGIN);
    expect(plan.jobs.map((j) => [j.path, j.status])).toEqual([["Moodle/C/a.pdf", "new"], ["Moodle/C/b.pdf", "new"]]);
  });

  it("downloads everything again after the folder setting changed", async () => {
    const resources = { 1: { path: "/pluginfile.php/10/mod_resource/content/3/a.pdf", etag: '"aaa"' } };
    fakeMoodle(resources);
    const record = recordOf(await planDownloads([file(1)], emptyDownloads(), "Moodle/C", ORIGIN));
    fakeMoodle(resources);
    const plan = await planDownloads([file(1)], record, "Uni/C", ORIGIN);
    expect(plan.jobs.map((j) => [j.path, j.status])).toEqual([["Uni/C/a.pdf", "new"]]);
  });
});
