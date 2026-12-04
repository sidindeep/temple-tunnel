const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const {verifyEnvelope,createUpdates,hash,PREVIEW_PRODUCT} = require('../src/signed-updates');
const keys=crypto.generateKeyPairSync('ed25519');
function sign(manifest) { const payload=Buffer.from(JSON.stringify(manifest));return Buffer.from(JSON.stringify({payload:payload.toString('base64'),signature:crypto.sign(null,payload,keys.privateKey).toString('base64')})); }
const base={schema:1,product:'temple-tunnel',kind:'app',version:'0.15.0',minApp:'0.14.0',files:[{name:'setup.exe',size:3,sha256:'a'.repeat(64)}]};
const channel = { repositoryUrl: 'https://github.com/test/temple-tunnel', assetOrigins: ['https://release-assets.githubusercontent.com'] };
const releaseUrl = `${channel.repositoryUrl}/releases/latest/download/update.json`;
const expiry = offset => new Date(Date.now() + offset).toISOString().replace(/\.\d{3}Z$/, 'Z');
const online = { ...base, expiresAt: expiry(86400000),
  files: [{ name: 'setup.exe', size: 3, sha256: crypto.createHash('sha256').update('one').digest('hex') }] };
test('release signatures, compatibility, rollback and path allowlist are enforced',()=>{
  assert.equal(verifyEnvelope(sign(base),keys.publicKey,'0.14.0').version,'0.15.0');
  const broken=JSON.parse(sign(base));broken.payload=Buffer.from(JSON.stringify({...base,version:'9.0.0'})).toString('base64');
  assert.throws(()=>verifyEnvelope(Buffer.from(JSON.stringify(broken)),keys.publicKey,'0.14.0'),/Подпись/);
  assert.throws(()=>verifyEnvelope(sign(base),keys.publicKey,'0.13.0'),/несовместим/);
  assert.throws(()=>verifyEnvelope(sign(base),keys.publicKey,'0.16.0'),/старее/);
  assert.equal(verifyEnvelope(sign(base),keys.publicKey,'0.16.0',true).version,'0.15.0');
  assert.throws(()=>verifyEnvelope(sign({...base,files:[{...base.files[0],name:'../setup.exe'}]}),keys.publicKey,'0.14.0'),/список/);
  assert.throws(()=>verifyEnvelope(sign({...base,kind:'cores'}),keys.publicKey,'0.14.0'),/проверены/);
});
test('staging rejects tampering and activation preserves a verified rollback',async()=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'temple-update-test-'));
  try {
    const source=path.join(root,'source');await fs.mkdir(source);
    await fs.writeFile(path.join(source,'setup.exe'),'one');
    const make=async(version)=>{const manifest={...base,version,files:[{name:'setup.exe',...await hash(path.join(source,'setup.exe'))}]};await fs.writeFile(path.join(source,'update.json'),sign(manifest));};
    const updates=createUpdates(path.join(root,'store'),keys.publicKey,'0.14.0');
    await make('0.15.0');const first=await updates.stage(path.join(source,'update.json'));await updates.activate(first);
    await fs.writeFile(path.join(source,'setup.exe'),'two');await make('0.16.0');
    const second=await updates.stage(path.join(source,'update.json'));await updates.activate(second);
    assert.equal((await updates.previous('app')).id,first.id);
    await fs.writeFile(path.join(second.directory,'setup.exe'),'bad');
    await assert.rejects(updates.current('app'),/сумма/);
    assert.equal((await updates.previous('app')).id,first.id);
    await fs.writeFile(path.join(source,'setup.exe'),'bad');
    await assert.rejects(updates.stage(path.join(source,'update.json')),/сумма/);
  } finally {await fs.rm(root,{recursive:true,force:true});}
});

test('online check fetches only the signed manifest, then stages the pinned version after consent', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'temple-online-update-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const updates = createUpdates(path.join(directory, 'store'), keys.publicKey, '0.14.0');
  const assetUrl = `${channel.repositoryUrl}/releases/download/v0.15.0/setup.exe`;
  const manifestCdn = `${channel.assetOrigins[0]}/manifest`;
  const installerCdn = `${channel.assetOrigins[0]}/installer`;
  const requests = [];
  const responses = new Map([
    [releaseUrl, Response.redirect(manifestCdn)],
    [manifestCdn, new Response(sign(online))],
    [assetUrl, Response.redirect(installerCdn)],
    [installerCdn, new Response('one')]
  ]);
  const fetchImpl = async (url, options) => {
    assert.equal(options.redirect, 'manual');
    assert.ok(options.signal);
    requests.push(url.href);
    assert.ok(responses.has(url.href));
    return responses.get(url.href);
  };
  const offer = await updates.checkOnline(channel, fetchImpl);
  assert.equal(offer.version, '0.15.0');
  assert.deepEqual(requests, [releaseUrl, manifestCdn]);
  assert.deepEqual(await fs.readdir(directory), []);
  const result = await updates.stageOnline(offer, channel, fetchImpl);
  assert.deepEqual(requests, [releaseUrl, manifestCdn, assetUrl, installerCdn]);
  assert.equal(await fs.readFile(path.join(result.directory, 'setup.exe'), 'utf8'), 'one');
  assert.equal(await updates.current('app'), null);
});

test('online check rejects tampered, expired and oversized manifests and untrusted redirects', async () => {
  const updates = createUpdates('unused', keys.publicKey, '0.14.0');
  const tampered = JSON.parse(sign(online));
  tampered.payload = Buffer.from(JSON.stringify({ ...online, version: '9.9.9' })).toString('base64');
  await assert.rejects(updates.checkOnline(channel, async () => new Response(JSON.stringify(tampered))), /Подпись/);
  await assert.rejects(updates.checkOnline(channel, async () => new Response(sign({ ...online, expiresAt: expiry(-10000) }))), /истёк/);
  await assert.rejects(updates.checkOnline(channel, async () => new Response(Buffer.alloc(65537))), /слишком большой/);
  const requests = [];
  await assert.rejects(updates.checkOnline(channel, async url => {
    requests.push(url.href);
    return Response.redirect('https://untrusted.example/setup.exe');
  }), /неподдерживаемый адрес/);
  assert.deepEqual(requests, [releaseUrl]);
  assert.deepEqual(await updates.checkOnline(channel, async () => new Response(sign({ ...online, version: '0.13.0' }))),
    { status: 'current' });
  assert.deepEqual(await updates.checkOnline(channel, async () => new Response(null, { status: 404 })),
    { status: 'unpublished' });
});

test('online staging rejects a substituted installer and removes partial downloads', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'temple-online-reject-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const updates = createUpdates(directory, keys.publicKey, '0.14.0');
  const offer = await updates.checkOnline(channel, async () => new Response(sign(online)));
  await assert.rejects(updates.stageOnline(offer, channel, async () => new Response('two')), /Контрольная сумма/);
  await assert.rejects(updates.stageOnline(offer, channel, async () => new Response('toolong')), /превышает подписанный размер/);
  assert.deepEqual(await fs.readdir(directory), []);
});

test('Preview uses its own manifest and version tag and rejects signed packages for the other product', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'temple-preview-updates-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }));
  const previewChannel = require('../src/release-channel.json');
  const preview = createUpdates(directory, keys.publicKey, '0.14.16', { preview: true });
  const manifest = { ...online, product: PREVIEW_PRODUCT };
  await assert.rejects(preview.checkOnline(previewChannel, async () => new Response(sign(online))), /несовместим/);
  assert.throws(() => verifyEnvelope(sign(manifest), keys.publicKey, '0.14.16'), /несовместим/);
  await assert.rejects(preview.checkOnline(previewChannel, async () => new Response(sign({
    ...manifest, kind: 'cores', maxApp: '0.15.0'
  }))), /несовместим/);
  const requests = [];
  const fetchPreview = async url => {
    requests.push(url.href);
    return new Response(url.href === previewChannel.preview.manifestUrl ? sign(manifest) : 'one');
  };
  const baselineSource = path.join(directory, 'baseline');
  await fs.mkdir(baselineSource);
  await fs.writeFile(path.join(baselineSource, 'setup.exe'), 'one');
  await fs.writeFile(path.join(baselineSource, 'update.json'), sign({ ...manifest, version: '0.14.16' }));
  const baseline = await preview.stage(path.join(baselineSource, 'update.json'));
  await preview.activate(baseline);
  const offer = await preview.checkOnline(previewChannel, fetchPreview);
  const staged = await preview.stageOnline(offer, previewChannel, fetchPreview);
  assert.deepEqual(requests, [previewChannel.preview.manifestUrl,
    `${previewChannel.repositoryUrl}/releases/download/service-preview-v0.15.0/setup.exe`]);
  assert.equal(await fs.readFile(path.join(staged.directory, 'setup.exe'), 'utf8'), 'one');
  await preview.recordPreviewInstall(staged);
  await preview.reconcilePreviewInstall();
  assert.equal((await preview.current('app')).id, baseline.id);
  const reopened = createUpdates(directory, keys.publicKey, '0.15.0', { preview: true });
  await reopened.reconcilePreviewInstall();
  assert.equal((await reopened.current('app')).id, staged.id);
  assert.equal((await reopened.previous('app')).id, baseline.id);
});

test('Preview application launch delegates to Windows only after readiness and records or clears the pending release', async () => {
  const source = await fs.readFile(path.join(__dirname, '../src/main.js'), 'utf8');
  const begin = source.indexOf('async function launchSignedInstaller(');
  const end = source.indexOf('\nlet fileLog;', begin);
  const events = [];
  let blocked = true;
  let rejected = false;
  const generation = { id: 'preview', directory: 'verified', manifest: { version: '0.15.0', expiresAt: online.expiresAt } };
  const context = {
    installedService: { productName: 'Temple Tunnel Service Preview' }, path,
    require: () => ({ version: '0.14.16' }),
    validateReleaseExpiry: require('../src/signed-updates').validateReleaseExpiry,
    signedUpdates: {
      async readGeneration() { events.push('verify'); return generation; },
      async recordPreviewInstall() { events.push('record'); },
      async clearPreviewInstall() { events.push('clear'); }
    },
    serviceSession: { async withIdleServiceForUpdate(action) {
      events.push('readiness');
      if (blocked) throw new Error('active');
      return action();
    } },
    shell: { async openPath(file) {
      assert.equal(file, path.join('verified', 'setup.exe'));
      events.push('windows');
      return rejected ? 'canceled by Windows' : '';
    } },
    app: { quit() { events.push('quit'); } }
  };
  const launch = vm.runInNewContext(source.slice(begin, end) + '\nlaunchSignedInstaller', context);
  await assert.rejects(launch(generation, '0.15.0'), /active/);
  assert.deepEqual(events.splice(0), ['verify', 'readiness']);
  blocked = false;
  rejected = true;
  await assert.rejects(launch(generation, '0.15.0'), /не открыла/);
  assert.deepEqual(events.splice(0), ['verify', 'readiness', 'verify', 'record', 'windows', 'clear']);
  rejected = false;
  await launch(generation, '0.15.0');
  assert.deepEqual(events, ['verify', 'readiness', 'verify', 'record', 'windows', 'quit']);
});
