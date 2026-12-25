/* ============================================================================
   Mavr landing — statik server + arizalarni uzatish.
   Qo'shimcha npm paketi YO'Q (faqat Node 20+ standart kutubxonasi).

   Ishga tushirish:  node server.js       ->  http://localhost:4500

   Yo'llar:
     GET  /                    -> index.html
     GET  /2plus6              -> 2plus6/index.html
     GET  /vakansiyalar        -> vakansiyalar/index.html
     POST /api/ariza           -> CRM "Ingliz tili" voronkasiga lid
     POST /api/vakansiya       -> HR Telegram kanaliga rezyume
     GET  /api/health          -> holat
   ========================================================================= */
require('node:fs');
const http = require('node:http');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');

// ── .env (oddiy o'qish — dotenv paketi kerak emas) ──────────────────────────
(function loadEnv() {
    const file = path.join(__dirname, '.env');
    if (!fs.existsSync(file)) return;
    for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
        const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*)$/.exec(line);
        if (!m) continue;
        const value = m[2].trim().replace(/^["']|["']$/g, '');
        if (!(m[1] in process.env)) process.env[m[1]] = value;
    }
})();

const PORT = Number(process.env.PORT) || 4500;
// Mavr Student App — darslik QR kodlari shu yerga yo'naltiriladi
const APP_URL = (process.env.APP_URL || 'https://mavr-app-production.up.railway.app').replace(/\/+$/, '');
const ROOT = __dirname;

// CRM (Mavriyat admin panel) — o'quvchi arizalari shu yerga tushadi
const CRM_URL = (process.env.CRM_URL || '').replace(/\/+$/, '');
const CRM_WEBHOOK_SECRET = process.env.CRM_WEBHOOK_SECRET || '';

// HR Telegram kanali — vakansiya arizalari shu yerga tushadi
const HR_BOT_TOKEN = process.env.HR_BOT_TOKEN || '';
const HR_CHAT_ID = process.env.HR_CHAT_ID || '';

// Tashqi xizmat sozlanmagan bo'lsa ariza yo'qolmasin — diskka yoziladi
const INBOX_DIR = path.join(ROOT, 'arizalar');

const MAX_BODY = 9 * 1024 * 1024;   // 9 MB (CV fayli bilan birga)

const MIME = {
    '.html': 'text/html; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.webp': 'image/webp',
    '.ico': 'image/x-icon',
    '.woff2': 'font/woff2',
    '.txt': 'text/plain; charset=utf-8',
    '.xml': 'application/xml; charset=utf-8',
    '.mp3': 'audio/mpeg',
};

// ── Yordamchilar ────────────────────────────────────────────────────────────

function sendJson(res, code, payload) {
    const body = JSON.stringify(payload);
    res.writeHead(code, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': Buffer.byteLength(body),
        'Cache-Control': 'no-store',
    });
    res.end(body);
}

function readBody(req) {
    return new Promise((resolve, reject) => {
        const chunks = [];
        let size = 0;
        req.on('data', c => {
            size += c.length;
            if (size > MAX_BODY) { reject(new Error('Fayl yoki so\'rov hajmi juda katta (9 MB dan oshdi)')); req.destroy(); return; }
            chunks.push(c);
        });
        req.on('end', () => resolve(Buffer.concat(chunks)));
        req.on('error', reject);
    });
}

// JSON ham, multipart ham qabul qilinadi (CV fayli multipart bilan keladi)
async function parsePayload(req) {
    const raw = await readBody(req);
    const type = String(req.headers['content-type'] || '');
    if (type.includes('application/json')) {
        return { fields: JSON.parse(raw.toString('utf8') || '{}'), file: null };
    }
    if (type.includes('multipart/form-data')) {
        const form = await new Response(raw, { headers: { 'content-type': type } }).formData();
        const fields = {};
        let file = null;
        for (const [key, value] of form.entries()) {
            if (typeof value === 'string') { fields[key] = value; continue; }
            if (value.size > 0) file = { name: value.name, type: value.type, bytes: Buffer.from(await value.arrayBuffer()) };
        }
        return { fields, file };
    }
    return { fields: Object.fromEntries(new URLSearchParams(raw.toString('utf8'))), file: null };
}

function normalizePhone(raw) {
    const digits = String(raw || '').replace(/\D/g, '');
    if (!digits) return '';
    if (digits.length === 9) return '+998' + digits;
    if (digits.length === 12 && digits.startsWith('998')) return '+' + digits;
    return '+' + digits;
}

function clean(value, max = 300) {
    return String(value || '').replace(/[\r\n\t]+/g, ' ').trim().slice(0, max);
}

// Ariza diskka yoziladi (zaxira nusxa — tashqi xizmat ishlamay qolsa ham yo'qolmaydi)
async function saveToInbox(kind, data, file) {
    await fsp.mkdir(INBOX_DIR, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const base = path.join(INBOX_DIR, `${stamp}-${kind}`);
    await fsp.writeFile(base + '.json', JSON.stringify(data, null, 2), 'utf8');
    if (file) await fsp.writeFile(base + '-' + file.name.replace(/[^\w.\-]/g, '_'), file.bytes);
    return base;
}

// ── 1. O'quvchi arizasi -> CRM "Ingliz tili" voronkasi ──────────────────────

async function handleAriza(req, res) {
    let fields;
    try {
        ({ fields } = await parsePayload(req));
    } catch (err) {
        return sendJson(res, 400, { ok: false, error: err.message });
    }

    const name = clean(fields.name, 80) || 'Sayt arizasi';
    const phone = normalizePhone(fields.phone);
    if (!/^\+998\d{9}$/.test(phone)) return sendJson(res, 400, { ok: false, error: 'Telefon raqami kerak' });
    const LANGS = ['english', 'german', 'korean'];
    const language = LANGS.includes(fields.language) ? fields.language : 'english';

    // Menejer qo'ng'iroq qilishdan oldin ko'radigan izoh
    const note = [
        fields.formName ? 'Forma: ' + clean(fields.formName, 60) : '',
        fields.page ? 'Sahifa: ' + clean(fields.page, 40) : '',
        fields.daraja ? 'Daraja: ' + clean(fields.daraja, 40) : '',
        fields.manba ? 'Manba: ' + clean(fields.manba, 80) : '',
        clean(fields.note, 200),
    ].filter(Boolean).join(' | ');

    const lead = {
        name,
        phone,
        language,                       // 2+6 sayti: english / german / korean voronkasi
        source: 'organik',              // sayt (mavr.uz) — organik lid
        contactTime: clean(fields.contactTime, 40),
        note,
        externalId: 'mavr_' + Date.now().toString(36),
        utmSource: clean(fields.utm_source, 40) || 'sayt',
        utmCampaign: clean(fields.utm_campaign, 80) || clean(fields.utm_medium, 40),
        utmContent: clean(fields.utm_content, 80),
    };

    if (!CRM_URL || !CRM_WEBHOOK_SECRET) {
        const saved = await saveToInbox('lid', lead, null);
        console.warn('[ariza] CRM sozlanmagan (CRM_URL / CRM_WEBHOOK_SECRET) — diskka saqlandi:', saved + '.json');
        return sendJson(res, 200, { ok: true, saved: true });
    }

    try {
        const crmRes = await fetch(CRM_URL + '/api/leads', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Webhook-Secret': CRM_WEBHOOK_SECRET },
            body: JSON.stringify(lead),
            signal: AbortSignal.timeout(12000),
        });
        const data = await crmRes.json().catch(() => ({}));
        if (!crmRes.ok) throw new Error(data.error || 'CRM javobi: ' + crmRes.status);
        console.log(`[ariza] CRM'ga yuborildi  ism="${name}" tel=${phone} id=${data.id || '-'}`);
        return sendJson(res, 200, { ok: true, id: data.id || null });
    } catch (err) {
        // Lid hech qachon yo'qolmasligi kerak — xatoda ham diskka yoziladi
        const saved = await saveToInbox('lid', { ...lead, xato: err.message }, null);
        console.error('[ariza] CRM XATO:', err.message, '— diskka saqlandi:', saved + '.json');
        retryLead(lead, 0);
        return sendJson(res, 200, { ok: true, saved: true });
    }
}

// CRM vaqtincha ishlamasa — lid 1, 5, 20 daqiqa va 1, 3 soatdan keyin qayta yuboriladi
const RETRY_MIN = [1, 5, 20, 60, 180];
function retryLead(lead, i) {
    if (i >= RETRY_MIN.length) { console.error('[ariza] QAYTA YUBORILMADI (diskda bor):', lead.externalId); return; }
    setTimeout(async () => {
        try {
            const r = await fetch(CRM_URL + '/api/leads', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'X-Webhook-Secret': CRM_WEBHOOK_SECRET },
                body: JSON.stringify(lead), signal: AbortSignal.timeout(12000),
            });
            if (!r.ok) throw new Error('CRM javobi: ' + r.status);
            console.log('[ariza] Qayta urinishda CRM\'ga tushdi:', lead.externalId);
        } catch (err) { retryLead(lead, i + 1); }
    }, RETRY_MIN[i] * 60000).unref();
}

// ── 2. Vakansiya arizasi -> HR Telegram kanali ──────────────────────────────

async function handleVakansiya(req, res) {
    let fields, file;
    try {
        ({ fields, file } = await parsePayload(req));
    } catch (err) {
        return sendJson(res, 400, { ok: false, error: err.message });
    }

    const name = clean(fields.name, 80);
    const phone = normalizePhone(fields.phone);
    if (!name || !phone) return sendJson(res, 400, { ok: false, error: 'Ism va telefon raqami kerak' });

    const application = {
        name,
        phone,
        telegram: clean(fields.telegram, 60),
        vakansiya: clean(fields.vakansiya, 80) || 'Ko\'rsatilmagan',
        cvLink: clean(fields.cvLink, 300),
        page: clean(fields.page, 40),
        sana: new Date().toLocaleString('uz-UZ', { timeZone: 'Asia/Tashkent' }),
    };

    const text = [
        '🧑‍💼 <b>Yangi vakansiya arizasi</b>',
        '',
        `<b>Ism:</b> ${application.name}`,
        `<b>Telefon:</b> ${application.phone}`,
        application.telegram ? `<b>Telegram:</b> ${application.telegram}` : '',
        `<b>Vakansiya:</b> ${application.vakansiya}`,
        application.cvLink ? `<b>CV havolasi:</b> ${application.cvLink}` : '',
        file ? `<b>CV fayli:</b> ${file.name}` : '',
        '',
        `<i>${application.sana} · mavr.uz/vakansiyalar</i>`,
    ].filter(Boolean).join('\n');

    // Zaxira nusxa har doim saqlanadi — Telegram ishlamay qolsa ham ariza qoladi
    await saveToInbox('vakansiya', application, file).catch(() => {});

    // Asosiy yo'l: CRM → HR → Vakansiya (HR bot ham aynan shu manzilga yuboradi)
    let crmOk = false;
    if (CRM_URL && CRM_WEBHOOK_SECRET) {
        try {
            const answers = {};
            if (application.telegram) answers['Telegram'] = application.telegram;
            if (fields.tajriba) answers['Tajriba'] = clean(fields.tajriba, 300);
            if (application.cvLink) answers['CV havola'] = application.cvLink;
            answers['Manba'] = clean(fields.manba, 80) || 'mavr.uz/vakansiyalar';
            const r = await fetch(CRM_URL.replace(/\/+$/, '') + '/api/hr/webhook', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'X-Webhook-Secret': CRM_WEBHOOK_SECRET },
                body: JSON.stringify({
                    full_name: name, contact_phone: phone,
                    telegram_username: String(application.telegram || '').replace(/^@/, ''),
                    vacancy_name: application.vakansiya, answers_labeled: answers, utm_source: clean(fields.utm_source, 40) || 'sayt',
                }),
                signal: AbortSignal.timeout(15000),
            });
            crmOk = r.ok;
            console.log(`[vakansiya] CRM HR: ${r.status} ism="${name}" yo'nalish=${application.vakansiya}`);
        } catch (err) {
            console.error('[vakansiya] CRM HR XATO:', err.message, '— ariza diskda saqlangan');
        }
    }

    if (!HR_BOT_TOKEN || !HR_CHAT_ID) {
        return sendJson(res, 200, { ok: true, crm: crmOk, saved: true });
    }

    try {
        const api = `https://api.telegram.org/bot${HR_BOT_TOKEN}/`;
        if (file) {
            const form = new FormData();
            form.set('chat_id', HR_CHAT_ID);
            form.set('caption', text.slice(0, 1000));
            form.set('parse_mode', 'HTML');
            form.set('document', new File([file.bytes], file.name, { type: file.type || 'application/octet-stream' }));
            const r = await fetch(api + 'sendDocument', { method: 'POST', body: form, signal: AbortSignal.timeout(20000) });
            if (!r.ok) throw new Error('Telegram sendDocument: ' + r.status);
        } else {
            const r = await fetch(api + 'sendMessage', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ chat_id: HR_CHAT_ID, text, parse_mode: 'HTML', disable_web_page_preview: true }),
                signal: AbortSignal.timeout(12000),
            });
            if (!r.ok) throw new Error('Telegram sendMessage: ' + r.status);
        }
        console.log(`[vakansiya] HR kanaliga yuborildi  ism="${name}" yo'nalish=${application.vakansiya}`);
        return sendJson(res, 200, { ok: true });
    } catch (err) {
        console.error('[vakansiya] TELEGRAM XATO:', err.message, '— ariza diskda saqlangan');
        return sendJson(res, 200, { ok: true, saved: true });
    }
}

// ── 3. Statik fayllar ───────────────────────────────────────────────────────

function serveStatic(req, res, urlPath) {
    let rel = decodeURIComponent(urlPath);
    if (rel.endsWith('/')) rel += 'index.html';

    let file = path.join(ROOT, path.normalize(rel).replace(/^(\.\.[/\\])+/, ''));
    if (!file.startsWith(ROOT)) { res.writeHead(403).end('Ruxsat yo\'q'); return; }

    // "Toza" manzillar: /2plus6 -> /2plus6/index.html
    if (!path.extname(file)) {
        if (fs.existsSync(path.join(file, 'index.html'))) file = path.join(file, 'index.html');
        else if (fs.existsSync(file + '.html')) file += '.html';
    }
    // Ichki fayllar tashqariga ochilmaydi
    if (/(^|[\\/])(server\.js|\.env|arizalar|README\.md|package\.json)([\\/]|$)/i.test(path.relative(ROOT, file))) {
        res.writeHead(404).end('Topilmadi');
        return;
    }

    fs.readFile(file, (err, buf) => {
        if (err) {
            fs.readFile(path.join(ROOT, '404.html'), (e2, page) => {
                res.writeHead(404, { 'Content-Type': 'text/html; charset=utf-8' });
                res.end(e2 ? '<h1>404</h1>' : page);
            });
            return;
        }
        const ext = path.extname(file).toLowerCase();
        // Audio: iPhone (Safari) bo'lak-bo'lak so'raydi (Range), 206 javobsiz ijro etmaydi
        if (ext === '.mp3') {
            const h = { 'Content-Type': 'audio/mpeg', 'Accept-Ranges': 'bytes', 'Cache-Control': 'public, max-age=3600', 'X-Content-Type-Options': 'nosniff' };
            const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
            if (m && (m[1] || m[2])) {
                const start = m[1] ? Number(m[1]) : Math.max(0, buf.length - Number(m[2]));
                const end = m[1] && m[2] ? Math.min(Number(m[2]), buf.length - 1) : buf.length - 1;
                if (start > end || start >= buf.length) { res.writeHead(416, { 'Content-Range': `bytes */${buf.length}` }); return res.end(); }
                res.writeHead(206, { ...h, 'Content-Range': `bytes ${start}-${end}/${buf.length}`, 'Content-Length': end - start + 1 });
                return res.end(buf.subarray(start, end + 1));
            }
            res.writeHead(200, { ...h, 'Content-Length': buf.length });
            return res.end(buf);
        }
        res.writeHead(200, {
            'Content-Type': MIME[ext] || 'application/octet-stream',
            // CSS/JS tez-tez yangilanadi — brauzer eski nusxada qolib ketmasin
            // (ETag orqali tekshiradi, keshsiz emas). Rasm/shrift esa uzoq keshlanadi.
            'Cache-Control': /.(html|css|js)$/.test(ext) ? 'no-cache' : 'public, max-age=86400',
            'X-Content-Type-Options': 'nosniff',
        });
        res.end(buf);
    });
}

// ── Server ──────────────────────────────────────────────────────────────────

const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);

    // Manba havolalari: mavr.uz/ig, /yt, /tg ... (+ ixtiyoriy til: /ig/english)
    const SRC = { ig: ['instagram', 'direct'], igb: ['instagram', 'bio'], igs: ['instagram', 'stories'], yt: ['youtube', 'video'],
        tg: ['telegram', 'kanal'], tgb: ['telegram', 'bot'], tgg: ['telegram', 'guruh'], fb: ['facebook', 'post'],
        tt: ['tiktok', 'video'], sms: ['sms', 'sms'], qr: ['qr', 'banner'] };
    const sm = /^\/(ig|igb|igs|yt|tg|tgb|tgg|fb|tt|sms|qr)(?:\/(english|german|korean|vakansiyalar))?\/?$/i.exec(url.pathname);
    if (sm) {
        const [s, m] = SRC[sm[1].toLowerCase()];
        const to = (sm[2] ? '/' + sm[2].toLowerCase() : '/') + `?utm_source=${s}&utm_medium=${m}` + (url.searchParams.get('c') ? '&utm_campaign=' + encodeURIComponent(url.searchParams.get('c')) : '');
        res.writeHead(302, { Location: to, 'Cache-Control': 'no-cache' });
        return res.end();
    }

    // Eski havolalar (Instagram stories/highlights, bannerlar) -> yangi sahifalar
    const OLD = { '/ingliz-tili': '/english', '/nemis-tili': '/german', '/koreys-tili': '/korean', '/2plus6': '/', '/2+6': '/' };
    const oldTo = OLD[url.pathname.toLowerCase().replace(/\/+$/, '').replace('%2b', '+')];
    if (oldTo) { res.writeHead(302, { Location: oldTo + url.search, 'Cache-Control': 'no-cache' }); return res.end(); }

    // Koreys darsligi QR kodlari: /ko/a/L01-A01 (audio), /ko/a/L01 (dars audiolari), /ko/h/L01 (uy vazifasi → Student App)
    if (/^\/ko\/a\/L\d\d(-[AT]\d\d)?\/?$/i.test(url.pathname)) return serveStatic(req, res, '/ko/index.html');
    if (/^\/ko\/h\/L\d\d\/?$/i.test(url.pathname)) {
        res.writeHead(302, { Location: 'https://mavriyat.uz/student', 'Cache-Control': 'no-cache' });
        return res.end();
    }

    // Nemis darsligi QR kodlari: /de/a/L01-A01 (audio), /de/a/L01 (dars audiolari)
    if (/^\/de\/a\/L\d\d(-A\d\d)?\/?$/i.test(url.pathname)) return serveStatic(req, res, '/de/index.html');

    // Ingliz tili yangi darsligi QR kodlari: /a2/L01-A01 (audio), /a2/L01 (dars audiolari)
    if (/^\/a2\/L\d{2,3}(-A\d\d)?\/?$/i.test(url.pathname)) return serveStatic(req, res, '/a2/index.html');

    // Darslikdagi QR kodlar (mavr.uz/a/L01-A01, /h/L01, /v/L01-V1) → Mavr Student App
    const qr = /^\/([ahvAHV])\/([A-Za-z0-9-]{1,20})\/?$/.exec(url.pathname);
    if (qr) {
        res.writeHead(302, { Location: `${APP_URL}/${qr[1].toLowerCase()}/${qr[2]}`, 'Cache-Control': 'no-cache' });
        return res.end();
    }
    if (url.pathname === '/api/health') {
        return sendJson(res, 200, {
            status: 'ok',
            service: 'Mavr landing',
            crm: Boolean(CRM_URL && CRM_WEBHOOK_SECRET),
            hrTelegram: Boolean(HR_BOT_TOKEN && HR_CHAT_ID),
        });
    }
    if (url.pathname === '/api/ariza' && req.method === 'POST') return handleAriza(req, res);
    if (url.pathname === '/api/vakansiya' && req.method === 'POST') return handleVakansiya(req, res);
    if (url.pathname.startsWith('/api/')) return sendJson(res, 404, { ok: false, error: 'Topilmadi' });

    return serveStatic(req, res, url.pathname);
});

if (!CRM_URL || !CRM_WEBHOOK_SECRET) {
    console.warn('[mavr] OGOHLANTIRISH: CRM_URL/CRM_WEBHOOK_SECRET yo\'q — o\'quvchi arizalari faqat "arizalar/" papkasiga yoziladi.');
}
if (!HR_BOT_TOKEN || !HR_CHAT_ID) {
    console.warn('[mavr] OGOHLANTIRISH: HR_BOT_TOKEN/HR_CHAT_ID yo\'q — vakansiya arizalari faqat "arizalar/" papkasiga yoziladi.');
}

server.listen(PORT, () => console.log(`Mavr landing: http://localhost:${PORT}`));
