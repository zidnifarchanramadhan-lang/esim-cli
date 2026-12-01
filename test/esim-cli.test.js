import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
    createSingleAutoOrder,
    DEFAULT_AUTO_WORKERS,
    MAX_AUTO_TARGET,
    MAX_AUTO_WORKERS,
    normalizeTargetCount,
    normalizeWorkerCount,
    parseCliArgs,
    runAutoOrderTarget,
    waitForPaymentAndDelivery
} from '../src/autoOrder.js';
import { loadConfig, loadEnvFile } from '../src/config.js';
import {
    ApiError,
    createEsimClient,
    decodeDataUrl,
    deriveContactName,
    ensurePngDataUrl,
    extractEmailOtpCode,
    extractLpaAndActivationCode,
    formatOrderStatusLabel,
    isOrderPaid,
    normalizeContactPhone,
    normalizeOperator,
    normalizeTerms,
    verifyEmailOtpWithZayMail,
    verifyIm3EmailWithZayMail
} from '../src/esimClient.js';
import {
    clearAllOutputData,
    getStoragePaths,
    loadOrders,
    purgeOrderRecord,
    upsertOrderRecord
} from '../src/storage.js';
import { createTelegramBot, formatOrderSummary, isAuthorizedChat, parseTelegramCommand } from '../src/telegram.js';
import { createTelegramApi } from '../src/telegramApi.js';
import { createZayMailClient } from '../src/zaymail.js';

const SAMPLE_PNG_BASE64 =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=';
const SAMPLE_ESIM_QR_BASE64 =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

function makeJsonResponse(body, status = 200) {
    return {
        ok: status >= 200 && status < 300,
        status,
        headers: { get: () => 'application/json' },
        text: async () => JSON.stringify(body),
        json: async () => body
    };
}

function makeBinaryResponse(buffer, status = 200, contentType = 'image/png') {
    return {
        ok: status >= 200 && status < 300,
        status,
        headers: {
            get: (name) => (String(name || '').toLowerCase() === 'content-type' ? contentType : null)
        },
        arrayBuffer: async () =>
            buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength)
    };
}

test('config.js parses .env and TELEGRAM_ALLOWED_IDS without overwriting existing env vars', () => {
    const dir = mkdtempSync(join(tmpdir(), 'esim-cfg-'));
    const prevToken = process.env.TELEGRAM_BOT_TOKEN;
    const prevAllowed = process.env.TELEGRAM_ALLOWED_IDS;
    const prevDomain = process.env.ZAYMAIL_DOMAIN;
    const prevBase = process.env.ESIM_BASE_URL;
    const prevPkgId = process.env.TRI_PACKAGE_ID;
    const prevMaxPrice = process.env.TRI_MAX_PRICE;
    const prevIm3Base = process.env.IM3_ESIM_BASE_URL;
    const prevIm3PkgId = process.env.IM3_PACKAGE_ID;
    const prevIm3MaxPrice = process.env.IM3_MAX_PRICE;
    const prevContactName = process.env.ESIM_CONTACT_NAME;
    const prevContactPhone = process.env.ESIM_CONTACT_PHONE;

    try {
        delete process.env.TELEGRAM_BOT_TOKEN;
        delete process.env.TELEGRAM_ALLOWED_IDS;
        delete process.env.ESIM_BASE_URL;
        delete process.env.TRI_PACKAGE_ID;
        delete process.env.TRI_MAX_PRICE;
        delete process.env.IM3_ESIM_BASE_URL;
        delete process.env.IM3_PACKAGE_ID;
        delete process.env.IM3_MAX_PRICE;
        delete process.env.ESIM_CONTACT_NAME;
        delete process.env.ESIM_CONTACT_PHONE;

        const defaultCfg = loadConfig(dir);
        assert.equal(defaultCfg.esimBaseUrl, 'https://ola-api.ioh.co.id/api');
        assert.equal(defaultCfg.triPackageId, 0);
        assert.equal(defaultCfg.triMaxPrice, 1);
        assert.equal(defaultCfg.im3BaseUrl, 'https://im3shop.ioh.co.id/api');
        assert.equal(defaultCfg.im3PackageId, 0);
        assert.equal(defaultCfg.im3MaxPrice, 1);

        process.env.ZAYMAIL_DOMAIN = 'preset.my.id';

        writeFileSync(
            join(dir, '.env'),
            [
                '# comment',
                'TELEGRAM_BOT_TOKEN="12345:ABC"',
                "TELEGRAM_ALLOWED_IDS='111, 222, 333'",
                'TRI_PACKAGE_ID=14',
                'TRI_MAX_PRICE=1',
                'IM3_ESIM_BASE_URL=https://im3.custom.test/api/',
                'IM3_PACKAGE_ID=4324',
                'IM3_MAX_PRICE=1',
                'ESIM_CONTACT_NAME="Andi Pratama"',
                'ESIM_CONTACT_PHONE=08988812345',
                'ZAYMAIL_DOMAIN=ignored.my.id'
            ].join('\n'),
            'utf8'
        );

        const cfg = loadConfig(dir);
        assert.equal(cfg.telegramBotToken, '12345:ABC');
        assert.deepEqual([...cfg.telegramAllowedIds], ['111', '222', '333']);
        assert.equal(cfg.zaymailDomain, 'preset.my.id');
        assert.equal(cfg.triPackageId, 14);
        assert.equal(cfg.triMaxPrice, 1);
        assert.equal(cfg.im3BaseUrl, 'https://im3.custom.test/api');
        assert.equal(cfg.im3PackageId, 4324);
        assert.equal(cfg.im3MaxPrice, 1);
        assert.equal(cfg.esimContactName, 'Andi Pratama');
        assert.equal(cfg.esimContactPhone, '08988812345');
    } finally {
        if (prevToken === undefined) delete process.env.TELEGRAM_BOT_TOKEN;
        else process.env.TELEGRAM_BOT_TOKEN = prevToken;
        if (prevAllowed === undefined) delete process.env.TELEGRAM_ALLOWED_IDS;
        else process.env.TELEGRAM_ALLOWED_IDS = prevAllowed;
        if (prevDomain === undefined) delete process.env.ZAYMAIL_DOMAIN;
        else process.env.ZAYMAIL_DOMAIN = prevDomain;
        if (prevBase === undefined) delete process.env.ESIM_BASE_URL;
        else process.env.ESIM_BASE_URL = prevBase;
        if (prevPkgId === undefined) delete process.env.TRI_PACKAGE_ID;
        else process.env.TRI_PACKAGE_ID = prevPkgId;
        if (prevMaxPrice === undefined) delete process.env.TRI_MAX_PRICE;
        else process.env.TRI_MAX_PRICE = prevMaxPrice;
        if (prevIm3Base === undefined) delete process.env.IM3_ESIM_BASE_URL;
        else process.env.IM3_ESIM_BASE_URL = prevIm3Base;
        if (prevIm3PkgId === undefined) delete process.env.IM3_PACKAGE_ID;
        else process.env.IM3_PACKAGE_ID = prevIm3PkgId;
        if (prevIm3MaxPrice === undefined) delete process.env.IM3_MAX_PRICE;
        else process.env.IM3_MAX_PRICE = prevIm3MaxPrice;
        if (prevContactName === undefined) delete process.env.ESIM_CONTACT_NAME;
        else process.env.ESIM_CONTACT_NAME = prevContactName;
        if (prevContactPhone === undefined) delete process.env.ESIM_CONTACT_PHONE;
        else process.env.ESIM_CONTACT_PHONE = prevContactPhone;
        rmSync(dir, { recursive: true, force: true });
    }
});

test('zaymail.js supports listDomains, createAddress, getMessages, getMessageDetail, and errors', async () => {
    await assert.rejects(() => createZayMailClient({ baseUrl: '' }).listDomains(), /ZAYMAIL_BASE_URL wajib diisi/i);

    const calls = [];
    const client = createZayMailClient({
        baseUrl: 'https://mail.example.test/api/',
        defaultDomain: 'mail.example.test',
        fetchFn: async (url, init = {}) => {
            calls.push({ url, init });
            if (url.endsWith('/domains')) {
                return makeJsonResponse({ success: true, default_domain: 'mail.example.test', domains: ['mail.example.test'] });
            }
            if (url.includes('/new-address')) {
                return makeJsonResponse({ success: true, id: 'id-1', address: 'u1@mail.example.test', token: 'tok-1' });
            }
            if (url.includes('/messages?')) {
                return makeJsonResponse({
                    success: true,
                    messages: [{ id: 'm-1', from: 'info@tri.co.id', subject: 'eSIM Ready', snippet: 'QR inside' }]
                });
            }
            if (url.includes('/message/m-1?')) {
                return makeJsonResponse({
                    success: true,
                    message: { id: 'm-1', text: 'Full body content' }
                });
            }
            return makeJsonResponse({ error: 'Not found' }, 404);
        }
    });

    const domains = await client.listDomains();
    assert.deepEqual(domains, { defaultDomain: 'mail.example.test', domains: ['mail.example.test'] });

    const created = await client.createAddress();
    assert.equal(created.address, 'u1@mail.example.test');
    assert.equal(created.token, 'tok-1');
    assert.ok(calls[1].url.includes('domain=mail.example.test'));
    assert.equal(calls[1].init.method, 'POST');

    const msgs = await client.getMessages('u1@mail.example.test', 'tok-1');
    assert.equal(msgs.length, 1);
    assert.equal(calls[2].init.headers['X-Mailbox-Token'], 'tok-1');

    const detail = await client.getMessageDetail('m-1', 'u1@mail.example.test', 'tok-1');
    assert.equal(detail.text, 'Full body content');
    assert.equal(calls[3].init.headers['X-Mailbox-Token'], 'tok-1');

    await assert.rejects(() => client.getMessages('', ''), /wajib diisi/i);
});

test('esimClient.js validates inputs, handles single-shot HTTP 400, status checks, and delivery guard', async () => {
    assert.equal(normalizeOperator('TRI'), 'tri');
    assert.equal(normalizeOperator('3'), 'tri');
    assert.equal(normalizeOperator('3ID'), 'tri');
    assert.equal(normalizeOperator('IM3'), 'im3');
    assert.throws(() => normalizeOperator('telkomsel'));
    assert.equal(normalizeTerms('ab12cd3456789'), '12345678');

    assert.equal(isOrderPaid(2), false);
    assert.equal(isOrderPaid(3), true);
    assert.equal(isOrderPaid(10), true);
    assert.equal(formatOrderStatusLabel(null), 'belum dicek');
    assert.equal(formatOrderStatusLabel(2), 'menunggu pembayaran');
    assert.equal(formatOrderStatusLabel(4), 'pembayaran dikonfirmasi');

    assert.equal(ensurePngDataUrl(SAMPLE_PNG_BASE64), `data:image/png;base64,${SAMPLE_PNG_BASE64}`);
    assert.equal(deriveContactName('Andi.Test123@mail.example.test'), 'Andi Test');
    assert.equal(deriveContactName('99@mail.example.test'), 'Pelanggan Tri');
    assert.equal(normalizeContactPhone('6281234567890'), '081234567890');
    assert.match(normalizeContactPhone('230777551876115'), /^089\d{8}$/);
    assert.deepEqual(extractLpaAndActivationCode('LPA:1$smdp.example$ACT-999'), {
        lpa: 'LPA:1$smdp.example$ACT-999',
        activationCode: 'ACT-999'
    });

    const sampleDataUrl = `data:image/png;base64,${SAMPLE_PNG_BASE64}`;
    const installDataUrl = `data:image/png;base64,${SAMPLE_ESIM_QR_BASE64}`;
    const decoded = decodeDataUrl(sampleDataUrl);
    assert.equal(decoded.ext, 'png');
    assert.deepEqual(decoded.buffer, Buffer.from(SAMPLE_PNG_BASE64, 'base64'));

    let orderCalls = 0;
    let failMode = '';
    let esimStatusCalls = 0;
    let capturedOrderPayload = null;

    const esim = createEsimClient({
        baseUrl: 'https://ola-api.ioh.co.id/api',
        fetchFn: async (url, init = {}) => {
            if (url.includes('/api/package')) {
                return makeJsonResponse({
                    status: 'success',
                    code: 200,
                    data: {
                        packages: [
                            { id: 13, name: 'Perdana eSIM 3GB+50GB (5G)', price: 35000, active: true },
                            { id: 14, name: 'Perdana eSIM 5GB', price: 1, active: true },
                            { id: 15, name: 'Perdana eSIM 7GB+50GB (5G)', price: 42000, active: true }
                        ]
                    }
                });
            }
            if (url.includes('/api/payment/method/ESIMPRE3ID')) {
                assert.equal(init.method, 'POST');
                assert.equal(init.body, undefined);
                return makeJsonResponse({
                    status: 'success',
                    code: 200,
                    data: {
                        payment: [
                            { key: 'QRIS', show: true, items: [{ sof_id: '117', name_en: 'QRIS' }] }
                        ]
                    }
                });
            }
            if (url.includes('/api/number')) {
                return makeJsonResponse({
                    status: 'success',
                    code: 200,
                    data: {
                        numbers: [
                            { id: 101, number: '08971995391', msisdn: '628971995391', esim: true, price: 0 },
                            { id: 102, number: '08970000000', msisdn: '628970000000', esim: true, price: 25000 }
                        ]
                    }
                });
            }
            if (url.includes('/api/order/esim/status/')) {
                esimStatusCalls += 1;
                if (esimStatusCalls === 1) {
                    return makeJsonResponse({
                        status: 'success',
                        code: 200,
                        data: { status: 1, qrCode: '', activation_code: '', msg: 'Provisioning' }
                    });
                }
                if (esimStatusCalls === 2) {
                    return makeJsonResponse({
                        status: 'success',
                        code: 200,
                        data: { status: 0, qrCode: SAMPLE_PNG_BASE64, activation_code: 'LPA:1$smdp.example$SAME' }
                    });
                }
                if (esimStatusCalls === 3) {
                    return makeJsonResponse({
                        status: 'success',
                        code: 200,
                        data: { status: 0, qrCode: SAMPLE_ESIM_QR_BASE64, activation_code: 'LPA:1$smdp.example$ACT-999' }
                    });
                }
                return makeJsonResponse({
                    status: 'success',
                    code: 200,
                    data: { status: 2, qrCode: '', activation_code: 'LPA:1$smdp.example$BIN-QR' }
                });
            }
            if (url.includes('/api/order/esim/qr/')) {
                return makeBinaryResponse(Buffer.from(SAMPLE_ESIM_QR_BASE64, 'base64'));
            }
            if (url.includes('/api/order/esim')) {
                orderCalls += 1;
                if (failMode === '400') {
                    return makeJsonResponse({ status: 'error', code: 40011, error: 'Nomor tidak tersedia' }, 400);
                }
                if (failMode === '400115') {
                    return makeJsonResponse({ status: 'error', code: 400115, error: 'Purchase limit' }, 400);
                }
                capturedOrderPayload = JSON.parse(init.body);
                return makeJsonResponse({
                    status: 'success',
                    code: 200,
                    data: {
                        order_code: 'ref-xyz',
                        package_price: 1,
                        total_amount: 1,
                        qr_link: SAMPLE_PNG_BASE64,
                        expire: 15
                    }
                });
            }
            if (url.includes('/api/order/paycheck/')) {
                return makeJsonResponse({ status: 'success', code: 200, data: { status: 4 } });
            }
            return makeJsonResponse({}, 404);
        }
    });

    const quote = await esim.fetchQuote({ operator: 'tri', terms: '5391' });
    assert.equal(quote.total, 1);
    assert.equal(quote.packageId, 14);
    assert.equal(quote.methodId, '117');
    assert.equal(quote.numbers.length, 1);
    assert.equal(quote.numbers[0].msisdn, '628971995391');

    // Single-shot HTTP 400: must fail immediately with 1 request and no retry
    failMode = '400';
    await assert.rejects(
        () =>
            esim.createOrder({
                operator: 'tri',
                numberId: '101',
                msisdn: '628971995391',
                email: 'a@mail.example.test'
            }),
        (err) => err instanceof ApiError && err.status === 400 && err.apiCode === 40011
    );
    assert.equal(orderCalls, 1);

    // 400115 purchase limit sets apiCode 400115
    failMode = '400115';
    await assert.rejects(
        () =>
            esim.createOrder({
                operator: 'tri',
                numberId: '101',
                msisdn: '628971995391',
                email: 'a@mail.example.test'
            }),
        (err) => err instanceof ApiError && err.apiCode === 400115
    );

    failMode = '';
    const created = await esim.createOrder({
        operator: 'tri',
        numberId: '101',
        msisdn: '628971995391',
        email: 'a@mail.example.test',
        packageId: quote.packageId,
        packageName: quote.packageName,
        methodId: quote.methodId
    });
    assert.equal(created.orderCode, 'ref-xyz');
    assert.equal(created.qrisDataUrl, sampleDataUrl);
    assert.equal(capturedOrderPayload.subs_package_id, 14);
    assert.equal(capturedOrderPayload.sof_id, '117');
    assert.equal(capturedOrderPayload.sof_msisdn, '');
    assert.equal(capturedOrderPayload.language, 'ID');
    assert.equal(capturedOrderPayload.bonus_id, 0);
    assert.equal(capturedOrderPayload.contact.email, 'a@mail.example.test');
    assert.equal(capturedOrderPayload.contact.name, 'Pelanggan Tri');
    assert.match(capturedOrderPayload.contact.phone, /^08\d{8,11}$/);

    const st = await esim.checkOrderStatus({
        operator: 'tri',
        orderCode: 'ref-xyz',
        email: 'a@mail.example.test'
    });
    assert.equal(st.status, 4);

    // 409 on status === 1 provisioning
    await assert.rejects(
        () =>
            esim.fetchOrderDelivery({
                operator: 'tri',
                orderCode: 'ref-xyz',
                qrisDataUrl: created.qrisDataUrl
            }),
        (err) => err instanceof ApiError && err.status === 409
    );

    // 409 guard when installationDataUrl matches qrisDataUrl
    await assert.rejects(
        () =>
            esim.fetchOrderDelivery({
                operator: 'tri',
                orderCode: 'ref-xyz',
                email: 'a@mail.example.test',
                qrisDataUrl: sampleDataUrl
            }),
        (err) => err instanceof ApiError && err.status === 409
    );

    // Ready delivery: raw base64 qrCode + LPA split, and status undefined when esimStatus is 0
    const delivery = await esim.fetchOrderDelivery({
        operator: 'tri',
        orderCode: 'ref-xyz',
        email: 'a@mail.example.test',
        qrisDataUrl: created.qrisDataUrl
    });
    assert.equal(delivery.installationDataUrl, installDataUrl);
    assert.equal(delivery.activationCode, 'ACT-999');
    assert.equal(delivery.lpa, 'LPA:1$smdp.example$ACT-999');
    assert.equal(delivery.status, undefined);
    assert.equal(delivery.esimStatus, 0);

    // Binary PNG fallback via /api/order/esim/qr/:code when qrCode is empty
    const deliveryBin = await esim.fetchOrderDelivery({
        operator: 'tri',
        orderCode: 'ref-xyz',
        qrisDataUrl: created.qrisDataUrl
    });
    assert.equal(deliveryBin.installationDataUrl, installDataUrl);
    assert.equal(deliveryBin.activationCode, 'BIN-QR');

    // Rejects quote if Rp1 package is missing
    const noRp1Client = createEsimClient({
        baseUrl: 'https://ola-api.ioh.co.id/api',
        fetchFn: async (url) => {
            if (url.includes('/api/package')) {
                return makeJsonResponse({
                    status: 'success',
                    code: 200,
                    data: { packages: [{ id: 13, name: 'Mahal', price: 35000, active: true }] }
                });
            }
            if (url.includes('/api/payment/method/ESIMPRE3ID')) {
                return makeJsonResponse({
                    status: 'success',
                    code: 200,
                    data: { payment: [{ key: 'QRIS', show: true, items: [{ sof_id: '117' }] }] }
                });
            }
            return makeJsonResponse({ status: 'success', code: 200, data: { numbers: [] } });
        }
    });
    await assert.rejects(() => noRp1Client.fetchQuote({ operator: 'tri' }), /Rp1/);
});

test('storage.js saves QR PNGs, strips base64 from orders.json, and writes completed outputs only after payment/delivery', () => {
    const outDir = mkdtempSync(join(tmpdir(), 'esim-out-'));
    try {
        const qrisUrl = `data:image/png;base64,${Buffer.from('qris-img').toString('base64')}`;
        const installUrl = `data:image/png;base64,${Buffer.from('esim-img').toString('base64')}`;

        // 1. Unpaid order: saves QRIS PNG, does NOT write nomor-email.txt yet
        const pending = upsertOrderRecord(outDir, {
            id: 'ord-001',
            operator: 'tri',
            msisdn: '628971995391',
            email: 'fajar@mail.example.test',
            zaymailToken: 'tok-abc',
            orderCode: 'ref-1',
            amount: 1,
            lastStatus: 2,
            qrisDataUrl: qrisUrl
        });

        assert.ok(pending.qrisFile && existsSync(pending.qrisFile));
        const paths = getStoragePaths(outDir);
        assert.equal(readFileSync(paths.nomorEmailTxt, 'utf8'), '');
        assert.equal(readFileSync(paths.successTxt, 'utf8'), '');

        // Base64 must be stripped from orders.json
        const storedRaw = readFileSync(paths.ordersJson, 'utf8');
        assert.ok(!storedRaw.includes('qris-img'));
        assert.ok(!storedRaw.includes('data:image/png'));

        // 2. Delivery / paid update: writes nomor-email.txt, success.txt, and esim-qr PNG
        const completed = upsertOrderRecord(outDir, {
            ...pending,
            lastStatus: 4,
            installationDataUrl: installUrl,
            activationCode: 'ACT-1',
            lpa: 'LPA:1$smdp$ACT-1'
        });

        assert.ok(completed.installQrFile && existsSync(completed.installQrFile));
        assert.equal(completed.hasInstallationQr, true);

        const nomorEmailContent = readFileSync(paths.nomorEmailTxt, 'utf8').trim();
        assert.equal(nomorEmailContent, '628971995391|fajar@mail.example.test|tok-abc');

        const successContent = readFileSync(paths.successTxt, 'utf8').trim();
        assert.ok(successContent.includes('TRI | 628971995391 | fajar@mail.example.test'));
        assert.ok(successContent.includes('lpa=LPA:1$smdp$ACT-1'));

        // 3. Subsequent upsert preserves completed status in nomor-email.txt
        upsertOrderRecord(outDir, {
            ...completed,
            lastChecked: '2026-11-29T07:00:00.000Z'
        });
        assert.equal(readFileSync(paths.nomorEmailTxt, 'utf8').trim(), '628971995391|fajar@mail.example.test|tok-abc');
        assert.equal(loadOrders(outDir).length, 1);

        // 4. purgeOrderRecord deletes only matching order & cleans output files when empty
        upsertOrderRecord(outDir, {
            id: 'ord-002',
            operator: 'im3',
            msisdn: '628571112223',
            email: 'dua@mail.example.test',
            zaymailToken: 'tok-2',
            orderCode: 'ref-2',
            lastStatus: 2,
            qrisDataUrl: qrisUrl
        });
        assert.equal(loadOrders(outDir).length, 2);
        purgeOrderRecord(outDir, completed);
        assert.equal(existsSync(completed.qrisFile), false);
        assert.equal(existsSync(completed.installQrFile), false);
        assert.equal(loadOrders(outDir).length, 1);
        assert.equal(readFileSync(paths.nomorEmailTxt, 'utf8'), '');

        purgeOrderRecord(outDir, 'ord-002');
        assert.deepEqual(readdirSync(outDir), []);

        upsertOrderRecord(outDir, { ...completed });
        assert.ok(clearAllOutputData(outDir) >= 1);
        assert.deepEqual(readdirSync(outDir), []);
    } finally {
        rmSync(outDir, { recursive: true, force: true });
    }
});

test('telegram.js command parser, authorization guard, and summary formatter work cleanly', () => {
    assert.deepEqual(parseTelegramCommand('/start'), { cmd: 'help' });
    assert.deepEqual(parseTelegramCommand('/menu'), { cmd: 'help' });
    assert.deepEqual(parseTelegramCommand('/beli'), { cmd: 'auto', operator: 'tri', terms: '' });
    assert.deepEqual(parseTelegramCommand('/beli 2026'), { cmd: 'auto', operator: 'tri', terms: '2026' });
    assert.deepEqual(parseTelegramCommand('/beli im3 1234'), { cmd: 'auto', operator: 'im3', terms: '1234' });
    assert.deepEqual(parseTelegramCommand('/auto tri'), { cmd: 'auto', operator: 'tri', terms: '' });
    assert.deepEqual(parseTelegramCommand('/tri 1234'), { cmd: 'quote', operator: 'tri', terms: '1234' });
    assert.deepEqual(parseTelegramCommand('/im3'), { cmd: 'quote', operator: 'im3', terms: '' });
    assert.deepEqual(parseTelegramCommand('/order tri 2026'), { cmd: 'quote', operator: 'tri', terms: '2026' });
    assert.deepEqual(parseTelegramCommand('/list'), { cmd: 'list' });
    assert.deepEqual(parseTelegramCommand('/inbox 628971995391'), { cmd: 'inbox', query: '628971995391' });
    assert.deepEqual(parseTelegramCommand('/stop'), { cmd: 'stop' });
    assert.deepEqual(parseTelegramCommand('/flush'), { cmd: 'flush' });
    assert.deepEqual(parseTelegramCommand('/kirim'), { cmd: 'flush' });
    assert.deepEqual(parseTelegramCommand('/id'), { cmd: 'id' });
    assert.deepEqual(parseTelegramCommand('/target 20'), {
        cmd: 'target',
        operator: 'tri',
        target: 20,
        workers: 4,
        terms: ''
    });
    assert.deepEqual(parseTelegramCommand('/target im3 400 4 2026'), {
        cmd: 'target',
        operator: 'im3',
        target: 400,
        workers: 4,
        terms: '2026'
    });
    assert.deepEqual(parseTelegramCommand('/gas 10 2'), {
        cmd: 'target',
        operator: 'tri',
        target: 10,
        workers: 2,
        terms: ''
    });
    assert.equal(parseTelegramCommand('/target').cmd, 'error');
    assert.equal(parseTelegramCommand('halo biasa'), null);

    const allowed = new Set(['1001', '2002']);
    assert.equal(isAuthorizedChat(new Set(), '9999', '9999'), true);
    assert.equal(isAuthorizedChat(allowed, '1001', '8888'), true);
    assert.equal(isAuthorizedChat(allowed, '9999', '2002'), true);
    assert.equal(isAuthorizedChat(allowed, '9999', '8888'), false);

    const summary = formatOrderSummary({
        operator: 'tri',
        msisdn: '628971995391',
        email: 'fajar@mail.example.test',
        amount: 1,
        orderCode: 'ref-1',
        lastStatus: 4,
        lpa: 'LPA:1$smdp$code'
    });
    assert.ok(summary.includes('Operator : TRI'));
    assert.ok(summary.includes('628971995391'));
    assert.ok(summary.includes('pembayaran dikonfirmasi'));
    assert.ok(summary.includes('LPA:1$smdp$code'));
});

test('telegram.js /beli auto-orders QRIS with 1-fallback on 400, auto-polls status, sends install QR, and saves output', async () => {
    const outDir = mkdtempSync(join(tmpdir(), 'esim-tele-auto-'));
    const qrisDataUrl = `data:image/png;base64,${Buffer.from('qris-png-bytes').toString('base64')}`;
    const installDataUrl = `data:image/png;base64,${Buffer.from('esim-install-png').toString('base64')}`;

    const tgCalls = [];
    const orderAttempts = [];
    let statusChecks = 0;

    const mockBot = createTelegramBot({
        config: {
            outputDir: outDir,
            telegramBotToken: 'test-token',
            telegramAllowedIds: new Set(['555'])
        },
        zaymail: {
            createAddress: async () => ({ address: 'auto1@mail.example.test', token: 'zm-tok-1' })
        },
        esim: {
            fetchQuote: async ({ operator }) => ({
                operator,
                total: 1,
                method: 'QRIS',
                methodId: '117',
                numbers: [
                    { id: 'n1', msisdn: '628971000001' },
                    { id: 'n2', msisdn: '628971000002' }
                ]
            }),
            createOrder: async (params) => {
                orderAttempts.push(params);
                if (params.msisdn === '628971000001') {
                    throw new ApiError('Nomor sudah terpakai', 400);
                }
                return {
                    id: 'ord-auto-999999',
                    operator: params.operator,
                    msisdn: params.msisdn,
                    email: params.email,
                    orderCode: 'ref-auto-1',
                    amount: 1,
                    qrisDataUrl
                };
            },
            checkOrderStatus: async () => {
                statusChecks += 1;
                return statusChecks === 1
                    ? { status: 2, label: 'menunggu pembayaran' }
                    : { status: 4, label: 'pembayaran dikonfirmasi' };
            },
            fetchOrderDelivery: async () => ({
                status: 4,
                installationDataUrl: installDataUrl,
                activationCode: 'ACT-AUTO',
                lpa: 'LPA:1$smdp.auto$ACT-AUTO'
            })
        },
        fetchFn: async (url, init = {}) => {
            const method = url.split('/').pop();
            if (method === 'sendPhoto') {
                const form = init.body;
                tgCalls.push({
                    method,
                    chatId: form.get('chat_id'),
                    caption: form.get('caption'),
                    filename: form.get('photo')?.name
                });
            } else if (method === 'sendDocument') {
                const form = init.body;
                const doc = form.get('document');
                tgCalls.push({
                    method,
                    chatId: form.get('chat_id'),
                    filename: doc?.name,
                    content: await doc.text(),
                    caption: form.get('caption')
                });
            } else {
                tgCalls.push({ method, body: JSON.parse(init.body || '{}') });
            }
            return makeJsonResponse({ ok: true, result: { message_id: tgCalls.length } });
        },
        watchIntervalMs: 10,
        watchMaxAttempts: 5
    });

    try {
        await mockBot.handleMessage({
            chat: { id: 555 },
            from: { id: 555 },
            text: '/beli tri'
        });

        // Must fail once on n1 and succeed once on n2 (never >2 attempts)
        assert.equal(orderAttempts.length, 2);
        assert.equal(orderAttempts[0].msisdn, '628971000001');
        assert.equal(orderAttempts[1].msisdn, '628971000002');
        assert.equal(orderAttempts[1].email, 'auto1@mail.example.test');

        // Wait briefly for the 10ms watcher to see status=2 -> status=4 -> delivery
        for (let i = 0; i < 30 && mockBot.activeWatchers.size > 0; i += 1) {
            await new Promise((r) => setTimeout(r, 15));
        }
        assert.equal(mockBot.activeWatchers.size, 0);

        const photoSends = tgCalls.filter((c) => c.method === 'sendPhoto');
        assert.equal(photoSends.length, 2);
        assert.equal(photoSends[0].filename, 'qris-628971000002.png');
        assert.ok(photoSends[0].caption.includes('QRIS Rp1'));
        assert.equal(photoSends[1].filename, 'esim-628971000002.png');
        assert.ok(photoSends[1].caption.includes('Lunas'));
        assert.ok(photoSends[1].caption.includes('LPA:1$smdp.auto$ACT-AUTO'));

        const docSends = tgCalls.filter((c) => c.method === 'sendDocument');
        assert.equal(docSends.length, 1);
        assert.equal(docSends[0].filename, '628971000002.txt');
        assert.equal(docSends[0].content.trim(), '628971000002|auto1@mail.example.test|zm-tok-1');

        // After Telegram confirms QR + .txt delivery, VPS output files are automatically removed
        assert.deepEqual(readdirSync(outDir), []);
    } finally {
        mockBot.stopPolling();
        rmSync(outDir, { recursive: true, force: true });
    }
});

test('config.js resolves TELEGRAM_CHAT_ID explicitly or falls back to first TELEGRAM_ALLOWED_IDS', () => {
    const dir = mkdtempSync(join(tmpdir(), 'esim-chatid-'));
    const prevToken = process.env.TELEGRAM_BOT_TOKEN;
    const prevChatId = process.env.TELEGRAM_CHAT_ID;
    const prevAllowed = process.env.TELEGRAM_ALLOWED_IDS;

    try {
        delete process.env.TELEGRAM_BOT_TOKEN;
        delete process.env.TELEGRAM_CHAT_ID;
        delete process.env.TELEGRAM_ALLOWED_IDS;

        writeFileSync(
            join(dir, '.env'),
            'TELEGRAM_BOT_TOKEN=tok-test\nTELEGRAM_ALLOWED_IDS=111222,333444\n',
            'utf8'
        );
        const cfgFallback = loadConfig(dir);
        assert.equal(cfgFallback.telegramChatId, '111222');

        delete process.env.TELEGRAM_CHAT_ID;
        process.env.TELEGRAM_ALLOWED_IDS = '111222,333444';
        writeFileSync(
            join(dir, '.env'),
            'TELEGRAM_BOT_TOKEN=tok-test\nTELEGRAM_CHAT_ID=999888\nTELEGRAM_ALLOWED_IDS=111222,333444\n',
            'utf8'
        );
        const cfgExplicit = loadConfig(dir);
        assert.equal(cfgExplicit.telegramChatId, '999888');
    } finally {
        if (prevToken === undefined) delete process.env.TELEGRAM_BOT_TOKEN;
        else process.env.TELEGRAM_BOT_TOKEN = prevToken;
        if (prevChatId === undefined) delete process.env.TELEGRAM_CHAT_ID;
        else process.env.TELEGRAM_CHAT_ID = prevChatId;
        if (prevAllowed === undefined) delete process.env.TELEGRAM_ALLOWED_IDS;
        else process.env.TELEGRAM_ALLOWED_IDS = prevAllowed;
        rmSync(dir, { recursive: true, force: true });
    }
});

test('autoOrder.js parseCliArgs & normalizeTargetCount parse flags and enforce 1..MAX_AUTO_TARGET and 1..MAX_AUTO_WORKERS', () => {
    assert.deepEqual(
        parseCliArgs(['--auto', '--operator', 'im3', '--target', '3', '--terms', '2026']),
        {
            auto: true,
            operator: 'im3',
            target: 3,
            workers: DEFAULT_AUTO_WORKERS,
            terms: '2026',
            help: false
        }
    );

    assert.equal(DEFAULT_AUTO_WORKERS, 4);
    assert.equal(MAX_AUTO_WORKERS, 4);
    assert.equal(MAX_AUTO_TARGET, 400);
    assert.equal(parseCliArgs(['--auto', '--target=400']).target, 400);
    assert.equal(parseCliArgs(['--auto', '--target=999']).target, MAX_AUTO_TARGET);
    assert.equal(parseCliArgs(['--workers', '2']).workers, 2);
    assert.equal(parseCliArgs(['-w', '3']).workers, 3);
    assert.equal(parseCliArgs(['--workers=10']).workers, MAX_AUTO_WORKERS);
    assert.equal(normalizeTargetCount('5'), 5);
    assert.equal(normalizeWorkerCount('4'), 4);
    assert.throws(() => parseCliArgs(['--target', '0']), /Target harus/);
    assert.throws(() => parseCliArgs(['--workers', '0']), /Worker harus/);
    assert.throws(() => parseCliArgs(['--unknown']), /Argumen tidak dikenal/);
});

test('autoOrder.js runAutoOrderTarget creates sequential target orders, sends Telegram QR, and writes nomor-email.txt', async () => {
    const outDir = mkdtempSync(join(tmpdir(), 'esim-autotarget-'));
    const qrisDataUrl = `data:image/png;base64,${Buffer.from('qris-seq').toString('base64')}`;
    const installDataUrl = `data:image/png;base64,${Buffer.from('esim-seq').toString('base64')}`;

    const events = [];
    const tgSentPhotos = [];
    let mailboxSeq = 0;
    const statusChecksByCode = new Map();

    const telegramApi = createTelegramApi({
        botToken: '12345:test-token',
        fetchFn: async (url, init = {}) => {
            const method = url.split('/').pop();
            if (method === 'sendPhoto') {
                const form = init.body;
                tgSentPhotos.push({
                    chatId: form.get('chat_id'),
                    filename: form.get('photo')?.name,
                    caption: form.get('caption')
                });
            }
            return makeJsonResponse({ ok: true, result: { message_id: tgSentPhotos.length + 1 } });
        }
    });

    const zaymail = {
        createAddress: async () => {
            mailboxSeq += 1;
            events.push(`zaymail:${mailboxSeq}`);
            return {
                id: `mb-${mailboxSeq}`,
                address: `t${mailboxSeq}@mail.example.test`,
                token: `tok-${mailboxSeq}`
            };
        }
    };

    const esim = {
        fetchQuote: async ({ operator }) => {
            const msisdn = `62897111000${mailboxSeq}`;
            return {
                operator,
                total: 1,
                method: 'QRIS',
                methodId: '117',
                numbers: [{ id: `id-${mailboxSeq}`, msisdn }]
            };
        },
        createOrder: async ({ operator, msisdn, email }) => {
            const seq = mailboxSeq;
            events.push(`order:${seq}`);
            return {
                id: `ord-seq-${seq}`,
                operator,
                orderCode: `ref-seq-${seq}`,
                msisdn,
                email,
                amount: 1,
                qrisDataUrl
            };
        },
        checkOrderStatus: async ({ orderCode }) => {
            const count = (statusChecksByCode.get(orderCode) || 0) + 1;
            statusChecksByCode.set(orderCode, count);
            return count === 1
                ? { status: 2, label: 'menunggu pembayaran' }
                : { status: 4, label: 'pembayaran dikonfirmasi' };
        },
        fetchOrderDelivery: async ({ orderCode }) => {
            events.push(`delivery:${orderCode}`);
            return {
                status: 4,
                installationDataUrl: installDataUrl,
                activationCode: `ACT-${orderCode}`,
                lpa: `LPA:1$smdp$${orderCode}`
            };
        }
    };

    try {
        const result = await runAutoOrderTarget({
            esim,
            zaymail,
            outputDir: outDir,
            telegramApi,
            telegramChatId: '777000',
            operator: 'tri',
            terms: '2026',
            target: 2,
            pollIntervalMs: 5,
            maxWaitMs: 500,
            log: () => {}
        });

        assert.equal(result.stopReason, 'completed');
        assert.equal(result.completedCount, 2);

        // Must strictly complete target 1 delivery before creating target 2 order
        assert.deepEqual(events, [
            'zaymail:1',
            'order:1',
            'delivery:ref-seq-1',
            'zaymail:2',
            'order:2',
            'delivery:ref-seq-2'
        ]);

        assert.deepEqual(
            tgSentPhotos.map((p) => p.filename),
            [
                'qris-628971110001.png',
                'esim-628971110001.png',
                'qris-628971110002.png',
                'esim-628971110002.png'
            ]
        );
        assert.equal(tgSentPhotos[0].chatId, '777000');

        const { nomorEmailTxt } = getStoragePaths(outDir);
        const lines = readFileSync(nomorEmailTxt, 'utf8').trim().split('\n');
        // storage.js prepends newest orders first (orders.unshift)
        assert.deepEqual(lines, [
            '628971110002|t2@mail.example.test|tok-2',
            '628971110001|t1@mail.example.test|tok-1'
        ]);
    } finally {
        rmSync(outDir, { recursive: true, force: true });
    }
});

test('autoOrder.js runAutoOrderTarget stops early on timeout without starting target 2', async () => {
    const outDir = mkdtempSync(join(tmpdir(), 'esim-autotimeout-'));
    const qrisDataUrl = `data:image/png;base64,${Buffer.from('qris-to').toString('base64')}`;

    let zaymailCalls = 0;
    let createOrderCalls = 0;
    const tgMessages = [];

    const telegramApi = createTelegramApi({
        botToken: '12345:test-token',
        fetchFn: async (url, init = {}) => {
            const method = url.split('/').pop();
            if (method === 'sendMessage') {
                tgMessages.push(JSON.parse(init.body || '{}'));
            }
            return makeJsonResponse({ ok: true, result: { message_id: 1 } });
        }
    });

    try {
        const result = await runAutoOrderTarget({
            esim: {
                fetchQuote: async ({ operator }) => ({
                    operator,
                    total: 1,
                    method: 'QRIS',
                    methodId: '117',
                    numbers: [{ id: 'n-to', msisdn: '628970000999' }]
                }),
                createOrder: async ({ operator, msisdn, email }) => {
                    createOrderCalls += 1;
                    return {
                        id: 'ord-to-1',
                        operator,
                        orderCode: 'ref-to-1',
                        msisdn,
                        email,
                        amount: 1,
                        qrisDataUrl
                    };
                },
                checkOrderStatus: async () => ({ status: 2, label: 'menunggu pembayaran' }),
                fetchOrderDelivery: async () => {
                    throw new Error('Should not fetch delivery while unpaid');
                }
            },
            zaymail: {
                createAddress: async () => {
                    zaymailCalls += 1;
                    return {
                        id: 'mb-to',
                        address: 'to@mail.example.test',
                        token: 'tok-to'
                    };
                }
            },
            outputDir: outDir,
            telegramApi,
            telegramChatId: '777000',
            operator: 'tri',
            target: 2,
            pollIntervalMs: 5,
            maxWaitMs: 25,
            log: () => {}
        });

        assert.equal(result.stopReason, 'timeout');
        assert.equal(result.completedCount, 0);
        assert.equal(zaymailCalls, 1);
        assert.equal(createOrderCalls, 1);
        assert.ok(tgMessages.some((m) => m.text.includes('Batas waktu tunggu')));

        const { nomorEmailTxt } = getStoragePaths(outDir);
        assert.equal(readFileSync(nomorEmailTxt, 'utf8'), '');
    } finally {
        rmSync(outDir, { recursive: true, force: true });
    }
});

test('autoOrder.js runAutoOrderTarget runs 4 concurrent workers with distinct numbers and advances across targets', async () => {
    const outDir = mkdtempSync(join(tmpdir(), 'esim-w4-'));
    const qrisDataUrl = `data:image/png;base64,${Buffer.from('qris-w4').toString('base64')}`;
    const installDataUrl = `data:image/png;base64,${Buffer.from('esim-w4').toString('base64')}`;

    const pool = Array.from({ length: 8 }, (_, idx) => ({
        id: `pool-id-${idx + 1}`,
        msisdn: `62897888000${idx + 1}`
    }));

    let mailboxSeq = 0;
    let orderSeq = 0;
    const createdMsisdns = [];
    const activeOrders = new Set();
    let maxActive = 0;
    const statusChecksByCode = new Map();
    const tgSentPhotos = [];
    let tgInFlight = 0;
    let tgMaxInFlight = 0;

    const telegramApi = createTelegramApi({
        botToken: '12345:test-token',
        fetchFn: async (url, init = {}) => {
            const method = url.split('/').pop();
            tgInFlight += 1;
            tgMaxInFlight = Math.max(tgMaxInFlight, tgInFlight);
            await new Promise((r) => setTimeout(r, 2));
            try {
                if (method === 'sendPhoto') {
                    const form = init.body;
                    tgSentPhotos.push({
                        filename: form.get('photo')?.name,
                        caption: form.get('caption')
                    });
                }
                return makeJsonResponse({ ok: true, result: { message_id: tgSentPhotos.length + 1 } });
            } finally {
                tgInFlight -= 1;
            }
        }
    });

    const esim = {
        fetchQuote: async ({ operator }) => {
            await new Promise((r) => setTimeout(r, 3));
            return {
                operator,
                total: 1,
                method: 'QRIS',
                methodId: '117',
                numbers: pool
            };
        },
        createOrder: async ({ operator, msisdn, email }) => {
            orderSeq += 1;
            const code = `ref-w4-${orderSeq}`;
            createdMsisdns.push(msisdn);
            activeOrders.add(code);
            maxActive = Math.max(maxActive, activeOrders.size);
            return {
                id: `ord-w4-${orderSeq}`,
                operator,
                orderCode: code,
                msisdn,
                email,
                amount: 1,
                qrisDataUrl
            };
        },
        checkOrderStatus: async ({ orderCode }) => {
            maxActive = Math.max(maxActive, activeOrders.size);
            const count = (statusChecksByCode.get(orderCode) || 0) + 1;
            statusChecksByCode.set(orderCode, count);
            return count === 1
                ? { status: 2, label: 'menunggu pembayaran' }
                : { status: 4, label: 'pembayaran dikonfirmasi' };
        },
        fetchOrderDelivery: async ({ orderCode }) => {
            activeOrders.delete(orderCode);
            return {
                status: 4,
                installationDataUrl: installDataUrl,
                activationCode: `ACT-${orderCode}`,
                lpa: `LPA:1$smdp$${orderCode}`
            };
        }
    };

    const zaymail = {
        createAddress: async () => {
            mailboxSeq += 1;
            return {
                id: `mb-w4-${mailboxSeq}`,
                address: `w${mailboxSeq}@mail.example.test`,
                token: `tok-w4-${mailboxSeq}`
            };
        }
    };

    try {
        const result = await runAutoOrderTarget({
            esim,
            zaymail,
            outputDir: outDir,
            telegramApi,
            telegramChatId: '777000',
            operator: 'tri',
            terms: '2026',
            target: 6,
            workers: 4,
            pollIntervalMs: 15,
            maxWaitMs: 1000,
            log: () => {}
        });

        assert.equal(result.stopReason, 'completed');
        assert.equal(result.workerCount, 4);
        assert.equal(result.completedCount, 6);
        assert.equal(maxActive, 4);
        assert.equal(tgMaxInFlight, 1);

        assert.equal(createdMsisdns.length, 6);
        assert.equal(new Set(createdMsisdns).size, 6);

        assert.equal(tgSentPhotos.length, 12);
        assert.ok(tgSentPhotos.some((p) => p.caption.includes('[W4 ')));

        const { nomorEmailTxt } = getStoragePaths(outDir);
        const lines = readFileSync(nomorEmailTxt, 'utf8').trim().split('\n');
        assert.equal(lines.length, 6);
        assert.equal(new Set(lines.map((l) => l.split('|')[0])).size, 6);
    } finally {
        rmSync(outDir, { recursive: true, force: true });
    }
});

test('autoOrder.js runAutoOrderTarget halts new targets on worker error while finishing in-flight active QRIS orders', async () => {
    const outDir = mkdtempSync(join(tmpdir(), 'esim-w4-partial-'));
    const qrisDataUrl = `data:image/png;base64,${Buffer.from('qris-p').toString('base64')}`;
    const installDataUrl = `data:image/png;base64,${Buffer.from('esim-p').toString('base64')}`;

    const pool = Array.from({ length: 8 }, (_, idx) => ({
        id: `pid-${idx + 1}`,
        msisdn: `62897999000${idx + 1}`
    }));

    let zaymailCalls = 0;
    let orderSeq = 0;
    const statusChecks = new Map();
    const tgMessages = [];

    const telegramApi = createTelegramApi({
        botToken: '12345:test-token',
        fetchFn: async (url, init = {}) => {
            const method = url.split('/').pop();
            if (method === 'sendMessage') {
                tgMessages.push(JSON.parse(init.body || '{}'));
            }
            return makeJsonResponse({ ok: true, result: { message_id: 1 } });
        }
    });

    try {
        const result = await runAutoOrderTarget({
            esim: {
                fetchQuote: async ({ operator }) => ({
                    operator,
                    total: 1,
                    method: 'QRIS',
                    methodId: '117',
                    numbers: pool
                }),
                createOrder: async ({ operator, msisdn, email }) => {
                    if (email === 'p2@mail.example.test') {
                        throw new ApiError('Kuota nomor tidak tersedia', 400);
                    }
                    orderSeq += 1;
                    return {
                        id: `ord-p-${orderSeq}`,
                        operator,
                        orderCode: `ref-p-${orderSeq}`,
                        msisdn,
                        email,
                        amount: 1,
                        qrisDataUrl
                    };
                },
                checkOrderStatus: async ({ orderCode }) => {
                    const count = (statusChecks.get(orderCode) || 0) + 1;
                    statusChecks.set(orderCode, count);
                    return count === 1
                        ? { status: 2, label: 'menunggu pembayaran' }
                        : { status: 4, label: 'pembayaran dikonfirmasi' };
                },
                fetchOrderDelivery: async ({ orderCode }) => ({
                    status: 4,
                    installationDataUrl: installDataUrl,
                    activationCode: `ACT-${orderCode}`,
                    lpa: `LPA:1$smdp$${orderCode}`
                })
            },
            zaymail: {
                createAddress: async () => {
                    zaymailCalls += 1;
                    return {
                        id: `mb-p-${zaymailCalls}`,
                        address: `p${zaymailCalls}@mail.example.test`,
                        token: `tok-p-${zaymailCalls}`
                    };
                }
            },
            outputDir: outDir,
            telegramApi,
            telegramChatId: '777000',
            operator: 'tri',
            target: 6,
            workers: 4,
            pollIntervalMs: 15,
            maxWaitMs: 500,
            log: () => {}
        });

        assert.equal(result.stopReason, 'error');
        assert.equal(result.completedCount, 3);
        assert.equal(zaymailCalls, 4);
        assert.ok(tgMessages.some((m) => m.text.includes('Auto order berhenti')));

        const { nomorEmailTxt } = getStoragePaths(outDir);
        const lines = readFileSync(nomorEmailTxt, 'utf8').trim().split('\n');
        assert.equal(lines.length, 3);
    } finally {
        rmSync(outDir, { recursive: true, force: true });
    }
});

test('telegram.js /target 4 runs 4 parallel workers, sends QRIS & eSIM QRs, saves output, and sends summary', async () => {
    const outDir = mkdtempSync(join(tmpdir(), 'esim-tg-target-'));
    const qrisDataUrl = `data:image/png;base64,${Buffer.from('qris-tg4').toString('base64')}`;
    const installDataUrl = `data:image/png;base64,${Buffer.from('esim-tg4').toString('base64')}`;

    const pool = Array.from({ length: 6 }, (_, idx) => ({
        id: `tg4-id-${idx + 1}`,
        msisdn: `62897777000${idx + 1}`
    }));

    const tgCalls = [];
    let mailboxSeq = 0;
    let orderSeq = 0;
    const statusChecks = new Map();

    const bot = createTelegramBot({
        config: {
            outputDir: outDir,
            telegramBotToken: '12345:tg-target-tok',
            telegramAllowedIds: new Set(['555'])
        },
        zaymail: {
            createAddress: async () => {
                mailboxSeq += 1;
                return {
                    id: `mb-tg4-${mailboxSeq}`,
                    address: `tg4-${mailboxSeq}@mail.example.test`,
                    token: `tok-tg4-${mailboxSeq}`
                };
            }
        },
        esim: {
            fetchQuote: async ({ operator }) => ({
                operator,
                total: 1,
                method: 'QRIS',
                methodId: '117',
                numbers: pool
            }),
            createOrder: async ({ operator, msisdn, email }) => {
                orderSeq += 1;
                return {
                    id: `ord-tg4-${orderSeq}`,
                    operator,
                    orderCode: `ref-tg4-${orderSeq}`,
                    msisdn,
                    email,
                    amount: 1,
                    qrisDataUrl
                };
            },
            checkOrderStatus: async ({ orderCode }) => {
                const count = (statusChecks.get(orderCode) || 0) + 1;
                statusChecks.set(orderCode, count);
                return count === 1
                    ? { status: 2, label: 'menunggu pembayaran' }
                    : { status: 4, label: 'pembayaran dikonfirmasi' };
            },
            fetchOrderDelivery: async ({ orderCode }) => ({
                status: 4,
                installationDataUrl: installDataUrl,
                activationCode: `ACT-${orderCode}`,
                lpa: `LPA:1$smdp$${orderCode}`
            })
        },
        fetchFn: async (url, init = {}) => {
            const method = url.split('/').pop();
            if (method === 'sendPhoto') {
                const form = init.body;
                tgCalls.push({
                    method,
                    chatId: form.get('chat_id'),
                    filename: form.get('photo')?.name,
                    caption: form.get('caption')
                });
            } else if (method === 'sendDocument') {
                const form = init.body;
                const doc = form.get('document');
                tgCalls.push({
                    method,
                    chatId: form.get('chat_id'),
                    filename: doc?.name,
                    content: await doc.text(),
                    caption: form.get('caption')
                });
            } else {
                tgCalls.push({ method, body: JSON.parse(init.body || '{}') });
            }
            return makeJsonResponse({ ok: true, result: { message_id: tgCalls.length } });
        },
        targetPollIntervalMs: 10,
        targetMaxWaitMs: 500
    });

    try {
        await bot.handleMessage({
            chat: { id: 555 },
            from: { id: 555 },
            text: '/target 4'
        });

        const activeRun = bot.activeTargetRuns.get('555');
        assert.ok(activeRun);
        await activeRun.promise;
        assert.equal(bot.activeTargetRuns.size, 0);

        const photoSends = tgCalls.filter((c) => c.method === 'sendPhoto');
        assert.equal(photoSends.length, 8);
        assert.equal(photoSends.filter((p) => p.filename.startsWith('qris-')).length, 4);
        const esimPhotos = photoSends.filter((p) => p.filename.startsWith('esim-'));
        assert.equal(esimPhotos.length, 4);
        assert.ok(esimPhotos.every((p) => p.caption.includes('Lunas')));

        const docSends = tgCalls.filter((c) => c.method === 'sendDocument');
        assert.equal(docSends.length, 5);
        const instantDocs = docSends.filter((d) => d.filename !== 'hasil-tri-4.txt');
        assert.equal(instantDocs.length, 4);
        assert.ok(instantDocs.every((d) => d.content.trim().includes('|tg4-')));

        const summaryDoc = docSends.find((d) => d.filename === 'hasil-tri-4.txt');
        assert.ok(summaryDoc);
        assert.ok(summaryDoc.caption.includes('Selesai: 4/4 (completed)'));
        const docLines = summaryDoc.content.trim().split('\n');
        assert.equal(docLines.length, 4);
        assert.equal(new Set(docLines.map((l) => l.split('|')[0])).size, 4);

        const textMsgs = tgCalls.filter((c) => c.method === 'sendMessage').map((m) => m.body.text);
        assert.ok(textMsgs.some((t) => t.includes('Auto order TRI: 4 target, 4 worker')));

        // All output files on VPS must be cleaned up after Telegram delivery
        assert.deepEqual(readdirSync(outDir), []);
    } finally {
        bot.stopPolling();
        rmSync(outDir, { recursive: true, force: true });
    }
});

test('telegram.js /stop aborts active /target run in chat and /id reports Chat ID', async () => {
    const outDir = mkdtempSync(join(tmpdir(), 'esim-tg-stop-'));
    const qrisDataUrl = `data:image/png;base64,${Buffer.from('qris-stop').toString('base64')}`;
    const tgMessages = [];

    const bot = createTelegramBot({
        config: {
            outputDir: outDir,
            telegramBotToken: '12345:tg-stop-tok',
            telegramAllowedIds: new Set(['555'])
        },
        zaymail: {
            createAddress: async () => ({
                id: 'mb-stop',
                address: 'stop@mail.example.test',
                token: 'tok-stop'
            })
        },
        esim: {
            fetchQuote: async ({ operator }) => ({
                operator,
                total: 1,
                method: 'QRIS',
                methodId: '117',
                numbers: [{ id: 'id-stop', msisdn: '628976660001' }]
            }),
            createOrder: async ({ operator, msisdn, email }) => ({
                id: 'ord-stop-1',
                operator,
                orderCode: 'ref-stop-1',
                msisdn,
                email,
                amount: 1,
                qrisDataUrl
            }),
            checkOrderStatus: async () => ({ status: 2, label: 'menunggu pembayaran' }),
            fetchOrderDelivery: async () => {
                throw new Error('Should not deliver when stopped');
            }
        },
        fetchFn: async (url, init = {}) => {
            const method = url.split('/').pop();
            if (method === 'sendMessage') {
                tgMessages.push(JSON.parse(init.body || '{}'));
            }
            return makeJsonResponse({ ok: true, result: { message_id: tgMessages.length + 1 } });
        },
        targetPollIntervalMs: 25,
        targetMaxWaitMs: 2000
    });

    try {
        await bot.handleMessage({
            chat: { id: 555 },
            from: { id: 999 },
            text: '/id'
        });
        // Unlisted userId shouldn't pass unless chatId matches: chatId 555 is allowed
        assert.ok(tgMessages.some((m) => m.text === 'Chat ID: 555\nUser ID: 999'));

        await bot.handleMessage({
            chat: { id: 555 },
            from: { id: 555 },
            text: '/target 1'
        });
        const activeRun = bot.activeTargetRuns.get('555');
        assert.ok(activeRun);

        await new Promise((r) => setTimeout(r, 15));
        await bot.handleMessage({
            chat: { id: 555 },
            from: { id: 555 },
            text: '/stop'
        });

        await activeRun.promise;
        assert.equal(bot.activeTargetRuns.size, 0);
        assert.ok(tgMessages.some((m) => m.text.includes('Menghentikan proses /target')));
        assert.ok(tgMessages.some((m) => m.text.includes('Selesai: 0/1 (aborted)')));
    } finally {
        bot.stopPolling();
        rmSync(outDir, { recursive: true, force: true });
    }
});

test('telegram.js inline menu, target presets, custom target prompt, and stop callback work end-to-end', async () => {
    const outDir = mkdtempSync(join(tmpdir(), 'esim-tg-menu-'));
    const qrisDataUrl = `data:image/png;base64,${Buffer.from('qris-menu').toString('base64')}`;
    const installDataUrl = `data:image/png;base64,${Buffer.from('esim-menu').toString('base64')}`;

    const pool = Array.from({ length: 8 }, (_, idx) => ({
        id: `m-id-${idx + 1}`,
        msisdn: `62897555000${idx + 1}`
    }));

    const tgCalls = [];
    let mailboxSeq = 0;
    let orderSeq = 0;
    let pauseStatus = false;
    const statusChecks = new Map();

    const bot = createTelegramBot({
        config: {
            outputDir: outDir,
            telegramBotToken: '12345:tg-menu-tok',
            telegramAllowedIds: new Set(['555'])
        },
        zaymail: {
            createAddress: async () => {
                mailboxSeq += 1;
                return {
                    id: `mb-m-${mailboxSeq}`,
                    address: `m${mailboxSeq}@mail.example.test`,
                    token: `tok-m-${mailboxSeq}`
                };
            }
        },
        esim: {
            fetchQuote: async ({ operator }) => ({
                operator,
                total: 1,
                method: 'QRIS',
                methodId: '117',
                numbers: pool
            }),
            createOrder: async ({ operator, msisdn, email, terms }) => {
                orderSeq += 1;
                return {
                    id: `ord-m-${orderSeq}`,
                    operator,
                    orderCode: `ref-m-${orderSeq}`,
                    msisdn,
                    email,
                    terms,
                    amount: 1,
                    qrisDataUrl
                };
            },
            checkOrderStatus: async ({ orderCode }) => {
                if (pauseStatus) {
                    return { status: 2, label: 'menunggu pembayaran' };
                }
                const count = (statusChecks.get(orderCode) || 0) + 1;
                statusChecks.set(orderCode, count);
                return count === 1
                    ? { status: 2, label: 'menunggu pembayaran' }
                    : { status: 4, label: 'pembayaran dikonfirmasi' };
            },
            fetchOrderDelivery: async ({ orderCode }) => ({
                status: 4,
                installationDataUrl: installDataUrl,
                activationCode: `ACT-${orderCode}`,
                lpa: `LPA:1$smdp$${orderCode}`
            })
        },
        fetchFn: async (url, init = {}) => {
            const method = url.split('/').pop();
            if (method === 'sendPhoto') {
                const form = init.body;
                tgCalls.push({
                    method,
                    filename: form.get('photo')?.name,
                    caption: form.get('caption')
                });
            } else if (method === 'sendDocument') {
                const form = init.body;
                const doc = form.get('document');
                tgCalls.push({
                    method,
                    filename: doc?.name,
                    caption: form.get('caption'),
                    content: await doc.text(),
                    reply_markup: JSON.parse(form.get('reply_markup') || 'null')
                });
            } else {
                tgCalls.push({ method, body: JSON.parse(init.body || '{}') });
            }
            return makeJsonResponse({ ok: true, result: { message_id: tgCalls.length } });
        },
        targetPollIntervalMs: 10,
        targetMaxWaitMs: 500
    });

    const msgCalls = () => tgCalls.filter((c) => c.method === 'sendMessage').map((c) => c.body);
    const docCalls = () => tgCalls.filter((c) => c.method === 'sendDocument');

    try {
        // 1. /start sends clean main menu inline keyboard (no emojis / slop)
        await bot.handleMessage({ chat: { id: 555 }, from: { id: 555 }, text: '/start' });
        const startMsg = msgCalls().at(-1);
        const startButtonObjs = startMsg.reply_markup.inline_keyboard.flat();
        const startButtons = startButtonObjs.map((b) => b.callback_data);
        assert.ok(startButtons.includes('menu:tgt:tri'));
        assert.ok(startButtons.includes('qa:tri'));
        assert.ok(startButtons.includes('act:list'));
        assert.ok(startButtons.includes('act:stop'));
        assert.ok(startButtons.includes('act:flush'));
        assert.ok(!startButtonObjs.some((b) => /\p{Extended_Pictographic}/u.test(b.text)));

        // 2. Clicking menu:tgt:tri sends target preset buttons 4..400 + custom
        await bot.handleCallback({
            id: 'cb-1',
            message: { chat: { id: 555 } },
            from: { id: 555 },
            data: 'menu:tgt:tri'
        });
        const presetMsg = msgCalls().at(-1);
        const presetButtons = presetMsg.reply_markup.inline_keyboard.flat().map((b) => b.callback_data);
        assert.ok(presetButtons.includes('tg:tri:4:4'));
        assert.ok(presetButtons.includes('tg:tri:400:4'));
        assert.ok(presetButtons.includes('tgc:tri'));

        // 3. Clicking tg:tri:4:4 launches 4 parallel workers, sends instant + summary .txt, & cleans outDir
        await bot.handleCallback({
            id: 'cb-2',
            message: { chat: { id: 555 } },
            from: { id: 555 },
            data: 'tg:tri:4:4'
        });
        assert.ok(msgCalls().some((m) => m.reply_markup?.inline_keyboard?.flat()?.some((b) => b.callback_data === 'act:stop')));
        const run1 = bot.activeTargetRuns.get('555');
        assert.ok(run1);
        await run1.promise;

        const finishDoc = docCalls().at(-1);
        assert.equal(finishDoc.filename, 'hasil-tri-4.txt');
        assert.ok(finishDoc.caption.includes('Selesai: 4/4 (completed)'));
        assert.ok(finishDoc.reply_markup?.inline_keyboard?.flat()?.some((b) => b.callback_data === 'menu:home'));
        assert.deepEqual(readdirSync(outDir), []);

        // 4. Clicking tgc:im3 prompts custom input, then plain text "2 2 2026" launches IM3 target=2 workers=2 terms=2026
        await bot.handleCallback({
            id: 'cb-3',
            message: { chat: { id: 555 } },
            from: { id: 555 },
            data: 'tgc:im3'
        });
        await bot.handleMessage({ chat: { id: 555 }, from: { id: 555 }, text: '2 2 2026' });
        const run2 = bot.activeTargetRuns.get('555');
        assert.ok(run2);
        const res2 = await run2.promise;
        assert.equal(res2.operator, 'im3');
        assert.equal(res2.targetCount, 2);
        assert.equal(res2.workerCount, 2);
        assert.equal(res2.terms, '2026');
        assert.equal(res2.completedCount, 2);
        assert.deepEqual(readdirSync(outDir), []);

        // 5. Clicking act:stop cancels an active run & cleans temporary QRIS files
        pauseStatus = true;
        await bot.handleCallback({
            id: 'cb-4',
            message: { chat: { id: 555 } },
            from: { id: 555 },
            data: 'tg:tri:4:4'
        });
        const run3 = bot.activeTargetRuns.get('555');
        assert.ok(run3);
        await new Promise((r) => setTimeout(r, 15));
        await bot.handleCallback({
            id: 'cb-5',
            message: { chat: { id: 555 } },
            from: { id: 555 },
            data: 'act:stop'
        });
        const res3 = await run3.promise;
        assert.equal(res3.stopReason, 'aborted');
        assert.deepEqual(readdirSync(outDir), []);
    } finally {
        bot.stopPolling();
        rmSync(outDir, { recursive: true, force: true });
    }
});

test('autoOrder.js deleteAfterSend keeps paid order data intact if Telegram photo delivery fails', async () => {
    const outDir = mkdtempSync(join(tmpdir(), 'esim-keep-on-tg-fail-'));
    const qrisDataUrl = `data:image/png;base64,${Buffer.from('qris-k').toString('base64')}`;
    const installDataUrl = `data:image/png;base64,${Buffer.from('esim-k').toString('base64')}`;

    const telegramApi = createTelegramApi({
        botToken: '12345:test-token',
        fetchFn: async (url, init = {}) => {
            const method = url.split('/').pop();
            if (method === 'sendPhoto') {
                const filename = init.body.get('photo')?.name || '';
                if (filename.startsWith('esim-')) {
                    return makeJsonResponse({ ok: false, description: 'Telegram network error' }, 502);
                }
            }
            return makeJsonResponse({ ok: true, result: { message_id: 1 } });
        }
    });

    let checks = 0;
    try {
        const res = await runAutoOrderTarget({
            esim: {
                fetchQuote: async ({ operator }) => ({
                    operator,
                    total: 1,
                    method: 'QRIS',
                    methodId: '117',
                    numbers: [{ id: 'k-1', msisdn: '628971234567' }]
                }),
                createOrder: async ({ operator, msisdn, email }) => ({
                    id: 'ord-k-1',
                    operator,
                    orderCode: 'ref-k-1',
                    msisdn,
                    email,
                    amount: 1,
                    qrisDataUrl
                }),
                checkOrderStatus: async () => {
                    checks += 1;
                    return checks === 1 ? { status: 2 } : { status: 4 };
                },
                fetchOrderDelivery: async () => ({
                    status: 4,
                    installationDataUrl: installDataUrl,
                    activationCode: 'ACT-K1',
                    lpa: 'LPA:1$smdp$ACT-K1'
                })
            },
            zaymail: {
                createAddress: async () => ({
                    id: 'mb-k-1',
                    address: 'keep@mail.example.test',
                    token: 'tok-k-1'
                })
            },
            outputDir: outDir,
            telegramApi,
            telegramChatId: '777000',
            operator: 'tri',
            target: 1,
            pollIntervalMs: 5,
            maxWaitMs: 300,
            deleteAfterSend: true,
            log: () => {}
        });

        assert.equal(res.completedCount, 1);
        const { nomorEmailTxt } = getStoragePaths(outDir);
        assert.equal(readFileSync(nomorEmailTxt, 'utf8').trim(), '628971234567|keep@mail.example.test|tok-k-1');
        assert.ok(existsSync(join(outDir, 'esim-qr-628971234567.png')));
    } finally {
        rmSync(outDir, { recursive: true, force: true });
    }
});

test('telegram.js /flush and act:flush send stored results file then delete all VPS output files', async () => {
    const outDir = mkdtempSync(join(tmpdir(), 'esim-tg-flush-'));
    const qrisDataUrl = `data:image/png;base64,${Buffer.from('qris-f').toString('base64')}`;
    const installDataUrl = `data:image/png;base64,${Buffer.from('esim-f').toString('base64')}`;

    upsertOrderRecord(outDir, {
        id: 'ord-f1',
        operator: 'tri',
        orderCode: 'ref-f1',
        msisdn: '628970000001',
        email: 'f1@mail.example.test',
        zaymailToken: 'tok-f1',
        lastStatus: 4,
        qrisDataUrl,
        installationDataUrl: installDataUrl
    });
    upsertOrderRecord(outDir, {
        id: 'ord-f2',
        operator: 'tri',
        orderCode: 'ref-f2',
        msisdn: '628970000002',
        email: 'f2@mail.example.test',
        zaymailToken: 'tok-f2',
        lastStatus: 4,
        qrisDataUrl,
        installationDataUrl: installDataUrl
    });

    const tgCalls = [];
    const bot = createTelegramBot({
        config: {
            outputDir: outDir,
            telegramBotToken: '12345:tg-flush-tok',
            telegramAllowedIds: new Set(['555'])
        },
        esim: {},
        zaymail: {},
        fetchFn: async (url, init = {}) => {
            const method = url.split('/').pop();
            if (method === 'sendDocument') {
                const doc = init.body.get('document');
                tgCalls.push({
                    method,
                    filename: doc?.name,
                    content: await doc.text(),
                    caption: init.body.get('caption')
                });
            } else {
                tgCalls.push({ method, body: JSON.parse(init.body || '{}') });
            }
            return makeJsonResponse({ ok: true, result: { message_id: tgCalls.length } });
        }
    });

    try {
        assert.ok(readdirSync(outDir).length >= 5);
        await bot.handleCallback({
            id: 'cb-flush',
            message: { chat: { id: 555 } },
            from: { id: 555 },
            data: 'act:flush'
        });

        const docs = tgCalls.filter((c) => c.method === 'sendDocument');
        assert.equal(docs.length, 1);
        assert.equal(docs[0].filename, 'hasil-esim-vps.txt');
        assert.ok(docs[0].content.includes('628970000001|f1@mail.example.test|tok-f1'));
        assert.ok(docs[0].content.includes('628970000002|f2@mail.example.test|tok-f2'));
        assert.deepEqual(readdirSync(outDir), []);

        await bot.handleMessage({ chat: { id: 555 }, from: { id: 555 }, text: '/flush' });
        const msgs = tgCalls.filter((c) => c.method === 'sendMessage').map((m) => m.body.text);
        assert.ok(msgs.some((t) => t.includes('VPS kosong.')));
    } finally {
        bot.stopPolling();
        rmSync(outDir, { recursive: true, force: true });
    }
});

test('autoOrder.js deleteAfterSend keeps paid order data intact if sendDocument fails', async () => {
    const outDir = mkdtempSync(join(tmpdir(), 'esim-keep-on-doc-fail-'));
    const qrisDataUrl = `data:image/png;base64,${Buffer.from('qris-d').toString('base64')}`;
    const installDataUrl = `data:image/png;base64,${Buffer.from('esim-d').toString('base64')}`;

    const telegramApi = createTelegramApi({
        botToken: '12345:test-token',
        fetchFn: async (url) => {
            const method = url.split('/').pop();
            if (method === 'sendDocument') {
                return makeJsonResponse({ ok: false, description: 'Document upload failed' }, 502);
            }
            return makeJsonResponse({ ok: true, result: { message_id: 1 } });
        }
    });

    let checks = 0;
    try {
        const res = await runAutoOrderTarget({
            esim: {
                fetchQuote: async ({ operator }) => ({
                    operator,
                    total: 1,
                    method: 'QRIS',
                    methodId: '117',
                    numbers: [{ id: 'd-1', msisdn: '628971234568' }]
                }),
                createOrder: async ({ operator, msisdn, email }) => ({
                    id: 'ord-d-1',
                    operator,
                    orderCode: 'ref-d-1',
                    msisdn,
                    email,
                    amount: 1,
                    qrisDataUrl
                }),
                checkOrderStatus: async () => {
                    checks += 1;
                    return checks === 1 ? { status: 2 } : { status: 4 };
                },
                fetchOrderDelivery: async () => ({
                    status: 4,
                    installationDataUrl: installDataUrl,
                    activationCode: 'ACT-D1',
                    lpa: 'LPA:1$smdp$ACT-D1'
                })
            },
            zaymail: {
                createAddress: async () => ({
                    id: 'mb-d-1',
                    address: 'keepdoc@mail.example.test',
                    token: 'tok-d-1'
                })
            },
            outputDir: outDir,
            telegramApi,
            telegramChatId: '777000',
            operator: 'tri',
            target: 1,
            pollIntervalMs: 5,
            maxWaitMs: 300,
            deleteAfterSend: true,
            log: () => {}
        });

        assert.equal(res.completedCount, 1);
        const { nomorEmailTxt } = getStoragePaths(outDir);
        assert.equal(readFileSync(nomorEmailTxt, 'utf8').trim(), '628971234568|keepdoc@mail.example.test|tok-d-1');
    } finally {
        rmSync(outDir, { recursive: true, force: true });
    }
});

test('telegram.js supports /inbox with email|token after VPS purge and explains missing purged order on old buttons', async () => {
    const outDir = mkdtempSync(join(tmpdir(), 'esim-tg-direct-inbox-'));
    const tgMsgs = [];
    const seenInboxArgs = [];

    const bot = createTelegramBot({
        config: {
            outputDir: outDir,
            telegramBotToken: '12345:tg-inbox-tok',
            telegramAllowedIds: new Set(['555'])
        },
        esim: {},
        zaymail: {
            getMessages: async (email, token) => {
                seenInboxArgs.push({ email, token });
                return [{ id: 'msg-1', from: 'info@tri.co.id', subject: 'eSIM IOH Aktif', snippet: 'OTP 123456' }];
            },
            getMessageDetail: async (id, email, token) => ({
                id,
                email,
                token,
                text: 'Kode Aktivasi eSIM Anda: 123456'
            })
        },
        fetchFn: async (_url, init = {}) => {
            tgMsgs.push(JSON.parse(init.body || '{}'));
            return makeJsonResponse({ ok: true, result: { message_id: tgMsgs.length } });
        }
    });

    try {
        await bot.handleCallback({
            id: 'cb-old',
            message: { chat: { id: 555 } },
            from: { id: 555 },
            data: 'st:ord-purged'
        });
        assert.ok(tgMsgs.at(-1).text.includes('Data tidak ada di VPS (sudah selesai/dihapus)'));

        await bot.handleMessage({
            chat: { id: 555 },
            from: { id: 555 },
            text: '/inbox 628971995386|zahra@mail.example.test|tok-123'
        });
        assert.deepEqual(seenInboxArgs, [{ email: 'zahra@mail.example.test', token: 'tok-123' }]);
        assert.ok(tgMsgs.at(-1).text.includes('Inbox zahra@mail.example.test (1)'));
        assert.ok(tgMsgs.at(-1).text.includes('Kode Aktivasi eSIM Anda: 123456'));
    } finally {
        bot.stopPolling();
        rmSync(outDir, { recursive: true, force: true });
    }
});

test('autoOrder.js skips fallback retry on 400115 and preserves confirmed lastStatus on delivery', async () => {
    const outDir = mkdtempSync(join(tmpdir(), 'esim-auto400115-'));
    let createCalls = 0;

    try {
        await assert.rejects(
            () =>
                createSingleAutoOrder({
                    esim: {
                        fetchQuote: async () => ({
                            operator: 'tri',
                            total: 1,
                            packageId: 14,
                            packageName: 'Perdana eSIM 5GB',
                            method: 'QRIS',
                            methodId: '117',
                            numbers: [
                                { id: 'n1', msisdn: '6289600000001' },
                                { id: 'n2', msisdn: '6289600000002' }
                            ]
                        }),
                        createOrder: async () => {
                            createCalls += 1;
                            throw new ApiError('Batas pembelian eSIM tercapai (400115).', 400, null, 400115);
                        }
                    },
                    zaymail: {
                        createAddress: async () => ({
                            id: 'mb-limit',
                            address: 'limit@mail.example.test',
                            token: 'tok-limit'
                        })
                    },
                    outputDir: outDir,
                    operator: 'tri'
                }),
            /400115/
        );
        assert.equal(createCalls, 1);

        const qrisUrl = `data:image/png;base64,${SAMPLE_PNG_BASE64}`;
        const installUrl = `data:image/png;base64,${SAMPLE_ESIM_QR_BASE64}`;
        const waitRes = await waitForPaymentAndDelivery({
            esim: {
                checkOrderStatus: async () => ({ status: 4, label: 'pembayaran dikonfirmasi' }),
                fetchOrderDelivery: async () => ({
                    esimStatus: 0,
                    installationDataUrl: installUrl,
                    lpa: 'LPA:1$smdp.example$KEEP',
                    activationCode: 'KEEP'
                })
            },
            outputDir: outDir,
            order: {
                id: 'ord-keep',
                orderCode: 'ref-keep',
                operator: 'tri',
                msisdn: '6289600000003',
                email: 'keep@mail.example.test',
                lastStatus: 2
            },
            qrisDataUrl: qrisUrl,
            pollIntervalMs: 5,
            maxWaitMs: 500
        });
        assert.equal(waitRes.status, 'paid');
        assert.equal(waitRes.order.lastStatus, 4);
    } finally {
        rmSync(outDir, { recursive: true, force: true });
    }
});

test('esimClient.js supports IM3 Rp1 fetchQuote, number fallback, Email OTP, createOrder, checkOrderStatus, and fetchOrderDelivery', async () => {
    assert.equal(deriveContactName('99@mail.example.test', '', 'im3'), 'Pelanggan Indosat');
    assert.equal(
        extractEmailOtpCode(
            '<html><body style="padding:24px;max-width:560px"><h1>Kode Verifikasi OTP IM3 Prabayar</h1><p>Gunakan kode berikut untuk melanjutkan proses verifikasi Anda:</p><p style="font-size:32px">9576</p></body></html>'
        ),
        '9576'
    );
    assert.equal(extractEmailOtpCode('Info promo 2026 IM3. Kode Anda: 4821'), '4821');
    assert.equal(extractEmailOtpCode('Tahun 2026 promo berakhir. Token 7391'), '7391');

    const sampleQrisBase64 = SAMPLE_PNG_BASE64;
    const sampleInstallBase64 = SAMPLE_ESIM_QR_BASE64;
    const calls = [];
    let regEmptyMode = false;
    let createMode = '';
    let im3CreateCalls = 0;
    let im3EsimStatusCalls = 0;

    const esim = createEsimClient({
        im3BaseUrl: 'https://im3shop.ioh.co.id/api',
        fetchFn: async (url, init = {}) => {
            calls.push({ url, init });
            if (url.endsWith('/v3/number/packages/esim')) {
                return makeJsonResponse({
                    packages: [
                        { id: 4230, name: 'Perdana eSIM 3GB+50GB(5G)', value: 35000, disabled: false },
                        { id: 4324, name: 'Perdana eSIM 5GB', value: 1, disabled: false }
                    ]
                });
            }
            if (url.endsWith('/payment/method/ESIMPRE')) {
                assert.equal(init.method, 'POST');
                assert.equal(init.headers['Content-Type'], 'application/json');
                return makeJsonResponse([
                    {
                        key: 'QRIS',
                        show: true,
                        items: [{ key: '117', name_en: 'QRIS', name_ina: 'QRIS' }]
                    }
                ]);
            }
            if (url.includes('/v2/number/pre/reg/4324')) {
                if (regEmptyMode) {
                    return makeJsonResponse({ numbers: [] });
                }
                return makeJsonResponse({
                    numbers: [
                        { id: 6149626, number: '081542832026', price: 0, old_price: 0 },
                        { id: 6149999, number: '081599999999', price: 50000, old_price: 50000 }
                    ]
                });
            }
            if (url.endsWith('/number/esim/prepaid')) {
                return makeJsonResponse({
                    numbers: [{ id: 4191837, number: '081510017092', price: 0 }]
                });
            }
            if (url.endsWith('/otp/email/create')) {
                const body = JSON.parse(init.body);
                if (body.email.endsWith('@blocked.example')) {
                    return makeJsonResponse(
                        { errors: { code: 40113, message: 'Domain not allowed' } },
                        400
                    );
                }
                assert.equal(body.stype, 'ESIMPRE');
                return makeJsonResponse({ otp_session: 'otp-sess-1', timeout: 300, delay: 1800 });
            }
            if (url.endsWith('/otp/email/validate/otp-sess-1')) {
                const body = JSON.parse(init.body);
                if (body.answer !== '9576') {
                    return makeJsonResponse({ valid: false, errors: { code: 40075 } }, 400);
                }
                return makeJsonResponse({ valid: true });
            }
            if (url.endsWith('/order/esim/prepaid/create')) {
                im3CreateCalls += 1;
                if (createMode === '400') {
                    return makeJsonResponse(
                        { errors: { code: 40011, message: 'Number taken' } },
                        400
                    );
                }
                if (createMode === '40111') {
                    return makeJsonResponse(
                        { errors: { code: 40111, message: 'Purchase limit reached' } },
                        400
                    );
                }
                const body = JSON.parse(init.body);
                assert.equal(typeof body.number, 'number');
                assert.equal(body.package, 4324);
                assert.equal(body.sof, '117');
                assert.equal(body.otp_email_session, 'otp-sess-1');
                assert.equal(body.name, 'Pelanggan Indosat');
                assert.equal(body.agent_key, 'utm_campaign:none,utm_medium:,utm_source:direct');
                assert.ok(init.headers['X-Request-ID']);
                return makeJsonResponse({
                    order_code: 'ENC_ORDER%3D%3D',
                    qr_link: sampleQrisBase64,
                    expire: 15,
                    order_date: '2026-11-30T16:40:00Z'
                });
            }
            if (url.endsWith('/order/detail')) {
                const body = JSON.parse(init.body);
                assert.equal(body.order_code, 'ENC_ORDER%3D%3D');
                return makeJsonResponse({
                    order_code: 'IM3-PLAIN-99',
                    package_name: 'Perdana eSIM 5GB',
                    package_price: 1
                });
            }
            if (url.endsWith('/order/paycheck/IM3-PLAIN-99')) {
                return makeJsonResponse({ status: 4 });
            }
            if (url.endsWith('/order/esim/status/ENC_ORDER==')) {
                im3EsimStatusCalls += 1;
                if (im3EsimStatusCalls === 1) {
                    return makeJsonResponse({ status: 1, qrCode: '', activation_code: '', msg: 'In progress' });
                }
                if (im3EsimStatusCalls === 2) {
                    return makeJsonResponse({ status: 3, qrCode: '', activation_code: '', msg: 'Provisioning error' });
                }
                if (im3EsimStatusCalls === 3) {
                    return makeJsonResponse({
                        status: 2,
                        qrCode: sampleQrisBase64,
                        activation_code: 'LPA:1$im3.smdp$SAMEQR'
                    });
                }
                return makeJsonResponse({
                    status: 2,
                    qrCode: sampleInstallBase64,
                    activation_code: 'LPA:1$im3.smdp$IM3-ACT-777',
                    msg: 'Completed'
                });
            }
            return makeJsonResponse({}, 404);
        }
    });

    // 1. fetchQuote clamps search terms to 6 digits and filters paid numbers
    const quote = await esim.fetchQuote({ operator: 'im3', terms: '20261234' });
    assert.equal(quote.operator, 'im3');
    assert.equal(quote.total, 1);
    assert.equal(quote.packageId, 4324);
    assert.equal(quote.methodId, '117');
    assert.equal(quote.numbers.length, 1);
    assert.equal(quote.numbers[0].msisdn, '6281542832026');
    assert.ok(calls.some((c) => c.url.endsWith('/v2/number/pre/reg/4324?search=202612')));

    // 2. Empty reg numbers without search terms falls back to /number/esim/prepaid
    regEmptyMode = true;
    const fallbackQuote = await esim.fetchQuote({ operator: 'im3', terms: '' });
    assert.equal(fallbackQuote.numbers.length, 1);
    assert.equal(fallbackQuote.numbers[0].msisdn, '6281510017092');

    // 3. Email OTP verification via ZayMail body_html + 40113 domain mapping
    await assert.rejects(
        () => esim.requestEmailOtp({ operator: 'im3', email: 'test@blocked.example' }),
        (err) => err instanceof ApiError && err.apiCode === 40113
    );

    let msgPolls = 0;
    const verified = await verifyIm3EmailWithZayMail({
        esim,
        zaymail: {
            getMessages: async () => {
                msgPolls += 1;
                if (msgPolls === 1) return [{ id: 'old-1', subject: 'Welcome' }];
                return [
                    { id: 'old-1', subject: 'Welcome' },
                    { id: 'otp-1', subject: 'Kode OTP', snippet: '' }
                ];
            },
            getMessageDetail: async (id) => ({
                id,
                body_text: '',
                body_html:
                    '<p style="font-size:32px">Gunakan kode berikut untuk melanjutkan proses verifikasi Anda:</p><p>9576</p>'
            })
        },
        email: '99@mail.example.test',
        zaymailToken: 'zm-tok',
        pollIntervalMs: 5,
        timeoutMs: 500
    });
    assert.deepEqual(verified, { otpSession: 'otp-sess-1', code: '9576' });

    // 4. Single-shot createOrder errors (40011 and 40111)
    createMode = '400';
    await assert.rejects(
        () =>
            esim.createOrder({
                operator: 'im3',
                numberId: '6149626',
                msisdn: '6281542832026',
                email: '99@mail.example.test',
                otpEmailSession: verified.otpSession
            }),
        (err) => err instanceof ApiError && err.apiCode === 40011
    );
    assert.equal(im3CreateCalls, 1);

    createMode = '40111';
    await assert.rejects(
        () =>
            esim.createOrder({
                operator: 'im3',
                numberId: '6149626',
                msisdn: '6281542832026',
                email: '99@mail.example.test',
                otpEmailSession: verified.otpSession
            }),
        (err) => err instanceof ApiError && err.apiCode === 40111
    );

    // 5. Successful IM3 order resolves plain orderCode and stores orderCodeEncrypted
    createMode = '';
    const created = await esim.createOrder({
        operator: 'im3',
        numberId: '6149626',
        msisdn: '6281542832026',
        email: '99@mail.example.test',
        packageId: quote.packageId,
        packageName: quote.packageName,
        methodId: quote.methodId,
        otpEmailSession: verified.otpSession
    });
    assert.equal(created.operator, 'im3');
    assert.equal(created.orderCode, 'IM3-PLAIN-99');
    assert.equal(created.orderCodeEncrypted, 'ENC_ORDER==');
    assert.equal(created.contactName, 'Pelanggan Indosat');
    assert.equal(created.qrisDataUrl, `data:image/png;base64,${sampleQrisBase64}`);

    // 6. checkOrderStatus uses plain orderCode and resolves when passed only encrypted code
    const st1 = await esim.checkOrderStatus({
        operator: 'im3',
        orderCode: created.orderCode,
        orderCodeEncrypted: created.orderCodeEncrypted
    });
    assert.equal(st1.status, 4);
    assert.equal(st1.orderCode, 'IM3-PLAIN-99');

    const st2 = await esim.checkOrderStatus({
        operator: 'im3',
        orderCode: 'ENC_ORDER==',
        orderCodeEncrypted: 'ENC_ORDER=='
    });
    assert.equal(st2.status, 4);
    assert.equal(st2.orderCode, 'IM3-PLAIN-99');

    // 7. fetchOrderDelivery guards status 1, status 3, identical QR, and omits status:2 on completion
    await assert.rejects(
        () =>
            esim.fetchOrderDelivery({
                operator: 'im3',
                orderCode: created.orderCode,
                orderCodeEncrypted: created.orderCodeEncrypted,
                qrisDataUrl: created.qrisDataUrl
            }),
        (err) => err instanceof ApiError && err.status === 409
    );
    await assert.rejects(
        () =>
            esim.fetchOrderDelivery({
                operator: 'im3',
                orderCode: created.orderCode,
                orderCodeEncrypted: created.orderCodeEncrypted,
                qrisDataUrl: created.qrisDataUrl
            }),
        (err) => err instanceof ApiError && err.status === 409
    );
    await assert.rejects(
        () =>
            esim.fetchOrderDelivery({
                operator: 'im3',
                orderCode: created.orderCode,
                orderCodeEncrypted: created.orderCodeEncrypted,
                qrisDataUrl: created.qrisDataUrl
            }),
        (err) => err instanceof ApiError && err.status === 409
    );

    const delivery = await esim.fetchOrderDelivery({
        operator: 'im3',
        orderCode: created.orderCode,
        orderCodeEncrypted: created.orderCodeEncrypted,
        qrisDataUrl: created.qrisDataUrl
    });
    assert.equal(delivery.status, undefined);
    assert.equal(delivery.esimStatus, 2);
    assert.equal(delivery.installationDataUrl, `data:image/png;base64,${sampleInstallBase64}`);
    assert.equal(delivery.lpa, 'LPA:1$im3.smdp$IM3-ACT-777');
    assert.equal(delivery.activationCode, 'IM3-ACT-777');
});

test('autoOrder.js & telegram.js support IM3 Email OTP verification, orderCodeEncrypted propagation, and non-retryable 40111/40113', async () => {
    const outDir = mkdtempSync(join(tmpdir(), 'esim-im3-flow-'));
    const tgDir = mkdtempSync(join(tmpdir(), 'esim-im3-tg-'));
    const qrisDataUrl = `data:image/png;base64,${SAMPLE_PNG_BASE64}`;
    const installDataUrl = `data:image/png;base64,${SAMPLE_ESIM_QR_BASE64}`;

    try {
        // 1. autoOrder skips retry on 40111 and 40113
        for (const errCode of [40111, 40113]) {
            let createCalls = 0;
            let otpRequested = false;
            await assert.rejects(
                () =>
                    createSingleAutoOrder({
                        esim: {
                            fetchQuote: async () => ({
                                operator: 'im3',
                                total: 1,
                                packageId: 4324,
                                packageName: 'Perdana eSIM 5GB',
                                method: 'QRIS',
                                methodId: '117',
                                numbers: [
                                    { id: '1', msisdn: '6281500000001' },
                                    { id: '2', msisdn: '6281500000002' }
                                ]
                            }),
                            requestEmailOtp: async () => {
                                otpRequested = true;
                                return { otpSession: 's1' };
                            },
                            validateEmailOtp: async () => ({ valid: true }),
                            createOrder: async () => {
                                createCalls += 1;
                                throw new ApiError(`Error ${errCode}`, 400, null, errCode);
                            }
                        },
                        zaymail: {
                            createAddress: async () => ({
                                id: 'zm-1',
                                address: 'im3@mail.example.test',
                                token: 'zm-tok'
                            }),
                            getMessages: async () =>
                                otpRequested
                                    ? [{ id: 'm1', subject: 'Kode OTP', snippet: 'Kode 1122' }]
                                    : []
                        },
                        outputDir: outDir,
                        operator: 'im3'
                    }),
                (err) => err.message.includes(String(errCode)) || err.apiCode === errCode
            );
            assert.equal(createCalls, 1);
        }

        // 2. autoOrder creates IM3 order with OTP and propagates orderCodeEncrypted to status/delivery
        let capturedOtpInCreate = '';
        let capturedStatusEnc = '';
        let capturedDeliveryEnc = '';
        let autoOtpRequested = false;
        const createdRes = await createSingleAutoOrder({
            esim: {
                fetchQuote: async () => ({
                    operator: 'im3',
                    total: 1,
                    packageId: 4324,
                    packageName: 'Perdana eSIM 5GB',
                    method: 'QRIS',
                    methodId: '117',
                    numbers: [{ id: '10', msisdn: '6281512345678' }]
                }),
                requestEmailOtp: async ({ operator, email }) => {
                    assert.equal(operator, 'im3');
                    assert.equal(email, 'im3ok@mail.example.test');
                    autoOtpRequested = true;
                    return { otpSession: 'otp-auto-99' };
                },
                validateEmailOtp: async ({ otpSession, answer }) => {
                    assert.equal(otpSession, 'otp-auto-99');
                    assert.equal(answer, '5566');
                    return { valid: true };
                },
                createOrder: async (req) => {
                    capturedOtpInCreate = req.otpEmailSession;
                    return {
                        id: 'IM3-PLAIN-55',
                        orderCode: 'IM3-PLAIN-55',
                        orderCodeEncrypted: 'ENC-55==',
                        operator: 'im3',
                        msisdn: req.msisdn,
                        email: req.email,
                        amount: 1,
                        lastStatus: 2,
                        qrisDataUrl
                    };
                }
            },
            zaymail: {
                createAddress: async () => ({
                    id: 'zm-2',
                    address: 'im3ok@mail.example.test',
                    token: 'zm-tok-2'
                }),
                getMessages: async () =>
                    autoOtpRequested ? [{ id: 'm-otp', subject: 'Kode OTP', snippet: '' }] : [],
                getMessageDetail: async () => ({ body_html: '<p>Kode OTP Anda: 5566</p>' })
            },
            outputDir: outDir,
            operator: 'im3'
        });
        assert.equal(capturedOtpInCreate, 'otp-auto-99');
        assert.equal(createdRes.saved.orderCodeEncrypted, 'ENC-55==');

        const waitRes = await waitForPaymentAndDelivery({
            esim: {
                checkOrderStatus: async ({ orderCode, orderCodeEncrypted }) => {
                    capturedStatusEnc = orderCodeEncrypted;
                    assert.equal(orderCode, 'IM3-PLAIN-55');
                    return { status: 4, label: 'pembayaran dikonfirmasi' };
                },
                fetchOrderDelivery: async ({ orderCode, orderCodeEncrypted }) => {
                    capturedDeliveryEnc = orderCodeEncrypted;
                    assert.equal(orderCode, 'IM3-PLAIN-55');
                    return {
                        esimStatus: 2,
                        installationDataUrl: installDataUrl,
                        lpa: 'LPA:1$im3.smdp$OK55',
                        activationCode: 'OK55'
                    };
                }
            },
            outputDir: outDir,
            order: createdRes.saved,
            qrisDataUrl,
            pollIntervalMs: 5,
            maxWaitMs: 500
        });
        assert.equal(capturedStatusEnc, 'ENC-55==');
        assert.equal(capturedDeliveryEnc, 'ENC-55==');
        assert.equal(waitRes.status, 'paid');
        assert.equal(waitRes.order.lastStatus, 4);

        // 3. telegram.js /beli im3 runs OTP, orderCodeEncrypted polling, and cleans VPS output
        const tgPayloads = [];
        let tgCreateOtp = '';
        let tgCheckEnc = '';
        let tgDelivEnc = '';
        let tgOtpRequested = false;
        const bot = createTelegramBot({
            config: {
                outputDir: tgDir,
                telegramBotToken: '12345:tg-im3',
                telegramAllowedIds: new Set(['888'])
            },
            esim: {
                fetchQuote: async ({ operator, terms }) => ({
                    operator,
                    total: 1,
                    packageId: 4324,
                    packageName: 'Perdana eSIM 5GB',
                    method: 'QRIS',
                    methodId: '117',
                    numbers: [{ id: '77', msisdn: `628150000${terms || '2026'}` }]
                }),
                requestEmailOtp: async () => {
                    tgOtpRequested = true;
                    return { otpSession: 'tg-otp-1' };
                },
                validateEmailOtp: async ({ otpSession, answer }) => {
                    assert.equal(otpSession, 'tg-otp-1');
                    assert.equal(answer, '7788');
                    return { valid: true };
                },
                createOrder: async (req) => {
                    tgCreateOtp = req.otpEmailSession;
                    return {
                        id: 'IM3-TG-1',
                        orderCode: 'IM3-TG-1',
                        orderCodeEncrypted: 'ENC-TG-1==',
                        operator: 'im3',
                        msisdn: req.msisdn,
                        email: req.email,
                        amount: 1,
                        lastStatus: 2,
                        qrisDataUrl
                    };
                },
                checkOrderStatus: async ({ orderCodeEncrypted }) => {
                    tgCheckEnc = orderCodeEncrypted;
                    return { status: 4, label: 'pembayaran dikonfirmasi' };
                },
                fetchOrderDelivery: async ({ orderCodeEncrypted }) => {
                    tgDelivEnc = orderCodeEncrypted;
                    return {
                        esimStatus: 2,
                        installationDataUrl: installDataUrl,
                        lpa: 'LPA:1$im3.smdp$TG77',
                        activationCode: 'TG77'
                    };
                }
            },
            zaymail: {
                createAddress: async () => ({
                    id: 'zm-tg',
                    address: 'tgim3@mail.example.test',
                    token: 'zm-tg-tok'
                }),
                getMessages: async () =>
                    tgOtpRequested ? [{ id: 'tg-m1', subject: 'Kode OTP', snippet: '' }] : [],
                getMessageDetail: async () => ({ body_html: '<div>Kode Anda: 7788</div>' })
            },
            fetchFn: async (url, init = {}) => {
                const method = String(url).split('/').pop();
                tgPayloads.push({ method, body: init.body });
                return makeJsonResponse({ ok: true, result: { message_id: tgPayloads.length } });
            },
            watchIntervalMs: 10,
            watchMaxAttempts: 5,
            deleteAfterSend: true
        });

        try {
            await bot.handleMessage({
                chat: { id: 888 },
                from: { id: 888 },
                text: '/beli im3 2026'
            });
            await new Promise((r) => setTimeout(r, 80));

            assert.equal(tgCreateOtp, 'tg-otp-1');
            assert.equal(tgCheckEnc, 'ENC-TG-1==');
            assert.equal(tgDelivEnc, 'ENC-TG-1==');
            assert.ok(tgPayloads.filter((p) => p.method === 'sendPhoto').length >= 2);
            assert.ok(tgPayloads.some((p) => p.method === 'sendDocument'));
            assert.equal(readdirSync(tgDir).length, 0);
        } finally {
            bot.stopPolling();
        }
    } finally {
        rmSync(outDir, { recursive: true, force: true });
        rmSync(tgDir, { recursive: true, force: true });
    }
});

test('esimClient.js supports Tri Email OTP create, validate, error parsing, ZayMail verification, and otp_email_session in createOrder', async () => {
    const calls = [];
    let otpMode = '';
    let validateMode = '';
    let capturedTriOrderPayload = null;

    const esim = createEsimClient({
        baseUrl: 'https://ola-api.ioh.co.id/api',
        fetchFn: async (url, init = {}) => {
            calls.push({ url, init });
            if (url.includes('/api/package')) {
                return makeJsonResponse({
                    status: 'success',
                    code: 200,
                    data: { packages: [{ id: 14, name: 'Perdana eSIM 5GB', price: 1, active: true }] }
                });
            }
            if (url.includes('/api/payment/method/ESIMPRE3ID')) {
                return makeJsonResponse({
                    status: 'success',
                    code: 200,
                    data: { payment: [{ key: 'QRIS', show: true, items: [{ sof_id: '117' }] }] }
                });
            }
            if (url.includes('/api/otp/email/create')) {
                const body = JSON.parse(init.body);
                assert.equal(url, 'https://ola-api.ioh.co.id/api/otp/email/create');
                assert.equal(body.stype, 'ESIMPRE3ID');
                assert.equal(body.language, 'ID');
                if (otpMode === '40113') {
                    return makeJsonResponse({ errors: { code: 40113, message: 'Domain not allowed' } }, 200);
                }
                if (otpMode === 'cooldown') {
                    return makeJsonResponse({ errors: { code: 40075, message: '30' } }, 400);
                }
                return makeJsonResponse({ otp_session: 'tri-otp-sess-1', timeout: 30, delay: 900 });
            }
            if (url.includes('/api/otp/email/validate/')) {
                assert.equal(url, 'https://ola-api.ioh.co.id/api/otp/email/validate/tri-otp-sess-1');
                const body = JSON.parse(init.body);
                if (validateMode === '40077') {
                    return makeJsonResponse({ valid: false, errors: { code: 40077, message: 'Expired' } }, 400);
                }
                if (body.answer !== '4321') {
                    return makeJsonResponse({ valid: false, errors: { code: 40075, message: 'Wrong OTP' } }, 400);
                }
                return makeJsonResponse({ valid: true });
            }
            if (url.includes('/api/order/esim')) {
                capturedTriOrderPayload = JSON.parse(init.body);
                return makeJsonResponse({
                    status: 'success',
                    code: 200,
                    data: {
                        order_code: 'tri-ref-otp-1',
                        package_price: 1,
                        total_amount: 1,
                        qr_link: SAMPLE_PNG_BASE64,
                        expire: 15
                    }
                });
            }
            return makeJsonResponse({}, 404);
        }
    });

    otpMode = '40113';
    await assert.rejects(
        () => esim.requestEmailOtp({ operator: 'tri', email: 'bad@blocked.example' }),
        (err) => err instanceof ApiError && err.apiCode === 40113 && /TRI/.test(err.message)
    );

    otpMode = 'cooldown';
    await assert.rejects(
        () => esim.requestEmailOtp({ operator: 'tri', email: 'cool@mail.example.test' }),
        (err) => err instanceof ApiError && err.apiCode === 40075 && /30 detik/.test(err.message)
    );

    otpMode = '';
    validateMode = '40077';
    await assert.rejects(
        () => esim.validateEmailOtp({ operator: 'tri', otpSession: 'tri-otp-sess-1', answer: '4321' }),
        (err) => err instanceof ApiError && err.apiCode === 40077 && /TRI/.test(err.message)
    );

    validateMode = '';
    let polls = 0;
    const verified = await verifyEmailOtpWithZayMail({
        esim,
        zaymail: {
            getMessages: async () => {
                polls += 1;
                if (polls === 1) return [];
                return [{ id: 'tri-m-1', subject: 'Kode Verifikasi Tri', snippet: '' }];
            },
            getMessageDetail: async () => ({
                body_html: '<p>Kode OTP verifikasi Anda: <strong>4321</strong></p>'
            })
        },
        operator: 'tri',
        email: 'triuser@mail.example.test',
        zaymailToken: 'zm-tri-tok',
        pollIntervalMs: 5,
        timeoutMs: 500
    });
    assert.deepEqual(verified, { otpSession: 'tri-otp-sess-1', code: '4321' });

    const created = await esim.createOrder({
        operator: 'tri',
        numberId: '101',
        msisdn: '628988886596',
        email: 'triuser@mail.example.test',
        otpEmailSession: verified.otpSession
    });
    assert.equal(created.orderCode, 'tri-ref-otp-1');
    assert.equal(capturedTriOrderPayload.otp_email_session, 'tri-otp-sess-1');
    assert.ok(calls.some((c) => c.url.includes('/api/order/esim?utm_source=direct')));
});

test('autoOrder.js & telegram.js support Tri Email OTP verification, skip retry on OTP/422 errors, and isolate OTP sessions by operator', async () => {
    const outDir = mkdtempSync(join(tmpdir(), 'esim-tri-otp-auto-'));
    const tgDir = mkdtempSync(join(tmpdir(), 'esim-tri-otp-tg-'));
    const qrisDataUrl = `data:image/png;base64,${SAMPLE_PNG_BASE64}`;
    const installDataUrl = `data:image/png;base64,${SAMPLE_ESIM_QR_BASE64}`;

    try {
        // 1. autoOrder skips fallback retry on 422 and OTP/domain codes for Tri
        for (const [errStatus, errCode] of [
            [422, 422],
            [400, 40075],
            [400, 40077],
            [400, 40088],
            [400, 40113]
        ]) {
            let createCalls = 0;
            let otpRequested = false;
            await assert.rejects(
                () =>
                    createSingleAutoOrder({
                        esim: {
                            fetchQuote: async () => ({
                                operator: 'tri',
                                total: 1,
                                packageId: 14,
                                packageName: 'Perdana eSIM 5GB',
                                method: 'QRIS',
                                methodId: '117',
                                numbers: [
                                    { id: 'n1', msisdn: '628988886596' },
                                    { id: 'n2', msisdn: '6289611112830' }
                                ]
                            }),
                            requestEmailOtp: async ({ operator }) => {
                                assert.equal(operator, 'tri');
                                otpRequested = true;
                                return { otpSession: 'tri-sess-err' };
                            },
                            validateEmailOtp: async ({ operator }) => {
                                assert.equal(operator, 'tri');
                                return { valid: true };
                            },
                            createOrder: async () => {
                                createCalls += 1;
                                throw new ApiError(`Error ${errCode}`, errStatus, null, errCode);
                            }
                        },
                        zaymail: {
                            createAddress: async () => ({
                                id: 'zm-err',
                                address: 'err@mail.example.test',
                                token: 'tok-err'
                            }),
                            getMessages: async () =>
                                otpRequested ? [{ id: 'm1', subject: 'OTP', snippet: 'Kode: 1234' }] : []
                        },
                        outputDir: outDir,
                        operator: 'tri'
                    }),
                (err) => err.message.includes(String(errCode))
            );
            assert.equal(createCalls, 1);
        }

        // 2. autoOrder creates Tri order with verified otpEmailSession
        let autoTriOtp = '';
        let autoOtpRequested = false;
        const autoRes = await createSingleAutoOrder({
            esim: {
                fetchQuote: async () => ({
                    operator: 'tri',
                    total: 1,
                    packageId: 14,
                    packageName: 'Perdana eSIM 5GB',
                    method: 'QRIS',
                    methodId: '117',
                    numbers: [{ id: 'n1', msisdn: '628988886596' }]
                }),
                requestEmailOtp: async ({ operator }) => {
                    assert.equal(operator, 'tri');
                    autoOtpRequested = true;
                    return { otpSession: 'tri-auto-otp-1' };
                },
                validateEmailOtp: async ({ operator, otpSession, answer }) => {
                    assert.equal(operator, 'tri');
                    assert.equal(otpSession, 'tri-auto-otp-1');
                    assert.equal(answer, '6789');
                    return { valid: true };
                },
                createOrder: async (req) => {
                    autoTriOtp = req.otpEmailSession;
                    return {
                        id: 'TRI-OTP-1',
                        orderCode: 'TRI-OTP-1',
                        operator: 'tri',
                        msisdn: req.msisdn,
                        email: req.email,
                        amount: 1,
                        lastStatus: 2,
                        qrisDataUrl
                    };
                }
            },
            zaymail: {
                createAddress: async () => ({
                    id: 'zm-tri-ok',
                    address: 'triok@mail.example.test',
                    token: 'zm-tri-ok'
                }),
                getMessages: async () =>
                    autoOtpRequested ? [{ id: 'm-tri', subject: 'Kode OTP Tri', snippet: 'OTP 6789' }] : []
            },
            outputDir: outDir,
            operator: 'tri'
        });
        assert.equal(autoTriOtp, 'tri-auto-otp-1');
        assert.equal(autoRes.order.orderCode, 'TRI-OTP-1');

        // 3. telegram.js /beli tri verifies Tri OTP, clears stale 422/40077 session, isolates by operator, and handles OTP error gracefully
        const tgMessages = [];
        const otpOps = [];
        const createReqs = [];
        let otpFailNext = false;
        let createFailMode = '';
        let otpSeq = 0;

        const bot = createTelegramBot({
            config: {
                outputDir: tgDir,
                telegramBotToken: '12345:tg-tri-otp',
                telegramAllowedIds: new Set(['999'])
            },
            esim: {
                fetchQuote: async ({ operator }) => ({
                    operator,
                    total: 1,
                    packageId: operator === 'im3' ? 4324 : 14,
                    packageName: 'Perdana eSIM 5GB',
                    method: 'QRIS',
                    methodId: '117',
                    numbers: [{ id: '1', msisdn: operator === 'im3' ? '6281500001111' : '628988886596' }]
                }),
                requestEmailOtp: async ({ operator }) => {
                    if (otpFailNext) {
                        throw new ApiError('Domain email tidak diizinkan oleh server TRI (40113).', 400, null, 40113);
                    }
                    otpSeq += 1;
                    otpOps.push(operator);
                    return { otpSession: `${operator}-sess-${otpSeq}` };
                },
                validateEmailOtp: async () => ({ valid: true }),
                createOrder: async (req) => {
                    createReqs.push({ operator: req.operator, otpEmailSession: req.otpEmailSession });
                    if (createFailMode === '422') {
                        createFailMode = '';
                        throw new ApiError('otp_email_session or sso_email_session is required', 422, null, 422);
                    }
                    if (createFailMode === '400') {
                        createFailMode = '';
                        throw new ApiError('Nomor sudah habis', 400);
                    }
                    return {
                        id: `${req.operator}-ord-${createReqs.length}`,
                        orderCode: `${req.operator}-ord-${createReqs.length}`,
                        operator: req.operator,
                        msisdn: req.msisdn,
                        email: req.email,
                        amount: 1,
                        lastStatus: 2,
                        qrisDataUrl
                    };
                },
                checkOrderStatus: async () => ({ status: 4, label: 'pembayaran dikonfirmasi' }),
                fetchOrderDelivery: async () => ({
                    status: 4,
                    installationDataUrl: installDataUrl,
                    lpa: 'LPA:1$smdp$OK',
                    activationCode: 'OK'
                })
            },
            zaymail: {
                createAddress: async () => ({
                    id: `zm-${otpSeq}`,
                    address: `u${otpSeq}@mail.example.test`,
                    token: `tok-${otpSeq}`
                }),
                getMessages: async () => [{ id: `m-${otpSeq}`, subject: 'OTP', snippet: 'Kode 2468' }]
            },
            fetchFn: async (url, init = {}) => {
                const method = String(url).split('/').pop();
                if (method === 'sendMessage') {
                    tgMessages.push(JSON.parse(init.body || '{}'));
                }
                return makeJsonResponse({ ok: true, result: { message_id: tgMessages.length + 1 } });
            },
            watchIntervalMs: 10,
            watchMaxAttempts: 5
        });

        try {
            // OTP error during /beli tri is caught and sent to Telegram chat
            otpFailNext = true;
            await bot.handleMessage({ chat: { id: 999 }, from: { id: 999 }, text: '/beli tri' });
            assert.ok(tgMessages.at(-1).text.includes('Gagal verifikasi OTP email TRI'));

            // 422 clears cached OTP session so next /beli tri re-verifies instead of reusing stale session
            otpFailNext = false;
            createFailMode = '422';
            await bot.handleMessage({ chat: { id: 999 }, from: { id: 999 }, text: '/beli tri' });
            assert.equal(createReqs.at(-1).otpEmailSession, 'tri-sess-1');

            // Failed Tri non-OTP order leaves address cached, switching to IM3 must NOT reuse Tri OTP session
            createFailMode = '400';
            await bot.handleMessage({ chat: { id: 999 }, from: { id: 999 }, text: '/beli tri' });
            assert.equal(createReqs.at(-1).otpEmailSession, 'tri-sess-2');

            await bot.handleMessage({ chat: { id: 999 }, from: { id: 999 }, text: '/beli im3' });
            assert.deepEqual(otpOps, ['tri', 'tri', 'im3']);
            assert.equal(createReqs.at(-1).operator, 'im3');
            assert.equal(createReqs.at(-1).otpEmailSession, 'im3-sess-3');

            await new Promise((r) => setTimeout(r, 60));
        } finally {
            bot.stopPolling();
        }
    } finally {
        rmSync(outDir, { recursive: true, force: true });
        rmSync(tgDir, { recursive: true, force: true });
    }
});
