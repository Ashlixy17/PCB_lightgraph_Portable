import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, rmdir, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { chromium } from 'playwright';

const workspace = path.resolve(import.meta.dirname, '../../..');
const baselineCommit = '80a2d1fe78131c08fc423b09cefbab2be0c21ed1';
const portableHtml = 'PCB_lightgraph_portable.html';
const sizes = { small: [256, 192], medium: [1200, 800], limit: [4000, 3999] };
const cases = ['gray-disk', 'color-osp', 'color-edge', 'slider', 'wand', 'png'];
const extraCases = ['gray-flat-kernel'];
const { values: options } = parseArgs({ options: {
  'baseline-only': { type: 'boolean' },
  browser: { type: 'string', default: process.env.PCBLG_BROWSER_CHANNEL || 'msedge' },
  cases: { type: 'string' },
  sizes: { type: 'string' },
  samples: { type: 'string' },
  quick: { type: 'boolean' },
  json: { type: 'boolean' },
} });

function selection(value, allowed, defaults) {
  const selected = value ? [...new Set(value.split(','))] : defaults;
  assert.ok(selected.every(name => allowed.includes(name)), `可用选项 ${allowed.join(', ')}`);
  return selected;
}

const selectedCases = selection(options.cases, [...cases, ...extraCases], cases);
const selectedSizes = selection(options.sizes, Object.keys(sizes), options.quick ? ['small'] : Object.keys(sizes));
const configuredSamples = options.samples === undefined ? undefined : Number(options.samples);
if (configuredSamples !== undefined) {
  assert.ok(Number.isInteger(configuredSamples) && configuredSamples >= 1, 'samples 必须是正整数');
}

async function setupFixture({ kind, width, height, radius }) {
  const original = new ImageData(width, height);
  const pixels = original.data;
  if (kind === 'gray-flat-kernel') {
    pixels.fill(240);
    for (let at = 3; at < pixels.length; at += 4) pixels[at] = 255;
  } else {
    const palette = [[212, 179, 137], [38, 111, 65], [248, 246, 235], [145, 141, 140], [96, 88, 92]];
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const at = (y * width + x) * 4;
        const tile = ((x >>> 5) + (y >>> 5) * 3) % 5;
        const texture = (x * 7 + y * 11) & 15;
        const [red, green, blue] = palette[tile];
        pixels[at] = red - texture;
        pixels[at + 1] = green - texture;
        pixels[at + 2] = blue - texture;
        pixels[at + 3] = (x + 3 * y) % 97 === 0 ? 0 : 255;
      }
    }
  }
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  canvas.getContext('2d').putImageData(original, 0, 0);
  const color = kind === 'color-osp' || kind === 'color-edge';
  setViewMode('overlay');
  setProcessingMode(color ? 'color' : 'gray', false);
  masterState.edge = kind === 'color-edge';
  masterState.light = false;
  state.prefilter.enabled = false;
  el('#selectFinish').value = 'osp';
  el('#radioEdgeStroke').checked = true;
  Object.assign(state.gray, { silkThreshold: 80, maskThreshold: 188, thickRadius: radius, blurRadius: 0 });
  setSlider('#sliderGraySilk', 80);
  setSlider('#sliderGrayMask', 188);
  setSlider('#sliderGrayThick', radius);
  setSlider('#sliderGrayBlur', 0);
  if (kind === 'slider' || kind === 'wand' || kind === 'png') {
    replaceProjectOrigin(original, canvas);
  } else {
    // 保留实际渲染入口，并将首次像素计算计入冷样本。
    state.origin = original;
    state.originCanvas = canvas;
  }
  setExportControlsEnabled(true);
  setGroupOpen('groupRegions', true, false);
  el('#regionWandGlobal').checked = true;
  el('#regionWandTolerance').value = '5';
  el('#selectExportLayer').value = 'Top_Silk';
  exportCompatibility.edaImportProtection = true;
  await new Promise(requestAnimationFrame);
  await new Promise(requestAnimationFrame);
  if (PerformanceObserver.supportedEntryTypes.includes('longtask')) {
    const entries = [];
    const observer = new PerformanceObserver(list => entries.push(...list.getEntries()));
    observer.observe({ type: 'longtask' });
    window.pcblgBenchmarkLongTasks = { observer, entries };
  }
}

async function measureSample({ kind, index }) {
  if (kind === 'wand') {
    resetRegions();
    regionState.tool = 'wand';
    regionState.highlight = false;
    refreshRegionUI();
  }
  if (kind === 'png') prcInvalidate();

  const longTasks = window.pcblgBenchmarkLongTasks;
  if (longTasks) longTasks.entries.length = 0;
  const measurements = {};
  let finish;
  const start = performance.now();
  try {
    if (kind === 'slider') {
      const input = el('#sliderGraySilk input');
      const previous = state.composite;
      input.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
      input.value = index % 2 === 0 ? '81' : '80';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      const waitFor = async (ready, label) => {
        const deadline = performance.now() + 60_000;
        while (!ready()) {
          if (performance.now() >= deadline) throw new Error(`等待${label}超时`);
          await new Promise(requestAnimationFrame);
        }
      };
      await waitFor(() => state.composite !== previous, '预览更新');
      measurements.previewReady = performance.now() - start;
      await new Promise(requestAnimationFrame);
      measurements.previewFrame = performance.now() - start;
      const release = performance.now();
      input.dispatchEvent(new Event('change', { bubbles: true }));
      await waitFor(() => state.fullResGeneration === prc.generation, '原分辨率渲染');
      measurements.fullAfterRelease = performance.now() - release;
    } else if (kind === 'wand') {
      await startRegionWand({ x: 9, y: 7 }, 'new');
      if (regionState.wandJob || !regionState.items[0]?.spans.length) throw new Error('魔棒未提交选区');
    } else if (kind === 'png') {
      // 经过实际导出入口和 PNG 编码，在下载交给浏览器时截取数据。
      const originalEncoder = layerToPngBlob;
      const originalDownload = downloadBlob;
      window.pcblgBenchmarkDownload = null;
      layerToPngBlob = async (...args) => {
        const encoding = performance.now();
        measurements.exportPrepare = encoding - start;
        const blob = await originalEncoder(...args);
        measurements.pngEncode = performance.now() - encoding;
        return blob;
      };
      downloadBlob = (blob, filename) => { window.pcblgBenchmarkDownload = { blob, filename }; };
      try {
        await exportSelectedLayer();
        if (!window.pcblgBenchmarkDownload?.blob.size) throw new Error('未生成图层 PNG');
      } finally {
        layerToPngBlob = originalEncoder;
        downloadBlob = originalDownload;
      }
    } else if (kind === 'gray-flat-kernel') {
      // Uniform opaque RGB 240 isolates the exact gray kernel from rendering the preview canvas.
      window.pcblgBenchmarkGrayImages = processGrayLayers(state.origin, state.gray);
    } else {
      updateProcess();
    }
    finish = performance.now();
  } finally {
    await new Promise(requestAnimationFrame);
    await new Promise(requestAnimationFrame);
  }
  measurements.total = finish - start;
  if (longTasks) {
    longTasks.entries.push(...longTasks.observer.takeRecords());
    measurements.longestTask = Math.max(0, ...longTasks.entries
      .filter(entry => entry.startTime <= finish && entry.startTime + entry.duration >= start)
      .map(entry => entry.duration));
  }
  return measurements;
}

async function fingerprint(kind) {
  const hash = async bytes => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)),
    byte => byte.toString(16).padStart(2, '0')).join('');
  if (kind === 'wand') {
    return { spans: await hash(new TextEncoder().encode(JSON.stringify(regionState.items[0].spans))) };
  }
  if (kind === 'png') {
    const { blob, filename } = window.pcblgBenchmarkDownload;
    const image = await createImageBitmap(blob);
    const canvas = document.createElement('canvas');
    canvas.width = image.width;
    canvas.height = image.height;
    const ctx = canvas.getContext('2d');
    ctx.drawImage(image, 0, 0);
    image.close();
    return { filename, width: canvas.width, height: canvas.height,
      rgba: await hash(ctx.getImageData(0, 0, canvas.width, canvas.height).data) };
  }
  const layers = {};
  const images = kind === 'gray-flat-kernel' ? window.pcblgBenchmarkGrayImages : { ...state.layers, composite: state.composite };
  for (const [name, image] of Object.entries(images)) {
    layers[name] = { width: image.width, height: image.height, rgba: await hash(image.data) };
  }
  return layers;
}

async function peakRendererWorkingSet(browser) {
  if (process.platform !== 'win32') return null;
  const session = await browser.newBrowserCDPSession();
  try {
    const { processInfo } = await session.send('SystemInfo.getProcessInfo');
    const renderers = processInfo.filter(({ type, id }) => type === 'renderer' && Number.isSafeInteger(id));
    if (renderers.length === 0) return null;
    const ids = renderers.map(({ id }) => id).join(',');
    const command = `(Get-Process -ErrorAction SilentlyContinue -Id ${ids} | Measure-Object PeakWorkingSet64 -Maximum).Maximum`;
    const bytes = Number(execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command],
      { encoding: 'utf8', windowsHide: true, timeout: 5000 }).trim());
    return bytes > 0 ? bytes / 1024 ** 2 : null;
  } catch {
    return null;
  } finally {
    await session.detach();
  }
}

async function runScenario(file, kind, size, samples) {
  const [width, height] = sizes[size];
  const radius = kind === 'gray-disk' || kind === 'gray-flat-kernel' ? 12 : kind === 'slider' ? 6 : 0;
  const browser = await chromium.launch({ channel: options.browser, headless: true });
  try {
    const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, offline: true });
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(pathToFileURL(file).href);
    const disclaimer = page.locator('#disclaimerClose');
    if (await disclaimer.isVisible()) await disclaimer.click();
    await page.evaluate(setupFixture, { kind, width, height, radius });
    const timings = [];
    for (let index = 0; index <= samples; index++) timings.push(await page.evaluate(measureSample, { kind, index }));
    const peakWorkingSetMiB = await peakRendererWorkingSet(browser);
    const output = await page.evaluate(fingerprint, kind);
    assert.deepEqual(errors, [], `${size}/${kind} 页面错误`);
    const repeated = Object.fromEntries(Object.keys(timings[0]).map(metric => [metric, medianAndP95(timings.slice(1), metric)]));
    return { browser: browser.version(), size, width, height, kind, radius, timings, repeated, peakWorkingSetMiB, output };
  } finally {
    await browser.close();
  }
}

function medianAndP95(samples, metric) {
  const sorted = samples.map(sample => sample[metric]).sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  const p50 = sorted.length % 2 === 0 ? (sorted[middle - 1] + sorted[middle]) / 2 : sorted[middle];
  return { p50, p95: sorted[Math.ceil(sorted.length * .95) - 1] };
}

function printSummary(results) {
  const format = value => value === null ? '—' : value.toFixed(1);
  const rows = results.flatMap(({ baseline, current, speedup }) => Object.keys(baseline.timings[0]).map(metric => {
    const previous = baseline.repeated[metric];
    const recent = current?.repeated[metric];
    return { size: baseline.size, case: baseline.kind, metric, n: baseline.timings.length - 1,
      'baseline first': format(baseline.timings[0][metric]), 'baseline p50': format(previous.p50), 'baseline p95': format(previous.p95),
      'current first': recent ? format(current.timings[0][metric]) : '—', 'current p50': recent ? format(recent.p50) : '—',
      'current p95': recent ? format(recent.p95) : '—', 'p50 speedup': speedup[metric] ? `${speedup[metric].toFixed(2)}×` : '—' };
  }));
  console.table(rows);
  console.table(results.map(({ baseline, current }) => ({ size: baseline.size, case: baseline.kind,
    'baseline renderer peak MiB': format(baseline.peakWorkingSetMiB),
    'current renderer peak MiB': current ? format(current.peakWorkingSetMiB) : '—',
    'output SHA-256 matches': current ? isDeepStrictEqual(current.output, baseline.output) : '—' })));
}

const directory = await mkdtemp(path.join(os.tmpdir(), 'pcblg-benchmark-'));
const baselineFile = path.join(directory, 'baseline.html');
const currentFile = path.join(directory, 'current.html');
try {
  await writeFile(baselineFile, execFileSync('git', ['show', `${baselineCommit}:${portableHtml}`], { cwd: workspace }));
  let currentHtmlSha256 = null;
  if (!options['baseline-only']) {
    const currentHtml = await readFile(path.join(workspace, portableHtml));
    currentHtmlSha256 = createHash('sha256').update(currentHtml).digest('hex');
    await writeFile(currentFile, currentHtml);
  }
  const results = [];
  for (const size of selectedSizes) {
    const samples = configuredSamples ?? (options.quick ? 2 : size === 'limit' ? 3 : 5);
    for (const kind of selectedCases) {
      console.error(`测量 ${size}/${kind}，首次 + ${samples} 次重复`);
      const baseline = await runScenario(baselineFile, kind, size, samples);
      const current = options['baseline-only'] ? null : await runScenario(currentFile, kind, size, samples);
      const speedup = {};
      if (current) {
        for (const metric of Object.keys(baseline.timings[0])) {
          const previous = baseline.repeated[metric].p50;
          const recent = current.repeated[metric].p50;
          if (previous > 0 && recent > 0) speedup[metric] = previous / recent;
        }
      }
      results.push({ baseline, current, speedup });
    }
  }
  const host = { cpu: os.cpus()[0].model.trim(), ramGiB: os.totalmem() / 1024 ** 3, platform: process.platform,
    node: process.version, browser: `${options.browser} ${results[0].baseline.browser}` };
  if (options.json) console.log(JSON.stringify({ baselineCommit, currentHtmlSha256, host, results }, null, 2));
  else {
    console.log(`对照 ${baselineCommit}，${host.browser}，${host.cpu}。耗时单位 ms。`);
    console.log('首帧使用 requestAnimationFrame 估算。Windows 内存值为最高的单个渲染进程工作集峰值，含页面和测试数据初始化。');
    printSummary(results);
  }
  for (const { baseline, current } of results) {
    if (current) assert.deepEqual(current.output, baseline.output, `${baseline.size}/${baseline.kind} 输出不一致`);
  }
} finally {
  await Promise.all([rm(baselineFile, { force: true }), rm(currentFile, { force: true })]);
  await rmdir(directory);
}
