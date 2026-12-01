import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

/**
 * Loads KEY=VALUE pairs from a .env file into process.env without overwriting existing vars.
 */
export function loadEnvFile(envPath) {
    if (!existsSync(envPath)) return;
    const lines = readFileSync(envPath, 'utf8').split(/\r?\n/);
    for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line || line.startsWith('#')) continue;
        const eqIdx = line.indexOf('=');
        if (eqIdx === -1) continue;
        const key = line.slice(0, eqIdx).trim();
        let val = line.slice(eqIdx + 1).trim();
        if (
            (val.startsWith('"') && val.endsWith('"')) ||
            (val.startsWith("'") && val.endsWith("'"))
        ) {
            val = val.slice(1, -1);
        }
        if (key && process.env[key] === undefined) {
            process.env[key] = val;
        }
    }
}

function parsePositiveInt(raw, fallback) {
    const num = Number(raw);
    return Number.isFinite(num) && num > 0 ? Math.floor(num) : fallback;
}

/**
 * Loads application configuration from .env and process.env.
 */
export function loadConfig(cwd = process.cwd()) {
    loadEnvFile(resolve(cwd, '.env'));

    const allowedIdsRaw = (process.env.TELEGRAM_ALLOWED_IDS || '').trim();
    const telegramAllowedIds = new Set(
        allowedIdsRaw
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean)
    );
    const telegramChatId =
        (process.env.TELEGRAM_CHAT_ID || '').trim() || [...telegramAllowedIds][0] || '';

    return {
        esimBaseUrl: (process.env.ESIM_BASE_URL || 'https://ola-api.ioh.co.id/api').replace(/\/+$/, ''),
        triPackageId: parsePositiveInt(process.env.TRI_PACKAGE_ID, 0),
        triMaxPrice: parsePositiveInt(process.env.TRI_MAX_PRICE, 1),
        im3BaseUrl: (process.env.IM3_ESIM_BASE_URL || 'https://im3shop.ioh.co.id/api').replace(/\/+$/, ''),
        im3PackageId: parsePositiveInt(process.env.IM3_PACKAGE_ID, 0),
        im3MaxPrice: parsePositiveInt(process.env.IM3_MAX_PRICE, 1),
        esimContactName: String(process.env.ESIM_CONTACT_NAME || '').trim(),
        esimContactPhone: String(process.env.ESIM_CONTACT_PHONE || '').trim(),
        zaymailBaseUrl: (process.env.ZAYMAIL_BASE_URL || '').replace(/\/+$/, ''),
        zaymailDomain: (process.env.ZAYMAIL_DOMAIN || '').trim(),
        outputDir: resolve(cwd, process.env.OUTPUT_DIR || './output'),
        telegramBotToken: (process.env.TELEGRAM_BOT_TOKEN || '').trim(),
        telegramChatId,
        telegramAllowedIds
    };
}
