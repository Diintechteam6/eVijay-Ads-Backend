const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const r2 = require('../utils/r2');
const { uploadBufferAsset, saveBase64Asset } = require('../utils/uploads');
const { createApp } = require('../app');

const TINY_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2ZkAAAAASUVORK5CYII=';

test('Cloudflare R2 config detection and URL generation', async () => {
  const prev = {
    R2_ACCOUNT_ID: process.env.R2_ACCOUNT_ID,
    R2_ACCESS_KEY_ID: process.env.R2_ACCESS_KEY_ID,
    R2_SECRET_ACCESS_KEY: process.env.R2_SECRET_ACCESS_KEY,
    R2_BUCKET_NAME: process.env.R2_BUCKET_NAME,
    R2_PUBLIC_URL: process.env.R2_PUBLIC_URL
  };

  try {
    process.env.R2_ACCOUNT_ID = 'demoaccount123';
    process.env.R2_ACCESS_KEY_ID = 'demo-access-key';
    process.env.R2_SECRET_ACCESS_KEY = 'demo-secret-key';
    process.env.R2_BUCKET_NAME = 'evijay-ads-bucket';
    process.env.R2_PUBLIC_URL = 'https://pub-demo.r2.dev/';

    const cfg = r2.getR2Config();
    assert.equal(cfg.configured, true);
    assert.equal(cfg.endpoint, 'https://demoaccount123.r2.cloudflarestorage.com');
    assert.equal(cfg.publicUrl, 'https://pub-demo.r2.dev');

    const client = r2.getR2Client();
    const sentCommands = [];
    const origSend = client.send.bind(client);
    client.send = async (cmd) => {
      sentCommands.push(cmd);
      return {};
    };

    try {
      const buf = Buffer.from(TINY_PNG_BASE64, 'base64');
      const uploaded = await uploadBufferAsset(buf, 'image/png', 'vehicles', 'VH-0001');
      assert.equal(uploaded.storage, 'cloudflare-r2');
      assert.match(uploaded.url, /^https:\/\/pub-demo\.r2\.dev\/vehicles\/VH-0001-/);
      assert.equal(sentCommands.length, 1);
      assert.equal(sentCommands[0].input.Bucket, 'evijay-ads-bucket');
      assert.equal(sentCommands[0].input.ContentType, 'image/png');

      // Already-uploaded R2 URLs pass straight through saveBase64Asset without re-uploading
      const passthrough = await saveBase64Asset(uploaded.url, 'vehicles', 'VH-0001');
      assert.equal(passthrough, uploaded.url);
      assert.equal(sentCommands.length, 1);

      // Multipart POST /api/upload/onboarding uploads file buffer to R2 and returns URL
      const app = createApp();
      const server = http.createServer(app);
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      const { port } = server.address();

      try {
        const fd = new FormData();
        fd.append('image', new Blob([buf], { type: 'image/png' }), 'rickshaw.png');
        fd.append('category', 'vehicles');
        fd.append('prefix', 'UP32ER1234');

        const res = await fetch(`http://127.0.0.1:${port}/api/upload/onboarding`, {
          method: 'POST',
          body: fd
        });
        assert.equal(res.status, 201);
        const body = await res.json();
        assert.equal(body.storage, 'cloudflare-r2');
        assert.match(body.url, /^https:\/\/pub-demo\.r2\.dev\/vehicles\/UP32ER1234-/);
        assert.equal(sentCommands.length, 2);
      } finally {
        await new Promise((resolve) => server.close(resolve));
      }
    } finally {
      client.send = origSend;
    }
  } finally {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});
