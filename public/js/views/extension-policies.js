(function () {
    'use strict';
    const T = window.EP_I18N || {};
    const FIELDS = ['auto_answer', 'dnd', 'disable_outbound_ringing_cancel', 'show_dongle_number', 'show_recordings'];
    const $ = (id) => document.getElementById(id);

    let rows = [];               // { extension, name, sms_dongles, saved:{...}, current:{...} }
    const selected = new Set();

    function normalize(p) {
        return {
            auto_answer: ['user_choice', 'force_on', 'force_off'].includes(p.auto_answer) ? p.auto_answer : 'user_choice',
            dnd: ['user_choice', 'force_on', 'force_off'].includes(p.dnd) ? p.dnd : 'user_choice',
            disable_outbound_ringing_cancel: Number(p.disable_outbound_ringing_cancel) ? 1 : 0,
            show_dongle_number: Number(p.show_dongle_number) ? 1 : 0,
            show_recordings: Number(p.show_recordings) ? 1 : 0
        };
    }
    const isDirty = (r) => FIELDS.some((f) => String(r.saved[f]) !== String(r.current[f]));
    const isLocked = (r) => r.current.auto_answer !== 'user_choice' || r.current.dnd !== 'user_choice' || r.current.disable_outbound_ringing_cancel === 1;

    function esc(s) {
        return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    }
    function opts(list, value) {
        return list.map(([v, label]) => `<option value="${v}"${String(v) === String(value) ? ' selected' : ''}>${esc(label)}</option>`).join('');
    }
    const LOCK_OPTS = () => [['user_choice', T.userChoice], ['force_on', T.forceOn], ['force_off', T.forceOff]];

    function rowHtml(r) {
        const c = r.current;
        const lockCls = (v) => (v !== 'user_choice' ? ' is-locked' : '');
        return `
            <td><input type="checkbox" class="ep-check" ${selected.has(r.extension) ? 'checked' : ''} aria-label="${esc(r.extension)}"></td>
            <td class="ep-ext">${esc(r.extension)}</td>
            <td class="ep-name" title="${esc(r.name || '')}">${esc(r.name || '')}</td>
            <td><select class="ep-input no-enhance${lockCls(c.auto_answer)}" data-field="auto_answer">${opts(LOCK_OPTS(), c.auto_answer)}</select></td>
            <td><select class="ep-input no-enhance${lockCls(c.dnd)}" data-field="dnd">${opts(LOCK_OPTS(), c.dnd)}</select></td>
            <td><select class="ep-input no-enhance${c.disable_outbound_ringing_cancel ? ' is-locked' : ''}" data-field="disable_outbound_ringing_cancel">${opts([[0, T.allowCancel], [1, T.blockCancel]], c.disable_outbound_ringing_cancel)}</select></td>
            <td><select class="ep-input no-enhance" data-field="show_dongle_number">${opts([[0, T.hide], [1, T.show]], c.show_dongle_number)}</select></td>
            <td><select class="ep-input no-enhance" data-field="show_recordings">${opts([[0, T.hide], [1, T.show]], c.show_recordings)}</select></td>
            <td><button type="button" class="ep-btn ep-btn-ghost ep-row-save">${esc(T.save)}</button></td>`;
    }

    function visibleRows() {
        const q = ($('epSearch').value || '').trim().toLowerCase();
        const filter = $('epFilter').value;
        return rows.filter((r) => {
            if (q && !String(r.extension).toLowerCase().includes(q) && !String(r.name || '').toLowerCase().includes(q)) return false;
            if (filter === 'locked' && !isLocked(r)) return false;
            if (filter === 'changed' && !isDirty(r)) return false;
            return true;
        });
    }

    function render() {
        const body = $('epBody');
        const list = visibleRows();
        if (!rows.length) { body.innerHTML = `<tr><td colspan="9" class="ep-empty">${esc(T.empty)}</td></tr>`; }
        else if (!list.length) { body.innerHTML = `<tr><td colspan="9" class="ep-empty">${esc(T.noMatch)}</td></tr>`; }
        else {
            body.innerHTML = '';
            const frag = document.createDocumentFragment();
            list.forEach((r) => {
                const tr = document.createElement('tr');
                tr.dataset.ext = r.extension;
                if (isDirty(r)) tr.classList.add('is-dirty');
                tr.innerHTML = rowHtml(r);
                frag.appendChild(tr);
            });
            body.appendChild(frag);
        }
        $('epCount').textContent = rows.length ? `${rows.length} ${T.count}` : '';
        const allChecked = list.length > 0 && list.every((r) => selected.has(r.extension));
        $('epCheckAll').checked = allChecked;
        updateBulkTarget();
        updateSaveBar();
    }

    function updateBulkTarget() {
        $('epBulkTarget').textContent = selected.size ? `${selected.size} ${T.bulkSelected}` : (T.filterAll || '').toLowerCase();
    }
    function updateSaveBar() {
        const n = rows.filter(isDirty).length;
        $('epDirtyCount').textContent = n;
        $('epSaveBar').hidden = n === 0;
    }
    let toastTimer = null;
    function toast(msg) {
        const el = $('epToast');
        el.textContent = msg; el.hidden = false;
        clearTimeout(toastTimer);
        toastTimer = setTimeout(() => { el.hidden = true; }, 2600);
    }

    async function load() {
        try {
            const res = await fetch('/api/extension-policies', { headers: { Accept: 'application/json' } });
            const data = await res.json();
            if (!data.success) throw new Error(data.error || 'load failed');
            rows = (data.policies || []).map((p) => {
                const n = normalize(p);
                return { extension: String(p.extension), name: p.name || '', sms_dongles: Array.isArray(p.sms_dongles) ? p.sms_dongles : null, saved: { ...n }, current: { ...n } };
            });
            render();
        } catch (e) {
            $('epBody').innerHTML = `<tr><td colspan="9" class="ep-empty">${esc(T.loadFail)}</td></tr>`;
        }
    }

    async function saveRow(r) {
        const res = await fetch(`/api/extension-policies/${encodeURIComponent(r.extension)}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            // Send sms_dongles back unchanged so saving here never resets the
            // SMS visibility managed on the GSM Dongles page.
            body: JSON.stringify({ ...r.current, sms_dongles: r.sms_dongles })
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data.success) throw new Error(data.error || T.saveFail);
        r.saved = { ...r.current };
    }

    async function saveMany(list, btn) {
        if (!list.length) return;
        if (btn) btn.disabled = true;
        $('epSaveStatus').textContent = '';
        let failed = 0;
        for (const r of list) {
            try { await saveRow(r); } catch (e) { failed++; $('epSaveStatus').textContent = `${T.saveFail}: ${r.extension} (${e.message})`; }
        }
        if (btn) btn.disabled = false;
        render();
        if (!failed) toast(`${T.saved} · ${list.length}`);
    }

    async function applyBulk() {
        const payload = {};
        const a = $('bulkAuto').value, d = $('bulkDnd').value, c = $('bulkCancel').value, g = $('bulkDongle').value, rc = $('bulkRec').value;
        if (a) payload.auto_answer = a;
        if (d) payload.dnd = d;
        if (c !== '') payload.disable_outbound_ringing_cancel = Number(c);
        if (g !== '') payload.show_dongle_number = Number(g);
        if (rc !== '') payload.show_recordings = Number(rc);
        if (!Object.keys(payload).length) return;
        const targets = selected.size ? Array.from(selected) : null;
        if (!targets && !window.confirm(T.confirmBulkAll)) return;
        if (targets) payload.extensions = targets;
        const btn = $('bulkApply');
        btn.disabled = true;
        try {
            const res = await fetch('/api/extension-policies-bulk', {
                method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload)
            });
            const data = await res.json().catch(() => ({}));
            if (!res.ok || !data.success) throw new Error(data.error || T.saveFail);
            ['bulkAuto', 'bulkDnd', 'bulkCancel', 'bulkDongle', 'bulkRec'].forEach((id) => { $(id).value = ''; });
            toast(`${T.saved} · ${data.count}`);
            // Keep local unsaved edits on rows the bulk action did not touch.
            const pending = new Map(rows.filter(isDirty).map((r) => [r.extension, r.current]));
            await load();
            rows.forEach((r) => {
                if (pending.has(r.extension) && !(targets ? targets.includes(r.extension) : true)) r.current = { ...pending.get(r.extension) };
            });
            render();
        } catch (e) {
            toast(`${T.saveFail}: ${e.message}`);
        } finally {
            btn.disabled = false;
        }
    }

    const byExt = (ext) => rows.find((r) => r.extension === ext);

    document.addEventListener('DOMContentLoaded', () => {
        const body = $('epBody');
        body.addEventListener('change', (ev) => {
            const tr = ev.target.closest('tr[data-ext]');
            if (!tr) return;
            const r = byExt(tr.dataset.ext);
            if (!r) return;
            if (ev.target.classList.contains('ep-check')) {
                if (ev.target.checked) selected.add(r.extension); else selected.delete(r.extension);
                updateBulkTarget();
                return;
            }
            const field = ev.target.dataset.field;
            if (!field) return;
            r.current[field] = field === 'auto_answer' || field === 'dnd' ? ev.target.value : Number(ev.target.value);
            const locked = field === 'auto_answer' || field === 'dnd' ? r.current[field] !== 'user_choice' : (field === 'disable_outbound_ringing_cancel' && r.current[field] === 1);
            ev.target.classList.toggle('is-locked', locked);
            tr.classList.toggle('is-dirty', isDirty(r));
            updateSaveBar();
        });
        body.addEventListener('click', (ev) => {
            const btn = ev.target.closest('.ep-row-save');
            if (!btn) return;
            const r = byExt(btn.closest('tr').dataset.ext);
            if (r) saveMany([r], btn);
        });
        $('epCheckAll').addEventListener('change', (ev) => {
            visibleRows().forEach((r) => { if (ev.target.checked) selected.add(r.extension); else selected.delete(r.extension); });
            render();
        });
        let searchTimer = null;
        $('epSearch').addEventListener('input', () => { clearTimeout(searchTimer); searchTimer = setTimeout(render, 120); });
        $('epFilter').addEventListener('change', render);
        $('bulkApply').addEventListener('click', applyBulk);
        $('epSaveAll').addEventListener('click', (ev) => saveMany(rows.filter(isDirty), ev.currentTarget));
        $('epDiscard').addEventListener('click', () => { rows.forEach((r) => { r.current = { ...r.saved }; }); $('epSaveStatus').textContent = ''; render(); });
        window.addEventListener('beforeunload', (ev) => {
            if (rows.some(isDirty)) { ev.preventDefault(); ev.returnValue = T.leave; return T.leave; }
        });
        load();
    });
})();
