// Tailwind v3 build for the views that were written against the v3 Play CDN
// (api-keys, crm-admin, embed-live, git-history). Same sources as the v4 build;
// stock v3 defaults, matching the Play CDN those pages used.
module.exports = {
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
