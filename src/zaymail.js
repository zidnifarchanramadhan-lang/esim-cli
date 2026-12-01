/**
 * Creates a lightweight HTTP client for the ZayMail disposable email REST API.
 */
export function createZayMailClient({
    baseUrl = '',
    defaultDomain = '',
    fetchFn = fetch,
    timeoutMs = 15000
} = {}) {
    const cleanBase = String(baseUrl || '').replace(/\/+$/, '');

    async function requestJson(path, { method = 'GET', headers = {} } = {}) {
        if (!cleanBase) {
            throw new Error('ZAYMAIL_BASE_URL wajib diisi di .env');
        }
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        timer.unref?.();
        try {
            const res = await fetchFn(`${cleanBase}${path}`, {
                method,
                headers: {
                    Accept: 'application/json',
                    ...headers
                },
                signal: controller.signal
            });
            const text = await res.text();
            let data = null;
            try {
                data = text ? JSON.parse(text) : null;
            } catch {
                data = null;
            }
            if (!res.ok) {
                throw new Error(data?.error || data?.message || `ZayMail HTTP ${res.status}`);
            }
            if (!data) {
                throw new Error('Respons ZayMail bukan JSON yang valid.');
            }
            return data;
        } finally {
            clearTimeout(timer);
        }
    }

    async function listDomains() {
        const data = await requestJson('/domains');
        return {
            defaultDomain: data.default_domain || '',
            domains: Array.isArray(data.domains) ? data.domains : []
        };
    }

    async function createAddress({ domain = defaultDomain, custom = '' } = {}) {
        const params = new URLSearchParams();
        if (domain) params.set('domain', domain);
        if (custom) params.set('custom', custom);
        const query = params.toString() ? `?${params.toString()}` : '';
        const data = await requestJson(`/new-address${query}`, { method: 'POST' });
        if (!data?.address || !data?.token) {
            throw new Error('ZayMail tidak mengembalikan address/token.');
        }
        return {
            id: data.id || '',
            address: data.address,
            token: data.token
        };
    }

    async function getMessages(address, token) {
        if (!address || !token) {
            throw new Error('Address dan token ZayMail wajib diisi.');
        }
        const params = new URLSearchParams({ address });
        const data = await requestJson(`/messages?${params.toString()}`, {
            headers: { 'X-Mailbox-Token': token }
        });
        return Array.isArray(data.messages) ? data.messages : [];
    }

    async function getMessageDetail(messageId, address, token) {
        if (!messageId || !address || !token) {
            throw new Error('messageId, address, dan token ZayMail wajib diisi.');
        }
        const params = new URLSearchParams({ address });
        const data = await requestJson(`/message/${encodeURIComponent(messageId)}?${params.toString()}`, {
            headers: { 'X-Mailbox-Token': token }
        });
        return data.message || null;
    }

    return {
        listDomains,
        createAddress,
        getMessages,
        getMessageDetail
    };
}
