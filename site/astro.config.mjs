// @ts-check
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'astro/config';
import starlight from '@astrojs/starlight';
import tailwindcss from '@tailwindcss/vite';

function stripHtmlTags(input) {
  let out = '';
  let inTag = false;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (ch === '<') { inTag = true; continue; }
    if (ch === '>') { inTag = false; continue; }
    if (!inTag) out += ch;
  }
  return out.replace(/\s+/g, ' ').trim();
}

function escapeAttr(input) {
  return input
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

/** Wrap Starlight markdown tables in a keyboard-focusable horizontal scroll region (WCAG 2.2 SC 2.1.1). */
function accessibleTablesIntegration() {
  return {
    name: 'accessible-tables',
    hooks: {
      'astro:build:done': async ({ dir }) => {
        const root = fileURLToPath(dir);
        const walk = async (folder) => {
          const entries = await readdir(folder, { withFileTypes: true });
          for (const entry of entries) {
            const full = join(folder, entry.name);
            if (entry.isDirectory()) {
              await walk(full);
              continue;
            }
            if (!entry.name.endsWith('.html')) continue;
            const html = await readFile(full, 'utf8');
            if (!html.includes('sl-markdown-content') || !html.includes('<table')) continue;
            let idx = 0;
            const updated = html.replace(
              /(<div\b[^>]*class="[^"]*sl-table-scroll[^"]*"[^>]*>\s*)?<table\b[^>]*>[\s\S]*?<\/table>/gi,
              (match, existingWrap) => {
                if (existingWrap) return match;
                idx += 1;
                const thMatch = match.match(/<th\b[^>]*>([\s\S]*?)<\/th>/i);
                const thText = thMatch ? stripHtmlTags(thMatch[1]) : '';
                const label = escapeAttr(thText ? `${thText} table` : `Data table ${idx}`);
                return `<div class="sl-table-scroll" tabindex="0" role="region" aria-label="${label}">${match}</div>`;
              },
            );
            if (updated !== html) {
              await writeFile(full, updated, 'utf8');
            }
          }
        };
        await walk(root);
      },
    },
  };
}

// https://astro.build/config
export default defineConfig({
  site: 'https://mcp-tool-shop-org.github.io',
  base: '/housekeeping',
  integrations: [
    accessibleTablesIntegration(),
    starlight({
      title: 'housekeeping',
      description:
        'How to run, query and extend housekeeping: an operational-health warehouse for a GitHub organization.',
      // Starlight links the header title to the base path, which is the landing page.
      logo: {
        src: './src/assets/logo.png',
        alt: 'housekeeping',
        replacesTitle: false,
      },
      disable404Route: true,
      social: [
        { icon: 'github', label: 'GitHub', href: 'https://github.com/mcp-tool-shop-org/housekeeping' },
      ],
      sidebar: [
        {
          label: 'Handbook',
          items: [{ autogenerate: { directory: 'handbook' } }],
        },
      ],
      components: {
        Search: './src/components/Search.astro',
      },
      customCss: ['./src/styles/starlight-custom.css'],
    }),
  ],
  vite: {
    plugins: [tailwindcss()],
  },
});
