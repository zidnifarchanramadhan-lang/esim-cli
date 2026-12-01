export const DEFAULT_ESIM_BASE_URL = 'https://ola-api.ioh.co.id/api';
export const DEFAULT_IM3_ESIM_BASE_URL = 'https://im3shop.ioh.co.id/api';

const DEFAULT_HEADERS = {
    Accept: 'application/json',
    Origin: 'https://perdana.tri.co.id',
    Referer: 'https://perdana.tri.co.id/',
    'User-Agent':
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
};

const IM3_DEFAULT_HEADERS = {
    Accept: 'application/json',
    Origin: 'https://im3shop.ioh.co.id',
    Referer: 'https://im3shop.ioh.co.id/esim/order/prepaid',
    'User-Agent': DEFAULT_HEADERS['User-Agent']
};

export class ApiError extends Error {
    constructor(message, status = 0, payload = null, apiCode = 0) {
        super(message);
        this.name = 'ApiError';
        this.status = status;
        this.payload = payload;
        this.apiCode = Number(apiCode) || 0;
    }
}

export function normalizeOperator(raw) {
    const clean = String(raw || '').trim().toLowerCase();
    if (clean === 'tri' || clean === '3' || clean === '3id') return 'tri';
    if (clean === 'im3' || clean === 'indosat') return 'im3';
    throw new Error('Operator hanya mendukung "tri" atau "im3".');
}

export function normalizeTerms(raw) {
    return String(raw || '').replace(/\D/g, '').slice(0, 8);
}

export function isOrderPaid(status) {
    return typeof status === 'number' && status >= 3 && status <= 10;
}

export function formatOrderStatusLabel(status) {
    if (status === null || status === undefined) return 'belum dicek';
    if (status === 2) return 'menunggu pembayaran';
    if (isOrderPaid(status)) return 'pembayaran dikonfirmasi';
    return 'tidak menunggu/terkonfirmasi';
}

export function formatOrderSummary(order) {
    const lines = [
        `Operator : ${String(order.operator || '').toUpperCase()}`,
        ...(order.packageName ? [`Paket    : ${order.packageName}`] : []),
        `Nomor    : ${order.msisdn}`,
        `Email    : ${order.email}`,
        `Nominal  : Rp${order.amount ?? 1}`,
        `Ref      : ${order.orderCode || '-'}`,
        `Status   : ${formatOrderStatusLabel(order.lastStatus)}`
    ];
    if (order.expiry) lines.push(`Berakhir : ${order.expiry}`);
    if (order.lpa) lines.push(`LPA      : ${order.lpa}`);
    if (order.activationCode) lines.push(`Kode Akt.: ${order.activationCode}`);
    return lines.join('\n');
}

export function decodeDataUrl(dataUrl) {
    if (typeof dataUrl !== 'string') return null;
    const match = dataUrl.match(/^data:([^;]+);base64,(.+)$/i);
    if (!match) return null;
    const mimetype = match[1].toLowerCase();
    const ext = mimetype.includes('png')
        ? 'png'
        : mimetype.includes('svg')
            ? 'svg'
            : mimetype.includes('webp')
                ? 'webp'
                : 'jpg';
    return {
        mimetype,
        ext,
        buffer: Buffer.from(match[2], 'base64')
    };
}

/**
 * Normalizes a raw base64 PNG string or data URL into a `data:image/png;base64,...` URL.
 */
export function ensurePngDataUrl(raw) {
    if (typeof raw !== 'string') return '';
    const trimmed = raw.trim();
    if (!trimmed) return '';
    if (/^data:/i.test(trimmed)) return trimmed;
    if (/^https?:\/\//i.test(trimmed)) return '';
    return `data:image/png;base64,${trimmed}`;
}

/**
 * Generates a session_id matching perdana.tri.co.id's pixeltrxid format.
 */
export function generateSessionId() {
    return Math.random().toString(36).substring(2, 15) + Math.floor(Date.now() * Math.random());
}

function cleanAlphaName(raw) {
    return String(raw || '')
        .replace(/[._+-]+/g, ' ')
        .replace(/[^a-zA-Z ]/g, '')
        .replace(/\s+/g, ' ')
        .trim();
}

/**
 * Derives an alphabet-only contact name (>= 3 letters) required by IOH / Tri / IM3.
 */
export function deriveContactName(email, preferredName = '', operator = 'tri') {
    const localPart = String(email || '').split('@')[0] || '';
    for (const candidate of [preferredName, localPart]) {
        const cleaned = cleanAlphaName(candidate).slice(0, 50).trim();
        if (cleaned.replace(/\s+/g, '').length >= 3) {
            return cleaned;
        }
    }
    return String(operator || '').trim().toLowerCase() === 'im3'
        ? 'Pelanggan Indosat'
        : 'Pelanggan Tri';
}

function toIndoMobile08(raw) {
    const d = String(raw || '').replace(/\D/g, '');
    if (d.startsWith('628') && d.length >= 11 && d.length <= 14) {
        return `0${d.slice(2)}`;
    }
    if (d.startsWith('08') && d.length >= 10 && d.length <= 13) {
        return d;
    }
    if (d.startsWith('8') && d.length >= 9 && d.length <= 12) {
        return `0${d}`;
    }
    return '';
}

/**
 * Normalizes a WhatsApp/contact phone number into 10-13 digit `08...` format,
 * ignoring non-phone multi-device IDs (e.g. 15-digit `@lid`).
 */
export function normalizeContactPhone(rawPhone, fallbackPhone = '') {
    return (
        toIndoMobile08(rawPhone) ||
        toIndoMobile08(fallbackPhone) ||
        `089${Math.floor(10000000 + Math.random() * 90000000)}`
    );
}

/**
 * Splits an eSIM activation string into full LPA string and matching activation code.
 */
export function extractLpaAndActivationCode(raw) {
    const trimmed = String(raw || '').trim();
    if (!trimmed) return { lpa: '', activationCode: '' };
    if (/^LPA:/i.test(trimmed)) {
        const parts = trimmed.split('$');
        return {
            lpa: trimmed,
            activationCode: parts.length >= 3 && parts[2] ? parts[2] : ''
        };
    }
    return { lpa: '', activationCode: trimmed };
}

function stripEmailHtml(raw) {
    return String(raw || '')
        .replace(/<head[\s\S]*?<\/head>/gi, ' ')
        .replace(/<style[\s\S]*?<\/style>/gi, ' ')
        .replace(/<script[\s\S]*?<\/script>/gi, ' ')
        .replace(/<[^>]+>/g, ' ')
        .replace(/&nbsp;/gi, ' ')
        .replace(/&amp;/gi, '&')
        .replace(/&lt;/gi, '<')
        .replace(/&gt;/gi, '>')
        .replace(/&quot;/gi, '"')
        .replace(/&#(?:39|x27);/gi, "'")
        .replace(/\s+/g, ' ')
        .trim();
}

/**
 * Extracts a 4-digit OTP code from plain text or HTML email content.
 */
export function extractEmailOtpCode(textOrHtml) {
    const clean = stripEmailHtml(textOrHtml);
    if (!clean) return '';

    const keywordMatch = clean.match(
        /(?:verifikasi(?:\s+anda)?|otp|kode(?:\s+verifikasi)?|code|verification(?:\s+code)?|sandi)[^\d]{0,100}?(\d{4})\b/i
    );
    if (keywordMatch) {
        return keywordMatch[1];
    }

    const candidates = [...clean.matchAll(/\b(\d{4})\b/g)].map((m) => m[1]);
    if (candidates.length === 0) return '';

    const nonYear = candidates.find((c) => {
        const num = Number(c);
        return num < 2020 || num > 2035;
    });
    return nonYear || candidates[0];
}

function createAbortError(message = 'Proses dibatalkan.') {
    const err = new Error(message);
    err.name = 'AbortError';
    return err;
}

function sleepWithSignal(ms, signal) {
    if (signal?.aborted) {
        return Promise.reject(createAbortError());
    }
    return new Promise((resolve, reject) => {
        const onAbort = () => {
            clearTimeout(timer);
            signal?.removeEventListener('abort', onAbort);
            reject(createAbortError());
        };
        const timer = setTimeout(() => {
            signal?.removeEventListener('abort', onAbort);
            resolve();
        }, ms);
        signal?.addEventListener('abort', onAbort, { once: true });
    });
}

/**
 * Requests an email OTP, polls ZayMail inbox for the 4-digit code, and validates it.
 */
export async function verifyEmailOtpWithZayMail({
    esim,
    zaymail,
    operator = 'im3',
    email,
    zaymailToken,
    pollIntervalMs = 2000,
    timeoutMs = 45000,
    signal
}) {
    const op = normalizeOperator(operator);
    const opLabel = op.toUpperCase();
    const cleanEmail = String(email || '').trim();
    if (!cleanEmail || !zaymailToken) {
        throw new Error(`Email dan token ZayMail wajib diisi untuk verifikasi OTP ${opLabel}.`);
    }
    if (!zaymail || !esim) {
        throw new Error('Client eSIM dan ZayMail wajib tersedia.');
    }
    if (signal?.aborted) throw createAbortError();

    const initialMessages = await zaymail.getMessages(cleanEmail, zaymailToken).catch(() => []);
    const seenIds = new Set(initialMessages.map((m) => m?.id).filter(Boolean));
    if (signal?.aborted) throw createAbortError();

    const { otpSession } = await esim.requestEmailOtp({ operator: op, email: cleanEmail });
    if (signal?.aborted) throw createAbortError();

    const deadline = Date.now() + Math.max(1, timeoutMs);
    let foundCode = '';

    while (!signal?.aborted) {
        try {
            const messages = await zaymail.getMessages(cleanEmail, zaymailToken);
            if (signal?.aborted) throw createAbortError();

            for (const m of messages) {
                if (m?.id && seenIds.has(m.id)) continue;

                let code = extractEmailOtpCode([m?.subject, m?.snippet].filter(Boolean).join(' '));
                if (!code && m?.id && typeof zaymail.getMessageDetail === 'function') {
                    const detail = await zaymail.getMessageDetail(m.id, cleanEmail, zaymailToken);
                    if (signal?.aborted) throw createAbortError();
                    code = extractEmailOtpCode(
                        [
                            detail?.text,
                            detail?.body_text,
                            detail?.html,
                            detail?.body_html,
                            m?.subject,
                            m?.snippet
                        ]
                            .filter(Boolean)
                            .join(' ')
                    );
                }
                if (m?.id) seenIds.add(m.id);
                if (code) {
                    foundCode = code;
                    break;
                }
            }
        } catch (err) {
            if (err?.name === 'AbortError') throw err;
        }

        if (foundCode) break;

        const remaining = deadline - Date.now();
        if (remaining <= 0) break;
        await sleepWithSignal(Math.min(pollIntervalMs, remaining), signal);
    }

    if (signal?.aborted) throw createAbortError();
    if (!foundCode) {
        throw new Error(`OTP email ${opLabel} belum masuk ke inbox ZayMail dalam batas waktu.`);
    }

    await esim.validateEmailOtp({ operator: op, otpSession, answer: foundCode });
    return { otpSession, code: foundCode };
}

/**
 * Backwards-compatible alias for IM3 email OTP verification via ZayMail.
 */
export async function verifyIm3EmailWithZayMail(options = {}) {
    return verifyEmailOtpWithZayMail({ operator: 'im3', ...options });
}

function formatExpiryMinutes(expireMinutes) {
    const mins = Number(expireMinutes);
    if (!Number.isFinite(mins) || mins <= 0) return '';
    try {
        const deadline = new Date(Date.now() + mins * 60 * 1000);
        const wibTime = new Intl.DateTimeFormat('id-ID', {
            timeZone: 'Asia/Jakarta',
            hour: '2-digit',
            minute: '2-digit',
            hour12: false
        }).format(deadline);
        return `${mins} menit (${wibTime} WIB)`;
    } catch {
        return `${mins} menit`;
    }
}

function mapOlaErrorMessage(apiCode, rawMessage, httpStatus, operator = '') {
    const codeNum = Number(apiCode);
    const opLabel = operator ? String(operator).toUpperCase() : 'IOH';
    if (codeNum === 400115 || codeNum === 40111) {
        return `Batas pembelian eSIM tercapai (${codeNum}). Coba gunakan email/nomor lain atau coba lagi nanti.`;
    }
    if (codeNum === 40011) {
        return 'Nomor sudah tidak tersedia, silakan coba nomor lain (40011).';
    }
    if (codeNum === 400116 || codeNum === 400117) {
        return `Paket eSIM tidak berlaku untuk pesanan ini (${codeNum}).`;
    }
    if (codeNum === 40113) {
        return `Domain email tidak diizinkan oleh server ${opLabel} (40113). Coba gunakan domain email lain.`;
    }
    if (codeNum === 40075) {
        const cooldownSec = String(rawMessage || '').trim();
        if (/^\d+$/.test(cooldownSec)) {
            return `Terlalu cepat meminta OTP email ${opLabel}. Coba lagi dalam ${cooldownSec} detik (40075).`;
        }
        return `Kode OTP email ${opLabel} tidak valid (40075).`;
    }
    if (codeNum === 40076) {
        return `Verifikasi OTP email ${opLabel} terkunci sementara karena terlalu banyak percobaan (40076).`;
    }
    if (codeNum === 40077) {
        return `Sesi OTP email ${opLabel} sudah kedaluwarsa (40077).`;
    }
    if (codeNum === 40073) {
        return 'Pencarian digit nomor IM3 maksimal 6 digit (40073).';
    }
    if (codeNum === 40088) {
        return `Layanan eSIM ${opLabel} sedang tidak tersedia sementara (40088).`;
    }
    return rawMessage || `HTTP ${httpStatus}`;
}

function decodeOnceIfEncoded(raw) {
    const str = String(raw || '').trim();
    if (!str || !str.includes('%')) return str;
    try {
        return decodeURIComponent(str);
    } catch {
        return str;
    }
}

function looksLikeEncryptedOrderCode(orderCode, orderCodeEncrypted = '') {
    const code = String(orderCode || '').trim();
    const enc = String(orderCodeEncrypted || '').trim();
    if (!code) return true;
    if (enc && code === enc) return true;
    return code.includes('=') || code.includes('%3D') || code.includes('%3d');
}

function normalizeMsisdn62(raw) {
    const digits = String(raw || '').replace(/\D/g, '');
    if (!digits) return '';
    return digits.startsWith('08')
        ? `62${digits.slice(1)}`
        : digits.startsWith('0')
            ? `62${digits.slice(1)}`
            : digits;
}

function selectPackage(
    packages,
    { targetId, maxPriceLimit, priceField = 'price', notFoundMsg, maxPriceMsg, unavailableMsg, rawRes }
) {
    let selected = null;
    if (targetId > 0) {
        selected = packages.find((p) => Number(p.id) === Number(targetId)) || null;
        if (!selected) {
            throw new ApiError(notFoundMsg, 404, rawRes);
        }
        const pkgPrice = Number(selected[priceField]);
        if (maxPriceLimit > 0 && pkgPrice > maxPriceLimit) {
            throw new ApiError(maxPriceMsg(selected, pkgPrice), 400, rawRes);
        }
    } else if (maxPriceLimit === 1) {
        selected = packages.find((p) => Number(p[priceField]) === 1) || null;
    } else {
        selected =
            packages
                .filter((p) => {
                    const price = Number(p[priceField]);
                    return (
                        Number.isFinite(price) &&
                        price > 0 &&
                        (maxPriceLimit <= 0 || price <= maxPriceLimit)
                    );
                })
                .sort((a, b) => Number(a[priceField]) - Number(b[priceField]))[0] || null;
    }

    if (!selected) {
        throw new ApiError(unavailableMsg, 404, rawRes);
    }

    return {
        id: Number(selected.id),
        name: String(selected.name || 'Perdana eSIM 5GB'),
        price: Number(selected[priceField])
    };
}

function pickQrisMethodId(groups, unavailableMsg, rawRes) {
    let qrisItem = null;
    const qrisGroup = groups.find(
        (g) => g && g.show !== false && String(g.key || '').toUpperCase() === 'QRIS'
    );
    if (qrisGroup && Array.isArray(qrisGroup.items)) {
        qrisItem = qrisGroup.items.find((item) => item?.key || item?.sof_id) || null;
    }

    if (!qrisItem) {
        for (const g of groups) {
            if (!g || g.show === false || !Array.isArray(g.items)) continue;
            const match = g.items.find(
                (item) =>
                    (item?.key || item?.sof_id) &&
                    /qris/i.test(`${item.name_en || ''} ${item.name_ina || ''}`)
            );
            if (match) {
                qrisItem = match;
                break;
            }
        }
    }

    const sofId = String(qrisItem?.key || qrisItem?.sof_id || '').trim();
    if (!sofId) {
        throw new ApiError(unavailableMsg, 404, rawRes);
    }
    return sofId;
}

function mapAvailableNumbers(rawNumbers, { requireEsimFlag = false } = {}) {
    const numbers = [];
    for (const n of rawNumbers) {
        if (!n) continue;
        if (requireEsimFlag && n.esim === false) continue;
        if (Number(n.price ?? 0) !== 0) continue;

        const numStr = String(n.number || '').replace(/\D/g, '');
        let msisdn = String(n.msisdn || '').replace(/\D/g, '');
        if (!msisdn && numStr) {
            msisdn = normalizeMsisdn62(numStr);
        }
        if (!n.id || !msisdn) continue;

        numbers.push({
            id: String(n.id),
            msisdn,
            number: numStr || (msisdn.startsWith('62') ? `0${msisdn.slice(2)}` : msisdn),
            price: Number(n.price ?? 0)
        });
    }
    return numbers;
}

function withUtm(path, params = new URLSearchParams()) {
    const query = new URLSearchParams(params);
    query.set('utm_source', 'direct');
    query.set('utm_medium', '');
    query.set('utm_campaign', 'none');
    return `${path}?${query.toString()}`;
}

/**
 * Creates a direct client for IOH Tri (`ola-api.ioh.co.id/api`) and IM3 (`im3shop.ioh.co.id/api`) eSIM APIs.
 */
export function createEsimClient({
    baseUrl = DEFAULT_ESIM_BASE_URL,
    im3BaseUrl = DEFAULT_IM3_ESIM_BASE_URL,
    fetchFn = fetch,
    timeoutMs = 25000,
    packageId = 0,
    maxPrice = 1,
    im3PackageId = 0,
    im3MaxPrice = 1,
    defaultContactName = '',
    defaultContactPhone = ''
} = {}) {
    const cleanBase = String(baseUrl || DEFAULT_ESIM_BASE_URL).replace(/\/+$/, '');
    const apiBase = cleanBase.endsWith('/api') ? cleanBase : `${cleanBase}/api`;
    const cleanIm3Base = String(im3BaseUrl || DEFAULT_IM3_ESIM_BASE_URL).replace(/\/+$/, '');
    const im3ApiBase = cleanIm3Base.endsWith('/api') ? cleanIm3Base : `${cleanIm3Base}/api`;

    let cachedPackage = null;
    let cachedQrisSofId = '';
    let cachedIm3Package = null;
    let cachedIm3QrisSofId = '';
    const im3EncryptedCodeByPlain = new Map();

    async function performFetch(targetApiBase, path, init) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        timer.unref?.();
        try {
            return await fetchFn(`${targetApiBase}${path}`, { ...init, signal: controller.signal });
        } catch (err) {
            const code = err?.cause?.code || err?.code || '';
            if (err?.name === 'AbortError') {
                throw new ApiError(`Koneksi ke server API eSIM (${targetApiBase}) timeout.`, 0);
            }
            if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') {
                throw new ApiError(
                    `Server API eSIM (${targetApiBase}) sedang tidak aktif atau domain tidak ditemukan (${code}).`,
                    0
                );
            }
            throw new ApiError(
                `Gagal terhubung ke server API eSIM (${targetApiBase}): ${code || err?.message || 'network error'}`,
                0
            );
        } finally {
            clearTimeout(timer);
        }
    }

    async function requestOperatorJson(
        targetApiBase,
        defaultHeaders,
        operator,
        invalidJsonMessage,
        path,
        { method = 'GET', body, headers: extraHeaders = {} } = {}
    ) {
        const headers = { ...defaultHeaders, ...extraHeaders };
        const init = { method, headers };
        if (body !== undefined) {
            headers['Content-Type'] = 'application/json';
            init.body = JSON.stringify(body);
        }

        const res = await performFetch(targetApiBase, path, init);
        const text = await res.text();
        let data = null;
        try {
            data = text ? JSON.parse(text) : null;
        } catch {
            data = null;
        }

        const isPayloadError = Boolean(
            data &&
                typeof data === 'object' &&
                !Array.isArray(data) &&
                (data.status === 'error' ||
                    (data.errors &&
                        (data.errors.code !== undefined || data.errors.message !== undefined)) ||
                    (typeof data.code === 'number' && data.code >= 400))
        );

        if (!res.ok || isPayloadError) {
            const apiCode = Number(data?.errors?.code ?? data?.code) || res.status;
            const rawMessage =
                data?.errors?.message ||
                data?.error ||
                data?.message ||
                (text && text !== 'null' ? text.slice(0, 160) : '');
            const msg = mapOlaErrorMessage(apiCode, rawMessage, res.status, operator);
            throw new ApiError(msg, res.status, data, apiCode);
        }

        if (!data) {
            throw new ApiError(invalidJsonMessage, res.status);
        }
        return data;
    }

    function requestJson(path, options) {
        return requestOperatorJson(
            apiBase,
            DEFAULT_HEADERS,
            'tri',
            'Respons server tidak valid.',
            path,
            options
        );
    }

    function requestIm3Json(path, options) {
        return requestOperatorJson(
            im3ApiBase,
            IM3_DEFAULT_HEADERS,
            'im3',
            'Respons server IM3 tidak valid.',
            path,
            options
        );
    }

    async function requestImageDataUrl(path) {
        const res = await performFetch(apiBase, path, {
            method: 'GET',
            headers: {
                Accept: '*/*',
                Origin: DEFAULT_HEADERS.Origin,
                Referer: DEFAULT_HEADERS.Referer,
                'User-Agent': DEFAULT_HEADERS['User-Agent']
            }
        });
        if (!res.ok) {
            throw new ApiError(`Gagal mengunduh QR eSIM (HTTP ${res.status}).`, res.status);
        }
        const buf = Buffer.from(await res.arrayBuffer());
        const contentType = String(res.headers?.get?.('content-type') || '').toLowerCase();
        const isPngBytes =
            buf.length >= 4 &&
            buf[0] === 0x89 &&
            buf[1] === 0x50 &&
            buf[2] === 0x4e &&
            buf[3] === 0x47;
        if (buf.length === 0 || (!contentType.startsWith('image/') && !isPngBytes)) {
            throw new ApiError('Respons QR eSIM bukan gambar yang valid.', res.status);
        }
        const mime = contentType.startsWith('image/') ? contentType.split(';')[0].trim() : 'image/png';
        return `data:${mime};base64,${buf.toString('base64')}`;
    }

    async function resolveTriPackage() {
        const res = await requestJson(
            withUtm('/package', new URLSearchParams({ brand: '3id', ctype: 'esim' }))
        );
        const packages = (Array.isArray(res?.data?.packages) ? res.data.packages : []).filter(
            (p) => p && p.active !== false
        );

        cachedPackage = selectPackage(packages, {
            targetId: packageId,
            maxPriceLimit: maxPrice,
            priceField: 'price',
            notFoundMsg: `Paket eSIM Tri dengan ID ${packageId} tidak ditemukan.`,
            maxPriceMsg: (sel, price) =>
                `Harga paket ${sel.name || packageId} (Rp${price}) melebihi batas maksimal Rp${maxPrice}.`,
            unavailableMsg: `Paket eSIM Tri Rp${maxPrice || 1} sedang tidak tersedia di server Tri.`,
            rawRes: res
        });
        return cachedPackage;
    }

    async function resolveIm3Package() {
        const res = await requestIm3Json('/v3/number/packages/esim');
        const packages = (Array.isArray(res?.packages) ? res.packages : []).filter(
            (p) => p && p.disabled !== true
        );

        cachedIm3Package = selectPackage(packages, {
            targetId: im3PackageId,
            maxPriceLimit: im3MaxPrice,
            priceField: 'value',
            notFoundMsg: `Paket eSIM IM3 dengan ID ${im3PackageId} tidak ditemukan.`,
            maxPriceMsg: (sel, price) =>
                `Harga paket ${sel.name || im3PackageId} (Rp${price}) melebihi batas maksimal Rp${im3MaxPrice}.`,
            unavailableMsg: `Paket eSIM IM3 Rp${im3MaxPrice || 1} sedang tidak tersedia di server IM3.`,
            rawRes: res
        });
        return cachedIm3Package;
    }

    async function resolveQrisMethod() {
        const res = await requestJson(withUtm('/payment/method/ESIMPRE3ID'), { method: 'POST' });
        const groups = Array.isArray(res?.data?.payment) ? res.data.payment : [];
        cachedQrisSofId = pickQrisMethodId(
            groups,
            'Metode pembayaran QRIS sedang tidak tersedia di server Tri.',
            res
        );
        return cachedQrisSofId;
    }

    async function resolveIm3QrisMethod() {
        const res = await requestIm3Json('/payment/method/ESIMPRE', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                Referer: 'https://im3shop.ioh.co.id/payment'
            }
        });
        const groups = Array.isArray(res)
            ? res
            : Array.isArray(res?.data?.payment)
                ? res.data.payment
                : [];
        cachedIm3QrisSofId = pickQrisMethodId(
            groups,
            'Metode pembayaran QRIS sedang tidak tersedia di server IM3.',
            res
        );
        return cachedIm3QrisSofId;
    }

    async function fetchQuote({ operator = 'tri', terms = '' } = {}) {
        const op = normalizeOperator(operator);
        const cleanTerms = normalizeTerms(terms);

        if (op === 'im3') {
            const im3Search = cleanTerms.slice(0, 6);
            const [pkg, qrisSofId] = await Promise.all([
                resolveIm3Package(),
                resolveIm3QrisMethod()
            ]);

            const numPath = `/v2/number/pre/reg/${encodeURIComponent(pkg.id)}${
                im3Search ? `?search=${encodeURIComponent(im3Search)}` : ''
            }`;
            let numRes = await requestIm3Json(numPath);
            let rawNumbers = Array.isArray(numRes?.numbers) ? numRes.numbers : [];

            if (rawNumbers.length === 0 && !im3Search) {
                numRes = await requestIm3Json('/number/esim/prepaid');
                rawNumbers = Array.isArray(numRes?.numbers) ? numRes.numbers : [];
            }

            const numbers = mapAvailableNumbers(rawNumbers, { requireEsimFlag: false });
            return {
                operator: 'im3',
                total: pkg.price,
                packageId: pkg.id,
                packageName: pkg.name,
                method: 'QRIS',
                methodId: qrisSofId,
                numbers
            };
        }

        const numParams = new URLSearchParams({
            brand: '3id',
            ctype: 'esim',
            category: '',
            limit: '5'
        });
        if (cleanTerms) numParams.set('terms', cleanTerms);

        const [pkg, qrisSofId, numRes] = await Promise.all([
            resolveTriPackage(),
            resolveQrisMethod(),
            requestJson(withUtm('/number', numParams))
        ]);

        const rawNumbers = Array.isArray(numRes?.data?.numbers) ? numRes.data.numbers : [];
        const numbers = mapAvailableNumbers(rawNumbers, { requireEsimFlag: true });

        return {
            operator: 'tri',
            total: pkg.price,
            packageId: pkg.id,
            packageName: pkg.name,
            method: 'QRIS',
            methodId: qrisSofId,
            numbers
        };
    }

    async function requestEmailOtp({ operator = 'im3', email, language = 'ID' } = {}) {
        const op = normalizeOperator(operator);
        const opLabel = op.toUpperCase();
        const cleanEmail = String(email || '').trim();
        if (!cleanEmail) {
            throw new Error('email wajib diisi.');
        }

        const lang = String(language || 'ID').trim().toUpperCase() === 'EN' ? 'EN' : 'ID';
        const requestOtp = op === 'tri' ? requestJson : requestIm3Json;
        const res = await requestOtp('/otp/email/create', {
            method: 'POST',
            body: {
                email: cleanEmail,
                stype: op === 'tri' ? 'ESIMPRE3ID' : 'ESIMPRE',
                language: lang
            }
        });
        const otpSession = res?.otp_session || res?.data?.otp_session;
        if (!otpSession) {
            throw new ApiError(`Respons OTP ${opLabel} tidak memiliki otp_session.`, 500, res);
        }
        const defaultTimeout = op === 'tri' ? 30 : 60;
        return {
            otpSession: String(otpSession),
            timeoutSec: Number(res?.timeout ?? res?.data?.timeout) || defaultTimeout,
            delaySec: Number(res?.delay ?? res?.data?.delay) || 900
        };
    }

    async function validateEmailOtp({ operator = 'im3', otpSession, answer } = {}) {
        const op = normalizeOperator(operator);
        const opLabel = op.toUpperCase();
        const cleanSession = String(otpSession || '').trim();
        if (!cleanSession) {
            throw new Error('otpSession wajib diisi.');
        }
        const cleanAnswer = String(answer || '').trim();
        if (!/^\d{4}$/.test(cleanAnswer)) {
            throw new ApiError(
                mapOlaErrorMessage(40075, `Kode OTP email ${opLabel} harus 4 digit.`, 400, op),
                400,
                null,
                40075
            );
        }

        const requestOtp = op === 'tri' ? requestJson : requestIm3Json;
        const res = await requestOtp(`/otp/email/validate/${encodeURIComponent(cleanSession)}`, {
            method: 'POST',
            body: { answer: cleanAnswer }
        });
        const isValid = res?.valid === true || res?.data?.valid === true;
        if (!isValid) {
            const apiCode = Number(res?.errors?.code ?? res?.data?.errors?.code) || 40075;
            throw new ApiError(
                mapOlaErrorMessage(apiCode, `Kode OTP email ${opLabel} tidak valid.`, 400, op),
                400,
                res,
                apiCode
            );
        }
        return {
            valid: true,
            otpSession: cleanSession
        };
    }

    async function resolveIm3OrderDetail(orderCodeEncrypted) {
        const normalizedEnc = decodeOnceIfEncoded(orderCodeEncrypted);
        if (!normalizedEnc) {
            throw new Error('orderCodeEncrypted kosong.');
        }
        return requestIm3Json('/order/detail', {
            method: 'POST',
            headers: {
                Referer: 'https://im3shop.ioh.co.id/payment-qris'
            },
            body: {
                order_code: encodeURIComponent(normalizedEnc)
            }
        });
    }

    async function createOrder({
        operator = 'tri',
        numberId,
        msisdn,
        email,
        packageId: reqPkgId,
        packageName: reqPkgName,
        methodId: reqMethodId,
        contactName,
        contactPhone,
        otpEmailSession
    }) {
        const op = normalizeOperator(operator);

        if (!numberId || !msisdn) {
            throw new Error('numberId dan msisdn wajib dipilih.');
        }
        const cleanEmail = String(email || '').trim();
        if (!cleanEmail) {
            throw new Error('email wajib diisi.');
        }

        const cleanMsisdn = normalizeMsisdn62(msisdn);
        if (!cleanMsisdn) {
            throw new Error('Format msisdn tidak valid.');
        }

        if (op === 'im3') {
            const numId = Number(numberId);
            if (!Number.isFinite(numId) || numId <= 0) {
                throw new Error('numberId IM3 tidak valid.');
            }

            const resolvedPkg = reqPkgId
                ? {
                      id: Number(reqPkgId),
                      name: reqPkgName || cachedIm3Package?.name || 'Perdana eSIM 5GB',
                      price: cachedIm3Package?.price ?? 1
                  }
                : cachedIm3Package || (await resolveIm3Package());

            const resolvedMethodId =
                reqMethodId || cachedIm3QrisSofId || (await resolveIm3QrisMethod());

            const sessionId = generateSessionId();
            const cleanOtpSession = String(otpEmailSession || '').trim();
            const payload = {
                number: numId,
                name: deriveContactName(cleanEmail, contactName || defaultContactName, 'im3'),
                phone: normalizeContactPhone(contactPhone, defaultContactPhone),
                email: cleanEmail,
                package: Number(resolvedPkg.id),
                sof: String(resolvedMethodId),
                sof_msisdn: '',
                agent_key: 'utm_campaign:none,utm_medium:,utm_source:direct',
                session_id: sessionId,
                bonus_id: 0,
                language: 'ID',
                ...(cleanOtpSession ? { otp_email_session: cleanOtpSession } : {})
            };

            // Single-shot request without auto-retry to avoid duplicate orders on uncertain errors.
            const res = await requestIm3Json('/order/esim/prepaid/create', {
                method: 'POST',
                headers: {
                    Referer: 'https://im3shop.ioh.co.id/payment',
                    'X-Request-ID': sessionId
                },
                body: payload
            });

            if (!res?.order_code) {
                throw new ApiError('Respons order IM3 tidak memiliki order_code.', 500, res);
            }

            const encryptedOrderCode = decodeOnceIfEncoded(res.order_code);
            let plainOrderCode = encryptedOrderCode;
            let detail = null;
            if (looksLikeEncryptedOrderCode(encryptedOrderCode, '')) {
                detail = await resolveIm3OrderDetail(encryptedOrderCode).catch(() => null);
                if (detail?.order_code) {
                    plainOrderCode = String(detail.order_code);
                }
            }
            im3EncryptedCodeByPlain.set(plainOrderCode, encryptedOrderCode);

            const expireRaw = Number(res.expire);
            const expireMinutes = Number.isFinite(expireRaw) && expireRaw > 0 ? expireRaw : null;

            return {
                id: plainOrderCode,
                orderCode: plainOrderCode,
                orderCodeEncrypted: encryptedOrderCode,
                operator: 'im3',
                numberId: String(numberId),
                msisdn: cleanMsisdn,
                email: cleanEmail,
                contactName: payload.name,
                contactPhone: payload.phone,
                packageId: Number(resolvedPkg.id),
                packageName: detail?.package_name || resolvedPkg.name,
                amount: Number(detail?.package_price ?? resolvedPkg.price ?? 1),
                lastStatus: 2,
                expiry: expireMinutes ? formatExpiryMinutes(expireMinutes) : '',
                expireMinutes,
                qrisDataUrl: ensurePngDataUrl(res.qr_link),
                paymentLink: typeof res.link === 'string' ? res.link : '',
                created: res.order_date || new Date().toISOString()
            };
        }

        const resolvedPkg = reqPkgId
            ? {
                  id: Number(reqPkgId),
                  name: reqPkgName || cachedPackage?.name || 'Perdana eSIM 5GB'
              }
            : cachedPackage || (await resolveTriPackage());

        const resolvedMethodId =
            reqMethodId || cachedQrisSofId || (await resolveQrisMethod());

        const cleanOtpSession = String(otpEmailSession || '').trim();
        const payload = {
            contact: {
                email: cleanEmail,
                name: deriveContactName(cleanEmail, contactName || defaultContactName, 'tri'),
                phone: normalizeContactPhone(contactPhone, defaultContactPhone)
            },
            subs_package_id: Number(resolvedPkg.id),
            sof_id: String(resolvedMethodId),
            sof_msisdn: '',
            language: 'ID',
            msisdn: cleanMsisdn,
            bonus_id: 0,
            session_id: generateSessionId(),
            ...(cleanOtpSession ? { otp_email_session: cleanOtpSession } : {})
        };

        // Single-shot request without auto-retry to avoid duplicate orders on uncertain errors.
        const res = await requestJson(withUtm('/order/esim'), { method: 'POST', body: payload });
        const data = res?.data;
        if (!data?.order_code) {
            throw new ApiError('Respons order tidak memiliki order_code.', 500, res);
        }

        const expireRaw = Number(data.expire);
        const expireMinutes = Number.isFinite(expireRaw) && expireRaw > 0 ? expireRaw : null;

        return {
            id: String(data.order_code),
            orderCode: String(data.order_code),
            operator: 'tri',
            numberId: String(numberId),
            msisdn: cleanMsisdn,
            email: cleanEmail,
            contactName: payload.contact.name,
            contactPhone: payload.contact.phone,
            packageId: Number(resolvedPkg.id),
            packageName: resolvedPkg.name,
            amount: Number(data.total_amount ?? data.package_price ?? 1),
            lastStatus: 2,
            expiry: expireMinutes ? formatExpiryMinutes(expireMinutes) : '',
            expireMinutes,
            qrisDataUrl: ensurePngDataUrl(data.qr_link),
            paymentLink: typeof data.link === 'string' ? data.link : '',
            created: data.date || new Date().toISOString()
        };
    }

    async function checkOrderStatus({ operator = 'tri', orderCode, orderCodeEncrypted = '' }) {
        const op = normalizeOperator(operator);

        if (op === 'im3') {
            if (!orderCode && !orderCodeEncrypted) {
                throw new Error('orderCode kosong.');
            }
            let plainOrderCode = String(orderCode || '').trim();
            const encCandidate = decodeOnceIfEncoded(orderCodeEncrypted || plainOrderCode);
            if (looksLikeEncryptedOrderCode(plainOrderCode, orderCodeEncrypted)) {
                const detail = await resolveIm3OrderDetail(encCandidate);
                if (detail?.order_code) {
                    plainOrderCode = String(detail.order_code);
                    im3EncryptedCodeByPlain.set(plainOrderCode, encCandidate);
                }
            }
            if (!plainOrderCode) {
                throw new Error('orderCode kosong.');
            }

            const res = await requestIm3Json(`/order/paycheck/${encodeURIComponent(plainOrderCode)}`, {
                headers: { Referer: 'https://im3shop.ioh.co.id/payment-qris' }
            });
            const rawStatus = res?.status;
            const parsed =
                rawStatus === null || rawStatus === undefined ? null : Number(rawStatus);
            const status = parsed !== null && Number.isFinite(parsed) ? parsed : null;

            return {
                status,
                label: formatOrderStatusLabel(status),
                orderCode: plainOrderCode
            };
        }

        if (!orderCode) throw new Error('orderCode kosong.');

        const res = await requestJson(`/order/paycheck/${encodeURIComponent(orderCode)}`);
        const rawStatus = res?.data?.status;
        const parsed =
            rawStatus === null || rawStatus === undefined ? null : Number(rawStatus);
        const status = parsed !== null && Number.isFinite(parsed) ? parsed : null;

        return {
            status,
            label: formatOrderStatusLabel(status)
        };
    }

    async function fetchOrderDelivery({
        operator = 'tri',
        orderCode,
        orderCodeEncrypted = '',
        qrisDataUrl = null
    }) {
        const op = normalizeOperator(operator);

        if (op === 'im3') {
            if (!orderCode && !orderCodeEncrypted) {
                throw new Error('orderCode kosong.');
            }
            const statusCode = decodeOnceIfEncoded(
                orderCodeEncrypted || im3EncryptedCodeByPlain.get(orderCode) || orderCode
            ).trim();
            if (!statusCode) {
                throw new Error('orderCode kosong.');
            }
            const safeStatusPath = /[/?#\s]/.test(statusCode)
                ? encodeURIComponent(statusCode)
                : statusCode;

            const res = await requestIm3Json(`/order/esim/status/${safeStatusPath}`, {
                headers: { Referer: 'https://im3shop.ioh.co.id/esim/order/prepaid/success' }
            });
            const rawEsimStatus =
                res?.status === null || res?.status === undefined ? null : Number(res.status);
            const esimStatus =
                rawEsimStatus !== null && Number.isFinite(rawEsimStatus) ? rawEsimStatus : null;

            if (esimStatus === 1) {
                throw new ApiError(
                    res?.msg || 'eSIM sedang diproses oleh server IM3; belum siap.',
                    409,
                    res
                );
            }

            const installationDataUrl = ensurePngDataUrl(res?.qrCode);
            const { lpa, activationCode } = extractLpaAndActivationCode(res?.activation_code);

            if (esimStatus === 3 && !installationDataUrl && !lpa && !activationCode) {
                throw new ApiError(res?.msg || 'Proses eSIM IM3 gagal di server.', 409, res);
            }

            if (qrisDataUrl && installationDataUrl && installationDataUrl === qrisDataUrl) {
                throw new ApiError('QR instalasi sama dengan QR pembayaran; belum siap.', 409, res);
            }

            if (!installationDataUrl && !lpa && !activationCode) {
                throw new ApiError(res?.msg || 'QR dan kode aktivasi eSIM belum siap.', 409, res);
            }

            return {
                esimStatus,
                installationDataUrl,
                lpa,
                activationCode,
                message: res?.msg || ''
            };
        }

        if (!orderCode) throw new Error('orderCode kosong.');

        const res = await requestJson(`/order/esim/status/${encodeURIComponent(orderCode)}`);
        const data = res?.data || {};
        const rawEsimStatus =
            data.status === null || data.status === undefined ? null : Number(data.status);
        const esimStatus =
            rawEsimStatus !== null && Number.isFinite(rawEsimStatus) ? rawEsimStatus : null;

        if (esimStatus === 1) {
            throw new ApiError(
                data.msg || 'eSIM sedang diproses oleh server Tri; belum siap.',
                409,
                res
            );
        }

        let installationDataUrl = ensurePngDataUrl(data.qrCode);
        const { lpa, activationCode } = extractLpaAndActivationCode(data.activation_code);

        if (!installationDataUrl) {
            try {
                installationDataUrl = await requestImageDataUrl(
                    `/order/esim/qr/${encodeURIComponent(orderCode)}`
                );
            } catch {
                installationDataUrl = '';
            }
        }

        if (qrisDataUrl && installationDataUrl && installationDataUrl === qrisDataUrl) {
            throw new ApiError('QR instalasi sama dengan QR pembayaran; belum siap.', 409, res);
        }

        if (!installationDataUrl && !lpa && !activationCode) {
            throw new ApiError(data.msg || 'QR dan kode aktivasi eSIM belum siap.', 409, res);
        }

        return {
            ...(isOrderPaid(esimStatus) ? { status: esimStatus } : {}),
            esimStatus,
            installationDataUrl,
            lpa,
            activationCode,
            message: data.msg || ''
        };
    }

    return {
        fetchQuote,
        createOrder,
        checkOrderStatus,
        fetchOrderDelivery,
        requestEmailOtp,
        validateEmailOtp
    };
}
