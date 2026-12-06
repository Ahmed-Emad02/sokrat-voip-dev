/*
 * Live Panel agent-status automation rules.
 *
 * The modal keeps a list of call-end rules. A rule says: when <trigger> ends
 * for <extension|group>, switch the agent(s) to <status> for <duration>
 * seconds. Adding a rule enables it; deleting the row disables it. The server
 * upserts on (scope_type, scope_value, trigger_key), so multiple independent
 * rules are supported without an edit mode.
 *
 * Status choices come from GET /api/employee/statuses, including the static
 * built-in statuses. Group-scoped status definitions are filtered by the
 * selected target so the UI never offers a status the server will reject.
 * Remote federation extensions never enter the target list.
 */
(function (global) {
    'use strict';

    var DEFAULT_ENDPOINT = '/api/employee/status-automation';
    var DEFAULT_STATUSES_ENDPOINT = '/api/employee/statuses';
    var DEFAULT_GROUPS_ENDPOINT = '/api/employee/groups';

    var TRIGGER_KEYS = ['call_end', 'inbound_end', 'outbound_end', 'internal_end', 'queue_end'];

    var DEFAULT_LABELS = {
        title: 'Agent status automation',
        help: "Change an agent's status automatically when a call ends. Add a rule to enable it; delete the rule to disable it.",
        scope: 'Applies to',
        scopeExtension: 'Extension',
        scopeGroup: 'Group',
        target: 'Target extension / group',
        status: 'Status after the call',
        trigger: 'When',
        duration: 'Duration (seconds)',
        durationHint: '1 to 3600 seconds',
        add: 'Save rule',
        rules: 'Automation rules',
        empty: 'No automation rules yet.',
        delete: 'Delete rule',
        saved: 'Automation rule saved.',
        deleted: 'Automation rule deleted.',
        loadError: 'Unable to load automation rules.',
        saveError: 'Unable to save the automation rule.',
        deleteError: 'Unable to delete the automation rule.',
        invalid: 'Choose a target, status and trigger, then set a duration from 1 to 3600 seconds.',
        confirmDelete: 'Delete this automation rule?',
        endsIn: 'Status automation ends in',
        allGroups: 'All groups',
        triggerCallEnd: 'Any answered call ends',
        triggerInboundEnd: 'Inbound call ends',
        triggerOutboundEnd: 'Outbound call ends',
        triggerInternalEnd: 'Internal call ends',
        triggerQueueEnd: 'Queue call ends',
        seconds: 'seconds',
        ruleCount: 'rules',
        saving: 'Saving...',
        deleting: 'Deleting...'
    };

    function textValue(value) {
        if (typeof value === 'string') return value.trim();
        if (typeof value === 'number' && Number.isFinite(value)) return String(value);
        return '';
    }

    function normalizeExtensions(list) {
        if (!Array.isArray(list)) return [];
        return list.filter(function (item) {
            return item && typeof item === 'object' && item.isRemote !== true && item.remote !== true;
        }).map(function (item) {
            return {
                extension: textValue(item.extension),
                name: textValue(item.name),
                group: textValue(item.group || item.emp_group)
            };
        }).filter(function (item) {
            return item.extension;
        });
    }

    function normalizeGroups(list) {
        if (!Array.isArray(list)) return [];
        return list.filter(function (item) {
            if (!item) return false;
            return typeof item === 'string' ? Boolean(item.trim()) : Boolean(textValue(item.name));
        }).map(function (item) {
            if (typeof item === 'string') {
                return { value: item.trim(), label: item.trim() };
            }
            return {
                value: textValue(item.name),
                label: textValue(item.name_ar || item.name_en || item.name),
                labelAr: textValue(item.name_ar),
                labelEn: textValue(item.name_en)
            };
        }).filter(function (item) {
            return item.value;
        });
    }

    function groupLabel(group, isRtl) {
        if (!group) return '';
        if (isRtl) return group.labelAr || group.label || group.value;
        return group.labelEn || group.label || group.value;
    }

    function normalizeStatuses(payload) {
        if (!payload || typeof payload !== 'object') return [];
        var list = [];
        var seen = Object.create(null);

        function push(raw) {
            if (!raw || typeof raw !== 'object') return;
            // The definitions CRUD endpoint also returns disabled rows. Only
            // statuses the server's listDefinitions would accept are useful.
            if (raw.is_active === false || raw.is_active === 0 || raw.is_active === '0') return;
            var key = textValue(raw.status_key || raw.key).toLowerCase();
            if (!/^[a-z0-9_-]{1,50}$/.test(key) || seen[key]) return;
            seen[key] = true;
            list.push({
                key: key,
                label_ar: textValue(raw.label_ar),
                label_en: textValue(raw.label_en),
                color: /^#[0-9a-f]{6}$/i.test(textValue(raw.color)) ? textValue(raw.color) : '',
                target_group: textValue(raw.target_group),
                builtin: raw.type === 'static' || raw.builtin === true
            });
        }

        if (Array.isArray(payload.static)) payload.static.forEach(push);
        if (Array.isArray(payload.statuses)) payload.statuses.forEach(push);
        return list;
    }

    function statusLabel(status, isRtl) {
        if (!status) return '';
        var ar = status.label_ar || status.label_en || status.key;
        var en = status.label_en || status.label_ar || status.key;
        return isRtl ? ar : en;
    }

    function filterStatusesForTarget(statuses, targetGroup) {
        var group = textValue(targetGroup).toLowerCase();
        return (Array.isArray(statuses) ? statuses : []).filter(function (status) {
            if (!status || !status.key) return false;
            var scope = textValue(status.target_group).toLowerCase();
            return !scope || scope === 'all' || (group && scope === group);
        });
    }

    function normalizeRule(raw) {
        if (!raw || typeof raw !== 'object') return null;
        var scopeType = raw.scope_type === 'group' ? 'group' : (raw.scope_type === 'extension' ? 'extension' : '');
        var scopeValue = textValue(raw.scope_value);
        var statusKey = textValue(raw.status_key).toLowerCase();
        var triggerKey = textValue(raw.trigger_key);
        var duration = Number(raw.duration_seconds);
        var id = Number(raw.id);
        if (!scopeType || !scopeValue || scopeValue.length > 100) return null;
        if (scopeType === 'extension' && !/^[0-9A-Za-z*#._-]{1,64}$/.test(scopeValue)) return null;
        if (!/^[a-z0-9_-]{1,50}$/.test(statusKey)) return null;
        if (TRIGGER_KEYS.indexOf(triggerKey) === -1) return null;
        if (!Number.isInteger(duration) || duration < 1 || duration > 3600) return null;
        return {
            id: Number.isSafeInteger(id) && id > 0 ? id : null,
            scope_type: scopeType,
            scope_value: scopeValue,
            status_key: statusKey,
            trigger_key: triggerKey,
            duration_seconds: duration
        };
    }

    function normalizeRules(payload) {
        if (!payload || !Array.isArray(payload.rules)) return [];
        return payload.rules.map(normalizeRule).filter(Boolean);
    }

    function formatDuration(value) {
        var total = Number(value);
        if (!Number.isFinite(total) || total < 0) total = 0;
        total = Math.floor(total);
        var hours = Math.floor(total / 3600);
        var minutes = Math.floor((total % 3600) / 60);
        var seconds = total % 60;
        function pad(number) { return number < 10 ? '0' + number : String(number); }
        return hours > 0
            ? hours + ':' + pad(minutes) + ':' + pad(seconds)
            : pad(minutes) + ':' + pad(seconds);
    }

    function triggerLabel(key, source) {
        var map = {
            call_end: source.triggerCallEnd,
            inbound_end: source.triggerInboundEnd,
            outbound_end: source.triggerOutboundEnd,
            internal_end: source.triggerInternalEnd,
            queue_end: source.triggerQueueEnd
        };
        return map[key] || key;
    }

    function validateRule(rule, triggers) {
        var allowedTriggers = Array.isArray(triggers) && triggers.length
            ? triggers.map(function (item) { return item.key; })
            : TRIGGER_KEYS;
        if (!rule || typeof rule !== 'object') return null;
        var normalized = normalizeRule({
            scope_type: rule.scope_type,
            scope_value: rule.scope_value,
            status_key: rule.status_key,
            trigger_key: rule.trigger_key,
            duration_seconds: Number(rule.duration_seconds)
        });
        if (!normalized || allowedTriggers.indexOf(normalized.trigger_key) === -1) return null;
        return {
            scope_type: normalized.scope_type,
            scope_value: normalized.scope_value,
            status_key: normalized.status_key,
            trigger_key: normalized.trigger_key,
            duration_seconds: normalized.duration_seconds
        };
    }

    function createController(rootEl, options) {
        if (!rootEl) throw new Error('Status automation section root is required');
        options = options || {};

        var doc = options.document || global.document || rootEl;
        var win = options.window || global;
        var fetchImpl = options.fetch || (win && typeof win.fetch === 'function' ? win.fetch.bind(win) : null);
        var labels = Object.assign({}, DEFAULT_LABELS, options.labels || {});
        var isRtl = Boolean(options.isRtl);
        var endpoint = options.endpoint || rootEl.getAttribute('data-endpoint') || DEFAULT_ENDPOINT;
        var statusesEndpoint = options.statusesEndpoint || rootEl.getAttribute('data-statuses-endpoint') || DEFAULT_STATUSES_ENDPOINT;
        var groupsEndpoint = options.groupsEndpoint || rootEl.getAttribute('data-groups-endpoint') || DEFAULT_GROUPS_ENDPOINT;
        var extensions = normalizeExtensions(options.extensions);
        var groups = normalizeGroups(options.groups);
        var triggers = (Array.isArray(options.triggers) && options.triggers.length ? options.triggers : TRIGGER_KEYS.map(function (key) {
            return { key: key, label: triggerLabel(key, labels) };
        })).filter(function (trigger) {
            return trigger && TRIGGER_KEYS.indexOf(trigger.key) !== -1;
        });

        var els = {
            form: byId('statusAutomationForm'),
            scopeType: byId('automationScopeType'),
            scopeValue: byId('automationScopeValue'),
            status: byId('automationStatus'),
            trigger: byId('automationTrigger'),
            duration: byId('automationDuration'),
            submit: byId('automationSubmitBtn'),
            list: byId('statusAutomationRulesList'),
            feedback: byId('statusAutomationFeedback'),
            count: byId('statusAutomationCount')
        };

        var state = {
            rules: [],
            statuses: [],
            loading: false,
            error: null
        };

        function byId(id) {
            if (rootEl && typeof rootEl.querySelector === 'function') {
                var found = rootEl.querySelector('#' + id);
                if (found) return found;
            }
            return doc && typeof doc.getElementById === 'function' ? doc.getElementById(id) : null;
        }

        function make(tag, className, text) {
            var node = doc.createElement(tag);
            if (className) node.className = className;
            if (text !== undefined) node.textContent = text;
            return node;
        }

        function append(target, nodes) {
            if (!target) return;
            if (typeof target.replaceChildren === 'function') {
                target.replaceChildren();
            } else {
                target.innerHTML = '';
            }
            nodes.forEach(function (node) {
                if (typeof target.appendChild === 'function') target.appendChild(node);
            });
        }

        function setOptions(select, options, preferred) {
            if (!select) return '';
            var chosen = preferred && options.some(function (item) { return item.value === preferred; })
                ? preferred
                : (options[0] ? options[0].value : '');
            var nodes = options.map(function (item) {
                var option = make('option', '', item.label);
                option.value = item.value;
                return option;
            });
            append(select, nodes);
            select.value = chosen;
            return chosen;
        }

        function feedback(text, tone) {
            if (!els.feedback) return;
            els.feedback.textContent = text || '';
            els.feedback.classList.remove('is-error', 'is-success');
            if (tone) els.feedback.classList.add('is-' + tone);
        }

        function setBusy(busy, busyLabel) {
            state.loading = Boolean(busy);
            if (!els.submit) return;
            els.submit.disabled = Boolean(busy);
            if (busy) {
                if (!els.submit.getAttribute('data-label')) {
                    els.submit.setAttribute('data-label', els.submit.textContent || labels.add);
                }
                if (busyLabel) els.submit.textContent = busyLabel;
            } else if (els.submit.getAttribute('data-label')) {
                els.submit.textContent = els.submit.getAttribute('data-label');
            }
        }

        function requestJson(url, init) {
            if (typeof fetchImpl !== 'function') {
                return Promise.reject(new Error('Fetch unavailable'));
            }
            return fetchImpl(url, init).then(function (response) {
                if (!response || !response.ok) {
                    var status = response && response.status;
                    throw new Error(status ? 'Request failed (' + status + ')' : 'Request failed');
                }
                return response.json();
            });
        }

        function selectedGroup() {
            if (!els.scopeType || els.scopeType.value === 'group') {
                return textValue(els.scopeValue && els.scopeValue.value);
            }
            var extension = extensions.find(function (item) {
                return item.extension === textValue(els.scopeValue && els.scopeValue.value);
            });
            return extension ? extension.group : '';
        }

        function populateTriggers(preferred) {
            setOptions(els.trigger, triggers.map(function (trigger) {
                return { value: trigger.key, label: trigger.label || triggerLabel(trigger.key, labels) };
            }), preferred);
        }

        function populateTargets(preferred) {
            var scope = els.scopeType && els.scopeType.value === 'group' ? 'group' : 'extension';
            if (els.scopeType) els.scopeType.value = scope;
            var options = scope === 'group'
                ? groups.map(function (group) {
                    return { value: group.value, label: groupLabel(group, isRtl) };
                })
                : extensions.map(function (extension) {
                    return {
                        value: extension.extension,
                        label: extension.name ? extension.name + ' (' + extension.extension + ')' : extension.extension
                    };
                });
            setOptions(els.scopeValue, options, preferred);
            populateStatuses(els.status && els.status.value);
        }

        function populateStatuses(preferred) {
            var options = filterStatusesForTarget(state.statuses, selectedGroup()).map(function (status) {
                return { value: status.key, label: statusLabel(status, isRtl) };
            });
            if (!options.length) {
                // Keep the select usable while definitions load: the static
                // catalogue is always allowed, so this only happens on a
                // failed request. The error message explains it.
                options = [{ value: '', label: '—' }];
            }
            setOptions(els.status, options, preferred);
        }

        function statusMeta(key) {
            for (var index = 0; index < state.statuses.length; index += 1) {
                if (state.statuses[index].key === key) return state.statuses[index];
            }
            return null;
        }

        function targetLabel(rule) {
            if (rule.scope_type === 'group') {
                var match = groups.find(function (group) { return group.value === rule.scope_value; });
                return match ? groupLabel(match, isRtl) : rule.scope_value;
            }
            var extension = extensions.find(function (item) { return item.extension === rule.scope_value; });
            return extension && extension.name
                ? extension.name + ' (' + extension.extension + ')'
                : rule.scope_value;
        }

        function renderRules() {
            if (!els.list) return;
            var nodes = [];
            if (!state.rules.length) {
                nodes.push(make('div', 'text-center text-[var(--text-muted)] text-xs py-4', labels.empty));
            } else {
                state.rules.forEach(function (rule) {
                    var status = statusMeta(rule.status_key);
                    var titleText = status ? statusLabel(status, isRtl) : rule.status_key;
                    var dotColor = status && status.color ? status.color : '#f59e0b';

                    var row = make('div', 'status-automation-rule flex items-center justify-between gap-3 bg-[var(--bg-card)] border border-[var(--border-primary)] rounded-lg px-3 py-2 text-xs');
                    var left = make('div', 'flex items-center gap-2 min-w-0');
                    var dot = make('span', 'w-2.5 h-2.5 rounded-full shrink-0');
                    dot.style.backgroundColor = dotColor;
                    dot.style.boxShadow = '0 0 0 2px ' + dotColor + '33';
                    var info = make('div', 'flex flex-col min-w-0');
                    var title = make('strong', 'text-[var(--text-primary)] font-bold truncate', titleText);
                    var meta = make('span', 'text-[10px] text-[var(--text-muted)] truncate',
                        targetLabel(rule) + ' · ' + triggerLabel(rule.trigger_key, labels) + ' · ' + formatDuration(rule.duration_seconds));
                    info.appendChild(title);
                    info.appendChild(meta);
                    left.appendChild(dot);
                    left.appendChild(info);

                    var remove = make('button', 'text-red-500 hover:text-red-400 cursor-pointer p-1 rounded shrink-0');
                    remove.type = 'button';
                    remove.setAttribute('aria-label', labels.delete + ': ' + titleText);
                    remove.innerHTML = '<svg class="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2"><path stroke-linecap="round" stroke-linejoin="round" d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16"/></svg>';
                    remove.addEventListener('click', function () { deleteRule(rule); });

                    row.appendChild(left);
                    row.appendChild(remove);
                    nodes.push(row);
                });
            }
            append(els.list, nodes);
            if (els.count) els.count.textContent = String(state.rules.length);
        }

        function preserveSelections() {
            return {
                scope: els.scopeType && els.scopeType.value,
                target: els.scopeValue && els.scopeValue.value,
                status: els.status && els.status.value,
                trigger: els.trigger && els.trigger.value,
                duration: els.duration && els.duration.value
            };
        }

        function refresh() {
            if (!fetchImpl) return Promise.resolve(false);
            var keep = preserveSelections();
            setBusy(true, labels.loading);
            var requestOptions = { method: 'GET', credentials: 'same-origin', cache: 'no-store' };
            return Promise.all([
                requestJson(endpoint, requestOptions),
                requestJson(statusesEndpoint, requestOptions),
                requestJson(groupsEndpoint, requestOptions).catch(function () { return null; })
            ]).then(function (results) {
                state.rules = normalizeRules(results[0]);
                state.statuses = normalizeStatuses(results[1]);
                if (results[2] && results[2].success !== false) {
                    var fetchedGroups = normalizeGroups(results[2].groups || []);
                    if (fetchedGroups.length) groups = fetchedGroups;
                }
                populateTriggers(keep.trigger);
                populateTargets(keep.target);
                populateStatuses(keep.status);
                if (keep.duration && els.duration) els.duration.value = keep.duration;
                renderRules();
                state.error = null;
                setBusy(false);
                return true;
            }).catch(function (error) {
                state.error = error;
                setBusy(false);
                feedback(labels.loadError, 'error');
                return false;
            });
        }

        function submit() {
            if (state.loading) return Promise.resolve(false);
            var payload = validateRule({
                scope_type: els.scopeType && els.scopeType.value,
                scope_value: els.scopeValue && els.scopeValue.value,
                status_key: els.status && els.status.value,
                trigger_key: els.trigger && els.trigger.value,
                duration_seconds: els.duration && els.duration.value
            }, triggers);
            if (!payload) {
                feedback(labels.invalid, 'error');
                return Promise.resolve(false);
            }

            setBusy(true, labels.saving);
            feedback('');
            return requestJson(endpoint, {
                method: 'PUT',
                credentials: 'same-origin',
                cache: 'no-store',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(payload)
            }).then(function (data) {
                if (data && data.success === false) {
                    throw new Error(data.error || labels.saveError);
                }
                feedback(labels.saved, 'success');
                return refresh().then(function () { return true; });
            }).catch(function () {
                setBusy(false);
                feedback(labels.saveError, 'error');
                return false;
            });
        }

        function deleteRule(rule) {
            if (state.loading || !rule || !rule.id) return Promise.resolve(false);
            var confirmFn = options.confirm || (win && typeof win.confirm === 'function' ? win.confirm.bind(win) : null);
            if (typeof confirmFn === 'function' && !confirmFn(labels.confirmDelete)) {
                return Promise.resolve(false);
            }
            setBusy(true, labels.deleting);
            feedback('');
            return requestJson(endpoint + '/' + encodeURIComponent(String(rule.id)), {
                method: 'DELETE',
                credentials: 'same-origin',
                cache: 'no-store'
            }).then(function (data) {
                if (data && data.success === false) {
                    throw new Error(data.error || labels.deleteError);
                }
                feedback(labels.deleted, 'success');
                return refresh().then(function () { return true; });
            }).catch(function () {
                setBusy(false);
                feedback(labels.deleteError, 'error');
                return false;
            });
        }

        function onSubmit(event) {
            if (event && typeof event.preventDefault === 'function') event.preventDefault();
            submit();
        }

        function onScopeChange() {
            populateTargets();
        }

        function onTargetChange() {
            populateStatuses();
        }

        if (els.form && typeof els.form.addEventListener === 'function') {
            els.form.addEventListener('submit', onSubmit);
        }
        if (els.scopeType && typeof els.scopeType.addEventListener === 'function') {
            els.scopeType.addEventListener('change', onScopeChange);
        }
        if (els.scopeValue && typeof els.scopeValue.addEventListener === 'function') {
            els.scopeValue.addEventListener('change', onTargetChange);
        }

        populateTriggers();
        populateTargets();
        renderRules();

        return {
            refresh: refresh,
            submit: submit,
            deleteRule: deleteRule,
            getState: function () {
                return {
                    rules: state.rules.slice(),
                    statuses: state.statuses.slice(),
                    groups: groups.slice(),
                    extensions: extensions.slice(),
                    loading: state.loading,
                    error: state.error
                };
            }
        };
    }

    function autoInit(doc) {
        var targetDoc = (doc && typeof doc.getElementById === 'function')
            ? doc
            : (typeof document !== 'undefined' ? document : null);
        if (!targetDoc) return null;
        var config = global.AgentStatusAutomationConfig || {};
        if (config.enabled !== true) return null;
        var root = targetDoc.getElementById('statusAutomationSection');
        if (!root) return null;
        if (root.getAttribute('data-automation-ready') === '1') {
            return global.OperatorStatusAutomationController || null;
        }
        root.setAttribute('data-automation-ready', '1');
        var controller = createController(root, {
            document: targetDoc,
            isRtl: config.isRtl === true,
            endpoint: config.endpoint,
            statusesEndpoint: config.statusesEndpoint,
            groupsEndpoint: config.groupsEndpoint,
            extensions: config.extensions,
            groups: config.groups,
            triggers: config.triggers,
            labels: config.text
        });
        global.OperatorStatusAutomationController = controller;
        return controller;
    }

    function refreshAuto(doc) {
        var controller = autoInit(doc);
        if (controller) controller.refresh();
        return controller;
    }

    var api = {
        DEFAULT_ENDPOINT: DEFAULT_ENDPOINT,
        TRIGGER_KEYS: TRIGGER_KEYS,
        DEFAULT_LABELS: DEFAULT_LABELS,
        normalizeExtensions: normalizeExtensions,
        normalizeGroups: normalizeGroups,
        normalizeStatuses: normalizeStatuses,
        filterStatusesForTarget: filterStatusesForTarget,
        normalizeRule: normalizeRule,
        normalizeRules: normalizeRules,
        validateRule: validateRule,
        formatDuration: formatDuration,
        statusLabel: statusLabel,
        triggerLabel: triggerLabel,
        createController: createController,
        autoInit: autoInit,
        refresh: refreshAuto
    };

    if (typeof module !== 'undefined' && module.exports) module.exports = api;
    if (global) {
        global.OperatorStatusAutomation = api;
        global.refreshAgentStatusAutomation = function () { return refreshAuto(); };
    }

    if (typeof window !== 'undefined' && typeof document !== 'undefined') {
        if (document.readyState === 'loading') {
            document.addEventListener('DOMContentLoaded', function () { autoInit(); }, { once: true });
        } else {
            autoInit();
        }
    }
})(typeof window !== 'undefined' ? window : globalThis);
