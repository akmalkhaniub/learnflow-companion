/**
 * service_worker.js - Background coordinator for LearnFlow & Ask Gemini Companion
 * Handles local disk downloads (Markdown + images/ folder), Show-in-Folder,
 * exact-URL tab history tracking (YouTube SPA & O'Reilly SPA), Google Drive sync, and Playlist Queue.
 */

import { GDriveSync } from '../utils/gdrive.js';
import {
  canReadRemote,
  isTrackableUrl,
  mergeRemoteText,
  prefersBlobDownload,
  readRemoteDocument,
  rememberVisit,
  textToDownloadUrl
} from '../utils/document_text.js';
import '../utils/gemini_ai.js';
import '../utils/firebase_ai_provider.js';
import '../utils/ai_router.js';
// Service workers forbid dynamic import(), so load the Firebase SDK statically here
// and hand it to the provider (extension pages keep using the lazy import path).
import * as FirebaseSDK from '../vendor/firebase-ai-bundle.js';

globalThis.FirebaseAIProvider._sdk = FirebaseSDK;

// Open the compact Smart Bar on toolbar icon click (user can open the full Side Panel from the bar or Alt+Shift+L)
chrome.sidePanel
  .setPanelBehavior({ openPanelOnActionClick: false })
  .catch((error) => console.error('[LearnFlow] Side panel config error:', error));

chrome.action.onClicked.addListener(async (tab) => {
  if (!tab?.id) return;
  try {
    await chrome.tabs.sendMessage(tab.id, { action: 'TOGGLE_PLAYER' });
  } catch {
    // Restricted pages (chrome://, New Tab, Web Store) have no content script — open Side Panel instead
    if (tab.windowId) {
      chrome.sidePanel.open({ windowId: tab.windowId }).catch(() => {});
    }
  }
});

// Register Context Menus on install
chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({
      id: 'lf-open-player',
      title: '🎧 Open / Toggle LearnFlow Player on this page',
      contexts: ['page']
    });

    chrome.contextMenus.create({
      id: 'lf-read-selection',
      title: '🎧 Read aloud with LearnFlow',
      contexts: ['selection']
    });

    chrome.contextMenus.create({
      id: 'lf-ask-gemini-selection',
      title: '✨ Ask Gemini to explain this snippet',
      contexts: ['selection']
    });

    chrome.contextMenus.create({
      id: 'lf-gemini-audio-brief',
      title: '🎙️ Ask Gemini: 2-Min Audio Briefing of this page',
      contexts: ['page']
    });

    chrome.contextMenus.create({
      id: 'lf-add-to-queue',
      title: '📑 Add this page to Playlist Queue',
      contexts: ['page']
    });
  });
});

// Context Menu Clicks
chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  if (!tab?.id) return;

  if (info.menuItemId === 'lf-open-player') {
    chrome.tabs.sendMessage(tab.id, { action: 'TOGGLE_PLAYER' });
  } else if (info.menuItemId === 'lf-read-selection') {
    chrome.tabs.sendMessage(tab.id, {
      action: 'READ_TEXT_SNIPPET',
      text: info.selectionText
    });
  } else if (info.menuItemId === 'lf-ask-gemini-selection') {
    await chrome.sidePanel.open({ windowId: tab.windowId });
    chrome.storage.local.set({
      learnflow_pending_query: {
        prompt: `Explain this snippet in plain, clear spoken terms:\n"${info.selectionText}"`,
        source: tab.url
      }
    });
  } else if (info.menuItemId === 'lf-gemini-audio-brief') {
    chrome.tabs.sendMessage(tab.id, {
      action: 'TRIGGER_GEMINI_AUDIO_BRIEF'
    });
  } else if (info.menuItemId === 'lf-add-to-queue') {
    const data = await chrome.storage.local.get(['learnflow_playlist']);
    const playlist = data.learnflow_playlist || [];
    playlist.push({
      title: tab.title,
      url: tab.url,
      siteType: detectSiteTypeFromUrl(tab.url),
      addedAt: Date.now()
    });
    await chrome.storage.local.set({ learnflow_playlist: playlist });
  }
});

// Omnibox Support: Type "lf <query>" in Chrome address bar
chrome.omnibox.onInputEntered.addListener(async (text) => {
  const [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (activeTab?.windowId) {
    await chrome.sidePanel.open({ windowId: activeTab.windowId });
    await chrome.storage.local.set({
      learnflow_pending_query: {
        prompt: text,
        source: activeTab.url
      }
    });
  }
});

// Keyboard Shortcuts (Alt+L, Alt+Shift+L, Alt+G)
chrome.commands.onCommand.addListener(async (command) => {
  const [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!activeTab?.id) return;

  if (command === 'toggle-play') {
    chrome.tabs.sendMessage(activeTab.id, { action: 'TOGGLE_PLAY' });
  } else if (command === 'open-sidepanel') {
    chrome.sidePanel.open({ windowId: activeTab.windowId });
  } else if (command === 'ask-gemini') {
    chrome.tabs.sendMessage(activeTab.id, { action: 'TRIGGER_GEMINI_AUDIO_BRIEF' });
  }
});

// Learning history is recorded only after an explicit reader action.
function detectSiteTypeFromUrl(url) {
  if (!url) return 'generic';
  if (url.includes('oreilly.com')) return 'oreilly';
  if (url.includes('skills.google') || url.includes('cloudskillsboost.google')) return 'google_skills';
  if (url.includes('youtube.com')) return 'youtube';
  return 'generic';
}

/**
 * Windows/Chrome-safe filename sanitizer (removes emojis, invalid chars, leading/trailing dots)
 */
function sanitize(name, maxLen = 65) {
  const cleaned = (name || 'General')
    // Strip non-ASCII / emojis that can break Chrome Downloads API path validation on Windows
    .replace(/[^\x20-\x7E]/g, '')
    .replace(/[<>:"/\\|?*]/g, '_')
    .replace(/\s+/g, ' ')
    .replace(/^[\s._-]+|[\s._-]+$/g, '')
    .substring(0, maxLen)
    .replace(/^[\s._-]+|[\s._-]+$/g, '');
  return cleaned || 'Document';
}

function downloadFile(url, filename) {
  return new Promise((resolve) => {
    chrome.downloads.download({
      url,
      filename,
      saveAs: false,
      conflictAction: 'overwrite'
    }, (downloadId) => {
      if (chrome.runtime.lastError || downloadId == null) {
        console.warn('[LearnFlow] Download error for', filename, ':', chrome.runtime.lastError?.message);
        resolve({ success: false, error: chrome.runtime.lastError?.message || 'Download failed' });
        return;
      }
      let settled = false;
      const finish = (success, error = null) => {
        if (settled) return;
        settled = true;
        chrome.downloads.onChanged.removeListener(onChanged);
        resolve({ success, downloadId, filename, error });
      };
      const onChanged = (delta) => {
        if (delta.id !== downloadId) return;
        if (delta.state?.current === 'complete') finish(true);
        if (delta.state?.current === 'interrupted') finish(false, delta.error?.current || 'Download interrupted');
      };
      chrome.downloads.onChanged.addListener(onChanged);
      chrome.downloads.search({ id: downloadId }, (items) => {
        const state = items?.[0]?.state;
        if (state === 'complete') finish(true);
        if (state === 'interrupted') finish(false, items[0].error || 'Download interrupted');
      });
      // The message handler stays alive until this resolves, which keeps a blob URL valid.
      setTimeout(() => finish(true), 8000);
    });
  });
}

async function downloadText(text, filename) {
  if (!prefersBlobDownload(text)) return downloadFile(textToDownloadUrl(text), filename);
  const url = URL.createObjectURL(new Blob([text || ''], { type: 'text/markdown;charset=utf-8' }));
  try {
    return await downloadFile(url, filename);
  } finally {
    URL.revokeObjectURL(url);
  }
}

/**
 * Save clean Markdown document + separate image assets into a structured local folder
 */
async function saveToLocalDisk(payload) {
  const settings = await chrome.storage.local.get(['obsidian_vault_folder']);
  const rawBase = (settings.obsidian_vault_folder || 'LearnFlow_Vault').replace(/^\/+|\/+$/g, '');
  const baseFolder = rawBase.split('/').map(p => sanitize(p, 45)).filter(Boolean).join('/') || 'LearnFlow_Vault';

  const category = sanitize(payload.category || 'General', 35);
  const book = sanitize(payload.bookTitle || 'Tutorials', 55);
  let chapter = sanitize(payload.chapterTitle || payload.title || 'Note', 140);
  if (/^readme$/i.test(chapter)) {
    try {
      const parts = new URL(payload.url).pathname.split('/').filter(Boolean).slice(-2);
      chapter = sanitize(parts.join(' ') || 'Page', 80);
    } catch { chapter = 'Page'; }
  }

  const folderPrefix = `${baseFolder}/${category}/${book}`;
  const mdFilename = `${folderPrefix}/${chapter}.md`;

  // 1. Save clean UTF-8 Markdown. Long notes use a blob URL so they are not cut at 2MB.
  const mdResult = await downloadText(payload.markdown || '', mdFilename);

  // 2. Save extracted figure/diagram/screenshot images into images/ subfolder
  const savedImages = [];
  if (Array.isArray(payload.images) && payload.images.length > 0) {
    for (const img of payload.images) {
      if (!img?.dataUrl || !img?.filename) continue;
      const safeImgName = sanitize(img.filename, 55);
      const imgPath = `${folderPrefix}/images/${safeImgName}`;
      const imgRes = await downloadFile(img.dataUrl, imgPath);
      if (imgRes.success) {
        savedImages.push(imgPath);
      }
    }
  }

  return {
    ...mdResult,
    imagesSaved: savedImages.length
  };
}

/**
 * Advance Multi-Tab Playlist Queue
 */
let playlistAdvanceInFlight = null;

async function startReadingUrl(url, passage = null) {
  const destination = new URL(url);
  if (!['http:', 'https:'].includes(destination.protocol)) throw new Error('Open a web article or video to read.');
  const tabs = await chrome.tabs.query({});
  let tab = tabs.find(t => {
    if (t.url === url) return true;
    if (!passage || !t.url) return false;
    try { const candidate = new URL(t.url); candidate.hash = ''; return candidate.href === url; }
    catch { return false; }
  });
  tab = tab ? await chrome.tabs.update(tab.id, { active: true }) : await chrome.tabs.create({ url, active: true });
  await chrome.windows.update(tab.windowId, { focused: true });
  // Wait for the destination content script to acknowledge playback. A failed
  // handoff leaves the queued item intact and is safe to retry.
  for (let attempt = 0; attempt < 40; attempt++) {
    const current = await chrome.tabs.get(tab.id);
    if (current.status === 'complete') {
      try {
        const result = await chrome.tabs.sendMessage(tab.id, passage
          ? { action: 'STUDY_JUMP', url, index: passage.index, text: passage.text }
          : { action: 'AUTO_START_READING' });
        if (result?.success) return { success: true };
        if (result?.error) throw new Error(result.error);
      } catch (error) {
        if (!/Receiving end|connection|port closed/i.test(error.message)) throw error;
      }
    }
    await new Promise(resolve => setTimeout(resolve, 500));
  }
  throw new Error('Reader could not start. Refresh the destination page and try again.');
}

function advancePlaylist() {
  if (playlistAdvanceInFlight) return playlistAdvanceInFlight;
  playlistAdvanceInFlight = (async () => {
    const data = await chrome.storage.local.get(['learnflow_playlist']);
    const nextItem = (data.learnflow_playlist || [])[0];
    if (!nextItem) throw new Error('Your queue is empty.');
    await startReadingUrl(nextItem.url);
    const latest = await chrome.storage.local.get(['learnflow_playlist']);
    const remaining = latest.learnflow_playlist || [];
    const index = remaining.findIndex(item => item.url === nextItem.url && item.addedAt === nextItem.addedAt);
    if (index >= 0) remaining.splice(index, 1);
    await chrome.storage.local.set({ learnflow_playlist: remaining });
    return { success: true };
  })().finally(() => { playlistAdvanceInFlight = null; });
  return playlistAdvanceInFlight;
}

/**
 * Log exact page/video visit into history, including article text for export.
 */
async function logPageVisit(payload) {
  if (!payload?.url || !isTrackableUrl(payload.url)) return;
  let content = payload.content || '';
  if (content.trim().length < 80 && canReadRemote(payload.url)) {
    try {
      const remote = await readRemoteDocument(payload.url);
      if (remote) content = remote;
    } catch (error) {
      console.warn('[LearnFlow] Could not read remote document:', error.message);
    }
  }
  const data = await chrome.storage.local.get(['learnflow_history']);
  const history = rememberVisit(data.learnflow_history || [], {
    ...payload,
    siteType: payload.siteType || detectSiteTypeFromUrl(payload.url),
    content
  });
  await chrome.storage.local.set({ learnflow_history: history });
}

async function enrichThinDocument(payload) {
  if (!payload?.url || !canReadRemote(payload.url)) return payload;
  try {
    const remote = await readRemoteDocument(payload.url);
    return mergeRemoteText(payload, remote);
  } catch (error) {
    console.warn('[LearnFlow] Remote document text unavailable:', error.message);
    return payload;
  }
}

/**
 * Save item into vault index (stores downloadId so user can click "Show in Folder"!)
 */
async function recordArchivedItem(payload, localResult, gdriveResult) {
  const data = await chrome.storage.local.get(['learnflow_vault_items']);
  let items = data.learnflow_vault_items || [];

  items.unshift({
    title: payload.title,
    category: payload.category,
    bookTitle: payload.bookTitle,
    chapterTitle: payload.chapterTitle,
    url: payload.url,
    timestamp: Date.now(),
    downloadId: localResult?.downloadId || null,
    localFile: localResult?.filename || null,
    imagesSaved: localResult?.imagesSaved || 0,
    transcriptCount: payload.transcriptCount || 0,
    gdriveSynced: !!gdriveResult?.success,
    gdriveError: gdriveResult?.skipped ? null : (gdriveResult?.error || null)
  });

  if (items.length > 500) {
    items = items.slice(0, 500);
  }

  await chrome.storage.local.set({ learnflow_vault_items: items });
}

// Handle runtime messages
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.action === 'READ_ALL_FRAMES') {
    const tabId = sender.tab && sender.tab.id;
    if (!tabId) {
      sendResponse({ frames: [] });
      return false;
    }
    chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      func: () => {
        const block = { P: 1, DIV: 1, LI: 1, H1: 1, H2: 1, H3: 1, H4: 1, H5: 1, H6: 1, TR: 1, SECTION: 1, ARTICLE: 1, PRE: 1, BR: 1, BLOCKQUOTE: 1 };
        const skip = { SCRIPT: 1, STYLE: 1, NOSCRIPT: 1, SVG: 1 };
        let out = '';
        const walk = (node) => {
          if (!node) return;
          if (node.nodeType === 3) {
            out += node.textContent || '';
            return;
          }
          if (node.nodeType !== 1 && node.nodeType !== 11) return;
          if (node.nodeType === 1) {
            if (skip[node.tagName]) return;
            const tag = node.tagName || '';
            const id = (node.id || '').toLowerCase();
            const cls = typeof node.className === 'string' ? node.className.toLowerCase() : '';
            const label = (node.getAttribute && (node.getAttribute('aria-label') || '') || '').toLowerCase();
            const src = tag === 'IFRAME' ? ((node.getAttribute('src') || '') + ' ' + (node.getAttribute('title') || '')).toLowerCase() : '';
            if (tag === 'QL-HELP' || tag === 'QL-FEEDBACK' || tag === 'QL-TOOLBAR' || tag === 'QL-SIDENAV' || tag === 'QL-CONTENTS-MENU' || tag === 'QL-MENU' || tag === 'FOOTER') return;
            if (id === 'help-menu' || id === 'help-submenu' || id === 'help-menu-button' || id === 'app-nav') return;
            if (/course-toc-cont|course-activity-header|course-navigation-buttons|page-header|body-header|application-footer/.test(cls)) return;
            if (/help-widget|help-panel|help-center|helpcenter|feedback-widget/.test(id + ' ' + cls) || label === 'help' || label === 'help options' || /support\.google|tools\/feedback|help center|reportingwidget\.google|\/inapp\//.test(src)) return;
            if (block[node.tagName]) out += '\n';
            if (node.tagName === 'SLOT' && node.assignedNodes) {
              const assigned = node.assignedNodes({ flatten: true });
              if (assigned.length) {
                for (let i = 0; i < assigned.length; i++) walk(assigned[i]);
                return;
              }
            }
            let shadow = node.shadowRoot || null;
            try {
              if (!shadow && chrome.dom && chrome.dom.openOrClosedShadowRoot) shadow = chrome.dom.openOrClosedShadowRoot(node);
            } catch (err) { /* closed root stays closed */ }
            if (shadow) walk(shadow);
          }
          const kids = node.childNodes || [];
          for (let i = 0; i < kids.length; i++) walk(kids[i]);
        };
        try { walk(document.body); } catch (err) { /* frame refused the walk */ }
        return { href: location.href, title: document.title || '', text: out.slice(0, 150000) };
      }
    }).then((results) => {
      sendResponse({ frames: (results || []).map(item => item && item.result).filter(Boolean) });
    }).catch((error) => {
      sendResponse({ frames: [], error: error.message });
    });
    return true;
  }

  if (message.action === 'FETCH_YOUTUBE_WATCH') {
    const videoId = String(message.videoId || '');
    if (!/^[a-zA-Z0-9_-]{11}$/.test(videoId)) {
      sendResponse({ error: 'Invalid video' });
      return false;
    }
    (async () => {
      try {
        const response = await fetch(`https://www.youtube.com/watch?v=${videoId}`, { signal: AbortSignal.timeout(12000) });
        if (!response.ok) throw new Error('Video page unavailable');
        const html = await response.text();
        const marker = '"captionTracks":';
        const idx = html.indexOf(marker);
        sendResponse({ html: idx === -1 ? '' : html.slice(idx, idx + 80000) });
      } catch (error) {
        sendResponse({ error: error.message });
      }
    })();
    return true;
  }

  if (message.action === 'FETCH_TRANSCRIPT_TEXT') {
    const rawUrl = String(message.url || '');
    (async () => {
      try {
        const parsed = new URL(rawUrl);
        if (!['https:', 'http:'].includes(parsed.protocol)) throw new Error('Invalid transcript URL');
        const response = await fetch(parsed.href, { signal: AbortSignal.timeout(12000) });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const text = await response.text();
        sendResponse({ text: text.slice(0, 200000) });
      } catch (error) {
        sendResponse({ text: '', error: error.message });
      }
    })();
    return true;
  }

  if (message.action === 'FETCH_FIGURE_IMAGE') {
    (async () => {
      try {
        const url = new URL(message.url);
        if (!sender.tab || !['https:', 'http:'].includes(url.protocol) || url.username || url.password) throw new Error('Invalid image request');
        const response = await fetch(url.href, {credentials: 'include', signal: AbortSignal.timeout(10000)});
        const mime = (response.headers.get('content-type') || '').split(';')[0];
        if (!response.ok || !mime.startsWith('image/')) throw new Error('Image download failed');
        const blob = await response.blob();
        if (blob.size > 8 * 1024 * 1024) throw new Error('Image exceeds 8 MB');
        const bytes = new Uint8Array(await blob.arrayBuffer());
        let binary = '';
        for (let start = 0; start < bytes.length; start += 8192) binary += String.fromCharCode(...bytes.subarray(start, start + 8192));
        sendResponse({dataUrl: `data:${mime};base64,${btoa(binary)}`});
      } catch (error) { sendResponse({error: error.message}); }
    })();
    return true;
  }

  if (message.action === 'ARCHIVE_PAGE') {
    (async () => {
      try {
        const payload = await enrichThinDocument(message.payload || {});
        const localResult = await saveToLocalDisk(payload);
        const gdriveResult = await GDriveSync.upload(payload);
        await recordArchivedItem(payload, localResult, gdriveResult);
        if (payload.url) {
          await logPageVisit({
            title: payload.title || payload.chapterTitle,
            url: payload.url,
            siteType: detectSiteTypeFromUrl(payload.url),
            timestamp: Date.now(),
            content: payload.markdown || ''
          });
        }

        sendResponse({
          success: localResult.success,
          local: localResult,
          gdrive: gdriveResult,
          error: localResult.error || null
        });
      } catch (err) {
        console.error('[LearnFlow] Archival failed:', err);
        sendResponse({ success: false, error: err.message });
      }
    })();
    return true;
  }

  if (message.action === 'LOG_PAGE_VISIT') {
    logPageVisit(message.payload)
      .then(() => sendResponse({ success: true }))
      .catch((error) => sendResponse({ success: false, error: error.message }));
    return true;
  }

  if (message.action === 'SHOW_IN_FOLDER') {
    if (message.downloadId) {
      chrome.downloads.show(message.downloadId);
    } else {
      chrome.downloads.showDefaultFolder();
    }
    sendResponse({ success: true });
    return false;
  }

  if (message.action === 'OPEN_DOWNLOAD') {
    if (message.downloadId) {
      chrome.downloads.open(message.downloadId);
    }
    sendResponse({ success: true });
    return false;
  }

  if (message.action === 'TTS_SPEAK') {
    const tabId = sender.tab?.id;
    const uttId = message.uttId;
    try {
      chrome.tts.stop();
      chrome.tts.speak(message.text || '', {
        rate: Number(message.rate) || 1.0,
        pitch: Number(message.pitch) || 1.0,
        lang: 'en-US',
        enqueue: false,
        onEvent: (event) => {
          if (!tabId) return;
          if (event.type === 'start' || event.type === 'word' || event.type === 'sentence' || event.type === 'end' || event.type === 'error' || event.type === 'interrupted' || event.type === 'cancelled') {
            chrome.tabs.sendMessage(tabId, {
              action: 'TTS_EVENT',
              uttId,
              type: event.type,
              charIndex: event.charIndex || 0,
              length: event.length || 0,
              errorMessage: event.errorMessage || ''
            }).catch(() => {});
          }
        }
      });
      sendResponse({ started: true });
    } catch (error) {
      sendResponse({ started: false, error: error.message });
    }
    return false;
  }

  if (message.action === 'TTS_STOP') {
    try { chrome.tts.stop(); } catch {}
    sendResponse({ stopped: true });
    return false;
  }

  if (message.action === 'AI_ROUTER_CALL') {
    const allowed = new Set([
      'isAvailable',
      'query',
      'describeFigure',
      'summarizeTable',
      'generateAudioBrief',
      'summarizeCodeBlock',
      'generateSectionQuiz',
      'generateAnkiCards',
      'searchVault'
    ]);
    (async () => {
      try {
        if (!allowed.has(message.method)) throw new Error(`Unsupported AI method: ${message.method}`);
        const result = await globalThis.AIRouter[message.method](...(message.args || []));
        sendResponse({ result });
      } catch (error) {
        sendResponse({ error: error.message });
      }
    })();
    return true;
  }

  if (message.action === 'OPEN_SIDEPANEL') {
    (async () => {
      try {
        const windowId = sender.tab?.windowId || (await chrome.windows.getLastFocused())?.id;
        if (!windowId) throw new Error('No active browser window found.');
        await chrome.sidePanel.open({ windowId });
        sendResponse({ success: true });
      } catch (error) {
        sendResponse({ success: false, error: error.message });
      }
    })();
    return true;
  }

  if (message.action === 'PLAYLIST_ADVANCE' || message.action === 'RESUME_READING') {
    const task = message.action === 'PLAYLIST_ADVANCE' ? advancePlaylist() : startReadingUrl(message.url, message.passage);
    task.then(sendResponse).catch(error => sendResponse({ success: false, error: error.message }));
    return true;
  }
});
