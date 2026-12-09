let isStopped = false;
let reqCounter = 0;
const pendingMarkRequests = new Map();
const liveState = {
    isRunning: false,
    dryRun: true,
    current: 0,
    total: 0,
    status: 'Ready'
};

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
const OCULUS_MAX_DIST = 95;
const OCULUS_FALLBACK_MAX_DIST = 160;
const SEELIE_MAX_DIST = 115;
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

let logWriteChain = Promise.resolve();

function recordTrafficLog(entry, type = 'warn') {
    logWriteChain = logWriteChain.then(
        () =>
            new Promise((resolve) => {
                chrome.storage.local.get(['recentTrafficLogs'], (res) => {
                    const list = Array.isArray(res.recentTrafficLogs) ? res.recentTrafficLogs : [];
                    list.push({
                        time: new Date().toLocaleTimeString('en-US', { hour12: true }),
                        text: entry,
                        type
                    });
                    chrome.storage.local.set({ recentTrafficLogs: list.slice(-60) }, resolve);
                });
            })
    );
}

window.addEventListener('message', (event) => {
    if (event.source !== window) return;
    const data = event.data;
    if (!data || data.source !== 'APPSAMPLE_HOYO_HOOK') return;

    if (data.type === 'HOYOLAB_POST_TRAFFIC') {
        const { url, headers, bodyStr } = data.payload || {};

        if (isValidMarkUrl(url) && bodyStr) {
            try {
                const bodyTemplate = JSON.parse(bodyStr);
                const tpl = { url, headers, bodyTemplate };
                chrome.storage.local.set({ capturedMarkTemplate: tpl }, () => {
                    chrome.runtime.sendMessage({
                        type: 'HOYOLAB_API_CAPTURED',
                        url
                    }, () => {
                        void chrome.runtime.lastError;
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
    if (msg.action === 'GET_MIGRATION_STATE') {
        sendResponse({ ...liveState });
        return;
    }
    if (msg.action === 'STOP_MIGRATION') {
        isStopped = true;
        return;
    }
    if (msg.action === 'START_MIGRATION') {
        if (liveState.isRunning) return;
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

function sendProgress(data, persistLog = false) {
    if (typeof data.current === 'number' && typeof data.total === 'number') {
        liveState.current = data.current;
        liveState.total = data.total;
    }
    if (data.status) {
        liveState.status = data.status;
    }
    if (data.done) {
        liveState.isRunning = false;
        chrome.storage.local.set({
            lastMigrationState: {
                current: liveState.current,
                total: liveState.total,
                status: liveState.status
            }
        });
    }
    if (persistLog && data.log) {
        recordTrafficLog(data.log, data.logType || '');
    }
    chrome.runtime.sendMessage({ type: 'MIGRATION_PROGRESS', ...data }, () => {
        void chrome.runtime.lastError;
    });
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
    const ratio = Math.max(pts.length, appC.count) / Math.max(1, Math.min(pts.length, appC.count));
    const useLocalScale = ratio <= 1.12 && appC.stdLng > 1e-6 && appC.stdLat > 1e-6;
    const aX = useLocalScale ? signX * (stats.stdX / appC.stdLng) : globalFx.a;
    const aY = useLocalScale ? signY * (stats.stdY / appC.stdLat) : globalFy.a;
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

function collectNearbyPoints(candidates, predX, predY, maxDist, limit = 5) {
    const hits = [];
    let closestDist = Infinity;
    let secondDist = Infinity;
    for (const p of candidates) {
        const d = Math.hypot(p.x_pos - predX, p.y_pos - predY);
        if (d < closestDist) {
            secondDist = closestDist;
            closestDist = d;
        } else if (d < secondDist) {
            secondDist = d;
        }
        if (d <= maxDist) {
            hits.push({ point: p, dist: d });
        }
    }
    hits.sort((a, b) => a.dist - b.dist);
    return { hits: hits.slice(0, limit), closestDist, secondDist };
}

function buildQuantileTransform(appCoordsFlat, hoyoPoints, globalFx, globalFy) {
    const appCount = Math.floor(appCoordsFlat.length / 2);
    if (appCount < 10 || hoyoPoints.length < 10 || !globalFx || !globalFy) return null;

    const appLngs = [];
    const appLats = [];
    for (let i = 0; i < appCount; i++) {
        appLngs.push(appCoordsFlat[i * 2]);
        appLats.push(appCoordsFlat[i * 2 + 1]);
    }
    const hoyoXs = hoyoPoints.map((p) => p.x_pos);
    const hoyoYs = hoyoPoints.map((p) => p.y_pos);

    appLngs.sort((a, b) => a - b);
    appLats.sort((a, b) => a - b);
    hoyoXs.sort((a, b) => a - b);
    hoyoYs.sort((a, b) => a - b);

    const q = (arr, p) => arr[Math.min(arr.length - 1, Math.max(0, Math.floor((arr.length - 1) * p)))];
    const medLng = q(appLngs, 0.5);
    const medLat = q(appLats, 0.5);
    const medX = q(hoyoXs, 0.5);
    const medY = q(hoyoYs, 0.5);

    const iqrLng = q(appLngs, 0.75) - q(appLngs, 0.25);
    const iqrLat = q(appLats, 0.75) - q(appLats, 0.25);
    const iqrX = q(hoyoXs, 0.75) - q(hoyoXs, 0.25);
    const iqrY = q(hoyoYs, 0.75) - q(hoyoYs, 0.25);

    const ratio = Math.max(hoyoPoints.length, appCount) / Math.max(1, Math.min(hoyoPoints.length, appCount));
    const useLocalScale = ratio <= 1.15 && iqrLng > 1e-6 && iqrLat > 1e-6;
    const signX = globalFx.a >= 0 ? 1 : -1;
    const signY = globalFy.a >= 0 ? 1 : -1;
    const aX = useLocalScale ? signX * (iqrX / iqrLng) : globalFx.a;
    const aY = useLocalScale ? signY * (iqrY / iqrLat) : globalFy.a;

    return {
        fx: { a: aX, b: medX - aX * medLng },
        fy: { a: aY, b: medY - aY * medLat }
    };
}

function predictWithLocalWarp(tr, lng, lat) {
    const baseX = tr.fx.a * lng + tr.fx.b;
    const baseY = tr.fy.a * lat + tr.fy.b;
    const paired = tr.pairedPoints;
    if (!Array.isArray(paired) || paired.length < 12) {
        return { predX: baseX, predY: baseY };
    }

    const nearest = [];
    for (const p of paired) {
        const d = Math.hypot(p.lng - lng, p.lat - lat);
        if (nearest.length < 8) {
            nearest.push({ d, dx: p.dx, dy: p.dy });
            if (nearest.length === 8) nearest.sort((a, b) => a.d - b.d);
        } else if (d < nearest[7].d) {
            nearest[7] = { d, dx: p.dx, dy: p.dy };
            nearest.sort((a, b) => a.d - b.d);
        }
    }

    let sumW = 0;
    let sumDx = 0;
    let sumDy = 0;
    for (const n of nearest) {
        const w = 1 / (n.d + 1e-4);
        sumW += w;
        sumDx += w * n.dx;
        sumDy += w * n.dy;
    }

    return {
        predX: baseX + sumDx / sumW,
        predY: baseY + sumDy / sumW
    };
}

function refineTransformWithCloud(initTransforms, appCoordsFlat, hoyoPoints, globalFx, globalFy) {
    if (
        !globalFx ||
        !globalFy ||
        !Array.isArray(appCoordsFlat) ||
        appCoordsFlat.length < 30 ||
        !Array.isArray(hoyoPoints) ||
        hoyoPoints.length < 15
    ) {
        return null;
    }

    const appCount = appCoordsFlat.length / 2;
    const minPairs = Math.max(10, Math.min(20, Math.floor(Math.min(appCount, hoyoPoints.length) * 0.2)));
    const radii = [340, 200, 110, 60];

    const quantileSeed = buildQuantileTransform(appCoordsFlat, hoyoPoints, globalFx, globalFy);
    const seeds = [...initTransforms, quantileSeed].filter(Boolean);

    let bestResult = null;

    for (const seed of seeds) {
        if (!seed?.fx || !seed?.fy) continue;
        let tr = { fx: { ...seed.fx }, fy: { ...seed.fy } };
        let stageInliers = 0;
        let stageAvgDist = Infinity;
        let finalPairs = [];
        let valid = false;

        for (const radius of radii) {
            const bestByHoyoId = new Map();

            for (let i = 0; i < appCount; i++) {
                const lng = appCoordsFlat[i * 2];
                const lat = appCoordsFlat[i * 2 + 1];
                const predX = tr.fx.a * lng + tr.fx.b;
                const predY = tr.fy.a * lat + tr.fy.b;

                let nearest = null;
                let bestD = Infinity;
                for (const p of hoyoPoints) {
                    const d = Math.hypot(p.x_pos - predX, p.y_pos - predY);
                    if (d < bestD) {
                        bestD = d;
                        nearest = p;
                    }
                }
                if (!nearest || bestD > radius) continue;

                const prev = bestByHoyoId.get(nearest.id);
                if (!prev || bestD < prev.dist) {
                    bestByHoyoId.set(nearest.id, { lng, lat, x: nearest.x_pos, y: nearest.y_pos, dist: bestD });
                }
            }

            if (bestByHoyoId.size < minPairs) break;

            const inlierLngs = [];
            const inlierLats = [];
            const inlierXs = [];
            const inlierYs = [];
            const stagePairs = [];
            let sumDist = 0;
            let minLng = Infinity, maxLng = -Infinity, minLat = Infinity, maxLat = -Infinity;

            for (const pair of bestByHoyoId.values()) {
                inlierLngs.push(pair.lng);
                inlierLats.push(pair.lat);
                inlierXs.push(pair.x);
                inlierYs.push(pair.y);
                stagePairs.push(pair);
                sumDist += pair.dist;
                if (pair.lng < minLng) minLng = pair.lng;
                if (pair.lng > maxLng) maxLng = pair.lng;
                if (pair.lat < minLat) minLat = pair.lat;
                if (pair.lat > maxLat) maxLat = pair.lat;
            }

            if (maxLng - minLng <= 0.02 || maxLat - minLat <= 0.02) break;

            const fx = fitLinear(inlierLngs, inlierXs);
            const fy = fitLinear(inlierLats, inlierYs);
            if (!fx || !fy) break;

            const ratioX = fx.a / globalFx.a;
            const ratioY = fy.a / globalFy.a;
            if (ratioX < 0.72 || ratioX > 1.38 || ratioY < 0.72 || ratioY > 1.38) break;

            tr = { fx, fy };
            stageInliers = bestByHoyoId.size;
            stageAvgDist = sumDist / stageInliers;
            finalPairs = stagePairs;
            valid = true;
        }

        if (valid && stageInliers >= 12) {
            if (
                !bestResult ||
                stageInliers > bestResult.inliers ||
                (stageInliers === bestResult.inliers && stageAvgDist < bestResult.avgDist)
            ) {
                const pairedPoints = finalPairs.map((pair) => ({
                    lng: pair.lng,
                    lat: pair.lat,
                    x: pair.x,
                    y: pair.y,
                    dx: pair.x - (tr.fx.a * pair.lng + tr.fx.b),
                    dy: pair.y - (tr.fy.a * pair.lat + tr.fy.b)
                }));
                bestResult = {
                    fx: tr.fx,
                    fy: tr.fy,
                    inliers: stageInliers,
                    avgDist: stageAvgDist,
                    pairedPoints
                };
            }
        }
    }

    return bestResult;
}

async function buildHoyoContext(
    mapId,
    markers,
    calibrationCentroids,
    inputAppLabelIdByCat = {},
    masterCoordsByLabel = {}
) {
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
    const labelIdsByName = {};
    const labelNameById = {};
    const hoyoAnchorCandidates = {};
    const shrineLabelIdByRegion = {};
    const shrineScoreByRegion = {};

    const recordShrineCandidate = (reg, labelId, score) => {
        const prev = shrineScoreByRegion[reg] || 0;
        if (score > prev) {
            shrineScoreByRegion[reg] = score;
            shrineLabelIdByRegion[reg] = labelId;
        }
    };

    const inspectGroup = (groupName, children) => {
        if (!Array.isArray(children) || children.length === 0) return;
        const gLower = (groupName || '').trim().toLowerCase();
        const hasShrineName = gLower.includes('shrine');
        const hasPuzzleChestName = gLower.includes('puzzle chest');

        let mondstadtTen = false;
        let liyueTen = false;
        for (const c of children) {
            const cLower = (c?.name || '').trim().toLowerCase();
            const cnt = byLabel[c?.id]?.length || 0;
            if (cLower === 'mondstadt' && cnt === 10) mondstadtTen = true;
            if (cLower === 'liyue' && cnt === 10) liyueTen = true;
        }

        const baseTier =
            mondstadtTen && liyueTen ? 30 : hasShrineName ? 20 : hasPuzzleChestName ? 10 : 0;
        if (baseTier === 0) return;

        for (const c of children) {
            const cLower = (c?.name || '').trim().toLowerCase();
            const cnt = byLabel[c?.id]?.length || 0;
            if (cnt < 1 || cnt > 15) continue;
            for (const reg of REGIONS) {
                if (!cLower.includes(reg)) continue;
                const exactBonus = cLower === reg || cLower.includes('shrine') ? 5 : 0;
                recordShrineCandidate(reg, c.id, baseTier + exactBonus);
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
            const cleanTitle = node.name.trim();
            const lower = cleanTitle.toLowerCase();
            const cnt = byLabel[node.id].length;
            if (!labelIdByName[lower]) {
                labelIdByName[lower] = node.id;
            }
            if (!labelIdsByName[lower]) {
                labelIdsByName[lower] = [];
            }
            if (!labelIdsByName[lower].includes(node.id)) {
                labelIdsByName[lower].push(node.id);
            }
            if (!labelNameById[node.id]) {
                labelNameById[node.id] = cleanTitle;
            }
            if (cnt >= 20) {
                for (const [cat, kw] of Object.entries(ANCHOR_KEYWORDS)) {
                    if (lower.includes(kw)) {
                        if (!hoyoAnchorCandidates[cat]) hoyoAnchorCandidates[cat] = [];
                        if (!hoyoAnchorCandidates[cat].includes(node.id)) {
                            hoyoAnchorCandidates[cat].push(node.id);
                        }
                    }
                }
            }
            if (lower.includes('shrine') && cnt >= 1 && cnt <= 15) {
                for (const reg of REGIONS) {
                    if (lower.includes(reg)) {
                        recordShrineCandidate(reg, node.id, 18);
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
        crimson_agate: 141,
        ...inputAppLabelIdByCat
    };
    for (const m of markers) {
        if (m.mid === mapId && m.labelId && m.category && !appLabelIdByCat[m.category]) {
            appLabelIdByCat[m.category] = m.labelId;
        }
    }

    const hoyoAnchorIdByCat = {};
    for (const cat of Object.keys(ANCHOR_KEYWORDS)) {
        const cands = hoyoAnchorCandidates[cat] || [];
        if (!cands.length) continue;
        const appLid = appLabelIdByCat[cat];
        const appC = appLid ? calibrationCentroids?.[appLid] : null;
        if (appC) {
            let bestLid = cands[0];
            let bestDiff = Infinity;
            for (const lid of cands) {
                const diff = Math.abs((byLabel[lid]?.length || 0) - appC.count);
                if (diff < bestDiff) {
                    bestDiff = diff;
                    bestLid = lid;
                }
            }
            hoyoAnchorIdByCat[cat] = bestLid;
        } else {
            hoyoAnchorIdByCat[cat] = cands[0];
        }
    }

    const collectCalibrationPoints = (maxRatio, maxAbsDiff = Infinity) => {
        const calLng = [], calLat = [], calX = [], calY = [];
        for (const cat of Object.keys(ANCHOR_KEYWORDS)) {
            const appLid = appLabelIdByCat[cat];
            const hoyoLid = hoyoAnchorIdByCat[cat];
            const appC = appLid ? calibrationCentroids?.[appLid] : null;
            const pts = hoyoLid ? byLabel[hoyoLid] : null;
            if (!appC || !pts || pts.length < 20) continue;
            const ratio = Math.max(pts.length, appC.count) / Math.max(1, Math.min(pts.length, appC.count));
            if (Math.abs(pts.length - appC.count) > maxAbsDiff && ratio > maxRatio) continue;
            if (ratio > maxRatio) continue;

            const stats = computeHoyoStats(pts);
            calLng.push(appC.lng);
            calLat.push(appC.lat);
            calX.push(stats.meanX);
            calY.push(stats.meanY);
        }
        return { calLng, calLat, calX, calY };
    };

    let cal = collectCalibrationPoints(1.12, 12);
    if (cal.calLng.length < 3) {
        cal = collectCalibrationPoints(1.35, Infinity);
    }
    const { calLng, calLat, calX, calY } = cal;

    const globalFx = fitLinear(calLng, calX);
    const globalFy = fitLinear(calLat, calY);

    const regionAnchors = [];
    const refinedAnchorTransformByCat = {};
    const globalControlPoints = [];
    if (globalFx && globalFy) {
        for (const cat of Object.keys(ANCHOR_KEYWORDS)) {
            const appLid = appLabelIdByCat[cat];
            const hoyoLid = hoyoAnchorIdByCat[cat];
            const appC = appLid ? calibrationCentroids?.[appLid] : null;
            const pts = hoyoLid ? byLabel[hoyoLid] : null;
            if (!appC || !pts || pts.length < 20) continue;

            const ratio = Math.max(pts.length, appC.count) / Math.max(1, Math.min(pts.length, appC.count));
            const baseTr = buildLocalTransform(appC, pts, globalFx, globalFy);
            const appCoords = appLid ? masterCoordsByLabel?.[appLid] : null;
            const refined = appCoords
                ? refineTransformWithCloud(
                      [baseTr, { fx: globalFx, fy: globalFy }],
                      appCoords,
                      pts,
                      globalFx,
                      globalFy
                  )
                : null;

            if (refined) {
                refinedAnchorTransformByCat[cat] = refined;
                regionAnchors.push({
                    lng: appC.lng,
                    lat: appC.lat,
                    fx: refined.fx,
                    fy: refined.fy,
                    pairedPoints: refined.pairedPoints
                });
                for (const pp of refined.pairedPoints) {
                    globalControlPoints.push({ lng: pp.lng, lat: pp.lat, x: pp.x, y: pp.y });
                }
            } else if (ratio <= 1.25) {
                regionAnchors.push({ lng: appC.lng, lat: appC.lat, fx: baseTr.fx, fy: baseTr.fy });
            }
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
        return best
            ? { fx: best.fx, fy: best.fy, pairedPoints: best.pairedPoints }
            : { fx: globalFx, fy: globalFy };
    };

    const predictWithControlMesh = (lng, lat) => {
        const baseTr = getNearestRegionTransform(lng, lat);
        if (globalControlPoints.length < 12 || !baseTr?.fx || !baseTr?.fy) {
            return predictWithLocalWarp(baseTr, lng, lat);
        }

        const nearest = [];
        for (const cp of globalControlPoints) {
            const d = Math.hypot(cp.lng - lng, cp.lat - lat);
            if (d > 0.35) continue;
            if (nearest.length < 8) {
                nearest.push({ d, cp });
                if (nearest.length === 8) nearest.sort((a, b) => a.d - b.d);
            } else if (d < nearest[7].d) {
                nearest[7] = { d, cp };
                nearest.sort((a, b) => a.d - b.d);
            }
        }

        if (nearest.length < 3) {
            return predictWithLocalWarp(baseTr, lng, lat);
        }

        const baseX = baseTr.fx.a * lng + baseTr.fx.b;
        const baseY = baseTr.fy.a * lat + baseTr.fy.b;
        let sumW = 0;
        let sumDx = 0;
        let sumDy = 0;
        for (const n of nearest) {
            const w = 1 / (n.d + 1e-4);
            const predCpX = baseTr.fx.a * n.cp.lng + baseTr.fx.b;
            const predCpY = baseTr.fy.a * n.cp.lat + baseTr.fy.b;
            sumW += w;
            sumDx += w * (n.cp.x - predCpX);
            sumDy += w * (n.cp.y - predCpY);
        }

        return {
            predX: baseX + sumDx / sumW,
            predY: baseY + sumDy / sumW
        };
    };

    return {
        byLabel,
        labelIdByName,
        labelIdsByName,
        labelNameById,
        hoyoAnchorIdByCat,
        shrineLabelIdByRegion,
        appLabelIdByCat,
        refinedAnchorTransformByCat,
        globalControlPoints,
        calCount: calLng.length,
        globalFx,
        globalFy,
        getNearestRegionTransform,
        predictWithControlMesh
    };
}

function classifyShrinesWithHoyo(ctx, shrineItems) {
    const results = [];
    for (const s of shrineItems) {
        const { predX, predY } = ctx.predictWithControlMesh(s.lng, s.lat);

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

async function syncShrineCounts({
    markers,
    allShrines,
    calibrationCentroids,
    appLabelIdByCat,
    masterCoordsByLabel
}) {
    const urlMatch = window.location.hash.match(/map_id=(\d+)/);
    const mapId = urlMatch ? Number(urlMatch[1]) : 2;
    if (mapId !== 2 || !Array.isArray(allShrines) || allShrines.length === 0) {
        return { ok: false };
    }

    const ctx = await buildHoyoContext(
        mapId,
        markers || [],
        calibrationCentroids || {},
        appLabelIdByCat || {},
        masterCoordsByLabel || {}
    );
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
        'point_id' in node ||
        'spot_id' in node ||
        'target_id' in node ||
        'point_ids' in node ||
        'spot_ids' in node ||
        'point_id_list' in node ||
        'spot_id_list' in node ||
        'target_ids' in node;

    const out = {};
    for (const [k, v] of Object.entries(node)) {
        if (k === 'point_id' || k === 'spot_id' || k === 'target_id') {
            out[k] = castLikeSample(v, pointId);
        } else if (
            (k === 'point_ids' ||
                k === 'spot_ids' ||
                k === 'point_id_list' ||
                k === 'spot_id_list' ||
                k === 'target_ids') &&
            Array.isArray(v)
        ) {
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

function resolveTargetMatches(targetMarkers, ctx, calibrationCentroids, masterCoordsByLabel = {}) {
    const labelTransformCache = {};
    const pooledCache = {};

    const getPooledForItem = (item) => {
        const rawName = (item.name || '').trim().toLowerCase();
        const cleanName = rawName.replace(/\s*\(.*?\)\s*/g, '').trim();
        const cacheKey = `${item.category}|${rawName}`;
        if (pooledCache[cacheKey]) return pooledCache[cacheKey];

        const idSet = new Set();
        if (ctx.hoyoAnchorIdByCat[item.category]) {
            idSet.add(ctx.hoyoAnchorIdByCat[item.category]);
        } else {
            const exactIds = ctx.labelIdsByName?.[rawName] || ctx.labelIdsByName?.[cleanName] || [];
            for (const lid of exactIds) idSet.add(lid);

            if (item.category === 'seelie') {
                for (const [lidStr, lblName] of Object.entries(ctx.labelNameById || {})) {
                    const ln = lblName.toLowerCase();
                    if (
                        ln.includes('seelie') &&
                        !ln.includes('chest') &&
                        !ln.includes('puzzle') &&
                        !ln.includes('shrine') &&
                        !ln.includes('trial')
                    ) {
                        idSet.add(Number(lidStr));
                    }
                }
            } else if (item.category === 'monument') {
                for (const [lidStr, lblName] of Object.entries(ctx.labelNameById || {})) {
                    const ln = lblName.toLowerCase();
                    if (
                        ln.includes('monument') &&
                        !ln.includes('memorial') &&
                        !ln.includes('tablet')
                    ) {
                        idSet.add(Number(lidStr));
                    }
                }
            }

            if (idSet.size === 0 && ctx.byLabel[item.labelId]) {
                idSet.add(item.labelId);
            }
        }

        const labelIds = Array.from(idSet);
        const candidates = [];
        const seenPt = new Set();
        for (const lid of labelIds) {
            for (const p of ctx.byLabel[lid] || []) {
                if (!seenPt.has(p.id)) {
                    seenPt.add(p.id);
                    candidates.push(p);
                }
            }
        }

        const primaryLabelId = labelIds[0] ?? null;
        pooledCache[cacheKey] = { labelIds, primaryLabelId, candidates };
        return pooledCache[cacheKey];
    };

    const getTransformForLabel = (item, resolvedLabelId, candidates) => {
        const key = `${item.category}_${resolvedLabelId}`;
        if (key in labelTransformCache) return labelTransformCache[key];

        const preRefined = ctx.refinedAnchorTransformByCat?.[item.category];
        if (preRefined) {
            labelTransformCache[key] = { ...preRefined, isRefined: true };
            return labelTransformCache[key];
        }

        const appLid = item.labelId || ctx.appLabelIdByCat[item.category];
        const appC = appLid ? calibrationCentroids?.[appLid] : null;
        const isMultiRegion =
            !ANCHOR_KEYWORDS[item.category] &&
            (ctx.globalControlPoints.length >= 12 || !appC || appC.stdLng > 0.25 || appC.stdLat > 0.18);

        if (isMultiRegion) {
            labelTransformCache[key] = { useControlMesh: true };
            return labelTransformCache[key];
        }

        const ratio = appC
            ? Math.max(candidates.length, appC.count) / Math.max(1, Math.min(candidates.length, appC.count))
            : Infinity;
        const baseLocalTr =
            appC && candidates.length >= 20 && ratio <= 1.25
                ? buildLocalTransform(appC, candidates, ctx.globalFx, ctx.globalFy)
                : null;

        const appCoords = appLid ? masterCoordsByLabel?.[appLid] : null;
        if (appCoords && candidates.length >= 15) {
            const nearestTr = appC ? ctx.getNearestRegionTransform(appC.lng, appC.lat) : null;
            const globalTr = { fx: ctx.globalFx, fy: ctx.globalFy };
            const refined = refineTransformWithCloud(
                [baseLocalTr, nearestTr, globalTr],
                appCoords,
                candidates,
                ctx.globalFx,
                ctx.globalFy
            );
            if (refined) {
                labelTransformCache[key] = { ...refined, isRefined: true };
                return labelTransformCache[key];
            }
        }

        labelTransformCache[key] = baseLocalTr ? { ...baseLocalTr, isRefined: false } : null;
        return labelTransformCache[key];
    };

    const allEdges = [];
    const closestByIdx = new Array(targetMarkers.length).fill(Infinity);
    const secondByIdx = new Array(targetMarkers.length).fill(Infinity);

    for (let idx = 0; idx < targetMarkers.length; idx++) {
        const item = targetMarkers[idx];
        const isShrine = Boolean(item.category && item.category.startsWith('shrine_'));
        const isOculus = Boolean(item.category && OCULUS_CATEGORIES.has(item.category));
        const isSeelie = item.category === 'seelie';

        let candidates = [];
        let useControlMesh = false;
        let activeTransform = null;
        let maxDist = isShrine
            ? SHRINE_MAX_DIST
            : isOculus
              ? OCULUS_FALLBACK_MAX_DIST
              : isSeelie
                ? SEELIE_MAX_DIST
                : DEFAULT_MAX_DIST;

        if (isShrine) {
            const reg = item.category.replace('shrine_', '');
            const lid = ctx.shrineLabelIdByRegion[reg] || null;
            candidates = lid ? ctx.byLabel[lid] || [] : [];
            useControlMesh = true;
        } else {
            const pooled = getPooledForItem(item);
            candidates = pooled.candidates;

            const localTr = getTransformForLabel(item, pooled.primaryLabelId, candidates);
            if (localTr?.useControlMesh) {
                useControlMesh = true;
                maxDist = isSeelie ? SEELIE_MAX_DIST : DEFAULT_MAX_DIST;
            } else if (localTr?.isRefined) {
                activeTransform = localTr;
                maxDist = isOculus ? OCULUS_MAX_DIST : isSeelie ? SEELIE_MAX_DIST : DEFAULT_MAX_DIST;
            } else {
                const nearestTr = ctx.getNearestRegionTransform(item.lng, item.lat);
                activeTransform = localTr || nearestTr || { fx: ctx.globalFx, fy: ctx.globalFy };
            }
        }

        if (!candidates.length) continue;

        let predX = null;
        let predY = null;
        if (useControlMesh) {
            ({ predX, predY } = ctx.predictWithControlMesh(item.lng, item.lat));
        } else if (activeTransform?.fx && activeTransform?.fy) {
            ({ predX, predY } = predictWithLocalWarp(activeTransform, item.lng, item.lat));
        } else {
            continue;
        }

        const { hits, closestDist, secondDist } = collectNearbyPoints(candidates, predX, predY, maxDist, 8);
        closestByIdx[idx] = closestDist;
        secondByIdx[idx] = secondDist;

        for (const h of hits) {
            allEdges.push({ idx, point: h.point, dist: h.dist });
        }
    }

    allEdges.sort((a, b) => a.dist - b.dist);
    const assigned = new Array(targetMarkers.length).fill(null);
    const usedPointIds = new Set();

    for (const edge of allEdges) {
        if (assigned[edge.idx] || usedPointIds.has(edge.point.id)) continue;
        assigned[edge.idx] = {
            bestPoint: edge.point,
            bestDist: edge.dist,
            secondDist: secondByIdx[edge.idx]
        };
        usedPointIds.add(edge.point.id);
    }

    return {
        assigned,
        closestByIdx
    };
}

async function runMigration(params) {
    liveState.isRunning = true;
    liveState.dryRun = Boolean(params?.dryRun);
    liveState.current = 0;
    liveState.total = 0;
    liveState.status = 'Starting...';
    try {
        await runMigrationInternal(params);
    } finally {
        liveState.isRunning = false;
    }
}

async function runMigrationInternal({
    markers,
    calibrationCentroids,
    appLabelIdByCat,
    masterCoordsByLabel,
    categories,
    delayMs,
    dryRun
}) {
    const urlMatch = window.location.hash.match(/map_id=(\d+)/);
    const mapId = urlMatch ? Number(urlMatch[1]) : 2;
    const mapName = getMapName(mapId);
    const catSet = new Set(categories);

    let markTemplate = null;
    if (!dryRun) {
        markTemplate = await getCapturedTemplate();
        if (!markTemplate) {
            sendProgress(
                {
                    current: 0,
                    total: 0,
                    status: 'HoYoLAB Mark API not captured yet',
                    log: 'Click "Mark" on an unmarked pin in HoYoLAB first so the extension captures the Mark API, then try again.',
                    logType: 'err',
                    done: true
                },
                true
            );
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
        ctx = await buildHoyoContext(
            mapId,
            markers,
            calibrationCentroids,
            appLabelIdByCat || {},
            masterCoordsByLabel || {}
        );
    } catch (err) {
        sendProgress(
            {
                current: 0,
                total: 0,
                status: 'Failed to fetch HoYoLAB data',
                log: `Error fetching HoYoLAB data: ${err.message}`,
                logType: 'err',
                done: true
            },
            true
        );
        return;
    }

    if (!ctx.globalFx || !ctx.globalFy || ctx.calCount < 3) {
        sendProgress(
            {
                current: 0,
                total: 0,
                status: 'Calibration failed',
                log: `Insufficient anchor categories (${ctx.calCount}). Try clicking "Extract Markers from AppSample" again.`,
                logType: 'err',
                done: true
            },
            true
        );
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
        sendProgress(
            {
                current: 0,
                total: 0,
                status: 'No matching markers found.',
                log: `0 matching markers (Selected:[${selectedShrineRegions.join(',')}] | HoYoLAB: ${regSummary}).`,
                logType: 'warn',
                done: true
            },
            true
        );
        return;
    }

    const { assigned, closestByIdx } = resolveTargetMatches(
        targetMarkers,
        ctx,
        calibrationCentroids,
        masterCoordsByLabel || {}
    );

    sendProgress(
        {
            current: 0,
            total: targetMarkers.length,
            status: 'Calibration successful!',
            log: `Calibration OK (${ctx.calCount} anchors). Target: ${targetMarkers.length} markers.`,
            logType: 'ok'
        },
        true
    );

    let current = 0;
    let matched = 0;
    let skipped = 0;
    let apiFailed = 0;
    let loggedError = false;
    let sumMatchDist = 0;
    let maxMatchDist = 0;
    let riskyCount = 0;

    for (let idx = 0; idx < targetMarkers.length; idx++) {
        const item = targetMarkers[idx];
        if (isStopped) {
            sendProgress(
                {
                    current,
                    total: targetMarkers.length,
                    status: 'Stopped by user.',
                    log: `Stopped. Matched: ${matched}, Skipped: ${skipped}, Failed: ${apiFailed}.`,
                    logType: 'warn',
                    done: true
                },
                true
            );
            return;
        }

        current++;
        const match = assigned[idx];

        if (!match) {
            skipped++;
            const closestDist = closestByIdx[idx];
            if (skipped <= 10) {
                sendProgress({
                    current,
                    total: targetMarkers.length,
                    status: `Skipped (${item.name})`,
                    log: `Skip #${item.id} (${item.name}) dist ${isFinite(closestDist) ? Math.round(closestDist) + 'px' : 'none'}`,
                    logType: 'warn'
                });
            }
            continue;
        }

        const { bestPoint, bestDist, secondDist } = match;

        if (dryRun) {
            matched++;
            sumMatchDist += bestDist;
            if (bestDist > maxMatchDist) maxMatchDist = bestDist;
            const warnDist = item.category === 'seelie' ? 65 : 25;
            const isRisky =
                bestDist > warnDist || (isFinite(secondDist) && secondDist - bestDist < 12 && bestDist > 10);
            if (isRisky) {
                riskyCount++;
                if (riskyCount <= 10) {
                    const secTxt = isFinite(secondDist) ? `, 2nd:${secondDist.toFixed(1)}px` : '';
                    sendProgress({
                        current,
                        total: targetMarkers.length,
                        status: `[SIMULATION] ${item.name} -> #${bestPoint.id}`,
                        log: `[Dry-Run WARN] #${item.id} -> #${bestPoint.id} (${bestDist.toFixed(1)}px${secTxt})`,
                        logType: 'warn'
                    });
                }
            } else if (matched <= 10 || current % 50 === 0 || current === targetMarkers.length) {
                sendProgress({
                    current,
                    total: targetMarkers.length,
                    status: `[SIMULATION] ${item.name} -> #${bestPoint.id}`,
                    log: matched <= 10
                        ? `[Dry-Run] #${item.id} -> HoYoLAB #${bestPoint.id} (${bestDist.toFixed(1)}px)`
                        : `[Dry-Run] Progress ${current}/${targetMarkers.length} (matched: ${matched})...`
                });
            }
            if (current % 50 === 0) {
                await sleep(0);
            }
            continue;
        }

        const reqInfo = buildCapturedMarkRequest(markTemplate, mapId, bestPoint.id, bestPoint.label_id);
        let execRes = await executeMarkInMainWorld(reqInfo);

        const isRateLimited = (r) => {
            if (!r?.ok) return false;
            if (r.status === 429) return true;
            const msg = String(r.data?.message || '').toLowerCase();
            return msg.includes('frequent') || msg.includes('rate') || msg.includes('limit') || msg.includes('busy');
        };

        if (isRateLimited(execRes)) {
            sendProgress({
                current,
                total: targetMarkers.length,
                status: `Rate limited, pausing 2s (#${bestPoint.id})...`,
                log: `Rate limit hit at #${bestPoint.id}, backing off 2s and retrying...`,
                logType: 'warn'
            });
            await sleep(2000);
            execRes = await executeMarkInMainWorld(reqInfo);
        }

        if (!execRes.ok) {
            apiFailed++;
            sendProgress(
                {
                    current,
                    total: targetMarkers.length,
                    status: `Network error #${bestPoint.id}`,
                    log: `Error #${bestPoint.id}: ${execRes.error}`,
                    logType: 'err'
                },
                !loggedError
            );
            loggedError = true;
        } else if (execRes.data?.retcode !== 0) {
            apiFailed++;
            sendProgress(
                {
                    current,
                    total: targetMarkers.length,
                    status: `Failed #${bestPoint.id}`,
                    log: `Failed HoYoLAB #${bestPoint.id}: ${execRes.data?.message || execRes.data?.retcode || execRes.rawText}`,
                    logType: 'err'
                },
                !loggedError
            );
            loggedError = true;
        } else {
            matched++;
            sendProgress(
                {
                    current,
                    total: targetMarkers.length,
                    status: `Marked: ${item.name} (#${bestPoint.id})`,
                    log: `[${matched}] Marked #${bestPoint.id} (${item.name})`,
                    logType: 'ok'
                },
                true
            );
        }

        await sleep(delayMs + Math.floor(Math.random() * 40));
    }

    const avgDistTxt = matched > 0 ? (sumMatchDist / matched).toFixed(1) : '0.0';
    sendProgress(
        {
            current: targetMarkers.length,
            total: targetMarkers.length,
            status: dryRun
                ? 'Dry-run complete (preview only)'
                : 'Done! Refresh HoYoLAB (F5).',
            log: dryRun
                ? `Done! Matched: ${matched}, Skipped: ${skipped} | Avg: ${avgDistTxt}px, Max: ${maxMatchDist.toFixed(1)}px, Risky: ${riskyCount}.`
                : `Done! Marked: ${matched}, Skipped: ${skipped}, Failed: ${apiFailed}. Refresh HoYoLAB (F5) to see changes.`,
            logType: apiFailed > 0 && matched === 0 ? 'err' : 'ok',
            done: !dryRun
        },
        true
    );

    if (dryRun) {
        sendProgress(
            {
                log: 'Simulation only (HoYoLAB not modified). If results look good, uncheck Simulation Mode and click Migrate Selected (LIVE).',
                logType: 'warn',
                done: true
            },
            true
        );
    }
}