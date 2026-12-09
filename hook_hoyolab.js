(() => {
    const decodeBody = async (body, requestObj) => {
        if (typeof body === 'string') return body;
        if (body instanceof URLSearchParams) return body.toString();
        if (body instanceof ArrayBuffer) return new TextDecoder().decode(body);
        if (ArrayBuffer.isView(body)) return new TextDecoder().decode(body);
        if (requestObj instanceof Request) {
            try {
                return await requestObj.clone().text();
            } catch { }
        }
        return null;
    };

    const shouldInspect = (url, method) => {
        if (!url || String(method).toUpperCase() !== 'POST') return false;
        const lower = url.toLowerCase();
        if (!lower.includes('hoyolab.com')) return false;
        if (
            lower.includes('/list') ||
            lower.includes('/tree') ||
            lower.includes('/info') ||
            lower.includes('/detail') ||
            lower.includes('report') ||
            lower.includes('log') ||
            lower.includes('stat')
        ) {
            return false;
        }
        return lower.includes('map_user') || lower.includes('ys_obc') || lower.includes('mark');
    };

    const emitTraffic = (transport, url, headers, bodyStr) => {
        window.postMessage(
            {
                source: 'APPSAMPLE_HOYO_HOOK',
                type: 'HOYOLAB_POST_TRAFFIC',
                payload: {
                    transport,
                    url,
                    headers,
                    bodyStr: bodyStr || ''
                }
            },
            '*'
        );
    };

    const origFetch = window.fetch;
    window.fetch = async function (...args) {
        try {
            const input = args[0];
            const init = args[1] || {};
            const url = typeof input === 'string' ? input : input?.url || '';
            const method = init.method || (typeof input !== 'string' ? input?.method : 'GET') || 'GET';

            if (shouldInspect(url, method)) {
                const bodyStr = await decodeBody(init.body, input instanceof Request ? input : null);
                const headers = {};
                const sourceHeaders = init.headers || (input instanceof Request ? input.headers : null);
                if (sourceHeaders) {
                    if (sourceHeaders instanceof Headers) {
                        sourceHeaders.forEach((v, k) => {
                            headers[k] = v;
                        });
                    } else if (typeof sourceHeaders === 'object') {
                        Object.assign(headers, sourceHeaders);
                    }
                }
                emitTraffic('fetch', url, headers, bodyStr);
            }
        } catch { }
        return origFetch.apply(this, args);
    };

    const origOpen = XMLHttpRequest.prototype.open;
    const origSetHeader = XMLHttpRequest.prototype.setRequestHeader;
    const origSend = XMLHttpRequest.prototype.send;

    XMLHttpRequest.prototype.open = function (method, url, ...rest) {
        this._hoyoMethod = method;
        this._hoyoUrl = typeof url === 'string' ? url : String(url || '');
        this._hoyoHeaders = {};
        return origOpen.call(this, method, url, ...rest);
    };

    XMLHttpRequest.prototype.setRequestHeader = function (name, value) {
        if (this._hoyoHeaders) {
            this._hoyoHeaders[name] = value;
        }
        return origSetHeader.call(this, name, value);
    };

    XMLHttpRequest.prototype.send = function (body) {
        try {
            if (shouldInspect(this._hoyoUrl, this._hoyoMethod)) {
                let bodyStr = null;
                if (typeof body === 'string') {
                    bodyStr = body;
                } else if (body instanceof URLSearchParams) {
                    bodyStr = body.toString();
                } else if (body instanceof ArrayBuffer || ArrayBuffer.isView(body)) {
                    bodyStr = new TextDecoder().decode(body);
                }
                emitTraffic('xhr', this._hoyoUrl, this._hoyoHeaders || {}, bodyStr);
            }
        } catch { }
        return origSend.call(this, body);
    };

    window.addEventListener('message', async (event) => {
        if (event.source !== window) return;
        const msg = event.data;
        if (!msg || msg.source !== 'APPSAMPLE_HOYO_CONTENT' || msg.type !== 'EXECUTE_HOYO_MARK') return;

        const { reqId, url, headers, bodyStr } = msg.payload || {};
        try {
            const res = await origFetch.call(window, url, {
                method: 'POST',
                credentials: 'include',
                headers,
                body: bodyStr
            });
            const rawText = await res.text();
            let data = null;
            try {
                data = JSON.parse(rawText);
            } catch { }
            window.postMessage(
                {
                    source: 'APPSAMPLE_HOYO_HOOK',
                    type: 'EXECUTE_HOYO_MARK_RESULT',
                    payload: { reqId, ok: true, status: res.status, data, rawText }
                },
                '*'
            );
        } catch (err) {
            window.postMessage(
                {
                    source: 'APPSAMPLE_HOYO_HOOK',
                    type: 'EXECUTE_HOYO_MARK_RESULT',
                    payload: { reqId, ok: false, error: err.message }
                },
                '*'
            );
        }
    });
})();