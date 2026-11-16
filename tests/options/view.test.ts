import { describe, expect, it, vi } from "vitest";
import { renderOptions, type OptionsActions, type OptionsData } from "../../src/options/view";
import { DEFAULT_GLOBAL, emptyCourse } from "../../src/types";

function data(partial: Partial<OptionsData> = {}): OptionsData {
  return {
    global: DEFAULT_GLOBAL,
    types: ["resource", "forum", "choice", "h5pactivity"],
    courses: [
      { id: 7, data: { ...emptyCourse(), name: "Nano", typeRules: { url: "track" }, itemOverrides: { "1": "ignore", "2": "ignore" } } },
      { id: 8, data: { ...emptyCourse(), done: [1] } },
    ],
    version: "0.1.0",
    ...partial,
  };
}

function actions(): OptionsActions {
  return { setGlobalType: vi.fn(), setCourseType: vi.fn(), resetCourseRules: vi.fn(), removeCourse: vi.fn(), setDownloadDir: vi.fn(), manageExtension: vi.fn(), uninstall: vi.fn() };
}

describe("renderOptions", () => {
  it("renders a toggle per type with the current global value", () => {
    const root = document.createElement("div");
    renderOptions(root, data(), actions());
    const checked = root.querySelectorAll<HTMLInputElement>("input[type=radio][data-type]:not([data-course]):checked");
    expect(Array.from(checked).map((r) => [r.dataset.type, r.value])).toEqual([
      ["resource", "track"], ["forum", "ignore"], ["choice", "ignore"], ["h5pactivity", "track"],
    ]);
    expect(root.textContent).toContain("File");
    expect(root.textContent).toContain("h5pactivity");
  });

  it("calls setGlobalType when a toggle changes", () => {
    const root = document.createElement("div");
    const a = actions();
    renderOptions(root, data(), a);
    document.body.append(root); // jsdom only fires change for connected radios
    const ignore = root.querySelector<HTMLInputElement>('input[data-type="resource"][value="ignore"]')!;
    ignore.click();
    root.remove();
    expect(a.setGlobalType).toHaveBeenCalledWith("resource", "ignore");
  });

  it("lists courses sorted by title, with an id fallback, their rules and override counts", () => {
    const root = document.createElement("div");
    renderOptions(root, data(), actions());
    const cards = root.querySelectorAll(".course");
    expect(cards).toHaveLength(2);
    // "Course 8" sorts before "Nano"
    expect(cards[0]!.querySelector("h3")!.textContent).toBe("Course 8");
    expect(cards[0]!.textContent).toContain("Using global rules");
    expect(cards[0]!.textContent).toContain("1 done");
    expect(cards[1]!.querySelector("h3")!.textContent).toBe("Nano");
    expect(cards[1]!.textContent).toContain("Links tracked");
    expect(cards[1]!.textContent).toContain("2 items set individually");
  });

  it("confirms before resetting", () => {
    const root = document.createElement("div");
    const a = actions();
    renderOptions(root, data(), a);
    const nano = Array.from(root.querySelectorAll(".course")).find((c) => c.querySelector("h3")!.textContent === "Nano")!;
    const other = Array.from(root.querySelectorAll(".course")).find((c) => c.querySelector("h3")!.textContent === "Course 8")!;
    vi.stubGlobal("confirm", vi.fn(() => false));
    nano.querySelector<HTMLButtonElement>('button[data-action="reset-rules"]')!.click();
    expect(a.resetCourseRules).not.toHaveBeenCalled();
    vi.stubGlobal("confirm", vi.fn(() => true));
    nano.querySelector<HTMLButtonElement>('button[data-action="reset-rules"]')!.click();
    expect(a.resetCourseRules).toHaveBeenCalledWith(7);
    other.querySelector<HTMLButtonElement>('button[data-action="remove"]')!.click();
    expect(a.removeCourse).toHaveBeenCalledWith(8);
    vi.unstubAllGlobals();
  });

  it("sets course rules with Global, Track or Ignore for every type", () => {
    const root = document.createElement("div");
    const a = actions();
    const courses = [{ id: 7, data: { ...emptyCourse(), name: "Nano", typeRules: { forum: "track" as const } } }];
    renderOptions(root, data({ courses }), a);
    document.body.append(root);
    const radios = Array.from(root.querySelectorAll<HTMLInputElement>('input[data-course="7"]:checked'));
    expect(radios.map((r) => [r.dataset.type, r.value])).toEqual([["resource", "global"], ["forum", "track"], ["choice", "global"], ["h5pactivity", "global"]]);
    expect(root.querySelector(".course-rules")!.textContent).toContain("Global setting: Ignore");
    root.querySelector<HTMLInputElement>('input[data-course="7"][data-type="resource"][value="ignore"]')!.click();
    root.querySelector<HTMLInputElement>('input[data-course="7"][data-type="forum"][value="global"]')!.click();
    root.remove();
    expect(a.setCourseType).toHaveBeenNthCalledWith(1, 7, "resource", "ignore");
    expect(a.setCourseType).toHaveBeenNthCalledWith(2, 7, "forum", null);
  });

  it("keeps an open course open across re-renders", () => {
    const root = document.createElement("div");
    renderOptions(root, data(), actions());
    root.querySelector<HTMLDetailsElement>('details[data-course="7"]')!.open = true;
    renderOptions(root, data(), actions());
    expect(root.querySelector<HTMLDetailsElement>('details[data-course="7"]')!.open).toBe(true);
    expect(root.querySelector<HTMLDetailsElement>('details[data-course="8"]')!.open).toBe(false);
  });

  it("has a collapsed Extension panel with manage and remove, kept open across re-renders", () => {
    const root = document.createElement("div");
    const a = actions();
    renderOptions(root, data(), a);
    const panel = root.querySelector<HTMLDetailsElement>("details[data-panel=extension]")!;
    expect(panel.open).toBe(false);
    expect(panel.textContent).toContain("Version 0.1.0");
    panel.querySelector<HTMLButtonElement>('button[data-action="manage"]')!.click();
    panel.querySelector<HTMLButtonElement>('button[data-action="uninstall"]')!.click();
    expect(a.manageExtension).toHaveBeenCalled();
    expect(a.uninstall).toHaveBeenCalled();
    panel.open = true;
    renderOptions(root, data(), a);
    expect(root.querySelector<HTMLDetailsElement>("details[data-panel=extension]")!.open).toBe(true);
  });

  it("keeps keyboard focus on the same control across re-renders", () => {
    const root = document.createElement("div");
    document.body.append(root);
    renderOptions(root, data(), actions());
    root.querySelector<HTMLInputElement>('input[data-type="forum"][value="track"]:not([data-course])')!.focus();
    renderOptions(root, data(), actions());
    const active = document.activeElement as HTMLInputElement;
    expect([active.dataset.type, active.value, active.dataset.course]).toEqual(["forum", "track", undefined]);

    root.querySelector<HTMLDetailsElement>('details[data-course="8"]')!.open = true;
    root.querySelector<HTMLInputElement>('input[data-course="8"][data-type="resource"][value="ignore"]')!.focus();
    renderOptions(root, data(), actions());
    const again = document.activeElement as HTMLInputElement;
    expect([again.dataset.course, again.dataset.type, again.value]).toEqual(["8", "resource", "ignore"]);

    root.querySelectorAll<HTMLButtonElement>('button[data-action="reset-rules"]')[1]!.focus();
    renderOptions(root, data(), actions());
    expect(document.activeElement).toBe(root.querySelectorAll('button[data-action="reset-rules"]')[1]);
    root.remove();
  });

  it("shows an empty state", () => {
    const root = document.createElement("div");
    renderOptions(root, data({ courses: [] }), actions());
    expect(root.textContent).toContain("No courses yet");
  });
});

describe("renderOptions escaping", () => {
  it("renders a hostile course name as text", () => {
    const root = document.createElement("div");
    const name = "<img src=x onerror=alert(1)>";
    renderOptions(root, data({ courses: [{ id: 9, data: { ...emptyCourse(), name } }] }), actions());
    expect(root.querySelector("img")).toBeNull();
    expect(root.querySelector(".course h3")!.textContent).toBe(name);
  });

  describe("download folder", () => {
    const field = (root: HTMLElement) => root.querySelector<HTMLInputElement>('input[name="download-dir"]')!;
    const type = (input: HTMLInputElement, value: string) => {
      input.value = value;
      input.dispatchEvent(new Event("input", { bubbles: true }));
      input.dispatchEvent(new Event("change", { bubbles: true }));
    };

    it("shows the default folder and no reset button", () => {
      const root = document.createElement("div");
      renderOptions(root, data(), actions());
      expect(field(root).value).toBe("Moodle");
      expect(root.querySelector(".path-preview")!.textContent).toBe("Files go to Downloads/Moodle/<course name>/");
      expect(root.querySelector('[data-action="reset-download-dir"]')).toBeNull();
    });

    it("saves a cleaned folder and previews it", () => {
      const root = document.createElement("div");
      const a = actions();
      renderOptions(root, data(), a);
      type(field(root), " /Uni//WS 26/../Moodle/ ");
      expect(a.setDownloadDir).toHaveBeenCalledWith("Uni/WS 26/Moodle");
      expect(field(root).value).toBe("Uni/WS 26/Moodle");
      expect(root.querySelector(".path-preview")!.textContent).toBe("Files go to Downloads/Uni/WS 26/Moodle/<course name>/");
    });

    it("allows no extra folder and offers the default again", () => {
      const root = document.createElement("div");
      const a = actions();
      renderOptions(root, data({ global: { ...DEFAULT_GLOBAL, downloadDir: "" } }), a);
      expect(field(root).value).toBe("");
      expect(root.querySelector(".path-preview")!.textContent).toBe("Files go to Downloads/<course name>/");
      root.querySelector<HTMLButtonElement>('[data-action="reset-download-dir"]')!.click();
      expect(a.setDownloadDir).toHaveBeenCalledWith("Moodle");
    });

    it("does not save when nothing changed", () => {
      const root = document.createElement("div");
      const a = actions();
      renderOptions(root, data(), a);
      type(field(root), "Moodle/");
      expect(a.setDownloadDir).not.toHaveBeenCalled();
    });
  });
});
