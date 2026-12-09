const MASTER_URLS = [
    'https://game-data.lemonapi.com/gim/markers_all.v5.compressed.json',
    'https://game-data.b-cdn.net/gim/markers_all.v5.compressed.json'
];

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg.action !== 'EXTRACT_APPSAMPLE') return;

    (async () => {
        try {
            const auth = await getFirebaseAuth();
            if (!auth || !auth.uid || !auth.accessToken) {
                sendResponse({
                    ok: false,
                    error: 'AppSample login session not found. Please make sure you are logged in on the AppSample tab.'
                });
                return;
            }

            const fsUrl = `https://firestore.googleapis.com/v1/projects/genshin-impact/databases/(default)/documents/users/${auth.uid}`;
            const fsRes = await fetch(fsUrl, {
                headers: { Authorization: `Bearer ${auth.accessToken}` }
            });

            if (!fsRes.ok) {
                sendResponse({
                    ok: false,
                    error: `Failed to fetch Firestore data (HTTP ${fsRes.status}). Refresh the AppSample tab and try again.`
                });
                return;
            }

            const fsData = await fsRes.json();
            const rawValues = fsData?.fields?.markerIds?.arrayValue?.values || [];
            const userIdSet = new Set(
                rawValues.map((v) => String(v.stringValue || v.integerValue)).filter(Boolean)
            );

            const typeNameMap = scrapeTypeNameMap();
            const master = await fetchMasterData();
            const ids = master?.data?.id || [];
            const types = master?.data?.type || [];
            const mids = master?.data?.mid || [];
            const lngs = master?.data?.lng || [];
            const lats = master?.data?.lat || [];

            const markers = [];
            const centroidAgg = {};
            const rawCoordsByLabel = {};
            const appLabelCatAgg = {};
            const otherTypeAgg = {};
            const totalCounts = {};
            const oculusRefs = [];
            const allShrines = [];
            let curId = 0;

            for (let i = 0; i < ids.length; i++) {
                curId += ids[i];
                const typeCode = types[i];
                const mid = mids[i];
                const lng = lngs[i];
                const lat = lats[i];
                const idStr = String(curId);
                const isUserMarked = userIdSet.has(idStr);

                const labelName = typeNameMap[typeCode] || typeCode;
                const category = mapToUiCategory(labelName, lng, lat);

                if (mid === 2) {
                    const oculusReg = getOculusRegion(category);
                    if (oculusReg) {
                        oculusRefs.push({ reg: oculusReg, lng, lat });
                    }

                    if (category.startsWith('shrine_')) {
                        allShrines.push({
                            id: idStr,
                            lng,
                            lat,
                            marked: isUserMarked,
                            category
                        });
                    } else {
                        totalCounts[category] = (totalCounts[category] || 0) + 1;
                    }

                    if (category === 'other') {
                        if (!otherTypeAgg[typeCode]) {
                            otherTypeAgg[typeCode] = { marked: 0, total: 0, label: labelName };
                        }
                        otherTypeAgg[typeCode].total += 1;
                        if (isUserMarked) otherTypeAgg[typeCode].marked += 1;
                    }

                    if (/^o\d+$/.test(typeCode)) {
                        const labelId = Number(typeCode.slice(1));
                        if (!centroidAgg[labelId]) {
                            centroidAgg[labelId] = { sumLng: 0, sumLat: 0, sumLng2: 0, sumLat2: 0, count: 0 };
                        }
                        centroidAgg[labelId].sumLng += lng;
                        centroidAgg[labelId].sumLat += lat;
                        centroidAgg[labelId].sumLng2 += lng * lng;
                        centroidAgg[labelId].sumLat2 += lat * lat;
                        centroidAgg[labelId].count += 1;

                        if (category && category !== 'other' && !category.startsWith('shrine_')) {
                            if (!appLabelCatAgg[category]) appLabelCatAgg[category] = {};
                            appLabelCatAgg[category][labelId] = (appLabelCatAgg[category][labelId] || 0) + 1;

                            if (!rawCoordsByLabel[labelId]) rawCoordsByLabel[labelId] = [];
                            rawCoordsByLabel[labelId].push(Number(lng.toFixed(6)), Number(lat.toFixed(6)));
                        }
                    }
                }

                if (!isUserMarked) continue;

                markers.push({
                    id: idStr,
                    type: typeCode,
                    labelId: /^o\d+$/.test(typeCode) ? Number(typeCode.slice(1)) : null,
                    name: labelName,
                    category,
                    mid,
                    lng,
                    lat
                });
            }

            const appLabelIdByCat = {};
            for (const [cat, countsByLid] of Object.entries(appLabelCatAgg)) {
                let bestLid = null;
                let bestCnt = -1;
                for (const [lidStr, cnt] of Object.entries(countsByLid)) {
                    if (cnt > bestCnt) {
                        bestCnt = cnt;
                        bestLid = Number(lidStr);
                    }
                }
                if (bestLid != null) {
                    appLabelIdByCat[cat] = bestLid;
                }
            }

            const shrineCatById = {};
            for (const s of allShrines) {
                let bestReg = null;
                let bestDist = Infinity;
                for (const oc of oculusRefs) {
                    const d = Math.hypot(oc.lng - s.lng, oc.lat - s.lat);
                    if (d < bestDist) {
                        bestDist = d;
                        bestReg = oc.reg;
                    }
                }
                const resolvedCat = bestReg && bestDist <= 0.12
                    ? `shrine_${bestReg}`
                    : detectShrineRegionFallback(s.lng, s.lat);
                s.category = resolvedCat;
                shrineCatById[s.id] = resolvedCat;
                totalCounts[resolvedCat] = (totalCounts[resolvedCat] || 0) + 1;
            }

            for (const m of markers) {
                if (shrineCatById[m.id]) {
                    m.category = shrineCatById[m.id];
                }
            }

            const calibrationCentroids = {};
            for (const [labelId, agg] of Object.entries(centroidAgg)) {
                if (agg.count >= 20 && agg.count <= 500) {
                    const meanLng = agg.sumLng / agg.count;
                    const meanLat = agg.sumLat / agg.count;
                    const stdLng = Math.sqrt(Math.max(0, agg.sumLng2 / agg.count - meanLng * meanLng));
                    const stdLat = Math.sqrt(Math.max(0, agg.sumLat2 / agg.count - meanLat * meanLat));
                    calibrationCentroids[labelId] = {
                        lng: meanLng,
                        lat: meanLat,
                        stdLng,
                        stdLat,
                        count: agg.count
                    };
                }
            }

            const masterCoordsByLabel = {};
            for (const [labelId, flat] of Object.entries(rawCoordsByLabel)) {
                const count = flat.length / 2;
                if (count >= 20 && count <= 1500) {
                    masterCoordsByLabel[labelId] = flat;
                }
            }

            const unmappedTypes = Object.entries(otherTypeAgg)
                .filter(([, st]) => st.marked > 0)
                .sort((a, b) => b[1].marked - a[1].marked)
                .slice(0, 8)
                .map(([tc, st]) => `${tc}:${st.label}(${st.marked}/${st.total})`);

            sendResponse({
                ok: true,
                markers,
                calibrationCentroids,
                appLabelIdByCat,
                masterCoordsByLabel,
                totalCounts,
                allShrines,
                unmappedTypes
            });
        } catch (err) {
            sendResponse({ ok: false, error: err.message });
        }
    })();

    return true;
});

function getOculusRegion(category) {
    if (category === 'anemoculus') return 'mondstadt';
    if (category === 'geoculus') return 'liyue';
    if (category === 'electroculus') return 'inazuma';
    if (category === 'dendroculus') return 'sumeru';
    if (category === 'hydroculus') return 'fontaine';
    if (category === 'pyroculus') return 'natlan';
    if (category === 'lunoculus') return 'borderland';
    if (category === 'cryoculus') return 'snezhnaya';
    return null;
}

const KNOWN_APPSAMPLE_TYPES = {
    o44: 'Exquisite Chest',
    o45: 'Precious Chest',
    o46: 'Luxurious Chest'
};

function extractLabelFromContainer(el, img) {
    if (!el) return '';
    const attrTitle =
        el.getAttribute('title') ||
        el.getAttribute('aria-label') ||
        img?.getAttribute('alt') ||
        img?.getAttribute('title');
    if (attrTitle && attrTitle.trim()) return attrTitle.trim();

    const textParts = [];
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    let node;
    while ((node = walker.nextNode())) {
        const txt = node.nodeValue.trim();
        if (!txt || /^[\d,/.\s]+$/.test(txt)) continue;
        textParts.push(txt);
    }
    return textParts[0] || '';
}

function scrapeTypeNameMap() {
    const map = {};
    document.querySelectorAll('button[title] img[src*="/gim/markers/"]').forEach((img) => {
        const btn = img.closest('button[title]');
        const m = img.src.match(/\/markers\/(o\d+)\./);
        if (btn && m && !map[m[1]]) {
            map[m[1]] = btn.getAttribute('title').trim();
        }
    });
    document.querySelectorAll('img[src*="/markers/"], [style*="/markers/"]').forEach((el) => {
        const src = el.tagName === 'IMG' ? el.src : el.getAttribute('style') || '';
        const m = src.match(/\/markers\/([^/?#"')]+?)(?:\.[a-z0-9]+)?(?:[?#"' )]|$)/i);
        if (!m) return;
        const code = m[1];
        if (map[code]) return;
        const container = el.closest('button, [role="button"], [title], a');
        const label = extractLabelFromContainer(container, el);
        if (label) {
            map[code] = label;
        }
    });
    Object.assign(map, KNOWN_APPSAMPLE_TYPES);
    return map;
}

function detectShrineRegionFallback(lng, lat) {
    if (lng >= 0.44 && lat >= 0.115) return 'shrine_mondstadt';
    if (lng >= 0.40 && lat <= -0.14) return 'shrine_inazuma';
    if (lng >= 0.28 && lat >= -0.22) return 'shrine_liyue';
    if (lng >= -0.22 && lat >= 0.06 && lat < 0.24) return 'shrine_fontaine';
    if (lng >= -0.22 && lat >= 0.24) return 'shrine_snezhnaya';
    if (lng < -0.22 && lat >= 0.06) return 'shrine_borderland';
    if (lng < -0.22) return 'shrine_natlan';
    return 'shrine_sumeru';
}

function mapToUiCategory(name = '', lng = 0, lat = 0) {
    const n = name.toLowerCase();
    if (n.includes('anemoculus')) return 'anemoculus';
    if (n.includes('geoculus')) return 'geoculus';
    if (n.includes('electroculus')) return 'electroculus';
    if (n.includes('dendroculus')) return 'dendroculus';
    if (n.includes('hydroculus')) return 'hydroculus';
    if (n.includes('pyroculus')) return 'pyroculus';
    if (n.includes('lunoculus')) return 'lunoculus';
    if (n.includes('cryoculus')) return 'cryoculus';
    if (n.includes('crimson agate')) return 'crimson_agate';
    if (n.includes('spirit carp')) return 'spirit_carp';
    if (n.includes('shrine of depth')) return detectShrineRegionFallback(lng, lat);
    if (n.includes('common chest')) return 'chest_common';
    if (n.includes('exquisite chest')) return 'chest_exquisite';
    if (n.includes('precious chest')) return 'chest_precious';
    if (n.includes('luxurious chest')) return 'chest_luxurious';
    if (n.includes('remarkable chest')) return 'chest_remarkable';
    if (n.includes('seelie')) return 'seelie';
    if (n.includes('monument')) return 'monument';
    if (n.includes('time trial')) return 'time_trial';
    if (n.includes('puzzle') || n.includes('mini puzzle') || n.includes('pressure plate') || n.includes('torch') || n.includes('bloatty')) return 'puzzle';
    return 'other';
}

async function fetchMasterData() {
    for (const url of MASTER_URLS) {
        try {
            const res = await fetch(url);
            if (res.ok) return await res.json();
        } catch { }
    }
    throw new Error('Failed to download AppSample master coordinate data.');
}

function getFirebaseAuth() {
    return new Promise((resolve) => {
        const req = indexedDB.open('firebaseLocalStorageDb');
        req.onerror = () => resolve(null);
        req.onsuccess = () => {
            const db = req.result;
            if (!db.objectStoreNames.contains('firebaseLocalStorage')) {
                db.close();
                return resolve(null);
            }
            const tx = db.transaction('firebaseLocalStorage', 'readonly');
            const getAllReq = tx.objectStore('firebaseLocalStorage').getAll();
            getAllReq.onsuccess = () => {
                let found = null;
                for (const item of getAllReq.result || []) {
                    let val = item?.value;
                    if (typeof val === 'string') {
                        try { val = JSON.parse(val); } catch { continue; }
                    }
                    if (val?.uid && val?.stsTokenManager?.accessToken) {
                        found = { uid: val.uid, accessToken: val.stsTokenManager.accessToken };
                        break;
                    }
                }
                db.close();
                resolve(found);
            };
            getAllReq.onerror = () => { db.close(); resolve(null); };
        };
    });
}