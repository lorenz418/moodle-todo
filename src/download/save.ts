/** Sent by the content script; only the background may use the downloads API. */
export interface SaveRequest {
  type: "mtd-save";
  url: string;
  /** Path relative to Chrome's download folder. */
  path: string;
}

export interface SaveResponse {
  ok: boolean;
}

/** The part of chrome.downloads that saving needs. */
export interface DownloadsApi {
  download(options: { url: string; filename: string; conflictAction: "overwrite"; saveAs: false }): Promise<number>;
  search(query: { id: number }): Promise<Array<{ state?: string }>>;
  onChanged: {
    addListener(listener: (delta: { id: number; state?: { current?: string } }) => void): void;
    removeListener(listener: (delta: { id: number; state?: { current?: string } }) => void): void;
  };
}

/**
 * Accepts only what the content script legitimately asks for: a Moodle file
 * from the sender's own site, saved to a plain path inside the download folder.
 */
export function isSaveRequest(message: unknown, senderUrl: string | undefined): message is SaveRequest {
  const m = message as Partial<SaveRequest> | null;
  if (!m || m.type !== "mtd-save" || typeof m.url !== "string" || typeof m.path !== "string" || !senderUrl) return false;
  try {
    const url = new URL(m.url);
    if (url.origin !== new URL(senderUrl).origin || !url.pathname.includes("/pluginfile.php/")) return false;
  } catch {
    return false;
  }
  const segments = m.path.split("/");
  return segments.length > 1 && segments.every((s) => s !== "" && s !== "." && s !== ".." && !/[\\:]/.test(s));
}

/** Downloads one file and resolves once it is fully written (or has failed). Never throws. */
export async function saveFile(downloads: DownloadsApi, request: SaveRequest): Promise<SaveResponse> {
  try {
    const id = await downloads.download({ url: request.url, filename: request.path, conflictAction: "overwrite", saveAs: false });
    const ok = await new Promise<boolean>((resolve) => {
      const settle = (state: string | undefined): void => {
        if (state !== "complete" && state !== "interrupted") return;
        downloads.onChanged.removeListener(listener);
        resolve(state === "complete");
      };
      const listener = (delta: { id: number; state?: { current?: string } }): void => {
        if (delta.id === id) settle(delta.state?.current);
      };
      downloads.onChanged.addListener(listener);
      // A small file can finish before the listener is attached.
      downloads.search({ id }).then((items) => settle(items[0]?.state), () => {});
    });
    return { ok };
  } catch {
    return { ok: false };
  }
}
