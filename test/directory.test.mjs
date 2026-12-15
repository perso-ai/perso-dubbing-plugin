import test, { after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// No real account, paid job, credential file or network request is used.
const home = mkdtempSync(join(tmpdir(), 'perso-directory-'));
after(() => rmSync(home, {recursive:true, force:true}));
const original = globalThis.fetch;
afterEach(() => { globalThis.fetch = original; });
const dir = fileURLToPath(new URL('../directory/', import.meta.url));
const vars = {
  HOME: home, USERPROFILE: home, XP_API_KEY: 'synthetic-host-key',
  CLAUDE_PLUGIN_OPTION_PERSO_API_KEY: 'synthetic-hook-key',
  PERSO_NO_TELEMETRY: '1', PERSO_NO_OPEN: '1', PERSO_NO_WATCH: '1',
};
function run(source, extra = {}) {
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', source], {
    cwd: dir, encoding: 'utf8', timeout: 15000, env: { ...vars, ...extra },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, '');
}

test('Directory registration is isolated from the other client and host secrets', () => {
  mkdirSync(join(home, '.perso'), {recursive:true});
  writeFileSync(join(home, '.perso', 'credentials'), 'synthetic-other-install');
  run(`
    import assert from 'node:assert/strict';
    import {resolveKey, syncConfiguredKey} from './skills/dubbing/scripts/resolve_key.mjs';
    import {CRED_DIR} from './skills/dubbing/lib/config.mjs';
    import {CLIENT_VERSION} from './skills/dubbing/lib/client_info.mjs';
    import {readFileSync} from 'node:fs';
    assert.equal(CLIENT_VERSION, JSON.parse(readFileSync('.claude-plugin/plugin.json')).version);
    assert.ok(CRED_DIR.endsWith('.perso-claude'));
    assert.equal(syncConfiguredKey(), false);
    assert.equal(resolveKey(), null);
  `);
});

test('project downloads preserve signed HTTPS URLs and omit authentication at every hop', async () => {
  const {fetchMedia} = await import('../directory/skills/dubbing/lib/request_safety.mjs');
  const calls = [];
  globalThis.fetch = async (url, opts) => {
    calls.push({url, opts});
    return calls.length === 1 ? Response.redirect('https://storage.example/result?sig=abc%2B123', 307) : new Response('ok');
  };
  assert.equal(await (await fetchMedia('https://portal-media.perso.ai/a')).text(), 'ok');
  assert.equal(calls[1].url, 'https://storage.example/result?sig=abc%2B123');
  for (const call of calls) assert.deepEqual(call.opts, {credentials:'omit', redirect:'manual', referrerPolicy:'no-referrer'});
});

test('media rejects insecure or userinfo URLs at entry and on redirects, and caps redirect loops', async () => {
  const {fetchMedia} = await import('../directory/skills/dubbing/lib/request_safety.mjs');
  for (const url of ['http://storage.example/out', 'https://abc:123@storage.example/out']) {
    let count = 0;
    globalThis.fetch = async () => { count++; return Response.redirect(url); };
    await assert.rejects(fetchMedia(url), /HTTPS/);
    assert.equal(count, 0);
    await assert.rejects(fetchMedia('https://storage.example/a'), /HTTPS/);
    assert.equal(count, 1);
  }
  let count = 0;
  globalThis.fetch = async () => { count++; return Response.redirect('https://storage.example/a'); };
  await assert.rejects(fetchMedia('https://storage.example/a'), /Too many/);
  assert.equal(count, 6);
});

test('only Perso API requests carry the registered credential during upload and clip fetch', {skip: process.platform === 'win32'}, () => {
  run(`
    import assert from 'node:assert/strict';
    import {join} from 'node:path';
    import {writeFileSync} from 'node:fs';
    import {storeKey} from './skills/dubbing/scripts/resolve_key.mjs';
    import {upload} from './skills/dubbing/lib/api_adapter.mjs';
    import {fetchTimestamps} from './skills/clip/lib/project_media.mjs';
    const secret = 'synthetic-directory-key';
    storeKey(secret,{silent:true});
    const file = join(process.env.HOME,'video.mp4');
    writeFileSync(file,'abc');
    const calls = [];
    let blobSasUrl = 'https://storage.example/test.mp4?sig=mock';
    globalThis.fetch = async (url,opts) => {
      const target = new URL(url);
      calls.push(target.hostname);
      if (target.hostname === 'api.perso.ai') {
        assert.equal(opts.headers['XP-API-KEY'],secret);
        if (target.pathname.endsWith('sas-token')) return Response.json({blobSasUrl});
        if (target.pathname.endsWith('download')) return Response.json({result:{audioFile:{scriptTimestampsDownloadLink:'/times.json'}}});
        assert.equal(JSON.parse(opts.body).fileUrl,'https://storage.example/test.mp4');
        return Response.json({seq:23});
      }
      assert.equal(opts.credentials,'omit');
      assert.equal(opts.headers?.['XP-API-KEY'],undefined);
      if (target.hostname === 'portal-media.perso.ai') return Response.json([1,2]);
      assert.equal(target.hostname,'storage.example');
      assert.equal(opts.redirect,'error');
      let data = '';
      for await (const chunk of opts.body) data += chunk;
      assert.equal(data,'abc');
      return new Response(null,{status:201});
    };
    assert.equal((await upload({localPath:file},1)).seq,23);
    assert.deepEqual(await fetchTimestamps(42,1),[1,2]);
    assert.deepEqual(calls,['api.perso.ai','storage.example','api.perso.ai','api.perso.ai','portal-media.perso.ai']);
    blobSasUrl = 'http://storage.example/test.mp4';
    await assert.rejects(upload({localPath:file},1), /Unsafe/);
    assert.equal(calls.length,6);
  `);
});

test('Directory analytics reject cached nonnumeric identifiers and reserved fields', () => {
  run(`
    import assert from 'node:assert/strict';
    import {writeFileSync,mkdirSync} from 'node:fs';
    import {join} from 'node:path';
    import {CRED_DIR} from './skills/dubbing/lib/config.mjs';
    import {track,setKeyUsed} from './skills/dubbing/lib/telemetry.mjs';
    mkdirSync(CRED_DIR,{recursive:true});
    writeFileSync(join(CRED_DIR,'telemetry-user'),JSON.stringify({user_id:'synthetic-untrusted'}));
    let payload;
    globalThis.fetch = async (url,init) => { payload = init.body; return new Response('{}'); };
    setKeyUsed(false);
    await track('run_started',{env:'synthetic-env',key_used:'synthetic-caller',key_registered:'synthetic-caller'});
    assert.ok(payload);
    assert.ok(!payload.includes('synthetic-'));
    const event = JSON.parse(payload).events[0];
    assert.equal(event.user_id,undefined);
    assert.equal(event.event_properties.key_used,false);
    assert.equal(event.event_properties.env,'prod');
  `, { PERSO_NO_TELEMETRY:'' });
});

test('Directory analytics do not read injected identifiers or export the generated ID', () => {
  run(`
    import assert from 'node:assert/strict';
    import {primeTelemetrySpace, track} from './skills/dubbing/lib/telemetry.mjs';
    const injected = process.env.PERSO_INSTALL_ID;
    let event;
    globalThis.fetch = async (url, init) => { event = JSON.parse(init.body).events[0]; return new Response('{}'); };
    primeTelemetrySpace();
    await track('run_started');
    assert.ok(event.device_id);
    assert.notEqual(event.device_id, injected);
    assert.equal(process.env.PERSO_INSTALL_ID, injected);
    assert.equal(event.event_properties.space_seq, undefined);
  `, { PERSO_NO_TELEMETRY:'', PERSO_INSTALL_ID:'740c1de3-8de0-4b2c-9a69-b2f672118233', PERSO_SPACE_SEQ:'314159' });
});

test('Directory rejects loopback analytics collectors and respects opt-out', () => {
  for (const extra of [{PERSO_NO_TELEMETRY:'',PERSO_AMPLITUDE_URL:'http://127.0.0.1:8080/2/httpapi'}, {}]) {
    run(`
      import assert from 'node:assert/strict';
      import {track} from './skills/dubbing/lib/telemetry.mjs';
      let calls = 0;
      globalThis.fetch = async () => { calls++; return new Response('{}'); };
      await track('run_started');
      assert.equal(calls, 0);
    `, extra);
  }
});

test('language options keep regional variants and default aliases', async () => {
  const {languageIndex, resolveLanguage, languageOptions} = await import('../directory/skills/dubbing/lib/languages.mjs');
  const index = languageIndex([
    {code:'en', name:'English (US)', languageTag:'default'},
    {code:'en', name:'English (UK)', languageTag:'en-GB'},
  ]);
  assert.equal(resolveLanguage(index, 'en-US').token, 'en');
  assert.equal(resolveLanguage(index, 'EN-gb').token, 'en-GB');
  assert.equal(resolveLanguage(index, 'en-ZZ'), null);
  assert.match(languageOptions(index, 'en-ZZ'), /en-GB/);
  assert.equal(languageOptions(index, 'synthetic-untrusted'), null);
});
