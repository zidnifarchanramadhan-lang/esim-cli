# eSIM IOH CLI & Telegram Bot (Tri & IM3)

Alat CLI dan bot Telegram berbasis **Node.js (>= 20)** tanpa dependency eksternal untuk memesan eSIM IOH paket **Rp1 (`Perdana eSIM 5GB`)** dengan pembayaran **QRIS** serta pembuatan email sementara dan verifikasi **OTP email 4 digit otomatis** melalui **ZayMail**.

## Fitur Utama

- **Mendukung Dua Operator IOH**:
  - **Tri Rp1** via `https://ola-api.ioh.co.id/api` (`perdana.tri.co.id`) — termasuk auto-verifikasi OTP email 4 digit via ZayMail.
  - **IM3 Rp1** via `https://im3shop.ioh.co.id/api` (`im3shop.ioh.co.id`) — termasuk auto-verifikasi OTP email 4 digit via ZayMail.
- **Mode CLI Interaktif (`npm start`)**: Cari nomor bebas atau filter 1–8 digit, buat alamat email ZayMail otomatis, buat pesanan (single-shot tanpa auto-retry ganda), cek status pembayaran, ambil QR instalasi eSIM, dan baca inbox ZayMail.
- **Mode Auto Order Paralel (`npm run auto`)**: Jalankan auto-order hingga `400` target dengan `1–4` worker paralel; setiap order memakai email ZayMail baru, mengirim QRIS & QR instalasi eSIM (opsional ke Telegram), dan melanjutkan target berikutnya setelah pembayaran terkonfirmasi.
- **Mode Bot Telegram (`npm run tele`)**: Kendali penuh dari chat Telegram lewat inline menu maupun perintah teks, pantau pembayaran otomatis, kirim QR eSIM + file `<nomor>.txt`, serta pembatasan akses menggunakan `TELEGRAM_ALLOWED_IDS`.
- **Tanpa Dependency Eksternal**: Menggunakan modul bawaan Node.js (`fetch`, `FormData`, `node:fs`, `node:test`).

## Prasyarat

- **Node.js `>= 20.0.0`**

## Struktur Proyek

```text
esim-cli/
├── src/
│   ├── cli.js           # Antarmuka CLI interaktif & runner --auto
│   ├── autoOrder.js     # Mesin auto-order paralel (1-4 worker) & pemantauan QRIS
│   ├── telegram.js      # Bot Telegram (polling, inline keyboard, & handler perintah)
│   ├── telegramApi.js   # Wrapper Telegram Bot API (sendMessage, sendPhoto, sendDocument)
│   ├── esimClient.js    # Client API IOH Tri & IM3 serta alur request/validasi OTP email
│   ├── zaymail.js       # Client REST API disposable email ZayMail
│   ├── storage.js       # Penyimpanan riwayat order (orders.json), hasil teks, & QR PNG
│   └── config.js        # Loader konfigurasi dari .env dan environment variables
├── test/
│   └── esim-cli.test.js # Unit test (node:test)
├── .env.example         # Template konfigurasi environment
├── .gitignore
├── package.json
└── README.md
```

## Instalasi & Konfigurasi

1. Clone repositori lalu masuk ke folder proyek:
   ```bash
   git clone https://github.com/zidnifarchanramadhan-lang/esim-cli.git
   cd esim-cli
   ```

2. Salin template `.env.example` menjadi `.env`:
   ```bash
   cp .env.example .env
   ```
   *(Di Windows PowerShell/CMD bisa menggunakan `copy .env.example .env`.)*

3. Edit file `.env` dan isi token/ID Anda:

| Variabel | Wajib | Default | Keterangan |
| :--- | :---: | :--- | :--- |
| `ESIM_BASE_URL` | Tidak | `https://ola-api.ioh.co.id/api` | Base URL API Tri |
| `TRI_PACKAGE_ID` | Tidak | *(kosong)* | ID paket Tri spesifik; kosongkan untuk pilih otomatis |
| `TRI_MAX_PRICE` | Tidak | `1` | Batas harga maksimal paket Tri (`1` = khusus Rp1) |
| `IM3_ESIM_BASE_URL` | Tidak | `https://im3shop.ioh.co.id/api` | Base URL API IM3 |
| `IM3_PACKAGE_ID` | Tidak | *(kosong)* | ID paket IM3 spesifik; kosongkan untuk pilih otomatis |
| `IM3_MAX_PRICE` | Tidak | `1` | Batas harga maksimal paket IM3 (`1` = khusus Rp1) |
| `ZAYMAIL_BASE_URL` | Ya | `https://YOUR_ZAYMAIL_API_HOST/api` | URL REST API disposable email ZayMail Anda |
| `ZAYMAIL_DOMAIN` | Tidak | *(kosong)* | Domain email ZayMail opsional |
| `ESIM_CONTACT_NAME` | Tidak | *(kosong)* | Nama kontak default (kosongkan untuk generate otomatis) |
| `ESIM_CONTACT_PHONE` | Tidak | *(kosong)* | Nomor kontak `08...` default (kosongkan untuk generate otomatis) |
| `OUTPUT_DIR` | Tidak | `./output` | Folder penyimpanan file hasil dan gambar QR |
| `TELEGRAM_BOT_TOKEN` | Untuk Bot | `YOUR_TELEGRAM_BOT_TOKEN` | Token bot dari `@BotFather` |
| `TELEGRAM_CHAT_ID` | Opsional | `YOUR_TELEGRAM_CHAT_ID` | Chat ID tujuan notifikasi auto-order CLI |
| `TELEGRAM_ALLOWED_IDS` | Opsional | `YOUR_TELEGRAM_USER_ID` | Daftar Chat/User ID yang diizinkan (pisahkan koma); kosongkan untuk izinkan semua |

## Cara Penggunaan

### 1. Mode CLI Interaktif

```bash
npm start
```

Menu yang tersedia:
- `[1]` Buat pesanan baru (pilih operator Tri/IM3, preferensi digit opsional, ZayMail otomatis atau email sendiri)
- `[2]` Cek pesanan tersimpan (cek status pembayaran, ambil QR instalasi eSIM, cek inbox ZayMail)
- `[3]` Lihat output berhasil (`output/nomor-email.txt`)
- `[4]` Auto Order QRIS (dengan target & jumlah worker)

### 2. Mode Auto Order Paralel (Terminal)

```bash
# Mode interaktif
npm run auto

# Langsung dengan parameter
npm run auto -- --operator tri --target 20 --workers 4 --terms 2026
npm run auto -- --operator im3 --target 10 --workers 2
```

Opsi CLI `--auto`:
- `--operator`, `-o`: `tri` atau `im3` (default: `tri`)
- `--target`, `-t`: jumlah target `1..400` (default: `1`)
- `--workers`, `-w`: jumlah worker bersamaan `1..4` (default: `4`)
- `--terms`, `-d`, `--digit`: filter angka nomor `1–8` digit (opsional)

### 3. Mode Bot Telegram

```bash
npm run tele
```

Daftar perintah di Telegram:

| Perintah | Keterangan |
| :--- | :--- |
| `/menu` atau `/start` | Tampilkan tombol menu interaktif |
| `/target [tri\|im3] <jumlah> [worker] [digit]` | Auto order paralel `1–400` target, `1–4` worker (alias `/gas`) |
| `/beli [tri\|im3] [digit]` | Langsung buat 1 pesanan dengan ZayMail dan pantau pembayaran (alias `/auto`) |
| `/tri [digit]` / `/im3 [digit]` | Cari dan pilih nomor secara manual |
| `/order <tri\|im3> [digit]` | Cek penawaran nomor berdasarkan operator & digit |
| `/list` | Lihat hasil tersimpan di `nomor-email.txt` |
| `/inbox [nomor \| email token]` | Cek inbox ZayMail berdasarkan nomor tersimpan atau `email token` |
| `/flush` atau `/kirim` | Kirim seluruh hasil tersimpan sebagai file `.txt` lalu bersihkan folder output |
| `/stop` | Hentikan proses `/target` yang sedang berjalan |
| `/id` | Tampilkan Chat ID dan User ID Telegram |

## Format Output

Setiap pesanan yang terkonfirmasi lunas dicatat ke direktori `OUTPUT_DIR` (default `./output`):
- `nomor-email.txt` — daftar ringkas berformat `nomor|email|token_zaymail`
- `success.txt` — log lengkap (timestamp, operator, nomor, email, token, kode referensi, LPA/kode aktivasi, path file QR)
- `orders.json` — metadata riwayat pesanan terstruktur
- `qris-<nomor>.png` — gambar QRIS pembayaran
- `esim-qr-<nomor>.png` — gambar QR instalasi eSIM

*(Pada mode Bot Telegram, file pesanan akan otomatis dibersihkan setelah QR instalasi dan file `.txt` berhasil dikirim ke chat.)*

## Pengujian

```bash
npm test
```
