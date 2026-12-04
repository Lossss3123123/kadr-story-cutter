const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');

const ROOT = __dirname;
const JOBS = path.join(ROOT, '.runtime');
const PORT = Number(process.env.PORT || 4173);
const HOST = process.env.HOST || '0.0.0.0';
const ALLOW_BROWSER_COOKIES = process.env.ALLOW_BROWSER_COOKIES === '1' && HOST === '127.0.0.1';
const activeJobs = new Map();
const downloadGate = { active: false, cloudBlockedUntil: 0 };
fs.mkdirSync(JOBS, { recursive: true });

function findExe(name) {
  const suffixes = process.platform === 'win32' ? ['.exe', ''] : ['', '.exe'];
  const dirs = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
  if (process.env.LOCALAPPDATA) dirs.unshift(path.join(process.env.LOCALAPPDATA, 'Microsoft', 'WinGet', 'Links'));
  for (const dir of dirs) for (const suffix of suffixes) {
    const candidate = path.join(dir, name + suffix);
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}
const BIN = { 'yt-dlp': findExe('yt-dlp'), ffmpeg: findExe('ffmpeg'), ffprobe: findExe('ffprobe') };

function run(bin, args, cwd, onChunk = () => {}) {
  return new Promise((resolve, reject) => {
    const executable = BIN[bin] || bin;
    const child = spawn(executable, args, { cwd, windowsHide: true, shell: false });
    let log = '';
    child.stdout.on('data', b => { const s=b.toString(); log = (log + s).slice(-12000); onChunk(s); });
    child.stderr.on('data', b => { const s=b.toString(); log = (log + s).slice(-12000); onChunk(s); });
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
      if (raw.length > 15 * 1024 * 1024) { reject(new Error('Слишком большой запрос')); req.destroy(); }
    });
    req.on('end', () => { try { resolve(JSON.parse(raw)); } catch { reject(new Error('Некорректные данные запроса')); } });
    req.on('error', reject);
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
    if (missing.length) throw new Error(`Не найдены программы: ${missing.join(', ')}. Закройте сервер и запустите start.bat — он предложит установить недостающее через WinGet.`);
    const body = await readBody(req);
    const url = validateYoutube(String(body.url || ''));
    if (downloadGate.active) throw new Error('Уже обрабатывается другое видео. Дождитесь его завершения и попробуйте снова.');
    if (!ALLOW_BROWSER_COOKIES && Date.now() < downloadGate.cloudBlockedUntil) {
      const minutes = Math.max(1, Math.ceil((downloadGate.cloudBlockedUntil - Date.now()) / 60000));
      throw new Error(`YouTube временно ограничил IP Render. Подождите около ${minutes} мин. или запустите локальную версию через start.bat.`);
    }
    const seconds = Number(body.seconds);
    const cookieBrowser = String(body.cookieBrowser || '');
    if (cookieBrowser && !['chrome', 'firefox', 'edge'].includes(cookieBrowser)) throw new Error('Выберите Firefox, Chrome или Edge для локальных cookies.');
    if (cookieBrowser && !ALLOW_BROWSER_COOKIES) throw new Error('Cookies браузера доступны только в локальном приложении. Откройте сайт через start.bat на своём компьютере.');
    const captions = body.captions === true;
    if (!Number.isFinite(seconds) || seconds < 5 || seconds > 3600) throw new Error('Длительность части должна быть от 5 до 3600 секунд.');
    const match = /^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/=]+)$/.exec(String(body.banner || ''));
    if (!match) throw new Error('Не удалось прочитать файл выбранного баннера.');
    const image = Buffer.from(match[2], 'base64');
    if (!image.length || image.length > 8 * 1024 * 1024) throw new Error('Баннер должен быть меньше 8 МБ.');

    const id = randomUUID();
    const job = { id, status: 'working', message: 'Задание создано…', progress: 1, clips: [] };
    downloadGate.active = true;
    activeJobs.set(id, job);
    send(res, 202, { jobId: id });
    void executeJob(job, { url, seconds, placement: body.placement, captions, cookieBrowser, image, imageExt: match[1] === 'jpeg' ? 'jpg' : match[1] }).finally(() => { downloadGate.active = false; });
  } catch (e) {
    send(res, 400, { error: String(e.message || 'Ошибка обработки').replace(/[\r\n]+/g, ' ').slice(0, 1500) });
  }
}

async function executeJob(job, input) {
  const jobDir = path.join(JOBS, job.id);
  const update = (message, progress) => { job.message=message; job.progress=Math.max(job.progress,Math.min(99,progress)); };
  try {
    fs.mkdirSync(jobDir, { recursive: true });
    const bannerPath = path.join(jobDir, `banner.${input.imageExt}`);
    fs.writeFileSync(bannerPath, input.image);
    const template = path.join(jobDir, 'source.%(ext)s');
    update('Скачиваю видео с YouTube…', 2);
    let downloadText='';
    const downloadArgs = ['--js-runtimes', 'node', '--newline', '--no-playlist', '--sleep-requests', '1', '--sleep-interval', '1', '--max-sleep-interval', '3'];
    if (input.cookieBrowser) downloadArgs.push('--cookies-from-browser', input.cookieBrowser);
    if (input.captions) downloadArgs.push('--write-subs', '--write-auto-subs', '--sub-langs', 'ru.*,en.*', '--sub-format', 'vtt/best');
    downloadArgs.push('--progress-template', 'download:__KADR_DL__%(progress._percent_str)s', '--format', 'bestvideo*+bestaudio/best', '--merge-output-format', 'mp4', '--output', template, '--', input.url);
    try {
    await run('yt-dlp', downloadArgs, jobDir, chunk => {
      downloadText=(downloadText+chunk).slice(-4000);const m=[...downloadText.matchAll(/__KADR_DL__\s*([\d.]+)%/g)].at(-1);if(m)update(`Скачиваю видео с YouTube… ${m[1]}%`,2+Number(m[1])*.43);
    });
    } catch (e) {
      const details = String(e.message || '');
      if (/HTTP Error 429|Too Many Requests|Sign in to confirm|not a bot/i.test(details)) {
        if (input.cookieBrowser) throw new Error('YouTube продолжает ограничивать загрузку (HTTP 429). В локальном режиме откройте YouTube в выбранном браузере и попробуйте позже.');
        downloadGate.cloudBlockedUntil = Date.now() + 5 * 60 * 1000;
        throw new Error('YouTube временно ограничил загрузку с IP-адреса облачного сервера (HTTP 429, проверка «не бот»). Подождите и попробуйте позже. Для доступа через cookies запустите локальную версию через start.bat — cookies не отправляются на Render.');
      }
      throw e;
    }
    const source = fs.readdirSync(jobDir).map(n => path.join(jobDir, n)).find(p => /^source\./.test(path.basename(p)) && ['.mp4', '.mkv', '.webm', '.mov'].includes(path.extname(p).toLowerCase()));
    if (!source) throw new Error('YouTube не вернул видео. Возможно, ролик закрыт, ограничен или требует входа.');

    update('Проверяю длительность и готовлю равные части…', 47);
    const probe = await run('ffprobe', ['-v', 'error', '-show_entries', 'format=duration:stream=width,height', '-select_streams', 'v:0', '-of', 'json', source], jobDir);
    const info = JSON.parse(probe);
    const duration = Number(info.format?.duration);
    const width = Number(info.streams?.[0]?.width || 1280);
    const height = Number(info.streams?.[0]?.height || 720);
    if (!Number.isFinite(duration) || duration <= 0) throw new Error('Не удалось определить длительность видео.');
    const count = Math.ceil(duration / input.seconds);
    if (count > 240) throw new Error('Слишком много частей. Увеличьте длительность одного клипа.');
    const placement = input.placement === 'bottom' && !input.captions ? 'H-h-12' : 'H*0.035';
    const subtitleFiles = fs.readdirSync(jobDir).filter(n => /\.(vtt|srt|ass)$/i.test(n));
    const subtitles = input.captions ? subtitleFiles.find(n => /\.ru(?:[-.]|$)/i.test(n)) || subtitleFiles.find(n => /\.en(?:[-.]|$)/i.test(n)) : null;
    if (input.captions && !subtitles) throw new Error('Для этого видео не найдены русские или английские субтитры. Выключите настройку или выберите видео с доступными дорожками.');
    const overlayFilter = `[1:v]scale=w=${Math.round(width * 0.58)}:h=${Math.round(height * 0.20)}:force_original_aspect_ratio=decrease[logo];[0:v][logo]overlay=x=(W-w)/2:y=${placement}:shortest=1[v]`;
    const filter = subtitles ? `${overlayFilter};[v]subtitles=filename='${subtitles}':force_style='FontName=DejaVu Sans,FontSize=22,Outline=2,Shadow=1,MarginV=42'[outv]` : overlayFilter;
    const outputLabel = subtitles ? '[outv]' : '[v]';
    for (let i = 0; i < count; i++) {
      const start = i * input.seconds;
      const length = Math.min(input.seconds, duration - start);
      const file = `clip-${String(i + 1).padStart(3, '0')}.mp4`;
      update(`Нарезаю часть ${i + 1} из ${count}…`, 48 + (i / count) * 51);
      let ffmpegText='';
      await run('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-nostats', '-progress', 'pipe:1', '-y', '-i', source, '-loop', '1', '-framerate', '30', '-i', bannerPath, '-ss', String(start), '-t', String(length), '-filter_complex', filter, '-map', outputLabel, '-map', '0:a?', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '22', '-c:a', 'aac', '-b:a', '160k', '-movflags', '+faststart', '-shortest', file], jobDir, chunk => {
        ffmpegText=(ffmpegText+chunk).slice(-4000);const m=[...ffmpegText.matchAll(/out_time_us=(\d+)/g)].at(-1);if(m){const clipRatio=Math.min(1,Number(m[1])/1e6/length);update(`Нарезаю часть ${i + 1} из ${count}…`,48+((i+clipRatio)/count)*51)}
      });
      job.clips.push({ index: i + 1, start: formatTime(start), end: formatTime(start + length), url: `/jobs/${job.id}/${file}` });
    }
    job.duration=duration;job.status='done';job.message=`Готово: ${count} частей.`;job.progress=100;
  } catch (e) {
    job.status='error';job.error=String(e.message || 'Ошибка обработки').replace(/[\r\n]+/g, ' ').slice(0,1500);job.message='Обработка остановилась с ошибкой.';
  }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  if (req.method === 'GET' && url.pathname === '/api/health') return send(res, 200, { ok: true, localCookies: ALLOW_BROWSER_COOKIES });
  if (req.method === 'POST' && url.pathname === '/api/cut') return processVideo(req, res);
  const statusMatch = /^\/api\/jobs\/([0-9a-f-]{36})$/.exec(url.pathname);
  if (req.method === 'GET' && statusMatch) {
    const job=activeJobs.get(statusMatch[1]);
    if(!job)return send(res,404,{error:'Задание не найдено. Оно могло исчезнуть после перезапуска сервера.'});
    return send(res,200,{status:job.status,message:job.message,progress:job.progress,clips:job.clips,duration:job.duration,error:job.error});
  }
  const job = /^\/jobs\/([0-9a-f-]{36})\/(clip-\d{3}\.mp4)$/.exec(url.pathname);
  if (req.method === 'GET' && job) {
    const file = path.join(JOBS, job[1], job[2]);
    if (!fs.existsSync(file)) { res.writeHead(404); return res.end('Файл не найден'); }
    res.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Disposition': `attachment; filename="${job[2]}"` });
    return fs.createReadStream(file).pipe(res);
  }
  if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    return fs.createReadStream(path.join(ROOT, 'index.html')).pipe(res);
  }
  res.writeHead(404); res.end('Not found');
});
server.listen(PORT, HOST, () => console.log(`Кадр открыт: http://localhost:${PORT}`));
