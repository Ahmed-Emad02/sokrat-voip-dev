        (function() {
            const defaultHeaders = {
                'Accept': 'application/json',
                'X-Requested-With': 'XMLHttpRequest'
            };

            async function fetchJson(url, options = {}) {
                options.headers = Object.assign({}, defaultHeaders, options.headers || {});
                const res = await fetch(url, options);
                let data = {};
                try {
                    data = await res.json();
                } catch (_) {}
                if (!res.ok || data.success === false) {
                    throw new Error(data.error || ('Request failed with status ' + res.status));
                }
                return data;
            }

            const btnGenerate = document.getElementById('btnGeneratePairingCode');
            if (btnGenerate) {
                btnGenerate.addEventListener('click', async () => {
                    try {
                        const data = await fetchJson('/integrations/pairing-code', { method: 'POST' });
                        document.getElementById('pairingCodeValue').textContent = data.pairing_code;
                        const expDate = new Date(data.expires_at);
                        const timeStr = (typeof moment !== 'undefined') ? moment(data.expires_at).fromNow() : expDate.toLocaleTimeString();
                        document.getElementById('pairingCodeExpires').textContent = 'Expires ' + timeStr;
                        document.getElementById('pairingCodeBanner').classList.remove('hidden');
                    } catch (e) {
                        alert(e.message || 'Failed to generate pairing code');
                    }
                });
            }

            const btnClosePairing = document.getElementById('btnClosePairingBanner');
            if (btnClosePairing) {
                btnClosePairing.addEventListener('click', () => {
                    document.getElementById('pairingCodeBanner').classList.add('hidden');
                });
            }

            const btnCloseRotation = document.getElementById('btnCloseRotationBanner');
            if (btnCloseRotation) {
                btnCloseRotation.addEventListener('click', () => {
                    document.getElementById('rotationBanner').classList.add('hidden');
                });
            }

            const btnCloseConfig = document.getElementById('btnCloseConfigModal');
            if (btnCloseConfig) {
                btnCloseConfig.addEventListener('click', closeConfigModal);
            }

            const btnCancelConfig = document.getElementById('btnCancelConfig');
            if (btnCancelConfig) {
                btnCancelConfig.addEventListener('click', closeConfigModal);
            }

            function closeConfigModal() {
                document.getElementById('configModal').classList.add('hidden');
            }

            document.querySelectorAll('.btn-configure').forEach(btn => {
                btn.addEventListener('click', () => {
                    const id = btn.getAttribute('data-id');
                    const name = btn.getAttribute('data-name');
                    const origin = btn.getAttribute('data-origin');
                    const country = btn.getAttribute('data-country');
                    const scopesRaw = btn.getAttribute('data-scopes');

                    document.getElementById('editClientId').value = id;
                    document.getElementById('modalTitle').textContent = 'Configure Integration: ' + name;
                    document.getElementById('editOrigin').value = origin;
                    document.getElementById('editCountryCode').value = country;

                    let scopeList = [];
                    try {
                        scopeList = typeof scopesRaw === 'string' ? JSON.parse(scopesRaw) : (scopesRaw || []);
                    } catch (e) {}

                    document.querySelectorAll('#configForm input[name="scope"]').forEach(cb => {
                        cb.checked = scopeList.includes(cb.value);
                    });

                    document.getElementById('configModal').classList.remove('hidden');
                });
            });

            document.querySelectorAll('.btn-rotate').forEach(btn => {
                btn.addEventListener('click', async () => {
                    const id = btn.getAttribute('data-id');
                    if (!confirm('Are you sure you want to rotate the secret for this client? The old secret will stop working immediately.')) return;
                    try {
                        const data = await fetchJson('/integrations/clients/' + id + '/rotate', { method: 'POST' });
                        document.getElementById('rotationSecretValue').value = data.new_secret;
                        document.getElementById('rotationBanner').classList.remove('hidden');
                    } catch (e) {
                        alert(e.message || 'Failed to rotate secret');
                    }
                });
            });

            document.querySelectorAll('.btn-revoke').forEach(btn => {
                btn.addEventListener('click', async () => {
                    const id = btn.getAttribute('data-id');
                    if (!confirm('Are you sure you want to revoke this integration client?')) return;
                    try {
                        await fetchJson('/integrations/clients/' + id + '/revoke', { method: 'POST' });
                        window.location.reload();
                    } catch (e) {
                        alert(e.message || 'Failed to revoke client');
                    }
                });
            });

            const configForm = document.getElementById('configForm');
            if (configForm) {
                configForm.addEventListener('submit', async (e) => {
                    e.preventDefault();
                    const id = document.getElementById('editClientId').value;
                    const origin = document.getElementById('editOrigin').value;
                    const countryCode = document.getElementById('editCountryCode').value;

                    const selectedScopes = [];
                    document.querySelectorAll('#configForm input[name="scope"]:checked').forEach(cb => {
                        selectedScopes.push(cb.value);
                    });

                    try {
                        await fetchJson('/integrations/clients/' + id + '/update', {
                            method: 'POST',
                            headers: { 'Content-Type': 'application/json' },
                            body: JSON.stringify({
                                allowed_origin: origin,
                                default_country_code: countryCode,
                                allowed_scopes: selectedScopes
                            })
                        });
                        window.location.reload();
                    } catch (e) {
                        alert(e.message || 'Failed to update client configuration');
                    }
                });
            }
        })();
    
