'use strict';

// Daybook design language: monochrome, Readex Pro, top-bar shell.
// These checks keep colour from creeping back in and keep the shell wired up.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const read = rel => fs.readFileSync(path.join(root, rel), 'utf8');

// Every colour literal in a stylesheet must be a grey (R = G = B, within rounding).
function chromaticColours(css) {
    const found = [];
    const grey = (r, g, b) => Math.max(r, g, b) - Math.min(r, g, b) <= 3;
    for (const m of css.matchAll(/#([0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{3,4})(?![0-9a-zA-Z_-])/g)) {
        let h = m[1];
        if (h.length <= 4) h = h.split('').map(c => c + c).join('');
        const [r, g, b] = [0, 2, 4].map(i => parseInt(h.slice(i, i + 2), 16));
        if (!grey(r, g, b)) found.push(m[0]);
    }
    for (const m of css.matchAll(/rgba?\(\s*(\d+)\s*[, ]\s*(\d+)\s*[, ]\s*(\d+)/g)) {
        if (!grey(+m[1], +m[2], +m[3])) found.push(m[0]);
    }
    return found;
}

test('the sidebar loads the Daybook stylesheet, fonts and top-bar script', () => {
    const sidebar = read('views/sidebar.ejs');
    assert.match(sidebar, /<link rel="stylesheet" href="\/css\/daybook\.css\?v=/);
    assert.match(sidebar, /<link rel="stylesheet" href="\/css\/fonts\.css\?v=/);
    assert.match(sidebar, /<script src="\/js\/views\/daybook-shell\.js\?v=[^"]*" defer><\/script>/);
    // Loaded before the shell markup so the first paint already has Daybook tokens.
    assert.ok(sidebar.indexOf('/css/daybook.css') < sidebar.indexOf('id="appSidebar"'));
});

test('page stylesheets and the Daybook layer contain no colour', () => {
    const dir = path.join(root, 'public', 'css', 'views');
    const files = fs.readdirSync(dir).filter(f => f.endsWith('.css')).map(f => path.join('public/css/views', f));
    files.push('public/css/daybook.css', 'public/css/softphone.css');
    for (const file of files) {
        assert.deepStrictEqual(chromaticColours(read(file)), [], `${file} must be monochrome`);
    }
});

test('Tailwind palettes are remapped to greys of the same lightness', () => {
    const v4 = read('public/css/tailwind.css');
    const palette = [...v4.matchAll(/--color-[a-z]+-\d+:oklch\(([^)]*)\)/g)].map(m => m[1]);
    assert.ok(palette.length > 50, 'the built CSS defines the palette');
    for (const value of palette) {
        assert.match(value, /^[\d.]+%? 0 0$/, `palette colour oklch(${value}) must have zero chroma`);
    }
    assert.deepStrictEqual(chromaticColours(read('public/css/tailwind3.css')), [], 'Tailwind v3 build must be monochrome');
});

test('status palette and dongle group defaults are monochrome', () => {
    assert.deepStrictEqual(chromaticColours(read('lib/status-palette.js')), []);
    assert.deepStrictEqual(chromaticColours(read('lib/dongle-groups.js')), []);
});

test('Readex Pro is self-hosted for Latin and Arabic', () => {
    const fonts = read('public/css/fonts.css');
    for (const subset of ['arabic', 'latin', 'latin-ext']) {
        const file = `/fonts/readex-pro-${subset}.woff2`;
        assert.ok(fonts.includes(file), `fonts.css declares ${file}`);
        assert.ok(fs.statSync(path.join(root, 'public', file)).size > 10000, `${file} exists`);
    }
    assert.match(fonts, /font-family: 'Readex Pro';/);
});

test('paper (light) is the default theme', () => {
    const server = read('server.js');
    assert.match(server, /const currentTheme = req\.session\.theme \|\| 'light';/);
    assert.match(read('views/sidebar.ejs'), /serverTheme \|\| localStorage\.getItem\('theme'\) \|\| 'light'/);
});

test('the top-bar script keeps the current page visible and closes its menu on Escape', () => {
    const js = read('public/js/views/daybook-shell.js');
    assert.match(js, /Never hide the current page/);
    assert.match(js, /e\.key === 'Escape'/);
    assert.match(js, /matchMedia\('\(min-width: 768px\)'\)/);
});
