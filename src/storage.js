import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { decodeDataUrl, isOrderPaid } from './esimClient.js';

function ensureDir(dir) {
    mkdirSync(dir, { recursive: true });
}

export function getStoragePaths(outputDir) {
    return {
        ordersJson: join(outputDir, 'orders.json'),
        nomorEmailTxt: join(outputDir, 'nomor-email.txt'),
        successTxt: join(outputDir, 'success.txt')
    };
}

export function loadOrders(outputDir) {
    const { ordersJson } = getStoragePaths(outputDir);
    if (!existsSync(ordersJson)) return [];
    try {
        const parsed = JSON.parse(readFileSync(ordersJson, 'utf8'));
        return Array.isArray(parsed) ? parsed : [];
    } catch {
        return [];
    }
}

export function saveQrImage(outputDir, prefix, label, dataUrl) {
    const decoded = decodeDataUrl(dataUrl);
    if (!decoded) return null;
    ensureDir(outputDir);
    const safeLabel = String(label || 'qr').replace(/[^a-zA-Z0-9_-]/g, '');
    const filePath = join(outputDir, `${prefix}-${safeLabel}.${decoded.ext}`);
    writeFileSync(filePath, decoded.buffer);
    return filePath;
}

export function isCompletedOrder(o) {
    return Boolean(
        o?.msisdn &&
            o?.email &&
            (o.paid ||
                isOrderPaid(o.lastStatus) ||
                o.hasInstallationQr ||
                o.installQrFile ||
                o.lpa ||
                o.activationCode)
    );
}

export function formatSimpleResultLine(o) {
    return o?.zaymailToken ? `${o.msisdn}|${o.email}|${o.zaymailToken}` : `${o?.msisdn}|${o?.email}`;
}

function rebuildTextOutputs(outputDir, orders) {
    const { nomorEmailTxt, successTxt } = getStoragePaths(outputDir);
    const completed = orders.filter(isCompletedOrder);

    const simpleLines = completed.map(formatSimpleResultLine);
    writeFileSync(nomorEmailTxt, simpleLines.join('\n') + (simpleLines.length ? '\n' : ''), 'utf8');

    const detailLines = completed.map((o) => {
        const parts = [
            o.updatedAt || o.created || new Date().toISOString(),
            String(o.operator || '').toUpperCase(),
            o.msisdn,
            o.email
        ];
        if (o.zaymailToken) parts.push(`token=${o.zaymailToken}`);
        if (o.orderCode) parts.push(`ref=${o.orderCode}`);
        if (o.lpa) parts.push(`lpa=${o.lpa}`);
        else if (o.activationCode) parts.push(`code=${o.activationCode}`);
        if (o.installQrFile) parts.push(`qr=${o.installQrFile}`);
        return parts.join(' | ');
    });
    writeFileSync(successTxt, detailLines.join('\n') + (detailLines.length ? '\n' : ''), 'utf8');
}

/**
 * Upserts an order record into orders.json, saves QR PNG images to disk,
 * and updates nomor-email.txt & success.txt for completed orders.
 */
export function upsertOrderRecord(outputDir, record) {
    ensureDir(outputDir);
    const orders = loadOrders(outputDir);
    const nowIso = new Date().toISOString();

    const normalized = {
        ...record,
        updatedAt: nowIso
    };

    if (normalized.qrisDataUrl && !normalized.qrisFile) {
        normalized.qrisFile = saveQrImage(
            outputDir,
            'qris',
            normalized.msisdn || normalized.id,
            normalized.qrisDataUrl
        );
    }
    if (normalized.installationDataUrl && !normalized.installQrFile) {
        normalized.installQrFile = saveQrImage(
            outputDir,
            'esim-qr',
            normalized.msisdn || normalized.id,
            normalized.installationDataUrl
        );
    }

    const toStore = { ...normalized };
    if (normalized.installationDataUrl) {
        toStore.hasInstallationQr = true;
    }
    if (
        isOrderPaid(normalized.lastStatus) ||
        normalized.installationDataUrl ||
        normalized.lpa ||
        normalized.activationCode
    ) {
        toStore.paid = true;
    }
    delete toStore.qrisDataUrl;
    delete toStore.installationDataUrl;

    const idx = orders.findIndex(
        (item) =>
            (toStore.id && item.id === toStore.id) ||
            (toStore.orderCode && item.orderCode === toStore.orderCode)
    );
    if (idx >= 0) {
        orders[idx] = { ...orders[idx], ...toStore };
    } else {
        orders.unshift(toStore);
    }

    const { ordersJson } = getStoragePaths(outputDir);
    writeFileSync(ordersJson, JSON.stringify(orders, null, 2), 'utf8');
    rebuildTextOutputs(outputDir, orders);

    return idx >= 0 ? orders[idx] : orders[0];
}

/**
 * Remove a single order record and its QR PNG files from outputDir; delete text/json files if none remain.
 */
export function purgeOrderRecord(outputDir, orderOrId) {
    if (!outputDir || !orderOrId || !existsSync(outputDir)) return false;

    const isStringNeedle = typeof orderOrId === 'string';
    const needle = isStringNeedle
        ? { id: orderOrId, orderCode: orderOrId, msisdn: orderOrId }
        : orderOrId;

    const matchesOrder = (item) => {
        if (!item) return false;
        if (isStringNeedle) {
            return (
                item.id === orderOrId ||
                item.orderCode === orderOrId ||
                item.msisdn === orderOrId
            );
        }
        if (needle.id && item.id === needle.id) return true;
        if (needle.orderCode && item.orderCode === needle.orderCode) return true;
        if (!needle.id && !needle.orderCode && needle.msisdn && item.msisdn === needle.msisdn) {
            return true;
        }
        return false;
    };

    const orders = loadOrders(outputDir);
    const matched = orders.filter(matchesOrder);
    const remaining = orders.filter((item) => !matchesOrder(item));

    const filesToDelete = new Set();
    const collectPaths = (rec) => {
        if (!rec) return;
        if (rec.qrisFile) filesToDelete.add(rec.qrisFile);
        if (rec.installQrFile) filesToDelete.add(rec.installQrFile);
        if (rec.msisdn) {
            filesToDelete.add(join(outputDir, `qris-${rec.msisdn}.png`));
            filesToDelete.add(join(outputDir, `esim-qr-${rec.msisdn}.png`));
        }
    };

    if (!isStringNeedle) collectPaths(needle);
    matched.forEach(collectPaths);

    for (const filePath of filesToDelete) {
        rmSync(filePath, { force: true });
    }

    const { ordersJson, nomorEmailTxt, successTxt } = getStoragePaths(outputDir);
    if (remaining.length === 0) {
        rmSync(ordersJson, { force: true });
        rmSync(nomorEmailTxt, { force: true });
        rmSync(successTxt, { force: true });
    } else if (matched.length > 0) {
        writeFileSync(ordersJson, JSON.stringify(remaining, null, 2), 'utf8');
        rebuildTextOutputs(outputDir, remaining);
    }

    return matched.length > 0 || filesToDelete.size > 0;
}

/**
 * Remove all stored files inside outputDir.
 */
export function clearAllOutputData(outputDir) {
    if (!outputDir || !existsSync(outputDir)) return 0;
    const entries = readdirSync(outputDir);
    for (const entry of entries) {
        rmSync(join(outputDir, entry), { recursive: true, force: true });
    }
    return entries.length;
}
