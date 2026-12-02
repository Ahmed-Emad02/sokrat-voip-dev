(function () {
    'use strict';
    const T = window.EP_I18N || {};
    const FIELDS = ['auto_answer', 'dnd', 'disable_outbound_ringing_cancel', 'show_dongle_number', 'show_recordings'];
    const $ = (id) => document.getElementById(id);

    // SMS dongle access is root-only; other admins save it back unchanged.
    const CAN_SMS = Boolean(window.EP_CAN_SMS);
    const COLS = CAN_SMS ? 10 : 9;

    let rows = [];               // { extension, name, saved:{...}, current:{...} }; sms is null (all) or a list
    let dongles = [];            // dongle names from the API, lower-case ids
    const selected = new Set();

    const smsKey = (v) => (v === null || v === undefined ? '*' : JSON.stringify([...v].sort()));
    const copyState = (st) => ({ ...st, sms: st.sms === null ? null : [...st.sms] });

    function normalize(p) {
        return {
            auto_answer: ['user_choice', 'force_on', 'force_off'].includes(p.auto_answer) ? p.auto_answer : 'user_choice',
            dnd: ['user_choice', 'force_on', 'force_off'].includes(p.dnd) ? p.dnd : 'user_choice',
            disable_outbound_ringing_cancel: Number(p.disable_outbound_ringing_cancel) ? 1 : 0,
            show_dongle_number: Number(p.show_dongle_number) ? 1 : 0,
            show_recordings: Number(p.show_recordings) ? 1 : 0
        };
    }
    const isDirty = (r) => FIELDS.some((f) => String(r.saved[f]) !== String(r.current[f]))
        || (CAN_SMS && smsKey(r.saved.sms) !== smsKey(r.current.sms));
    const isLocked = (r) => r.current.auto_answer !== 'user_choice' || r.current.dnd !== 'user_choice' || r.current.disable_outbound_ringing_cancel === 1;

    function esc(s) {
        return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    }
    function opts(list, value) {
        return list.map(([v, label]) => `<option value="${v}"${String(v) === String(value) ? ' selected' : ''}>${esc(label)}</option>`).join('');
    }
    const LOCK_OPTS = () => [['user_choice', T.userChoice], ['force_on', T.forceOn], ['force_off', T.forceOff]];

    function smsSummary(sms) {
        if (sms === null) return T.smsAll;
        if (!sms.length) return T.smsNone;
        return sms.join(', ');
    }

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
            ${CAN_SMS ? `<td><button type="button" class="ep-input ep-sms-btn${c.sms !== null ? ' is-limited' : ''}" aria-haspopup="dialog" title="${esc(smsSummary(c.sms))}"><span>${esc(smsSummary(c.sms))}</span><svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" aria-hidden="true"><path d="M6 9l6 6 6-6"/></svg></button></td>` : ''}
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
        closeSmsPop();
        const body = $('epBody');
        const list = visibleRows();
        if (!rows.length) { body.innerHTML = `<tr><td colspan="${COLS}" class="ep-empty">${esc(T.empty)}</td></tr>`; }
        else if (!list.length) { body.innerHTML = `<tr><td colspan="${COLS}" class="ep-empty">${esc(T.noMatch)}</td></tr>`; }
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
            dongles = (data.dongles || []).map((d) => String(d.dongle_name || '').toLowerCase()).filter(Boolean);
            rows = (data.policies || []).map((p) => {
                const n = { ...normalize(p), sms: Array.isArray(p.sms_dongles) ? p.sms_dongles.map((d) => String(d).toLowerCase()) : null };
                return { extension: String(p.extension), name: p.name || '', saved: copyState(n), current: copyState(n) };
            });
            render();
        } catch (e) {
            $('epBody').innerHTML = `<tr><td colspan="${COLS}" class="ep-empty">${esc(T.loadFail)}</td></tr>`;
        }
    }

    async function saveRow(r) {
        const res = await fetch(`/api/extension-policies/${encodeURIComponent(r.extension)}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            // Admins who cannot edit SMS access send the saved value back, so
            // saving here never resets it.
            body: JSON.stringify({ ...r.current, sms: undefined, sms_dongles: CAN_SMS ? r.current.sms : r.saved.sms })
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data.success) throw new Error(data.error || T.saveFail);
        r.saved = copyState(r.current);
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
                if (pending.has(r.extension) && !(targets ? targets.includes(r.extension) : true)) r.current = copyState(pending.get(r.extension));
            });
            render();
        } catch (e) {
            toast(`${T.saveFail}: ${e.message}`);
        } finally {
            btn.disabled = false;
        }
    }

    const byExt = (ext) => rows.find((r) => r.extension === ext);

    // ── SMS dongle picker ─────────────────────────────────────────────
    // "All" (null) follows every dongle, including ones added later; an
    // empty selection means no SMS at all.
    let smsPopExt = null;

    function closeSmsPop() {
        const pop = $('epSmsPop');
        if (pop) pop.hidden = true;
        smsPopExt = null;
    }

    function refreshSmsRow(r) {
        const tr = document.querySelector(`tr[data-ext="${CSS.escape(r.extension)}"]`);
        if (!tr) return;
        const btn = tr.querySelector('.ep-sms-btn');
        if (btn) {
            btn.querySelector('span').textContent = smsSummary(r.current.sms);
            btn.title = smsSummary(r.current.sms);
            btn.classList.toggle('is-limited', r.current.sms !== null);
        }
        tr.classList.toggle('is-dirty', isDirty(r));
        updateSaveBar();
    }

    function renderSmsPop(r) {
        const pop = $('epSmsPop');
        const sms = r.current.sms;
        if (!dongles.length) {
            pop.innerHTML = `<p class="ep-sms-hint">${esc(T.smsNoDongles)}</p>`;
            return;
        }
        pop.innerHTML = `
            <div class="ep-sms-title">${esc(r.extension)}${r.name ? ' · ' + esc(r.name) : ''}</div>
            <p class="ep-sms-hint">${esc(T.smsHint)}</p>
            <label class="ep-sms-opt ep-sms-all"><input type="checkbox" data-sms-all ${sms === null ? 'checked' : ''}><span>${esc(T.smsAll)}</span></label>
            <div class="ep-sms-list">${dongles.map((d) => `
                <label class="ep-sms-opt"><input type="checkbox" data-sms="${esc(d)}" ${sms === null || sms.includes(d) ? 'checked' : ''} ${sms === null ? 'disabled' : ''}><span>${esc(d)}</span></label>`).join('')}
            </div>`;
    }

    function openSmsPop(btn, r) {
        const pop = $('epSmsPop');
        if (smsPopExt === r.extension && !pop.hidden) { closeSmsPop(); return; }
        smsPopExt = r.extension;
        renderSmsPop(r);
        pop.hidden = false;
        const rect = btn.getBoundingClientRect();
        const width = Math.max(rect.width, 220);
        const rtl = document.documentElement.dir === 'rtl';
        let left = rtl ? rect.right - width : rect.left;
        left = Math.min(Math.max(8, left), window.innerWidth - width - 8);
        let top = rect.bottom + 6;
        const height = pop.offsetHeight;
        if (top + height > window.innerHeight - 8) top = Math.max(8, rect.top - height - 6);
        pop.style.width = width + 'px';
        pop.style.left = left + 'px';
        pop.style.top = top + 'px';
        const first = pop.querySelector('input');
        if (first) first.focus();
    }

    function onSmsPopChange(ev) {
        const r = smsPopExt && byExt(smsPopExt);
        if (!r) return;
        const pop = $('epSmsPop');
        if (ev.target.matches('[data-sms-all]')) {
            r.current.sms = ev.target.checked ? null : [...dongles];
        } else if (ev.target.matches('[data-sms]')) {
            r.current.sms = Array.from(pop.querySelectorAll('[data-sms]:checked')).map((el) => el.dataset.sms);
        }
        renderSmsPop(r);
        const again = pop.querySelector(ev.target.matches('[data-sms-all]') ? '[data-sms-all]' : `[data-sms="${CSS.escape(ev.target.dataset.sms || '')}"]`);
        if (again) again.focus();
        refreshSmsRow(r);
    }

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
            const smsBtn = ev.target.closest('.ep-sms-btn');
            if (smsBtn) {
                const r = byExt(smsBtn.closest('tr').dataset.ext);
                if (r) openSmsPop(smsBtn, r);
                return;
            }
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
        if (CAN_SMS) {
            $('epSmsPop').addEventListener('change', onSmsPopChange);
            document.addEventListener('mousedown', (ev) => {
                if (smsPopExt && !ev.target.closest('#epSmsPop') && !ev.target.closest('.ep-sms-btn')) closeSmsPop();
            });
            document.addEventListener('keydown', (ev) => {
                if (ev.key !== 'Escape' || !smsPopExt) return;
                const ext = smsPopExt;
                closeSmsPop();
                const btn = document.querySelector(`tr[data-ext="${CSS.escape(ext)}"] .ep-sms-btn`);
                if (btn) btn.focus();
            });
            $('epSmsPop').closest('main').addEventListener('scroll', closeSmsPop, { passive: true });
            window.addEventListener('resize', closeSmsPop);
        }
        $('epSaveAll').addEventListener('click', (ev) => saveMany(rows.filter(isDirty), ev.currentTarget));
        $('epDiscard').addEventListener('click', () => { closeSmsPop(); rows.forEach((r) => { r.current = copyState(r.saved); }); $('epSaveStatus').textContent = ''; render(); });
        window.addEventListener('beforeunload', (ev) => {
            if (rows.some(isDirty)) { ev.preventDefault(); ev.returnValue = T.leave; return T.leave; }
        });
        load();
    });
})();
