import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';
import yaml from 'js-yaml';
import { chromium } from 'playwright-core';

const timeout = 20_000;
const batchSize = 4;
const defaultSite = path.resolve(import.meta.dirname, '../weisser-zwerg-dev-indie-web-sources/site');
const imageExtensions = new Set([
  '.apng', '.avif', '.bmp', '.gif', '.ico', '.jfif', '.jpeg', '.jpg',
  '.jxl', '.png', '.svg', '.tif', '.tiff', '.webp',
]);

const digest = bytes => createHash('sha256').update(bytes).digest('hex');

async function buildInventory(dist) {
  const entries = await readdir(dist, { recursive: true, withFileTypes: true }).catch(error => {
    throw new Error('Cannot read build directory ' + dist + ' (' + error.message + ')');
  });
  const files = entries.filter(entry => entry.isFile())
    .map(entry => path.relative(dist, path.join(entry.parentPath, entry.name)))
    .sort();
  const pages = new Map();
  const images = new Map();
  for (const file of files) {
    const extension = path.extname(file).toLowerCase();
    const isPage = extension === '.html';
    if (!isPage && !imageExtensions.has(extension)) continue;
    const url = '/' + file.split(path.sep).map(encodeURIComponent).join('/');
    const hash = digest(await readFile(path.join(dist, file)));
    if (isPage) pages.set(url.replace(/\/index\.html$/, '/'), hash);
    else images.set(url, hash);
  }
  if (!pages.has('/')) throw new Error('Expected an index.html in ' + dist);
  return { pages, images };
}

async function defaultOrigin(site) {
  const filename = path.join(site, 'identity.yaml');
  const identity = yaml.load(await readFile(filename, 'utf8'), { filename });
  const name = identity?.references?.ipns?.value;
  if (typeof name !== 'string' || !/^[a-z0-9-]{1,63}$/i.test(name)) {
    throw new Error('Expected a DNS-compatible IPNS key at references.ipns.value in ' + filename);
  }
  return 'https://' + name + '.ipns.inbrowser.link';
}

function gatewayOrigin(value) {
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new Error('Expected the root HTTPS URL of a gateway, got ' + value);
  }
  return url.origin;
}

async function checkNavigation(page, url, expected, navigate) {
  const [response] = await Promise.all([
    page.waitForResponse(response =>
      response.url() === url && response.request().isNavigationRequest() && response.fromServiceWorker(),
    { timeout }),
    navigate(),
  ]);
  if (response.status() !== 200) throw new Error('HTTP ' + response.status());
  if (digest(await response.body()) !== expected) throw new Error('HTML differs from the build');
  await page.waitForLoadState('domcontentloaded', { timeout });
  if (page.url() !== url) throw new Error('Unexpected page URL ' + page.url());
}

async function checkFiles(page, files, origin, kind) {
  let matched = 0;
  const entries = [...files];
  for (let i = 0; i < entries.length; i += batchSize) {
    const results = await page.evaluate(async ({ batch, timeout, kind }) => {
      return Promise.all(batch.map(async ([route, expected]) => {
        try {
          const response = await fetch(route, { signal: AbortSignal.timeout(timeout) });
          if (response.status !== 200) return { route, error: 'HTTP ' + response.status };
          const bytes = await response.arrayBuffer();
          const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
          const actual = Array.from(hash, byte => byte.toString(16).padStart(2, '0')).join('');
          if (actual === expected) return { route };
          const title = kind === 'HTML' && new TextDecoder().decode(bytes).match(/<title[^>]*>([^<]*)/i)?.[1].trim();
          const detail = title ? ' (served title: ' + title.slice(0, 160) + ')' : '';
          return { route, error: kind + ' differs from the build' + detail };
        } catch (error) {
          return { route, error: error.name + ': ' + error.message };
        }
      }));
    }, { batch: entries.slice(i, i + batchSize), timeout, kind });
    for (const result of results) {
      if (result.error) console.error('  FAIL ' + origin + result.route + ' — ' + result.error);
      else matched++;
    }
  }
  return matched;
}

async function checkGateway(browser, origin, { pages, images }) {
  console.log('Checking ' + origin + '/');
  const context = await browser.newContext({ serviceWorkers: 'allow' });
  try {
    const page = await context.newPage();
    page.setDefaultTimeout(timeout);
    const go = url => page.goto(url, { waitUntil: 'commit' });
    let navigationOK = true;
    async function smoke(label, check) {
      try {
        await check();
      } catch (error) {
        console.error('  FAIL ' + label + ' — ' + error.message.split('\n')[0]);
        navigationOK = false;
      }
    }

    const deep = [...pages.keys()].find(route => route.split('/').filter(Boolean).length > 1);
    if (deep) {
      await smoke('cold navigation ' + origin + deep, () =>
        checkNavigation(page, origin + deep, pages.get(deep), () => go(origin + deep)));
    }
    await smoke('homepage ' + origin + '/', () =>
      checkNavigation(page, origin + '/', pages.get('/'), () => go(origin + '/')));

    const ready = await page.evaluate(expected => location.origin === expected && !!navigator.serviceWorker?.controller, origin);
    if (!ready) throw new Error('Browser did not reach a service-worker-controlled homepage');

    const links = page.locator('a[href]');
    const urls = await links.evaluateAll(anchors => anchors.map(anchor =>
      anchor.hasAttribute('download') || (anchor.target && anchor.target !== '_self') ? '' : anchor.href));
    const index = urls.findIndex(url =>
      url.startsWith(origin + '/') && url !== origin + '/' && pages.has(url.slice(origin.length)));
    if (index !== -1) {
      const url = urls[index];
      await smoke('homepage link ' + url, () =>
        checkNavigation(page, url, pages.get(url.slice(origin.length)), () => links.nth(index).click()));
    }

    await smoke('stylesheets on ' + page.url(), () =>
      page.waitForFunction(() =>
        [...document.querySelectorAll('link[rel~="stylesheet"][href]')]
          .filter(link => new URL(link.href).origin === location.origin)
          .every(link => link.sheet !== null), undefined, { timeout }));

    if (!(await page.evaluate(expected => location.origin === expected && !!navigator.serviceWorker?.controller, origin))) {
      throw new Error('Browser left the gateway during the navigation check');
    }
    const matchedPages = await checkFiles(page, pages, origin, 'HTML');
    const matchedImages = await checkFiles(page, images, origin, 'Image');
    const summary = matchedPages + '/' + pages.size + ' HTML files reachable and match';
    console.log('  ' + summary + (navigationOK ? '. Navigation and stylesheet checks passed.' : '. See navigation or stylesheet failures above.'));
    console.log('  ' + matchedImages + '/' + images.size + ' images reachable and match.');
    return navigationOK && matchedPages === pages.size && matchedImages === images.size;
  } finally {
    await context.close();
  }
}

async function main() {
  const { values } = parseArgs({ options: {
    site: { type: 'string' },
    dist: { type: 'string' },
    url: { type: 'string', multiple: true },
    help: { type: 'boolean' },
  } });
  if (values.help) {
    console.log('Usage: npm run qa -- [--site DIRECTORY] [--dist DIRECTORY] [--url HTTPS_ORIGIN]...');
    return;
  }

  const site = path.resolve(values.site ?? defaultSite);
  const dist = path.resolve(values.dist ?? path.join(site, 'dist'));
  const origins = [...new Set((values.url ?? [await defaultOrigin(site)]).map(gatewayOrigin))];
  const inventory = await buildInventory(dist);
  console.log('Comparing ' + inventory.pages.size + ' HTML files and ' + inventory.images.size + ' images in ' + dist);
  const browser = await chromium.launch({ channel: 'chrome' });
  try {
    for (const origin of origins) {
      try {
        if (!(await checkGateway(browser, origin, inventory))) process.exitCode = 1;
      } catch (error) {
        console.error('  FAIL ' + origin + '/ — ' + error.message.split('\n')[0]);
        process.exitCode = 1;
      }
    }
  } finally {
    await browser.close();
  }
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
