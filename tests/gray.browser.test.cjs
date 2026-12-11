const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { chromium } = require('playwright');

(async () => {
  const browser = await chromium.launch({ channel: 'msedge', headless: true });
  try {
    const page = await browser.newPage();
    await page.goto(pathToFileURL(path.resolve(__dirname, '..', 'PCB_lightgraph_portable.html')).href);
    const count = await page.evaluate(() => {
      let seed = 0x7d39a20b;
      function next() {
        seed ^= seed << 13;
        seed ^= seed >>> 17;
        seed ^= seed << 5;
        return seed >>> 0;
      }

      let checked = 0;
      function compare(src, params, bounds, owners) {
        const { width: w, height: h } = src;
        const area = bounds || { x: 0, y: 0, endX: w, endY: h };
        const expectedOutside = [47, 47, 47, 47];
        const names = ['copper', 'mask', 'silk', 'composite'];
        const target = bounds && Object.fromEntries(names.map(name => {
          const layer = new ImageData(w, h);
          layer.data.fill(47);
          return [name, layer];
        }));
        const actual = processGrayLayers(src, params, target, owners, 1, bounds);
        const lumas = grayLumas(src, params.blurRadius);
        const radius = Math.trunc(params.thickRadius);
        const { r, g, b } = grayPreviewColor(params.previewMaskId);
        for (let y = 0; y < h; y++) {
          for (let x = 0; x < w; x++) {
            const pixel = y * w + x;
            const included = x >= area.x && x < area.endX && y >= area.y && y < area.endY && (!owners || owners[pixel] === 1);
            let expected = names.map(() => expectedOutside);
            if (included) {
              let lowest = Infinity;
              for (let ny = Math.max(0, y - radius); ny < Math.min(h, y + radius + 1); ny++) {
                for (let nx = Math.max(0, x - radius); nx < Math.min(w, x + radius + 1); nx++) {
                  if ((nx - x) ** 2 + (ny - y) ** 2 <= radius ** 2)
                    lowest = Math.min(lowest, lumas[ny * w + nx]);
                }
              }
              const layer = lowest < params.silkThreshold ? 2 : lowest < params.maskThreshold ? 1 : 0;
              const colors = [[255, 255, 255, 255], [r, g, b, 255], [0, 0, 0, 255]];
              expected = [0, 1, 2].map(index => index === layer ? colors[0] : [0, 0, 0, 0]);
              expected.push(colors[layer]);
            }
            for (const [index, name] of names.entries()) {
              const data = actual[name].data;
              if (expected[index].some((value, channel) => data[4 * pixel + channel] !== value))
                throw new Error(JSON.stringify({ pixel: [x, y], bounds, name, params, expected: expected[index], actual: [...data.subarray(4 * pixel, 4 * pixel + 4)] }));
            }
          }
        }
        checked++;
      }

      for (const [w, h] of [[1, 1], [1, 145], [141, 1], [21, 19], [35, 281]]) {
        const source = new ImageData(w, h);
        const owners = new Uint32Array(w * h);
        for (let pixel = 0; pixel < w * h; pixel++) {
          const sample = next();
          const gray = sample % 71 + 170;
          source.data.set([gray, gray, gray, sample % 13 === 0 ? 29 : 30], 4 * pixel);
          owners[pixel] = next() % 2 + 1;
        }
        source.data.set([0, 0, 0, 30], 4 * (Math.min(128, h - 1) * w));
        source.data.set([100, 100, 100, 30], 4 * (w * h - 1));
        const bounds = { x: Math.min(1, w - 1), endX: w, y: Math.min(2, h - 1), endY: h };
        const sparseOwners = new Uint32Array(w * h);
        sparseOwners[bounds.y * w + bounds.x] = 1;
        sparseOwners[w * h - 1] = 1;
        for (let radius = 0; radius <= 12; radius++) {
          const params = { previewMaskId: 'green', thickRadius: radius === 12 ? radius : radius + .8,
            blurRadius: radius % 3 === 0 ? .8 : 0, silkThreshold: 100, maskThreshold: 210 };
          compare(source, params);
          compare(source, { ...params, silkThreshold: 0, maskThreshold: 255 });
          compare(source, { ...params, silkThreshold: 160, maskThreshold: 120 }, bounds, owners);
          compare(source, { ...params, silkThreshold: 200, maskThreshold: 200 }, bounds, owners);
          if (radius >= 4) compare(source, params, bounds, sparseOwners);
        }
      }
      return checked;
    });
    assert.equal(count, 305);
    console.log(`PASS exact disk thickening matches the per-pixel oracle in ${count} cases`);
  } finally {
    await browser.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
