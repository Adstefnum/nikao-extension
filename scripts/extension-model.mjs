// Bundles the on-device image classifier into the extension:
//   extension/vendor/tf.min.js        TensorFlow.js 4.22.0 (Apache-2.0)
//   extension/model/model.json + .bin NSFWJS 4.4.0 MobileNetV2, 224 px (MIT)
// Both come from the official npm packages (`npm pack`), never from a CDN, so the
// extension ships no remote code (MV3 CSP). Run: node scripts/extension-model.mjs
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const NSFWJS = 'nsfwjs@4.4.0';
const TFJS = '@tensorflow/tfjs@4.22.0';
const root = new URL('..', import.meta.url).pathname;
const ext = join(root, 'extension');
const tmp = mkdtempSync(join(tmpdir(), 'nikao-model-'));

const pack = (spec, dir) => {
  const file = execFileSync('npm', ['pack', spec, '--silent'], { cwd: tmp, encoding: 'utf8' }).trim().split('\n').pop();
  mkdirSync(join(tmp, dir));
  execFileSync('tar', ['xzf', file, '-C', dir], { cwd: tmp });
  return join(tmp, dir, 'package');
};

const tf = pack(TFJS, 'tfjs');
const nsfw = pack(NSFWJS, 'nsfwjs');

mkdirSync(join(ext, 'vendor'), { recursive: true });
mkdirSync(join(ext, 'model'), { recursive: true });
// The ES2017 build: the ES5 build's regenerator polyfill calls Function(), which MV3 forbids.
copyFileSync(join(tf, 'dist/tf.es2017.min.js'), join(ext, 'vendor/tf.min.js'));
// The tfjs package has no LICENSE file; tf.min.js keeps its Apache-2.0 header.
writeFileSync(join(ext, 'vendor/LICENSE-tfjs.txt'), 'TensorFlow.js 4.22.0, Apache License 2.0, https://github.com/tensorflow/tfjs/blob/master/LICENSE\n');
copyFileSync(join(nsfw, 'LICENSE'), join(ext, 'model/LICENSE-nsfwjs.txt'));

// NSFWJS ships the model as UMD modules (JSON topology + base64 weights).
// Unwrap them into the standard TF.js files that tf.loadLayersModel reads.
const req = createRequire(import.meta.url);
const dir = join(nsfw, 'dist/models/mobilenet_v2');
const model = req(join(dir, 'model.min.js'));
const weights = Buffer.from(req(join(dir, 'group1-shard1of1.min.js')), 'base64');
model.weightsManifest[0].paths = ['group1-shard1of1.bin'];
writeFileSync(join(ext, 'model/model.json'), JSON.stringify(model));
writeFileSync(join(ext, 'model/group1-shard1of1.bin'), weights);

const kb = (p) => Math.round(readFileSync(p).length / 1024);
console.log(`tf.min.js ${kb(join(ext, 'vendor/tf.min.js'))} KB, model ${kb(join(ext, 'model/model.json')) + kb(join(ext, 'model/group1-shard1of1.bin'))} KB`);
