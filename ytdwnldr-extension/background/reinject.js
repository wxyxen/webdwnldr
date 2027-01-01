// After an install, update or reload, tabs that were already open keep the old page
// buttons, which can no longer reach the extension. Load the current scripts into them.
export const reinjectContentScripts = async () => {
  if (!chrome.scripting?.executeScript || !chrome.tabs?.query) return;
  const scripts = chrome.runtime.getManifest?.().content_scripts || [];
  for (const { matches, js } of scripts) {
    const tabs = await chrome.tabs.query({ url: matches }).catch(() => []);
    await Promise.all(
      tabs
        .filter((tab) => typeof tab.id === 'number' && !tab.discarded)
        .map((tab) => chrome.scripting.executeScript({ target: { tabId: tab.id }, files: js }).catch(() => {}))
    );
  }
};
