import { beforeEach, describe, expect, it, vi } from "vitest";
import { computeProgress } from "../../src/model/progress";
import { parsePage } from "../../src/parse/page";
import { installHandlers, render, type RenderModel } from "../../src/ui/render";
import { DEFAULT_GLOBAL, emptyCourse, type ParsedPage, type SeenCache } from "../../src/types";
import { loadPage } from "../fixtures";

function seenFromPage(page: ParsedPage): SeenCache {
  const seen: SeenCache = {};
  for (const s of page.sections) for (const i of s.items) seen[String(i.cmid)] = { section: s.num, type: i.type };
  return seen;
}

function model(page: ParsedPage, overrides: Partial<RenderModel> = {}): RenderModel {
  const course = overrides.course ?? emptyCourse();
  const global = overrides.global ?? DEFAULT_GLOBAL;
  return {
    page,
    course,
    global,
    progress: computeProgress(seenFromPage(page), course, global),
    fallback: false,
    message: null,
    disabled: false,
    download: { busy: false, status: null },
    ...overrides,
  };
}

describe("render on a weeks course (Nanotechnologie)", () => {
  let doc: Document;
  let page: ParsedPage;
  beforeEach(() => {
    doc = loadPage("nano");
    page = parsePage(doc)!;
  });

  it("adds one checkbox per tracked item and none for ignored items, idempotently", () => {
    render(doc, model(page));
    render(doc, model(page));
    // 10 items, forum and choice ignored by default: 8 checkboxes
    expect(doc.querySelectorAll(".mtd-checkbox")).toHaveLength(8);
    expect(doc.querySelectorAll(".mtd-menu-btn")).toHaveLength(10);
    expect(doc.querySelectorAll("li.activity.mtd-ignored")).toHaveLength(2);
    expect(doc.querySelectorAll(".mtd-progress")).toHaveLength(1);
  });

  it("reflects done state and section badges", () => {
    const course = { ...emptyCourse(), done: [3979856] }; // 01_Introduction_Lithography, section 1
    render(doc, model(page, { course }));
    const li = doc.getElementById("module-3979856")!;
    expect(li.classList.contains("mtd-done")).toBe(true);
    expect(li.querySelector<HTMLInputElement>(".mtd-checkbox")!.checked).toBe(true);
    const badge1 = page.sections[1]!.headingEl!.closest("li.section")!.querySelector(".mtd-badge")!;
    expect(badge1.textContent).toBe("1/2");
    expect(badge1.classList.contains("mtd-complete")).toBe(false);
    // section 0 holds only the announcements forum, which is ignored: no badge
    expect(page.sections[0]!.headingEl!.closest("li.section")!.querySelector(".mtd-badge")).toBeNull();
    expect(doc.querySelector(".mtd-progress-text")!.textContent).toBe("1 of 8 done");
  });

  it("marks a section complete and removes a badge that becomes empty", () => {
    const course = { ...emptyCourse(), done: [3979856, 3985853] };
    render(doc, model(page, { course }));
    const section1 = page.sections[1]!.headingEl!.closest("li.section")!;
    expect(section1.querySelector(".mtd-badge")!.classList.contains("mtd-complete")).toBe(true);
    expect(section1.querySelector(".mtd-badge")!.textContent).toBe("2/2");
    // Ignoring files and recordings at course level leaves nothing tracked (forum and choice are ignored globally).
    const ignored = { ...course, typeRules: { resource: "ignore" as const, lti: "ignore" as const } };
    render(doc, model(page, { course: ignored }));
    expect(section1.querySelector(".mtd-badge")).toBeNull();
    expect(doc.querySelectorAll(".mtd-checkbox")).toHaveLength(0);
  });

  it("shows fallback note and messages", () => {
    render(doc, model(page, { fallback: true, message: "Could not save" }));
    const bar = doc.querySelector(".mtd-progress")!;
    expect(bar.textContent).toContain("Course state unavailable");
    expect(bar.textContent).toContain("Could not save");
    render(doc, model(page));
    expect(doc.querySelector(".mtd-progress")!.textContent).not.toContain("unavailable");
  });

  it("renders without progress (before the state call returns)", () => {
    render(doc, model(page, { progress: null }));
    expect(doc.querySelectorAll(".mtd-checkbox")).toHaveLength(8);
    expect(doc.querySelectorAll(".mtd-badge")).toHaveLength(0);
    expect(doc.querySelector(".mtd-progress-text")!.textContent).toBe("Loading…");
  });

  it("dispatches checkbox and menu actions through installed handlers", () => {
    const onToggleDone = vi.fn();
    const onMenuAction = vi.fn();
    installHandlers(doc, { onToggleDone, onMenuAction, onDownload: vi.fn() });
    render(doc, model(page));

    const li = doc.getElementById("module-3979856")!;
    const box = li.querySelector<HTMLInputElement>(".mtd-checkbox")!;
    box.checked = true;
    box.dispatchEvent(new Event("change", { bubbles: true }));
    expect(onToggleDone).toHaveBeenCalledWith(3979856, true);

    li.querySelector<HTMLButtonElement>(".mtd-menu-btn")!.click();
    expect(li.querySelector(".mtd-menu")!.classList.contains("mtd-open")).toBe(true);
    const labels = Array.from(li.querySelectorAll(".mtd-menu-item")).map((b) => b.textContent);
    expect(labels).toEqual(["Ignore this item", "Ignore all Files in this course", "Ignore all Files everywhere"]);
    li.querySelectorAll<HTMLButtonElement>(".mtd-menu-item")[1]!.click();
    expect(onMenuAction).toHaveBeenCalledWith("course", "ignore", { cmid: 3979856, type: "resource" });
    expect(li.querySelector(".mtd-menu")!.classList.contains("mtd-open")).toBe(false);
  });

  it("places controls outside the activity grid", () => {
    render(doc, model(page));
    const li = doc.getElementById("module-3979856")!;
    const grid = li.querySelector(".activity-grid")!;
    expect(grid.previousElementSibling!.classList.contains("mtd-check")).toBe(true);
    expect(grid.querySelector(".mtd-check, .mtd-menu-wrap")).toBeNull();
    expect(grid.parentElement!.lastElementChild!.classList.contains("mtd-menu-wrap")).toBe(true);
  });

  it("toggles mtd-open on the wrap and aria-expanded with the menu", () => {
    installHandlers(doc, { onToggleDone: vi.fn(), onMenuAction: vi.fn(), onDownload: vi.fn() });
    render(doc, model(page));
    const li = doc.getElementById("module-3979856")!;
    const wrap = li.querySelector(".mtd-menu-wrap")!;
    const btn = li.querySelector<HTMLButtonElement>(".mtd-menu-btn")!;
    expect(btn.hasAttribute("aria-haspopup")).toBe(false);
    expect(btn.getAttribute("aria-expanded")).toBe("false");
    btn.click();
    expect(wrap.classList.contains("mtd-open")).toBe(true);
    expect(btn.getAttribute("aria-expanded")).toBe("true");
    doc.body.click();
    expect(wrap.classList.contains("mtd-open")).toBe(false);
    expect(btn.getAttribute("aria-expanded")).toBe("false");
  });

  it("labels checkboxes and keeps menu buttons across unchanged re-renders", () => {
    render(doc, model(page));
    const li = doc.getElementById("module-3979856")!;
    expect(li.querySelector(".mtd-checkbox")!.getAttribute("aria-label")).toBe("Mark 01_Introduction_Lithography as done");
    const first = li.querySelector(".mtd-menu-item");
    render(doc, model(page));
    expect(li.querySelector(".mtd-menu-item")).toBe(first);
    const course = { ...emptyCourse(), itemOverrides: { "3979856": "ignore" as const } };
    render(doc, model(page, { course }));
    expect(li.querySelector(".mtd-menu-item")!.textContent).toBe("Track this item");
  });

  it("keeps an aligned marker instead of a checkbox for ignored items, and swaps back", () => {
    render(doc, model(page));
    const forum = doc.getElementById("module-3828430")!;
    expect(forum.querySelector(".mtd-check .mtd-ignored-mark")).not.toBeNull();
    const course = { ...emptyCourse(), itemOverrides: { "3828430": "track" as const } };
    render(doc, model(page, { course }));
    expect(forum.querySelector(".mtd-ignored-mark")).toBeNull();
    expect(forum.querySelectorAll(".mtd-check")).toHaveLength(1);
    expect(forum.querySelector(".mtd-check .mtd-checkbox")).not.toBeNull();
  });

  it("shows percent, a complete state and an empty state on the progress card", () => {
    const tracked = page.sections.flatMap((s) => s.items).filter((i) => i.type === "resource" || i.type === "lti");
    render(doc, model(page, { course: { ...emptyCourse(), done: [tracked[0]!.cmid, tracked[1]!.cmid] } }));
    const bar = doc.querySelector(".mtd-progress")!;
    expect(doc.querySelector(".mtd-progress-percent")!.textContent).toBe("25%");
    expect(bar.classList.contains("mtd-complete")).toBe(false);

    render(doc, model(page, { course: { ...emptyCourse(), done: tracked.map((i) => i.cmid) } }));
    expect(bar.classList.contains("mtd-complete")).toBe(true);
    expect(doc.querySelector(".mtd-progress-percent")!.textContent).toBe("100%");

    render(doc, model(page, { course: { ...emptyCourse(), typeRules: { resource: "ignore", lti: "ignore" } } }));
    expect(doc.querySelector(".mtd-progress-text")!.textContent).toBe("Nothing to track yet");
    expect(doc.querySelector(".mtd-progress-percent")!.textContent).toBe("");
  });

  it("names the type in the menu heading and closes the menu with Escape", () => {
    installHandlers(doc, { onToggleDone: vi.fn(), onMenuAction: vi.fn(), onDownload: vi.fn() });
    render(doc, model(page));
    const li = doc.getElementById("module-3979856")!;
    li.querySelector<HTMLButtonElement>(".mtd-menu-btn")!.click();
    expect(li.querySelector(".mtd-menu-heading")!.textContent).toBe("File");
    li.querySelector<HTMLElement>(".mtd-menu-heading")!.click(); // clicks inside the menu keep it open
    expect(li.querySelector(".mtd-menu")!.classList.contains("mtd-open")).toBe(true);
    doc.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    expect(li.querySelector(".mtd-menu")!.classList.contains("mtd-open")).toBe(false);
  });

  it("offers Track labels for an ignored item and keeps its menu usable", () => {
    installHandlers(doc, { onToggleDone: vi.fn(), onMenuAction: vi.fn(), onDownload: vi.fn() });
    render(doc, model(page));
    const forum = doc.getElementById("module-3828430")!; // Ankündigungen
    expect(forum.querySelector(".mtd-checkbox")).toBeNull();
    forum.querySelector<HTMLButtonElement>(".mtd-menu-btn")!.click();
    const labels = Array.from(forum.querySelectorAll(".mtd-menu-item")).map((b) => b.textContent);
    expect(labels).toEqual(["Track this item", "Track all Forums in this course", "Track all Forums everywhere"]);
  });
});

describe("render on a onetopic course (Thermodynamics, Oct 27 tab)", () => {
  it("puts badges on tabs from the full seen cache", () => {
    const doc = loadPage("thermoOct27");
    const page = parsePage(doc)!;
    const seen: SeenCache = {
      ...seenFromPage(page),
      "3957904": { section: 4, type: "resource" },
      "3957910": { section: 4, type: "resource" },
    };
    const course = { ...emptyCourse(), done: [3957904, 3957930] };
    render(doc, { page, course, global: DEFAULT_GLOBAL, progress: computeProgress(seen, course, DEFAULT_GLOBAL), fallback: false, message: null, disabled: false, download: { busy: false, status: null } });
    const tab4 = page.tabs!.find((t) => t.num === 4)!.el;
    const tab6 = page.tabs!.find((t) => t.num === 6)!.el;
    const tab0 = page.tabs!.find((t) => t.num === 0)!.el;
    expect(tab4.querySelector(".mtd-badge")!.textContent).toBe("1/2");
    expect(tab6.querySelector(".mtd-badge")!.textContent).toBe("1/7");
    expect(tab0.querySelector(".mtd-badge")).toBeNull();
    expect(doc.querySelector(".mtd-progress-text")!.textContent).toBe("2 of 9 done");
  });
});
