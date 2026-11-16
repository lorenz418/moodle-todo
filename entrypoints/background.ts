import { isSaveRequest, saveFile, type DownloadsApi } from "../src/download/save";

export default defineBackground(() => {
  // The toolbar icon opens the settings page; there is no popup.
  browser.action.onClicked.addListener(() => {
    browser.runtime.openOptionsPage();
  });

  // Content scripts cannot use the downloads API, so the course page asks for each file here.
  browser.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (sender.id !== browser.runtime.id || !isSaveRequest(message, sender.url)) return;
    saveFile(browser.downloads as unknown as DownloadsApi, message).then(sendResponse);
    return true; // respond once the download has finished
  });
});
