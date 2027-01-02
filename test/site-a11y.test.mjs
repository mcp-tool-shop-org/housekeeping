import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const siteRoot = existsSync(join(repoRoot, 'public', 'site'))
  ? join(repoRoot, 'public', 'site')
  : join(repoRoot, 'site');

const readSiteFile = (...segments) =>
  readFileSync(join(siteRoot, ...segments), 'utf8');

function stripCssComments(css) {
  return css.replace(/\/\*[\s\S]*?\*\//g, '');
}

function extractBlock(css, selectorPattern) {
  const clean = stripCssComments(css);
  const match = selectorPattern.exec(clean);
  assert.ok(match, `expected CSS block matching ${selectorPattern}`);
  const start = match.index + match[0].length;
  let depth = 1;
  let i = start;
  while (i < clean.length && depth > 0) {
    if (clean[i] === '{') depth++;
    else if (clean[i] === '}') depth--;
    i++;
  }
  assert.equal(depth, 0, `unclosed CSS block for ${selectorPattern}`);
  return clean.slice(start, i - 1);
}

function parseCustomProps(block) {
  const props = new Map();
  for (const m of block.matchAll(/(--[a-z0-9-]+)\s*:\s*([^;]+);/gi)) {
    props.set(m[1].toLowerCase(), m[2].trim().toLowerCase());
  }
  return props;
}

function hexToRgb(hex) {
  const m = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(hex.trim());
  assert.ok(m, `expected hex color, got ${hex}`);
  let h = m[1];
  if (h.length === 3) h = h.split('').map(c => c + c).join('');
  return [
    parseInt(h.slice(0, 2), 16),
    parseInt(h.slice(2, 4), 16),
    parseInt(h.slice(4, 6), 16),
  ];
}

function relativeLuminance(hex) {
  const linear = hexToRgb(hex).map((channel) => {
    const s = channel / 255;
    return s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * linear[0] + 0.7152 * linear[1] + 0.0722 * linear[2];
}

function contrastRatio(fg, bg) {
  const l1 = relativeLuminance(fg);
  const l2 = relativeLuminance(bg);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
}

test('starlight-custom.css uses explicit dark and light theme blocks with no bare :root block', () => {
  const css = stripCssComments(readSiteFile('src', 'styles', 'starlight-custom.css'));

  for (const m of css.matchAll(/([^{}]+)\{/g)) {
    const selectorList = m[1].trim();
    if (selectorList.startsWith('@')) continue;
    for (const selector of selectorList.split(',').map(s => s.trim())) {
      assert.notEqual(selector, ':root', 'found unscoped bare :root override');
    }
  }

  const darkBlock = extractBlock(
    css,
    /:root:not\(\[data-theme=['"]light['"]\]\)\s*,\s*:root\[data-theme=['"]dark['"]\]\s*\{/,
  );
  const lightBlock = extractBlock(css, /:root\[data-theme=['"]light['"]\]\s*\{/);

  const dark = parseCustomProps(darkBlock);
  const light = parseCustomProps(lightBlock);

  for (const n of [1, 2, 3, 4]) {
    assert.equal(dark.has(`--sl-color-gray-${n}`), false, `dark theme must not override --sl-color-gray-${n}`);
    assert.equal(light.has(`--sl-color-gray-${n}`), false, `light theme must not override --sl-color-gray-${n}`);
  }

  assert.equal(dark.get('--sl-color-accent-low'), '#1e1b4b');
  assert.equal(dark.get('--sl-color-accent'), '#3b82f6');
  assert.equal(dark.get('--sl-color-accent-high'), '#93c5fd');
  assert.equal(dark.get('--sl-color-text-accent'), '#93c5fd');
  assert.equal(dark.get('--sc-control-border'), '#71717a');

  assert.equal(light.get('--sl-color-accent-low'), '#dbeafe');
  assert.equal(light.get('--sl-color-accent'), '#1d4ed8');
  assert.equal(light.get('--sl-color-accent-high'), '#1e40af');
  assert.equal(light.get('--sl-color-text-accent'), '#1d4ed8');
  assert.equal(light.get('--sc-control-border'), '#52525b');
});

test('dark and light Starlight palettes satisfy WCAG 2.2 contrast ratios', () => {
  const css = readSiteFile('src', 'styles', 'starlight-custom.css');
  const dark = parseCustomProps(extractBlock(
    css,
    /:root:not\(\[data-theme=['"]light['"]\]\)\s*,\s*:root\[data-theme=['"]dark['"]\]\s*\{/,
  ));
  const light = parseCustomProps(extractBlock(css, /:root\[data-theme=['"]light['"]\]\s*\{/));

  const darkSurfaces = [
    dark.get('--sl-color-bg'),
    dark.get('--sl-color-bg-nav'),
    dark.get('--sl-color-bg-sidebar'),
    dark.get('--sl-color-gray-6'),
    dark.get('--sl-color-gray-5'),
  ];
  const darkTextColors = [
    dark.get('--sl-color-white'),
    dark.get('--sl-color-text'),
    dark.get('--sl-color-text-accent'),
    dark.get('--sl-color-accent-high'),
    '#c0c2c7',
  ];
  for (const bg of darkSurfaces) {
    for (const fg of darkTextColors) {
      assert.ok(
        contrastRatio(fg, bg) >= 4.5,
        `dark contrast ${fg} on ${bg} = ${contrastRatio(fg, bg).toFixed(2)}:1 (< 4.5:1)`,
      );
    }
    assert.ok(
      contrastRatio(dark.get('--sc-control-border'), bg) >= 3.0,
      `dark control border ${dark.get('--sc-control-border')} on ${bg} = ${contrastRatio(dark.get('--sc-control-border'), bg).toFixed(2)}:1 (< 3.0:1)`,
    );
  }
  assert.ok(
    contrastRatio(dark.get('--sl-color-accent-high'), dark.get('--sl-color-accent-low')) >= 4.5,
    'dark accent-high on accent-low must be >= 4.5:1',
  );
  assert.ok(
    contrastRatio(dark.get('--sl-color-black'), dark.get('--sl-color-accent')) >= 4.5,
    'dark black on accent must be >= 4.5:1',
  );

  const lightSurfaces = [
    light.get('--sl-color-bg'),
    light.get('--sl-color-bg-nav'),
    light.get('--sl-color-bg-sidebar'),
    light.get('--sl-color-gray-6'),
    light.get('--sl-color-gray-5'),
  ];
  const lightTextColors = [
    light.get('--sl-color-white'),
    light.get('--sl-color-text'),
    light.get('--sl-color-text-accent'),
    light.get('--sl-color-accent'),
    light.get('--sl-color-accent-high'),
    '#353841',
  ];
  for (const bg of lightSurfaces) {
    for (const fg of lightTextColors) {
      assert.ok(
        contrastRatio(fg, bg) >= 4.5,
        `light contrast ${fg} on ${bg} = ${contrastRatio(fg, bg).toFixed(2)}:1 (< 4.5:1)`,
      );
    }
    assert.ok(
      contrastRatio(light.get('--sc-control-border'), bg) >= 3.0,
      `light control border ${light.get('--sc-control-border')} on ${bg} = ${contrastRatio(light.get('--sc-control-border'), bg).toFixed(2)}:1 (< 3.0:1)`,
    );
  }
  assert.ok(
    contrastRatio(light.get('--sl-color-accent'), light.get('--sl-color-accent-low')) >= 4.5,
    'light accent on accent-low must be >= 4.5:1',
  );
  assert.ok(
    contrastRatio(light.get('--sl-color-black'), light.get('--sl-color-accent')) >= 4.5,
    'light black on accent must be >= 4.5:1',
  );
});

test('starlight-custom.css includes control borders, code wrapping, responsive th, and reduced motion', () => {
  const css = stripCssComments(readSiteFile('src', 'styles', 'starlight-custom.css'));
  assert.match(css, /site-search\s+button\[data-open-modal\]/);
  assert.match(css, /\.expressive-code\s+\.copy\s+button/);
  assert.match(css, /border:\s*1px\s+solid\s+var\(--sc-control-border\)/);
  assert.match(css, /\.expressive-code\s+pre/);
  assert.match(css, /\.sl-markdown-content\s+pre/);
  assert.match(css, /white-space:\s*pre-wrap/);
  assert.match(css, /overflow-wrap:\s*anywhere/);
  assert.match(css, /\.sl-markdown-content\s+th/);
  assert.match(css, /@media\s*\(\s*prefers-reduced-motion:\s*reduce\s*\)/);
});

test('global.css preserves theme imports and adds wrapping, focus-visible, th, and reduced motion', () => {
  const css = stripCssComments(readSiteFile('src', 'styles', 'global.css'));
  assert.match(css, /@import\s+["']tailwindcss["']/);
  assert.ok(
    css.includes('@mcptoolshop/site-theme/styles/theme.css'),
    'global.css must import @mcptoolshop/site-theme/styles/theme.css',
  );
  assert.match(css, /\[data-copy-card\]\s+p/);
  assert.match(css, /white-space:\s*pre-wrap/);
  assert.match(css, /overflow-wrap:\s*anywhere/);
  assert.match(css, /overflow-x:\s*visible/);
  assert.match(css, /a:focus-visible/);
  assert.match(css, /button:focus-visible/);
  assert.match(css, /summary:focus-visible/);
  assert.match(css, /\[tabindex=["']0["']\]:focus-visible/);
  assert.match(css, /outline:\s*2px\s+solid\s+var\(--color-accent\)/);
  assert.match(css, /outline-offset:\s*2px/);
  assert.match(css, /table\s+th/);
  assert.match(css, /@media\s*\(\s*prefers-reduced-motion:\s*reduce\s*\)/);
});

test('Search.astro wraps default Starlight Search, syncs aria-label, and announces live result counts', () => {
  const searchAstro = readSiteFile('src', 'components', 'Search.astro');
  assert.match(searchAstro, /@astrojs\/starlight\/components\/Search\.astro/);
  assert.match(searchAstro, /site-search\s+button\[data-open-modal\]/);
  assert.match(searchAstro, /setAttribute\(\s*['"]aria-label['"]/);
  assert.match(searchAstro, /\.pagefind-ui__message/);
  assert.match(searchAstro, /setAttribute\(\s*['"]role['"],\s*['"]status['"]\)/);
  assert.match(searchAstro, /setAttribute\(\s*['"]aria-live['"],\s*['"]polite['"]\)/);
  assert.match(searchAstro, /MutationObserver/);
  assert.match(searchAstro, /data-search-live/);
  assert.match(searchAstro, /astro:after-swap/);

  const astroConfig = readSiteFile('astro.config.mjs');
  assert.match(astroConfig, /components\s*:\s*\{[^}]*Search\s*:\s*['"]\.\/src\/components\/Search\.astro['"]/s);
});

test('Starlight markdown tables are wrapped in keyboard-focusable horizontal scroll regions', () => {
  const astroConfig = readSiteFile('astro.config.mjs');
  assert.match(astroConfig, /accessibleTablesIntegration/);
  assert.match(astroConfig, /sl-table-scroll/);
  assert.match(astroConfig, /tabindex="0"/);
  assert.match(astroConfig, /role="region"/);

  const css = stripCssComments(readSiteFile('src', 'styles', 'starlight-custom.css'));
  assert.match(css, /\.sl-markdown-content\s+\.sl-table-scroll/);
  assert.match(css, /overflow-x:\s*auto/);
  assert.match(css, /\.sl-markdown-content\s+\.sl-table-scroll:focus-visible/);
});

test('site package.json pins @mcptoolshop/site-theme ^2.4.1 and security overrides', () => {
  const pkg = JSON.parse(readSiteFile('package.json'));
  assert.equal(pkg.dependencies?.['@mcptoolshop/site-theme'], '^2.4.1');
  assert.equal(pkg.overrides?.['postcss-selector-parser'], '^7.2.1');
  assert.equal(pkg.overrides?.['css-what'], '^8.1.0');
  assert.equal(pkg.overrides?.domutils, '^4.1.2');
});
