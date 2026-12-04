const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const crypto = require('node:crypto');
const { randomUUID } = crypto;

const ROOT = __dirname;
const JOBS = path.join(ROOT, '.runtime');
const PORT = Number(process.env.PORT || 4173);
const HOST = process.env.HOST || '0.0.0.0';
const ALLOW_BROWSER_COOKIES = process.env.ALLOW_BROWSER_COOKIES === '1' && HOST === '127.0.0.1';

const activeJobs = new Map();
const tikTokSessions = new Map();
const downloadGate = { active: false, cloudBlockedUntil: 0 };

fs.mkdirSync(JOBS, { recursive: true });

function findExe(name) {
    const suffixes = process.platform === 'win32' ? ['.exe', ''] : ['', '.exe'];
    const dirs = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
    if (process.env.LOCALAPPDATA) dirs.unshift(path.join(process.env.LOCALAPPDATA, 'Microsoft', 'WinGet', 'Links'));
    for (const dir of dirs) {
        for (const suffix of suffixes) {
            const candidate = path.join(dir, name + suffix);
            if (fs.existsSync(candidate)) return candidate;
        }
    }
    return null;
}

const BIN = { 'yt-dlp': findExe('yt-dlp'), ffmpeg: findExe('ffmpeg'), ffprobe: findExe('ffprobe') };

function run(bin, args, cwd, onChunk = () => {}) {
    return new Promise((resolve, reject) => {
        const executable = BIN[bin] || bin;
        const child = spawn(executable, args, { cwd, windowsHide: true, shell: false });
        let log = '';
        child.stdout.on('data', b => { const s = b.toString(); log = (log + s).slice(-12000); onChunk(s); });
        child.stderr.on('data', b => { const s = b.toString(); log = (log + s).slice(-12000); onChunk(s); });
        child.on('error', e => reject(new Error(`${bin} не найден. Установите yt-dlp и FFmpeg, затем перезапустите сайт.`)));
        child.on('close', code => code === 0 ? resolve(log) : reject(new Error(log.trim().slice(-1800) || `${bin} завершился с кодом ${code}`)));
    });
}

function send(res, status, data) {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(data));
}

function readBody(req) {
    return new Promise((resolve, reject) => {
        let raw = '';
        req.on('data', chunk => {
            raw += chunk;
            if (raw.length > 70 * 1024 * 1024) { reject(new Error('Слишком большой запрос')); req.destroy(); }
        });
        req.on('end', () => { try { resolve(JSON.parse(raw)); } catch { reject(new Error('Некорректные данные запроса')); } });
        req.on('error', reject);
    });
}

const MAX_VIDEO_UPLOAD = 1024 * 1024 * 1024;

function receiveUpload(req, dir) {
    return new Promise((resolve, reject) => {
        const type = req.headers['content-type'] || '';
        const boundary = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(type);
        if (!/^multipart\/form-data/i.test(type) || !boundary) return reject(new Error('Не удалось прочитать загрузку. Выберите файл и повторите попытку.'));
        
        const marker = Buffer.from(`\r\n--${boundary[1] || boundary[2]}`);
        let buffer = Buffer.alloc(0), state = 'first', current = null, ended = false, settled = false, total = 0;
        let videoPath = '', videoBytes = 0, banner = null;
        const parts = new Map();
        
        const fail = error => { if (settled) return; settled = true; if (current?.fd != null) { try { fs.closeSync(current.fd); } catch {} } reject(error); };
        
        const consumePart = data => {
            if (!current || !data.length) return;
            if (current.name === 'video') {
                videoBytes += data.length;
                if (videoBytes > MAX_VIDEO_UPLOAD) throw new Error('Файл больше 1 ГБ. Уменьшите видео и попробуйте снова.');
                fs.writeSync(current.fd, data);
            } else {
                current.chunks.push(data); current.size += data.length;
                if (current.size > (current.name === 'banner' ? 50 * 1024 * 1024 : 100 * 1024)) throw new Error('Слишком большой файл баннера или настройки.');
            }
        };
        
        const finishPart = () => {
            if (!current) return;
            if (current.fd != null) { fs.closeSync(current.fd); current.fd = null; }
            else {
                const value = Buffer.concat(current.chunks);
                if (current.name === 'banner') banner = { data: value, type: current.type, filename: current.filename };
                else parts.set(current.name, value.toString('utf8'));
            }
            current = null;
        };
        
        const pump = final => {
            try {
                while (true) {
                    if (state === 'first') {
                        const start = Buffer.from(`--${boundary[1] || boundary[2]}\r\n`);
                        if (buffer.length < start.length) break;
                        if (!buffer.subarray(0, start.length).equals(start)) throw new Error('Некорректный формат загруженного файла.');
                        buffer = buffer.subarray(start.length); state = 'headers';
                    } else if (state === 'headers') {
                        const end = buffer.indexOf('\r\n\r\n');
                        if (end < 0) { if (buffer.length > 8192) throw new Error('Слишком длинный заголовок файла.'); break; }
                        const headerText = buffer.subarray(0, end).toString('utf8'); buffer = buffer.subarray(end + 4);
                        const disp = /content-disposition:\s*form-data;([^\r\n]+)/i.exec(headerText)?.[1] || '';
                        const name = /name="([^"]+)"/i.exec(disp)?.[1] || '';
                        const filename = /filename="([^"]+)"/i.exec(disp)?.[1] || '';
                        const partType = /content-type:\s*([^\r\n]+)/i.exec(headerText)?.[1]?.trim() || '';
                        
                        if (name === 'video' && filename) {
                            const ext = path.extname(filename).toLowerCase();
                            if (!['.mp4', '.mov', '.m4v', '.webm', '.mkv'].includes(ext)) throw new Error('Поддерживаются видео MP4, MOV, M4V, WebM и MKV.');
                            videoPath = path.join(dir, `uploaded${ext}`);
                            current = { name, type: partType, filename, fd: fs.openSync(videoPath, 'w'), size: 0 };
                        } else {
                            current = { name, type: partType, filename, fd: null, chunks: [], size: 0 };
                        }
                        state = 'body';
                    } else if (state === 'body') {
                        const at = buffer.indexOf(marker);
                        if (at >= 0) { consumePart(buffer.subarray(0, at)); buffer = buffer.subarray(at + marker.length); finishPart(); state = 'afterBoundary'; }
                        else {
                            const safe = buffer.length - marker.length - 2;
                            if (safe > 0) { consumePart(buffer.subarray(0, safe)); buffer = buffer.subarray(safe); }
                            break;
                        }
                    } else if (state === 'afterBoundary') {
                        if (buffer.length < 2) break;
                        if (buffer[0] === 45 && buffer[1] === 45) { buffer = buffer.subarray(2); state = 'done'; }
                        else if (buffer[0] === 13 && buffer[1] === 10) { buffer = buffer.subarray(2); state = 'headers'; }
                        else throw new Error('Некорректная граница частей загрузки.');
                    } else if (state === 'done') break;
                }
                if (final && state !== 'done') throw new Error('Загрузка оборвалась до завершения файла.');
            } catch (error) { fail(error); }
        };
        
        req.on('data', chunk => {
            if (settled) return;
            total += chunk.length;
            if (total > MAX_VIDEO_UPLOAD + 51 * 1024 * 1024) return fail(new Error('Файл больше 1 ГБ. Уменьшите видео и попробуйте снова.'));
            buffer = Buffer.concat([buffer, chunk]); pump(false);
        });
        
        req.on('end', () => {
            if (settled) return;
            ended = true; pump(true);
            if (settled) return;
            try {
                const opts = JSON.parse(parts.get('options') || '{}');
                if (!videoPath || !videoBytes) throw new Error('В загрузке не найден видеофайл.');
                if (!banner?.data?.length) throw new Error('Загрузите и выберите профиль баннера.');
                settled = true; resolve({ videoPath, videoBytes, banner, options: opts });
            } catch (error) { fail(error); }
        });
        req.on('error', fail);
    });
}

function validateYoutube(value) {
    let u;
    try { u = new URL(value); } catch { throw new Error('Проверьте ссылку на YouTube.'); }
    const host = u.hostname.toLowerCase().replace(/^www\./, '');
    const validHost = host === 'youtube.com' || host === 'm.youtube.com' || host === 'youtu.be';
    const hasVideo = host === 'youtu.be' ? u.pathname.length > 1 : Boolean(u.searchParams.get('v') || /^\/(shorts|live|embed)\//.test(u.pathname));
    if (!['http:', 'https:'].includes(u.protocol) || !validHost || !hasVideo) throw new Error('Нужна ссылка на конкретное видео YouTube.');
    return u.href;
}

function formatTime(s) { const n = Math.floor(s); return `${Math.floor(n / 60)}:${String(n % 60).padStart(2, '0')}`; }

async function processVideo(req, res) {
    try {
        const missing = Object.entries(BIN).filter(([, exe]) => !exe).map(([name]) => name);
        if (missing.length) throw new Error(`Не найдены программы: ${missing.join(', ')}. Закройте сервер и запустите start.bat.`);
        
        const body = await readBody(req);
        const url = validateYoutube(String(body.url || ''));
        
        if (downloadGate.active) throw new Error('Уже обрабатывается другое видео. Дождитесь его завершения.');
        if (!ALLOW_BROWSER_COOKIES && Date.now() < downloadGate.cloudBlockedUntil) {
            const minutes = Math.max(1, Math.ceil((downloadGate.cloudBlockedUntil - Date.now()) / 60000));
            throw new Error(`YouTube временно ограничил IP Render. Подождите около ${minutes} мин. или запустите локально.`);
        }
        
        const seconds = Number(body.seconds);
        const cookieBrowser = String(body.cookieBrowser || '');
        if (cookieBrowser && !['chrome', 'firefox', 'edge'].includes(cookieBrowser)) throw new Error('Выберите Firefox, Chrome или Edge.');
        if (cookieBrowser && !ALLOW_BROWSER_COOKIES) throw new Error('Cookies доступны только в локальном приложении.');
        
        const captions = body.captions === true;
        if (!Number.isFinite(seconds) || seconds < 5 || seconds > 3600) throw new Error('Длительность части должна быть от 5 до 3600 секунд.');
        
        const match = /^data:(image\/(?:png|jpeg|webp|gif)|video\/(?:mp4|webm|quicktime));base64,([A-Za-z0-9+/=]+)$/.exec(String(body.banner || ''));
        if (!match) throw new Error('Не удалось прочитать файл выбранного баннера.');
        
        const image = Buffer.from(match[2], 'base64');
        if (!image.length || image.length > 50 * 1024 * 1024) throw new Error('Баннер должен быть меньше 50 МБ.');
        
        const mime = match[1];
        const imageExt = ({ 'image/png':'png','image/jpeg':'jpg','image/webp':'webp','image/gif':'gif','video/mp4':'mp4','video/webm':'webm','video/quicktime':'mov' })[mime];
        const quality = String(body.quality || 'fast');
        if (!['fast','high'].includes(quality)) throw new Error('Выберите качество обработки 720p или 1080p.');
        
        startJob(res, { url, seconds, placement: body.placement, captions, cookieBrowser, aspect: body.aspect, quality, image, imageExt, bannerAnimated: mime==='image/gif'||mime.startsWith('video/') });
    } catch (e) {
        send(res, 400, { error: String(e.message || 'Ошибка обработки').replace(/[\r\n]+/g, ' ').slice(0, 1500) });
    }
}

function startJob(res, input) {
    const id = randomUUID();
    const job = { id, status: 'working', message: 'Задание создано…', progress: 1, clips: [] };
    downloadGate.active = true;
    activeJobs.set(id, job);
    send(res, 202, { jobId: id });
    void executeJob(job, input).finally(() => { downloadGate.active = false; });
}

async function processUploadedVideo(req, res) {
    const id = randomUUID(), jobDir = path.join(JOBS, id);
    try {
        if (downloadGate.active) throw new Error('Уже обрабатывается другое видео.');
        fs.mkdirSync(jobDir, { recursive: true });
        
        const { videoPath, banner, options } = await receiveUpload(req, jobDir);
        const missing = ['ffmpeg', 'ffprobe'].filter(name => !BIN[name]);
        if (missing.length) throw new Error(`Не найдены программы: ${missing.join(', ')}.`);
        
        const seconds = Number(options.seconds), captions = options.captions === true, quality = String(options.quality || 'fast');
        if (!Number.isFinite(seconds) || seconds < 5 || seconds > 3600) throw new Error('Длительность части должна быть от 5 до 3600 секунд.');
        if (!['fast','high'].includes(quality)) throw new Error('Выберите качество обработки 720p или 1080p.');
        
        const ext = ({ 'image/png':'png','image/jpeg':'jpg','image/webp':'webp','image/gif':'gif','video/mp4':'mp4','video/webm':'webm','video/quicktime':'mov' })[banner.type];
        if (!ext) throw new Error('Поддерживаются баннеры PNG, JPG, WebP, GIF, MP4, WebM и MOV.');
        if (banner.data.length > 50 * 1024 * 1024) throw new Error('Баннер должен быть меньше 50 МБ.');
        
        const bannerPath = path.join(jobDir, `banner.${ext}`); 
        fs.writeFileSync(bannerPath, banner.data);
        
        startJob(res, { sourcePath: videoPath, bannerPath, seconds, placement: options.placement, captions, aspect: options.aspect, quality, bannerAnimated: banner.type==='image/gif'||banner.type.startsWith('video/') });
    } catch (error) {
        fs.rm(jobDir, { recursive: true, force: true }, () => {});
        send(res, 400, { error: String(error.message || 'Ошибка загрузки').replace(/[\r\n]+/g, ' ').slice(0, 1500) });
    }
}

async function executeJob(job, input) {
    const jobDir = path.join(JOBS, job.id);
    const update = (message, progress) => { job.message = message; job.progress = Math.max(job.progress, Math.min(99, progress)); };
    
    try {
        fs.mkdirSync(jobDir, { recursive: true });
        const bannerPath = input.bannerPath || path.join(jobDir, `banner.${input.imageExt}`);
        if (input.image) fs.writeFileSync(bannerPath, input.image);
        
        let source = input.sourcePath;
        if (!source) {
            const template = path.join(jobDir, 'source.%(ext)s');
            update('Скачиваю видео с YouTube…', 2);
            let downloadText = '';
            const quality = input.quality === 'high' ? 'high' : 'fast';
            const downloadHeight = quality === 'high' ? 1080 : 720;
            const downloadArgs = ['--js-runtimes', 'node', '--newline', '--no-playlist', '--sleep-requests', '1', '--sleep-interval', '1', '--max-sleep-interval', '3'];
            
            if (input.cookieBrowser) downloadArgs.push('--cookies-from-browser', input.cookieBrowser);
            if (input.captions) downloadArgs.push('--write-subs', '--write-auto-subs', '--sub-langs', 'ru,en', '--sub-format', 'vtt/best');
            
            downloadArgs.push('--progress-template', 'download: KADR_DL %(progress._percent_str)s', '--format', `bestvideo[height<=${downloadHeight}]+bestaudio/best[height<=${downloadHeight}]`, '--merge-output-format', 'mp4', '--output', template, '--', input.url);
            
            try {
                await run('yt-dlp', downloadArgs, jobDir, chunk => {
                    downloadText = (downloadText + chunk).slice(-4000);
                    const m = [...downloadText.matchAll(/KADR_DL\s*([\d.]+)%/g)].at(-1);
                    if (m) update(`Скачиваю видео с YouTube… ${m[1]}%`, 2 + Number(m[1]) * 0.43);
                });
            } catch (e) {
                const details = String(e.message || '');
                if (/HTTP Error 429|Too Many Requests|Sign in to confirm|not a bot/i.test(details)) {
                    if (input.cookieBrowser) throw new Error('YouTube продолжает ограничивать загрузку (HTTP 429). В локальном режиме откройте YouTube в выбранном браузере.');
                    downloadGate.cloudBlockedUntil = Date.now() + 5 * 60 * 1000;
                    throw new Error('YouTube временно ограничил загрузку с IP-адреса облачного сервера. Подождите или запустите локальную версию через start.bat.');
                }
                throw e;
            }
            source = fs.readdirSync(jobDir).map(n => path.join(jobDir, n)).find(p => /^source\./.test(path.basename(p)) && ['.mp4', '.mkv', '.webm', '.mov'].includes(path.extname(p).toLowerCase()));
        }
        
        if (!source) throw new Error('YouTube не вернул видео. Возможно, ролик закрыт или требует входа.');
        
        update(input.sourcePath ? 'Проверяю загруженный видеофайл…' : 'Проверяю длительность и готовлю равные части…', input.sourcePath ? 6 : 47);
        const probe = await run('ffprobe', ['-v', 'error', '-show_entries', 'format=duration:stream=width,height,avg_frame_rate', '-select_streams', 'v:0', '-of', 'json', source], jobDir);
        const info = JSON.parse(probe);
        const duration = Number(info.format?.duration);
        const width = Number(info.streams?.[0]?.width || 1280);
        const height = Number(info.streams?.[0]?.height || 720);
        const rate = String(info.streams?.[0]?.avg_frame_rate || '').split('/').map(Number);
        const sourceFps = rate.length === 2 && rate[1] ? rate[0] / rate[1] : 0;
        const fpsFilter = sourceFps > 30 ? 'fps=30,' : '';
        
        if (!Number.isFinite(duration) || duration <= 0) throw new Error('Не удалось определить длительность видео.');
        const count = Math.ceil(duration / input.seconds);
        if (count > 240) throw new Error('Слишком много частей. Увеличьте длительность одного клипа.');
        
        const placement = input.placement === 'bottom' && !input.captions ? 'H-h-12' : 'H*0