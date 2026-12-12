// Tailwind v3 build for the views that were written against the v3 Play CDN
// (api-keys, crm-admin, embed-live, git-history). Same sources as the v4 build;
// stock v3 defaults, matching the Play CDN those pages used.
// Daybook redesign: every palette colour is replaced by the grey with the same
// relative luminance, so the v3 pages are monochrome like the v4 ones.
const stock = require('tailwindcss3/colors');
const toLin = c => { c /= 255; return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4); };
const toSrgb = y => Math.round(255 * (y <= 0.0031308 ? 12.92 * y : 1.055 * Math.pow(y, 1 / 2.4) - 0.055));
const greyOf = hex => {
    const n = parseInt(hex.slice(1), 16);
    const y = toSrgb(0.2126 * toLin(n >> 16) + 0.7152 * toLin((n >> 8) & 255) + 0.0722 * toLin(n & 255));
    return '#' + y.toString(16).padStart(2, '0').repeat(3);
};
const deprecated = new Set(['lightBlue', 'warmGray', 'trueGray', 'coolGray', 'blueGray']);
const colors = {};
for (const name of Object.keys(stock)) {
    if (deprecated.has(name)) continue;
    const value = stock[name];
    colors[name] = typeof value === 'string' || !value
        ? value
        : Object.fromEntries(Object.entries(value).map(([k, v]) => [k, greyOf(v)]));
}

module.exports = {
    theme: {
        colors,
        fontFamily: {
            sans: ['"Readex Pro"', 'system-ui', 'sans-serif'],
            mono: ['"Readex Pro"', 'system-ui', 'sans-serif']
        }
    },
    content: [
        './views/**/*.ejs',
        './public/js/**/*.js',
        './lib/**/*.js',
        './routes/**/*.js',
        './server.js',
        '!./public/js/*.min.js',
        '!./public/js/xterm*.js',
        '!./public/js/moment-ar.js'
    ]
};
