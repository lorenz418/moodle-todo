import { describe, expect, it, vi } from "vitest";
import { isSaveRequest, saveFile, type DownloadsApi, type SaveRequest } from "../../src/download/save";

const PAGE = "https://moodle.example/course/view.php?id=7";
const request = (over: Partial<SaveRequest> = {}): SaveRequest => ({
  type: "mtd-save",
  url: "https://moodle.example/pluginfile.php/10/mod_resource/content/1/a.pdf",
  path: "Moodle/Course/Week 1/a.pdf",
  ...over,
});

type Listener = Parameters<DownloadsApi["onChanged"]["addListener"]>[0];

function fakeDownloads(stateAtSearch?: string) {
  const listeners = new Set<Listener>();
  const api: DownloadsApi = {
    download: vi.fn(async () => 42),
    search: vi.fn(async () => [{ state: stateAtSearch }]),
    onChanged: { addListener: (l) => listeners.add(l), removeListener: (l) => listeners.delete(l) },
  };
  const emit = (id: number, state: string): void => listeners.forEach((l) => l({ id, state: { current: state } }));
  return { api, emit, listeners };
}

describe("isSaveRequest", () => {
  it("accepts a Moodle file from the sender's site and a plain relative path", () => {
    expect(isSaveRequest(request(), PAGE)).toBe(true);
    expect(isSaveRequest(request({ path: "Uni/WS 26/Course/a.pdf" }), PAGE)).toBe(true);
  });

  it("rejects other sites, other pages and paths outside the folder", () => {
    expect(isSaveRequest(request({ url: "https://evil.example/pluginfile.php/1/a.pdf" }), PAGE)).toBe(false);
    expect(isSaveRequest(request({ url: "https://moodle.example/login/index.php" }), PAGE)).toBe(false);
    expect(isSaveRequest(request({ path: "Moodle/../../.zshrc" }), PAGE)).toBe(false);
    expect(isSaveRequest(request({ path: "/etc/a.pdf" }), PAGE)).toBe(false);
    expect(isSaveRequest(request({ path: "C:\\Users\\a.pdf" }), PAGE)).toBe(false);
    expect(isSaveRequest(request({ path: "a.pdf" }), PAGE)).toBe(false);
    expect(isSaveRequest(request(), undefined)).toBe(false);
    expect(isSaveRequest({ type: "other" }, PAGE)).toBe(false);
    expect(isSaveRequest(null, PAGE)).toBe(false);
  });
});

describe("saveFile", () => {
  it("resolves once the download is complete and replaces an existing file", async () => {
    const { api, emit, listeners } = fakeDownloads("in_progress");
    const result = saveFile(api, request());
    await new Promise((r) => setTimeout(r, 0));
    emit(7, "complete"); // another download
    emit(42, "complete");
    expect(await result).toEqual({ ok: true });
    expect(api.download).toHaveBeenCalledWith({ url: request().url, filename: request().path, conflictAction: "overwrite", saveAs: false });
    expect(listeners.size).toBe(0);
  });

  it("reports an interrupted download as failed", async () => {
    const { api, emit } = fakeDownloads("in_progress");
    const result = saveFile(api, request());
    await new Promise((r) => setTimeout(r, 0));
    emit(42, "interrupted");
    expect(await result).toEqual({ ok: false });
  });

  it("notices a download that finished before it could listen", async () => {
    const { api } = fakeDownloads("complete");
    expect(await saveFile(api, request())).toEqual({ ok: true });
  });

  it("reports failure when the download cannot be started", async () => {
    const { api } = fakeDownloads();
    api.download = vi.fn(async () => { throw new Error("Invalid filename"); });
    expect(await saveFile(api, request())).toEqual({ ok: false });
  });
});
