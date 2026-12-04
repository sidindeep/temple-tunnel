const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { createReadStream } = require('node:fs');
const { pipeline } = require('node:stream/promises');
const { createWriteStream } = require('node:fs');
const VERSION = /^\d+\.\d+\.\d+$/;
const MAX_MANIFEST_BYTES = 65536;
const RELEASE_REDIRECTS = new Set([301, 302, 303, 307, 308]);
const STABLE_PRODUCT = 'temple-tunnel';
const PREVIEW_PRODUCT = 'temple-tunnel-service-preview';
function compare(a,b) {
  if (!VERSION.test(a) || !VERSION.test(b)) throw new Error('Некорректная версия пакета.');
  const left = a.split('.').map(Number), right = b.split('.').map(Number);
  for (let i=0;i<3;i++) if (left[i] !== right[i]) return left[i] > right[i] ? 1 : -1;
  return 0;
}
function verifyEnvelope(bytes, publicKey, appVersion, rollback = false, product = STABLE_PRODUCT) {
  if (bytes.length > MAX_MANIFEST_BYTES) throw new Error('Манифест обновления слишком большой.');
  let envelope, manifest;
  try {
    envelope = JSON.parse(bytes.toString('utf8'));
    const payload = Buffer.from(envelope.payload,'base64');
    if (!crypto.verify(null,payload,publicKey,Buffer.from(envelope.signature,'base64'))) throw Error();
    manifest = JSON.parse(payload.toString('utf8'));
  } catch { throw new Error('Подпись пакета обновления недействительна.'); }
  const kinds = product === PREVIEW_PRODUCT ? ['app'] : ['cores', 'app'];
  if (!manifest || manifest.product !== product || manifest.schema !== 1 || !kinds.includes(manifest.kind)
      || !VERSION.test(manifest.version) || !VERSION.test(manifest.minApp)
      || compare(appVersion,manifest.minApp) < 0) throw new Error('Пакет несовместим с этой версией приложения.');
  if (manifest.kind === 'cores' && (!VERSION.test(manifest.maxApp) || compare(appVersion,manifest.maxApp) > 0))
    throw new Error('Ядра не проверены для этой версии приложения.');
  if (manifest.kind === 'app' && !rollback && compare(manifest.version,appVersion) < 0)
    throw new Error('Эта версия уже установлена или старее текущей.');
  const expected = manifest.kind === 'cores' ? ['sing-box.exe','xray.exe'] : ['setup.exe'];
  if (!Array.isArray(manifest.files) || manifest.files.length !== expected.length) throw new Error('Неполный пакет обновления.');
  const seen = new Set();
  for (const file of manifest.files) {
    if (!expected.includes(file.name) || seen.has(file.name) || !/^[a-f0-9]{64}$/.test(file.sha256)
        || !Number.isSafeInteger(file.size) || file.size < 1 || file.size > 512*1024*1024
        || (manifest.kind === 'cores' && !VERSION.test(file.version))) throw new Error('Некорректный список файлов пакета.');
    seen.add(file.name);
  }
  return manifest;
}

function validateReleaseExpiry(value, now = Date.now()) {
  const expires = typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(value)
    ? Date.parse(value) : NaN;
  if (!Number.isFinite(expires) || new Date(expires).toISOString().replace('.000Z', 'Z') !== value)
    throw new Error('В подписанном манифесте не указан корректный срок действия.');
  if (expires <= now) throw new Error('Срок действия подписанного манифеста истёк.');
}

async function requestAsset(url, channel, fetchImpl, signal, allowMissing = false, additionalOrigin) {
  const allowedOrigins = new Set([new URL(channel.repositoryUrl).origin, ...channel.assetOrigins]);
  if (additionalOrigin) allowedOrigins.add(additionalOrigin);
  for (let redirects = 0; redirects < 5; redirects += 1) {
    if (url.protocol !== 'https:' || url.username || url.password || !allowedOrigins.has(url.origin))
      throw new Error('Канал обновлений перенаправил запрос на неподдерживаемый адрес.');
    let response;
    try { response = await fetchImpl(url, { signal, redirect: 'manual', cache: 'no-store' }); }
    catch { throw new Error('Не удалось получить ответ от канала обновлений. Проверьте подключение и повторите.'); }
    if (response.status === 200 && response.body) return response.body;
    await response.body?.cancel();
    if (allowMissing && response.status === 404) return null;
    const target = response.headers.get('location');
    if (!RELEASE_REDIRECTS.has(response.status) || !target)
      throw new Error(`Канал обновлений ответил HTTP ${response.status}.`);
    url = new URL(target, url);
  }
  throw new Error('Слишком много перенаправлений в канале обновлений.');
}

async function* boundedChunks(body, limit, message) {
  let size = 0;
  for await (const chunk of body) {
    size += chunk.length;
    if (size > limit) throw new Error(message);
    yield Buffer.from(chunk);
  }
}
async function hash(file) {
  const digest = crypto.createHash('sha256'); let size = 0;
  for await (const chunk of createReadStream(file)) { size += chunk.length; digest.update(chunk); }
  return { sha256: digest.digest('hex'), size };
}
async function verifyFiles(directory, manifest) {
  const root = await fs.realpath(directory);
  for (const file of manifest.files) {
    const target = path.join(root,file.name);
    const info = await fs.lstat(target);
    if (!info.isFile() || info.isSymbolicLink() || info.size !== file.size
        || path.dirname(await fs.realpath(target)).toLowerCase() !== root.toLowerCase()) throw new Error('Файл пакета подменён или имеет неверный размер.');
    const actual = await hash(target);
    if (actual.sha256 !== file.sha256 || actual.size !== file.size) throw new Error('Контрольная сумма пакета не совпадает.');
  }
}
function createUpdates(root, publicKey, appVersion, { preview = false } = {}) {
  const product = preview ? PREVIEW_PRODUCT : STABLE_PRODUCT;
  const verify = (bytes, rollback) => verifyEnvelope(bytes, publicKey, appVersion, rollback, product);
  const validId = id => typeof id === 'string' && /^[a-f0-9]{64}$/.test(id);
  async function readGeneration(id, rollback = true) {
    if (!validId(id)) throw new Error('Некорректная сохранённая версия.');
    const directory = path.join(root,id);
    const bytes = await fs.readFile(path.join(directory,'update.json'));
    if (crypto.createHash('sha256').update(bytes).digest('hex') !== id) throw new Error('Манифест был изменён.');
    const manifest = verify(bytes, rollback);
    await verifyFiles(directory,manifest);
    return { id, directory, manifest };
  }
  async function pointer(kind) {
    try { return JSON.parse(await fs.readFile(path.join(root,`${kind}.json`),'utf8')); }
    catch (error) { if (error.code === 'ENOENT') return {}; throw error; }
  }
  async function publish(kind, value) {
    const temp = path.join(root,`${kind}-${crypto.randomUUID()}.tmp`);
    try { await fs.writeFile(temp,JSON.stringify(value),{flag:'wx'}); await fs.rename(temp,path.join(root,`${kind}.json`)); }
    finally { await fs.rm(temp,{force:true}); }
  }
  async function stageVerified(bytes, manifest, populate) {
    await fs.mkdir(root,{recursive:true});
    const id = crypto.createHash('sha256').update(bytes).digest('hex');
    const directory = path.join(root,id);
    try { return await readGeneration(id,false); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    const staging = await fs.mkdtemp(path.join(root,'stage-'));
    try {
      await populate(staging);
      await fs.writeFile(path.join(staging,'update.json'),bytes,{flag:'wx'});
      await verifyFiles(staging,manifest);
      await fs.rename(staging,directory);
      return {id,directory,manifest};
    } finally { await fs.rm(staging,{recursive:true,force:true}); }
  }
  function verifyOnline(bytes) {
    // The local rollback policy stays separate. Older online releases are never offered.
    const manifest = verify(bytes, true);
    if (manifest.kind !== 'app') throw new Error('Онлайн-канал должен содержать обновление приложения.');
    validateReleaseExpiry(manifest.expiresAt);
    return manifest;
  }
  return {
    async stage(file) {
      if ((await fs.stat(file)).size > MAX_MANIFEST_BYTES) throw new Error('Манифест слишком большой.');
      const bytes = await fs.readFile(file), manifest = verify(bytes);
      await verifyFiles(path.dirname(file),manifest);
      return stageVerified(bytes,manifest,async staging => {
        for (const entry of manifest.files) await pipeline(createReadStream(path.join(path.dirname(file),entry.name)),createWriteStream(path.join(staging,entry.name),{flags:'wx'}));
      });
    },
    async checkOnline(channel, fetchImpl = fetch) {
      const url = new URL(preview ? channel.preview.manifestUrl : `${channel.repositoryUrl}/releases/latest/download/update.json`);
      const body = await requestAsset(url,channel,fetchImpl,AbortSignal.timeout(15000),true,preview ? url.origin : undefined);
      if (!body) return { status: 'unpublished' };
      const chunks = [];
      for await (const chunk of boundedChunks(body,MAX_MANIFEST_BYTES,'Манифест обновления слишком большой.')) chunks.push(chunk);
      const bytes = Buffer.concat(chunks);
      const manifest = verifyOnline(bytes);
      if (compare(manifest.version,appVersion) <= 0) return { status: 'current' };
      return { status: 'available', bytes, version: manifest.version, size: manifest.files[0].size };
    },
    async stageOnline(offer, channel, fetchImpl = fetch) {
      const manifest = verifyOnline(offer.bytes);
      if (manifest.version !== offer.version || compare(manifest.version,appVersion) <= 0)
        throw new Error('Версия обновления изменилась. Проверьте обновления снова.');
      const installer = manifest.files[0];
      return stageVerified(offer.bytes,manifest,async staging => {
        const tag = (preview ? channel.preview.tagPrefix : 'v') + manifest.version;
        const url = new URL(`${channel.repositoryUrl}/releases/download/${tag}/setup.exe`);
        const signal = AbortSignal.timeout(5 * 60 * 1000);
        const body = await requestAsset(url,channel,fetchImpl,signal);
        await pipeline(boundedChunks(body,installer.size,'Размер загруженного пакета превышает подписанный размер.'),
          createWriteStream(path.join(staging,installer.name),{flags:'wx'}),{signal});
        validateReleaseExpiry(manifest.expiresAt);
      });
    },
    async current(kind) { const saved = await pointer(kind); return saved.current ? readGeneration(saved.current) : null; },
    async activate(generation) {
      const fresh = await readGeneration(generation.id);
      const saved = await pointer(fresh.manifest.kind);
      if (saved.current === fresh.id) return fresh;
      await publish(fresh.manifest.kind,{current:fresh.id,previous:saved.current || null});
      return fresh;
    },
    async previous(kind) { const saved = await pointer(kind); return saved.previous ? readGeneration(saved.previous) : null; },
    async recordPreviewInstall(generation) {
      const saved = await pointer('app');
      await publish('app', { ...saved, pending: generation.id });
    },
    async clearPreviewInstall(generation) {
      const { pending, ...saved } = await pointer('app');
      if (pending === generation.id) await publish('app', saved);
    },
    async reconcilePreviewInstall() {
      const { pending, ...saved } = await pointer('app');
      if (!pending) return;
      const fresh = await readGeneration(pending);
      if (compare(fresh.manifest.version, appVersion) !== 0) return;
      if (saved.current !== fresh.id) {
        await publish('app', { current: fresh.id, previous: saved.current || null });
      } else {
        await publish('app', saved);
      }
    },
    async rollbackCores() {
      const saved = await pointer('cores');
      const previous = saved.previous ? await readGeneration(saved.previous) : null;
      await publish('cores',{current:previous?.id || null,previous:saved.current || null});
      return previous;
    },
    readGeneration
  };
}
module.exports = { compare, verifyEnvelope, verifyFiles, validateReleaseExpiry, hash, createUpdates, PREVIEW_PRODUCT };
