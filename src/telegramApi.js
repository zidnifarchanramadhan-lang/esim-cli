/**
 * Create a lightweight Telegram Bot API client using Node built-in fetch and FormData.
 * @param {{ botToken: string, fetchFn?: typeof fetch }} options
 */
export function createTelegramApi({ botToken, fetchFn = fetch }) {
    const token = String(botToken || '').trim();
    if (!token) {
        throw new Error('TELEGRAM_BOT_TOKEN wajib diisi di .env');
    }

    const apiBase = `https://api.telegram.org/bot${token}`;

    async function call(method, body = {}) {
        const res = await fetchFn(`${apiBase}/${method}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body)
        });
        const data = await res.json();
        if (!data.ok) {
            throw new Error(data.description || `Telegram API ${method} gagal`);
        }
        return data.result;
    }

    async function uploadMedia(method, fieldName, mimeType, chatId, buffer, filename, caption, replyMarkup) {
        const form = new FormData();
        form.append('chat_id', String(chatId));
        form.append(fieldName, new Blob([buffer], { type: mimeType }), filename);
        if (caption) form.append('caption', caption);
        if (replyMarkup) form.append('reply_markup', JSON.stringify(replyMarkup));

        const res = await fetchFn(`${apiBase}/${method}`, { method: 'POST', body: form });
        const data = await res.json();
        if (!data.ok) {
            throw new Error(data.description || `Telegram ${method} gagal`);
        }
        return data.result;
    }

    async function sendPhoto(chatId, buffer, filename, caption, replyMarkup) {
        return uploadMedia('sendPhoto', 'photo', 'image/png', chatId, buffer, filename, caption, replyMarkup);
    }

    async function sendDocument(chatId, buffer, filename, caption, replyMarkup) {
        return uploadMedia(
            'sendDocument',
            'document',
            'text/plain; charset=utf-8',
            chatId,
            buffer,
            filename,
            caption,
            replyMarkup
        );
    }

    return {
        call,
        sendPhoto,
        sendDocument
    };
}
