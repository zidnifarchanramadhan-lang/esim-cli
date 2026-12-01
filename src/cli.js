import { existsSync, readFileSync } from 'node:fs';
import { stdin as input, stdout as output } from 'node:process';
import readline from 'node:readline/promises';
import { loadConfig } from './config.js';
import {
    DEFAULT_AUTO_WORKERS,
    MAX_AUTO_TARGET,
    MAX_AUTO_WORKERS,
    normalizeTargetCount,
    normalizeWorkerCount,
    parseCliArgs,
    runAutoOrderTarget
} from './autoOrder.js';
import {
    createEsimClient,
    formatOrderStatusLabel,
    isOrderPaid,
    normalizeOperator,
    normalizeTerms,
    verifyEmailOtpWithZayMail
} from './esimClient.js';
import { getStoragePaths, loadOrders, upsertOrderRecord } from './storage.js';
import { createTelegramApi } from './telegramApi.js';
import { createZayMailClient } from './zaymail.js';

function printOrderDetail(order) {
    console.log('\n--- Detail Pesanan ---');
    console.log(`ID        : ${order.id}`);
    console.log(`Operator  : ${String(order.operator || '').toUpperCase()}`);
    console.log(`Nomor     : ${order.msisdn}`);
    console.log(`Email     : ${order.email}`);
    console.log(`Nominal   : Rp${order.amount ?? 1}`);
    console.log(`Ref Order : ${order.orderCode || '-'}`);
    console.log(`Status    : ${formatOrderStatusLabel(order.lastStatus)}`);
    if (order.expiry) console.log(`Berakhir  : ${order.expiry}`);
    if (order.qrisFile) console.log(`QRIS PNG  : ${order.qrisFile}`);
    if (order.installQrFile) console.log(`QR eSIM   : ${order.installQrFile}`);
    if (order.lpa) console.log(`LPA       : ${order.lpa}`);
    if (order.activationCode) console.log(`Kode Akt. : ${order.activationCode}`);
}

async function checkZayMailInbox(zaymail, order) {
    if (!order.zaymailToken) {
        console.log('Pesanan ini tidak memakai token ZayMail.');
        return;
    }
    console.log(`Mengecek inbox ${order.email}...`);
    const messages = await zaymail.getMessages(order.email, order.zaymailToken);
    if (messages.length === 0) {
        console.log('Belum ada email masuk.');
        return;
    }
    console.log(`Ditemukan ${messages.length} email:`);
    for (let i = 0; i < Math.min(messages.length, 5); i += 1) {
        const m = messages[i];
        console.log(
            `  [${i + 1}] ${m.subject || '(tanpa subjek)'} | dari: ${m.from || m.from_email || m.from_name || '-'}`
        );
    }
    const latest = messages[0];
    if (latest?.id) {
        const detail = await zaymail.getMessageDetail(latest.id, order.email, order.zaymailToken);
        const rawBody =
            detail?.text ||
            detail?.body_text ||
            (detail?.html || detail?.body_html
                ? String(detail.html || detail.body_html)
                      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
                      .replace(/<[^>]+>/g, ' ')
                      .replace(/\s+/g, ' ')
                : '') ||
            latest.snippet ||
            '';
        const body = String(rawBody).trim();
        if (body) {
            console.log('\nIsi email terbaru:');
            console.log(body.slice(0, 800));
        }
    }
}

async function postOrderMenu(rl, { esim, zaymail, outputDir }, initialOrder, initialQrisDataUrl = null) {
    let current = initialOrder;
    const qrisDataUrl = initialQrisDataUrl;
    const paths = getStoragePaths(outputDir);

    while (true) {
        printOrderDetail(current);
        console.log('\nAksi:');
        console.log('  [1] Cek status pembayaran');
        console.log('  [2] Ambil QR instalasi eSIM');
        if (current.zaymailToken) {
            console.log('  [3] Cek inbox ZayMail');
        }
        console.log('  [0] Kembali');

        const choice = (await rl.question('Pilih aksi: ')).trim();
        if (choice === '0' || !choice) return;

        try {
            if (choice === '1') {
                const res = await esim.checkOrderStatus({
                    operator: current.operator,
                    orderCode: current.orderCode,
                    ...(current.orderCodeEncrypted
                        ? { orderCodeEncrypted: current.orderCodeEncrypted }
                        : {}),
                    email: current.email
                });
                current = upsertOrderRecord(outputDir, {
                    ...current,
                    ...(res.orderCode ? { orderCode: res.orderCode } : {}),
                    lastStatus: res.status,
                    lastChecked: new Date().toISOString()
                });
                console.log(`Status: ${res.label || formatOrderStatusLabel(res.status)} (kode ${res.status})`);
                if (isOrderPaid(res.status)) {
                    console.log(`Pembayaran terkonfirmasi. Tersimpan di ${paths.nomorEmailTxt}`);
                }
            } else if (choice === '2') {
                const res = await esim.fetchOrderDelivery({
                    operator: current.operator,
                    orderCode: current.orderCode,
                    ...(current.orderCodeEncrypted
                        ? { orderCodeEncrypted: current.orderCodeEncrypted }
                        : {}),
                    email: current.email,
                    qrisDataUrl
                });
                current = upsertOrderRecord(outputDir, {
                    ...current,
                    installationDataUrl: res.installationDataUrl,
                    activationCode: res.activationCode || current.activationCode,
                    lpa: res.lpa || current.lpa,
                    lastStatus: isOrderPaid(res.status) ? res.status : current.lastStatus,
                    lastChecked: new Date().toISOString(),
                    paid: true
                });
                console.log(`QR instalasi berhasil diambil! Tersimpan di ${paths.nomorEmailTxt}`);
            } else if (choice === '3' && current.zaymailToken) {
                await checkZayMailInbox(zaymail, current);
            } else {
                console.log('Pilihan tidak valid.');
            }
        } catch (err) {
            console.error(`Gagal: ${err.message}`);
        }
    }
}

async function resolveEmailChoice(rl, zaymail) {
    console.log('\nEmail kontak:');
    console.log('  [1] ZayMail otomatis (default)');
    console.log('  [2] Isi email sendiri');
    const mode = (await rl.question('Pilih email (1/2): ')).trim() || '1';

    if (mode === '2') {
        const customEmail = (await rl.question('Masukkan alamat email: ')).trim();
        if (!customEmail) throw new Error('Alamat email tidak boleh kosong.');
        return { email: customEmail, zaymailToken: '' };
    }

    const mailbox = await zaymail.createAddress();
    console.log(`ZayMail dibuat: ${mailbox.address}`);
    return { email: mailbox.address, zaymailToken: mailbox.token };
}

async function createOrderFlow(rl, { esim, zaymail, outputDir }) {
    console.log('\nOperator:');
    console.log('  [1] Tri (default)');
    console.log('  [2] IM3');
    const opChoice = (await rl.question('Pilih operator (1/2): ')).trim();
    const operator = normalizeOperator(opChoice === '2' ? 'im3' : 'tri');

    let terms = normalizeTerms(
        await rl.question('Preferensi angka nomor (opsional 1-8 digit, Enter untuk bebas): ')
    );

    const { email, zaymailToken } = await resolveEmailChoice(rl, zaymail);
    let otpEmailSession = '';

    while (true) {
        let quote;
        try {
            console.log(`\nMengecek penawaran ${operator.toUpperCase()}${terms ? ` (digit: ${terms})` : ''}...`);
            quote = await esim.fetchQuote({ operator, terms });
        } catch (err) {
            console.error(`Gagal cek penawaran: ${err.message}`);
            const retry = (await rl.question('Coba cek lagi? (y/n): ')).trim().toLowerCase();
            if (retry === 'y') continue;
            return;
        }

        console.log(`Total: Rp${quote.total} | Metode: ${quote.method} ${quote.methodId}`.trim());
        if (!quote.numbers.length) {
            console.log('Tidak ada nomor tersedia untuk filter tersebut.');
            terms = normalizeTerms(await rl.question('Masukkan digit baru (atau Enter untuk bebas): '));
            continue;
        }

        quote.numbers.forEach((n, idx) => {
            console.log(`  [${idx + 1}] ${n.msisdn}`);
        });

        const pickRaw = (
            await rl.question(
                `\nPilih nomor (1-${quote.numbers.length}), 'r' refresh, 'd' ubah digit, '0' batal: `
            )
        )
            .trim()
            .toLowerCase();

        if (pickRaw === '0') return;
        if (pickRaw === 'r') continue;
        if (pickRaw === 'd') {
            terms = normalizeTerms(await rl.question('Masukkan preferensi angka (1-8 digit, kosong = bebas): '));
            continue;
        }

        const idx = Number(pickRaw) - 1;
        if (!Number.isInteger(idx) || idx < 0 || idx >= quote.numbers.length) {
            console.log('Nomor pilihan tidak valid.');
            continue;
        }

        const chosen = quote.numbers[idx];
        console.log(`\nMembuat pesanan untuk ${chosen.msisdn}...`);
        try {
            if (
                (operator === 'tri' || operator === 'im3') &&
                !otpEmailSession &&
                typeof esim.requestEmailOtp === 'function' &&
                typeof esim.validateEmailOtp === 'function'
            ) {
                if (zaymailToken) {
                    console.log(`Memverifikasi OTP email ${operator.toUpperCase()} via ZayMail...`);
                    const verified = await verifyEmailOtpWithZayMail({
                        esim,
                        zaymail,
                        operator,
                        email,
                        zaymailToken
                    });
                    otpEmailSession = verified.otpSession;
                } else {
                    const { otpSession } = await esim.requestEmailOtp({ operator, email });
                    const code = (
                        await rl.question('Masukkan kode OTP 4 digit yang dikirim ke email: ')
                    ).trim();
                    await esim.validateEmailOtp({
                        operator,
                        otpSession,
                        answer: code
                    });
                    otpEmailSession = otpSession;
                }
            }

            const order = await esim.createOrder({
                operator,
                numberId: chosen.id,
                msisdn: chosen.msisdn,
                email,
                terms,
                ...(otpEmailSession ? { otpEmailSession } : {}),
                ...(quote.packageId ? { packageId: quote.packageId } : {}),
                ...(quote.packageName ? { packageName: quote.packageName } : {}),
                ...(quote.methodId ? { methodId: quote.methodId } : {})
            });

            const saved = upsertOrderRecord(outputDir, {
                ...order,
                zaymailToken
            });
            console.log('\nPesanan berhasil dibuat. Bayar hanya jika nominal QRIS Rp1.');
            await postOrderMenu(rl, { esim, zaymail, outputDir }, saved, order.qrisDataUrl);
            return;
        } catch (err) {
            if ([422, 40075, 40076, 40077].includes(Number(err?.apiCode)) || Number(err?.status) === 422) {
                otpEmailSession = '';
            }
            console.error(`\nGagal membuat pesanan (${err.status || 'ERR'}): ${err.message}`);
            console.log('Tidak dilakukan retry otomatis untuk menghindari pesanan ganda.');
            console.log('  [1] Pilih nomor lain / refresh daftar');
            console.log('  [2] Cari nomor dengan preferensi max 4 digit');
            console.log('  [0] Kembali ke menu utama');
            const next = (await rl.question('Pilih tindakan: ')).trim();
            if (next === '2') {
                terms = normalizeTerms(
                    (await rl.question('Masukkan max 4 digit (contoh 2026): ')).slice(0, 4)
                );
            } else if (next !== '1') {
                return;
            }
        }
    }
}

async function listSavedOrdersFlow(rl, ctx) {
    const orders = loadOrders(ctx.outputDir);
    if (orders.length === 0) {
        console.log('\nBelum ada pesanan tersimpan.');
        return;
    }
    const recent = orders.slice(0, 15);
    console.log('\n--- Pesanan Tersimpan ---');
    recent.forEach((o, idx) => {
        console.log(
            `  [${idx + 1}] ${String(o.operator || '').toUpperCase()} | ${o.msisdn} | ${o.email} | ${formatOrderStatusLabel(o.lastStatus)}`
        );
    });
    const pick = Number((await rl.question('Pilih nomor urut (0 batal): ')).trim());
    if (!Number.isInteger(pick) || pick < 1 || pick > recent.length) return;
    await postOrderMenu(rl, ctx, recent[pick - 1], null);
}

function showCompletedOutputs(outputDir) {
    const paths = getStoragePaths(outputDir);
    console.log(`\nFile output:`);
    console.log(`  - Ringkas : ${paths.nomorEmailTxt}`);
    console.log(`  - Lengkap : ${paths.successTxt}`);
    if (!existsSync(paths.nomorEmailTxt)) {
        console.log('Belum ada pesanan yang terkonfirmasi/berhasil.');
        return;
    }
    const content = readFileSync(paths.nomorEmailTxt, 'utf8').trim();
    if (!content) {
        console.log('Belum ada pesanan yang terkonfirmasi/berhasil.');
        return;
    }
    console.log('\nIsi nomor-email.txt:');
    console.log(content);
}

function printCliHelp() {
    console.log('=== eSIM IOH + ZayMail CLI ===');
    console.log('Penggunaan:');
    console.log('  node src/cli.js');
    console.log(
        `  node src/cli.js --auto [--operator tri|im3] [--target 1..${MAX_AUTO_TARGET}] [--workers 1..${MAX_AUTO_WORKERS}] [--terms 1-8digit]`
    );
    console.log(
        `  npm run auto -- --operator tri --target 20 --workers ${DEFAULT_AUTO_WORKERS} --terms 2026`
    );
}

async function runAutoOrderWithAbort(ctx, { operator, terms, target, workers }, rl = null) {
    const controller = new AbortController();
    const onSigint = () => {
        if (!controller.signal.aborted) {
            console.log('\nSinyal berhenti diterima, membatalkan auto order...');
            controller.abort();
        }
    };
    process.on('SIGINT', onSigint);
    rl?.on('SIGINT', onSigint);
    try {
        return await runAutoOrderTarget({
            ...ctx,
            operator,
            terms,
            target,
            workers,
            signal: controller.signal
        });
    } finally {
        process.off('SIGINT', onSigint);
        rl?.off('SIGINT', onSigint);
    }
}

async function promptAutoOrderFlow(rl, ctx) {
    console.log('\nOperator:');
    console.log('  [1] Tri (default)');
    console.log('  [2] IM3');
    const opChoice = (await rl.question('Pilih operator (1/2): ')).trim();
    const operator = normalizeOperator(opChoice === '2' ? 'im3' : 'tri');

    const terms = normalizeTerms(
        await rl.question('Preferensi angka nomor (opsional 1-8 digit, Enter untuk bebas): ')
    );
    const targetRaw =
        (await rl.question(`Target jumlah pesanan (1-${MAX_AUTO_TARGET}, default 1): `)).trim() || '1';
    const target = normalizeTargetCount(targetRaw);

    const workersRaw =
        (
            await rl.question(
                `Jumlah worker bersamaan (1-${MAX_AUTO_WORKERS}, default ${DEFAULT_AUTO_WORKERS}): `
            )
        ).trim() || String(DEFAULT_AUTO_WORKERS);
    const workers = normalizeWorkerCount(workersRaw);

    return runAutoOrderWithAbort(ctx, { operator, terms, target, workers }, rl);
}

async function main() {
    const rawArgv = process.argv.slice(2);
    const args = parseCliArgs(rawArgv);
    if (args.help) {
        printCliHelp();
        return;
    }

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
    const telegramApi =
        config.telegramBotToken && config.telegramChatId
            ? createTelegramApi({ botToken: config.telegramBotToken })
            : null;
    const ctx = {
        esim,
        zaymail,
        outputDir: config.outputDir,
        telegramApi,
        telegramChatId: config.telegramChatId
    };

    if (args.auto) {
        const hasDirectFlags = rawArgv.some((arg) =>
            ['--operator', '-o', '--target', '-t', '--workers', '-w', '--terms', '-d', '--digit'].some(
                (f) => arg === f || arg.startsWith(`${f}=`)
            )
        );
        if (hasDirectFlags) {
            await runAutoOrderWithAbort(ctx, {
                operator: args.operator,
                terms: args.terms,
                target: args.target,
                workers: args.workers
            });
            return;
        }
        const rl = readline.createInterface({ input, output });
        console.log('=== eSIM IOH + ZayMail Auto Order QRIS ===');
        try {
            await promptAutoOrderFlow(rl, ctx);
        } finally {
            rl.close();
        }
        return;
    }

    const rl = readline.createInterface({ input, output });
    console.log('=== eSIM IOH + ZayMail CLI ===');
    try {
        while (true) {
            console.log('\nMenu Utama:');
            console.log('  [1] Buat pesanan baru');
            console.log('  [2] Cek pesanan tersimpan');
            console.log('  [3] Lihat output berhasil (nomor & email)');
            console.log('  [4] Auto Order QRIS (dengan target)');
            console.log('  [0] Keluar');
            const choice = (await rl.question('Pilih menu: ')).trim();
            if (choice === '1') {
                await createOrderFlow(rl, ctx);
            } else if (choice === '2') {
                await listSavedOrdersFlow(rl, ctx);
            } else if (choice === '3') {
                showCompletedOutputs(config.outputDir);
            } else if (choice === '4') {
                try {
                    await promptAutoOrderFlow(rl, ctx);
                } catch (err) {
                    console.error(`Gagal auto order: ${err.message}`);
                }
            } else if (choice === '0') {
                break;
            } else {
                console.log('Menu tidak valid.');
            }
        }
    } finally {
        rl.close();
    }
}

main().catch((err) => {
    console.error('Error fatal:', err?.message || err);
    process.exit(1);
});
