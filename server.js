const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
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

/* ===== Восстановление заданий после рестарта + очистка старых файлов ===== */
function loadPersistedJobs() {
  try {
    for (const name of fs.readdirSync(JOBS)) {
      const dir = path.join(JOBS, name);
      let meta;
      try { meta = JSON.parse(fs.readFileSync(path.join(dir, 'meta.json'), 'utf8')); } catch { continue; }
      if (!meta?.id) continue;
      if (meta.status === 'working') {
        meta.status = 'error';
        meta.message = 'Сервер перезапустился во время обработки. Уже готовые части доступны.';
        meta.error = 'Обработка прервана перезапуском сервера. Запустите нарезку заново — готовые части сохранены.';
      }
      meta._dir = dir;
      activeJobs.set(meta.id, meta);
    }
  } catch {}
}
function cleanupOldJobs() {
  const maxAge = 6 * 60 * 60 * 1000;
  try {
    for (const name of fs.readdirSync(JOBS)) {
      const dir = path.join(JOBS, name);
      let age = 0;
      try { age = Date.now() - fs.statSync(dir).mtimeMs; } catch { continue; }
      if (age > maxAge) fs.rmSync(dir, { recursive: true, force: true });
    }
  } catch {}
}
loadPersistedJobs();
cleanupOldJobs();
setInterval(cleanupOldJobs, 30 * 60 * 1000);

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
    let videoPath = '', videoBytes = 0, banner = null, optionsText = '';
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
            const filename = /filename="([^"]*)"/i.exec(disp)?.[1] || '';
            const partType = /content-type:\s*([^\r\n]+)/i.exec(headerText)?.[1]?.trim() || '';
            if (name === 'video' && filename) {
              const ext = path.extname(filename).toLowerCase();
              if (!['.mp4', '.mov', '.m4v', '.webm', '.mkv'].includes(ext)) throw new Error('Поддерживаются видео MP4, MOV, M4V, WebM и MKV.');
              videoPath = path.join(dir, `uploaded${ext}`);
              current = { name, type: partType, filename, fd: fs.openSync(videoPath, 'w'), size: 0 };
            } else current = { name, type: partType, filename, fd: null, chunks: [], size: 0 };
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
    const match = /^data:(image\/(?:png|jpeg|webp|gif)|video\/(?:mp4|webm|quicktime));base64,([A-Za-z0-9+/=]+)$/.exec(String(body.banner || ''));
    if (!match) throw new Error('Не удалось прочитать файл выбранного баннера.');
    const image = Buffer.from(match[2], 'base64');
    if (!image.length || image.length > 50 * 1024 * 1024) throw new Error('Баннер должен быть меньше 50 МБ.');

    const mime = match[1], imageExt = ({ 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif', 'video/mp4': 'mp4', 'video/webm': 'webm', 'video/quicktime': 'mov' })[mime];
    startJob(res, { url, seconds, placement: body.placement, captions, cookieBrowser, aspect: body.aspect, image, imageExt, bannerAnimated: mime === 'image/gif' || mime.startsWith('video/') });
  } catch (e) {
    send(res, 400, { error: String(e.message || 'Ошибка обработки').replace(/[\r\n]+/g, ' ').slice(0, 1500) });
  }
}

function startJob(res, input) {
  const id = randomUUID();
  const job = { id, status: 'working', message: 'Задание создано…', progress: 1, clips: [], total: 0, createdAt: Date.now() };
  downloadGate.active = true;
  activeJobs.set(id, job);
  send(res, 202, { jobId: id });
  void executeJob(job, input).finally(() => { downloadGate.active = false; });
}

async function processUploadedVideo(req, res) {
  const id = randomUUID(), jobDir = path.join(JOBS, id);
  try {
    if (downloadGate.active) throw new Error('Уже обрабатывается другое видео. Дождитесь его завершения и попробуйте снова.');
    fs.mkdirSync(jobDir, { recursive: true });
    const { videoPath, banner, options } = await receiveUpload(req, jobDir);
    const missing = ['ffmpeg', 'ffprobe'].filter(name => !BIN[name]);
    if (missing.length) throw new Error(`Не найдены программы: ${missing.join(', ')}. Запустите start.bat или используйте настроенный сервис.`);
    if (downloadGate.active) throw new Error('Уже обрабатывается другое видео. Дождитесь его завершения и попробуйте снова.');
    const seconds = Number(options.seconds), captions = options.captions === true;
    if (!Number.isFinite(seconds) || seconds < 5 || seconds > 3600) throw new Error('Длительность части должна быть от 5 до 3600 секунд.');
    const ext = ({ 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif', 'video/mp4': 'mp4', 'video/webm': 'webm', 'video/quicktime': 'mov' })[banner.type];
    if (!ext) throw new Error('Поддерживаются баннеры PNG, JPG, WebP, GIF, MP4, WebM и MOV.');
    if (banner.data.length > 50 * 1024 * 1024) throw new Error('Баннер должен быть меньше 50 МБ.');
    const bannerPath = path.join(jobDir, `banner.${ext}`); fs.writeFileSync(bannerPath, banner.data);
    startJob(res, { sourcePath: videoPath, bannerPath, seconds, placement: options.placement, captions, aspect: options.aspect, bannerAnimated: banner.type === 'image/gif' || banner.type.startsWith('video/') });
  } catch (error) {
    fs.rm(jobDir, { recursive: true, force: true }, () => {});
    send(res, 400, { error: String(error.message || 'Ошибка загрузки').replace(/[\r\n]+/g, ' ').slice(0, 1500) });
  }
}

/* ===== ОБРАБОТКА: части регистрируются СРАЗУ по мере готовности ===== */
async function executeJob(job, input) {
  const jobDir = path.join(JOBS, job.id);
  job._dir = jobDir;
  const persist = () => {
    try {
      fs.writeFileSync(path.join(jobDir, 'meta.json'), JSON.stringify({
        id: job.id, status: job.status, message: job.message, progress: job.progress,
        clips: job.clips, duration: job.duration, total: job.total, error: job.error, createdAt: job.createdAt
      }));
    } catch {}
  };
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
      const downloadArgs = ['--js-runtimes', 'node', '--newline', '--no-playlist', '--sleep-requests', '1', '--sleep-interval', '1', '--max-sleep-interval', '3'];
      if (input.cookieBrowser) downloadArgs.push('--cookies-from-browser', input.cookieBrowser);
      if (input.captions) downloadArgs.push('--write-subs', '--write-auto-subs', '--sub-langs', 'ru.*,en.*', '--sub-format', 'vtt/best');
      downloadArgs.push('--progress-template', 'download:__KADR_DL__%(progress._percent_str)s', '--format', 'bestvideo*+bestaudio/best', '--merge-output-format', 'mp4', '--output', template, '--', input.url);
      try {
        await run('yt-dlp', downloadArgs, jobDir, chunk => {
          downloadText = (downloadText + chunk).slice(-4000); const m = [...downloadText.matchAll(/__KADR_DL__\s*([\d.]+)%/g)].at(-1); if (m) update(`Скачиваю видео с YouTube… ${m[1]}%`, 2 + Number(m[1]) * .43);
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
      source = fs.readdirSync(jobDir).map(n => path.join(jobDir, n)).find(p => /^source\./.test(path.basename(p)) && ['.mp4', '.mkv', '.webm', '.mov'].includes(path.extname(p).toLowerCase()));
    }
    if (!source) throw new Error('YouTube не вернул видео. Возможно, ролик закрыт, ограничен или требует входа.');

    update(input.sourcePath ? 'Проверяю загруженный видеофайл…' : 'Проверяю длительность и готовлю равные части…', input.sourcePath ? 6 : 47);
    const probe = await run('ffprobe', ['-v', 'error', '-show_entries', 'format=duration:stream=width,height', '-select_streams', 'v:0', '-of', 'json', source], jobDir);
    const info = JSON.parse(probe);
    const duration = Number(info.format?.duration);
    const width = Number(info.streams?.[0]?.width || 1280);
    const height = Number(info.streams?.[0]?.height || 720);
    if (!Number.isFinite(duration) || duration <= 0) throw new Error('Не удалось определить длительность видео.');
    const count = Math.ceil(duration / input.seconds);
    job.total = count;
    if (count > 240) throw new Error('Слишком много частей. Увеличьте длительность одного клипа.');
    const placement = input.placement === 'bottom' && !input.captions ? 'H-h-12' : 'H*0.035';
    let subtitleFiles = fs.readdirSync(jobDir).filter(n => /\.(vtt|srt|ass)$/i.test(n));
    if (input.captions && input.sourcePath && !subtitleFiles.length) {
      try {
        const tracks = JSON.parse(await run('ffprobe', ['-v', 'error', '-select_streams', 's', '-show_entries', 'stream=index:stream_tags=language', '-of', 'json', source], jobDir)).streams || [];
        const track = tracks.find(s => /^(ru|rus|en|eng)$/i.test(s.tags?.language || '')) || tracks[0];
        if (track) { await run('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-i', source, '-map', `0:${track.index}`, '-c:s', 'srt', path.join(jobDir, 'embedded.srt')], jobDir); subtitleFiles = ['embedded.srt']; }
      } catch {}
    }
    const subtitles = input.captions ? subtitleFiles.find(n => /\.ru(?:[-.]|$)/i.test(n)) || subtitleFiles.find(n => /\.en(?:[-.]|$)/i.test(n)) : null;
    if (input.captions && !subtitles) throw new Error('Для этого видео не найдены русские или английские субтитры. Выключите настройку или выберите видео с доступными дорожками.');
    const aspect = input.aspect || 'original';
    /* Ускорение: кодируем в 720p вместо 1080p — для TikTok/Shorts качество то же, скорость в 2–3 раза выше */
    let outW = width, outH = height, base = '[0:v]';
    const filters = [];
    if (aspect === '9:16') { outW = 720; outH = 1280; }
    else if (aspect === '1:1') { outW = 720; outH = 720; }
    else if (aspect === '16:9') { outW = 1280; outH = 720; }
    else if (aspect !== 'original') throw new Error('Неизвестный формат кадра.');
    if (aspect !== 'original') {
      filters.push('[0:v]scale=' + outW + ':' + outH + ':force_original_aspect_ratio=decrease,pad=' + outW + ':' + outH + ':(ow-iw)/2:(oh-ih)/2:color=black,setsar=1[base]'); base = '[base]';
    } else if (outH > 720) {
      const nw = Math.round(outW * 720 / outH / 2) * 2;
      filters.push('[0:v]scale=' + nw + ':720,setsar=1[base]'); base = '[base]'; outW = nw; outH = 720;
    }
    filters.push('[1:v]fps=30,scale=w=' + Math.round(outW * .58) + ':h=' + Math.round(outH * .20) + ':force_original_aspect_ratio=decrease[logo]');
    filters.push(base + '[logo]overlay=x=(W-w)/2:y=' + placement + '[v]');
    if (subtitles) filters.push("[v]subtitles=filename='" + subtitles + "':force_style='FontName=DejaVu Sans,FontSize=22,Outline=2,Shadow=1,MarginV=42'[outv]");
    const filter = filters.join(';'), outputLabel = subtitles ? '[outv]' : '[v]';
    update(`Подготавливаю ${count} частей · кодирование 720p…`, 48);
    persist();
    const bannerArgs = input.bannerAnimated ? ['-stream_loop', '-1', '-i', bannerPath] : ['-loop', '1', '-framerate', '30', '-i', bannerPath];
    const args = ['-hide_banner', '-loglevel', 'error', '-nostats', '-progress', 'pipe:1', '-y', '-i', source, ...bannerArgs, '-filter_complex', filter, '-map', outputLabel, '-map', '0:a?', '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '26', '-threads', '0', '-force_key_frames', 'expr:gte(t,n_forced*' + input.seconds + ')', '-c:a', 'aac', '-b:a', '128k', '-f', 'segment', '-segment_time', String(input.seconds), '-reset_timestamps', '1', '-segment_format', 'mp4', path.join(jobDir, 'clip-%03d.mp4')];

    /* Регистрация частей по мере готовности: файл clip-00N закрыт, когда появился clip-00(N+1) */
    let lastSweep = 0;
    const sweep = mode => {
      const now = Date.now();
      if (mode === 'progress' && now - lastSweep < 1000) return;
      lastSweep = now;
      let existing = [];
      try { existing = fs.readdirSync(jobDir); } catch { return; }
      for (let i = 1; i <= count; i++) {
        if (job.clips.some(c => c.index === i)) continue;
        const file = 'clip-' + String(i).padStart(3, '0') + '.mp4';
        if (!existing.includes(file)) continue;
        const next = 'clip-' + String(i + 1).padStart(3, '0') + '.mp4';
        if (mode !== 'success' && !existing.includes(next)) continue;
        const start = (i - 1) * input.seconds, length = Math.min(input.seconds, duration - start);
        job.clips.push({ index: i, start: formatTime(start), end: formatTime(start + length), url: '/jobs/' + job.id + '/' + file });
        update(`Готово ${job.clips.length} из ${count} частей · уже в «Моих видео»`, 48 + job.clips.length / count * 50);
        persist();
      }
    };

    let ffmpegText = '', ffmpegFailed = null;
    try {
      await run('ffmpeg', args, jobDir, chunk => {
        ffmpegText = (ffmpegText + chunk).slice(-4000);
        const m = [...ffmpegText.matchAll(/out_time_us=(\d+)/g)].at(-1);
        if (m) { const pct = Math.min(99, Number(m[1]) / 1e6 / duration * 51); update(`Кодирую… ${Math.floor(Number(m[1]) / 1e6)} / ${Math.ceil(duration)} сек`, 48 + pct); }
        sweep('progress');
      });
    } catch (e) { ffmpegFailed = e; }
    sweep(ffmpegFailed ? 'failed' : 'success');

    /* Освобождаем диск: исходник и баннер больше не нужны */
    try { fs.rmSync(source); } catch {}
    try { fs.rmSync(bannerPath); } catch {}

    if (!job.clips.length) {
      if (ffmpegFailed) throw ffmpegFailed;
      throw new Error('FFmpeg не создал ни одной части. Проверьте, что файл не повреждён, и попробуйте меньший интервал.');
    }
    job.duration = duration;
    job.status = 'done';
    job.progress = 100;
    job.message = ffmpegFailed
      ? `Готово частично: ${job.clips.length} из ${count} частей · ${String(ffmpegFailed.message || '').slice(0, 200)}`
      : `Готово: ${count} частей · все уже в «Моих видео».`;
    persist();
  } catch (e) {
    job.status = 'error';
    job.error = String(e.message || 'Ошибка обработки').replace(/[\r\n]+/g, ' ').slice(0, 1500);
    job.message = 'Обработка остановилась с ошибкой.';
    persist();
  }
}

function tikTokConfig() { return { clientKey: process.env.TIKTOK_CLIENT_KEY || '', clientSecret: process.env.TIKTOK_CLIENT_SECRET || '', sessionSecret: process.env.TIKTOK_SESSION_SECRET || '', redirectUri: process.env.TIKTOK_REDIRECT_URI || 'https://kadr-story-cutter.onrender.com/api/tiktok/callback' } }
function tikTokReady() { const c = tikTokConfig(); return Boolean(c.clientKey && c.clientSecret && c.sessionSecret && c.redirectUri.startsWith('https://')) }
function cookies(req) { return Object.fromEntries(String(req.headers.cookie || '').split(';').map(x => x.trim()).filter(Boolean).map(x => { const i = x.indexOf('='); return i < 0 ? [x, ''] : [x.slice(0, i), decodeURIComponent(x.slice(i + 1))] })) }
function secureRequest(req) { return req.headers['x-forwarded-proto'] === 'https' || req.socket.encrypted === true }
function setCookie(res, req, name, value, maxAge, pathScope = '/') { let c = name + '=' + encodeURIComponent(value) + '; Path=' + pathScope + '; Max-Age=' + maxAge + '; HttpOnly; SameSite=Lax'; if (secureRequest(req)) c += '; Secure'; const old = res.getHeader('Set-Cookie'); res.setHeader('Set-Cookie', old ? [...old, c] : [c]) }
function signTikTokSessionId(id) { return crypto.createHmac('sha256', tikTokConfig().sessionSecret).update(id).digest('base64url') }
function validTikTokSessionId(value) { const [id, sig] = String(value || '').split('.'); if (!id || !sig) return null; const expected = signTikTokSessionId(id); if (sig.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return null; return id }
function persistTikTokSession(req, res, id, session) { tikTokSessions.set(id, session); const ttl = Math.max(0, Math.floor((session.refreshExpiresAt - Date.now()) / 1000)); setCookie(res, req, 'kadr_tiktok', id + '.' + signTikTokSessionId(id), ttl, '/') }
function clearTikTokCookies(req, res) { setCookie(res, req, 'kadr_tiktok', '', 0, '/'); setCookie(res, req, 'kadr_tiktok_state', '', 0, '/api/tiktok/callback') }
async function tikTokTokenRequest(fields) { const c = tikTokConfig(), form = new URLSearchParams({ client_key: c.clientKey, client_secret: c.clientSecret, ...fields }); const response = await fetch('https://open.tiktokapis.com/v2/oauth/token/', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Cache-Control': 'no-cache' }, body: form }); const body = await response.json().catch(() => ({})); if (!response.ok || body.error || !body.access_token) throw new Error(body.error_description || body.message || 'TikTok не выдал токен доступа.'); return body }
async function currentTikTokSession(req, res) { const id = validTikTokSessionId(cookies(req).kadr_tiktok); if (!id) return null; let session = tikTokSessions.get(id); if (!session) return null; if (session.accessExpiresAt < Date.now() + 60000) { if (session.refreshExpiresAt <= Date.now()) return null; const t = await tikTokTokenRequest({ grant_type: 'refresh_token', refresh_token: session.refreshToken }); session = { ...session, accessToken: t.access_token, refreshToken: t.refresh_token || session.refreshToken, accessExpiresAt: Date.now() + (Number(t.expires_in) || 7200) * 1000, refreshExpiresAt: Date.now() + (Number(t.refresh_expires_in) || 15552000) * 1000, scope: t.scope || session.scope }; persistTikTokSession(req, res, id, session) } return session }
function sameOrigin(req) { const origin = req.headers.origin; if (!origin) return false; try { return new URL(origin).host === req.headers.host } catch { return false } }
function redirectTikTok(res, location, cookiesToSet = []) { res.writeHead(302, { Location: location, 'Cache-Control': 'no-store', 'Set-Cookie': cookiesToSet }); res.end() }
async function handleTikTokCallback(req, res, url) { const c = tikTokConfig(), jar = cookies(req), expected = jar.kadr_tiktok_state, state = url.searchParams.get('state') || ''; const stateCookie = 'kadr_tiktok_state=; Path=/api/tiktok/callback; Max-Age=0; HttpOnly; SameSite=Lax' + (secureRequest(req) ? '; Secure' : ''); if (!expected || !state || expected.length !== state.length || !crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(state))) return redirectTikTok(res, '/?tiktok=state_error#publish', [stateCookie]); if (url.searchParams.has('error')) return redirectTikTok(res, '/?tiktok=denied#publish', [stateCookie]); try { const token = await tikTokTokenRequest({ grant_type: 'authorization_code', code: String(url.searchParams.get('code') || ''), redirect_uri: c.redirectUri }); const session = { accessToken: token.access_token, refreshToken: token.refresh_token, openId: token.open_id, scope: token.scope || '', accessExpiresAt: Date.now() + (Number(token.expires_in) || 7200) * 1000, refreshExpiresAt: Date.now() + (Number(token.refresh_expires_in) || 15552000) * 1000 }; const sid = crypto.randomBytes(32).toString('base64url'); tikTokSessions.set(sid, session); const cookie = 'kadr_tiktok=' + encodeURIComponent(sid + '.' + signTikTokSessionId(sid)) + '; Path=/; Max-Age=' + Math.max(0, Math.floor((session.refreshExpiresAt - Date.now()) / 1000)) + '; HttpOnly; SameSite=Lax' + (secureRequest(req) ? '; Secure' : ''); return redirectTikTok(res, '/?tiktok=connected#publish', [stateCookie, cookie]) } catch (error) { return redirectTikTok(res, '/?tiktok=error#publish', [stateCookie]) } }
async function handleTikTokStatus(req, res) { if (!tikTokReady()) return send(res, 200, { configured: false, connected: false, redirectUri: tikTokConfig().redirectUri }); try { const session = await currentTikTokSession(req, res); if (!session) return send(res, 200, { configured: true, connected: false, redirectUri: tikTokConfig().redirectUri }); const response = await fetch('https://open.tiktokapis.com/v2/user/info/?fields=open_id,display_name,avatar_url', { headers: { Authorization: 'Bearer ' + session.accessToken } }); const body = await response.json().catch(() => ({})); if (!response.ok || body.error?.code && body.error.code !== 'ok') return send(res, 200, { configured: true, connected: true, displayName: 'TikTok', scope: session.scope, publishScope: session.scope.split(',').includes('video.publish'), redirectUri: tikTokConfig().redirectUri }); return send(res, 200, { configured: true, connected: true, displayName: body.data?.user?.display_name || 'TikTok', openId: session.openId, scope: session.scope, publishScope: session.scope.split(',').includes('video.publish'), redirectUri: tikTokConfig().redirectUri }) } catch (error) { return send(res, 200, { configured: true, connected: false, redirectUri: tikTokConfig().redirectUri, error: String(error.message || 'Не удалось проверить подключение TikTok.') }) } }

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  if (req.method === 'GET' && url.pathname === '/api/tiktok/status') return handleTikTokStatus(req, res);
  if (req.method === 'GET' && url.pathname === '/api/tiktok/connect') {
    if (!tikTokReady()) return send(res, 503, { error: 'Владелец сайта должен настроить TikTok Client Key, Client Secret и Session Secret в Render.' });
    const state = crypto.randomBytes(24).toString('base64url'); setCookie(res, req, 'kadr_tiktok_state', state, 600, '/api/tiktok/callback');
    const authorize = new URL('https://www.tiktok.com/v2/auth/authorize/'); authorize.searchParams.set('client_key', tikTokConfig().clientKey); authorize.searchParams.set('scope', 'user.info.basic,video.publish'); authorize.searchParams.set('response_type', 'code'); authorize.searchParams.set('redirect_uri', tikTokConfig().redirectUri); authorize.searchParams.set('state', state); authorize.searchParams.set('disable_auto_auth', '1'); res.writeHead(302, { Location: authorize.href, 'Cache-Control': 'no-store' }); return res.end();
  }
  if (req.method === 'GET' && url.pathname === '/api/tiktok/callback') return handleTikTokCallback(req, res, url);
  if (req.method === 'POST' && url.pathname === '/api/tiktok/disconnect') {
    if (!sameOrigin(req)) return send(res, 403, { error: 'Запрос должен идти с сайта приложения.' });
    const sid = validTikTokSessionId(cookies(req).kadr_tiktok), session = await currentTikTokSession(req, res).catch(() => null), cfg = tikTokConfig(); if (session && tikTokReady()) await fetch('https://open.tiktokapis.com/v2/oauth/revoke/', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Cache-Control': 'no-cache' }, body: new URLSearchParams({ client_key: cfg.clientKey, client_secret: cfg.clientSecret, token: session.accessToken }) }).catch(() => {}); if (sid) tikTokSessions.delete(sid); clearTikTokCookies(req, res); return send(res, 200, { ok: true });
  }
  if (req.method === 'GET' && url.pathname === '/api/health') return send(res, 200, { ok: true, localCookies: ALLOW_BROWSER_COOKIES });
  if (req.method === 'POST' && url.pathname === '/api/cut') return processVideo(req, res);
  if (req.method === 'POST' && url.pathname === '/api/cut-file') return processUploadedVideo(req, res);
  const statusMatch = /^\/api\/jobs\/([0-9a-f-]{36})$/.exec(url.pathname);
  if (req.method === 'GET' && statusMatch) {
    const job = activeJobs.get(statusMatch[1]);
    if (!job) return send(res, 404, { error: 'Задание не найдено. Оно могло исчезнуть после перезапуска сервера.' });
    return send(res, 200, { status: job.status, message: job.message, progress: job.progress, clips: job.clips, duration: job.duration, total: job.total, error: job.error });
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
server.requestTimeout = 60 * 60 * 1000;
server.timeout = 0;
