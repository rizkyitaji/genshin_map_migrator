let cachedMarkers = [];
let cachedCentroids = {};
let cachedTotalCounts = {};
let isRunning = false;

const SHRINE_CATEGORIES = [
    'shrine_mondstadt',
    'shrine_liyue',
    'shrine_inazuma',
    'shrine_sumeru',
    'shrine_fontaine',
    'shrine_natlan',
    'shrine_borderland',
    'shrine_snezhnaya'
];

const btnPopout = document.getElementById('btnPopout');
const btnExtract = document.getElementById('btnExtract');
const extractStatus = document.getElementById('extractStatus');
const apiHookStatus = document.getElementById('apiHookStatus');
const chkDryRun = document.getElementById('chkDryRun');
const inputDelay = document.getElementById('inputDelay');
const btnStart = document.getElementById('btnStart');
const btnStop = document.getElementById('btnStop');
const progressFill = document.getElementById('progressFill');
const statusText = document.getElementById('statusText');
const progressCount = document.getElementById('progressCount');
const logBox = document.getElementById('logBox');
const btnClearLog = document.getElementById('btnClearLog');
const btnSelectAll = document.getElementById('btnSelectAll');
const btnDeselectAll = document.getElementById('btnDeselectAll');
const totalShrineCount = document.getElementById('totalShrineCount');

const isDetachedWindow = new URLSearchParams(window.location.search).get('popout') === '1';
if (isDetachedWindow && btnPopout) {
    btnPopout.style.display = 'none';
}

function appendLog(text, type = '', customTime = null) {
    if (!text) return;
    const stamp = customTime || new Date().toLocaleTimeString('en-US', { hour12: true });
    const div = document.createElement('div');
    div.className = `log-line ${type ? 'log-' + type : ''}`;
    div.textContent = `[${stamp}] ${text}`;
    logBox.appendChild(div);
    logBox.scrollTop = logBox.scrollHeight;
}

function setApiHookReady(isReady, url = '') {
    if (!apiHookStatus) return;
    if (isReady) {
        const endpoint = url ? url.split('?')[0].split('/').slice(-2).join('/') : 'Ready';
        apiHookStatus.textContent = `HoYoLAB Mark API: Ready (${endpoint})`;
        apiHookStatus.style.color = '#3fb950';
    } else {
        apiHookStatus.textContent = 'HoYoLAB Mark API: Click Mark on an unmarked pin in HoYoLAB';
        apiHookStatus.style.color = '#d29922';
    }
}

function updateCounts(markers, totalCounts = {}) {
    const counts = {};
    let shrineMarked = 0;
    let shrineTotal = 0;

    for (const m of markers) {
        if (m.mid !== 2) continue;
        counts[m.category] = (counts[m.category] || 0) + 1;
    }

    for (const cat of SHRINE_CATEGORIES) {
        shrineMarked += counts[cat] || 0;
        shrineTotal += totalCounts[cat] || 0;
    }

    document.querySelectorAll('[data-count]').forEach((el) => {
        const cat = el.getAttribute('data-count');
        const marked = counts[cat] || 0;
        const total = totalCounts[cat] || 0;
        el.textContent = `${marked}/${total}`;
    });

    if (totalShrineCount) {
        totalShrineCount.textContent = `Total: ${shrineMarked}/${shrineTotal}`;
    }
}

function saveState() {
    const selected = Array.from(document.querySelectorAll('.cat-item input:checked')).map((el) => el.value);
    chrome.storage.local.set({
        cachedMarkers,
        cachedCentroids,
        cachedTotalCounts,
        selectedCategories: selected,
        dryRun: chkDryRun.checked,
        delayMs: Number(inputDelay.value) || 450
    });
}

function restoreState() {
    chrome.storage.local.get(
        [
            'cachedMarkers',
            'cachedCentroids',
            'cachedTotalCounts',
            'selectedCategories',
            'dryRun',
            'delayMs',
            'capturedMarkTemplate',
            'recentTrafficLogs'
        ],
        (res) => {
            setApiHookReady(Boolean(res.capturedMarkTemplate?.url), res.capturedMarkTemplate?.url || '');

            if (Array.isArray(res.recentTrafficLogs) && res.recentTrafficLogs.length > 0) {
                logBox.innerHTML = '';
                for (const item of res.recentTrafficLogs) {
                    appendLog(item.text, 'warn', item.time);
                }
            }

            if (Array.isArray(res.cachedMarkers) && res.cachedMarkers.length > 0) {
                cachedMarkers = res.cachedMarkers;
                cachedCentroids = res.cachedCentroids || {};
                cachedTotalCounts = res.cachedTotalCounts || {};
                updateCounts(cachedMarkers, cachedTotalCounts);
                extractStatus.textContent = `Loaded ${cachedMarkers.length} markers from AppSample.`;
                btnStart.disabled = false;
            }

            if (Array.isArray(res.selectedCategories)) {
                const set = new Set(res.selectedCategories);
                document.querySelectorAll('.cat-item input').forEach((el) => {
                    el.checked = set.has(el.value);
                });
            }

            if (typeof res.dryRun === 'boolean') {
                chkDryRun.checked = res.dryRun;
            }

            if (res.delayMs) {
                inputDelay.value = res.delayMs;
            }
        }
    );
}

if (btnPopout) {
    btnPopout.addEventListener('click', () => {
        const url = chrome.runtime.getURL('popup.html?popout=1');
        chrome.windows.create({
            url,
            type: 'popup',
            width: 780,
            height: 540
        });
    });
}

btnExtract.addEventListener('click', async () => {
    const tabs = await chrome.tabs.query({ url: ['*://*.appsample.com/*', '*://genshin-impact-map.appsample.com/*'] });
    if (!tabs.length) {
        appendLog('AppSample tab not found. Please open the Genshin Impact map on AppSample first.', 'err');
        return;
    }

    btnExtract.disabled = true;
    extractStatus.textContent = 'Extracting data from AppSample...';

    chrome.tabs.sendMessage(tabs[0].id, { action: 'EXTRACT_APPSAMPLE' }, async (res) => {
        if (chrome.runtime.lastError || !res) {
            btnExtract.disabled = false;
            extractStatus.textContent = 'Failed to connect to AppSample tab.';
            appendLog('Failed to connect to AppSample tab. Please refresh AppSample and try again.', 'err');
            return;
        }

        if (!res.ok) {
            btnExtract.disabled = false;
            extractStatus.textContent = 'Failed to extract markers.';
            appendLog(res.error || 'Failed to extract data from AppSample.', 'err');
            return;
        }

        cachedMarkers = res.markers || [];
        cachedCentroids = res.calibrationCentroids || {};
        cachedTotalCounts = res.totalCounts || {};
        const allShrines = res.allShrines || [];

        const hoyoTabs = await chrome.tabs.query({ url: ['*://act.hoyolab.com/*'] });
        if (hoyoTabs.length && allShrines.length > 0) {
            chrome.tabs.sendMessage(
                hoyoTabs[0].id,
                {
                    action: 'SYNC_SHRINE_COUNTS',
                    payload: {
                        markers: cachedMarkers,
                        allShrines,
                        calibrationCentroids: cachedCentroids
                    }
                },
                (syncRes) => {
                    btnExtract.disabled = false;
                    if (!chrome.runtime.lastError && syncRes?.ok && syncRes.shrineCatById) {
                        cachedMarkers = cachedMarkers.map((m) =>
                            syncRes.shrineCatById[m.id] ? { ...m, category: syncRes.shrineCatById[m.id] } : m
                        );
                        cachedTotalCounts = { ...cachedTotalCounts, ...syncRes.shrineTotalCounts };
                    }
                    updateCounts(cachedMarkers, cachedTotalCounts);
                    saveState();
                    extractStatus.textContent = `Successfully loaded ${cachedMarkers.length} markers.`;
                    appendLog(`Successfully loaded ${cachedMarkers.length} markers from AppSample.`, 'ok');
                    btnStart.disabled = cachedMarkers.length === 0;
                }
            );
            return;
        }

        btnExtract.disabled = false;
        updateCounts(cachedMarkers, cachedTotalCounts);
        saveState();

        extractStatus.textContent = `Successfully loaded ${cachedMarkers.length} markers.`;
        appendLog(`Successfully loaded ${cachedMarkers.length} markers from AppSample.`, 'ok');
        btnStart.disabled = cachedMarkers.length === 0;
    });
});

btnStart.addEventListener('click', async () => {
    const categories = Array.from(document.querySelectorAll('.cat-item input:checked')).map((el) => el.value);
    if (!categories.length) {
        appendLog('Please select at least 1 marker category first.', 'warn');
        return;
    }

    const tabs = await chrome.tabs.query({ url: ['*://act.hoyolab.com/*'] });
    if (!tabs.length) {
        appendLog('HoYoLAB Interactive Map tab not found.', 'err');
        return;
    }

    const delayMs = Math.max(150, Number(inputDelay.value) || 450);
    const dryRun = chkDryRun.checked;
    saveState();

    isRunning = true;
    btnStart.disabled = true;
    btnStop.disabled = false;
    progressFill.style.width = '0%';
    progressCount.textContent = '0 / 0';
    statusText.textContent = 'Starting...';

    appendLog(
        `Starting ${dryRun ? 'SIMULATION (Dry-Run)' : 'LIVE MIGRATION'} for ${categories.length} categories...`
    );

    chrome.tabs.sendMessage(tabs[0].id, {
        action: 'START_MIGRATION',
        payload: {
            markers: cachedMarkers,
            calibrationCentroids: cachedCentroids,
            categories,
            delayMs,
            dryRun
        }
    });
});

btnStop.addEventListener('click', async () => {
    const tabs = await chrome.tabs.query({ url: ['*://act.hoyolab.com/*'] });
    if (tabs.length) {
        chrome.tabs.sendMessage(tabs[0].id, { action: 'STOP_MIGRATION' });
    }
    btnStop.disabled = true;
});

chrome.runtime.onMessage.addListener((msg) => {
    if (msg.type === 'HOYOLAB_API_CAPTURED') {
        setApiHookReady(true, msg.url);
        appendLog(`HoYoLAB Mark API captured (${msg.url?.split('?')[0].split('/').slice(-2).join('/')})!`, 'ok');
        return;
    }

    if (msg.type !== 'MIGRATION_PROGRESS') return;

    if (typeof msg.current === 'number' && typeof msg.total === 'number') {
        const pct = msg.total > 0 ? Math.min(100, Math.round((msg.current / msg.total) * 100)) : 0;
        progressFill.style.width = `${pct}%`;
        progressCount.textContent = `${msg.current} / ${msg.total}`;
    }

    if (msg.status) {
        statusText.textContent = msg.status;
    }

    if (msg.log) {
        appendLog(msg.log, msg.logType || '');
    }

    if (msg.done) {
        isRunning = false;
        btnStart.disabled = cachedMarkers.length === 0;
        btnStop.disabled = true;
    }
});

btnClearLog.addEventListener('click', () => {
    logBox.innerHTML = '';
    chrome.storage.local.remove('recentTrafficLogs');
});

btnSelectAll.addEventListener('click', () => {
    document.querySelectorAll('.cat-item input').forEach((el) => {
        el.checked = true;
    });
    saveState();
});

btnDeselectAll.addEventListener('click', () => {
    document.querySelectorAll('.cat-item input').forEach((el) => {
        el.checked = false;
    });
    saveState();
});

document.querySelectorAll('.cat-item input, #chkDryRun, #inputDelay').forEach((el) => {
    el.addEventListener('change', saveState);
});

restoreState();