'use strict';

// Views reference their static CSS/JS through /css/views/*.css and
// /js/views/*.js (served cacheable instead of inline). Tests that assert on a
// page's styles or scripts read the view with those assets put back inline, at
// the exact position the page loads them, so the assertions see the same page
// a browser does.

const fs = require('fs');
const path = require('path');
const ejs = require('ejs');

const PUBLIC_DIR = path.join(__dirname, '..', '..', 'public');
const STYLE_LINK_RE = /<link rel="stylesheet" href="\/css\/views\/([\w.-]+\.css)\?v=[^"]*">/g;
const SCRIPT_SRC_RE = /<script src="\/js\/views\/([\w.-]+\.js)\?v=[^"]*"><\/script>/g;

function inlineViewAssets(html) {
    if (typeof html !== 'string') return html;
    return html
        .replace(STYLE_LINK_RE, (_, file) => `<style>\n${fs.readFileSync(path.join(PUBLIC_DIR, 'css', 'views', file), 'utf8')}</style>`)
        .replace(SCRIPT_SRC_RE, (_, file) => `<script>\n${fs.readFileSync(path.join(PUBLIC_DIR, 'js', 'views', file), 'utf8')}</script>`);
}

const viewFs = Object.assign(Object.create(fs), {
    readFileSync(file, ...rest) {
        const out = fs.readFileSync(file, ...rest);
        return String(file).endsWith('.ejs') ? inlineViewAssets(out) : out;
    }
});

const viewEjs = Object.assign(Object.create(ejs), {
    renderFile(file, data, opts, cb) {
        const callback = [data, opts, cb].find(arg => typeof arg === 'function');
        if (callback) {
            const args = [file, data, opts, cb].filter(arg => arg !== callback && arg !== undefined);
            return ejs.renderFile(...args, (err, html) => callback(err, err ? html : inlineViewAssets(html)));
        }
        return ejs.renderFile(file, data, opts).then(inlineViewAssets);
    }
});

module.exports = { fs: viewFs, ejs: viewEjs, inlineViewAssets };
