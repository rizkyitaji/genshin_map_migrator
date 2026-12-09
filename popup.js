let cachedMarkers = [];
let cachedCentroids = {};
let cachedAppLabelIdByCat = {};
let cachedMasterCoordsByLabel = {};
let cachedTotalCounts = {};
let isRunning = false;

async function findPreferredTab(urls, preferredSubstrings = []) {
    const tabs = await chrome.tabs.query({ url: urls });
    if (!tabs.length) return null;
    for (const sub of preferredSubstrings) {
        const match = tabs.find((t) => (t.url || '').toLowerCase().includes(sub));
        if (match) return match;
    }
    return tabs.find((t) => t.active) || tabs[0];
}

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

const modeBadge = document.getElementById('modeBadge');
const btnExtract = document.getElementById('btnExtract');
const extractStatus = document.getElementById('extractStatus');
const apiHookStatus = document.getElementById('apiHookStatus');
const chkDryRun = document.getElementById('chkDryRun');
const modeHint = document.getElementById('modeHint');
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

function appendLog(text, type = '', customTime = null) {
    if (!text) return;
    const stamp = customTime || new Date().toLocaleTimeString('en-US', { hour12: true });
    const div = document.createElement('div');
    div.className = `log-line ${type ? 'log-' + type : ''}`;
    div.textContent = `[${stamp}] ${text}`;
    logBox.appendChild(div);
    while (logBox.children.length > 250) {
        logBox.removeChild(logBox.firstChild);
    }
    logBox.scrollTop = logBox.scrollHeight;
}

function updateModeBadge() {
    const isDryRun = chkDryRun.checked;
    if (modeBadge) {
        modeBadge.textContent = isDryRun ? 'DRY-RUN' : 'LIVE';
        modeBadge.classList.toggle('badge-live', !isDryRun);
    }
    if (btnStart) {
        btnStart.textContent = isDryRun ? 'Simulate (Dry-Run)' : 'Migrate Selected (LIVE)';
    }
    if (modeHint) {
        modeHint.textContent = isDryRun
            ? 'Preview only (no changes to HoYoLAB).'
            : 'Live mode: markers will be marked on HoYoLAB.';
        modeHint.style.color = isDryRun ? '#8b949e' : '#58a6ff';
    }
}

function setApiHookReady(isReady) {
    if (!apiHookStatus) return;
    if (isReady) {
        apiHookStatus.textContent = 'HoYoLAB Mark API: Ready';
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
        cachedAppLabelIdByCat,
        cachedMasterCoordsByLabel,
        cachedTotalCounts,
        selectedCategories: selected,
        delayMs: Number(inputDelay.value) || 250
    });
}

function applyProgressUI({ current, total, status, running, done }) {
    if (typeof current === 'number' && typeof total === 'number') {
        const pct = total > 0 ? Math.min(100, Math.round((current / total) * 100)) : 0;
        progressFill.style.width = `${pct}%`;
        progressCount.textContent = `${current} / ${total}`;
    }
    if (status) {
        statusText.textContent = status;
    }
    if (done) {
        isRunning = false;
        btnStart.disabled = cachedMarkers.length === 0;
        btnStop.disabled = true;
    } else if (running) {
        isRunning = true;
        btnStart.disabled = true;
        btnStop.disabled = false;
    }
}

function restoreState() {
    chrome.storage.local.get(
        [
            'cachedMarkers',
            'cachedCentroids',
            'cachedAppLabelIdByCat',
            'cachedMasterCoordsByLabel',
            'cachedTotalCounts',
            'selectedCategories',
            'delayMs',
            'delayDefaultMigratedV2',
            'capturedMarkTemplate',
            'recentTrafficLogs',
            'lastMigrationState'
        ],
        async (res) => {
            setApiHookReady(Boolean(res.capturedMarkTemplate?.url));

            if (Array.isArray(res.recentTrafficLogs) && res.recentTrafficLogs.length > 0) {
                logBox.innerHTML = '';
                for (const item of res.recentTrafficLogs) {
                    appendLog(item.text, item.type || 'warn', item.time);
                }
            }

            if (Array.isArray(res.cachedMarkers) && res.cachedMarkers.length > 0) {
                cachedMarkers = res.cachedMarkers;
                cachedCentroids = res.cachedCentroids || {};
                cachedAppLabelIdByCat = res.cachedAppLabelIdByCat || {};
                cachedMasterCoordsByLabel = res.cachedMasterCoordsByLabel || {};
                cachedTotalCounts = res.cachedTotalCounts || {};
                updateCounts(cachedMarkers, cachedTotalCounts);
                const hasMasterCoords = Object.keys(cachedMasterCoordsByLabel).length > 0;
                extractStatus.textContent = hasMasterCoords
                    ? `Loaded ${cachedMarkers.length} markers from AppSample.`
                    : `Loaded ${cachedMarkers.length} markers (click Extract again for ICP data).`;
                btnStart.disabled = isRunning;
            }

            if (Array.isArray(res.selectedCategories)) {
                const set = new Set(res.selectedCategories);
                document.querySelectorAll('.cat-item input').forEach((el) => {
                    el.checked = set.has(el.value);
                });
            }

            chkDryRun.checked = true;
            updateModeBadge();

            if (!res.delayDefaultMigratedV2 && (!res.delayMs || Number(res.delayMs) === 450)) {
                inputDelay.value = 250;
                chrome.storage.local.set({ delayMs: 250, delayDefaultMigratedV2: true });
            } else if (res.delayMs) {
                inputDelay.value = Math.max(100, Number(res.delayMs) || 250);
                if (!res.delayDefaultMigratedV2) {
                    chrome.storage.local.set({ delayDefaultMigratedV2: true });
                }
            } else {
                inputDelay.value = 250;
            }

            if (res.lastMigrationState) {
                const lastState = { ...res.lastMigrationState };
                if (lastState.status === 'Simulation complete! Uncheck Simulation Mode to run LIVE.') {
                    lastState.status = 'Dry-run complete (preview only)';
                }
                applyProgressUI(lastState);
            }

            const hoyoTab = await findPreferredTab(
                ['*://act.hoyolab.com/*'],
                ['genshin-impact-map', 'ys/app/interactive-map', 'map']
            );
            if (hoyoTab) {
                chrome.tabs.sendMessage(hoyoTab.id, { action: 'GET_MIGRATION_STATE' }, (state) => {
                    if (chrome.runtime.lastError || !state) return;
                    if (state.isRunning) {
                        chkDryRun.checked = Boolean(state.dryRun);
                        updateModeBadge();
                        applyProgressUI({ ...state, running: true });
                    }
                });
            }
        }
    );
}

btnExtract.addEventListener('click', async () => {
    const appTab = await findPreferredTab(
        ['*://*.appsample.com/*', '*://genshin-impact-map.appsample.com/*'],
        ['genshin-impact-map.appsample.com']
    );
    if (!appTab) {
        appendLog('AppSample tab not found. Please open the Genshin Impact map on AppSample first.', 'err');
        return;
    }

    btnExtract.disabled = true;
    extractStatus.textContent = 'Extracting data from AppSample...';

    chrome.tabs.sendMessage(appTab.id, { action: 'EXTRACT_APPSAMPLE' }, async (res) => {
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
        cachedAppLabelIdByCat = res.appLabelIdByCat || {};
        cachedMasterCoordsByLabel = res.masterCoordsByLabel || {};
        cachedTotalCounts = res.totalCounts || {};
        const allShrines = res.allShrines || [];
        const unmappedTypes = res.unmappedTypes || [];

        const finishExtract = () => {
            btnExtract.disabled = false;
            updateCounts(cachedMarkers, cachedTotalCounts);
            saveState();
            extractStatus.textContent = `Successfully loaded ${cachedMarkers.length} markers.`;
            appendLog(`Successfully loaded ${cachedMarkers.length} markers from AppSample.`, 'ok');
            if (unmappedTypes.length > 0) {
                appendLog(`Unmapped types in Other: ${unmappedTypes.join(', ')}`, 'warn');
            }
            btnStart.disabled = cachedMarkers.length === 0;
        };

        const hoyoTab = await findPreferredTab(['*://act.hoyolab.com/*'], ['genshin-impact-map', 'ys/app/interactive-map', 'map']);
        if (hoyoTab && allShrines.length > 0) {
            chrome.tabs.sendMessage(
                hoyoTab.id,
                {
                    action: 'SYNC_SHRINE_COUNTS',
                    payload: {
                        markers: cachedMarkers,
                        allShrines,
                        calibrationCentroids: cachedCentroids,
                        appLabelIdByCat: cachedAppLabelIdByCat,
                        masterCoordsByLabel: cachedMasterCoordsByLabel
                    }
                },
                (syncRes) => {
                    if (!chrome.runtime.lastError && syncRes?.ok && syncRes.shrineCatById) {
                        cachedMarkers = cachedMarkers.map((m) =>
                            syncRes.shrineCatById[m.id] ? { ...m, category: syncRes.shrineCatById[m.id] } : m
                        );
                        cachedTotalCounts = { ...cachedTotalCounts, ...syncRes.shrineTotalCounts };
                    }
                    finishExtract();
                }
            );
            return;
        }

        finishExtract();
    });
});

btnStart.addEventListener('click', async () => {
    const categories = Array.from(document.querySelectorAll('.cat-item input:checked')).map((el) => el.value);
    if (!categories.length) {
        appendLog('Please select at least 1 marker category first.', 'warn');
        return;
    }

    const hoyoTab = await findPreferredTab(['*://act.hoyolab.com/*'], ['genshin-impact-map', 'ys/app/interactive-map', 'map']);
    if (!hoyoTab) {
        appendLog('HoYoLAB Interactive Map tab not found.', 'err');
        return;
    }

    const delayMs = Math.max(100, Number(inputDelay.value) || 250);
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

    chrome.tabs.sendMessage(hoyoTab.id, {
        action: 'START_MIGRATION',
        payload: {
            markers: cachedMarkers,
            calibrationCentroids: cachedCentroids,
            appLabelIdByCat: cachedAppLabelIdByCat,
            masterCoordsByLabel: cachedMasterCoordsByLabel,
            categories,
            delayMs,
            dryRun
        }
    });
});

btnStop.addEventListener('click', async () => {
    const hoyoTab = await findPreferredTab(['*://act.hoyolab.com/*'], ['genshin-impact-map', 'ys/app/interactive-map', 'map']);
    if (hoyoTab) {
        chrome.tabs.sendMessage(hoyoTab.id, { action: 'STOP_MIGRATION' });
    }
    btnStop.disabled = true;
});

chrome.runtime.onMessage.addListener((msg) => {
    if (msg.type === 'HOYOLAB_API_CAPTURED') {
        setApiHookReady(true);
        appendLog('HoYoLAB Mark API ready!', 'ok');
        return;
    }

    if (msg.type !== 'MIGRATION_PROGRESS') return;

    applyProgressUI({
        current: msg.current,
        total: msg.total,
        status: msg.status,
        running: !msg.done,
        done: Boolean(msg.done)
    });

    if (msg.log) {
        appendLog(msg.log, msg.logType || '');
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
    el.addEventListener('change', () => {
        updateModeBadge();
        saveState();
    });
});

updateModeBadge();
restoreState();