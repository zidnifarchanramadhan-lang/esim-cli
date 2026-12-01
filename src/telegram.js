import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
    DEFAULT_AUTO_WORKERS,
    normalizeTargetCount,
    normalizeWorkerCount,
    runAutoOrderTarget
} from './autoOrder.js';
import { loadConfig } from './config.js';
import {
    createEsimClient,
    decodeDataUrl,
    formatOrderStatusLabel,
    formatOrderSummary,
    isOrderPaid,
    normalizeOperator,
    normalizeTerms,
    verifyEmailOtpWithZayMail
} from './esimClient.js';
import {
    clearAllOutputData,
    formatSimpleResultLine,
    getStoragePaths,
    loadOrders,
    purgeOrderRecord,
    upsertOrderRecord
} from './storage.js';
import { createTelegramApi } from './telegramApi.js';
import { createZayMailClient } from './zaymail.js';

export { formatOrderSummary };

const MAX_CHAT_SESSIONS = 200;
const NON_RETRYABLE_API_CODES = new Set([422, 40075, 40076, 40077, 40088, 40111, 40113, 400115, 400116, 400117]);
const OTP_RESET_API_CODES = new Set([422, 40075, 40076, 40077]);

function clearOtpSession(session) {
    session.otpEmailSession = '';
    session.otpEmailVerified = '';
    session.otpEmailOperator = '';
}

function shouldResetOtpSession(err) {
    return (
        OTP_RESET_API_CODES.has(Number(err?.apiCode)) ||
        Number(err?.status) === 422 ||
        /email_session/i.test(String(err?.message || ''))
    );
}

export function parseTelegramCommand(text) {
    const trimmed = String(text || '').trim();
    if (!trimmed.startsWith('/')) return null;

    const parts = trimmed.split(/\s+/);
    const rawCmd = parts[0].split('@')[0].slice(1).toLowerCase();
    const args = parts.slice(1);

    if (rawCmd === 'start' || rawCmd === 'help' || rawCmd === 'menu') {
        return { cmd: 'help' };
    }
    if (rawCmd === 'id') {
        return { cmd: 'id' };
    }
    if (rawCmd === 'stop') {
        return { cmd: 'stop' };
    }
    if (rawCmd === 'flush' || rawCmd === 'kirim') {
        return { cmd: 'flush' };
    }
    if (rawCmd === 'list') {
        return { cmd: 'list' };
    }
    if (rawCmd === 'inbox') {
        return { cmd: 'inbox', query: args.join(' ').trim() };
    }
    if (rawCmd === 'tri' || rawCmd === 'im3') {
        return {
            cmd: 'quote',
            operator: rawCmd,
            terms: normalizeTerms(args[0] || '')
        };
    }
    if (rawCmd === 'target' || rawCmd === 'gas') {
        if (args.length === 0) {
            return {
                cmd: 'error',
                message: 'Format: /target [tri|im3] <jumlah 1-400> [worker 1-4] [digit]\nContoh: /target 20 atau /target im3 10 4 2026'
            };
        }
        try {
            let operator = 'tri';
            let idx = 0;
            if (!/^-?\d+$/.test(args[0])) {
                operator = normalizeOperator(args[0]);
                idx = 1;
            }
            if (args[idx] === undefined) {
                return {
                    cmd: 'error',
                    message: `Masukkan jumlah target (1-400), contoh: /target ${operator} 20`
                };
            }
            const target = normalizeTargetCount(args[idx]);
            const workers =
                args[idx + 1] !== undefined
                    ? normalizeWorkerCount(args[idx + 1])
                    : DEFAULT_AUTO_WORKERS;
            const terms = args[idx + 2] !== undefined ? normalizeTerms(args[idx + 2]) : '';
            return { cmd: 'target', operator, target, workers, terms };
        } catch (err) {
            return { cmd: 'error', message: err.message };
        }
    }
    if (rawCmd === 'beli' || rawCmd === 'auto') {
        if (!args[0]) {
            return { cmd: 'auto', operator: 'tri', terms: '' };
        }
        if (/^\d+$/.test(args[0])) {
            return { cmd: 'auto', operator: 'tri', terms: normalizeTerms(args[0]) };
        }
        try {
            const operator = normalizeOperator(args[0]);
            return {
                cmd: 'auto',
                operator,
                terms: normalizeTerms(args[1] || '')
            };
        } catch (err) {
            return { cmd: 'error', message: err.message };
        }
    }
    if (rawCmd === 'order') {
        if (!args[0]) {
            return { cmd: 'quote', operator: 'tri', terms: '' };
        }
        try {
            const operator = normalizeOperator(args[0]);
            return {
                cmd: 'quote',
                operator,
                terms: normalizeTerms(args[1] || '')
            };
        } catch (err) {
            return { cmd: 'error', message: err.message };
        }
    }
    return null;
}

export function isAuthorizedChat(allowedIds, chatId, userId) {
    if (!allowedIds || allowedIds.size === 0) return true;
    return allowedIds.has(String(chatId ?? '')) || allowedIds.has(String(userId ?? ''));
}

function buildQuoteKeyboard(numbers, operator, terms) {
    const rows = [];
    const shown = numbers.slice(0, 10);
    for (let i = 0; i < shown.length; i += 2) {
        const row = [{ text: shown[i].msisdn, callback_data: `pick:${i}` }];
        if (shown[i + 1]) {
            row.push({ text: shown[i + 1].msisdn, callback_data: `pick:${i + 1}` });
        }
        rows.push(row);
    }
    rows.push([
        { text: 'Refresh', callback_data: `rf:${operator}:${terms || ''}`.slice(0, 64) },
        { text: 'Acak 4 digit', callback_data: `r4:${operator}` }
    ]);
    return { inline_keyboard: rows };
}

function buildOrderActionsKeyboard(orderId) {
    const shortId = String(orderId || '').slice(0, 12);
    return {
        inline_keyboard: [
            [
                { text: 'Cek Status', callback_data: `st:${shortId}` },
                { text: 'Ambil QR', callback_data: `dl:${shortId}` }
            ],
            [{ text: 'Inbox', callback_data: `in:${shortId}` }]
        ]
    };
}

function buildMainMenuKeyboard() {
    return {
        inline_keyboard: [
            [
                { text: 'Target Tri', callback_data: 'menu:tgt:tri' },
                { text: 'Target IM3', callback_data: 'menu:tgt:im3' }
            ],
            [
                { text: 'Beli 1 Tri', callback_data: 'qa:tri' },
                { text: 'Beli 1 IM3', callback_data: 'qa:im3' }
            ],
            [
                { text: 'Pilih Tri', callback_data: 'qm:tri' },
                { text: 'Pilih IM3', callback_data: 'qm:im3' }
            ],
            [
                { text: 'Hasil', callback_data: 'act:list' },
                { text: 'Inbox', callback_data: 'act:inbox' },
                { text: 'Stop', callback_data: 'act:stop' }
            ],
            [{ text: 'Kirim & Hapus VPS', callback_data: 'act:flush' }]
        ]
    };
}

function buildTargetPresetKeyboard(operator) {
    const op = normalizeOperator(operator);
    const w = DEFAULT_AUTO_WORKERS;
    return {
        inline_keyboard: [
            [
                { text: '4', callback_data: `tg:${op}:4:${w}` },
                { text: '10', callback_data: `tg:${op}:10:${w}` },
                { text: '20', callback_data: `tg:${op}:20:${w}` },
                { text: '50', callback_data: `tg:${op}:50:${w}` }
            ],
            [
                { text: '100', callback_data: `tg:${op}:100:${w}` },
                { text: '200', callback_data: `tg:${op}:200:${w}` },
                { text: '400', callback_data: `tg:${op}:400:${w}` }
            ],
            [{ text: 'Custom target / digit', callback_data: `tgc:${op}` }],
            [{ text: 'Kembali', callback_data: 'menu:home' }]
        ]
    };
}

function buildRunningTargetKeyboard() {
    return {
        inline_keyboard: [[{ text: 'Stop', callback_data: 'act:stop' }]]
    };
}

function buildFinishedTargetKeyboard() {
    return {
        inline_keyboard: [[{ text: 'Menu', callback_data: 'menu:home' }]]
    };
}

function parseDirectInboxQuery(query) {
    const raw = String(query || '').trim();
    if (!raw) return null;

    if (raw.includes('|')) {
        const parts = raw.split('|').map((s) => s.trim()).filter(Boolean);
        if (parts.length >= 3 && parts[1].includes('@')) {
            return { email: parts[1], zaymailToken: parts[2] };
        }
        if (parts.length >= 2 && parts[0].includes('@')) {
            return { email: parts[0], zaymailToken: parts[1] };
        }
        return null;
    }

    const parts = raw.split(/\s+/).filter(Boolean);
    if (parts.length >= 2 && parts[0].includes('@')) {
        return { email: parts[0], zaymailToken: parts[1] };
    }
    return null;
}

function parsePendingTargetInput(operator, text) {
    const parts = String(text || '').trim().split(/\s+/).filter(Boolean);
    if (parts.length === 0) {
        throw new Error('Masukkan jumlah target (1-400), contoh: 25 atau 25 4 2026');
    }
    return {
        operator: normalizeOperator(operator),
        target: normalizeTargetCount(parts[0]),
        workers: parts[1] !== undefined ? normalizeWorkerCount(parts[1]) : DEFAULT_AUTO_WORKERS,
        terms: parts[2] !== undefined ? normalizeTerms(parts[2]) : ''
    };
}

export function createTelegramBot({
    config,
    esim,
    zaymail,
    fetchFn = fetch,
    watchIntervalMs = 10000,
    watchMaxAttempts = 60,
    targetPollIntervalMs = 5000,
    targetMaxWaitMs = 15 * 60 * 1000,
    deleteAfterSend = true
}) {
    const tgApi = createTelegramApi({
        botToken: config.telegramBotToken,
        fetchFn
    });
    const { call: tgCall, sendPhoto: tgSendPhoto, sendDocument: tgSendDocument } = tgApi;
    const chatSessions = new Map();
    const activeWatchers = new Map();
    const activeTargetRuns = new Map();

    function stopWatcher(orderId) {
        const watcher = activeWatchers.get(orderId);
        if (!watcher) return;
        watcher.cancelled = true;
        if (watcher.timer) clearTimeout(watcher.timer);
        activeWatchers.delete(orderId);
    }

    function getSession(chatId) {
        const key = String(chatId);
        let session = chatSessions.get(key);
        if (!session) {
            session = {
                operator: 'tri',
                terms: '',
                numbers: [],
                packageId: 0,
                packageName: '',
                methodId: '',
                zaymailAddress: '',
                zaymailToken: '',
                otpEmailSession: '',
                otpEmailVerified: '',
                otpEmailOperator: '',
                qrisByOrderId: new Map(),
                pendingTargetPrompt: null
            };
            chatSessions.set(key, session);
            if (chatSessions.size > MAX_CHAT_SESSIONS) {
                const oldest = chatSessions.keys().next().value;
                chatSessions.delete(oldest);
            }
        }
        return session;
    }

    function findSavedOrder(idOrPrefix) {
        const orders = loadOrders(config.outputDir);
        return orders.find(
            (o) =>
                o.id === idOrPrefix ||
                (idOrPrefix && o.id?.startsWith(idOrPrefix)) ||
                o.msisdn === idOrPrefix
        );
    }

    async function sendQuotePrompt(chatId, operator, terms) {
        const session = getSession(chatId);
        const quote = await esim.fetchQuote({ operator, terms });
        session.operator = quote.operator;
        session.terms = terms;
        session.numbers = quote.numbers;
        session.packageId = quote.packageId || 0;
        session.packageName = quote.packageName || '';
        session.methodId = quote.methodId || '';

        if (!quote.numbers.length) {
            await tgCall('sendMessage', {
                chat_id: chatId,
                text: `Tidak ada nomor ${operator.toUpperCase()} untuk filter "${terms || 'bebas'}".`,
                reply_markup: {
                    inline_keyboard: [[{ text: 'Acak 4 digit', callback_data: `r4:${operator}` }]]
                }
            });
            return;
        }

        await tgCall('sendMessage', {
            chat_id: chatId,
            text: `${quote.operator.toUpperCase()}${terms ? ` (${terms})` : ''} | Rp${quote.total} (${quote.method} ${quote.methodId})\nPilih nomor:`,
            reply_markup: buildQuoteKeyboard(quote.numbers, quote.operator, terms)
        });
    }

    function startPaymentWatcher(chatId, savedOrder, qrisDataUrl = null) {
        if (!savedOrder?.id || !savedOrder?.orderCode || activeWatchers.has(savedOrder.id)) {
            return;
        }

        const watcher = { cancelled: false, timer: null, attempts: 0 };
        activeWatchers.set(savedOrder.id, watcher);
        let current = savedOrder;

        const scheduleNext = () => {
            if (watcher.cancelled || watcher.attempts >= watchMaxAttempts) {
                stopWatcher(savedOrder.id);
                return;
            }
            watcher.timer = setTimeout(tick, watchIntervalMs);
            watcher.timer.unref?.();
        };

        const tick = async () => {
            if (watcher.cancelled) return;
            watcher.attempts += 1;

            try {
                const res = await esim.checkOrderStatus({
                    operator: current.operator,
                    orderCode: current.orderCode,
                    ...(current.orderCodeEncrypted
                        ? { orderCodeEncrypted: current.orderCodeEncrypted }
                        : {}),
                    email: current.email
                });
                if (watcher.cancelled) return;

                current = upsertOrderRecord(config.outputDir, {
                    ...current,
                    ...(res.orderCode ? { orderCode: res.orderCode } : {}),
                    lastStatus: res.status,
                    lastChecked: new Date().toISOString()
                });

                if (isOrderPaid(res.status)) {
                    const delivery = await esim.fetchOrderDelivery({
                        operator: current.operator,
                        orderCode: current.orderCode,
                        ...(current.orderCodeEncrypted
                            ? { orderCodeEncrypted: current.orderCodeEncrypted }
                            : {}),
                        email: current.email,
                        qrisDataUrl
                    });
                    if (watcher.cancelled) return;

                    const updated = upsertOrderRecord(config.outputDir, {
                        ...current,
                        installationDataUrl: delivery.installationDataUrl,
                        activationCode: delivery.activationCode || current.activationCode,
                        lpa: delivery.lpa || current.lpa,
                        lastStatus: isOrderPaid(delivery.status) ? delivery.status : current.lastStatus,
                        lastChecked: new Date().toISOString(),
                        paid: true
                    });
                    stopWatcher(savedOrder.id);

                    await deliverEsimAndMaybePurge(
                        chatId,
                        getSession(chatId),
                        updated,
                        delivery.installationDataUrl
                    );
                    return;
                }

                if (res.status !== 2 && res.status !== null && res.status !== undefined) {
                    stopWatcher(savedOrder.id);
                    await tgCall('sendMessage', {
                        chat_id: chatId,
                        text: `Status ${current.msisdn}: ${res.label || formatOrderStatusLabel(res.status)}. Pemantauan otomatis dihentikan.`
                    }).catch(() => {});
                    if (deleteAfterSend) {
                        purgeOrderRecord(config.outputDir, current);
                        getSession(chatId).qrisByOrderId.delete(current.id);
                    }
                    return;
                }
            } catch {
                // Keep polling on transient errors until watchMaxAttempts
            }

            scheduleNext();
        };

        scheduleNext();
    }

    async function sendCreatedOrder(chatId, session, order) {
        const saved = upsertOrderRecord(config.outputDir, {
            ...order,
            zaymailToken: session.zaymailToken
        });
        if (order.qrisDataUrl) {
            session.qrisByOrderId.set(order.id, order.qrisDataUrl);
        }
        // Clear ZayMail cache so the next distinct order gets its own fresh address.
        session.zaymailAddress = '';
        session.zaymailToken = '';
        clearOtpSession(session);

        const caption = [`QRIS Rp${saved.amount ?? 1}`, formatOrderSummary(saved)].join('\n');
        const keyboard = buildOrderActionsKeyboard(saved.id);
        const qris = decodeDataUrl(order.qrisDataUrl);
        if (qris) {
            await tgSendPhoto(chatId, qris.buffer, `qris-${saved.msisdn}.${qris.ext}`, caption, keyboard);
        } else {
            await tgCall('sendMessage', {
                chat_id: chatId,
                text: caption,
                reply_markup: keyboard
            });
        }

        startPaymentWatcher(chatId, saved, order.qrisDataUrl);
    }

    async function ensureEmailOtpSession(session, operator) {
        const op = normalizeOperator(operator);
        if (
            (op !== 'tri' && op !== 'im3') ||
            typeof esim.requestEmailOtp !== 'function' ||
            typeof esim.validateEmailOtp !== 'function' ||
            !session.zaymailToken
        ) {
            return '';
        }
        if (
            session.otpEmailSession &&
            session.otpEmailVerified === session.zaymailAddress &&
            session.otpEmailOperator === op
        ) {
            return session.otpEmailSession;
        }
        try {
            const { otpSession } = await verifyEmailOtpWithZayMail({
                esim,
                zaymail,
                operator: op,
                email: session.zaymailAddress,
                zaymailToken: session.zaymailToken
            });
            session.otpEmailSession = otpSession;
            session.otpEmailVerified = session.zaymailAddress;
            session.otpEmailOperator = op;
            return otpSession;
        } catch (err) {
            const apiCode = Number(err?.apiCode);
            if (apiCode === 40076 || apiCode === 40113) {
                session.zaymailAddress = '';
                session.zaymailToken = '';
            }
            clearOtpSession(session);
            throw err;
        }
    }

    async function handleAutoOrder(chatId, operator, terms) {
        const session = getSession(chatId);
        if (!session.zaymailAddress || !session.zaymailToken) {
            const mailbox = await zaymail.createAddress();
            session.zaymailAddress = mailbox.address;
            session.zaymailToken = mailbox.token;
        }

        const quote = await esim.fetchQuote({ operator, terms });
        session.operator = quote.operator;
        session.terms = terms;
        session.numbers = quote.numbers;
        session.packageId = quote.packageId || 0;
        session.packageName = quote.packageName || '';
        session.methodId = quote.methodId || '';

        if (!quote.numbers.length) {
            await tgCall('sendMessage', {
                chat_id: chatId,
                text: `Tidak ada nomor ${operator.toUpperCase()} untuk filter "${terms || 'bebas'}".`,
                reply_markup: {
                    inline_keyboard: [[{ text: 'Acak 4 digit', callback_data: `r4:${operator}` }]]
                }
            });
            return;
        }

        let otpEmailSession = '';
        try {
            otpEmailSession = await ensureEmailOtpSession(session, quote.operator);
        } catch (otpErr) {
            await tgCall('sendMessage', {
                chat_id: chatId,
                text: `Gagal verifikasi OTP email ${quote.operator.toUpperCase()}: ${otpErr.message}`
            });
            return;
        }

        const buildAutoOrderReq = (candidate, activeQuote, orderTerms) => ({
            operator: activeQuote.operator,
            numberId: candidate.id,
            msisdn: candidate.msisdn,
            email: session.zaymailAddress,
            terms: orderTerms,
            ...(otpEmailSession ? { otpEmailSession } : {}),
            ...(activeQuote.packageId ? { packageId: activeQuote.packageId } : {}),
            ...(activeQuote.packageName ? { packageName: activeQuote.packageName } : {}),
            ...(activeQuote.methodId ? { methodId: activeQuote.methodId } : {})
        });

        const first = quote.numbers[0];
        let createdOrder = null;
        try {
            createdOrder = await esim.createOrder(buildAutoOrderReq(first, quote, terms));
        } catch (firstErr) {
            if (shouldResetOtpSession(firstErr)) {
                clearOtpSession(session);
            }
            const isNonRetryable =
                NON_RETRYABLE_API_CODES.has(Number(firstErr?.apiCode)) ||
                Number(firstErr?.status) === 422;
            // Try at most 1 fallback candidate if the first number fails (no infinite retry loop).
            let fallbackCandidate = isNonRetryable ? null : quote.numbers[1] || null;
            let fallbackQuote = quote;
            let fallbackTerms = terms;
            if (!isNonRetryable && !fallbackCandidate && !terms) {
                const rand4 = String(Math.floor(1000 + Math.random() * 9000));
                const randQuote = await esim.fetchQuote({ operator: quote.operator, terms: rand4 }).catch(() => null);
                if (randQuote?.numbers?.length) {
                    fallbackCandidate = randQuote.numbers[0];
                    fallbackQuote = randQuote;
                    fallbackTerms = rand4;
                    session.terms = rand4;
                    session.numbers = randQuote.numbers;
                    session.packageId = randQuote.packageId || 0;
                    session.packageName = randQuote.packageName || '';
                    session.methodId = randQuote.methodId || '';
                }
            }

            if (!fallbackCandidate) {
                await tgCall('sendMessage', {
                    chat_id: chatId,
                    text: `Gagal membuat pesanan (${first.msisdn}): ${firstErr.message}`,
                    reply_markup: {
                        inline_keyboard: [
                            [
                                { text: 'Refresh', callback_data: `rf:${quote.operator}:${terms || ''}`.slice(0, 64) },
                                { text: 'Acak 4 digit', callback_data: `r4:${quote.operator}` }
                            ]
                        ]
                    }
                });
                return;
            }

            try {
                createdOrder = await esim.createOrder(
                    buildAutoOrderReq(fallbackCandidate, fallbackQuote, fallbackTerms)
                );
            } catch (secondErr) {
                if (shouldResetOtpSession(secondErr)) {
                    clearOtpSession(session);
                }
                await tgCall('sendMessage', {
                    chat_id: chatId,
                    text: `Gagal membuat pesanan (${fallbackCandidate.msisdn}): ${secondErr.message}`,
                    reply_markup: {
                        inline_keyboard: [
                            [
                                { text: 'Refresh', callback_data: `rf:${quote.operator}:${terms || ''}`.slice(0, 64) },
                                { text: 'Acak 4 digit', callback_data: `r4:${quote.operator}` }
                            ]
                        ]
                    }
                });
                return;
            }
        }

        await sendCreatedOrder(chatId, session, createdOrder);
    }

    async function sendOrderInbox(chatId, order) {
        if (!order?.zaymailToken) {
            await tgCall('sendMessage', {
                chat_id: chatId,
                text: 'Pesanan ini tidak menyimpan token ZayMail.'
            });
            return;
        }
        const messages = await zaymail.getMessages(order.email, order.zaymailToken);
        if (!messages.length) {
            await tgCall('sendMessage', {
                chat_id: chatId,
                text: `Inbox ${order.email} kosong.`
            });
            return;
        }
        const latest = messages[0];
        let body = latest.snippet || '';
        if (latest.id) {
            const detail = await zaymail.getMessageDetail(latest.id, order.email, order.zaymailToken);
            body =
                detail?.text ||
                detail?.body_text ||
                (detail?.html || detail?.body_html
                    ? String(detail.html || detail.body_html)
                          .replace(/<style[\s\S]*?<\/style>/gi, ' ')
                          .replace(/<[^>]+>/g, ' ')
                          .replace(/\s+/g, ' ')
                    : '') ||
                body;
        }
        await tgCall('sendMessage', {
            chat_id: chatId,
            text: [
                `Inbox ${order.email} (${messages.length})`,
                `Dari: ${latest.from || latest.from_email || latest.from_name || '-'}`,
                `Subjek: ${latest.subject || '(tanpa subjek)'}`,
                '',
                String(body || '-').slice(0, 1500)
            ].join('\n')
        });
    }

    async function deliverEsimAndMaybePurge(chatId, session, updatedOrder, installationDataUrl) {
        const resultLine = formatSimpleResultLine(updatedOrder);
        const caption = ['Lunas', formatOrderSummary(updatedOrder)].join('\n');
        const qr = decodeDataUrl(installationDataUrl);
        if (qr) {
            await tgSendPhoto(chatId, qr.buffer, `esim-${updatedOrder.msisdn}.${qr.ext}`, caption);
        } else {
            await tgCall('sendMessage', { chat_id: chatId, text: caption });
        }
        await tgSendDocument(
            chatId,
            Buffer.from(`${resultLine}\n`, 'utf8'),
            `${updatedOrder.msisdn}.txt`,
            resultLine
        );
        if (deleteAfterSend) {
            purgeOrderRecord(config.outputDir, updatedOrder);
            session?.qrisByOrderId?.delete(updatedOrder.id);
        }
    }

    async function flushStoredOutputs(chatId) {
        const { nomorEmailTxt } = getStoragePaths(config.outputDir);
        const completedLines = existsSync(nomorEmailTxt)
            ? readFileSync(nomorEmailTxt, 'utf8').trim()
            : '';

        if (completedLines) {
            const totalLines = completedLines.split('\n').filter(Boolean).length;
            await tgSendDocument(
                chatId,
                Buffer.from(`${completedLines}\n`, 'utf8'),
                'hasil-esim-vps.txt',
                `${totalLines} hasil eSIM dari VPS.`,
                buildFinishedTargetKeyboard()
            );
            const removed = clearAllOutputData(config.outputDir);
            for (const s of chatSessions.values()) {
                s.qrisByOrderId.clear();
            }
            await tgCall('sendMessage', {
                chat_id: chatId,
                text: `Data VPS dihapus (${removed} file).`
            });
            return;
        }

        const removed = clearAllOutputData(config.outputDir);
        for (const s of chatSessions.values()) {
            s.qrisByOrderId.clear();
        }
        await tgCall('sendMessage', {
            chat_id: chatId,
            text: removed > 0 ? `Sisa file VPS dihapus (${removed} file).` : 'VPS kosong.',
            reply_markup: buildMainMenuKeyboard()
        });
    }

    async function sendMainMenu(chatId) {
        await tgCall('sendMessage', {
            chat_id: chatId,
            text: [
                'eSIM IOH (Tri / IM3)',
                '',
                '/target [tri|im3] <jumlah> [worker] [digit]',
                '/beli [tri|im3] [digit]',
                '/tri [digit] | /im3 [digit]',
                '/inbox [nomor | email token]',
                '/flush | /stop | /id'
            ].join('\n'),
            reply_markup: buildMainMenuKeyboard()
        });
    }

    async function sendTargetMenu(chatId, operator) {
        const op = normalizeOperator(operator);
        await tgCall('sendMessage', {
            chat_id: chatId,
            text: `Target ${op.toUpperCase()} (${DEFAULT_AUTO_WORKERS} worker):`,
            reply_markup: buildTargetPresetKeyboard(op)
        });
    }

    async function sendCompletedList(chatId) {
        const { nomorEmailTxt } = getStoragePaths(config.outputDir);
        if (!existsSync(nomorEmailTxt)) {
            await tgCall('sendMessage', { chat_id: chatId, text: 'Tidak ada data tersimpan di VPS.' });
            return;
        }
        const content = readFileSync(nomorEmailTxt, 'utf8').trim();
        if (!content) {
            await tgCall('sendMessage', { chat_id: chatId, text: 'Tidak ada data tersimpan di VPS.' });
            return;
        }
        await tgCall('sendMessage', {
            chat_id: chatId,
            text: content.slice(-3800)
        });
    }

    async function sendLatestOrMatchingInbox(chatId, query = '') {
        const direct = parseDirectInboxQuery(query);
        if (direct) {
            await sendOrderInbox(chatId, direct);
            return;
        }
        const orders = loadOrders(config.outputDir);
        const target = query ? findSavedOrder(query) : orders.find((o) => Boolean(o.zaymailToken));
        if (!target) {
            await tgCall('sendMessage', {
                chat_id: chatId,
                text: 'Data inbox tidak ada di VPS. Kirim /inbox <email> <token> untuk cek langsung.'
            });
            return;
        }
        await sendOrderInbox(chatId, target);
    }

    async function stopTargetRun(chatId) {
        const runKey = String(chatId);
        const active = activeTargetRuns.get(runKey);
        if (!active) {
            await tgCall('sendMessage', {
                chat_id: chatId,
                text: 'Tidak ada proses /target aktif.'
            });
            return;
        }
        active.controller.abort();
        await tgCall('sendMessage', {
            chat_id: chatId,
            text: 'Menghentikan proses /target...'
        });
    }

    async function startTargetRun(chatId, { operator, target, workers, terms = '' }) {
        const runKey = String(chatId);
        if (activeTargetRuns.has(runKey)) {
            await tgCall('sendMessage', {
                chat_id: chatId,
                text: 'Auto order /target masih berjalan. Tekan Stop untuk membatalkan.',
                reply_markup: buildRunningTargetKeyboard()
            });
            return;
        }

        const controller = new AbortController();
        const effectiveWorkers = Math.min(workers, target);
        await tgCall('sendMessage', {
            chat_id: chatId,
            text: `Auto order ${operator.toUpperCase()}: ${target} target, ${effectiveWorkers} worker${terms ? `, filter ${terms}` : ''}.`,
            reply_markup: buildRunningTargetKeyboard()
        });

        const promise = runAutoOrderTarget({
            esim,
            zaymail,
            outputDir: config.outputDir,
            telegramApi: tgApi,
            telegramChatId: runKey,
            operator,
            terms,
            target,
            workers,
            pollIntervalMs: targetPollIntervalMs,
            maxWaitMs: targetMaxWaitMs,
            deleteAfterSend,
            signal: controller.signal,
            log: () => {}
        })
            .then(async (res) => {
                const statusText = `Selesai: ${res.completedCount}/${res.targetCount} (${res.stopReason})`;
                if (res.completed.length > 1) {
                    const summaryContent = `${res.completed.map(formatSimpleResultLine).join('\n')}\n`;
                    try {
                        await tgSendDocument(
                            chatId,
                            Buffer.from(summaryContent, 'utf8'),
                            `hasil-${res.operator}-${res.completedCount}.txt`,
                            statusText,
                            buildFinishedTargetKeyboard()
                        );
                    } catch {
                        await tgCall('sendMessage', {
                            chat_id: chatId,
                            text: `${statusText}\n\n${summaryContent.slice(0, 3200)}`,
                            reply_markup: buildFinishedTargetKeyboard()
                        }).catch(() => {});
                    }
                } else {
                    await tgCall('sendMessage', {
                        chat_id: chatId,
                        text: statusText,
                        reply_markup: buildFinishedTargetKeyboard()
                    }).catch(() => {});
                }
                return res;
            })
            .catch(async (err) => {
                await tgCall('sendMessage', {
                    chat_id: chatId,
                    text: `Auto Order error: ${err.message}`,
                    reply_markup: buildFinishedTargetKeyboard()
                }).catch(() => {});
            })
            .finally(() => {
                activeTargetRuns.delete(runKey);
            });

        activeTargetRuns.set(runKey, { controller, promise });
    }

    async function handleMessage(msg) {
        const chatId = msg.chat?.id;
        const userId = msg.from?.id;
        if (!chatId || !isAuthorizedChat(config.telegramAllowedIds, chatId, userId)) return;

        const session = getSession(chatId);
        const text = String(msg.text || '').trim();
        const parsed = parseTelegramCommand(text);

        if (!parsed) {
            if (session.pendingTargetPrompt && text && !text.startsWith('/')) {
                try {
                    const customInput = parsePendingTargetInput(session.pendingTargetPrompt.operator, text);
                    session.pendingTargetPrompt = null;
                    await startTargetRun(chatId, customInput);
                } catch (err) {
                    await tgCall('sendMessage', {
                        chat_id: chatId,
                        text: `${err.message}\nContoh: 25 atau 25 4 2026 (atau kirim /menu untuk batal).`
                    });
                }
            }
            return;
        }

        session.pendingTargetPrompt = null;

        if (parsed.cmd === 'error') {
            await tgCall('sendMessage', { chat_id: chatId, text: parsed.message });
            return;
        }

        if (parsed.cmd === 'help') {
            await sendMainMenu(chatId);
            return;
        }

        if (parsed.cmd === 'id') {
            await tgCall('sendMessage', {
                chat_id: chatId,
                text: `Chat ID: ${chatId}\nUser ID: ${userId ?? '-'}`
            });
            return;
        }

        if (parsed.cmd === 'stop') {
            await stopTargetRun(chatId);
            return;
        }

        if (parsed.cmd === 'flush') {
            await flushStoredOutputs(chatId);
            return;
        }

        if (parsed.cmd === 'target') {
            await startTargetRun(chatId, parsed);
            return;
        }

        if (parsed.cmd === 'auto') {
            await handleAutoOrder(chatId, parsed.operator, parsed.terms);
            return;
        }

        if (parsed.cmd === 'quote') {
            await sendQuotePrompt(chatId, parsed.operator, parsed.terms);
            return;
        }

        if (parsed.cmd === 'list') {
            await sendCompletedList(chatId);
            return;
        }

        if (parsed.cmd === 'inbox') {
            await sendLatestOrMatchingInbox(chatId, parsed.query);
        }
    }

    async function handleCallback(cb) {
        const chatId = cb.message?.chat?.id;
        const userId = cb.from?.id;
        if (!chatId || !isAuthorizedChat(config.telegramAllowedIds, chatId, userId)) {
            await tgCall('answerCallbackQuery', { callback_query_id: cb.id }).catch(() => {});
            return;
        }

        const data = String(cb.data || '');
        const session = getSession(chatId);
        session.pendingTargetPrompt = null;

        try {
            await tgCall('answerCallbackQuery', { callback_query_id: cb.id });

            if (data === 'menu:home') {
                await sendMainMenu(chatId);
                return;
            }

            if (data.startsWith('menu:tgt:')) {
                const op = data.slice('menu:tgt:'.length);
                await sendTargetMenu(chatId, op);
                return;
            }

            if (data.startsWith('tg:')) {
                const [, op, targetStr, workersStr] = data.split(':');
                await startTargetRun(chatId, {
                    operator: normalizeOperator(op || 'tri'),
                    target: normalizeTargetCount(targetStr),
                    workers: normalizeWorkerCount(workersStr || DEFAULT_AUTO_WORKERS),
                    terms: ''
                });
                return;
            }

            if (data.startsWith('tgc:')) {
                const op = normalizeOperator(data.slice('tgc:'.length));
                session.pendingTargetPrompt = { operator: op };
                await tgCall('sendMessage', {
                    chat_id: chatId,
                    text: `Format ${op.toUpperCase()}: <jumlah 1-400> [worker 1-4] [digit]\nContoh: 25 atau 25 4 2026`
                });
                return;
            }

            if (data.startsWith('qa:')) {
                const op = normalizeOperator(data.slice('qa:'.length));
                await handleAutoOrder(chatId, op, '');
                return;
            }

            if (data.startsWith('qm:')) {
                const op = normalizeOperator(data.slice('qm:'.length));
                await sendQuotePrompt(chatId, op, '');
                return;
            }

            if (data === 'act:list') {
                await sendCompletedList(chatId);
                return;
            }

            if (data === 'act:inbox') {
                await sendLatestOrMatchingInbox(chatId, '');
                return;
            }

            if (data === 'act:stop') {
                await stopTargetRun(chatId);
                return;
            }

            if (data === 'act:flush') {
                await flushStoredOutputs(chatId);
                return;
            }

            if (data.startsWith('rf:')) {
                const [, op, terms = ''] = data.split(':');
                await sendQuotePrompt(chatId, op || 'tri', terms);
                return;
            }

            if (data.startsWith('r4:')) {
                const [, op] = data.split(':');
                const rand4 = String(Math.floor(1000 + Math.random() * 9000));
                await sendQuotePrompt(chatId, op || 'tri', rand4);
                return;
            }

            if (data.startsWith('pick:')) {
                const idx = Number(data.slice('pick:'.length));
                const chosen = session.numbers[idx];
                if (!chosen) {
                    await tgCall('sendMessage', {
                        chat_id: chatId,
                        text: 'Daftar nomor sudah kedaluwarsa. Jalankan /tri atau /im3 lagi.'
                    });
                    return;
                }

                if (!session.zaymailAddress || !session.zaymailToken) {
                    const mailbox = await zaymail.createAddress();
                    session.zaymailAddress = mailbox.address;
                    session.zaymailToken = mailbox.token;
                }

                const otpEmailSession = await ensureEmailOtpSession(session, session.operator);

                try {
                    const order = await esim.createOrder({
                        operator: session.operator,
                        numberId: chosen.id,
                        msisdn: chosen.msisdn,
                        email: session.zaymailAddress,
                        terms: session.terms,
                        ...(otpEmailSession ? { otpEmailSession } : {}),
                        ...(session.packageId ? { packageId: session.packageId } : {}),
                        ...(session.packageName ? { packageName: session.packageName } : {}),
                        ...(session.methodId ? { methodId: session.methodId } : {})
                    });
                    await sendCreatedOrder(chatId, session, order);
                } catch (err) {
                    if (shouldResetOtpSession(err)) {
                        clearOtpSession(session);
                    }
                    await tgCall('sendMessage', {
                        chat_id: chatId,
                        text: `Gagal membuat pesanan (${chosen.msisdn}): ${err.message}`,
                        reply_markup: {
                            inline_keyboard: [
                                [
                                    {
                                        text: 'Cari lain',
                                        callback_data: `rf:${session.operator}:${session.terms || ''}`.slice(0, 64)
                                    },
                                    { text: 'Acak 4 digit', callback_data: `r4:${session.operator}` }
                                ]
                            ]
                        }
                    });
                }
                return;
            }

            if (data.startsWith('st:')) {
                const order = findSavedOrder(data.slice(3));
                if (!order) {
                    await tgCall('sendMessage', {
                        chat_id: chatId,
                        text: 'Data tidak ada di VPS (sudah selesai/dihapus).'
                    });
                    return;
                }
                const res = await esim.checkOrderStatus({
                    operator: order.operator,
                    orderCode: order.orderCode,
                    ...(order.orderCodeEncrypted
                        ? { orderCodeEncrypted: order.orderCodeEncrypted }
                        : {}),
                    email: order.email
                });
                const updated = upsertOrderRecord(config.outputDir, {
                    ...order,
                    ...(res.orderCode ? { orderCode: res.orderCode } : {}),
                    lastStatus: res.status,
                    lastChecked: new Date().toISOString()
                });
                await tgCall('sendMessage', {
                    chat_id: chatId,
                    text: `Status ${updated.msisdn}: ${res.label || formatOrderStatusLabel(res.status)}`,
                    reply_markup: buildOrderActionsKeyboard(updated.id)
                });
                return;
            }

            if (data.startsWith('dl:')) {
                const order = findSavedOrder(data.slice(3));
                if (!order) {
                    await tgCall('sendMessage', {
                        chat_id: chatId,
                        text: 'Data tidak ada di VPS (sudah selesai/dihapus).'
                    });
                    return;
                }
                const res = await esim.fetchOrderDelivery({
                    operator: order.operator,
                    orderCode: order.orderCode,
                    ...(order.orderCodeEncrypted
                        ? { orderCodeEncrypted: order.orderCodeEncrypted }
                        : {}),
                    email: order.email,
                    qrisDataUrl: session.qrisByOrderId.get(order.id) || null
                });
                stopWatcher(order.id);
                const updated = upsertOrderRecord(config.outputDir, {
                    ...order,
                    installationDataUrl: res.installationDataUrl,
                    activationCode: res.activationCode || order.activationCode,
                    lpa: res.lpa || order.lpa,
                    lastStatus: isOrderPaid(res.status) ? res.status : order.lastStatus,
                    lastChecked: new Date().toISOString(),
                    paid: true
                });
                await deliverEsimAndMaybePurge(chatId, session, updated, res.installationDataUrl);
                return;
            }

            if (data.startsWith('in:')) {
                const order = findSavedOrder(data.slice(3));
                if (!order) {
                    await tgCall('sendMessage', {
                        chat_id: chatId,
                        text: 'Data tidak ada di VPS (sudah selesai/dihapus). Kirim /inbox <email> <token>.'
                    });
                    return;
                }
                await sendOrderInbox(chatId, order);
            }
        } catch (err) {
            await tgCall('sendMessage', {
                chat_id: chatId,
                text: `Error: ${err.message}`
            }).catch(() => {});
        }
    }

    let running = false;

    async function startPolling() {
        running = true;
        let offset = 0;
        await tgCall('setMyCommands', {
            commands: [
                { command: 'menu', description: 'Menu tombol utama' },
                { command: 'target', description: 'Auto order paralel (contoh: /target 20)' },
                { command: 'stop', description: 'Stop proses /target' },
                { command: 'flush', description: 'Kirim hasil tersimpan & hapus VPS' },
                { command: 'beli', description: 'Beli 1 nomor' },
                { command: 'list', description: 'Cek data tersimpan' },
                { command: 'inbox', description: 'Cek inbox ZayMail' },
                { command: 'id', description: 'Cek Chat ID' }
            ]
        }).catch(() => {});
        console.log('Bot Telegram eSIM IOH berjalan...');
        while (running) {
            try {
                const updates = await tgCall('getUpdates', {
                    offset,
                    timeout: 30,
                    allowed_updates: ['message', 'callback_query']
                });
                for (const upd of updates) {
                    offset = upd.update_id + 1;
                    if (upd.message) await handleMessage(upd.message);
                    else if (upd.callback_query) await handleCallback(upd.callback_query);
                }
            } catch (err) {
                if (!running) break;
                console.error('Polling error:', err.message);
                await new Promise((r) => setTimeout(r, 3000));
            }
        }
    }

    function stopPolling() {
        running = false;
        for (const orderId of [...activeWatchers.keys()]) {
            stopWatcher(orderId);
        }
        for (const run of activeTargetRuns.values()) {
            run.controller.abort();
        }
    }

    return { startPolling, stopPolling, handleMessage, handleCallback, activeWatchers, activeTargetRuns };
}

const selfPath = fileURLToPath(import.meta.url);
const isMain =
    (process.argv[1] && selfPath === resolve(process.argv[1])) ||
    (process.env.pm_exec_path && selfPath === resolve(process.env.pm_exec_path));
if (isMain) {
    const config = loadConfig();
    const esim = createEsimClient({
        baseUrl: config.esimBaseUrl,
        im3BaseUrl: config.im3BaseUrl,
        packageId: config.triPackageId,
        maxPrice: config.triMaxPrice,
        im3PackageId: config.im3PackageId,
        im3MaxPrice: config.im3MaxPrice,
        defaultContactName: config.esimContactName,
        defaultContactPhone: config.esimContactPhone
    });
    const zaymail = createZayMailClient({
        baseUrl: config.zaymailBaseUrl,
        defaultDomain: config.zaymailDomain
    });
    const bot = createTelegramBot({ config, esim, zaymail });
    process.once('SIGINT', () => bot.stopPolling());
    process.once('SIGTERM', () => bot.stopPolling());
    bot.startPolling().catch((err) => {
        console.error('Bot Telegram berhenti:', err?.message || err);
        process.exit(1);
    });
}
