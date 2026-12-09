let isStopped = false;
let reqCounter = 0;
const pendingMarkRequests = new Map();

const HOYOLAB_LIST_URL =
    'https://sg-public-api.hoyolab.com/common/map_user/ys_obc/v2/map/point/list?app_sn=ys_obc&lang=en-us&map_id=';
const HOYOLAB_TREE_URL =
    'https://sg-public-api.hoyolab.com/common/map_user/ys_obc/v2/map/label/tree?app_sn=ys_obc&lang=en-us&map_id=';

const REGIONS = [
    'mondstadt',
    'liyue',
    'inazuma',
    'sumeru',
    'fontaine',
    'natlan',
    'borderland',
    'snezhnaya'
];

const OCULUS_CATEGORIES = new Set([
    'anemoculus',
    'geoculus',
    'electroculus',
    'dendroculus',
    'hydroculus',
    'pyroculus',
    'lunoculus',
    'cryoculus'
]);

const ANCHOR_KEYWORDS = {
    anemoculus: 'anemoculus',
    geoculus: 'geoculus',
    electroculus: 'electroculus',
    dendroculus: 'dendroculus',
    hydroculus: 'hydroculus',
    pyroculus: 'pyroculus',
    lunoculus: 'lunoculus',
    cryoculus: 'cryoculus',
    crimson_agate: 'crimson agate',
    spirit_carp: 'spirit carp'
};

const SHRINE_MAX_DIST = 140;
const OCULUS_MAX_DIST = 210;
const DEFAULT_MAX_DIST = 60;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function isValidMarkUrl(url) {
    const lower = String(url || '').toLowerCase();
    return (
        lower.includes('hoyolab.com') &&
        lower.includes('mark') &&
        !lower.includes('del_') &&
        !lower.includes('_del') &&
        !lower.includes('unmark') &&
        !lower.includes('delete') &&
        !lower.includes('remove') &&
        !lower.includes('list') &&
        !lower.includes('info')
    );
}

function recordTrafficLog(entry) {
    chrome.storage.local.get(['recentTrafficLogs'], (res) => {
        const list = Array.isArray(res.recentTrafficLogs) ? res.recentTrafficLogs : [];
        list.push({
            time: new Date().toLocaleTimeString('en-US', { hour12: true }),
            text: entry
        });
        chrome.storage.local.set({ recentTrafficLogs: list.slice(-25) });
    });
}

window.addEventListener('message', (event) => {
    if (event.source !== window) return;
    const data = event.data;
    if (!data || data.source !== 'APPSAMPLE_HOYO_HOOK') return;

    if (data.type === 'HOYOLAB_POST_TRAFFIC') {
        const { transport, url, headers, bodyStr } = data.payload || {};
        const shortPath = String(url).replace(/^https?:\/\/[^/]+/, '');
        const msgText = `[Net-${transport}] POST ${shortPath} | Body: ${bodyStr}`;
        recordTrafficLog(msgText);
        sendProgress({
            log: msgText,
            logType: 'warn'
        });

        if (isValidMarkUrl(url) && bodyStr) {
            try {
                const bodyTemplate = JSON.parse(bodyStr);
                const tpl = { url, headers, bodyTemplate };
                chrome.storage.local.set({ capturedMarkTemplate: tpl }, () => {
                    chrome.runtime.sendMessage({
                        type: 'HOYOLAB_API_CAPTURED',
                        url
                    });
                });
            } catch { }
        }
        return;
    }

    if (data.type === 'EXECUTE_HOYO_MARK_RESULT') {
        const { reqId } = data.payload || {};
        const resolver = pendingMarkRequests.get(reqId);
        if (resolver) {
            pendingMarkRequests.delete(reqId);
            resolver(data.payload);
        }
    }
});

function executeMarkInMainWorld(reqInfo) {
    return new Promise((resolve) => {
        const reqId = ++reqCounter;
        const timer = setTimeout(() => {
            pendingMarkRequests.delete(reqId);
            resolve({ ok: false, error: 'Request timeout' });
        }, 10000);

        pendingMarkRequests.set(reqId, (result) => {
            clearTimeout(timer);
            resolve(result);
        });

        window.postMessage(
            {
                source: 'APPSAMPLE_HOYO_CONTENT',
                type: 'EXECUTE_HOYO_MARK',
                payload: {
                    reqId,
                    url: reqInfo.url,
                    headers: reqInfo.headers,
                    bodyStr: reqInfo.bodyStr
                }
            },
            '*'
        );
    });
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg.action === 'STOP_MIGRATION') {
        isStopped = true;
        return;
    }
    if (msg.action === 'START_MIGRATION') {
        isStopped = false;
        runMigration(msg.payload);
        return;
    }
    if (msg.action === 'SYNC_SHRINE_COUNTS') {
        syncShrineCounts(msg.payload)
            .then((res) => sendResponse(res))
            .catch((err) => sendResponse({ ok: false, error: err.message }));
        return true;
    }
});

function sendProgress(data) {
    chrome.runtime.sendMessage({ type: 'MIGRATION_PROGRESS', ...data });
}

function getMapName(mapId) {
    const mapNames = {
        2: 'Teyvat'
    };
    return mapNames[mapId] || `Map #${mapId}`;
}

function fitLinear(xs, ys) {
    const n = xs.length;
    if (n < 2) return null;
    let sx = 0, sy = 0, sxx = 0, sxy = 0;
    for (let i = 0; i < n; i++) {
        sx += xs[i];
        sy += ys[i];
        sxx += xs[i] * xs[i];
        sxy += xs[i] * ys[i];
    }
    const denom = n * sxx - sx * sx;
    if (Math.abs(denom) < 1e-12) return null;
    const a = (n * sxy - sx * sy) / denom;
    const b = (sy - a * sx) / n;
    return { a, b };
}

function computeHoyoStats(pts) {
    const n = pts.length;
    let sx = 0, sy = 0, sx2 = 0, sy2 = 0;
    for (const p of pts) {
        sx += p.x_pos;
        sy += p.y_pos;
        sx2 += p.x_pos * p.x_pos;
        sy2 += p.y_pos * p.y_pos;
    }
    const meanX = sx / n;
    const meanY = sy / n;
    const stdX = Math.sqrt(Math.max(0, sx2 / n - meanX * meanX));
    const stdY = Math.sqrt(Math.max(0, sy2 / n - meanY * meanY));
    return { meanX, meanY, stdX, stdY };
}

function buildLocalTransform(appC, pts, globalFx, globalFy) {
    const stats = computeHoyoStats(pts);
    const signX = globalFx.a >= 0 ? 1 : -1;
    const signY = globalFy.a >= 0 ? 1 : -1;
    const aX = appC.stdLng > 1e-6 ? signX * (stats.stdX / appC.stdLng) : globalFx.a;
    const aY = appC.stdLat > 1e-6 ? signY * (stats.stdY / appC.stdLat) : globalFy.a;
    return {
        fx: { a: aX, b: stats.meanX - aX * appC.lng },
        fy: { a: aY, b: stats.meanY - aY * appC.lat }
    };
}

function findNearestPoint(candidates, predX, predY) {
    let bestPoint = null;
    let bestDist = Infinity;
    for (const p of candidates) {
        const d = Math.hypot(p.x_pos - predX, p.y_pos - predY);
        if (d < bestDist) {
            bestDist = d;
            bestPoint = p;
        }
    }
    return { bestPoint, bestDist };
}

function matchWithTransform(candidates, tr, item) {
    if (!tr || !tr.fx || !tr.fy || !candidates.length) {
        return { bestPoint: null, bestDist: Infinity };
    }
    const predX = tr.fx.a * item.lng + tr.fx.b;
    const predY = tr.fy.a * item.lat + tr.fy.b;
    return findNearestPoint(candidates, predX, predY);
}

async function buildHoyoContext(mapId, markers, calibrationCentroids) {
    const [listRes, treeRes] = await Promise.all([
        fetch(`${HOYOLAB_LIST_URL}${mapId}`, { credentials: 'include' }),
        fetch(`${HOYOLAB_TREE_URL}${mapId}`, { credentials: 'include' })
    ]);
    const listJson = await listRes.json();
    const treeJson = await treeRes.json();
    const hoyoPoints = listJson?.data?.point_list || [];

    const byLabel = {};
    for (const p of hoyoPoints) {
        if (!byLabel[p.label_id]) byLabel[p.label_id] = [];
        byLabel[p.label_id].push(p);
    }

    const labelIdByName = {};
    const hoyoAnchorIdByCat = {};
    const shrineLabelIdByRegion = {};

    const inspectGroup = (groupName, children) => {
        if (!Array.isArray(children) || children.length === 0) return;
        const gLower = (groupName || '').trim().toLowerCase();
        const isShrineGroup = gLower.includes('puzzle chest') || gLower.includes('shrine');

        let mondstadtTen = false;
        let liyueTen = false;
        for (const c of children) {
            const cLower = (c?.name || '').trim().toLowerCase();
            const cnt = byLabel[c?.id]?.length || 0;
            if (cLower === 'mondstadt' && cnt === 10) mondstadtTen = true;
            if (cLower === 'liyue' && cnt === 10) liyueTen = true;
        }

        if (isShrineGroup || (mondstadtTen && liyueTen)) {
            for (const c of children) {
                const cLower = (c?.name || '').trim().toLowerCase();
                for (const reg of REGIONS) {
                    if (cLower.includes(reg) && byLabel[c.id]?.length) {
                        shrineLabelIdByRegion[reg] = c.id;
                    }
                }
            }
        }
    };

    const visited = new Set();
    const walkTree = (node) => {
        if (!node || typeof node !== 'object' || visited.has(node)) return;
        visited.add(node);

        if (Array.isArray(node)) {
            for (const item of node) walkTree(item);
            return;
        }

        if (node.id && typeof node.name === 'string' && byLabel[node.id]?.length) {
            const lower = node.name.trim().toLowerCase();
            if (!labelIdByName[lower]) {
                labelIdByName[lower] = node.id;
            }
            if (byLabel[node.id].length >= 20) {
                for (const [cat, kw] of Object.entries(ANCHOR_KEYWORDS)) {
                    if (!hoyoAnchorIdByCat[cat] && lower.includes(kw)) {
                        hoyoAnchorIdByCat[cat] = node.id;
                    }
                }
            }
        }

        if (Array.isArray(node.children)) {
            inspectGroup(node.name, node.children);
        }

        for (const val of Object.values(node)) {
            if (val && typeof val === 'object') walkTree(val);
        }
    };

    walkTree(treeJson);
    walkTree(listJson);

    if (Object.keys(shrineLabelIdByRegion).length === 0 && Array.isArray(listJson?.data?.label_list)) {
        const byParent = {};
        const parentNameMap = {};
        for (const lbl of listJson.data.label_list) {
            if (lbl?.id && lbl?.name) parentNameMap[lbl.id] = lbl.name;
            if (lbl?.parent_id) {
                if (!byParent[lbl.parent_id]) byParent[lbl.parent_id] = [];
                byParent[lbl.parent_id].push(lbl);
            }
        }
        for (const [pid, children] of Object.entries(byParent)) {
            inspectGroup(parentNameMap[pid] || '', children);
        }
    }

    const appLabelIdByCat = {
        anemoculus: 5,
        geoculus: 6,
        crimson_agate: 141
    };
    for (const m of markers) {
        if (m.mid === mapId && m.labelId && m.category && !appLabelIdByCat[m.category]) {
            appLabelIdByCat[m.category] = m.labelId;
        }
    }

    const calLng = [], calLat = [], calX = [], calY = [];
    for (const cat of Object.keys(ANCHOR_KEYWORDS)) {
        const appLid = appLabelIdByCat[cat];
        const hoyoLid = hoyoAnchorIdByCat[cat];
        const appC = appLid ? calibrationCentroids?.[appLid] : null;
        const pts = hoyoLid ? byLabel[hoyoLid] : null;
        if (!appC || !pts || pts.length < 20) continue;
        if (Math.abs(pts.length - appC.count) > 10) continue;

        const stats = computeHoyoStats(pts);
        calLng.push(appC.lng);
        calLat.push(appC.lat);
        calX.push(stats.meanX);
        calY.push(stats.meanY);
    }

    const globalFx = fitLinear(calLng, calX);
    const globalFy = fitLinear(calLat, calY);

    const regionAnchors = [];
    if (globalFx && globalFy) {
        for (const cat of Object.keys(ANCHOR_KEYWORDS)) {
            const appLid = appLabelIdByCat[cat];
            const hoyoLid = hoyoAnchorIdByCat[cat];
            const appC = appLid ? calibrationCentroids?.[appLid] : null;
            const pts = hoyoLid ? byLabel[hoyoLid] : null;
            if (!appC || !pts || pts.length < 20) continue;
            if (Math.abs(pts.length - appC.count) > Math.max(8, appC.count * 0.06)) continue;
            const tr = buildLocalTransform(appC, pts, globalFx, globalFy);
            regionAnchors.push({ lng: appC.lng, lat: appC.lat, fx: tr.fx, fy: tr.fy });
        }
    }

    const getNearestRegionTransform = (lng, lat) => {
        let best = null;
        let bestD = Infinity;
        for (const anc of regionAnchors) {
            const d = Math.hypot(anc.lng - lng, anc.lat - lat);
            if (d < bestD) {
                bestD = d;
                best = anc;
            }
        }
        return best ? { fx: best.fx, fy: best.fy } : { fx: globalFx, fy: globalFy };
    };

    return {
        byLabel,
        labelIdByName,
        hoyoAnchorIdByCat,
        shrineLabelIdByRegion,
        appLabelIdByCat,
        calCount: calLng.length,
        globalFx,
        globalFy,
        getNearestRegionTransform
    };
}

function classifyShrinesWithHoyo(ctx, shrineItems) {
    const results = [];
    for (const s of shrineItems) {
        const tr = ctx.getNearestRegionTransform(s.lng, s.lat);
        const predX = tr.fx.a * s.lng + tr.fx.b;
        const predY = tr.fy.a * s.lat + tr.fy.b;

        let bestReg = null;
        let bestPoint = null;
        let bestDist = Infinity;

        for (const reg of REGIONS) {
            const lid = ctx.shrineLabelIdByRegion[reg];
            const pts = lid ? ctx.byLabel[lid] : null;
            if (!pts || !pts.length) continue;
            const { bestPoint: pt, bestDist: d } = findNearestPoint(pts, predX, predY);
            if (d < bestDist) {
                bestDist = d;
                bestPoint = pt;
                bestReg = reg;
            }
        }

        const resolvedCat = bestReg && bestDist <= SHRINE_MAX_DIST ? `shrine_${bestReg}` : s.category;
        results.push({
            item: s,
            resolvedCat,
            bestPoint: bestDist <= SHRINE_MAX_DIST ? bestPoint : null,
            bestDist
        });
    }
    return results;
}

async function syncShrineCounts({ markers, allShrines, calibrationCentroids }) {
    const urlMatch = window.location.hash.match(/map_id=(\d+)/);
    const mapId = urlMatch ? Number(urlMatch[1]) : 2;
    if (mapId !== 2 || !Array.isArray(allShrines) || allShrines.length === 0) {
        return { ok: false };
    }

    const ctx = await buildHoyoContext(mapId, markers || [], calibrationCentroids || {});
    if (!ctx.globalFx || !ctx.globalFy || ctx.calCount < 3) {
        return { ok: false };
    }

    const classified = classifyShrinesWithHoyo(ctx, allShrines);
    const shrineCatById = {};
    const shrineTotalCounts = {};
    for (const reg of REGIONS) {
        shrineTotalCounts[`shrine_${reg}`] = 0;
    }

    for (const entry of classified) {
        shrineCatById[entry.item.id] = entry.resolvedCat;
        shrineTotalCounts[entry.resolvedCat] = (shrineTotalCounts[entry.resolvedCat] || 0) + 1;
    }

    return { ok: true, shrineCatById, shrineTotalCounts };
}

function castLikeSample(sample, val) {
    return typeof sample === 'string' ? String(val) : Number(val);
}

function patchPayloadDeep(node, mapId, pointId, labelId) {
    if (Array.isArray(node)) {
        if (node.length > 0) {
            const first = node[0];
            if (typeof first === 'number' || (typeof first === 'string' && /^\d+$/.test(first))) {
                return [castLikeSample(first, pointId)];
            }
            return [patchPayloadDeep(first, mapId, pointId, labelId)];
        }
        return node;
    }

    if (!node || typeof node !== 'object') return node;

    const hasExplicitPointKey =
        'point_id' in node || 'spot_id' in node || 'target_id' in node || 'point_ids' in node;

    const out = {};
    for (const [k, v] of Object.entries(node)) {
        if (k === 'point_id' || k === 'spot_id' || k === 'target_id') {
            out[k] = castLikeSample(v, pointId);
        } else if ((k === 'point_ids' || k === 'spot_ids') && Array.isArray(v)) {
            out[k] = [castLikeSample(v[0], pointId)];
        } else if (k === 'map_id') {
            out[k] = castLikeSample(v, mapId);
        } else if (k === 'label_id' && labelId != null) {
            out[k] = castLikeSample(v, labelId);
        } else if (
            k === 'id' &&
            !hasExplicitPointKey &&
            (typeof v === 'number' || /^\d+$/.test(String(v)))
        ) {
            out[k] = castLikeSample(v, pointId);
        } else {
            out[k] = patchPayloadDeep(v, mapId, pointId, labelId);
        }
    }
    return out;
}

function buildCapturedMarkRequest(template, mapId, pointId, labelId) {
    const cloned = JSON.parse(JSON.stringify(template.bodyTemplate || {}));
    const patched = patchPayloadDeep(cloned, mapId, pointId, labelId);

    const headers = {};
    const seenLower = new Set();
    const rawHeaders = template.headers || {};

    for (const [k, v] of Object.entries(rawHeaders)) {
        const lk = k.toLowerCase();
        if (
            lk === 'content-length' ||
            lk === 'host' ||
            lk === 'origin' ||
            lk === 'referer' ||
            lk === 'cookie' ||
            lk === 'user-agent'
        ) {
            continue;
        }
        if (!seenLower.has(lk)) {
            seenLower.add(lk);
            headers[k] = v;
        }
    }

    if (!seenLower.has('content-type')) {
        headers['Content-Type'] = 'application/json';
    }

    return {
        url: template.url,
        headers,
        bodyStr: JSON.stringify(patched)
    };
}

function getCapturedTemplate() {
    return new Promise((resolve) => {
        chrome.storage.local.get(['capturedMarkTemplate'], (res) => {
            const tpl = res.capturedMarkTemplate;
            if (isValidMarkUrl(tpl?.url)) {
                resolve(tpl);
            } else {
                resolve(null);
            }
        });
    });
}

async function runMigration({ markers, calibrationCentroids, categories, delayMs, dryRun }) {
    const urlMatch = window.location.hash.match(/map_id=(\d+)/);
    const mapId = urlMatch ? Number(urlMatch[1]) : 2;
    const mapName = getMapName(mapId);
    const catSet = new Set(categories);

    let markTemplate = null;
    if (!dryRun) {
        markTemplate = await getCapturedTemplate();
        if (!markTemplate) {
            sendProgress({
                current: 0,
                total: 0,
                status: 'HoYoLAB Mark API not captured yet',
                log: 'Click "Mark" on an unmarked pin in HoYoLAB first so the extension captures the Mark API, then try again.',
                logType: 'err',
                done: true
            });
            return;
        }
    }

    const selectedShrineRegions = categories
        .filter((c) => c.startsWith('shrine_'))
        .map((c) => c.replace('shrine_', ''));

    const normalMarkers = markers.filter(
        (m) => m.mid === mapId && catSet.has(m.category) && !m.category.startsWith('shrine_')
    );
    const allAppShrines = selectedShrineRegions.length > 0
        ? markers.filter((m) => m.mid === mapId && m.category && m.category.startsWith('shrine_'))
        : [];

    if (normalMarkers.length === 0 && allAppShrines.length === 0) {
        sendProgress({
            current: 0,
            total: 0,
            status: 'No markers in selected categories.',
            log: `0 markers matched the selected categories on ${mapName}.`,
            logType: 'warn',
            done: true
        });
        return;
    }

    sendProgress({
        current: 0,
        total: normalMarkers.length + allAppShrines.length,
        status: 'Downloading HoYoLAB map data...',
        log: `Fetching HoYoLAB master pins & labels for ${mapName}...`
    });

    let ctx = null;
    try {
        ctx = await buildHoyoContext(mapId, markers, calibrationCentroids);
    } catch (err) {
        sendProgress({
            current: 0,
            total: 0,
            status: 'Failed to fetch HoYoLAB data',
            log: `Error fetching HoYoLAB data: ${err.message}`,
            logType: 'err',
            done: true
        });
        return;
    }

    if (!ctx.globalFx || !ctx.globalFy || ctx.calCount < 3) {
        sendProgress({
            current: 0,
            total: 0,
            status: 'Calibration failed',
            log: `Insufficient anchor categories (${ctx.calCount}). Try clicking "Extract Markers from AppSample" again.`,
            logType: 'err',
            done: true
        });
        return;
    }

    const matchedShrineEntries = [];
    if (allAppShrines.length > 0) {
        const classified = classifyShrinesWithHoyo(ctx, allAppShrines);
        for (const entry of classified) {
            if (catSet.has(entry.resolvedCat)) {
                matchedShrineEntries.push({
                    ...entry.item,
                    category: entry.resolvedCat
                });
            }
        }
    }

    const targetMarkers = [...normalMarkers, ...matchedShrineEntries];

    if (targetMarkers.length === 0) {
        const regSummary = REGIONS
            .map((r) => `${r}:${ctx.byLabel[ctx.shrineLabelIdByRegion[r]]?.length || 0}`)
            .join(', ');
        sendProgress({
            current: 0,
            total: 0,
            status: 'No matching markers found.',
            log: `0 matching markers (Selected:[${selectedShrineRegions.join(',')}] | HoYoLAB: ${regSummary}).`,
            logType: 'warn',
            done: true
        });
        return;
    }

    sendProgress({
        current: 0,
        total: targetMarkers.length,
        status: 'Calibration successful!',
        log: `Calibration OK (${ctx.calCount} anchors). Target: ${targetMarkers.length} markers.`,
        logType: 'ok'
    });

    const labelTransformCache = {};
    const getTransformForLabel = (item, resolvedLabelId, candidates) => {
        const key = `${item.category}_${resolvedLabelId}`;
        if (labelTransformCache[key]) return labelTransformCache[key];

        const appLid = item.labelId || ctx.appLabelIdByCat[item.category];
        const appC = appLid ? calibrationCentroids?.[appLid] : null;
        if (
            appC &&
            candidates.length >= 20 &&
            Math.abs(candidates.length - appC.count) <= Math.max(8, appC.count * 0.06)
        ) {
            labelTransformCache[key] = buildLocalTransform(appC, candidates, ctx.globalFx, ctx.globalFy);
            return labelTransformCache[key];
        }

        labelTransformCache[key] = null;
        return null;
    };

    let current = 0;
    let matched = 0;
    let skipped = 0;
    let loggedDebug = false;

    for (const item of targetMarkers) {
        if (isStopped) {
            sendProgress({
                current,
                total: targetMarkers.length,
                status: 'Stopped by user.',
                log: `Stopped. Matched: ${matched}, Skipped: ${skipped}.`,
                logType: 'warn',
                done: true
            });
            return;
        }

        current++;

        const isShrine = item.category && item.category.startsWith('shrine_');
        const isOculus = item.category && OCULUS_CATEGORIES.has(item.category);
        const maxDist = isShrine ? SHRINE_MAX_DIST : isOculus ? OCULUS_MAX_DIST : DEFAULT_MAX_DIST;
        let candidates = [];
        let bestPoint = null;
        let bestDist = Infinity;

        if (isShrine) {
            const reg = item.category.replace('shrine_', '');
            const lid = ctx.shrineLabelIdByRegion[reg];
            candidates = lid ? (ctx.byLabel[lid] || []) : [];
            const activeTr = ctx.getNearestRegionTransform(item.lng, item.lat);
            ({ bestPoint, bestDist } = matchWithTransform(candidates, activeTr, item));
        } else {
            const rawName = (item.name || '').trim().toLowerCase();
            const cleanName = rawName.replace(/\s*\(.*?\)\s*/g, '').trim();
            const resolvedLabelId =
                ctx.hoyoAnchorIdByCat[item.category] ??
                ctx.labelIdByName[rawName] ??
                ctx.labelIdByName[cleanName] ??
                (ctx.byLabel[item.labelId] ? item.labelId : null);
            candidates = ctx.byLabel[resolvedLabelId] || [];

            const localTr = getTransformForLabel(item, resolvedLabelId, candidates);
            const nearestTr = ctx.getNearestRegionTransform(item.lng, item.lat);

            if (isOculus) {
                const mLocal = matchWithTransform(candidates, localTr, item);
                const mNearest = matchWithTransform(candidates, nearestTr, item);
                const mGlobal = matchWithTransform(
                    candidates,
                    { fx: ctx.globalFx, fy: ctx.globalFy },
                    item
                );
                for (const cand of [mLocal, mNearest, mGlobal]) {
                    if (cand.bestPoint && cand.bestDist < bestDist) {
                        bestDist = cand.bestDist;
                        bestPoint = cand.bestPoint;
                    }
                }
            } else {
                const activeTr = localTr || nearestTr;
                ({ bestPoint, bestDist } = matchWithTransform(candidates, activeTr, item));
            }
        }

        if (!bestPoint || bestDist > maxDist) {
            skipped++;
            if (skipped <= 10) {
                sendProgress({
                    current,
                    total: targetMarkers.length,
                    status: `Skipped (${item.name})`,
                    log: `Skip #${item.id} (${item.name}) dist ${isFinite(bestDist) ? Math.round(bestDist) + 'px' : 'none'}`,
                    logType: 'warn'
                });
            }
            continue;
        }

        if (dryRun) {
            matched++;
            sendProgress({
                current,
                total: targetMarkers.length,
                status: `[SIMULATION] ${item.name} -> #${bestPoint.id}`,
                log: current <= 10
                    ? `[Dry-Run] #${item.id} -> HoYoLAB #${bestPoint.id} (${bestDist.toFixed(1)}px)`
                    : null
            });
            await sleep(20);
            continue;
        }

        const reqInfo = buildCapturedMarkRequest(markTemplate, mapId, bestPoint.id, bestPoint.label_id);
        const execRes = await executeMarkInMainWorld(reqInfo);

        if (!loggedDebug) {
            loggedDebug = true;
            const shortUrl = reqInfo.url.split('?')[0].split('/').slice(-2).join('/');
            sendProgress({
                log: `[Debug] POST ${shortUrl} | Sent: ${reqInfo.bodyStr} | Resp: ${execRes.rawText || execRes.error}`,
                logType: 'warn'
            });
        }

        if (!execRes.ok) {
            sendProgress({
                current,
                total: targetMarkers.length,
                status: `Network error #${bestPoint.id}`,
                log: `Error #${bestPoint.id}: ${execRes.error}`,
                logType: 'err'
            });
        } else if (execRes.data?.retcode !== 0) {
            sendProgress({
                current,
                total: targetMarkers.length,
                status: `Failed #${bestPoint.id}`,
                log: `Failed HoYoLAB #${bestPoint.id}: ${execRes.data?.message || execRes.data?.retcode}`,
                logType: 'err'
            });
        } else {
            matched++;
            sendProgress({
                current,
                total: targetMarkers.length,
                status: `Marked: ${item.name} (#${bestPoint.id})`,
                log: matched <= 15 ? `Marked #${bestPoint.id} (${item.name})` : null,
                logType: 'ok'
            });
        }

        await sleep(delayMs);
    }

    sendProgress({
        current: targetMarkers.length,
        total: targetMarkers.length,
        status: dryRun ? 'Simulation complete!' : 'Migration complete! Refresh HoYoLAB (F5).',
        log: dryRun
            ? `Done! Matched: ${matched}, Skipped: ${skipped}.`
            : `Done! Matched: ${matched}, Skipped: ${skipped}. Refresh HoYoLAB (F5) to see changes.`,
        logType: 'ok',
        done: true
    });
}