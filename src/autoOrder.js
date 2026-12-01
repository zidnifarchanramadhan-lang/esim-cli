import {
    decodeDataUrl,
    formatOrderStatusLabel,
    formatOrderSummary,
    isOrderPaid,
    normalizeOperator,
    normalizeTerms,
    verifyEmailOtpWithZayMail
} from './esimClient.js';
import { formatSimpleResultLine, purgeOrderRecord, upsertOrderRecord } from './storage.js';

export const MAX_AUTO_TARGET = 400;
export const MAX_AUTO_WORKERS = 4;
export const DEFAULT_AUTO_WORKERS = 4;

const NON_RETRYABLE_API_CODES = new Set([422, 40075, 40076, 40077, 40088, 40111, 40113, 400115, 400116, 400117]);

function createAbortError() {
    const err = new Error('Proses dibatalkan.');
    err.name = 'AbortError';
    return err;
}

function isAbortError(err) {
    return err?.name === 'AbortError';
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
 * Clamp and validate target order count to 1..MAX_AUTO_TARGET.
 */
export function normalizeTargetCount(raw) {
    const num = Number(raw);
    if (!Number.isInteger(num) || num < 1) {
        throw new Error(`Target harus angka bulat minimal 1 (maksimal ${MAX_AUTO_TARGET}).`);
    }
    return Math.min(MAX_AUTO_TARGET, num);
}

/**
 * Clamp and validate concurrent worker count to 1..MAX_AUTO_WORKERS.
 */
export function normalizeWorkerCount(raw) {
    const num = Number(raw);
    if (!Number.isInteger(num) || num < 1) {
        throw new Error(`Worker harus angka bulat minimal 1 (maksimal ${MAX_AUTO_WORKERS}).`);
    }
    return Math.min(MAX_AUTO_WORKERS, num);
}

function readFlagValue(argv, index, inlineValue) {
    if (inlineValue !== undefined) return { value: inlineValue, nextIndex: index };
    if (index + 1 >= argv.length) {
        throw new Error(`Opsi ${argv[index]} membutuhkan nilai.`);
    }
    return { value: argv[index + 1], nextIndex: index + 1 };
}

/**
 * Parse CLI arguments for direct auto-order execution (`--auto`).
 */
export function parseCliArgs(argv = []) {
    const result = {
        auto: false,
        operator: 'tri',
        target: 1,
        workers: DEFAULT_AUTO_WORKERS,
        terms: '',
        help: false
    };

    for (let i = 0; i < argv.length; i++) {
        const arg = String(argv[i] || '');
        if (!arg) continue;

        const eqIdx = arg.indexOf('=');
        const flag = eqIdx >= 0 ? arg.slice(0, eqIdx) : arg;
        const inlineValue = eqIdx >= 0 ? arg.slice(eqIdx + 1) : undefined;

        if (flag === '--auto' || flag === '-a') {
            result.auto = true;
        } else if (flag === '--help' || flag === '-h') {
            result.help = true;
        } else if (flag === '--operator' || flag === '-o') {
            const { value, nextIndex } = readFlagValue(argv, i, inlineValue);
            result.operator = normalizeOperator(value);
            i = nextIndex;
        } else if (flag === '--target' || flag === '-t') {
            const { value, nextIndex } = readFlagValue(argv, i, inlineValue);
            result.target = normalizeTargetCount(value);
            i = nextIndex;
        } else if (flag === '--workers' || flag === '-w') {
            const { value, nextIndex } = readFlagValue(argv, i, inlineValue);
            result.workers = normalizeWorkerCount(value);
            i = nextIndex;
        } else if (flag === '--terms' || flag === '-d' || flag === '--digit') {
            const { value, nextIndex } = readFlagValue(argv, i, inlineValue);
            result.terms = normalizeTerms(value);
            i = nextIndex;
        } else {
            throw new Error(`Argumen tidak dikenal: ${flag}`);
        }
    }

    return result;
}

/**
 * Synchronously claim the first unclaimed number candidate to avoid collisions across concurrent workers.
 */
function claimNextCandidate(numbers, claimedNumbers) {
    if (!Array.isArray(numbers) || numbers.length === 0) return null;
    for (const candidate of numbers) {
        if (!candidate?.id || !candidate?.msisdn) continue;
        const idKey = `id:${candidate.id}`;
        const msisdnKey = `msisdn:${candidate.msisdn}`;
        if (claimedNumbers.has(idKey) || claimedNumbers.has(msisdnKey)) {
            continue;
        }
        claimedNumbers.add(idKey);
        claimedNumbers.add(msisdnKey);
        return candidate;
    }
    return null;
}

/**
 * Create a single eSIM order using a fresh ZayMail address, trying at most 1 fallback candidate on HTTP error.
 */
export async function createSingleAutoOrder({
    esim,
    zaymail,
    outputDir,
    operator = 'tri',
    terms = '',
    claimedNumbers = new Set(),
    signal
}) {
    if (signal?.aborted) throw createAbortError();

    const op = normalizeOperator(operator);
    const cleanTerms = normalizeTerms(terms);
    const mailbox = await zaymail.createAddress();
    if (signal?.aborted) throw createAbortError();

    let quote = await esim.fetchQuote({ operator: op, terms: cleanTerms });
    if (signal?.aborted) throw createAbortError();

    let activeTerms = cleanTerms;
    let first = claimNextCandidate(quote.numbers, claimedNumbers);

    if (!first && !cleanTerms) {
        const rand4 = String(Math.floor(1000 + Math.random() * 9000));
        const randQuote = await esim
            .fetchQuote({ operator: quote.operator, terms: rand4 })
            .catch(() => null);
        if (signal?.aborted) throw createAbortError();
        const picked = claimNextCandidate(randQuote?.numbers, claimedNumbers);
        if (picked) {
            quote = randQuote;
            activeTerms = rand4;
            first = picked;
        }
    }

    if (!first) {
        throw new Error(
            `Tidak ada nomor ${quote.operator.toUpperCase()} tersedia untuk filter "${cleanTerms || 'bebas'}".`
        );
    }

    let otpEmailSession = '';
    if (
        (quote.operator === 'tri' || quote.operator === 'im3') &&
        mailbox?.token &&
        typeof esim.requestEmailOtp === 'function' &&
        typeof esim.validateEmailOtp === 'function'
    ) {
        const verified = await verifyEmailOtpWithZayMail({
            esim,
            zaymail,
            operator: quote.operator,
            email: mailbox.address,
            zaymailToken: mailbox.token,
            signal
        });
        if (signal?.aborted) throw createAbortError();
        otpEmailSession = verified.otpSession;
    }

    let createdOrder = null;

    const buildOrderRequest = (candidate, activeQuote, orderTerms) => ({
        operator: activeQuote.operator,
        numberId: candidate.id,
        msisdn: candidate.msisdn,
        email: mailbox.address,
        terms: orderTerms,
        ...(otpEmailSession ? { otpEmailSession } : {}),
        ...(activeQuote.packageId ? { packageId: activeQuote.packageId } : {}),
        ...(activeQuote.packageName ? { packageName: activeQuote.packageName } : {}),
        ...(activeQuote.methodId ? { methodId: activeQuote.methodId } : {})
    });

    try {
        createdOrder = await esim.createOrder(buildOrderRequest(first, quote, activeTerms));
    } catch (firstErr) {
        if (signal?.aborted) throw createAbortError();
        if (NON_RETRYABLE_API_CODES.has(Number(firstErr?.apiCode)) || Number(firstErr?.status) === 422) {
            throw new Error(`Gagal membuat pesanan (${first.msisdn}): ${firstErr.message}`);
        }

        let fallbackCandidate = claimNextCandidate(quote.numbers, claimedNumbers);
        let fallbackQuote = quote;
        let fallbackTerms = activeTerms;
        if (!fallbackCandidate && !activeTerms) {
            const rand4 = String(Math.floor(1000 + Math.random() * 9000));
            const randQuote = await esim
                .fetchQuote({ operator: quote.operator, terms: rand4 })
                .catch(() => null);
            if (signal?.aborted) throw createAbortError();
            const picked = claimNextCandidate(randQuote?.numbers, claimedNumbers);
            if (picked) {
                fallbackCandidate = picked;
                fallbackQuote = randQuote;
                fallbackTerms = rand4;
            }
        }

        if (!fallbackCandidate) {
            throw new Error(`Gagal membuat pesanan (${first.msisdn}): ${firstErr.message}`);
        }

        try {
            createdOrder = await esim.createOrder(
                buildOrderRequest(fallbackCandidate, fallbackQuote, fallbackTerms)
            );
        } catch (secondErr) {
            throw new Error(
                `Gagal membuat pesanan (${fallbackCandidate.msisdn}): ${secondErr.message}`
            );
        }
    }

    const saved = upsertOrderRecord(outputDir, {
        ...createdOrder,
        zaymailToken: mailbox.token
    });

    return {
        saved,
        order: createdOrder,
        qrisDataUrl: createdOrder.qrisDataUrl || ''
    };
}

/**
 * Poll order status until paid & delivery QR fetched, failed/expired, timed out, or aborted.
 */
export async function waitForPaymentAndDelivery({
    esim,
    outputDir,
    order,
    qrisDataUrl = '',
    pollIntervalMs = 5000,
    maxWaitMs = 15 * 60 * 1000,
    signal,
    onStatusCheck
}) {
    const deadline = Date.now() + Math.max(1, maxWaitMs);
    let current = order;
    let attempt = 0;

    while (!signal?.aborted) {
        attempt += 1;
        try {
            const statusRes = await esim.checkOrderStatus({
                operator: current.operator,
                orderCode: current.orderCode,
                ...(current.orderCodeEncrypted
                    ? { orderCodeEncrypted: current.orderCodeEncrypted }
                    : {}),
                email: current.email
            });
            if (signal?.aborted) throw createAbortError();

            current = upsertOrderRecord(outputDir, {
                ...current,
                ...(statusRes.orderCode ? { orderCode: statusRes.orderCode } : {}),
                lastStatus: statusRes.status,
                lastChecked: new Date().toISOString()
            });

            onStatusCheck?.(statusRes.status, statusRes.label || formatOrderStatusLabel(statusRes.status), attempt);

            if (isOrderPaid(statusRes.status)) {
                const delivery = await esim.fetchOrderDelivery({
                    operator: current.operator,
                    orderCode: current.orderCode,
                    ...(current.orderCodeEncrypted
                        ? { orderCodeEncrypted: current.orderCodeEncrypted }
                        : {}),
                    email: current.email,
                    qrisDataUrl
                });
                if (signal?.aborted) throw createAbortError();

                const updated = upsertOrderRecord(outputDir, {
                    ...current,
                    installationDataUrl: delivery.installationDataUrl,
                    activationCode: delivery.activationCode || current.activationCode,
                    lpa: delivery.lpa || current.lpa,
                    lastStatus: isOrderPaid(delivery.status) ? delivery.status : current.lastStatus,
                    lastChecked: new Date().toISOString(),
                    paid: true
                });

                return {
                    status: 'paid',
                    order: updated,
                    installationDataUrl: delivery.installationDataUrl || ''
                };
            }

            if (statusRes.status !== 2 && statusRes.status !== null && statusRes.status !== undefined) {
                return {
                    status: 'failed',
                    lastStatus: statusRes.status,
                    label: statusRes.label || formatOrderStatusLabel(statusRes.status),
                    order: current
                };
            }
        } catch (err) {
            if (isAbortError(err)) throw err;
            // Continue polling on transient network or 409 delivery-not-ready errors until deadline.
        }

        const remaining = deadline - Date.now();
        if (remaining <= 0) break;
        await sleepWithSignal(Math.min(pollIntervalMs, remaining), signal);
    }

    if (signal?.aborted) throw createAbortError();
    return {
        status: 'timeout',
        order: current
    };
}

async function sendTelegramNotification({
    telegramApi,
    chatId,
    dataUrl,
    filename,
    caption,
    log
}) {
    if (!telegramApi || !chatId) return false;
    try {
        const decoded = dataUrl ? decodeDataUrl(dataUrl) : null;
        if (decoded) {
            await telegramApi.sendPhoto(chatId, decoded.buffer, filename, caption);
        } else {
            await telegramApi.call('sendMessage', { chat_id: chatId, text: caption });
        }
        return true;
    } catch (err) {
        log?.(`  [!] Gagal kirim ke Telegram: ${err.message}`);
        return false;
    }
}

async function sendTelegramDocument({
    telegramApi,
    chatId,
    content,
    filename,
    caption,
    log
}) {
    if (!telegramApi || !chatId || typeof telegramApi.sendDocument !== 'function') {
        return false;
    }
    try {
        await telegramApi.sendDocument(chatId, Buffer.from(content, 'utf8'), filename, caption);
        return true;
    } catch (err) {
        log?.(`  [!] Gagal kirim file Telegram: ${err.message}`);
        return false;
    }
}

function formatStepTag(workerId, effectiveWorkers, step, targetCount) {
    return effectiveWorkers > 1
        ? `[W${workerId} ${step}/${targetCount}]`
        : `[${step}/${targetCount}]`;
}

/**
 * Create QRIS orders up to targetCount across 1..MAX_AUTO_WORKERS concurrent workers,
 * waiting for manual QRIS scan/payment per order before advancing each worker to the next target.
 */
export async function runAutoOrderTarget({
    esim,
    zaymail,
    outputDir,
    telegramApi = null,
    telegramChatId = '',
    operator = 'tri',
    terms = '',
    target = 1,
    workers = 1,
    pollIntervalMs = 5000,
    maxWaitMs = 15 * 60 * 1000,
    deleteAfterSend = false,
    signal,
    log = console.log
}) {
    const op = normalizeOperator(operator);
    const cleanTerms = normalizeTerms(terms);
    const targetCount = normalizeTargetCount(target);
    const requestedWorkers = normalizeWorkerCount(workers);
    const effectiveWorkers = Math.min(requestedWorkers, targetCount);

    const completed = [];
    const claimedNumbers = new Set();
    let nextTargetIndex = 0;
    let halted = false;
    let stopReason = 'completed';
    let lastError = null;
    let tgQueue = Promise.resolve();

    const enqueueTelegramTask = (task) => {
        const next = tgQueue.then(task);
        tgQueue = next.catch(() => false);
        return next;
    };
    const enqueueTelegram = (payload) => enqueueTelegramTask(() => sendTelegramNotification(payload));
    const enqueueTelegramDoc = (payload) => enqueueTelegramTask(() => sendTelegramDocument(payload));

    const recordStop = (reason, errorMsg = null) => {
        halted = true;
        if (reason === 'aborted') {
            stopReason = 'aborted';
            return;
        }
        if (stopReason === 'completed') {
            stopReason = reason;
            if (errorMsg) lastError = errorMsg;
        }
    };

    log(
        `\n=== Auto Order QRIS: ${op.toUpperCase()} | Target: ${targetCount} | Worker: ${effectiveWorkers} | Filter: ${cleanTerms || 'bebas'} ===`
    );
    if (telegramApi && telegramChatId) {
        log(`Telegram aktif: QRIS & QR eSIM akan dikirim ke chat ${telegramChatId}`);
    } else {
        log('Telegram tidak dikonfigurasi; QRIS tetap disimpan di folder output.');
    }

    const runWorkerLoop = async (workerId) => {
        while (!signal?.aborted && !halted) {
            if (nextTargetIndex >= targetCount) break;
            const step = ++nextTargetIndex;
            const tag = formatStepTag(workerId, effectiveWorkers, step, targetCount);

            log(`\n${tag} Membuat email ZayMail dan order ${op.toUpperCase()}...`);

            let created;
            try {
                created = await createSingleAutoOrder({
                    esim,
                    zaymail,
                    outputDir,
                    operator: op,
                    terms: cleanTerms,
                    claimedNumbers,
                    signal
                });
            } catch (err) {
                if (isAbortError(err)) {
                    recordStop('aborted');
                    break;
                }
                recordStop('error', err.message);
                log(`${tag} Berhenti: ${err.message}`);
                await enqueueTelegram({
                    telegramApi,
                    chatId: telegramChatId,
                    caption: `${tag} Auto order berhenti: ${err.message}`,
                    log
                });
                break;
            }

            const { saved, qrisDataUrl } = created;
            log(`${tag} Nomor: ${saved.msisdn} | Email: ${saved.email} | Rp${saved.amount ?? 1} | Ref: ${saved.orderCode || '-'}`);
            if (saved.qrisFile) log(`${tag} QRIS: ${saved.qrisFile}`);

            const qrisExt = decodeDataUrl(qrisDataUrl)?.ext || 'png';
            await enqueueTelegram({
                telegramApi,
                chatId: telegramChatId,
                dataUrl: qrisDataUrl,
                filename: `qris-${saved.msisdn}.${qrisExt}`,
                caption: [`${tag} QRIS Rp${saved.amount ?? 1}`, formatOrderSummary(saved)].join('\n'),
                log
            });

            log(`${tag} Menunggu scan & pembayaran QRIS...`);
            let lastPrintedStatus = null;
            let waitResult;
            try {
                waitResult = await waitForPaymentAndDelivery({
                    esim,
                    outputDir,
                    order: saved,
                    qrisDataUrl,
                    pollIntervalMs,
                    maxWaitMs,
                    signal,
                    onStatusCheck: (status, label) => {
                        if (status !== lastPrintedStatus) {
                            lastPrintedStatus = status;
                            log(`${tag} Status (${saved.msisdn}): ${label}`);
                        }
                    }
                });
            } catch (err) {
                if (deleteAfterSend) purgeOrderRecord(outputDir, saved);
                if (isAbortError(err)) {
                    recordStop('aborted');
                    log(`\n${tag} Dibatalkan oleh pengguna.`);
                    break;
                }
                recordStop('error', err.message);
                log(`${tag} Berhenti: ${err.message}`);
                break;
            }

            if (waitResult.status !== 'paid') {
                if (deleteAfterSend) purgeOrderRecord(outputDir, saved);
                const reasonText =
                    waitResult.status === 'timeout'
                        ? `Batas waktu tunggu pembayaran habis untuk ${saved.msisdn}.`
                        : `Pembayaran ${saved.msisdn} berhenti (${waitResult.label}).`;
                recordStop(waitResult.status, reasonText);
                log(`${tag} ${reasonText} Menghentikan pengambilan target baru.`);
                await enqueueTelegram({
                    telegramApi,
                    chatId: telegramChatId,
                    caption: `${tag} ${reasonText}`,
                    log
                });
                break;
            }

            const paidOrder = waitResult.order;
            completed.push(paidOrder);
            const resultLine = formatSimpleResultLine(paidOrder);
            log(`${tag} Lunas! Tercatat: ${resultLine}`);

            const esimExt = decodeDataUrl(waitResult.installationDataUrl)?.ext || 'png';
            const photoSent = await enqueueTelegram({
                telegramApi,
                chatId: telegramChatId,
                dataUrl: waitResult.installationDataUrl,
                filename: `esim-${paidOrder.msisdn}.${esimExt}`,
                caption: [`${tag} Lunas`, formatOrderSummary(paidOrder)].join('\n'),
                log
            });

            const docRequired = typeof telegramApi?.sendDocument === 'function';
            const docSent = docRequired
                ? await enqueueTelegramDoc({
                      telegramApi,
                      chatId: telegramChatId,
                      content: `${resultLine}\n`,
                      filename: `${paidOrder.msisdn}.txt`,
                      caption: resultLine,
                      log
                  })
                : true;

            if (deleteAfterSend && photoSent && docSent) {
                purgeOrderRecord(outputDir, paidOrder);
            }
        }
    };

    await Promise.all(
        Array.from({ length: effectiveWorkers }, (_, idx) => runWorkerLoop(idx + 1))
    );

    if (signal?.aborted && stopReason === 'completed' && completed.length < targetCount) {
        stopReason = 'aborted';
    }

    log(`\nRingkasan Auto Order: ${completed.length}/${targetCount} target selesai (worker: ${effectiveWorkers}, status: ${stopReason}).`);

    return {
        operator: op,
        terms: cleanTerms,
        targetCount,
        workerCount: effectiveWorkers,
        completedCount: completed.length,
        completed,
        stopReason,
        lastError
    };
}
